import { dualRun } from "@/common/core/dualPolicy";
// 蚂蚁平台适配器
// 实现蚂蚁平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import mayiApi from "@/api/mayi-api.js";
import { generateTicketImage, uploadBlobImage, sendWxPusherMessage } from "@/utils/utils.js";
import md5 from "@/utils/md5.js";

/**
 * 蚂蚁平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 解锁座位 unlockSeat / 转单 transferOrder：由基类通用实现 + platform-config.mayi 的
 *   unlockParams/transferParams 承载，已核实与原 platManage.js 的 mayi 分支逐字一致。
 * - 提交取票码 submitTicketCode：复用基类的通用前后置逻辑（仅取票码模式短路、异常统一
 *   格式化与 flag===2 错误回写），**仅覆盖 _buildSubmitTicketParams 钩子**，不使用
 *   platform-config 的 submitParams 配置
 *   （该配置的 picUrl 硬编码为空字符串，与原逻辑严重不符——原逻辑需要先生成取票码图片、
 *   带 MD5 签名上传到蚂蚁图床换取真实 picUrl，上传失败要提前中止整个提交流程）。见下方实现。
 * - 申请换座 applyChangeSeat：本类不单独实现，走基类默认实现——复刻旧 platManage 对
 *   "无 applySeatChange 接口平台"的行为（记降级日志 + 推送 + 返回 false）。
 */
export default class MayiAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("mayi", mayiApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * 兼容接口返回 res.data / res.records / res 为数组的情况
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList(params);
      if (dualRun && !Array.isArray(res?.data)) throw new Error("蚂蚁报价列表无效");
      const list = res?.data || [];
      console.log("蚂蚁获取待报价列表返回", list);
      return list;
    } catch (error) {
      this.logger.errorSave("获取待报价订单列表异常", {
        error,
        tip: "请检查队列管理页是否已设置蚂蚁的「平台Token」「平台子Token」「平台userUUID」并保存后重新一键启动"
      });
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
      if (dualRun && !Array.isArray(res?.data)) throw new Error("蚂蚁待出票列表无效");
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
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 mayi 分支（整改说明见
   * doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）。
   * 与基类/其它平台的纯参数映射不同：蚂蚁需要先生成取票码图片、带 MD5 签名上传到
   * 蚂蚁图床换取真实 picUrl，上传失败时提前中止、不继续提交，因此不能用
   * platform-config 的 submitParams 配置表达，故覆盖此钩子而不是整个 submitTicketCode
   * ——这样仍能复用基类的「仅取票码模式」短路判断和统一异常处理（flag===2 错误回写等）。
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object, result?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const log = this._getLogger(options);
    const priKey = this.getPlatformCredential(
      "subToken",
      dualRun ? "" : localStorage.getItem("mayiPlatSubToken")
    );
    const merCode = this.getPlatformCredential(
      "userUUID",
      dualRun ? "" : localStorage.getItem("mayiPlatUserUUID")
    );
    if (dualRun && (!priKey || !merCode || !this.platformAccountId)) throw new Error("缺少出票平台凭据");
    const blob = await generateTicketImage({ ...order, qrcode });

    let uploadParams = {
      tradeno: order.order_number,
      merCode,
      time: Math.floor(Date.now() / 1000).toString(), // 秒级时间戳
      v: "1.0" // 接口版本
    };
    const sortedKeys = Object.keys(uploadParams).sort();
    let signStr = "";
    for (const key of sortedKeys) {
      if (key !== "sign") {
        signStr += `${key}=${uploadParams[key]}&`;
      }
    }
    signStr = signStr.slice(0, -1);
    uploadParams.sign = md5.hex_md5(signStr + priKey);

    const fileUrl = await uploadBlobImage({
      blob,
      url: "https://piao.mayiufu.com/open/api/order/uploadPicture",
      params: uploadParams,
      plat_name: "mayi",
      platformAccountId: this.platformAccountId,
      logger: log
    });
    if (!fileUrl) {
      log.infoSave("蚂蚁获取取票码图片失败,需手动上传");
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "蚂蚁获取取票码图片失败,需手动上传",
        failReason: "蚂蚁获取取票码图片失败,需手动上传"
      });
      return {
        result: { code: 1, msg: "蚂蚁获取取票码图片失败,需手动上传" }
      };
    }

    return {
      params: {
        tradeno: order.order_number,
        ticketCode: JSON.stringify([
          { picUrl: fileUrl || "", ticketCode: qrcode }
        ])
      }
    };
  }
}
