// T1-6：报价超时守卫配置消费、监控指标与回滚判据（§9.12）
// 关联设计：doc/plans/2026-12-17-T1-6-超时守卫配置消费与监控.md
//
// 约束：
// 1. 不修改任何字典值，不硬编码全局 on；默认保持 off，全部由 runConfig 覆盖字典控制。
// 2. 配置读取优先级：runConfig（instance > app_name > app_type > device > global）> sys_dict > 代码默认。
// 3. 监控与回滚评估纯内存、零新增 DDL/路由，异常绝不阻断报价主流程。

import { runConfig } from "@/store/runConfig";

const ALL_SCOPES = ["instance", "app_name", "app_type", "device", "global"];
const SCOPED_ONLY = ["instance", "app_name", "app_type", "device"];
const GLOBAL_ONLY = ["global"];

export const DEFAULT_OFFER_HANDLE_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_SUBMIT_RESERVE_MS = 2000;
export const MAX_SUBMIT_RESERVE_MS = 60 * 1000;

export const TIMEOUT_GUARD_ROLLBACK_THRESHOLDS = Object.freeze({
  globalSuccessRateDropMax: 0.01,
  appSuccessRateDropMax: 0.02,
  timeoutRateRiseMax: 0.005,
  globalInterceptRateMax: 0.05,
  appInterceptRateMax: 0.1,
  interceptSustainMs: 30 * 60 * 1000,
  submitFailRateRiseMax: 0.01,
  submitMissingAnomalyMax: 0
});

export const TIMEOUT_GUARD_STOP_BLEEDING_STEPS = Object.freeze([
  "1. 将问题 app_name 移出 offerTimeoutGuardApps 名单（或对该 app_name 发布 offerTimeoutGuardMode=off）",
  "2. 全局发布 offerTimeoutGuardMode=off",
  "3. 通过运行配置中心一键回滚到上一版"
]);

function safeRunConfigStore(explicitStore) {
  if (explicitStore !== undefined) return explicitStore;
  try {
    return runConfig();
  } catch {
    return null;
  }
}

function getScopeValues(ctx = {}) {
  const winInfo =
    typeof window !== "undefined" && window?.instanceInfo
      ? window.instanceInfo
      : {};
  return {
    instance: String(ctx.instanceId || winInfo.instanceId || "").trim(),
    app_name: String(ctx.appName || "").trim(),
    app_type: String(ctx.appType || winInfo.appType || "").trim(),
    device: String(ctx.deviceId || winInfo.deviceId || "").trim(),
    global: ""
  };
}

function readFromRunConfig(store, configKey, ctx = {}, scopes = ALL_SCOPES) {
  if (!store) return { found: false, value: undefined, scopeType: "" };
  try {
    if (Array.isArray(store.items)) {
      const scopeValues = getScopeValues(ctx);
      const rows = store.items.filter(
        item => item && Number(item.status) === 1 && item.configKey === configKey
      );
      for (const scopeType of scopes) {
        const scopeKey = scopeValues[scopeType];
        if (scopeType !== "global" && !scopeKey) continue;
        const hit = rows.find(
          item => item.scopeType === scopeType && item.scopeKey === scopeKey
        );
        if (hit && hit.configValue !== undefined && hit.configValue !== null) {
          return { found: true, value: hit.configValue, scopeType };
        }
      }
      return { found: false, value: undefined, scopeType: "" };
    }
    if (scopes === ALL_SCOPES && typeof store.resolveRaw === "function") {
      const val = store.resolveRaw(configKey, {
        ...getScopeValues(ctx),
        appName: ctx.appName || "",
        appType: ctx.appType || "",
        fallback: undefined
      });
      if (val !== undefined && val !== null) {
        return { found: true, value: val, scopeType: "custom" };
      }
    }
  } catch {
    // runConfig 未就绪或异常时静默降级到字典/默认
  }
  return { found: false, value: undefined, scopeType: "" };
}

