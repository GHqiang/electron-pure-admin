# 独立评审意见与修订建议（针对 final-architecture-review.md）

> 状态：**已按回应文件更新**（讨论中，未实施）
> 日期：2026-12-16
> 评审对象：`doc/architecture/final-architecture-review.md`
> 关联回应：`doc/architecture/review-response-and-revisions.md`（逐条采纳/修正）
> 方法：把原稿的每条事实断言回到代码核对；核对不了的标注“待验证”，不下结论。
> 说明：本文不含服务器地址、数据库账号密码或任何敏感凭据。
>
> **本次更新（方案 A）**：
> 1. 每条质疑增加“采纳状态”，并标注被修正的部分；
> 2. 修正证据 #17 与 Q9 关于代理层 `maxSockets: 1` 的表述（初版过强，见下）；
> 3. 删除与“并发=1”冲突的 `gate.ticketReserveSlots` 建议；
> 4. 拉单方案由“候选三选一”改为已定口径（每设备每平台唯一拉单 owner + 本机分发），并补充待定义项。
>
> **后续（2026-12-16）**：本文第 7 节“待验证问题”多数已有业务决策，结论见主文档 `final-architecture-review.md` 的 **8.1 决策记录** 与 **8.2 仍未确认**；阅读本文时请以主文档决策为准。

---

## 0. 给复核 AI 的任务

1. 核对第 2 节“已核实清单”的文件路径与行号是否属实；
2. 判断第 3 节 Q1～Q3 是否成立（尤其 Q1 的容量论证是否遗漏反例，Q3 的拉单放大是否被高估）；
3. 回答第 7 节“待验证问题”中你能回答的部分；
4. 指出本文的错误、过度推断或遗漏。

> 请勿直接照搬本文结论；本文同样可能出错。

---

## 1. 结论摘要

1. **方向成立**：客户端执行 + `app_name` 串行 + 本地缓存 + 服务端轻量，是当前代码基础上改动最小、风险最低的路径。原稿 P0 清单中 P0-1 / P0-2 / P0-3 / P0-5 / P0-7 的问题定位经核对属实。
2. **但“每个 app_name 并发=1 能否开启”目前无法判定**：缺少 per-app_name 的到达率与服务时间数据，且没有过期放弃/准入控制。必须先量化再灰度。（并发=1 本身是业务要求，不因 `MAX_LIMIT=8` 自行放宽；容量不足由业务拍板降级或放宽。）
3. **“一个 app_type 一个进程”缺两个前置**：Electron 单例锁与 userData 隔离。原稿未提及。
4. **拉单放大被低估**：报价拉单与待出票拉单都按平台启动；一个进程只跑一个 app_type 时，同机多进程会用同一平台账号并发拉单，且拉单水位线是进程内变量、不持久化。
5. **两处事实需修正**：埋点缺口（表结构已有列 vs 客户端未上报被混为一谈）、平台多账号（是改造项，不是加一个配置项）。

---

## 2. 已核实清单（证据）

