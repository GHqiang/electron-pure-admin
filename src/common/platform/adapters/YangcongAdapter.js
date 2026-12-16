// 洋葱平台适配器
// 实现洋葱平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import yangcongApi from "@/api/yangcong-api.js";

/**
 * 洋葱平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 解锁座位 unlockSeat / 提交取票码 submitTicketCode / 转单 transferOrder：
 *   由基类通用实现 + platform-config.yangcong 的 unlockParams/submitParams/transferParams
 *   承载，已逐字核对与原 platManage.js 的 yangcong 分支完全一致，无需任何改动。
 * - 申请换座 applyChangeSeat：本类不单独实现，走基类默认实现——复刻旧 platManage 对
 *   "无 applySeatChange 接口平台"的行为（记降级日志 + 推送 + 返回 false）。
 */
export default class YangcongAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("yangcong", yangcongApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList(params);
      return res?.data?.records || [];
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
}
