// 影院取价本地缓存（2026-12-15）
//
// 背景：金逸等系列报价取会员价要「锁座 + priceCalculation」，慢且会占用可售座位；
// 同一设备/同一账号/同一场次/同一分区/同一张卡的取价基础价在短时间内稳定，
// 同一影院的其他平台报价可以复用该结果（不缓存最终报价，最终报价仍按订单/平台规则实时计算）。
//
// 设计要点：
// - 只缓存每票取价基础价 basePrice（priceCalculation 的 ticket_total_price / ticket_num）
// - key 覆盖：app/规则/用户/影院/场次/影厅/票数/登录 session/卡/卡折扣/登录范围/分区/日期
// - 字典灰度：cinemaPriceCacheMode=off|shadow|on + cinemaPriceCacheApps 白名单，
//   shadow 模式不跳过实时取价，只做缓存价与实时价的影子比对
// - 短 TTL + LRU，逐条过期、惰性清理，无定时器；字典配置 60 秒刷新
// - 本设备出票成功后按 app 失效；异常/空价/失败不缓存；并发同 key 未命中合并为一次实时取价
import svApi from "@/api/sv-api";

const DEFAULT_TTL_MS = 90 * 1000;
const DEFAULT_MAX_SIZE = 2000;
const MAX_TTL_MS = 10 * 60 * 1000;
const MAX_SIZE_LIMIT = 20000;
const DICT_CACHE_TTL_MS = 60 * 1000;
const CACHE_MODES = ["off", "shadow", "on"];

// 字典配置缓存（60 秒查一次字典接口）
let _dictConfigCache = null;

// key -> { value: { basePrice }, meta: { appName, cinemaId, scheduleId, cardId }, createdAt }
const _cache = new Map();
// key -> Promise（同 key 并发未命中合并）
const _inflight = new Map();

const _stats = {
  hits: 0,
  misses: 0,
  expired: 0,
  stores: 0,
  evictions: 0,
  invalidations: 0,
  shadowSame: 0,
  shadowDiff: 0,
  singleFlightJoined: 0,
  priceVerifySame: 0,
  priceVerifyDiff: 0,
  priceVerifySkipped: 0
};

/**
 * 解析字典配置（纯函数，便于单测）
 * @param {Object} dictInfo - { cinemaPriceCacheMode, cinemaPriceCacheApps, cinemaPriceCacheTtlMs, cinemaPriceCacheMaxSize }
 * @returns {{mode:string, apps:string[], ttlMs:number, maxSize:number}}
 */