| # | 原稿断言 | 核对结论 | 证据（仓库相对路径:行号） |
|---|---|---|---|
| 1 | `offerAppGate` 已按 `appName` 建 key，支持 off/observe/on、等待队列、出票优先 | 属实 | `src/common/core/offerAppGate.js:204-254`（acquire）、`:139-155`（按 priority 选等待者）、`:114-116`（ByAppType 覆盖）、`:124-132`（app_name > app_type > 全局） |
| 2 | 出票 gate 在 `finally` 释放，早于 `saveTicketRecord` 清缓存（P0-2） | 属实 | `src/common/core/BaseTicketQueue.js:610-616`（释放）→ `:634`（saveTicketRecord）→ `:756`（`invalidateMemberPriceCache`） |
| 3 | 8 个系列 `offerManage` 已接入会员价缓存 | 属实 | `src/common/autoTicket/buyTicket/{jinyi,h5ume,fenghuang,sfc,lma,ume,wanda,chenxing}/offerManage.js` 均引用 `memberPriceService` |
| 4 | 仅金逸接入出票价格核对（P0-3） | 属实 | `src/common/autoTicket/buyTicket/jinyi/buyTicket.js:394`（全仓库唯一调用 `verifyMemberPriceAtTicket`） |
| 5 | L1 key 含 sessionId / cardParam / hallName / areaInfo / ticketNum / day | 属实 | `src/common/core/memberPriceService.js:373-398` |
| 6 | 出票核对按 `actualTotalPrice / ticketNum` 与报价单价比对 | 属实 | `src/common/core/memberPriceService.js:839-886` |
| 7 | 需审计手工/锁座入口是否经过 gate（P0-1） | 属实，且可确证缺口 | 全仓库仅两处调用 `acquireOfferAppGateSlot`：`src/common/core/BaseOfferQueue.js:1129`（释放 `:1271`）、`src/common/core/BaseTicketQueue.js:596`（释放 `:612`）。锁座队列走 `src/common/autoTicket/lockSeatQueue.js:33,58` 的 `lockSeatCommonHandle`，不经过 gate |
| 8 | 报价 gate 异常时放行 | 属实（原稿未提） | `src/common/core/BaseOfferQueue.js:606-609`（catch 后返回 null，放行） |
| 9 | 平台拉单水位线为进程内变量、不持久化 | 属实 | `src/common/platform/queues/LierenOfferQueue.js:25-38` |
| 10 | 报价拉单与待出票拉单都按平台启动 | 属实 | `src/common/queueRestore.js:85-162`（`platNames` 启动报价队列 + 拉单队列；`appNames` 启动出票队列）；`src/common/core/BaseOrderFetcher.js:29-80` |
| 11 | 登录列表存于 localStorage，按 `link_user_id` 过滤 | 属实 | `src/utils/utils.js:694-714` |
| 12 | 登录选择无平台维度 | 属实 | `src/common/autoTicket/buyTicket/common/loginHelper.js:21-56`（按 app_name 过滤 + `first`/手机号排序） |
| 13 | 平台凭据来自当前用户 `userInfo`，每平台单 token | 属实 | `src/utils/http/lieren-request.js:36-48`（AK/SK 取自 `tokens.userInfo`）、`src/store/platTokens.js:16-22` |
| 14 | `offer_metric_quote` 已有 `api_calls`/阶段耗时/`err_type`/`session_hash`/`card_param_hash` | 属实（原稿 P0-8 表述不准） | `doc/sql/2026-12-15-offer-metric-tables.sql:27-48`、`auto-ticket-service/api/offerMetric.js:5-44` |
| 15 | 客户端实际只上报少数字段，`api_call_count` 写死 `null` | 属实 | `src/common/core/BaseOfferPrice.js:473-502`（`:501` 为 `api_call_count: null`） |
| 16 | 部分系列客户端直连影院域名，部分经服务端代理 | 属实（原稿未区分） | 直连：`src/utils/http/jinyiUrl.js:49`、`src/utils/http/sfc-request.js:143`、`src/utils/http/ume-request.js:31-32`；代理：`auto-ticket-service/routes/index.js:19-22`、`auto-ticket-service/app.js:104-111` |
| 17 | 服务端代理层有 socket 约束 | **部分属实（本文初版表述过强，已修正）** | 代理 agent 为**每请求新建、请求结束后销毁**（`auto-ticket-service/middlewares/proxyFactory.js:226` 声明、`:295-300` 创建 `maxSockets:1`、`:421-423` 销毁），**不构成跨请求并发上限**；真正的跨请求约束是直连共享 agent 每 host 50（`auto-ticket-service/controllers/httpAgent.js:29`）与代理 IP 池/换 IP 冷却/请求预算（`auto-ticket-service/middlewares/proxyFactory.js:227-244`） |
| 18 | MySQL 连接池 20 / 排队上限 100 | 属实 | `auto-ticket-service/controllers/mysqlConfig.js:10-14` |

