// 运行配置 store（T0-4：客户端配置加载与热更新）
// 关联设计：doc/plans/2026-12-16-T0-2-运行配置中心服务端详细设计.md §4.1
//
// 约定：
// 1. 读取优先级：实例覆盖 > app_name 覆盖 > app_type 覆盖 > 设备覆盖 > 全局默认(run_config) > 字典(sys_dict) > 代码默认；
//    字典保留为全局默认，本期不改任何字典值。
// 2. 启动先读本地快照（服务端不可用时兜底），再增量拉取；每次变更带版本号并回执。
// 3. 拉取/回执全部静默失败：配置服务异常不得弹窗打断正在跑的报价/出票。
// 4. 指令（一键清缓存等）由服务端下发，本 store 只负责分发与回执；处理器由业务方注册（见 registerRunCommandHandler）。

import { defineStore } from "pinia";
import svApi from "@/api/sv-api";
import { dictTable } from "@/store/dictTable";
import {
  getDeviceId,
  getCurrentTime,
  getInstanceId,
  getInstanceAppType,
  logUpload
} from "@/utils/utils";

const SNAPSHOT_KEY = typeof __DUAL_RUN__ !== "undefined" && __DUAL_RUN__
  ? "dualRunConfigSnapshotV2" : "runConfigSnapshot";
const POLL_INTERVAL_MS = 60 * 1000;
// 单次拉取最多 500 行，被截断时继续拉，最多连续拉 MAX_PULL_ROUNDS 次
const MAX_PULL_ROUNDS = 5;
// 维度优先级：实例 > app_name > app_type > 设备 > 全局
const SCOPE_PRIORITY = ["instance", "app_name", "app_type", "device", "global"];

const commandHandlers = new Map();
let pollTimer = null;
const CONFLICT_REPORT_INTERVAL_MS = 10 * 60 * 1000;
let lastConflictReportAt = 0;
let lastConflictReportSignature = "";

const rowKey = item => `${item.scopeType}|${item.scopeKey}|${item.configKey}`;

/**
 * 注册指令处理器（T1-5 一键清缓存等接入点）
 * @param {string} commandType 指令类型，如 clear_member_price_cache
 * @param {Function} handler async (payload, command) => { result?, clearedCount?, message? }
 */
export const registerRunCommandHandler = (commandType, handler) => {
  commandHandlers.set(commandType, handler);
};

