import { dualRun } from "@/common/core/dualPolicy";
import { audit } from "@/common/core/dualAudit";
// 平台适配器基类
// 提供统一的平台操作接口，子类实现平台特定的逻辑

import { getPlatformConfig } from "../platform/configs/platform-config.js";
import Logger from "../logger.js";
// 以下依赖用于对齐 platManage.js 出票方法的通用前置/后置行为
// （仅取票码拦截、转单推送与手续费、异常返回值语义），整改说明见
// doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md
import svApi from "@/api/sv-api";
import { formatErrInfo, sendWxPusherMessage } from "@/utils/utils";
import { TICKET_CODE_READY_EVENT } from "@/common/constant";
import { buildOnlyTicketCodeRecordPatch } from "../autoTicket/buyTicket/common/manualSeatChange.js";
import { resolvePlatformCredentials } from "./platformAccounts/credentialStore.js";

// 旧 trial() 的默认总耗时上限（秒）：解锁重试累计超过该时长即放弃，走转单兜底。
// 迁移后保持与旧实现一致，避免 mayi（60 次 × 1 秒）在接口慢时无限拖住出票流程。
const UNLOCK_RETRY_TIMEOUT_MS = 120 * 1000;

/**
 * 平台适配器基类
 * 所有平台适配器都应继承此类
 */
export default class BasePlatformAdapter {
  /**
   * 构造函数
   * @param {string} platName - 平台名称
   * @param {Object} apiInstance - 平台API实例
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(platName, apiInstance, logger, isTestOrder = false) {
    this.platName = platName;
    this.api = apiInstance;
    this.logger = logger || new Logger({ logType: 1 });
    this.isTestOrder = isTestOrder;
    this.config = getPlatformConfig(platName);
    this.platformAccountId = "";
    if (!this.config) {
      throw new Error(`未找到平台配置: ${platName}`);
    }
  }

  /**
   * 获取当前调用应使用的 logger：若调用方传入 options.logger 则使用调用方的，便于日志统一上传
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Logger}
   */
  _getLogger(options = {}) {
    return options?.logger ?? this.logger;
  }

  /**
   * T0-6：取当前账号（账号视图 Proxy 会覆盖本方法）的凭据字段；无账号上下文返回 fallback。
   */
  getPlatformCredential(key, fallback = "") {
    const accountId = this.platformAccountId;
    if (!accountId) return fallback;
    const creds = resolvePlatformCredentials(this.platName, accountId);
    if (!creds) return fallback;
    if (key === "supplierCode") return creds.token ?? fallback;
    return creds[key] ?? fallback;
  }

  /** 参数转换上下文（守兔 userUUID / 省 supplierCode 等），无账号上下文返回 null（走旧逻辑） */
  getParamContext() {
    const accountId = this.platformAccountId;
    if (!accountId) return null;
    const creds = resolvePlatformCredentials(this.platName, accountId);
    if (!creds) return null;
    return {
      platformAccount: String(accountId),
      token: creds.token || "",
      supplierCode: creds.token || "",
      subToken: creds.subToken || "",
      userUUID: creds.userUUID || "",
      phone: creds.phone || "",
      mobile: creds.mobile || ""
    };
  }

  /**
   * 获取待报价/出票订单列表
   * 子类必须实现此方法
   * @param {Object} params - 查询参数
   * @returns {Promise<Array>} 订单列表
   */
  async fetchOrderList(params = {}) {
    throw new Error(`平台 ${this.platName} 未实现 fetchOrderList 方法`);
  }

  /**
   * 提交报价
   * 子类必须实现此方法
   * @param {Object} params - 报价参数
   * @returns {Promise<Object>} 提交结果
   */
  async submitOffer(params) {
    throw new Error(`平台 ${this.platName} 未实现 submitOffer 方法`);
  }