---

## 3. 核心质疑

### Q1（最高优先级）并发=1 的吞吐与饥饿未量化，也没有兜底

> **状态：已采纳（部分修正）** — 回应文件 §2-Q1 接受容量验证、等待上限/过期放弃、fail-closed；修正两点：① 并发=1 是业务要求，不因 `MAX_LIMIT=8` 自行放宽，容量不足由业务决定降级或放宽；② 并发=1 下不存在并行预留槽位，本文初版建议的 `ticketReserveSlots` 不适用，改为出票占用监控 + deadline 优先 + 等待上限/aging。

原稿把“每个 app_name 并发=1”当作既定结论，但缺少回答“这个 app_name 每分钟来多少单、每单平均占多久”的数据。

- **容量上限 = 1 / 平均服务时间**。报价长尾 30～70 秒（原稿背景数据）。若某热门 app_name 平均 5 秒/单，容量约 12 单/分钟；全局峰值 492 单/分钟分布在 60 个 app_name 上，分布必然倾斜，热门 app_name 可能直接排队爆掉。
- **出票优先 = 报价饥饿**：出票 `priority=-Infinity` 会插到所有等待者之前，而出票是长流程（锁座→支付→上传取票码）。一笔出票占用 gate 期间，该 app_name 下所有平台的报价全部排队。出票量虽低（193 笔/日），但单笔时长未采集。
- **无过期放弃与准入控制**：等待队列按 `offer_end_time` 排序，但没有“剩余时间不足以完成报价就丢弃/降级”的逻辑，也没有等待上限。gate 打满后订单会在排队中过期，表现为“莫名丢单”，原稿验收清单没有这一项。
- **on 模式 fail-open**：获取 gate 异常时直接放行（证据 #8），串行保证会静默失效。

必须补：

1. observe 阶段产出 per-app_name 的到达率（峰值单/分钟）、服务时间分布（p50/p95）、`gate_wait_ms` 分布、排队过期率、出票占用 gate 的时长占比；
2. 给出开启 `on` 的准入阈值（建议：排队过期率、`gate_wait_ms` p95 占剩余报价时间比例、`observeExceeded` 比例；具体数值需业务确认）；
3. 给出超限降级策略与回滚开关，由业务拍板（放弃低价值订单 / 放宽该 app_name 并发 / 报价与出票分 gate + 登录级互斥；**不默认自行调大并发**）；
4. `on` 模式改为 fail-closed 或至少告警。

> 注：`offerAppGate` 的 `MAX_LIMIT` 为 8 仅说明代码允许 1～8；本阶段业务要求并发=1，是否放宽由业务决定，不作为默认方案。

### Q2 “一个 app_type 一个进程”缺两个前置

> **状态：已采纳** — 回应文件 §2-Q2 确认单例锁与 userData 隔离是多实例前置条件，并要求实测每台机器多实例的内存/CPU。

- **Electron 单例锁**：`electron/main/index.ts:45-46` 调用 `requestSingleInstanceLock()`，失败即退出。多开必须先改（解除锁或按实例隔离）。
- **userData 隔离**：以下状态都在同一份本地存储/内存里，多实例共用会互相覆盖：
  - 登录列表 `localStorage.loginInfoList`（证据 #11）；
  - 平台规则表 `platOfferRuleTable`（`src/common/queueRestore.js:4` 注释，`startQueues` 从中取 `platToken`）；
  - 队列启动快照 `SNAPSHOT_KEY`（`src/common/queueRestore.js:64`）；
  - `platTokens` store（reload 后为空，需写回，`src/common/queueRestore.js:111-113`）。
- 原稿 4.3 的本机配置模型缺少“实例标识 / app_type 绑定 / userData 目录”这一层。
- 好消息：出票队列已支持按 `appNames` 启动（证据 #10），这部分改造小；需要新增的是平台拉单归属与 app_type 过滤。

