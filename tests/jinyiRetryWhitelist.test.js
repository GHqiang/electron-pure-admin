// C8：金逸重试白名单/URL 构造纯函数测试
// 背景：白名单条目含 channelCode/cinema_id 占位符，但请求拦截器在发请求前就把占位符
// 替换成了真实值，导致错误回调里拿最终 URL 比对白名单永不命中；同时重试会让拦截器
// 二次拼接域名。这两个问题都由本模块的"始终从原始模板重建"解决。
import {
  JINYI_RETRY_WHITELIST,
  buildJinyiRequestUrl,
  resolveJinyiSessionToken
} from "@/utils/http/jinyiUrl.js";
import {
  checkUrlCanRetry,
  resolveWhitelistUrl
} from "@/utils/http/retry-helper.js";

describe("金逸 URL 构造", () => {
  test("从未替换的模板重建：替换占位符并拼域名", () => {
    const url = buildJinyiRequestUrl({
      rawUrl: "/ticket/channelCode/cinema/cinema_id/movies",
      channelCode: "HLYC2020",
      cinemaId: "16235",
      isDev: false
    });
    expect(url).toBe(
      "https://ct.womovie.cn/ticket/HLYC2020/cinema/16235/movies"
    );
  });

  test("开发环境不拼域名", () => {
    const url = buildJinyiRequestUrl({
      rawUrl: "/ticket/channelCode/cinema/cinema_id/movies",
      channelCode: "HLYC2020",
      cinemaId: "16235",
      isDev: true
    });
    expect(url).toBe("/ticket/HLYC2020/cinema/16235/movies");
  });

  test("重复调用（重试场景）结果稳定，不重复拼域名", () => {
    const rawUrl = "/ticket/channelCode/cinema/cinema_id/hall/saleable/";
    const params = {
      rawUrl,
      channelCode: "HLYC2020",
      cinemaId: "16235",
      isDev: false
    };
    const first = buildJinyiRequestUrl(params);
    const second = buildJinyiRequestUrl(params);
    expect(second).toBe(first);
    expect(first.split("https://ct.womovie.cn").length - 1).toBe(1);
  });
});

describe("重试白名单比对", () => {
  test("resolveWhitelistUrl 优先返回原始模板", () => {
    expect(
      resolveWhitelistUrl({
        __originUrl: "/ticket/channelCode/cinema/cinema_id/movies",
        url: "https://ct.womovie.cn/ticket/HLYC2020/cinema/16235/movies"
      })
    ).toBe("/ticket/channelCode/cinema/cinema_id/movies");
  });

  test("没有模板时回退到最终 URL（不影响非 /ticket/ 接口）", () => {
    expect(
      resolveWhitelistUrl({ url: "/svpi/user/voucher/list/" })
    ).toBe("/svpi/user/voucher/list/");
  });

  test("最终 URL 比对不到白名单，但原始模板能比对到（修复前永不命中的根因）", () => {
    const finalUrl =
      "https://ct.womovie.cn/ticket/HLYC2020/cinema/16235/hall/saleable/";
    expect(checkUrlCanRetry(finalUrl, JINYI_RETRY_WHITELIST)).toBe(false);
    expect(
      checkUrlCanRetry(
        resolveWhitelistUrl({
          __originUrl: "/ticket/channelCode/cinema/cinema_id/hall/saleable/",
          url: finalUrl
        }),
        JINYI_RETRY_WHITELIST
      )
    ).toBe(true);
  });

  test("券包列表（非 /ticket/ 前缀）仍按最终 URL 命中", () => {
    expect(
      checkUrlCanRetry("/svpi/user/voucher/list/", JINYI_RETRY_WHITELIST)
    ).toBe(true);
  });
});

describe("重试时的 token 解析", () => {
  test("首轮：参数里带了 session_id 优先用它", () => {
    expect(
      resolveJinyiSessionToken({
        sessionIdFromParams: "S1",
        savedToken: "",
        fallbackToken: "S0"
      })
    ).toBe("S1");
  });

  test("重试：参数已无 session_id 时复用首轮 token，不换号", () => {
    expect(
      resolveJinyiSessionToken({
        sessionIdFromParams: "",
        savedToken: "S1",
        fallbackToken: "S0"
      })
    ).toBe("S1");
  });

  test("首轮未显式传 session_id：回退默认登录 token", () => {
    expect(
      resolveJinyiSessionToken({
        sessionIdFromParams: "",
        savedToken: "",
        fallbackToken: "S0"
      })
    ).toBe("S0");
  });
});