  /**
   * 解锁座位
   * 提供默认实现，子类可覆盖
   * @param {Object} order - 订单信息
   * @param {number} [retryCount] - 剩余重试次数；未传入时取平台配置
   *   `features.unlockRetry.maxAttempts`（默认3），作为首次调用的起始值
   * @param {Object} [options] - 可选，{ logger?: Logger } 传入则使用调用方 logger，便于日志统一上传
   * @returns {Promise<Object>} 解锁结果
   */
  async unlockSeat(order, retryCount = null, options = {}) {
    if (!this.config.features.unlockBeforeTicket) {
      return { msg: "无需解锁" };
    }
    const maxAttempts = this.config.features.unlockRetry?.maxAttempts ?? 3;
    if (retryCount === null) {
      retryCount = maxAttempts;
    }
    const attempt = maxAttempts - retryCount + 1;
    const log = this._getLogger(options);
    try {
      const params = this.config.params.unlockParams(order, this.getParamContext());
      // 日志文案对齐旧 platManage.unlockSeat（便于灰度期逐条比对）
      log.infoSave("解锁座位入参", params);

      const apiMethod = this.api[this.config.api.unlockSeat];
      if (!apiMethod) {
        throw new Error(`API方法不存在: ${this.config.api.unlockSeat}`);
      }

      const res = await apiMethod.call(this.api, params);
      log.infoSave(`第${attempt}次解锁座位成功`, res);
      return res;
    } catch (error) {
      return this.handleUnlockError(error, order, retryCount, options);
    }
  }

  /**
   * 确认接单
   * 提供默认实现，子类可覆盖
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger } 传入则使用调用方 logger，便于日志统一上传
   * @returns {Promise<Object>} 接单结果
   */
  async confirmOrder(order, options = {}) {
    if (!this.config.features.needConfirmOrder) {
      return { msg: "无需确认接单" };
    }

    // 子类实现具体逻辑
    return this.doConfirmOrder(order, options);
  }

  /**
   * 执行确认接单（子类实现）
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object>} 接单结果
   */
  async doConfirmOrder(order, options = {}) {
    // 默认实现：无需确认接单
    return { msg: "无需确认接单" };
  }

  /**
   * 构造提交取票码的请求参数（受保护的扩展点，子类可覆盖）
   * 默认实现：直接用 platform-config 的 params.submitParams 同步构造参数。
   * 若某平台的参数构造本身是异步流程、且中途可能需要提前返回最终结果
   * （例如蚂蚁需要先生成/上传取票码图片，上传失败时要提前中止、不再调用
   * 提交取票码 API），子类可覆盖此方法：
   *   - 返回 { params } ：交给 submitTicketCode 继续调用平台 API
   *   - 返回 { result } ：表示已经是最终结果，submitTicketCode 直接原样返回，不再调 API
   * 整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<{params?: Object, result?: Object}>}
   */
  async _buildSubmitTicketParams(order, qrcode, options = {}) {
    const params = this.config.params.submitParams(
      order,
      qrcode,
      this.getParamContext()
    );
    return { params };
  }

