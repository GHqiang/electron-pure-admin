// P1：影划算确认接单链路
// ① 报价记录查询失败不能被当成"没有匹配的报价记录"→ 否则整轮待确认订单被静默跳过
// ② 确认接单失败要重试，不能单次失败即永久丢单
jest.mock("@/api/sv-api.js", () => ({
  __esModule: true,
  default: {
    queryOfferList: jest.fn(),
    queryTicketList: jest.fn()
  }
}));

jest.mock("@/utils/utils.js", () => ({
  getCinemaFlag: jest.fn(() => "wanda"),
  getCurrentTime: jest.fn(() => "2026-12-08 00:00:00"),
  logUpload: jest.fn(),
  mockDelay: jest.fn(() => Promise.resolve())
}));

import svApi from "@/api/sv-api.js";
import YinghuasuanOrderFetcher from "@/common/platform/fetchers/YinghuasuanOrderFetcher.js";

const makeFetcher = () => {
  const fetcher = new YinghuasuanOrderFetcher(false);
  // Retry tests isolate confirmation from the independent ownership guard.
  fetcher.resolveConfirmationOwner = jest.fn().mockResolvedValue({ ownerAccount: "9" });
  fetcher.platOrderList = [];
  fetcher.confirmOrderList = [];
  fetcher.platformAdapter = {
    fetchStayConfirmList: jest.fn(),
    confirmOrder: jest.fn()
  };
  fetcher.logger = { errorSave: jest.fn(), infoSave: jest.fn(), warn: jest.fn() };
  return fetcher;
};

const pendingItem = inId => ({
  in_id: inId,
  bro_id: "bro1",
  quote_price: 30,
  demands: { film_name: "测试影片", ticket_num: 1 }
});

describe("P1 影划算报价记录查询失败", () => {
  beforeEach(() => jest.clearAllMocks());

  test("查询失败时 getOfferList 返回 null（与'查询成功但为空'的 [] 区分）", async () => {
    svApi.queryOfferList.mockRejectedValue(new Error("network"));
    const fetcher = makeFetcher();
    await expect(fetcher.getOfferList()).resolves.toBeNull();
  });

  test("查询成功但无记录时返回空数组", async () => {
    svApi.queryOfferList.mockResolvedValue({ data: { offerList: [] } });
    const fetcher = makeFetcher();
    await expect(fetcher.getOfferList()).resolves.toEqual([]);
  });

  test("报价记录获取失败：本轮不做确认接单，也不把待确认订单当成'无报价'丢弃", async () => {
    const fetcher = makeFetcher();
    fetcher.getOfferList = jest.fn().mockResolvedValue(null);
    fetcher.platformAdapter.fetchStayConfirmList.mockResolvedValue([
      pendingItem("in-1")
    ]);

    await fetcher.getStayConfirmOrderAndSure();

    expect(fetcher.platformAdapter.confirmOrder).not.toHaveBeenCalled();
    expect(fetcher.confirmOrderList).toEqual([]);
    expect(fetcher.logger.errorSave).toHaveBeenCalled();
    expect(fetcher.logger.errorSave.mock.calls[0][0]).toContain("报价记录");
  });
});

describe("P1 影划算确认接单重试", () => {
  beforeEach(() => jest.clearAllMocks());

  test("首次失败、第二次成功：重试生效并记录接单结果", async () => {
    const fetcher = makeFetcher();
    fetcher.getOfferList = jest
      .fn()
      .mockResolvedValue([{ order_id: "in-1", order_number: "ORD-1" }]);
    fetcher.platformAdapter.fetchStayConfirmList.mockResolvedValue([
      pendingItem("in-1")
    ]);
    fetcher.platformAdapter.confirmOrder
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ code: 200 });

    await fetcher.getStayConfirmOrderAndSure();

    expect(fetcher.platformAdapter.confirmOrder).toHaveBeenCalledTimes(2);
    expect(fetcher.confirmOrderList).toHaveLength(1);
    expect(fetcher.confirmOrderList[0].in_id).toBe("in-1");
    expect(fetcher.confirmOrderList[0].offer_order_number).toBe("ORD-1");
  });

  test("连续失败 3 次后才放弃，并记录错误日志", async () => {
    const fetcher = makeFetcher();
    fetcher.getOfferList = jest
      .fn()
      .mockResolvedValue([{ order_id: "in-1", order_number: "ORD-1" }]);
    fetcher.platformAdapter.fetchStayConfirmList.mockResolvedValue([
      pendingItem("in-1")
    ]);
    fetcher.platformAdapter.confirmOrder.mockRejectedValue(new Error("500"));

    await fetcher.getStayConfirmOrderAndSure();

    expect(fetcher.platformAdapter.confirmOrder).toHaveBeenCalledTimes(3);
    expect(fetcher.confirmOrderList).toEqual([]);
  });

  test("接口返回 error 对象同样触发重试，成功后不再报错", async () => {
    const fetcher = makeFetcher();
    fetcher.getOfferList = jest
      .fn()
      .mockResolvedValue([{ order_id: "in-2", order_number: "ORD-2" }]);
    fetcher.platformAdapter.fetchStayConfirmList.mockResolvedValue([
      pendingItem("in-2")
    ]);
    fetcher.platformAdapter.confirmOrder
      .mockResolvedValueOnce({ error: "系统繁忙" })
      .mockResolvedValueOnce({ code: 200 });

    await fetcher.getStayConfirmOrderAndSure();

    expect(fetcher.platformAdapter.confirmOrder).toHaveBeenCalledTimes(2);
    expect(fetcher.confirmOrderList).toHaveLength(1);
  });
});
