// 应用级报价执行通道（2026-12-15）
//
// 背景：报价队列按平台 platName 建实例，同一设备可同时运行多个平台队列；
// 同一影院 app_name 的订单会从多个平台队列并发进入影院接口（共享登录 session、座位、卡券、限流额度），
// 存在同账号并发冲突。本模块提供进程内全局的「按 app_name」执行通道：
// - 默认 off（不生效，与旧行为一致）
// - observe：不阻塞，只统计各 app 的并发峰值/超限次数，用于灰度观察
// - on：同一 app 同时最多 N 个执行（默认 1），等待者按 offer_end_time（最早截止优先）排序，
//       出票链路可用更小 priority 抢占（先出票后报价）
// 仅在设备内生效；跨设备共享同一影院账号的并发不覆盖。
//
// 字典配置（sys_dict）：
// - offerAppGateMode: off / observe / on（默认 off，非法值回退 off）
// - offerAppGateConcurrency: 全局默认并发（数字 1/2 等，默认 1，范围 1~8；
//   兼容旧格式 JSON map {"*":1,"wanda":2}）
// - offerAppGateConcurrencyByApp: app_name -> 并发上限覆盖 JSON，如 {"wanda":2}
// - offerAppGateConcurrencyByAppType: app_type_code -> 并发上限覆盖 JSON，如 {"wanda_applet":2}
//   优先级：app_name 精确覆盖 > app_type 覆盖 > 全局默认
// - offerAppGateTicketEnabled: 出票是否参与应用级通道（默认开；off/0/false 关闭）

const GATE_MODES = ["off", "observe", "on"];
const DEFAULT_LIMIT = 1;
const MAX_LIMIT = 8;

// appName -> active count
const _active = new Map();
// appName -> waiter array [{ priority, seq, resolve, enqueuedAt, limit }]
const _waiters = new Map();
let _seq = 0;
const _stats = {
  acquired: 0,
  released: 0,
  waited: 0,
  observeExceeded: 0,
  maxConcurrent: 0
};

// ---------- T0-7 容量数据采集（仅内存，observe/on 生效，不影响 gate 行为） ----------
const MAX_SAMPLES = 2000;
const MAX_ARRIVAL_TIMESTAMPS = 2000;
// appName -> 容量指标状态（仅 statsEnabled 时创建/累加）
const _capacity = new Map();

function localDay(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function round4(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10000) / 10000;
}

function emptyDaily(day) {
  return {
    day,
    arrivals: 0,
    holdTotalMs: 0,
    offerHoldMs: 0,
    ticketHoldMs: 0
  };
}

function createCapacityState(appName, appType = "", deviceId = "") {
  const day = localDay(Date.now());
  return {
    appName,
    appType: appType || "",
    deviceId: deviceId || "",
    firstArrivalAt: 0,
    lastArrivalAt: 0,
    arrivals: 0,
    offers: 0,
    tickets: 0,
    completed: 0,
    waitCount: 0,
    waitTotalMs: 0,
    arrivalTimestamps: [],
    serviceSamples: [],
    waitSamples: [],
    holdTotalMs: 0,
    offerHoldMs: 0,
    ticketHoldMs: 0,
    queueExpired: 0,
    queueExpiredOffer: 0,
    queueExpiredTicket: 0,
    observeExceeded: 0,
    maxConcurrent: 0,
    waitingPeak: 0,
    day,
    daily: emptyDaily(day)
  };
}

function getCapacityState(key, appType = "", deviceId = "") {
  let state = _capacity.get(key);
  if (!state) {
    state = createCapacityState(key, appType, deviceId);
    _capacity.set(key, state);
  }
  if (appType) state.appType = appType;
  if (deviceId) state.deviceId = deviceId;
  return state;
}

function ensureCapacityDay(state, now) {
  const day = localDay(now);
  if (state.day !== day) {
    state.day = day;
    state.daily = emptyDaily(day);
  }
}

function pushBounded(list, value, max) {
  list.push(value);
  if (list.length > max) list.splice(0, list.length - max);
}

function normalizeKind(kind) {
  return String(kind || "offer").trim().toLowerCase() === "ticket"
    ? "ticket"
    : "offer";
}

