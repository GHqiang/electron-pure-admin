import { audit } from "../dualAudit";
import { observePull } from "./pullHealth";
import { dualRun, quoteDeadline } from "@/common/core/dualPolicy";
import { assertReady, refreshRows } from "../dualRun";
// 平台适配器"列表拉取"方法包装（T0-5 唯一改造接缝；T0-6 按账号拉单）
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md §3.2 / §3.4
//           doc/plans/2026-12-16-T0-6-平台双账号详细设计.md §2.5
//
// 包装后按【调用时的模式与角色】分支：
//   off       按账号直连（未配置多账号时单账号，行为不变）
//   observe   直连拉单不变；owner 额外按账号 publish 到本机 hub，各实例 peek 比对并记录
//   on+owner  每账号真实拉单 → 路由/丢弃 → 带 pullAccount publish → 从 hub take 本实例 app_type 订单
//   on+订阅端 只从 hub take，不再调用平台列表接口
//   on+none   抛错（走既有拉单失败日志与告警），不直连降级、不静默丢单
//
// 账号分工：
//   fetchOrderList（报价拉单）→ quotePullAccounts（本期 1 个）
//   fetchTicketOrderList / fetchStayConfirmList（待出票/待确认）→ ticketPullAccounts（1～2 个）

import { GET_APP_INFO } from "@/common/constant.js";
import { getCinemaFlagDetail, getCurrentTime, logUpload } from "@/utils/utils";
import {
  createAccountView,
  ensurePlatformAccounts,
  getCurrentPlatformAccountId,
  getQuotePullAccounts,
  getTicketPullAccounts,
  setTicketPullAccounts
} from "@/common/core/platformAccounts/index";
import { loadTicketAccounts } from "../platformAccounts/accountService";
import { PULL_LIST_METHODS, getAllowedAppTypes } from "./pullOwnerConfig";
import { ensurePullOwnerRole } from "./pullOwnerState";
import {
  peekOrders,
  publishOrders,
  reportOwnerUnavailable,
  takeOrders
} from "./dispatchClient";

// 丢弃/观测日志节流：同平台同方法每分钟最多一条
const LOG_INTERVAL_MS = 60 * 1000;
const OBSERVE_SUMMARY_MS = 5 * 60 * 1000;

const discardStats = new Map();
const observeStats = new Map();

/**
 * 提取订单号（各平台字段不一；取不到返回空串，不做去重）
 * @param {Object} item 平台原始订单
 */
const ticketOrderKeys = {
  haha: "orderNumber", lieren: "order_number", mahua: "id", mangguo: "order_number",
  mayi: "tradeno", piaosheng: "id", shangzhan: "order_sn", sheng: "code",
  shoutu: "orderId", yangcong: "tradeno", yinghuasuan: "record_id"
};

const ticketOrderNo = (item, plat) =>
  String(item?.[ticketOrderKeys[plat]] || (plat === "yinghuasuan" && item?.in_id) || resolveOrderNo(item));

export const resolveOrderNo = item =>
  String(
    item?.order_number ??
      item?.record_id ??
      item?.in_id ??
      item?.order_id ??
      item?.id ??
      ""
  );

const accountsForMethod = (plat, method) => {
  const list =
    method === "fetchOrderList"
      ? getQuotePullAccounts(plat)
      : getTicketPullAccounts(plat);
  const normalized = (list || [])
    .map(id => String(id ?? "").trim())
    .filter(Boolean);
  if (normalized.length) return [...new Set(normalized)];
  const current = getCurrentPlatformAccountId();
  return current ? [current] : [];
};

/**
 * 路由：解析 app_name → app_type，非本机允许系列丢弃并记录
 * @param {Array} list 平台原始订单
 * @param {string} plat 平台名
 * @returns {{routed: Array, discarded: Array}}
 */
export function acceptsType(plat,type) {
  const allowed = getAllowedAppTypes(plat);
  return dualRun ? !!type && !!allowed?.includes(type) : !type || !allowed || allowed.includes(type);
}