function readConfigValue(store, dictInfo, configKey, ctx = {}) {
  const rc = readFromRunConfig(store, configKey, ctx, ALL_SCOPES);
  if (rc.found) {
    return { value: rc.value, source: "run_config", scopeType: rc.scopeType };
  }
  if (
    dictInfo &&
    dictInfo[configKey] !== undefined &&
    dictInfo[configKey] !== null
  ) {
    return { value: dictInfo[configKey], source: "dict", scopeType: "dict" };
  }
  return { value: undefined, source: "default", scopeType: "default" };
}

/**
 * 校验 app_name 是否命中 offerTimeoutGuardApps 名单：
 * 留空或 "*" 表示全部生效；配置具体逗号列表时仅命中项生效；
 * 仅含分隔符/空白的显式空名单（如 ","）不匹配任何 app。
 */
export function isAppMatchedByTimeoutGuardApps(appsRaw, appName) {
  const raw = String(appsRaw ?? "").trim();
  if (!raw || raw === "*") return true;
  const list = raw
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  if (!list.length) return false;
  if (list.includes("*")) return true;
  const target = String(appName || "").trim();
  return !!target && list.includes(target);
}

export function clampOfferSubmitReserveMs(rawReserve, timeoutMs) {
  const parsed =
    rawReserve === undefined ||
    rawReserve === null ||
    String(rawReserve).trim() === ""
      ? NaN
      : Number(rawReserve);
  const configured =
    Number.isFinite(parsed) && parsed >= 0
      ? Math.floor(parsed)
      : DEFAULT_SUBMIT_RESERVE_MS;
  const halfTimeout = Math.max(0, Math.floor((Number(timeoutMs) || 0) / 2));
  const upper = Math.min(MAX_SUBMIT_RESERVE_MS, halfTimeout);
  return Math.min(configured, upper);
}

/**
 * 解析报价超时守卫配置（runConfig 覆盖 > sys_dict > 默认 off）。
 */
export function resolveOfferTimeoutGuardConfig({
  appName = "",
  appType = "",
  timeoutMs = DEFAULT_OFFER_HANDLE_TIMEOUT_MS,
  runConfigStore,
  dictInfo = {},
  deviceId = "",
  instanceId = ""
} = {}) {
  const store = safeRunConfigStore(runConfigStore);
  const ctx = { appName, appType, deviceId, instanceId };
  const modeRead = readConfigValue(store, dictInfo, "offerTimeoutGuardMode", ctx);
  const rawMode = String(modeRead.value ?? "off")
    .trim()
    .toLowerCase();
  const mode = rawMode === "on" ? "on" : "off";

  const appsRead = readConfigValue(store, dictInfo, "offerTimeoutGuardApps", ctx);
  const rawApps = String(appsRead.value ?? "").trim();
  const appsMatched =
    mode === "on" && isAppMatchedByTimeoutGuardApps(rawApps, appName);
  const enabled = mode === "on" && appsMatched;

  const reserveRead = readConfigValue(
    store,
    dictInfo,
    "offerSubmitReserveMs",
    ctx
  );
  const configuredReserveMs = clampOfferSubmitReserveMs(
    reserveRead.value,
    timeoutMs
  );

  return {
    mode,
    enabled,
    appsMatched,
    rawApps,
    submitReserveMs: enabled ? configuredReserveMs : 0,
    configuredReserveMs,
    source: modeRead.source,
    scopeType: modeRead.scopeType,
    appsSource: appsRead.source,
    reserveSource: reserveRead.source
  };
}

/**
 * 解析单笔报价超时时间（毫秒）：
 * 平台硬编码 > runConfig 局部覆盖(instance/app_name/app_type/device) >
 * 字典 bigChainSeriesTimeout[sk] > runConfig global > 字典 offerHandleTimeout > 默认 30000。
 */
