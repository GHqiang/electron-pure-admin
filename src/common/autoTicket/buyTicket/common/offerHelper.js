/**
 * 报价流程的通用工具方法（跨系列复用）
 *
 * ## 边界/约定
 * - **只做报价计算相关的纯逻辑**：不请求接口，不改数据库
 * - **显式传参**：不依赖 `this`，各系列 `offerManage` 直接调用
 * - **系列差异通过参数注入**：如 `groupList`、`order`（含 plat_name / needInvoice）
 *
 * ## 为什么要抽
 * SFC/UME/LMA/辰星/凤凰等系列的报价计算“骨架”高度一致：
 * 动态调价 → 利润加价 → 夜间顶价 → 超限处理 → 成本/利润拆分。
 * 抽到这里后，新增/修改规则只需要改一处。
 */
import {
  calcCount,
  roundToHalf,
  mulDecimal,
  addDecimal,
  subDecimal
} from "@/utils/utils";
import { ONE_STEP_PLAT_LIST, NO_FEE_PLAT_LIST } from "@/common/constant";

/**
 * 动态调价（跟随本地配置 `adjustPrice`）
 *
 * 规则概述（保持与旧实现一致）：
 * - `adjustPrice` 为空：不调价
 * - 达到“进单/出单”阈值后，对基础报价做 +/- 调整
 *
 * @param {Object} params
 * @param {number} params.basePrice - 基础报价（规则报价）
 * @param {Array} [params.offerList] - 历史报价列表（用于 calcCount）
 * @param {Object} [params.logger] - logger（可选）
 * @returns {number} 调整后的报价
 */
export function applyDynamicPricing({ basePrice, offerList, logger }) {
  const adjustPrice = window.localStorage.getItem("adjustPrice");
  if (!adjustPrice) return basePrice;
  try {
    const adjustConfig = JSON.parse(adjustPrice);
    const lierenMachineOfferList = offerList || [];
    const countRes = calcCount(lierenMachineOfferList);
    const { inCount, outCount, inPrice, outPrice } = adjustConfig;

    if (countRes.inCount && inPrice && countRes.inCount >= inCount) {
      const newPrice = basePrice + Number(inPrice);
      logger?.infoSave?.(`动态调价后的价格-${newPrice}, 增加了-${inPrice}`);
      return newPrice;
    } else if (countRes.outCount && outPrice && countRes.outCount >= outCount) {
      const newPrice = basePrice - Number(outPrice);
      logger?.infoSave?.(`动态调价后的价格-${newPrice}, 降低了-${outPrice}`);
      return newPrice;
    }
  } catch (error) {
    logger?.errorSave?.("动态调价处理异常", error);
  }
  return basePrice;
}

/**
 * 利润加价（节假日/单店加价等，本地配置 `profitAddPrice`）
 *
 * @param {Object} params
 * @param {number} params.price - 当前报价
 * @param {string} params.offerType - 报价类型（"1"=券固定报价，其它一般为会员价加价）
 * @param {string} params.appFlag - 影院标识
 * @param {Array<string>} params.groupList - 分组名单（命中时不做利润加价）
 * @param {Object} [params.logger]
 * @returns {number} 调整后的报价
 */
export function applyProfitAddition({
  price,
  offerType,
  appFlag,
  groupList,
  logger
}) {
  if (offerType !== "1" && !(groupList || []).includes(appFlag)) {
    let profitAddPrice = window.localStorage.getItem("profitAddPrice");
    profitAddPrice = profitAddPrice ? Number(profitAddPrice) : 0;
    const out = price + profitAddPrice;
    if (profitAddPrice) logger?.infoSave?.(`应用利润加价：${profitAddPrice}`);
    return out;
  }
  return price;
}

/**
 * 夜间顶价（本地开关 `isOpenisNightMaxPrice`）
 *
 * 规则：凌晨 1 点到 6 点（含）将报价提升至平台限价（supplier_max_price）
 *
 * @param {Object} params
 * @param {number} params.price
 * @param {number} params.supplier_max_price
 * @param {Object} [params.logger]
 * @returns {number}
 */
export function applyNightMaxPrice({ price, supplier_max_price, logger }) {
  const isNightMaxPriceEnabled =
    localStorage.getItem("isOpenisNightMaxPrice") == 1;
  const currentHour = new Date().getHours();
  if (isNightMaxPriceEnabled && currentHour >= 1 && currentHour <= 6) {
    logger?.infoSave?.("开启夜间顶价");
    return Number(supplier_max_price);
  }
  return price;
}