  /**
   * 提交取票码
   * 提供默认实现，子类可覆盖
   * @param {Object} order - 订单信息
   * @param {string} qrcode - 取票码
   * @param {Object} [options] - 可选，{ logger?: Logger } 传入则使用调用方 logger
   * @returns {Promise<Object>} 提交结果
   */
  async submitTicketCode(order, qrcode, options = {}) {
    if (dualRun && !order?.onlyTicketCode) {
      const id = String(this.platformAccountId);
      if (!["9","10"].includes(id) || !["mayi","mangguo"].includes(this.platName) ||
          [order?.platform_account, order?.pull_account].some(v => v && String(v) !== id)) {
        throw new Error("取票码回传账号不符");
      }
      audit({...order,platform_account:id},"ticket_upload",{result:"start"});
    }
    const log = this._getLogger(options);
    const { flag } = options; // 2-异步上传（对齐 platManage.submitTicketCode 的 flag 入参）

    // 仅取票码模式（出票记录页「换座出票」触发）：票在影院渠道正常出，但不回传平台，
    // 取票码只落本机出票记录与日志，供人工取票（2026-10-23）。
    // 对齐 platManage.submitTicketCode 的通用前置：该判断必须放在最前面，
    // 后面各平台分支会先生成/上传取票码图片，白跑一遍；
    // 必须返回真值对象——saveTicketRecord 以 submitRes 真假判定出票成败。
    // 注意：调用方需传完整订单对象（旧逻辑同时看 orderInfo 与 this.order 双源，
    // 个别渠道传裁剪过的对象，只认单一来源会漏）。
    if (order?.onlyTicketCode) {
      const orderNumber = order?.order_number;
      const platName = order?.plat_name ?? this.platName;
      const lockseat = order?.lockseat || "";
      log?.infoSave?.("仅取票码模式：跳过提交取票码", {
        order_number: orderNumber,
        plat_name: platName,
        qrcode
      });
      // 先写回本地出票记录再派发事件：页面收到事件会立即 searchData，
      // 如果先派发、后写库，列表会停留在「重新出票中/失败」和旧座位（2026-10-23）。
      const recordPatch = buildOnlyTicketCodeRecordPatch({
        orderNumber,
        platName,
        qrcode,
        lockseat
      });
      if (recordPatch) {
        try {
          await svApi.updateTicketRecord(recordPatch);
        } catch (error) {
          log?.errorSave?.("仅取票码模式：写回出票记录失败", {
            order_number: orderNumber,
            plat_name: platName,
            error
          });
        }
      }
      // 取票码已经拿到，直接推给界面（同步/异步取码两条路径都会走到这里），
      // 不依赖列表轮询——影划算/票圣/麻花的记录字段与出票单号不一致，轮询容易落空
      if (qrcode) {
        window.dispatchEvent(
          new CustomEvent(TICKET_CODE_READY_EVENT, {
            detail: {
              order_number: orderNumber,
              plat_order_sn: order?.plat_order_sn || "",
              qrcode
            }
          })
        );
      }
      return {
        code: 0,
        msg: "仅取票码模式，未上传平台",
        onlyTicketCode: true
      };
    }

    // 参数构造（含取票码图片生成/上传）放在 try 之外，对齐旧 platManage.submitTicketCode：
    // 旧实现的 params 构造在 try 之前，构造期异常直接冒泡给调用方；只有平台接口调用本身
    // 的异常才走下面的统一 catch（返回 { error }，flag===2 时写回出票记录）。
    const { params, result } = await this._buildSubmitTicketParams(
      order,
      qrcode,
      options
    );
    if (result !== undefined) {
      return result;
    }

    try {
      log.infoSave("提交出票码参数", params);

      const apiMethod = this.api[this.config.api.submitTicket];
      if (!apiMethod) {
        throw new Error(`API方法不存在: ${this.config.api.submitTicket}`);
      }

      const res = await apiMethod.call(this.api, params);
      log.infoSave("提交出票码返回", res);
      return res;
    } catch (error) {
      // 对齐旧行为：异常返回真值对象 { error }（而非 undefined），
      // 且异步上传（flag===2）时需更新出票记录错误信息
      const err_info = formatErrInfo(error);
      log.errorSave("提交出票码异常", err_info);
      if (flag === 2) {
        svApi.updateTicketRecord({
          whereObj: {
            order_number: order?.order_number,
            plat_name: order?.plat_name ?? this.platName
          },
          updateObj: {
            err_msg: "系统延迟后提交出票码异常",
            err_info
          }
        });
      }
      return {
        error: err_info
      };
    }
  }

