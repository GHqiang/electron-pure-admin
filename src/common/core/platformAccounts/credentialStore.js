// 平台双账号凭据读取（T0-6）
// 只负责从 platTokens 的账号缓存/旧单账号状态解析凭据，不依赖 runConfig / utils，避免循环依赖。

import { dualRun, platforms } from "../dualPolicy";
import { platTokens } from "@/store/platTokens";

const TOKEN_FIELD_BY_PLAT = {
  lieren: "lierenToken",
  mangguo: "mangguoToken",
  mayi: "mayiToken",
  yangcong: "yangcongToken",
  haha: "hahaToken",
  sheng: "shengToken",
  yinghuasuan: "yinghuasuanToken",
  shangzhan: "shangzhanToken",
  shoutu: "shoutuToken",
  mahua: "mahuaToken",
  piaosheng: "piaoShengToken"
};

const localValue = key => {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
};

export const getCurrentPlatformAccountId = () => {
  try {
    return String(platTokens().userInfo?.user_id || "");
  } catch {
    return "";
  }
};

export const getStoredPlatformAccount = (plat, accountId) => {
  if (!plat || accountId === undefined || accountId === null) return null;
  const id = String(accountId).trim();
  if (!id) return null;
  try {
    return platTokens().platformAccounts?.[plat]?.[id] || null;
  } catch {
    return null;
  }
};

/** 用旧单账号字段合成当前登录用户的凭据包（只用于同一 user_id，不跨账号） */
export const buildLegacyAccountBundle = (plat, accountId) => {
  const tokens = platTokens();
  const userInfo = tokens.userInfo || {};
  const id = String(accountId || userInfo.user_id || "");
  if (!id) return null;
  const tokenField = TOKEN_FIELD_BY_PLAT[plat] || "";
  const token = tokenField ? tokens[tokenField] || "" : "";
  let subToken = "";
  let userUUID = "";
  if (plat === "shoutu") {
    subToken = localValue("shoutuPlatSubToken");
    userUUID = localValue("shoutuPlatUserUUID");
  } else if (plat === "mayi") {
    subToken = localValue("mayiPlatSubToken");
    userUUID = localValue("mayiPlatUserUUID");
  } else if (plat === "mahua") {
    subToken = localValue("mahuPlatSubToken");
  } else if (plat === "yinghuasuan") {
    userUUID = localValue("yinghuasuanPlatUserUUID");
  }
  return {
    platformAccount: id,
    userId: id,
    name: userInfo.name || "",
    rule: userInfo.rule,
    phone: userInfo.phone || "",
    mobile: userInfo.mobile || userInfo.phone || userUUID || "",
    lieren_ak: userInfo.lieren_ak || "",
    lieren_sk: userInfo.lieren_sk || "",
    mahua_code: userInfo.mahua_code || "",
    mahua_key: userInfo.mahua_key || "",
    piaosheng_code: userInfo.piaosheng_code || "",
    piaosheng_key: userInfo.piaosheng_key || "",
    token,
    subToken,
    userUUID,
    realToken: tokens.yinghuasuanRealToken || ""
  };
};

/**
 * 按账号解析凭据：
 * - 有 accountId：先取账号缓存；缺失时仅当 accountId 等于当前登录 user_id 才用旧单账号字段兜底；
 *   其它账号缺凭据返回 null（由调用方明确拒绝，绝不使用别的账号凭据）。
 * - 无 accountId：返回 null，调用方保持旧单账号逻辑。
 */
export const resolvePlatformCredentials = (plat, accountId) => {
  if (!plat || accountId === undefined || accountId === null) return null;
  const id = String(accountId).trim();
  if (!id) return null;
  const stored = getStoredPlatformAccount(plat, id);
  if (dualRun && platforms.includes(plat)) return ["9","10"].includes(id) ? stored : null;
  if (id === getCurrentPlatformAccountId()) {
    const legacy = buildLegacyAccountBundle(plat, id);
    return stored ? { ...(legacy || {}), ...stored, platformAccount: id } : legacy;
  }
  return stored || null;
};

/** 取票码图片上传等不走平台 axios 的鉴权 token（返回完整 Authorization/Token 值） */
export const resolveUploadAuthToken = (plat, accountId) => {
  if (accountId === undefined || accountId === null || String(accountId) === "") {
    if (dualRun && platforms.includes(plat)) return "";
    const tokens = platTokens();
    if (plat === "yinghuasuan") return tokens.yinghuasuanRealToken || "";
    const field = TOKEN_FIELD_BY_PLAT[plat];
    return field ? tokens[field] || "" : "";
  }
  const creds = resolvePlatformCredentials(plat, accountId);
  if (!creds) return "";
  if (plat === "yinghuasuan") {
    return creds.realToken || creds.token || "";
  }
  return creds.token || "";
};
