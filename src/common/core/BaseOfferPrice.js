import { dualRun } from "@/common/core/dualPolicy";
import { bindOrderCinemaApi } from "@/common/index";
import { checkLoginAccess, orderLogins } from "./loginMapping";
import { withAppGate } from "@/common/core/appGateEntry";
// 报价基类
// 提取所有影院系列报价的公共逻辑

import {
  formatErrInfo,
  calculateMarkup,
  isCurrentTimeInRange,
  addDecimal,
} from "@/utils/utils.js";
import { dictTable } from "@/store/dictTable";
import { isPlatQuotedRule } from "@/common/platQuoteRule";
import { GET_APP_INFO, getOfferFailType } from "@/common/constant";
import md5 from "@/utils/md5";
import {
  getMemberPriceCacheConfig,
  getOrFetchMemberPrice,
  getOrFetchMovieInfoContext,
  rememberQuoteContext
} from "@/common/core/memberPriceService";
import { enqueueMemberPriceQuoteMetric } from "@/common/core/memberPriceMetrics";
import {
  enqueueGateQuoteFailureMetric,
  getOfferMetricRuntimeMeta
} from "@/common/core/offerMetricRuntime";
const dictStore = dictTable();
const metricNumber = value => {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, num) : null;
};
const metricHash = value => {
  if (value === undefined || value === null || value === "") return null;
  try {
    return md5.hex_md5(
      typeof value === "string" ? value : JSON.stringify(value)
    );
  } catch (error) {
    return null;
  }
};
/**
 * 报价基类
 * 所有影院系列的报价类都应继承此类
 */
export default class BaseOfferPrice {
  /**
   * 构造函数
   * @param {Object} params - 参数对象
   * @param {string} params.appFlag - 影院标识
   * @param {string} params.plat_name - 平台标识
   */
  constructor({ appFlag, plat_name, isTestOrder = false }) {
    this.appFlag = appFlag; // 院线标识
    this.plat_name = plat_name; // 平台标识
    this.isTestOrder = !!isTestOrder; // 是否为测试订单
    this.logger = null; // 日志实例，在initModules中初始化
    // 用于存放当前报价规则下查询到的券类型信息（供 maxCostPrice 过滤使用）
    this.quanInfoList = [];
  }

  /**
   * 初始化依赖模块（子类实现）
   * @param {Object} order - 订单信息
   */
  initModules(order) {
    // 子类需要实现此方法，初始化 logger、cardQuanManage、cinemaManage、seatManage 等
    throw new Error(`影院系列 ${this.appFlag} 未实现 initModules 方法`);
  }

  /**
   * 获取最终报价信息（模板方法，唯一暴露给外部的方法）
   * @param {Object} params - 参数对象
   * @param {Object} params.order - 订单信息
   * @param {Array} params.offerList - 报价列表（可选）
   * @returns {Promise<Object>} 报价结果 { endPrice, offerRule, order_number } 或 { err_msg, err_info, endPrice: null, offerRule }
   */
  async getEndOfferPrice(params = {}) {
    const gateStartAt = Date.now();
    let enteredWork = false;
    try {
      return await withAppGate(
        this.appFlag,
        "offer",
        params.order,
        params.gateLease,
        scope => {
          enteredWork = true;
          return this._getEndOfferPrice({ ...params, gateLease: scope });
        }
      );
    } catch (error) {
      if (
        !enteredWork &&
        !params.gateLease &&
        !this.isTestOrder &&
        ["gate_wait_timeout", "gate_offer_expired", "gate_acquire_error"].includes(
          error?.code
        )
      ) {
        const errMsg = `${error.message}，已放弃本次报价`;
        enqueueGateQuoteFailureMetric({
          appType: this.getMemberPriceAppType(),
          appName: this.appFlag,
          platName: this.plat_name,
          order: params.order,
          gateMode: error.gateMode || "",
          gateWaitMs:
            error.code === "gate_acquire_error" ? null : error.waitedMs,
          gateHoldMs: null,
          queueWaitMs: params?.queueWaitMs ?? null,
          totalDurationMs: Math.max(0, Date.now() - gateStartAt),
          errType: getOfferFailType(errMsg),
          errMsg,
          failureStage: error.code
        });
      }
      throw error;
    }
  }