function normalizeDeadline(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function recordArrival(key, meta, now) {
  const state = getCapacityState(key, meta.appType, meta.deviceId);
  ensureCapacityDay(state, now);
  if (!state.firstArrivalAt) state.firstArrivalAt = now;
  state.lastArrivalAt = now;
  state.arrivals++;
  state.daily.arrivals++;
  if (meta.kind === "ticket") state.tickets++;
  else state.offers++;
  pushBounded(state.arrivalTimestamps, now, MAX_ARRIVAL_TIMESTAMPS);
}

function recordWaitGrant(key, waitedMs, meta, expired, now) {
  const state = getCapacityState(key, meta.appType, meta.deviceId);
  ensureCapacityDay(state, now);
  const wait = Math.max(0, Number(waitedMs) || 0);
  state.waitCount++;
  state.waitTotalMs += wait;
  pushBounded(state.waitSamples, wait, MAX_SAMPLES);
  if (expired) {
    state.queueExpired++;
    if (meta.kind === "ticket") state.queueExpiredTicket++;
    else state.queueExpiredOffer++;
  }
}

function recordService(key, startedAt, meta, now) {
  const state = getCapacityState(key, meta.appType, meta.deviceId);
  ensureCapacityDay(state, now);
  const hold = Math.max(0, now - startedAt);
  state.completed++;
  state.holdTotalMs += hold;
  state.daily.holdTotalMs += hold;
  pushBounded(state.serviceSamples, hold, MAX_SAMPLES);
  if (meta.kind === "ticket") {
    state.ticketHoldMs += hold;
    state.daily.ticketHoldMs += hold;
  } else {
    state.offerHoldMs += hold;
    state.daily.offerHoldMs += hold;
  }
}

function summarizeSamples(samples, totalCount, totalMs) {
  const count = Math.max(0, Number(totalCount) || 0);
  const sum = Number.isFinite(Number(totalMs))
    ? Number(totalMs)
    : samples.reduce((acc, n) => acc + n, 0);
  if (!samples.length) {
    return { count, sampleCount: 0, p50: 0, p95: 0, max: 0, avg: 0, total: round4(sum) };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const pick = p => sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
  return {
    count,
    sampleCount: n,
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted[n - 1],
    avg: count > 0 ? round4(sum / count) : 0,
    total: round4(sum)
  };
}

function buildCapacitySnapshot(appName, now = Date.now()) {
  const state =
    _capacity.get(appName) || createCapacityState(appName);
  const today = localDay(now);
  const daily =
    state.day === today ? { ...state.daily } : emptyDaily(today);
  const dailyTicketHoldRatio =
    daily.holdTotalMs > 0
      ? round4(daily.ticketHoldMs / daily.holdTotalMs)
      : 0;
  const windowTicketHoldRatio =
    state.holdTotalMs > 0
      ? round4(state.ticketHoldMs / state.holdTotalMs)
      : 0;
  const windowMs = Math.max(0, state.lastArrivalAt - state.firstArrivalAt);
  const windowMinutes = Math.max(1, windowMs / 60000);
  const arrivalRatePerMin = round4(state.arrivals / windowMinutes);
  const arrivalRatePerSec = round4(arrivalRatePerMin / 60);
  const arrivalsLastMinute = state.arrivalTimestamps.filter(
    ts => ts >= now - 60000
  ).length;
  const queueExpiredRate =
    state.arrivals > 0 ? round4(state.queueExpired / state.arrivals) : 0;
  const observeExceededRate =
    state.arrivals > 0 ? round4(state.observeExceeded / state.arrivals) : 0;
  const serviceSummary = summarizeSamples(
    state.serviceSamples,
    state.completed,
    state.holdTotalMs
  );
  const waitSummary = summarizeSamples(
    state.waitSamples,
    state.waitCount,
    state.waitTotalMs
  );
  const waiting = (_waiters.get(appName) || []).length;
  return {
    appName,
    appType: state.appType || "",
    deviceId: state.deviceId || "",
    active: _active.get(appName) || 0,
    waiting,
    maxConcurrent: state.maxConcurrent,
    waitingPeak: state.waitingPeak,
    observeExceeded: state.observeExceeded,
    observeExceededRate,
    arrivals: state.arrivals,
    offers: state.offers,
    tickets: state.tickets,
    completed: state.completed,
    arrivalRatePerMin,
    arrivalRatePerSec,
    arrivalsLastMinute,
    windowMs,
    serviceMs: {
      count: serviceSummary.count,
      sampleCount: serviceSummary.sampleCount,
      p50: serviceSummary.p50,
      p95: serviceSummary.p95,
      max: serviceSummary.max,
      avg: serviceSummary.avg
    },
    gateHoldMs: { ...serviceSummary },
    gateWaitMs: { ...waitSummary },
    queueExpired: state.queueExpired,
    queueExpiredRate,
    queueExpiredByKind: {
      offer: state.queueExpiredOffer,
      ticket: state.queueExpiredTicket
    },
    day: today,
    daily: {
      ...daily,
      offerHoldMs: daily.offerHoldMs,
      ticketHoldMs: daily.ticketHoldMs,
      ticketHoldRatio: dailyTicketHoldRatio
    },
    ticketHoldRatio: dailyTicketHoldRatio,
    windowTicketHoldRatio,
    // 直接对齐架构监控指标名（snake_case）
    gate_wait_ms: { ...waitSummary },
    gate_hold_ms: { ...serviceSummary },
    service_ms: {
      count: serviceSummary.count,
      sampleCount: serviceSummary.sampleCount,
      p50: serviceSummary.p50,
      p95: serviceSummary.p95,
      max: serviceSummary.max,
      avg: serviceSummary.avg
    },
    queue_expired_rate: queueExpiredRate,
    ticket_hold_ratio: dailyTicketHoldRatio,
    arrival_rate_per_min: arrivalRatePerMin
  };
}

/**
 * T0-7：按 app_name 输出 gate 容量指标（不传 appName 返回 { generatedAt, apps }）
 */
export function getOfferAppGateCapacityStats(appName) {
  if (appName !== undefined && appName !== null && String(appName) !== "") {
    return buildCapacitySnapshot(String(appName));
  }
  const keys = new Set([
    ..._capacity.keys(),
    ..._active.keys(),
    ..._waiters.keys()
  ]);
  const apps = {};
  const now = Date.now();
  keys.forEach(key => {
    apps[key] = buildCapacitySnapshot(key, now);
  });
  return { generatedAt: now, apps };
}

function normalizeLimit(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.min(Math.floor(num), MAX_LIMIT);
}

function parseLimitMap(raw) {
  if (raw === undefined || raw === null || raw === "") return {};
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result = {};
    Object.entries(parsed).forEach(([key, value]) => {
      const limit = normalizeLimit(value);
      if (limit != null) result[key] = limit;
    });
    return result;
  } catch (error) {
    return {};
  }
}

function parseBoolean(raw, defaultValue = true) {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const value = String(raw).trim().toLowerCase();
  if (["false", "0", "off", "no", "disabled"].includes(value)) return false;
  return true;
}

/**
 * 解析字典配置（纯函数，便于单测）
 * @param {Object} dictInfo
 * @returns {{mode:string, globalLimit:number, appLimits:Object, appTypeLimits:Object, ticketEnabled:boolean}}
 */
export function resolveOfferAppGateConfig(dictInfo = {}) {
  const rawMode = String(dictInfo?.offerAppGateMode ?? "off")
    .trim()
    .toLowerCase();
  const mode = GATE_MODES.includes(rawMode) ? rawMode : "off";
  let globalLimit = DEFAULT_LIMIT;
  let appLimits = {};
  const rawGlobal = dictInfo?.offerAppGateConcurrency;
  if (
    rawGlobal !== undefined &&
    rawGlobal !== null &&
    String(rawGlobal).trim() !== ""
  ) {
    const numericText = String(rawGlobal).trim();
    if (typeof rawGlobal === "number" || /^\d+$/.test(numericText)) {
      const limit = normalizeLimit(rawGlobal);
      if (limit != null) globalLimit = limit;
    } else {
      // 兼容旧格式：{"*":1,"wanda":2}；"*" 作为全局默认，其余 key 作为 app_name 覆盖
      try {
        const parsed =
          typeof rawGlobal === "string" ? JSON.parse(rawGlobal) : rawGlobal;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.entries(parsed).forEach(([key, value]) => {
            const limit = normalizeLimit(value);
            if (limit == null) return;
            if (key === "*") globalLimit = limit;
            else appLimits[key] = limit;
          });
        }
      } catch (error) {
        // 保持默认值
      }
    }
  }
  // 显式 ByApp 覆盖优先于旧 JSON map 中同名 key
  appLimits = {
    ...appLimits,
    ...parseLimitMap(dictInfo?.offerAppGateConcurrencyByApp)
  };
  const appTypeLimits = parseLimitMap(
    dictInfo?.offerAppGateConcurrencyByAppType
  );
  const ticketEnabled = parseBoolean(dictInfo?.offerAppGateTicketEnabled, true);
  return { mode, globalLimit, appLimits, appTypeLimits, ticketEnabled };
}

