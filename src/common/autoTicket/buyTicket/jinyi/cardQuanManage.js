import { orderLogins } from "@/common/core/loginMapping";
// 卡券使用模块（适配所有影院）
import {
  getCurrentTime,
  formatTimeOfTime,
  mockDelay, // 模拟延时
  formatErrInfo, // 格式化错误信息
  getOfferRuleById,
  couponInfoSpecial,
  mulDecimal, // 高精度乘法(避免手续费精度丢失)
  sendWxPusherMessage // 实体券需安全码时发送提醒消息
} from "@/utils/utils";
import { APP_API_OBJ } from "@/common/index";
import { GET_APP_INFO, TEST_NEW_PLAT_LIST } from "@/common/constant";
import { getPlatFeeRate } from "../common/offerHelper";
// 双接口券列表结构适配与合并（旧 vistax/voucher/list + 新 user/voucher/list）
import { normalizeQuanList, mergeQuanList } from "./quanListAdapter";

import svApi from "@/api/sv-api";
// 统一日志类
import Logger from "@/common/logger";
import {
  batchUpdateQuanStockWithSync,
  formatQuanTypeSummaryForLog
} from "@/common/autoTicket/commonQuanStock.js";
import { syncCardBalanceToSv } from "@/common/autoTicket/buyTicket/common/cardBalanceSync";

// 机器基础方法
import usesMachineBaseFun from "@/mixins/usesMachineBaseFun";
const { getQuanValueListByQuanFlag } = usesMachineBaseFun();

// 机器登录用户信息
import { platTokens } from "@/store/platTokens";
const {
  userInfo: { rule }
} = platTokens();
export default class CardQuanManage {
  constructor(order, logger) {
    this.order = order;
    this.appFlag = order.app_name;
    this.logger = logger;
    this.appApi = APP_API_OBJ[order.app_name];
  }