  async _getEndOfferPrice(params) {
    const startedAt = Date.now();
    const gateMode = params?.gateMode || params?.gateLease?.mode || "";
    const rawGateWaitMs =
      params?.gateWaitMs !== undefined && params?.gateWaitMs !== null
        ? params.gateWaitMs
        : params?.gateLease?.waitedMs;
    const rawGateStartedAt =
      params?.gateStartedAt !== undefined && params?.gateStartedAt !== null
        ? params.gateStartedAt
        : params?.gateLease?.startedAt;
    this._memberPriceQuoteMetric = {
      l0Hit: false,
      l1Hit: false,
      bypassReason: "",
      skipSteps: [],
      shadowChecked: 0,
      shadowSame: null,
      cardParamMode: "",
      apiCalls: {},
      apiCallCount: 0,
      resolveMs: null,
      cardListMs: 0,
      layoutMs: 0,
      lockMs: 0,
      priceCalcMs: null,
      l0ShadowChecked: 0,
      l0ShadowSame: 0,
      l0ShadowDiff: 0,
      keyHash: "",
      cacheMissReason: "",
      pricePolicy: "",
      cardParamHash: null,
      failureStage: "",
      queueWaitMs: metricNumber(params?.queueWaitMs),
      gateWaitMs: gateMode === "on" ? metricNumber(rawGateWaitMs) : null,
      gateMode,
      gateStartedAt:
        gateMode === "on" || gateMode === "observe"
          ? metricNumber(rawGateStartedAt)
          : null
    };
    this._quoteStage = "";
    let result;
    try {
      result = await this._getEndOfferPriceCore(params);
      return result;
    } finally {
      this._flushMemberPriceQuoteMetric(params, result, startedAt);
    }
  }

  /**
   * T0-9：只包装本次报价 manager 的 appApi 视图，统计 APP_API_OBJ 方法调用次数/耗时；
   * 不修改共享 API 本体、不改变请求参数/返回/异常语义。
   */
  _wrapQuoteAppApi(api, metric) {
    if (!api || typeof api !== "object") return api;
    const wrapperCache = new Map();
    return new Proxy(api, {
      get: (target, prop) => {
        if (typeof prop === "symbol" || prop === "then") {
          return Reflect.get(target, prop, target);
        }
        if (wrapperCache.has(prop)) return wrapperCache.get(prop);
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        const methodName = String(prop);
        const lowerName = methodName.toLowerCase();
        const wrapped = (...args) => {
          metric.apiCalls[methodName] = (metric.apiCalls[methodName] || 0) + 1;
          metric.apiCallCount++;
          const apiStartedAt = Date.now();
          const recordDuration = () => {
            const duration = Date.now() - apiStartedAt;
            if (lowerName.includes("lock")) {
              metric.lockMs += duration;
            } else if (
              lowerName.includes("seat") ||
              lowerName.includes("layout")
            ) {
              metric.layoutMs += duration;
            } else if (
              lowerName.includes("card") ||
              lowerName.includes("quan")
            ) {
              metric.cardListMs += duration;
            }
          };
          let result;
          try {
            result = value.apply(target, args);
          } catch (error) {
            recordDuration();
            throw error;
          }
          if (result && typeof result.then === "function") {
            return result.then(
              resolved => {
                recordDuration();
                return resolved;
              },
              error => {
                recordDuration();
                throw error;
              }
            );
          }
          recordDuration();
          return result;
        };
        wrapperCache.set(prop, wrapped);
        return wrapped;
      }
    });
  }

  _wrapQuoteApiCalls() {
    const metric = this._memberPriceQuoteMetric;
    if (!metric) return;
    const wrappedManagers = new Set();
    Object.keys(this).forEach(key => {
      const manager = this[key];
      if (
        manager &&
        typeof manager === "object" &&
        manager !== metric &&
        manager.appApi &&
        !wrappedManagers.has(manager)
      ) {
        wrappedManagers.add(manager);
        try {
          manager.appApi = this._wrapQuoteAppApi(manager.appApi, metric);
        } catch (error) {
          // 仅埋点包装失败，不影响报价
        }
      }
    });
    if (this.appApi) {
      try {
        this.appApi = this._wrapQuoteAppApi(this.appApi, metric);
      } catch (error) {
        // 仅埋点包装失败，不影响报价
      }
    }
  }

