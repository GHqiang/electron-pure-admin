import { orderLogins } from "./loginMapping";
import { dualRun } from "@/common/core/dualPolicy";
import { assertReady } from "./dualRun";
// 订单获取基类
// 提取所有平台订单获取的公共逻辑

import {
  mockDelay,
  sendWxPusherMessage,
  formatErrInfo
} from "@/utils/utils.js";
import Logger from "../logger.js";
import { dictTable } from "@/store/dictTable";
import {
  startFetchAlarmMonitor,
  stopFetchAlarmMonitor,
  countFetchFailLogs
} from "./fetchAlarmMonitor.js";
// T0-5 拉单 owner 本机分发（off 模式无任何副作用）
import {
  flushPullDispatchAck,
  registerPullOwnerPlatform,
  wrapAdapterListMethods
} from "./pullOwner/index.js";
import { ensurePlatformAccounts, loadTicketAccounts } from "./platformAccounts/accountService.js";
import { resolveTicketOwner } from "./platformAccounts/ownership.js";
import { createAccountView } from "./platformAccounts/requestContext.js";
const dictStore = dictTable();

/**
 * 订单获取基类
 * 所有平台订单获取都应继承此类
 */
export default class BaseOrderFetcher {
  /**
   * 构造函数
   * @param {Object} platformAdapter - 平台适配器实例
   * @param {string} platName - 平台名称
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(platformAdapter, platName, isTestOrder = false) {
    this.platformAdapter = platformAdapter;
    this.platName = platName;
    this.isTestOrder = isTestOrder;
    this.isRunning = false;
    this.orderRecord = [];
    this.platOrderList = [];
    // 平台级 logger（拉单失败等无订单上下文的日志）：预设平台上下文，
    // 由 start() 轮询循环每轮统一 flush 上传（2026-08-20 二轮修复：此前从未上传）
    this.logger = new Logger({ logType: 2 });
    this.logger.plat_name = platName;
    this.logger.order_number = "";
    this.logger.app_name = "";
    // 拉单心跳告警（2026-08-23）：每轮拉单完成后刷新 lastFetchTime，
    // 定时检查长时间无拉单日志（队列停止/循环卡死/网络全断）并微信推送
    this.lastFetchTime = Date.now();
    this._fetchAlarmTimer = null;
    this._lastFetchAlarmTime = 0;
    // 连续拉单失败计时起点（0=当前无连续失败）：每轮拉单产生"获取...列表异常"
    // error 日志视为本轮失败，恢复成功则清零（2026-08-23 新增，覆盖请求超时场景）
    this._consecutiveFetchFailStart = 0;
  }

  /**
   * 启动队列
   */
  async start() {
    if (dualRun) assertReady(this.platName);
    // 防止重复启动产生多个并发轮询循环，导致同一订单被重复派发
    if (this.isRunning) {
      console.warn("订单自动获取队列已在运行中，忽略重复启动", this.platName);
      return;
    }
    console.warn("启动订单自动获取队列", this.platName, this.isTestOrder);
    this.isRunning = true;
    this.orderRecord = [];
    this.platOrderList = [];
    this.lastFetchTime = Date.now();
    this._consecutiveFetchFailStart = 0;
    startFetchAlarmMonitor(this, 12, "待出票", 14);

    // T0-5 拉单 owner：登记平台并幂等包装适配器列表方法（模式 off 时行为不变）
    registerPullOwnerPlatform(this.platName);
    wrapAdapterListMethods(this.platformAdapter, this.platName);
    // T0-6：异步预热待出票/待确认账号凭据（不阻塞拉单；包装层每轮仍会按需补齐）
    ensurePlatformAccounts(this.platName).catch(error => {
      console.warn(`[平台账号] ${this.platName} 待出票凭据预加载异常`, error);
    });

    const cycle = this.fetchCycle = Symbol();
    while (this.isRunning && cycle === this.fetchCycle) {
      await mockDelay(5);
      if (!this.isRunning || cycle !== this.fetchCycle) return;
      // 本轮拉单前统计平台级 logger 中"拉单失败"类 error 日志数（对比用）
      const failLogsBefore = countFetchFailLogs(this.logger);
      await this.fetchOrders();
      if (dualRun && (!this.isRunning || cycle !== this.fetchCycle)) return;
      // T0-5：本轮从本机分发取到的订单批量 ACK（未 ACK 由 hub 租约到期重放）
      flushPullDispatchAck(this.platName, "fetchStayConfirmList");
      flushPullDispatchAck(this.platName, "fetchTicketOrderList");
      const failLogsAfter = countFetchFailLogs(this.logger);
      // 一轮拉单完成即刷新心跳（无论是否拉到订单）；fetchOrders 挂起/卡死时
      // 心跳不再刷新 → 超过阈值触发"无拉单日志"告警
      this.lastFetchTime = Date.now();
      // 连续失败检测：本轮新增拉单失败日志（请求超时/网络异常）→ 开始计时；
      // 任何一轮无新增失败 → 清零重计（2026-08-23）
      if (failLogsAfter > failLogsBefore) {
        this._consecutiveFetchFailStart =
          this._consecutiveFetchFailStart || Date.now();
      } else {
        this._consecutiveFetchFailStart = 0;
      }
      // 每轮拉单后 flush 平台级 logger（"获取订单列表异常"等 38 处 errorSave 的
      // 日志此前滞留内存永不上传——2026-08-20 二轮修复）；fire-and-forget 不阻塞下一轮
      this.logger.logUpload().catch(() => {});
    }
  }

