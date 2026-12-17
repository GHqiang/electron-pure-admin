// T1-5：清缓存指令公共纯函数与页面交互编排（不依赖 Vue/Pinia/网络）
// 关联设计：doc/plans/2026-12-17-T1-5-出票记录页一键清缓存.md

export const CLEAR_MEMBER_PRICE_CACHE_COMMAND = "clear_member_price_cache";
export const APP_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const CLEAR_CACHE_REMARK_MAX_LEN = 255;

export function normalizeClearCacheAppName(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

export function isValidClearCacheAppName(raw) {
  const value = normalizeClearCacheAppName(raw);
  return !!value && APP_NAME_RE.test(value);
}

// 与服务端 T0-2 保持一致：仅管理员(rule=1)与内部角色(rule=2)可下发/撤销指令
export function canOperateClearCache(rule) {
  return [1, 2].includes(Number(rule));
}

export function buildClearCacheRemark({
  orderNumber,
  platOrderSn,
  remark
} = {}) {
  const custom = typeof remark === "string" ? remark.trim() : "";
  if (custom) return custom.slice(0, CLEAR_CACHE_REMARK_MAX_LEN);
  const orderNo = String(platOrderSn || orderNumber || "").trim();
  if (!orderNo) return "";
  return `出票记录页触发（订单 ${orderNo}）`.slice(
    0,
    CLEAR_CACHE_REMARK_MAX_LEN
  );
}

export function formatClearCacheAppDisplay(appName, appLabel) {
  const code = normalizeClearCacheAppName(appName);
  const label = typeof appLabel === "string" ? appLabel.trim() : "";
  if (label && code && label !== code) return `${label}（${code}）`;
  return label || code || "未选择";
}

export function buildClearCacheConfirmMessage(appName, appLabel) {
  const display = formatClearCacheAppDisplay(appName, appLabel);
  return `将通过服务端指令广播到所有新客户端实例/两台机器，仅清除「${display}」的会员价 L0+L1 全部缓存（不影响其他影院、gate 状态、登录、规则或台账）。确认下发清缓存指令？`;
}

/**
 * 安全注册清缓存指令处理器：任何注册异常仅记告警，绝不阻断 runConfig.start() 或正常业务。
 */
export function registerClearMemberPriceCacheCommand(
  registerFn,
  handlerFn,
  logger = console
) {
  try {
    if (typeof registerFn !== "function" || typeof handlerFn !== "function") {
      throw new Error("缺少有效的注册函数或指令处理器");
    }
    registerFn(CLEAR_MEMBER_PRICE_CACHE_COMMAND, handlerFn);
    return { ok: true };
  } catch (error) {
    try {
      logger?.warn?.("[运行配置] 注册清缓存指令处理器失败", error);
    } catch {
      // 日志异常不外溢
    }
    return {
      ok: false,
      message: String(error?.message || error).slice(0, 200)
    };
  }
}

/**
 * 汇总清缓存指令回执状态（T0-10 / T1-5）：
 * status=1 仅代表 10 分钟活跃实例均已回执，不代表全部成功；
 * failed / skipped 必须显式可见，不得把 status=1 误报为全部 ok。
 */
export function summarizeClearCacheCommand(command = {}) {
  const status = Number(command?.status);
  const ackList = Array.isArray(command?.ackList) ? command.ackList : [];
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  for (const ack of ackList) {
    const res = String(ack?.result || "").trim();
    if (res === "ok") ok++;
    else if (res === "failed") failed++;
    else if (res === "skipped") skipped++;
  }
  const total = ackList.length;
  const hasIssue = failed > 0 || skipped > 0;
  const allOk = status === 1 && total > 0 && !hasIssue;

  let statusText = String(command?.status ?? "");
  let tagType = "info";
  if (status === 0) {
    statusText = "待执行";
    tagType = hasIssue ? "danger" : "warning";
  } else if (status === 1) {
    statusText = "活跃实例已回执";
    if (failed > 0) tagType = "danger";
    else if (skipped > 0 || total === 0) tagType = "warning";
    else tagType = "success";
  } else if (status === 2) {
    statusText = "已撤销";
    tagType = "info";
  }

  return {
    status,
    statusText,
    tagType,
    total,
    ok,
    failed,
    skipped,
    hasIssue,
    allOk
  };
}

export function getAckResultTagType(result) {
  if (result === "ok") return "success";
  if (result === "failed") return "danger";
  if (result === "skipped") return "warning";
  return "info";
}

/**
 * 出票记录页一键清缓存执行编排：
 * 权限校验 → app_name 校验 → 二次确认 → 调用 clearMemberPriceCacheByCommand。
 */
export async function executeClearCacheAction({
  appName,
  appLabel = "",
  remark = "",
  rule,
  confirm,
  sendCommand
} = {}) {
  if (!canOperateClearCache(rule)) {
    return {
      ok: false,
      reason: "no_permission",
      message: "无权限下发清缓存指令（仅管理员与内部角色可操作）"
    };
  }
  const target = normalizeClearCacheAppName(appName);
  if (!target) {
    return {
      ok: false,
      reason: "missing_app_name",
      message: "请先选择目标院线 app_name"
    };
  }
  if (!APP_NAME_RE.test(target)) {
    return {
      ok: false,
      reason: "invalid_app_name",
      message: "目标 app_name 格式不合法"
    };
  }
  const confirmMessage = buildClearCacheConfirmMessage(target, appLabel);
  if (typeof confirm !== "function") {
    return {
      ok: false,
      reason: "missing_confirm",
      message: "缺少二次确认处理函数"
    };
  }
  try {
    const confirmed = await confirm(confirmMessage, {
      appName: target,
      appLabel
    });
    if (confirmed === false) {
      return { ok: false, reason: "cancelled" };
    }
  } catch (error) {
    return { ok: false, reason: "cancelled" };
  }

  const trimmedRemark =
    typeof remark === "string"
      ? remark.trim().slice(0, CLEAR_CACHE_REMARK_MAX_LEN)
      : "";
  try {
    const res = await sendCommand({
      app_name: target,
      remark: trimmedRemark
    });
    return {
      ok: true,
      appName: target,
      remark: trimmedRemark,
      commandId: res?.data?.id ?? null,
      response: res
    };
  } catch (error) {
    return {
      ok: false,
      reason: "request_failed",
      error,
      message: String(error?.msg || error?.message || error || "下发失败")
    };
  }
}