  /**
   * 报价主流程（原 getEndOfferPrice 方法体）；由 getEndOfferPrice 包一层仅用于汇总报价级埋点。
   */
  async _getEndOfferPriceCore(params = {}) {
    const {
      order,
      offerList,
      deadlineAt,
      priceDeadlineAt,
      timeoutFlag,
      timeoutGuardEnabled = false
    } = params;
    try {
      // 0. 持有订单对象：各系列 calculateCostProfit 取 plat_name/needInvoice 计算手续费率（getPlatFeeRate）依赖 this.order
      const orderApp = order?.app_name || order?.appName;
      if (
        !order ||
        orderApp !== this.appFlag ||
        (order.plat_name && this.plat_name && order.plat_name !== this.plat_name)
      ) {
        throw new Error("报价影院或平台与策略不一致");
      }
      if (!order.app_name) order.app_name = orderApp;
      if (this.plat_name) order.plat_name = this.plat_name;
      this.order = order;
      // 报价超时治理上下文（默认关闭）：单个订单的取价截止时间（为提交预留预算）
      this.deadlineAt = deadlineAt || 0;
      this.priceDeadlineAt = priceDeadlineAt || deadlineAt || 0;
      this.timeoutFlag = timeoutFlag || null;
      this.deadlineGuardEnabled = !!timeoutGuardEnabled;
      this._priceBudgetExhausted = false;
      // 会员价上下文缓存本次是否命中（部分系列 getMovieInfo 有 cardList 等副作用，需要感知后重建）
      this._memberPriceContextFromCache = false;

      const metric = this._memberPriceQuoteMetric;
      // 1. 初始化模块
      this._quoteStage = "init";
      const initStartedAt = Date.now();
      this.initModules(order);
      bindOrderCinemaApi(this, order, checkLoginAccess(order));
      this._wrapQuoteApiCalls();
      const initMs = Date.now() - initStartedAt;

      if (this.isPriceBudgetExhausted()) {
        return this._buildTimeoutGuardIntercept(null, "before_rule_match");
      }

      // 2. 获取最终匹配的报价规则
      this._quoteStage = "rule_match";
      const matchStartedAt = Date.now();
      let offerRule = await this.getEndMatchOfferRule(order);
      if (metric) {
        metric.resolveMs = initMs + (Date.now() - matchStartedAt);
      }
      if (!offerRule) {
        if (metric) metric.failureStage = "rule_match";
        return this.buildErrorResponse();
      }
      if (dualRun) checkLoginAccess(order,offerRule);
      this.logger.infoSave("最终匹配到的报价规则", offerRule);
      // 1、是否同步平台规则走平台报价过滤
      // 猎人固定报价走平台的时间范围9-23
      const lierenFixedOfferToPlatTimeRange =
        dictStore.dictInfo.lierenFixedOfferToPlatTimeRange?.split(",");
      // 报价走平台时间检查
      const offferIsToPlatTimeCheck =
        this.plat_name == "lieren"
          ? isCurrentTimeInRange(
              lierenFixedOfferToPlatTimeRange[0],
              lierenFixedOfferToPlatTimeRange[1]
            )
          : true;
      // 是否由平台报价（与 offerRuleMatch 的原价过滤共用同一判定，避免两处条件漂移）
      if (
        isPlatQuotedRule({
          plat_name: this.plat_name,
          offerRule,
          dictInfo: dictStore.dictInfo,
          offerToPlatTimeOk: offferIsToPlatTimeCheck
        })
      ) {
        this.logger.warnSave("该规则由平台进行报价");
        if (metric) metric.failureStage = "platform_quote";
        return this.buildErrorResponse(offerRule);
      }

      if (this.isPriceBudgetExhausted()) {
        return this._buildTimeoutGuardIntercept(offerRule, "before_cost_price");
      }

      // 3. 获取成本价
      this._quoteStage = "cost_price";
      const calcStartedAt = Date.now();
      const cost_price = await this.getCostPrice(offerRule);
      if (!cost_price) {
        if (this._priceBudgetExhausted) {
          if (metric) metric.priceCalcMs = Date.now() - calcStartedAt;
          return this._buildTimeoutGuardIntercept(
            offerRule,
            "cost_price_budget"
          );
        }
        if (metric) {
          metric.failureStage = "cost_price";
          metric.priceCalcMs = Date.now() - calcStartedAt;
        }
        this.logger.errorSave("获取成本价失败");
        return this.buildErrorResponse(offerRule);
      }
      offerRule.cost_price = cost_price; // 成本价

      if (this.isPriceBudgetExhausted()) {
        if (metric) metric.priceCalcMs = Date.now() - calcStartedAt;
        return this._buildTimeoutGuardIntercept(offerRule, "before_price_calc");
      }

      // 4. 计算最终报价（B钱包订单：在规则基础价上叠加 B钱包加价，下游利润加价/超限检查照常生效）
      const bWalletMarkup = this.getBWalletMarkup(order, offerRule);
      let offerBasePrice = this.getOfferBasePrice(offerRule);
      if (this.isBWalletOrder(order)) {
        // 报价记录落库用：本次实际叠加的加价（0 表示 B钱包但规则未配加价/规则已同步平台），
        // 供报价记录详情区分「A钱包」与「B钱包」并展示加价金额
        offerRule.bWalletMarkupApplied = bWalletMarkup;
      }
      if (bWalletMarkup) {
        offerBasePrice = addDecimal(offerBasePrice, bWalletMarkup);
        // V3 L0：B钱包加价段并入计算路径，报价记录可回溯
        offerRule.calc_path = [
          offerRule.calc_path,
          `B钱包加价${bWalletMarkup > 0 ? "+" : ""}${bWalletMarkup}→规则报价${offerBasePrice}`
        ]
          .filter(Boolean)
          .join("→");
        this.logger.infoSave("B钱包订单叠加加价", {
          pay_type: order.pay_type,
          bWalletMarkup,
          offerBasePrice
        });
      }
      this._quoteStage = "price_calc";
      const endPrice = await this.calculateFinalPrice({
        cost_price,
        supplier_max_price: order.supplier_max_price,
        price: offerBasePrice,
        rewards: order.rewards,
        offerType: offerRule.offerType,
        offerList,
        offerRule
      });
      if (metric) metric.priceCalcMs = Date.now() - calcStartedAt;

      if (!endPrice) {
        if (metric) metric.failureStage = "price_calc";
        return this.buildErrorResponse(offerRule);
      }

      // 5. 组装返回结果
      offerRule.offer_end_amount = endPrice;
      this.logger.infoSave(`最终报价金额：${endPrice}`);
      // V3 L0：计算路径追加最终报价段（各系列拼装的过滤/会员价/策略过程在 offerRule.calc_path）
      offerRule.calc_path = [offerRule.calc_path, `最终报价${endPrice}`]
        .filter(Boolean)
        .join("→");

      // 6. 增加一个quanValue的过滤，依据最大券成本过滤
      if (
        offerRule.offerType === "1" &&
        offerRule?.maxCostPrice &&
        this.quanInfoList?.length > 1
      ) {
        offerRule.quanValue = offerRule.quanValue
          .split(",")
          .filter(item => {
            let targetQuanCost = this.quanInfoList.find(
              quanInfo => quanInfo.quan_value === item
            )?.quan_cost;
            return targetQuanCost < offerRule?.maxCostPrice;
          })
          .join();
      }
      return this.buildSuccessResponse(endPrice, offerRule, order.order_number);
    } catch (error) {
      if (this._memberPriceQuoteMetric) {
        this._memberPriceQuoteMetric.failureStage =
          this._quoteStage || "exception";
      }
      const errLabel = error?.message?.startsWith("loginPlatformMap")
        ? error.message
        : "获取最终报价信息方法执行异常";
      this.logger?.errorSave(errLabel, error);
      const res = this.buildErrorResponse();
      if (!res.err_msg && error?.message) {
        res.err_msg = error.message;
      }
      return res;
    }
  }

