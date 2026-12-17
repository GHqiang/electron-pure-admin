/** @jest-environment node */
// Isolate renderer modules from Electron and real network clients.
const fs = require("fs"),
  build = require("esbuild"),
  path = require("path");
global.window = {
  localStorage: {
    setItem() {},
    getItem() {
      return null;
    }
  },
  dispatchEvent() {}
};
global.CustomEvent = class {};
const empty = () => ({}),
  base = {
    dualRun: true,
    dictTable: () => ({ dictInfo: {} }),
    useDataTableStore: empty,
    storeToRefs: empty,
    platTokens: empty,
    GET_APP_INFO: empty,
    audit: empty,
    assertReady: empty,
    resolveTicketOwner: async order => ({
      ownerAccount: (order.platform_account = "9")
    }),
    getDeviceId: () => "dev",
    getInstanceId: () => "dev-sfc_applet",
    getInstanceAppType: () => "sfc_applet",
    getCurrentTime: empty,
    defineStore: (_, opt) => () => Object.assign(opt.state(), opt.actions)
  };
class Logger {
  getLastErrMsgAndInfo() {
    return {};
  }
  resetRootErr() {}
  init() {}
  warn() {}
  errorSave() {}
  infoSave() {}
  async logUpload() {}
}
function load(file, over = {}) {
  const m = { exports: {} },
    code = build.transformSync(
      fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"),
      { format: "cjs", loader: "js", target: "node18" }
    ).code;
  new Function("module", "exports", "require", code)(
    m,
    m.exports,
    k => over[k] || (/logger/.test(k) ? Logger : base)
  );
  return m.exports;
}

const core = "src/common/core/";
test("R01 暂停只释放等待单，已进入执行的订单继续去重", async () => {
  const Ticket = load(core + "BaseTicketQueue.js").default,
    t = new Ticket("demo");
  await t.start();
  t.isRunning = true;
  const push = n =>
    t.handleNewOrder({
      detail: {
        order_number: n,
        app_name: "demo",
        app_type_code: "sfc_applet",
        plat_name: "mayi"
      }
    });
  await push("running");
  t.queue.shift();
  await push("pending");
  window.__ackConfirmedOrders = new Map([
    ["demo_mayi_pending", 1],
    ["demo_mayi_running", 1]
  ]);
  t.stop();
  expect([...window.__ackConfirmedOrders.keys()]).toEqual(["demo_mayi_running"]);
  await t.start();
  t.isRunning = true;
  await push("running");
  await push("pending");
  expect(t.queue.map(o => o.order_number)).toEqual(["pending"]);
  expect([...window.__ackConfirmedOrders.keys()]).toEqual([
    "demo_mayi_running",
    "demo_mayi_pending"
  ]);
});
test("R02 算价调价各一次，两个独立账号按同一规则提交", async () => {
  const getEndOfferPrice = jest.fn(async () => ({
    endPrice: 40,
    offerRule: { id: 7 }
  }));
  const dynamicPrice = jest.fn(async () => 42),
    submitted = [],
    saved = [];
  Object.assign(base, {
    getQuoteAccounts: () => ["9", "10"],
    recordQuoteOutcome: empty,
    checkLoginAccess: empty,
    checkFilmBlocked: empty,
    getOfferFailType: empty,
    recordOfferTimeoutGuardOutcome: empty,
    GET_APP_TYPE_LIST: () => [],
    getPlatFeeRate: () => 0,
    platTokens: () => ({ userInfo: { rule: 2 } }),
    releaseAfterWork: empty,
    withAppGate: (_, kind, order, gate, fn) => fn(gate),
    getAccountParamContext: empty,
    dynamicPrice,
    createAccountView: (_, id) => ({
      config: { features: {}, params: { offerParams: x => x } },
      submitOffer: async p => {
        submitted.push([id, p.price, p.offerRule.id]);
        return { ok: true };
      }
    })
  });
  const Offer = load(core + "BaseOfferQueue.js", {
    "../autoTicket/commonOfferHandle.js": () => ({ getEndOfferPrice })
  }).default;
  const q = Object.create(Offer.prototype);
  Object.assign(q, {
    isRunning: true,
    platName: "mayi",
    logger: new Logger(),
    runningCountBySeries: new Map(),
    _getRunningOrders: () => [],
    _getSeriesTimeout: () => 30000,
    getSeriesKey: () => "sfc_applet",
    _acquireOfferAppGateLease: async () => ({ mode: "off" }),
    _resolveOfferTimeoutGuard: () => ({ enabled: false }),
    addOfferRecordWithWalletFallback: async row =>
      saved.push([
        row.platform_account,
        row.offer_end_amount,
        row.offer_rule_id,
        row.order_status
      ])
  });
  await q.orderHandle({
    order_number: "x",
    app_name: "a",
    plat_name: "mayi",
    offer_end_time: Date.now() + 100000
  });
  expect(submitted.sort()).toEqual([
    ["10", 42, 7],
    ["9", 42, 7]
  ]);
  expect(saved.sort()).toEqual([
    ["10", 42, 7, "1"],
    ["9", 42, 7, "1"]
  ]);
  expect(getEndOfferPrice).toHaveBeenCalledTimes(1);
  expect(dynamicPrice).toHaveBeenCalledTimes(1);
});
test("R03 旧字典 on 不覆盖专包 shadow", async () => {
  base.runConfig = () => ({
    getString: k => (k.endsWith("Mode") ? "shadow" : "90000")
  });
  const price = load(core + "memberPriceService.js", {
    "@/api/sv-api": {
      queryDictList: async () => ({
        data: {
          dictList: [{ dict_type: "memberPriceCacheMode", dict_value: "on" }]
        }
      })
    }
  });
  expect((await price.getMemberPriceCacheConfig()).mode).toBe("shadow");
});
test("R05 释放前发出的 resolve 迟到不能恢复 owner", async () => {
  let cb;
  window.ipcRenderer = {
    invoke: async channel =>
      channel.endsWith("release")
        ? { ok: true }
        : new Promise(resolve => (cb = resolve))
  };
  const owner = load(core + "pullOwner/pullOwnerState.js", {
    "./pullOwnerConfig": { getPullOwnerMode: () => "on", getOwnerPrefs: empty }
  });
  const f = owner.ensurePullOwnerRole("mayi");
  await owner.releasePullOwnerRole("mayi");
  cb({ role: "owner", port: 1 });
  await f;
  expect(owner.getPullOwnerState("mayi").role).toBe("off");
});
test("R09 拒绝整页，保持游标并重试", async () => {
  const row = {
    scopeType: "global",
    scopeKey: "",
    configKey: "x",
    status: 1,
    configValue: "1"
  };
  const store = load("src/store/runConfig.js", {
    "@/api/sv-api": {
      pullRunConfig: async ({ sinceVersion: v }) => ({
        data: {
          serverVersion: 2,
          nextVersion: 2,
          rejected: v < 2 ? [row] : [],
          items: [row]
        }
      })
    }
  }).runConfig();
  store.version = 1;
  store.ack = jest.fn();
  await store.pull();
  await store.pull();
  expect(store.lastApplyResult).toBe("rejected");
  expect(store.version).toBe(1);
  expect(store.items).toHaveLength(0);
});

