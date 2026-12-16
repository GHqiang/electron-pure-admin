import { dictTable } from "@/store/dictTable";
import { runConfig } from "@/store/runConfig";
import { GET_APP_INFO } from "@/common/constant";
import { acquireOfferAppGateSlot, resolveOfferAppGateConfig } from "./offerAppGate";
import { resolveGateStatsContext } from "./gateCapacityConfig";

const live = new WeakSet();
const parents = new WeakMap();

export async function enterAppGate(appName, kind, order = {}) {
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
  const stats = participate ? await resolveGateStatsContext({ appName, appType }) : null;
  const lease = participate
    ? await acquireOfferAppGateSlot(appName, {
        mode, kind, limit: 1, appType, deadlineAt,
        priority: kind === "ticket" ? -Infinity : deadlineAt || Number.MAX_SAFE_INTEGER,
        deviceId: stats.deviceId, statsEnabled: stats.enabled
      })
    : null;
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