### Q3 拉单放大被低估一半

> **状态：已采纳并修正口径** — 回应文件 §2-Q3 接受放大问题，并把设计明确为“每设备每平台唯一拉单 owner + 本机按 app_type 分发、不跨机器分发”，不再保留“每个 app_type 进程各自拉单”的解释。

原稿 4.1 写的是“各平台拉单 → 按本机 active_app_types 过滤”，即每个进程都拉全平台再过滤。由此产生：

- 同一平台账号被本机 N 个进程同时拉单；
- 拉单水位线是进程内变量、不持久化（证据 #9），各进程各算各的 → 重复拉取；
- 报价拉单与待出票拉单都受影响（证据 #10），不只是报价；
- 平台侧限流/风控风险随进程数线性上升。

原稿第 5 节只提到“两机同平台账号都拉单”，未提“同机多进程同账号”这个更大的放大源。

**已定口径（回应文件 §2-Q3）**：每台设备、每个平台只有一个拉单 owner 实例（专用拉单进程，或一个指定实例作为 owner）；owner 拉回订单后在本机按 app_type 分发；不跨机器分发；不再让每个 app_type 进程各自启动同一平台的 fetcher。

仍待定义的落地项（两份文档均未定义）：

1. owner → 其他 app_type 进程的本机分发机制：IPC 通道、ACK/重试、owner 崩溃时订单去向、去重键。现有出票派发是进程内 `CustomEvent`（`src/common/core/BaseTicketQueue.js:188-199`），跨进程需新机制；
2. 拉回但不属于本机 `activeAppTypes` 的订单如何处理（丢弃并记录/上报），否则会静默丢单；
3. 跨机器重复拉单仍然存在（每机一个 owner）：需校验两机拉单账号配置是否相同，避免同账号双机拉单；
4. owner 重启后的重复拉单与报价去重：`handledOrders` 为进程内 Map（`src/common/core/BaseOfferQueue.js:82`），重启即空；水位线是否持久化需决定。

### Q4 平台多账号是改造项，不是配置项

> **状态：已采纳** — 回应文件 §2-Q4 接受“多账号是改造项”，并前置平台能力 POC（两账号是否看到同一批订单、未拉单账号能否报价/提交、省平台权限差异）；POC 通过前不承诺“主号拉单 + 双号报价”可用。

- 平台凭据来自当前登录用户的 `userInfo`（证据 #13），“同平台 2 个账号”实质是两个系统用户各自持有凭据；
- `platTokens` 是单例 store、每平台一个 token；
- 要在**同一进程内**做到“主号拉单、双号报价”，需要：store 支持多账号、请求层按账号注入凭据、adapter 按账号实例化、报价记录带 `platform_account`；
- **未验证**：未拉单的账号能否凭订单号报价（平台能力假设）。若不能，“拉单只用 1 个账号 + 双号报价”不成立。

原稿 P0-4 只写“增加本机运行配置”，低估了实现成本与该平台能力假设。

### Q5 双活防护不应推到“后续优化”

> **状态：部分接受** — 回应文件 §2-Q5 同意本期做最小机制（实例归属/心跳表 + 启动冲突校验 + 约 30 秒心跳），不做完整自动 HA；接管以归属状态为准。

原稿 4.10 把手工 runbook 作为本期方案，心跳/归属放到后续。但接管时旧机可能仍在用同一 session 做写操作，风险由人工纪律承担。

建议本期加最小实现：一张实例归属表 + 启动时归属冲突校验 + 每 30 秒心跳。成本低，能把“防双活”从纪律变成机制。

### Q6 机器与出口集中后的副作用（原稿未提）

> **状态：已采纳** — 回应文件 §2-Q6 接受出口 IP 集中、代理层约束、主机资源实测、登录失效运营流程为必须监控/压测项。

