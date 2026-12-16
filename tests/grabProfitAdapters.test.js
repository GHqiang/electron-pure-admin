jest.mock("@/api/mahua-api.js", () => ({
  __esModule: true,
  default: { submitOffer: jest.fn() }
}));
jest.mock("@/api/piaosheng-api.js", () => ({
  __esModule: true,
  default: { submitOffer: jest.fn() }
}));
jest.mock("@/api/mangguo-api.js", () => ({
  __esModule: true,
  default: { submitOffer: jest.fn() }
}));
jest.mock("@/api/shoutu-api.js", () => ({
  __esModule: true,
  default: { submitOffer: jest.fn() }
}));
jest.mock("@/api/yinghuasuan-api.js", () => ({
  __esModule: true,
  default: { submitOffer: jest.fn() }
}));
jest.mock("@/api/sv-api.js", () => ({
  __esModule: true,
  default: {}
}));
jest.mock("@/common/logger.js", () => ({
  __esModule: true,
  default: class Logger {}
}));
jest.mock("@/utils/utils.js", () => ({
  calcCount: jest.fn(),
  roundToHalf: jest.fn(),
  mulDecimal: (a, b) => Math.round(Number(a) * 100 * Number(b) * 100) / 10000,
  addDecimal: (a, b) => Math.round((Number(a) + Number(b)) * 100) / 100,
  subDecimal: (a, b) => Math.round((Number(a) - Number(b)) * 100) / 100,
  sendWxPusherMessage: jest.fn(() => Promise.resolve({ code: 200 })),
  mockDelay: jest.fn(() => Promise.resolve()),
  generateTicketImage: jest.fn(),
  uploadBlobImage: jest.fn(),
  formatErrInfo: jest.fn(error => String(error))
}));

import mahuaApi from "@/api/mahua-api.js";
import piaoshengApi from "@/api/piaosheng-api.js";
import mangguoApi from "@/api/mangguo-api.js";
import shoutuApi from "@/api/shoutu-api.js";
import yinghuasuanApi from "@/api/yinghuasuan-api.js";
import MahuaAdapter from "@/common/platform/adapters/MahuaAdapter.js";
import PiaoShengAdapter from "@/common/platform/adapters/PiaoShengAdapter.js";
import MangguoAdapter from "@/common/platform/adapters/MangguoAdapter.js";
import ShoutuAdapter from "@/common/platform/adapters/ShoutuAdapter.js";
import YinghuasuanAdapter from "@/common/platform/adapters/YinghuasuanAdapter.js";

const makeLogger = () => ({
  infoSave: jest.fn(),
  errorSave: jest.fn(),
  warnSave: jest.fn()
});

const makeOrder = plat_name => ({
  id: "order-1",
  plat_name,
  order_number: `GRAB-${plat_name}`,
  ticket_num: 2,
  rewards: 0
});