export const runConfig = defineStore("runConfig", {
  state: () => ({
    // 已下发的配置行（含 status != 1 的"移除"行不入库）
    items: [],
    // 本地已应用版本（= 最近一次拉取返回的 nextVersion）
    version: 0,
    serverVersion: 0,
    lastPullAt: 0,
    lastApplyResult: "",
    lastApplyMessage: "",
    // 服务端拒绝下发的行（非法值）
    rejected: [],
    // 同 app_type 的其它活跃实例（仅告警）
    conflicts: [],
    started: false,
    pulling: false
  }),
  getters: {
    // 生效行（status=1）
    effectiveRows: state => state.items.filter(item => item.status === 1)
  },
  actions: {
    // 读本地快照：服务端不可用或首屏未拉取完成时的兜底
    loadSnapshot() {
      try {
        const raw = window.localStorage.getItem(SNAPSHOT_KEY);
        if (!raw) return;
        const snapshot = JSON.parse(raw);
        if (Array.isArray(snapshot?.items)) this.items = snapshot.items;
        const version = Number(snapshot?.version);
        if (Number.isFinite(version) && version > 0) this.version = version;
      } catch (error) {
        console.warn("[运行配置] 读取本地快照失败", error);
      }
    },
    saveSnapshot() {
      try {
        window.localStorage.setItem(
          SNAPSHOT_KEY,
          JSON.stringify({
            version: this.version,
            items: this.items,
            savedAt: Date.now()
          })
        );
      } catch (error) {
        console.warn("[运行配置] 写入本地快照失败", error);
      }
    },
    // 启动轮询（登录成功后调用；未登录不启动，避免 401 触发登录失效弹窗）
    start() {
      if (this.started) return;
      if (!window.localStorage.getItem("selfToken")) return;
      this.started = true;
      this.loadSnapshot();
      this.pull();
      pollTimer = setInterval(() => {
        this.pull();
      }, POLL_INTERVAL_MS);
    },
    stop() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      this.started = false;
    },
    // 增量拉取 + 应用 + 回执 + 执行指令
    async pull() {
      if (this.pulling) return;
      this.pulling = true;
      try {
        for (let round = 0; round < MAX_PULL_ROUNDS; round++) {
          const res = await svApi.pullRunConfig({
            deviceId: getDeviceId(),
            instanceId: getInstanceId(),
            appType: getInstanceAppType(),
            sinceVersion: this.version
          });
          const data = res?.data || {};
          this.serverVersion = Number(data.serverVersion || 0);
          this.rejected = data.rejected || [];
          this.conflicts = data.conflicts || [];
          if (this.rejected.length) {
            // 整页不生效，也不越过非法行。修正后仍从最后一次成功的游标拉取。
            this.lastApplyResult = "rejected";
            this.lastApplyMessage = ("拒绝下发：" + this.rejected.map(item => item.configKey).join(",")).slice(0, 200);
            await this.ack(this.version, this.lastApplyResult, this.lastApplyMessage);
            break;
          }
          this.applyItems(data.items || []);
          // 必须用 nextVersion（本次实际读到的最大版本），不能用 serverVersion
          this.version = Number(data.nextVersion || this.version);
          this.lastPullAt = Date.now();
          if (this.conflicts.length) {
            console.warn("[运行配置] 实例归属冲突（仅告警，不阻断）", this.conflicts);
            this.reportConflicts(this.conflicts, {
              deviceId: getDeviceId(),
              instanceId: getInstanceId(),
              appType: getInstanceAppType()
            });
          }
          this.saveSnapshot();

          this.lastApplyResult = "ok";
          this.lastApplyMessage = "";
          await this.ack(this.version, "ok", "");
          await this.runCommands(data.commands || []);
          if (!data.truncated) break;
        }
      } catch (error) {
        // 静默失败：继续使用本地快照，不影响报价/出票
        console.warn(
          "[运行配置] 拉取失败，继续使用本地快照",
          error?.msg || error?.message || error
        );
        if (error?.errCode === 401) this.stop();
      } finally {
        this.pulling = false;
      }
    },
    // T0-8：归属冲突只告警不阻断；按冲突签名节流 10 分钟写远端日志留痕
    reportConflicts(conflicts = [], ctx = {}) {
      try {
        const list = Array.isArray(conflicts) ? conflicts : [];
        if (!list.length) return;
        const signature = list
          .map(
            item =>
              `${item?.deviceId || item?.device_id || ""}/${
                item?.instanceId || item?.instance_id || ""
              }@${item?.appType || item?.app_type || ""}`
          )
          .sort()
          .join("|");
        const now = Date.now();
        if (
          signature === lastConflictReportSignature &&
          now - lastConflictReportAt < CONFLICT_REPORT_INTERVAL_MS
        ) {
          return;
        }
        lastConflictReportSignature = signature;
        lastConflictReportAt = now;
        const task = logUpload(
          { plat_name: "", type: 1 },
          [
            {
              opera_time: getCurrentTime(),
              des: "实例归属冲突告警（仅告警，不阻断）",
              level: "warn",
              info: { ...ctx, conflicts: list }
            }
          ]
        );
        if (task && typeof task.catch === "function") task.catch(() => {});
      } catch (error) {
        // 留痕失败不得影响配置拉取/应用/回执与业务
        console.warn("[运行配置] 冲突告警留痕失败（不影响主流程）", error);
      }
    },
    // 应用增量：status != 1 视为"移除该 key 的本地覆盖"
    applyItems(items) {
      if (!items.length) return;
      const map = new Map(this.items.map(item => [rowKey(item), item]));
      items.forEach(item => {
        const key = rowKey(item);
        if (Number(item.status) !== 1) {
          map.delete(key);
        } else {
          map.set(key, { ...item, status: 1 });
        }
      });
      this.items = [...map.values()];
    },
    async ack(version, result, message) {
      try {
        await svApi.ackRunConfig({
          deviceId: getDeviceId(),
          instanceId: getInstanceId(),
          appType: getInstanceAppType(),
          version,
          result,
          message
        });
      } catch (error) {
        console.warn("[运行配置] 回执失败", error?.msg || error?.message || error);
      }
    },
    // 执行服务端下发的指令并回执
    async runCommands(commands) {
      if (!commands?.length) return;
      for (const command of commands) {
        let payload = command.payload;
        if (typeof payload === "string") {
          try {
            payload = JSON.parse(payload);
          } catch (error) {
            payload = {};
          }
        }
        const handler = commandHandlers.get(command.command_type);
        let result = "skipped";
        let clearedCount = null;
        let message = "";
        if (!handler) {
          message = "本实例未注册该指令处理器";
        } else {
          try {
            const out = (await handler(payload || {}, command)) || {};
            result = out.result || "ok";
            clearedCount = out.clearedCount ?? null;
            message = out.message || "";
          } catch (error) {
            result = "failed";
            message = String(error?.message || error).slice(0, 200);
          }
        }
        try {
          await svApi.ackRunCommand({
            commandId: command.id,
            deviceId: getDeviceId(),
            instanceId: getInstanceId(),
            appType: getInstanceAppType(),
            result,
            clearedCount,
            message
          });
        } catch (error) {
          console.warn(
            "[运行配置] 指令回执失败",
            error?.msg || error?.message || error
          );
        }
      }
    },
    /**
     * 按维度优先级解析原始值（字符串）
     * @param {string} configKey 配置项 key
     * @param {object} ctx { appName, appType, instanceId, deviceId, fallback }
     * @returns {*} 命中的值；全部未命中返回 ctx.fallback
     */
    resolveRaw(configKey, ctx = {}) {
      const scopes = {
        instance: ctx.instanceId || getInstanceId(),
        app_name: ctx.appName || "",
        app_type: ctx.appType || getInstanceAppType(),
        device: ctx.deviceId || getDeviceId(),
        global: ""
      };
      const rows = this.items.filter(
        item => item.status === 1 && item.configKey === configKey
      );
      for (const scopeType of SCOPE_PRIORITY) {
        const scopeKey = scopes[scopeType];
        if (scopeType !== "global" && !scopeKey) continue;
        const hit = rows.find(
          item => item.scopeType === scopeType && item.scopeKey === scopeKey
        );
        if (hit) return hit.configValue;
      }
      // 字典作为全局默认（直接读列表，避免 dictInfo getter 每次打印日志）
      const dictRow = dictTable().dictTableList.find(
        item => item.status === 1 && item.dict_type === configKey
      );
      if (dictRow && dictRow.dict_value !== undefined) return dictRow.dict_value;
      return ctx.fallback;
    },
    getString(configKey, ctx = {}) {
      const value = this.resolveRaw(configKey, ctx);
      return value === undefined || value === null ? "" : String(value);
    },
    getBool(configKey, ctx = {}) {
      const value = this.resolveRaw(configKey, ctx);
      if (typeof value === "boolean") return value;
      return ["true", "1", "on", "yes"].includes(
        String(value ?? "")
          .trim()
          .toLowerCase()
      );
    },
    getInt(configKey, ctx = {}) {
      const value = this.resolveRaw(configKey, ctx);
      const num = Number(value);
      if (Number.isFinite(num)) return Math.trunc(num);
      return ctx.fallback ?? 0;
    },
    getNumber(configKey, ctx = {}) {
      const value = this.resolveRaw(configKey, ctx);
      const num = Number(value);
      if (Number.isFinite(num)) return num;
      return ctx.fallback ?? 0;
    },
    getJson(configKey, ctx = {}) {
      const value = this.resolveRaw(configKey, ctx);
      if (value === undefined || value === null || value === "") {
        return ctx.fallback ?? null;
      }
      if (typeof value === "object") return value;
      try {
        return JSON.parse(value);
      } catch (error) {
        return ctx.fallback ?? null;
      }
    }
  }
});