  /**
   * 取价预算是否已耗尽（仅超时守卫开启时生效；全系列通用，金逸子类保持同口径覆盖）
   */
  isPriceBudgetExhausted() {
    if (!this.deadlineGuardEnabled) return false;
    if (this.timeoutFlag?.value) return true;
    const deadline = this.priceDeadlineAt || this.deadlineAt;
    return !!(deadline && Date.now() >= deadline);
  }

  _buildTimeoutGuardIntercept(offerRule, stage) {
    this._priceBudgetExhausted = true;
    const metric = this._memberPriceQuoteMetric;
    if (metric) metric.failureStage = "timeout_guard";
    const now = Date.now();
    const reserveTriggered = !!(
      this.priceDeadlineAt &&
      this.deadlineAt &&
      this.priceDeadlineAt < this.deadlineAt &&
      now >= this.priceDeadlineAt &&
      now < this.deadlineAt
    );
    this.logger?.errorSave?.("报价处理超时，取价预算耗尽", {
      stage,
      app_name: this.appFlag,
      deadline_at: this.deadlineAt,
      price_deadline_at: this.priceDeadlineAt,
      reserve_triggered: reserveTriggered
    });
    const res = this.buildErrorResponse(offerRule);
    return {
      ...res,
      err_msg: "报价处理超时，取价预算耗尽",
      guardIntercepted: true,
      reserveTriggered,
      interceptStage: stage
    };
  }

  /**
   * 获取基础报价金额
   * @param {Object} offerRule - 报价规则
   * @returns {number} 基础报价金额
   */
  getOfferBasePrice(offerRule) {
    return Number(offerRule.offerAmount || offerRule.memberOfferAmount);
  }

