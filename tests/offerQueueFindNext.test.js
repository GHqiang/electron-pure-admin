// A2：findNextOrderToRun 系列阻塞标记（方案C）+ 字典 JSON 解析缓存
// 目标：返回结果与旧实现完全一致，但同系列订单不再重复计算并发上限、
// 大连锁字典不再每个订单都 JSON.parse 一次
jest.mock("@/store/dictTable", () => {
  const dictInfo = {};
  return {
    dictTable: () => ({ dictInfo }),
    nameMatchTable: () => ({ nameList: [] }),
    __mockDictInfo: dictInfo
  };
});

import BaseOfferQueue from "@/common/core/BaseOfferQueue.js";
import { __mockDictInfo as mockDictInfo } from "@/store/dictTable";

const makeQueue = () => {
  const logger = { errorSave: jest.fn(), warn: jest.fn() };
  const adapter = { config: { features: {} }, logger };
  return new BaseOfferQueue(adapter, "haha");
};

const makeOrder = (orderNumber, appName) => ({
  order_number: orderNumber,
  app_name: appName,
  offer_end_time: Date.now() + 5 * 60 * 1000
});

describe("A2 findNextOrderToRun 系列阻塞标记", () => {
  beforeEach(() => {
    Object.keys(mockDictInfo).forEach(key => delete mockDictInfo[key]);
    mockDictInfo.offerConcurrencyPerSeries = 1;
  });

  test("结果与旧逻辑一致：跳过已达上限系列，返回第一个可执行订单", () => {
    const q = makeQueue();
    q.queue = [
      makeOrder("A1", "wanda"),
      makeOrder("A2", "wanda"),
      makeOrder("B1", "sfc")
    ];
    q.runningCountBySeries.set("wanda", 1); // wanda 已达上限 1
    const next = q.findNextOrderToRun();
    expect(next.order.order_number).toBe("B1");
    expect(next.index).toBe(2);
  });

  test("同系列多个阻塞订单，只计算一次该系列并发上限", () => {
    const q = makeQueue();
    q.queue = [
      makeOrder("A1", "wanda"),
      makeOrder("A2", "wanda"),
      makeOrder("A3", "wanda"),
      makeOrder("A4", "wanda")
    ];
    q.runningCountBySeries.set("wanda", 1);
    const spy = jest.spyOn(q, "_getSeriesConcurrencyLimit");
    expect(q.findNextOrderToRun()).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("不同系列各自计算一次", () => {
    const q = makeQueue();
    q.queue = [
      makeOrder("A1", "wanda"),
      makeOrder("B1", "sfc"),
      makeOrder("C1", "ume"),
      makeOrder("B2", "sfc")
    ];
    q.runningCountBySeries.set("wanda", 1);
    q.runningCountBySeries.set("sfc", 1);
    const spy = jest.spyOn(q, "_getSeriesConcurrencyLimit");
    const next = q.findNextOrderToRun();
    expect(next.order.order_number).toBe("C1");
    // wanda / sfc / ume 各一次，不会因为 B2 再算一次 sfc
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test("过期订单仍被移除（保持原行为）", () => {
    const q = makeQueue();
    const expired = {
      order_number: "E1",
      app_name: "wanda",
      offer_end_time: Date.now() - 10 * 1000
    };
    q.queue = [expired, makeOrder("B1", "sfc")];
    mockDictInfo.minOfferHandleEndTime = 3000;
    const next = q.findNextOrderToRun();
    expect(q.queue.map(o => o.order_number)).toEqual(["B1"]);
    expect(next.order.order_number).toBe("B1");
  });

  test("bigChainSeriesConcurrency 的 JSON 只解析一次（缓存生效）", () => {
    mockDictInfo.bigChainSeriesConcurrency = JSON.stringify({ wanda: 3 });
    const q = makeQueue();
    const spy = jest.spyOn(JSON, "parse");
    q._getSeriesConcurrencyLimit("wanda");
    q._getSeriesConcurrencyLimit("wanda");
    q._getSeriesConcurrencyLimit("sfc");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(q._getSeriesConcurrencyLimit("wanda")).toBe(3);
    expect(q._getSeriesConcurrencyLimit("sfc")).toBe(1);
    spy.mockRestore();
  });
});
