// 省APP平台适配器
// 实现省APP平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import shengApi from "@/api/sheng-api.js";
import {
  mockDelay,
  sendWxPusherMessage,
  formatErrInfo
} from "@/utils/utils.js";
// 平台toke列表
import { platTokens } from "@/store/platTokens";
// 字典表（系统参数）
import { dictTable } from "@/store/dictTable";
const tokens = platTokens();
const dictStore = dictTable();

// 省平台发货规则（平台推送）：
// 接单(startDeliver)后需延迟再调发货(deliver)，接单后 10 秒内发货会失败(success=false)
// 是否等待由字典项 shengDeliverDelayEnable 控制：1-开启等待，未配置/其它值-关闭（兼容旧线上行为）
const SHENG_DELIVER_MIN_GAP = 10 * 1000; // 接单→发货最小间隔（毫秒）

/**
 * 省APP平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 确认接单 confirmOrder/doConfirmOrder：**本类重写 doConfirmOrder**，调用成功后把
 *   接单时刻写入 order.shengConfirmAt，供 _buildSubmitTicketParams 钩子据此计算是否
 *   需要等待"接单→发货"最小间隔；原路由层（unlockSeatByPlat）确认接单后还有 2 秒延迟
 *   ——只在首次确认接单后执行一次、不随解锁重试重复，已吸收进本方法末尾（与 haha 同理，
 *   不能放进 unlockSeat，否则每次解锁重试都会多付出一次延迟）。
 * - 解锁座位 unlockSeat：无特殊语义，由基类通用实现 + unlockParams 承载，已核对与
 *   platManage.js 的 sheng 分支一致。
 * - 提交取票码 submitTicketCode：覆盖 _buildSubmitTicketParams 钩子——提交前先按
 *   字典开关 shengDeliverDelayEnable 判断是否要等待最小间隔（10秒），这个异步等待
 *   逻辑无法用同步的 submitParams 配置表达。
 * - 转单 transferOrder：由基类通用实现 + transferParams 承载，transferParams 已修正
 *   为 reason 硬编码"价格过低无法出票"（不使用传入 reason）+ 随机 cancelReason
 *   （r1/r2/r3 等权随机），与原 platManage.js 一致。
 * - 申请换座 applyChangeSeat：**本类是10个平台里除 lieren 外唯一需要真正实现的**——
 *   sheng-api.js 有 applySeatChange；且有订单级前置拦截：仅 order.changeSeat === 0
 *   时才允许申请换座，否则直接返回 false，不调用任何 API。
 */