  /**
   * 是否为 B 钱包订单
   * 猎人平台订单 pay_type：0-A钱包，1-B钱包；非猎人平台/字段缺失一律按 A 钱包处理
   * @param {Object} order - 订单信息
   * @returns {boolean}
   */
  isBWalletOrder(order) {
    return this.plat_name === "lieren" && Number(order?.pay_type) === 1;
  }

  /**
   * 获取 B 钱包加价金额
   * 生效条件（需同时满足）：
   * 1. 订单来源平台为猎人
   * 2. 订单 pay_type == 1（B钱包；0-A钱包不加价，缺失/异常按 A 钱包处理）
   * 3. 匹配到的规则未同步猎人平台（已同步规则由平台侧报价，本地不参与算价）
   * @param {Object} order - 订单信息
   * @param {Object} offerRule - 报价规则
   * @returns {number} 加价金额（不生效返回 0）
   */
  getBWalletMarkup(order, offerRule) {
    try {
      if (!this.isBWalletOrder(order)) return 0;
      const isSyncToPlat =
        offerRule?.platOfferList?.find(item => item.platName === "lieren")
          ?.isSyncPlat == 1;
      if (isSyncToPlat) return 0;
      const markup = Number(offerRule?.bWalletMarkup || 0);
      return Number.isFinite(markup) ? markup : 0;
    } catch (error) {
      return 0;
    }
  }

  /**
   * 构建错误响应
   * @param {Object} offerRule - 报价规则（可选）
   * @returns {Object} 错误响应 { err_msg, err_info, endPrice: null, offerRule, cinemaInfo, cacheHit }
   *   - cinemaInfo: 失败前可能已解析出影院/影片信息，透传给 addOrderHandleRecord 写入 third_party_ids（跨订单复用）
   *     失败发生在 getEndMatchOfferRule 之前时为 null，发生在之后时可能有值
   *   - cacheHit: 缓存命中来源（0=未命中，1=本地缓存命中，2=远端缓存命中）
   */
  buildErrorResponse(offerRule) {
    const { err_msg, err_info } = this.logger?.getLastErrMsgAndInfo() || {
      err_msg: "",
      err_info: ""
    };
    this.logger?.logUpload();
    // 失败前可能已解析出 cinemaInfo（如影院匹配成功但影片/规则/价格失败），透传用于写入 third_party_ids
    const cinemaInfo = this.cinemaManage?.cinemaInfo || this.cinemaInfo || null;
    const cacheHit = this.cinemaManage?.cacheHit ?? this.cacheHit ?? 0;
    return { err_msg, err_info, endPrice: null, offerRule, cinemaInfo, cacheHit };
  }

  /**
   * 构建成功响应
   * @param {number} endPrice - 最终报价
   * @param {Object} offerRule - 报价规则
   * @param {string} orderNumber - 订单号
   * @returns {Object} 成功响应 { endPrice, offerRule, order_number, cinemaInfo, cacheHit }
   *   - cinemaInfo: 报价过程中解析出的影院/影片/场次信息，透传给 addOrderHandleRecord 用于写入 third_party_ids（跨订单复用）
   *     优先取 this.cinemaManage.cinemaInfo（各系列 cinemaManage 解析成功后赋值），兜底 this.cinemaInfo
   *   - cacheHit: 报价时命中来源（0=未命中，1=本地缓存命中，2=远端缓存命中），透传给 addOrderHandleRecord 写入 offer_record.cache_hit
   *     优先取 this.cinemaManage.cacheHit（各系列 cinemaManage 在缓存命中时赋值），兜底 this.cacheHit
   */
  buildSuccessResponse(endPrice, offerRule, orderNumber) {
    this.logger?.logUpload();
    const cinemaInfo = this.cinemaManage?.cinemaInfo || this.cinemaInfo || null;
    const cacheHit = this.cinemaManage?.cacheHit ?? this.cacheHit ?? 0;
    return {
      endPrice,
      offerRule,
      order_number: orderNumber,
      cinemaInfo,
      cacheHit
    };
  }

  /**
   * 获取最终匹配的报价规则（子类实现）
   * @param {Object} order - 订单信息
   * @returns {Promise<Object|null>} 报价规则或null
   */
  async getEndMatchOfferRule(order) {
    throw new Error(
      `影院系列 ${this.appFlag} 未实现 getEndMatchOfferRule 方法`
    );
  }

