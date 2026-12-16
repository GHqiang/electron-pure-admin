// 猎人平台适配器
// 实现猎人平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import lierenApi from "@/api/lieren-api.js";
import { sendWxPusherMessage, formatErrInfo } from "@/utils/utils.js";

/**
 * 猎人平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 解锁座位 unlockSeat：猎人无 startDeliver 前置（非5个耦合平台），
 *   直接由基类通用实现 + platform-config.lieren 的 unlockParams/unlockRetry 承载，
 *   行为等同原 platManage.unlockSeatByPlat 的 lieren 分支（含3次×3秒试错重试、失败返回undefined走转单）。
 * - 提交取票码 submitTicketCode：基类通用实现 + submitParams（qpm/yzm/ticket_type:2），
 *   仅取票码拦截、异常返回{error}、flag=2记录更新等通用行为已在基类对齐旧逻辑。
 * - 转单 transferOrder：基类通用实现 + transferParams（order_number/confirm:1），
 *   仅取票码不转单、成功/异常推送、返回{transfer_fee}均已在基类对齐旧逻辑。
 * - 确认接单：出票流程对猎人无需调用（原 platManage.startDeliver 无 lieren 分支）；
 *   注意本类 confirmOrder(params) 是报价阶段签名，会覆盖基类 confirmOrder(order, options)，
 *   出票侧勿按基类约定对猎人调用 confirmOrder(order)。
 * - 申请换座 applyChangeSeat：见下方方法（迁移自 platManage 同名方法 lieren 分支）。
 */
export default class LierenAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("lieren", lierenApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList(params);
      if (this.__pullOwnerWrapped && !Array.isArray(res?.data)) {
        throw new Error("猎人拉单返回缺少订单数组");
      }
      return res?.data || [];
    } catch (error) {
      this.logger.errorSave("获取待报价订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 获取待出票订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchTicketOrderList(params = {}) {
    try {
      const res = await this.api.stayTicketingList(params);
      if (this.__pullOwnerWrapped && !Array.isArray(res?.data)) {
        throw new Error("猎人拉单返回缺少订单数组");
      }
      return res?.data || [];
    } catch (error) {
      this.logger.errorSave("获取待出票订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 提交报价
   * @param {Object} params - 报价参数
   * @returns {Promise<Object>} 提交结果
   */
  async submitOffer(params, options = {}) {
    const log = this._getLogger(options);
    try {
      log.infoSave("提交报价参数", params);

      if (this.isTestOrder) {
        log.infoSave("测试单暂不进行报价", { params });
        return { code: 1, msg: "测试单" };
      }

      const res = await this.api.submitOffer(params);
      log.infoSave("提交报价返回", res);
      return res;
    } catch (error) {
      log.errorSave("提交报价异常", { error, params });
    }
  }

  /**
   * 确认接单
   * @param {Object} params - 确认接单参数 { order_number: order_number }
   * @returns {Promise<Object>} 确认结果
   */
  async confirmOrder(params, options = {}) {
    const log = this._getLogger(options);
    try {
      log.infoSave("确认接单参数", params);

      if (this.isTestOrder) {
        log.infoSave("测试单暂不进行确认接单", { params });
        return { code: 1, msg: "测试单暂不进行确认接单" };
      }

      const res = await this.api.confirmOrder(params);
      log.infoSave("确认接单返回", res);
      return res;
    } catch (error) {
      log.errorSave("确认接单异常", { error, params });
      // 重新抛出异常，确保上游 BaseOrderFetcher.sendNewOrderMsg 的重试逻辑能够生效
      throw error;
    }
  }

  /**
   * 申请换座
   * 迁移自 platManage.js 的 applyChangeSeat() 方法里 lieren 分支（整改说明见
   * doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<boolean|Object>} true=申请成功，false=申请失败/不允许换座，
   *   { retryLock: true }=原座可能已释放建议重新锁座
   */
  async applyChangeSeat(order, options = {}) {
    const log = this._getLogger(options);
    // 仅取票码模式：整单不碰平台，锁座失败也不申请换座（否者平台会介入换座/取消）
    if (order?.onlyTicketCode) {
      log?.info?.("仅取票码模式：跳过申请换座");
      return false;
    }
    try {
      const params = { order_number: order.order_number };
      log.infoSave("申请换座入参", params);
      const res = await this.api.applySeatChange(params);
      log.infoSave("申请换座返回", res);
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "订单已申请换座，请关注换座结果，如有问题及时手动介入处理",
        failReason: "已发起换座申请，等待平台处理"
      });
      return true;
    } catch (error) {
      // 猎人返回"有原座"：表示原座当前可锁（之前锁失败可能是座位被临时占用，现已释放）
      // 此时不应转单，应重新锁座继续出票流程
      const errMsg = formatErrInfo(error);
      if (typeof errMsg === "string" && errMsg.includes("有原座")) {
        log.infoSave('申请换座返回"有原座"，原座可能已释放，建议重新锁座继续出票', { error });
        return { retryLock: true };
      }
      log.errorSave("降级-申请换座-异常", { error });
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "订单申请换座异常，请关注该订单，如有问题及时手动介入处理",
        failReason: "申请换座异常：" + formatErrInfo(error)
      });
      return false;
    }
  }
}
