import { dualRun } from "@/common/core/dualPolicy";
// 拉单 owner 配置读取（T0-5）
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md §5
//
// 约定：
// 1. 全部走运行配置中心（runConfig），默认 pullOwnerMode=off（行为与改造前完全一致）；
// 2. 平台维度 key 优先于设备维度 key；未配置一律回退默认，不抛错、不阻断拉单。

import { runConfig } from "@/store/runConfig";
import { getDeviceId } from "@/utils/utils";

// 需要纳入 owner 分发的"平台列表拉取"方法（唯一接缝，不改各平台子类）
export const PULL_LIST_METHODS = [
  "fetchOrderList", // 待报价列表
  "fetchTicketOrderList", // 待出票列表
  "fetchStayConfirmList" // 影划算待确认列表
];

const deviceCtx = () => ({ deviceId: getDeviceId() });

/**
 * 读取平台拉单 owner 模式
 * @param {string} plat 平台名
 * @returns {"off"|"observe"|"on"} 未配置返回 "off"
 */
export const getPullOwnerMode = plat => {
  try {
    const store = runConfig();
    const ctx = deviceCtx();
    const platMode = store.getString(`platform.${plat}.pullOwnerMode`, ctx);
    if (platMode) return platMode;
    const deviceMode = store.getString("pullOwnerMode", ctx);
    return deviceMode || "off";
  } catch (error) {
    // 配置 store 异常（如 pinia 未就绪）一律按 off 处理，绝不影响拉单
    console.warn("[拉单owner] 读取模式失败，按 off 处理", error);
    return "off";
  }
};

/**
 * 读取 owner / 备用 owner 偏好
 * @param {string} plat 平台名
 * @returns {{owner: string, backup: string}} owner 默认 "auto"，backup 默认空
 */
export const getOwnerPrefs = plat => {
  try {
    const store = runConfig();
    const ctx = deviceCtx();
    return {
      owner: store.getString(`platform.${plat}.pullOwner`, ctx) || "auto",
      backup: store.getString(`platform.${plat}.backupPullOwner`, ctx) || ""
    };
  } catch (error) {
    console.warn("[拉单owner] 读取 owner 配置失败", error);
    return { owner: "auto", backup: "" };
  }
};

/**
 * 本机该平台允许处理的 app_type 集合
 * 优先级：platform.<plat>.allowedAppTypes（非 ["*"]）→ 设备 activeAppTypes → null（未配置=不过滤）
 * @param {string} plat 平台名
 * @returns {string[]|null}
 */
export const getAllowedAppTypes = plat => {
  try {
    const store = runConfig();
    const ctx = deviceCtx();
    const platAllowed = store.getJson(`platform.${plat}.allowedAppTypes`, {
      ...ctx,
      fallback: null
    });
    if (
      Array.isArray(platAllowed) &&
      platAllowed.length &&
      !platAllowed.includes("*")
    ) {
      if (dualRun) return platAllowed.filter(t => store.getJson("activeAppTypes",ctx)?.includes(t));
      return platAllowed;
    }
    const active = store.getJson("activeAppTypes", {
      ...ctx,
      fallback: null
    });
    if (Array.isArray(active) && active.length) return active;
    return null;
  } catch (error) {
    console.warn("[拉单owner] 读取允许系列失败，按不过滤处理", error);
    return null;
  }
};
