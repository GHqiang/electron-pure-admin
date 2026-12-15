/**
 * 无秒单接口平台的「利润达标提醒」（影划算/芒果/守兔）
 *
 * 麻花/票圣在 submitOffer 里判断 minGrabProfit 达标后置 isDirectGetOrder=1 秒单。
 * 这三个平台没有该接口，因此达标时改为推送微信提醒人工抢单。
 * 将来接口就绪时，把本函数调用处替换为 isDirectGetOrder=1 即可。
 *
 * 本函数只做判断 + 推送，不改报价参数、不影响出票流程；异常一律吞掉。
 */

import {
  mulDecimal,
  addDecimal,
  subDecimal,
  sendWxPusherMessage
} from "@/utils/utils.js";
import { getPlatFeeRate } from "../../autoTicket/buyTicket/common/offerHelper.js";

// 同一订单 10 分钟内只提醒一次，避免重复报价刷屏
const COOLDOWN_MS = 10 * 60 * 1000;
const sentMap = new Map();

/**
 * 预计利润 = (报价 + 奖励 - 成本 - 手续费) × 票数（与麻花/票圣 _getProfit 一致）
 */
function calcExpectProfit(offerRule, order) {
  const { cost_price, offer_end_amount } = offerRule || {};
  if (!cost_price || Number(cost_price) <= 0) return 0;
  const price = Number(offer_end_amount || 0);
  const rewards = Number(order?.rewards || 0);
  const ticketNum = Number(order?.ticket_num || 0);
  const shouxufei = mulDecimal(price, getPlatFeeRate(order));
  const rewardPrice = rewards > 0 ? (price * 100 * rewards) / 10000 : 0;
  return (
    Number(
      subDecimal(
        addDecimal(price, rewardPrice),
        addDecimal(Number(cost_price), shouxufei)
      )
    ) * ticketNum
  );
}

/**
 * 利润达到 minGrabProfit 阈值时推送微信提醒。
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
    if (!thresholdRaw || Number.isNaN(Number(thresholdRaw))) return;
    const threshold = Number(thresholdRaw);
    if (threshold <= 0) return;

    const expectProfit = calcExpectProfit(offerRule, order);
    if (!(expectProfit >= threshold)) return;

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
