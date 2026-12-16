// 本机报价台账（T0-6）：按平台+报价单号记录各账号是否成功提交报价
// 仅用于待出票归属判定（服务端 offer_record.platform_account 的第二证据/DDL 未执行时的本机兜底）。

const STORAGE_KEY = "platformQuoteLedger";
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 1000;

let ledger = {};
let loaded = false;

const ensureLoaded = () => {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
    ledger = raw && typeof raw === "object" ? raw : {};
  } catch {
    ledger = {};
  }
};

const persist = () => {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ledger));
  } catch (error) {
    console.warn("[平台账号] 报价台账持久化失败", error);
  }
};

const ledgerKey = (plat, orderNumber) =>
  plat && orderNumber ? `${plat}|${orderNumber}` : "";

const prune = now => {
  const keys = Object.keys(ledger);
  keys.forEach(key => {
    const entry = ledger[key];
    if (!entry || now - Number(entry.updatedAt || 0) > TTL_MS) {
      delete ledger[key];
    }
  });
  const remaining = Object.keys(ledger);
  if (remaining.length > MAX_ENTRIES) {
    remaining
      .sort((a, b) => Number(ledger[a].updatedAt || 0) - Number(ledger[b].updatedAt || 0))
      .slice(0, remaining.length - MAX_ENTRIES)
      .forEach(key => delete ledger[key]);
  }
};

/**
 * 记录某账号的一次报价提交结果；成功标记只会由 false 升为 true，后续失败不清除已成功证据。
 */
export const recordQuoteOutcome = ({
  plat,
  orderNumber,
  appName = "",
  accountId,
  ok = false
}) => {
  ensureLoaded();
  const key = ledgerKey(plat, orderNumber);
  const account = String(accountId || "");
  if (!key || !account) return;
  const now = Date.now();
  const entry = ledger[key] || { accounts: {}, updatedAt: now, appName: appName || "" };
  const prev = entry.accounts[account] || {};
  entry.accounts[account] = {
    ok: !!ok || !!prev.ok,
    at: now
  };
  entry.updatedAt = now;
  if (appName) entry.appName = appName;
  ledger[key] = entry;
  prune(now);
  persist();
};

/** 返回本机台账中该订单成功报价的账号列表 */
export const getSuccessfulQuoteAccounts = (plat, orderNumber) => {
  ensureLoaded();
  const key = ledgerKey(plat, orderNumber);
  const entry = key ? ledger[key] : null;
  if (!entry) return [];
  const now = Date.now();
  if (now - Number(entry.updatedAt || 0) > TTL_MS) {
    delete ledger[key];
    persist();
    return [];
  }
  return Object.keys(entry.accounts || {}).filter(
    account => entry.accounts[account]?.ok
  );
};

/** 清空内存视图（测试/账号切换用；不自动调用） */
export const resetQuoteLedgerCache = () => {
  ledger = {};
  loaded = false;
};