  // 使用优惠券或会员卡（核心方法）
  async useQuanOrCard({
    buyTicketInfo,
    offerRule,
    seatPayTotalPrice, // 座位支付总价格
    rewards,
    currentPhone,
    session_id,
    usableCardList // 库里维护的可用会员卡列表
  }) {
    try {
      const { appFlag } = this;
      const { supplier_end_price, ticket_num, plat_name } = this.order;
      const { cinema_id } = buyTicketInfo;
      const cardParams = {
        cinema_id,
        session_id
      };
      // 1、获取卡券列表
      let cardList = await this.getCardList(cardParams);
      if (usableCardList?.length) {
        cardList = cardList?.filter(item =>
          usableCardList.some(itemA => itemA.card_num === item.cardNo)
        );
        this.logger.infoSave("可用卡过滤后的会员卡列表", { cardList });
      }
      // 2、按报价规则用卡用券
      const { offer_type, member_price, offer_rule_id } = offerRule;
      let is_auto_use_quan = false; // 是否灵活用券
      let useCardParms = {
        cardList,
        seatPayTotalPrice, // 座位支付总价格
        member_price, // 成本价
        rewards,
        supplier_end_price,
        ticket_num,
        plat_name
      };
      if (offer_type !== "1") {
        const ruleInfo = getOfferRuleById(offer_rule_id);
        this.logger.info("根据报价规则id获取报价规则明细", ruleInfo);
        if (ruleInfo) {
          const { autoUseQuanStatus, autoUseQuanPrice, auto_quan_value } =
            ruleInfo;
          if (
            autoUseQuanStatus === "1" &&
            supplier_end_price > autoUseQuanPrice &&
            auto_quan_value
          ) {
            is_auto_use_quan = true;
            offerRule.quan_value = auto_quan_value;
            this.logger.infoSave(
              "灵活用券条件生效，重置报价规则里的券类型为灵活用券类型",
              {
                autoUseQuanStatus,
                supplier_end_price,
                autoUseQuanPrice,
                auto_quan_value
              }
            );
          }
        }
        if (!is_auto_use_quan) {
          this.logger.info("使用会员卡出票");
          return await this.useCardHandle(useCardParms);
        }
      }
      let quanList = [];
      if (offer_type == "1" || is_auto_use_quan) {
        let quanValueList = offerRule.quan_value.split(",");
        this.logger.infoSave("使用优惠券出票", { quanValueList });
        // getQuanListByPhone 已内联原 continuousGetQuan 逻辑（金逸接口不分页，单次返回全部）
        quanList = await this.getQuanListByPhone({
          session_id,
          cinema_id,
          logger: this.logger
        });
        // 内部已记录"获取未使用券返回-示例仅展示前5条"，此处仅记总数避免重复全量打印
        this.logger.infoSave("连续获取券返回", {
          total: quanList?.length || 0
        });
        // 读取券库存进行过滤重新设置quan_value为单个券类型
        if (quanValueList.length > 1) {
          const appQuanTypeList = await this.getQuanTypeListByAppMobile({
            appFlag,
            mobile: currentPhone
          });
          if (appQuanTypeList?.length) {
            let canUseQuanTypeList = appQuanTypeList.filter(
              itemA =>
                quanValueList.includes(itemA.quan_value) &&
                itemA.quan_stock >= ticket_num
            );
            this.logger.infoSave("根据券类型和券库存进行筛选", {
              canUseQuanTypeList
            });
            if (canUseQuanTypeList.length) {
              offerRule.quan_value = canUseQuanTypeList[0].quan_value;
            }
          }

          if (offerRule.quan_value.split(",").length > 1) {
            offerRule.old_quan_value = offerRule.quan_value;
            offerRule.quan_value = offerRule.quan_value.split(",")[0];
            this.logger.infoSave("券类型容错处理：强制取第一个", {
              quan_value: offerRule.quan_value
            });
          }
        }
        const quanInfo = await this.getQuanInfo(offerRule.quan_value, appFlag);
        offerRule.quan_id = quanInfo?.id;
        offerRule.quan_cost = quanInfo?.quan_cost;
        offerRule.quan_flag = quanInfo?.quan_flag;
        offerRule.quan_desc = quanInfo?.quan_desc;
        offerRule.quan_fee = quanInfo?.quan_fee;
        offerRule.is_store = quanInfo?.is_store;
        offerRule.black_quans = quanInfo?.black_quans;
        // 券种（1=电子券 2=实体券）：以最终选中的券类型为准，供算价决定 voucher_code_type
        offerRule.quan_kind = quanInfo?.quan_kind;
        let {
          quan_value,
          quan_cost,
          quan_flag,
          quan_desc,
          quan_fee,
          black_quans
        } = offerRule;
        // 根据券标识获取目标券
        let targetQuanList = quanList.filter(
          item =>
            couponInfoSpecial(item.couponName) ===
              couponInfoSpecial(quan_flag) &&
            (quan_desc
              ? couponInfoSpecial(item.couponDesc || "") ==
                couponInfoSpecial(quan_desc)
              : true)
        );
        // 增加已用完过滤，防止核销延迟导致用券失败
        const usedQuanList = await this.queryUsedQuanList({
          quan_value: offerRule.quan_value,
          app_name: appFlag
        });
        // 最近用券记录过滤
        if (usedQuanList?.length) {
          targetQuanList = targetQuanList.filter(
            item =>
              !usedQuanList.some(itemA =>
                itemA.quan_code?.includes(item.couponCode)
              )
          );
        }
        // 券黑名单过滤
        if (black_quans) {
          targetQuanList = targetQuanList.filter(
            item => !black_quans?.includes(item.couponCode)
          );
        }
        // 优先使用快过期的券
        targetQuanList = targetQuanList.sort(
          (a, b) => +new Date(a.endDateTime) - new Date(b.endDateTime)
        );
        // 更新券库存
        this.updateQuanStock({
          quan_stock: targetQuanList.length,
          quan_flag: offerRule.quan_flag,
          quan_desc: offerRule.quan_desc,
          app_name: appFlag,
          phone: currentPhone
        });
        if (targetQuanList.length < ticket_num) {
          this.logger.warn("优惠券不够用");
          // 失败根因必须落 L2——非 Save error 不写后端本地（2026-08-20 用户要求），
          // 升级为 errorSave 并带面额/实际券数/需求张数关键数据
          this.logger.errorSave(
            `${quan_value} 面额券不足，不支持从服务端同步获取`,
            {
              quan_value,
              targetQuanList: targetQuanList.length,
              ticket_num
            }
          );
          if (is_auto_use_quan) {
            this.logger.infoSave("灵活用券时获取目标券不足,转用卡处理");
            offerRule.quan_value = "";
            return await this.useCardHandle(useCardParms);
          }
          return {
            profit: 0,
            useQuans: []
          };
        }

        let useQuan = targetQuanList.slice(0, ticket_num).map(item => {
          return {
            couponCode: item.couponCode,
            couponName: item.couponName
          };
        });
        // 手续费（统一走 getPlatFeeRate，支持守兔按 needInvoice 分档）
        const feeRate = getPlatFeeRate(this.order);
        let shouxufei = mulDecimal(Number(supplier_end_price || 0), feeRate);
        let profit = supplier_end_price - quan_cost - shouxufei;
        profit = Number(profit) * Number(ticket_num);
        if (rewards > 0) {
          // 特急奖励订单中标价格 * 张数 * 0.04;
          let rewardPrice =
            (Number(supplier_end_price) * Number(ticket_num) * 100 * rewards) /
            10000;
          profit += rewardPrice;
        }
        profit = Number(profit).toFixed(2);
        if (profit < 0 && !TEST_NEW_PLAT_LIST.includes(plat_name)) {
          this.logger.error("最终利润为负，单个订单直接出票结束");
          this.logger.errorSave(
            `使用优惠券后最终利润为负${is_auto_use_quan ? ",灵活用券转用卡处理" : ""}`,
            {
              profit
            }
          );
          if (is_auto_use_quan) {
            offerRule.quan_value = "";
            return await this.useCardHandle(useCardParms);
          }
          return {
            profit: 0,
            useQuans: []
          };
        }
        let canUseCardList;
        let cardData = cardList.filter(
          item => item.cardAmount >= (quan_fee * 1000 * ticket_num) / 1000
        );
        // 取最大余额
        cardData = cardData.sort((a, b) => b.cardAmount - a.cardAmount);
        if (!cardData?.length && offerRule.quan_fee > 0) {
          this.logger.errorSave(
            `使用优惠券后发现没有可以支付券手续费的会员卡，${is_auto_use_quan ? ",灵活用券转用卡处理" : ""}`,
            {
              quan_fee,
              cardList
            }
          );
          if (is_auto_use_quan) {
            offerRule.quan_value = "";
            return await this.useCardHandle(useCardParms);
          }
          return {
            useQuan: [],
            profit: 0 // 利润
          };
        } else {
          canUseCardList = cardData;
        }
        if (is_auto_use_quan) {
          offerRule.offer_type = "1";
        }
        return {
          useQuan,
          quanStock: targetQuanList.length,
          profit,
          canUseCardList
        };
      }
    } catch (error) {
      this.logger.errorSave("使用会员卡或优惠券报错", formatErrInfo(error));
    }
  }
  // 获取锁定座位总价格
  async getSeatPrice(params) {
    try {
      this.logger.infoSave("获取锁定座位总价格参数", params);
      const res = await this.appApi.getSeatPrice(params);
      this.logger.infoSave("获取锁定座位总价格返回", res);
      return res.totalDiscountedPrice;
    } catch (error) {
      this.logger.errorSave("获取锁定座位总价格异常", error);
    }
  }
  // 获取会员卡列表
  async getCardList(params) {
    try {
      this.logger.infoSave("获取会员卡列表参数", params);
      const res = await this.appApi.getCardList(params);
      // let cardList = res.data?.solid_card || [];
      let solid_card = res.data?.member_info?.solid_card;
      solid_card = Array.isArray(solid_card)
        ? solid_card
        : solid_card && JSON.stringify(solid_card) !== "{}"
          ? [solid_card]
          : [];
      let virtual_card = res.data?.member_info?.virtual_card;
      virtual_card = Array.isArray(virtual_card)
        ? virtual_card
        : virtual_card && JSON.stringify(virtual_card) !== "{}"
          ? [virtual_card]
          : [];
      let cardList = [...solid_card, ...virtual_card];
      cardList = cardList.filter(item => item.card_status === "USABLE");
      if (!cardList.length) {
        this.logger.errorSave("获取会员卡列表为空");
      }
      cardList = cardList.map(item => ({
        ...item,
        cardAmount: item.card_balance || 0,
        cardNo: item.card_no_show
      }));
      this.logger.infoSave("获取会员卡列表返回", {
        cardList: cardList.map(item => ({
          cardAmount: item.cardAmount,
          cardNo: item.cardNo,
          card_id: item.card_id
        }))
      });

      // 同步实时余额到 SV 数据库（非阻塞，失败不影响主流程）
      syncCardBalanceToSv({
        appFlag: this.appFlag,
        cardList,
        logger: this.logger,
        getCardNum: item => item.cardNo,
        getBalance: item => item.cardAmount,
        balanceDivisor: 1
      }).catch(e => this.logger.warn?.("同步金逸卡余额异常(不影响主流程)", e));

      return cardList;
    } catch (error) {
      this.logger.errorSave("获取会员卡列表异常", error);
      return [];
    }
  }

