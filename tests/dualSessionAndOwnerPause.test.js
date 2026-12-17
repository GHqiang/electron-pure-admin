global.__DUAL_RUN__ = true;

const fs = require("fs");
const path = require("path");
const { setActivePinia, createPinia } = require("pinia");

const mockDevice = {
  deviceId: "DEV-A",
  appType: "sfc_applet",
  instanceId: "DEV-A-sfc_applet"
};

const mockRemoveToken = jest.fn();
jest.mock("@/utils/auth", () => ({
  removeToken: (...args) => mockRemoveToken(...args),
  setToken: jest.fn(),
  userKey: "user-info"
}));

jest.mock("@/utils/utils", () => ({
  getDeviceId: () => mockDevice.deviceId,
  getInstanceId: () => mockDevice.instanceId,
  getInstanceAppType: () => mockDevice.appType,
  getCurrentTime: () => "2026-12-17 18:00:00",
  formatErrInfo: e => String(e?.message || e)
}));

const { platTokens } = require("@/store/platTokens");
const {
  buildSessionLoginPayload,
  loginWithDualSession,
  cleanupCurrentWindowSession
} = require("@/common/core/dualSession");

describe("R4 客户端多会话登录、单会话登出与 401 窗口隔离", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    mockRemoveToken.mockClear();
    mockDevice.deviceId = "DEV-A";
    mockDevice.appType = "sfc_applet";
    mockDevice.instanceId = "DEV-A-sfc_applet";
  });

  test("四实例构造独立多会话登录载荷（POST body），绝不调用旧 GET /users/login", async () => {
    const cases = [
      { userId: 9, name: "user9", deviceId: "DEV-A", appType: "sfc_applet" },
      { userId: 9, name: "user9", deviceId: "DEV-A", appType: "wanda_applet" },
      { userId: 10, name: "user10", deviceId: "DEV-B", appType: "ume_h5" },
      { userId: 10, name: "user10", deviceId: "DEV-B", appType: "fenghuang_applet" }
    ];

    const seenInstanceIds = new Set();
    for (const c of cases) {
      mockDevice.deviceId = c.deviceId;
      mockDevice.appType = c.appType;
      mockDevice.instanceId = `${c.deviceId}-${c.appType}`;

      const api = {
        login: jest.fn(),
        sessionLogin: jest.fn(async payload => ({
          code: 1,
          data: {
            token: `jwt-${payload.instanceId}`,
            user: { user_id: c.userId, name: c.name, rule: 1 }
          }
        })),
        sessionLogout: jest.fn(async () => ({ code: 1 }))
      };

      const res = await loginWithDualSession({
        name: c.name,
        pwd: "secret-password",
        api
      });

      expect(res.allowed).toBe(true);
      expect(api.login).not.toHaveBeenCalled();
      expect(api.sessionLogin).toHaveBeenCalledWith({
        name: c.name,
        pwd: "secret-password",
        clientMode: "dual_run",
        deviceId: c.deviceId,
        instanceId: `${c.deviceId}-${c.appType}`,
        appType: c.appType
      });
      expect(api.sessionLogout).not.toHaveBeenCalled();
      seenInstanceIds.add(`${c.deviceId}-${c.appType}`);
    }
    expect(seenInstanceIds.size).toBe(4);
  });

  test("非 user 9/10 登录验证端时拒绝准入并立即吊销临时会话，不落本地 token", async () => {
    const api = {
      sessionLogin: jest.fn(async () => ({
        code: 1,
        data: {
          token: "temp-jwt-user11",
          user: { user_id: 11, name: "user11", rule: 2 }
        }
      })),
      sessionLogout: jest.fn(async () => ({ code: 1 }))
    };

    const res = await loginWithDualSession({
      name: "user11",
      pwd: "pwd11",
      api
    });

    expect(res.allowed).toBe(false);
    expect(api.sessionLogout).toHaveBeenCalledTimes(1);
    expect(api.sessionLogout).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        headers: { Authorization: "Bearer temp-jwt-user11" },
        skipAuthExpired: true
      })
    );
    expect(localStorage.getItem("selfToken")).toBeNull();
  });

  test("主动登出仅吊销当前窗口会话（POST /users/sessionLogout），并暂停本窗口队列与清理本窗口凭据", async () => {
    const store = platTokens();
    store.setSelfPlatToken({
      token: "win1-session-jwt",
      user: { user_id: 9, rule: 1 }
    });
    localStorage.setItem("user-info", JSON.stringify({ username: "user9" }));

    const pauseQueues = jest.fn();
    const stopRunConfig = jest.fn(async () => {});
    const api = {
      logout: jest.fn(),
      sessionLogout: jest.fn(async () => ({ code: 1 }))
    };

    await cleanupCurrentWindowSession({
      revokeServer: true,
      api,
      pauseQueues,
      stopRunConfig
    });

    expect(pauseQueues).toHaveBeenCalledTimes(1);
    expect(stopRunConfig).toHaveBeenCalledTimes(1);
    expect(api.logout).not.toHaveBeenCalled();
    expect(api.sessionLogout).toHaveBeenCalledTimes(1);
    expect(api.sessionLogout).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        headers: { Authorization: "Bearer win1-session-jwt" },
        skipAuthExpired: true
      })
    );
    expect(store.selfToken).toBe("");
    expect(localStorage.getItem("selfToken")).toBeNull();
    expect(localStorage.getItem("userInfo")).toBeNull();
    expect(localStorage.getItem("user-info")).toBeNull();
    expect(mockRemoveToken).toHaveBeenCalledTimes(1);
  });

  test("401 处理仅停本窗口队列、释放锁并清本窗口本地凭据，不调用服务端 logout 也不影响其他窗口", async () => {
    const store = platTokens();
    store.setSelfPlatToken({
      token: "expired-win1-jwt",
      user: { user_id: 9, rule: 1 }
    });

    const pauseQueues = jest.fn();
    const stopRunConfig = jest.fn(async () => {});
    const api = {
      logout: jest.fn(),
      sessionLogout: jest.fn()
    };

    await cleanupCurrentWindowSession({
      revokeServer: false,
      api,
      pauseQueues,
      stopRunConfig
    });

    expect(pauseQueues).toHaveBeenCalledTimes(1);
    expect(stopRunConfig).toHaveBeenCalledTimes(1);
    expect(api.logout).not.toHaveBeenCalled();
    expect(api.sessionLogout).not.toHaveBeenCalled();
    expect(store.selfToken).toBe("");
    expect(localStorage.getItem("selfToken")).toBeNull();
  });

  test("源码静态校验：login/index.vue 在 dualRun 走 loginWithDualSession，user.ts 与 sv-request.js 走隔离清理", () => {
    const loginSrc = fs.readFileSync(
      path.join(process.cwd(), "src/views/login/index.vue"),
      "utf8"
    );
    const userStoreSrc = fs.readFileSync(
      path.join(process.cwd(), "src/store/modules/user.ts"),
      "utf8"
    );
    const reqSrc = fs.readFileSync(
      path.join(process.cwd(), "src/utils/http/sv-request.js"),
      "utf8"
    );
    const apiSrc = fs.readFileSync(
      path.join(process.cwd(), "src/api/sv-api.js"),
      "utf8"
    );

    expect(loginSrc).toContain("loginWithDualSession");
    expect(loginSrc).toContain("svApi.login");
    expect(userStoreSrc).toContain("cleanupCurrentWindowSession({ revokeServer: true })");
    expect(reqSrc).toContain("cleanupCurrentWindowSession({ revokeServer: false })");
    expect(reqSrc).toContain("skipAuthExpired");
    expect(apiSrc).toContain('"/svpi/users/sessionLogin"');
    expect(apiSrc).toContain('"/svpi/users/sessionLogout"');
  });

  test("buildSessionLoginPayload 裁剪首尾空白且携带 clientMode=dual_run", () => {
    expect(buildSessionLoginPayload({ name: " user9 ", pwd: "abc" })).toEqual({
      name: "user9",
      pwd: "abc",
      clientMode: "dual_run",
      deviceId: "DEV-A",
      instanceId: "DEV-A-sfc_applet",
      appType: "sfc_applet"
    });
  });

  test("sv-request 拦截器在 dualRun 下并发 401 仅清理当前窗口一次，尊重 skipAuthExpired 与显式 Authorization", async () => {
    jest.resetModules();
    global.__DUAL_RUN__ = true;

    let reqInterceptor;
    let resFulfilled, resRejected;
    const mockCleanup = jest.fn(async () => {});
    const mockElMessage = jest.fn();
    mockElMessage.error = jest.fn();

    jest.doMock("axios", () => ({
      __esModule: true,
      default: {
        create: () => ({
          interceptors: {
            request: {
              use: fn => {
                reqInterceptor = fn;
              }
            },
            response: {
              use: (fn, reject) => {
                resRejected = reject;
                resFulfilled = fn;
              }
            }
          }
        })
      }
    }));
    jest.doMock("element-plus", () => ({ ElMessage: mockElMessage }));
    jest.doMock("@/common/core/dualSession", () => ({
      cleanupCurrentWindowSession: (...args) => mockCleanup(...args)
    }));
    jest.doMock("@/utils/utils", () => ({
      sendWxPusherMessage: jest.fn(async () => {}),
      getCurrentTime: () => "2026-12-17 18:00:00",
      formatErrInfo: e => String(e)
    }));
    jest.doMock("@/utils/http/retry-helper", () => ({ handleNetworkRetry: jest.fn() }));
    jest.doMock("@/common/localFailLog", () => ({ saveFailLogToLocal: jest.fn() }));
    jest.doMock("@/common/networkErrorBatcher", () => ({ enqueueNetworkError: jest.fn() }));
    jest.doMock("@/common/serverHost", () => ({ getServerBaseUrl: () => "http://127.0.0.1:3000" }));
    jest.doMock("@/common/networkMonitor", () => ({
      trackRequestStart: jest.fn(),
      trackRequestEnd: jest.fn(),
      trackFail: jest.fn(),
      resetFail: jest.fn(),
      getNetworkSnapshot: () => ({})
    }));
    jest.doMock("@/store/platTokens", () => ({
      platTokens: () => ({
        selfToken: "win1-self-token",
        removeSelfPlatToken: jest.fn()
      })
    }));

    require("@/utils/http/sv-request");

    // 1. 请求拦截器默认注入当前窗口 selfToken；显式传 Authorization 时不覆盖
    const cfgDefault = reqInterceptor({ url: "/svpi/users/me", headers: {} });
    expect(cfgDefault.headers.Authorization).toBe("Bearer win1-self-token");

    const cfgExplicit = reqInterceptor({
      url: "/svpi/users/sessionLogout",
      headers: { Authorization: "Bearer temp-token-only" }
    });
    expect(cfgExplicit.headers.Authorization).toBe("Bearer temp-token-only");

    // 2. skipAuthExpired=true 的 401 不触发全局清理和弹窗
    await expect(
      resFulfilled({
        config: { url: "/svpi/users/sessionLogout", skipAuthExpired: true },
        data: { code: 0, errCode: 401, msg: "登录失效" }
      })
    ).rejects.toEqual({ code: 0, errCode: 401, msg: "登录失效" });
    expect(mockCleanup).not.toHaveBeenCalled();
    expect(mockElMessage).not.toHaveBeenCalled();

    const http401 = { response: { status: 401 }, config: { url: "/svpi/users/me" } };
    await expect(resRejected({ ...http401, config: { skipAuthExpired: true } })).rejects.toBeDefined();
    expect(mockCleanup).not.toHaveBeenCalled();
    await expect(resRejected(http401)).rejects.toBe(http401);
    expect(mockCleanup).toHaveBeenCalledTimes(1);
    // 3. 并发两个受保护接口同时返回 401：仅触发一次当前窗口本地清理（revokeServer=false），绝不重复弹窗
    await expect(
      resFulfilled({
        config: { url: "/svpi/runConfig/pull" },
        data: { code: 0, errCode: 401, msg: "登录失效" }
      })
    ).rejects.toEqual({ code: 0, errCode: 401, msg: "登录失效" });
    await expect(
      resFulfilled({
        config: { url: "/svpi/users/me" },
        data: { code: 0, errCode: 401, msg: "登录失效" }
      })
    ).rejects.toEqual({ code: 0, errCode: 401, msg: "登录失效" });

    expect(mockCleanup).toHaveBeenCalledTimes(1);
    expect(mockCleanup).toHaveBeenCalledWith({ revokeServer: false });
    expect(mockElMessage).toHaveBeenCalledTimes(1);
    expect(mockElMessage.mock.calls[0][0].message).toContain("当前窗口登录已失效");
  });
});

