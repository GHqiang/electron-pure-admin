// 拉单 owner 本机分发客户端（T0-5）
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md §3.2 / §4
//
// 渲染层 → 本进程主进程 IPC →（HTTP 回环）→ owner 主进程 hub。
// 约定：
//   1. take 到的订单 id 先累积，每轮拉单结束后一次性批量 ACK（禁止每单一次 IPC）；
//   2. 未 ACK 的订单由 hub 租约到期后重放，订阅端既有去重兜底；
//   3. owner 不可用不直连降级：返回 unavailable，由包装层抛错走既有拉单失败告警。

import { getInstanceAppType, getInstanceId, sendWxPusherMessage } from "@/utils/utils";

// 连续失败告警阈值与节流
const FAIL_ALARM_THRESHOLD = 3;
const FAIL_ALARM_INTERVAL_MS = 10 * 60 * 1000;

const pendingAck = new Map(); // plat|method -> Set<id>
const failStats = new Map(); // plat -> { consecutive, lastAlarmAt }

const ipcInvoke = (channel, params) => {
  const invoke = window.ipcRenderer?.invoke;
  if (!invoke) return Promise.reject(new Error("ipcRenderer 不可用"));
  return invoke(channel, params);
};

const recordFailure = (plat, reason) => {
  const stat = failStats.get(plat) || { consecutive: 0, lastAlarmAt: 0 };
  stat.consecutive += 1;
  const now = Date.now();
  if (
    stat.consecutive >= FAIL_ALARM_THRESHOLD &&
    now - stat.lastAlarmAt > FAIL_ALARM_INTERVAL_MS
  ) {
    stat.lastAlarmAt = now;
    console.error(
      `[拉单owner] ${plat} 连续 ${stat.consecutive} 次取单失败：${reason}`
    );
    sendWxPusherMessage({
      orderInfo: { plat_name: plat },
      msgType: 14,
      transferTip:
        `拉单 owner 不可用（${reason}），本实例已停止拉单，请检查 owner 实例是否运行；` +
        "订单不会丢失，owner 恢复后自动重放"
    }).catch(() => {});
  }
  failStats.set(plat, stat);
};

/**
 * 上报 owner 不可用（连续失败达阈值后微信告警，节流 10 分钟）
 * @param {string} plat 平台名
 * @param {string} reason 失败原因
 */
export const reportOwnerUnavailable = (plat, reason) => {
  recordFailure(plat, reason);
};

const clearFailure = plat => {
  const stat = failStats.get(plat);
  if (stat) stat.consecutive = 0;
};

/**
 * 从本机分发取单
 * @param {Object} params
 * @param {string} params.plat 平台名
 * @param {string} params.method 拉单方法名
 * @param {number} [params.limit=500] 单次上限
 * @returns {Promise<{ok: boolean, orders: Array, unavailable?: boolean, reason?: string}>}
 */
export const takeOrders = async ({ plat, method, limit = 500 }) => {
  let res = null;
  try {
    res = await ipcInvoke("pull-owner:take", {
      plat,
      method,
      appType: getInstanceAppType(),
      subscriberKey: getInstanceId(),
      limit
    });
  } catch (error) {
    res = {
      ok: false,
      unavailable: true,
      reason: String(error?.message || error)
    };
  }
  if (!res?.ok) {
    const reason = res?.reason || "unknown";
    recordFailure(plat, reason);
    return { ok: false, unavailable: !!res?.unavailable, reason, orders: [] };
  }
  clearFailure(plat);
  const orders = res.orders || [];
  if (orders.length) {
    const key = `${plat}|${method}`;
    const set = pendingAck.get(key) || new Set();
    orders.forEach(item => set.add(item.id));
    pendingAck.set(key, set);
  }
  return { ok: true, orders };
};

/**
 * 批量 ACK 本轮已取订单（每轮拉单结束后调用；失败仅记日志，租约到期会重放）
 * @param {string} plat 平台名
 */
export const flushPullDispatchAck = async (plat, method) => {
  const key = `${plat}|${method}`;
  const set = pendingAck.get(key);
  if (!set || !set.size) return;
  const ids = [...set];
  pendingAck.delete(key);
  try {
    await ipcInvoke("pull-owner:ack", {
      plat,
      subscriberKey: getInstanceId(),
      appType: getInstanceAppType(),
      ids
    });
  } catch (error) {
    console.warn(`[拉单owner] ${plat} 批量 ACK 失败，订单将由 hub 重放`, error);
  }
};

/**
 * 观测取单（不改投递状态；observe 模式用 autoAck 避免 pending 堆积）
 * @param {Object} params
 * @param {string} params.plat 平台名
 * @param {string} params.method 拉单方法名
 * @param {boolean} [params.autoAck=false] 是否直接标记已确认
 */
export const peekOrders = async ({ plat, method, autoAck = false }) => {
  try {
    const res = await ipcInvoke("pull-owner:peek", {
      plat,
      method,
      appType: getInstanceAppType(),
      subscriberKey: getInstanceId(),
      autoAck
    });
    return res?.ok ? res.orders || [] : [];
  } catch (error) {
    console.warn(`[拉单owner] ${plat} 观测取单失败`, error);
    return [];
  }
};

/**
 * owner 发布本轮拉到的原始订单
 * @param {Object} params
 * @param {string} params.plat 平台名
 * @param {string} params.method 拉单方法名
 * @param {string} [params.pullAccount] 拉单账号（T0-6 双账号接入，本期空串）
 * @param {number} [params.pulledAt] 拉单时间戳
 * @param {Array} params.orders 已路由的订单
 */
export const publishOrders = async ({
  plat,
  method,
  pullAccount = "",
  pulledAt = Date.now(),
  orders
}) => {
  const res = await ipcInvoke("pull-owner:publish", {
    plat,
    method,
    pullAccount,
    pulledAt,
    orders
  });
  return res || { ok: false, reason: "no_response" };
};