describe("秒单利润判断与适配器参数收口", () => {
  beforeEach(() => {
    window.localStorage.clear();
    jest.clearAllMocks();
  });

  test("麻花/票圣阈值 0 时，非法利润不置 isDirectGetOrder=1", async () => {
    window.localStorage.setItem("minGrabProfit", "0");
    const cases = [
      [MahuaAdapter, mahuaApi, "mahua"],
      [PiaoShengAdapter, piaoshengApi, "piaosheng"]
    ];
    for (const [Adapter, api, plat] of cases) {
      api.submitOffer.mockResolvedValue({ ok: true });
      const log = makeLogger();
      const adapter = new Adapter(log);
      const order = makeOrder(plat);
      await adapter.submitOffer(
        {
          order_id: order.id,
          price: "30",
          offerRule: { offer_end_amount: 30 },
          order
        },
        { logger: log }
      );
      expect(api.submitOffer).toHaveBeenLastCalledWith({
        putOrderId: order.id,
        biddingPrice: "30",
        isDirectGetOrder: 0
      });
    }
  });

  test("麻花/票圣阈值 0 时，合法零成本利润仍置 isDirectGetOrder=1", async () => {
    window.localStorage.setItem("minGrabProfit", "0");
    const cases = [
      [MahuaAdapter, mahuaApi, "mahua"],
      [PiaoShengAdapter, piaoshengApi, "piaosheng"]
    ];
    for (const [Adapter, api, plat] of cases) {
      api.submitOffer.mockClear();
      api.submitOffer.mockResolvedValue({ ok: true });
      const log = makeLogger();
      const adapter = new Adapter(log);
      const order = makeOrder(plat);
      await adapter.submitOffer(
        {
          order_id: order.id,
          price: "30",
          offerRule: { cost_price: 0, offer_end_amount: 30 },
          order
        },
        { logger: log }
      );
      expect(api.submitOffer).toHaveBeenLastCalledWith({
        putOrderId: order.id,
        biddingPrice: "30",
        isDirectGetOrder: 1
      });
    }
  });

  test("麻花/票圣异常日志不记录整单 order/offerRule", async () => {
    const cases = [
      [MahuaAdapter, mahuaApi, "mahua"],
      [PiaoShengAdapter, piaoshengApi, "piaosheng"]
    ];
    for (const [Adapter, api, plat] of cases) {
      api.submitOffer.mockRejectedValue(new Error("network"));
      const log = makeLogger();
      const adapter = new Adapter(log);
      const order = makeOrder(plat);
      await adapter.submitOffer(
        {
          order_id: order.id,
          price: "30",
          offerRule: { cost_price: 20, offer_end_amount: 30 },
          order
        },
        { logger: log }
      );
      expect(log.errorSave).toHaveBeenCalled();
      const payload = log.errorSave.mock.calls[0][1].params;
      expect(payload).not.toHaveProperty("order");
      expect(payload).not.toHaveProperty("offerRule");
      expect(payload).toEqual({
        putOrderId: order.id,
        biddingPrice: "30",
        isDirectGetOrder: 0
      });
    }
  });

  test("芒果/守兔/影划算接口参数与异常日志不包含 order/offerRule", async () => {
    const cases = [
      [MangguoAdapter, mangguoApi, "mangguo", { order_id: "order-1", price: 3000 }],
      [ShoutuAdapter, shoutuApi, "shoutu", { orderUUID: "order-1", userUUID: "", price: "30" }],
      [YinghuasuanAdapter, yinghuasuanApi, "yinghuasuan", { invitation_id: "order-1", quote_price: "30" }]
    ];
    for (const [Adapter, api, plat, expectedParams] of cases) {
      api.submitOffer.mockReset();
      api.submitOffer.mockResolvedValueOnce({ ok: true });
      const log = makeLogger();
      const adapter = new Adapter(log);
      const order = makeOrder(plat);
      await adapter.submitOffer(
        {
          ...expectedParams,
          offerRule: { cost_price: 20, offer_end_amount: 30 },
          order
        },
        { logger: log }
      );
      expect(api.submitOffer).toHaveBeenLastCalledWith(expectedParams);
      expect(log.infoSave).toHaveBeenCalledWith("提交报价参数", expectedParams);

      api.submitOffer.mockReset();
      api.submitOffer.mockRejectedValueOnce(new Error("network"));
      const log2 = makeLogger();
      const adapter2 = new Adapter(log2);
      await adapter2.submitOffer(
        {
          ...expectedParams,
          offerRule: { cost_price: 20, offer_end_amount: 30 },
          order
        },
        { logger: log2 }
      );
      expect(log2.errorSave).toHaveBeenCalledWith(
        "提交报价异常",
        expect.objectContaining({ params: expectedParams })
      );
      expect(log2.errorSave.mock.calls[0][1].params).not.toHaveProperty("order");
      expect(log2.errorSave.mock.calls[0][1].params).not.toHaveProperty("offerRule");
    }
  });
});
