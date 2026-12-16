// src/utils/axiosInstance.js

import axios from "axios";
import { ElMessage } from "element-plus";
import {
  sendWxPusherMessage,
  logUpload,
  getCurrentTime,
  formatErrInfo
} from "@/utils/utils";
import { platTokens } from "@/store/platTokens";
import {
  bindPlatformRequestInstance,
  getPlatformRequestCredentials
} from "@/common/core/platformAccounts/requestContext";
const tokens = platTokens();
// 创建axios实例
const instance = axios.create({
  //   baseURL: process.env.VITE_API_BASE_URL,
  baseURL: "",
  timeout: 25 * 1000
});
bindPlatformRequestInstance(instance, "shoutu");

const NODE_ENV = process.env.NODE_ENV;
const IS_DEV = NODE_ENV === "development";

// 请求拦截器
instance.interceptors.request.use(
  config => {
    config.headers["Content-Type"] = "application/x-www-form-urlencoded";
    // 猎人平台接口添加token
    const accountId = config.__platformAccount;
    const creds = accountId
      ? getPlatformRequestCredentials("shoutu", config)
      : null;
    if (accountId && (!creds?.token || (!config.url.startsWith("/seller-api") && !creds.subToken))) {
      return Promise.reject(new Error(`守兔平台账号 ${accountId} 凭据缺失`));
    }
    const token = (creds ? creds.token : tokens.shoutuToken) || "";
    const subToken = creds
      ? creds.subToken || ""
      : localStorage.getItem("shoutuPlatSubToken");
    // console.log("tokens.shoutuToken", token, subToken);

    if (token) {
      if (config.url.startsWith("/seller-api")) {
        config.headers["X-Token"] = token;
      } else {
        config.headers["Token"] = subToken;
      }
    }
    let baseURL = config.url.startsWith("/seller-api")
      ? "http://moviepc.taototo.cn"
      : "https://seller.taototo.cn";
    // 生产环境不会跨域
    config.url = IS_DEV ? config.url : baseURL + config.url;
    // console.log('请求config', config)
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
    // let whitelistSp = ['/sp/order', '/sp/unlock']
    let whitelistSp = [];
    const checkCode = () => {
      if (response.config.url.includes("yp-api/")) {
        return data.code !== 200;
      } else {
        return data.code != 1;
      }
    };
    if (
      checkCode() &&
      !whitelistSp.some(item => response.config.url.includes(item))
    ) {
      ElMessage.error(data.info || "请求失败");
      if (data.info?.includes("请重新登录")) {
        sendWxPusherMessage({
          msgType: 1,
          app_name: "守兔平台",
          expirePhone: "机器手机号",
          transferTip: `登录失效，请检查登录信息维护`
        });
      }
      return Promise.reject(data);
    }
    return data;
  },
  error => {
    // 对HTTP错误码进行处理
    const { response } = error;
    if (response && response.status) {
      switch (response.status) {
        case 401:
          //   // 未授权，处理登出逻辑
          //   const store = useStore();
          //   store.dispatch('auth/logout');
          break;
        default:
          ElMessage.error(`请求错误 ${response.status}: ${error.message}`);
      }
    } else {
      logUpload(
        {
          plat_name: "shoutu",
          app_name: "",
          order_number: "",
          type: ""
        },
        [
          {
            opera_time: getCurrentTime(),
            des: "守兔网络连接异常",
            level: "error",
            info: {
              error: formatErrInfo(error)
            }
          }
        ]
      );
      ElMessage.error("守兔网络连接异常，请稍后再试");
    }
    return Promise.reject(error);
  }
);

export default instance;
