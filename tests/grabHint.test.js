// 无秒单接口平台「利润达标提醒」单元测试
jest.mock("@/utils/utils.js", () => ({
  mulDecimal: (a, b) => Math.round(Number(a) * 100 * Number(b) * 100) / 10000,
  addDecimal: (a, b) => Math.round((Number(a) + Number(b)) * 100) / 100,
  subDecimal: (a, b) => Math.round((Number(a) - Number(b)) * 100) / 100,
  sendWxPusherMessage: jest.fn(() => Promise.resolve({ code: 200 }))
}));

import { sendWxPusherMessage } from "@/utils/utils.js";
import { maybeNotifyGrabHint } from "@/common/platform/adapters/grabHint.js";

const order = {
  plat_name: "mangguo",
  order_number: "MG-001",
  ticket_num: 2,
  rewards: 0
};
const rule = { cost_price: 20, offer_end_amount: 30 };

describe("利润达标提醒", () => {
  beforeEach(() => {
    window.localStorage.clear();
    sendWxPusherMessage.mockClear();
  });

  test("阈值留空/非数字/<=0 不推送", async () => {
    await maybeNotifyGrabHint(rule, order);
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
    window.localStorage.setItem("minGrabProfit", "abc");
    await maybeNotifyGrabHint(rule, order);
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
    window.localStorage.setItem("minGrabProfit", "0");
    await maybeNotifyGrabHint(rule, order);
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
  });

  test("利润达标推送 msgType=16，未达标不推", async () => {
    window.localStorage.setItem("minGrabProfit", "100");
    await maybeNotifyGrabHint(rule, { ...order, order_number: "MG-A" });
    expect(sendWxPusherMessage).not.toHaveBeenCalled();

    window.localStorage.setItem("minGrabProfit", "15");
    await maybeNotifyGrabHint(rule, { ...order, order_number: "MG-B" });
    expect(sendWxPusherMessage).toHaveBeenCalledTimes(1);
    const arg = sendWxPusherMessage.mock.calls[0][0];
    expect(arg.msgType).toBe(16);
    expect(arg.expectProfit).toBe("19.40");
    expect(arg.grabThreshold).toBe("15");
  });

  test("成本缺失不误报", async () => {
    window.localStorage.setItem("minGrabProfit", "1");
    await maybeNotifyGrabHint(
      { offer_end_amount: 30 },
      { ...order, order_number: "MG-C" }
    );
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
  });

  test("同订单冷却内只推一次", async () => {
    window.localStorage.setItem("minGrabProfit", "15");
    const o = { ...order, order_number: "MG-D" };
    await maybeNotifyGrabHint(rule, o);
    await maybeNotifyGrabHint(rule, o);
    expect(sendWxPusherMessage).toHaveBeenCalledTimes(1);
  });
});
