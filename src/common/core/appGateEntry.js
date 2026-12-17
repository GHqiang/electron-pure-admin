import { dictTable } from "@/store/dictTable";
import { runConfig } from "@/store/runConfig";
import { GET_APP_INFO } from "@/common/constant";
import {
  acquireOfferAppGateSlot,
  recordOfferAppGateAbandon,
  recordOfferAppGateAcquireError,
  recordOfferAppGateBypass,
  resolveOfferAppGateConfig
} from "./offerAppGate";
import { resolveGateStatsContext } from "./gateCapacityConfig";

const live = new WeakSet();
const parents = new WeakMap();
const scopeMeta = new WeakMap();

export async function enterAppGate(appName, kind, order = {}, skipDeadline = false) {
  const start = Date.now();
  const ctx = {
    appType: "",
    mode: "",
    deviceId: "",
    statsEnabled: true,
    slotEntered: false
  };
  try {
    return await acquireScope(appName, kind, order, skipDeadline, ctx);
  } catch (error) {
    const code = ["gate_wait_timeout", "gate_offer_expired"].includes(error?.code)
      ? error.code : "gate_acquire_error";
    const waitedMs = error?.waitedMs ?? Math.max(0, Date.now() - start);
    const gateMode = error?.gateMode || ctx.mode || "";
    const message = code === "gate_acquire_error" ? "应用级通道申请异常" : error.message;
    if (code === "gate_acquire_error" && appName) {
      try {
        recordOfferAppGateAcquireError(appName, {
          kind,
          appType: ctx.appType || order?.app_type_code || "",
          deviceId: ctx.deviceId,
          statsEnabled: ctx.statsEnabled,
          slotEntered: ctx.slotEntered
        });
      } catch {
        // 统计失败不阻断原有 fail-closed 报错
      }
    }
    console.warn(message, {
      appName,
      kind,
      order_number: order?.order_number,
      code,
      gateMode,
      waitedMs
    });
    throw Object.assign(new Error(message + " (" + code + ")"), {
      code,
      waitedMs,
      gateMode
    });
  }
}

async function acquireScope(appName, kind, order, skipDeadline, ctx) {
  if (!appName) throw new Error("执行通道缺少 app_name");
  const appType = GET_APP_INFO(appName)?.app_type_code || order.app_type_code || "";
  ctx.appType = appType;
  const config = runConfig();
  const defaults = dictTable().dictInfo || {};
  const read = key => config.getString(key, { appName, appType, fallback: defaults[key] });
  const { mode, ticketEnabled } = resolveOfferAppGateConfig({
    offerAppGateMode: read("offerAppGateMode"),
    offerAppGateTicketEnabled: kind === "ticket" ? read("offerAppGateTicketEnabled") : true
  });
  ctx.mode = mode;
  // 绕过时只传递入口决策，嵌套锁座也不排队、不采集租约。
  const bypassed = mode !== "off" && kind === "ticket" && !ticketEnabled;
  const participate = mode !== "off" && !bypassed;
  const deadlineAt = kind === "offer" ? Number(order.offer_end_time) || null : null;
  let policy;
  if (participate && mode === "on") {
    const scopeCtx = { appName, appType };
    // gate.failClosed=false 也不能授权 on 模式无租约执行。
    policy = {
      maxWaitMs: config.getInt("gate.maxWaitMs", { ...scopeCtx, fallback: 0 }),
      agingEnabled: config.getBool("gate.agingEnabled", { ...scopeCtx, fallback: true }),
      expireDropEnabled: kind === "offer" && !skipDeadline &&
        config.getBool("gate.expireDropEnabled", { ...scopeCtx, fallback: false }),
      minimumRemainingMs: defaults.minOfferHandleEndTime
    };
  }
  const stats = mode !== "off" ? await resolveGateStatsContext({ appName, appType }) : null;
  if (stats) {
    ctx.deviceId = stats.deviceId || "";
    ctx.statsEnabled = stats.enabled !== false;
  }
  if (bypassed) {
    try {
      recordOfferAppGateBypass(appName, {
        kind,
        appType,
        deviceId: ctx.deviceId,
        statsEnabled: ctx.statsEnabled
      });
    } catch {
      // 绕过计数异常不影响合法绕过语义
    }
  }
  let lease = null;
  if (participate) {
    ctx.slotEntered = true;
    lease = await acquireOfferAppGateSlot(appName, {
      mode,
      kind,
      limit: 1,
      appType,
      deadlineAt,
      ...policy,
      priority: kind === "ticket" ? -Infinity : deadlineAt || Number.MAX_SAFE_INTEGER,
      deviceId: stats.deviceId,
      statsEnabled: stats.enabled,
      ticketHoldMonitor: stats.ticketHoldMonitor
    });
  }
  if (participate && mode === "on" &&
      (lease?.mode !== "on" || lease.key !== appName || typeof lease.release !== "function")) {
    lease?.release?.();
    throw new Error("无有效应用级通道租约");
  }
  const resolvedMode = lease?.mode || "off";
  const startedAt = lease?.startedAt;
  const waitedMs = resolvedMode === "on" ? lease?.waitedMs ?? null : null;
  let releasedAt = null;
  const scope = Object.freeze({
    key: appName,
    mode: resolvedMode,
    configuredMode: mode,
    bypassed,
    bypassReason: bypassed ? "ticket_disabled" : "",
    startedAt,
    waitedMs,
    release() {
      if (live.delete(scope)) {
        releasedAt = Date.now();
        lease?.release();
      }
    }
  });
  live.add(scope);
  scopeMeta.set(scope, {
    appName,
    kind,
    appType,
    deviceId: ctx.deviceId,
    mode: resolvedMode,
    configuredMode: mode,
    bypassed,
    statsEnabled: ctx.statsEnabled,
    startedAt,
    getReleasedAt: () => releasedAt
  });
  return scope;
}

export function getAppGateHoldMs(scope) {
  const meta = scope ? scopeMeta.get(scope) : null;
  if (!meta) return null;
  if (meta.mode !== "on" && meta.mode !== "observe") return null;
  if (!Number.isFinite(Number(meta.startedAt))) return null;
  const endAt = meta.getReleasedAt() ?? Date.now();
  return Math.max(0, endAt - Number(meta.startedAt));
}

export function recordAppGateAbandon(scope, reason = "gate_post_wait_expired") {
  const meta = scope ? scopeMeta.get(scope) : null;
  if (!meta || meta.mode !== "on" || meta.statsEnabled === false) return;
  try {
    recordOfferAppGateAbandon(meta.appName, {
      reason,
      kind: meta.kind,
      appType: meta.appType,
      deviceId: meta.deviceId,
      statsEnabled: meta.statsEnabled
    });
  } catch {
    // 指标失败不影响业务流程
  }
}

export function parentGate(order) {
  return parents.get(order);
}

export async function withAppGate(appName, kind, order, parent, work) {
  const nested = live.has(parent) && parent.key === appName;
  const scope = nested ? parent : await enterAppGate(appName, kind, order);
  if (order) parents.set(order, scope);
  try {
    return await work(scope);
  } finally {
    if (order && parents.get(order) === scope) parents.delete(order);
    if (!nested) scope.release();
  }
}

// 超时仅结算外层结果，仍在提交或锁座的任务继续独占通道。
export function releaseAfterWork(scope, pending) {
  if (pending && scope?.mode === "on") {
    const finish = () => scope.release();
    pending.then(finish, finish);
  } else {
    scope?.release();
  }
}
