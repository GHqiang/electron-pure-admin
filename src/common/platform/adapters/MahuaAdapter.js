// 麻花平台适配器
// 实现麻花平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import mahuaApi from "@/api/mahua-api.js";
import {
  subDecimal,
  addDecimal,
  mulDecimal,
  mockDelay,
  generateTicketImage,
  uploadBlobImage,
  sendWxPusherMessage
} from "@/utils/utils.js";
import { getPlatFeeRate } from "../../autoTicket/buyTicket/common/offerHelper.js";

/**
 * 麻花平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 确认接单 confirmOrder/doConfirmOrder：**本类重写 doConfirmOrder**。原 platManage.js
 *   的 startDeliver() 方法里 mahua 分支（调用 confirmOrder API，参数 { orderId }）
 *   真正生效，之前占位版本是迁移前的遗留说法。
 * - 解锁座位 unlockSeat：**本类重写**。原 unlockSeat 方法体内对 mahua 的特殊语义是
 *   "根本不调用解锁 API"——若 order.lockseat 为空，调用 queryOrderInfo 补齐座位信息并
 *   写回 order.lockseat，然后**始终**返回"麻花订单无需解锁"。这个语义不能只靠
 *   features.unlockBeforeTicket:false 表达（那样会跳过查询补齐座位信息这一步，导致
 *   lockseat 永远拿不到真实座位），必须重写本方法；此判断位于原 unlockSeat 方法体内，
 *   重试时会重新执行。原路由层（unlockSeatByPlat）确认接单后还有 1 秒延迟——只在
 *   首次确认接单后执行一次、不随解锁重试重复，已改放到 doConfirmOrder 末尾
 *   （与 haha/sheng/shoutu 同理，不在 unlockSeat 内重复）。
 * - 提交取票码 submitTicketCode：覆盖 _buildSubmitTicketParams 钩子（需要先生成/上传
 *   取票码图片，上传失败即中止；原 config 的 submitParams 里 url 硬编码为空字符串，
 *   完全遗漏了图片上传环节）。
 */
