import { audit } from "@/common/core/dualAudit";
import { dualRun } from "@/common/core/dualPolicy";
import { bindOrderCinemaApi } from "@/common/index";
import { checkLoginAccess, orderLogins } from "./loginMapping";
import { invalidateTicketPrices } from "./memberPriceService";
import { withAppGate } from "@/common/core/appGateEntry";
// 出票基类
// 提取所有影院系列出票的公共逻辑

import {
  formatErrInfo,
  sendWxPusherMessage
} from "@/utils/utils.js";
import svApi from "@/api/sv-api";
import { platTokens } from "@/store/platTokens";
import platformFactory from "@/common/factories/PlatformFactory.js";

// 出票流程接入平台适配器整改（整改说明见
// doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
// 原 platManage.js 的 startDeliver() 方法里有分支的5个平台，解锁前需要先确认接单
// （对应 Adapter 的 confirmOrder → unlockSeat 两步调用）；其余平台直调 unlockSeat。
// 注意：不能改成"对所有平台统一调用 confirmOrder"——lieren 的 confirmOrder(params)
// 是报价阶段签名，会覆盖基类语义，统一调用会误触发错误的 API 调用（已核实并否决该简化方案）。
const PLATFORMS_NEED_CONFIRM_BEFORE_UNLOCK = [
  "sheng",
  "haha",
  "shoutu",
  "mahua",
  "piaosheng"
];

const tokens = platTokens();

/**
 * 出票基类
 * 所有影院系列的出票类都应继承此类
 *
 * 说明：
 * - 影院系列（app_type_code）：如 chenxing_applet、sfc_applet、ume_applet 等，代表一类影院的出票逻辑
 * - 具体影院（appFlag/app_name）：每个系列下的不同影院，如辰星系列下的 guangmeiwenhua、yaolai 等
 * - 每个系列类（如 ChenxingBuyTicket、SfcBuyTicket）处理该系列下所有 appFlag 的出票逻辑
 */
export default class BaseBuyTicket {
  /**
   * 构造函数
   * @param {Object} order - 订单信息
   * @param {Object} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(order, logger, isTestOrder) {
    this.appFlag = order.app_name || order.appName; // 院线标识
    this.order = order; // 订单信息
    this.isTestOrder = isTestOrder; // 是否是测试订单
    this.logger = logger; // 日志模块
    // 出票流程接入平台适配器（整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md）：
    // 按订单的 plat_name 从工厂取（或创建）对应平台的共享适配器实例。注意该实例按平台名缓存、logger 只在首次创建时绑定，
    // 后续所有方法调用都必须显式传入 { logger: this.logger }（通过 options 参数）以避免跨订单日志串写，不能依赖适配器自带的 logger。
    this.platformAdapter = order.plat_name
      ? platformFactory.get(
          order.plat_name,
          logger,
          order.platform_account || ""
        )
      : null;
    this.currentParamsList = []; // 当前登录参数列表
    this.currentParamsInx = 0; // 当前登录参数索引
    this.currentSessionId = ""; // 当前session_id
    this.currentPhone = ""; // 当前手机号
    this.ticketUpdates = [];
    this.offerRule = null; // 报价规则
    this._hasAppliedChangeSeat = false; // 同一出票会话内是否已申请过换座（防止换号递归时重复申请）

    // 初始化模块（子类实现）
    this.initModules();
  }

  /**
   * 初始化依赖模块（子类实现）
   * 子类需要在此方法中初始化 platManage、seatManage、orderManage 等模块
   */
  initModules() {
    // 子类需要实现此方法
    throw new Error(`影院系列 ${this.appFlag} 未实现 initModules 方法`);
  }

  /**
   * 单个订单出票（模板方法，唯一暴露给外部的方法）
   * @returns {Promise<Object|undefined>} 出票结果或undefined
   */
  async singleTicket(gateLease) {
    return withAppGate(this.appFlag, "ticket", this.order, gateLease,
      async scope => {
        let result;
        try {
          result = await this._singleTicket();
        } finally {
          await Promise.all(this.ticketUpdates.splice(0));
        }
        // 队列持有父作用域时，由队列在写记录前统一失效。
        if (scope !== gateLease && result?.submitRes && !this.isTestOrder) {
          invalidateTicketPrices(this.appFlag);
        }
        return result;
      });
  }

  // 支付后继续并行取码，返回前等待本单额度写入结算，不重复扣减。
  trackTicketUpdate(task) {
    this.ticketUpdates.push(Promise.resolve(task).catch(() => {
      this.logger.warnSave?.("出票额度更新异常，请核对卡券用量");
    }));
  }

