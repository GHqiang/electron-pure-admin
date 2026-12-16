// src/utils/axiosInstance.js

import axios from "axios";
import { ElMessage } from "element-plus";
import { GET_APP_LIST, GET_APP_INFO } from "@/common/constant";
import {
  getCinemaLoginInfoList,
  sendWxPusherMessage,
  logUpload,
  getCurrentTime,
  formatErrInfo
} from "@/utils/utils";
import { handleNetworkRetry } from "./retry-helper";
// 重试白名单比对对象是"替换占位符之前"的原始模板，由 retry-helper 通过
// config.__originUrl 取用（否则金逸接口永远匹配不上、不会重试）
import {
  JINYI_RETRY_WHITELIST as retryWhitelist,
  buildJinyiRequestUrl,
  resolveJinyiSessionToken
} from "./jinyiUrl.js";

/**
 * 判断是否是网络错误
 */
const isNetworkError = error => {
  return (
    !error.response &&
    Boolean(error.code) && // 确保有错误码
    error.code !== "ECONNABORTED" && // 排除超时错误
    /^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT)$/.test(
      error.code
    )
  );
};

/**
 * 判断是否是超时错误
 */
const isTimeoutError = error => {
  return (
    error.code === "ECONNABORTED" ||
    error.message?.includes("timeout") ||
    error.message?.includes("超时")
  );
};

/** 是否跳过全局错误提示（如报价换座锁座失败） */
const shouldShowErrorMessage = config => !config?.silentError;

