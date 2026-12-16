// 影划算平台订单获取
// 继承BaseOrderFetcher，实现影划算平台特定的订单获取逻辑

import BaseOrderFetcher from "../../core/BaseOrderFetcher.js";
import YinghuasuanAdapter from "../adapters/YinghuasuanAdapter.js";
import Logger from "../../logger.js";
import {
  getCinemaFlag,
  getCurrentTime,
  logUpload,
  mockDelay
} from "@/utils/utils.js";
import svApi from "@/api/sv-api.js";
import { platTokens } from "@/store/platTokens.js";
import { GET_APP_INFO } from "@/common/constant.js";
import { createAccountView } from "@/common/core/platformAccounts/requestContext";
import { getTicketPullMeta } from "@/common/core/platformAccounts/ticketMeta";

const tokens = platTokens();

// 确认接单重试：单次失败即永久丢单代价太高（失败是静默的），与猎人确认接单重试节奏一致
const CONFIRM_MAX_RETRIES = 3;
const CONFIRM_RETRY_DELAY_SEC = 0.5;

/**
 * 影划算平台订单获取
 */
export default class YinghuasuanOrderFetcher extends BaseOrderFetcher {
  /**
   * 构造函数
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(isTestOrder = false) {
    const logger = new Logger({ logType: 1 });
    const adapter = new YinghuasuanAdapter(logger, isTestOrder);
    super(adapter, "yinghuasuan", isTestOrder);
    // 已接单列表（用于匹配过滤待出票订单）
    this.confirmOrderList = [];
  }

  /**
   * 获取订单
   * @returns {Promise<void>}
   */
  async fetchOrders() {
    try {
      // 影划算特殊逻辑：先获取待确认列表并确认接单
      await this.getStayConfirmOrderAndSure();
      await mockDelay(1);

      // 然后获取待出票列表
      const rawStayList = await this.yinghuasuanOrderFetch();

      if (!rawStayList?.length) return;

      // 数据转换
      const processedList = rawStayList
        .map(item => {
          // 待出票列表的record_id和待确认列表的in_id一致
          const confirmOrder = this.confirmOrderList.find(
            itemA => itemA.in_id == item.record_id
          );
          const order_number = confirmOrder?.offer_order_number;
          const confirmOrderRes = confirmOrder?.confirmOrderRes;
          const {
            quote_price: supplier_end_price,
            order_sn,
            is_lock_seat,
            net_price: tpp_price,
            demands,
            record_id
          } = item;

          if (!demands) return null;

          const {
            // quick_reward,
            city_name,
            cinema_address: cinema_addr,
            seat_num: ticket_num,
            cinema_name,
            hall_name,
            film_name,
            show_time,
            seat_no,
            standard_id: cinema_code,
            brand_name: cinema_group
          } = demands;

          return {
            id: order_sn || "",
            order_sn,
            plat_order_sn: order_sn,
            tpp_price,
            supplier_end_price,
            city_name,
            cinema_addr,
            ticket_num,
            cinema_name,
            hall_name,
            film_name,
            show_time,
            rewards: 0,
            cinema_group,
            cinema_code,
            order_number, // 通过record_id匹配获取
            is_lock_seat,
            lockseat: seat_no ? seat_no.split(",").join(" ") : "",
            plat_name: "yinghuasuan",
            // 是否支持换座：优先取待出票列表顶层字段，兜底取 demands
            accept_change_seat:
              item.accept_change_seat ?? demands?.accept_change_seat,
            record_id, // 保留用于日志
            confirmOrderRes // 保留用于日志
          };
        })
        .filter(item => item && getCinemaFlag(item) && item.order_number)
        .map(item => {
          const app_name = getCinemaFlag(item);
          return {
            ...item,
            app_name,
            appName: app_name,
            app_type_code: GET_APP_INFO(app_name)?.app_type_code
          };
        });

      // 过滤新订单
      const newOrders = this.filterNewOrders(processedList);

      // 如果不是测试订单，从远端过滤已出票的订单
      if (newOrders?.length && !this.isTestOrder) {
        const ticketList = await this.getTicketList();
        const finalOrders = newOrders.filter(item => {
          const isTicket = ticketList
            .filter(itemA => itemA.app_name === item.appName)
            .some(itemA => itemA.order_number === item.order_number);
          return !isTicket;
        });

        if (!finalOrders?.length) return;

        console.warn("待出票列表新订单", finalOrders);

        // 发送新订单消息
        finalOrders.forEach(item => {
          // 先根据order_number(offer_order_number)获取已确认的in_id，再根据in_id对比record_id获取原订单
          // 注意：旧实现中使用 itemA.in_id === item.order_number，但item.order_number是offer_order_number
          // 所以应该使用 offer_order_number 来匹配
          const confirmItem = this.confirmOrderList.find(
            itemA => itemA.offer_order_number === item.order_number
          );
          const oldOrder = rawStayList.find(
            itemA => itemA.record_id === confirmItem?.in_id
          );

          // 走 Logger 采集（v3Mode 系列同步进 L2 明细），des 保持原文案
          this.logOrderEvent(item, "info", "影划算新的待出票订单", {
            newOrder: item,
            oldOrder: oldOrder
          });

          this.sendNewOrderMsg(item);
          this.recordOrder(item);
        });
      } else if (newOrders?.length) {
        // 测试订单直接发送
        newOrders.forEach(item => {
          this.sendNewOrderMsg(item);
          this.recordOrder(item);
        });
      }
    } catch (error) {
      console.error("获取订单列表异常", error);
      this.logger.errorSave("获取订单列表异常", { error });
    }
  }