  // 获取优惠券列表
  async getQuanList(params) {
    this.logger.infoSave("获取优惠券列表入参", params);
    const { session_id, cinema_id, status } = params || {};
    // 金逸系列同时从 vistax（原）与 user/voucher（新）两接口取券后合并去重
    const quanList = await this.getQuanListFromBothApis({
      session_id,
      cinema_id,
      status,
      logger: this.logger
    });
    // const { number, size, totalPages, last } = res.data?.pageable;
    if (!quanList?.length) {
      this.logger.infoSave("获取优惠券列表为空");
    }
    return quanList;
  }

  // 金逸系列券列表双接口获取：vistax/voucher/list（原接口）+ user/voucher/list（新增用户券包，含团购券）
  // 两接口并行请求，按券码去重合并；新接口为补充来源，失败只降级记录，不影响原接口取券结果
  async getQuanListFromBothApis({ session_id, cinema_id, status, logger }) {
    const oldParams = { session_id, cinema_id };
    if (status) {
      oldParams.status = status;
    }
    try {
      const [oldRes, newRes] = await Promise.allSettled([
        // 各自包一层 thunk：同步抛错也会转为 rejected，避免单侧异常连带丢弃另一侧取券结果
        Promise.resolve().then(() => this.appApi.getQuanList(oldParams)),
        // 新接口无 status 入参，返回 unused/used/disabled；silentError 避免补充来源失败弹全局提示
        Promise.resolve().then(() =>
          this.appApi.getQuanListByUser(
            { session_id, cinema_id },
            { silentError: true }
          )
        )
      ]);
      if (oldRes.status === "rejected") {
        // meta 传原始错误对象：logger.getLastErrMsgAndInfo 会对 meta.error 统一做一次
        // formatErrInfo，此处预格式化会导致 err_info 落库出现二次 JSON 转义
        logger.errorSave("获取优惠券列表异常", {
          error: oldRes.reason,
          params: oldParams
        });
      }
      if (newRes.status === "rejected") {
        logger.infoSave("获取用户券包优惠券列表异常(不影响原接口取券)", {
          error: newRes.reason
        });
      }
      // 旧接口 data 为券数组，新接口 data.unused 为券包未使用券，统一适配后合并去重
      const oldQuanList = normalizeQuanList(oldRes.value?.data);
      const newQuanList = normalizeQuanList(newRes.value?.data);
      const quanList = mergeQuanList(oldQuanList, newQuanList);
      logger.infoSave("双接口取券来源统计", {
        oldApiTotal: oldQuanList.length,
        newApiTotal: newQuanList.length,
        mergedTotal: quanList.length
      });
      return quanList;
    } catch (error) {
      logger.errorSave("双接口获取优惠券列表异常", {
        error,
        params: oldParams
      });
      return [];
    }
  }

