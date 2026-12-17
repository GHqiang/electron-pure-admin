import { audit } from "@/common/core/dualAudit";
import { dualRun } from "@/common/core/dualPolicy";
import { assertReady } from "./dualRun";
import { checkLoginAccess, orderLogins } from "./loginMapping";
// 报价队列基类
// 提取所有平台报价队列的公共逻辑

import {
  GET_APP_INFO,
  GET_APP_TYPE_LIST,
  getOfferFailType
} from "@/common/constant.js";
import Logger from "../logger.js";
import getOfferPriceFun from "../autoTicket/commonOfferHandle.js";
import {
  dynamicPrice,
  getCinemaFlagDetail,
  getCurrentTime,
  hasAnyRoleLogin,
  isPullEvidenceEnabled,
  logUpload,
  traceUpload
} from "@/utils/utils.js";
import svApi from "@/api/sv-api.js";
import { appUserInfo } from "@/store/appUserInfo";
import { platTokens } from "@/store/platTokens.js";
import { dictTable } from "@/store/dictTable";
import { extractThirdPartyIds } from "./extractThirdPartyIds.js";
import {
  isUnknownPlatformAccountColumnError,
  isUnknownWalletRecordColumnError
} from "@/common/dbColumnFallback.js";
import {
  createAccountView,
  ensurePlatformAccounts,
  getAccountParamContext,
  getCurrentPlatformAccountId,
  getQuoteAccounts,
  recordQuoteOutcome
} from "./platformAccounts/index.js";
import { getPlatFeeRate } from "@/common/autoTicket/buyTicket/common/offerHelper";
import {
  startFetchAlarmMonitor,
  stopFetchAlarmMonitor,
  countFetchFailLogs
} from "./fetchAlarmMonitor.js";
import {
  enterAppGate,
  recordAppGateAbandon,
  releaseAfterWork,
  withAppGate
} from "./appGateEntry";
import { enqueueGateQuoteFailureMetric } from "./offerMetricRuntime";
import {
  resolveOfferTimeoutGuardConfig,
  resolveOfferHandleTimeout,
  recordOfferTimeoutGuardOutcome
} from "./offerTimeoutGuard";
import { checkFilmBlocked } from "@/utils/blockedFilm.js";
// T0-5 拉单 owner 本机分发（off 模式无任何副作用）
import {
  flushPullDispatchAck,
  registerPullOwnerPlatform,
  wrapAdapterListMethods
} from "./pullOwner/index.js";
const dictStore = dictTable();
const tokens = platTokens();

// 入队前丢弃原因 → offer_record_fail.err_type（对应 OFFER_FAIL_TYPE 16-20）
const OFFER_DISCARD_ERR_TYPE = {
  not_login: 17,
  disabled_series: 18,
  unknown_cinema: 19,
  blocked_film: 20
};

// 字典缺失时的兜底值：必须与生产配置一致。
// 历史问题（known-issues A4）：并发兜底写 2、超时兜底写 15000，而生产是 1 / 30000，
// 字典读取失败时并发会悄悄翻倍、超时减半，且没有任何提示。
const DICT_FALLBACK = {
  offerConcurrencyPerSeries: 1,
  offerHandleTimeout: 30 * 1000
};

// 同角色登录列表刷新：所有白名单队列共用，避免 11 个队列各刷一次
let lastLoginInfoRefreshAt = 0;
let loginInfoRefreshPromise = null;

// 导出供单测使用
export { extractThirdPartyIds };

/**
 * 报价队列基类
 * 所有平台报价队列都应继承此类
 */
