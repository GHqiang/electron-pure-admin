import { dualRun } from "./dualPolicy";
import { runConfig } from "@/store/runConfig";
// 全系列会员价取价服务与分层缓存（2026-12-15 v4 目标设计）
//
// 职责：只缓存/返回各系列现有口径的 real_member_price（每票真实会员价），
// 不缓存卡折扣后的 member_price/cost_price，也不缓存最终报价。
// 规则匹配始终按当前规则实时执行，本模块只提供：
// - L0：按原始订单内容缓存的 movieInfo 规范上下文（含规则需要的 show_type 等字段）
// - L1：按规范上下文 + 票数 + 价格策略 + sessionId + 显式取价卡参数 缓存的 real_member_price
//
// 字典配置（svApi.queryDictList，60 秒刷新）：
// 读取策略：首次/无缓存单飞请求且最多等 3s（超时/异常回退 off，失败短缓存 5s）；
// 已有缓存过期后仅后台单飞刷新并立即返回旧配置（stale-while-revalidate），报价主路径不等字典接口。
// - memberPriceCacheMode: off / observe / shadow / on（默认 off）
//   off=旧逻辑；observe=只上报指标不读写缓存；shadow=实时取价+写缓存+影子比对；on=命中走缓存
// - memberPriceCacheAppTypes: app_type 白名单（留空或 * = 全部）；mode=on 时无需列全 app
// - memberPriceCacheApps: app_name 白名单（留空或 * = 该 app_type 全部）
// - memberPriceCacheTtlMsByAppType: JSON map，L1 TTL（默认 {"*":90000}）
// - memberPriceCacheContextTtlMsByAppType: JSON map，L0 TTL（默认 {"*":90000}）
// - memberPriceCacheMaxSize: LRU 容量（默认 2000，上限 20000）
// - memberPriceCacheContextVersion: 上下文契约版本，变化使旧缓存失效
//
// 硬约束：
// - memberPriceRule=2（最多座位价）直接绕过缓存（不读不写不参与 shadow）
// - L1 key 必含 sessionId；显式传卡（cardId/cardNo）必须入 key；未传卡时卡参数留空，仅用 sessionId
// - 完整卡列表/卡折扣/手续费/券/最终报价不进入缓存
// - 仅本设备渲染进程内存缓存，不跨设备共享；不写本地磁盘
import { invalidateCinemaPriceCache } from "./cinemaPriceCache";
import svApi from "@/api/sv-api";
import md5 from "@/utils/md5";
import { enqueueMemberPriceVerifyMetric } from "@/common/core/memberPriceMetrics";

const CACHE_MODES = ["off", "observe", "shadow", "on"];
const DEFAULT_TTL_MS = 90 * 1000;
const DEFAULT_CONTEXT_TTL_MS = 90 * 1000;
const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_SIZE = 2000;
const MAX_SIZE_LIMIT = 20000;
const DICT_CACHE_TTL_MS = 60 * 1000;
const DICT_FALLBACK_TTL_MS = 5 * 1000;
const DICT_FETCH_TIMEOUT_MS = 3 * 1000;

let _dictConfigCache = null;
let _dictConfigInflight = null;
// key -> { value, createdAt, appName, appType, kind }
const _l1Cache = new Map();
const _l0Cache = new Map();
const _l1Inflight = new Map();
const _l0Inflight = new Map();
// 出票可并行绕过 gate。旧请求只向原调用方返回，不得填充下一代缓存。
let _globalGeneration = 0;
const _generations = new Map();
const _typeGenerations = new Map();
const generationOf = (appName, appType) =>
  `${_globalGeneration}:${_generations.get(appName) || 0}:${
    appType ? _typeGenerations.get(appType) || 0 : 0
  }`;

const _stats = {
  l1Hits: 0,
  l1Misses: 0,
  l1Expired: 0,
  l1Stores: 0,
  l1Evictions: 0,
  l1Invalidations: 0,
  l0Hits: 0,
  l0Misses: 0,
  l0Expired: 0,
  l0Stores: 0,
  l0Evictions: 0,
  l0Invalidations: 0,
  shadowChecked: 0,
  shadowSame: 0,
  shadowDiff: 0,
  l0ShadowSame: 0,
  l0ShadowDiff: 0,
  priceVerifySame: 0,
  priceVerifyDiff: 0,
  priceVerifySkipped: 0,
  bypassedStrategy2: 0,
  observeRequests: 0,
  singleFlightJoined: 0
};

