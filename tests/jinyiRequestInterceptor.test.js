// C8：金逸请求拦截器接线测试
// 纯函数测试只能证明"算得对"，证明不了拦截器真的记录/复用了这些状态，
// 这里直接驱动拦截器，锁定三个回归点：
//   1) 首轮记录原始模板 __originUrl（重试白名单才可能命中）
//   2) 重试（同 config 再走一次）不会重复拼域名
//   3) 重试不会换号（params.session_id 首轮已被删除，token 必须复用）
jest.mock("axios", () => {
  const handlers = { request: [], response: [] };
  globalThis.__jinyiHandlers = handlers;
  return {
    create: jest.fn(() => ({
      interceptors: {
        request: { use: fn => handlers.request.push(fn) },
        response: { use: fn => handlers.response.push(fn) }
      }
    }))
  };
});

jest.mock("element-plus", () => ({
  ElMessage: { error: jest.fn(), warning: jest.fn() }
}));

jest.mock("@/common/constant", () => ({
  GET_APP_LIST: () => ({ hualian: "华联影城" }),
  GET_APP_INFO: () => ({ channelCode: "HLYC2020" })
}));

jest.mock("@/utils/utils", () => ({
  getCinemaLoginInfoList: () => [
    { app_name: "hualian", mobile: "13000000000", session_id: "DEFAULT_SESSION" },
    { app_name: "hualian", mobile: "13900000000", session_id: "S1" }
  ],
  sendWxPusherMessage: jest.fn(),
  logUpload: jest.fn(),
  getCurrentTime: jest.fn(() => "2026-12-08 00:00:00"),
  formatErrInfo: jest.fn(e => String(e))
}));

import createAxios from "@/utils/http/jinyi-request.js";

const runRequestInterceptor = config => {
  const instance = createAxios({ app_name: "hualian" });
  // createAxios 每次调用都会注册一对拦截器，取本次注册的请求拦截器
  const handlers = globalThis.__jinyiHandlers.request;
  const handler = handlers[handlers.length - 1];
  return handler(config);
};

describe("金逸请求拦截器", () => {
  test("首轮：记录原始模板、替换占位符、写入 token", () => {
    const config = {
      url: "/ticket/channelCode/cinema/cinema_id/movies",
      method: "get",
      params: { cinema_id: "16235", session_id: "S1" },
      headers: {}
    };

    const out = runRequestInterceptor(config);

    expect(out.url).toBe(
      "https://ct.womovie.cn/ticket/HLYC2020/cinema/16235/movies"
    );
    expect(out.__originUrl).toBe("/ticket/channelCode/cinema/cinema_id/movies");
    expect(out.__resolvedCinemaId).toBe("16235");
    expect(out.headers.token).toBe("S1");
    // cinema_id / session_id 从参数中移除，避免重复带参
    expect(out.params.cinema_id).toBeUndefined();
    expect(out.params.session_id).toBeUndefined();
  });

  test("重试：同一 config 再走一次，不重复拼域名", () => {
    const config = {
      url: "/ticket/channelCode/cinema/cinema_id/hall/saleable/",
      method: "get",
      params: { cinema_id: "16235", session_id: "S1" },
      headers: {}
    };

    runRequestInterceptor(config);
    const retried = runRequestInterceptor(config);

    expect(retried.url).toBe(
      "https://ct.womovie.cn/ticket/HLYC2020/cinema/16235/hall/saleable/"
    );
    expect(retried.url.split("https://ct.womovie.cn").length - 1).toBe(1);
    expect(retried.__originUrl).toBe(
      "/ticket/channelCode/cinema/cinema_id/hall/saleable/"
    );
  });

  test("重试：params.session_id 已删除，仍复用首轮 token（不换号）", () => {
    const config = {
      url: "/ticket/channelCode/cinema/cinema_id/user/info/",
      method: "get",
      params: { cinema_id: "16235", session_id: "S1" },
      headers: {}
    };

    const first = runRequestInterceptor(config);
    expect(first.headers.token).toBe("S1");

    // 首轮已删除 params.session_id；若实现退化为"取登录列表第一个号"，
    // 这里会变成 DEFAULT_SESSION —— 那等于拿另一个账号去解锁/算价
    const retried = runRequestInterceptor(config);
    expect(retried.headers.token).toBe("S1");
  });

  test("非 /ticket/ 接口原样保留，不设置 __originUrl（仍按最终 URL 比对白名单）", () => {
    const config = {
      url: "/svpi/user/voucher/list/",
      method: "get",
      params: {},
      headers: {}
    };

    const out = runRequestInterceptor(config);

    expect(out.url).toBe("/svpi/user/voucher/list/");
    expect(out.__originUrl).toBeUndefined();
  });
});