export default class BaseOfferQueue {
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
    this.queue = [];
    this.isRunning = false;
    this.isOfferRunning = false;
    this.handledOrders = new Map();
    /** 按系列统计当前正在执行的订单数，用于同系列并发控制 */
    this.runningCountBySeries = new Map();
    /** 按系列记录当前正在执行的订单号集合，与 runningCountBySeries 同步维护，用于诊断日志 */
    this.runningOrdersBySeries = new Map();
    /** 平台已报价缓存：避免对已由平台自动报价的订单重复走查询链
     *  refreshPromise: Promise 锁，防止缓存过期时多个并发 orderHandle 同时发起 queryOfferRecord 请求（缓存击穿）
     */
    // T0-6：按 accountId 分桶，避免 A 账号已报价导致 B 账号被跳过
    this._platformQuotedCache = new Map();
    /** 拉单防重入标志：防止 fetchOrders 并发执行 */
    this.isFetching = false;
    /** 拉单定时器引用，stop 时清理 */
    this._fetchTimer = null;
    /** 拉单锁起始时间戳（毫秒），配合 FETCH_LOCK_TIMEOUT 做强制复位 */
    this._fetchStartedAt = 0;
    // 拉单心跳告警（2026-08-23）：每轮拉单完成后刷新 lastFetchTime，
    // 定时检查长时间无拉单日志（队列停止/循环卡死/网络全断）并微信推送
    this.lastFetchTime = Date.now();
    this._fetchAlarmTimer = null;
    this._lastFetchAlarmTime = 0;
    // 连续拉单失败计时起点（0=当前无连续失败）：每轮拉单产生"获取...列表异常"
    // error 日志视为本轮失败，恢复成功则清零（2026-08-23 新增，覆盖请求超时场景）
    this._consecutiveFetchFailStart = 0;
    // 报价入队前丢弃可排查（2026-10-19）：
    // A-未报价记录（offer_record_fail）、B-L2 丢弃明细、C1-拉单返回明细、C2-5 分钟拉单摘要
    this._discardRecorded = new Map(); // 已写过丢弃记录的订单（防止重叠窗口/多轮重复）
    this._pullEvidenceLogged = new Map(); // 已写过「拉单返回」的订单
    this._lastFetchStats = null; // 子类 fetchOrders 每轮挂载 { returned, filtered, enqueued }
    this._lastFetchParams = null; // 本轮拉单入参（水位线等，供证据字段使用）
    this._evidenceQueue = []; // B/C1 证据上传串行队列
    this._evidenceFlushing = false;
    this._discardRecordQueue = []; // A 页面记录入库串行队列
    this._discardRecordFlushing = false;
    this._discardDay = ""; // A 记录本队列每日上限计数（D8a，默认 2000）
    this._discardDayCount = 0;
    this._evidenceStat = {
      trace_fail: 0,
      evidence_dropped: 0,
      discard_record_fail: 0,
      discard_record_dropped: 0
    };
    // C2 拉单摘要：是否开启由 sys_dict 白名单动态判断
    this._pullStat = this._newPullStat();
  }

  /**
   * 启动队列
   * 模板方法，定义队列启动流程
   *
   * 拉单与调度解耦：拉单由独立定时器驱动，不再阻塞调度器。
   * 调度器由 handleNewOrder 在新订单入队时按需启动（空闲时触发 startProcessingQueue）。
   */
  async start() {
    if (dualRun) assertReady(this.platName);
    // 防止重复启动产生多个并发轮询循环
    if (this.isRunning) {
      console.warn("报价队列已在运行中，忽略重复启动");
      return;
    }
    this.isRunning = true;
    if (dualRun) this.isOfferRunning = false;
    this.handledOrders = new Map();
    this.queue = [];
    this.lastFetchTime = Date.now();
    this._consecutiveFetchFailStart = 0;
    // 证据状态重置（丢弃去重/拉单证据去重/本轮统计/5 分钟窗口计数）
    this._discardRecorded = new Map();
    this._pullEvidenceLogged = new Map();
    this._lastFetchStats = null;
    this._lastFetchParams = null;
    this._discardDay = "";
    this._discardDayCount = 0;
    this._evidenceStat = {
      trace_fail: 0,
      evidence_dropped: 0,
      discard_record_fail: 0,
      discard_record_dropped: 0
    };
    this._pullStat = this._newPullStat();
    startFetchAlarmMonitor(this, 13, "待报价", 14);

    // 重置子类拉单相关状态（如猎人的水位线 lastFetchTimestamp）
    // 确保每次 start 都走"首轮"逻辑（猎人：以当前时间起步，不用停机前旧水位线）
    this.resetFetchState();

    // 同角色登录列表：启动时异步刷新一次（不阻塞拉单），供 C1/17 判断
    this._ensureLoginInfoList();

    // T0-5 拉单 owner：登记平台并幂等包装适配器列表方法（模式 off 时行为不变）
    registerPullOwnerPlatform(this.platName);
    wrapAdapterListMethods(this.platformAdapter, this.platName);
    // T0-6：异步预热该平台账号凭据（不阻塞拉单启动；拉单包装层每轮仍会 await 确保已加载）
    ensurePlatformAccounts(this.platName).catch(error => {
      console.warn(`[平台账号] ${this.platName} 凭据预加载异常`, error);
    });

    // 拉单独立定时触发，不阻塞调度器
    this._startFetchLoop();
  }

  /**
   * 同角色登录列表刷新（5 分钟节流，所有白名单队列共用）
   * 供 C1 的 not_login 判断与 A17 使用
   */
  _ensureLoginInfoList() {
    if (dualRun || this.isTestOrder || !isPullEvidenceEnabled(this.platName)) return;
    if (loginInfoRefreshPromise) return;
    if (Date.now() - lastLoginInfoRefreshAt < 5 * 60 * 1000) return;
    lastLoginInfoRefreshAt = Date.now();
    loginInfoRefreshPromise = this._refreshLoginInfoList().finally(() => {
      loginInfoRefreshPromise = null;
    });
  }

  /**
   * 刷新同角色登录列表（queryLoginList 按当前 rule 拉取，含 link_user_id）
   * 失败不影响拉单，沿用本地旧列表
   */
  async _refreshLoginInfoList() {
    try {
      const rule = tokens.userInfo?.rule;
      if (!rule) return;
      const res = await svApi.queryLoginList({ rule });
      const records = (res?.data?.loginList || []).map(item => ({
        id: item.id,
        app_name: item.app_name,
        mobile: item.mobile,
        session_id: item.session_id,
        tid: item.tid,
        member_pwd: item.member_pwd,
        first: item.first,
        is_xiaohao: item.is_xiaohao,
        link_user_id: item.link_user_id,
        daily_ticket_count: item.daily_ticket_count,
        update_time: item.update_time
      }));
      const store = appUserInfo();
      store.setLoginInfoList(records.filter(item => item.is_xiaohao != 1));
      store.setAllLoginInfoList(records);
    } catch (error) {
      console.warn("刷新同角色登录信息失败", error);
    }
  }

  /**
   * 重置子类拉单相关状态（钩子方法）
   * 基类默认空实现，子类按需重写（如猎人重置水位线 lastFetchTimestamp）
   * 场景：stop→start 重启时，清空增量拉单的水位线，让首轮重新以当前时间起步，
   *       避免使用停机前的旧水位线（旧值远小于当前时间，中间订单大多查不到或已过截止，无意义）
   */
  resetFetchState() {}

  /**
   * 获取拉单锁超时阈值（毫秒），字典可配，默认 30000
   * 超过该时长 isFetching 仍未释放，tick 强制复位，避免翻页/接口卡死长时间占锁
   * @returns {number}
   */
  _getFetchLockTimeout() {
    const configured = Number(dictStore.dictInfo.fetchLockTimeout);
    return configured > 0 ? configured : 30000;
  }

  /**
   * 启动拉单循环（非阻塞，与调度器解耦）
   *
   * 每隔 getFetchInterval() 秒触发一次拉单。
   * 用 isFetching 标志防止 fetchOrders 并发执行：
   *   - 若上一次拉单尚未完成，本轮跳过，仅调度下一轮
   *   - 子类 fetchOrders 内部的 mockDelay 由调用方传 0 跳过，间隔由定时器控制
   *
   * 拉单锁超时强制复位：isFetching 持有超过 _getFetchLockTimeout() 则强制释放，
   * 让下一轮 tick 可重新拉单。用 _fetchStartedAt 比对保证被复位的旧 fetchOrders
   * 完成时不会误释放新一轮的锁。
   */
  _startFetchLoop() {
    const cycle = this.fetchCycle = Symbol();
    const tick = () => {
      if (!this.isRunning || cycle !== this.fetchCycle) return;

      // 同角色登录列表每 5 分钟最多刷新一次（白名单证据与 17 判断共用）
      this._ensureLoginInfoList();

      // 防重入：上一次拉单未完成则跳过本轮，仅调度下一轮
      if (!this.isFetching) {
        this.isFetching = true;
        // 记录本轮锁起始时间，用于超时强制复位
        this._fetchStartedAt = Date.now();
        // 闭包保存本轮 startedAt，finally 中比对，避免被复位的旧轮误释放新一轮的锁
        const myStartedAt = this._fetchStartedAt;
        // C2 拉单摘要：记录轮次间隔（max_round_gap_ms 用于判断客户端是否出现空窗）
        const roundStart = Date.now();
        if (this._pullStat.lastRoundAt) {
          const gap = roundStart - this._pullStat.lastRoundAt;
          if (gap > this._pullStat.maxGapMs) this._pullStat.maxGapMs = gap;
        }
        this._pullStat.lastRoundAt = roundStart;
        // 本轮拉单前统计适配器 logger 中"拉单失败"类 error 日志数（对比用）
        const failLogsBefore = countFetchFailLogs(this.platformAdapter?.logger);
        // 传 0 跳过子类内部的 mockDelay，拉单间隔由定时器控制
        this.fetchOrders(0)
          .catch(e => console.error("拉单异常", e))
          .finally(() => {
            const failLogsAfter = countFetchFailLogs(
              this.platformAdapter?.logger
            );
            // 一轮拉单完成（含异常）即刷新心跳；fetchOrders 挂起/卡死时不刷新
            // → 超过阈值触发"无拉单日志"告警
            this.lastFetchTime = Date.now();
            // C2 拉单摘要：累加轮次/失败轮次/拉取-过滤-入队计数
            this._pullStat.rounds++;
            const stats = this._lastFetchStats;
            if (stats) {
              // 本轮无新增拉单失败且无处理异常才算成功轮次
              if (!stats.failed && failLogsAfter === failLogsBefore) {
                this._pullStat.okRounds++;
              }
              this._pullStat.returned += Number(stats.returned) || 0;
              this._pullStat.filtered += Number(stats.filtered) || 0;
              this._pullStat.enqueued += Number(stats.enqueued) || 0;
              this._lastFetchStats = null;
            }
            if (this.lastFetchTimestamp) {
              this._pullStat.lastFetchTimestamp = this.lastFetchTimestamp;
            }
            // 连续失败检测：本轮新增拉单失败日志（请求超时/网络异常）或处理异常 → 开始计时；
            // 任何一轮无新增失败 → 清零重计（2026-08-23）
            if (stats?.failed || failLogsAfter > failLogsBefore) {
              this._pullStat.failRounds++;
              this._consecutiveFetchFailStart =
                this._consecutiveFetchFailStart || Date.now();
            } else {
              this._consecutiveFetchFailStart = 0;
            }
            // 5 分钟窗口到期 → 写 1 条 L1 拉单摘要（不新增定时器）
            if (
              isPullEvidenceEnabled(this.platName) &&
              Date.now() - this._pullStat.windowStart >= 5 * 60 * 1000
            ) {
              this._flushPullSummary();
            }
            // 仅当 _fetchStartedAt 仍等于 myStartedAt 时才释放：
            //  - 若被超时复位，_fetchStartedAt 已被置 0，不释放（新一轮会自己管理）
            //  - 若已被新一轮覆盖，也不释放（交给新一轮的 finally）
            if (this._fetchStartedAt === myStartedAt) {
              this.isFetching = false;
              this._fetchStartedAt = 0;
            }
            // T0-5：本轮从本机分发取到的订单批量 ACK（未 ACK 由 hub 租约到期重放）
            flushPullDispatchAck(this.platName, "fetchOrderList");
          });
      } else if (this._fetchStartedAt > 0) {
        // isFetching 仍为 true：检测是否超时需要强制复位
        const heldMs = Date.now() - this._fetchStartedAt;
        if (heldMs > this._getFetchLockTimeout()) {
          console.warn(
            `[${this.platName}] 拉单锁持有 ${heldMs}ms 超过阈值 ${this._getFetchLockTimeout()}ms，强制复位 isFetching；` +
              `旧轮 fetchOrders 完成时不会误释放新一轮的锁（靠 startedAt 比对）`
          );
          // 置 0：旧轮 finally 中 startedAt 比对不匹配，不会误释放新一轮的锁
          this.isFetching = false;
          this._fetchStartedAt = 0;
        }
      }

      // 无论本轮是否执行拉单，都调度下一轮（间隔支持运行时字典调整）
      this.getFetchInterval().then(
        delay => {
          if (!this.isRunning || cycle !== this.fetchCycle) return;
          this._fetchTimer = setTimeout(tick, delay * 1000);
        },
        () => {
          // getFetchInterval 内部已有 try/catch，此处兜底防止调度链断裂
          if (!this.isRunning || cycle !== this.fetchCycle) return;
          this._fetchTimer = setTimeout(tick, 5 * 1000);
        }
      );
    };

    // 立即执行第一次拉单
    tick();
  }

  /**
   * 获取订单获取间隔
   * @returns {Promise<number>} 间隔时间（秒）
   */
  async getFetchInterval() {
    if (dualRun) return 5;
    try {
      const platQueueRule = window.localStorage.getItem("platQueueRule");
      if (!platQueueRule) {
        return 5; // 默认5秒
      }

      const rules = JSON.parse(platQueueRule);
      const rule = rules.find(item => item.platName === this.platName);

      return rule?.getInterval || 5;
    } catch (error) {
      console.error("获取获取间隔异常", error);
      return 5;
    }
  }

  /**
   * 获取订单所属系列 key，用于按系列控制并发（不同系列并行，同系列限并发）
   * 子类可按需重写，例如改为 app_type_code
   * @param {Object} order - 订单信息
   * @returns {string} 系列标识
   */
  getSeriesKey(order) {
    const seriesKey = dictStore.dictInfo.offerConcurrencySeriesKey;
    if (seriesKey) {
      return order[seriesKey] || "default";
    }
    return order?.app_name ?? "default";
  }

  /**
   * 字典项缺失时告警（同一实例同一 key 只告警一次，避免每单刷屏）
   * 走"队列级日志"通道（order_number 为空，与「报价队列-拉单摘要」同一写法）：
   * 适配器自带 logger 的 logList 只用于 countFetchFailLogs 判定，并不会被上传，
   * 写进去在生产里等同于不可见，起不到告警作用。
   * @param {string} key - 字典项名
   * @param {number} fallback - 实际生效的兜底值
   */
  _warnDictFallbackOnce(key, fallback) {
    if (!this._dictFallbackWarned) this._dictFallbackWarned = new Set();
    if (this._dictFallbackWarned.has(key)) return;
    this._dictFallbackWarned.add(key);
    const message = `字典项 ${key} 缺失，已使用兜底值 ${fallback}（请检查 sys_dict，兜底值与生产配置不一致会影响并发/超时）`;
    console.error(`[${this.platName}] ${message}`);
    logUpload(
      { plat_name: this.platName, app_name: "", order_number: "", type: 1 },
      [
        {
          opera_time: getCurrentTime(),
          des: message,
          level: "error",
          info: { plat_name: this.platName, key, fallback }
        }
      ]
    ).catch(() => {});
  }

  /**
   * 获取每系列并发数上限
   * @returns {Promise<number>}
   */
  getOfferConcurrencyPerSeries() {
    const configured = dictStore.dictInfo.offerConcurrencyPerSeries;
    if (!configured) {
      this._warnDictFallbackOnce(
        "offerConcurrencyPerSeries",
        DICT_FALLBACK.offerConcurrencyPerSeries
      );
      return DICT_FALLBACK.offerConcurrencyPerSeries;
    }
    return configured;
  }

  /**
   * 解析字典里的 JSON map（按原始字符串缓存，字典不变则不重复解析）
   * 调度扫描是按订单调用的，此前每个订单每次扫描都要 JSON.parse 一遍大连锁配置，
   * 队列积压越大无效开销越大（known-issues A2 的附带优化）
   * @param {string} key - 字典项名（仅用于缓存分区/告警）
   * @param {string|Object} raw - 字典原始值
   * @returns {Object|null} 解析失败返回 null
   */
  _parseDictJsonMap(key, raw) {
    if (!this._dictJsonMapCache) this._dictJsonMapCache = new Map();
    const cache = this._dictJsonMapCache;
    const cached = cache.get(key);
    if (cached && cached.raw === raw) return cached.parsed;
    let parsed = null;
    try {
      const value = typeof raw === "string" ? JSON.parse(raw) : raw;
      parsed = value && typeof value === "object" ? value : null;
    } catch (e) {
      console.warn(`解析 ${key} 失败，使用全局默认值`, e);
      parsed = null;
    }
    cache.set(key, { raw, parsed });
    return parsed;
  }

  /**
   * 获取指定系列的并发上限
   * 优先使用 bigChainSeriesConcurrency 字典字段中的专属配置，
   * 未配置时回退到全局 offerConcurrencyPerSeries
   * 无参调用时返回全局默认值（向后兼容）
   * @param {string} [sk] - 系列标识（app_name / app_type_code 等）
   * @returns {number}
   */
  _getSeriesConcurrencyLimit(sk) {
    let baseLimit =
      this._offerConcurrencyPerSeries ??
      dictStore.dictInfo.offerConcurrencyPerSeries;
    if (baseLimit === undefined || baseLimit === null) {
      baseLimit = DICT_FALLBACK.offerConcurrencyPerSeries;
      this._warnDictFallbackOnce(
        "offerConcurrencyPerSeries",
        DICT_FALLBACK.offerConcurrencyPerSeries
      );
    }

    // 解析大连锁专属并发配置
    const bigChainConfig = dictStore.dictInfo.bigChainSeriesConcurrency;
    if (bigChainConfig) {
      const configMap = this._parseDictJsonMap(
        "bigChainSeriesConcurrency",
        bigChainConfig
      );
      if (
        configMap &&
        sk &&
        configMap[sk] &&
        typeof configMap[sk] === "number"
      ) {
        return configMap[sk];
      }
    }

    return baseLimit;
  }

  /**
   * 获取指定系列的报价超时时间（毫秒）
   * 优先级：平台级 features.offerHandleTimeout（最高，如麻花 120s）>
   *         runConfig 局部覆盖（instance/app_name/app_type/device）>
   *         系列级 bigChainSeriesTimeout[sk]（大连锁专属，如万达 60s）>
   *         runConfig 全局覆盖 > 全局 offerHandleTimeout 字典 > 默认 30s
   * @param {string} [sk] - 系列标识（app_name / app_type_code 等）
   * @param {Object} [order] - 当前订单（可选，用于读取 app_name / app_type）
   * @returns {number} 报价超时时间（毫秒）
   */
  _getSeriesTimeout(sk, order = null) {
    const platformTimeout =
      this.platformAdapter?.config?.features?.offerHandleTimeout;
    const bigChainTimeoutConfig = dictStore.dictInfo.bigChainSeriesTimeout;
    const bigChainTimeoutMap = bigChainTimeoutConfig
      ? this._parseDictJsonMap("bigChainSeriesTimeout", bigChainTimeoutConfig)
      : null;
    const appName = order?.app_name || order?.appName || sk || "";
    const appType =
      (appName && GET_APP_INFO(appName)?.app_type_code) ||
      order?.app_type_code ||
      "";
    const resolved = resolveOfferHandleTimeout({
      appName,
      appType,
      seriesKey: sk,
      platformTimeout,
      bigChainTimeoutMap,
      dictInfo: dictStore.dictInfo,
      defaultTimeout: DICT_FALLBACK.offerHandleTimeout
    });
    if (resolved.usedFallback) {
      this._warnDictFallbackOnce(
        "offerHandleTimeout",
        DICT_FALLBACK.offerHandleTimeout
      );
    }
    return resolved.timeoutMs;
  }

  /**
   * 解析当前订单的超时守卫运行配置（T1-6：runConfig 覆盖 > sys_dict > 默认 off）
   */
  _resolveOfferTimeoutGuard(order, timeoutMs = DICT_FALLBACK.offerHandleTimeout) {
    const appName = order?.app_name || order?.appName || "";
    const appType =
      (appName && GET_APP_INFO(appName)?.app_type_code) ||
      order?.app_type_code ||
      "";
    return resolveOfferTimeoutGuardConfig({
      appName,
      appType,
      timeoutMs,
      dictInfo: dictStore.dictInfo
    });
  }

  /**
   * 报价超时治理开关：runConfig / 字典 offerTimeoutGuardMode=on 即启用；
   * offerTimeoutGuardApps 为空或包含 "*" 时对所有 app 生效（统一开启无需列全 app_name），
   * 配置了具体名单时仅名单内 app 生效。默认 off（行为与旧版一致）。
   */
  _isOfferTimeoutGuardEnabled(order) {
    return this._resolveOfferTimeoutGuard(order).enabled;
  }

  /**
   * 提交阶段预留预算（毫秒）：给 submitOffer 等尾部步骤留时间，
   * 取价/锁座不得超过 deadlineAt - reserve；默认 2000，最多占超时的一半
   */
  _getOfferSubmitReserveMs(timeoutMs, order = null) {
    return this._resolveOfferTimeoutGuard(order, timeoutMs).configuredReserveMs;
  }

  /**
   * 申请设备内按 app_name 的执行通道（跨平台队列共享；默认关闭）
   * 由外层 finally 释放，底层异步报价未结束时延后释放
   */
  async _acquireOfferAppGateLease(order) {
    return enterAppGate(order.app_name || order.appName, "offer", order,
      this._shouldSkipOfferEndTimeCheck());
  }

  /**
   * 记录某系列正在执行的订单号（与 runningCountBySeries 同步维护）
   * @param {string} sk - 系列标识
   * @param {string} orderNumber - 订单号
   */
  _addRunningOrder(sk, orderNumber) {
    if (!this.runningOrdersBySeries.has(sk)) {
      this.runningOrdersBySeries.set(sk, new Set());
    }
    this.runningOrdersBySeries.get(sk).add(orderNumber);
  }

  /**
   * 移除某系列已完成的订单号（与 runningCountBySeries 同步维护）
   * @param {string} sk - 系列标识
   * @param {string} orderNumber - 订单号
   */
  _removeRunningOrder(sk, orderNumber) {
    const set = this.runningOrdersBySeries.get(sk);
    if (set) {
      set.delete(orderNumber);
      if (set.size === 0) {
        this.runningOrdersBySeries.delete(sk);
      }
    }
  }

  /**
   * 获取某系列正在执行的订单号列表（用于诊断日志）
   * @param {string} sk - 系列标识
   * @returns {string[]} 订单号数组，无则空数组
   */
  _getRunningOrders(sk) {
    const set = this.runningOrdersBySeries.get(sk);
    return set ? [...set] : [];
  }

  /**
   * 判断指定系列是否为大连锁系列（在 bigChainSeriesConcurrency 中有专属配置）
   * @param {string} sk - 系列标识
   * @returns {boolean}
   */
  _isBigChainSeries(sk) {
    const bigChainConfig = dictStore.dictInfo.bigChainSeriesConcurrency;
    if (!bigChainConfig) return false;
    const configMap = this._parseDictJsonMap(
      "bigChainSeriesConcurrency",
      bigChainConfig
    );
    return Boolean(configMap && sk && typeof configMap[sk] === "number");
  }

  /**
   * 判断订单是否满足调度条件（距截止、系列并发由调用方另判）
   * @param {Object} order
   * @param {number} now
   * @returns {boolean}
   */
  _isOrderDeadlineRunnable(order, now = Date.now()) {
    const skipCheck = this._shouldSkipOfferEndTimeCheck();
    if (skipCheck) return true;
    const minOfferHandleEndTime = dictStore.dictInfo.minOfferHandleEndTime;
    if (!order.offer_end_time) return true;
    return order.offer_end_time - now > minOfferHandleEndTime;
  }

  /**
   * 是否跳过报价截止时间校验
   * 基类行为：读取 platformAdapter.config.features.skipOfferEndTimeCheck
   * 子类（如 MayiOfferQueue）可覆盖此方法，根据字典表动态决定
   * @returns {boolean} true=跳过截止校验，false=按 offer_end_time 校验
   */
  _shouldSkipOfferEndTimeCheck() {
    return (
      this.platformAdapter?.config?.features?.skipOfferEndTimeCheck === true
    );
  }

  /**
   * 队列中排在本单之前、同系列且可被调度器选中的订单（仅同系列排队）
   * @param {Object} order
   * @returns {string[]} 同系列前方待调度订单号
   */
  _getRunnableSameSeriesAhead(order) {
    const sk = this.getSeriesKey(order);
    const idx = this.queue.findIndex(
      o => o.order_number === order.order_number
    );
    if (idx <= 0) return [];
    const now = Date.now();
    const ahead = [];
    for (let i = 0; i < idx; i++) {
      const o = this.queue[i];
      if (this.getSeriesKey(o) !== sk) continue;
      if (!this._isOrderDeadlineRunnable(o, now)) continue;
      ahead.push(o.order_number);
    }
    return ahead;
  }

  /**
   * 同系列调度阻塞原因（不含其他影院/类型的全局排队）
   * @param {Object} order
   * @returns {string[]}
   */
  _getSeriesBlockReasons(order) {
    const sk = this.getSeriesKey(order);
    const limit = Number(this._getSeriesConcurrencyLimit(sk)) || 2;
    const running = this.runningCountBySeries.get(sk) || 0;
    const reasons = [];
    const now = Date.now();

    if (!this._isOrderDeadlineRunnable(order, now)) {
      const remain = order.offer_end_time - now;
      reasons.push(
        `【本单不可调度】距报价截止过近(剩余${remain}ms，需大于${dictStore.dictInfo.minOfferHandleEndTime}ms)`
      );
      return reasons;
    }

    if (running >= limit) {
      const isBigChain = this._isBigChainSeries(sk);
      reasons.push(
        `【同系列阻塞】${sk}${isBigChain ? "(大连锁)" : ""} 已有 ${running} 单正在报价，达到并发上限 ${limit}，本单需等同系列报完`
      );
    }

    const aheadSameSeries = this._getRunnableSameSeriesAhead(order);
    if (aheadSameSeries.length > 0) {
      reasons.push(
        `【同系列排队】${sk} 前面还有 ${aheadSameSeries.length} 单同系列待调度(订单号: ${aheadSameSeries.join("、")})，本单需等它们先跑`
      );
    }

    if (!reasons.length) {
      if (this.isOfferRunning) {
        reasons.push(
          `【同系列畅通】${sk} 当前无同系列阻塞(${running}/${limit})，可与其它系列并行，无需等同系列其它单`
        );
      } else {
        reasons.push(`【同系列畅通】${sk} 调度器空闲，本单将尽快开始报价`);
      }
    }

    return reasons;
  }

  /**
   * 同系列调度结论（一行中文，便于日志检索）
   * @param {Object} order
   * @returns {string}
   */
  _buildSeriesDelaySummary(order) {
    const reasons = this._getSeriesBlockReasons(order);
    const blocked = reasons.some(
      r => r.includes("阻塞") || r.includes("排队") || r.includes("不可调度")
    );
    if (blocked) return reasons.join("；");
    return reasons[0] || "同系列无阻塞";
  }

  /**
   * 构建入队时的同系列调度快照
   * @param {Object} order
   * @returns {Object}
   */
  _buildScheduleSnapshot(order) {
    const sk = this.getSeriesKey(order);
    const limit = Number(this._getSeriesConcurrencyLimit(sk)) || 2;
    const running = this.runningCountBySeries.get(sk) || 0;
    const aheadSameSeries = this._getRunnableSameSeriesAhead(order);
    return {
      // 说明: "入队时【同系列】调度诊断：仅分析本系列是否被同类型挡住，其它系列排队不计入阻塞",
      调度结论: this._buildSeriesDelaySummary(order),
      // 订单号: order.order_number,
      // 系列标识: sk,
      本系列正在报价数: running,
      本系列正在报价订单号: this._getRunningOrders(sk),
      本系列并发上限: limit,
      本系列是否大连锁: this._isBigChainSeries(sk),
      // 同系列阻塞原因: this._getSeriesBlockReasons(order),
      同系列前方排队订单: aheadSameSeries
      // 调度器是否在运行: this.isOfferRunning,
      // 各系列正在报价数: Object.fromEntries(this.runningCountBySeries),
      // 各系列正在报价订单号: Object.fromEntries(
      //   [...this.runningOrdersBySeries.entries()].map(([k, v]) => [k, [...v]])
      // )
      // 全局队列仅供参考: {
      //   总队列长度: this.queue.length,
      //   本单在总队列排位: globalPos >= 0 ? globalPos + 1 : null,
      //   备注: "总排位含其它系列订单，不代表本系列需等待这么多单"
      // }
    };
  }

  /**
   * 获取订单（子类实现）
   * @param {number} fetchDelay - 获取间隔
   * @returns {Promise<void>}
   */
  async fetchOrders(fetchDelay) {
    throw new Error(`平台 ${this.platName} 未实现 fetchOrders 方法`);
  }

  /**
   * 处理新订单（通用逻辑）
   * @param {Object} item - 订单信息
   * @param {Object} oldOrder - 旧订单信息（可选）
   */
  handleNewOrder(item, oldOrder = null) {
    // 增加报价截止时间判断，小于等于阈值则不处理
    const skipCheck = this._shouldSkipOfferEndTimeCheck();
    if (!skipCheck) {
      const now = Date.now();
      if (
        item.offer_end_time &&
        item.offer_end_time - now <= dictStore.dictInfo.minOfferQueueEndTime
      ) {
        const threshold = Number(dictStore.dictInfo.minOfferQueueEndTime) || 0;
        const remaining = item.offer_end_time - now;
        // A 页面记录 + B L2 明细：截止不足不再静默丢弃（2026-10-19）
        this._recordDiscard(item, {
          reason: "deadline",
          errType: 16,
          errMsg: `入队前丢弃：距报价截止不足（剩余${remaining}ms，阈值${threshold}ms）`,
          detail: { remaining_ms: remaining, threshold_ms: threshold }
        });
        return;
      }
    }

    // 去重检查：订单已在 handledOrders 或队列中，跳过
    const orderKey = `${item.plat_name}_${item.order_number}`;
    if (this.handledOrders.has(orderKey)) {
      return;
    }
    // 也检查是否已在队列中（兜底：handledOrders 被淘汰时也能拦住）
    if (this.queue.some(o => o.order_number === item.order_number)) {
      return;
    }
    this.handledOrders.set(orderKey, 1);

    // 如果 handledOrders 的大小超过了容量上限（字典可配，默认500），则移除最早添加的条目
    const handledOrdersCapacity =
      Number(dictStore.dictInfo.handledOrdersCapacity) || 500;
    if (this.handledOrders.size > handledOrdersCapacity) {
      const firstKey = this.handledOrders.keys().next().value;
      if (firstKey !== undefined) {
        this.handledOrders.delete(firstKey);
      }
    }

    const logger = new Logger({ logType: 1 });
    logger.init(item);
    // 订单入口快照：newOrder/oldOrder 全量展示（排查取字段用），体积由 sanitize/后端截断兜底
    logger.infoSave("新的待报价订单", { newOrder: item, oldOrder });
    item._offerEnqueueAt = Date.now();

    this.insertOrderIntoQueue(item);

    if (this.isOfferRunning) {
      // 调度器运行中：本系列不阻塞则立即派出，不等 finish 回调唤醒
      const sk = this.getSeriesKey(item);
      const limit = this._getSeriesConcurrencyLimit(sk);
      const running = this.runningCountBySeries.get(sk) || 0;
      if (running < limit) {
        // 路径①：本系列畅通，立即派出
        const idx = this.queue.findIndex(
          o => o.order_number === item.order_number
        );
        if (idx !== -1) this.queue.splice(idx, 1);
        this.runningCountBySeries.set(sk, running + 1);
        this._addRunningOrder(sk, item.order_number);
        const p = this.orderHandle(item);
        p.finally(() => {
          this.runningCountBySeries.set(
            sk,
            Math.max(0, (this.runningCountBySeries.get(sk) || 0) - 1)
          );
          this._removeRunningOrder(sk, item.order_number);
          // 订单完成后批量唤醒队列中其他畅通订单（含 allIdle 检查与 isOfferRunning 释放）
          this._dispatchBatch();
        });
        // 立即派出当前单后，批量扫队列把所有畅通的一起派
        // 覆盖场景：tryStartOne 尚在 getOfferConcurrencyPerSeries 未执行时，
        // 队列中已有其他畅通订单可一并派出
        this._dispatchBatch();
      } else {
        // 路径②：本系列阻塞，进队列等待
        item._offerEnqueueBlockReasons = this._getSeriesBlockReasons(item);
        item._offerEnqueueDelaySummary = this._buildSeriesDelaySummary(item);
        const snapshot = this._buildScheduleSnapshot(item);
        snapshot.调度路径 = "②本系列阻塞";
        logger.infoSave(`订单入队-调度诊断`, snapshot);
      }
    } else {
      // 路径③：调度器空闲，触发 startProcessingQueue
      const sk = this.getSeriesKey(item);
      const limit = this._getSeriesConcurrencyLimit(sk);
      logger.infoSave("订单入队-调度诊断", {
        调度路径: "③触发调度器启动",
        系列标识: sk,
        本系列并发上限: limit,
        队列长度: this.queue.length,
        说明: "调度器空闲，触发 startProcessingQueue"
      });
    }

    logger.logUpload();

    if (!this.isOfferRunning && this.isRunning) {
      this.startProcessingQueue();
    }
  }

  /**
   * 插入队列（按 offer_end_time 升序，二分查找插入位置）
   * 队列保持升序不变量：所有已入队元素的 offer_end_time 单调不降
   * @param {Object} order - 订单信息
   */
  insertOrderIntoQueue(order) {
    // 二分查找第一个 offer_end_time > order.offer_end_time 的位置
    // 与原 findIndex 语义一致：相等时插入到后方（稳定排序）
    let lo = 0,
      hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (order.offer_end_time < this.queue[mid].offer_end_time) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    // lo == hi 即插入位置：splice 在该处插入
    // 注：offer_end_time 为 undefined 时比较结果为 false，会落到 lo=hi=queue.length（末尾），与原 findIndex 行为一致
    this.queue.splice(lo, 0, order);
  }

  /**
   * 从队列中找第一个可执行的订单：未过期且其系列当前运行数未达上限
   * 过期订单（offer_end_time 已过校验阈值）会被主动从队列移除，避免长期堆积污染扫描。
   * @returns {{ order: Object, index: number } | null}
   */
  findNextOrderToRun() {
    const minOfferHandleEndTime = dictStore.dictInfo.minOfferHandleEndTime;
    const now = Date.now();
    const skipCheck = this._shouldSkipOfferEndTimeCheck();
    let removedExpired = 0;
    // 本轮扫描内已达并发上限的系列（同系列后续订单无需再算上限）
    const blockedSeries = new Set();
    for (let i = 0; i < this.queue.length; i++) {
      const order = this.queue[i];
      // 与其他检查点一致：offer_end_time 为空（异常情况）时不做过期判断
      if (
        !skipCheck &&
        order.offer_end_time &&
        order.offer_end_time - now <= minOfferHandleEndTime
      ) {
        // 主动出队：记录日志并从队列移除，避免下次扫描重复判断
        // 不写失败记录（入口校验拦截的订单未真正报价，写 record_fail 会污染统计）
        console.warn(
          `调度时移除已过期订单 order_number=${order.order_number} offer_end_time=${
            order.offer_end_time
          } remaining_ms=${order.offer_end_time - now}`,
          { platName: this.platName }
        );
        this.queue.splice(i, 1);
        i--;
        removedExpired++;
        continue;
      }
      const sk = this.getSeriesKey(order);
      // 方案C（known-issues A2）：本轮扫描内已判定达并发上限的系列直接跳过，
      // 不再为同系列的每个订单重复计算并发上限（该计算含字典 JSON 解析）
      if (blockedSeries.has(sk)) continue;
      const seriesLimit = this._getSeriesConcurrencyLimit(sk);
      if ((this.runningCountBySeries.get(sk) || 0) >= seriesLimit) {
        blockedSeries.add(sk);
        continue;
      }
      if (removedExpired > 0) {
        console.warn(
          `本轮调度主动移除 ${removedExpired} 个过期订单，platName=${this.platName}`
        );
      }
      return { order, index: i };
    }
    if (removedExpired > 0) {
      console.warn(
        `本轮调度主动移除 ${removedExpired} 个过期订单，platName=${this.platName}`
      );
    }
    return null;
  }

  /**
   * 开始处理队列（按系列有限并发：不同系列并行，同系列限并发）
   */
  startProcessingQueue() {
    this.isOfferRunning = true;
    this.runningCountBySeries.clear();
    this.runningOrdersBySeries.clear();
    this._offerConcurrencyPerSeries = this.getOfferConcurrencyPerSeries();
    this._dispatchBatch();
  }

  /**
   * 批量派出队列中所有可执行的订单
   * 同步 while 循环：不断调用 findNextOrderToRun 直到无可执行订单
   * 每个 orderHandle 完成后在 finally 中继续调用本方法唤醒下一轮
   * 全部系列空闲时释放 isOfferRunning 标志
   *
   * 注意：若 isOfferRunning 为 false（如被 finally 释放）但有可派订单，
   * 本方法会重新置 true，防止 handleNewOrder 误判调度器空闲而重复触发
   * startProcessingQueue（其内部 runningCountBySeries.clear() 会导致计数错乱）
   */
  _dispatchBatch() {
    if (!this.isRunning) return;
    if (!this.isOfferRunning) {
      this.isOfferRunning = true;
    }
    while (this.isRunning) {
      const next = this.findNextOrderToRun();
      if (!next) {
        if (this.queue.length > 0) {
          const blockedSummary = this.queue.map(order => ({
            订单号: order.order_number,
            系列: this.getSeriesKey(order),
            同系列调度结论: this._buildSeriesDelaySummary(order)
          }));
          console.warn("队列暂无可调度订单(按同系列诊断)", {
            说明: "以下为队列内各单同系列阻塞情况",
            platName: this.platName,
            队列长度: this.queue.length,
            各系列正在报价数: Object.fromEntries(this.runningCountBySeries),
            每系列并发上限: this._getSeriesConcurrencyLimit(),
            blockedSummary
          });
        }
        break;
      }
      const { order, index } = next;
      this.queue.splice(index, 1);
      const sk = this.getSeriesKey(order);
      this.runningCountBySeries.set(
        sk,
        (this.runningCountBySeries.get(sk) || 0) + 1
      );
      this._addRunningOrder(sk, order.order_number);
      const cycle = this.fetchCycle;
      const p = this.orderHandle(order);
      p.finally(() => {
        if (dualRun && this.fetchCycle !== cycle) return;
        this.runningCountBySeries.set(
          sk,
          Math.max(0, (this.runningCountBySeries.get(sk) || 0) - 1)
        );
        this._removeRunningOrder(sk, order.order_number);
        this._dispatchBatch();
      });
    }
    const allIdle = [...this.runningCountBySeries.values()].every(c => c === 0);
    // 当所有系列都空闲时，无论当前队列中是否还有「暂时不可执行」的订单，
    // 都认为本轮调度已经结束，释放 isOfferRunning 标记，
    // 以便后续新订单到来时可以重新触发队列启动，避免队列进入“假运行”阻塞状态。
    if (allIdle) {
      if (this.queue.length > 0) {
        console.warn(
          "当前无执行中的报价任务，但队列中仍有未满足执行条件的订单，等待下一轮调度",
          this.queue
        );
      }
      this.isOfferRunning = false;
    }
  }

  /**
   * 处理订单（通用逻辑）
   * @param {Object} order - 订单信息
   * @returns {Promise<Object>} 处理结果
   */
  async orderHandle(order) {
    const accounts = getQuoteAccounts(this.platName);
    const list = accounts.length
      ? accounts
      : [getCurrentPlatformAccountId()].filter(Boolean);
    if (!list.length) {
      return this._orderHandleForAccount({ ...order });
    }
    const results = [];
    const cycle = this.fetchCycle;
    // 仅在同一订单的本轮报价内共享计算，凭据、提交和落库始终按账号隔离。
    const pricing = dualRun ? { cycle } : null;
    const attempt = async (accountId, index) => {
      if (dualRun && (!this.isRunning || this.fetchCycle !== cycle)) return;
      const orderForAccount = { ...order, platform_account: accountId };
      audit(orderForAccount, "quote_start", { attempt:index+1 });
      let result;
      try {
        result = await this._orderHandleForAccount(orderForAccount, pricing);
      } finally {
        audit(orderForAccount, "quote_result", { attempt:index+1,
          result:result?.res ? "accepted" : "failed", err_type:Number(result?.err_type) || 0 });
      }
      recordQuoteOutcome({
        plat: this.platName,
        orderNumber: order.order_number,
        appName: order.app_name || order.appName || "",
        accountId,
        ok: !!result?.res
      });
      return result;
    };
    if (dualRun) {
      results.push(...await Promise.all(list.map(attempt)));
    } else {
      for (const id of list) results.push(await attempt(id, results.length));
    }
    return results.find(item => item?.res) || results[results.length - 1];
  }

  /**
   * 单账号报价处理主体（T0-6 从 orderHandle 拆出；保留原有 gate/超时/记录/清理顺序）
   * @param {Object} order - 已带 platform_account 的订单副本
   * @returns {Promise<Object>} 处理结果
   */
  async _orderHandleForAccount(order, pricing) {
    const logger = new Logger({ logType: 1 });
    let gateLease = null;
    let pendingOffer;
    try {
      if (this.isRunning || this.isTestOrder) {
        logger.init(order);
        // 紧急屏蔽即时生效：订单可能在被屏蔽前已经入队，出队执行时再判一次；
        // 命中则补记丢弃证据并直接跳过，不再调用平台报价。
        const blockedFilmName = order.film_name ?? order.movie_name ?? "";
        const filmBlock = checkFilmBlocked(blockedFilmName);
        if (filmBlock.blocked) {
          logger.warnSave(
            `影片已被全局屏蔽，跳过报价（${blockedFilmName}，命中「${filmBlock.matched}」）`
          );
          const blockDetail = {
            source: "blockedFilm",
            film_name: blockedFilmName,
            matched: filmBlock.matched
          };
          this._recordDiscard(order, {
            reason: "blocked_film",
            errType: OFFER_DISCARD_ERR_TYPE.blocked_film,
            errMsg: this._buildDiscardMessage(
              {
                reason: "blocked_film",
                app_name: order.app_name || order.appName || "",
                detail: blockDetail
              },
              order
            ),
            detail: blockDetail,
            appName: order.app_name || order.appName || "",
            force: true
          });
          logger.logUpload();
          return;
        }
        // 设备内按 app_name 的全局执行通道（字典灰度，默认 off）；等待不计入订单报价处理预算
        const gateAcquireStartAt = Date.now();
        try {
          gateLease = await this._acquireOfferAppGateLease(order);
        } catch (error) {
          const err_msg = error.message + "，已放弃本次报价";
          const appNameForMetric = order.app_name || order.appName || "";
          const appTypeForMetric =
            (appNameForMetric &&
              GET_APP_INFO(appNameForMetric)?.app_type_code) ||
            order.app_type_code ||
            "";
          logger.errorSave(err_msg, {
            reason: error.code,
            waited_ms: error.waitedMs,
            gate_mode: error.gateMode || ""
          });
          if (!this.isTestOrder) {
            enqueueGateQuoteFailureMetric({
              appType: appTypeForMetric,
              appName: appNameForMetric,
              platName: this.platName,
              order,
              gateMode: error.gateMode || "",
              gateWaitMs:
                error.code === "gate_acquire_error" ? null : error.waitedMs,
              gateHoldMs: null,
              queueWaitMs: order._offerEnqueueAt
                ? Math.max(0, gateAcquireStartAt - order._offerEnqueueAt)
                : null,
              totalDurationMs: Math.max(0, Date.now() - gateAcquireStartAt),
              errType: getOfferFailType(err_msg),
              errMsg: err_msg,
              failureStage: error.code || "gate_acquire_error"
            });
          }
          await this.addOrderHandleRecord(order, { err_msg }, logger);
          logger.logUpload();
          return { err_msg };
        }
        if (gateLease?.waitedMs > 0) {
          logger.infoSave("报价等待应用级执行通道", {
            app_name: order.app_name || order.appName || "",
            waited_ms: gateLease.waitedMs,
            gate_mode: gateLease.mode
          });
        }
        const orderHandleStartAt = Date.now();
        let offerResult;
        const minOfferHandleEndTime = dictStore.dictInfo.minOfferHandleEndTime;
        // 提前计算系列标识，供后续并发控制、超时配置、诊断日志统一使用
        const sk = this.getSeriesKey(order);
        // 报价超时：平台级硬编码 > runConfig 局部 > bigChainSeriesTimeout > runConfig 全局 > 字典 > 默认 30s
        const offerHandleTimeout = this._getSeriesTimeout(sk, order);
        let guardEnabledForRecord = false;
        const skipDeadlineCheck = this._shouldSkipOfferEndTimeCheck();
        if (
          !skipDeadlineCheck &&
          order.offer_end_time &&
          order.offer_end_time - new Date().getTime() <= minOfferHandleEndTime
        ) {
          const skipMsg = `订单报价截止时间小于等于${minOfferHandleEndTime}毫秒，跳过报价`;
          logger.warnSave(skipMsg, {
            offer_end_time: order.offer_end_time,
            current_time: new Date().getTime(),
            gate_mode: gateLease?.mode || "off",
            gate_wait_ms:
              gateLease?.mode === "on" ? gateLease.waitedMs : null
          });
          if (gateLease?.mode === "on") {
            recordAppGateAbandon(gateLease, "gate_post_wait_expired");
            if (!this.isTestOrder) {
              const appNameForMetric = order.app_name || order.appName || "";
              const appTypeForMetric =
                (appNameForMetric &&
                  GET_APP_INFO(appNameForMetric)?.app_type_code) ||
                order.app_type_code ||
                "";
              enqueueGateQuoteFailureMetric({
                appType: appTypeForMetric,
                appName: appNameForMetric,
                platName: this.platName,
                order,
                gateMode: "on",
                gateWaitMs: gateLease.waitedMs,
                gateStartedAt: gateLease.startedAt ?? null,
                queueWaitMs: order._offerEnqueueAt
                  ? Math.max(0, orderHandleStartAt - order._offerEnqueueAt)
                  : null,
                totalDurationMs: Math.max(0, Date.now() - orderHandleStartAt),
                errType: getOfferFailType(skipMsg),
                errMsg: skipMsg,
                failureStage: "gate_post_wait_expired"
              });
            }
          }
        } else {
          // 平台同步报价检查：查最近50条报价记录，若当前订单已被平台报价则跳过
          const platformCheckStartAt = Date.now();
          const platformQuoteRecord = await this._checkPlatformAlreadyQuoted(
            order,
            logger
          );
          const platformCheckDurationMs = Date.now() - platformCheckStartAt;
          if (platformQuoteRecord) {
            logger.infoSave("平台已报价，跳过报价流程");
            await this.addOrderHandleRecord(
              order,
              {
                offerRule: {},
                err_msg: "平台已报价"
              },
              logger,
              {
                offer_duration: Date.now() - orderHandleStartAt,
                queue_wait_ms: order._offerEnqueueAt
                  ? orderHandleStartAt - order._offerEnqueueAt
                  : null,
                offer_from: 1,
                plat_rule_id: platformQuoteRecord.rule_id || null
              }
            );
            logger.logUpload();
            return;
          }

          // logger.infoSave("开始处理订单", { order });
          const queueWaitMs = order._offerEnqueueAt
            ? orderHandleStartAt - order._offerEnqueueAt
            : null;
          const seriesRunning = this.runningCountBySeries.get(sk) || 0;
          logger.infoSave("订单报价链路开始", {
            入队到开跑耗时ms: queueWaitMs,
            应用级通道模式: gateLease?.mode || "off",
            应用级通道等待ms:
              gateLease?.mode === "on" ? gateLease.waitedMs : null,
            本系列正在报价数: seriesRunning,
            本系列正在报价订单号: this._getRunningOrders(sk)
          });
          if (queueWaitMs != null && queueWaitMs >= 1000) {
            logger.infoSave(
              `订单等待${(queueWaitMs / 1000).toFixed(1)}秒后开始报价`
            );
          }
          // 超时保护：超过 offerHandleTimeout 直接结束，不再等待报价结果
          // 若 submitOffer 已在超时前发出，singleOffer 内部会在完成后自行补写成功报价记录
          // 超时治理开启时：处理预算从 orderHandle 入口起算（含平台已报价检查），并预留提交预算
          const guardConfig = this._resolveOfferTimeoutGuard(
            order,
            offerHandleTimeout
          );
          const timeoutGuardEnabled = guardConfig.enabled;
          guardEnabledForRecord = timeoutGuardEnabled;
          const singleOfferStartAt = timeoutGuardEnabled
            ? orderHandleStartAt
            : Date.now();
          const offerDeadlineAt = singleOfferStartAt + offerHandleTimeout;
          const submitReserveMs = timeoutGuardEnabled
            ? guardConfig.submitReserveMs
            : 0;
          const priceDeadlineAt = offerDeadlineAt - submitReserveMs;
          const timeoutFlag = { value: false };
          let timeoutTimer = null;
          const gateMode = gateLease.mode;
          const effectiveGateWaitMs =
            gateMode === "on" ? gateLease.waitedMs : null;
          const effectiveGateStartedAt =
            gateMode === "on" || gateMode === "observe"
              ? gateLease?.startedAt ?? null
              : null;
          const nowBeforeOffer = Date.now();
          if (timeoutGuardEnabled && nowBeforeOffer >= priceDeadlineAt) {
            const reserveTriggered =
              submitReserveMs > 0 && nowBeforeOffer < offerDeadlineAt;
            const guardErrMsg = "报价处理超时，取价预算耗尽";
            logger.errorSave(guardErrMsg, {
              stage: "pre_offer_budget",
              offer_handle_timeout_ms: offerHandleTimeout,
              submit_reserve_ms: submitReserveMs,
              elapsed_ms: nowBeforeOffer - singleOfferStartAt,
              reserve_triggered: reserveTriggered
            });
            if (!this.isTestOrder) {
              const appNameForMetric = order.app_name || order.appName || "";
              const appTypeForMetric =
                (appNameForMetric &&
                  GET_APP_INFO(appNameForMetric)?.app_type_code) ||
                order.app_type_code ||
                "";
              enqueueGateQuoteFailureMetric({
                appType: appTypeForMetric,
                appName: appNameForMetric,
                platName: this.platName,
                order,
                gateMode,
                gateWaitMs: effectiveGateWaitMs,
                gateStartedAt: effectiveGateStartedAt,
                queueWaitMs,
                totalDurationMs: Math.max(0, nowBeforeOffer - orderHandleStartAt),
                errType: getOfferFailType(guardErrMsg),
                errMsg: guardErrMsg,
                failureStage: "timeout_guard"
              });
            }
            offerResult = {
              err_msg: guardErrMsg,
              guardIntercepted: true,
              reserveTriggered,
              interceptStage: "pre_offer_budget"
            };
          } else {
            pendingOffer = this.singleOffer({
              pricing,
              gateLease,
              order,
              offerList: [], // 动态调价暂时不用先传空
              logger,
              timeoutFlag,
              deadlineAt: offerDeadlineAt,
              priceDeadlineAt,
              submitReserveMs,
              timeoutGuardEnabled,
              queueWaitMs,
              gateWaitMs: effectiveGateWaitMs,
              gateMode,
              gateStartedAt: effectiveGateStartedAt
            });
            offerResult = await Promise.race([
              pendingOffer,
              new Promise(resolve => {
                timeoutTimer = setTimeout(
                  () => {
                    timeoutFlag.value = true;
                    timeoutFlag.timeoutAt = Date.now();
                    logger.errorSave("订单报价处理超时");
                    resolve();
                  },
                  Math.max(0, offerDeadlineAt - Date.now())
                );
              })
            ]);
            if (timeoutTimer) clearTimeout(timeoutTimer);
          }
          const singleOfferDurationMs = Date.now() - singleOfferStartAt;
          if (!this.isTestOrder) {
            const appNameForMetric = order.app_name || order.appName || "";
            const appTypeForMetric =
              (appNameForMetric &&
                GET_APP_INFO(appNameForMetric)?.app_type_code) ||
              order.app_type_code ||
              "";
            recordOfferTimeoutGuardOutcome({
              appName: appNameForMetric,
              appType: appTypeForMetric,
              platName: this.platName,
              guardEnabled: timeoutGuardEnabled,
              success: !!offerResult?.res,
              timedOut: !!(
                timeoutFlag.value ||
                offerResult?.guardIntercepted ||
                getOfferFailType(offerResult?.err_msg) === 13
              ),
              guardIntercepted: !!offerResult?.guardIntercepted,
              interceptStage: offerResult?.interceptStage || "",
              reserveTriggered: !!offerResult?.reserveTriggered,
              submitAttempted: !!offerResult?.submitAttempted,
              submitFailed: !!offerResult?.submitFailed,
              durationMs: Date.now() - orderHandleStartAt
            });
          }
          logger.infoSave("订单报价链路竞速结果", {
            order_number: order.order_number,
            总耗时ms: Date.now() - orderHandleStartAt,
            平台已报价检查耗时ms: platformCheckDurationMs,
            报价执行净耗时ms: singleOfferDurationMs,
            超时治理: timeoutGuardEnabled ? "on" : "off",
            超时治理来源: guardConfig.source,
            提交预留ms: submitReserveMs,
            守卫拦截: !!offerResult?.guardIntercepted,
            拦截阶段: offerResult?.interceptStage || "",
            触发预留线: !!offerResult?.reserveTriggered,
            hasOfferResult: !!offerResult,
            hasSubmitResult: !!offerResult?.res,
            hasOfferRule: !!offerResult?.offerRule,
            err_msg: offerResult?.err_msg || ""
          });
        }
        await this.addOrderHandleRecord(order, offerResult, logger, {
          offer_duration: Date.now() - orderHandleStartAt,
          queue_wait_ms: order._offerEnqueueAt
            ? orderHandleStartAt - order._offerEnqueueAt
            : null,
          guardEnabled: guardEnabledForRecord
        });
        logger.logUpload();
        return offerResult;
      } else {
        console.warn("订单报价队列已停止");
      }
    } catch (error) {
      logger.errorSave("订单执行报价异常", { error });
      logger.logUpload();
      console.error("订单执行报价异常", error);
    } finally {
      try {
        releaseAfterWork(gateLease, pendingOffer);
      } catch (error) {
        console.warn("释放应用级报价执行通道异常", error);
      }
    }
  }

  /**
   * 单个报价（通用逻辑）
   * @param {Object} params - 报价参数
   * @param {Object} params.order - 订单信息
   * @param {Array} params.offerList - 报价列表（可选）
   * @returns {Promise<Object>} 报价结果
   */
  async singleOffer(params) {
    const { order, gateLease } = params;
    const appName = order?.app_name || order?.appName || "";
    const gateStartAt = Date.now();
    let enteredWork = false;
    try {
      return await withAppGate(appName, "offer", order, gateLease, scope => {
        enteredWork = true;
        const resolvedMode = params.gateMode || scope?.mode || "";
        const resolvedWaitMs =
          resolvedMode === "on"
            ? params.gateWaitMs ?? scope?.waitedMs ?? null
            : null;
        const resolvedStartedAt =
          resolvedMode === "on" || resolvedMode === "observe"
            ? params.gateStartedAt ?? scope?.startedAt ?? null
            : null;
        return this._singleOffer({
          ...params,
          gateLease: scope,
          gateMode: resolvedMode,
          gateWaitMs: resolvedWaitMs,
          gateStartedAt: resolvedStartedAt
        });
      });
    } catch (error) {
      if (
        !enteredWork &&
        !gateLease &&
        !this.isTestOrder &&
        ["gate_wait_timeout", "gate_offer_expired", "gate_acquire_error"].includes(
          error?.code
        )
      ) {
        const err_msg = error.message + "，已放弃本次报价";
        const appTypeForMetric =
          (appName && GET_APP_INFO(appName)?.app_type_code) ||
          order?.app_type_code ||
          "";
        enqueueGateQuoteFailureMetric({
          appType: appTypeForMetric,
          appName,
          platName: this.platName,
          order,
          gateMode: error.gateMode || "",
          gateWaitMs:
            error.code === "gate_acquire_error" ? null : error.waitedMs,
          gateHoldMs: null,
          queueWaitMs: params?.queueWaitMs ?? null,
          totalDurationMs: Math.max(0, Date.now() - gateStartAt),
          errType: getOfferFailType(err_msg),
          errMsg: err_msg,
          failureStage: error.code
        });
      }
      throw error;
    }
  }

  async _singleOffer({
    pricing,
    gateLease,
    order,
    offerList = [],
    logger,
    timeoutFlag,
    deadlineAt,
    priceDeadlineAt,
    submitReserveMs = 0,
    timeoutGuardEnabled = false,
    queueWaitMs = null,
    gateWaitMs = null,
    gateMode = "",
    gateStartedAt = null
  }) {
    const log = logger ?? this.logger;
    const platformAdapter = order?.platform_account
      ? createAccountView(this.platformAdapter, order.platform_account)
      : this.platformAdapter;
    const credentialCtx = order?.platform_account
      ? getAccountParamContext(this.platName, order.platform_account)
      : null;
    let offerRule;
    // result 声明在 try 外，catch 块可访问（异常前若 getEndOfferPrice 已执行，result 可能有值）
    let result;
    try {
      log.infoSave("进入 singleOffer", {
        order_number: order.order_number,
        app_name: order.app_name,
        plat_name: order.plat_name
      });
      // 获取报价价格
      const calculate = async () => {
        const offerExample = getOfferPriceFun({
          appFlag: order.app_name,
          plat_name: this.platName,
          isTestOrder: this.isTestOrder
        });

        if (!offerExample) {
          console.error("获取报价实例失败");
          return;
        }

        return offerExample.getEndOfferPrice({
          gateLease,
          order,
          offerList,
          deadlineAt,
          priceDeadlineAt,
          timeoutFlag,
          timeoutGuardEnabled,
          queueWaitMs,
          gateWaitMs,
          gateMode,
          gateStartedAt
        });
      };
      result = await (pricing ? (pricing.base ||= calculate()) : calculate());

      // 超时守卫在 getEndOfferPrice 阶段内主动拦截：保留拦截标记与阶段供监控聚合
      if (result?.guardIntercepted) {
        return {
          offerRule: result?.offerRule,
          err_msg: result.err_msg || "报价处理超时，取价预算耗尽",
          err_info: result?.err_info,
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit,
          guardIntercepted: true,
          reserveTriggered: !!result?.reserveTriggered,
          interceptStage: result?.interceptStage || "price_budget"
        };
      }

      // 超时检查：getEndOfferPrice 耗时过长已超时，不再继续后续提交流程
      // 清空超时时间点之前的日志，保留后半段（真实 err_msg 等）单独上传
      if (
        timeoutFlag?.value ||
        (timeoutGuardEnabled && deadlineAt && Date.now() >= deadlineAt)
      ) {
        if (timeoutFlag?.timeoutAt) log.clearLogsBefore(timeoutFlag.timeoutAt);
        log.infoSave("getEndOfferPrice 完成后检测到已超时，跳过提交报价", {
          result
        });
        log.logUpload();
        // 透传 cinemaInfo/cacheHit：getEndOfferPrice 已完成，cinemaInfo 可能已解析（影院/影片查询后），
        // 失败记录仍可写入 third_party_ids 供后续订单复用
        return {
          offerRule: result?.offerRule,
          err_msg: "报价处理超时，已跳过提交",
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit,
          guardIntercepted: !!timeoutGuardEnabled,
          interceptStage: timeoutGuardEnabled ? "after_price_timeout" : ""
        };
      }

      const reserveTriggered = !!(
        timeoutGuardEnabled &&
        submitReserveMs > 0 &&
        priceDeadlineAt &&
        Date.now() >= priceDeadlineAt
      );

      log.infoSave("getEndOfferPrice 返回", {
        order_number: order.order_number,
        hasResult: !!result,
        hasEndPrice: !!result?.endPrice,
        hasOfferRule: !!result?.offerRule,
        err_msg: result?.err_msg || ""
      });

      // result: {endPrice, offerRule} | {offerRule, err_msg, err_info} | {err_msg, err_info}
      if (!result) {
        console.error("获取最终报价返回空");
        return;
      }

      const { endPrice, err_msg, err_info, app_name } = result || {};
      offerRule = result?.offerRule;
      if (!endPrice) {
        // 透传 cinemaInfo/cacheHit：超限价、券无库存、无可用卡、影厅未含规则等失败
        // 均发生在影院/影片查询之后，cinemaInfo 已有值，失败记录写入 third_party_ids 供后续订单复用
        return {
          offerRule,
          // 2026-10-20：上游没有 err_msg 时不再写空原因；兜底为可读的最终失败阶段，
          // 具体平台（如 Wanda）应尽量在 getMovieInfo/getTargetShow 里写入更精确的 errorSave
          err_msg: err_msg || "未获取到最终报价（场次/影片/价格/规则匹配失败）",
          err_info,
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit
        };
      }

      // 特殊处理：wanxiangh5
      if (app_name === "wanxiangh5") {
        order.app_name = app_name;
      }

      // 动态调价处理
      const adjust = () => dynamicPrice({ order, offerRule, logger: log });
      const finalPrice = await (pricing ? (pricing.adjusted ||= adjust()) : adjust());
      if (pricing) offerRule = { ...offerRule };
      offerRule.offer_end_amount = finalPrice;

      // 按平台配置决定是否需要获取规则ID
      let rule_id, member_price;
      if (platformAdapter.config.features.isNeedRuleId) {
        rule_id = await this.getRuleId(order, log, offerRule);
      }
      if (rule_id) {
        member_price = finalPrice - 1;
      }

      // 提交报价（部分平台如麻花需要 offerRule 计算 isDirectGetOrder）
      const offerParams = platformAdapter.config.params.offerParams(
        {
          order,
          price: finalPrice,
          ruleId: rule_id,
          memberPrice: member_price,
          offerRule
        },
        credentialCtx
      );
      log.infoSave("准备提交报价", {
        order_number: order.order_number,
        finalPrice,
        hasRuleId: !!rule_id
      });

      // 最终防线：提交前再次检查超时标志与守卫截止时间
      if (
        timeoutFlag?.value ||
        (timeoutGuardEnabled && deadlineAt && Date.now() >= deadlineAt)
      ) {
        if (timeoutFlag?.timeoutAt) log.clearLogsBefore(timeoutFlag.timeoutAt);
        log.infoSave("提交报价前检测到已超时，放弃提交");
        log.logUpload();
        // 透传 cinemaInfo/cacheHit：getEndOfferPrice 已成功，cinemaInfo 已解析
        return {
          offerRule,
          err_msg: "报价处理超时，已放弃提交",
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit,
          guardIntercepted: !!timeoutGuardEnabled,
          reserveTriggered,
          interceptStage: timeoutGuardEnabled ? "before_submit_timeout" : ""
        };
      }

      // 二次校验报价截止时间：orderHandle 入口检查后经历了 _checkPlatformAlreadyQuoted /
      // getEndOfferPrice / dynamicPrice / getRuleId 等耗时环节，到 submitOffer 前可能已过期
      // 若已过期则放弃提交，避免平台返回超时失败浪费调用
      const skipDeadlineCheck = this._shouldSkipOfferEndTimeCheck();
      const minOfferHandleEndTime = dictStore.dictInfo.minOfferHandleEndTime;
      if (dualRun && this.platName === "mangguo" && !(order.offer_end_time > Date.now())) {
        return { offerRule, err_msg: "芒果报价倒计时已过期" };
      }
      if (
        !skipDeadlineCheck &&
        order.offer_end_time &&
        order.offer_end_time - Date.now() <= minOfferHandleEndTime
      ) {
        log.errorSave("提交报价前检测到已过截止时间，放弃提交", {
          offer_end_time: order.offer_end_time,
          current_time: Date.now(),
          remaining_ms: order.offer_end_time - Date.now()
        });
        log.logUpload();
        // 透传 cinemaInfo/cacheHit：getEndOfferPrice 已成功，cinemaInfo 已解析
        return {
          offerRule,
          err_msg: "报价已过截止时间，放弃提交",
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit
        };
      }

      if (this.isTestOrder) {
        // 2026-12-16：offerParams 现可能附带整单 order/offerRule（麻花/票圣/芒果/守兔/影划算
        // 的秒单判断字段），测试单日志只记接口参数，避免整单对象进日志
        const { offerRule: _offerRule, order: _order, ...logParams } =
          offerParams || {};
        log.infoSave("测试单不提交报价", logParams);
        return { res: { msg: "测试单暂不报价" }, offerRule };
      }
      if (pricing) assertReady(this.platName, order.app_name);
      if (pricing && (!this.isRunning || pricing.cycle !== this.fetchCycle)) {
        return { offerRule, err_msg: "报价队列已暂停" };
      }
      checkLoginAccess(order, offerRule);
      let res;
      try {
        res = await platformAdapter.submitOffer(offerParams, {
          logger: log
        });
      } catch (submitError) {
        log.errorSave("提交报价异常", { error: submitError });
        return {
          offerRule,
          err_msg: "提交报价异常",
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit,
          submitAttempted: true,
          submitFailed: true,
          reserveTriggered
        };
      }
      // 赋值报价返回的待确认订单id，以便出票时好反推出来报价订单号
      if (order.plat_name === "yinghuasuan" && res?.data?.quote_id) {
        order.id = res?.data?.quote_id;
      }
      // 提交结果快照：res/order 全量展示（排查取字段用），体积由 sanitize/后端截断兜底
      log.infoSave("提交报价结果", { res, order });

      // 猎人特殊处理：已自动报价视为失败，直接返回
      if (order.plat_name === "lieren" && res?.message === "已自动报价") {
        log.warnSave("猎人已自动报价");
        // 透传 cinemaInfo/cacheHit：getEndOfferPrice 已成功，cinemaInfo 已解析
        return {
          offerRule,
          // 2026-10-20：平台已自动报价不是空原因失败，带回 err_msg，
          // addOrderHandleRecord 会按 getOfferFailType 归为 8（平台已报价）
          err_msg: "平台已报价",
          cinemaInfo: result?.cinemaInfo,
          cacheHit: result?.cacheHit,
          submitAttempted: true,
          submitFailed: false,
          reserveTriggered
        };
      }

      // 超时兜底：若 submitOffer 在超时后才返回，但提交本身成功了，
      // 此时 orderHandle 的 Promise.race 已超时结算并写入失败记录，
      // 这里补写一条成功报价记录到 offer_record 表，确保出票流程能查到
      if (timeoutFlag?.value && res) {
        log.infoSave("提交报价在超时后完成，补写成功报价记录");
        await this.addOrderHandleRecord(
          order,
          {
            res,
            offerRule,
            cinemaInfo: result?.cinemaInfo,
            cacheHit: result?.cacheHit
          },
          logger,
          { offer_from: 2, guardEnabled: !!timeoutGuardEnabled }
        );
      }

      return {
        res,
        offerRule,
        cinemaInfo: result?.cinemaInfo,
        cacheHit: result?.cacheHit,
        submitAttempted: true,
        submitFailed: !res,
        reserveTriggered
      };
    } catch (error) {
      const loginDenied = error?.message?.startsWith("loginPlatformMap");
      log.errorSave(loginDenied ? error.message : "单个报价异常", { error });
      // 透传 cinemaInfo/cacheHit：异常前若 getEndOfferPrice 已执行，result 可能有值
      // 用可选链兜底，无值时不影响失败记录写入（third_party_ids 会留空）
      return {
        offerRule,
        ...(loginDenied ? { err_msg: error.message } : {}),
        cinemaInfo: result?.cinemaInfo,
        cacheHit: result?.cacheHit
      };
    }
  }

  /**
   * 获取规则ID（子类实现）
   * @param {Object} order - 订单信息
   * @returns {Promise<string|number|null>} 规则ID
   */
  async getRuleId(order) {
    throw new Error(`平台 ${this.platName} 未实现 getRuleId 方法`);
  }

  /**
   * 检查平台是否已对该订单报价（避免重复走城市/影院/会员价等查询链）
   * 仅对 fixedOfferToPlatList 字典中配置的平台生效，每 30s 刷新一次缓存
   *
   * 并发安全：通过 refreshPromise 锁防止缓存击穿。
   * 多个 orderHandle 并发调用时，仅首个请求发起 queryOfferRecord，
   * 其余请求 await 同一个 Promise，避免瞬时 N 个相同请求触发 429。
   *
   * @param {Object} order - 订单信息
   * @param {Object} logger - 日志实例
   * @returns {Promise<Object|null>} 匹配到的报价记录或 null
   */
  async _checkPlatformAlreadyQuoted(order, logger) {
    try {
      const fixedOfferToPlatList =
        dictStore.dictInfo.fixedOfferToPlatList?.split(",") || [];
      if (!fixedOfferToPlatList.includes(order.plat_name)) return null;

      const accountId = String(order.platform_account || "__legacy__");
      const platformAdapter = order.platform_account
        ? createAccountView(this.platformAdapter, order.platform_account)
        : this.platformAdapter;
      if (!this._platformQuotedCache.has(accountId)) {
        this._platformQuotedCache.set(accountId, {
          data: [],
          fetchedAt: 0,
          refreshPromise: null
        });
      }
      const cache = this._platformQuotedCache.get(accountId);
      const now = Date.now();
      // 缓存过期时刷新：通过 Promise 锁保证同一时刻只有一个刷新请求
      if (
        now - cache.fetchedAt > 30000 &&
        !cache.refreshPromise
      ) {
        cache.refreshPromise = (async () => {
          try {
            const res = await platformAdapter.api.queryOfferRecord({
              page: 1,
              limit: 50
            });
            cache.data = res?.data || [];
            cache.fetchedAt = Date.now();
            // 日志在 IIFE 内部记录，确保多个并发等待者共享一次刷新时只记录一条
            logger.infoSave("刷新平台已报价缓存", {
              count: cache.data.length,
              platform_account: order.platform_account || ""
            });
          } finally {
            cache.refreshPromise = null;
          }
        })();
      }
      // 并发请求等待同一个刷新 Promise 完成，避免缓存击穿
      if (cache.refreshPromise) {
        await cache.refreshPromise;
      }

      const matchedRecord = cache.data.find(
        r => r.order_number === order.order_number
      );
      if (matchedRecord) {
        logger.infoSave("平台已报价-命中", {
          order_number: order.order_number,
          rule_id: matchedRecord.rule_id
        });
      }
      return matchedRecord || null;
    } catch (error) {
      logger.infoSave("检查平台报价状态异常，放行继续报价", {
        error: error?.message
      });
      return null; // 异常时放行，不阻塞报价
    }
  }

  /**
   * 添加订单处理记录
   * @param {Object} order - 订单信息
   * @param {Object} offerResult - 报价结果
   * @param {Object} logger - 该订单的 logger 实例（并发安全）
   * @param {Object} [extra] - 额外字段（如 offer_duration 报价链路耗时ms）
   * @returns {Promise<void>}
   */
  async addOrderHandleRecord(order, offerResult, logger, extra = {}) {
    const log = logger ?? this.logger;
    try {
      // offerResult: { res, offerRule } || { offerRule } || undefined
      const errInfoObj = log.getLastErrMsgAndInfo();
      // 2026-10-20：失败记录不再写空原因；成功记录保持空串。
      // 具体平台（lieren 已自动报价、Wanda 场次/影片）优先写自己的 err_msg，这里只做最后兜底。
      const rawErrMsg = offerResult?.err_msg || errInfoObj?.err_msg || "";
      const resolvedErrMsg =
        rawErrMsg ||
        (offerResult?.res ? "" : "提交报价未确认成功（平台未返回明确原因）");
      log.infoSave("准备写入报价记录", {
        order_number: order.order_number,
        hasOfferResult: !!offerResult,
        hasSubmitResult: !!offerResult?.res,
        hasOfferRule: !!offerResult?.offerRule
      });

      const serOrderInfo = {
        plat_name: this.platName,
        app_name:
          order.app_name || offerResult?.offerRule?.shadowLineName || "",
        order_id: order.id,
        order_number: order.order_number,
        tpp_price: order.tpp_price,
        supplier_max_price: order.supplier_max_price,
        city_name: order.city_name,
        cinema_addr: order.cinema_addr,
        ticket_num: order.ticket_num,
        cinema_name: order.cinema_name,
        hall_name: order.hall_name,
        film_name: order.film_name,
        show_time: order.show_time,
        cinema_code: order.cinema_code,
        cinema_group: order.cinema_group,
        offer_type: offerResult?.offerRule?.offerType,
        rule_status: offerResult?.offerRule?.status,
        offer_end_amount: offerResult?.offerRule?.offer_end_amount,
        member_price: offerResult?.offerRule?.cost_price,
        real_member_price: offerResult?.offerRule?.real_member_price,
        member_discount: offerResult?.offerRule?.member_discount,
        quan_value: offerResult?.offerRule?.quanValue,
        order_status: offerResult?.res ? "1" : "2",
        processing_time: getCurrentTime(),
        err_msg: resolvedErrMsg,
        err_info: offerResult?.err_info || errInfoObj?.err_info || "",
        rewards: order.rewards,
        fee_rate: getPlatFeeRate(order),
        rule: tokens.userInfo.rule,
        offer_rule_id: offerResult?.offerRule?.id,
        offer_from: extra.offer_from ?? 2, // 1-平台报价 2-机器报价
        adjust_price: offerResult?.offerRule?.adjustPrice,
        price_spread: offerResult?.offerRule?.price_spread,
        offer_duration: extra.offer_duration ?? null,
        queue_wait_ms: extra.queue_wait_ms ?? null,
        // V3 L0：一句话报价计算路径与命中规则名（各系列 offerManage 拼装挂到 offerRule；
        // 缺省空串，防止动态 INSERT 出现 undefined 绑定参数）
        // calc_path 截断保护：VARCHAR(500) 上限，超长保留末尾关键段（"最终报价X"），前缀省略
        calc_path: (() => {
          const calcPathRaw = offerResult?.offerRule?.calc_path ?? "";
          return calcPathRaw.length > 500
            ? `…[前略]${calcPathRaw.slice(-495)}`
            : calcPathRaw;
        })(),
        hit_rule_name: offerResult?.offerRule?.hit_rule_name ?? "",
        // 钱包维度（报价记录详情展示「钱包类型 / B钱包加价」）：
        // pay_type 取自猎人订单（0-A钱包 1-B钱包，非猎人/缺失为 NULL）；
        // b_wallet_markup 为本次实际叠加的 B钱包加价（仅 B钱包订单写入，0=该规则未配加价）
        pay_type: order.pay_type ?? null,
        b_wallet_markup: offerResult?.offerRule?.bWalletMarkupApplied ?? null,
        // T0-6：本次报价使用的平台账号（user_id 字符串；历史数据/缺列兜底见下方）
        platform_account: order.platform_account || extra.platform_account || ""
      };
      // 提取第三方 ID 集合（跨订单复用）：成功/失败报价均可写入（失败单若已解析出影院/影片 ID 也可复用）
      const thirdPartyIds = offerResult?.cinemaInfo
        ? extractThirdPartyIds(offerResult.cinemaInfo, serOrderInfo.app_name)
        : null;
      if (thirdPartyIds) {
        serOrderInfo.third_party_ids = JSON.stringify(thirdPartyIds);
      }
      // 缓存命中来源（0=未命中，1=本地缓存命中，2=远端缓存命中），用于统计缓存命中率
      serOrderInfo.cache_hit = offerResult?.cacheHit ?? 0;
      // 仅平台报价时才上送 plat_rule_id
      if (extra.offer_from == 1 && extra.plat_rule_id) {
        serOrderInfo.plat_rule_id = extra.plat_rule_id;
      }

      const targetInfo = GET_APP_TYPE_LIST().find(item =>
        item.app_name_list.includes(serOrderInfo.app_name)
      );

      if (targetInfo) {
        serOrderInfo.app_type = targetInfo.app_type_code;
      }

      // 仅失败时上送失败原因分类
      if (serOrderInfo.order_status != 1) {
        serOrderInfo.err_type = getOfferFailType(serOrderInfo.err_msg);
      }

      // 检查测试订单标志
      const shouldSave = !this.isTestOrder;
      if (shouldSave) {
        await this.addOfferRecordWithWalletFallback(serOrderInfo, log);
        log.infoSave("报价记录入库成功", {
          order_number: order.order_number,
          order_status: serOrderInfo.order_status
        });
        // V3 根因缓存：成功报价（含"重试后成功"）重置根因，避免残留错误污染 err_msg
        log.resetRootErr();
      }
    } catch (error) {
      console.error("添加订单处理记录异常", error);
      log.errorSave("添加订单处理记录异常", { error });
      if (offerResult?.res && !this.isTestOrder) {
        const appNameForMetric = order?.app_name || order?.appName || "";
        recordOfferTimeoutGuardOutcome({
          appName: appNameForMetric,
          appType:
            (appNameForMetric && GET_APP_INFO(appNameForMetric)?.app_type_code) ||
            order?.app_type_code ||
            "",
          platName: this.platName,
          guardEnabled: !!extra.guardEnabled,
          submitMissingAnomaly: true,
          anomalyOnly: true
        });
      }
    }
  }

  /**
   * 报价记录入库（数据库未升级时的兜底）
   * offer_record / offer_record_fail 缺少 pay_type/b_wallet_markup 列时，整条记录都写不进去
   * （出票流程依赖报价记录反查报价，丢记录的影响远大于字段缺失），
   * 故命中缺列报错时剔除钱包字段重试一次；DDL 执行后该分支不再触发
   * @param {Object} serOrderInfo - 待入库的报价记录
   * @param {Object} log - 该订单的 logger 实例
   * @returns {Promise<Object>} 入库结果
   */
  async addOfferRecordWithWalletFallback(serOrderInfo, log) {
    const fallbackInfo = { ...serOrderInfo };
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await svApi.addOfferRecord(fallbackInfo);
      } catch (error) {
        lastError = error;
        const unknownPlatformAccount = isUnknownPlatformAccountColumnError(error);
        const unknownWallet = isUnknownWalletRecordColumnError(error);
        let stripped = false;
        if (dualRun && unknownPlatformAccount) throw error;
        if (unknownPlatformAccount && "platform_account" in fallbackInfo) {
          delete fallbackInfo.platform_account;
          stripped = true;
        }
        if (unknownWallet) {
          ["pay_type", "b_wallet_markup"].forEach(key => {
            if (key in fallbackInfo) {
              delete fallbackInfo[key];
              stripped = true;
            }
          });
        }
        if (!stripped) throw error;
        log.warnSave(
          "数据库未升级：报价记录剔除未执行 DDL 的新字段后重新入库，请运维统一执行 SQL",
          {
            order_number: serOrderInfo.order_number,
            missing: [
              ...(unknownPlatformAccount ? ["platform_account"] : []),
              ...(unknownWallet ? ["pay_type/b_wallet_markup"] : [])
            ]
          }
        );
      }
    }
    throw lastError;
  }

  /**
   * 新建 C2 拉单统计窗口（2026-10-19 报价入队前丢弃可排查）
   * @returns {Object}
   */
  _newPullStat() {
    return {
      windowStart: Date.now(),
      rounds: 0,
      okRounds: 0,
      failRounds: 0,
      returned: 0,
      filtered: 0,
      enqueued: 0,
      lastFetchTimestamp: 0,
      maxGapMs: 0,
      lastRoundAt: 0
    };
  }

  /**
   * 可报价订单收集（与 lieren 同口径）
   * - 跳过未映射影院/系列禁用
   * - not_login 仅在同角色至少有一个可用登录时保留（后续写 C1 + A17）
   * @param {Array} orders - 平台转换后的订单
   * @returns {Array<{order:Object, detail:Object}>}
   */
  _collectQuoteableOrders(orders) {
    const quoteable = [];
    const anyRoleLoginCache = new Map();
    for (const order of orders) {
      const detail = getCinemaFlagDetail(order, { requireSession: true, loginCheck: dualRun ? app_name => {
        try { return orderLogins({...order,app_name,plat_name:this.platName}).length > 0; }
        catch { audit({...order,app_name,plat_name:this.platName},"login_denied",{reason:"pre_filter"}); return false; }
      } : undefined });
      if (["unknown_cinema", "disabled_series"].includes(detail.reason)) {
        continue;
      }
      if (detail.reason === "not_login") {
        const appName = detail.app_name;
        if (!anyRoleLoginCache.has(appName)) {
          anyRoleLoginCache.set(appName, hasAnyRoleLogin(appName));
        }
        if (!anyRoleLoginCache.get(appName)) continue;
      }
      // 全局电影黑名单：优先于所有报价规则（不管规则配没配、什么状态），命中即舍弃不报价。
      // 以 reason=blocked_film 进入 quoteable，由 _recordQuoteableEvidence 走既有 discard 证据链。
      const filmName = order.film_name ?? order.movie_name ?? "";
      const filmBlock = checkFilmBlocked(filmName);
      if (filmBlock.blocked) {
        quoteable.push({
          order,
          detail: {
            app_name: detail.app_name || order.app_name || order.appName || "",
            reason: "blocked_film",
            detail: {
              source: "blockedFilm",
              film_name: filmName,
              matched: filmBlock.matched
            }
          }
        });
        continue;
      }
      quoteable.push({ order, detail });
    }
    return quoteable;
  }

  /**
   * C1：写拉单返回 L2 明细（同一平台+订单只写首次；白名单平台）
   * @param {Object} order - 订单
   * @param {Object} detail - getCinemaFlagDetail 返回值
   * @param {number} returnedCount - 本轮可报价条数
   */
  _recordPullEvidence(order, detail, returnedCount) {
    const orderNumber = order?.order_number;
    if (!orderNumber || this.isTestOrder) return;
    if (!isPullEvidenceEnabled(this.platName)) return;
    const key = `${this.platName}_${orderNumber}`;
    if (this._pullEvidenceLogged.has(key)) return;
    this._rememberKey(this._pullEvidenceLogged, key, 1000);
    const appName = detail?.app_name || order.app_name || order.appName || "";
    this._uploadTraceEvidence({
      orderNumber,
      appName,
      des: "报价队列-拉单返回",
      info: {
        order_number: orderNumber,
        plat_name: this.platName,
        app_name: appName,
        cinema_code: order.cinema_code ?? "",
        cinema_name: order.cinema_name ?? "",
        offer_end_time:
          order.offer_end_time ?? (order.sytime ? order.sytime * 1000 : null),
        sytime: order.sytime ?? null,
        round_ts: this.lastFetchTimestamp || 0,
        fetch_timestamp: this._lastFetchParams?.timestamp ?? null,
        returned_count: returnedCount,
        // "" 可报价；not_login 当前客户端无登录（同角色有人有登录）
        filter_reason: detail?.reason || "",
        reason_detail: detail?.detail || {}
      }
    });
  }

  /**
   * 写 C1 + A17/B，并返回可入队订单
   * @param {Array<{order:Object, detail:Object}>} quoteable
   * @param {number} returnedCount
   * @returns {{processed:Array, filtered:number}}
   */
  _recordQuoteableEvidence(quoteable, returnedCount) {
    const processed = [];
    let filtered = 0;
    for (const { order, detail } of quoteable) {
      this._recordPullEvidence(order, detail, returnedCount);
      if (detail.reason) {
        filtered++;
        this._recordDiscard(order, {
          reason: detail.reason,
          errType: OFFER_DISCARD_ERR_TYPE[detail.reason] ?? 17,
          errMsg: this._buildDiscardMessage(detail, order),
          detail: detail.detail,
          appName: detail.app_name
        });
        continue;
      }
      const appName = detail.app_name;
      processed.push({
        ...order,
        app_name: appName,
        appName,
        app_type_code: GET_APP_INFO(appName)?.app_type_code
      });
    }
    return { processed, filtered };
  }

  /**
   * 丢弃原因文案（与 lieren 一致）
   * @param {Object} detail - getCinemaFlagDetail 返回值
   * @param {Object} item - 订单
   * @returns {string}
   */
  _buildDiscardMessage(detail, item) {
    const { reason, app_name, detail: extra = {} } = detail;
    if (reason === "unknown_cinema") {
      return `入队前丢弃：影院未识别（cinema_code=${item.cinema_code || ""}）`;
    }
    if (reason === "disabled_series") {
      if (extra.source === "disableAppTypeList") {
        const appTypeCode = GET_APP_INFO(app_name)?.app_type_code || "";
        return `入队前丢弃：系列已手动禁用（${appTypeCode}）`;
      }
      return `入队前丢弃：影院未对当前用户开放（${app_name}）`;
    }
    if (reason === "not_login") {
      if (extra.source === "login_incomplete") {
        return "入队前丢弃：无可用登录（登录信息不完整：缺 mobile 或 session_id）";
      }
      return "入队前丢弃：无可用登录（未登录或登录不属于当前用户）";
    }
    if (reason === "blocked_film") {
      return `入队前丢弃：影片已被全局屏蔽（${extra.film_name || ""}，命中「${extra.matched || ""}」）`;
    }
    return `入队前丢弃：不可报价（${reason || "unknown"}）`;
  }

  /**
   * 记住 key（FIFO 淘汰），用于丢弃/拉单证据去重
   */
  _rememberKey(map, key, capacity) {
    map.set(key, Date.now());
    if (map.size > capacity) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
  }

  /**
   * A 记录本队列每日上限（D8a，默认 2000；字典 offerDiscardDailyLimit 可覆盖）
   * 按「平台队列实例 + 本地自然日」计数；超出只计数、不写页面行；B 证据仍写
   * @returns {boolean}
   */
  _allowDiscardRecord() {
    const day = new Date().toDateString();
    if (this._discardDay !== day) {
      this._discardDay = day;
      this._discardDayCount = 0;
    }
    const limit = Number(dictStore.dictInfo?.offerDiscardDailyLimit) || 2000;
    if (this._discardDayCount >= limit) {
      this._evidenceStat.discard_record_dropped++;
      return false;
    }
    this._discardDayCount++;
    return true;
  }

  /**
   * 记录「入队前丢弃」：A 页面记录 + B L2 明细（同一单只记一次）
   * @param {Object} item - 订单
   * @param {Object} opts - { reason, errType, errMsg, detail, appName, force }
   *   force=true 绕过"已入队/已处理"拦截：用于订单已入队后才被全局屏蔽、在
   *   orderHandle 里补记丢弃证据的场景（否则 handledOrders 命中原样跳过）
   */
  _recordDiscard(
    item,
    { reason, errType, errMsg, detail = {}, appName, force = false } = {}
  ) {
    const orderNumber = item?.order_number;
    if (!orderNumber || this.isTestOrder) return;
    const key = `${this.platName}_${orderNumber}`;
    // 已入队/已处理过的单不再补丢弃记录（重复投递分支不记录）；force 场景除外
    if (
      !force &&
      (this.handledOrders.has(key) ||
        this.queue.some(order => order.order_number === orderNumber))
    ) {
      return;
    }
    if (this._discardRecorded.has(key)) return;
    this._rememberKey(this._discardRecorded, key, 500);
    const recordAppName = appName ?? item.app_name ?? item.appName ?? "";
    // A：页面记录（异步串行入库，不阻塞拉单/入队；超出每日上限只计数）
    if (this._allowDiscardRecord()) {
      this._enqueueDiscardRecord(() =>
        this._addOfferDiscardRecord(item, {
          reason,
          errType,
          errMsg,
          appName: recordAppName
        })
      );
    }
    // B：L2 丢弃明细（直传 trace，不受字典开关影响）
    this._uploadTraceEvidence({
      orderNumber,
      appName: recordAppName,
      des: `报价队列-订单丢弃-${reason}`,
      info: {
        order_number: orderNumber,
        plat_name: this.platName,
        app_name: recordAppName,
        offer_end_time:
          item.offer_end_time ?? (item.sytime ? item.sytime * 1000 : null),
        current_time: getCurrentTime(),
        reason,
        reason_detail: detail,
        err_type: errType,
        err_msg: errMsg,
        last_fetch_timestamp: this.lastFetchTimestamp || null,
        returned_count: this._lastFetchStats?.returned ?? null
      }
    });
  }

  /**
   * 丢弃记录入库（offer_record_fail，order_status="2"）
   * 必填列逐字段兜底；失败计数进 C2 摘要，避免再次静默
   */
  async _addOfferDiscardRecord(item, { errType, errMsg, appName }) {
    try {
      const rule = tokens.userInfo?.rule;
      if (rule === undefined || rule === null || rule === "") {
        this._evidenceStat.discard_record_fail++;
        this.platformAdapter?.logger?.errorSave?.(
          "丢弃记录缺少 rule，跳过入库",
          { order_number: item.order_number, err_type: errType }
        );
        return;
      }
      const serOrderInfo = {
        plat_name: this.platName,
        app_name: appName || "",
        order_id: item.id ?? null,
        order_number: item.order_number,
        ticket_num: item.ticket_num ?? item.seat_num ?? 0,
        city_name: item.city_name ?? "",
        cinema_addr: item.cinema_addr ?? item.cinema_address ?? "",
        cinema_name: item.cinema_name ?? "",
        hall_name: item.hall_name ?? item.hallName ?? "",
        film_name: item.film_name ?? item.movie_name ?? "",
        show_time: item.show_time ?? item.showTime ?? "",
        cinema_code: item.cinema_code ?? "",
        cinema_group: item.cinema_group ?? "",
        order_status: "2",
        processing_time: getCurrentTime(),
        err_type: errType,
        err_msg: errMsg,
        rule,
        rewards: item.rewards ?? 0,
        offer_from: 2,
        offer_rule_id: null
      };
      await svApi.addOfferRecord(serOrderInfo, {
        silent: true,
        noRetry: true
      });
    } catch (error) {
      this._evidenceStat.discard_record_fail++;
      this.platformAdapter?.logger?.errorSave?.("丢弃记录入库异常", {
        error,
        order_number: item.order_number,
        err_type: errType
      });
    }
  }

  /**
   * A 记录入库串行队列（同一时刻最多 1 个在途，积压上限 200）
   */
  _enqueueDiscardRecord(task) {
    if (this._discardRecordQueue.length >= 200) {
      this._evidenceStat.discard_record_dropped++;
      return;
    }
    this._discardRecordQueue.push(task);
    if (!this._discardRecordFlushing) this._flushDiscardRecordQueue();
  }

  async _flushDiscardRecordQueue() {
    if (this._discardRecordFlushing) return;
    this._discardRecordFlushing = true;
    try {
      while (this._discardRecordQueue.length) {
        const task = this._discardRecordQueue.shift();
        try {
          await task();
        } catch (error) {
          // 任务内部已计数/留痕，这里只防串行链断裂
          console.error("丢弃记录串行队列异常", error);
        }
      }
    } finally {
      this._discardRecordFlushing = false;
    }
  }

  /**
   * 直传 L2 明细（绕过 Logger 字典开关；C1/B 共用）
   */
  _uploadTraceEvidence({ orderNumber, appName, des, level = "info", info }) {
    if (!orderNumber) return;
    this._enqueueEvidence(async () => {
      try {
        await traceUpload(
          {
            plat_name: this.platName,
            app_name: appName || "",
            order_number: orderNumber,
            type: 1
          },
          [{ opera_time: getCurrentTime(), des, level, info }]
        );
      } catch (error) {
        this._evidenceStat.trace_fail++;
        this.platformAdapter?.logger?.errorSave?.("拉单/丢弃证据上传异常", {
          error,
          order_number: orderNumber
        });
      }
    });
  }

  /**
   * B/C1 证据上传串行队列（同一时刻最多 1 个在途，积压上限 200）
   */
  _enqueueEvidence(task) {
    if (this._evidenceQueue.length >= 200) {
      this._evidenceStat.evidence_dropped++;
      return;
    }
    this._evidenceQueue.push(task);
    if (!this._evidenceFlushing) this._flushEvidenceQueue();
  }

  async _flushEvidenceQueue() {
    if (this._evidenceFlushing) return;
    this._evidenceFlushing = true;
    try {
      while (this._evidenceQueue.length) {
        const task = this._evidenceQueue.shift();
        try {
          await task();
        } catch (error) {
          console.error("拉单证据串行队列异常", error);
        }
      }
    } finally {
      this._evidenceFlushing = false;
    }
  }

  /**
   * C2：写 1 条 5 分钟拉单摘要到 L1（order_number 为空）
   */
  _flushPullSummary() {
    const stat = this._pullStat;
    if (!stat.rounds && !stat.returned) {
      this._pullStat = this._newPullStat();
      return;
    }
    const info = {
      from: new Date(stat.windowStart).toLocaleString(),
      to: new Date().toLocaleString(),
      rounds: stat.rounds,
      ok_rounds: stat.okRounds,
      fail_rounds: stat.failRounds,
      returned: stat.returned,
      filtered: stat.filtered,
      enqueued: stat.enqueued,
      last_fetch_timestamp: stat.lastFetchTimestamp,
      max_round_gap_ms: stat.maxGapMs,
      trace_fail: this._evidenceStat.trace_fail,
      evidence_dropped: this._evidenceStat.evidence_dropped,
      discard_record_fail: this._evidenceStat.discard_record_fail,
      discard_record_dropped: this._evidenceStat.discard_record_dropped
    };
    this._pullStat = this._newPullStat();
    this._evidenceStat = {
      trace_fail: 0,
      evidence_dropped: 0,
      discard_record_fail: 0,
      discard_record_dropped: 0
    };
    logUpload(
      { plat_name: this.platName, app_name: "", order_number: "", type: 1 },
      [
        {
          opera_time: getCurrentTime(),
          des: "报价队列-拉单摘要",
          level: "info",
          info
        }
      ]
    ).catch(() => {});
  }

  /**
   * 停止队列运行
   */
  stop() {
    this.isRunning = false;
    // C2：停止前落最后一条拉单摘要（不丢当前窗口）
    if (isPullEvidenceEnabled(this.platName)) this._flushPullSummary();
    // 清理拉单定时器，防止停止后仍触发拉单
    if (this._fetchTimer) {
      clearTimeout(this._fetchTimer);
      this._fetchTimer = null;
    }
    // 清理拉单心跳告警定时器
    stopFetchAlarmMonitor(this);
    // 重置拉单锁状态：避免 stop 时有 fetchOrders 在运行，残留 isFetching=true
    // 影响下次 start 后的首轮 tick（首轮会被 isFetching 挡住跳过）。
    // 注意：旧 fetchOrders 完成时 finally 的 startedAt 比对仍会正确跳过（_fetchStartedAt 已变）
    this.isFetching = false;
    this._fetchStartedAt = 0;
    console.warn("主动停止订单自动报价队列");
  }

  /**
   * 获取待报价订单列表（子类实现）
   * @returns {Promise<Array>} 订单列表
   */
  async getStayOfferList() {
    throw new Error(`平台 ${this.platName} 未实现 getStayOfferList 方法`);
  }
}