- 两台机器承载全部直连系列（证据 #16：金逸/SFC/UME 走客户端出口），出口 IP 集中度上升，风控爆炸半径变大；
- 每台约 4 个 Electron 实例的内存/CPU 未估算；
- 60 个 app_name / 105 条登录的失效维护集中到两台机器，缺运营流程（谁在何时补登录、失效告警如何闭环）。

### Q7 埋点缺口需拆成两类（原稿 P0-8 表述不准）

> **状态：已采纳** — 回应文件 §2-Q7 接受两类拆分；主文档 P0-8 已按此改写（`final-architecture-review.md:178`）。

| 类别 | 内容 |
|---|---|
| 表结构/白名单**已有**，客户端未上报 | `api_calls`、`api_call_count`、各阶段耗时、`err_type`、`session_hash`、`card_param_hash` 等（证据 #14、#15） |
| 表结构/白名单**需新增** | `failure_stage`、`key_hash`、`offer_type`、`offer_rule_id`、`ticket_num`、`price_policy`、`device_id`、`config_version`、`gate_hold_ms`、`l0_shadow_same`、`l0_shadow_diff`、`cache_miss_reason` |
| 客户端需补上报 | 上述已有列的取值（含 `api_call_count`，当前写死 `null`） |

不拆分会导致整改工作量被低估（误以为只要改表）。

### Q8 名额假设应改为硬约束

> **状态：已采纳** — 回应文件 §2-Q8 改为默认安全策略：名额敏感系列不缓存最终价（或只缓存基础价），无法拆分则保持 shadow/实时；“无外部渠道消耗”降级为业务确认后才可放宽的条件。

原稿 1.2-7 把“所有使用该卡的流量都在同机同进程且无外部渠道消耗”作为假设。但同一张卡完全可能被官方 App、线下或其他系统消耗，且两机接管会切换进程。

建议改为默认安全策略：**名额敏感系列一律不缓存最终价（或只缓存基础价）**，把“业务确认无外部消耗”作为可放宽条件，而不是前提。

### Q9 服务端出口层约束不因“客户端执行”而消失

> **状态：已采纳（本文初版表述已修正）** — 见证据 #17：代理 agent 为每请求新建并销毁，`maxSockets: 1` **不构成跨请求并发上限**；代理层真正的约束是代理 IP 池、换 IP 冷却与请求预算。

走服务端代理的系列（凤凰 / H5UME / 卢米埃 / 辰星 / 万达 / 猎人）受代理 IP 池与请求预算约束，直连路径受共享 agent 每 host 50 约束（证据 #17）；两台机器集中后，直连系列的出口 IP 集中度上升（Q6）。代理层的实际并发容量需压测确认，不应预先断言为瓶颈。

---

## 4. 修订后的目标架构（增量）

在原稿第 4 节基础上补充以下四点，其余（分层职责、缓存边界、失效顺序、全系列核对、灰度流程）沿用原稿。

### 4.1 实例模型

```text
设备（deviceId）
 └─ 实例（instanceId + appType + 独立 userData 目录）
     ├─ 平台拉单（按 pullOwner 归属，避免同账号多进程拉单）
     ├─ app_name gate（并发默认 1，带容量准入与过期放弃）
     ├─ 本地 L0/L1 缓存（进程内）
     └─ 心跳/归属上报（防双活）
```

### 4.2 拉单归属

- **已定口径**：每台设备、每个平台唯一拉单 owner 实例（专用拉单进程，或一个指定实例作为 owner）；不再由每个 app_type 进程各自启动同一平台的 fetcher；
- owner 拉回订单后在本机按 app_type 分发（跨进程 IPC，不经服务端，不跨机器）；
- 水位线由 owner 独占；是否持久化需决定（不持久化则 owner 重启会重复拉单，需依赖平台订单状态/本地状态兜底）；
- 待定义：分发通道与 ACK/重试、owner 崩溃时订单去向、不属于本机 `activeAppTypes` 的订单处理、跨机器重复拉单与两机拉单账号配置校验（见 Q3）。