  // 会员用卡处理
  async useCardHandle(data) {
    const {
      cardList,
      seatPayTotalPrice, // 座位支付总价格
      member_price, // 成本价
      rewards,
      supplier_end_price,
      ticket_num,
      plat_name
    } = data;
    this.logger.info("用卡处理参数", data);
    try {
      let str;
      if (!cardList.length) {
        str = "无可用会员卡（疑似出满）";
      }
      // 支付金额
      let payAmount = seatPayTotalPrice;
      // let cardData = cardList.filter(item => item.cardAmount >= payAmount);
      // 测试是不做余额限制判断
      let cardData = cardList;
      if (!cardList.length || !cardData?.length) {
        let maxCardAmount = cardList.sort(
          (a, b) => b.cardAmount - a.cardAmount
        )?.[0]?.cardAmount;
        this.logger.errorSave(str || "会员卡余额不足", {
          maxCardAmount,
          payAmount,
          seatPayTotalPrice, // 座位支付总价格
          ticket_num,
          cardList
        });
        return {
          profit: 0 // 利润
        };
      }
      // 手续费（统一走 getPlatFeeRate，支持守兔按 needInvoice 分档）
      const feeRate = getPlatFeeRate(this.order);
      let shouxufei = mulDecimal(Number(supplier_end_price || 0), feeRate);
      // 中标价-会员成本价
      let profit = supplier_end_price - member_price - shouxufei;
      profit = Number(profit) * Number(ticket_num);
      if (rewards > 0) {
        // 特急奖励订单中标价格 * 张数 * 0.04;
        let rewardPrice =
          (Number(supplier_end_price) * 100 * Number(ticket_num) * rewards) /
          10000;
        profit += rewardPrice;
      }
      if (profit < 0 && !TEST_NEW_PLAT_LIST.includes(plat_name)) {
        this.logger.errorSave("使用会员卡计算价格后最终利润为负", { profit });
        return {
          profit: 0
        };
      }
      profit = Number(profit).toFixed(2);
      // 取最大余额
      cardData = cardData.sort((a, b) => b.cardAmount - a.cardAmount);
      return {
        canUseCardList: cardData,
        profit // 利润
      };
    } catch (error) {
      this.logger.errorSave("会员用卡处理异常", formatErrInfo(error));
      return {
        profit: 0 // 利润
      };
    }
  }
  // 获取券类型信息
  async getQuanInfo(quan_value, app_name) {
    try {
      const res = await svApi.queryQuanTypeInfo({
        quan_value,
        app_name
      });
      this.logger.infoSave("获取券类型信息返回", res);
      return res.data.quanInfo || null;
    } catch (error) {
      console.error("获取券类型信息异常", error);
      this.logger.errorSave("获取券类型信息异常", formatErrInfo(error));
    }
  }
  // 查询最近用券记录返回
  async queryUsedQuanList({ quan_value, app_name }) {
    const params = {
      order_status: "1",
      quan_value,
      app_name,
      rule: rule,
      start_time: formatTimeOfTime(+new Date() - 3 * 24 * 60 * 60 * 1000),
      end_time: getCurrentTime()
    };
    try {
      this.logger.infoSave("获取最近用券记录入参", params);
      const res = await svApi.queryUsedQuanList(params);
      const usedQuanList = res.data?.usedQuanList || [];
      this.logger.infoSave("获取最近用券记录返回", res);
      return usedQuanList;
    } catch (error) {
      this.logger.infoSave("获取最近用券记录异常", formatErrInfo(error));
      return [];
    }
  }

