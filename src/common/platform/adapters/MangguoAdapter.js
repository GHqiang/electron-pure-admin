import { dualRun } from "../../core/dualPolicy";
// 芒果平台适配器
// 实现芒果平台特定的API调用和参数转换逻辑

import BasePlatformAdapter from "../../core/BasePlatformAdapter.js";
import mangguoApi from "@/api/mangguo-api.js";
import { maybeNotifyGrabHint } from "./grabHint.js";

/**
 * 芒果平台适配器
 *
 * 出票流程承载说明（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
 * - 解锁座位 unlockSeat / 提交取票码 submitTicketCode / 转单 transferOrder：
 *   均由基类通用实现 + platform-config.mangguo 的 unlockParams/submitParams/transferParams 承载，
 *   行为等同原 platManage.js 的 mangguo 分支（三处config差异已核实修正，详见设计文档mangguo核实记录）。
 * - 申请换座 applyChangeSeat：本类不单独实现，走 BasePlatformAdapter 默认实现——复刻旧
 *   platManage.applyChangeSeat 对"无 applySeatChange 接口平台"的行为（记降级日志 + 推送 +
 *   返回 false，出票流程继续走转单），不抛错、不改变原有失败分支。
 */
export default class MangguoAdapter extends BasePlatformAdapter {
  /**
   * 构造函数
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(logger, isTestOrder = false) {
    super("mangguo", mangguoApi, logger, isTestOrder);
  }

  /**
   * 获取待报价订单列表（page_size 300 + 按 count 翻页）
   *
   * 翻页终止条件（任一满足即停）：
   *   - 当前页 list.length < page_size（最后一页必然不满，自然终止）
   *   - 已拉取条数 >= count
   *   - 达到 MAX_PAGE 保护上限（防 count 异常导致死循环）
   *
   * 单页容错：每页独立 try/catch，某页失败时保留已拉数据降级返回，不再整轮返回 []。
   *
   * @param {Object} params - 查询参数（page/page_size 由翻页逻辑内部控制，外部传入将被覆盖）
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    const MAX_PAGE = 5; // 单轮最多拉 5 页 = 1500 条，防 count 异常
    const PAGE_SIZE = 300;
    const allOrders = [];
    let page = 1;
    let count = 0;

    while (page <= MAX_PAGE) {
      try {
        const res = await this.api.queryStayOfferList({
          order_type: "1",
          sort_field: "created_at",
          sort_order: "desc",
          ...params, // 允许外部覆盖 order_type/sort 等筛选参数
          page, // page 由翻页循环控制，覆盖外部传入
          page_size: PAGE_SIZE
        });
        if (dualRun && !Array.isArray(res?.data?.list)) throw new Error("芒果报价列表无效");
        const list = res?.data?.list || [];
        count = res?.data?.count ?? count;

        if (dualRun) {
          const pulledAt = Date.now();
          allOrders.push(...list.map(row => ({ ...row, _quotePulledAt: pulledAt })));
        } else allOrders.push(...list);
        console.log(
          `[mangguo] 翻页 page=${page}/${MAX_PAGE} 本页${list.length}条 累计${allOrders.length}条 count=${count}`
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
        if (dualRun || (this.__pullOwnerWrapped && !allOrders.length)) throw error;
        break;
      }
    }

    return allOrders;
  }

  /**
   * 获取待出票订单列表
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchTicketOrderList(params = {}) {
    try {
      const res = await this.api.stayTicketingList({
        page_size: 12,
        order_type: "1",
        ...params
      });
      if (dualRun && !Array.isArray(res?.data?.list)) throw new Error("芒果待出票列表无效");
      return res?.data?.list || [];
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
}
