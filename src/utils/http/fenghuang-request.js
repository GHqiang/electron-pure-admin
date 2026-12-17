import { dualRun } from "@/common/core/dualPolicy";
import { attachTracking } from "@/common/networkMonitor";
import axios from "axios";
import { ElMessage } from "element-plus";
import { GET_APP_INFO } from "@/common/constant";
import { APP_API_OBJ } from "@/common/index";
// 统一日志类
import Logger from "@/common/logger";

import {
  getCinemaLoginInfoList,
  sendWxPusherMessage,
  formatErrInfo
} from "@/utils/utils";
import { handleNetworkRetry } from "./retry-helper";
import { getServerBaseUrl } from "@/common/serverHost";
import { md5 } from "./crypto"; // 从原代码中提取的 MD5 函数（见下文）
window.md51 = md5;
// 机器登录用户信息
import { platTokens } from "@/store/platTokens";
const {
  userInfo: { user_id, rule }
} = platTokens();

// MTOP 配置
const MTOP_CONFIG = {
  baseURL: "https://mtop.yuekeyun.com",
  //  ("waptest" === r.subDomain ? "4272" : "12574478")
  jsv: "2.4.12",
  appKey: "12574478",
  version: "1.0", // 默认 API 版本
  subVersion: "2.0", // 默认 API 版本
  useSign: true // 是否启用签名
};

// 获取bx-ua及bx-umidtoken
const getumidToken = () => {
  return new Promise((resolve, reject) => {
    const { use: a } = window.AWSC || {};
    const i = new Promise(e => {
      if (!a) return e("");
      try {
        a("um", (t, n) => {
          "loaded" === t
            ? n.init(
                {
                  appName: "lark-cinemaprod",
                  serviceLocation: "cn"
                },
                (t, n) => {
                  e(("success" === t && n.tn) || "");
                }
              )
            : e("");
        });
      } catch (t) {
        e("");
      }
    });

    const o = new Promise(e => {
      if (!a) return e("");
      try {
        a("uab", (t, n) => {
          if ("loaded" === t) {
            const t = n.getUA();
            e(t || "");
          } else {
            e("");
          }
        });
      } catch (t) {
        e("");
      }
    });

    Promise.all([i, o])
      .then(e => {
        let [t, n] = e;
        resolve({
          umidToken: t || "",
          ua: n || ""
        });
      })
      .catch(() => {
        resolve({
          umidToken: "",
          ua: ""
        });
      });
  });
};

// 不走代理的url列表
const noProxyUrlList = [
  "cinema.citycinemas" // 调试时可注释
  // "authn.refresh",
  // "cinemafilms.get"
  // "film.cinemafilms"
  // "schedule.filmschedules",
  // "seat.scheduleseats.get",
  // "seat.scheduleseats.lock",
  // "seat.scheduleseatprices.get",
  // "card.membercards.get",
  // "coupon.mycoupon.get",
  // "order.ticketorder.settle",
  // "order.ticketorderpromo.settle",
  // "order.detail.get",
  // "seat.scheduleseats.unlock",
  // "coupon.mycoupon.bindcoupon"
];
// 是否不需要代理
const checkUrlNoNeedProxy = url => {
  return noProxyUrlList.some(item => url?.toLowerCase().includes(item));
};

// 允许重试的接口白名单（仅查询类 MTOP 接口）
const retryWhitelist = [
  "citycinemas.get", // 影院列表
  "cinemafilms.get", // 电影信息
  "filmschedules.get", // 场次信息
  "scheduleseats.get", // 座位信息
  "scheduleseatprices.get", // 座位价格
  "membercards.get", // 会员卡列表
  "membercarddetail.get", // 会员卡详情
  "mycoupon.get", // 优惠券列表
  "order.detail.get", // 订单详情
  "orders.get" // 订单列表
];
// 检查接口是否允许重试
const checkUrlCanRetry = url => {
  return retryWhitelist.some(item => url?.toLowerCase().includes(item));
};