  // 更新券库存
  async updateQuanStock(params) {
    const { quan_stock, quan_flag, quan_desc, phone, app_name, quan_value } =
      params;
    // 无可用登录账号时 phone 可能为空，空手机号写入库存会产生 phone:"" 脏数据，跳过
    if (!phone) {
      this.logger.infoSave("跳过空手机号券库存更新", {
        app_name,
        quan_flag,
        quan_value
      });
      return;
    }
    let targetQuanList = await this.getTargetQuanByApp(
      app_name,
      quan_flag,
      quan_desc
    );
    // 同类目标券批量更新处理：收集到 list 后一次性批量落库 + 统一规则同步
    const updateList = [];
    targetQuanList?.forEach(item => {
      let quanStockList = item.quanStockList || [];
      if (quanStockList?.length) {
        quanStockList = JSON.parse(quanStockList);
        let inx = quanStockList.findIndex(itemA => itemA.phone === phone);
        if (inx != -1) {
          quanStockList[inx].quan_stock = quan_stock;
          quanStockList[inx].real_quan_stock = quan_stock;
          quanStockList[inx].update_time = getCurrentTime();
        } else {
          quanStockList.push({
            phone,
            quan_stock,
            real_quan_stock: quan_stock,
            update_time: getCurrentTime()
          });
        }
      } else {
        quanStockList = [
          {
            phone,
            quan_stock,
            real_quan_stock: quan_stock,
            update_time: getCurrentTime()
          }
        ];
      }
      let updateParams = {
        id: item.id,
        app_name,
        quanStockList: JSON.stringify(quanStockList),
        update_time: getCurrentTime(),
        quan_value: item.quan_value,
        logger: this.logger
      };
      // 增加最后使用时间更新（方便看是否压价）
      if (quan_value?.split(",")?.includes(item.quan_value)) {
        updateParams.end_use_time = getCurrentTime();
      }
      updateList.push(updateParams);
    });
    // 批量更新券库存 + 统一触发一次规则同步（返回任务供出票结束前等待）
    return batchUpdateQuanStockWithSync({
      list: updateList,
      app_name,
      logger: this.logger
    });
  }

  // 获取同类目标券列表
  async getTargetQuanByApp(app_name, quan_flag, quan_desc) {
    const quanTypeParams = {
      app_name,
      isNeedTotalNum: 0,
      queryFields: "id,quan_flag,quan_desc,app_name,quan_value,quanStockList"
    };
    try {
      let quanTypeRes = await svApi.queryQuanTypeList(quanTypeParams);
      let quanTypeList = quanTypeRes?.data?.quanTypeList || [];
      let targetQuanList = quanTypeList.filter(
        item =>
          item.quan_flag == quan_flag &&
          (quan_desc ? item.quan_desc == quan_desc : true)
      );
      this.logger.infoSave("获取同类目标券返回", {
        targetQuanList
      });
      return targetQuanList;
    } catch (error) {
      this.logger.errorSave("获取同类目标券异常", formatErrInfo(error));
    }
  }

  // 获取新券(暂未联调)
  // quan_kind：券种由调用方入参传入（1=电子券 2=实体券，缺省/其他值一律按电子券兜底）
  async getNewQuan({
    cinema_id,
    quan_value,
    quan_flag,
    quan_desc,
    black_quans,
    quanNum,
    session_id,
    asyncFlag,
    quan_kind
  }) {
    const { appFlag } = this;
    let logger = this.logger;
    // 异步绑券
    if (asyncFlag === 1) {
      logger = new Logger({ logType: 3 });
      logger.init(this.order);
    }
    let conPrev = asyncFlag === 1 ? "异步绑券_" : "";
    // 解决同名不同券类型无法从其他券类型绑券的问题
    const quanValueListStr = await getQuanValueListByQuanFlag({
      quan_flag,
      quan_desc,
      app_name: appFlag
    });
    if (quanValueListStr) {
      logger.infoSave("根据券标识获取对应券类型列表返回", {
        quanValueListStr,
        quan_flag,
        quan_value,
        quan_desc
      });
      quan_value = quanValueListStr;
    }
    let params = {
      quan_value,
      app_name: appFlag,
      quan_status: "1",
      page_num: 1,
      page_size: quanNum
    };
    try {
      if (black_quans) {
        params.black_quans = black_quans;
      }
      let quanRes = await svApi.queryQuanList(params);
      logger.infoSave(`${conPrev}从服务端获取券返回`, {
        quanRes,
        quanNum,
        quan_value,
        params
      });

      let quanList = quanRes.data?.quanList || [];
      if (!quanList?.length && asyncFlag != 1) {
        // 失败根因必须落 L2——非 Save error 不写后端本地（2026-08-20 用户要求）
        logger.errorSave(`数据库${quan_value}面额券不足`, { quan_value });
        return;
      }
      // quanList = quanList.map(item => item.coupon_num.trim());
      // 每轮绑券只需提醒一次：出现需安全码的实体券时发一条即可，不重复发送
      const securityRemind = { sent: false };
      let bandQuanList = [];
      for (const quan of quanList) {
        logger.info(`正在尝试绑定券 ${quan.coupon_num}...`);
        const couponNumRes = await this.bandQuan(
          {
            coupon_num: quan.coupon_num,
            session_id,
            cinema_id,
            appFlag,
            quan_flag,
            quan_kind,
            securityRemind
          },
          logger
        );
        const coupon_num = couponNumRes?.coupon_num;
        logger.infoSave(`${conPrev}绑定券返回`, couponNumRes);
        if (coupon_num) {
          bandQuanList.push({ coupon_num });
        }
        svApi.addUseQuanRecord({
          coupon_num: quan.coupon_num,
          app_name: appFlag,
          quan_status: !coupon_num ? "3" : "2",
          use_time: getCurrentTime(),
          remark: !coupon_num ? "绑券异常" : ""
        });
      }
      return bandQuanList;
    } catch (error) {
      logger.errorSave("从服务端获取券异常", formatErrInfo(error));
    } finally {
      if (asyncFlag) {
        logger.logUpload();
      }
    }
  }

