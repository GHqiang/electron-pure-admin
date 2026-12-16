// 守兔平台适配器
// 实现守兔平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import shoutuApi from "@/api/shoutu-api.js";
import {
  mockDelay,
  generateTicketImage,
  uploadBlobImage,
  sendWxPusherMessage
} from "@/utils/utils.js";
import { maybeNotifyGrabHint } from "./grabHint.js";

/**
 * 守兔平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 确认接单 confirmOrder/doConfirmOrder：**本类重写 doConfirmOrder**。原 platManage.js
 *   的 startDeliver() 方法里 shoutu 分支（调用 confirmOrder API，参数 { orderUUID }）
 *   真正生效，之前占位版本"确认接单功能待实现"是迁移前的遗留说法。
 * - 解锁座位 unlockSeat：**本类重写**。原 unlockSeat 方法体内（不是路由层）对 shoutu
 *   有特殊语义——先调用 getIsUnlock 查询订单是否真的需要解锁（isTppLock 标志），不需要
 *   则直接返回"订单无需解锁"，不调用真正的解锁 API；需要才调用 unlockSeat API。
 *   此判断必须保留在 Adapter 侧，不能简化成基类默认的"按平台配置决定"模式（这段判断
 *   位于原 unlockSeat 方法体内，重试时会重新执行）。原路由层（unlockSeatByPlat）
 *   确认接单后还有 1 秒延迟——只在首次确认接单后执行一次、不随解锁重试重复，
 *   已改放到 doConfirmOrder 末尾（与 haha/sheng 同理，不在 unlockSeat 内重复）。
 * - 提交取票码 submitTicketCode：覆盖 _buildSubmitTicketParams 钩子（需要先生成/上传
 *   取票码图片，上传失败即中止；json 字段需要 realSeat/realSeatIndexList 的座位字符串
 *   解析，以及 deleteImageStr/userUUID/isChangeSeat 等字段，原 platform-config 的
 *   submitParams 遗漏了后面几个字段，已不再使用该配置）。
 * - 转单 transferOrder：由基类通用实现 + transferParams 承载，但发现原 config 的
 *   reason 字段用了 `reason || ""`，而 platManage.js 原始分支硬编码空字符串、完全忽略
 *   传入 reason，已修正 config 对齐（与 yinghuasuan 同类问题）。
 */
