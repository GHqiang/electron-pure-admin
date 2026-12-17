import { audit } from "./dualAudit";
import { runConfig } from "@/store/runConfig";
import { platTokens } from "@/store/platTokens";
import { GET_APP_INFO } from "@/common/constant";
import { getDeviceId, getInstanceAppType, getInstanceId } from "@/utils/utils";
import { assignments, configured, deviceTypes, platforms, requireRun, verifyInstances } from "./dualPolicy";
import svApi from "@/api/sv-api";

let ready, snapshot, flight;
export const identity = () => platTokens().userInfo || {};
const key = () => JSON.stringify([getDeviceId(), getInstanceId(), identity().user_id,
  identity().rule, runConfig().version]);
export function clearReadiness() {
  ready = snapshot = flight = null;
}

function verifyConfig() {
  const store = runConfig();
  const user = identity().user_id;
  const types = deviceTypes(store, getDeviceId(), user);
  requireRun(types.includes(getInstanceAppType()) && identity().rule &&
    store.lastApplyResult === "ok" && store.version === store.serverVersion &&
    !store.conflicts.length && !store.rejected?.length && Date.now() - store.lastPullAt < 120000,
    "配置未同步或实例不匹配");
  for (const plat of platforms) {
    const prefix = "platform." + plat + ".";
    requireRun(store.getString("pullOwnerMode") === "on" &&
      (store.getString(prefix + "pullOwnerMode") || "on") === "on",
      "owner 未启用");
    for (const name of ["quotePullAccounts","ticketPullAccounts","quoteAccounts"]) {
      const expected = name === "quotePullAccounts" ? [9] : [9,10];
      requireRun(JSON.stringify(JSON.parse(configured(store, prefix + name, getDeviceId()))) === JSON.stringify(expected) &&
        JSON.stringify(store.getJson(prefix + name)) === JSON.stringify(expected) &&
        !store.items.some(row => row.configKey === prefix + name && row.scopeType === "global" && row.status === 1),
        "平台账号配置不符");
    }
  }
  return types;
}

export function assertReady(plat, app) {
  requireRun(ready && ready === key() && platforms.includes(plat), "请先完成双机预检或检查平台");
  verifyConfig();
  if (app) {
    requireRun(GET_APP_INFO(app)?.app_type_code === getInstanceAppType(), "非本实例影院");
    const store = runConfig();
    const ctx = { appName: app };
    requireRun(["off","observe"].includes(store.getString("offerAppGateMode",ctx)) &&
      store.getString("memberPriceCacheMode",ctx) === "shadow" &&
      store.getString("offerTimeoutGuardMode",ctx) === "off", "安全模式不符");
  }
}

export function activeRows() {
  requireRun(snapshot && snapshot.key === key() && Date.now() - snapshot.time < 300000,
    "登录快照未就绪");
  return snapshot.rows;
}

export function refreshRows() {
  const current = key();
  if (snapshot?.key === current && Date.now() - snapshot.time < 240000) return;
  if (flight?.key === current) return flight.promise;
  const rule = identity().rule;
  const task = { key: current };
  flight = task;
  task.promise = svApi.queryLoginList({ rule }).then(({data}) => {
    const rows = data?.loginList;
    requireRun(flight === task && current === key() && rule && Array.isArray(rows) &&
      rows.length === Number(data.totalNum) && rows.every(r => String(r.rule) === String(rule)),
      "登录快照范围异常");
    snapshot = { key: current, time: Date.now(), rows: rows.filter(r => r.is_xiaohao != 1 &&
      GET_APP_INFO(r.app_name)?.app_type_code === getInstanceAppType()) };
  }).catch(() => {
    if (flight === task) snapshot = null;
    throw new Error("loginPlatformMap 登录快照刷新失败");
  }).finally(() => { if (flight === task) flight = null; });
  return task.promise;
}

export async function verifyLiveInstances() {
  const { data } = await svApi.queryRunConfigInstances({});
  verifyInstances(data, getDeviceId(), identity().user_id, runConfig().version);
  return data;
}

export async function preflight() {
  clearReadiness();
  const before = key();
  const types = verifyConfig();
  const config = runConfig();
  const mandatory = {
    offerAppGateTicketEnabled:"true", memberPriceCacheL0TtlMs:"90000",
    memberPriceCacheL1TtlMs:"90000", memberPriceCacheTicketNumInKey:"true",
    "observe.metricsEnabled":"true", "observe.ticketVerifyEnabled":"true",
    "observe.gateStatsEnabled":"true", "observe.shadowSampleRate":"1"
  };
  for (const [name,value] of Object.entries(mandatory))
    requireRun(config.getString(name) === value, "安全配置不符 " + name);
  const data = await verifyLiveInstances();
  for (const row of data.instanceList.filter(r => r.active && r.app_type)) {
    for (const [user, expected] of Object.entries(assignments)) {
      if (!expected.includes(row.app_type)) continue;
      deviceTypes(config, row.device_id, user);
      for (const plat of platforms) {
        for (const field of ["quotePullAccounts", "ticketPullAccounts", "quoteAccounts"]) {
          const value = configured(config, "platform." + plat + "." + field, row.device_id);
          requireRun(JSON.stringify(JSON.parse(value)) === (field === "quotePullAccounts" ? "[9]" : "[9,10]"),
            "远端设备平台账号配置不符");
        }
      }
    }
  }
  const { ensurePullOwnerRole } = await import("./pullOwner/pullOwnerState");
  const { acceptsType } = await import("./pullOwner/adapterWrapper");
  const { ensurePlatformAccounts } = await import("./platformAccounts/accountService");
  const result = [];
  for (const plat of platforms) {
    const bundles = await ensurePlatformAccounts(plat, ["9","10"], true, true);
    requireRun(bundles.length === 2 && bundles.every((b,i) => String(b.platformAccount) === ["9","10"][i] && b.token &&
      (plat !== "mayi" || (b.subToken && b.userUUID))), "平台账号凭据不完整");
    const state = await ensurePullOwnerRole(plat, true);
    const status = await window.ipcRenderer.invoke("pull-owner:status");
    requireRun(status.ok && status.instanceId === getInstanceId() &&
      status.owned.includes(plat) === (state.role === "owner"), "owner 状态不符");
    requireRun(state.mode === "on" && state.port > 0 &&
      (state.role === "owner" || (state.role === "subscriber" &&
        types.some(t => state.ownerInstanceId === getDeviceId() + "-" + t && t !== getInstanceAppType()))),
      "owner 角色验证失败");
    for (const type of [...Object.values(assignments).flat(), ""]) {
      requireRun(acceptsType(plat,type) === types.includes(type), "owner 分发范围不符");
    }
    audit({plat_name:plat}, "owner", {result:state.role});
    result.push(plat + "=" + state.role);
  }
  await refreshRows();
  requireRun(before === key() && activeRows().length, "预检期间配置变更或无登录");
  for (const app of new Set(activeRows().map(r => r.app_name))) {
    configured(config, "loginPlatformMap", null, app);
    const ctx = { appName: app };
    requireRun(["off","observe"].includes(config.getString("offerAppGateMode", ctx)) &&
      config.getString("memberPriceCacheMode", ctx) === "shadow" &&
      config.getString("offerTimeoutGuardMode", ctx) === "off", "安全模式不符");
  }
  ready = before;
  return result.join(" / ");
}
