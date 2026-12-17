const { createApp, nextTick } = require("vue");
const seed = require("../doc/runbooks/2026-12-17-user9-user10-配置种子.json");

global.__DUAL_RUN__ = true;

const mockState = {
  user: { user_id: 9, rule: "2", phone: "13900000009" },
  deviceId: "A",
  appType: "sfc_applet",
  instanceId: "A-sfc_applet",
  store: {
    version: 7,
    serverVersion: 7,
    lastApplyResult: "ok",
    lastPullAt: Date.now(),
    conflicts: [],
    items: [],
    getString(k) {
      return this.items.find(i => i.configKey === k)?.configValue || "";
    },
    getJson(k) {
      return JSON.parse(this.getString(k) || "null");
    },
    resolveRaw(k) {
      return this.getString(k);
    }
  }
};

const appTypeMap = {
  SFC_1: "sfc_applet",
  WANDA_1: "wanda_applet",
  UME_1: "ume_h5",
  FH_1: "fenghuang_applet"
};

const mockApi = {
  queryLoginList: jest.fn(),
  queryRunConfigInstances: jest.fn(),
  updateUser: jest.fn()
};
const createdQueues = [];
const mockOffer = jest.fn();
const mockFetch = jest.fn();
const mockTicket = jest.fn();
const mockEnsureRole = jest.fn();

const mockAxiosPost = jest.fn(async () => ({ data: { code: 1 } }));
jest.mock("axios", () => ({
  __esModule: true,
  default: {
    post: (...args) => mockAxiosPost(...args),
    create: () => ({
      interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
      get: jest.fn(),
      post: jest.fn()
    })
  }
}));
jest.mock("@/common/autoTicket/commonQuanStock", () => ({}));
jest.mock("@/common/index", () => ({ bindOrderCinemaApi: jest.fn(), APP_API_OBJ: {} }));
jest.mock("@/common/factories/PlatformFactory", () => ({}));
jest.mock("@/common/core/appGateEntry", () => ({ withAppGate: (_a, _b, fn) => fn() }));
jest.mock("@/store/dictTable", () => ({ dictTable: () => ({ dictInfo: {} }) }));
jest.mock("@/common/core/memberPriceMetrics", () => ({}));
jest.mock("@/common/core/offerMetricRuntime", () => ({}));
jest.mock("@/common/ruleStoreRefresh", () => jest.fn());
jest.mock("@/common/autoTicket/buyTicket/fenghuang/cinemaManage", () => class {});
jest.mock("@/common/autoTicket/buyTicket/fenghuang/seatManage", () => class {});
jest.mock("@/common/autoTicket/buyTicket/fenghuang/cardQuanManage", () => class {});
jest.mock("@/common/autoTicket/buyTicket/fenghuang/orderManage", () => class {});
jest.mock("@/common/autoTicket/buyTicket/common/cinemaListSummary", () => ({}));
jest.mock("@/common/autoTicket/buyTicket/common/movieResolver", () => ({}));
jest.mock("@/api/sv-api", () => ({ __esModule: true, default: mockApi }));
jest.mock("@/store/runConfig", () => ({ runConfig: () => mockState.store }));
jest.mock("@/store/platTokens", () => ({
  platTokens: () => ({ userInfo: mockState.user, selfToken: "jwt-self" })
}));
jest.mock("@/common/constant", () => ({
  GET_APP_INFO: app =>
    appTypeMap[app] ? { app_type_code: appTypeMap[app] } : undefined,
  GROUP_LIST: [],
  ONE_STEP_PLAT_LIST: []
}));
jest.mock("@/common/factories/QueueFactory.js", () => ({
  offerQueueFactory: { getOfferQueue: (...args) => mockOffer(...args) },
  fetchOrderQueueFactory: { getFetchOrderQueue: (...args) => mockFetch(...args) }
}));
jest.mock("@/common/autoTicket/comTicketHandle", () => ({
  getTicketQueue: (...args) => mockTicket(...args)
}));
jest.mock("@/common/core/pullOwner/pullOwnerState", () => ({
  getPullOwnerState: () => ({ mode: "on", role: "owner" }),
  ensurePullOwnerRole: (...args) => mockEnsureRole(...args)
}));
jest.mock("@/common/core/platformAccounts/accountService", () => ({
  ensurePlatformAccounts: async () =>
    [9, 10].map(platformAccount => ({
      platformAccount,
      token: "tok" + platformAccount,
      subToken: "sub" + platformAccount,
      userUUID: "uuid" + platformAccount
    }))
}));
jest.mock("@/common/core/pullOwner/adapterWrapper", () => ({
  acceptsType: (_plat, type) => {
    const devRow = mockState.store.items.find(
      i => i.configKey === "activeAppTypes" && i.scopeKey === mockState.deviceId
    );
    const list = devRow ? JSON.parse(devRow.configValue) : [];
    return !!type && list.includes(type);
  }
}));
jest.mock("@/utils/utils", () => ({
  getCurrentTime: () => "2026-12-17 16:00:00",
  formatErrInfo: err => (typeof err === "string" ? err : JSON.stringify(err)),
  logUpload: jest.fn(async () => {}),
  traceUpload: jest.fn(async () => {}),
  getDeviceId: () => mockState.deviceId,
  getInstanceId: () => mockState.instanceId,
  getInstanceAppType: () => mockState.appType,
  getCinemaLoginInfoList: (split, rows = []) =>
    rows
      .filter(
        r => !split || !r.link_user_id || String(r.link_user_id) === String(mockState.user.user_id)
      )
      .slice()
      .sort(
        (a, b) =>
          Number(b.first === "1") - Number(a.first === "1") ||
          Number(b.mobile === mockState.user.phone) -
            Number(a.mobile === mockState.user.phone)
      )
}));