function parseStringList(raw) {
  return String(raw ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normalizeTtl(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(Math.max(Math.floor(num), MIN_TTL_MS), MAX_TTL_MS);
}

function parseTtlMap(raw, fallbackTtl = DEFAULT_TTL_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { "*": fallbackTtl };
  }
  try {
    let parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (typeof parsed === "number" || /^\d+$/.test(String(parsed).trim())) {
      return { "*": normalizeTtl(parsed, fallbackTtl) };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { "*": fallbackTtl };
    }
    const result = {};
    Object.entries(parsed).forEach(([key, value]) => {
      const ttl = normalizeTtl(value, null);
      if (ttl != null) result[key] = ttl;
    });
    if (result["*"] == null) result["*"] = fallbackTtl;
    return result;
  } catch (error) {
    return { "*": fallbackTtl };
  }
}

/**
 * 解析字典配置（纯函数，便于单测）
 * @param {Object} dictInfo
 * @returns {{mode:string, appTypes:string[], apps:string[], ttlByAppType:Object, contextTtlByAppType:Object, maxSize:number, contextVersion:string}}
 */
export function resolveMemberPriceCacheConfig(dictInfo = {}) {
  const rawMode = String(dictInfo?.memberPriceCacheMode ?? "off")
    .trim()
    .toLowerCase();
  const mode = CACHE_MODES.includes(rawMode) ? rawMode : "off";
  const appTypes = parseStringList(dictInfo?.memberPriceCacheAppTypes);
  const apps = parseStringList(dictInfo?.memberPriceCacheApps);
  const ttlByAppType = parseTtlMap(
    dictInfo?.memberPriceCacheTtlMsByAppType,
    DEFAULT_TTL_MS
  );
  const contextTtlByAppType = parseTtlMap(
    dictInfo?.memberPriceCacheContextTtlMsByAppType,
    DEFAULT_CONTEXT_TTL_MS
  );
  const rawMaxSize = Number(dictInfo?.memberPriceCacheMaxSize);
  const maxSize =
    Number.isFinite(rawMaxSize) && rawMaxSize >= 1
      ? Math.min(Math.floor(rawMaxSize), MAX_SIZE_LIMIT)
      : DEFAULT_MAX_SIZE;
  const rawVersion = dictInfo?.memberPriceCacheContextVersion;
  const contextVersion =
    rawVersion === undefined ||
    rawVersion === null ||
    String(rawVersion).trim() === ""
      ? "1"
      : String(rawVersion).trim();
  return {
    mode,
    appTypes,
    apps,
    ttlByAppType,
    contextTtlByAppType,
    maxSize,
    contextVersion
  };
}

function extractDictInfo(res) {
  const list =
    (Array.isArray(res?.data?.dictList) && res.data.dictList) ||
    (Array.isArray(res?.dictList) && res.dictList) ||
    null;
  if (list) {
    return Object.fromEntries(
      list.map(item => [item.dict_type, item.dict_value])
    );
  }
  if (res?.data && typeof res.data === "object" && !Array.isArray(res.data)) {
    return res.data;
  }
  if (res && typeof res === "object" && !Array.isArray(res)) {
    return res;
  }
  return {};
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("会员价缓存字典读取超时")),
      timeoutMs
    );
    Promise.resolve(promise).then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * 单飞刷新字典配置：3s 短超时，失败回退安全默认 off；所有并发调用共享同一个请求。
 */
function fetchMemberPriceCacheConfig() {
  if (_dictConfigInflight) return _dictConfigInflight;
  const pending = (async () => {
    let dictInfo = {};
    let ok = false;
    try {
      const res = await withTimeout(
        svApi.queryDictList(),
        DICT_FETCH_TIMEOUT_MS
      );
      dictInfo = extractDictInfo(res);
      ok = true;
    } catch (error) {
      dictInfo = {};
    }
    const data = resolveMemberPriceCacheConfig(dictInfo);
    _dictConfigCache = { data, fetchedAt: Date.now(), fallback: !ok };
    return data;
  })();
  _dictConfigInflight = pending;
  return pending.finally(() => {
    if (_dictConfigInflight === pending) _dictConfigInflight = null;
  });
}

/**
 * 读取字典配置：
 * - 首次调用/无缓存：单飞请求，最多等 3s，超时/异常回退安全 off 并短缓存 5s；
 * - 已有缓存（含过期）：立即返回旧配置，过期后仅后台单飞刷新，报价主路径不等待字典接口；
 * - 失败后后台刷新同样受 3s 超时+单飞保护，不会打爆后端。
 */
export async function getMemberPriceCacheConfig(ctx = {}) {
  if (dualRun) {
    const store = runConfig();
    const mode = store.getString("memberPriceCacheMode", ctx);
    if (mode !== "shadow") throw new Error("双机会员价必须使用 shadow");
    return resolveMemberPriceCacheConfig({
      memberPriceCacheMode: mode,
      memberPriceCacheTtlMsByAppType: JSON.stringify({ "*": store.getString("memberPriceCacheL1TtlMs", ctx) }),
      memberPriceCacheContextTtlMsByAppType: JSON.stringify({ "*": store.getString("memberPriceCacheL0TtlMs", ctx) })
    });
  }
  const now = Date.now();
  if (_dictConfigCache) {
    const age = now - _dictConfigCache.fetchedAt;
    const freshTtl = _dictConfigCache.fallback
      ? DICT_FALLBACK_TTL_MS
      : DICT_CACHE_TTL_MS;
    if (age < freshTtl) return _dictConfigCache.data;
    // stale-while-revalidate：先返回旧配置，后台单飞刷新（不阻塞报价）
    fetchMemberPriceCacheConfig().catch(() => {});
    return _dictConfigCache.data;
  }
  return await fetchMemberPriceCacheConfig();
}

/**
 * 清除字典配置缓存（供单测/手动刷新）
 */
export function clearMemberPriceCacheConfigCache() {
  _dictConfigCache = null;
  _dictConfigInflight = null;
}

function matchList(list, value) {
  if (!list || !list.length) return true;
  return list.includes("*") || list.includes(value);
}

/**
 * app_type 与 app_name 两级白名单都命中才启用；留空或 * 表示全部
 */
export function isMemberPriceCacheAppEnabled(config, appType, appName) {
  if (!config) return false;
  return matchList(config.appTypes, appType) && matchList(config.apps, appName);
}