  async _singleTicket() {
    try {
      this.logger.infoSave("单个待出票订单信息", this.order);

      // 1、获取影院登录信息并设置当前token
      if (dualRun) {
        const id = String(this.order.platform_account);
        if (!["9","10"].includes(id) || String(this.platformAdapter?.platformAccountId) !== id ||
          (this.order.pull_account && String(this.order.pull_account) !== id))
          throw new Error("loginPlatformMap 出票账号与来源不一致");
      }
      const allowedLogins = checkLoginAccess(this.order);
      bindOrderCinemaApi(this, this.order, allowedLogins);
      if (!dualRun) await this.getCinemaLoginInfo();
      if (!dualRun && allowedLogins && !this.currentParamsList?.length) {
        throw new Error(
          `loginPlatformMap 匹配登录缺少有效出票凭据：${this.appFlag}/${this.order?.plat_name || "未知平台"}`
        );
      }

      // 2、获取该订单报价规则
      await this.getOrderOfferRule();
      if (dualRun) {
        bindOrderCinemaApi(this,this.order,checkLoginAccess(this.order,this.offerRule));
        await this.getCinemaLoginInfo();
      }

      // 调试代码-出票报价规则测试
      if (this.isTestOrder && !this.offerRule) {
        this.offerRule = {
          // offer_type: "2",
          // offer_end_amount: "35",
          // member_price: "33",
          // real_member_price: "33"
          // 上面用卡，下面用券
          offer_type: "1",
          quan_value: "wanda_quan"
        };
      }
      this.logger.infoSave("订单报价记录信息", {
        offerRule: JSON.parse(JSON.stringify(this.offerRule))
      });

      // 3、校验报价规则是否允许出票
      const isNeedBuyTicket = this.checkOfferRuleRes();
      if (!this.isTestOrder && !isNeedBuyTicket) {
        this.logger.infoSave("校验报价规则不允许出票");
        return {
          offerRule: this.offerRule
        };
      }
      this.logger.infoSave("校验报价规则允许出票");

      // 4、平台解锁座位(重新出票不需要解锁座位)
      const platformAdapterOptions = { logger: this.logger };
      if (!this.isTestOrder && !this.order.isAgain) {
        this.logger.infoSave("开始准备解锁座位");
        if (
          PLATFORMS_NEED_CONFIRM_BEFORE_UNLOCK.includes(this.order.plat_name)
        ) {
          await this.platformAdapter.confirmOrder(
            this.order,
            platformAdapterOptions
          );
        }
        const unlockRes = await this.platformAdapter.unlockSeat(
          this.order,
          null,
          platformAdapterOptions
        );
        // 日志文案对齐旧 platManage.unlockSeatByPlat 的收尾日志（失败时也记，便于比对）
        this.logger.infoSave("订单首次解锁座位完成");
        if (!unlockRes) {
          this.logger.infoSave("平台解锁失败准备走转单逻辑");
          this.logger.error("平台解锁失败走转单逻辑");
          return await this.orderManage.transferOrder();
        }
      } else if (!String(this.order.lockseat || "").trim()) {
        // 4.1 未走解锁的路径（重新出票/测试单）：座位可能在订单确认后才由平台下发（如哈哈），
        // 出票前补一次刷新；其它平台该方法内部直接返回，不受影响（2026-11-18）
        // 可选链兜底：plat_name 为空或平台未注册适配器（如已停用商展）时跳过刷新，
        // 对齐旧逻辑"非 haha 平台无操作"的行为，不因 adapter 缺失中断出票
        await this.platformAdapter?.refreshOrderSeat?.(
          this.order,
          platformAdapterOptions
        );
      }

      this.offerRule.lockseat = this.order.lockseat;

      // 5、一键买票（已移除解锁后固定1秒等待：oneClickBuyTicket 内部先做账号排序与影院/影片/场次查询，解锁早于实际锁座生效）
      const result = await this.oneClickBuyTicket({
        ...this.order,
        otherParams: {
          offerRule: this.offerRule
        }
      });

      // result: { profit, submitRes, qrcode, quan_code, card_id, offerRule, mobile } || undefined
      audit(this.order,"ticket_result",{
        result: result?.submitRes ? "submitted" : "not_submitted",
        login_id:this.currentParamsList[this.currentParamsInx]?.id,
        login_ids:this.currentParamsList.map(r=>r.id).join(","),
        attempt:this.currentParamsInx+1
      });
      if (result) {
        // V3 根因缓存：出票成功（submitRes 为真）重置根因与最近错误，覆盖全系列
        //（chenxing 已在取票码上传成功处调用，此处基类兜底其余 7 系列）
        if (result.submitRes) {
          this.logger.resetRootErr();
        }
        return result;
      }
    } catch (error) {
      audit(this.order,"ticket_failure",{reason:error?.message?.startsWith("loginPlatformMap") ? "policy" : "execution"});
      const msg = error?.message?.startsWith("loginPlatformMap")
        ? error.message
        : "单个订单出票执行出错";
      this.logger.errorSave(msg, formatErrInfo(error));
    }
  }

