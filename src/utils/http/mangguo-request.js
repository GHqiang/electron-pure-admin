// src/utils/axiosInstance.js

import { dualRun } from "@/common/core/dualPolicy";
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
bindPlatformRequestInstance(instance, "mangguo");

const NODE_ENV = process.env.NODE_ENV;
const IS_DEV = NODE_ENV === "development";

// 请求拦截器
instance.interceptors.request.use(
  config => {
    if (config.url.indexOf("/v2/") !== -1) {
      // 猎人平台接口添加token
      // console.log("tokens.lierenToken", tokens.lierenToken);
      const accountId = config.__platformAccount;
      if (dualRun && !accountId) throw new Error("缺少平台账号上下文");
      const creds = accountId
        ? getPlatformRequestCredentials("mangguo", config)
        : null;
      if (accountId && !creds?.token) {
        return Promise.reject(new Error(`芒果平台账号 ${accountId} 凭据缺失`));
      }
      const token = (creds ? creds.token : tokens.mangguoToken) || "";
      if (token) {
        config.headers["User-Token"] = `${token}`;
      }
      // 生产环境不会跨域
      config.url = IS_DEV
        ? config.url
        : "https://supplier.mgmovie.net" + config.url;
    }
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

    let isErrorByLieRen =
      response.config.url.indexOf("/v2/") !== -1 && data.code !== 1;
    if (
      isErrorByLieRen &&
      !whitelistSp.some(item => response.config.url.includes(item))
    ) {
      ElMessage.error(data.message || "请求失败");
      if (data.message?.includes("Token校验失败或已失效")) {
        sendWxPusherMessage({
          msgType: 1,
          app_name: "芒果平台",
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
          plat_name: "mangguo",
          app_name: "",
          order_number: "",
          type: ""
        },
        [
          {
            opera_time: getCurrentTime(),
            des: "芒果网络连接异常",
            level: "error",
            info: {
              error: formatErrInfo(error)
            }
          }
        ]
      );
      ElMessage.error("芒果网络连接异常，请稍后再试");
    }
    return Promise.reject(error);
  }
);

export default instance;