/**
 * memberPriceRule=2（最多座位价）直接不用缓存
 */
export function isMemberPriceCacheBypassed({ pricePolicy } = {}) {
  return String(pricePolicy ?? "").trim() === "2";
}

export function getMemberPriceCacheTtl(config, appType, kind = "l1") {
  const map =
    kind === "l0" ? config?.contextTtlByAppType : config?.ttlByAppType;
  const raw = map?.[appType] ?? map?.["*"];
  return normalizeTtl(
    raw,
    kind === "l0" ? DEFAULT_CONTEXT_TTL_MS : DEFAULT_TTL_MS
  );
}

function normalizeKeyPart(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\|/g, "/");
}

function pickFirst(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return value;
    }
  }
  return "";
}

function normalizeDay(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const match = text.match(/^(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
  return match ? match[1].replace(/\//g, "-") : text.slice(0, 10);
}

function extractL1Context(input = {}) {
  const context = input.context || {};
  const movieInfo = input.movieInfo || {};
  const order = input.order || {};
  const cinemaId = pickFirst(
    context.cinemaId,
    movieInfo.cinemaId,
    movieInfo.cinema_id,
    movieInfo.cinemaCode,
    movieInfo.cinema_code,
    movieInfo.cinemaLinkId,
    movieInfo.storeId,
    order.cinema_code,
    order.cinema_code
  );
  const filmId = pickFirst(
    context.filmId,
    movieInfo.filmId,
    movieInfo.film_id,
    movieInfo.filmUniqueId,
    movieInfo.filmCode,
    movieInfo.short_code,
    order.film_name
  );
  const scheduleId = pickFirst(
    context.scheduleId,
    context.showId,
    movieInfo.scheduleId,
    movieInfo.schedule_id,
    movieInfo.showId,
    movieInfo.show_id,
    movieInfo.showtimeId,
    movieInfo.session_id,
    movieInfo.scheduleKey,
    order.show_time
  );
  const hallId = pickFirst(
    context.hallId,
    movieInfo.hallId,
    movieInfo.hall_id,
    movieInfo.hallName,
    movieInfo.hall_name,
    order.hall_name
  );
  const showTime = pickFirst(
    context.showTime,
    movieInfo.showTime,
    movieInfo.show_time,
    movieInfo.showDateTime,
    order.show_time
  );
  const hallName = pickFirst(
    context.hallName,
    movieInfo.hallName,
    movieInfo.hall_name,
    order.hall_name
  );
  return {
    cinemaId,
    filmId,
    scheduleId,
    hallId,
    showTime,
    hallName
  };
}

/**
 * L1 key：维度顺序固定；显式卡参数进 key；未传卡时 cardParam 留空、仅 sessionId 区分。
 * 注意：不接收、不拼接 cardList/card_discount/fee/memberCostPrice 等下游成本字段。
 */
export function buildMemberPriceCacheKey(input = {}) {
  const context = extractL1Context(input);
  const areaInfo =
    input.areaInfo === undefined || input.areaInfo === null
      ? ""
      : typeof input.areaInfo === "string"
        ? input.areaInfo
        : JSON.stringify(input.areaInfo);
  return [
    normalizeKeyPart(input.appType),
    normalizeKeyPart(input.appName),
    normalizeKeyPart(context.cinemaId),
    normalizeKeyPart(context.filmId),
    normalizeKeyPart(context.scheduleId),
    normalizeKeyPart(context.hallId),
    normalizeKeyPart(context.showTime),
    normalizeKeyPart(context.hallName),
    normalizeKeyPart(input.ticketNum ?? input.order?.ticket_num ?? ""),
    normalizeKeyPart(input.pricePolicy),
    normalizeKeyPart(input.sessionId),
    normalizeKeyPart(input.cardParam),
    normalizeKeyPart(areaInfo),
    normalizeKeyPart(input.day ?? normalizeDay(input.order?.show_time)),
    normalizeKeyPart(input.contextVersion)
  ].join("|");
}

/**
 * L0 key：规范化原始订单内容（不依赖已经解析出的 movieInfo），用于在 getMovieInfo 之前命中上下文缓存。
 */
export function buildMemberPriceContextKey(input = {}) {
  const order = input.order || {};
  return [
    normalizeKeyPart(input.appType),
    normalizeKeyPart(input.appName),
    normalizeKeyPart(input.contextVersion),
    normalizeKeyPart(order.city_name),
    normalizeKeyPart(order.cinema_code),
    normalizeKeyPart(order.cinema_name),
    normalizeKeyPart(order.ticket_num),
    normalizeKeyPart(order.film_name),
    normalizeKeyPart(order.show_time),
    normalizeKeyPart(order.hall_name),
    normalizeKeyPart(input.sessionId),
    normalizeKeyPart(order.need_unsplit_login ? 1 : 0),
    normalizeKeyPart(input.extra)
  ].join("|");
}

function isPositivePrice(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0;
}

function cloneValue(value) {
  if (value === null || typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    return value;
  }
}

function hashCacheKey(key) {
  try {
    return key ? md5.hex_md5(String(key)) : "";
  } catch (error) {
    return "";
  }
}

// 辰星 sessionId 是场次号。命中时不能把另一登录的旧结果当作当前会话的取价证据。
function restoreVerification(input, entry) {
  const evidence = input.verification;
  if (!evidence) return;
  const sameLogin = !evidence.sessionId ||
    (entry?.loginHash && entry.loginHash === hashCacheKey(evidence.sessionId));
  evidence.areaNo = sameLogin ? entry?.areaNo : null;
}

function readCache(cache, key, ttlMs, statsPrefix) {
  const entry = cache.get(key);
  if (!entry) return { found: false, value: undefined, reason: "missing" };
  if (Date.now() - entry.createdAt > ttlMs) {
    cache.delete(key);
    _stats[`${statsPrefix}Expired`]++;
    return { found: false, value: undefined, reason: "expired" };
  }
  // 简单 LRU：命中后移到末尾
  cache.delete(key);
  cache.set(key, entry);
  return { found: true, value: entry.value, reason: "hit" };
}

function writeCache(cache, key, entry, maxSize, statsPrefix) {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
    _stats[`${statsPrefix}Evictions`]++;
  }
  cache.set(key, entry);
  _stats[`${statsPrefix}Stores`]++;
}

function safeLog(logger, method, message, info) {
  try {
    if (logger && typeof logger[method] === "function") {
      logger[method](message, info);
    }
  } catch (error) {
    // 日志失败不影响取价
  }
}

/**
 * 获取真实会员价（每票），带 L1 缓存/影子/observe。
 * loader 必须只返回真实会员价（real_member_price，每票），不能返回卡折扣后的成本价或最终报价。
 * 失败/空值/负数不写缓存；异常原样抛回给调用方处理。
 */
export async function getOrFetchMemberPrice(input = {}) {
  const {
    appType,
    appName,
    order,
    movieInfo,
    ticketNum,
    pricePolicy,
    sessionId,
    cardParam,
    areaInfo,
    day,
    platName,
    loader,
    shouldCache,
    onResult,
    logger
  } = input;
  const notifyResult = info => {
    try {
      if (typeof onResult === "function") onResult(info);
    } catch (error) {
      // 结果回调失败不影响取价
    }
  };

  if (isMemberPriceCacheBypassed({ pricePolicy })) {
    _stats.bypassedStrategy2++;
    notifyResult({
      source: "bypassed",
      hit: false,
      cacheMissReason: "bypass_strategy2"
    });
    return loader();
  }

  const generation = generationOf(appName, appType);
  const config = await getMemberPriceCacheConfig({ appName, appType });
  if (
    generation !== generationOf(appName, appType) ||
    config.mode === "off" ||
    !isMemberPriceCacheAppEnabled(config, appType, appName)
  ) {
    notifyResult({
      source: "live",
      hit: false,
      mode: config.mode,
      cacheMissReason:
        config.mode === "off"
          ? "mode_off"
          : !isMemberPriceCacheAppEnabled(config, appType, appName)
            ? "app_disabled"
            : "invalidated"
    });
    return loader();
  }

  const key = buildMemberPriceCacheKey({
    appType,
    appName,
    order,
    movieInfo,
    ticketNum,
    pricePolicy,
    sessionId,
    cardParam,
    areaInfo,
    day,
    contextVersion: config.contextVersion
  });
  const ttlMs = getMemberPriceCacheTtl(config, appType, "l1");
  const keyHash = hashCacheKey(key);

  if (config.mode === "observe") {
    _stats.observeRequests++;
    notifyResult({
      source: "observe",
      hit: false,
      mode: "observe",
      cacheMissReason: "mode_observe",
      keyHash
    });
    return loader();
  }

  if (config.mode === "shadow") {
    const cached = readCache(_l1Cache, key, ttlMs, "l1");
    if (!cached.found) _stats.l1Misses++;
    const live = await loader();
    let shadowSame = null;
    if (
      cached.found &&
      isPositivePrice(cached.value) &&
      isPositivePrice(live)
    ) {
      _stats.shadowChecked++;
      const same = Math.abs(Number(cached.value) - Number(live)) < 0.005;
      shadowSame = same;
      if (same) {
        _stats.shadowSame++;
        safeLog(logger, "infoSave", "会员价缓存影子一致", {
          app_type: appType,
          app_name: appName,
          cachedRealMemberPrice: cached.value,
          liveRealMemberPrice: live
        });
      } else {
        _stats.shadowDiff++;
        safeLog(logger, "warnSave", "会员价缓存影子不一致", {
          app_type: appType,
          app_name: appName,
          cachedRealMemberPrice: cached.value,
          liveRealMemberPrice: live,
          pricePolicy,
          sessionPresent: !!sessionId,
          cardParamMode: cardParam ? "card" : "none"
        });
      }
      enqueueMemberPriceVerifyMetric({
        app_type: appType,
        app_name: appName,
        plat_name: platName || order?.plat_name || "",
        order_number: order?.order_number || "",
        verify_type: "shadow",
        member_price_rule: pricePolicy ?? "",
        quoted_real_member_price: Number(cached.value),
        actual_real_member_price: Number(live),
        ticket_num: ticketNum ?? order?.ticket_num ?? null,
        result: same ? "same" : "diff",
        context_same: 1,
        cache_invalidated: 0,
        invalidated_count: 0,
        verify_method: "l1_shadow"
      });
    }
    notifyResult({
      source: "shadow",
      hit: cached.found,
      same: shadowSame,
      mode: "shadow",
      cacheMissReason: cached.found
        ? ""
        : cached.reason === "expired"
          ? "l1_expired"
          : "l1_missing",
      keyHash
    });
    if (
      isPositivePrice(live) &&
      (typeof shouldCache !== "function" || shouldCache(live)) && generation === generationOf(appName, appType)
    ) {
      writeCache(
        _l1Cache,
        key,
        {
          value: Number(live),
          createdAt: Date.now(),
          appName,
          appType,
          areaNo: input.verification?.areaNo,
          loginHash: hashCacheKey(input.verification?.sessionId),
          kind: "l1"
        },
        config.maxSize,
        "l1"
      );
    }
    return live;
  }

  // mode === "on"
  const cached = readCache(_l1Cache, key, ttlMs, "l1");
  if (cached.found) {
    _stats.l1Hits++;
    restoreVerification(input, _l1Cache.get(key));
    notifyResult({
      source: "cache",
      hit: true,
      mode: "on",
      cacheMissReason: "",
      keyHash
    });
    return Number(cached.value);
  }
  _stats.l1Misses++;

  const flightKey = generation + ":" + key;
  const inflight = _l1Inflight.get(flightKey);
  if (inflight) {
    _stats.singleFlightJoined++;
    notifyResult({
      source: "shared",
      hit: true,
      mode: "on",
      cacheMissReason: "single_flight",
      keyHash
    });
    const shared = await inflight;
    if (input.verification && generation === generationOf(appName, appType)) {
      restoreVerification(input, _l1Cache.get(key));
    }
    return shared;
  }
  const pending = Promise.resolve()
    .then(loader)
    .then(live => {
      notifyResult({
        source: "live",
        hit: false,
        mode: "on",
        cacheMissReason:
          cached.reason === "expired" ? "l1_expired" : "l1_missing",
        keyHash
      });
      if (
        isPositivePrice(live) &&
        (typeof shouldCache !== "function" || shouldCache(live)) && generation === generationOf(appName, appType)
      ) {
        writeCache(
          _l1Cache,
          key,
          {
            value: Number(live),
            createdAt: Date.now(),
            appName,
            appType,
            areaNo: input.verification?.areaNo,
            loginHash: hashCacheKey(input.verification?.sessionId),
            kind: "l1"
          },
          config.maxSize,
          "l1"
        );
      }
      return live;
    })
    .finally(() => {
      if (_l1Inflight.get(flightKey) === pending) _l1Inflight.delete(flightKey);
    });
  _l1Inflight.set(flightKey, pending);
  return await pending;
}

/**
 * L0 统一上下文缓存：缓存 movieInfo（含规则匹配需要的 show_type/filmVersion 等字段）。
 * on：命中直接返回 deep clone；shadow：始终实时取价并写缓存、比对；observe/off：不读写。
 */
export async function getOrFetchMovieInfoContext(input = {}) {
  const {
    appType,
    appName,
    order,
    sessionId,
    extra = "",
    loader,
    logger,
    onSource
  } = input;
  const notifySource = (source, meta) => {
    try {
      if (typeof onSource === "function") onSource(source, meta);
    } catch (error) {
      // 来源回调仅用于调用方感知是否命中缓存，失败不影响取价
    }
  };
  const generation = generationOf(appName, appType);
  const config = await getMemberPriceCacheConfig({ appName, appType });
  if (
    generation !== generationOf(appName, appType) ||
    config.mode === "off" ||
    config.mode === "observe" ||
    !isMemberPriceCacheAppEnabled(config, appType, appName)
  ) {
    const live = await loader();
    notifySource(config.mode === "observe" ? "observe" : "live", {
      hit: false,
      cacheMissReason:
        config.mode === "observe"
          ? "mode_observe"
          : config.mode === "off"
            ? "mode_off"
            : !isMemberPriceCacheAppEnabled(config, appType, appName)
              ? "app_disabled"
              : "invalidated"
    });
    return live;
  }

  const key = buildMemberPriceContextKey({
    appType,
    appName,
    order,
    sessionId,
    extra,
    contextVersion: config.contextVersion
  });
  const ttlMs = getMemberPriceCacheTtl(config, appType, "l0");
  const keyHash = hashCacheKey(key);

  if (config.mode === "shadow") {
    const cached = readCache(_l0Cache, key, ttlMs, "l0");
    if (!cached.found) _stats.l0Misses++;
    const live = await loader();
    let shadowSame = null;
    if (
      cached.found &&
      live &&
      typeof live === "object" &&
      !live.filmTypeCheckFail
    ) {
      _stats.shadowChecked++;
      shadowSame = JSON.stringify(cached.value) === JSON.stringify(live);
      if (shadowSame) {
        _stats.l0ShadowSame++;
        safeLog(logger, "infoSave", "会员价上下文缓存影子一致", {
          app_type: appType,
          app_name: appName
        });
      } else {
        _stats.l0ShadowDiff++;
        safeLog(logger, "warnSave", "会员价上下文缓存影子不一致", {
          app_type: appType,
          app_name: appName
        });
      }
    }
    if (live && typeof live === "object" && !live.filmTypeCheckFail && generation === generationOf(appName, appType)) {
      writeCache(
        _l0Cache,
        key,
        {
          value: cloneValue(live),
          createdAt: Date.now(),
          appName,
          appType,
          kind: "l0"
        },
        config.maxSize,
        "l0"
      );
    }
    notifySource("shadow-live", {
      hit: cached.found,
      same: shadowSame,
      cacheMissReason: cached.found
        ? ""
        : cached.reason === "expired"
          ? "l0_expired"
          : "l0_missing",
      keyHash
    });
    return live;
  }

  // mode === "on"
  const cached = readCache(_l0Cache, key, ttlMs, "l0");
  if (cached.found) {
    _stats.l0Hits++;
    notifySource("cache", { hit: true, cacheMissReason: "", keyHash });
    return cloneValue(cached.value);
  }
  _stats.l0Misses++;

  const flightKey = generation + ":" + key;
  const inflight = _l0Inflight.get(flightKey);
  if (inflight) {
    _stats.singleFlightJoined++;
    const shared = await inflight;
    notifySource("cache", {
      hit: true,
      cacheMissReason: "single_flight",
      keyHash
    });
    return cloneValue(shared);
  }
  const pending = Promise.resolve()
    .then(loader)
    .then(live => {
      if (live && typeof live === "object" && !live.filmTypeCheckFail && generation === generationOf(appName, appType)) {
        writeCache(
          _l0Cache,
          key,
          {
            value: cloneValue(live),
            createdAt: Date.now(),
            appName,
            appType,
            kind: "l0"
          },
          config.maxSize,
          "l0"
        );
      }
      return live;
    })
    .finally(() => {
      if (_l0Inflight.get(flightKey) === pending) _l0Inflight.delete(flightKey);
    });
  _l0Inflight.set(flightKey, pending);
  const live = await pending;
  notifySource("live", {
    hit: false,
    cacheMissReason:
      cached.reason === "expired" ? "l0_expired" : "l0_missing",
    keyHash
  });
  return cloneValue(live);
}

/**
 * 失效缓存（本设备出票成功/出票价格核对不一致/手动清空调用）
 * 传 appName/appType 时只清对应条目；都不传清空全部。
 */
export function invalidateMemberPriceCache({ appName, appType } = {}) {
  if (!appName && !appType) {
    _globalGeneration++;
  } else {
    if (appName) _generations.set(appName, (_generations.get(appName) || 0) + 1);
    if (appType) {
      _typeGenerations.set(appType, (_typeGenerations.get(appType) || 0) + 1);
    }
  }
  const matchEntry = entry =>
    (!appName && !appType) ||
    (appName && entry?.appName === appName) ||
    (appType && entry?.appType === appType);
  let removedL1 = 0;
  let removedL0 = 0;
  for (const [key, entry] of _l1Cache.entries()) {
    if (matchEntry(entry)) {
      _l1Cache.delete(key);
      removedL1++;
    }
  }
  for (const [key, entry] of _l0Cache.entries()) {
    if (matchEntry(entry)) {
      _l0Cache.delete(key);
      removedL0++;
    }
  }
  _stats.l1Invalidations += removedL1;
  _stats.l0Invalidations += removedL0;
  return { removedL1, removedL0 };
}

export const CLEAR_MEMBER_PRICE_CACHE_COMMAND = "clear_member_price_cache";
const CLEAR_CACHE_APP_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * T1-5 / T0-10 定稿：仅清除目标 app_name 的 L0+L1 全部 key 并推进代次，
 * 不清理其他 app_name、旧 cinemaPriceCache、字典缓存、核对摘要或任何业务状态。
 */
export function clearMemberPriceCacheForApp(appName) {
  const target = typeof appName === "string" ? appName.trim() : "";
  if (!target) {
    return { removedL1: 0, removedL0: 0, clearedCount: 0 };
  }
  const { removedL1, removedL0 } = invalidateMemberPriceCache({
    appName: target
  });
  return {
    removedL1,
    removedL0,
    clearedCount: removedL1 + removedL0
  };
}

/**
 * T1-5：runConfig 指令 clear_member_price_cache 处理器。
 * 始终返回 { result, clearedCount, message }，不抛错、不阻断 pull 或正常业务。
 */
export function handleClearMemberPriceCacheCommand(
  payload = {},
  command = {},
  clearFn = clearMemberPriceCacheForApp
) {
  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { result: "failed", clearedCount: 0, message: "app_name 非法" };
    }
    const rawAppName = payload.app_name;
    const appName = typeof rawAppName === "string" ? rawAppName.trim() : "";
    if (!appName || !CLEAR_CACHE_APP_NAME_RE.test(appName)) {
      return { result: "failed", clearedCount: 0, message: "app_name 非法" };
    }
    if (
      payload.clear_scope !== undefined &&
      payload.clear_scope !== null &&
      payload.clear_scope !== "" &&
      String(payload.clear_scope).trim() !== "L0+L1"
    ) {
      return {
        result: "failed",
        clearedCount: 0,
        message: "不支持的 clear_scope"
      };
    }
    const out = clearFn(appName) || {};
    const removedL1 = Number(out.removedL1) || 0;
    const removedL0 = Number(out.removedL0) || 0;
    const clearedCount =
      typeof out.clearedCount === "number" && Number.isFinite(out.clearedCount)
        ? out.clearedCount
        : removedL1 + removedL0;
    return {
      result: "ok",
      clearedCount,
      message: `L1=${removedL1},L0=${removedL0}`
    };
  } catch (error) {
    return {
      result: "failed",
      clearedCount: 0,
      message: String(error?.message || error).slice(0, 200)
    };
  }
}