  /**
   * 获取成本价（默认实现，绝大多数系列通用）
   * 约定：
   * - 固定报价（券）：通过子类注入的 this.cardQuanManage.getQuanInfo 查询券成本
   *   - 多券类型时取最小 quan_cost，并写入 this.quanInfoList，供后续过滤使用
   * - 会员价加价：直接使用 memberCostPrice
   *
   * 子类若有特殊需求（例如第三方返回结构特殊），可以覆写本方法。
   *
   * @param {Object} offerRule - 报价规则
   * @returns {Promise<number|null>} 成本价或null
   */
  async getCostPrice(offerRule) {
    const offerType = offerRule.offerType;
    const quanValue = offerRule.quanValue;
    const memberCostPrice = offerRule.memberCostPrice || 0;

    if (offerType === "1") {
      this.quanInfoList = [];
      if (!this.cardQuanManage?.getQuanInfo) {
        this.logger?.errorSave?.(
          "getCostPrice: 固定报价但未注入 cardQuanManage.getQuanInfo"
        );
        return null;
      }
      const quanInfo = await this.cardQuanManage.getQuanInfo(
        quanValue,
        this.appFlag
      );
      // 多券类型时取最小成本价
      if (Array.isArray(quanInfo)) {
        this.quanInfoList = quanInfo;
        const quan_cost = Math.min(
          ...quanInfo.map(item => Number(item.quan_cost || 0))
        );
        return quan_cost;
      }
      return quanInfo?.quan_cost ?? null;
    }

    return Number(memberCostPrice) || null;
  }

  /**
   * 获取会员价（子类实现，仅加价规则需要）
   * @param {Object} params - 参数对象
   * @param {Object} params.order - 订单信息
   * @param {Object} params.movieData - 电影数据（可选）
   * @returns {Promise<Object|null>} 会员价信息或null
   */
  async getMemberPrice({ order, movieData }) {
    throw new Error(`影院系列 ${this.appFlag} 未实现 getMemberPrice 方法`);
  }

  /**
   * 当前系列 app_type（会员价缓存策略/指标维度）
   */
  getMemberPriceAppType() {
    return GET_APP_INFO(this.appFlag)?.app_type_code || "";
  }

  /**
   * 报价取价实际使用的登录 sessionId（用于 L1 key；不降级为稳定账号标识）
   */
  getMemberPriceSessionId(order) {
    try {
      const targetOrder = order || this.order;
      const appName = targetOrder?.app_name || targetOrder?.appName || this.appFlag;
      const list = orderLogins(targetOrder, !targetOrder?.need_unsplit_login) || [];
      const target =
        list.find(
          item => item.app_name === appName && item.mobile && item.session_id
        ) || list.find(item => item.app_name === appName && item.session_id);
      return target?.session_id || "";
    } catch (error) {
      if (dualRun) throw error;
      return "";
    }
  }

  /**
   * 获取 movieInfo（可选 L0 统一上下文缓存；遵循 memberPriceCacheMode 与两级白名单）
   * loader 必须是纯取上下文函数；规则匹配仍由调用方按当前规则实时执行。
   */
  async fetchMovieInfoWithContextCache(order, loader, options = {}) {
    return await getOrFetchMovieInfoContext({
      appType: this.getMemberPriceAppType(),
      appName: this.appFlag,
      order,
      sessionId: this.getMemberPriceSessionId(order),
      extra: options.extra || "",
      loader,
      logger: this.logger,
      onSource: (source, meta = {}) => {
        this._memberPriceContextFromCache = source === "cache";
        const metric = this._memberPriceQuoteMetric;
        if (!metric) return;
        if (source === "cache" && !metric.l0Hit) {
          metric.l0Hit = true;
          metric.skipSteps.push("movieInfoResolve");
        }
        if (meta?.keyHash && !metric.keyHash) {
          metric.keyHash = meta.keyHash;
        }
        if (source === "shadow-live" && meta?.hit) {
          if (meta.same === true) {
            metric.l0ShadowChecked++;
            metric.l0ShadowSame++;
          } else if (meta.same === false) {
            metric.l0ShadowChecked++;
            metric.l0ShadowDiff++;
          }
        }
        if (!metric.cacheMissReason && meta?.cacheMissReason) {
          metric.cacheMissReason = meta.cacheMissReason;
        }
      }
    });
  }