test.each(["9", "10"])(
  "R02 中标账号 %s 忽略设备登录和旧快照，拒绝错配记录",
  async winner => {
    const queryOfferInfo = jest.fn(async params => ({
      data: { offerInfo: { ...params, offer_rule_id: 7 } }
    }));
    const Buy = load(core + "BaseBuyTicket.js", {
      "@/api/sv-api": { queryOfferInfo }
    }).default;
    const q = Object.create(Buy.prototype);
    q.order = {
      plat_name: "mangguo",
      app_name: "app",
      platform_account: winner,
      order_number: "n",
      _cachedOfferRule: { offer_rule_id: 1 }
    };
    q.logger = new Logger();
    await q.getOrderOfferRule();
    expect(queryOfferInfo).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: winner, platform_account: winner })
    );
    expect(q.offerRule.offer_rule_id).toBe(7);
    queryOfferInfo.mockResolvedValueOnce({
      data: { offerInfo: { user_id: winner, platform_account: "other" } }
    });
    await q.getOrderOfferRule();
    expect(q.offerRule).toBeNull();
  }
);

test.each(["Mayi", "Mangguo"])(
  "R01/R07 %s 使用待出票登录策略并按单核对，查询失败不得派发",
  async name => {
    const plat = name.toLowerCase();
    const api = {
      queryTicketList: jest
        .fn()
        .mockRejectedValueOnce(Error("offline"))
        .mockResolvedValueOnce({
          data: { ticketList: [{ order_number: "123", app_name: "cinema" }] }
        })
        .mockResolvedValueOnce({ data: { ticketList: [] } })
    };
    const check = () => true;
    const getCinemaFlag = jest.fn(
      (order, split, ticket, lookup) => ticket && lookup("cinema") && "cinema"
    );
    Object.assign(base, {
      ticketLoginCheck: () => check,
      getCinemaFlag,
      logUpload: empty,
      platTokens: () => ({ userInfo: { user_id: 9 } })
    });
    const Fetcher = load(
      "src/common/platform/fetchers/" + name + "OrderFetcher.js",
      {
        "../../core/BaseOrderFetcher.js": class {},
        "@/api/sv-api.js": api
      }
    ).default;
    const q = Object.create(Fetcher.prototype);
    Object.assign(q, {
      isRunning: true,
      logger: new Logger(),
      filterNewOrders: rows => rows,
      recordOrder: jest.fn(),
      platOrderList: [],
      platformAdapter: {
        fetchTicketOrderList: async () => [
          { tradeno: "123", order_number: "123" }
        ]
      },
      logOrderEvent: empty,
      sendNewOrderMsg: jest.fn()
    });
    await q.fetchOrders();
    await q.fetchOrders();
    expect(q.sendNewOrderMsg).not.toHaveBeenCalled();
    await q.fetchOrders();
    expect(getCinemaFlag).toHaveBeenCalledWith(
      expect.anything(),
      true,
      true,
      check
    );
    expect(api.queryTicketList).toHaveBeenCalledWith(
      expect.objectContaining({
        order_number: "123",
        app_name: "cinema",
        plat_name: plat
      })
    );
    expect(q.sendNewOrderMsg).toHaveBeenCalledTimes(1);
  }
);
