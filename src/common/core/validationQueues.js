import { resetPullHealth, assertPullHealth } from "./pullOwner/pullHealth";
import { reactive } from "vue";
import { GET_APP_INFO } from "@/common/constant";
import { getInstanceAppType } from "@/utils/utils";
import { runConfig } from "@/store/runConfig";
import { offerQueueFactory, fetchOrderQueueFactory } from "@/common/factories/QueueFactory.js";
import { getTicketQueue } from "@/common/autoTicket/comTicketHandle";
import { clearQueueSnapshot } from "@/common/queueRestore";
import { activeRows, assertReady, clearReadiness, identity, preflight, verifyLiveInstances } from "./dualRun";
import { configured, dualRun, platforms, requireRun } from "./dualPolicy";
import * as pullOwnerState from "./pullOwner/pullOwnerState";
import { orderLogins } from "./loginMapping";
import { audit } from "./dualAudit";

// One controller per renderer, independent of page mount and keep-alive.
export const validation = reactive({ status: "未开始", busy: false, report: "", roles: "" });
let generation = 0;
let monitor;
let queues = [];
let roleRefreshInflight = false;

function releaseOwners() {
  if (typeof pullOwnerState.releaseAllPullOwnerRoles === "function") {
    return pullOwnerState.releaseAllPullOwnerRoles(platforms);
  }
  if (typeof pullOwnerState.releasePullOwnerRole === "function") {
    return Promise.all(platforms.map(plat => pullOwnerState.releasePullOwnerRole(plat)));
  }
  return Promise.resolve();
}

function formatLiveRoles() {
  return platforms
    .map(plat => plat + "=" + (pullOwnerState.getPullOwnerState(plat)?.role || "none"))
    .join(", ");
}

function stopAll(failed) {
  generation++;
  clearInterval(monitor);
  resetPullHealth();
  roleRefreshInflight = false;
  clearReadiness();
  const retry = [];
  for (const q of queues.slice().reverse()) {
    try { q.stop(); } catch { retry.push(q); failed = true; }
  }
  queues = retry;
  try { clearQueueSnapshot(); } catch { failed = true; }
  // 暂停或异常时立即释放本实例持有的拉单 owner 锁，避免同机另一运行窗口静默停单
  Promise.resolve(releaseOwners()).catch(() => {});
  validation.report = "";
  validation.roles = "";
  validation.status = failed ? "异常" : "已暂停";
  audit({}, "validation", { result: failed ? "failed" : "paused" });
}

export function pauseValidation() {
  if (dualRun) stopAll(false);
}

function inspectPool() {
  const type = getInstanceAppType();
  const rows = activeRows().filter(r => r.mobile && r.session_id &&
    GET_APP_INFO(r.app_name)?.app_type_code === type);
  const apps = [...new Set(rows.map(r => r.app_name))];
  requireRun(apps.length, "无可用登录");
  let count = 0, max = 0, cross = 0;
  for (const app_name of apps) {
    const map = JSON.parse(configured(runConfig(), "loginPlatformMap", null, app_name));
    requireRun(map && Object.keys(map).length === 1 && map["*"] === "*", "验证要求纯通配");
    for (const plat_name of platforms) {
      const pool = orderLogins({ app_name, plat_name });
      requireRun(pool.length, "登录池为空");
      if (plat_name === platforms[0]) {
        count += pool.length;
        max = Math.max(max, pool.length);
        cross += pool.filter(r => r.link_user_id && r.link_user_id != identity().user_id).length;
      }
      audit({ app_name, plat_name }, "pool", {
        candidate_count: pool.length, login_ids: pool.map(r => r.id).join(",")
      });
    }
  }
  validation.report = "版本 " + runConfig().version + " · 可用 " + count +
    " 条 · " + apps.length + " 个影院标识 · 单组最多 " + max + " · 跨用户 " + cross;
  return apps;
}

export async function startValidation(checkOnly = false) {
  if (!dualRun || validation.busy || !["未开始", "已暂停"].includes(validation.status)) return;
  const current = ++generation;
  validation.busy = true;
  validation.report = "";
  try {
    clearQueueSnapshot();
    const roles = await preflight();
    if (generation !== current) return;
    const apps = inspectPool();
    validation.report += " · " + roles;
    audit({}, "validation", { result: checkOnly ? "checked" : "starting" });
    if (checkOnly) return;
    // Build the full plan before starting any pulls. Ticket listeners must be ready first.
    const tickets = apps.map(app => getTicketQueue(app));
    const pulls = platforms.flatMap(plat => [
      offerQueueFactory.getOfferQueue(plat), fetchOrderQueueFactory.getFetchOrderQueue(plat)
    ]);
    const plan = tickets.concat(pulls);
    requireRun(plan.every(q => q?.start && q.stop), "队列不可用");
    const fail = () => { if (generation === current) stopAll(true); };
    resetPullHealth(platforms);
    for (const queue of plan) {
      queues.push(queue);
      // Fetcher.start resolves only after its polling loop stops.
      Promise.resolve(queue.start()).catch(fail);
    }
    const check = () => {
      assertPullHealth();
      for (const plat of platforms) {
        assertReady(plat);
        const state = pullOwnerState.getPullOwnerState(plat);
        requireRun(state.mode === "on" && ["owner", "subscriber"].includes(state.role), "owner 不可用");
      }
      activeRows();
      requireRun(tickets.every(q => q.isStart) && pulls.every(q => q.isRunning), "队列已停止");
      validation.roles = formatLiveRoles();
    };
    const refreshRoles = async () => {
      if (roleRefreshInflight || typeof pullOwnerState.ensurePullOwnerRole !== "function") return;
      roleRefreshInflight = true;
      try {
        for (const plat of platforms) {
          if (generation !== current) return;
          const prevRole = pullOwnerState.getPullOwnerState(plat)?.role || "";
          const next = await pullOwnerState.ensurePullOwnerRole(plat, true);
          if (generation !== current) return;
          if (!next || next.mode !== "on" || !["owner", "subscriber"].includes(next.role)) {
            fail();
            return;
          }
          if (prevRole && next.role !== prevRole) {
            audit({ plat_name: plat }, "owner", { result: next.role });
          }
        }
        if (generation === current) {
          validation.roles = formatLiveRoles();
        }
      } catch {
        if (generation === current) fail();
      } finally {
        roleRefreshInflight = false;
      }
    };
    check();
    validation.status = "运行中";
    let ticks = 0;
    let checkingInstances = false;
    monitor = setInterval(() => {
      try {
        check();
      } catch (error) {
        fail();
        if (String(error?.message).includes("拉单连续失败或超时")) validation.report = error.message;
        return;
      }
      ticks += 1;
      if (ticks % 15 === 0 && !checkingInstances) {
        checkingInstances = true;
        verifyLiveInstances().catch(fail).finally(() => { checkingInstances = false; });
      }
      if (ticks % 3 === 0) {
        Promise.resolve(refreshRoles()).catch(() => {});
      }
    }, 2000);
  } catch (error) {
    if (generation === current) {
      if (checkOnly) {
        const msg = String(error?.message || "");
        validation.report = msg.startsWith("loginPlatformMap ")
          ? "预检未通过：" + msg
          : "预检未通过，请联系技术";
      } else {
        stopAll(true);
      }
    }
  } finally {
    if (generation !== current || checkOnly) {
      clearReadiness();
      await Promise.resolve(releaseOwners()).catch(() => {});
    }
    validation.busy = false;
  }
}