export default class ShengAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("sheng", shengApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表（按 count + 满页 20 翻页）
   *
   * 每页固定返回 20 条（传更大无效），按 count 翻页：
   *   - count 已确认为 status:"0" 过滤后的待报价总数（主判断依据）；
   *   - "满页 20"为辅：当前页 rows.length === 20 说明大概率还有下一页。
   *
   * 翻页终止条件（任一满足即停）：
   *   - 当前页 rows.length < 20（不满页=最后一页）
   *   - 已拉取条数 >= count
   *   - 达到 MAX_PAGE 保护上限（防 count 异常）
   *
   * 单页容错：每页独立 try/catch，某页失败时保留已拉数据降级返回，不再整轮返回 []。
   *
   * @param {Object} params - 查询参数（page 由翻页逻辑内部控制，外部传入将被覆盖）
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    const MAX_PAGE = 5; // 单轮最多拉 5 页 = 100 条，防 count 异常
    const PAGE_SIZE = 20; // 平台固定每页 20 条，传更大无效
    const allOrders = [];
    let page = 1;
    let count = 0;

    while (page <= MAX_PAGE) {
      try {
        const res = await this.api.queryStayOfferList({
          status: "0", // 0待报价订单，1已报价订单
          ...params,
          supplierCode: this.getPlatformCredential("token", params.supplierCode || tokens.shengToken),
          page // page 由翻页循环控制，覆盖外部传入
        });
        const list = res?.data?.rows || [];
        count = res?.data?.count ?? count;

        allOrders.push(...list);
        console.log(
          `[sheng] 翻页 page=${page}/${MAX_PAGE} 本页${list.length}条 累计${allOrders.length}条 count=${count}`
        );

        // 终止条件：当前页不满 / 已拉够 / 当前页为空
        // count>0 守卫：count 取不到时不用此条件，靠"满页判断"自然终止
        if (
          list.length < PAGE_SIZE ||
          (count > 0 && allOrders.length >= count) ||
          list.length === 0
        ) {
          break;
        }
        page++;
      } catch (error) {
        // 单页容错：失败时保留已拉数据降级返回，不再整轮返回 []
        this.logger.errorSave("获取待报价订单列表异常（翻页）", {
          error,
          page,
          pulled: allOrders.length,
          count
        });
        if (this.__pullOwnerWrapped && !allOrders.length) throw error;
        break;
      }
    }

    return allOrders;
  }

  /**
   * 提交报价
   * @param {Object} params - 报价参数
   * @param {Object} [options] - 可选，{ logger?: Logger } 传入则使用调用方 logger，便于日志统一上传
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
      const params1 = {
        page: 1,
        status: "2", // 2表示未接单的订单
        ...params,
        supplierCode: this.getPlatformCredential("token", params.supplierCode || tokens.shengToken)
      };
      const params2 = {
        page: 1,
        status: "5", // 5表示已接单的订单
        ...params,
        supplierCode: this.getPlatformCredential("token", params.supplierCode || tokens.shengToken)
      };

      const [res1, res2] = await Promise.allSettled([
        this.api.stayTicketingList(params1),
        this.api.stayTicketingList(params2)
      ]);

      if (this.__pullOwnerWrapped && res1.status === "rejected" && res2.status === "rejected") {
        throw res1.reason;
      }
      if (res1.status === "rejected" || res2.status === "rejected") {
        this.logger.errorSave("获取待出票订单列表异常（部分状态失败）", {
          pending: res1.status, accepted: res2.status
        });
      }
      const list1 =
        res1.status === "fulfilled" ? res1.value?.data?.rows || [] : [];
      const list2 =
        res2.status === "fulfilled" ? res2.value?.data?.rows || [] : [];

      // 合并两个列表并去重
      const combinedList = [...list1, ...list2];
      const list = combinedList.filter((item, index, self) => {
        return index === self.findIndex(t => t.code === item.code);
      });

      return list;
    } catch (error) {
      this.logger.errorSave("获取待出票订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 确认接单（省APP平台需要确认接单）
   * 迁移自 platManage.js 的 startDeliver() 方法里 sheng 分支，成功后记录接单时刻
   * 到 order.shengConfirmAt，供发货前计算最小等待间隔。原路由层（unlockSeatByPlat）
   * 确认接单后还有 2 秒延迟——只在首次确认接单后执行一次，不随解锁重试重复（核实
   * platManage.js 的 trial() 重试只重新调用 unlockSeat 本身），因此放在本方法末尾。
   * @param {Object} _order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 接单结果
   */
  async doConfirmOrder(_order, options = {}) {
    const log = this._getLogger(options);
    let res;
    try {
      const params = {
        orderCode: _order?.order_number,
        supplierCode: this.getPlatformCredential("token", _order?.supplierCode)
      };
      log.infoSave("确认接单参数", { params });
      res = await this.api.confirmOrder(params);
      if (res && _order) {
        _order.shengConfirmAt = Date.now();
      }
      log.infoSave("确认接单返回", res);
    } catch (error) {
      log.errorSave("确认接单异常", { error });
    }
    // 对齐旧实现：startDeliver 内部吞异常，路由层无论接单成败都会延时 2 秒再解锁
    await mockDelay(2);
    return res;
  }

  /**
   * 省平台「接单后延迟发货」是否开启（字典项 shengDeliverDelayEnable）
   * 字典值 1-开启；未配置/非 1/字典项停用均视为关闭（宽松 == 兼容字符串 "1"）
   * @returns {boolean} 是否开启等待
   */
  _isShengDeliverDelayEnabled() {
    return dictStore.dictInfo.shengDeliverDelayEnable == 1;
  }

  /**
   * 省平台发货前补足"接单→发货"最小间隔
   * 平台规则：接单(startDeliver)后需延迟再调发货(deliver)，10 秒内发货接口返回失败
   * @param {Object} order - 订单信息
   * @param {Object} log - 日志实例
   */
  async _waitShengDeliverGap(order, log) {
    if (!this._isShengDeliverDelayEnabled()) return;
    const confirmAt = order?.shengConfirmAt;
    if (!confirmAt) return;
    const waitMs = SHENG_DELIVER_MIN_GAP - (Date.now() - confirmAt);
    if (waitMs <= 0) return;
    // mockDelay 单位是秒，向上取整确保满足最小间隔
    const waitSec = Math.ceil(waitMs / 1000);
    log.infoSave("省平台接单后延迟发货等待", { waitSec, confirmAt });
    await mockDelay(waitSec);
  }

  /**
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 sheng 分支，提交前先等待
   * "接单→发货"最小间隔（10秒，受字典开关控制）。
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const log = this._getLogger(options);
    await this._waitShengDeliverGap(order, log);
    return {
      params: {
        orderCode: order.order_number,
        supplierCode: this.getPlatformCredential("token", order.supplierCode),
        deliverInfos: JSON.stringify([{ code: qrcode }]),
        success: true
      }
    };
  }

  /**
   * 申请换座
   * 迁移自 platManage.js 的 applyChangeSeat() 方法里 sheng 分支。前置拦截：仅
   * order.changeSeat === 0 时才允许申请换座，否则直接返回 false，不调用任何 API。
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<boolean|Object>} true=申请成功，false=申请失败/不允许换座，
   *   { retryLock: true }=原座可能已释放建议重新锁座
   */
  async applyChangeSeat(order, options = {}) {
    const log = this._getLogger(options);
    if (order?.onlyTicketCode) {
      log?.info?.("仅取票码模式：跳过申请换座");
      return false;
    }
    if (order?.changeSeat !== 0) {
      log.info("省平台订单不允许换座，changeSeat:", order?.changeSeat);
      return false;
    }
    try {
      const params = {
        orderCode: order.order_number,
        supplierCode: this.getPlatformCredential("token", order.supplierCode)
      };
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
      // 猎人/省平台返回"有原座"：表示原座当前可锁（之前锁失败可能是座位被临时占用，现已释放）
      // 此时不应转单，应重新锁座继续出票流程
      const errMsg = formatErrInfo(error);
      const isHasOriginalSeat =
        typeof errMsg === "string" && errMsg.includes("有原座");
      if (isHasOriginalSeat) {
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