  /**
   * 获取影院登录信息并设置当前token（子类实现）
   * @returns {Promise<void>}
   */
  async getCinemaLoginInfo() {
    throw new Error(`影院系列 ${this.appFlag} 未实现 getCinemaLoginInfo 方法`);
  }

  /**
   * 是否按用户隔离登录信息
   * 补全报价记录的订单需要跨用户拿登录信息
   * @returns {boolean}
   */
  shouldSplitLoginByUser() {
    return dualRun || !this.order?.need_unsplit_login;
  }

  /**
   * 获取当前订单可用的登录信息列表
   * @returns {Array}
   */
  getLoginInfoList() {
    return dualRun ? checkLoginAccess(this.order,this.offerRule) : orderLogins(this.order, this.shouldSplitLoginByUser());
  }

  /**
   * 获取订单报价规则
   * 从报价记录中获取该订单对应的报价规则，设置到 this.offerRule
   * 子类可以重写此方法以实现特殊逻辑（如测试模式）
   * @returns {Promise<void>}
   */
  async getOrderOfferRule() {
    const { app_name, order_number, plat_name, offer_order_number } =
      this.order;
    if (dualRun) this.offerRule = null;
    // 优先复用入队阶段 lierenRuleCheck 已查到的报价记录，避免重复查询
    if (!dualRun && this.order._cachedOfferRule) {
      this.offerRule = this.order._cachedOfferRule;
      this.logger.info("复用入队阶段缓存的报价记录", {
        hasOfferRule: !!this.offerRule
      });
      return;
    }
    try {
      // 获取该订单的报价记录，按对应报价规则出票
      const offerRes = await svApi.queryOfferInfo({
        user_id: dualRun ? this.order.platform_account : tokens.userInfo?.user_id,
        ...(dualRun ? { platform_account: this.order.platform_account } : {}),
        order_status: "1",
        app_name,
        order_number:
          plat_name !== "mahua" && plat_name !== "piaosheng"
            ? order_number
            : offer_order_number,
        plat_name
      });
      const row = offerRes?.data?.offerInfo;
      const winner = String(this.order.platform_account);
      this.offerRule = !dualRun || (["9", "10"].includes(winner) &&
        String(row?.platform_account) === winner && String(row?.user_id) === winner) ? row : null;
    } catch (error) {
      this.logger.errorSave("获取该订单报价记录异常", { error });
    }
  }

