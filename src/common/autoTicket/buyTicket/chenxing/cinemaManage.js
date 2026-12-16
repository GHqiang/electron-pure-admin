import { orderLogins } from "@/common/core/loginMapping";
/**
 * 晨星影院管理模块
 *
 * 职责：
 * - 获取城市影院列表
 * - 获取目标影院信息
 * - 获取影片放映信息
 * - 获取目标场次
 * - 根据可用卡/券调整登录信息顺序
 *
 * 所属流程：出票流程
 *
 * @module chenxing/cinemaManage
 */
import {
  convertFullwidthToHalfwidth,
  getTargetCinemaCommon,
  formatErrInfo, // 格式化错误信息
  getCurrentDay,
  isDateInCurrentMonth,
  getPreviousDay,
  findMostRepeatedChars,
  getMovieInfoFromFilmName,
  getOfferRuleById
} from "@/utils/utils";
import { APP_API_OBJ } from "@/common/index";
import svApi from "@/api/sv-api";
import { getCachedThirdPartyIdsWithCache } from "@/common/core/thirdPartyIdsCache";
import {
  buildShowTimeKey,
  getShowTimeWithCache
} from "@/common/core/showTimeCache";
import { isResilienceApp } from "@/utils/http/rateLimitGuard";
import { GET_APP_INFO } from "@/common/constant";
// 机器登录用户信息
import { platTokens } from "@/store/platTokens";
import {
  summarizeCinemaList,
  summarizeCityCinemaList
} from "../common/cinemaListSummary";
const {
  userInfo: { rule }
} = platTokens();

/**
 * 晨星影院管理类
 * 负责获取购票前的影院、影片、场次等信息
 */
export default class CinemaManage {
  constructor(order, logger, offerRule, currentParamsList) {
    this.order = order;
    this.appFlag = order.app_name;
    this.offerRule = offerRule;
    this.logger = logger;
    this.currentParamsList = currentParamsList;
    // 最近一次场次接口异常（上游限流/超时）：getTargetShow 据此跳过前一日补查
    this._lastPlayTimeError = null;
    this.appApi = APP_API_OBJ[order.app_name];
    this.api_version = GET_APP_INFO(order.app_name)?.api_version;
  }

