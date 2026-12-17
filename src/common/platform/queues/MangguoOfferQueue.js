import { dualRun } from "../../core/dualPolicy";
// 芒果平台报价队列
// 继承BaseOfferQueue，实现芒果平台特定的逻辑

import BaseOfferQueue from "../../core/BaseOfferQueue.js";
import MangguoAdapter from "../adapters/MangguoAdapter.js";
import { getCurrentTime, logUpload, mockDelay } from "@/utils/utils.js";
import Logger from "../../logger.js";

/**
 * 芒果平台报价队列
 */
export default class MangguoOfferQueue extends BaseOfferQueue {
  /**
   * 构造函数
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(isTestOrder = false) {
    const logger = new Logger({ logType: 1 });
    const adapter = new MangguoAdapter(logger, isTestOrder);
    super(adapter, "mangguo", isTestOrder);
  }

  /**
   * 获取订单
   * @param {number} fetchDelay - 获取间隔
   * @returns {Promise<void>}
   */
  async fetchOrders(fetchDelay) {
    const stats = { returned: 0, filtered: 0, enqueued: 0, failed: false };
    try {
      await mockDelay(fetchDelay);

      // 获取待报价列表
      const stayList = await this.getStayOfferList();
      if (!stayList?.length) return;

      // 转换订单格式
      const normalized = stayList.map(item => {
        const {
          id,
          maoyan_price,
          supplier_max_price,
          city_name,
          relation_to_cinema,
          ticket_num,
          cinema_name,
          hall_name,
          film_name,
          film_img,
          show_time,
          is_urgent,
          order_number,
          line_name // 品牌名 上影上海、上影二线等
        } = item;
        return {
          plat_name: "mangguo",
          id: id,
          tpp_price: maoyan_price,
          supplier_max_price: supplier_max_price,
          city_name: city_name,
          cinema_addr: relation_to_cinema?.cinema_addr || "",
          ticket_num: ticket_num,
          cinema_name: cinema_name,
          hall_name: hall_name,
          film_name: film_name,
          film_img: film_img,
          show_time: show_time,
          rewards: 0, // 芒果无奖励，只有快捷
          is_urgent: is_urgent, // 1紧急 0非紧急
          cinema_group: line_name,
          cinema_code: relation_to_cinema?.cinema_code || "", // 影院id
          order_number: order_number,
          // 转为截止时间戳，原值： 180 倒计时(单位秒)
          offer_end_time: dualRun ? item.offer_end_time : +new Date() + item.quote_countdown * 1000
        };
      });

      const quoteable = this._collectQuoteableOrders(normalized);
      stats.returned = quoteable.length;
      this._lastFetchStats = stats;
      const { processed, filtered } = this._recordQuoteableEvidence(
        quoteable,
        stats.returned
      );
      stats.filtered = filtered;

      if (!processed?.length) return;

      // 过滤已处理的订单
      const newOrders = processed.filter(
        item => !this.handledOrders.has(`${this.platName}_${item.order_number}`)
      );
      stats.enqueued = newOrders?.length || 0;

      if (!newOrders?.length) return;

      // 处理新订单
      newOrders.forEach(item => {
        this.handleNewOrder(
          item,
          stayList.find(itemA => itemA.order_number == item.order_number)
        );
      });
    } catch (error) {
      stats.failed = true;
      console.error("获取待报价订单异常", error);
    } finally {
      this._lastFetchStats = stats;
    }
  }

  /**
   * 获取待报价订单列表
   * @returns {Promise<Array>} 订单列表
   */
  async getStayOfferList() {
    try {
      const params = {};
      const res = await this.platformAdapter.fetchOrderList(params);
      return res || [];
    } catch (error) {
      console.error("获取待报价列表异常", error);
      logUpload(
        {
          plat_name: "mangguo",
          type: 1
        },
        [
          {
            opera_time: getCurrentTime(),
            des: "获取待报价列表异常",
            level: "error",
            info: {
              error
            }
          }
        ]
      );
      return [];
    }
  }
}