export function resolveOfferHandleTimeout({
  appName = "",
  appType = "",
  seriesKey = "",
  platformTimeout = null,
  bigChainTimeoutMap = null,
  runConfigStore,
  dictInfo = {},
  defaultTimeout = DEFAULT_OFFER_HANDLE_TIMEOUT_MS,
  deviceId = "",
  instanceId = ""
} = {}) {
  if (platformTimeout != null) {
    const platformMs = Number(platformTimeout);
    if (Number.isFinite(platformMs) && platformMs > 0) {
      return {
        timeoutMs: Math.floor(platformMs),
        source: "platform",
        usedFallback: false
      };
    }
  }

  const store = safeRunConfigStore(runConfigStore);
  const ctx = { appName: appName || seriesKey, appType, deviceId, instanceId };
  const scopedRc = readFromRunConfig(store, "offerHandleTimeout", ctx, SCOPED_ONLY);
  if (scopedRc.found) {
    const ms = Number(scopedRc.value);
    if (Number.isFinite(ms) && ms > 0) {
      return {
        timeoutMs: Math.floor(ms),
        source: `run_config:${scopedRc.scopeType}`,
        usedFallback: false
      };
    }
  }

  if (bigChainTimeoutMap && typeof bigChainTimeoutMap === "object") {
    const key = seriesKey || appName;
    const seriesMs = key ? bigChainTimeoutMap[key] : null;
    if (typeof seriesMs === "number" && Number.isFinite(seriesMs) && seriesMs > 0) {
      return {
        timeoutMs: Math.floor(seriesMs),
        source: "dict:bigChainSeriesTimeout",
        usedFallback: false
      };
    }
  }

  const globalRc = readFromRunConfig(store, "offerHandleTimeout", ctx, GLOBAL_ONLY);
  if (globalRc.found) {
    const ms = Number(globalRc.value);
    if (Number.isFinite(ms) && ms > 0) {
      return {
        timeoutMs: Math.floor(ms),
        source: "run_config:global",
        usedFallback: false
      };
    }
  }

  const dictMs = Number(dictInfo?.offerHandleTimeout);
  if (Number.isFinite(dictMs) && dictMs > 0) {
    return {
      timeoutMs: Math.floor(dictMs),
      source: "dict",
      usedFallback: false
    };
  }

  return {
    timeoutMs: defaultTimeout,
    source: "default",
    usedFallback: true
  };
}

// ---------- 监控指标（全局 + 按 app_name，纯内存有界统计） ----------
const round4 = value => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10000) / 10000;
};

function createBucket(appName = "", appType = "") {
  return {
    appName,
    appType,
    total: 0,
    guardEnabledCount: 0,
    successCount: 0,
    timeoutCount: 0,
    interceptCount: 0,
    interceptByStage: {},
    submitAttemptCount: 0,
    submitFailCount: 0,
    reserveTriggerCount: 0,
    submitMissingAnomalyCount: 0,
    interceptExceededSince: null,
    lastUpdatedAt: 0
  };
}

let _globalStats = createBucket("", "");
const _byAppStats = new Map();

function updateBucket(bucket, outcome, interceptThreshold, now) {
  bucket.lastUpdatedAt = now;
  if (outcome.submitMissingAnomaly) {
    bucket.submitMissingAnomalyCount++;
  }
  if (outcome.anomalyOnly) return;

  bucket.total++;
  if (outcome.guardEnabled) bucket.guardEnabledCount++;
  if (outcome.success) bucket.successCount++;
  if (outcome.timedOut) bucket.timeoutCount++;
  if (outcome.guardIntercepted) {
    bucket.interceptCount++;
    const stage = String(outcome.interceptStage || "unknown");
    bucket.interceptByStage[stage] = (bucket.interceptByStage[stage] || 0) + 1;
  }
  if (outcome.submitAttempted) bucket.submitAttemptCount++;
  if (outcome.submitFailed) bucket.submitFailCount++;
  if (outcome.reserveTriggered) bucket.reserveTriggerCount++;

  const rate = bucket.total > 0 ? bucket.interceptCount / bucket.total : 0;
  if (rate > interceptThreshold) {
    if (bucket.interceptExceededSince === null) {
      bucket.interceptExceededSince = now;
    }
  } else {
    bucket.interceptExceededSince = null;
  }
}