  // 获取购票前的影院信息（核心方法）// 1-报价 默认出票
  async getBuyPrevCinemaInfo({ flag, cardQuanManage }) {
    try {
      this.cacheHit = 0; // 标记是否命中第三方ID缓存，供 buildSuccessResponse 读取
      const { appFlag } = this;
      const { city_name, cinema_code, cinema_name, film_name, show_time } =
        this.order;
      let cinemaInfo = {};

      // ======== 第三方 ID 缓存复用：命中则跳过城市/影院/影片查询，仅场次实时查 ========
      const cachedIds = await this.tryGetCachedThirdPartyIds();
      if (cachedIds) {
        const cachedInfo = this.buildCinemaInfoFromCache(cachedIds);
        if (cachedInfo) {
          // 出票场景仍需卡券排序（卡券可用性分钟级变化，不复用）
          if (flag != 1) {
            await this.cinemaLinkCardHandle(cachedInfo, cardQuanManage);
            cachedInfo.currentParamsList = this.currentParamsList;
          }
          // 场次时效性强，命中缓存后仍实时查询；失败则回退完整查询链
          // 出票链路（flag 非 1）强制实时，避免用缓存排期去锁座
          cachedInfo.forceFresh = flag !== 1;
          const showOk = await this.fillShowInfoFromApi(cachedInfo);
          if (showOk) {
            this.logger.infoSave("命中第三方ID缓存，跳过城市/影院/影片查询链", {
              cachedIds
            });
            this.cinemaInfo = cachedInfo;
            this.cacheHit = this.cacheSource;
            return cachedInfo;
          }
          this.logger.warnSave(
            "缓存命中但场次实时匹配失败，回退完整查询链",
            { cachedIds }
          );
        }
      }
      // ======== 缓存未命中或回退，走原完整逻辑 ========

      // 1、获取全部城市及影院列表
      let cityCinemaList = await this.getCityCinemaList();
      if (!cityCinemaList?.length) {
        this.logger.errorSave("获取目标城市影院列表失败", {
          city_name,
          cityCinemaList: summarizeCityCinemaList(cityCinemaList)
        });
        return;
      }

      // 2、获取全部城市影院列表
      let cinemaList = this.getTargetCityCinemas(cityCinemaList);
      if (!cinemaList?.length) {
        this.logger.errorSave("获取全部影院列表失败", {
          cityCinemaList: summarizeCityCinemaList(cityCinemaList)
        });
        return;
      }

      // 3、获取目标影院
      let targetCinema = this.getTargetCinemaInfo(cinema_code, cinemaList);
      if (!targetCinema) {
        this.logger.errorSave("获取目标影院失败", {
          cinema_name,
          cinema_code,
          cinemaList: summarizeCinemaList(cinemaList),
          appFlag,
          city_name
        });
        return;
      }
      cinemaInfo.cinemaId = targetCinema.cinemaId;
      cinemaInfo.cinemaName = targetCinema.cinemaName;
      cinemaInfo.cinemaCode = targetCinema.cinemaCode;

      // 4、拿到影院code进行影院指定卡相关处理(获取可用卡列表，根据可用卡调整登录信息顺序)
      if (flag != 1) {
        // 出票调用时才需要这样处理
        await this.cinemaLinkCardHandle(cinemaInfo, cardQuanManage);
        cinemaInfo.currentParamsList = this.currentParamsList;
      }

      // 5、获取目标影院放映列表
      const movie_data = await this.getMoviePlayInfo(cinemaInfo);
      if (!movie_data?.length) {
        return;
      }

      // 6、获取目标影片信息
      let movieInfo = this.getTargetMovie(movie_data, film_name);
      if (!movieInfo) {
        this.logger.errorSave("获取目标影片信息失败", {
          movie_data,
          film_name
        });
        return;
      }
      cinemaInfo.filmId = movieInfo.filmId;

      // 7、获取影片放映场次
      cinemaInfo.showDate = show_time.split(" ")[0];
      // 出票链路（flag 非 1）强制实时场次，报价链路允许短缓存
      cinemaInfo.forceFresh = flag !== 1;
      const targetShow = await this.getTargetShow(cinemaInfo);
      if (!targetShow) {
        return;
      }
      this.logger.infoSave("出票前获取电影放映信息", { targetShow });
      cinemaInfo.targetShow = targetShow;
      this.cinemaInfo = cinemaInfo; // 供 offerManage.buildSuccessResponse 透传，写入 third_party_ids（跨订单复用）
      return cinemaInfo;
    } catch (error) {
      this.logger.errorSave("获取购票前的影院信息异常", formatErrInfo(error));
    }
  }

  // 获取城市影院列表
  async getCityCinemaList() {
    try {
      const { api_version } = this;
      let params = {};
      this.logger.info("获取城市影院列表参数", params);
      const res = await this.appApi.getCinemaList(params);
      this.logger.info("获取城市影院列表返回", res);
      let cityCinemaList = [];
      if (api_version === "3.0C") {
        cityCinemaList = res.data || [];
        cityCinemaList = cityCinemaList.map(item => ({
          ...item,
          cityName: item.cityInfoDTO.cityName,
          cinemaList: item.cinemaResultDTOList.map(itemA => ({
            ...itemA,
            cinemaId: itemA.cinemaId,
            cinemaName: itemA.cinemaName,
            cinemaCode: itemA.cinemaCode
          }))
        }));
      } else if (api_version === "C") {
        cityCinemaList = res.data?.resultDOList || [];
        cityCinemaList = cityCinemaList.map(item => ({
          cityName: item.cityInfo.chName,
          cinemaList: item.cinemas.map(itemA => ({
            ...itemA,
            cinemaId: itemA.id,
            cinemaName: itemA.name,
            cinemaCode: itemA.unifiedCode
          }))
        }));
      }
      if (!cityCinemaList?.length) {
        this.logger.errorSave("获取城市影院列表为空");
        return;
      }
      return cityCinemaList;
    } catch (error) {
      this.logger.errorSave("获取城市影院列表异常", formatErrInfo(error));
    }
  }

  // 获取全部城市影院列表
  getTargetCityCinemas(cityCinemaList) {
    return cityCinemaList.map(item => item.cinemaList)?.flat() || [];
  }

