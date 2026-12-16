// 待出票跨账号归属判定与去重（T0-6）
//
// 规则：
// 1. 同一平台同一 platform_order_no 只允许一个中标账号出票；非中标账号看到同一单必须跳过并留痕。
// 2. 归属证据优先级：已有 claim → 单一拉单账号 → 本机报价台账成功账号唯一 → 服务端 is_deal=1 唯一；
// 3. 多账号同时看到且无唯一证据时 fail-closed（返回 ambiguous，不猜测、不落 claim、不进入出票队列）。

import svApi from "@/api/sv-api";
import { getSuccessfulQuoteAccounts } from "./quoteLedger";
import { getTicketPullMeta, resolveMetaKeys } from "./ticketMeta";
import {
  getCurrentPlatformAccountId,
  resolvePlatformCredentials
} from "./credentialStore";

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

const fetchServerQuoteAccounts = async ({ plat, quoteOrderNumber }) => {
  try {
    const creds =
      resolvePlatformCredentials(plat, getCurrentPlatformAccountId()) || {};
    const baseParams = {
      user_id: creds.userId || getCurrentPlatformAccountId(),
      rule: creds.rule,
      plat_name: plat,
      order_number: quoteOrderNumber,
      order_status: 1,
      page_num: 1,
      page_size: 50,
      isNeedTotalNum: 0
    };
    let res;
    try {
      res = await svApi.queryOfferList({
        ...baseParams,
        queryFields: "platform_account,is_deal"
      });
    } catch (error) {
      // DDL 未执行（缺 platform_account 列）时退回只查 is_deal
      res = await svApi.queryOfferList({
        ...baseParams,
        queryFields: "is_deal"
      });
    }
    const rows = res?.data?.offerList || [];
    const accounts = [];
    const dealAccounts = [];
    rows.forEach(row => {
      const account = String(row?.platform_account || "").trim();
      if (!account) return;
      if (!accounts.includes(account)) accounts.push(account);
      if (String(row?.is_deal) === "1" && !dealAccounts.includes(account)) {
        dealAccounts.push(account);
      }
    });
    return { accounts, dealAccounts };
  } catch (error) {
    console.warn(
      `[平台账号] 查询服务端报价归属失败 ${plat}/${quoteOrderNumber}`,
      error?.msg || error?.message || error
    );
    return { accounts: [], dealAccounts: [] };
  }
};

/**
 * 判定待出票订单的归属账号（并发安全：所有 await 之后再次检查 claim 才落盘）。
 * 成功时写入 order.platform_account / order.quote_order_number 并落 claim。
 * @returns {Promise<{ownerAccount?: string, ambiguous?: boolean, reason: string, detail?: Object}>}
 */
export const resolveTicketOwner = async order => {
  ensureLoaded();
  const plat = String(order?.plat_name || "").trim();
  if (!plat) return { ownerAccount: "", ambiguous: false, reason: "no_platform" };
  if (order?.isTestOrder) {
    const id = String(order.platform_account || getCurrentPlatformAccountId() || "");
    order.platform_account = id;
    return { ownerAccount: id, ambiguous: false, reason: "test_order" };
  }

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
  const key = claimKey(plat, rawOrderNo);

  // 1. 已有 claim：只认它，换座重出/重复拉取继续沿用同一账号
  const existing = findClaimForOrder(plat, meta, keys);
  if (existing?.ownerAccount) {
    order.platform_account = String(existing.ownerAccount);
    order.quote_order_number = quoteOrderNumber;
    return {
      ownerAccount: String(existing.ownerAccount),
      ambiguous: false,
      reason: "existing_claim"
    };
  }

  // 2. 候选拉单账号；没有元数据时用订单携带/当前登录账号兜底
  const rawCandidates = meta?.pullAccounts?.length
    ? meta.pullAccounts
    : [order.pull_account || order.platform_account || getCurrentPlatformAccountId()];
  const candidates = [...new Set(rawCandidates.map(v => String(v || "").trim()).filter(Boolean))];
  if (!candidates.length) {
    return {
      ownerAccount: "",
      ambiguous: true,
      reason: "no_candidate_account",
      detail: { rawOrderNo, quoteOrderNumber, candidates }
    };
  }

  let ownerAccount = "";
  let reason = "";
  if (candidates.length === 1) {
    ownerAccount = candidates[0];
    reason = "single_pull_account";
  } else {
    // 3. 本机报价台账中成功报价的账号（与候选取交集）
    const localSuccess = getSuccessfulQuoteAccounts(plat, quoteOrderNumber).filter(
      account => candidates.includes(account)
    );
    if (localSuccess.length === 1) {
      ownerAccount = localSuccess[0];
      reason = "unique_local_quote_success";
    } else {
      // 4. 服务端报价记录（is_deal=1 唯一；或平台账号唯一成功记录）
      const server = await fetchServerQuoteAccounts({ plat, quoteOrderNumber });
      const fresh = findClaimForOrder(plat, meta, keys);
      if (fresh?.ownerAccount) {
        order.platform_account = String(fresh.ownerAccount);
        order.quote_order_number = quoteOrderNumber;
        return {
          ownerAccount: String(fresh.ownerAccount),
          ambiguous: false,
          reason: "existing_claim_after_await"
        };
      }
      const deals = server.dealAccounts.filter(account => candidates.includes(account));
      if (deals.length === 1) {
        ownerAccount = deals[0];
        reason = "unique_server_deal";
      } else {
        const serverAccounts = server.accounts.filter(account => candidates.includes(account));
        if (serverAccounts.length === 1) {
          ownerAccount = serverAccounts[0];
          reason = "unique_server_quote_account";
        }
      }
    }
  }

  if (!ownerAccount) {
    return {
      ownerAccount: "",
      ambiguous: true,
      reason: "ambiguous_ticket_ownership",
      detail: {
        rawOrderNo,
        quoteOrderNumber,
        candidates,
        localSuccess: getSuccessfulQuoteAccounts(plat, quoteOrderNumber)
      }
    };
  }

  const saved = saveClaim({
    plat,
    rawOrderNo,
    quoteOrderNumber,
    ownerAccount,
    candidates,
    state: "claimed",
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