  // 绑定券（按券种分支：1=电子券走旧接口 vistax/voucher/bind；2=实体券先预检再走 user/voucher/add）
  async bandQuan(data, logger) {
    const {
      coupon_num,
      cinema_id,
      session_id,
      quan_kind,
      quan_flag,
      appFlag,
      securityRemind
    } = data;
    // cinema_id/session_id 必须放进 body：请求拦截器从 body 读取它们写 token 头并替换 URL 占位符
    let params = {
      voucher_code: coupon_num,
      voucher_password: "",
      session_id,
      cinema_id
    };
    try {
      await mockDelay(0.1);
      logger.infoSave("绑定券参数", params);
      // 实体券分支：先预检是否需要安全码，需要则跳过 add(券码将由上层置为绑定异常)
      if (quan_kind == 2) {
        let needRes;
        try {
          needRes = await this.appApi.getQuanSecurityNeed({
            voucher_code: coupon_num,
            session_id,
            cinema_id
          });
          logger.infoSave("实体券预检返回", needRes);
        } catch (error) {
          logger.errorSave("实体券预检失败，跳过绑定", {
            error,
            voucher_code: coupon_num
          });
          return;
        }
        if (needRes?.data?.security_verify) {
          logger.errorSave("实体券需要安全码，跳过绑定", {
            voucher_code: coupon_num
          });
          // 仅提醒用户存在该情况一次，不记录张数/券码明细
          if (!securityRemind?.sent) {
            securityRemind.sent = true;
            sendWxPusherMessage({
              msgType: 15,
              app_name: appFlag,
              quan_flag,
              transferTip:
                "存在需要安全码的实体券，已跳过绑定；对应券码已置为绑定异常(3)，如需重新启用请在券管理页把券码状态从 3 复位为 1"
            });
          }
          return;
        }
        const res = await this.appApi.bindQuanVoucher({
          ...params,
          voucher_type: "VOUCHER"
        });
        logger.infoSave("实体券绑定返回", res);
        return { coupon_num };
      }
      // 电子券分支：沿用旧接口，入参/返回不变
      const res = await this.appApi.bandQuan(params);
      logger.infoSave("绑定券返回", res);
      return { coupon_num };
    } catch (error) {
      logger.errorSave("绑定新券异常", { error });
    }
  }

  // 获取影院券类型列表
  async getQuanTypeListByAppMobile({ appFlag: app_name, mobile }) {
    const params = {
      app_name,
      isNeedTotalNum: 0,
      queryFields: "id,app_name,quan_value,quan_flag,black_quans,quanStockList"
    };
    try {
      let quanTypeRes = await svApi.queryQuanTypeList(params);
      let quanTypeList = quanTypeRes?.data?.quanTypeList || [];
      quanTypeList.forEach(item => {
        item.quanStockList = item.quanStockList
          ? JSON.parse(item.quanStockList)
          : [];
        // 只拿关联账号的券库存信息进行判断
        const quanStockListByPhone = item.quanStockList.filter(
          itemA => itemA.phone === mobile
        );
        item.quan_stock = item.quan_stock || 0;
        if (quanStockListByPhone?.length) {
          // 最大数当做券库存
          let maxNum = 0;
          quanStockListByPhone.forEach(itemA => {
            if (+itemA.quan_stock > maxNum) {
              maxNum = +itemA.quan_stock;
            }
          });
          item.quan_stock = maxNum;
        }
      });
      this.logger.infoSave("根据影院及手机号获取对应券类型列表返回", {
        quanTypeList
      });
      return quanTypeList;
    } catch (error) {
      this.logger.errorSave(
        "根据影院及手机号获取对应券类型列表返回异常",
        formatErrInfo(error)
      );
    }
  }

  // 获取影院券类型列表(报价时通过库存判断是否报价使用)
  async getQuanTypeListByApp() {
    const { app_name } = this.order;
    const useMobileList = orderLogins(this.order,
      !this.order?.need_unsplit_login
    )
      .filter(
        item => item.app_name === app_name && item.mobile && item.session_id
      )
      .map(item => item.mobile);
    const params = {
      app_name,
      isNeedTotalNum: 0,
      queryFields:
        "id,app_name,quan_value,quan_flag,quan_desc,black_quans,quanStockList"
    };
    try {
      let quanTypeRes = await svApi.queryQuanTypeList(params);
      let quanTypeList = quanTypeRes?.data?.quanTypeList || [];
      quanTypeList.forEach(item => {
        item.quanStockList = item.quanStockList
          ? JSON.parse(item.quanStockList)
          : [];
        // 只拿关联账号的券库存信息进行判断
        const quanStockListByPhone = item.quanStockList.filter(itemA =>
          useMobileList.includes(itemA.phone)
        );
        item.quan_stock = item.quan_stock || 0;
        if (quanStockListByPhone?.length) {
          // 最大数当做券库存
          let maxNum = 0;
          quanStockListByPhone.forEach(itemA => {
            if (+itemA.quan_stock > maxNum) {
              maxNum = +itemA.quan_stock;
            }
          });
          item.quan_stock = maxNum;
        }
        item.quanStockListByPhone = quanStockListByPhone.slice();
      });
      this.logger.info("quanTypeList", quanTypeList);
      this.logger.infoSave("根据影院获取券类型列表返回", {
        quanTypeList: quanTypeList.map(
          ({ quanStockListByPhone, ...item }) => item
        ),
        useMobileList
      });
      return quanTypeList;
    } catch (error) {
      // P0 修复：this.errorSave 不存在会抛 TypeError 覆盖原始异常（08-06 §4.1 #2）
      this.logger.errorSave("根据影院获取券类型列表返回异常", {
        error,
        params
      });
    }
  }