const urlObj = {
  "mtop.alipic.lark.cinema.citycinemas.get":
    "mtop.alipic.lark.cinema.cityCinemas.get",
  "mtop.alipic.lark.account.authn.refresh":
    "mtop.alipic.lark.account.authn.refresh",
  "mtop.alipic.lark.combo.common.get": "mtop.alipic.lark.combo.common.get",
  "mtop.alipic.lark.card.membercards.get":
    "mtop.alipic.lark.card.memberCards.get",
  "mtop.alipic.lark.film.cinemafilms.get":
    "mtop.alipic.lark.film.cinemaFilms.get",
  "mtop.alipic.lark.schedule.filmschedules.get":
    "mtop.alipic.lark.schedule.filmSchedules.get",
  "mtop.alipic.lark.seat.scheduleseats.get":
    "mtop.alipic.lark.seat.scheduleSeats.get",
  "mtop.alipic.lark.seat.scheduleseats.lock":
    "mtop.alipic.lark.seat.scheduleSeats.lock",
  "mtop.alipic.lark.order.ticketorder.settle":
    "mtop.alipic.lark.order.ticketOrder.settle",
  "mtop.alipic.lark.order.ticketorder.create":
    "mtop.alipic.lark.order.ticketOrder.create",
  "mtop.alipic.lark.order.detail.get": "mtop.alipic.lark.order.detail.get",
  "mtop.alipic.lark.order.order.cancel": "mtop.alipic.lark.order.order.cancel",
  "mtop.alipic.lark.coupon.mycoupon.get":
    "mtop.alipic.lark.coupon.myCoupon.get",
  "mtop.alipic.lark.seat.scheduleseatprices.get":
    "mtop.alipic.lark.seat.scheduleSeatPrices.get",
  "mtop.alipic.lark.order.ticketorderpromo.settle":
    "mtop.alipic.lark.order.ticketOrderPromo.settle",
  "mtop.alipic.lark.seat.scheduleseats.unlock":
    "mtop.alipic.lark.seat.scheduleSeats.unlock",
  "mtop.alipic.lark.order.orders.get": "mtop.alipic.lark.order.orders.get",
  "mtop.alipic.lark.card.membercarddetail.get":
    "mtop.alipic.lark.card.membercarddetail.get"
};
// 获取url
const getUrl = (token, sid, url, params) => {
  const { version, subVersion, jsv, appKey } = MTOP_CONFIG;
  // console.log(token, url, params);
  let signToken = token.split(";")?.[0]?.split("_")[0];
  let t = new Date().getTime();
  // 生成请求签名
  let signStr =
    signToken + "&" + t + "&" + appKey + "&" + JSON.stringify(params);
  let sign = md5(signStr);
  let api = urlObj[url.replace("/fenghuang/", "")];
  let path = `${url}/${version}/${subVersion}/?jsv=${jsv}&appKey=${appKey}&t=${t}&sign=${sign}&c=${token}&v=${version}&type=originaljson&dataType=json&timeout=20000&url=${api}&api=${api}`;
  const noSidUrlList = ["authn.refresh", "citycinemas.get"];
  if (sid && !noSidUrlList.some(item => url.includes(item))) {
    path = path + `&sid=${sid}`;
  }
  path = path + `&_bx-m=1`;
  return path;
};