/**
 * 获取某 app 的通道并发上限：app_name 精确覆盖 > app_type 覆盖 > 全局默认（默认 1，上限 8）
 */
export function getOfferAppGateLimit(config, appName, appType = "") {
  if (appName && config?.appLimits?.[appName] != null) {
    return normalizeLimit(config.appLimits[appName]) ?? DEFAULT_LIMIT;
  }
  if (appType && config?.appTypeLimits?.[appType] != null) {
    return normalizeLimit(config.appTypeLimits[appType]) ?? DEFAULT_LIMIT;
  }
  return normalizeLimit(config?.globalLimit) ?? DEFAULT_LIMIT;
}

function getWaiters(key) {
  if (!_waiters.has(key)) _waiters.set(key, []);
  return _waiters.get(key);
}

function pickNextWaiter(key) {
  const list = getWaiters(key);
  if (!list.length) return null;
  // priority 越小越优先（出票 -Infinity；报价使用 offer_end_time 时间戳），同级按先来后到
  let bestIndex = 0;
  for (let i = 1; i < list.length; i++) {
    const a = list[i];
    const b = list[bestIndex];
    if (
      a.priority < b.priority ||
      (a.priority === b.priority && a.seq < b.seq)
    ) {
      bestIndex = i;
    }
  }
  return list.splice(bestIndex, 1)[0];
}