  /**
   * 转单
   * 提供默认实现，子类可覆盖；通用前置/后置对齐 platManage.orderTransferByPlat：
   * 仅取票码不转单、成功/异常均 wxPusher 推送、成功计算并返回转单手续费
   * @param {Object} order - 订单信息
   * @param {string} reason - 转单原因（对应旧入参 errMsg）
   * @param {Object} [options] - 可选，{ logger?: Logger, errInfo?: any }，errInfo 对应旧入参 errInfo
   * @returns {Promise<Object|undefined>} 成功返回 { transfer_fee }；失败/仅取票码返回 undefined
   */
  async transferOrder(order, reason = "价格过低无法出票", options = {}) {
    const log = this._getLogger(options);
    const { errInfo } = options;
    const platName = order?.plat_name ?? this.platName;

    // 仅取票码模式：不向平台发起转单/取消，平台侧订单任其自然超时（本来就不回传）。
    // 返回 undefined 与现有失败分支一致，避免上层把返回值误当成出票结果。
    if (order?.onlyTicketCode) {
      return;
    }

    try {
      const params = this.config.params.transferParams(
        order,
        reason,
        this.getParamContext()
      );
      log.warn("转单参数", params);

      const apiMethod = this.api[this.config.api.transferOrder];
      if (!apiMethod) {
        throw new Error(`API方法不存在: ${this.config.api.transferOrder}`);
      }

      const res = await apiMethod.call(this.api, params);
      log.infoSave("降级-转单-成功", { res });
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "自动转单处于开启状态,已转单无需处理",
        failReason: `${reason}——${errInfo}`
      });

