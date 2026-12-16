// src/utils/axiosInstance.js

import axios from "axios";
import { ElMessage } from "element-plus";
import { platTokens } from "@/store/platTokens";
import {
  bindPlatformRequestInstance,
  getPlatformRequestCredentials
} from "@/common/core/platformAccounts/requestContext";
import {
  sendWxPusherMessage,
  logUpload,
  getCurrentTime,
  formatErrInfo
} from "@/utils/utils";
const tokens = platTokens();
// 创建axios实例
const instance = axios.create({
  //   baseURL: process.env.VITE_API_BASE_URL,
  baseURL: "",
  timeout: 25 * 1000
});
bindPlatformRequestInstance(instance, "yinghuasuan");

const NODE_ENV = process.env.NODE_ENV;
const IS_DEV = NODE_ENV === "development";

let realToken,
  expires,
  token_type = "Bearer";

// 账号维度真实 token 缓存（按账户隔开，避免串号）
const accountAuthStates = new Map();
const authStateOf = accountId => {
  const key = String(accountId || "__legacy__");
  if (!accountAuthStates.has(key)) {
    accountAuthStates.set(key, {
      realToken: "",
      expires: 0,
      tokenType: "Bearer",
      refreshing: null
    });
  }
  return accountAuthStates.get(key);
};

// 刷新token方法
const refreshToken = async (params, accountId = "") => {
  try {
    const res = await axios.post(
      "https://merchant-api.yinghuasuan.com/open/v1/getToken",
      params
    );
    const tokenData = res.data?.data;
    if (tokenData) {
      if (accountId) {
        const state = authStateOf(accountId);
        state.realToken = tokenData.token;
        state.tokenType = tokenData.token_type;
        state.expires = +new Date() + tokenData.expires * 1000;
        tokens.updatePlatformAccount("yinghuasuan", accountId, {
          realToken: `${state.tokenType} ${state.realToken}`,
          realTokenType: state.tokenType,
          realTokenExpiresAt: state.expires
        });
      } else {
        realToken = tokenData.token;
        token_type = tokenData.token_type;
        expires = +new Date() + tokenData.expires * 1000;
        tokens.setYinghuasuanPlatRealToken(`${token_type} ${realToken}`);
      }
    }
  } catch (error) {
    console.log("获取token返回异常", error);
  }
};

// token是否过期或无效
const isTokenExpires = state => {
  return !state.realToken || state.expires - +new Date() < 3 * 60 * 1000;
};
// 请求拦截器
instance.interceptors.request.use(
  async config => {
    // console.log("tokens.yinghuasuanToken", tokens.yinghuasuanToken);
    const accountId = config.__platformAccount;
    const creds = accountId
      ? getPlatformRequestCredentials("yinghuasuan", config)
      : null;
    if (accountId && !creds?.token) {
      return Promise.reject(new Error(`影划算平台账号 ${accountId} 凭据缺失`));
    }
    const open_secret = creds ? creds.token : tokens.yinghuasuanToken || "";
    const mobile = creds
      ? creds.mobile || creds.userUUID || creds.phone || ""
      : tokens.userInfo?.mobile ||
        localStorage.getItem("yinghuasuanPlatUserUUID");
    if (accountId) {
      const state = authStateOf(accountId);
      const cached = creds.realToken || "";
      if (!state.realToken && cached) {
        const parts = cached.split(" ");
        state.tokenType = parts.length > 1 ? parts[0] : "Bearer";
        state.realToken = parts.length > 1 ? parts.slice(1).join(" ") : cached;
        state.expires =
          Number(creds.realTokenExpiresAt) > 0
            ? Number(creds.realTokenExpiresAt)
            : Date.now() + 30 * 60 * 1000;
      }
      if (isTokenExpires(state)) {
        if (!state.refreshing) {
          state.refreshing = refreshToken(
            { open_secret, mobile },
            accountId
          ).finally(() => {
            state.refreshing = null;
          });
        }
        await state.refreshing;
      }
      if (!state.realToken || state.expires <= Date.now()) throw new Error("影划算账号授权失败");
      if (state.realToken) {
        config.headers.Authorization = `${state.tokenType} ${state.realToken}`;
      }
    } else {
      if (isTokenExpires({ realToken, expires })) {
        await refreshToken({
          open_secret,
          mobile
        });
      }
      if (realToken) {
        config.headers.Authorization = `${token_type} ${realToken}`;
      }
    }
    // 生产环境不会跨域
    config.url = IS_DEV
      ? config.url
      : "https://merchant-api.yinghuasuan.com" + config.url;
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

    let isErrorByLieRen = data.code !== 200;
    if (
      isErrorByLieRen &&
      !whitelistSp.some(item => response.config.url.includes(item))
    ) {
      if (data.msg?.includes("登陆") || data.msg?.includes("登录")) {
        sendWxPusherMessage({
          msgType: 1,
          app_name: "影划算平台",
          expirePhone: "机器手机号",
          transferTip: `平台登录失效，请检查登录信息维护`
        });
      }
      ElMessage.error(data.msg || "请求失败");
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
          ElMessage.error(
            `请求错误 ${response.status}: ${error.message || error.msg}`
          );
      }
    } else {
      logUpload(
        {
          plat_name: "yinghuasuan",
          app_name: "",
          order_number: "",
          type: ""
        },
        [
          {
            opera_time: getCurrentTime(),
            des: "影划算网络连接异常",
            level: "error",
            info: {
              error: formatErrInfo(error)
            }
          }
        ]
      );
      ElMessage.error("影划算网络连接异常，请稍后再试");
    }
    return Promise.reject(error);
  }
);

export default instance;