  // 获取目标影院
  getTargetCinemaInfo(cinemaCode, cinemaList) {
    let targetCinema = cinemaList.find(
      item => cinemaCode && item.cinemaCode == cinemaCode
    );
    if (!targetCinema) {
      targetCinema = getTargetCinemaCommon({
        app_name: this.appFlag,
        plat_cinema_code: cinemaCode,
        cinema_list: cinemaList
      });
    }
    return targetCinema;
  }

  // 获取目标影片信息
  getTargetMovie(movieData, filmName) {
    // 全字匹配
    let movieInfo = getMovieInfoFromFilmName({
      filmName: filmName,
      movieData: movieData?.map(item => ({
        ...item,
        filmName: item.filmName
      }))
    });
    if (!movieInfo) {
      // 模糊匹配
      this.logger.warn("全字匹配目标影片信息失败", { movieData, filmName });
    }
    return movieInfo;
  }

  // 影院指定卡相关处理(根据可用卡调整登录信息顺序)
  async cinemaLinkCardHandle(cinemaInfo, cardQuanManage) {
    const { ticket_num, supplier_end_price, app_name } = this.order;
    try {
      if (cinemaInfo.cinemaCode) {
        let isUseQuan = this.offerRule?.offer_type == "1";
        let auto_quan_info;
        if (this.offerRule?.offer_type != "1") {
          const ruleInfo = getOfferRuleById(this.offerRule.offer_rule_id);
          if (ruleInfo) {
            const { autoUseQuanStatus, autoUseQuanPrice, auto_quan_value } =
              ruleInfo;
            if (
              autoUseQuanStatus === "1" &&
              supplier_end_price > autoUseQuanPrice &&
              auto_quan_value
            ) {
              auto_quan_info = await cardQuanManage.getQuanInfo(
                auto_quan_value,
                app_name
              );
            }
          }
        }
        // 非固定报价或者灵活用券时按照卡券优先排序登录信息
        if (!(isUseQuan || auto_quan_info)) {
          const usableCards = await this.getUsableCardList(
            cinemaInfo.cinemaCode,
            ticket_num
          );
          if (usableCards?.length) {
            cinemaInfo.usableCardList = usableCards; // 赋值可用卡列表
            let cardLinkMobile = usableCards.map(item => item.mobile);
            // 根据可用卡调整登录信息顺序
            this.currentParamsList = this.currentParamsList.sort((a, b) => {
              if (
                cardLinkMobile.includes(a.mobile) &&
                !cardLinkMobile.includes(b.mobile)
              ) {
                return -1; // a靠前
              }
              if (
                !cardLinkMobile.includes(a.mobile) &&
                cardLinkMobile.includes(b.mobile)
              ) {
                return 1;
              }
              return 0;
            });
          }
          this.logger.infoSave("登录信息按照可用卡列表排序后", {
            currentParamsList: this.currentParamsList
          });
        } else {
          let quan_flag =
            this.offerRule?.quan_flag || auto_quan_info?.quan_flag;
          let quan_value =
            this.offerRule?.quan_value || auto_quan_info?.quan_value;
          const sortMobileList =
            await cardQuanManage.getSortPhoneByQuanTypeList(
              this.appFlag,
              quan_flag,
              quan_value,
              ticket_num
            );
          if (sortMobileList?.length) {
            this.currentParamsList = this.currentParamsList.sort((a, b) => {
              // 获取 a.mobile 在 sortMobileList 中的索引（不存在则返回 -1）
              const indexA = sortMobileList.indexOf(a.mobile);
              // 获取 b.mobile 在 sortMobileList 中的索引
              const indexB = sortMobileList.indexOf(b.mobile);

              // 规则1：a存在且b不存在 → a排前面
              if (indexA !== -1 && indexB === -1) return -1;

              // 规则2：a不存在且b存在 → b排前面
              if (indexA === -1 && indexB !== -1) return 1;

              // 其他情况：保持原顺序
              return 0;
            });
            this.logger.infoSave("登录信息按照可用券数量关联手机号排序后", {
              currentParamsList: this.currentParamsList,
              sortMobileList
            });
          }
        }
      }
    } catch (error) {
      this.logger.errorSave("影院指定卡相关处理异常", formatErrInfo(error));
    }
  }

