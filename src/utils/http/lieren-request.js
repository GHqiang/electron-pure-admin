// src/utils/axiosInstance.js

import axios from "axios";
import { ElMessage } from "element-plus";
import {
  sendWxPusherMessage,
  getCurrentTime,
  formatErrInfo
} from "@/utils/utils";
import { platTokens } from "@/store/platTokens";
import {
  bindPlatformRequestInstance,
  getPlatformRequestCredentials
} from "@/common/core/platformAccounts/requestContext";
import { saveFailLogToLocal } from "@/common/localFailLog";
import { enqueueNetworkError } from "@/common/networkErrorBatcher";
import { getServerBaseUrl } from "@/common/serverHost";
import {
  trackRequestStart,
  trackRequestEnd,
  trackFail,
  resetFail,
  getNetworkSnapshot
} from "@/common/networkMonitor";
const tokens = platTokens();
// 创建axios实例
const instance = axios.create({
  //   baseURL: process.env.VITE_API_BASE_URL,
  baseURL: "",
  timeout: 25 * 1000
});
bindPlatformRequestInstance(instance, "lieren");

const NODE_ENV = process.env.NODE_ENV;
const IS_DEV = NODE_ENV === "development";

// 请求拦截器
instance.interceptors.request.use(
  config => {
    if (config.url.indexOf("/lieren/") !== -1) {
      // 猎人平台接口添加token
      // console.log("tokens.lierenToken", tokens.lierenToken);
      const accountId = config.__platformAccount;
      const creds = accountId
        ? getPlatformRequestCredentials("lieren", config)
        : null;
      if (accountId && !creds) {
        return Promise.reject(new Error(`猎人平台账号 ${accountId} 凭据缺失`));
      }
      config.headers.AK =
        config.data?.lieren_ak ||
        (creds ? creds.lieren_ak || "" : tokens.userInfo?.lieren_ak);
      config.headers.SK =
        config.data?.lieren_sk ||
        (creds ? creds.lieren_sk || "" : tokens.userInfo?.lieren_sk);

      if (config.data?.lieren_ak) {
        delete config.data.lieren_ak;
      }
      if (config.data?.lieren_sk) {
        delete config.data.lieren_sk;
      }
      // config.headers.AK = window.lieren_ak || tokens.userInfo?.lieren_ak;
      // config.headers.SK = window.lieren_sk || tokens.userInfo?.lieren_sk;
      if (IS_DEV) {
        config.url = config.url.replace("lieren", "svpi/lieren-ser");
      } else {
        config.url =
          getServerBaseUrl(config.url) +
          config.url.replace("lieren", "lieren-ser");
      }
    }
    // 网络观测：在途请求计数（弹窗取证用）
    trackRequestStart(config.url);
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
    // 网络观测：请求完成
    trackRequestEnd(response.config.url);
    resetFail(response.config.url);
    // 对响应进行统一处理
    const data = response.data;
    // let whitelistSp = ['/sp/order', '/sp/unlock']
    let whitelistSp = [];

    let isErrorByLieRen =
      response.config.url.indexOf("/lieren-ser/") !== -1 && data.code !== 1;
    if (
      isErrorByLieRen &&
      !whitelistSp.some(item => response.config.url.includes(item))
    ) {
      ElMessage.error(data.message || "请求失败");
      if (data.message?.includes("登录")) {
        sendWxPusherMessage({
          msgType: 1,
          app_name: "猎人平台",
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
    // 网络观测：本次请求结束
    if (error.config?.url) trackRequestEnd(error.config.url);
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
      // 网络异常本地落盘（整改 D3）：弹窗时间与后端 proxy_record/连接池日志对表用
      try {
        saveFailLogToLocal(
          [
            {
              des: "猎人网络连接异常",
              level: "error",
              info: {
                url: error.config?.url || "",
                code: error.code || "",
                message: error.message || "",
                timeoutMs: error.config?.timeout || 0,
                retried: false, // lieren 拦截器无 handleNetworkRetry，恒为 false
                // 弹窗现场取证（整改 D3 扩展）：并发数/事件循环延迟/在线状态
                ...getNetworkSnapshot(),
                failStreak: trackFail(error.config?.url || "")
              }
            }
          ],
          { plat_name: "lieren", app_name: "", order_number: "", type: "" },
          "network-error"
        );
      } catch (e) {
        /* 日志落盘失败不影响主流程 */
      }
      // 网络错误日志攒批上传（整改 v1.4）：不再逐条 logUpload——避免失败反馈循环占 6 槽
      enqueueNetworkError(
        {
          plat_name: "lieren",
          app_name: "",
          order_number: "",
          type: ""
        },
        [
          {
            opera_time: getCurrentTime(),
            des: "猎人网络连接异常",
            level: "error",
            info: {
              error: formatErrInfo(error)
            }
          }
        ]
      );
      // grab（拉单）接口静默化（整改 8-17）：grab 有 6s tick 循环自动兜底，
      // 弹窗无业务价值纯噪音（8-16 用户11 单日 198 条 grab 弹窗）；D3 日志/攒批上传保留可查
      const isGrabUrl = error.config?.url?.includes("/openapi/order/grab");
      if (!isGrabUrl) {
        ElMessage.error("猎人网络连接异常，请稍后再试");
      }
    }
    return Promise.reject(error);
  }
);

export default instance;