  /**
   * 获取订单（子类实现）
   * @returns {Promise<void>}
   */
  async fetchOrders() {
    throw new Error(`平台 ${this.platName} 未实现 fetchOrders 方法`);
  }

  /**
   * 每订单队列日志（type=2，2026-08-20 新增）
   * 背景：fetcher 原手搓 logList + logUpload 直传 L1（opera_record），绕过 Logger 实例，
   * 导致 v3Mode 系列的明细日志（L2 trace）里查不到待出票队列侧日志。
   * 本方法走 Logger 采集：系列命中字典白名单时同步进 traceBuffer 上传 L2，未命中仅 L1
   * （与改造前行为一致）。des 文案保持与原手搓日志一致，保证 L1 排查连续性。
   * @param {Object} order - 订单（plat_name/order_number/appName 或 app_name）
   * @param {"info"|"warn"|"error"} level - 日志级别
   * @param {string} des - 日志描述
   * @param {Object} info - 日志详情
   */
  async logOrderEvent(order, level, des, info) {
    try {
      // 去重闸门（2026-08-20）：已确认送达的订单（且非重新出票）不再重复打
      // "新的待出票订单"全量快照——fetcher 轮询期间订单反复进出"新订单"判定
      // （orderRecord 容量 50 被挤出等），首次进入时的快照已记录，重复 N 次纯浪费
      if (
        !order?.isAgain &&
        window.__ackConfirmedOrders?.has(
          dualRun ? `${order?.appName}_${order?.plat_name}_${order?.order_number}` : `${order?.appName}_${order?.order_number}`
        )
      ) {
        return;
      }
      const logger = new Logger({ logType: 2 });
      // 平台级兜底：无订单上下文（如"获取订单列表异常"）时至少带上平台名，
      // 防 logger.init(undefined) 解构崩溃（2026-08-21 复查）
      logger.init(order ?? { plat_name: this.platName });
      const method =
        level === "error"
          ? "errorSave"
          : level === "warn"
            ? "warnSave"
            : "infoSave";
      logger[method](des, info);
      // fire-and-forget：不阻塞拉单循环；全局上传链（window.__logUploadChain）保证在途≤1
      logger.logUpload().catch(() => {});
    } catch (error) {
      console.warn("待出票队列订单日志处理异常", error);
    }
  }

  async resolveConfirmationOwner(order) {
    const initial = await resolveTicketOwner(order);
    if (!initial.ownerAccount) return initial;
    const ready = await loadTicketAccounts(this.platName, [initial.ownerAccount]);
    if (!ready.length) return { ownerAccount: "", reason: "ticket_credentials_missing" };
    return resolveTicketOwner(order);
  }

  async reportUnverifiedConfirmation(order, reason) {
    const number = order.platform_order_no || order.order_number || order.in_id;
    const key = `${this.platName}|${number}`;
    const alerts = window.__ticketOwnershipAlertAt ||= new Map();
    const now = Date.now();
    if (alerts.has(key) && now - alerts.get(key) < 300000) return;
    alerts.set(key, now);
    if (alerts.size > 500) alerts.delete(alerts.keys().next().value);
    await this.logOrderEvent(order, "error", "跳过确认接单", { number, reason });
    if (reason === "already_ticketed" || this.isTestOrder) return;
    sendWxPusherMessage({
      orderInfo: { ...order, order_number: number },
      failReason: `中标账号归属未核实（${reason}），已跳过确认接单`,
      transferTip: "请人工核对中标账号与订单状态"
    }).catch(() => {});
  }