  /**
   * 获取 real_member_price（每票真实会员价），按 v4 服务做 L1 缓存/影子/observe。
   * loader 只能返回 real_member_price，不得把卡折扣后成本价/最终报价塞进来。
   */
  async fetchRealMemberPriceWithCache({
    order,
    movieInfo,
    pricePolicy = "",
    sessionId,
    cardParam = "",
    areaInfo = "",
    verification,
    loader
  }) {
    const metric = this._memberPriceQuoteMetric;
    if (metric) {
      metric.pricePolicy = String(pricePolicy ?? "");
      metric.cardParamHash = metricHash(cardParam);
    }
    const price = await getOrFetchMemberPrice({
      verification,
      appType: this.getMemberPriceAppType(),
      appName: this.appFlag,
      order,
      movieInfo,
      ticketNum: order?.ticket_num,
      pricePolicy: String(pricePolicy ?? ""),
      sessionId:
        sessionId === undefined || sessionId === null
          ? this.getMemberPriceSessionId(order)
          : sessionId,
      cardParam,
      areaInfo,
      platName: this.plat_name,
      loader,
      onResult: info => {
        const metric = this._memberPriceQuoteMetric;
        if (!metric) return;
        if (info?.source === "bypassed") {
          metric.bypassReason = "memberPriceRule=2";
        }
        if (info?.source === "cache" || info?.source === "shared") {
          metric.l1Hit = true;
          if (!metric.skipSteps.includes("memberPriceFetch")) {
            metric.skipSteps.push("memberPriceFetch");
          }
        }
        if (info?.source === "shadow") {
          metric.shadowChecked = 1;
          metric.shadowSame =
            info.same === true ? 1 : info.same === false ? 0 : null;
        }
        if (info?.keyHash) {
          metric.keyHash = info.keyHash;
        }
        if (info?.cacheMissReason !== undefined) {
          metric.cacheMissReason = info.cacheMissReason || "";
        }
        if (metric.cardParamMode === "" && cardParam !== undefined) {
          metric.cardParamMode = cardParam ? "card" : "none";
        }
      },
      logger: this.logger
    });
    if (verification) {
      try {
        rememberQuoteContext(order, price, {
          ...verification,
          sessionId: verification.sessionId ?? sessionId,
          ticketNum: order.ticket_num,
          cardId: cardParam || "no-card-param",
          pricePolicy
        });
      } catch (error) {
        console.warn("报价上下文摘要生成失败，跳过后续价格核对");
      }
    }
    return price;
  }