/**
 * 将价格调整为平台限价（含平台差异：蚂蚁/洋葱向下取整，其它按 0.5 或 0.1 向下取整）
 *
 * @param {Object} params
 * @param {number} params.price
 * @param {number} params.supplier_max_price
 * @param {string} params.plat_name
 * @returns {number}
 */
export function adjustToMaxPrice({ price, supplier_max_price, plat_name }) {
  const max = Number(supplier_max_price);
  if (["mayi", "yangcong"].includes(plat_name)) {
    return Math.floor(max);
  }
  return roundToHalf(
    max,
    ONE_STEP_PLAT_LIST.includes(plat_name) ? 0.1 : 0.5,
    "down"
  );
}

/**
 * 超限处理（本地开关 `isOverrunOffer`）
 *
 * @returns {Promise<number|null>} 允许报价则返回调整后的价格；不允许报价返回 null
 */
export async function handleOverrunCheck({
  price,
  supplier_max_price,
  plat_name,
  logger
}) {
  if (price <= Number(supplier_max_price)) return price;
  const isOverrunOfferEnabled =
    window.localStorage.getItem("isOverrunOffer") === "1";
  if (!isOverrunOfferEnabled) {
    logger?.errorSave?.(
      `最终报价${price}超过平台限价${supplier_max_price}，超限报价处于关闭状态不进行报价`
    );
    return null;
  }
  const adjusted = adjustToMaxPrice({ price, supplier_max_price, plat_name });
  logger?.infoSave?.("调整最终报价为平台限价四舍五入去整");
  return adjusted;
}

/**
 * 获取平台手续费率（统一费率来源，支持守兔按 needInvoice 分档）
 *
 * 规则：
 * - `NO_FEE_PLAT_LIST` 命中平台：0（免手续费，如 haha / mahua）
 * - 守兔（shoutu）：按订单 `needInvoice` 分档——1→1%，0/缺失→6%（保守，避免少收）
 * - 洋葱（yangcong）：2%
 * - 其他平台：默认 1%
 *
 * @param {Object} order - 订单对象（从中取 plat_name / needInvoice 等字段）
 * @returns {number} 手续费率（0~1）
 */
export function getPlatFeeRate(order) {
  const plat_name = order?.plat_name;
  // 免手续费平台优先
  if (NO_FEE_PLAT_LIST.includes(plat_name)) return 0;
  // 守兔按 needInvoice 分档：1→1%，0/缺失→6%（保守，避免少收）
  if (plat_name === "shoutu") {
    return Number(order?.needInvoice) === 1 ? 0.01 : 0.06;
  }
  // 洋葱 2%
  if (plat_name === "yangcong") return 0.02;
  // 默认 1%
  return 0.01;
}

/**
 * 计算「秒单/抢单提醒」口径的预计利润（麻花、票圣、无秒单接口平台共用单一实现）
 *
 * 公式：预计利润 = (报价 + 奖励 - 成本 - 手续费) × 票数
 *
 * ## 为什么抽到这里
 * 麻花/票圣适配器的 `_getProfit` 与 `grabHint.js` 原本各写一份，2026-12-16 评审发现两份已经
 * 静默漂移（grabHint 多了 cost_price 守卫、ticket_num 做了 Number 兜底）。统一到本函数，
 * 后续调整口径只改一处。
 *
 * ## 守卫说明（与原 `_getProfit` 的差异，均为修复而非行为回退）
 * - `cost_price` 缺失/非数字：原实现 `addDecimal(cost_price, ...)` 会对 `undefined` 抛
 *   `[DecimalError] Invalid argument`，导致 submitOffer 整单抛错、报价失败；此处返回 NaN。
 * - `cost_price = 0` 合法：零成本单本身有利润，不拦截（原 grabHint 的 `<= 0` 会误拦）。
 * - `offer_end_amount` 缺失/非数字：原实现同样会抛 DecimalError；此处返回 NaN。
 * - `ticket_num` 缺失/非数字：返回 NaN（与旧实现 `* undefined` 的 NaN 比较恒为 false 一致）。
 * - `null` / `""` 一律按缺失处理：`Number(null)` 与 `Number("")` 都得 0 且 isFinite，
 *   不显式拦会被误当成"报价/成本为 0"参与计算。
 * - 非法输入必须返回 NaN 而不是 0：0 是合法利润值，阈值 "0"/负数时若返回 0 会被误判为
 *   达标（误推提醒、误置 isDirectGetOrder=1）。
 *
 * @param {Object} offerRule - 报价规则（含 cost_price / offer_end_amount）
 * @param {Object} order - 订单（含 plat_name / rewards / ticket_num / needInvoice）
 * @returns {number} 预计利润；关键入参缺失或非法时返回 NaN
 */
