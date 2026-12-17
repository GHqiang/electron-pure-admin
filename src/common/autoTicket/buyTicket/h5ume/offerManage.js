import { dualRun } from "@/common/core/dualPolicy";
import { orderLogins } from "@/common/core/loginMapping";
/**
 * H5UME报价管理模块
 *
 * 职责：
 * - 继承 BaseOfferPrice 基类，实现 H5UME 系列报价逻辑
 * - 报价规则匹配、会员价获取、成本价计算、最终报价计算
 *
 * 所属流程：报价流程
 *
 * 依赖模块：
 * - BaseOfferPrice: 报价基类，提供模板方法
 * - H5UmeCardQuanManage: 卡券管理模块
 * - H5UmeCinemaManage: 影院管理模块
 * - H5UmeSeatManage: 座位管理模块
 *
 * @module h5ume/offerManage
 */
import {
  offerRuleMatch,
  roundToHalf,
  formatErrInfo,
  calculateMarkup,
  getTargetCinemaCommon,
  findMostRepeatedChars,
  getMovieInfoFromFilmName,
  divDecimal,
  mulDecimal, // 高精度乘法(避免手续费精度丢失)
  getCurrentDay,
  isDateInCurrentMonth
} from "@/utils/utils";
import svApi from "@/api/sv-api";
import { APP_API_OBJ } from "@/common/index.js";
import {
  GROUP_LIST,
  TEST_NEW_PLAT_LIST,
  ONE_STEP_PLAT_LIST
} from "@/common/constant.js";
import { getPlatFeeRate } from "../common/offerHelper";
import {
  getQuanTypeListByApp,
  filterFixedRulesByDailyTicketCount
} from "../../commonQuanStock.js";
import Logger from "@/common/logger.js";
import { platTokens } from "@/store/platTokens";
import BaseOfferPrice from "@/common/core/BaseOfferPrice.js";
import H5UmeCardQuanManage from "./cardQuanManage.js";
import H5UmeCinemaManage from "./cinemaManage.js";
import H5UmeSeatManage from "./seatManage.js";
import { summarizeCinemaList } from "../common/cinemaListSummary";

const tokens = platTokens();

class getH5UmeOfferPrice extends BaseOfferPrice {
  constructor({ appFlag, plat_name }) {
    super({ appFlag, plat_name });
    this.appApi = APP_API_OBJ[appFlag];
    this.quanInfoList = null; // 用于存储券信息列表
  }

  /**
   * 初始化依赖模块
   * @param {Object} order - 订单信息对象
   */
  initModules(order) {
    this.logger = new Logger({ logType: 1 }); // 日志管理模块
    this.logger.init(order);
    this.cardQuanManage = new H5UmeCardQuanManage(order, this.logger); // 卡券管理模块
    this.cinemaManage = new H5UmeCinemaManage(order, this.logger); // 影院管理模块
    this.seatManage = new H5UmeSeatManage(order, this.logger, false); // 座位管理模块
  }