function grantLease(key, waitedMs, mode, meta = {}) {
  let released = false;
  const startedAt = Number.isFinite(meta.startedAt) ? meta.startedAt : Date.now();
  const statsEnabled = meta.statsEnabled !== false;
  if (statsEnabled) {
    recordWaitGrant(key, waitedMs, meta, !!meta.expired, startedAt);
  }
  return {
    key,
    mode,
    waitedMs,
    kind: meta.kind || "offer",
    startedAt,
    release: () => {
      if (released) return;
      released = true;
      if (statsEnabled) {
        recordService(key, startedAt, meta, Date.now());
      }
      const current = _active.get(key) || 0;
      const next = Math.max(0, current - 1);
      if (next === 0) _active.delete(key);
      else _active.set(key, next);
      _stats.released++;
      if (mode === "on") {
        // 释放一个名额后，按优先级放行下一个等待者
        const waitList = getWaiters(key);
        while (waitList.length) {
          const nextWaiter = pickNextWaiter(key);
          const waiterLimit = nextWaiter.limit || DEFAULT_LIMIT;
          if ((_active.get(key) || 0) < waiterLimit) {
            const now = Date.now();
            _active.set(key, (_active.get(key) || 0) + 1);
            _stats.acquired++;
            const concurrencyNow = _active.get(key) || 0;
            if (concurrencyNow > _stats.maxConcurrent) {
              _stats.maxConcurrent = concurrencyNow;
            }
            const waiterKind = nextWaiter.kind || "offer";
            const waiterStatsEnabled = nextWaiter.statsEnabled !== false;
            if (waiterStatsEnabled) {
              const state = getCapacityState(
                key,
                nextWaiter.appType,
                nextWaiter.deviceId
              );
              ensureCapacityDay(state, now);
              if (concurrencyNow > state.maxConcurrent) {
                state.maxConcurrent = concurrencyNow;
              }
            }
            const expired = !!(
              nextWaiter.deadlineAt && now > nextWaiter.deadlineAt
            );
            nextWaiter.resolve(
              grantLease(key, now - nextWaiter.enqueuedAt, "on", {
                kind: waiterKind,
                appType: nextWaiter.appType || "",
                deviceId: nextWaiter.deviceId || "",
                statsEnabled: waiterStatsEnabled,
                deadlineAt: nextWaiter.deadlineAt,
                expired,
                startedAt: now
              })
            );
          } else {
            // 当前配置不允许再放行，放回等待队列
            waitList.push(nextWaiter);
            break;
          }
        }
      }
    }
  };
}

