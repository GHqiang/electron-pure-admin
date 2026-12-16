// 平台账号配置读取（T0-6）
// 未配置时回退当前登录用户（单账号，行为不变）；发布 platform.<plat>.*Accounts 后启用多账号。

import { runConfig } from "@/store/runConfig";
import { getDeviceId } from "@/utils/utils";
import { getCurrentPlatformAccountId, resolvePlatformCredentials } from "./credentialStore";

export const normalizeAccountIds = list => {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const value = String(item ?? "").trim();
    if (!value) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
};

const readConfiguredAccounts = (plat, field) => {
  try {
    const store = runConfig();
    const list = store.getJson(`platform.${plat}.${field}`, {
      deviceId: getDeviceId(),
      fallback: null
    });
    const normalized = normalizeAccountIds(list);
    if (normalized.length) return normalized;
  } catch (error) {
    console.warn(`[平台账号] 读取 ${plat}.${field} 失败，回退单账号`, error);
  }
  const current = getCurrentPlatformAccountId();
  return current ? [current] : [];
};

export const getQuotePullAccounts = plat =>
  readConfiguredAccounts(plat, "quotePullAccounts");

export const getTicketPullAccounts = plat =>
  readConfiguredAccounts(plat, "ticketPullAccounts");

export const getQuoteAccounts = plat =>
  readConfiguredAccounts(plat, "quoteAccounts");

export const getAllPlatformAccountIds = plat =>
  normalizeAccountIds([
    ...getQuotePullAccounts(plat),
    ...getTicketPullAccounts(plat),
    ...getQuoteAccounts(plat)
  ]);

/** 参数构造函数的账号凭据上下文（守兔 userUUID / 省 supplierCode 等） */
export const getAccountParamContext = (plat, accountId) => {
  const creds = resolvePlatformCredentials(plat, accountId);
  if (!creds) return null;
  return {
    platformAccount: String(accountId),
    token: creds.token || "",
    supplierCode: creds.token || "",
    subToken: creds.subToken || "",
    userUUID: creds.userUUID || "",
    phone: creds.phone || "",
    mobile: creds.mobile || ""
  };
};