export default class MahuaAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("mahua", mahuaApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList({
        pageNum: 1,
        pageLimit: 300,
        ...params
      });
      return res?.rtnData || [];
    } catch (error) {
      this.logger.errorSave("获取待报价订单列表异常", { error });
      return [];
    }
  }

  // 接单详情
  async orderDetail(params) {
    try {
      const res = await this.api.queryOrderInfo(params);
      return res?.rtnData;
    } catch (error) {
      this.logger.errorSave("麻花获取接单详情异常", { error });
      return;
    }
  }

  /**
   * 与旧版 useMahuaOffer.getProfit 一致：计算预计利润，用于 isDirectGetOrder
   */
  _getProfit(offerRule, order) {
    if (!offerRule || !order) return 0;
    const { cost_price, offer_end_amount } = offerRule;
    const { rewards = 0, ticket_num } = order;
    // 手续费（统一走 getPlatFeeRate：免手续费名单 + 默认 1%，后续平台分档扩展只改一处）
    const feeRate = getPlatFeeRate(order);
    let shouxufei = mulDecimal(Number(offer_end_amount || 0), feeRate);
    const rewardPrice =
      rewards > 0 ? (offer_end_amount * 100 * rewards) / 10000 : 0;
    return (
      subDecimal(
        addDecimal(offer_end_amount, rewardPrice),
        addDecimal(cost_price, shouxufei)
      ) * ticket_num
    );
  }

  /**
   * 提交报价
   * 若 params 为 config 传入的 { order_id, price, offerRule, order }，则转换为接口所需 putOrderId、biddingPrice、isDirectGetOrder
   * @param {Object} params - 报价参数
   * @param {Object} [options] - 可选，{ logger?: Logger } 传入则使用调用方 logger
   * @returns {Promise<Object>} 提交结果
   */
  async submitOffer(params, options = {}) {
    const log = this._getLogger(options);
    try {
      let apiParams = params;
      if (
        params &&
        params.order_id != null &&
        params.offerRule != null &&
        params.order != null
      ) {
        apiParams = {
          putOrderId: params.order_id,
          biddingPrice: params.price,
          isDirectGetOrder: 0
        };
        const minGrabProfitValue =
          typeof window !== "undefined"
            ? window.localStorage?.getItem("minGrabProfit")
            : null;
        if (minGrabProfitValue) {
          const expectProfit = this._getProfit(params.offerRule, params.order);
          if (Number(expectProfit) >= Number(minGrabProfitValue)) {
            apiParams.isDirectGetOrder = 1;
          }
        }
      }
      log.infoSave("提交报价参数", apiParams);

      if (this.isTestOrder) {
        log.infoSave("测试单暂不进行报价", { params: apiParams });
        return { code: 1, msg: "测试单" };
      }

      const res = await this.api.submitOffer(apiParams);
      log.infoSave("提交报价返回", res);
      return res;
    } catch (error) {
      log.errorSave("提交报价异常", { error, params });
    }
  }

  /**
   * 获取待出票订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchTicketOrderList(params = {}) {
    try {
      const res = await this.api.stayTicketingList({
        pageNo: 1,
        pageSize: 10,
        tag: "0",
        ...params
      });
      return res?.rtnData || [];
    } catch (error) {
      this.logger.errorSave("获取待出票订单列表异常", { error });
      return [];
    }
  }

  /**
   * 确认接单（麻花平台需要确认接单）
   * 迁移自 platManage.js 的 startDeliver() 方法里 mahua 分支。
   * @param {Object} _order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 接单结果
   */
  async doConfirmOrder(_order, options = {}) {
    const log = this._getLogger(options);
    console.warn("麻花准备接单", { orderId: _order?.id });
    let res;
    try {
      const params = { orderId: _order?.id };
      log.infoSave("确认接单参数", { params });
      res = await this.api.confirmOrder(params);
      log.infoSave("确认接单返回", res);
    } catch (error) {
      log.errorSave("确认接单异常", { error });
    }
    // 对齐旧实现：startDeliver 内部吞异常，路由层无论接单成败都会延时 1 秒再解锁
    await mockDelay(1);
    return res;
  }

  /**
   * 解锁座位（覆盖基类 unlockSeat）
   * 迁移自 platManage.js 的 unlockSeat() 方法体内对 mahua 的特殊语义：根本不调用解锁
   * API；若 order.lockseat 为空，查询 queryOrderInfo 补齐座位信息并写回
   * order.lockseat，然后始终返回"麻花订单无需解锁"。
   * @param {Object} order - 订单信息
   * @param {number} [retryCount] - 未使用（本平台不走基类重试逻辑）
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 固定返回 { msg: "麻花订单无需解锁" }
   */
  async unlockSeat(order, retryCount = null, options = {}) {
    const log = this._getLogger(options);
    if (retryCount === null) {
      retryCount = this.config.features.unlockRetry?.maxAttempts ?? 3;
    }
    try {
      if (!order?.lockseat) {
        const res = await this.api.queryOrderInfo({ getOrderId: order?.id });
        const buySeats = res?.rtnData?.buySeats;
        log.infoSave("麻花接单后获取座位信息返回", res);
        if (order) {
          order.lockseat = buySeats?.split(",").join(" ");
        }
      }
      return { msg: "麻花订单无需解锁" };
    } catch (error) {
      // 对齐旧行为：queryOrderInfo 异常在原内层 unlockSeat 的 try 内，会进 trial 重试、
      // 耗尽返回 undefined 走转单；委托基类统一处理
      return this.handleUnlockError(error, order, retryCount, options);
    }
  }

  /**
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 mahua 分支：先生成取票码图片并
   * 上传，上传失败即中止（与蚂蚁一致）。
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object, result?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const log = this._getLogger(options);
    const blob = await generateTicketImage({ ...order, qrcode });
    const fileUrl = await uploadBlobImage({
      blob,
      url: "https://openapi.quanma51.com/api/user-server/user/common/img/uploadAndIdentify",
      params: {},
      plat_name: "mahua",
      logger: log
    });
    if (!fileUrl) {
      log.infoSave("麻花获取取票码图片失败,需手动上传");
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "麻花获取取票码图片失败,需手动上传",
        failReason: "麻花获取取票码图片失败,需手动上传"
      });
      return {
        result: { code: 1, msg: "麻花获取取票码图片失败,需手动上传" }
      };
    }
    // 与 platManage 原始分支一致：lockseat 不做降级，为空时让 .split 抛错走外层 catch
    const seats = order.lockseat.split(" ");
    return {
      params: {
        getOrderId: order.id,
        imgInfo: [
          {
            url: fileUrl,
            info: qrcode,
            code: qrcode.split("|")?.[1] || "",
            ticketPassword: "",
            getTicketType: 0,
            maySeats: seats.map(item => ({ show: true, maySeats: item })),
            realmaySeats: seats.map(item => ({ show: true, maySeats: item })),
            seats,
            entryType: 0
          }
        ]
      }
    };
  }
}
