// 平台账号凭据包加载（T0-6）
// 凭据来源：新接口 /svpi/runConfig/platformAccounts；配置未发布时单账号可继续使用旧凭据兜底。

import svApi from "@/api/sv-api";
import { platTokens } from "@/store/platTokens";
import { getCurrentPlatformAccountId } from "./credentialStore";

const inFlight = new Map();
const normalizeIds = list => {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.forEach(item => {
    const value = String(item ?? "").trim();
    if (value && !out.includes(value)) out.push(value);
  });
  return out;
};

const buildBundle = (plat, account) => {
  const item = account?.tokens?.[plat] || {};
  return {
    platformAccount: String(account.userId),
    userId: account.userId,
    name: account.name || "",
    rule: account.rule,
    phone: account.phone || "",
    mobile: account.mobile || account.phone || "",
    lieren_ak: account.lieren_ak || "",
    lieren_sk: account.lieren_sk || "",
    mahua_code: account.mahua_code || "",
    mahua_key: account.mahua_key || "",
    piaosheng_code: account.piaosheng_code || "",
    piaosheng_key: account.piaosheng_key || "",
    token: item.platToken || item.token || "",
    subToken: item.platSubToken || item.subToken || "",
    userUUID: item.userUUID || item.userUuid || "",
    rawTokenItem: item
  };
};

/**
 * 确保指定平台账号的凭据包已载入 platTokens（缺失才请求；并发请求合并）。
 * @param {string} plat 平台名
 * @param {string[]} [accountIds] 未传则加载该平台三类配置涉及的全部账号
 * @returns {Promise<Array>} 已成功载入/缓存命中的 bundle 数组
 */
export const ensurePlatformAccounts = async (plat, accountIds, requireBundle = false, forceRefresh = false) => {
  if (!plat) return [];
  let desired = normalizeIds(accountIds);
  if (!desired.length) {
    // 延迟加载配置模块：避免仅做账号归属判定的调用链在模块加载期依赖 runConfig/pinia
    const { getAllPlatformAccountIds } = await import("./accountConfig.js");
    desired = getAllPlatformAccountIds(plat);
  }
  if (!desired.length) return [];
  const store = platTokens();
  // 未配置多账号（仅当前登录账号单账号）时继续用旧单账号凭据，不请求新接口；
  // 一旦涉及多账号/其它账号，则把当前账号也一并拉取完整凭据包。
  const currentId = getCurrentPlatformAccountId();
  const singleLegacyOnly =
    !requireBundle && desired.length === 1 && desired[0] === currentId;
  const missing = forceRefresh ? desired : singleLegacyOnly
    ? []
    : desired.filter(id => !store.platformAccounts?.[plat]?.[id]);
  if (missing.length) {
    const flightKey = `${plat}:${missing.slice().sort().join(",")}`;
    if (!inFlight.has(flightKey)) {
      const task = (async () => {
        try {
          const res = await svApi.getPlatformAccounts({
            userIds: missing.join(",")
          });
          const accounts = res?.data?.accounts || [];
          const bundles = accounts
            .map(account => buildBundle(plat, account))
            .filter(item => item.platformAccount);
          if (bundles.length) {
            store.setPlatformAccounts(plat, bundles);
          }
          const loadedIds = new Set(bundles.map(item => item.platformAccount));
          missing
            .filter(id => !loadedIds.has(id))
            .forEach(id => {
              // 只允许当前登录账号使用旧凭据兜底；其它账号缺凭据宁可不请求，不串号
              console.warn(`[平台账号] ${plat} 账号 ${id} 无可用凭据包`);
            });
          return bundles;
        } catch (error) {
          console.warn(
            `[平台账号] 加载 ${plat} 账号凭据失败（${missing.join(",")}），保留已有缓存`,
            error?.msg || error?.message || error
          );
          return [];
        } finally {
          inFlight.delete(flightKey);
        }
      })();
      inFlight.set(flightKey, task);
    }
    const fresh = await inFlight.get(flightKey);
    if (forceRefresh) {
      if (fresh.length !== desired.length) return [];
      return desired.map(id => fresh.find(b => b.platformAccount === id)).filter(Boolean);
    }
  }
  return desired
    .map(id => store.platformAccounts?.[plat]?.[id])
    .filter(Boolean);
};

// owner 和订阅端都要核对显式账号。未配置时才允许只使用原登录会话。
export const loadTicketAccounts = async (plat, ids) => {
  const { getTicketAccountPolicy } = await import("./accountConfig.js");
  const policy = getTicketAccountPolicy(plat);
  if (policy.legacy) return ids.filter(id => policy.accounts.includes(String(id)));
  const allowed = ids.filter(id => policy.accounts.includes(String(id)));
  if (!allowed.length) return [];
  const bundles = await ensurePlatformAccounts(plat, allowed, true);
  const current = getTicketAccountPolicy(plat);
  if (current.legacy || current.accounts.join() !== policy.accounts.join()) return [];
  return allowed.filter(id => bundles.some(b => String(b.platformAccount) === String(id)));
};