  /**
   * 校验报价规则是否允许出票
   * 检查 this.offerRule 是否存在且允许出票：
   * - rule_status="3" 表示仅报价，不允许出票
   * - quan_value="jinbaojia" 表示仅报价券，不允许出票
   * @returns {boolean} true=允许出票，false=不允许出票（会发送微信通知）
   */
  checkOfferRuleRes() {
    const { offerRule } = this;
    if (
      !offerRule ||
      offerRule?.rule_status === "3" ||
      offerRule?.quan_value === "jinbaojia"
    ) {
      let str = "获取该订单报价记录失败，微信通知手动出票";
      if (offerRule?.rule_status === "3") {
        str = "该订单报价规则为仅报价，需手动出票";
      } else if (offerRule?.quan_value === "jinbaojia") {
        str = "该订单报价规则用券类型为仅报价券，需手动出票";
      }
      this.logger.errorSave(str, { offerRule });
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "此处不转单，直接跳过，需手动出票",
        failReason: str
      });
      return false;
    }
    return true;
  }

  /**
   * 一键买票核心流程（子类实现）
   * @param {Object} params - 参数对象
   * @param {Object} params.otherParams - 其他参数
   * @param {Object} params.otherParams.offerRule - 报价规则
   * @returns {Promise<Object|undefined>} 出票结果或undefined
   */
  async oneClickBuyTicket(params) {
    throw new Error(`影院系列 ${this.appFlag} 未实现 oneClickBuyTicket 方法`);
  }

  /**
   * 通用一键买票模板（可选）
   *
   * 说明：
   * - 当前仅作为“骨架”提供给子类逐步迁移使用，不会自动被调用
   * - 子类可以在内部这样使用：
   *   return this.coreOneClickBuyTicket({ rawOrder: item, hooks: { ... } })
   *
   * @param {Object} context
   * @param {Object} context.rawOrder 原始订单对象（通常为 singleTicket 里透传的 this.order 或 item）
   * @param {Object} [context.hooks] 可选钩子集合，用于覆盖默认实现
   */
  async coreOneClickBuyTicket(context) {
    const ctx = {
      ...context,
      offerRule: this.offerRule,
      appFlag: this.appFlag,
      logger: this.logger,
      currentParamsList: this.currentParamsList,
      currentParamsInx: this.currentParamsInx
    };

    const hooks = ctx.hooks || {};

    const runHook = async (name, defaultImpl, args) => {
      const fn = hooks[name] || defaultImpl?.bind(this);
      if (!fn) {
        throw new Error(
          `coreOneClickBuyTicket 缺少必要钩子实现: ${name}（影院系列 ${this.appFlag}）`
        );
      }
      return await fn(args || ctx);
    };

    // 默认实现只串联钩子，不做具体业务，避免破坏现有逻辑
    const cinemaCtx = await runHook("resolveCinemaAndMovie", null);
    const seatCtx = await runHook("resolveSeats", null, cinemaCtx);
    const lockCtx = await runHook("lockSeatsWithRetry", null, seatCtx);
    const benefitCtx = await runHook("useCardOrQuan", null, lockCtx);
    const priceCtx = await runHook("calcAndValidatePrice", null, benefitCtx);
    const orderCtx = await runHook("createOrder", null, priceCtx);

    if (this.isTestOrder) {
      return await this.handleTestMode(orderCtx);
    }

    const payCtx = await runHook("payAndFetchQrcode", null, orderCtx);
    const result = await runHook("buildTicketResult", null, payCtx);
    return result;
  }

  /**
   * 通用：用券价格校验
   * @param {Object} params
   * @param {Object} params.offerRule 报价规则
   * @param {number} params.ticket_num 票数
   * @param {number} params.paymentAmount 实际支付金额（统一使用“元”为单位）
   * @param {Array} params.useQuan 使用的券列表
   * @returns {{ok: boolean, reason?: string, quan_fee_total?: number}}
   */
  validateCouponPrice({ offerRule, ticket_num, paymentAmount, useQuan }) {
    const result = { ok: true };
    if (!offerRule || offerRule.offer_type !== "1" || !useQuan?.length) {
      return result;
    }
    let quan_fee = Number(offerRule.quan_fee || 0);
    // 券手续费 * 票数
    const quan_fee_total = (quan_fee * 1000 * ticket_num) / 1000;
    result.quan_fee_total = quan_fee_total;

    if (paymentAmount > quan_fee_total) {
      result.ok = false;
      result.reason = "用完券发现支付金额大于券手续费*票数";
    }
    return result;
  }

  /**
   * 通用：用卡价格与利润校验
   * @param {Object} params
   * @param {Object} params.offerRule 报价规则
   * @param {number} params.ticket_num 票数
   * @param {number} params.paymentAmount 实际支付金额（元）
   * @param {number} params.profit 当前利润（元）
   * @returns {{ok: boolean, profit: number, reason?: string}}
   */
  validateCardPriceAndProfit({ offerRule, ticket_num, paymentAmount, profit }) {
    const res = { ok: true, profit };
    if (!offerRule || offerRule.offer_type === "1") return res;

    // 真实会员价 * 票数
    let real_member_price = Number(offerRule.real_member_price || 0);
    const real_member_total_price =
      (real_member_price * 1000 * ticket_num) / 1000;

    if (paymentAmount > real_member_total_price) {
      const diff = this.subDecimalSafe(paymentAmount, real_member_total_price);
      if (diff < profit) {
        res.profit = this.subDecimalSafe(profit, diff);
      } else {
        res.ok = false;
        res.reason = "用完卡发现无利润";
      }
    } else if (paymentAmount < real_member_total_price) {
      const member_discount = Number(offerRule.member_discount || 100);
      const add =
        ((real_member_total_price - paymentAmount) * member_discount) / 100;
      res.profit = Number((Number(profit) + add).toFixed(2));
    }
    return res;
  }

  /**
   * 安全减法，避免浮点精度问题
   */
  subDecimalSafe(a, b) {
    try {
      return (Number(a) * 1000 - Number(b) * 1000) / 1000;
    } catch (e) {
      return Number(a) - Number(b);
    }
  }

  /**
   * 通用：换号或转单降级处理
   *
   * @param {Object} params
   * @param {string} params.reason 触发降级原因（仅用于日志）
   * @param {Object} params.unlockOrCancelParams 转单时需要的参数
   * @param {Object} params.rebuildParams 换号后重新调用 oneClickBuyTicket 所需参数
   * @returns {Promise<Object>} { offerRule, transferParams } 或 oneClickBuyTicket 返回
   */
  canSwitchLogin() {
    if (!dualRun) return true;
    const next = this.currentParamsList[this.currentParamsInx + 1];
    let ok = false;
    try {
      ok = !!next && checkLoginAccess(this.order,this.offerRule).some(row =>
        row.id === next.id && row.session_id === next.session_id && row.mobile === next.mobile);
    } catch { /* transfer using the original platform account */ }
    audit(this.order,ok ? "ticket_switch" : "ticket_denied",{
      login_id:next?.id,attempt:this.currentParamsInx+2,reason:ok ? "retry" : "login_revoked"
    });
    return ok;
  }

  async fallbackWithChangePhoneOrTransfer({
    reason,
    unlockOrCancelParams,
    rebuildParams
  }) {
    const { currentParamsInx, currentParamsList } = this;
    // 降级-前缀：v3Mode 下 L1 白名单保留（降级触发可见），REMEDY 排除不污染根因
    this.logger.errorSave("降级-换号或转单-进入", {
      reason,
      currentParamsInx,
      total: currentParamsList.length
    });

    if (currentParamsInx === currentParamsList.length - 1) {
      const transferParams =
        await this.orderManage.transferOrder(unlockOrCancelParams);
      return { offerRule: this.offerRule, transferParams };
    } else {
      const nextLogin = currentParamsList[currentParamsInx + 1];
      let switchBlocked = false;
      try {
        const allowed = checkLoginAccess(this.order,this.offerRule);
        if (
          allowed &&
          (!nextLogin ||
            nextLogin.id == null ||
            !allowed.some(row => String(row.id) === String(nextLogin.id) && (!dualRun || row.session_id === nextLogin.session_id)))
        ) {
          switchBlocked = true;
        }
      } catch (error) {
        switchBlocked = true;
      }
      if (switchBlocked) {
        this.logger.errorSave("降级-换号被 loginPlatformMap 拦截，改走转单", {
          currentParamsInx,
          nextMobile: nextLogin?.mobile
        });
        const transferParams =
          await this.orderManage.transferOrder(unlockOrCancelParams);
        return { offerRule: this.offerRule, transferParams };
      }
      this.logger.errorSave("降级-换号-进入", {
        原因: "非最后一次账号",
        currentParamsInx
      });
      audit(this.order,"ticket_switch",{login_id:nextLogin.id,attempt:this.currentParamsInx+2});
      this.currentParamsInx++;
      return await this.oneClickBuyTicket(rebuildParams);
    }
  }

  /**
   * 构造测试模式下的购买参数（方便子类统一打印）
   * 子类可以在 hooks 中扩展额外字段
   */
  buildTestBuyParams(base) {
    const { order } = this;
    return {
      ...base,
      appFlag: this.appFlag,
      orderInfo: {
        order_number: order.order_number,
        plat_name: order.plat_name,
        supplier_end_price: order.supplier_end_price,
        ticket_num: order.ticket_num,
        card_id: base.card_id,
        quan_code: base.quan_code,
        paymentAmount: base.paymentAmount,
        profit: base.profit,
        rewards: order.rewards
      }
    };
  }

  /**
   * 通用测试模式处理：
   * - 打印/记录购买参数
   * - 调用子类的 cancelOrReleaseOrderForTest 释放资源
   * - 返回 { offerRule }
   */
  async handleTestMode(ctx) {
    const buyParams = this.buildTestBuyParams(ctx || {});
    console.log("========== 测试模式：购买参数 ==========");
    console.log(JSON.stringify(buyParams, null, 2));
    this.logger.infoSave("测试模式：购买参数", buyParams);

    if (typeof this.cancelOrReleaseOrderForTest === "function") {
      try {
        await this.cancelOrReleaseOrderForTest(ctx);
      } catch (error) {
        this.logger.errorSave("测试模式：取消订单/释放座位异常", {
          error: formatErrInfo(error)
        });
      }
    }

    return { offerRule: this.offerRule };
  }
}
