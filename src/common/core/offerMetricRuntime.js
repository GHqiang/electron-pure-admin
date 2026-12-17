// T0-9 / T1-7：报价埋点运行时上下文（device_id / config_version / observe.metricsEnabled）
// 与前置失败/门控拒绝埋点上报辅助（复用既有 offer_metric_quote 白名单，不新增 DDL）。
// 动态加载避免旧单测对 utils/pinia 的部分 mock 在模块加载期失败；异常兜底空值，不影响报价。

function metricNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, num) : null;
}

export async function getOfferMetricRuntimeMeta({
  appName = "",
  appType = ""
} = {}) {
  let deviceId = "";
  let configVersion = null;
  let metricsEnabled = true;
  try {
    const { getDeviceId } = await import("@/utils/utils");
    if (typeof getDeviceId === "function") {
      deviceId = getDeviceId() || "";
    }
  } catch (error) {
    deviceId = "";
  }
  try {
    const { runConfig } = await import("@/store/runConfig");
    const store = runConfig();
    const version = Number(store?.version);
    if (Number.isFinite(version)) configVersion = version;
    if (typeof store?.getBool === "function") {
      metricsEnabled =
        store.getBool("observe.metricsEnabled", {
          appName,
          appType,
          deviceId,
          fallback: true
        }) !== false;
    }
  } catch (error) {
    configVersion = null;
    metricsEnabled = true;
  }
  return { deviceId, configVersion, metricsEnabled };
}

/**
 * T1-7：补报未进入 BaseOfferPrice._flushMemberPriceQuoteMetric 的报价失败/门控拒绝埋点
 * 严格使用 offer_metric_quote 既有白名单列；observe/off 绝不伪造 gate_wait_ms。
 */
export function enqueueGateQuoteFailureMetric({
  appType = "",
  appName = "",
  platName = "",
  order = {},
  gateMode = "",
  gateWaitMs = null,
  gateStartedAt = null,
  gateHoldMs = null,
  queueWaitMs = null,
  totalDurationMs = 0,
  errType = null,
  errMsg = "",
  failureStage = ""
} = {}) {
  try {
    const normalizedMode = String(gateMode || "").trim();
    const safeGateWaitMs =
      normalizedMode === "on" ? metricNumber(gateWaitMs) : null;
    let safeGateHoldMs = null;
    if (normalizedMode === "on" || normalizedMode === "observe") {
      if (gateHoldMs !== undefined && gateHoldMs !== null) {
        safeGateHoldMs = metricNumber(gateHoldMs);
      } else {
        const started = metricNumber(gateStartedAt);
        if (started !== null) {
          safeGateHoldMs = Math.max(0, Date.now() - started);
        }
      }
    }
    const ticketNumRaw = order?.ticket_num;
    const ticketNum =
      ticketNumRaw !== undefined &&
      ticketNumRaw !== null &&
      ticketNumRaw !== "" &&
      Number.isFinite(Number(ticketNumRaw))
        ? Number(ticketNumRaw)
        : null;
    const record = {
      app_type: String(appType || ""),
      app_name: String(appName || order?.app_name || order?.appName || ""),
      plat_name: String(platName || order?.plat_name || ""),
      order_number: String(order?.order_number || ""),
      member_price_rule: "",
      gate_mode: normalizedMode,
      cache_bypass_reason: "",
      l0a_hit: null,
      l1_hit: null,
      skip_steps: [],
      skip_step_count: 0,
      api_calls: {},
      api_call_count: 0,
      total_duration_ms: metricNumber(totalDurationMs) ?? 0,
      queue_wait_ms: metricNumber(queueWaitMs),
      gate_wait_ms: safeGateWaitMs,
      gate_hold_ms: safeGateHoldMs,
      resolve_ms: null,
      card_list_ms: 0,
      layout_ms: 0,
      lock_ms: 0,
      price_calc_ms: null,
      submit_ms: null,
      success: 0,
      err_type: errType ?? null,
      err_msg: String(errMsg || ""),
      failure_stage: String(failureStage || "").slice(0, 32),
      key_hash: null,
      offer_type: "",
      offer_rule_id: null,
      ticket_num: ticketNum,
      price_policy: "",
      device_id: "",
      config_version: null,
      cache_miss_reason: "",
      l0_shadow_same: null,
      l0_shadow_diff: null,
      shadow_checked: null,
      shadow_same: null,
      session_present: null,
      card_param_mode: "",
      session_hash: null,
      card_param_hash: null
    };
    Promise.all([
      import("./memberPriceService")
        .then(mod =>
          typeof mod.getMemberPriceCacheConfig === "function"
            ? mod.getMemberPriceCacheConfig()
            : null
        )
        .catch(() => null),
      getOfferMetricRuntimeMeta({
        appName: record.app_name,
        appType: record.app_type
      }).catch(() => ({
        deviceId: "",
        configVersion: null,
        metricsEnabled: true
      })),
      import("./memberPriceMetrics")
        .then(mod => mod.enqueueMemberPriceQuoteMetric)
        .catch(() => null)
    ])
      .then(([config, runtime, enqueue]) => {
        if (runtime?.metricsEnabled === false) return;
        if (typeof enqueue !== "function") return;
        enqueue({
          ...record,
          cache_mode: config?.mode || "off",
          cache_enabled:
            config?.mode === "on" || config?.mode === "shadow" ? 1 : null,
          device_id: runtime?.deviceId || "",
          config_version: runtime?.configVersion ?? null
        });
      })
      .catch(() => {});
  } catch (error) {
    // 埋点失败绝不影响报价主流程
  }
}
