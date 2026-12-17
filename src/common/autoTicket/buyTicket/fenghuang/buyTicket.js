import { audit } from "@/common/core/dualAudit";
import { dualRun } from "@/common/core/dualPolicy";
/**
 * 凤凰出票主流程模块
 *
 * 职责：
 * - 继承 BaseBuyTicket 基类，实现凤凰系列出票逻辑
 * - 出票流程编排：登录信息获取、报价规则获取、影院/场次/座位解析、卡券使用、锁座、购买、取票码上传
 *
 * 所属流程：出票流程
 *
 * 依赖模块：
 * - BaseBuyTicket: 出票基类，提供模板方法
 * - CinemaManage: 影院管理模块
 * - SeatManage: 座位管理模块
 * - OrderManage: 订单管理模块
 * - CardQuanManage: 卡券管理模块
 * - PlatManage: 平台管理模块
 *
 * @module fenghuang/buyTicket
 */
import { verifyTicketSettlement } from "@/common/core/memberPriceService";
import {
  formatErrInfo,
  sendWxPusherMessage,
  subDecimal,
  mockDelay
} from "@/utils/utils";
import svApi from "@/api/sv-api";
// 引入获取payToken方法（window.getPayToken）
import "@/utils/fenghuang-payToken";

// 统一日志类
import Logger from "@/common/logger";
// 机器登录用户信息
import { platTokens } from "@/store/platTokens";
const {
  userInfo: { user_id }
} = platTokens();
import BaseBuyTicket from "@/common/core/BaseBuyTicket.js";
import SeatManage from "./seatManage";
import OrderManage from "./orderManage";
import CinemaManage from "./cinemaManage";
import CardQuanManage from "./cardQuanManage";
import PlatManage from "../platManage";
import { syncCardAfterPayment } from "@/common/autoTicket/buyTicket/common/cardBalanceSync";
import { dictTable } from "@/store/dictTable";
const dictStore = dictTable();

/**
 * 凤凰出票类
 * 继承 BaseBuyTicket，实现凤凰系列出票逻辑
 */
class FenghuangBuyTicket extends BaseBuyTicket {
  /**
   * 构造函数
   * @param {Object} order - 订单信息
   * @param {Logger} logger - 日志实例
   * @param {boolean} isTestOrder - 是否为测试订单模式
   */
  constructor(order, logger, isTestOrder) {
    super(order, logger, isTestOrder);
    this.usableCardList = []; // 可用会员卡列表
    this.currentMemberPwd = ""; // 当前会员密码（凤凰特有）
  }

  /**
   * 初始化依赖模块
   * 在 BaseBuyTicket 构造函数中会自动调用此方法
   * 注意：cinemaManage 和 cardQuanManage 需要延迟初始化（首次调用 oneClickBuyTicket 时），
   * 因为它们需要 offerRule 和 currentParamsList，这些在 getOrderOfferRule() 之后才可用
   */
  initModules() {
    this.platManage = new PlatManage(this.order, this.logger, this.isTestOrder);
    this.seatManage = new SeatManage(this.order, this.logger);
    this.orderManage = new OrderManage(
      this.order,
      this.logger,
      this.platManage,
      this.isTestOrder,
      this.platformAdapter
    );
    // cinemaManage 和 cardQuanManage 延迟初始化
  }

  /**
   * 获取影院登录信息并设置当前token
   * 从 getCinemaLoginInfoList() 获取该影院的登录信息列表
   * 设置 this.currentParamsList 和 this.currentParamsInx = 0
   */
  getCinemaLoginInfo() {
    this.currentParamsList = this.getLoginInfoList().filter(
      item =>
        item.app_name === this.appFlag &&
        item.mobile &&
        item.session_id &&
        (dualRun || item.member_pwd)
    );
    this.logger.infoSave("获取该影院登录信息返回", {
      currentParamsList: this.currentParamsList
    });
    this.currentParamsInx = 0;
    if (this.currentParamsList.length > 0) {
      this.currentSessionId =
        this.currentParamsList[this.currentParamsInx].session_id;
      this.currentPhone = this.currentParamsList[this.currentParamsInx].mobile;
      this.currentMemberPwd =
        this.currentParamsList[this.currentParamsInx].member_pwd;
    } else {
      this.currentSessionId = "";
      this.currentPhone = "";
      this.currentMemberPwd = "";
    }
  }