### 4.3 app_name gate 策略

- 并发固定 1（业务要求，不因 `MAX_LIMIT=8` 自行放宽），**开启前必须满足容量准入阈值**（Q1）；
- 等待队列保留按 `offer_end_time` 排序，新增：等待上限、剩余时间不足则放弃（记录放弃原因）、aging；
- 出票优先保留；**并发=1 下不设并行预留槽位**（初版 `ticketReserveSlots` 已废弃），改为监控出票占用 gate 的时长与占比，必要时由业务评估是否放宽；
- `on` 模式 fail-closed（被拒后的订单去向——重试队列 / 丢弃 / 写记录——需定义），或至少 fail-open 时告警；
- 覆盖入口必须包含：自动报价、锁座、提交、出票、手工报价/锁座/换座/重新出票。

### 4.4 失效顺序与缓存边界

沿用原稿 4.6/4.7：出票成功 → 在 gate 持有期内完成缓存失效与额度更新 → 持久化出票记录 → 再释放 gate；失败/超时不失效成功缓存。名额敏感系列不缓存最终价（Q8）。

### 4.5 双活防护

实例启动时向服务端登记归属并校验冲突，运行期心跳；接管流程以服务端归属状态为准，而非人工口头确认。

---

## 5. 数据模型 / 配置 / 接口边界增量

### 5.1 本机配置（补充字段）

在原稿 4.3 的 JSON 基础上补充：

| 字段 | 说明 |
|---|---|
| `instanceId` | 实例标识（与 `deviceId` 组合唯一） |
| `appType` | 本实例唯一运行的 app_type |
| `userDataDir` | 实例独立 userData 目录（Q2） |
| `platforms.<plat>.pullOwner` | 本机该平台的拉单 owner 实例（Q3） |
| `gate.concurrency` | 默认 1 |
| `gate.maxWaitMs` | 等待上限 |
| `gate.expireDropEnabled` | 剩余时间不足是否放弃 |
| `gate.agingEnabled` | 等待队列 aging（避免长等待者饥饿） |
| `gate.ticketHoldMonitor` | 出票占用 gate 时长监控（并发=1 下不设预留槽位） |
| `gate.failClosed` | on 模式异常是否拒绝放行 |
| `capacityGuard` | 开启 `on` 的准入阈值（Q1） |
| `configVersion` / `checksum` | 原稿已有，保留 |

> 并发固定为 1。本文初版曾建议 `gate.ticketReserveSlots`，经回应文件指出与并发=1 冲突，已删除。

### 5.2 服务端最小新增

- 实例归属/心跳表：`device_id`、`instance_id`、`app_type`、`pid`、`status`、`last_heartbeat`、`config_version`；
- `offer_metric_quote` 缺列增量（Q7）；
- 指标上报接口白名单同步增量；
- **不新增**：中央执行器、共享价格缓存、登录租约池、跨机订单分发。

### 5.3 明确不做（沿用原稿）

负缓存/超限失败缓存、共享缓存表、服务端集中执行、平台账号级跨机限流（本期观察）。

---

## 6. 分阶段计划与验收指标（修订）

### 阶段 0：前置（不改报价行为）

1. 解除/参数化单例锁，实例独立 userData，实例配置（Q2）；
2. 实现拉单 owner + 本机分发，并确定水位线持久化与重复拉单兜底（Q3）；
3. 平台双账号能力 POC：两账号是否看到同一批订单、未拉单账号能否报价/提交、省平台权限差异（Q4）；
4. gate `observe` 采集 per-app_name 容量数据（Q1）；
5. 实例归属/心跳（Q5）；
6. 埋点：先补客户端上报已有列，再做 DDL/白名单增量（Q7）；
7. 名额型优惠默认安全策略确认（Q8）。

