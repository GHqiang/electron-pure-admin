import { runConfig } from "@/store/runConfig";
import { getCinemaLoginInfoList } from "@/utils/utils";

const LOGIN_ID_PATTERN = /^(?:login_)?([1-9]\d*)$/;
const SESSION_PARAM_KEYS = [
  "session_id",
  "wanda_token",
  "lmaToken",
  "umeToken",
  "fenghuangToken",
  "larkSid",
  "k"
];
const TID_PARAM_KEYS = ["tid", "refreshToken"];

function deny(app, plat, reason = "未匹配可用登录") {
  const message = `loginPlatformMap ${reason}：${app || "未知影院"}/${plat || "未知平台"}`;
  console.warn(message);
  throw new Error(message);
}

function normalizeLoginId(value) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value <= 0) return null;
    return String(value);
  }
  if (typeof value !== "string") return null;
  const match = value.trim().match(LOGIN_ID_PATTERN);
  return match ? match[1] : null;
}

function parseMapEntry(values, appName, plat) {
  if (values === "*") return "*";
  if (!Array.isArray(values)) return deny(appName, plat, "配置非法");
  const ids = [];
  for (const value of values) {
    const id = normalizeLoginId(value);
    if (!id) return deny(appName, plat, "登录标识配置非法");
    ids.push(id);
  }
  return ids;
}

function allowedIds(order) {
  const appName = String(order?.app_name || order?.appName || "").trim();
  const plat = String(order?.plat_name || "").trim();
  const raw = runConfig().resolveRaw("loginPlatformMap", { appName });
  if (raw === undefined || raw === null) return null;
  let map;
  try {
    map = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return deny(appName, plat, "配置非法");
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    return deny(appName, plat, "配置非法");
  }
  const entries = Object.entries(map);
  if (!entries.length) return deny(appName, plat, "配置为空");
  const normalized = Object.create(null);
  for (const [k, v] of entries) {
    const key = String(k).trim();
    if (!key) return deny(appName, plat, "配置非法");
    normalized[key] = parseMapEntry(v, appName, plat);
  }
  const keys = Object.keys(normalized);
  // 仅当整个映射为纯 {"*": "*"} 时，缺失平台也沿用默认放行；
  // 只要存在精确平台或受限通配，缺失平台必须拒绝，禁止回退到 "*" 绕过限制。
  if (keys.length === 1 && keys[0] === "*" && normalized["*"] === "*") {
    return null;
  }
  if (!appName || !plat) return deny(appName, plat, "缺少影院或平台标识");
  const hasExact = Object.prototype.hasOwnProperty.call(normalized, plat);
  const hasWildcard = Object.prototype.hasOwnProperty.call(normalized, "*");
  if (!hasExact && !hasWildcard) {
    return deny(appName, plat, "未配置平台映射");
  }
  const values = hasExact ? normalized[plat] : normalized["*"];
  if (values === "*") return null;
  if (!values.length) return deny(appName, plat, "平台允许登录集合为空");
  return new Set(values);
}

export function isLoginRestricted(order) {
  return allowedIds(order) !== null;
}

export function filterLoginRows(order, rows, ids = allowedIds(order)) {
  const list = Array.isArray(rows) ? rows : [];
  if (ids === null) return list;
  const app = String(order?.app_name || order?.appName || "").trim();
  const plat = String(order?.plat_name || "").trim();
  const matches = list.filter(row => {
    if (!row || row.app_name !== app || !row.session_id || !row.mobile) {
      return false;
    }
    const rowId = normalizeLoginId(row.id);
    return rowId !== null && ids.has(rowId);
  });
  if (!matches.length) {
    const missingId = list.some(
      row =>
        row &&
        row.app_name === app &&
        row.session_id &&
        row.mobile &&
        normalizeLoginId(row.id) === null
    );
    return deny(
      app,
      plat,
      missingId
        ? "未匹配可用登录（本地登录快照缺少 id，请刷新登录列表）"
        : "未匹配可用登录"
    );
  }
  return matches;
}