export default class ShoutuAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("shoutu", shoutuApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表（现有 while 翻页加固）
   *
   * 加固点：
   *   - totalPage 取不到时不再静默退化为只拉 1 页：用 total 估算，仍取不到则靠"满页判断"自然终止；
   *   - 双保险终止条件：pageNo >= totalPage 或 已拉 >= total；
   *   - 单页容错：每页独立 try/catch，失败时保留已拉 allOrders 降级返回，不再整轮返回 []；
   *   - 最大页数保护 MAX_PAGE=5（50×5=250 条，覆盖日常量级）；
   *   - 每页输出可观测日志（pageNo/totalPage/本页条数/累计/total）。
   *
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    const MAX_PAGE = 5; // 单轮最多拉 5 页 = 250 条，防 totalPage 异常
    const PAGE_SIZE = 50; // 平台固定上限 50，传更大无效
    const allOrders = [];
    let pageNo = 1;
    let total = 0;
    let totalPage = 0;

    while (pageNo <= MAX_PAGE) {
      try {
        const res = await this.api.queryStayOfferList({
          ...params,
          pageNo, // pageNo 由翻页循环控制
          pageSize: PAGE_SIZE
        });
        const list = res?.data?.list || [];
        total = res?.data?.total ?? total;
        totalPage = res?.data?.totalPage ?? totalPage;

        allOrders.push(...list);
        // totalPage 取不到时用 total 估算；仍取不到则用 Infinity 靠"满页判断"自然终止
        const effectiveTotalPage =
          totalPage || (total > 0 ? Math.ceil(total / PAGE_SIZE) : Infinity);
        console.log(
          `[shoutu] 翻页 page=${pageNo}/${MAX_PAGE} 本页${list.length}条 累计${allOrders.length}条 total=${total} totalPage=${totalPage}`
        );

        // 双保险终止：pageNo >= totalPage / 已拉 >= total / 当前页不满 / 当前页为空
        if (
          pageNo >= effectiveTotalPage ||
          (total > 0 && allOrders.length >= total) ||
          list.length < PAGE_SIZE ||
          list.length === 0
        ) {
          break;
        }
        pageNo++;
      } catch (error) {
        // 单页容错：失败时保留已拉数据降级返回，不再整轮返回 []
        this.logger.errorSave("获取待报价订单列表异常（翻页）", {
          error,
          pageNo,
          pulled: allOrders.length,
          total,
          totalPage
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
   * 获取待出票订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchTicketOrderList(params = {}) {
    try {
      const res = await this.api.stayTicketingList({
        pageNo: 1,
        pageSize: 10,
        isImportantUser: 0,
        sortField: "",
        sortType: "",
        orderType: "",
        queryStatus: 3,
        ...params
      });
      return res?.data?.page?.list || [];
    } catch (error) {
      this.logger.errorSave("获取待出票订单列表异常", { error });
      if (this.__pullOwnerWrapped) throw error;
      return [];
    }
  }

  /**
   * 确认接单（守兔平台需要确认接单）
   * 迁移自 platManage.js 的 startDeliver() 方法里 shoutu 分支。
   * 原路由层（unlockSeatByPlat）确认接单后还有 1 秒延迟——只在首次确认接单后执行
   * 一次，不随解锁重试重复，因此放在本方法末尾（与 haha/sheng 同理）。
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 接单结果
   */
  async doConfirmOrder(order, options = {}) {
    const log = this._getLogger(options);
    console.warn("守兔准备接单", { orderUUID: order?.id });
    let res;
    try {
      const params = { orderUUID: order?.id };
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
   * 迁移自 platManage.js 的 unlockSeat() 方法体内对 shoutu 的特殊语义：
   * 先调用 getIsUnlock 查询订单是否真的需要解锁（isTppLock 标志），不需要则直接返回
   * "订单无需解锁"，不调用真正的解锁 API；需要解锁时才委托给基类通用解锁流程
   * （重试机制/unlockParams 等仍由基类承载）。
   * @param {Object} order - 订单信息
   * @param {number} [retryCount] - 剩余重试次数；未传入时取平台配置
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 解锁结果
   */
  async unlockSeat(order, retryCount = null, options = {}) {
    const log = this._getLogger(options);
    if (retryCount === null) {
      retryCount = this.config.features.unlockRetry?.maxAttempts ?? 3;
    }
    try {
      const result = await this.api.getIsUnlock({ orderUUID: order?.id });
      log.infoSave("获取是否需要解锁返回", result);
      if (!result?.data?.isTppLock) {
        return { msg: "订单无需解锁" };
      }
    } catch (error) {
      // 对齐旧行为：getIsUnlock 在原内层 unlockSeat 的 try 内，异常会进 trial 重试、
      // 耗尽返回 undefined 走转单；委托基类统一处理（分类直返/重试/耗尽语义一致）
      return this.handleUnlockError(error, order, retryCount, options);
    }
    return super.unlockSeat(order, retryCount, options);
  }

  /**
   * 构造提交取票码的请求参数（覆盖基类钩子 _buildSubmitTicketParams）
   * 迁移自 platManage.js 的 submitTicketCode() 方法里 shoutu 分支：先生成取票码图片
   * 并上传，上传失败则提前中止；json 字段里 realSeat/realSeatIndexList 需要从
   * lockseat 字符串解析出"排"/"座"数字，须与原逻辑完全一致（不能用 config 里
   * 遗漏了部分字段的 submitParams）。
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
      url: "https://gw.taototo.cn/movie/api/ticket/ticketImgUpload",
      params: {
        orderUUID: order.id,
        userUUID: this.getPlatformCredential(
          "userUUID",
          window.localStorage.getItem("shoutuPlatUserUUID") || ""
        )
      },
      plat_name: "shoutu",
      platformAccountId: this.platformAccountId,
      logger: log
    });
    if (!fileUrl) {
      log.infoSave("守兔获取取票码图片失败,需手动上传");
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "守兔获取取票码图片失败,需手动上传",
        failReason: "守兔获取取票码图片失败,需手动上传"
      });
      return {
        result: { code: 1, msg: "守兔获取取票码图片失败,需手动上传" }
      };
    }
    const lockseat = order.lockseat || "";
    return {
      params: {
        json: JSON.stringify({
          orderUUID: order.id,
          orderTicketCodeList: [
            {
              code: qrcode,
              realSeat: lockseat
                .split(" ")
                .map(item => item + "(列)")
                .join(","),
              splitType: 0,
              realSeatIndexList: lockseat.split(" ").map(item => ({
                column: item.split("排")[1].split("座")[0],
                row: item.split("排")[0]
              })),
              id: 0
            }
          ],
          realSeat: "",
          deleteImageStr: "",
          userUUID: this.getPlatformCredential(
            "userUUID",
            window.localStorage.getItem("shoutuPlatUserUUID")
          ),
          isChangeSeat: 0
        })
      }
    };
  }
}
