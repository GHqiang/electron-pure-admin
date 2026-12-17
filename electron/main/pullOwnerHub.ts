import { rendererLeases } from "./rendererLeases";
const leases = rendererLeases();
// 拉单 owner 本机分发 hub（T0-5）
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md
//
// 职责（全部在主进程，渲染层只通过 IPC 调用）：
//   1. owner 身份：每平台一个锁目录（mkdir 原子互斥）+ owner.json（端口/token/心跳）；
//   2. 本地持久化队列：append-only JSONL（pub / ack / expire），启动重放 + 压缩；
//   3. 去重：platform_order_no + pull_account（+ method），TTL 24 小时；
//   4. 投递：按订阅端 app_type 路由（appType 为空=广播），投递即加租约，ACK 后释放；
//   5. 回环 HTTP（127.0.0.1 随机端口 + token），供本机其它实例的主进程代理调用；
//   6. IPC：resolve / publish / take / ack / peek / release / status。
//
// 约束：
//   - 不跨机器、不经服务端；只监听 127.0.0.1；
//   - 落盘失败不阻断投递（仅 console.error），内存状态继续服务；
//   - 不做"强制抢占存活锁"，避免出现双 owner（配置显式指定也只能在锁陈旧时接管）。

import { join } from "node:path";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { claimLocalLock } from "./localIdentity";
import { app, ipcMain } from "electron";

// ---------- 常量 ----------
const LEASE_MS = 60 * 1000; // 投递租约：到期未 ACK 可重放
const ORDER_TTL_MS = 30 * 60 * 1000; // 订单在 hub 内最长保留时间，超时写 expire 记录（不静默丢单）
// 去重窗口：只抑制"同一订单短时间内的重复发布/投递"（如 owner 重启瞬间重拉、平台重叠窗口），
// 刻意不设长窗口——订阅端既有"是否新订单 / 是否需要重派发（换座、isAgain）"的判定必须继续生效，
// 长窗口去重会让重派发场景静默失效。
const DEDUPE_TTL_MS = 60 * 1000;
const SUBSCRIBER_ACTIVE_MS = 5 * 60 * 1000; // 订阅端活跃窗口：窗口内均已 ACK 才移除订单
const HEARTBEAT_MS = 5 * 1000; // owner 心跳刷新间隔
const OWNER_STALE_MS = 15 * 1000; // 心跳超过该时长视为 owner 已死
const COMPACT_LINES = 20000; // JSONL 行数超过该值触发压缩
const HTTP_BODY_LIMIT = 20 * 1024 * 1024; // 单次请求体上限

// ---------- 类型 ----------
interface OrderRec {
  id: string;
  plat: string;
  method: string;
  orderNo: string;
  pullAccount: string;
  pullAccounts?: string[];
  appName: string;
  appType: string;
  pulledAt: number;
  payload: unknown;
}

interface Delivery {
  state: "inflight" | "acked";
  expireAt: number;
}

interface PendingEntry {
  rec: OrderRec;
  deliveries: Map<string, Delivery>;
}

interface PlatState {
  plat: string;
  seq: number;
  pending: Map<string, PendingEntry>;
  dedupe: Map<string, number>;
  /** 订阅端 → 最近活跃时间与订阅的 app_type（结算时按订单路由范围判定"应到齐"） */
  subscribers: Map<string, { seenAt: number; appType: string }>;
  filePath: string;
  lines: number;
}

interface OwnerInfo {
  plat: string;
  instanceId: string;
  pid: number;
  port: number;
  token: string;
  startedAt: number;
  heartbeatAt: number;
}

// ---------- 模块状态 ----------
let hubInstanceId = "";
let serverPort = 0;
let serverToken = "";
let httpServer: ReturnType<typeof createServer> | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let startedAt = 0;
/** 本进程持有的 owner 平台 → 锁目录 */
const owned = new Map<string, string>();
/** 已加载的平台状态（含历史重放） */
const states = new Map<string, PlatState>();

// ---------- 路径 ----------
const baseDir = () =>
  join(app.getPath("appData"), "electron-pure-admin", "pull-owner");
const lockDirOf = (plat: string) => join(baseDir(), `${plat}.lock`);
const ownerFileOf = (plat: string) => join(lockDirOf(plat), "owner.json");
const queueFileOf = (plat: string) => join(baseDir(), plat, "queue.jsonl");

const isProcessAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // Windows 下对无权限进程 kill(pid, 0) 抛 EPERM，视为存活
    return error?.code === "EPERM";
  }
};

const readOwner = (plat: string): OwnerInfo | null => {
  try {
    const raw = JSON.parse(readFileSync(ownerFileOf(plat), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    return raw as OwnerInfo;
  } catch {
    return null;
  }
};

const isOwnerAlive = (owner: OwnerInfo | null) => {
  if (!owner) return false;
  if (!isProcessAlive(Number(owner.pid))) return false;
  return Date.now() - Number(owner.heartbeatAt || 0) <= OWNER_STALE_MS;
};

// ---------- 持久化 ----------
const appendLines = (st: PlatState, lines: string[]) => {
  if (!lines.length) return;
  try {
    mkdirSync(join(baseDir(), st.plat), { recursive: true });
    appendFileSync(st.filePath, lines.join("\n") + "\n", "utf8");
    st.lines += lines.length;
  } catch (error) {
    states.delete(st.plat);
    console.error(`[拉单owner] 落盘失败 ${st.plat}`, error);
    throw error;
  }
};

const dedupeKey = (rec: {
  plat: string;
  method: string;
  orderNo: string;
  pullAccount: string;
}) =>
  rec.orderNo
    ? `${rec.plat}|${rec.method}|${rec.orderNo}|${rec.pullAccount || ""}`
    : "";

/** 压缩：只保留去重窗口内的 pub、仍 pending 的 ack、去重窗口内的 expire */
const compact = (st: PlatState) => {
  const now = Date.now();
  const kept = new Set<string>();
  const pubs: string[] = [];
  const acks: string[] = [];
  const expires: string[] = [];
  try {
    if (existsSync(st.filePath)) {
      const raw = readFileSync(st.filePath, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let rec: any;
        try {
          rec = JSON.parse(line);
        } catch {
          continue; // 损坏行直接丢弃（仅影响去重/重放，不影响内存中的当前状态）
        }
        if (rec.t === "pub") {
          const alive = st.pending.has(rec.id);
          const fresh = now - Number(rec.pulledAt || 0) <= DEDUPE_TTL_MS;
          if (alive || fresh) {
            kept.add(rec.id);
            pubs.push(line);
          }
        } else if (rec.t === "ack") {
          if (kept.has(rec.id)) acks.push(line);
        } else if (rec.t === "expire") {
          if (now - Number(rec.at || 0) <= DEDUPE_TTL_MS) expires.push(line);
        }
      }
    }
    const tmp = `${st.filePath}.tmp`;
    writeFileSync(tmp, [...pubs, ...acks, ...expires].join("\n") + "\n", "utf8");
    // 原子替换，避免压缩中途崩溃导致队列文件为空
    renameSync(tmp, st.filePath);
    st.lines = pubs.length + acks.length + expires.length;
  } catch (error) {
    console.error(`[拉单owner] 压缩失败 ${st.plat}`, error);
  }
};

/** 加载（或重建）平台状态：重放 JSONL */
const ensureState = (plat: string): PlatState => {
  const cached = states.get(plat);
  if (cached) return cached;
  const st: PlatState = {
    plat,
    seq: 0,
    pending: new Map(),
    dedupe: new Map(),
    subscribers: new Map(),
    filePath: queueFileOf(plat),
    lines: 0
  };
  const now = Date.now();
  try {
    if (existsSync(st.filePath)) {
      const raw = readFileSync(st.filePath, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let rec: any;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        st.lines += 1;
        if (rec.t === "pub") {
          const num = Number(String(rec.id || "").split(":").pop());
          if (Number.isFinite(num) && num > st.seq) st.seq = num;
          const orderRec = rec as OrderRec;
          st.pending.set(orderRec.id, {
            rec: orderRec,
            deliveries: new Map()
          });
          const key = dedupeKey(orderRec);
          if (key) st.dedupe.set(key, Number(orderRec.pulledAt) || now);
        } else if (rec.t === "ack") {
          const entry = st.pending.get(rec.id);
          if (entry) {
            entry.deliveries.set(String(rec.sub), {
              state: "acked",
              expireAt: 0
            });
          }
        } else if (rec.t === "expire") {
          st.pending.delete(rec.id);
        }
      }
    }
  } catch (error) {
    console.error(`[拉单owner] 重放队列失败 ${plat}`, error);
    throw error;
  }
  // 过期订单与过期去重键清理
  pruneExpired(st, now);
  for (const [key, at] of st.dedupe) {
    if (now - at > DEDUPE_TTL_MS) st.dedupe.delete(key);
  }
  states.set(plat, st);
  return st;
};

/** 过期清理：超过 ORDER_TTL_MS 的订单写 expire 记录并移出 pending */
const pruneExpired = (st: PlatState, now: number) => {
  const lines: string[] = [];
  for (const [id, entry] of st.pending) {
    if (now - Number(entry.rec.pulledAt || 0) > ORDER_TTL_MS) {
      st.pending.delete(id);
      lines.push(
        JSON.stringify({ t: "expire", id, at: now, reason: "ttl" })
      );
    }
  }
  appendLines(st, lines);
  // 去重键过期清理（避免长运行进程内存与去重表无限增长）
  for (const [key, at] of st.dedupe) {
    if (now - at > DEDUPE_TTL_MS) st.dedupe.delete(key);
  }
  if (st.lines > COMPACT_LINES) compact(st);
};

/** 结算：所有"应接收该订单的活跃订阅端"均已 ACK 的订单移出 pending */
const settle = (st: PlatState, now: number) => {
  const active: Array<{ key: string; appType: string }> = [];
  for (const [key, sub] of st.subscribers) {
    if (now - sub.seenAt <= SUBSCRIBER_ACTIVE_MS) {
      active.push({ key, appType: sub.appType });
    }
  }
  if (!active.length) return;
  for (const [id, entry] of st.pending) {
    const recAppType = entry.rec.appType || "";
    let allAcked = true;
    let expected = 0;
    for (const sub of active) {
      // 定向订单只对匹配 app_type 的订阅端有义务；广播订单对全部活跃订阅端有义务
      if (recAppType && sub.appType !== recAppType) continue;
      expected += 1;
      if (entry.deliveries.get(sub.key)?.state !== "acked") {
        allAcked = false;
        break;
      }
    }
    if (expected > 0 && allAcked) st.pending.delete(id);
  }
};

// ---------- owner 身份 ----------
let starting: Promise<number> | null = null;
const ensureServer = () => {
  if (!starting) starting = startServer().finally(() => { starting = null; });
  return starting;
};

const startServer = async () => {
  if (httpServer && serverPort) return serverPort;
  serverToken = randomUUID().replace(/-/g, "");
  httpServer = createServer(handleHttp);
  await new Promise<void>((resolve, reject) => {
    httpServer!.once("error", reject);
    // 只监听回环地址
    httpServer!.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address();
  serverPort = typeof addr === "object" && addr ? addr.port : 0;
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(refreshHeartbeat, HEARTBEAT_MS);
    // 心跳定时器不应阻止进程退出
    heartbeatTimer.unref?.();
  }
  return serverPort;
};

const ownerPayload = (plat: string) => {
  const payload: OwnerInfo = {
    plat,
    instanceId: hubInstanceId,
    pid: process.pid,
    port: serverPort,
    token: serverToken,
    startedAt,
    heartbeatAt: Date.now()
  };
  return JSON.stringify(payload);
};

const validPlat = (plat: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(plat);
const stillOwner = (plat: string) => {
  if (!owned.has(plat)) return false;
  const owner = readOwner(plat);
  return owner?.pid === process.pid && owner.token === serverToken;
};

const refreshHeartbeat = () => {
  for (const [plat, lockDir] of owned) {
    if (leases.expired(plat)) {
      release(plat);
      continue;
    }
    const tmp = join(lockDir, `heartbeat-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, ownerPayload(plat));
      if (!stillOwner(plat)) {
        owned.delete(plat);
        states.delete(plat);
        continue;
      }
      if (!existsSync(join(lockDir, "recovering"))) renameSync(tmp, ownerFileOf(plat));
    } catch (error) {
      console.error(`[拉单owner] 刷新心跳失败 ${plat}`, error);
    } finally {
      try { rmSync(tmp, { force: true }); } catch { /* 仅自己的临时文件 */ }
    }
  }
};

const claim = async (plat: string, lease?: object): Promise<boolean> => {
  if (!validPlat(plat)) return false;
  try {
    await ensureServer();
    if (lease && (!leases.current(plat, lease) || leases.expired(plat))) return false;
    if (!startedAt) startedAt = Date.now();
    if (stillOwner(plat)) {
      refreshHeartbeat();
      return stillOwner(plat);
    }
    const dir = lockDirOf(plat);
    if (!claimLocalLock(dir, ownerPayload(plat), isOwnerAlive)) return false;
    owned.set(plat, dir);
    states.delete(plat);
    ensureState(plat);
    return true;
  } catch (error) {
    console.error(`[拉单owner] claim 异常 ${plat}`, error);
    return false;
  }
};

const release = (plat: string) => {
  leases.release(plat);
  const lockDir = owned.get(plat);
  if (!lockDir) return;
  try {
    const owner = readOwner(plat);
    if (owner?.pid === process.pid && owner.token === serverToken && !existsSync(join(lockDir, "recovering"))) {
      rmSync(lockDir, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(`[拉单owner] 释放锁失败 ${plat}`, error);
  }
  owned.delete(plat);
  states.delete(plat);
  console.warn(`[拉单owner] 已释放 owner：${plat}`);
};

export const releaseRendererOwners = () => {
  for (const plat of leases.platforms()) release(plat);
};

const releaseAll = () => {
  releaseRendererOwners();
  for (const plat of [...owned.keys()]) release(plat);
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (httpServer) {
    try {
      httpServer.close();
    } catch {
      /* ignore */
    }
    httpServer = null;
    serverPort = 0;
  }
};

// ---------- 核心操作 ----------
const doPublish = (params: {
  plat: string;
  method: string;
  pullAccount?: string;
  pulledAt?: number;
  orders: Array<{
    orderNo?: string;
    pullAccounts?: string[];
    appName?: string;
    appType?: string;
    payload?: unknown;
  }>;
}) => {
  const { plat, method } = params;
  if (!stillOwner(plat)) {
    return { ok: false, reason: "not_owner" };
  }
  const st = ensureState(plat);
  const now = Date.now();
  const pullAccount = String(params.pullAccount || "");
  let accepted = 0;
  let duplicated = 0;
  const lines: string[] = [];
  for (const item of params.orders || []) {
    const orderNo = String(item.orderNo || "");
    const key = dedupeKey({ plat, method, orderNo, pullAccount });
    const lastAt = key ? st.dedupe.get(key) : undefined;
    if (key && lastAt !== undefined && now - lastAt <= DEDUPE_TTL_MS) {
      duplicated += 1;
      continue;
    }
    st.seq += 1;
    const rec: OrderRec = {
      id: `${plat}:${startedAt}:${process.pid}:${st.seq}`,
      plat,
      method,
      orderNo,
      pullAccount,
      pullAccounts: item.pullAccounts,
      appName: String(item.appName || ""),
      appType: String(item.appType || ""),
      pulledAt: Number(params.pulledAt) || now,
      payload: item.payload
    };
    st.pending.set(rec.id, { rec, deliveries: new Map() });
    if (key) st.dedupe.set(key, rec.pulledAt);
    lines.push(JSON.stringify({ t: "pub", ...rec }));
    accepted += 1;
  }
  appendLines(st, lines);
  pruneExpired(st, now);
  return {
    ok: true,
    accepted,
    duplicated,
    pending: st.pending.size
  };
};

const selectOrders = (
  st: PlatState,
  method: string,
  appType: string,
  subscriberKey: string,
  limit: number,
  now: number
) => {
  const out: OrderRec[] = [];
  for (const entry of st.pending.values()) {
    if (out.length >= limit) break;
    const rec = entry.rec;
    if (rec.method !== method) continue;
    // appType 为空 = 解析不出影院，广播给所有订阅端
    if (rec.appType && rec.appType !== appType) continue;
    const delivery = entry.deliveries.get(subscriberKey);
    if (delivery?.state === "acked") continue;
    if (delivery?.state === "inflight" && delivery.expireAt > now) continue;
    out.push(rec);
  }
  return out;
};

/** 记录订阅端活跃；appType 缺省时沿用上次记录（ACK 请求可不带 appType） */
const touchSubscriber = (
  st: PlatState,
  subscriberKey: string,
  appType: string | undefined,
  now: number
) => {
  const prev = st.subscribers.get(subscriberKey);
  st.subscribers.set(subscriberKey, {
    seenAt: now,
    appType:
      appType === undefined || appType === null
        ? prev?.appType || ""
        : String(appType)
  });
};

const doTake = (params: {
  plat: string;
  method: string;
  appType: string;
  subscriberKey: string;
  limit?: number;
}) => {
  const st = ensureState(params.plat);
  const now = Date.now();
  pruneExpired(st, now);
  touchSubscriber(st, params.subscriberKey, params.appType, now);
  const orders = selectOrders(
    st,
    params.method,
    params.appType,
    params.subscriberKey,
    Math.max(1, Number(params.limit) || 200),
    now
  );
  for (const rec of orders) {
    const entry = st.pending.get(rec.id);
    entry?.deliveries.set(params.subscriberKey, {
      state: "inflight",
      expireAt: now + LEASE_MS
    });
  }
  return { ok: true, orders };
};

const doAck = (params: {
  plat: string;
  subscriberKey: string;
  ids: string[];
  appType?: string;
}) => {
  const st = ensureState(params.plat);
  const now = Date.now();
  touchSubscriber(st, params.subscriberKey, params.appType, now);
  const lines: string[] = [];
  let acked = 0;
  for (const id of params.ids || []) {
    const entry = st.pending.get(String(id));
    if (!entry) continue;
    entry.deliveries.set(params.subscriberKey, { state: "acked", expireAt: 0 });
    lines.push(
      JSON.stringify({
        t: "ack",
        id: String(id),
        sub: params.subscriberKey,
        at: now
      })
    );
    acked += 1;
  }
  appendLines(st, lines);
  settle(st, now);
  return { ok: true, acked, pending: st.pending.size };
};

/** 观测：不改投递状态；autoAck=true 时直接标记已确认（observe 模式避免 pending 堆积） */
const doPeek = (params: {
  plat: string;
  method: string;
  appType: string;
  subscriberKey: string;
  autoAck?: boolean;
}) => {
  const st = ensureState(params.plat);
  const now = Date.now();
  pruneExpired(st, now);
  touchSubscriber(st, params.subscriberKey, params.appType, now);
  const orders = selectOrders(
    st,
    params.method,
    params.appType,
    params.subscriberKey,
    200,
    now
  );
  if (params.autoAck && orders.length) {
    doAck({
      plat: params.plat,
      subscriberKey: params.subscriberKey,
      appType: params.appType,
      ids: orders.map(item => item.id)
    });
  }
  return { ok: true, orders };
};

// ---------- HTTP ----------
const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > HTTP_BODY_LIMIT) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": "application/json;charset=UTF-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type,x-owner-token",
    "access-control-allow-methods": "GET,POST,OPTIONS"
  });
  res.end(text);
};

const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
  try {
    if (req.method === "OPTIONS") {
      sendJson(res, 200, { ok: true });
      return;
    }
    const url = String(req.url || "").split("?")[0];
    if (url === "/health") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        instanceId: hubInstanceId,
        platforms: [...owned.keys()],
        pending: [...states.values()].reduce(
          (sum, st) => sum + st.pending.size,
          0
        )
      });
      return;
    }
    if (req.headers["x-owner-token"] !== serverToken) {
      sendJson(res, 403, { ok: false, reason: "bad_token" });
      return;
    }
    const body = JSON.parse((await readBody(req)) || "{}");
    if (!stillOwner(body.plat)) {
      sendJson(res, 409, { ok: false, unavailable: true, reason: "not_owner" });
      return;
    }
    if (url === "/take") {
      sendJson(res, 200, doTake(body));
      return;
    }
    if (url === "/ack") {
      sendJson(res, 200, doAck(body));
      return;
    }
    if (url === "/peek") {
      sendJson(res, 200, doPeek(body));
      return;
    }
    sendJson(res, 404, { ok: false, reason: "not_found" });
  } catch (error: any) {
    sendJson(res, 500, {
      ok: false,
      reason: String(error?.message || error)
    });
  }
};

/** 订阅端主进程 → owner 主进程 的回环 HTTP 调用 */
const httpCall = (
  port: number,
  token: string,
  path: string,
  body: unknown
): Promise<any> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        timeout: 5000,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
          "x-owner-token": token
        }
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("owner http timeout")));
    req.on("error", reject);
    req.write(data);
    req.end();
  });

/** 本进程是 owner 则本地处理，否则代理到 owner；owner 不可用返回 unavailable */
const callOwner = async (
  plat: string,
  path: "/take" | "/ack" | "/peek",
  body: any
) => {
  if (stillOwner(plat)) {
    if (path === "/take") return doTake(body);
    if (path === "/ack") return doAck(body);
    return doPeek(body);
  }
  const owner = readOwner(plat);
  if (!isOwnerAlive(owner)) {
    return { ok: false, unavailable: true, reason: "owner_unavailable" };
  }
  try {
    return await httpCall(owner!.port, owner!.token, path, body);
  } catch (error: any) {
    return {
      ok: false,
      unavailable: true,
      reason: String(error?.message || error)
    };
  }
};

// ---------- IPC ----------
/**
 * 初始化 hub（主进程启动时调用一次）
 * @param instanceId 实例标识（deviceId-appType），用于写入 owner.json
 */
export const setupPullOwnerHub = (instanceId: string) => {
  hubInstanceId = instanceId;
  if (ipcMain.listenerCount("pull-owner:resolve") > 0) return;

  ipcMain.handle(
    "pull-owner:resolve",
    async (
      _event,
      params: {
        plat: string;
        mode: string;
        ownerPref?: string;
        backupPref?: string;
        dualRun?: boolean;
      }
    ) => {
      const plat = String(params?.plat || "");
      const mode = String(params?.mode || "off");
      if (mode === "off") return { role: "off" };
      if (!validPlat(plat)) return { role: "none", reason: "invalid_platform" };

      const lease = params.dualRun ? leases.begin(plat) : undefined;
      const owner = readOwner(plat);
      if (isOwnerAlive(owner)) {
        if (stillOwner(plat)) {
          owned.set(plat, lockDirOf(plat));
          ensureState(plat);
          return { role: "owner", port: serverPort };
        }
        return {
          role: "subscriber",
          ownerInstanceId: owner!.instanceId,
          port: owner!.port
        };
      }

      const explicit =
        params?.ownerPref && params.ownerPref !== "auto"
          ? String(params.ownerPref)
          : "";
      const backup = String(params?.backupPref || "");
      if (explicit && explicit !== hubInstanceId) {
        // 显式指定了其它实例：只有备用 owner（或 backup=auto）可接管
        const canTakeover = backup === hubInstanceId || backup === "auto";
        if (!canTakeover) {
          return { role: "none", reason: "owner_not_running" };
        }
      }
      if (await claim(plat, lease)) {
        return { role: "owner", port: serverPort };
      }
      const now = readOwner(plat);
      if (isOwnerAlive(now)) {
        return {
          role: "subscriber",
          ownerInstanceId: now!.instanceId,
          port: now!.port
        };
      }
      return { role: "none", reason: "claim_failed" };
    }
  );

  ipcMain.handle("pull-owner:publish", async (_event, params: any) => {
    try {
      return doPublish(params || {});
    } catch (error: any) {
      return { ok: false, reason: String(error?.message || error) };
    }
  });

  ipcMain.handle("pull-owner:take", async (_event, params: any) => {
    const plat = String(params?.plat || "");
    if (!validPlat(plat)) return { ok: false, unavailable: true, reason: "bad_params" };
    return callOwner(plat, "/take", params);
  });

  ipcMain.handle("pull-owner:ack", async (_event, params: any) => {
    const plat = String(params?.plat || "");
    if (!validPlat(plat)) return { ok: false, unavailable: true, reason: "bad_params" };
    return callOwner(plat, "/ack", params);
  });

  ipcMain.handle("pull-owner:peek", async (_event, params: any) => {
    const plat = String(params?.plat || "");
    if (!validPlat(plat)) return { ok: false, unavailable: true, reason: "bad_params" };
    return callOwner(plat, "/peek", params);
  });

  ipcMain.handle("pull-owner:release", async (_event, params: any) => {
    release(String(params?.plat || ""));
    return { ok: true };
  });

  ipcMain.handle("pull-owner:status", async () => ({
    ok: true,
    instanceId: hubInstanceId,
    port: serverPort,
    owned: [...owned.keys()],
    platforms: [...states.values()].map(st => ({
      plat: st.plat,
      pending: st.pending.size,
      dedupe: st.dedupe.size,
      subscribers: st.subscribers.size,
      lines: st.lines
    }))
  }));
};

/** 退出时释放全部 owner 锁并关闭 HTTP 服务 */
export const shutdownPullOwnerHub = () => {
  releaseAll();
};
