/**
 * 无秒单接口平台的「利润达标提醒」（影划算/芒果/守兔）
 *
 * 麻花/票圣在 submitOffer 里判断 minGrabProfit 达标后置 isDirectGetOrder=1 秒单。
 * 这三个平台没有该接口，因此达标时改为推送微信提醒人工抢单。
 * 将来接口就绪时，把本函数调用处替换为 isDirectGetOrder=1 即可。
 *
 * 本函数只做判断 + 推送，不改报价参数、不影响出票流程；异常一律吞掉。
 */

import { sendWxPusherMessage } from "@/utils/utils.js";
import { calcGrabProfit } from "../../autoTicket/buyTicket/common/offerHelper.js";

// 同一订单 10 分钟内只提醒一次，避免重复报价刷屏
const COOLDOWN_MS = 10 * 60 * 1000;
const sentMap = new Map();

/**
 * 利润达到 minGrabProfit 阈值时推送微信提醒。
 *
 * 阈值口径与麻花/票圣的 isDirectGetOrder 判定保持一致（2026-12-16 对齐）：
 * - 阈值未配置（空串/null）→ 不推；
 * - 阈值非数字 → `Number(...)` 得 NaN，比较恒为 false，等价于不推；
 * - 阈值 <= 0（含 "0"）→ 实际利润非负时达标即推。麻花在阈值 "0" 时是「全秒单」，本函数同口径，
 *   不再额外拦截（原实现 `threshold <= 0` 直接 return，会让同一配置在两类平台行为不同）；
 *   利润缺失/非法时 calcGrabProfit 返回 NaN，比较恒为 false，不会被当成 0 元利润误推。
 *
 * @param {Object} offerRule - 报价规则（含 cost_price / offer_end_amount）
 * @param {Object} order - 订单（含 plat_name / order_number / ticket_num 等）
 * @param {Object} [logger] - 日志器
 */
export async function maybeNotifyGrabHint(offerRule, order, logger) {
  try {
    if (!order || !offerRule) return;
    const thresholdRaw =
      typeof window !== "undefined"
        ? window.localStorage?.getItem("minGrabProfit")
        : null;
    if (!thresholdRaw) return;
    const threshold = Number(thresholdRaw);

    // 预计利润与麻花/票圣共用 calcGrabProfit，避免两份实现漂移
    const expectProfit = calcGrabProfit(offerRule, order);
    if (!(Number(expectProfit) >= threshold)) return;

    const key = `${order.plat_name}:${order.order_number}`;
    const now = Date.now();
    if (now - (sentMap.get(key) || 0) < COOLDOWN_MS) return;
    sentMap.set(key, now);
    if (sentMap.size > 500) {
      for (const [k, ts] of sentMap) {
        if (now - ts > COOLDOWN_MS) sentMap.delete(k);
      }
    }

    await sendWxPusherMessage({
      orderInfo: {
        ...order,
        supplier_end_price: offerRule.offer_end_amount
      },
      msgType: 16, // 专用模板：符合秒单条件，请手动抢单
      expectProfit: expectProfit.toFixed(2),
      grabThreshold: String(threshold)
    });
    logger?.infoSave?.("利润达到秒单阈值，已推送微信提醒人工抢单", {
      order_number: order.order_number,
      plat_name: order.plat_name,
      expectProfit,
      threshold
    });
  } catch (error) {
    logger?.errorSave?.("秒单提醒推送异常", { error: String(error) });
  }
}
