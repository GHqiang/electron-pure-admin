// 影片全局屏蔽：拉单过滤链路（_collectQuoteableOrders）测试
// 单独 mock utils，隔离影院/登录判定，只验证"命中屏蔽后进入丢弃分支"这一层
jest.mock("@/utils/utils.js", () => ({
  dynamicPrice: jest.fn(),
  getCinemaFlagDetail: jest.fn(() => ({ reason: "", app_name: "wanda" })),
  getCurrentTime: jest.fn(() => "2026-12-07 00:00:00"),
  hasAnyRoleLogin: jest.fn(() => true),
  isPullEvidenceEnabled: jest.fn(() => false),
  logUpload: jest.fn(),
  traceUpload: jest.fn(),
  nameSpecialHandle: str =>
    String(str ?? "")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, "")
      .toLowerCase(),
  getNameSpecialMatch: jest.fn(() => undefined)
}));

import BaseOfferQueue from "@/common/core/BaseOfferQueue.js";
import { setBlockedFilms } from "@/utils/blockedFilm.js";
import { getCinemaFlagDetail } from "@/utils/utils.js";

describe("影片全局屏蔽：拉单过滤", () => {
  const makeQueue = () => new BaseOfferQueue({}, "haha");

  beforeEach(() => {
    window.localStorage.clear();
    getCinemaFlagDetail.mockReturnValue({ reason: "", app_name: "wanda" });
  });

  test("命中屏蔽的订单以 blocked_film 进入丢弃分支，未命中的正常通过", () => {
    setBlockedFilms(["流浪地球2"]);
    const q = makeQueue();

    const quoteable = q._collectQuoteableOrders([
      { order_number: "B1", film_name: "流浪地球2（国语）" },
      { order_number: "N1", film_name: "流浪地球3" }
    ]);

    expect(quoteable).toHaveLength(2);
    const blocked = quoteable.find(item => item.order.order_number === "B1");
    expect(blocked.detail.reason).toBe("blocked_film");
    expect(blocked.detail.detail).toMatchObject({
      source: "blockedFilm",
      film_name: "流浪地球2（国语）",
      matched: "流浪地球2"
    });
    const normal = quoteable.find(item => item.order.order_number === "N1");
    expect(normal.detail.reason).toBe("");
  });

  test("未配置屏蔽清单时所有订单正常通过", () => {
    const q = makeQueue();
    const quoteable = q._collectQuoteableOrders([
      { order_number: "N2", film_name: "任意电影" }
    ]);
    expect(quoteable[0].detail.reason).toBe("");
  });
});