const policy = require("@/common/core/dualPolicy");
const runtime = require("@/common/core/dualRun");
const { orderLogins } = require("@/common/core/loginMapping");
const { validation, pauseValidation } = require("@/common/core/validationQueues");
const ValidationPanel = require("@/components/ValidationPanel.vue").default;
const Logger = require("@/common/logger").default;
const { saveFailLogToLocal } = require("@/common/localFailLog");
const { enqueueNetworkError } = require("@/common/networkErrorBatcher");

const allLoginRows = [
  { id: 101, rule: 2, app_name: "SFC_1", mobile: "13900000009", link_user_id: 9, session_id: "sid_sfc_9", member_pwd: "p1", is_xiaohao: 0, first: "0" },
  { id: 102, rule: 2, app_name: "SFC_1", mobile: "13800000102", link_user_id: 10, session_id: "sid_sfc_10", member_pwd: "p2", is_xiaohao: 0, first: "1" },
  { id: 201, rule: 2, app_name: "WANDA_1", mobile: "13800000201", link_user_id: 10, session_id: "sid_wd_10", member_pwd: "p3", is_xiaohao: 0, first: "0" },
  { id: 301, rule: 2, app_name: "UME_1", mobile: "13800000301", link_user_id: 9, session_id: "sid_ume_9", member_pwd: "p4", is_xiaohao: 0, first: "0" },
  { id: 302, rule: 2, app_name: "UME_1", mobile: "13900000010", link_user_id: 10, session_id: "sid_ume_10", member_pwd: "p5", is_xiaohao: 0, first: "0" },
  { id: 401, rule: 2, app_name: "FH_1", mobile: "13800000401", link_user_id: 9, session_id: "sid_fh_9", member_pwd: "p6", is_xiaohao: 0, first: "1" },
  { id: 402, rule: 2, app_name: "FH_1", mobile: "13900000010", link_user_id: 10, session_id: "sid_fh_10", member_pwd: "p7", is_xiaohao: 0, first: "0" }
];

const allInstances = Object.entries(policy.assignments).flatMap(([user, types]) =>
  types.map(app_type => {
    const device_id = user === "9" ? "A" : "B";
    return {
      device_id,
      app_type,
      active: true,
      heartbeatAgeMs: 0,
      sessionUserId: Number(user),
      instance_id: `${device_id}-${app_type}`,
      config_version: 7,
      apply_result: "ok"
    };
  })
);

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
  await new Promise(resolve => setTimeout(resolve, 0));
  await nextTick();
};

const makeQueue = (name, flag = "isRunning") => {
  const q = {
    name,
    [flag]: false,
    start: jest.fn(() => {
      q[flag] = true;
    }),
    stop: jest.fn(() => {
      q[flag] = false;
    })
  };
  createdQueues.push(q);
  return q;
};