describe("R4 pullOwner 暂停释放锁与同机双窗口重新选主/故障停机协调", () => {
  test("pullOwnerState.releasePullOwnerRole 释放锁并串行保护后续 ensurePullOwnerRole", async () => {
    jest.resetModules();
    jest.doMock("@/common/core/pullOwner/pullOwnerConfig", () => ({
      getPullOwnerMode: () => "on",
      getOwnerPrefs: () => ({ owner: "auto", backup: "auto" })
    }));

    const callOrder = [];
    let releaseDone;
    window.ipcRenderer = {
      invoke: jest.fn((channel, params) => {
        callOrder.push(`${channel}:${params.plat}`);
        if (channel === "pull-owner:release") {
          return new Promise(resolve => {
            releaseDone = () => resolve({ ok: true });
          });
        }
        return Promise.resolve({ role: "owner", port: 19001 });
      })
    };

    const ownerState = require("@/common/core/pullOwner/pullOwnerState");
    const first = await ownerState.ensurePullOwnerRole("mayi", true);
    expect(first.role).toBe("owner");
    expect(ownerState.getPullOwnerState("mayi").role).toBe("owner");

    // 暂停释放锁：本地缓存立即清空，后续 ensure 会等待 release 完成再 resolve
    const relPromise = ownerState.releasePullOwnerRole("mayi");
    expect(ownerState.getPullOwnerState("mayi").role).toBe("off");

    const nextResolve = ownerState.ensurePullOwnerRole("mayi", true);
    expect(callOrder).toEqual(["pull-owner:resolve:mayi", "pull-owner:release:mayi"]);

    releaseDone();
    await relPromise;
    const after = await nextResolve;
    expect(after.role).toBe("owner");
    expect(callOrder).toEqual([
      "pull-owner:resolve:mayi",
      "pull-owner:release:mayi",
      "pull-owner:resolve:mayi"
    ]);
  });

  test("主窗口暂停释放 mayi/mangguo owner 锁，预检结束释放临时锁，同机运行窗口自动接管或安全停机", async () => {
    jest.useFakeTimers();
    try {
      jest.resetModules();
      global.__DUAL_RUN__ = true;

      // 共享模拟的本机锁表（模拟两个窗口共享的 pullOwnerHub 锁目录）
      const hubLocks = new Map(); // plat -> ownerInstanceId
      const releasedPlats = [];
      let currentRoleByPlat = { mayi: "owner", mangguo: "owner" };
      let forceFailoverDenied = false;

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
        return q;
      };

      const queuesCreated = [];
      jest.doMock("@/common/constant", () => ({
        GET_APP_INFO: () => ({ app_type_code: "sfc_applet" })
      }));
      jest.doMock("@/utils/utils", () => ({
        getDeviceId: () => "DEV-A",
        getInstanceId: () => "DEV-A-sfc_applet",
        getInstanceAppType: () => "sfc_applet"
      }));
      jest.doMock("@/store/runConfig", () => ({
        runConfig: () => ({
          version: 7,
          items: [
            {
              status: 1,
              scopeType: "global",
              scopeKey: "",
              configKey: "loginPlatformMap",
              configValue: '{"*":"*"}'
            }
          ],
          resolveRaw: () => '{"*":"*"}',
          getString: () => '{"*":"*"}'
        })
      }));
      jest.doMock("@/common/factories/QueueFactory.js", () => ({
        offerQueueFactory: {
          getOfferQueue: plat => {
            const q = makeQueue(`offer:${plat}`);
            queuesCreated.push(q);
            return q;
          }
        },
        fetchOrderQueueFactory: {
          getFetchOrderQueue: plat => {
            const q = makeQueue(`fetch:${plat}`);
            queuesCreated.push(q);
            return q;
          }
        }
      }));
      jest.doMock("@/common/autoTicket/comTicketHandle", () => ({
        getTicketQueue: app => {
          const q = makeQueue(`ticket:${app}`, "isStart");
          queuesCreated.push(q);
          return q;
        }
      }));
      jest.doMock("@/common/queueRestore", () => ({
        clearQueueSnapshot: jest.fn()
      }));
      jest.doMock("@/common/core/dualRun", () => ({
        activeRows: () => [
          { id: 1, app_name: "SFC_1", mobile: "13900000009", session_id: "sid1", link_user_id: 9 }
        ],
        assertReady: jest.fn(),
        clearReadiness: jest.fn(),
        identity: () => ({ user_id: 9, rule: 1 }),
        preflight: jest.fn(async () => {
          for (const plat of ["mayi", "mangguo"]) {
            if (!hubLocks.has(plat)) {
              hubLocks.set(plat, "DEV-A-sfc_applet");
              currentRoleByPlat[plat] = "owner";
            } else {
              currentRoleByPlat[plat] = "subscriber";
            }
          }
          return `mayi=${currentRoleByPlat.mayi}, mangguo=${currentRoleByPlat.mangguo}`;
        })
      }));
      jest.doMock("@/common/core/loginMapping", () => ({
        orderLogins: () => [{ id: 1, mobile: "13900000009", link_user_id: 9 }]
      }));
      jest.doMock("@/common/core/dualAudit", () => ({
        audit: jest.fn()
      }));
      jest.doMock("@/common/core/pullOwner/pullOwnerState", () => ({
        getPullOwnerState: plat => ({
          mode: "on",
          role: currentRoleByPlat[plat] || "none"
        }),
        ensurePullOwnerRole: jest.fn(async plat => {
          if (forceFailoverDenied) {
            currentRoleByPlat[plat] = "none";
            return { mode: "on", role: "none", reason: "owner_not_running" };
          }
          if (!hubLocks.has(plat)) {
            hubLocks.set(plat, "DEV-A-sfc_applet");
            currentRoleByPlat[plat] = "owner";
          }
          return { mode: "on", role: currentRoleByPlat[plat] };
        }),
        releaseAllPullOwnerRoles: jest.fn(async plats => {
          for (const plat of plats) {
            releasedPlats.push(plat);
            if (hubLocks.get(plat) === "DEV-A-sfc_applet") {
              hubLocks.delete(plat);
            }
          }
        })
      }));

      const {
        validation,
        startValidation,
        pauseValidation
      } = require("@/common/core/validationQueues");

      // 1. 双机预检（checkOnly）结束后自动释放临时 owner 锁，不空占锁
      await startValidation(true);
      expect(validation.status).toBe("未开始");
      expect(hubLocks.size).toBe(0);
      expect(releasedPlats).toEqual(["mayi", "mangguo"]);

      // 2. 启动验证 → 成为 owner → 暂停验证 → 自动释放 mayi/mangguo 锁
      releasedPlats.length = 0;
      await startValidation(false);
      expect(validation.status).toBe("运行中");
      expect(validation.roles).toBe("mayi=owner, mangguo=owner");
      expect(hubLocks.get("mayi")).toBe("DEV-A-sfc_applet");
      expect(hubLocks.get("mangguo")).toBe("DEV-A-sfc_applet");

      pauseValidation();
      expect(validation.status).toBe("已暂停");
      expect(hubLocks.size).toBe(0);
      expect(releasedPlats).toEqual(["mayi", "mangguo"]);
      expect(validation.roles).toBe("");

      // 3. 模拟另一窗口（DEV-A-wanda_applet）接管成为 owner，本窗口继续验证时以 subscriber 运行（不重复拉单）
      hubLocks.set("mayi", "DEV-A-wanda_applet");
      hubLocks.set("mangguo", "DEV-A-wanda_applet");
      await startValidation(false);
      expect(validation.status).toBe("运行中");
      expect(validation.roles).toBe("mayi=subscriber, mangguo=subscriber");

      // 4. 模拟另一窗口暂停释放锁：本窗口 monitor 在 6s 周期内自动重新选主并晋升 owner，不出现静默无单
      hubLocks.delete("mayi");
      hubLocks.delete("mangguo");
      await jest.advanceTimersByTimeAsync(6000);
      expect(validation.status).toBe("运行中");
      expect(validation.roles).toBe("mayi=owner, mangguo=owner");
      expect(hubLocks.get("mayi")).toBe("DEV-A-sfc_applet");

      // 5. 若因策略禁止接管导致无可用 owner（role=none），必须自动停机进入“异常”，严禁假“运行中”
      forceFailoverDenied = true;
      await jest.advanceTimersByTimeAsync(6000);
      expect(validation.status).toBe("异常");
      expect(queuesCreated.every(q => q.isRunning !== true && q.isStart !== true)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
