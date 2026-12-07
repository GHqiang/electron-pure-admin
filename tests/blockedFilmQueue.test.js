// 影片全局屏蔽：队列级丢弃链路测试
// 覆盖：
//  1) blocked_film 走既有 discard 证据链，err_type=20（不再误用 17）
//  2) 其它入队前丢弃原因仍按 17/18/19 分类
//  3) 即时屏蔽（订单已入队后触发）用 force 绕过 handledOrders 拦截补记证据
import BaseOfferQueue from "@/common/core/BaseOfferQueue.js";

const makeQueue = () => new BaseOfferQueue({}, "haha");

describe("影片全局屏蔽：队列丢弃链路", () => {
  test("blocked_film 走 discard，err_type=20，且不进入 processed", () => {
    const q = makeQueue();
    q._recordPullEvidence = jest.fn();
    q._recordDiscard = jest.fn();

    const { processed, filtered } = q._recordQuoteableEvidence(
      [
        {
          order: { order_number: "B001", film_name: "某某电影" },
          detail: {
            reason: "blocked_film",
            app_name: "wanda",
            detail: {
              source: "blockedFilm",
              film_name: "某某电影",
              matched: "某某电影"
            }
          }
        }
      ],
      1
    );

    expect(filtered).toBe(1);
    expect(processed).toEqual([]);
    expect(q._recordDiscard).toHaveBeenCalledWith(
      expect.objectContaining({ order_number: "B001" }),
      expect.objectContaining({ reason: "blocked_film", errType: 20 })
    );
  });

  test("其它入队前丢弃原因仍按 17/18/19 分类", () => {
    const q = makeQueue();
    q._recordPullEvidence = jest.fn();
    q._recordDiscard = jest.fn();

    q._recordQuoteableEvidence(
      [
        {
          order: { order_number: "L1" },
          detail: { reason: "not_login", app_name: "wanda" }
        },
        {
          order: { order_number: "D1" },
          detail: { reason: "disabled_series", app_name: "wanda", detail: {} }
        },
        {
          order: { order_number: "U1" },
          detail: { reason: "unknown_cinema", app_name: "" }
        }
      ],
      3
    );

    expect(q._recordDiscard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errType: 17 })
    );
    expect(q._recordDiscard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errType: 18 })
    );
    expect(q._recordDiscard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errType: 19 })
    );
  });

  test("force=true：订单已在 handledOrders 时也补记丢弃证据（即时屏蔽路径）", () => {
    const q = makeQueue();
    q.handledOrders.set("haha_B002", 1);
    q._enqueueDiscardRecord = jest.fn();
    q._uploadTraceEvidence = jest.fn();

    q._recordDiscard(
      { order_number: "B002", film_name: "某某电影" },
      {
        reason: "blocked_film",
        errType: 20,
        errMsg: "入队前丢弃：影片已被全局屏蔽",
        detail: { source: "blockedFilm" },
        appName: "wanda",
        force: true
      }
    );

    expect(q._enqueueDiscardRecord).toHaveBeenCalledTimes(1);
    expect(q._uploadTraceEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        des: expect.stringContaining("blocked_film")
      })
    );
  });

  test("force=false（默认）：已入队/已处理订单不补记（保持既有语义）", () => {
    const q = makeQueue();
    q.handledOrders.set("haha_B003", 1);
    q._enqueueDiscardRecord = jest.fn();
    q._uploadTraceEvidence = jest.fn();

    q._recordDiscard(
      { order_number: "B003" },
      { reason: "blocked_film", errType: 20, errMsg: "x" }
    );

    expect(q._enqueueDiscardRecord).not.toHaveBeenCalled();
    expect(q._uploadTraceEvidence).not.toHaveBeenCalled();
  });

  test("丢弃文案包含片名与命中项", () => {
    const q = makeQueue();
    const msg = q._buildDiscardMessage(
      {
        reason: "blocked_film",
        app_name: "wanda",
        detail: { film_name: "某某电影", matched: "某某电影（国语）" }
      },
      {}
    );
    expect(msg).toContain("影片已被全局屏蔽");
    expect(msg).toContain("某某电影");
    expect(msg).toContain("某某电影（国语）");
  });
});