const createAxios = ({ app_name, login, timeout = 20 }) => {
  // 创建axios实例
  const instance = axios.create({
    baseURL: "",
    timeout: timeout * 1000
  });

  const NODE_ENV = process.env.NODE_ENV;
  const IS_DEV = NODE_ENV === "development";

  // 请求拦截器
  instance.interceptors.request.use(
    config => {
      login?.check(config);
      // 添加自定义配置标记
      config.__retryCount = config.__retryCount || 0;
      config.__startTime = Date.now();
      // console.log("config.url", config.url);
      if (config.url.indexOf(`/ticket/`) !== -1) {
        // 设置请求类型
        config.headers["Content-Type"] =
          config.method == "post"
            ? "application/x-www-form-urlencoded"
            : "multipart/form-data";

        // 猎人平台接口添加token
        let targetLoginList = (login ? login.rows() : getCinemaLoginInfoList()).filter(
          item => item.app_name === app_name && item.mobile && item.session_id
        );
        let targetInfo = targetLoginList?.[0] || "";
        let token = targetInfo?.session_id || "";
        let currentPhone = targetInfo?.mobile || "";

        let channelCode = GET_APP_INFO(app_name)?.channelCode || "";
        let cinema_id =
          (config.method == "post" ? config.data : config.params)?.cinema_id ||
          "";
        let session_id =
          (config.method == "post" ? config.data : config.params)?.session_id ||
          "";

        // 重试时 params 里的 cinema_id 已在首轮被删除，必须复用首轮解析结果，
        // 否则占位符会被替换成空串、重试请求打到错误地址
        if (config.__resolvedChannelCode !== undefined) {
          channelCode = config.__resolvedChannelCode;
        }
        if (config.__resolvedCinemaId !== undefined) {
          cinema_id = config.__resolvedCinemaId;
        }
        config.__resolvedChannelCode = channelCode;
        config.__resolvedCinemaId = cinema_id;

        if (session_id) {
          if (config.method == "post" && config.data?.session_id) {
            delete config.data.session_id;
          } else if (config.method == "get" && config.params?.session_id) {
            delete config.params.session_id;
          }
          token = session_id;
          // 查找当前 session_id 对应的手机号
          const sessionInfo = targetLoginList.find(
            item => item.session_id == session_id
          );
          if (sessionInfo?.mobile) {
            currentPhone = sessionInfo.mobile;
          }
        }
        // 重试时 params 里的 session_id 已在首轮被删除，必须复用首轮解析出的 token，
        // 否则会回退到"登录列表第一个号"，等于悄悄换号去解锁/算价
        token = resolveJinyiSessionToken({
          sessionIdFromParams: session_id,
          savedToken: config.__session_id,
          fallbackToken: token
        });
        if (!session_id && config.__phone) {
          currentPhone = config.__phone;
        }
        // 保存手机号到 config 中，供响应拦截器使用
        config.__phone = currentPhone;
        config.__session_id = token;
        if (token) {
          config.headers.token = `${token}`;
        }
        if (config.url.includes("cinema_id")) {
          if (config.method == "post" && config.data?.cinema_id) {
            delete config.data.cinema_id;
          } else if (config.method == "get" && config.params?.cinema_id) {
            delete config.params.cinema_id;
          }
        }
        // 始终用"原始模板 + 已解析参数"重建 URL：
        // ① 首轮记录 __originUrl，供重试白名单比对（比对替换前的模板才能命中）
        // ② 重试时从模板重建，避免在已含域名的最终 URL 上再次拼域名
        const rawUrl = config.__originUrl || config.url;
        config.__originUrl = rawUrl;
        config.url = buildJinyiRequestUrl({
          rawUrl,
          channelCode,
          cinemaId: cinema_id,
          isDev: IS_DEV
        });
      }

      return config;
    },
    error => {
      // 处理请求错误
      return Promise.reject(error);
    }
  );

  // 响应拦截器
  instance.interceptors.response.use(
    response => {
      // 对响应进行统一处理
      const data = response.data;
      let whitelistSp = [];

      let isErrorByLieRen =
        response.config.url.indexOf(`/ticket/`) !== -1 &&
        data.msg !== "successfully";

      const isLoginExpired = data.msg?.includes("获取TOKEN超时");
      if (
        isErrorByLieRen &&
        !whitelistSp.some(item => response.config.url.includes(item))
      ) {
        let errMsg = GET_APP_LIST()[app_name] + (data.msg || "请求失败");
        // 报价换座等场景传 silentError，登录失效仍提示
        if (shouldShowErrorMessage(response.config) || isLoginExpired) {
          ElMessage.error(errMsg);
        }

        if (isLoginExpired) {
          ElMessage.warning(
            `${GET_APP_LIST()[app_name]}登录失效，请重新设置登录信息`
          );
          // 直接从 config 中获取之前保存的手机号
          let phone = response?.config?.__phone || "";
          sendWxPusherMessage({
            msgType: 1,
            app_name: GET_APP_LIST()[app_name],
            expirePhone: phone,
            transferTip: `${GET_APP_LIST()[app_name]}登录失效，请检查登录信息维护`
          });
        }
        return Promise.reject(data);
      }

      return data;
    },
    async error => {
      const { response, config } = error;

      // 尝试网络重试（仅白名单接口）
      const retryResult = await handleNetworkRetry(error, config, instance, {
        maxRetries: 2,
        whitelist: retryWhitelist
      });
      if (retryResult) {
        return retryResult;
      }

      // 对HTTP错误码进行处理
      if (response && response.status) {
        switch (response.status) {
          case 401:
            break;
          default:
            if (shouldShowErrorMessage(config)) {
              ElMessage.error(
                `请求错误 ${response.status}: ${error.message || error.msg}`
              );
            }
        }
      } else {
        // 网络错误或超时错误
        logUpload(
          {
            plat_name: "",
            app_name: app_name,
            order_number: "",
            type: ""
          },
          [
            {
              opera_time: getCurrentTime(),
              des: "金逸小程序网络连接异常",
              level: "error",
              info: {
                error: formatErrInfo(error)
              }
            }
          ]
        );

        // 只有特定错误才显示全局提示，重试的错误不显示
        if (
          shouldShowErrorMessage(config) &&
          !isTimeoutError(error) &&
          !isNetworkError(error)
        ) {
          ElMessage.error("金逸小程序网络连接异常，请稍后再试");
        }
      }

      return Promise.reject(error);
    }
  );

  return instance;
};

export default createAxios;