  /**
   * 确认接单（带重试）
   * 接口抛异常或返回 error 时都重试，最多 CONFIRM_MAX_RETRIES 次；
   * 全部失败返回最后一次结果（由调用方记"确认接单异常"日志），不抛错
   * @param {string} inId - 平台待确认订单 id
   * @returns {Promise<Object|undefined>} 接单结果
   */
  async confirmOrderWithRetry(inId, platformAccount = "") {
    let lastRes;
    for (let attempt = 1; attempt <= CONFIRM_MAX_RETRIES; attempt++) {
      try {
        const adapter = platformAccount
          ? createAccountView(this.platformAdapter, platformAccount)
          : this.platformAdapter;
        const res = await adapter.confirmOrder({ in_id: inId });
        lastRes = res;
        if (!res?.error) return res;
      } catch (error) {
        lastRes = { error: error?.message || String(error) };
      }
      if (attempt < CONFIRM_MAX_RETRIES) {
        // 只走 console：fetcher 级 logger 的 logList 用于 countFetchFailLogs 判定，
        // 且最终失败已由调用方 logUpload 上报，中间重试不宜再往该缓冲里写
        console.warn(
          `影划算确认接单第${attempt}次失败，准备重试（共${CONFIRM_MAX_RETRIES}次）`,
          { in_id: inId, error: lastRes?.error }
        );
        await mockDelay(CONFIRM_RETRY_DELAY_SEC);
      }
    }
    return lastRes;
  }