  // getOrderOfferRule 和 checkOfferRuleRes 已提取到基类 BaseBuyTicket

  /**
   * 一键买票核心流程
   * @param {Object} item - 参数对象（兼容旧格式 changePhoneBuyParams）
   * @param {Object} item.otherParams - 其他参数（新格式）
   * @param {Object} item.otherParams.offerRule - 报价规则（新格式）
   * @returns {Promise<Object|undefined>} 出票结果或undefined
   */
  async oneClickBuyTicket(item) {
    const { appFlag } = this;
    // 兼容旧格式：如果传入的是 changePhoneBuyParams 格式，则直接使用
    // 新格式：item 包含 otherParams.offerRule
    let changePhoneBuyParams = item;
    if (item.otherParams?.offerRule) {
      // 新格式：从 otherParams 中提取 offerRule 并合并到主对象
      changePhoneBuyParams = { ...item };
      // offerRule 已经在基类的 singleTicket 中设置到 this.offerRule
    }

    let buyTicketInfo = JSON.parse(JSON.stringify(changePhoneBuyParams)); // 换号购买参数
    if (buyTicketInfo && this.currentParamsInx) {
      this.logger.infoSave("换号出票携带参数信息", buyTicketInfo);
    }
    let {
      order_number,
      lockseat,
      ticket_num,
      supplier_end_price,
      rewards,
      plat_name
    } = this.order;
    // 如果待出票订单里没有就去报价记录里拿
    if (!rewards || Number(rewards) == 0) {
      rewards = this.offerRule?.rewards || 0;
    }

    // 延迟初始化 cardQuanManage 和 cinemaManage（首次调用时）
    if (!this.cardQuanManage) {
      this.cardQuanManage = new CardQuanManage(this.order, this.logger);
    }

    try {
      if (this.currentParamsInx === 0) {
        // 影院信息模块（获取购票前相关信息）
        if (!this.cinemaManage) {
          this.cinemaManage = new CinemaManage(
            this.order,
            this.logger,
            this.offerRule,
            this.currentParamsList
          );
        }

        // 1、获取购票前的影院信息
        buyTicketInfo = await this.cinemaManage.getBuyPrevCinemaInfo({
          cardQuanManage: this.cardQuanManage
        });
        if (!buyTicketInfo) {
          this.logger.infoSave("获取购票前的影院信息失败");
          return await this.orderManage.transferOrder();
        }
        this.logger.infoSave("获取购票前的影院信息返回", buyTicketInfo);
        this.logger.info("targetShow===>", buyTicketInfo.targetShow);
        // 由于登录信息顺序会被cinemaManage.js调整，故需要重新赋值
        this.currentParamsList = buyTicketInfo.currentParamsList;
        const phone = this.currentParamsList[0]?.mobile;
        audit(this.order,"ticket_rank",{login_id:this.currentParamsList[0]?.id,
          login_ids:this.currentParamsList.map(r=>r.id).join(","),
          rank:String(this.offerRule?.offer_type)==="1" ? "coupon" : "card_or_auto"});
        this.logger.infoSave(`首次出票手机号-${phone}`);
        // 库里维护的可用会员卡列表
        this.usableCardList = buyTicketInfo.usableCardList;
        // 2、获取购票座位信息
        const targetSeatRes =
          await this.seatManage.getTargetSeat(buyTicketInfo);
        if (!targetSeatRes) {
          // 座位列表为空，直接转单
          return await this.orderManage.transferOrder();
        }
        if (targetSeatRes.errorCode === "TARGET_SEAT_FAILED") {
          // 获取目标座位失败，猎人订单走申请换座
          if (
            !this.order.isFromChangeSeat &&
            !this._hasAppliedChangeSeat &&
            dictStore.dictInfo.supportChangeSeatPlatList.includes(plat_name)
          ) {
            this._hasAppliedChangeSeat = true;
            this.logger.infoSave("获取目标座位失败，订单走申请换座逻辑");
            const isApplyChangeSeat = await this.platformAdapter.applyChangeSeat(
              this.order,
              { logger: this.logger }
            );
            if (isApplyChangeSeat === true) {
              return {
                transferParams: { transfer_fee: 0 },
                offerRule: this.offerRule,
                isApplyChangeSeat
              };
            }
          }
          return await this.orderManage.transferOrder();
        }
        buyTicketInfo.targetSeatCodes = targetSeatRes.seatCodes;
        buyTicketInfo.areaInfoList = targetSeatRes.areaInfoList;
      } else {
        // 换号出票操作（取消上个号的订单）
        // 取消订单释放座位参数
        let unlockSeatInfo = {
          cinemaLinkId: buyTicketInfo.cinemaLinkId,
          lockOrderId: buyTicketInfo.lockOrderId,
          order_num: buyTicketInfo.order_num,
          session_id:
            this.currentParamsList[this.currentParamsInx - 1]?.session_id
        };
        let isCancel;
        if (buyTicketInfo.order_num) {
          isCancel = await this.orderManage.cancelOrder(unlockSeatInfo);
        } else {
          isCancel = await this.orderManage.releaseSeat(unlockSeatInfo);
        }
        if (!isCancel) {
          this.logger.infoSave(
            "上个号取消订单释放座位失败，发送消息通知并直接走转单"
          );
          return await this.orderManage.transferOrder();
        }
        // 取消订单释放座位成功后请求对应值，以免下次换号时携带过去
        buyTicketInfo.order_num = "";
        buyTicketInfo.lockOrderId = "";
        const phone = this.currentParamsList[this.currentParamsInx]?.mobile;
        this.logger.infoSave(
          `第${this.currentParamsInx}次换号出票手机号-${phone}`,
          {
            currentParamsInx: this.currentParamsInx,
            currentParamsList: this.currentParamsList
          }
        );
        // 换号时恢复原先券类型
        if (this.offerRule?.old_quan_value) {
          this.offerRule.quan_value = this.offerRule.old_quan_value;
        }
        // 换号时等待1秒，避免被风控检测到一个ip快速换号
        await mockDelay(1);
      }
      this.currentSessionId =
        this.currentParamsList[this.currentParamsInx]?.session_id || "";
      this.currentPhone =
        this.currentParamsList[this.currentParamsInx]?.mobile || "";
      this.currentMemberPwd =
        this.currentParamsList[this.currentParamsInx]?.member_pwd || "";
      // 记录当前使用的手机号，出票失败消息会带上（最后失败的手机号）
      if (this.order) {
        this.order.last_fail_phone = this.currentPhone || "";
      }
      const {
        cinemaLinkId,
        scheduleId,
        scheduleKey,
        targetShow,
        targetSeatCodes,
        areaInfoList
      } = buyTicketInfo;
      this.logger.infoSave("座位价格相关信息", {
        areaInfoList
      });
      // 3、锁定座位
      let lockSeatParams = {
        cinemaLinkId,
        scheduleId,
        scheduleKey,
        seatCodes: targetSeatCodes.map(item => item.seatCode),
        lockseat,
        plat_name,
        order_number,
        session_id: this.currentSessionId
      };
      const lockRes = await this.seatManage.lockseatByApp(lockSeatParams);
      if (!lockRes) {
        const { err_info: errInfo } = this.logger.getLastErrMsgAndInfo();
        if (
          !this.order.isFromChangeSeat &&
          !this._hasAppliedChangeSeat &&
          dictStore.dictInfo.supportChangeSeatPlatList.includes(plat_name) &&
          ["座位已被锁定", "座位无效或已被锁定"].some(item =>
            errInfo.includes(item)
          )
        ) {
          // 走申请座位逻辑
          this._hasAppliedChangeSeat = true;
          const isApplyChangeSeat = await this.platformAdapter.applyChangeSeat(
            this.order,
            { logger: this.logger }
          );
          if (isApplyChangeSeat === true) {
            return {
              transferParams: {
                transfer_fee: 0
              },
              offerRule: this.offerRule,
              isApplyChangeSeat
            };
          }
        }
        return await this.orderManage.transferOrder();
      }
      buyTicketInfo.lockOrderId = lockRes.lockOrderId;
      const { lockOrderId } = buyTicketInfo;
      // 4、使用优惠券或者会员卡（仅判断是否有可用卡及券）
      // 座位支付总价格
      let seatPayTotalPrice = await this.cardQuanManage.getSeatPrice({
        cinemaLinkId,
        scheduleId,
        scheduleKey,
        seats: JSON.stringify(
          targetSeatCodes.map(item => ({
            areaId: item.areaId,
            seatCode: item.seatCode
          }))
        ),
        fenghuangToken: this.currentSessionId
      });
      seatPayTotalPrice = seatPayTotalPrice / 100;
      const cardQuanRes = await this.cardQuanManage.useQuanOrCard({
        buyTicketInfo,
        offerRule: this.offerRule,
        seatPayTotalPrice,
        rewards,
        session_id: this.currentSessionId,
        currentPhone: this.currentPhone,
        usableCardList: this.usableCardList
      });
      this.logger.infoSave("用卡用券返回", cardQuanRes);
      let {
        canUseCardList = [], // 可用会员卡列表
        useQuan = [],
        profit = 0,
        quanStock
      } = cardQuanRes || {};
      // 由于offerRule可能被useQuanOrCard调整，后续使用地方需注意
      let { offerRule } = this;
      const { offer_type } = offerRule;
      if (!canUseCardList?.length && !useQuan?.length) {
        let errMsg = this.logger.getLastErrMsg();
        let str = offer_type === "1" ? "无可用优惠券" : "无可用会员卡";
        if (errMsg) {
          str = str + "-" + errMsg;
        }
        this.logger.errorSave(str, {
          supplier_end_price,
          ticket_num
        });
        // 转单或换号处理
        const transparams = {
          cinemaLinkId,
          lockOrderId,
          session_id: this.currentSessionId
        };
        return await this.transferOrChangePhone(transparams, buyTicketInfo);
      }
      // 5、计算价格
      let quan_code = useQuan.map(item => item.couponCode);
      const calcRes = await this.orderManage.priceCalculation({
        ...buyTicketInfo,
        promotions: useQuan.map(item => ({
          promotionType: "COUPON",
          promoCode: item.couponCode,
          productType: "TICKET"
        })),
        session_id: this.currentSessionId
      });
      if (!calcRes) {
        this.logger.info("计算价格异常，走转单或换号处理");
        // 转单或换号处理
        const transparams = {
          cinemaLinkId,
          lockOrderId,
          session_id: this.currentSessionId
        };
        return await this.transferOrChangePhone(transparams, buyTicketInfo);
      }
      // 实际支付价格
      let paymentAmount = calcRes?.settlement?.totalDiscountedPrice;
      verifyTicketSettlement(this, () => ({
        appType: "fenghuang_applet",
        cinemaId: cinemaLinkId, scheduleId,
        sessionId: this.currentSessionId,
        areas: targetSeatCodes?.map(s => s.areaId),
        response: calcRes.settlement, divisor: 100, total: Number(paymentAmount) / 100,
        eligible: !!canUseCardList?.length
      }));
      // 原价
      let totalOriginalPrice = calcRes?.settlement?.totalOriginalPrice;
      // 券码不存在标识（不在可用券50个内，但是个人中心有）
      let quanEmptyFlag = calcRes?.quanEmptyFlag;
      this.logger.infoSave("实际支付价格", { paymentAmount });
      // 校验卡余额是否足够
      let quan_fee = offerRule.quan_fee || 0;
      quan_fee = Number(quan_fee);
      let quan_fee_total = (quan_fee * 1000 * ticket_num * 100) / 1000;
      // 6、校验是否可以创建订单
      // 用券时总价为0
      if (offer_type === "1") {
        if (offerRule.quan_fee > 0) {
          this.logger.infoSave("券补钱总价计算相关信息", {
            quan_fee: offerRule.quan_fee,
            paymentAmount,
            ticket_num
          });
        }
        if (quanEmptyFlag) {
          paymentAmount = quan_fee_total;
        }
        // yaolai绑券逻辑不一样，暂不处理
        if (offerRule.is_store == "1" && quanStock - ticket_num < 10) {
          this.logger.infoSave("本次出票后券小于10，开始异步绑定券");
          this.cardQuanManage.getNewQuan({
            cinemaLinkId,
            quan_value: offerRule.quan_value,
            quan_flag: offerRule.quan_flag,
            quan_desc: offerRule.quan_desc,
            black_quans: offerRule.black_quans,
            quanNum: 10 - (quanStock - Number(ticket_num)),
            session_id: this.currentSessionId,
            asyncFlag: 1
          });
        }
      }
      // 支付前校验用券价格
      if (
        offer_type === "1" &&
        useQuan?.length &&
        paymentAmount > quan_fee_total
      ) {
        this.logger.errorSave("用完券发现支付金额大于券手续费*票数，走转单", {
          paymentAmount,
          quan_fee_total,
          quan_fee,
          ticket_num
        });
        // 转单或换号处理
        const transparams = {
          cinemaLinkId,
          lockOrderId,
          session_id: this.currentSessionId
        };
        return await this.transferOrChangePhone(transparams, buyTicketInfo);
      }
      // 支付前校验用卡价格
      let real_member_price = offerRule?.real_member_price || 0;
      real_member_price = (real_member_price * 1000) / 10;
      if (offerRule.offer_type !== "1" && canUseCardList?.length) {
        real_member_price = (real_member_price * 10000 * ticket_num) / 10000;
        if (paymentAmount > real_member_price) {
          if (subDecimal(paymentAmount, real_member_price) < profit) {
            this.logger.infoSave(
              "用完卡发现支付金额大于会员价*票数，利润需减去差值",
              {
                paymentAmount,
                real_member_price,
                profit
              }
            );
            profit = subDecimal(
              profit,
              subDecimal(paymentAmount, real_member_price)
            );
          } else {
            this.logger.errorSave("用完卡发现无利润，走转单", {
              paymentAmount,
              real_member_price,
              ticket_num
            });
            // 转单或换号处理
            const transparams = {
              cinemaLinkId,
              lockOrderId,
              session_id: this.currentSessionId
            };
            return await this.transferOrChangePhone(transparams, buyTicketInfo);
          }
        } else if (paymentAmount < real_member_price) {
          let member_discount = offerRule?.member_discount || 100;
          profit =
            Number(profit) +
            ((real_member_price * 1000 - paymentAmount * 1000) *
              member_discount) /
              (1000 * 100) /
              100;
          profit = Number(profit).toFixed(2);
        }
      }
      // 7、创建订单
      let card_id, cardNum;
      let payments = [];
      let paymentsList = calcRes?.settlement?.payments;
      // 可能为空没有优惠
      let promotions = calcRes?.settlement?.promotions || [];
      let isUseCard = false;
      if (offer_type === "1" && useQuan?.length) {
        // 可能需要，也可能需要每一项都做此处理
        if (promotions?.length) {
          // promotions[0].productType = "TICKET";
          promotions = promotions.map(item => {
            return {
              ...item,
              productType: "TICKET"
            };
          });
        }
        if (quanEmptyFlag) {
          promotions = useQuan.map(item => ({
            discountedAmount:
              (totalOriginalPrice - quan_fee_total) / ticket_num,
            promotionType: "COUPON",
            promoCode: item.couponCode,
            productType: "TICKET"
          }));
        }
        isUseCard = true;
      }
      if ((offer_type === "2" && canUseCardList?.length) || isUseCard) {
        const canUseCardNoList = canUseCardList.map(item => item.cardNo);
        let payInfo;
        // 纯用卡场景从这里获取支付信息
        if (!isUseCard && promotions?.length) {
          // 取优惠金额一样的优惠信息
          let promotionInfo = promotions?.find(
            item =>
              item.discountedAmount === calcRes.settlement.totalDiscountedAmount
          );
          let promotionCardNo;
          if (promotionInfo) {
            if (promotionInfo.promotionType == "MEMBER_CARD") {
              promotionCardNo = promotionInfo.promoCode;
            } else {
              promotionCardNo = promotionInfo.cardNo;
            }
            // 从支付信息中取相关信息
            if (promotionCardNo) {
              payInfo = paymentsList?.find(
                item => item.cardNo === promotionCardNo
              );
              const cardBalance =
                canUseCardList?.find(itemA => itemA.cardNo == promotionCardNo)
                  ?.cardAmount || 0;
              this.logger.infoSave("从优惠信息中取支付信息", {
                promotionInfo,
                payInfo
              });
              // 判断卡余额
              if (cardBalance * 100 < paymentAmount) {
                this.logger.errorSave("卡余额不足走转单或者换号", {
                  cardBalance,
                  paymentAmount
                });
                // 转单或换号处理
                const transparams = {
                  cinemaLinkId,
                  lockOrderId,
                  session_id: this.currentSessionId
                };
                return await this.transferOrChangePhone(
                  transparams,
                  buyTicketInfo
                );
              }
            }
          }
        }

        if (!payInfo) {
          this.logger.infoSave("从支付列表中取支付信息", {
            paymentsList,
            promotions
          });
          const sortPaymentsList = paymentsList
            .filter(item => item.paymentType === "MEMBER_CARD")
            .sort((a, b) => b.balance - a.balance);
          payInfo = sortPaymentsList.find(item =>
            canUseCardNoList.includes(item.cardNo)
          );
        }
        if (!payInfo && canUseCardList?.length) {
          this.logger.infoSave("从可用卡列表中取支付信息", {
            canUseCardList
          });
          payInfo = {
            cardNo: canUseCardList?.[0]?.cardNo,
            paymentType: "MEMBER_CARD"
          };
        }
        if (payInfo) {
          if (dualRun && !this.currentMemberPwd) throw new Error("loginPlatformMap 缺少必要的会员密码");
          payInfo.promotionType = "MEMBER_CARD";
          card_id = payInfo?.cardNo;
          cardNum = payInfo?.cardNo;
          payments.push({
            paymentType: payInfo?.paymentType,
            payCode: payInfo?.cardNo,
            payToken: window.getPayToken(this.currentMemberPwd),
            payAmount: paymentAmount
          });
        } else {
          this.logger.errorSave("无可用卡", {
            canUseCardList
          });
          // 转单或换号处理
          const transparams = {
            cinemaLinkId,
            lockOrderId,
            session_id: this.currentSessionId
          };
          return await this.transferOrChangePhone(transparams, buyTicketInfo);
        }
      }

      // 测试模式下不创建订单（因为创建订单时已经支付），打印创建订单参数并释放座位
      if (this.isTestOrder) {
        const createOrderParams = {
          cinemaLinkId,
          cardNum,
          lockOrderId,
          scheduleKey,
          scheduleId,
          seats: JSON.stringify(
            targetSeatCodes.map(item => ({
              areaId: item.areaId,
              seatCode: item.seatCode
            }))
          ),
          totalOriginalPrice: totalOriginalPrice,
          totalPayAmount: paymentAmount,
          promotions: JSON.stringify(promotions),
          payments: JSON.stringify(payments),
          phoneNumber: this.currentPhone,
          session_id: this.currentSessionId
        };
        console.log("========== 测试模式：创建订单参数 ==========");
        console.log(JSON.stringify(createOrderParams, null, 2));
        this.logger.infoSave("测试模式：创建订单参数", createOrderParams);

        // 只释放座位，不创建订单（因为创建订单时已经支付）
        try {
          const releaseParams = {
            cinemaLinkId,
            lockOrderId,
            session_id: this.currentSessionId
          };
          this.logger.infoSave("测试模式：开始释放座位", releaseParams);
          const releaseRes = await this.orderManage.releaseSeat(releaseParams);
          this.logger.infoSave("测试模式：释放座位返回", {
            res: releaseRes,
            params: releaseParams
          });
          console.log("测试模式：释放座位成功", releaseRes);
        } catch (error) {
          this.logger.errorSave("测试模式：释放座位异常", {
            error: formatErrInfo(error)
          });
          console.error("测试模式：释放座位失败", error);
        }
        return { offerRule };
      }

      const createOrderRes = await this.orderManage.createOrder({
        cinemaLinkId,
        cardNum,
        lockOrderId,
        cinemaLinkId,
        scheduleKey,
        scheduleId,
        lockOrderId,
        seats: JSON.stringify(
          targetSeatCodes.map(item => ({
            areaId: item.areaId,
            seatCode: item.seatCode
          }))
        ),
        totalOriginalPrice: totalOriginalPrice,
        totalPayAmount: paymentAmount,
        promotions: JSON.stringify(promotions),
        payments: JSON.stringify(payments),
        phoneNumber: this.currentPhone,
        session_id: this.currentSessionId
      });
      let order_num = createOrderRes?.orderId;
      if (!order_num) {
        // 从订单列表获取到目标订单
        await mockDelay(3);
        const orderInfo = await this.orderManage.getOrderInfoByOrderList({
          session_id: this.currentSessionId
        });
        order_num = orderInfo?.orderId;
      }
      if (!order_num) {
        if (createOrderRes?.isTimeout) {
          this.logger.infoSave("支付订单超时当成功处理");
        } else {
          this.logger.info("创建订单失败，单个订单直接出票结束走转单");
          // 转单或换号处理
          const transparams = {
            cinemaLinkId,
            lockOrderId,
            session_id: this.currentSessionId
          };
          const transferParams =
            await this.orderManage.transferOrder(transparams);
          return { offerRule, transferParams };
        }
      }
      this.logger.infoSave("创建订单支付成功", {
        order_num,
        profit,
        card_id,
        offerRule
      });
      buyTicketInfo.order_num = order_num;

      // V3 L0：支付前卡余额（提升到外层声明，供 return 采集 use_path/card_balance）
      let cardBalance = null;
      if (card_id) {
        // 更新卡使用量
        this.trackTicketUpdate(updateCardDayUse({
          order: this.order,
          app_name: appFlag,
          card_id,
          plat_name,
          order_number,
          add_count: ticket_num
        }));
        // 同步出票后的卡余额
        cardBalance =
          canUseCardList?.find(item => item.cardNo == card_id)?.cardAmount || 0; // 元
        this.logger.infoSave("支付卡信息", {
          cardId: card_id,
          cardNo: card_id,
          cardBalance,
          paymentAmount: paymentAmount / 100
        });
        this.trackTicketUpdate(syncCardAfterPayment({
          appFlag: this.appFlag,
          cardId: card_id,
          cardBalance,
          paymentAmount: paymentAmount / 100,
          logger: this.logger
        }).catch(e =>
          this.logger.warn?.("出票后同步凤凰卡余额异常(不影响主流程)", e)
        ));
      }
      if (offerRule.offer_type === "1" && useQuan?.length) {
        this.logger.infoSave("凤凰 出票成功，准备更新券库存", {
          ticket_num,
          quan_stock: quanStock - ticket_num,
          quan_flag: offerRule.quan_flag,
          quan_value: offerRule.quan_value,
          app_name: appFlag,
          phone: this.currentPhone
        });
        // 更新券库存
        this.trackTicketUpdate(this.cardQuanManage.updateQuanStock({
          quan_stock: quanStock - ticket_num,
          quan_flag: offerRule.quan_flag,
          quan_desc: offerRule.quan_desc,
          quan_value: offerRule.quan_value,
          app_name: appFlag,
          phone: this.currentPhone
        }));
      }
      // 最后处理：获取支付结果上传取票码
      const lastRes = await this.orderManage.getQrcodeUploadByPlat({
        order_num,
        session_id: this.currentSessionId,
        profit
      });
      if (lastRes?.qrcode && lastRes?.submitRes) {
        this.logger.infoSave("订单最后处理成功:获取取票码并上传");
      }
      console.log("一键买票完成");
      if (profit) {
        profit = Number(profit).toFixed(2);
      }
      // V3 L0：用券用卡快照采集（挂 ticketRes，BaseTicketQueue.saveTicketRecord 收口入库）
      // 实付原始为分，采集入库统一为元（与 jinyi 等系列口径一致，DDL payment_amount 为 DECIMAL(10,2) 元）
      const paymentAmountYuan =
        paymentAmount == null ? null : paymentAmount / 100;
      const couponsSnapshot = (useQuan || []).slice(0, 10).map(item => ({
        couponType: item.couponType,
        couponCode: item.couponCode,
        couponName: item.couponName
      }));
      const usePath = this.buildTicketUsePath({
        offer_type,
        useQuan: useQuan || [],
        cardNum,
        cardBalance,
        paymentAmount: paymentAmountYuan,
        currentParamsInx: this.currentParamsInx
      });
      return {
        profit,
        qrcode: lastRes?.qrcode,
        submitRes: lastRes?.submitRes,
        quan_code: quan_code?.join(),
        card_id,
        cardNum,
        offerRule,
        mobile: this.currentPhone,
        // 数值列传 null（非 ""）：saveTicketRecord 收口处 ?? null 兜底，
        // "" 会绕过 ?? 且被 MySQL 严格模式拒绝写入 DECIMAL 列（ERROR 1366）
        paymentAmount: paymentAmountYuan,
        cardBalance: cardBalance ?? null,
        coupons: couponsSnapshot,
        usePath
      };
    } catch (error) {
      this.logger.errorSave("一键买票异常", formatErrInfo(error));
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "一键买票异常，请及时联系技术",
        failReason: JSON.stringify(error)
      });
      return { offerRule: this.offerRule };
    }
  }

  /**
   * V3 L0：拼装一句话用券用卡路径（入库 use_path，供详情页直接可读）
   * @private
   */
  buildTicketUsePath({
    offer_type,
    useQuan,
    cardNum,
    cardBalance,
    paymentAmount,
    currentParamsInx
  }) {
    const steps = [];
    if (currentParamsInx > 0) {
      steps.push(`换号${currentParamsInx}次`);
    }
    if (offer_type === "1" && useQuan?.length) {
      steps.push(`用券${useQuan.length}张`);
      if (cardNum) {
        steps.push(
          `卡尾号${String(cardNum).slice(-4)}付券手续费${paymentAmount ?? ""}`
        );
      } else {
        steps.push(`实付${paymentAmount ?? ""}`);
      }
    } else if (cardNum) {
      steps.push(`用卡尾号${String(cardNum).slice(-4)}`);
      if (cardBalance != null && cardBalance !== "") {
        steps.push(`支付前余额${cardBalance}`);
      }
      steps.push(`实付${paymentAmount ?? ""}`);
    }
    return steps.join("→");
  }

  /**
   * 转单或换号处理
   * @param {Object} params - 转单参数
   * @param {Object} buyTicketInfo - 购票信息
   * @returns {Promise<Object>} 转单结果
   */
  async transferOrChangePhone(params, buyTicketInfo) {
    const { offerRule, currentParamsInx, currentParamsList } = this;
    if (currentParamsInx === currentParamsList.length - 1 || !this.canSwitchLogin()) {
      const transferParams = await this.orderManage.transferOrder(params);
      return { offerRule, transferParams };
    } else {
      this.logger.infoSave("非最后一次用卡用券失败，走换号");
      this.currentParamsInx++;
      return await this.oneClickBuyTicket(buyTicketInfo);
    }
  }
}