### 阶段 1：P0 修复（gate 仍 observe）

1. gate 覆盖全入口（报价/锁座/提交/出票/手工）（证据 #7）；
2. 出票成功在 gate 内完成缓存失效（证据 #2）；
3. 8 系列出票核对接入；
4. 名额敏感不缓存最终价（Q8）；
5. `on` 模式 fail-closed（证据 #8）；
6. 等待上限 / 过期放弃 / aging，并定义“放弃”与 fail-closed 被拒后的订单去向（Q1）。

### 阶段 2：按 app_name 灰度 `on`

- 满足准入阈值后逐个 app_name 开启；保留回滚开关；
- 观察排队过期率、`gate_wait_ms`、出票成功率、超时率。

### 阶段 3：缓存灰度 `on`

- L1 TTL 300 秒（L0 暂留 90 秒）；逐系列 `shadow → on`；`ticket_num` 逐系列验证后再决定是否移出 key。

### 验收指标（阈值待业务确认）

| 指标 | 来源 | 阶段 |
|---|---|---|
| per-app_name 到达率 / 服务时间 p50、p95 | gate observe + 埋点 | 阶段 0 |
| `gate_wait_ms` p95、等待队列长度峰值 | gate 统计 | 阶段 0～2 |
| 排队过期率（排队中过报价截止） | 新增埋点 | 阶段 1～2 |
| `observeExceeded` 比例 | gate 统计 | 阶段 0 |
| 出票占用 gate 时长占比 | 出票耗时埋点 | 阶段 0～2 |
| 出票成功率 / 报价成功率 / 超时率 | 现有记录 | 全阶段 |
| shadow diff、ticket 核对 diff | `offer_metric_*` | 阶段 2～3 |
| 缓存命中率（按 app_type/app_name） | 埋点 | 阶段 3 |
| 实例归属冲突次数、心跳中断次数 | 服务端 | 全阶段 |

---

## 7. 待验证问题

### 7.1 需实测/数据

1. 各 app_name 的订单到达率分布（峰值单/分钟）与报价服务时间分布；
2. 出票单笔占用时长分布；
3. 两台 Windows 主机的规格与单实例内存/CPU 占用；
4. 平台拉单接口的限流阈值与同账号并发拉单的实际表现。

### 7.2 需业务确认

5. 会员卡限票数优惠是否确实无外部渠道消耗（含官方 App、线下、其他系统）；
6. 出票核对在提交前发现 diff 时，是否允许阻断/重新取价；
7. gate 排队过期的可接受比例、是否允许放弃低价值订单；
8. 各系列 `real_member_price` 费用口径是否沿用；
9. 会员日特惠的日期判定与是否含名额限制。

### 7.3 需平台侧确认

10. 未拉单的账号能否凭订单号报价（决定“单账号拉单 + 双账号报价”是否成立）；
11. 省平台双拉单账号的订单集是否真有差异、限时单权限状态能否从接口读取。

### 7.4 需代码核对（本文未核）

12. `offerTimeoutGuardMode` 的实现细节与启用影响；
13. 手工入口（手动报价/换座/重新出票）是否已全部枚举，本文仅确认 gate 调用点只有两处。

---

## 8. 本文未核实、不作结论的事项

- 原稿 2.2 中“超时配置字符串数值化问题已修复”未核对；
- 原稿 1.3 的省平台限时单规则未核对平台侧口径；
- 原稿第 5 节的吞吐数字沿用其来源，本文未重新查询生产数据；
- 服务端 Redis/MySQL 是否同机混部仅由默认配置推断（环境变量可覆盖），未确认实际部署。

---

## 9. 采纳状态汇总（对应 review-response-and-revisions.md）