const createAxios = ({ app_name, login, timeout = 20 }) => {
  let logger = new Logger({ logType: 4 });
  // 创建axios实例
  const instance = axios.create({
    //   baseURL: process.env.VITE_API_BASE_URL,
    baseURL: "",
    timeout: timeout * 1000,
    withCredentials: true
  });
  const NODE_ENV = process.env.NODE_ENV;
  const IS_DEV = NODE_ENV === "development";
  let tokenC = "",
    ua = "",
    umidToken = "",
    newSidObj = {},
    newTidObj = {};

  logger.init({
    plat_name: "",
    app_name,
    order_number: ""
  });
  // 在文件顶部添加会话请求队列
  const sessionRefreshQueue = new Map();
  // 获取新的sid
  const getNewSid = async config => {
    // 使用 config.tid 而不是全局 tid 变量

    const currentMobile = config.mobile;

    // 生成队列标识（APP+手机号）
    const queueKey = `${app_name}_${currentMobile}`;

    // 如果已有续期请求在进行，直接等待结果
    if (sessionRefreshQueue.has(queueKey)) {
      return sessionRefreshQueue.get(queueKey);
    }

    // 创建新的续期请求
    const refreshPromise = (async config => {
      const currentTid = config.tid;
      const currentSid = config.sid;
      try {
        // logger.infoSave("发起新的SID续期请求", {
        //   app_name,
        //   mobile: currentMobile,
        //   tid: currentTid,
        //   sid: currentSid,
        //   url: config.url
        // });

        if (login && currentTid && !login.isAllowedTid?.(currentTid)) {
          throw new Error("loginPlatformMap 拦截未授权刷新令牌");
        }
        const sidRes = await (login ? login.api() : APP_API_OBJ[app_name]).authRefresh({
          refreshToken: currentTid
          // refreshToken: "21535bd8e2a04628aaec270011f3482e"
        });

        logger.infoSave("新的SID续期结果", sidRes);
        // 更新会话缓存
        if (sidRes?.accessToken && sidRes?.refreshToken) {
          const newSid = sidRes.accessToken;
          const newTid = sidRes.refreshToken;
          const mobile = config.mobile;

          if (!login || login.allowRefreshed?.({ mobile, session_id: newSid, tid: newTid })) {
            // 确保只更新对应手机号的会话
            newSidObj[mobile] = newSid;
            newTidObj[mobile] = newTid;
            newTidObj[mobile + "_UpdateTime"] = +new Date();
          } else {
            throw new Error("loginPlatformMap 刷新返回账号不在允许集合");
          }
          // console.log("newSidObj", newSidObj);
          // console.log("newTidObj", newTidObj);
          // logger.infoSave("更新会话缓存", {
          //   app_name,
          //   mobile,
          //   newSid,
          //   newTid
          // });
        }

        return sidRes;
      } catch (error) {
        // console.log("error", error);
        logger.errorSave("SID续期请求失败", {
          error: error.message || error,
          mobile: currentMobile,
          tid: currentTid,
          sid: currentSid,
          app_name
        });
        if (formatErrInfo(error).includes("登录失效")) {
          let app_label = GET_APP_INFO(app_name).app_label;
          ElMessage.warning(`${app_label}登录失效，请重新设置登录信息`);
          sendWxPusherMessage({
            msgType: 1,
            app_name: app_label,
            expirePhone: currentMobile,
            transferTip: `${app_label}登录失效，请检查登录信息维护`
          });
        }
        if (error?.message?.startsWith("loginPlatformMap")) throw error;
        // throw error;
      } finally {
        // 无论成功失败都清理队列
        sessionRefreshQueue.delete(queueKey);
        logger.logUpload();
      }
    })(config);

    // 加入队列
    sessionRefreshQueue.set(queueKey, refreshPromise);
    return refreshPromise;
  };

  // 请求拦截器
  instance.interceptors.request.use(
    async config => {
      login?.check(config);
      config.headers["Content-Type"] = "application/x-www-form-urlencoded";
      // 仅处理 MTOP 请求（路径以 /fenghuang 开头）
      if (!config.url.startsWith("/fenghuang")) return config;

      if (!tokenC && !config.url.includes("cinema.citycinemas.get")) {
        // 此处是为了更新newToken
        try {
          await (login ? login.api() : APP_API_OBJ[app_name]).getCinemaList({});
        } catch (error) {
          console.error("获取影院列表失败", error);
        }
      }
      let targetLoginList = (login ? login.rows() : getCinemaLoginInfoList()).filter(
        item => item.app_name === app_name && item.mobile && item.session_id
      );
      // 登录标识：larkSid
      // e6b99a4fe34244d680a8e57ae79eff3b
      config.sid = config.__selectedSid || targetLoginList?.[0]?.session_id || "";
      config.tid = config.__selectedTid || targetLoginList?.[0]?.tid || "";
      if (config.data?.fenghuangToken) {
        config.sid = config.data?.fenghuangToken;
        config.tid = targetLoginList.find(
          itemA => itemA.session_id === config.sid
        )?.tid;
        delete config.data.fenghuangToken;
      }
      // console.log('config.sid', config.sid, targetLoginList)
      config.tidUpdateTime = targetLoginList.find(
        itemA =>
          itemA.session_id === config.sid ||
          (config.mobile && itemA.mobile === config.mobile)
      )?.update_time;
      if (config.tidUpdateTime) {
        config.tidUpdateTime = +new Date(config.tidUpdateTime);
      }
      // console.log('tidUpdateTime', config.tidUpdateTime)
      if (!config.mobile) {
        // 每个登录信息的tid不会变的
        config.mobile = targetLoginList.find(
          itemA =>
            (config.tid && itemA.tid === config.tid) ||
            (config.sid && itemA.session_id === config.sid)
        )?.mobile;
      } else {
        // console.warn("重试的请求", config);
      }
      const mobile = config.mobile;
      // console.log('newTidObj', newTidObj, 'mobile', mobile, config.tidUpdateTime)
      // 如果对应的手机号的token有新的直接获取新的
      const refreshedIsNewer =
        !config.tidUpdateTime ||
        newTidObj[mobile + "_UpdateTime"] > config.tidUpdateTime;
      if (mobile && newSidObj[mobile] && refreshedIsNewer) {
        config.sid = newSidObj[mobile];
      }
      if (mobile && newTidObj[mobile] && refreshedIsNewer) {
        config.tid = newTidObj[mobile];
      }
      if (config.sid) config.__selectedSid = config.sid;
      if (config.tid) config.__selectedTid = config.tid;
      // 保存原始参数和原始URL
      if (!config.originalData) {
        config.originalData = {
          ...config.data,
          channelCode: GET_APP_INFO(app_name)?.channelCode,
          leaseCode: GET_APP_INFO(app_name)
            ?.channelCode?.split("_")?.[0]
            ?.toLowerCase()
        };
      }
      let params = config.originalData;
      if (!config.originalUrl) {
        config.url = getUrl(tokenC, config.sid, config.url, params);
        config.originalUrl = config.url;
      }

      const uidRes = await getumidToken();
      // console.log("uidRes", uidRes);
      ua = uidRes?.ua;
      umidToken = uidRes?.umidToken;
      if (config.sid) {
        config.headers["fenghuangtoken"] = config.sid;
        config.headers["bx-ua"] = ua;
        config.headers["bx-umidtoken"] = umidToken;
      }
      config.headers["x-tap"] = "wx";
      config.headers["x-xweb_xhr"] = "1";
      // 该字段必须，否则会报“小程序访问未授权”(这里需要注意下是否每个小程序会不一样)
      // 可从抓包请求头里找referer字段(23不确定是从哪来的，appId可随便找个借口看请求头里referer字段中间部分)
      config.headers["referer-url"] =
        `https://servicewechat.com/${GET_APP_INFO(app_name)?.appId}/page-frame.html`;

      // 默认都走代理，白名单不走代理
      let isNoProxy = checkUrlNoNeedProxy(config.url);
      if (isNoProxy) {
        config.headers["Is-No-Proxy"] = 1;
      }
      config.headers["APP-NAME"] = app_name;
      config.headers["USER-ID"] = user_id;
      config.headers["RULE"] = rule;

      if (config.method === "get") {
        config.params = params;
      } else {
        config.data = { data: JSON.stringify(params) };
      }

      // 生产环境不会跨域（分片端口，8-17 弹窗根治）
      config.url = IS_DEV
        ? config.url.replace("fenghuang", "svpi/fenghuang-ser")
        : getServerBaseUrl(config.originalUrl) +
          "/fenghuang-ser" +
          config.originalUrl.slice(10);

      config.responseType = "arraybuffer";

      if (dualRun) login?.check(config);
      return config;
    },
    error => {
      return Promise.reject(error);
    }
  );

  // 响应拦截器
  instance.interceptors.response.use(
    async response => {
      // 对响应进行统一处理
      const headers1 = response.headers; // 响应头
      let data = response.data;
      let config = response.config;
      // console.log("headers1===>", headers1);
      // console.log("config===>", config);

      try {
        const decoder = new TextDecoder("utf-8");
        const jsonStr = decoder.decode(data);
        // data = data.toString("utf-8");
        // console.log("data===>1", jsonStr);
        data = JSON.parse(jsonStr);
      } catch (error) {
        console.warn("json解析失败==>", error);
      }
      // console.log("data===>", data);

      let isError =
        response.config.url.indexOf("/fenghuang-ser/") !== -1 &&
        !data?.ret?.[0]?.includes("SUCCESS::调用成功");

      if (isError) {
        let errReason = data?.data?.bizMsg || data?.ret?.[0];
        console.error(
          "失败原因",
          errReason,
          config.retryCount,
          config.sid,
          config.tid
        );
        // 刷新接口的刷新令牌过期（需要重新登录抓包维护该值tid）
        if (
          errReason === "FAIL_BIZ_INVALID_REFRESH_TOKEN::令牌过期" &&
          config.url.includes("authn.refresh")
        ) {
          let app_label = GET_APP_INFO(app_name).app_label;
          // console.warn(
          //   "tid不会过期，只会app_name的tid用混之后会出现这个报错",
          //   app_name,
          //   app_label
          // );
          return Promise.reject(`${app_label}登录失效`);
        }
        let isRetryCount = !config.retryCount || config.retryCount < 3;
        if (["FAIL_SYS_SESSION_EXPIRED::Session过期"].includes(errReason)) {
          if (isRetryCount && !config.url.includes("authn.refresh")) {
            config.retryCount = (config.retryCount || 0) + 1;
            await getNewSid(config);
            // 重新生成接口url(主要是sign签名和参数有关)
            config.url = config.originalUrl.split("/1.0/")[0];
            config.originalUrl = "";
            // 这里会重新走响应拦截流程
            return instance(config);
          } else {
            logger.errorSave("Session过期无法续期", {
              retryCount: config.retryCount,
              mobile: config.mobile,
              url: config.url,
              sid: config.sid,
              tid: config.tid
            });
            logger.logUpload();
          }
        }
        if (
          isRetryCount &&
          [
            "FAIL_SYS_TOKEN_EMPTY::令牌为空",
            "FAIL_SYS_TOKEN_ILLEGAL::非法令牌",
            "FAIL_SYS_TOKEN_EXOIRED::令牌过期"
          ].includes(errReason)
        ) {
          if (data?.c) {
            console.warn("填充token令牌", data.c);
            tokenC = data.c; // 更新token
            // 重新生成接口url(主要是sign签名和参数有关)
            config.url = config.originalUrl.split("/1.0/")[0];
            config.originalUrl = null;
            // 这里会重新走响应拦截流程
            return instance(config);
          }
        }
        return Promise.reject(data);
      }
      return data?.data;
    },
    async error => {
      const config = error.config;

      // 网络错误自动重试逻辑（仅白名单接口允许重试）
      const retryResult = await handleNetworkRetry(error, config, instance, {
        maxRetries: 3,
        whitelist: retryWhitelist
      });
      if (retryResult) {
        return retryResult;
      }

      // 错误上报逻辑
      console.error("请求失败:", error);
      return Promise.reject(error);
    }
  );

  attachTracking(instance);
  return instance;
};
export default createAxios;