export function calcGrabProfit(offerRule, order) {
  if (!offerRule || !order) return NaN;
  const { cost_price, offer_end_amount } = offerRule;
  const { rewards = 0, ticket_num } = order;

  // null / "" 按缺失处理（Number 均为 0 且 isFinite，需显式拦）
  if (cost_price == null || cost_price === "") return NaN;
  if (offer_end_amount == null || offer_end_amount === "") return NaN;
  if (ticket_num == null || ticket_num === "") return NaN;

  const cost = Number(cost_price);
  const price = Number(offer_end_amount);
  const ticketNum = Number(ticket_num);
  if (!Number.isFinite(cost) || cost < 0) return NaN;
  if (!Number.isFinite(price) || price < 0) return NaN;
  if (!Number.isFinite(ticketNum) || ticketNum <= 0) return NaN;

  // 手续费（统一走 getPlatFeeRate：免手续费名单 + 默认 1%，后续平台分档扩展只改一处）
  const feeRate = getPlatFeeRate(order);
  const shouxufei = mulDecimal(price, feeRate);
  const rewardPrice = rewards > 0 ? (price * 100 * rewards) / 10000 : 0;
  return (
    subDecimal(addDecimal(price, rewardPrice), addDecimal(cost, shouxufei)) *
    ticketNum
  );
}

/**
 * 计算手续费/奖励/真实成本/最大可接受成本等通用数值
 *
 * 说明：
 * - 手续费率统一走 `getPlatFeeRate(order)`（支持守兔按 needInvoice 分档 + 洋葱 2% + 免手续费名单 + 默认 1%）
 * - 返回的 `maxCostPrice` 用于后续“券类型过滤（成本必须 < maxCostPrice 才有利润）”
 *
 * @param {Object} params
 * @param {number} params.adjustedPrice
 * @param {number} params.cost_price
 * @param {number} params.rewards - 0~100
 * @param {Object} params.order - 订单对象（从中取 plat_name / needInvoice 用于费率判断）
 * @param {Object} [params.logger]
 * @returns {{
 *  shouxufei:number,
 *  rewardPrice:number,
 *  pay_cost_price:number,
 *  real_cost_price:string,
 *  expectProfit:string,
 *  maxCostPrice:number
 * }}
 */
export function calcOfferCostProfitParts({
  adjustedPrice,
  cost_price,
  rewards,
  order,
  logger
}) {
  // 费率统一走 getPlatFeeRate(order)（支持守兔分档 + 洋葱 2% + 免手续费名单 + 默认 1%）
  const plat_name = order?.plat_name;
  const feeRate = getPlatFeeRate(order);
  let shouxufei = mulDecimal(Number(adjustedPrice || 0), feeRate);

  const rewardPrice =
    rewards > 0 ? (Number(adjustedPrice || 0) * 100 * rewards) / 10000 : 0;
  const pay_cost_price = Number(cost_price || 0) + Number(shouxufei || 0);
  const real_cost_price = (pay_cost_price - rewardPrice).toFixed(2);
  const expectProfit = (
    Number(adjustedPrice || 0) - Number(real_cost_price)
  ).toFixed(2);

  const maxCostPrice =
    (Number(adjustedPrice || 0) * 1000 +
      rewardPrice * 1000 -
      Number(shouxufei || 0) * 1000) /
    1000;

  logger?.infoSave?.("calcOfferCostProfitParts", {
    adjustedPrice,
    cost_price,
    rewards,
    plat_name,
    feeRate,
    shouxufei,
    rewardPrice,
    pay_cost_price,
    real_cost_price,
    expectProfit,
    maxCostPrice
  });

  return {
    feeRate,
    shouxufei,
    rewardPrice,
    pay_cost_price,
    real_cost_price,
    expectProfit,
    maxCostPrice
  };
}