  // 异步更新券库存-报价时
  async syncUpdateQuanStock({ cinema_id, quanTypeList }) {
    if (!quanTypeList?.length) return;
    const { app_name } = this.order;
    let logger = new Logger({
      logType: 1
    });
    logger.init(this.order);
    const targetLoginList = orderLogins(this.order,
      !this.order?.need_unsplit_login
    ).filter(
      item => item.app_name === app_name && item.mobile && item.session_id
    );
    console.log("targetLoginList", targetLoginList);
    try {
      let needUpdateQuanTypeList = [];
      // 拿着处理过的最大券库存（几个号之间）+对应的更新时间去判断是否要更新（只判断自己号上的）
      let isNeedUpdate = quanTypeList.some(item => {
        // if (item.quan_stock < 5) {
        let inx = item.quanStockListByPhone.findIndex(
          itemA => itemA.quan_stock === item.quan_stock
        );
        console.log("inx", inx);
        if (inx != -1) {
          let update_time = item.quanStockListByPhone[inx].update_time;
          console.log("update_time", update_time);

          return !update_time
            ? true
            : +new Date() - +new Date(update_time) > 1000 * 60 * 60; // 超过1小时未更新
        } else {
          return true;
        }
        // }
        return false;
      });
      // isNeedUpdate = false;
      if (!isNeedUpdate) {
        logger.infoSave("不需要更新券库存");
      } else {
        // 只要有一个需要更新，就全部更新，因为会获取该号全部的券
        needUpdateQuanTypeList = quanTypeList;
        console.log("needUpdateQuanTypeList", needUpdateQuanTypeList);
        // logger.infoSave("需要更新的券类型列表", {
        //   quanTypeList,
        //   targetLoginList
        // });

        let quanTypeListParams = needUpdateQuanTypeList.map(item => {
          return {
            id: item.id,
            quan_flag: item.quan_flag,
            quan_value: item.quan_value,
            quan_desc: item.quan_desc,
            black_quans: item.black_quans,
            quanStockList: item.quanStockList
              // 剔除空手机号条目：随本次写回自动清理历史 phone:"" 脏数据
              .filter(itemA => itemA.phone)
              .map(itemA => ({
                phone: itemA.phone,
                quan_stock: itemA.quan_stock || 0,
                real_quan_stock: itemA.real_quan_stock || 0,
                update_time: itemA.update_time
              }))
          };
        });
        // 获取关联用户每个号的优惠券列表
        for (let i = 0; i < targetLoginList.length; i++) {
          const { session_id, mobile } = targetLoginList[i];
          const quanListAll = await this.getQuanListByPhone({
            session_id,
            cinema_id,
            logger
          });

          quanTypeListParams.forEach(item => {
            let targetQuanList = quanListAll.filter(
              itemA =>
                couponInfoSpecial(item.quan_flag) ===
                  couponInfoSpecial(itemA.couponName) &&
                !item.black_quans?.includes(itemA.couponCode) &&
                (item.quan_desc
                  ? couponInfoSpecial(item.quan_desc) ===
                    couponInfoSpecial(itemA.couponDesc || "")
                  : true)
            );
            // des 已含数量，info 只记 count，避免全量券码入库撑爆日志
            logger.infoSave(
              `${mobile}—${item.quan_flag}—${targetQuanList.length}`,
              {
                quan_value: item.quan_value,
                matchedQuanList: targetQuanList.slice(0, 5).map(q => ({
                  couponCode: q.couponCode,
                  endDateTime: q.endDateTime
                }))
              }
            );
            let quanStock = targetQuanList.length;
            let quanStockList = item.quanStockList;
            let inx = quanStockList.findIndex(itemB => itemB.phone === mobile);
            let endDateTime = targetQuanList.sort(
              (a, b) => new Date(a.endDateTime) - new Date(b.endDateTime)
            )?.[0]?.endDateTime;
            if (inx != -1) {
              quanStockList[inx].quan_stock = quanStock;
              quanStockList[inx].real_quan_stock = targetQuanList.length;
              quanStockList[inx].update_time = getCurrentTime();
              quanStockList[inx].endDateTime = endDateTime;
            } else {
              quanStockList.push({
                phone: mobile,
                quan_stock: quanStock,
                real_quan_stock: targetQuanList.length,
                update_time: getCurrentTime(),
                endDateTime
              });
            }
          });
        }
        // quanStockList 统一序列化为 JSON 字符串（后端直接落库 + 批量规则同步内部 parse）
        let updateTypeList = quanTypeListParams.map(item => ({
          id: item.id,
          quan_value: item.quan_value,
          quan_flag: item.quan_flag, // 仅日志展示用（落库时被 dbList 剥离）
          quanStockList: JSON.stringify(item.quanStockList),
          update_time: getCurrentTime()
        }));
        // 打印最终要更新的券类型汇总信息：每个券类型 → 最大库存 + 有货手机号（直观可读）
        logger.infoSave("最终要更新的券类型列表汇总", {
          updateTypeList: formatQuanTypeSummaryForLog(updateTypeList)
        });
        // 批量更新券库存 + 统一触发一次规则同步（替代循环内逐条 singleUpdateQuanStock）
        await batchUpdateQuanStockWithSync({
          list: updateTypeList,
          app_name,
          logger
        });
      }
    } catch (error) {
      logger.errorSave("辅助-异步更新券库存-异常", { error });
    } finally {
      logger.logUpload();
    }
  }