export function resolveCinemaPriceCacheConfig(dictInfo = {}) {
  const rawMode = String(dictInfo?.cinemaPriceCacheMode ?? "off")
    .trim()
    .toLowerCase();
  const mode = CACHE_MODES.includes(rawMode) ? rawMode : "off";
  const apps = String(dictInfo?.cinemaPriceCacheApps ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  const ttlRaw = Number(dictInfo?.cinemaPriceCacheTtlMs);
  const ttlMs =
    Number.isFinite(ttlRaw) && ttlRaw > 0
      ? Math.min(Math.max(ttlRaw, 1000), MAX_TTL_MS)
      : DEFAULT_TTL_MS;
  const sizeRaw = Number(dictInfo?.cinemaPriceCacheMaxSize);
  const maxSize =
    Number.isInteger(sizeRaw) && sizeRaw > 0
      ? Math.min(sizeRaw, MAX_SIZE_LIMIT)
      : DEFAULT_MAX_SIZE;
  return { mode, apps, ttlMs, maxSize };
}

/**
 * 读取字典配置（60 秒缓存；字典查询失败时回退为关闭，保证安全）
 */
export async function getCinemaPriceCacheConfig() {
  const now = Date.now();
  if (
    _dictConfigCache &&
    now - _dictConfigCache.fetchedAt < DICT_CACHE_TTL_MS
  ) {
    return _dictConfigCache.data;
  }
  let dictInfo = {};
  try {
    const res = await svApi.queryDictList();
    const list = res?.data?.dictList || [];
    dictInfo = Object.fromEntries(
      list.map(item => [item.dict_type, item.dict_value])
    );
  } catch (error) {
    dictInfo = {};
  }
  const data = resolveCinemaPriceCacheConfig(dictInfo);
  _dictConfigCache = { data, fetchedAt: now };
  return data;
}

/**
 * 清除字典配置缓存（供单测/手动刷新使用）
 */
export function clearCinemaPriceCacheConfigCache() {
  _dictConfigCache = null;
}

/**
 * 该影院是否启用取价缓存（mode 非 off；apps 为空或含 "*" 表示所有已接入系列，
 * 否则按白名单精确匹配）
 */
export function isCinemaPriceCacheAppEnabled(appName, config) {
  if (!appName || !config || config.mode === "off") return false;
  if (!Array.isArray(config.apps) || !config.apps.length) return true;
  return config.apps.includes("*") || config.apps.includes(String(appName));
}

/**
 * 生成取价缓存 key
 * 维度需覆盖所有影响影院侧取价的字段：影院/场次/票数/登录/卡/折扣/分区/规则/日期
 */
export function buildCinemaPriceCacheKey(parts = {}) {
  const p = parts || {};
  return [
    p.appName,
    p.rule,
    p.userId,
    p.cinemaId,
    p.scheduleId,
    p.hallId,
    p.ticketNum,
    p.sessionId,
    p.cardId,
    p.cardDiscount,
    p.needUnsplitLogin ? 1 : 0,
    p.areaNo,
    p.areaPrice,
    p.day
  ]
    .map(value => (value === undefined || value === null ? "" : String(value)))
    .join("|");
}

function isValidBasePrice(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 价格比较（按分比较，避免浮点误差）
 */
export function isSameCinemaPrice(a, b) {
  return isValidBasePrice(a) && isValidBasePrice(b) && Math.abs(a - b) < 0.005;
}

/**
 * 出票阶段价格核对：拿报价时保存的会员基础价（offerRule.real_member_price，每票）
 * 与出票算价拿到的实时 ticket_total_price/ticket_num 比对。
 * - 一致：记录埋点日志；
 * - 不一致：记录 warn 埋点，并立即失效该 app 的取价缓存；
 * - 报价未使用会员价：直接跳过（返回 checked:false）；
 * - 报价有会员价但实时价缺失：记录跳过日志（后续出票失败也能从日志看到）。
 *
 * 该函数在出票流程算出实时价格后立即调用，因此无论后续出票成功/失败
 * 都已经完成核对与埋点（若流程在算价前就失败，则无实时价可核对）。
 *
 * @param {Object} params
 * @param {string} params.appName
 * @param {number|string} params.quotedBasePrice - 报价记录里的 real_member_price（每票）
 * @param {number|string} params.actualTotalPrice - 出票实时算价返回的 ticket_total_price（总价）
 * @param {number|string} params.ticketNum - 票数
 * @param {Object} [params.logger]
 * @param {Object} [params.context] - 附加日志字段（order_number/cinema_id/schedule_id/card_id 等）
 * @returns {{checked:boolean, same?:boolean, reason?:string, invalidated?:number, quotedBasePrice?:number, actualBasePrice?:number}}
 */
export function verifyCinemaPriceAtTicket({
  appName,
  quotedBasePrice,
  actualTotalPrice,
  ticketNum,
  logger,
  context = {}
} = {}) {
  const quoted = Number(quotedBasePrice);
  const total = Number(actualTotalPrice);
  const num = Number(ticketNum);
  if (!Number.isFinite(quoted) || quoted <= 0) {
    return { checked: false, reason: "no_quoted_member_price" };
  }
  if (
    !Number.isFinite(total) ||
    total <= 0 ||
    !Number.isFinite(num) ||
    num <= 0
  ) {
    _stats.priceVerifySkipped++;
    logger?.infoSave?.("出票价格核对跳过", {
      ...context,
      app_name: appName,
      quotedBasePrice: quoted,
      actualTotalPrice,
      ticketNum
    });
    return { checked: false, reason: "no_actual_price" };
  }
  const actualBasePrice = total / num;
  const same = isSameCinemaPrice(quoted, actualBasePrice);
  const logInfo = {
    ...context,
    app_name: appName,
    quotedBasePrice: quoted,
    actualBasePrice,
    actualTotalPrice: total,
    ticket_num: num
  };
  if (same) {
    _stats.priceVerifySame++;
    logger?.infoSave?.("出票价格核对一致", logInfo);
    return { checked: true, same: true, invalidated: 0 };
  }
  _stats.priceVerifyDiff++;
  logger?.warnSave?.("出票价格核对不一致", logInfo);
  const invalidated = invalidateCinemaPriceCache({ appName });
  logger?.warnSave?.("取价缓存因出票价格不一致立即失效", {
    ...logInfo,
    removed: invalidated
  });
  return {
    checked: true,
    same: false,
    invalidated,
    quotedBasePrice: quoted,
    actualBasePrice
  };
}

/**
 * 读取缓存（命中返回 basePrice，未命中/过期返回 undefined）
 */
export function getCinemaPriceCache(key, config) {
  if (!key) return undefined;
  const entry = _cache.get(key);
  if (!entry) {
    _stats.misses++;
    return undefined;
  }
  const ttlMs = config?.ttlMs ?? DEFAULT_TTL_MS;
  // 按当前字典 TTL 判断，调小 TTL 立即生效
  if (Date.now() - entry.createdAt > ttlMs) {
    _cache.delete(key);
    _stats.expired++;
    _stats.misses++;
    return undefined;
  }
  // LRU：命中后移到末尾
  _cache.delete(key);
  _cache.set(key, entry);
  _stats.hits++;
  return entry.value.basePrice;
}

/**
 * 写入缓存（只缓存合法正数价格；LRU 淘汰）
 * @param {string} key
 * @param {{basePrice:number, appName?:string, cinemaId?:string|number, scheduleId?:string|number, cardId?:string|number}} payload
 * @param {{ttlMs?:number, maxSize?:number}} config
 */
export function setCinemaPriceCache(key, payload, config) {
  if (!key || !payload || !isValidBasePrice(payload.basePrice)) return false;
  const maxSize = config?.maxSize ?? DEFAULT_MAX_SIZE;
  if (_cache.has(key)) _cache.delete(key);
  _cache.set(key, {
    value: { basePrice: payload.basePrice },
    meta: {
      appName: payload.appName ?? "",
      cinemaId: payload.cinemaId ?? "",
      scheduleId: payload.scheduleId ?? "",
      cardId: payload.cardId ?? ""
    },
    createdAt: Date.now()
  });
  _stats.stores++;
  while (_cache.size > maxSize) {
    const oldestKey = _cache.keys().next().value;
    if (oldestKey === undefined) break;
    _cache.delete(oldestKey);
    _stats.evictions++;
  }
  return true;
}

/**
 * 同 key 并发合并：并发相同 key 的实时取价只执行一次 loader
 */
export async function getOrLoadCinemaPrice(key, loader) {
  if (typeof loader !== "function") {
    throw new TypeError("loader must be a function");
  }
  if (!key) return loader();
  if (_inflight.has(key)) {
    _stats.singleFlightJoined++;
    return _inflight.get(key);
  }
  const task = (async () => {
    try {
      return await loader();
    } finally {
      _inflight.delete(key);
    }
  })();
  _inflight.set(key, task);
  return task;
}

/**
 * 记录影子比对结果
 */
export function recordCinemaPriceCacheShadow(same) {
  if (same) _stats.shadowSame++;
  else _stats.shadowDiff++;
}

/**
 * 按条件失效缓存（至少传一个过滤条件；空条件不生效，避免误清空）
 * 本设备出票成功后调用 invalidateCinemaPriceCache({ appName })
 * @returns {number} 失效条数
 */
export function invalidateCinemaPriceCache(filter = {}) {
  const metaKeys = ["appName", "cinemaId", "scheduleId", "cardId"];
  const activeKeys = metaKeys.filter(key => {
    const value = filter?.[key];
    return value !== undefined && value !== null && value !== "";
  });
  if (!activeKeys.length) return 0;
  let removed = 0;
  for (const [key, entry] of _cache) {
    const matched = activeKeys.every(
      metaKey => String(entry.meta?.[metaKey] ?? "") === String(filter[metaKey])
    );
    if (matched) {
      _cache.delete(key);
      removed++;
    }
  }
  _stats.invalidations += removed;
  return removed;
}

/**
 * 清空缓存与在途请求（供单测/手动恢复使用）
 */
export function clearCinemaPriceCache() {
  _cache.clear();
  _inflight.clear();
}

/**
 * 缓存状态（诊断/单测用）
 */
export function getCinemaPriceCacheStats() {
  return {
    size: _cache.size,
    inflight: _inflight.size,
    ..._stats
  };
}

export function getCinemaPriceCacheSize() {
  return _cache.size;
}

export function resetCinemaPriceCacheStats() {
  Object.keys(_stats).forEach(key => {
    _stats[key] = 0;
  });
}
