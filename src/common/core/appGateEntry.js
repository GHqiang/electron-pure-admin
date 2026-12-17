import { dictTable } from "@/store/dictTable";
import { runConfig } from "@/store/runConfig";
import { GET_APP_INFO } from "@/common/constant";
import { acquireOfferAppGateSlot, resolveOfferAppGateConfig } from "./offerAppGate";
import { resolveGateStatsContext } from "./gateCapacityConfig";

const live = new WeakSet();
const parents = new WeakMap();

export async function enterAppGate(appName, kind, order = {}, skipDeadline = false) {
  const start = Date.now();
  try {
    return await acquireScope(appName, kind, order, skipDeadline);
  } catch (error) {
    const code = ["gate_wait_timeout", "gate_offer_expired"].includes(error?.code)
      ? error.code : "gate_acquire_error";
    const waitedMs = error?.waitedMs ?? Math.max(0, Date.now() - start);
    const message = code === "gate_acquire_error" ? "应用级通道申请异常" : error.message;
    console.warn(message, { appName, kind, order_number: order?.order_number, code, waitedMs });
    throw Object.assign(new Error(message + " (" + code + ")"), { code, waitedMs });
  }
}

async function acquireScope(appName, kind, order, skipDeadline) {
  if (!appName) throw new Error("执行通道缺少 app_name");
  const appType = GET_APP_INFO(appName)?.app_type_code || order.app_type_code || "";
  const config = runConfig();
  const defaults = dictTable().dictInfo || {};
  const read = key => config.getString(key, { appName, appType, fallback: defaults[key] });
  const { mode, ticketEnabled } = resolveOfferAppGateConfig({
    offerAppGateMode: read("offerAppGateMode"),
    offerAppGateTicketEnabled: kind === "ticket" ? read("offerAppGateTicketEnabled") : true
  });
  // 绕过时只传递入口决策，嵌套锁座也不排队、不采集租约。
  const participate = mode !== "off" && (kind !== "ticket" || ticketEnabled);
  const deadlineAt = kind === "offer" ? Number(order.offer_end_time) || null : null;
  let policy;
  if (participate && mode === "on") {
    const ctx = { appName, appType };
    // gate.failClosed=false 也不能授权 on 模式无租约执行。
    policy = {
      maxWaitMs: config.getInt("gate.maxWaitMs", { ...ctx, fallback: 0 }),
      agingEnabled: config.getBool("gate.agingEnabled", { ...ctx, fallback: true }),
      expireDropEnabled: kind === "offer" && !skipDeadline &&
        config.getBool("gate.expireDropEnabled", { ...ctx, fallback: false }),
      minimumRemainingMs: defaults.minOfferHandleEndTime
    };
  }
  const stats = participate ? await resolveGateStatsContext({ appName, appType }) : null;
  const lease = participate
    ? await acquireOfferAppGateSlot(appName, {
        mode, kind, limit: 1, appType, deadlineAt, ...policy,
        priority: kind === "ticket" ? -Infinity : deadlineAt || Number.MAX_SAFE_INTEGER,
        deviceId: stats.deviceId, statsEnabled: stats.enabled
      })
    : null;
  if (participate && mode === "on" &&
      (lease?.mode !== "on" || lease.key !== appName || typeof lease.release !== "function")) {
    lease?.release?.();
    throw new Error("无有效应用级通道租约");
  }
  const scope = Object.freeze({
    key: appName, mode: lease?.mode || "off", startedAt: lease?.startedAt,
    waitedMs: lease?.waitedMs ?? null,
    release() {
      if (live.delete(scope)) lease?.release();
    }
  });
  live.add(scope);
  return scope;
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