function setupContext({ userId, deviceId, appType }) {
  mockState.user = {
    user_id: userId,
    rule: "2",
    phone: userId === 9 ? "13900000009" : "13900000010"
  };
  mockState.deviceId = deviceId;
  mockState.appType = appType;
  mockState.instanceId = `${deviceId}-${appType}`;
  mockState.store.lastPullAt = Date.now();
  mockState.store.items = seed.map(r => ({
    ...r,
    status: 1,
    scopeKey: r.scopeKey.replace("REPLACE_DEVICE_", ""),
    configValue: r.value
  }));
  window.ipcRenderer = {
    invoke: jest.fn(async () => ({
      ok: true,
      instanceId: mockState.instanceId,
      owned: ["mayi", "mangguo"]
    }))
  };
}

function mountPanel() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(ValidationPanel);
  app.mount(container);
  const findButton = text =>
    [...container.querySelectorAll("el-button")].find(
      el => el.textContent.trim() === text
    );
  return {
    container,
    findButton,
    unmount: () => {
      app.unmount();
      container.remove();
    }
  };
}

beforeEach(() => {
  createdQueues.length = 0;
  setupContext({ userId: 9, deviceId: "A", appType: "sfc_applet" });
  mockApi.queryLoginList.mockReset();
  mockApi.queryLoginList.mockResolvedValue({
    data: { loginList: allLoginRows, totalNum: allLoginRows.length }
  });
  mockApi.queryRunConfigInstances.mockReset();
  mockApi.queryRunConfigInstances.mockResolvedValue({
    data: { serverVersion: 7, instanceList: allInstances, conflicts: [] }
  });
  mockApi.updateUser.mockReset();
  mockEnsureRole.mockReset();
  mockEnsureRole.mockResolvedValue({ mode: "on", role: "owner", port: 9100 });
  mockOffer.mockReset();
  mockOffer.mockImplementation(p => makeQueue("offer:" + p));
  mockFetch.mockReset();
  mockFetch.mockImplementation(p => makeQueue("fetch:" + p));
  mockTicket.mockReset();
  mockTicket.mockImplementation(a => makeQueue("ticket:" + a, "isStart"));
  validation.status = "未开始";
  validation.busy = false;
  validation.report = "";
  localStorage.clear();
});

afterEach(() => {
  pauseValidation();
});

describe("ValidationPanel.vue real click workflow", () => {
  test("preflight check failure reports safe reason without switching to error state", async () => {
    mockApi.queryRunConfigInstances.mockResolvedValueOnce({
      data: { serverVersion: 6, instanceList: allInstances, conflicts: [] }
    });
    const panel = mountPanel();
    try {
      expect(panel.container.textContent).toContain("未开始");
      expect(panel.findButton("开始验证")).toBeTruthy();
      expect(panel.findButton("暂停验证")).toBeFalsy();

      panel.findButton("双机预检（不启动队列）").click();
      await flush();

      expect(validation.status).toBe("未开始");
      expect(panel.container.textContent).toContain("预检未通过");
      expect(panel.container.textContent).not.toContain("请暂停并联系技术");
      expect(createdQueues).toHaveLength(0);
    } finally {
      panel.unmount();
    }
  });

  test("full button lifecycle: check -> start -> rapid pause/resume -> in-flight error -> pause -> resume", async () => {
    let rejectInFlight;
    const panel = mountPanel();
    try {
      // 1. Technical preflight check
      panel.findButton("双机预检（不启动队列）").click();
      await flush();
      expect(validation.status).toBe("未开始");
      expect(panel.container.textContent).toContain("可用 2 条");
      expect(panel.container.textContent).toContain("跨用户 1");
      expect(createdQueues).toHaveLength(0);

      // 2. Click 开始验证
      localStorage.setItem("__queueSnapshot", "legacy");
      panel.findButton("开始验证").click();
      await flush();
      expect(validation.status).toBe("运行中");
      expect(localStorage.getItem("__queueSnapshot")).toBeNull();
      expect(panel.findButton("暂停验证")).toBeTruthy();
      expect(panel.findButton("开始验证")).toBeFalsy();
      expect(createdQueues.map(q => q.name)).toEqual([
        "ticket:SFC_1",
        "offer:mayi",
        "fetch:mayi",
        "offer:mangguo",
        "fetch:mangguo"
      ]);

      // 3. Rapid pause -> resume -> pause
      panel.findButton("暂停验证").click();
      await flush();
      expect(validation.status).toBe("已暂停");
      expect(panel.container.textContent).toContain("请等待技术确认后再继续。");
      expect(panel.findButton("继续验证")).toBeTruthy();

      // Next start has an in-flight fetcher rejection AFTER entering 运行中
      mockFetch.mockImplementationOnce(p => {
        const q = makeQueue("fetch:" + p);
        q.start = jest.fn(() => {
          q.isRunning = true;
          return new Promise((_res, rej) => {
            rejectInFlight = rej;
          });
        });
        return q;
      });
      panel.findButton("继续验证").click();
      await flush();
      expect(validation.status).toBe("运行中");

      // Trigger in-flight failure
      rejectInFlight(new Error("token=secret_should_not_leak"));
      await flush();
      expect(validation.status).toBe("异常");
      expect(panel.container.querySelector("el-alert")?.getAttribute("title")).toBe(
        "请暂停并联系技术"
      );
      expect(panel.container.textContent).not.toContain("secret_should_not_leak");
      expect(createdQueues.every(q => q.stop.mock.calls.length >= 1)).toBe(true);

      // Operator clicks 暂停验证 after error
      panel.findButton("暂停验证").click();
      await flush();
      expect(validation.status).toBe("已暂停");
      expect(panel.findButton("继续验证")).toBeTruthy();
      expect(mockApi.updateUser).not.toHaveBeenCalled();
    } finally {
      panel.unmount();
    }
  });
});

