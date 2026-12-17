import { dualRun } from "../dualPolicy";
// 拉单 owner 模式 / 角色状态（T0-5）
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md §2
//
// 角色由主进程判定（锁 + 心跳），渲染层只缓存结果：
//   owner       本实例是该平台拉单 owner（真实拉单 + publish + 自身 take）
//   subscriber  其它实例是 owner，本实例只从本机分发取单
//   none        无可用 owner 且本实例不可接管 → 停止拉单并告警
//   off         模式关闭，适配器不包装（现状直连）

import { getPullOwnerMode, getOwnerPrefs } from "./pullOwnerConfig";

// 角色缓存有效期：到期后重新向主进程确认（owner 崩溃/接管靠它感知）
const ROLE_TTL_MS = 15 * 1000;

const epochs = new Map();
const state = new Map();
const inflight = new Map();
const releasing = new Map();
const activePlats = new Set();

const ipcInvoke = (channel, params) => {
  const invoke = window.ipcRenderer?.invoke;
  if (!invoke) return Promise.reject(new Error("ipcRenderer 不可用"));
  return invoke(channel, params);
};

/**
 * 登记需要拉单的平台（队列/拉单器 start 时调用）
 * @param {string} plat 平台名
 */
export const registerPullOwnerPlatform = plat => {
  if (plat) activePlats.add(String(plat));
};

/**
 * 读取缓存的角色状态（同步）
 * @param {string} plat 平台名
 */
export const getPullOwnerState = plat =>
  state.get(String(plat)) || { mode: "off", role: "off", resolvedAt: 0 };

/**
 * 立即向主进程重新确认角色
 * @param {string} plat 平台名
 */
export const refreshPullOwnerRole = async plat => {
  const key = String(plat);
  const epoch = epochs.get(key);
  const mode = getPullOwnerMode(key);
  if (mode === "off") {
    const next = { mode, role: "off", resolvedAt: Date.now() };
    state.set(key, next);
    return next;
  }
  const { owner, backup } = getOwnerPrefs(key);
  let res = null;
  try {
    res = await ipcInvoke("pull-owner:resolve", {
      plat: key,
      mode,
      dualRun,
      ownerPref: owner,
      backupPref: backup
    });
  } catch (error) {
    res = { role: "none", reason: String(error?.message || error) };
  }
  if (epochs.get(key) !== epoch) return { mode, role: "none", reason: "released" };
  const next = {
    mode,
    role: res?.role || "none",
    ownerInstanceId: res?.ownerInstanceId || "",
    port: res?.port || 0,
    reason: res?.reason || "",
    resolvedAt: Date.now()
  };
  state.set(key, next);
  if (next.role === "none") {
    console.warn(
      `[拉单owner] ${key} 无可用 owner（${next.reason || "unknown"}），停止拉单并告警`
    );
  }
  return next;
};

/**
 * 取角色（带 TTL 缓存与并发合并）
 * @param {string} plat 平台名
 * @param {boolean} [force=false] 强制刷新（owner 不可用时用于触发接管判定）
 */
export const ensurePullOwnerRole = async (plat, force = false) => {
  const key = String(plat);
  const epoch = epochs.get(key);
  const pendingRelease = releasing.get(key);
  if (pendingRelease) {
    await pendingRelease.catch(() => {});
    if (epochs.get(key) !== epoch) return getPullOwnerState(key);
  }
  const cur = state.get(key);
  if (!force && cur && Date.now() - cur.resolvedAt < ROLE_TTL_MS) return cur;
  const running = inflight.get(key);
  if (running) return running;
  const promise = refreshPullOwnerRole(key).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
};

/**
 * 主动释放本实例持有的指定平台 owner 锁并清空本地角色缓存（暂停/异常/预检结束时调用）
 * @param {string} plat 平台名
 */
export const releasePullOwnerRole = async plat => {
  const key = String(plat || "");
  if (!key) return { ok: true };
  epochs.set(key, Symbol());
  state.delete(key);
  inflight.delete(key);
  const existing = releasing.get(key);
  if (existing) return existing;
  const promise = ipcInvoke("pull-owner:release", { plat: key })
    .catch(() => ({ ok: false }))
    .finally(() => {
      if (releasing.get(key) === promise) releasing.delete(key);
    });
  releasing.set(key, promise);
  return promise;
};

/** 批量释放多个平台的 owner 锁 */
export const releaseAllPullOwnerRoles = (plats = []) =>
  Promise.all(
    [...new Set((plats || []).filter(Boolean))].map(plat =>
      releasePullOwnerRole(plat)
    )
  );

/** 已登记的平台列表（诊断用） */
export const getRegisteredPullOwnerPlatforms = () => [...activePlats];