export const routeOrders = (list, plat, sources) => {
  const routed = [];
  const discarded = [];
  for (const item of list) {
    // isTicketQueue=true：只走影院编码映射，不做登录/禁用判断（那些判断属于订阅端）
    const lookup = dualRun ? {
      cinema_code:item.cinemaStdCode ?? item.relation_to_cinema?.cinema_code ?? item.cinema_code,
      cinema_name:String(item.cinemaName ?? item.cinema_name ?? ""),
      city_name:String(item.cityName ?? item.city_name ?? "")
    } : item;
    const detail = getCinemaFlagDetail(lookup, { isTicketQueue: true });
    const appName = detail?.app_name || "";
    const appType = appName ? GET_APP_INFO(appName)?.app_type_code || "" : "";
    const orderNo = sources || dualRun ? ticketOrderNo(item, plat) : resolveOrderNo(item);
    if ((dualRun && (!orderNo || detail.reason)) || !acceptsType(plat,appType)) {
      discarded.push({ orderNo, appName, appType });
      continue;
    }
    routed.push({ orderNo, appName, appType, payload: item, pullAccounts: sources?.get(orderNo) });
  }
  return { routed, discarded };
};

const recordDiscard = (plat, method, discarded) => {
  const key = `${plat}|${method}`;
  const stat = discardStats.get(key) || {
    count: 0,
    samples: [],
    lastLogAt: 0
  };
  stat.count += discarded.length;
  const samples = discarded
    .slice(0, 5)
    .map(item => `${item.orderNo}@${item.appName}(${item.appType})`);
  stat.samples = [...new Set([...stat.samples, ...samples])].slice(0, 10);
  const now = Date.now();
  if (now - stat.lastLogAt >= LOG_INTERVAL_MS) {
    stat.lastLogAt = now;
    if (dualRun) audit({plat_name:plat}, "discard", {reason:method, filtered_count:stat.count});
    else logUpload(
      { plat_name: plat, type: 1 },
      [
        {
          opera_time: getCurrentTime(),
          des: "拉单owner丢弃非本机系列订单",
          level: "warn",
          info: {
            method,
            discarded_count: stat.count,
            samples: stat.samples
          }
        }
      ]
    ).catch(() => {});
    stat.count = 0;
    stat.samples = [];
  }
  discardStats.set(key, stat);
};

/** observe 模式：把自己直连拉到的订单与 hub 投递内容比对（只记录，不消费） */
const compareWithDispatch = async (plat, method, list) => {
  const peeked = await peekOrders({ plat, method, autoAck: true });
  const dispatchNos = new Set(peeked.map(item => item.orderNo).filter(Boolean));
  const directNos = new Set(list.map(item => method === "fetchOrderList"
    ? resolveOrderNo(item) : ticketOrderNo(item, plat)).filter(Boolean));
  const dispatchOnly = [];
  const directOnly = [];
  let both = 0;
  for (const no of dispatchNos) {
    if (directNos.has(no)) both += 1;
    else dispatchOnly.push(no);
  }
  for (const no of directNos) {
    if (!dispatchNos.has(no)) directOnly.push(no);
  }
  const key = `${plat}|${method}`;
  const stat = observeStats.get(key) || { lastLogAt: 0 };
  const now = Date.now();
  const hasDiff = dispatchOnly.length || directOnly.length;
  if (now - stat.lastLogAt < LOG_INTERVAL_MS) return;
  if (!hasDiff && now - stat.lastLogAt < OBSERVE_SUMMARY_MS) return;
  stat.lastLogAt = now;
  observeStats.set(key, stat);
  logUpload(
    { plat_name: plat, type: 1 },
    [
      {
        opera_time: getCurrentTime(),
        des: "拉单owner观测比对",
        level: hasDiff ? "warn" : "info",
        info: {
          method,
          direct_count: directNos.size,
          dispatch_count: dispatchNos.size,
          both_count: both,
          dispatch_only: dispatchOnly.slice(0, 10),
          direct_only: directOnly.slice(0, 10)
        }
      }
    ]
  ).catch(() => {});
};

/**
 * 单账号调用未包装的原始列表方法（params 用浅拷贝，避免平台方法修改入参影响另一个账号）。
 */
const fetchByAccount = async (adapter, originalFn, plat, method, params, accountId) => {
  const view = accountId ? createAccountView(adapter, accountId) : adapter;
  const list = await originalFn.apply(view, [{ ...(params || {}) }]);
  if (!Array.isArray(list)) throw new Error(`${plat}.${method} 返回值不是订单数组`);
  return { accountId, list };
};