  /**
   * 获取待确认订单并接单
   * @returns {Promise<void>}
   */
  async getStayConfirmOrderAndSure() {
    try {
      // 获取待确认订单列表
      let list = await this.platformAdapter.fetchStayConfirmList({});

      // 从已接单列表里过滤
      list = list.filter(
        item => !this.confirmOrderList.some(itemA => itemA.in_id === item.in_id)
      );

      if (!list?.length) return;

      // 获取报价记录
      // 注意：查询失败（null）与"查询成功但无记录"（[]）必须区分——
      // 以前失败也返回 []，会让下面按 order_id 的匹配把整轮待确认订单全部过滤掉，
      // 表现为"静默不接单"，且没有任何可定位的信号（known-issues P1）
      const offerList = await this.getOfferList();
      if (offerList === null) {
        this.logger.errorSave(
          "影划算报价记录获取失败，本轮跳过确认接单（待确认订单保留，下一轮重试）",
          { pending_count: list.length }
        );
        return;
      }

      // 匹配报价记录
      list = list.filter(item =>
        offerList.some(itemA => itemA.order_id === item.in_id)
      );

      // 确认接单
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const meta = getTicketPullMeta(this.platName, item);
        const candidateAccounts = meta?.pullAccounts || [];
        const matchedOffer =
          candidateAccounts.length > 1
            ? offerList.find(
                itemA =>
                  itemA.order_id === item.in_id &&
                  candidateAccounts.includes(String(itemA.platform_account || ""))
              )
            : null;
        const platformAccount = matchedOffer
          ? String(matchedOffer.platform_account)
          : candidateAccounts[0] || "";
        const res = await this.confirmOrderWithRetry(
          item.in_id,
          platformAccount
        );

        if (!res?.error) {
          const offerRecord = offerList.find(
            itemA => itemA.order_id === item.in_id
          );
          this.confirmOrderList.push({
            ...item.demands,
            in_id: item.in_id,
            bro_id: item.bro_id,
            quote_price: item.quote_price,
            offer_order_number: offerRecord?.order_number,
            platform_account: platformAccount,
            confirmOrderRes: res // 接单结果
          });

          // 防止数据太大占用系统内存
          if (this.confirmOrderList.length > 30) {
            this.confirmOrderList = this.confirmOrderList.slice(20);
          }
        } else {
          logUpload(
            {
              plat_name: "yinghuasuan",
              app_name: "",
              order_number: "",
              type: 2
            },
            [
              {
                opera_time: getCurrentTime(),
                des: "影划算确认接单异常",
                level: "error",
                info: {
                  in_id: item.in_id,
                  confirmOrderRes: res
                }
              }
            ]
          );
        }
      }
    } catch (error) {
      console.error("获取待确认订单并接单异常", error);
      this.logger.errorSave("获取待确认订单并接单异常", { error });
    }
  }

  /**
   * 获取影划算待出票订单列表
   * @returns {Promise<Array>} 订单列表
   */
  async yinghuasuanOrderFetch() {
    try {
      const params = {};
      const res = await this.platformAdapter.fetchTicketOrderList(params);

      // 过滤已记录的订单
      const filteredList = res.filter(
        item =>
          !this.platOrderList.some(itemA => itemA.record_id === item.record_id)
      );

      // 记录平台订单
      this.recordPlatformOrders(filteredList);

      return filteredList;
    } catch (error) {
      console.error("获取影划算待出票列表异常", error);
      this.logger.errorSave("获取影划算待出票列表异常", { error });
      return [];
    }
  }

  /**
   * 获取报价记录
   * @returns {Promise<Array|null>} 报价记录列表；查询失败返回 null（区别于"成功但为空"的 []）
   */
  async getOfferList() {
    try {
      let res;
      try {
        res = await svApi.queryOfferList({
          user_id: tokens.userInfo?.user_id,
          plat_name: "yinghuasuan",
          order_status: 1,
          page_num: 1,
          page_size: 300,
          isNeedTotalNum: 0,
          queryFields: "order_id,order_number,app_name,platform_account"
        });
      } catch (error) {
        // DDL 未执行（缺 platform_account 列）时退回旧字段查询
        res = await svApi.queryOfferList({
          user_id: tokens.userInfo?.user_id,
          plat_name: "yinghuasuan",
          order_status: 1,
          page_num: 1,
          page_size: 300,
          isNeedTotalNum: 0,
          queryFields: "order_id,order_number,app_name"
        });
      }
      return res.data.offerList || [];
    } catch (error) {
      console.error("获取影划算历史报价记录异常", error);
      this.logger.errorSave("获取影划算历史报价记录异常", { error });
      return null;
    }
  }

  /**
   * 获取出票记录
   * @returns {Promise<Array>} 出票记录列表
   */
  async getTicketList() {
    try {
      const ticketRes = await svApi.queryTicketList({
        user_id: tokens.userInfo?.user_id,
        plat_name: "yinghuasuan",
        page_num: 1,
        page_size: 30,
        isNeedTotalNum: 0,
        queryFields: "order_number,app_name"
      });
      return ticketRes.data.ticketList || [];
    } catch (error) {
      console.error("获取影划算历史出票记录异常", error);
      this.logger.errorSave("获取影划算历史出票记录异常", { error });
      return [];
    }
  }
}