  /**
   * 获取最终匹配的报价规则
   * @param {Object} order - 待报价订单信息
   * @returns {Promise<Object|null>} 匹配到的报价规则对象或null
   */
  async getEndMatchOfferRule(order) {
    try {
      const matchRuleListRes = offerRuleMatch(order, this.logger);
      let matchRuleList = matchRuleListRes?.matchRuleList || [];
      // V3 L0：一句话计算路径（过滤/会员价/策略过程收集，最终由基类追加报价段后入库）
      const calcSteps = [`初始匹配命中${matchRuleList?.length || 0}条`];
      if (!matchRuleList?.length) {
        this.logger.infoSave("报价规则匹配后规则为空", {
          error: matchRuleListRes?.error,
          order
        });
        return null;
      }
      matchRuleList = JSON.parse(JSON.stringify(matchRuleList));

      // 判断规则里是否有指定电影格式的（2D/3D）
      let filmTypeFlag = matchRuleList.some(item => !!item?.film_type?.length);
      this.logger.infoSave("开始获取电影放映信息", { filmTypeFlag });
      let movieInfo; // 电影放映信息（上下文可走 L0 缓存；规则匹配仍实时）
      movieInfo = await this.fetchMovieInfoWithContextCache(
        order,
        () => this.getMovieInfo(order, filmTypeFlag, matchRuleList),
        {
          extra: JSON.stringify({
            filmTypeFlag,
            filmTypes: matchRuleList.map(item => item?.film_type || [])
          })
        }
      );
      if (!movieInfo) {
        this.logger.infoSave(
          "报价规则匹配电影格式时获取当前场次电影信息失败，直接不报"
        );
        return null;
      }
      this.logger.infoSave("获取电影信息", { movieInfo });
      if (movieInfo?.filmTypeCheckFail) {
        this.logger.errorSave("按电影格式存筛选后，报价规则为空", {
          filmType: movieInfo.filmType,
          matchRuleList
        });
        return null;
      }
      // 获取报价最低的报价规则
      let endRule = await this.getMinAmountOfferRule(
        matchRuleList,
        order,
        movieInfo,
        calcSteps
      );
      console.warn("最终匹配到的报价规则", endRule);
      if (!endRule) {
        // 日常固定报价规则
        let fixedAmountRuleList = matchRuleList.filter(
          item => item.offerType === "1" && item.offerAmount
        );
        if (fixedAmountRuleList.length) {
          this.logger.errorSave("按券库存筛选后，报价规则为空", {
            fixedAmountRuleList
          });
        } else {
          this.logger.warnSave("最终匹配到的报价规则为空");
        }
        return null;
      }
      const endRuleCopy = JSON.parse(JSON.stringify(endRule));
      // V3 L0：挂一句话计算路径与命中规则名（BaseOfferQueue 收口入库）
      endRuleCopy.calc_path = calcSteps.join("→");
      endRuleCopy.hit_rule_name = endRule.ruleName || "";
      return endRuleCopy;
    } catch (error) {
      console.error("获取最终匹配报价规则异常", error);
      this.logger.errorSave("获取最终匹配报价规则异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }
  // 成本价逻辑沿用 BaseOfferPrice.getCostPrice 默认实现

  /**
   * 获取会员价
   * @param {Object} params - 参数对象
   * @param {Object} params.order - 订单信息
   * @param {Object} [params.movieData] - 电影数据（可选）
   * @returns {Promise<Object|null>} 会员价信息或null
   */
  async getMemberPrice({ order, movieData }) {
    const { appFlag } = this;
    try {
      console.log("准备获取会员价", order);
      const { ticket_num } = order;
      // 获取当前场次电影信息，防止接口重复掉
      let movieInfo = movieData;
      if (!movieData) {
        movieInfo = await this.fetchMovieInfoWithContextCache(order, () =>
          this.getMovieInfo(order)
        );
      }
      let cardList = this.cardList;
      // 命中 L0 上下文缓存时跳过了 getMovieInfo 的副作用，卡列表仍按实时查询（不做卡列表缓存）
      if (this._memberPriceContextFromCache && movieInfo?.cinemaLinkId) {
        cardList = await this.getCanUseCardList({
          ticket_num,
          app_name: appFlag,
          cinemaLinkId: movieInfo.cinemaLinkId
        });
        this.cardList = cardList || [];
      }
      console.log("待报价订单当前场次电影相关信息", movieInfo);
      if (!movieInfo) {
        console.error("获取当前场次电影信息失败", "不再进行报价");
        return -1;
      }
      let {
        displayPrice, // 展示价格(会员价)
        lowestPrice, // 最低价
        standardPrice, // 标准价格
        originalStandardPrice, // 原始标准价
        maxSeatPrice = 0, // 最大座位分区价格
        privilegeTags = [] // 优惠信息
      } = movieInfo;
      this.logger.infoSave("获取会员价相关信息0", {
        displayPrice: "会员价：" + displayPrice,
        maxSeatPrice: "座位最高价：" + maxSeatPrice,
        privilegeTags
      });
      // maxSeatPrice: 最高座位价*座位数 || 优惠后真实支付总价
      const verification = {
        cinemaId: movieInfo.cinemaLinkId, scheduleId: movieInfo.scheduleId,
        areaNo: movieInfo.quoteArea
      };
      const real_member_price = await this.fetchRealMemberPriceWithCache({
        verification,
        order,
        movieInfo,
        pricePolicy: "",
        sessionId: this.getMemberPriceSessionId(order),
        cardParam: "",
        loader: async () => {
          const total = Math.max(displayPrice * ticket_num, maxSeatPrice) / 100;
          if (total === 0) return 0;
          return divDecimal(total, ticket_num);
        }
      });
      // 会员总价为0
      if (real_member_price === 0) {
        this.logger.errorSave("获取会员总价为0", {
          displayPrice,
          maxSeatPrice
        });
        return null;
      }
      let member_total_price = Number(
        (Number(real_member_price) * ticket_num).toFixed(2)
      );
      console.log("获取会员总价", member_total_price);
      if (member_total_price > 0) {
        if (!cardList.length) {
          this.logger.errorSave("该影院没有可用会员卡", {
            ticket_num,
            cinemaCode: movieInfo.cinemaCode,
            cinema_name: order.cinema_name
          });
          return null;
        }
        cardList = cardList.map(item => ({
          ...item,
          card_discount: !item.card_discount ? 100 : Number(item.card_discount)
        }));
        cardList.sort((a, b) => a.card_discount - b.card_discount);
        // 按最低折扣取值报价
        let discount = cardList[0]?.card_discount;
        let member_cost_price = discount
          ? (Number(member_total_price) * 100 * discount) / 10000
          : Number(member_total_price);
        member_cost_price = Number((member_cost_price / ticket_num).toFixed(2));
        this.logger.infoSave("获取会员价相关信息1", {
          real_member_price:
            "真实会员价（会员价+手续费+服务费）：" + real_member_price,
          discount: "最小折扣：" + discount,
          cost_member_price:
            "会员成本价（真实会员总价/票数*折扣）：" + member_cost_price
        });
        return {
          real_member_price,
          member_cost_price,
          discount
        };
      } else {
        console.warn("会员价未负，非会员价");
        return null;
      }
    } catch (error) {
      this.logger.errorSave("获取会员价异常", { error: formatErrInfo(error) });
      return null;
    }
  }

  /**
   * 计算最终报价
   * @param {Object} params - 参数对象
   * @param {number} params.cost_price - 成本价
   * @param {number} params.supplier_max_price - 平台最高限价
   * @param {number} params.price - 基础报价
   * @param {number} params.rewards - 奖励比例
   * @param {string} params.offerType - 报价类型
   * @param {Array} [params.offerList] - 报价列表（可选）
   * @param {Object} params.offerRule - 报价规则
   * @returns {Promise<number|null>} 最终报价或null
   */
  async calculateFinalPrice(params) {
    try {
      let {
        cost_price,
        supplier_max_price,
        price,
        rewards,
        offerType,
        plat_name,
        offerRule
      } = params || {};
      let profitAddPrice = 0;
      if (offerType !== "1" && !GROUP_LIST.includes(this.appFlag)) {
        profitAddPrice = window.localStorage.getItem("profitAddPrice");
        profitAddPrice = profitAddPrice ? Number(profitAddPrice) : 0;
        price = price + profitAddPrice;
      }
      let isOpenisNightMaxPrice =
        localStorage.getItem("isOpenisNightMaxPrice") == 1;
      let currentHour = new Date().getHours();
      if (isOpenisNightMaxPrice && currentHour >= 1 && currentHour <= 6) {
        price = Number(supplier_max_price);
        this.logger.infoSave("开启夜间顶价");
      }
      // 规则报价
      let rule_price = price;
      // 最终报价高于平台限价，关闭超限报价直接不报
      if (price > Number(supplier_max_price)) {
        let isOverrunOffer = window.localStorage.getItem("isOverrunOffer");
        if (isOverrunOffer !== "1") {
          this.logger.errorSave(
            `最终报价${price}超过平台限价${supplier_max_price}，超限报价处于关闭状态不进行报价`
          );
          return null;
        }
        // 券或者卡开了超限报价调整规则报价为平台限价
        if (["mayi"].includes(plat_name)) {
          price = Math.floor(supplier_max_price);
        } else {
          // 向下取0.5的倍数
          price = roundToHalf(
            supplier_max_price,
            ONE_STEP_PLAT_LIST.includes(plat_name) ? 0.1 : 0.5,
            "down"
          );
        }
        this.logger.infoSave("调整最终报价为平台限价四舍五入去整");
      }

      // 手续费（统一走 getPlatFeeRate，支持守兔按 needInvoice 分档）
      const feeRate = getPlatFeeRate(this.order);
      let shouxufei = mulDecimal(Number(price || 0), feeRate);
      // 奖励费用
      const rewardPrice = rewards > 0 ? (price * 100 * rewards) / 10000 : 0;
      // 卡券成本
      let cardQuanCost = cost_price;
      // 出票成本（加手续费）
      let pay_cost_price = cost_price + shouxufei;
      // 真实成本（减奖励费）
      const real_cost_price = (pay_cost_price - rewardPrice).toFixed(2);
      // 预计利润（最终报价-真实成本）
      let expectProfit = (price - real_cost_price).toFixed(2);
      if (price <= real_cost_price && !TEST_NEW_PLAT_LIST.includes(plat_name)) {
        let str = `最终报价${price}低于真实成本${real_cost_price}`;
        this.logger.errorSave(str);
        return null;
      }

      // 最大卡券成本（即成本必须低于它才有利润）
      let maxCostPrice =
        (price * 1000 + rewardPrice * 1000 - shouxufei * 1000) / 1000;
      offerRule.maxCostPrice = maxCostPrice;

      this.logger.infoSave("umeh5计算报价相关信息", {
        rule_price: "规则计算报价：" + rule_price,
        profitAddPrice: "单店加价金额：" + profitAddPrice,
        supplier_max_price: "平台最高限价：" + supplier_max_price,
        cardQuanCost: "卡券成本：" + cardQuanCost,
        maxCostPrice: "最大卡券成本（低于该值才有利润）：" + maxCostPrice,
        price: "最终报价：" + price,
        shouxufei: `手续费（最终报价*${Math.round(feeRate * 100)}%）：${shouxufei}`,
        cost_price: "出票成本（卡券成本+手续费）：" + pay_cost_price,
        rewardPrice: `奖励金额(最终报价*奖励百分比-${rewards})：` + rewardPrice,
        real_cost_price: "真实成本（出票成本-奖励金额）：" + real_cost_price,
        expectProfit: "预计利润（最终报价-真实成本）：" + expectProfit
      });
      return price;
    } catch (error) {
      this.logger.errorSave("获取最终报价异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }

  /**
   * 获取报价最低的报价规则
   * @param {Array} ruleList - 报价规则列表
   * @param {Object} order - 订单信息
   * @param {Object} movieInfo - 电影信息
   * @returns {Promise<Object|null>} 最低报价规则或null
   */
  async getMinAmountOfferRule(ruleList, order, movieInfo, calcSteps = []) {
    try {
      // 1、有会员日报价规则命中优先使用会员日报价规则
      let onlyMemberDayRuleList = ruleList.filter(
        item => item.memberDay && item.offerType === "3" && item.offerAmount
      );
      // 报价从低到高排序
      onlyMemberDayRuleList.sort(
        (itemA, itemB) => itemA.offerAmount - itemB.offerAmount
      );
      console.log("命中会员日报价规则从小往大排序", onlyMemberDayRuleList);
      if (onlyMemberDayRuleList.length) {
        this.logger.infoSave("命中会员日报价规则");
        calcSteps.push(
          `会员日规则命中(${onlyMemberDayRuleList[0].offerAmount}元)`
        );
        return onlyMemberDayRuleList[0];
      }
      // 2、比对那个报价更低，就用那个规则出
      let otherRuleList = ruleList.filter(
        item => !item.memberDay && item.offerType !== "3"
      );
      console.warn("排除会员日后的其它规则", otherRuleList);
      // 日常固定报价规则
      let fixedAmountRuleList = otherRuleList.filter(
        item => item.offerType === "1" && item.offerAmount
      );
      if (movieInfo?.filmVersion && fixedAmountRuleList.length) {
        let film_type = movieInfo.filmVersion?.toUpperCase();
        if (film_type) {
          fixedAmountRuleList = fixedAmountRuleList.filter(item =>
            item.film_type?.length
              ? item.film_type.some(itemA => film_type.includes(itemA))
              : true
          );
          this.logger.infoSave("根据电影格式过滤后的固定报价规则列表", {
            fixedAmountRuleList
          });
        }
      }
      const useMobileList = orderLogins(order || this.order, !order?.need_unsplit_login)
        .filter(
          item =>
            item.app_name === order.app_name && item.mobile && item.session_id
        )
        .map(item => item.mobile);
      const appQuanTypeList = await getQuanTypeListByApp({
        order,
        getQuanListByPhone: this.getQuanListByPhone.bind(this),
        logger: this.logger
      });
      this.logger.infoSave("根据影院获取券类型列表返回", {
        quanTypeList: appQuanTypeList?.map(
          ({ quanStockListByPhone, ...item }) => item
        ),
        useMobileList
      });
      if (fixedAmountRuleList.length) {
        // 校验其库存，进行过滤
        if (appQuanTypeList?.length) {
          fixedAmountRuleList = fixedAmountRuleList.filter(item => {
            // 查找是否有目标券可以出的
            return appQuanTypeList.some(
              itemA =>
                item.quanValue?.split(",")?.includes(itemA.quan_value) &&
                itemA?.quan_stock >= order.ticket_num
            );
          });
          this.logger.infoSave("根据券库存过滤后的固定报价规则列表", {
            fixedAmountRuleList
          });
          // 券库存过滤后再按日出票券数过滤：用可用手机号调接口取当日已出票数，用 日出票券数-已出票券数 与订单票数对比，不满足的规则过滤掉
          if (fixedAmountRuleList.length) {
            fixedAmountRuleList = await filterFixedRulesByDailyTicketCount({
              fixedAmountRuleList,
              appQuanTypeList,
              useMobileList,
              order,
              logger: this.logger
            });
          }
        } else {
          fixedAmountRuleList = [];
          this.logger.infoSave(
            "根据影院获取券类型列表为空，固定报价规则列表进行置空处理",
            { appQuanTypeList }
          );
        }
      }
      calcSteps.push(`券库存过滤剩${fixedAmountRuleList.length}条`);
      let mixFixedAmountRule = fixedAmountRuleList.sort(
        (itemA, itemB) => itemA.offerAmount - itemB.offerAmount
      )?.[0];
      // 会员价加价报价规则
      let addAmountRuleList = otherRuleList.filter(
        item => item.offerType === "2" && item.addAmount
      );
      let mixAddAmountRule = addAmountRuleList?.[0];
      // 如果addAmount设置比较特殊，严谨来说只能有且仅有一条规则或者其规则再首位时才能生效；如：30;>=+2;<+1
      if (
        addAmountRuleList?.length > 1 &&
        addAmountRuleList.every(
          item => item?.addAmount?.split(";")?.length === 1
        )
      ) {
        mixAddAmountRule = addAmountRuleList.sort(
          (itemA, itemB) => itemA.addAmount - itemB.addAmount
        )?.[0];
      }

      if (mixAddAmountRule) {
        let addMountRule = mixAddAmountRule.addAmount?.split(";");
        if (addMountRule.length === 1) {
          mixAddAmountRule.realAddMount = addMountRule[0];
        } else if (addMountRule.length > 1) {
          mixAddAmountRule.addMountRule = addMountRule.slice();
        }

        // 计算会员报价
        let memberPriceRes = await this.getMemberPrice({
          order,
          movieData: movieInfo
        });
        if (memberPriceRes === -1) {
          this.logger.infoSave("获取当前场次电影信息失败，直接不报");
          return null;
        }

        if (!memberPriceRes) {
          console.warn(
            "最小加价规则获取会员价失败,返回最小固定报价规则",
            mixFixedAmountRule
          );
          this.logger.warnSave(
            "最小加价规则获取会员价失败,返回最小固定报价规则",
            {
              memberPriceRes,
              fixedOfferAmount: mixFixedAmountRule?.offerAmount
            }
          );
          return mixFixedAmountRule;
        }
        // 真实会员价
        mixAddAmountRule.real_member_price = memberPriceRes.real_member_price;
        if (
          !mixAddAmountRule.realAddMount &&
          mixAddAmountRule.addMountRule?.length > 1
        ) {
          let realAddMount = this.getRealAddMount({
            real_member_price: memberPriceRes.real_member_price,
            addMountRule: mixAddAmountRule.addMountRule
          });
          if (!realAddMount) {
            this.logger.warnSave("获取真实加价金额失败,返回最小固定报价规则", {
              real_member_price: memberPriceRes.real_member_price,
              addMountRule: mixAddAmountRule.addMountRule
            });
            return mixFixedAmountRule;
          }
          mixAddAmountRule.realAddMount = realAddMount;
        }

        // 最小折扣
        mixAddAmountRule.member_discount = memberPriceRes.discount;
        // 会员成本价(真实会员价*折扣价)
        mixAddAmountRule.memberCostPrice = memberPriceRes.member_cost_price;
        // 会员成本价不为0.5的整数倍时进0.5
        mixAddAmountRule.round_member_price = roundToHalf(
          mixAddAmountRule.memberCostPrice,
          ONE_STEP_PLAT_LIST.includes(order.plat_name) ? 0.1 : 0.5
        );
        // 会员预计报价
        mixAddAmountRule.memberOfferAmount =
          mixAddAmountRule.round_member_price +
          Number(mixAddAmountRule.realAddMount);
        this.logger.infoSave("会员报价最终信息", {
          real_member_price:
            "真实会员总价：" + mixAddAmountRule.real_member_price,
          member_discount: "会员最小折扣" + mixAddAmountRule.member_discount,
          memberCostPrice:
            "会员成本价（真实会员价*折扣）：" +
            mixAddAmountRule.memberCostPrice,
          addAmount: "最小加价金额：" + mixAddAmountRule.realAddMount,
          round_member_price:
            "会员成本价按0.5向上取整数倍：" +
            mixAddAmountRule.round_member_price,
          memberOfferAmount:
            "会员预计报价：" + mixAddAmountRule.memberOfferAmount
        });
        calcSteps.push(
          `会员价加价命中(${mixAddAmountRule.memberOfferAmount}元)`
        );
      } else {
        this.logger.infoSave("最小加价规则不存在,返回最小固定报价规则");
        return mixFixedAmountRule;
      }
      // V3 L0：定价策略段（chenxing 模式：仅固定/仅会员/对比取低）
      if (mixAddAmountRule && mixFixedAmountRule) {
        calcSteps.push(
          `固定价${mixFixedAmountRule.offerAmount} vs 会员价${mixAddAmountRule.memberOfferAmount}，取${
            mixAddAmountRule.memberOfferAmount >=
            Number(mixFixedAmountRule.offerAmount)
              ? "固定"
              : "会员"
          }`
        );
      } else if (mixAddAmountRule) {
        calcSteps.push(`仅会员价${mixAddAmountRule.memberOfferAmount}`);
      } else if (mixFixedAmountRule) {
        calcSteps.push(`仅固定价${mixFixedAmountRule?.offerAmount}`);
      }
      if (!mixFixedAmountRule) {
        console.warn(
          "最小固定报价规则不存在，返回最小加价规则",
          mixAddAmountRule
        );
        return mixAddAmountRule;
      }
      if (
        mixAddAmountRule.memberOfferAmount >=
        Number(mixFixedAmountRule.offerAmount)
      ) {
        this.logger.infoSave("会员报价高于固定报价，返回最小固定报价规则");
        return mixFixedAmountRule;
      } else {
        this.logger.infoSave("会员报价低于固定报价，返回最小加价报价规则", {
          memberOfferAmount: mixAddAmountRule.memberOfferAmount,
          fixedOfferAmount: mixFixedAmountRule.offerAmount
        });
        return mixAddAmountRule;
      }
    } catch (error) {
      this.logger.errorSave("获取最低报价规则异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }

  // 获取真实加价金额逻辑沿用 BaseOfferPrice.getRealAddMount 默认实现

  /**
   * 获取优惠券列表（报价时使用）
   * @param {Object} params - 参数对象
   * @param {string} params.session_id - 会话ID
   * @param {number} [params.page=1] - 页码
   * @param {Logger} params.logger - 日志实例
   * @returns {Promise<Array>} 优惠券列表
   */
  async getQuanListByPhone({ order, session_id, page = 1, logger }) {
    let params = {
      state: "USEFUL",
      pageNo: page,
      pageSize: 20,
      umeToken: session_id
    };
    const { app_name, need_unsplit_login } = order;
    const currentMobile = orderLogins(order || this.order, !need_unsplit_login).find(
      item =>
        item.app_name === app_name &&
        item.mobile &&
        item.session_id == session_id
    )?.mobile;
    try {
      const quanData = await this.cardQuanManage.continuousGetQuan({
        session_id,
        logger,
        currentMobile
      });
      console.log("quanData", quanData);

      return quanData.map(item => ({
        ...item,
        coupon_info: item.name, // 确保有 coupon_info 字段，用于异步更新券库存时的匹配
        coupon_num: item.couponCode, // 确保有 coupon_num 字段
        endDateTime: item.expireTime
      }));
    } catch (error) {
      logger.errorSave("获取优惠券列表异常", {
        params,
        error: formatErrInfo(error)
      });
      return [];
    }
  }

  /**
   * 获取当前场次电影信息
   * @param {Object} order - 订单信息
   * @param {boolean} filmTypeFlag - 是否需要校验电影格式
   * @param {Array} matchRuleList - 匹配的报价规则列表
   * @returns {Promise<Object|null>} 电影信息或null
   */
  async getMovieInfo(order, filmTypeFlag, matchRuleList) {
    const { appFlag } = this;
    let {
      city_name,
      film_name,
      hall_name,
      show_time,
      cinema_code,
      cinema_name,
      ticket_num
    } = order;
    try {
      this.cinemaManage.cacheHit = 0;
      // ======== 第三方 ID 缓存复用：命中则跳过城市影院列表 + 影片列表 + 影片名匹配 ========
      let cinemaLinkId, filmId;
      let cacheHit = 0;
      const cachedIds = await this.cinemaManage.tryGetCachedThirdPartyIds();
      if (cachedIds?.cinemaLinkId && cachedIds?.filmId) {
        cinemaLinkId = cachedIds.cinemaLinkId;
        filmId = cachedIds.filmId;
        cacheHit = this.cinemaManage.cacheSource;
        this.logger.infoSave(
          "命中第三方ID缓存，跳过城市影院列表+影片列表+影片名匹配",
          { cachedIds }
        );
      } else {
        // 1、获取城市影院列表
        let allCinemaList = await this.cinemaManage.getCityCinemaList();
        if (!allCinemaList?.length) {
          this.logger.errorSave("获取城市影院列表失败", {
            error: "getCityCinemaList 返回 null 或 undefined"
          });
          return null;
        }
        this.logger.infoSave("获取城市影院列表成功");
        let cinemaList =
          allCinemaList?.map(item => item.cinemaList)?.flat() || [];
        console.log("获取全部影院列表返回", cinemaList);
        if (!cinemaList?.length) {
          this.logger.infoSave("获取全部影院列表失败", { allCinemaList });
          return null;
        }
        // 2、获取目标影院
        let targetCinema = cinemaList.find(
          item => cinema_code && item.cinemaCode === cinema_code
        );
        if (!targetCinema) {
          targetCinema = getTargetCinemaCommon({
            app_name: appFlag,
            plat_cinema_code: cinema_code,
            cinema_list: cinemaList
          });
        }
        if (!targetCinema) {
          this.logger.errorSave("获取目标影院失败", {
            cinemaList: summarizeCinemaList(cinemaList),
            cinema_code,
            cinema_name,
            app_name: appFlag,
            city_name
          });
          return null;
        }
        // 3、获取影院放映信息用于拿会员价
        cinemaLinkId = targetCinema.cinemaLinkId;
        const movie_data = await this.cinemaManage.getMoviePlayInfo({
          cinemaLinkId
        });
        this.logger.infoSave("获取影院放映列表结束");
        // 4、获取目标影片信息
        let movieInfoFromFilm = getMovieInfoFromFilmName({
          filmName: film_name,
          movieData: movie_data?.map(item => ({
            ...item,
            filmName: item.filmName
          }))
        });
        if (!movieInfoFromFilm) {
          console.warn("获取目标影片信息失败", movie_data, film_name);
          this.logger.errorSave("获取目标影片信息失败", {
            film_name,
            movie_data: movie_data?.map(item => ({
              filmName: item.filmName,
              filmId: item.filmId,
              filmVersion: item.filmVersion
            }))
          });
          return null;
        }
        console.log("movieInfo", movieInfoFromFilm, film_name);
        filmId = movieInfoFromFilm.filmId;
      }
      // ======== 缓存未命中，走原逻辑结束 ========

      // 5、获取目标影片的放映日期
      const playDateList = await this.cinemaManage.getMoviePlayDate({
        cinemaLinkId,
        filmId
      });
      let targetShowInfo = playDateList?.find(item =>
        item.schedules?.some(
          itemA => +new Date(+itemA.showTime) === +new Date(show_time)
        )
      );
      this.logger.infoSave("获取影片场次列表结束");
      // 获取某个放映日期的场次列表
      const showList = targetShowInfo?.schedules || [];
      // 解决同一时间多场次问题
      let targetShowList = showList.filter(
        itemA => +new Date(+itemA.showTime) === +new Date(show_time)
      );
      let targetShow = targetShowList[0];
      if (targetShowList.length > 1) {
        targetShowList = targetShowList.map(item => {
          const repeatedCharsResult = findMostRepeatedChars(
            item.hallName,
            hall_name,
            "hall_name"
          );
          return {
            ...item,
            ...repeatedCharsResult
          };
        });
        targetShowList = targetShowList.sort(
          (a, b) => b.similarity - a.similarity
        );
        targetShow = targetShowList[0];
        this.logger.infoSave("同一时间多场次", { targetShowList });
      }
      if (!targetShow) {
        // 缓存命中跳过了 getMoviePlayInfo，场次匹配失败时回退：重查影片列表+影片名匹配获取新 filmId
        if (cacheHit) {
          this.logger.warnSave(
            "缓存命中但场次匹配失败，回退重查影片列表+影片名匹配",
            { cachedIds, film_name }
          );
          cacheHit = 0;
          const movie_data = await this.cinemaManage.getMoviePlayInfo({
            cinemaLinkId
          });
          if (movie_data?.length) {
            const movieInfoFromFilm = getMovieInfoFromFilmName({
              filmName: film_name,
              movieData: movie_data?.map(it => ({
                ...it,
                filmName: it.filmName
              }))
            });
            if (movieInfoFromFilm) {
              filmId = movieInfoFromFilm.filmId;
              // 用新 filmId 重新查放映日期+场次
              const retryPlayDateList = await this.cinemaManage.getMoviePlayDate({
                cinemaLinkId,
                filmId
              });
              const retryTargetShowInfo = retryPlayDateList?.find(it =>
                it.schedules?.some(
                  itA => +new Date(+itA.showTime) === +new Date(show_time)
                )
              );
              const retryShowList = retryTargetShowInfo?.schedules || [];
              let retryTargetList = retryShowList.filter(
                itA => +new Date(+itA.showTime) === +new Date(show_time)
              );
              targetShow = retryTargetList[0];
              if (retryTargetList.length > 1) {
                retryTargetList = retryTargetList.map(it => {
                  const r = findMostRepeatedChars(
                    it.hallName,
                    hall_name,
                    "hall_name"
                  );
                  return { ...it, ...r };
                });
                retryTargetList = retryTargetList.sort(
                  (a, b) => b.similarity - a.similarity
                );
                targetShow = retryTargetList[0];
              }
            }
          }
        }
        if (!targetShow) {
          console.error("匹配影片放映场次失败", showList, show_time);
          this.logger.errorSave("匹配影片放映场次失败", {
            playDateList: playDateList?.map(item => ({
              schedules: item.schedules?.map(itemA => ({
                showTime: itemA.showTime,
                hallName: itemA.hallName
              }))
            })),
            show_time
          });
          return null;
        }
      }
      this.logger.infoSave("获取电影放映信息从而获取会员价", { targetShow });
      if (filmTypeFlag && targetShow.filmVersion) {
        // 校验电影格式，减少后续接口请求
        let filmType = targetShow.filmVersion.toUpperCase();
        if (
          !matchRuleList.some(item =>
            item.film_type?.length
              ? item.film_type.some(itemA => filmType.includes(itemA))
              : true
          )
        ) {
          return {
            filmTypeCheckFail: true,
            filmType
          };
        }
      }
      const { hallId, scheduleId, scheduleKey } = targetShow;
      const areaRes = await this.seatManage.getSeatLayout({
        cinemaLinkId,
        hallId,
        scheduleId,
        scheduleKey
      });
      let { seats: seatList, areaInfos: areaInfoList } = areaRes || {};
      if (!areaInfoList?.length || !seatList.length) {
        this.logger.errorSave("获取座位布局信息异常");
        return null;
      }
      this.logger.infoSave("获取座位布局相关信息", { areaInfoList });
      // 座位分区从高到低排序
      let areaList = areaInfoList
        .map(item => {
          let settlePrice = item.areaPrice || 0 + (item.sareaServiceFee || 0);
          return {
            ...item,
            settlePrice
          };
        })
        .sort((a, b) => b.settlePrice - a.settlePrice);
      let maxSeatPrice,
        seatIds = [];
      for (let index = 0; index < areaList.length; index++) {
        const item = areaList[index];
        let curAreaId = item.areaId;
        // 判断当前座位id是否还有空余座位
        let targetSeatList = seatList.filter(
          itemA => itemA.areaId == curAreaId && itemA.status == "1"
        );
        if (targetSeatList.length) {
          maxSeatPrice ||= item.settlePrice;
          seatIds = [
            ...seatIds,
            ...targetSeatList.slice(0, ticket_num - seatIds.length)
          ];
        }
        if (seatIds.length == ticket_num) {
          break;
        }
      }
      this.logger.infoSave("获取座最贵座位id", {
        maxSeatPrice,
        seatIds: JSON.parse(JSON.stringify(seatIds))
      });
      const cardList = await this.getCanUseCardList({
        ticket_num,
        app_name: appFlag,
        cinemaLinkId
      });
      // 赋值到this上是为了其它地方好用
      this.cardList = cardList || [];
      const quoteArea = seatIds.length === Number(ticket_num) && new Set(seatIds.map(s => s.areaId)).size === 1
        ? seatIds[0]?.areaId : null;
      seatIds = seatIds.map(item => item.seatId);
      // 从这里获取真实会员价
      const orderInfoRes = await this.getOptimalCardQuanCompose({
        cinemaLinkId,
        hallId,
        scheduleId,
        scheduleKey,
        seatIds: seatIds.join("|")
      });
      let activities = orderInfoRes?.privileges || [];
      console.warn("activities", activities);
      let member_discount_list = activities.filter(
        item => item.cardInfos?.length
      );
      // 从小到大排序
      member_discount_list = member_discount_list.sort(
        (a, b) => a.privilegeTotalPrice - b.privilegeTotalPrice
      );
      let member_total_price = member_discount_list[0]?.privilegeTotalPrice;
      if (maxSeatPrice) {
        maxSeatPrice = maxSeatPrice * ticket_num;
      }
      if (member_total_price) {
        maxSeatPrice = member_total_price;
        this.logger.infoSave("从优惠活动获取真实会员价", {
          member_total_price,
          member_discount_list
        });
      } else {
        console.warn("获取真实会员价异常");
        this.logger.infoSave("获取真实会员价不存在");
      }
      const result = {
        ...targetShow,
        cinemaLinkId,
        filmId,
        quoteArea,
        maxSeatPrice
      };
      this.cinemaInfo = result; // 供 buildSuccessResponse 透传，写入 third_party_ids（跨订单复用）
      this.cinemaManage.cacheHit = cacheHit;
      return result;
    } catch (error) {
      this.logger.errorSave("获取当前场次电影信息异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }

  /**
   * 获取用卡购票价格信息
   * @param {Object} data - 参数对象
   * @param {string|number} data.cinemaLinkId - 影院链接ID
   * @param {string|number} data.hallId - 影厅ID
   * @param {string|number} data.scheduleId - 场次ID
   * @param {string} data.scheduleKey - 场次Key
   * @param {string} data.seatIds - 座位ID，格式：用|分隔
   * @param {string} [data.session_id] - 会话ID（可选）
   * @returns {Promise<Object>} 订单信息
   */
  async getOptimalCardQuanCompose(data) {
    const { appFlag } = this;
    let { cinemaLinkId, hallId, scheduleId, scheduleKey, seatIds, session_id } =
      data;
    const targetLoginList = orderLogins(this.order,
      !this.order?.need_unsplit_login
    ).filter(
      item =>
        item.app_name === appFlag &&
        item.mobile &&
        item.session_id &&
        (dualRun || item.member_pwd)
    );
    if (!session_id) {
      session_id = targetLoginList[0].session_id;
    }
    let params = {
      empCode: "",
      leaseCode: "",
      cinemaLinkId,
      hallId,
      scheduleId,
      scheduleKey,
      seatIds,
      umeToken: session_id
    };
    try {
      console.log("获取用卡购票价格信息参数", params);
      const res = await this.appApi.getCardQuanList(params);
      console.log("获取用卡购票价格信息返回", res);
      let orderInfo = res.bizValue;
      this.logger.infoSave("报价前获取用卡购票价格信息返回", {
        privileges: orderInfo?.privileges,
        params
      });
      let activities = orderInfo?.privileges || [];
      // 系统可用卡列表
      let canUseCardNumList = this.cardList.map(item => item.card_num);
      let member_discount_list = activities.filter(
        item =>
          item.cardInfos?.length &&
          item.cardInfos.some(itemC =>
            canUseCardNumList?.includes(itemC.cardNumber)
          )
      );
      let inx = targetLoginList.findIndex(
        item => item.session_id == session_id
      );
      if (!member_discount_list.length && inx != targetLoginList.length - 1) {
        session_id = targetLoginList[inx + 1].session_id;
        this.logger.infoSave(
          "根据用卡购票价格信息获取真实会员价返回空，换号重新获取",
          { session_id }
        );
        return await this.getOptimalCardQuanCompose({
          ...data,
          session_id
        });
      }
      return orderInfo;
    } catch (error) {
      this.logger.errorSave("获取用卡购票价格信息返回异常", {
        error: formatErrInfo(error)
      });
      return null;
    }
  }

  /**
   * 获取可用卡列表
   * @param {Object} params - 参数对象
   * @param {string} params.app_name - 影院标识
   * @param {number} params.ticket_num - 票数
   * @param {string|number} params.cinemaLinkId - 影院链接ID
   * @returns {Promise<Array>} 可用卡列表
   */
  async getCanUseCardList({ app_name, ticket_num, cinemaLinkId }) {
    try {
      const cardRes = await svApi.queryCardList({
        app_name: app_name,
        rule: tokens.userInfo?.rule,
        status: "1",
        isNeedTotalNum: 0,
        queryFields:
          "mobile,card_num,card_discount,linkCinemaIds,use_limit_day,use_limit_month,daily_usage,monthly_usage,usage_date"
      });
      let list = cardRes.data.cardList || [];
      list = list.map(item => ({
        ...item,
        daily_usage:
          item.usage_date !== getCurrentDay() ? 0 : item.daily_usage || 0,
        month_usage: !isDateInCurrentMonth(item.usage_date)
          ? 0
          : item.monthly_usage || 0
      }));
      this.logger.infoSave("获取该影院已维护会员卡列表返回", { list });
      const useMobileList = orderLogins(this.order,
        !this.order?.need_unsplit_login
      )
          .filter(r => !dualRun || r.member_pwd)
        .filter(
          item => item.app_name === app_name && item.mobile && item.session_id
        )
        .map(item => item.mobile);
      let cardListByMobile = list.filter(item =>
        useMobileList.includes(item.mobile)
      );
      this.logger.infoSave("根据该用户关联手机号对卡列表进行过滤", {
        useMobileList,
        cardListByMobile: cardListByMobile.map(item => item.card_num)
      });
      // 根据当天及当月出票量限制进行过滤
      let cardListLimit = cardListByMobile.filter(item => {
        const { use_limit_day, use_limit_month, daily_usage, month_usage } =
          item;
        if (!use_limit_day && !use_limit_month) return true;
        return (
          (use_limit_day ? ticket_num <= use_limit_day - daily_usage : true) &&
          (use_limit_month ? ticket_num <= use_limit_month - month_usage : true)
        );
      });
      this.logger.infoSave("根据当天及当月出票量限制过滤后", {
        cardListLimit: cardListLimit.map(item => item.card_num)
      });
      // 过滤指定卡
      let cardList = cardListLimit.filter(item => {
        return !item.linkCinemaIds
          ? true
          : item.linkCinemaIds.split(",").some(itemA => itemA == cinemaLinkId);
      });
      this.logger.infoSave("根据制定影院过滤后的卡列表", {
        cardList: cardList.map(item => item.card_num)
      });
      return cardList;
    } catch (error) {
      this.logger.errorSave("获取可用卡列表异常", {
        error: formatErrInfo(error)
      });
      return [];
    }
  }
}

// 测试报价实例的方法
window.h5UmeOfferObj = (plat_name, app_name) => {
  return new getH5UmeOfferPrice({ appFlag: app_name, plat_name });
};
// 获取订单最终报价：
// window.h5UmeOfferObj("mayi", "hsmzyc").getEndOfferPrice({ order: orderJson, offerList: [] })
export default getH5UmeOfferPrice;