      // 转单手续费（对齐旧逻辑：费率公式全平台通用；洋葱/蚂蚁用 tpp_price 作为取值来源）
      let { supplier_end_price, tpp_price, ticket_num } = order;
      if (["yangcong", "mayi"].includes(platName) && tpp_price) {
        supplier_end_price = tpp_price;
      }
      const transfer_fee = (
        (Number(supplier_end_price) * 100 * Number(ticket_num) * 3) /
        10000
      ).toFixed(2);
      log.warn("转单手续费", transfer_fee);
      return { transfer_fee };
    } catch (error) {
      log.infoSave("转单原因", {
        errMsg: reason,
        errInfo
      });
      log.errorSave("降级-转单-异常", formatErrInfo(error));
      sendWxPusherMessage({
        orderInfo: order,
        transferTip: "自动转单开启，转单失败，需手动出票或者转单",
        failReason: `${reason}——${errInfo}`
      });
    }
  }

  /**
   * 统一处理解锁错误
   * 逐字对齐 platManage.unlockSeat 内层 catch（4 类分类直返）+ unlockSeatByPlat 的
   * trial() 重试（尝试次数、间隔、120 秒总耗时上限），整改说明见
   * doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md
   * @param {Error} error - 错误对象
   * @param {Object} order - 订单信息
   * @param {number} retryCount - 剩余重试次数
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<Object|undefined>} 处理结果；重试耗尽返回 undefined 走转单
   */
  async handleUnlockError(error, order, retryCount, options = {}) {
    const log = this._getLogger(options);
    const maxAttempts = this.config.features.unlockRetry?.maxAttempts ?? 3;
    const attempt = Math.max(1, maxAttempts - retryCount + 1);
    const msg = error?.msg;

    // 以下4类分类直返，逐字对齐 platManage.unlockSeat 内层 catch（344-370行）——
    // 这是旧实现真实存在的生产行为：芒果偶尔报"已经解锁"、守兔报"暂无锁座记录"、
    // 哈哈报"当前订单座位没有被锁"等，直返真值对象让出票流程继续，不重试不转单。
    // 判定来源也与旧实现保持一致：前两类用 msg||message，后两类只认 msg。
    if (msg?.includes("暂无锁座记录")) {
      return { msg: "无需解锁" };
    }
    if ((msg || error?.message || "").includes("已经解锁")) {
      log.infoSave(`第${attempt}次解锁座位发现已解锁`, { error });
      return { msg: "已解锁" };
    }
    if (
      (msg || error?.message || "").includes("该座位未锁座成功，故无法解锁")
    ) {
      log.infoSave(`第${attempt}次解锁座位发现座位无需解锁`, { error });
      return { msg: "无需解锁" };
    }
    if (msg === "当前订单座位没有被锁") {
      log.infoSave(`第${attempt}次解锁座位发现座位没有被锁`, { error });
      return { msg: "座位没有被锁" };
    }

    log.errorSave(`第${attempt}次解锁座位失败`, { error });

    // 对齐旧 trial()：首次失败后立即重试（不等待），之后每次失败间隔 delayTime 秒；
    // 总耗时超过 120 秒直接放弃（旧 trial 的 timeout 默认值），避免 mayi（60次×1秒）
    // 在接口慢时无限拖住出票流程。
    const retryState = options.__unlockRetryState || {
      startedAt: Date.now(),
      firstRetry: true
    };
    if (
      retryCount <= 0 ||
      Date.now() - retryState.startedAt >= UNLOCK_RETRY_TIMEOUT_MS
    ) {
      console.error("重试超时");
      return undefined;
    }
    if (retryState.firstRetry) {
      log.infoSave("解锁座位失败准备试错", { error });
    } else {
      const delayTime = this.config.features.unlockRetry?.delayTime ?? 3;
      log.warn(`解锁失败，剩余重试次数: ${retryCount}`, { error });
      await new Promise(resolve => setTimeout(resolve, delayTime * 1000));
    }
    return this.unlockSeat(order, retryCount - 1, {
      ...options,
      __unlockRetryState: { ...retryState, firstRetry: false }
    });
  }

  /**
   * 刷新订单座位信息（受保护的扩展点，子类可覆盖）
   * 默认实现：直接返回 order.lockseat（无操作），对应 platManage.js 的
   * refreshOrderSeat() 方法里 "plat_name !== haha 时直接返回 lockseat，不做任何事"
   * 的通用行为。仅 haha 需要真正刷新（见 HahaAdapter 覆盖版本），其余平台保持空操作。
   * 调用场景：BaseBuyTicket.js 的重新出票/测试单路径（lockseat 为空时，不经过
   * confirmOrder 单独调用此方法补齐座位信息）。
   * 整改说明见 doc/changes/2026-12-01-出票流程接入平台适配器整改说明设计文档.md
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<string>} 刷新后的 lockseat（可能为空串）
   */
  async refreshOrderSeat(order, options = {}) {
    return order?.lockseat || "";
  }

  /**
   * 申请换座
   * 默认实现：对齐 platManage.applyChangeSeat 对"平台 API 无 applySeatChange 方法"的
   * 平台的行为——旧实现里该调用抛出的 TypeError 被方法自身 catch 捕获，记降级日志、
   * 推送微信提醒并返回 false，出票流程继续走"取消/释放座位 + 转单"。这里用默认实现
   * 复刻同一结果，避免方法缺失导致 TypeError 冒泡到 oneClickBuyTicket 外层 catch
   * （那会变成不转单、订单悬挂）。真正实现申请换座的平台（lieren / sheng）由子类覆盖。
   * @param {Object} order - 订单信息
   * @param {Object} [options] - 可选，{ logger?: Logger }
   * @returns {Promise<boolean>} 固定 false（未申请成功）
   */
  async applyChangeSeat(order, options = {}) {
    const log = this._getLogger(options);
    if (order?.onlyTicketCode) {
      log?.info?.("仅取票码模式：跳过申请换座");
      return false;
    }
    const error = new Error(
      `平台 ${order?.plat_name ?? this.platName} 未实现申请换座`
    );
    log.errorSave("降级-申请换座-异常", { error });
    sendWxPusherMessage({
      orderInfo: order,
      transferTip: "订单申请换座异常，请关注该订单，如有问题及时手动介入处理",
      failReason: "申请换座异常：" + formatErrInfo(error)
    });
    return false;
  }

  /**
   * 转换订单格式
   * 使用配置中的转换函数
   * @param {Object} order - 原始订单
   * @returns {Object} 转换后的订单
   */
  transformOrder(order) {
    if (this.config.transformOrder) {
      return this.config.transformOrder(order);
    }
    return {
      ...order,
      plat_name: this.platName
    };
  }
}