  /**
   * 发送新订单消息
   * @param {Object} order - 订单信息
   */
  async sendNewOrderMsg(order) {
    let logger;
    try {
      logger = new Logger({ logType: 2 });
      logger.init(order);

      // 动态生成事件名称
      const eventName = `newOrder_${order.appName}`;
      const newOrderEvent = new CustomEvent(eventName, {
        detail: order
      });
      if (
        order.plat_name === "lieren" &&
        dictStore.dictInfo.lierenIsSupportConfirmOrder == 1 &&
        order.is_confirm == 2
      ) {
        // 猎人平台且需要确认订单的，先确认订单，再发送事件
        // 确认失败时重试3次，仍失败则微信推送提醒
        let confirmSuccess = false;
        const maxConfirmRetries = 3;
        let attempt;
        for (attempt = 1; attempt <= maxConfirmRetries; attempt++) {
          try {
            // T0-6：先确定中标归属账号，再用该账号确认接单（不能用默认登录账号）
            const { ownerAccount: accountId, reason } = await this.resolveConfirmationOwner(order);
            if (!accountId) {
              await this.reportUnverifiedConfirmation(order, reason);
              return;
            }
            const confirmAdapter = createAccountView(
              this.platformAdapter,
              accountId
            );
            await confirmAdapter.confirmOrder(
              {
                order_number: order.order_number
              },
              { logger }
            );
            confirmSuccess = true;
            break;
          } catch (confirmError) {
            logger.warnSave(`确认接单第${attempt}次失败`, {
              error: formatErrInfo(confirmError)
            });
            if (attempt < maxConfirmRetries) {
              await new Promise(resolve => setTimeout(resolve, 500));
            }
          }
        }
        if (!confirmSuccess) {
          sendWxPusherMessage({
            app_name: order.appName,
            orderInfo: order,
            msgType: 5,
            failReason: `猎人平台确认接单失败，已重试${maxConfirmRetries}次，请手动处理`,
            transferTip: "请检查猎人平台该订单是否需要手动确认接单"
          }).catch(() => {});
          // 确认失败不阻断出票，订单继续走后续流程
        } else {
          logger.infoSave(
            `猎人平台订单${attempt > 1 ? "重试后" : ""}确认接单成功`
          );
        }
      }
      // 测试模式下，不发送事件，不启动ACK机制
      if (!this.isTestOrder) {
        // 已确认送达的订单不再重复发送（避免Fetcher轮询时同一订单反复dispatch/ACK刷屏）
        if (!window.__ackConfirmedOrders) {
          window.__ackConfirmedOrders = new Map();
        }
        const ackConfirmedKey = dualRun ? `${order.appName}_${order.plat_name}_${order.order_number}` : `${order.appName}_${order.order_number}`;
        // 重新出票(isAgain)不拦截，必须允许再次发送
        if (
          !order.isAgain &&
          window.__ackConfirmedOrders.has(ackConfirmedKey)
        ) {
          // 跳过重复发送：每订单只记一次精简日志（订单停留期间每 5 秒一轮，
          // 重复打全量 order 是 type=2 体积冗余的主要来源之一，2026-08-20）
          if (!window.__ackSkipLogged) {
            window.__ackSkipLogged = new Set();
          }
          if (!window.__ackSkipLogged.has(ackConfirmedKey)) {
            window.__ackSkipLogged.add(ackConfirmedKey);
            logger.infoSave("订单已确认送达，跳过重复发送", {
              order_number: order.order_number
            });
          }
        } else {
          // ACK确认机制：监听出票队列的确认回复，5秒超时则告警
          const ackEventName = "newOrderAck_" + ackConfirmedKey;
          let ackReceived = false;

          const handleAck = ackEvent => {
            ackReceived = true;
            if (!dualRun) window.__ackConfirmedOrders.set(ackConfirmedKey, Date.now());
            // 定期清理过期记录（超过30分钟的清除）；同步清空跳过日志去重集合防膨胀
            if (!window.__ackCleanupTimer) {
              window.__ackCleanupTimer = setInterval(
                () => {
                  const now = Date.now();
                  for (const [key, ts] of window.__ackConfirmedOrders) {
                    if (now - ts > 30 * 60 * 1000) {
                      window.__ackConfirmedOrders.delete(key);
                    }
                  }
                  if (window.__ackSkipLogged?.size > 1000) {
                    window.__ackSkipLogged.clear();
                  }
                },
                10 * 60 * 1000
              );
            }
            logger.infoSave("出票队列消息确认已收到", {
              ackDetail: ackEvent.detail
            });
            window.removeEventListener(ackEventName, handleAck);
          };
          window.addEventListener(ackEventName, handleAck);

          setTimeout(() => {
            if (!ackReceived) {
              window.removeEventListener(ackEventName, handleAck);
              logger.warnSave("出票队列消息未收到确认（超时5秒）", { order });

              // 排查分析：诊断队列状态和登录信息
              const queueState = window.appTicketQueueObj?.[order.appName];
              let loginInfoList = [];
              try { loginInfoList = dualRun ? orderLogins(order) : window.getCinemaLoginInfoList?.(false) || []; } catch { /* unavailable */ }
              const hasLogin = loginInfoList.some(
                item => item.app_name === order.appName
              );

              let analysis = "";
              if (!queueState) {
                analysis =
                  "【排查结论】该影院出票队列实例不存在，可能未在队列管理页面启动出票队列，请前往启动。";
              } else if (!queueState.isStart) {
                analysis =
                  "【排查结论】该影院出票队列未启动（isStart=false），请在队列管理页面重启该影院出票队列。";
              } else if (!hasLogin) {
                analysis =
                  "【排查结论】该影院登录信息缺失（无session_id），请检查登录状态并重新登录。";
              } else {
                analysis =
                  "【排查结论】出票队列实例存在且已启动、登录信息正常，但未在5秒内收到ACK确认，可能window事件监听器异常，建议重启该影院出票队列。";
              }

              sendWxPusherMessage({
                app_name: order.appName,
                orderInfo: order,
                msgType: 11,
                transferTip: analysis
              }).catch(() => {});
            }
          }, 5000);

          window.dispatchEvent(newOrderEvent);
          // 真正 dispatch 后才记"发送"日志（原在 if/else 外无条件打——跳过/测试模式
          // 未发送也打，语义混乱）；info 瘦身只带单号——全量 order 与
          // "新的待出票订单"的 newOrder 完全重复（2026-08-20）
          logger.infoSave("发送新订单消息", {
            order_number: order.order_number,
            eventName
          });
        }
      }
    } catch (error) {
      logger?.errorSave("发送新订单消息异常", { error, order });
    } finally {
      try {
        await logger?.logUpload();
      } catch (e) {
        // logUpload 失败不影响调用方
      }
    }
  }