/**
 * 申请某个 app 的执行通道
 * @param {string} appName
 * @param {{mode?:string, limit?:number, priority?:number, kind?:string, appType?:string, deadlineAt?:number, deviceId?:string, statsEnabled?:boolean}} options
 * @returns {Promise<{key:string, mode:string, waitedMs:number, release:Function}|null>}
 */
export function acquireOfferAppGateSlot(
  appName,
  {
    mode = "off",
    limit = DEFAULT_LIMIT,
    priority = Number.MAX_SAFE_INTEGER,
    kind = "offer",
    appType = "",
    deadlineAt = null,
    deviceId = "",
    statsEnabled = true
  } = {}
) {
  const key = String(appName || "default");
  const safeLimit = Math.min(
    Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT)),
    MAX_LIMIT
  );
  if (mode === "off") return Promise.resolve(null);

  const meta = {
    kind: normalizeKind(kind),
    appType: appType || "",
    deviceId: deviceId || "",
    deadlineAt: normalizeDeadline(deadlineAt),
    statsEnabled: statsEnabled !== false
  };
  const now = Date.now();
  if (meta.statsEnabled) {
    recordArrival(key, meta, now);
  }

  if (mode === "observe") {
    const next = (_active.get(key) || 0) + 1;
    _active.set(key, next);
    if (next > _stats.maxConcurrent) _stats.maxConcurrent = next;
    if (next > safeLimit) _stats.observeExceeded++;
    if (meta.statsEnabled) {
      const state = getCapacityState(key, meta.appType, meta.deviceId);
      ensureCapacityDay(state, now);
      if (next > state.maxConcurrent) state.maxConcurrent = next;
      if (next > safeLimit) state.observeExceeded++;
    }
    _stats.acquired++;
    return Promise.resolve(
      grantLease(key, 0, "observe", { ...meta, startedAt: now })
    );
  }

  const current = _active.get(key) || 0;
  if (current < safeLimit) {
    _active.set(key, current + 1);
    _stats.acquired++;
    if (current + 1 > _stats.maxConcurrent) {
      _stats.maxConcurrent = current + 1;
    }
    if (meta.statsEnabled) {
      const state = getCapacityState(key, meta.appType, meta.deviceId);
      ensureCapacityDay(state, now);
      if (current + 1 > state.maxConcurrent) {
        state.maxConcurrent = current + 1;
      }
    }
    return Promise.resolve(
      grantLease(key, 0, "on", { ...meta, startedAt: now })
    );
  }

  // 无空闲名额：入等待队列（保持等待者自己的 limit 与优先级）
  return new Promise(resolve => {
    const rawPriority = Number(priority);
    const waiter = {
      priority:
        priority === -Infinity || Number.isFinite(rawPriority)
          ? rawPriority
          : Number.MAX_SAFE_INTEGER,
      seq: ++_seq,
      limit: safeLimit,
      enqueuedAt: now,
      kind: meta.kind,
      appType: meta.appType,
      deviceId: meta.deviceId,
      deadlineAt: meta.deadlineAt,
      statsEnabled: meta.statsEnabled,
      resolve
    };
    _stats.waited++;
    const waitList = getWaiters(key);
    waitList.push(waiter);
    if (meta.statsEnabled) {
      const state = getCapacityState(key, meta.appType, meta.deviceId);
      ensureCapacityDay(state, now);
      if (waitList.length > state.waitingPeak) {
        state.waitingPeak = waitList.length;
      }
    }
  });
}

/**
 * 获取诊断统计（供日志/单测）
 */
export function getOfferAppGateStats() {
  return {
    ..._stats,
    active: Object.fromEntries(_active),
    waiting: Object.fromEntries(
      [..._waiters.entries()].map(([key, list]) => [key, list.length])
    ),
    byApp: getOfferAppGateCapacityStats().apps
  };
}

/**
 * 重置全部状态（供单测/手动恢复使用）
 */
export function resetOfferAppGateState() {
  _active.clear();
  _waiters.clear();
  _capacity.clear();
  _seq = 0;
  _stats.acquired = 0;
  _stats.released = 0;
  _stats.waited = 0;
  _stats.observeExceeded = 0;
  _stats.maxConcurrent = 0;
}