  // 获取影院可用会员卡
  async getUsableCardList(cinemaCode, ticket_num) {
    const { appFlag } = this;
    try {
      // 获取已维护的卡列表
      const res = await svApi.queryCardList({
        app_name: appFlag,
        rule: rule,
        status: "1",
        isNeedTotalNum: 0,
        queryFields:
          "card_num,card_id,balance,mobile,card_discount,linkCinemaIds,use_limit_day,use_limit_month,daily_usage,monthly_usage,usage_date"
      });
      let list = res.data.cardList || [];
      // 对卡列表进行可用过滤处理
      return this.filterUsableCardList(list, ticket_num, cinemaCode);
    } catch (error) {
      this.logger.errorSave("获取会员卡维护列表异常", formatErrInfo(error));
    }
  }
  // 过滤可用卡
  filterUsableCardList(list, ticket_num, cinemaCode) {
    list = list.map(item => ({
      ...item,
      // 使用日非当天的就是0
      daily_usage:
        item.usage_date !== getCurrentDay() ? 0 : item.daily_usage || 0,
      // 使用日非当月的就是0
      month_usage: !isDateInCurrentMonth(item.usage_date)
        ? 0
        : item.monthly_usage || 0
    }));
    this.logger.infoSave("获取该影院已维护会员卡列表返回", { list });

    // 获取该影院的可用手机号列表
    let useMobileList = orderLogins(this.order, !this.order.need_unsplit_login)
      .filter(
        item => item.app_name === this.appFlag && item.mobile && item.session_id
      )
      .map(item => item.mobile);
    // 根据可用手机号对卡列表进行过滤
    let cardListByMobile = list.filter(item =>
      useMobileList.includes(item.mobile)
    );
    this.logger.infoSave("根据可用手机号对卡列表进行过滤", {
      useMobileList,
      cardListByMobile: cardListByMobile.map(item => item.card_num)
    });

    // 根据当天及当月出票量限制进行过滤
    let cardListLimit = cardListByMobile.filter(item => {
      const { use_limit_day, use_limit_month, daily_usage, month_usage } = item;
      if (!use_limit_day && !use_limit_month) return true;
      return (
        (use_limit_day ? ticket_num <= use_limit_day - daily_usage : true) &&
        (use_limit_month ? ticket_num <= use_limit_month - month_usage : true)
      );
    });
    this.logger.infoSave("根据当天及当月出票量限制过滤后", {
      cardListLimit: cardListLimit.map(item => item.card_num)
    });

    // 根据影院指定卡进行过滤
    let useCanCardList = cardListLimit.filter(item => {
      return !item.linkCinemaIds
        ? true
        : item.linkCinemaIds.split(",").some(itemA => itemA == cinemaCode);
    });
    // 设置指定影院的卡优先
    useCanCardList = useCanCardList.sort((a, b) => {
      if (a.linkCinemaIds && !b.linkCinemaIds) return -1;
      if (!a.linkCinemaIds && b.linkCinemaIds) return 1;
      return 0;
    });
    this.logger.infoSave("根据制定影院对卡列表进行过滤", {
      useCanCardList: useCanCardList.map(item => item.card_num)
    });
    return useCanCardList;
  }
  // 获取影院放映信息
  async getMoviePlayInfo({ cinemaCode, cinemaId }) {
    try {
      const { api_version } = this;
      let params = {
        cinemaCode,
        cinemaId,
        pageNo: 1,
        pageSize: 1000,
        platForm: 5
      };
      this.logger.infoSave("获取电影放映信息参数", params);
      // 仅幸福蓝海：后台查询链静默，避免上游限流时逐条弹窗；其它系列保持原行为
      const silentCfg = isResilienceApp(this.appFlag) ? { silent: true } : {};
      let res = await this.appApi.getMoviePlayInfo(params, silentCfg);
      // this.logger.infoSave("获取电影放映信息返回", res);
      let movie_data = [];
      if (api_version === "3.0C") {
        movie_data = res.data?.items || [];
      } else if (api_version === "C") {
        movie_data = res.data?.hitFilmResultDOList || [];
      }
      let upcomingFilm = [];
      try {
        let res1 = await this.appApi.getUpcomingFilm(params, silentCfg);
        if (api_version === "3.0C") {
          upcomingFilm = res1.data?.items || [];
          upcomingFilm = upcomingFilm.filter(
            item => item.upcomingOrPreSell == "0"
          );
        } else if (api_version === "C") {
          upcomingFilm = res1.data?.upComingFilmResultDOList || [];
          upcomingFilm = upcomingFilm.filter(
            item => item.upcomingOrPresell == "0"
          );
        }
      } catch (error) {
        this.logger.errorSave(
          "获取预售电影放映信息返回异常",
          formatErrInfo(error)
        );
      }
      movie_data = movie_data.concat(upcomingFilm);
      if (api_version === "3.0C") {
        movie_data = movie_data.map(item => ({
          ...item,
          filmName: item.filmName,
          filmId: item.id
        }));
      } else if (api_version === "C") {
        movie_data = movie_data.map(item => ({
          ...item,
          filmName: item.name,
          filmId: item.id
        }));
      }
      if (!movie_data?.length) {
        this.logger.errorSave("获取电影放映信息返回空");
        return;
      }
      return movie_data;
    } catch (error) {
      this.logger.errorSave("获取电影放映信息异常", formatErrInfo(error));
    }
  }
  // 获取电影放映场次
  async getMoviePlayTime(cinemaInfo) {
    const { cinemaCode, cinemaId, filmId, showDate } = cinemaInfo;
    const { api_version } = this;
    this._lastPlayTimeError = null;
    try {
      let params = {
        cinemaCode,
        cinemaId,
        filmId,
        updateNode: "date"
      };
      if (api_version === "3.0C") {
        params.featureDate = showDate;
      }
      this.logger.info("获取电影放映场次参数", params);
      // 报价重试密集时复用同场次结果（默认 90 秒）；出票链路 forceFresh 跳过缓存与合并
      const cacheKey = buildShowTimeKey({
        app_name: this.appFlag,
        cinemaCode,
        cinemaId,
        filmId,
        showDate
      });
      let lastRes = null;
      const resilient = isResilienceApp(this.appFlag);
      const silentCfg = resilient ? { silent: true } : {};
      const moviePlayTime = await getShowTimeWithCache(
        cacheKey,
        async () => {
          const res = await this.appApi.getMoviePlayTime(params, silentCfg);
          lastRes = res;
          let list = [];
          if (api_version === "3.0C") {
            list = res.data?.planList || [];
          } else if (api_version === "C") {
            let filmList = res.data?.filmList || [];
            let showList =
              filmList.find(item => item.id == filmId)?.showList || [];
            list = showList.find(item => item.dayStr == showDate)?.plist || [];
          }
          return list;
        },
        // 仅幸福蓝海使用场次短缓存；其它系列 forceFresh 直接透传，行为不变
        { forceFresh: !resilient || !!cinemaInfo.forceFresh }
      );

      if (!moviePlayTime?.length) {
        this.logger.errorSave("获取电影放映场次返回空");
        if (lastRes) this.logger.infoSave("获取电影放映场次返回", lastRes);
      }
      return moviePlayTime;
    } catch (error) {
      // 标记本次为上游/请求异常：getTargetShow 据此跳过「前一日」补查
      this._lastPlayTimeError = error;
      this.logger.errorSave("获取电影放映场次异常", formatErrInfo(error));
      return [];
    }
  }

