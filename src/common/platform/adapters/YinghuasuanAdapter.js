// 影划算平台适配器
// 实现影划算平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import yinghuasuanApi from "@/api/yinghuasuan-api.js";
import { generateTicketImage, uploadBlobImage } from "@/utils/utils.js";
import { maybeNotifyGrabHint } from "./grabHint.js";

/**
 * 影划算平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 解锁座位 unlockSeat：**本类重写**。原 platManage.js 的 unlockSeatByPlat（路由层）
 *   对影划算有一个订单级前置判断——仅当 order.is_lock_seat == 1 时才真正调用解锁 API，
 *   否则直接返回"订单无需解锁"，不调用任何接口。该判断不在 unlockSeat 方法体内，而在
 *   路由层，按设计 unlockSeatByPlat 整体不迁移，故必须把这个判断补到 Adapter 的
 *   unlockSeat 里，否则步骤2切换调用点后这个判断会永久丢失、变成影划算订单一律解锁。
 * - 提交取票码 submitTicketCode：覆盖 _buildSubmitTicketParams 钩子（原因见下方实现，
 *   需要先生成并上传取票码图片，上传失败时不中止、用空格占位继续提交——与蚂蚁"失败即
 *   中止"不同）。
 * - 转单 transferOrder：由基类通用实现 + transferParams 承载，但发现 transferParams
 *   原来写成 `reason || "座位被占"` 会让传入的 reason 生效，而 platManage.js 原始分支
 *   对影划算是硬编码 "座位被占"、完全忽略调用方传入的 reason，需修正 config 对齐。
 * - 需要确认接单 confirmOrder(params)：已存在的方法属于报价/拉单阶段确认接单
 *   （由 YinghuasuanOrderFetcher 调用），与本次出票流程整改范围（platManage.js 的
 *   startDeliver）无关，不受本次改动影响，不涉及 needConfirmOrder。
 */
export default class YinghuasuanAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("yinghuasuan", yinghuasuanApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList(params);
      return res?.data || [];
    } catch (error) {
      this.logger.errorSave("获取待报价订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 获取待确认订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchStayConfirmList(params = {}) {
    try {
      const res = await this.api.queryStayConfirmList(params);
      const list = res?.data || [];
      // type:订单类型，invitation表示竞价成功的订单。intention表示意向订单，属于各种承包获得的订单
      return list.filter(item => item.type === "invitation");
    } catch (error) {
      this.logger.errorSave("获取待确认订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 确认接单（报价/拉单阶段，竞价成功后确认该邀约单，由 YinghuasuanOrderFetcher 调用）
   * 注意：本类 confirmOrder(params) 是报价阶段签名，会覆盖基类 confirmOrder(order, options)；
   * 与 LierenAdapter 同理，这是安全的——原 platManage.js 的 startDeliver 没有 yinghuasuan
   * 分支，出票流程侧不会按基类语义调用 confirmOrder(order)，故不会触发冲突。
   * @param {Object} params - 确认接单参数 { type: "invitation", in_id: xxx }
   * @returns {Promise<Object>} 确认结果
   */
  async confirmOrder(params) {
    try {
      const res = await this.api.confirmOrder({
        type: "invitation",
        in_id: params.in_id
      });
      return res;
    } catch (error) {
      this.logger.errorSave("确认接单异常", { error, params });
      return { error };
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
    // 秒单条件判断附加字段，剔除后再发给接口；提前到 try 外解构，
    // 让 catch 分支也能只记接口参数（order/offerRule 是整单对象，不入日志）
    const { offerRule, order, ...apiParams } = params || {};
    try {
      log.infoSave("提交报价参数", apiParams);

      if (this.isTestOrder) {
        log.infoSave("测试单暂不进行报价", { params: apiParams });
        return { code: 1, msg: "测试单" };
      }

      const res = await this.api.submitOffer(apiParams);
      log.infoSave("提交报价返回", res);
      // 无秒单接口：利润达标时推微信提醒人工抢单（不阻塞、异常内部已吞掉）
      void maybeNotifyGrabHint(offerRule, order, log);
      return res;
    } catch (error) {
      log.errorSave("提交报价异常", { error, params: apiParams });
    }
  }

  /**
   * 解锁座位（覆盖基类 unlockSeat）
   * 迁移自 platManage.js 的 unlockSeatByPlat() 路由层对影划算的前置判断：
   * 仅当 order.is_lock_seat == 1 时才真正解锁，否则直接返回"订单无需解锁"。
   * @param {Object} order - 订单信息
   * @param {number} [retryCount] - 剩余重试次数；未传入时取平台配置
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 解锁结果
   */
  async unlockSeat(order, retryCount = null, options = {}) {
    if (order?.is_lock_seat != 1) {
      return { msg: "订单无需解锁" };
    }
    return super.unlockSeat(order, retryCount, options);
  }

  /**
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 yinghuasuan 分支：先生成取票码
   * 图片并上传，取得 fileUrl；上传失败（blob 为空或上传无返回）时**不中止**，
   * 直接用 fileUrl || " " 占位继续提交——这点与蚂蚁的"失败即中止"不同，须原样保留。
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const log = this._getLogger(options);
    const blob = await generateTicketImage({ ...order, qrcode });
    let fileUrl = "";
    if (blob) {
      fileUrl = await uploadBlobImage({
        blob,
        url: "https://up-hub-img.yinghuasuan.com/api/upload_img",
        params: {
          event: "order",
          event_data: order.order_sn
        },
        plat_name: "yinghuasuan",
        platformAccountId: this.platformAccountId,
        logger: log
      });
    }
    return {
      params: {
        order_sn: order.order_sn,
        ticket_code: qrcode,
        ticket_image: fileUrl || " ",
        // 与 platManage 原始分支一致：lockseat 不做降级，为空时让 .split 抛错走外层 catch
        real_seat_no: order.lockseat.split(" ").join(","),
        entry_method: 0
      }
    };
  }
}