describe("all four series isolation and cross-user pools", () => {
  test.each([
    { userId: 9, deviceId: "A", appType: "sfc_applet", app: "SFC_1", expectedIds: [102, 101], deniedApp: "UME_1" },
    { userId: 9, deviceId: "A", appType: "wanda_applet", app: "WANDA_1", expectedIds: [201], deniedApp: "FH_1" },
    { userId: 10, deviceId: "B", appType: "ume_h5", app: "UME_1", expectedIds: [302, 301], deniedApp: "SFC_1" },
    { userId: 10, deviceId: "B", appType: "fenghuang_applet", app: "FH_1", expectedIds: [401, 402], deniedApp: "WANDA_1" }
  ])(
    "user $userId ($appType) uses full pool with base order and rejects foreign series",
    async ({ userId, deviceId, appType, app, expectedIds, deniedApp }) => {
      setupContext({ userId, deviceId, appType });
      await runtime.preflight();
      expect(orderLogins({ app_name: app, plat_name: "mayi" }).map(r => r.id)).toEqual(
        expectedIds
      );
      expect(orderLogins({ app_name: app, plat_name: "mangguo" }).map(r => r.id)).toEqual(
        expectedIds
      );
      expect(() => orderLogins({ app_name: deniedApp, plat_name: "mayi" })).toThrow();
      expect(() => orderLogins({ app_name: app, plat_name: "lieren" })).toThrow();
    }
  );
});