| 质疑 | 状态 | 本文相应调整 |
|---|---|---|
| Q1 容量/饥饿/准入 | 已采纳（部分修正） | 明确并发=1 为业务要求、不自行放宽；删除 `ticketReserveSlots`，改为出票占用监控 + deadline 优先 + 等待上限/aging；降级策略改为业务拍板 |
| Q2 单例锁与 userData 隔离 | 已采纳 | 无修改 |
| Q3 拉单放大 | 已采纳并修正口径 | 候选三选一改为已定 owner 口径；补充 4 项待定义落地项 |
| Q4 平台多账号 | 已采纳 | 阶段 0 增加平台能力 POC |
| Q5 双活防护 | 部分接受 | 本期最小机制（归属表 + 启动校验 + 心跳），不做完整自动 HA |
| Q6 机器/出口/运营 | 已采纳 | 无修改 |
| Q7 埋点拆分 | 已采纳 | 阶段 0 拆为“先补客户端上报、再补 schema/白名单” |
| Q8 名额默认安全策略 | 已采纳 | 无修改 |
| Q9 代理层约束 | 已采纳（本文表述已修正） | 证据 #17 与 Q9 改为“代理 agent 每请求新建并销毁，不构成跨请求上限”；约束改为代理 IP 池/换 IP 冷却/请求预算 + 直连每 host 50 |
| 证据 #17 | 已修正 | 同上 |

### 9.1 两份文档一致性（已按方案 B 合并，2026-12-16）

主文档 `final-architecture-review.md` 已并入本评审与回应文件的修订，原先不一致之处已消除：

| 位置 | 合并后的内容 |
|---|---|
| 头部 | 增加修订记录，并链接本文与回应文件 |
| 1.2 约束 1 | 改为“每设备每平台唯一拉单 owner + 本机按 app_type 分发”，并要求非本机 active app_type 订单丢弃并记录 |
| 1.2 约束 7 | 名额由“前提假设”改为“默认安全策略”，业务确认后才可放宽 |
| 1.2 约束 9～11（新增） | 多实例前置（单例锁 / 独立 userData）、并发=1 需容量准入与等待控制、平台多账号需 POC |
| 3.1 P0-6 / P0-8 | 名额改为默认不缓存；埋点拆为“补客户端上报 / 补 schema” |
| 3.1 P0-9～P0-12（新增） | 多实例前置、拉单 owner、双活最小机制、平台双账号 POC |
| 3.3 P2 | 双活由“手工 runbook”改为“本期最小实例归属/心跳机制” |
| 4.1 架构图 | 拉单行改为“每平台唯一拉单 owner → 本机按 app_type 分发” |
| 4.2 分层职责 | 新增拉单 owner 层；设备/进程层补 userData 与心跳归属 |
| 4.3 本机配置 | 新增 `instanceId` / `appType` / `userDataDir` / `pullOwner` / `gate.maxWaitMs` / `expireDropEnabled` / `agingEnabled` / `failClosed` / `ticketHoldMonitor` / `capacityGuard`；注明不设 `ticketReserveSlots` |
| 4.4 平台拉单与报价账号 | 补 owner 口径与 3 项待定义落地项；多账号报价标注需 POC |
| 4.6 gate | 补覆盖缺口（锁座不经过 gate）、fail-open、缺等待上限/过期放弃/aging、缺容量准入；灰度改为“达阈值后再 on” |
| 4.7.3 优惠处理 | 名额行改为默认不缓存最终价 |
| 4.10 双活 | 改为本期最小机制（归属表 + 启动校验 + 约 30 秒心跳） |
| 5 容量与服务端影响 | 拉单量口径改为 owner；新增代理层准确表述（代理 agent 每请求新建销毁，`maxSockets:1` 非跨请求上限）与主机资源/运营项 |
| 6 优先级 | 新增“第 0 批：前置验证与环境隔离”；第 1/2/3 批同步 |
| 7 验收清单 | 四个小节均补充对应验收项 |
| 8 待确认 | 新增第 11～13 项（多账号 POC、gate 阈值与降级、最小双活与拉单分发实现） |