function formatBucket(bucket, now) {
  const total = bucket.total;
  const submitAttempts = bucket.submitAttemptCount;
  const sustainedMs =
    bucket.interceptExceededSince !== null
      ? Math.max(0, now - bucket.interceptExceededSince)
      : 0;
  return {
    appName: bucket.appName,
    appType: bucket.appType,
    total,
    guardEnabledCount: bucket.guardEnabledCount,
    successCount: bucket.successCount,
    successRate: total > 0 ? round4(bucket.successCount / total) : 0,
    timeoutCount: bucket.timeoutCount,
    timeoutRate: total > 0 ? round4(bucket.timeoutCount / total) : 0,
    interceptCount: bucket.interceptCount,
    interceptRate: total > 0 ? round4(bucket.interceptCount / total) : 0,
    interceptByStage: { ...bucket.interceptByStage },
    submitAttemptCount: submitAttempts,
    submitFailCount: bucket.submitFailCount,
    submitFailRate:
      submitAttempts > 0 ? round4(bucket.submitFailCount / submitAttempts) : 0,
    reserveTriggerCount: bucket.reserveTriggerCount,
    submitMissingAnomalyCount: bucket.submitMissingAnomalyCount,
    interceptExceededSince: bucket.interceptExceededSince,
    interceptExceededDurationMs: sustainedMs,
    lastUpdatedAt: bucket.lastUpdatedAt
  };
}

/**
 * 记录单笔报价超时守卫观测结果（静默，永不抛错）。
 */
export function recordOfferTimeoutGuardOutcome(outcome = {}) {
  try {
    const now = Number.isFinite(Number(outcome.now))
      ? Number(outcome.now)
      : Date.now();
    updateBucket(
      _globalStats,
      outcome,
      TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.globalInterceptRateMax,
      now
    );
    const appName = String(outcome.appName || "").trim();
    if (appName) {
      let appBucket = _byAppStats.get(appName);
      if (!appBucket) {
        appBucket = createBucket(appName, String(outcome.appType || ""));
        _byAppStats.set(appName, appBucket);
      } else if (outcome.appType && !appBucket.appType) {
        appBucket.appType = String(outcome.appType);
      }
      updateBucket(
        appBucket,
        outcome,
        TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.appInterceptRateMax,
        now
      );
    }
  } catch {
    // 监控记录失败不得影响报价主流程
  }
}

export function getOfferTimeoutGuardStats(appName = "", now = Date.now()) {
  const target = String(appName || "").trim();
  if (target) {
    const bucket = _byAppStats.get(target);
    return bucket ? formatBucket(bucket, now) : formatBucket(createBucket(target), now);
  }
  const byApp = {};
  for (const [key, bucket] of _byAppStats.entries()) {
    byApp[key] = formatBucket(bucket, now);
  }
  return {
    global: formatBucket(_globalStats, now),
    byApp
  };
}

export function resetOfferTimeoutGuardStats() {
  _globalStats = createBucket("", "");
  _byAppStats.clear();
}

/**
 * 按主文档 §9.12 回滚判据评估全局或单 app_name 指标。
 * 离线可执行判据验证，真实回滚由配置中心热操作完成（止血顺序见 TIMEOUT_GUARD_STOP_BLEEDING_STEPS）。
 */
