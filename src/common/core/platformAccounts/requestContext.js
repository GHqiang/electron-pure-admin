// 请求账号上下文（T0-6）
// 关键：只做“同步捕获”到 axios config.__platformAccount。
// 平台 API 方法被调用时同步进入上下文并同步触发 axios 实例方法，axios 包装器把账号写进 config；
// 之后拦截器里的 await/刷新/重试都只读 config 上的账号，两个账号并发不会串用凭据。

import { resolvePlatformCredentials } from "./credentialStore";

let activeContext = null;

/**
 * 在账号上下文中同步执行 fn；返回 Promise 也立即恢复上下文（账号已写进 config）。
 */
export const runWithPlatformAccount = (plat, accountId, fn) => {
  if (accountId === undefined || accountId === null || String(accountId) === "") {
    return fn();
  }
  const prev = activeContext;
  activeContext = { plat, accountId: String(accountId) };
  try {
    return fn();
  } finally {
    activeContext = prev;
  }
};

export const capturePlatformAccount = plat => {
  if (!activeContext) return "";
  if (plat && activeContext.plat && activeContext.plat !== plat) return "";
  return activeContext.accountId || "";
};

/**
 * 包装 axios 实例：在真正发请求前把当前同步上下文写入 config.__platformAccount。
 * Axios 便捷方法可能已绑定内部实例，必须在公开方法调用时捕获。
 */
export const bindPlatformRequestInstance = (instance, plat) => {
  if (!instance || instance.__platformAccountBound) return instance;
  for (const method of ["request", "get", "delete", "head", "options", "post", "put", "patch"]) {
    const original = instance[method];
    if (typeof original !== "function") continue;
    instance[method] = (...args) => {
      const accountId = capturePlatformAccount(plat);
      if (accountId) {
        const index = method === "request" && typeof args[0] !== "string"
          ? 0 : ["post", "put", "patch"].includes(method) ? 2 : 1;
        args[index] = { ...args[index], __platformAccount: accountId };
      }
      return original.apply(instance, args);
    };
  }
  try {
    Object.defineProperty(instance, "__platformAccountBound", {
      value: true,
      enumerable: false
    });
    Object.defineProperty(instance, "__platformAccountPlat", {
      value: plat,
      enumerable: false
    });
  } catch {
    /* 标记失败不影响核心包装 */
  }
  return instance;
};

/** 请求拦截器按 config.__platformAccount 取账号凭据；无账号上下文返回 null */
export const getPlatformRequestCredentials = (plat, config) => {
  const accountId = config?.__platformAccount;
  if (!accountId) return null;
  return resolvePlatformCredentials(plat, accountId);
};

/** 给 API 对象的每个方法套上账号上下文（调用时同步捕获到 config） */
export const createAccountBoundApi = (api, plat, accountId) => {
  if (!api || !accountId) return api;
  return new Proxy(api, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args) =>
        runWithPlatformAccount(plat, accountId, () =>
          Reflect.apply(value, target, args)
        );
    }
  });
};

/**
 * 适配器账号视图：不复制/不修改原适配器，仅让 this.api 自动绑定该账号。
 * 方法调用时 this 即 Proxy，因此适配器子类里的 this.api.* 全部走账号绑定 API。
 */
export const createAccountView = (adapter, accountId) => {
  if (!adapter || accountId === undefined || accountId === null || String(accountId) === "") {
    return adapter;
  }
  const id = String(accountId);
  const plat = adapter.platName;
  if (!adapter.__platformAccountViews) {
    Object.defineProperty(adapter, "__platformAccountViews", {
      value: new Map(),
      enumerable: false
    });
  }
  const cached = adapter.__platformAccountViews.get(id);
  if (cached) return cached;
  let boundApi = null;
  const view = new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === "platformAccountId") return id;
      if (prop === "platform_account") return id;
      if (prop === "api") {
        if (!boundApi) boundApi = createAccountBoundApi(target.api, plat, id);
        return boundApi;
      }
      if (prop === "getPlatformCredential") {
        return key => {
          const creds = resolvePlatformCredentials(plat, id);
          if (!creds) throw new Error(`[平台账号] ${plat} 账号 ${id} 缺少凭据`);
          if (plat === "sheng" && !creds.token) {
            throw new Error(`[平台账号] sheng 账号 ${id} 缺少 supplierCode`);
          }
          if (key === "supplierCode") return creds.token || "";
          return creds[key] ?? "";
        };
      }
      return Reflect.get(target, prop, receiver);
    }
  });
  adapter.__platformAccountViews.set(id, view);
  return view;
};
