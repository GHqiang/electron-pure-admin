// 待出票拉单候选账号元数据（T0-6）
// 适配器包装层按原始平台单号登记“哪个账号拉到了这一单”；fetcher 转换后字段可能被裁掉，
// 所以不依赖订单对象透传，由 BaseTicketQueue 按多键（原始单号/报价单号/出票单号）查回。

const getMap = () => {
  if (typeof window === "undefined") return new Map();
  if (!window.__platformTicketPullMeta) {
    window.__platformTicketPullMeta = new Map();
  }
  return window.__platformTicketPullMeta;
};

const metaKey = (plat, rawOrderNo) => `${plat}|${rawOrderNo}`;

export const resolveMetaKeys = order => {
  const keys = [
    order?.platform_order_no,
    order?.raw_order_no,
    order?.record_id,
    order?.plat_order_sn,
    order?.orderNumber,
    order?.orderId,
    order?.order_number,
    order?.offer_order_number,
    order?.order_id,
    order?.id,
    order?.in_id,
    order?.code,
    order?.order_sn,
    order?.tradeno
  ];
  const out = [];
  keys.forEach(value => {
    const text = String(value ?? "").trim();
    if (text && !out.includes(text)) out.push(text);
  });
  return out;
};

/**
 * 登记一个原始平台订单的候选拉单账号。
 */
export const registerTicketPullAccount = ({ plat, rawOrderNo, accountId }) => {
  const raw = String(rawOrderNo ?? "").trim();
  const account = String(accountId ?? "").trim();
  if (!plat || !raw || !account) return;
  const map = getMap();
  const key = metaKey(plat, raw);
  const current = map.get(key) || {
    rawOrderNo: raw,
    pullAccounts: [],
    updatedAt: Date.now()
  };
  if (!current.pullAccounts.includes(account)) {
    current.pullAccounts.push(account);
  }
  current.updatedAt = Date.now();
  map.set(key, current);
  // 防止长跑进程元数据无限增长（只保留最近的 5000 个原始单号）
  if (map.size > 5000) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
};

/** 同一原单分批到达时保留冲突，不能让后到的单候选覆盖前一账号 */
export const setTicketPullAccounts = ({ plat, rawOrderNo, accountIds = [] }) => {
  const raw = String(rawOrderNo ?? "").trim();
  if (!plat || !raw) return;
  const map = getMap();
  const key = metaKey(plat, raw);
  const candidate = (accountIds || [])
    .map(value => String(value ?? "").trim())
    .filter(Boolean);
  const previous = map.get(key);
  const seen = previous && Date.now() - previous.updatedAt <= 600000
    ? [...previous.pullAccounts] : [];
  candidate.forEach(id => {
    if (!seen.includes(id)) seen.push(id);
  });
  if (!seen.length) return;
  map.set(key, {
    rawOrderNo: raw,
    pullAccounts: seen,
    updatedAt: Date.now()
  });
  if (map.size > 5000) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
};

/**
 * 按订单多字段键查找候选拉单账号；返回 { rawOrderNo, pullAccounts } 或 null。
 */
export const getTicketPullMeta = (plat, order) => {
  if (!plat || !order) return null;
  const map = getMap();
  for (const key of resolveMetaKeys(order)) {
    const hit = map.get(metaKey(plat, key));
    if (!hit) continue;
    if (Date.now() - Number(hit.updatedAt || 0) > 10 * 60 * 1000) {
      map.delete(metaKey(plat, key));
      continue;
    }
    if (hit.pullAccounts?.length) return hit;
  }
  return null;
};

export const clearTicketPullMeta = () => {
  try {
    getMap().clear();
  } catch {
    /* ignore */
  }
};