export function orderLogins(order, split = true) {
  const rows = getCinemaLoginInfoList(split);
  return order ? filterLoginRows(order, rows) : rows;
}

// 仅限制模式要求存在候选。通配时保留原来的业务判断（包括无需登录的固定价）。
export function checkLoginAccess(order) {
  const ids = allowedIds(order);
  if (!ids) return null;
  const rows = getCinemaLoginInfoList(!order?.need_unsplit_login);
  return filterLoginRows(order, rows, ids);
}

function readParamValue(container, key) {
  if (!container || typeof container !== "object") return "";
  if (typeof URLSearchParams !== "undefined" && container instanceof URLSearchParams) {
    return container.get(key) || "";
  }
  const value = container[key];
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "object") return "";
  return String(value);
}

function readHeaderValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  if (typeof headers.get === "function") {
    const val = headers.get(name);
    if (val !== undefined && val !== null && val !== "") return String(val);
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const val = headers[key];
      if (val !== undefined && val !== null && val !== "") return String(val);
    }
  }
  return "";
}

export function checkLoginRequest(rows, config = {}, extra = {}) {
  const app = extra.appName || rows?.[0]?.app_name || "";
  if (!Array.isArray(rows) || !rows.length) {
    return deny(app, extra.platName || "请求登录集合为空", "拦截未授权请求登录");
  }
  const allowedSessions = new Set(
    rows.map(row => (row?.session_id ? String(row.session_id) : "")).filter(Boolean)
  );
  if (extra.refreshedSessions) {
    for (const s of extra.refreshedSessions) {
      if (s) allowedSessions.add(String(s));
    }
  }
  const allowedTids = new Set(
    rows.map(row => (row?.tid ? String(row.tid) : "")).filter(Boolean)
  );
  if (extra.refreshedTids) {
    for (const t of extra.refreshedTids) {
      if (t) allowedTids.add(String(t));
    }
  }

  const containers = [
    config.params,
    config.data,
    config.data?.data && typeof config.data.data === "object" ? config.data.data : null,
    config.originalParams,
    config.originalData
  ];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    for (const key of SESSION_PARAM_KEYS) {
      const val = readParamValue(container, key);
      if (val && !allowedSessions.has(val)) {
        return deny(app, "请求登录不在允许集合", "拦截未授权请求登录");
      }
    }
    for (const key of TID_PARAM_KEYS) {
      const val = readParamValue(container, key);
      if (val && !allowedTids.has(val)) {
        return deny(app, "刷新令牌不在允许集合", "拦截未授权刷新令牌");
      }
    }
  }

  for (const field of ["__session_id", "session_id", "sid", "__selectedSid"]) {
    const val = config[field];
    if (val && !allowedSessions.has(String(val))) {
      return deny(app, "重试登录不在允许集合", "拦截未授权重试登录");
    }
  }
  for (const field of ["tid", "__selectedTid"]) {
    const val = config[field];
    if (val && !allowedTids.has(String(val))) {
      return deny(app, "重试刷新令牌不在允许集合", "拦截未授权刷新令牌");
    }
  }

  const headers = config.headers;
  if (headers && typeof headers === "object") {
    for (const name of ["Certificate", "token", "user-token", "fenghuangtoken"]) {
      const val = readHeaderValue(headers, name);
      if (val && !allowedSessions.has(val)) {
        return deny(app, "请求头登录不在允许集合", "拦截未授权请求头登录");
      }
    }
    const lmaHeader = readHeaderValue(headers, "lmatoken");
    if (lmaHeader) {
      const normalizedLma = lmaHeader.replace(/^ig_session=/, "");
      if (normalizedLma && !allowedSessions.has(normalizedLma)) {
        return deny(app, "请求头登录不在允许集合", "拦截未授权请求头登录");
      }
    }
    const userIdentifier = readHeaderValue(headers, "user-identifier");
    if (userIdentifier && !allowedTids.has(userIdentifier)) {
      return deny(app, "请求头令牌不在允许集合", "拦截未授权请求头令牌");
    }
  }
}