  // 获取目标场次
  async getTargetShow(cinemaInfo, retryNextDay = true) {
    this._lastPlayTimeError = null;
    try {
      const showList = await this.getMoviePlayTime(cinemaInfo);
      const targetShow = this._findTargetShow(showList);

      if (targetShow) {
        return targetShow;
      }

      // 上游异常（限流/超时）时不再查前一日：补查必然失败，只会让请求量翻倍
      // 仅幸福蓝海启用；其它辰星系列保持原有补查逻辑
      if (
        retryNextDay &&
        this._lastPlayTimeError &&
        isResilienceApp(this.appFlag)
      ) {
        this.logger.warnSave("场次接口异常，跳过前一日补查", {
          error: formatErrInfo(this._lastPlayTimeError),
          cinemaInfo
        });
        return;
      }

      if (retryNextDay) {
        this.logger.warn("当日场次未匹配，尝试次日场次", { cinemaInfo });
        return this.getTargetShow(
          {
            ...cinemaInfo,
            showDate: getPreviousDay(cinemaInfo.showDate)
          },
          false
        );
      }
      this.logger.errorSave("匹配影片放映场次失败", { showList, cinemaInfo });
    } catch (error) {
      this.logger.errorSave("场次匹配异常", formatErrInfo(error));
    }
  }