export default FenghuangBuyTicket;

/**
 * 更新卡当天使用量
 * @param {Object} params - 参数对象
 * @param {string} params.app_name - 应用名称
 * @param {string} params.card_id - 卡ID
 * @param {string} params.plat_name - 平台名称
 * @param {string} params.order_number - 订单号
 * @param {number} params.add_count - 增加数量
 */
const updateCardDayUse = async ({
  order,
  app_name,
  card_id,
  plat_name,
  order_number,
  add_count
}) => {
  let error;
  try {
    await svApi.updateDayUsage({
      app_name: app_name,
      card_id: card_id,
      add_count,
      plat_name
    });
  } catch (err) {
    error = err;
  }
  let logger = new Logger({ logType: 3 });
  // 2026-08-21：统一传 order 解构 init（调用方传入出票订单，含 app_type_code；
  // 模块级函数不可用 this，由调用方显式传参）
  logger.init(order);
  logger.infoSave("订单用卡购买后更新当天使用量", {
    app_name,
    card_id,
    error
  });
  logger.logUpload();
};

window.fenghuangTicketObj = (order, isTestOrder = false) => {
  const logger = new Logger({ logType: 3 });
  return new FenghuangBuyTicket(order, logger, isTestOrder);
};
// 订单一键出票测试：
// window.fenghuangTicketObj(order, true).singleTicket()