describe("client sensitive log redaction and Fenghuang card session", () => {
  test("redactText masks credentials and phones while keeping valid JSON and long order numbers", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJpZCI6OX0.signatureValue123456";
    const sample = JSON.stringify({
      msg: "座位已被锁定",
      order_number: "202612171380013800099",
      mobile: "13712345678",
      session_id: "sess_raw_secret",
      member_pwd: "123456",
      authorization: "Bearer " + jwt,
      url: "/users/login?name=u9&pwd=RawPassword9"
    });
    const masked = policy.redactText(sample);
    expect(() => JSON.parse(masked)).not.toThrow();
    const parsed = JSON.parse(masked);
    expect(parsed.msg).toBe("座位已被锁定");
    expect(parsed.order_number).toBe("202612171380013800099");
    expect(masked).not.toMatch(/13712345678|sess_raw_secret|123456|signatureValue|RawPassword9/);
  });

  test("Logger preserves change-seat reason in memory cache while redacting all secrets", () => {
    const logger = new Logger({ logType: 3, isPrint: false });
    logger.init({ plat_name: "mayi", app_name: "FH_1", order_number: "ord1" });
    logger.errorSave("第1次锁定座位异常 13800138000", {
      error: {
        msg: "座位已被锁定",
        session_id: "sid_fh_secret",
        member_pwd: "654321",
        mobile: "13800138000"
      },
      params: { fenghuangToken: "tok_fh_secret" }
    });
    expect(logger.logList[0].des).toBe("客户端业务日志 error");
    expect(logger.logList[0].info).toBeUndefined();
    const { err_msg, err_info } = logger.getLastErrMsgAndInfo();
    expect(err_info).toContain("座位已被锁定");
    expect(err_msg + err_info).not.toMatch(/13800138000|sid_fh_secret|654321|tok_fh_secret/);
  });

  test("localFailLog scrubs non-dual_run entries before writing to disk", () => {
    const invoke = jest.fn(async () => true);
    window.ipcRenderer = { invoke };
    saveFailLogToLocal(
      [
        {
          des: "机器服务网络连接异常",
          level: "error",
          info: { url: "/users/login?name=u9&pwd=MyPassword", token: "raw_tok" }
        },
        {
          des: "dual_run.quote_result",
          level: "info",
          info: { platform_account: "9", result: "accepted" }
        }
      ],
      { plat_name: "jiqi" },
      "network-error"
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    const written = invoke.mock.calls[0][1].content;
    expect(written).not.toMatch(/MyPassword|raw_tok|\/users\/login/);
    expect(written).toContain("dual_run.quote_result");
    expect(written).toContain("客户端业务日志 error");
  });

  test("networkErrorBatcher scrubs raw error payloads before uploading", async () => {
    jest.useFakeTimers();
    try {
      mockAxiosPost.mockClear();
      enqueueNetworkError(
        { plat_name: "jiqi", app_name: "", order_number: "", type: "" },
        [
          {
            opera_time: "2026-12-17 16:00:00",
            des: "机器服务网络连接异常",
            level: "error",
            info: { error: "pwd=SuperSecret99&token=RawJwtToken" }
          }
        ]
      );
      await jest.advanceTimersByTimeAsync(30000);
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      const body = JSON.stringify(mockAxiosPost.mock.calls[0][1]);
      expect(body).not.toMatch(/SuperSecret99|RawJwtToken/);
      expect(body).toContain("客户端业务日志 error");
    } finally {
      jest.useRealTimers();
    }
  });

  test("Fenghuang getMemberPrice uses card-holding cross-user login session and aligns cache key", async () => {
    setupContext({ userId: 10, deviceId: "B", appType: "fenghuang_applet" });
    await runtime.preflight();
    const FenghuangOffer = require("@/common/autoTicket/buyTicket/fenghuang/offerManage").default;
    const offer = Object.create(FenghuangOffer.prototype);
    const order = { app_name: "FH_1", plat_name: "mayi", order_number: "ord_fh", ticket_num: 1 };
    let capturedCacheSession = "";
    let capturedSeatToken = "";
    offer.order = order;
    offer.logger = { infoSave: jest.fn(), errorSave: jest.fn() };
    // Login 401 is first="1" (no card); cross-user/second login 402 owns the card!
    offer.fetchAvailableCards = jest.fn(async () => [
      { mobile: "13900000010", card_discount: 85 }
    ]);
    offer.fetchRealMemberPriceWithCache = jest.fn(async ({ sessionId, loader }) => {
      capturedCacheSession = sessionId;
      return await loader();
    });
    offer.seatManage = {
      getSeatLayout: jest.fn(async params => {
        capturedSeatToken = params.fenghuangToken;
        return { areaInfoList: [{ areaId: "A1", salePrice: 40 }], seatData: [{ areaId: "A1", seatCode: "S1", status: "N" }] };
      })
    };
    offer.getSeatPriceByTicket = jest.fn(async () => 40);
    offer.calculateBestDiscount = jest.fn((_cards, price) => ({ real_member_price: price, cost_price: 34 }));

    const res = await offer.getMemberPrice({
      order,
      movieData: { cinemaLinkId: "C1", scheduleId: "SC1", scheduleKey: "K1" },
      minAddAmountRule: { id: 1 }
    });
    expect(res).toEqual({ real_member_price: 40, cost_price: 34 });
    expect(capturedSeatToken).toBe("sid_fh_10");
    expect(capturedCacheSession).toBe("sid_fh_10");
  });
});