  // 匹配目标场次
  _findTargetShow(showList) {
    const { hall_name, show_time } = this.order;
    const MIN_SIMILARITY_THRESHOLD = 3;
    let targetShowList = showList.filter(
      item => +new Date(item.startTime) === +new Date(show_time)
    );

    if (targetShowList.length === 0) return;
    if (targetShowList.length === 1) return targetShowList[0];

    // 多场次按厅名相似度排序
    targetShowList = targetShowList.map(item => ({
      ...item,
      ...findMostRepeatedChars(item.hallName, hall_name, "hall_name")
    }));

    targetShowList.sort((a, b) => (b.similarity || 0) - (a.similarity || 0));

    this.logger.infoSave("多场次匹配结果", {
      bestMatch: targetShowList[0],
      similarityThreshold: MIN_SIMILARITY_THRESHOLD
    });
    if (targetShowList[0]?.totalRepeated >= MIN_SIMILARITY_THRESHOLD) {
      return targetShowList[0];
    }
  }

  // ==================== 第三方 ID 缓存复用 ====================

  /**
   * 查询第三方 ID 缓存（跨订单复用）
   * 按 app_name + cinema_code + film_name + show_time 查询 N 天内的报价记录（N 由字典表配置，默认 7 天）
   * @returns {Promise<Object|null>} 缓存的第三方 ID 集合，未命中或异常返回 null
   */
  async tryGetCachedThirdPartyIds() {
    try {
      const { app_name, cinema_code, film_name, show_time } = this.order;
      // 本地进程内 LRU 缓存（6 小时 TTL、容量 2000，参数由字典表配置）
      // 命中本地缓存直接返回，省掉对后端的 HTTP 调用；未命中再查后端，命中结果写本地缓存
      const { ids, source } = await getCachedThirdPartyIdsWithCache(
        { app_name, cinema_code, film_name, show_time },
        () =>
          svApi.getCachedThirdPartyIds({
            app_name,
            cinema_code,
            film_name,
            show_time
          })
      );
      this.cacheSource = source; // 1=本地命中, 2=远端命中, 0=未命中
      return ids;
    } catch (error) {
      this.logger.errorSave("查询第三方ID缓存异常", {
        error: formatErrInfo(error)
      });
      this.cacheSource = 0;
      return null;
    }
  }

  /**
   * 用缓存的 ID 构造 cinemaInfo（跳过城市/影院/影片查询链）
   * chenxing 字段为驼峰：cinemaId / filmId
   * @param {Object} cachedIds - 缓存的第三方 ID 集合
   * @returns {Object|null} cinemaInfo，缺少关键字段时返回 null
   */
  buildCinemaInfoFromCache(cachedIds) {
    if (!cachedIds?.cinemaId) return null;
    const { cinema_name, show_time } = this.order;
    return {
      cinemaId: cachedIds.cinemaId,
      cinemaCode: this.order.cinema_code,
      cinemaName: cinema_name,
      filmId: cachedIds.filmId || null,
      showDate: show_time.split(" ")[0],
      _fromCache: true
    };
  }

  /**
   * 命中缓存后仅实时查询场次（场次时效性强，不复用）
   * 复用 getTargetShow 逻辑，失败返回 false 触发回退
   * @param {Object} cinemaInfo - 已填充 ID 的 cinemaInfo
   * @returns {Promise<boolean>} 场次匹配成功返回 true
   */
  async fillShowInfoFromApi(cinemaInfo) {
    try {
      if (!cinemaInfo.cinemaId || !cinemaInfo.filmId) return false;
      const targetShow = await this.getTargetShow(cinemaInfo);
      if (!targetShow) return false;
      cinemaInfo.targetShow = targetShow;
      return true;
    } catch (error) {
      this.logger.errorSave("缓存命中后实时查询场次异常", {
        error: formatErrInfo(error)
      });
      return false;
    }
  }
}