export function evaluateTimeoutGuardRollback({
  scope = "global",
  appName = "",
  current = null,
  baseline = null,
  now = Date.now(),
  sustainedDurationMs
} = {}) {
  const isApp = scope === "app_name";
  const snapshot =
    current ||
    (isApp
      ? getOfferTimeoutGuardStats(appName, now)
      : getOfferTimeoutGuardStats("", now).global);
  const triggers = [];
  let immediate = false;

  const anomalies = Number(snapshot?.submitMissingAnomalyCount || 0);
  if (anomalies > TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.submitMissingAnomalyMax) {
    immediate = true;
    triggers.push({
      metric: "submitMissingAnomalyCount",
      actual: anomalies,
      baseline: 0,
      delta: anomalies,
      threshold: TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.submitMissingAnomalyMax,
      reason: "出现提交/记录缺失类异常，须立即回滚"
    });
  }

  if (baseline && typeof baseline === "object") {
    const successDropMax = isApp
      ? TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.appSuccessRateDropMax
      : TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.globalSuccessRateDropMax;
    const baseSuccess = Number(baseline.successRate);
    const curSuccess = Number(snapshot?.successRate ?? 0);
    if (Number.isFinite(baseSuccess)) {
      const drop = round4(baseSuccess - curSuccess);
      if (drop > successDropMax) {
        triggers.push({
          metric: "successRate",
          actual: curSuccess,
          baseline: baseSuccess,
          delta: -drop,
          threshold: successDropMax,
          reason: `报价成功率下降 ${(drop * 100).toFixed(2)} 个百分点，超过阈值 ${(successDropMax * 100).toFixed(2)}pp`
        });
      }
    }

    const baseTimeout = Number(baseline.timeoutRate);
    const curTimeout = Number(snapshot?.timeoutRate ?? 0);
    if (Number.isFinite(baseTimeout)) {
      const rise = round4(curTimeout - baseTimeout);
      if (rise > TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.timeoutRateRiseMax) {
        triggers.push({
          metric: "timeoutRate",
          actual: curTimeout,
          baseline: baseTimeout,
          delta: rise,
          threshold: TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.timeoutRateRiseMax,
          reason: `超时率上升 ${(rise * 100).toFixed(2)} 个百分点，超过阈值 0.50pp`
        });
      }
    }

    const baseSubmitFail = Number(baseline.submitFailRate);
    const curSubmitFail = Number(snapshot?.submitFailRate ?? 0);
    if (Number.isFinite(baseSubmitFail)) {
      const rise = round4(curSubmitFail - baseSubmitFail);
      if (rise > TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.submitFailRateRiseMax) {
        triggers.push({
          metric: "submitFailRate",
          actual: curSubmitFail,
          baseline: baseSubmitFail,
          delta: rise,
          threshold: TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.submitFailRateRiseMax,
          reason: `提交失败率上升 ${(rise * 100).toFixed(2)} 个百分点，超过阈值 1.00pp`
        });
      }
    }
  }

  const interceptMax = isApp
    ? TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.appInterceptRateMax
    : TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.globalInterceptRateMax;
  const curIntercept = Number(snapshot?.interceptRate ?? 0);
  const durationMs =
    sustainedDurationMs !== undefined
      ? Number(sustainedDurationMs)
      : Number(snapshot?.interceptExceededDurationMs ?? 0);
  if (
    curIntercept > interceptMax &&
    durationMs >= TIMEOUT_GUARD_ROLLBACK_THRESHOLDS.interceptSustainMs
  ) {
    triggers.push({
      metric: "interceptRate",
      actual: curIntercept,
      baseline: null,
      delta: round4(curIntercept - interceptMax),
      threshold: interceptMax,
      sustainedDurationMs: durationMs,
      reason: `主动拦截率 ${(curIntercept * 100).toFixed(2)}% 超过 ${(interceptMax * 100).toFixed(0)}% 且持续已满 30 分钟`
    });
  }

  return {
    shouldRollback: triggers.length > 0,
    immediate,
    scope: isApp ? "app_name" : "global",
    appName: isApp ? appName || snapshot?.appName || "" : "",
    triggers,
    stopBleedingSteps: TIMEOUT_GUARD_STOP_BLEEDING_STEPS
  };
}