export function invalidateTicketPrices(appName) {
  if (!appName) return;
  invalidateCinemaPriceCache({ appName });
  invalidateMemberPriceCache({ appName });
}

/**
 * 诊断统计（供日志/单测；刷新页面后清零）
 */
export function getMemberPriceCacheStats() {
  return {
    ..._stats,
    l1Size: _l1Cache.size,
    l0Size: _l0Cache.size,
    l1Inflight: _l1Inflight.size,
    l0Inflight: _l0Inflight.size
  };
}

// 仅存摘要用于同进程核对，不参与报价命中、账号授权或出票决策。
const quoteContexts = new Map();

function contextKey(order, price) {
  const parts = [order?.app_name || order?.appName, order?.plat_name,
    dualRun ? "shared" : order?.platform_account, order?.order_number];
  if (!parts.every(Boolean) || !isPositivePrice(price)) return "";
  return hashCacheKey(JSON.stringify([...parts.map(String), Number(price)]));
}

function contextHash({ cinemaId, scheduleId, areaNo, ticketNum, sessionId, cardId }) {
  const fields = [cinemaId, scheduleId, areaNo, ticketNum, sessionId, cardId];
  if (fields.some(v => v == null || ["", "undefined", "null"].includes(String(v).trim()))) return "";
  return hashCacheKey(JSON.stringify(fields.map(String)));
}

