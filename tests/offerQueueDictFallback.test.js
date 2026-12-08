// A4：字典缺失兜底值应与生产配置一致，且缺失时必须告警（此前静默降级）
jest.mock("@/store/dictTable", () => {
  const dictInfo = {};
  return {
    dictTable: () => ({ dictInfo }),
    nameMatchTable: () => ({ nameList: [] }),
    __mockDictInfo: dictInfo
  };
});

// 队列级告警走 logUpload（适配器 logger 的 logList 不会上传，写进去等于不可见）
jest.mock("@/utils/utils.js", () => ({
  dynamicPrice: jest.fn(),
  getCinemaFlagDetail: jest.fn(() => ({ reason: "", app_name: "wanda" })),
  getCurrentTime: jest.fn(() => "2026-12-08 00:00:00"),
  hasAnyRoleLogin: jest.fn(() => true),
  isPullEvidenceEnabled: jest.fn(() => false),
  logUpload: jest.fn(() => Promise.resolve()),
  traceUpload: jest.fn(() => Promise.resolve()),
  nameSpecialHandle: str => String(str ?? ""),
  getNameSpecialMatch: jest.fn(() => undefined)
}));

import BaseOfferQueue from "@/common/core/BaseOfferQueue.js";
import { __mockDictInfo as mockDictInfo } from "@/store/dictTable";
import { logUpload } from "@/utils/utils.js";

const makeQueue = () => new BaseOfferQueue({ config: { features: {} } }, "haha");

describe("A4 字典兜底值", () => {
  beforeEach(() => {
    Object.keys(mockDictInfo).forEach(key => delete mockDictInfo[key]);
    logUpload.mockClear();
  });

  test("offerConcurrencyPerSeries 缺失 → 兜底 1（生产配置值，不再是 2）", () => {
    const q = makeQueue();
    expect(q.getOfferConcurrencyPerSeries()).toBe(1);
  });

  test("系列并发上限缺失 → 兜底 1", () => {
    const q = makeQueue();
    expect(q._getSeriesConcurrencyLimit("wanda")).toBe(1);
  });

  test("offerHandleTimeout 缺失 → 兜底 30000ms（生产配置值，不再是 15000）", () => {
    const q = makeQueue();
    expect(q._getSeriesTimeout("wanda")).toBe(30000);
  });

  test("字典有配置时以配置为准", () => {
    mockDictInfo.offerConcurrencyPerSeries = 3;
    mockDictInfo.offerHandleTimeout = 20000;
    const q = makeQueue();
    expect(q.getOfferConcurrencyPerSeries()).toBe(3);
    expect(q._getSeriesTimeout("wanda")).toBe(20000);
  });

  test("字典缺失只告警一次（同一实例同一 key 不重复刷日志）", () => {
    const q = makeQueue();
    q.getOfferConcurrencyPerSeries();
    q.getOfferConcurrencyPerSeries();
    q.getOfferConcurrencyPerSeries();
    expect(logUpload).toHaveBeenCalledTimes(1);
    // 队列级日志：order_number 为空（与「报价队列-拉单摘要」同一写法）
    const [uploadOrder, logList] = logUpload.mock.calls[0];
    expect(uploadOrder.order_number).toBe("");
    expect(uploadOrder.plat_name).toBe("haha");
    expect(logList[0].des).toContain("offerConcurrencyPerSeries");
    expect(logList[0].info).toEqual({
      plat_name: "haha",
      key: "offerConcurrencyPerSeries",
      fallback: 1
    });
  });

  test("两个不同的字典项各自告警一次", () => {
    const q = makeQueue();
    q.getOfferConcurrencyPerSeries();
    q._getSeriesTimeout("wanda");
    expect(logUpload).toHaveBeenCalledTimes(2);
  });

  test("配置存在时不告警", () => {
    mockDictInfo.offerConcurrencyPerSeries = 1;
    const q = makeQueue();
    q.getOfferConcurrencyPerSeries();
    expect(logUpload).not.toHaveBeenCalled();
  });
});