  // 获取某个手机号的全部未使用优惠券列表（接口不支持分页，单次返回全部）
  async getQuanListByPhone({ session_id, cinema_id, logger }) {
    // 金逸系列同时从 vistax（原）与 user/voucher（新）两接口取券后合并去重
    const quanList = await this.getQuanListFromBothApis({
      session_id,
      cinema_id,
      status: "UNUSED",
      logger
    });
    // 只记总数与前5条样例，避免全量券码入库撑爆日志（曾因分页 bug 累积 44764 条致 413）
    logger.infoSave("获取未使用券返回-示例仅展示前5条", {
      total: quanList.length,
      sample: quanList.slice(0, 5).map(item => ({
        couponName: item.couponName,
        couponCode: item.couponCode
      }))
    });
    return quanList;
  }

  // 获取排序手机号
  getSortedPhones(targetQuanList, quanValueList) {
    try {
      // 1. 按quanValue顺序排序arr
      const sortedByQuanValue = [...targetQuanList].sort((a, b) => {
        return (
          quanValueList.indexOf(a.quan_value) -
          quanValueList.indexOf(b.quan_value)
        );
      });
      // 2. 在每个分组内按库存降序排序
      const fullySorted = sortedByQuanValue.map(item => ({
        ...item,
        quanStockList: [...item.quanStockList].sort(
          (a, b) => b.quan_stock - a.quan_stock
        )
      }));
      // 3. 提取排序后的手机号
      const phoneSet = new Set();
      const uniqueSortedPhones = [];
      fullySorted.forEach(item => {
        item.quanStockList.forEach(stock => {
          if (!phoneSet.has(stock.phone)) {
            phoneSet.add(stock.phone);
            uniqueSortedPhones.push(stock.phone);
          }
        });
      });
      return uniqueSortedPhones;
    } catch (error) {
      this.logger.infoSave("获取按照券库存及顺序排序手机号异常", {
        error,
        targetQuanList,
        quanValueList
      });
    }
  }
  // 获取影院券类型列表
  async getSortPhoneByQuanTypeList(
    app_name,
    quan_flag,
    quan_value,
    ticket_num
  ) {
    const params = {
      app_name,
      isNeedTotalNum: 0,
      queryFields: "id,app_name,quan_value,quan_flag,black_quans,quanStockList"
    };
    try {
      let quanTypeRes = await svApi.queryQuanTypeList(params);
      let quanTypeList = quanTypeRes?.data?.quanTypeList || [];
      let quanValueList = quan_value?.split(",");
      let targetQuanList = quanTypeList.filter(item =>
        quanValueList.includes(item.quan_value)
      );
      const useMobileList = orderLogins(this.order,
        !this.order?.need_unsplit_login
      )
        .filter(
          item => item.app_name === app_name && item.mobile && item.session_id
        )
        .map(item => item.mobile);
      console.log("useMobileList", useMobileList);
      this.logger.infoSave("获取影院目标券信息返回", {
        targetQuanList: JSON.parse(JSON.stringify(targetQuanList)),
        quan_flag,
        quan_value,
        useMobileList
      });
      targetQuanList.forEach(item => {
        let quanStockList = item?.quanStockList;
        if (quanStockList) {
          quanStockList = JSON.parse(quanStockList);
          quanStockList = quanStockList.map(itemA => ({
            ...itemA,
            quan_stock: itemA.quan_stock || 0
          }));
          quanStockList = quanStockList.filter(
            itemA =>
              useMobileList.includes(itemA.phone) &&
              itemA.quan_stock >= ticket_num
          );
          item.quanStockList = quanStockList;
        }
      });
      // 再根据券库存做下过滤
      targetQuanList = targetQuanList.filter(
        item => !!item.quanStockList.length
      );
      let sortMobileList = this.getSortedPhones(targetQuanList, quanValueList);
      if (sortMobileList) {
        console.log("sortMobileList", sortMobileList);
        this.logger.infoSave("获取排序手机列表返回", {
          sortMobileList
        });
        return sortMobileList;
      }
    } catch (error) {
      this.logger.errorSave("根据券库存获取排序手机列表异常", {
        error
      });
    }
  }
}