export function rememberQuoteContext(order, price, fields) {
  const key = contextKey(order, price);
  if (!key) return;
  const hash = contextHash(fields);
  const policy = String(fields.pricePolicy ?? "");
  const ruleId = String(fields.ruleId ?? "");
  const value = hash ? JSON.stringify([hash, policy, ruleId]) : "";
  // 同单同价多种上下文无法唯一关联，保守跳过。
  if (quoteContexts.has(key) && quoteContexts.get(key) !== value) {
    quoteContexts.set(key, "");
    return;
  }
  quoteContexts.set(key, value);
  if (quoteContexts.size > DEFAULT_MAX_SIZE) {
    quoteContexts.delete(quoteContexts.keys().next().value);
  }
}

export function compareQuoteContext(order, price, fields) {
  // 与 BaseBuyTicket.getOrderOfferRule 使用相同的报价单号。
  const quoteOrder = ["mahua", "piaosheng"].includes(order?.plat_name)
    ? { ...order, order_number: order.offer_order_number }
    : order;
  const quoted = quoteContexts.get(contextKey(quoteOrder, price));
  const actual = contextHash(fields);
  if (!quoted || !actual) return null;
  const [hash, policy, ruleId] = JSON.parse(quoted);
  if (hash !== actual) return false;
  if (fields.ruleId && ruleId && String(fields.ruleId) !== ruleId) return false;
  if (fields.pricePolicy != null) return String(fields.pricePolicy) === policy;
  // 老记录未带策略时，仅同一报价规则可沿用其已记录的策略。
  if (policy && (!ruleId || !fields.ruleId)) return null;
  return true;
}

