// 哈哈平台适配器
// 实现哈哈平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import hahaApi from "@/api/haha-api.js";
import {
  mockDelay,
  generateTicketImage,
  uploadBlobImage,
  sendWxPusherMessage
} from "@/utils/utils.js";
import md5 from "@/utils/md5.js";
import {
  HAHA_SEAT_INFO_LIST_PARAMS,
  normalizeHahaSeatInfo,
  refreshHahaSeatInfo
} from "../hahaSeat.js";

/**
 * 哈哈平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 确认接单 confirmOrder/doConfirmOrder：**本类重写 doConfirmOrder**。原 platManage.js
 *   的 startDeliver() 方法里 haha 分支（调用 confirmOrder API）真正生效，之前占位版本
 *   "确认接单功能待实现"的注释是迁移前的遗留说法。原路由层（unlockSeatByPlat）确认
 *   接单后还有「延迟2秒 + 刷新座位信息」，这两步**只在首次确认接单后执行一次，不随
 *   解锁重试重复**（核实 platManage.js 的 trial() 重试只重新调用 unlockSeat 本身，
 *   不重新执行路由层前置时序），因此吸收进本方法末尾，不能放进 unlockSeat 里。
 * - 解锁座位 unlockSeat：无特殊语义，由基类通用实现 + unlockParams 承载。
 * - 刷新订单座位 refreshOrderSeat：**本类重写**（覆盖基类默认空实现）。被两处调用：
 *   ① doConfirmOrder 末尾（首次确认接单后自动刷新一次）；② BaseBuyTicket.js 的
 *   重新出票/测试单路径（lockseat 为空时单独调用，不经过 confirmOrder）。
 * - 提交取票码 submitTicketCode：覆盖 _buildSubmitTicketParams 钩子（原因见下方实现，
 *   涉及图片生成/上传、多座位 info 数组构造、MD5 图片指纹，上传失败需提前中止）。
 */