  /**
   * 过滤新订单
   * @param {Array} orderList - 订单列表
   * @returns {Array} 过滤后的新订单列表
   */
  filterNewOrders(orderList) {
    return orderList.filter(item => {
      return !this.orderRecord.some(
        itemA =>
          itemA.plat_name === item.plat_name &&
          itemA.order_number === item.order_number
      );
    });
  }

  /**
   * 记录订单
   * @param {Object} order - 订单信息
   */
  recordOrder(order) {
    this.orderRecord.push(order);

    // 限制记录数量，防止内存溢出
    if (this.orderRecord.length > 50) {
      this.orderRecord.shift();
    }
  }

  /**
   * 记录平台订单
   * @param {Array} orderList - 订单列表
   */
  recordPlatformOrders(orderList) {
    if (orderList.length) {
      this.platOrderList.push(...orderList);
      const length = this.platOrderList.length;

      if (length > 100) {
        this.platOrderList = this.platOrderList.slice(-100);
      }
    }
  }

  /**
   * 停止队列运行
   */
  stop() {
    this.isRunning = false;
    stopFetchAlarmMonitor(this);
    console.warn("主动停止订单自动获取队列");
  }

  /**
   * 获取待出票订单列表（子类实现）
   * @returns {Promise<Array>} 订单列表
   */
  async getStayTicketList() {
    throw new Error(`平台 ${this.platName} 未实现 getStayTicketList 方法`);
  }
}
