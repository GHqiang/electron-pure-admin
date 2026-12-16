// 待出票跨账号归属判定与去重（T0-6）
//
// 规则：
// 1. 同一平台同一 platform_order_no 只允许一个中标账号出票；非中标账号看到同一单必须跳过并留痕。
// 2. 只信任与当前配置匹配的可靠归属。报价成功、is_deal 和无来源的旧 claim 不能授权。
import { getCurrentPlatformAccountId } from "./credentialStore";
import { getTicketAccountPolicy } from "./accountConfig";
import { getTicketPullMeta, resolveMetaKeys } from "./ticketMeta";

const STORAGE_KEY = "platformTicketOwnership";
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CLAIMS = 500;

let claims = {};
let loaded = false;

const ensureLoaded = () => {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
    claims = raw && typeof raw === "object" ? raw : {};
  } catch {
    claims = {};
  }
};

const persist = () => {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(claims));
  } catch (error) {
    console.warn("[平台账号] 待出票归属记录持久化失败", error);
  }
};

const prune = now => {
  Object.keys(claims).forEach(key => {
    if (!claims[key] || now - Number(claims[key].at || 0) > TTL_MS) {
      delete claims[key];
    }
  });
  const keys = Object.keys(claims);
  if (keys.length > MAX_CLAIMS) {
    keys
      .sort((a, b) => Number(claims[a].at || 0) - Number(claims[b].at || 0))
      .slice(0, keys.length - MAX_CLAIMS)
      .forEach(key => delete claims[key]);
  }
};

const claimKey = (plat, rawOrderNo) => `${plat}|${rawOrderNo}`;

export const getOwnershipClaim = (plat, rawOrderNo) => {
  ensureLoaded();
  if (!plat || !rawOrderNo) return null;
  const claim = claims[claimKey(plat, rawOrderNo)];
  if (!claim) return null;
  if (Date.now() - Number(claim.at || 0) > TTL_MS) {
    delete claims[claimKey(plat, rawOrderNo)];
    persist();
    return null;
  }
  return claim;
};

/** 按候选键查找已有 claim（兼容原始平台单号 / 报价单号 / 出票单号） */
const findClaimForOrder = (plat, meta, keys) => {
  ensureLoaded();
  const tries = [meta?.rawOrderNo, ...(keys || [])]
    .map(value => String(value ?? "").trim())
    .filter(Boolean);
  for (const key of [...new Set(tries)]) {
    const claim = getOwnershipClaim(plat, key);
    if (claim?.ownerAccount) return claim;
  }
  return null;
};

const saveClaim = claim => {
  if (!claim?.plat || !claim?.rawOrderNo || !claim?.ownerAccount) return null;
  ensureLoaded();
  const now = claim.at || Date.now();
  const saved = { ...claim, at: now };
  claims[claimKey(claim.plat, claim.rawOrderNo)] = saved;
  prune(now);
  persist();
  return saved;
};

// 旧版本的 single_pull_account 也可能来自登录兜底，必须另有真实来源。
const hasPullProof = claim =>
  claim?.reason === "single_pull_account" &&
  claim.candidates?.length === 1 &&
  String(claim.candidates[0]) === String(claim.ownerAccount) &&
  String(claim.pullAccount || claim.pull_account || "") === String(claim.ownerAccount);

export const resolveTicketOwner = async (order, { reissue = false } = {}) => {
  ensureLoaded();
  const plat = String(order?.plat_name || "").trim();
  if (!plat) return { ownerAccount: "", ambiguous: true, reason: "no_platform" };
  const meta = getTicketPullMeta(plat, order);
  const keys = resolveMetaKeys(order);
  const rawOrderNo = String(
    meta?.rawOrderNo || keys[0] || order.plat_order_sn || order.id || ""
  ).trim();
  if (!rawOrderNo) {
    return { ownerAccount: "", ambiguous: true, reason: "missing_platform_order_no" };
  }
  const quoteOrderNumber = String(
    order.order_number || order.offer_order_number || rawOrderNo
  ).trim();
  const { accounts, legacy } = getTicketAccountPolicy(plat);
  const candidates = [...new Set([
    ...(meta?.pullAccounts || []), order.pull_account, order.pullAccount
  ].map(id => String(id ?? "").trim()).filter(Boolean))];
  const deny = reason => ({
    ownerAccount: "", ambiguous: true, reason,
    detail: { rawOrderNo, quoteOrderNumber, candidates }
  });
  if (!accounts.length) return deny("invalid_ticket_accounts");
  const policy = JSON.stringify([legacy, accounts.slice().sort()]);
  const existing = findClaimForOrder(plat, meta, keys);
  if (existing?.state === "ticketed" && !reissue) return deny("already_ticketed");
  if (order._ticketPolicy && order._ticketPolicy !== policy) {
    return deny("ticket_accounts_changed");
  }
  if (candidates.length > 1) return deny("conflicting_pull_accounts");
  if (candidates.some(id => !accounts.includes(id))) return deny("non_winner_pull");

  const verified = hasPullProof(existing) && existing.rawOrderNo === rawOrderNo;
  const prior = verified ? String(existing.ownerAccount) : "";
  if (prior && candidates.length && candidates[0] !== prior) {
    return deny("conflicting_pull_history");
  }
  if (prior && !accounts.includes(prior)) return deny("owner_not_configured");
  const reusable = prior && (!existing.policy || existing.policy === policy);
  const pullAccount = candidates[0] || (reusable ? prior : "");
  const fallback = accounts.length === 1 && accounts[0] === getCurrentPlatformAccountId();
  const ownerAccount = pullAccount || (fallback ? accounts[0] : "");
  if (!ownerAccount) return deny("missing_ticket_pull");
  if (existing?.state === "ticketed" && String(existing.ownerAccount) !== ownerAccount) {
    return deny("ticketed_owner_conflict");
  }
  if (order.platform_account && String(order.platform_account) !== ownerAccount) {
    return deny("order_account_conflict");
  }
  const reason = pullAccount ? "single_pull_account" : "legacy_current";
  order._ticketPolicy = policy;
  if (reusable && existing.policy === policy) {
    order.platform_account = ownerAccount;
    order.quote_order_number = quoteOrderNumber;
    return { ownerAccount, ambiguous: false, reason: "verified_claim" };
  }
  const saved = saveClaim({
    plat,
    rawOrderNo,
    quoteOrderNumber,
    ownerAccount,
    candidates: pullAccount ? [pullAccount] : [],
    pullAccount,
    proofVersion: 3,
    policy,
    state: existing?.state === "ticketed" ? "ticketed" : "claimed",
    reason,
    at: Date.now()
  });
  if (!saved) {
    return { ownerAccount: "", ambiguous: true, reason: "claim_persist_failed" };
  }
  order.platform_account = ownerAccount;
  order.quote_order_number = quoteOrderNumber;
  return { ownerAccount, ambiguous: false, reason };
};

export const markOwnershipTicketed = order => {
  ensureLoaded();
  const plat = String(order?.plat_name || "").trim();
  if (!plat) return;
  const meta = getTicketPullMeta(plat, order);
  const keys = resolveMetaKeys(order);
  const claim = findClaimForOrder(plat, meta, keys);
  if (!claim) return;
  saveClaim({ ...claim, state: "ticketed", ticketedAt: Date.now() });
};

export const resetOwnershipCache = () => {
  claims = {};
  loaded = false;
};