// 只接受结算实付字段。挂牌价、折扣额、余额和手续费不能作为座位实付。
function readSeatPayments(rows, count, divisor) {
  if (!Array.isArray(rows) || !rows.length || rows.length !== count) return null;
  const ids = new Set();
  const prices = [];
  for (const row of rows) {
    const id = row?.seatId ?? row?.seatCode ?? row?.seat_id ?? row?.seat_no;
    if (id != null) {
      if (ids.has(String(id))) return null;
      ids.add(String(id));
    }
    const raw = row?.realPayAmount ?? row?.paymentAmount ?? row?.actualPayAmount ??
      row?.payAmount ?? row?.discountedPrice ?? row?.privilegePrice ??
      row?.real_pay_price ?? row?.pay_price ?? row?.pay_money;
    if (!["number", "string"].includes(typeof raw) || !isPositivePrice(raw)) return null;
    prices.push(Number(raw) / divisor);
  }
  return prices;
}

// 只读当前出票作用域的结算结果，不申请通道、不请求价格、不改变原业务返回值。
export function verifyTicketSettlement(ticket, readSettlement) {
  try {
    const {
      appType, cinemaId, scheduleId, sessionId, areas, cardId,
      response, alternateResponse, total, divisor = 1, ticketNum, eligible = true
    } = readSettlement();
    const order = ticket.order;
    const rule = ticket.offerRule;
    const quoted = rule?.real_member_price;
    const count = Number(ticketNum ?? order.ticket_num);
    let prices = null;
    for (const source of [response, alternateResponse]) {
      if (!source) continue;
      for (const rows of [
        source.seatDetails, source.seat_details, source.seatList, source.seat_list,
        source.ticketInfos, source.ticketList, source.ticket_list,
        source.ticketDetails, source.ticket_details
      ]) {
        prices = readSeatPayments(rows, count, divisor);
        if (prices) break;
      }
      if (prices) break;
    }
    const zone = Array.isArray(areas) && areas.length === count &&
      new Set(areas.map(String)).size === 1 ? areas[0] : null;
    const policy = rule?.memberPriceRule ?? rule?.member_price_rule;
    const comparable = eligible && String(rule?.offer_type) !== "1" &&
      ticket.appFlag === (order.app_name || order.appName) &&
      (!rule?.platform_account || String(rule.platform_account) === String(order.platform_account));
    const contextSame = comparable ? compareQuoteContext(order, quoted, {
      cinemaId, scheduleId, sessionId, areaNo: zone, ticketNum: count,
      cardId: appType === "jinyi_applet" ? cardId : "no-card-param",
      pricePolicy: policy, ruleId: rule?.offer_rule_id
    }) : null;
    verifyMemberPriceAtTicket({
      appName: ticket.appFlag,
      appType,
      quotedBasePrice: quoted,
      actualTotalPrice: prices ? prices.reduce((sum, price) => sum + price, 0) : total,
      seatPrices: prices,
      ticketNum: count,
      logger: ticket.logger,
      contextSame,
      verifyMethod: prices ? "seat_detail" : "total_fallback",
      context: {
        order_number: order.order_number,
        plat_name: order.plat_name,
        member_price_rule: policy ?? ""
      }
    });
  } catch (error) {
    safeLog(ticket.logger, "warnSave", "出票价格核对异常，继续原流程", {
      app_name: ticket.appFlag
    });
  }
}