/** 登记候选账号元数据 + 合并去重原始订单（重复订单保留首条，候选账号全登记） */
const mergeAccountResults = (plat, results, registerMeta = true, sources = new Map()) => {
  const merged = [];
  const seen = new Set();
  const accountsByOrderNo = sources;
  results.forEach(({ accountId, list }) => {
    list.forEach(item => {
      const orderNo = registerMeta ? ticketOrderNo(item, plat) : resolveOrderNo(item);
      if (orderNo && registerMeta) {
        const accounts = accountsByOrderNo.get(orderNo) || [];
        if (accountId && !accounts.includes(accountId)) accounts.push(accountId);
        accountsByOrderNo.set(orderNo, accounts);
      }
      if (!orderNo || !seen.has(orderNo)) {
        if (orderNo) seen.add(orderNo);
        merged.push(item);
      }
    });
  });
  accountsByOrderNo.forEach((accountIds, rawOrderNo) => {
    setTicketPullAccounts({ plat, rawOrderNo, accountIds });
  });
  return merged;
};

/** 从 hub take 的记录转 payload：登记记录里的 pullAccount 候选并去重 */
const mergeTakenRecords = (plat, records, registerMeta = true) => {
  const out = [];
  const seen = new Set();
  const accountsByOrderNo = new Map();
  (records || []).forEach(record => {
    const payload = record?.payload;
    if (!payload) return;
    const orderNo = String(record.orderNo || resolveOrderNo(payload) || "");
    if (orderNo && record.pullAccount && registerMeta) {
      const accounts = accountsByOrderNo.get(orderNo) || [];
      for (const id of [record.pullAccount, ...(record.pullAccounts || [])]) {
        if (!accounts.includes(id)) accounts.push(id);
      }
      accountsByOrderNo.set(orderNo, accounts);
    }
    if (!orderNo || !seen.has(orderNo)) {
      if (orderNo) seen.add(orderNo);
      if (dualRun && plat === "mangguo" && !registerMeta) {
        const deadline = quoteDeadline(payload, Math.min(payload._quotePulledAt ?? record.pulledAt, record.pulledAt));
        if (deadline > Date.now()) out.push({ ...payload, offer_end_time: deadline });
      } else out.push(payload);
    }
  });
  accountsByOrderNo.forEach((accountIds, rawOrderNo) => {
    setTicketPullAccounts({ plat, rawOrderNo, accountIds });
  });
  return out;
};

const fetchDirectAllAccounts = async (adapter, originalFn, plat, method, params, accounts) => {
  let ids = accounts;
  if (method !== "fetchOrderList") {
    ids = await loadTicketAccounts(plat, accounts);
    if (dualRun && ids.length !== accounts.length) throw new Error("待出票账号凭据不全");
    if (!ids.length) throw new Error(`[平台账号] ${plat} 无可用待出票账号凭据`);
  } else if (accounts.length) {
    await ensurePlatformAccounts(plat, accounts);
  } else {
    ids = [""];
  }
  const settled = await Promise.allSettled(ids.map(id =>
    fetchByAccount(adapter, originalFn, plat, method, params, id)
  ));
  const results = [];
  settled.forEach((item, i) => {
    if (dualRun && (item.status !== "fulfilled" || item.value.list.length)) {
      audit({plat_name:plat,pull_account:ids[i]}, "pull", {reason:method, result:item.status, candidate_count:item.value?.list?.length || 0});
    }
    if (item.status === "fulfilled") results.push(item.value);
    else console.warn(`[平台账号] ${plat}.${method} 账号 ${ids[i]} 拉单失败`);
  });
  if (dualRun && results.length !== ids.length) throw new Error("存在平台账号拉单失败");
  if (!results.length) throw settled[0].reason;
  return results;
};

/**
 * 幂等包装适配器列表方法
 * @param {Object} adapter 平台适配器实例
 * @param {string} platName 平台名
 */
