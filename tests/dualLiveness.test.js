const health = require("@/common/core/pullOwner/pullHealth");
const { quoteDeadline } = require("@/common/core/dualPolicy");
const { rendererLeases } = require("../electron/main/rendererLeases");

test("R04 主进程终止等待中的认领，过期的渲染进程不能保活", () => {
  const leases = rendererLeases();
  const mark = leases.begin("mayi", 1);
  expect(leases.current("mayi", mark)).toBe(true);
  expect(leases.expired("mayi", 30002)).toBe(true);
  leases.release("mayi");
  expect(leases.current("mayi", mark)).toBe(false);
  expect(leases.expired("other", 30002)).toBe(false);
});
test("R06 芒果重放不得延长实际报价倒计时", () => {
  expect(quoteDeadline({ quote_countdown: 10 }, 1000)).toBe(11000);
  expect(quoteDeadline({ quote_countdown: 10 }, null)).toBe(0);
  expect(quoteDeadline({}, 1000)).toBe(0);
});
test("R11 单方法连续失败、卡死、空列表恢复、暂停前迟到结果", async () => {
  jest.useFakeTimers();
  try {
    health.resetPullHealth(["mayi"]);
    const pull = fn => health.observePull("mayi", "fetchTicketOrderList", fn);
    const fail = () =>
      pull(async () => {
        throw Error("failed");
      }).catch(() => {});
    await fail();
    await fail();
    await pull(async () => []);
    await fail();
    expect(health.assertPullHealth).not.toThrow();
    await fail();
    await fail();
    expect(health.assertPullHealth).toThrow();
    health.resetPullHealth(["mayi"]);
    let done;
    const delayed = pull(
      () =>
        new Promise(resolve => {
          done = resolve;
        })
    );
    health.resetPullHealth(["mayi"]);
    done([]);
    await expect(delayed).rejects.toThrow();
    jest.advanceTimersByTime(120001);
    expect(health.assertPullHealth).toThrow();
  } finally {
    jest.useRealTimers();
  }
});