/**
 * 出票阶段真实会员价核对（real_member_price 口径）：
 * 一致/上下文不同/不一致均只记录；同口径不一致立即失效该 app 的会员价缓存。
 */
export function verifyMemberPriceAtTicket({
  appName,
  appType = "",
  quotedBasePrice,
  actualTotalPrice,
  seatPrices,
  ticketNum,
  logger,
  verifyMethod,
  contextSame,
  context = {}
} = {}) {
  const evidence = contextSame === undefined ? context?.context_same : contextSame;
  const changed = [false, 0, "0"].includes(evidence) ||
    [false, 0, "0"].includes(context?.context_same) ||
    context?.result === "context_changed" || context?.context_changed === true;
  const confirmed = [true, 1, "1"].includes(evidence) && context?.result !== "skipped";
  const quoted = Number(quotedBasePrice);
  const total = Number(actualTotalPrice);
  const num = Number(ticketNum);
  const method =
    String(verifyMethod || context?.verify_method || "total_fallback").trim() ||
    "total_fallback";
  const hasQuote = Number.isFinite(quoted) && quoted > 0;
  if (
    !hasQuote || !appName || changed || !confirmed ||
    !Number.isFinite(total) ||
    total <= 0 ||
    !Number.isInteger(num) ||
    num <= 0
  ) {
    _stats.priceVerifySkipped++;
    const reason = !hasQuote ? "no_quoted_member_price" : changed ? "context_changed" :
      !appName || !confirmed ? "skipped" : "no_actual_price";
    safeLog(logger, "infoSave", "出票价格核对跳过", {
      reason,
      ...context,
      app_name: appName,
      quotedBasePrice: quoted,
      actualTotalPrice,
      ticketNum
    });
    enqueueMemberPriceVerifyMetric({
      app_type: appType,
      app_name: appName,
      plat_name: context?.plat_name || "",
      order_number: context?.order_number || "",
      verify_type: "ticket",
      member_price_rule: context?.member_price_rule ?? "",
      quoted_real_member_price: hasQuote ? quoted : null,
      actual_real_member_price: null,
      ticket_num: Number.isInteger(num) && num > 0 ? num : null,
      result: hasQuote && changed ? "context_changed" : "skipped",
      context_same: !changed && confirmed ? 1 : 0,
      cache_invalidated: 0,
      invalidated_count: 0,
      verify_method: method
    });
    return { checked: false, reason };
  }
  // 逐座核对，单值指标记录首个不一致座位，避免高低座位均价抵消。
  const actualBasePrice = seatPrices?.find(price => Math.abs(quoted - price) >= 0.005)
    ?? seatPrices?.[0] ?? total / num;
  const same = Math.abs(quoted - actualBasePrice) < 0.005;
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
    safeLog(logger, "infoSave", "出票价格核对一致", logInfo);
    enqueueMemberPriceVerifyMetric({
      app_type: appType,
      app_name: appName,
      plat_name: context?.plat_name || "",
      order_number: context?.order_number || "",
      verify_type: "ticket",
      member_price_rule: context?.member_price_rule ?? "",
      quoted_real_member_price: quoted,
      actual_real_member_price: actualBasePrice,
      ticket_num: num,
      result: "same",
      context_same: 1,
      cache_invalidated: 0,
      invalidated_count: 0,
      verify_method: method
    });
    return { checked: true, same: true, invalidated: 0 };
  }
  _stats.priceVerifyDiff++;
  safeLog(logger, "warnSave", "出票价格核对不一致", logInfo);
  const invalidated = invalidateMemberPriceCache({ appName });
  enqueueMemberPriceVerifyMetric({
    app_type: appType,
    app_name: appName,
    plat_name: context?.plat_name || "",
    order_number: context?.order_number || "",
    verify_type: "ticket",
    member_price_rule: context?.member_price_rule ?? "",
    quoted_real_member_price: quoted,
    actual_real_member_price: actualBasePrice,
    ticket_num: num,
    result: "diff",
    context_same: 1,
    cache_invalidated: 1,
    invalidated_count:
      typeof invalidated === "object"
        ? (invalidated?.removedL1 || 0) + (invalidated?.removedL0 || 0)
        : Number(invalidated) || 0,
    verify_method: method
  });
  safeLog(logger, "warnSave", "会员价缓存因出票价格不一致立即失效", {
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
 * 重置全部状态/统计/字典缓存（供单测/手动恢复）
 */
export function resetMemberPriceCacheState() {
  quoteContexts.clear();
  _globalGeneration = 0;
  _generations.clear();
  _typeGenerations.clear();
  _l1Cache.clear();
  _l0Cache.clear();
  _l1Inflight.clear();
  _l0Inflight.clear();
  _dictConfigCache = null;
  Object.keys(_stats).forEach(key => {
    _stats[key] = 0;
  });
}
