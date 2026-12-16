// 无秒单接口平台「利润达标提醒」单元测试
jest.mock("@/utils/utils.js", () => ({
  calcCount: jest.fn(),
  roundToHalf: jest.fn(),
  mulDecimal: (a, b) => Math.round(Number(a) * 100 * Number(b) * 100) / 10000,
  addDecimal: (a, b) => Math.round((Number(a) + Number(b)) * 100) / 100,
  subDecimal: (a, b) => Math.round((Number(a) - Number(b)) * 100) / 100,
  sendWxPusherMessage: jest.fn(() => Promise.resolve({ code: 200 }))
}));

import { sendWxPusherMessage } from "@/utils/utils.js";
import { calcGrabProfit } from "@/common/autoTicket/buyTicket/common/offerHelper.js";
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

  test("阈值留空/非数字不推送", async () => {
    await maybeNotifyGrabHint(rule, order);
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
    window.localStorage.setItem("minGrabProfit", "abc");
    await maybeNotifyGrabHint(rule, order);
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
  });

  // 2026-12-16：阈值 "0" 与麻花/票圣对齐为「达标即推」（麻花在阈值 0 时是全秒单），
  // 不再按旧实现的 threshold <= 0 直接 return
  test("阈值 0 与麻花同口径：达标即推", async () => {
    window.localStorage.setItem("minGrabProfit", "0");
    await maybeNotifyGrabHint(rule, { ...order, order_number: "MG-ZERO" });
    expect(sendWxPusherMessage).toHaveBeenCalledTimes(1);
    expect(sendWxPusherMessage.mock.calls[0][0].grabThreshold).toBe("0");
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

  // 2026-12-16：calcGrabProfit 守卫——原 _getProfit 遇 undefined 会抛 DecimalError，
  // 导致麻花/票圣整单报价失败；统一后返回 NaN，不推提醒
  test("成本/报价/票数缺失或非法均不误报", async () => {
    window.localStorage.setItem("minGrabProfit", "1");
    const cases = [
      { offer_end_amount: 30 }, // 缺 cost_price
      { cost_price: 20 }, // 缺 offer_end_amount
      { cost_price: "abc", offer_end_amount: 30 }, // cost_price 非数字
      { cost_price: -5, offer_end_amount: 30 }, // cost_price 为负
      { cost_price: null, offer_end_amount: 30 }, // null 按缺失
      { cost_price: "", offer_end_amount: 30 }, // 空串按缺失
      { cost_price: 20, offer_end_amount: null } // 报价 null 按缺失
    ];
    for (const [i, r] of cases.entries()) {
      await maybeNotifyGrabHint(r, {
        ...order,
        order_number: `MG-GUARD-${i}`
      });
    }
    // 票数缺失/非法
    await maybeNotifyGrabHint(rule, {
      ...order,
      order_number: "MG-GUARD-NUM",
      ticket_num: undefined
    });
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
  });

  test("阈值 0/负数时，缺失或非法利润不得当成 0 元利润推送", async () => {
    const invalidRules = [
      { offer_end_amount: 30 }, // 缺 cost_price
      { cost_price: 20 }, // 缺 offer_end_amount
      { cost_price: "abc", offer_end_amount: 30 }, // cost_price 非数字
      { cost_price: -5, offer_end_amount: 30 }, // cost_price 为负
      { cost_price: null, offer_end_amount: 30 }, // null 按缺失
      { cost_price: 20, offer_end_amount: "" } // 空串按缺失
    ];
    for (const threshold of ["0", "-1"]) {
      window.localStorage.setItem("minGrabProfit", threshold);
      for (const [i, r] of invalidRules.entries()) {
        const profit = calcGrabProfit(r, {
          ...order,
          order_number: `MG-ZERO-GUARD-${threshold}-${i}`
        });
        expect(Number.isNaN(profit)).toBe(true);
        await maybeNotifyGrabHint(r, {
          ...order,
          order_number: `MG-ZERO-GUARD-${threshold}-${i}`
        });
      }
      await maybeNotifyGrabHint(rule, {
        ...order,
        order_number: `MG-ZERO-GUARD-${threshold}-NUM`,
        ticket_num: undefined
      });
    }
    expect(sendWxPusherMessage).not.toHaveBeenCalled();
  });

  // 2026-12-16：cost_price = 0 是合法零成本单，不应被守卫误拦（原 grabHint 的 <= 0 会拦）
  test("零成本单正常计入利润", async () => {
    window.localStorage.setItem("minGrabProfit", "10");
    await maybeNotifyGrabHint(
      { cost_price: 0, offer_end_amount: 30 },
      { ...order, order_number: "MG-ZERO-COST" }
    );
    expect(sendWxPusherMessage).toHaveBeenCalledTimes(1);
    // (30 - 0 - 30*0.01) * 2 = 29.7 * 2 = 59.4
    expect(sendWxPusherMessage.mock.calls[0][0].expectProfit).toBe("59.40");
  });

  test("同订单冷却内只推一次", async () => {
    window.localStorage.setItem("minGrabProfit", "15");
    const o = { ...order, order_number: "MG-D" };
    await maybeNotifyGrabHint(rule, o);
    await maybeNotifyGrabHint(rule, o);
    expect(sendWxPusherMessage).toHaveBeenCalledTimes(1);
  });
});
