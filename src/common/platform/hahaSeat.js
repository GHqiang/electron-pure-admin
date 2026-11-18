// 哈哈平台座位信息工具
// 背景（2026-11-18）：哈哈的订单座位在「确认接单」后才由平台回填到待出票列表的 seatInfo 字段。
// 拉单快照早于回填时拿到的是空座位（is_confirm=2 / confirm_time=null / seatInfo=""），
// 出票前必须重新拉取订单座位，否则金逸取座按空 lockseat 过滤必然失败。

import { mockDelay, removeLeadingZeros } from "@/utils/utils.js";

// 哈哈待出票列表参数：与网页端一致（分页键是 current，不是 pageNo）
export const HAHA_SEAT_INFO_LIST_PARAMS = {
  current: 1,
  pageSize: 20,
  total: 0,
  tab: 0,
  type: 1,
  mold: 1
};

/**
 * 归一化哈哈座位串：'7排15,7排16' -> '7排15座 7排16座'
 * 兼容逗号/顿号/竖线/分号/空格分隔，以及已带「座」的写法
 * @param {string} seatInfo 平台 seatInfo
 * @returns {string} 出票用 lockseat（空串表示无座位）
 */
export function normalizeHahaSeatInfo(seatInfo) {
  if (!seatInfo || typeof seatInfo !== "string") return "";
  return seatInfo
    .split(/[,，、|;\s]+/)
    .map(item => item.trim())
    .filter(item => item.includes("排"))
    .map(item => removeLeadingZeros(item.replace(/座$/, "") + "座"))
    .join(" ");
}

/**
 * 从哈哈待出票列表里取指定订单的 seatInfo
 * @param {Array} list 待出票列表
 * @param {string} orderNumber 订单号
 * @returns {string} 原始 seatInfo（可能为空串）
 */
export function findHahaSeatInfo(list, orderNumber) {
  if (!Array.isArray(list) || !orderNumber) return "";
  const hit = list.find(item => item?.orderNumber === orderNumber);
  if (!hit) return "";
  return hit.seatInfo || hit.cinema?.seatInfo || "";
}

/**
 * 刷新哈哈订单座位（确认接单后平台才回填 seatInfo，需轮询几次）
 * 说明：整体耗时有硬截止（默认 6 s），避免拉单接口异常时长时间占用出票流程。
 * @param {Object} params
 * @param {Function} params.fetchList 拉取待出票列表的函数，返回 { data: [] } 或数组
 * @param {string} params.orderNumber 订单号
 * @param {number} [params.retries] 最多尝试次数
 * @param {number} [params.interval] 每次间隔秒数
 * @param {number} [params.deadlineMs] 总耗时上限（毫秒），超过即停止
 * @param {Function} [params.delay] 延时函数（单测注入）
 * @param {Function} [params.now] 取当前时间（单测注入）
 * @returns {Promise<{ seatInfo: string, attempts: number }>}
 */
export async function refreshHahaSeatInfo({
  fetchList,
  orderNumber,
  retries = 6,
  interval = 1,
  deadlineMs = 6000,
  delay = mockDelay,
  now = Date.now
} = {}) {
  let attempts = 0;
  let seatInfo = "";
  const startedAt = now();
  for (let i = 0; i < retries; i++) {
    attempts = i + 1;
    try {
      const res = await fetchList();
      const list = Array.isArray(res) ? res : res?.data || [];
      seatInfo = findHahaSeatInfo(list, orderNumber);
    } catch (error) {
      seatInfo = "";
    }
    if (seatInfo) break;
    // 超过总耗时上限立即停止，避免长时间占用出票流程
    if (now() - startedAt >= deadlineMs) break;
    if (i < retries - 1) await delay(interval);
  }
  return { seatInfo, attempts };
}