  /**
   * 报价级埋点同步入队（异步批量上报，不阻塞报价）；字段缺失用 null 表示，不猜测。
   */
  _flushMemberPriceQuoteMetric(params, result, startedAt) {
    if (this.isTestOrder) {
      this._memberPriceQuoteMetric = null;
      return;
    }
    try {
      const metric = this._memberPriceQuoteMetric || {};
      const order = params?.order || {};
      const offerRule = result?.offerRule || {};
      const skipSteps = metric.skipSteps || [];
      const sessionId = this.getMemberPriceSessionId(order);
      const success =
        result &&
        result.err_msg === undefined &&
        result.endPrice !== null &&
        result.endPrice !== undefined
          ? 1
          : 0;
      const errMsg = result?.err_msg || "";
      const errType = success ? null : getOfferFailType(errMsg);
      const offerRuleIdRaw = offerRule.id ?? offerRule.offer_rule_id;
      const offerRuleId =
        offerRuleIdRaw !== undefined &&
        offerRuleIdRaw !== null &&
        offerRuleIdRaw !== "" &&
        Number.isFinite(Number(offerRuleIdRaw))
          ? Number(offerRuleIdRaw)
          : null;
      const ticketNumRaw = order.ticket_num;
      const ticketNum =
        ticketNumRaw !== undefined &&
        ticketNumRaw !== null &&
        ticketNumRaw !== "" &&
        Number.isFinite(Number(ticketNumRaw))
          ? Number(ticketNumRaw)
          : null;
      const l0ShadowChecked = metric.l0ShadowChecked || 0;
      const gateMode = metric.gateMode || "";
      const gateStartedAt = metric.gateStartedAt;
      const gateHoldMs =
        (gateMode === "on" || gateMode === "observe") &&
        gateStartedAt !== null &&
        gateStartedAt !== undefined &&
        Number.isFinite(Number(gateStartedAt))
          ? Math.max(0, Date.now() - Number(gateStartedAt))
          : null;
      const gateWaitMs = gateMode === "on" ? metric.gateWaitMs ?? null : null;
      const appType = this.getMemberPriceAppType();
      const offerType = offerRule.offerType ?? offerRule.offer_type;
      const record = {
        app_type: appType,
        app_name: this.appFlag,
        plat_name: this.plat_name,
        order_number: order.order_number || result?.order_number || "",
        member_price_rule:
          offerRule.memberPriceRule !== undefined &&
          offerRule.memberPriceRule !== null
            ? String(offerRule.memberPriceRule)
            : "",
        gate_mode: gateMode,
        cache_bypass_reason: metric.bypassReason || "",
        l0a_hit: metric.l0Hit ? 1 : null,
        l1_hit: metric.l1Hit ? 1 : null,
        skip_steps: skipSteps,
        skip_step_count: skipSteps.length,
        api_calls: metric.apiCalls || {},
        api_call_count: metric.apiCallCount || 0,
        total_duration_ms: Date.now() - startedAt,
        queue_wait_ms: metric.queueWaitMs ?? null,
        gate_wait_ms: gateWaitMs,
        gate_hold_ms: gateHoldMs,
        resolve_ms: metric.resolveMs ?? null,
        card_list_ms: metric.cardListMs || 0,
        layout_ms: metric.layoutMs || 0,
        lock_ms: metric.lockMs || 0,
        price_calc_ms: metric.priceCalcMs ?? null,
        submit_ms: null,
        success,
        err_type: errType,
        err_msg: errMsg,
        failure_stage: success ? "" : metric.failureStage || "",
        key_hash: metric.keyHash || null,
        offer_type:
          offerType !== undefined && offerType !== null ? String(offerType) : "",
        offer_rule_id: offerRuleId,
        ticket_num: ticketNum,
        price_policy:
          metric.pricePolicy ||
          (offerRule.memberPriceRule !== undefined &&
          offerRule.memberPriceRule !== null
            ? String(offerRule.memberPriceRule)
            : ""),
        device_id: "",
        config_version: null,
        cache_miss_reason: metric.cacheMissReason || "",
        l0_shadow_same: l0ShadowChecked ? metric.l0ShadowSame : null,
        l0_shadow_diff: l0ShadowChecked ? metric.l0ShadowDiff : null,
        shadow_checked: metric.shadowChecked ? 1 : null,
        shadow_same: metric.shadowSame,
        session_present: sessionId ? 1 : 0,
        card_param_mode: metric.cardParamMode || "",
        session_hash: metricHash(sessionId),
        card_param_hash: metric.cardParamHash || null
      };
      Promise.all([
        getMemberPriceCacheConfig().catch(() => null),
        getOfferMetricRuntimeMeta({
          appName: this.appFlag,
          appType
        }).catch(() => ({
          deviceId: "",
          configVersion: null,
          metricsEnabled: true
        }))
      ])
        .then(([config, runtime]) => {
          if (runtime?.metricsEnabled === false) return;
          enqueueMemberPriceQuoteMetric({
            ...record,
            cache_mode: config?.mode || "off",
            cache_enabled:
              config?.mode === "on" || config?.mode === "shadow" ? 1 : null,
            device_id: runtime?.deviceId || "",
            config_version: runtime?.configVersion ?? null
          });
        })
        .catch(() => {});
    } catch (error) {
      // 埋点失败不影响报价
    }
    this._memberPriceQuoteMetric = null;
  }

  /**
   * 计算最终报价（子类实现）
   * @param {Object} params - 参数对象
   * @param {number} params.cost_price - 成本价
   * @param {number} params.supplier_max_price - 平台最高限价
   * @param {number} params.price - 基础报价
   * @param {number} params.rewards - 奖励比例
   * @param {string} params.offerType - 报价类型
   * @param {Array} params.offerList - 报价列表
   * @param {Object} params.offerRule - 报价规则
   * @returns {Promise<number|null>} 最终报价或null
   */
  async calculateFinalPrice(params) {
    throw new Error(`影院系列 ${this.appFlag} 未实现 calculateFinalPrice 方法`);
  }

  /**
   * 获取真实加价金额（默认实现，绝大多数系列通用）
   *
   * 说明：
   * - 使用通用的 calculateMarkup 工具函数
   * - addMountRule 格式与历史规则保持一致，例如：["30", ">=+2", "<+1"]
   *
   * @param {Object} params
   * @param {number} params.real_member_price - 真实会员价
   * @param {Array<string>} params.addMountRule - 加价规则数组
   * @returns {number|null}
   */
  getRealAddMount({ real_member_price, addMountRule }) {
    try {
      const comparePrice = addMountRule?.[0];
      if (!comparePrice || !Array.isArray(addMountRule)) return null;
      const realAddMount = calculateMarkup(
        comparePrice,
        real_member_price,
        addMountRule.slice(1)
      );
      this.logger?.infoSave?.("getRealAddMount 计算结果", {
        real_member_price,
        addMountRule,
        realAddMount
      });
      return realAddMount;
    } catch (error) {
      this.logger?.errorSave?.("获取真实加价金额异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }
}