export const wrapAdapterListMethods = (adapter, platName) => {
  if (!adapter || adapter.__pullOwnerWrapped) return adapter;
  const originals = {};
  PULL_LIST_METHODS.forEach(name => {
    if (typeof adapter[name] === "function") {
      // 保留未绑定函数引用：账号模式用 createAccountView(adapter, accountId) 作 this，
      // 使适配器子类里的 this.api.* 自动带账号；非账号路径用 adapter 作 this。
      originals[name] = adapter[name];
    }
  });
  if (!Object.keys(originals).length) return adapter;
  Object.defineProperty(adapter, "__pullOwnerWrapped", {
    value: true,
    enumerable: false
  });
  Object.defineProperty(adapter, "__pullOwnerOriginals", {
    value: originals,
    enumerable: false
  });

  Object.keys(originals).forEach(method => {
    const original = originals[method];
    const pull = async (params, guard) => {
      if (dualRun) {
        assertReady(platName);
        await refreshRows();
        guard();
        assertReady(platName);
      }
      const state = await ensurePullOwnerRole(platName);
      if (dualRun) {
        guard();
        assertReady(platName);
      }
      if (dualRun && state.mode !== "on") throw new Error("owner 未启用");
      const accounts = accountsForMethod(platName, method);
      if (!state.mode || state.mode === "off") {
        const results = await fetchDirectAllAccounts(
          adapter,
          original,
          platName,
          method,
          params,
          accounts
        );
        return mergeAccountResults(platName, results, method !== "fetchOrderList");
      }

      if (state.mode === "observe") {
        // 直连行为不变（但按账号分别拉取）；owner 额外按账号发布，所有实例 peek 观测
        const results = await fetchDirectAllAccounts(
          adapter,
          original,
          platName,
          method,
          params,
          accounts
        );
        if (dualRun) guard();
        const sources = method === "fetchOrderList" ? undefined : new Map();
        const mergedList = mergeAccountResults(platName, results, !!sources, sources);
        if (state.role === "owner") {
          results.forEach(({ accountId, list }) => {
            if (!list.length) return;
            const { routed, discarded } = routeOrders(list, platName, sources);
            if (discarded.length) recordDiscard(platName, method, discarded);
            publishOrders({
              plat: platName,
              method,
              pullAccount: accountId,
              orders: routed
            }).catch(error =>
              console.warn(`[拉单owner] ${platName} 观测发布失败`, error)
            );
          });
        }
        compareWithDispatch(platName, method, mergedList).catch(() => {});
        return mergedList;
      }

      // mode = on
      if (state.role === "owner") {
        const results = await fetchDirectAllAccounts(
          adapter, original, platName, method, params, accounts
        );
        const sources = method === "fetchOrderList" ? null : new Map();
        if (sources) mergeAccountResults(platName, results, true, sources);
        let publishedAny = false;
        for (const { accountId, list } of results) {
          if (!list.length) continue;
          const { routed, discarded } = routeOrders(list, platName, sources);
          if (discarded.length) recordDiscard(platName, method, discarded);
          if (dualRun) guard();
          const published = await publishOrders({
            plat: platName,
            method,
            pullAccount: accountId,
            pulledAt: Date.now(),
            orders: routed
          });
          if (!published?.ok) {
            // 抛错让子类按"本轮拉单失败"处理（如猎人水位线不提交 → 下轮重拉），订单不丢
            throw new Error(
              `[拉单owner] ${platName} 发布失败：${published?.reason || "unknown"}`
            );
          }
          publishedAny = true;
        }
        const taken = await takeOrders({ plat: platName, method });
        if (!taken.ok) {
          throw new Error(
            `[拉单owner] ${platName} 取单失败：${taken.reason || "unknown"}`
          );
        }
        if (!publishedAny && !taken.orders?.length) return [];
        return mergeTakenRecords(platName, taken.orders, method !== "fetchOrderList");
      }

      if (state.role === "subscriber") {
        const taken = await takeOrders({ plat: platName, method });
        if (!taken.ok) {
          if (taken.unavailable) {
            // owner 不可用：立即重新确认角色（备用 owner / auto 候选在此接管）
            if (dualRun) guard();
            await ensurePullOwnerRole(platName, true);
          }
          throw new Error(
            `[拉单owner] ${platName} 取单失败：${taken.reason || "unknown"}`
          );
        }
        return mergeTakenRecords(platName, taken.orders, method !== "fetchOrderList");
      }

      // role = none：无 owner 且本实例不可接管 → 停止拉单并告警
      reportOwnerUnavailable(platName, state.reason || "no_owner");
      throw new Error(
        `[拉单owner] ${platName} 无可用 owner（${state.reason || "none"}），已停止拉单`
      );
    };
    adapter[method] = params => dualRun
      ? observePull(platName, method, guard => pull(params, guard))
      : pull(params);
  });

  return adapter;
};