export default class HahaAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("haha", hahaApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    try {
      const res = await this.api.queryStayOfferList({
        limit: 200,
        ...params
      });
      return res?.data || [];
    } catch (error) {
      this.logger.errorSave("获取待报价订单列表异常", { error });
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
   * 获取待出票订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchTicketOrderList(params = {}) {
    try {
      const res = await this.api.stayTicketingList({
        // 分页键为 current（与网页端一致）；此前重构误写为 pageNo，服务端忽略后只返回第 1 页
        current: 1,
        pageSize: 10,
        total: 0,
        tab: 0,
        type: 1,
        mold: 1,
        ...params
      });
      return res?.data || [];
    } catch (error) {
      this.logger.errorSave("获取待出票订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 确认接单（哈哈平台需要确认接单）
   * 迁移自 platManage.js 的 startDeliver() 方法里 haha 分支，确认接单成功后，
   * 原路由层（unlockSeatByPlat）紧接着会「延迟2秒 + 刷新座位信息」——这两步只在
   * 首次确认接单后执行一次，不随解锁重试重复，因此放在本方法末尾，而不是 unlockSeat
   * 里（否则每次解锁重试都会多付出一次延迟和一次座位查询，是不必要的新增副作用）。
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 接单结果
   */
  async doConfirmOrder(order, options = {}) {
    const log = this._getLogger(options);
    let res;
    try {
      const params = { bid: order?.bid };
      log.infoSave("确认接单参数", { params });
      res = await this.api.confirmOrder(params);
      log.infoSave("确认接单返回", res);
    } catch (error) {
      log.errorSave("确认接单异常", { error });
    }
    // 对齐旧实现：startDeliver 内部吞异常，路由层无论接单成败都会先延时 2 秒再刷新座位；
    // 刷新本身失败也只记日志（旧实现里它抛错会被路由 catch 吞掉，解锁仍会继续）。
    await mockDelay(2);
    try {
      await this.refreshOrderSeat(order, options);
    } catch (error) {
      log.errorSave("刷新订单座位异常", { error });
    }
    return res;
  }

  /**
   * 刷新哈哈订单座位信息（覆盖基类 refreshOrderSeat 钩子）
   * 迁移自 platManage.js 的 refreshOrderSeat() 方法（仅对 haha 生效的通用逻辑）。
   * 哈哈座位在确认接单后才由平台回填 seatInfo，解锁前需先刷新一次；若 order.lockseat
   * 已有值则跳过（避免重复请求）。刷新结果直接写回 order.lockseat（与原逻辑一致，
   * 原逻辑写回 this.order.lockseat，这里 order 就是同一个订单对象引用）。
   * 本方法有两个调用入口：① doConfirmOrder 末尾（首次确认接单后自动刷新一次）；
   * ② BaseBuyTicket.js 的重新出票/测试单路径（lockseat 为空时单独调用，不经过
   * confirmOrder）——两条路径互不影响，方法内部的"已有值则跳过"保证不会重复刷新。
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<string>} 刷新后的 lockseat（可能为空串）
   */
  async refreshOrderSeat(order, options = {}) {
    const log = this._getLogger(options);
    if (String(order?.lockseat || "").trim()) {
      return order.lockseat;
    }
    const orderNumber = order?.order_number;
    const { seatInfo, attempts } = await refreshHahaSeatInfo({
      fetchList: () =>
        this.api.stayTicketingList(HAHA_SEAT_INFO_LIST_PARAMS, {
          timeout: 8 * 1000
        }),
      orderNumber
    });
    const lockseat = normalizeHahaSeatInfo(seatInfo);
    if (lockseat) {
      order.lockseat = lockseat;
    }
    log.infoSave("哈哈座位刷新结果", {
      order_number: orderNumber,
      seatInfo,
      lockseat,
      attempts
    });
    return order.lockseat || "";
  }

  /**
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 haha 分支：先生成取票码图片并
   * 上传，上传失败则提前中止（与蚂蚁一致）；成功后构造的 info 数组只有第一个座位
   * （inx===0）携带真实取票码/图片信息，其余座位的 info 项全部置空——这是哈哈接口的
   * 特殊约定，须原样保留，不能简化成每个座位都填真实信息。
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object, result?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const log = this._getLogger(options);
    const { bid, cinema_name, hall_name, film_name, show_time, lockseat } =
      order;
    const blob = await generateTicketImage({ ...order, qrcode });
    const fileUrl = await uploadBlobImage({
      blob,
      url: "https://hahapiao.cn/api/Synchro/upload",
      params: {
        orderId: order.id
      },
      plat_name: "haha",
      platformAccountId: this.platformAccountId,
      logger: log
    });
    if (!fileUrl) {
      log.infoSave("哈哈获取取票码图片失败,需手动上传");
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "哈哈获取取票码图片失败,需手动上传",
        failReason: "哈哈获取取票码图片失败,需手动上传"
      });
      return {
        result: { code: 1, msg: "哈哈获取取票码图片失败,需手动上传" }
      };
    }
    const imgIndex = md5.hex_md5(fileUrl); // 图片的md5值
    // 与 platManage 原始分支一致：lockseat 不做降级，为空时让 .split 抛错走外层 catch
    const seats = lockseat.split(" ");
    return {
      params: {
        oid: order.id,
        bid,
        seat: seats,
        info: seats.map((item, inx) => {
          if (inx === 0) {
            return {
              img: fileUrl || " ",
              num: qrcode.split("|")[0],
              code: qrcode.split("|")[1],
              imgIndex,
              seat: seats,
              comparison: {
                movie: film_name,
                movieStatus: 1,
                showTime: show_time,
                showTimeStatus: 1,
                seat: seats,
                seatStatus: 1,
                cinema: cinema_name,
                cinemaStatus: 1,
                hall: hall_name,
                hallStatus: 1
              }
            };
          }
          return { img: "", num: "", code: "", imgIndex: null };
        }),
        seat_type: 0,
        ticket_type: 1,
        recogniseSeat: seats.map(item => ({
          oldSeat: item,
          newSeat: item,
          imgIndex
        }))
      }
    };
  }
}
