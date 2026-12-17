# 技术架构现状

> R5 增加渲染进程 owner 续期、拉单失败守护及四实例会话核验。平台账号改按设备下发，配置整页校验后生效。生产 b055574 尚需部署 R5 增量。

> 本文档描述**当前**的技术架构。发生变化时直接覆盖更新对应小节，不要在本文件内堆叠历史版本——历史请查 `doc/changes/`。
>
> 最后全面校订日期：**2026-11-30**（首次打底 + 18份平台/影院现状文档交叉核实后修正，核对了 `src/common/` 源码结构、`doc/方案A-核心重构详细设计.md`、`doc/各系列影院报价出票逻辑梳理文档.md`、`doc/plans/2026-07-13-报价调度全链路深度分析.md`，以及对全部10个平台、8个影院系列的逐一代码核实）

## 1. 技术栈

- 前端：Vue 3 + Electron（基于 [vue-pure-admin](https://github.com/xiaoxian521/pure-admin-thin) 脚手架）
- 后端配套：`auto-ticket-service/`（独立项目，另有自己的 `CLAUDE.md`）
- 构建：Vite + electron-builder
- 测试：Jest（`src/common/tests/`，命名 `*.test.js`）

## 2. 核心业务域：两条交叉的产品线

本系统管理多个票务平台的自动化报价和出票流程，架构上分为**两层**，各自独立扩展：

```
┌──────────────────────────────────────────────────┐
│   票务平台层（Platform）── 拉单 + 报价              │
│   猎人/省APP/芒果/蚂蚁/洋葱/影划算/商展/哈哈/守兔/麻花    │
│   职责：从平台拉待报价订单 → 匹配报价规则 → 提交报价      │
│   代码位置：src/common/platform/                   │
└──────────────────────────┬─────────────────────────┘
                           │ 订单中的 app_name 决定走哪个影院系列
                           ▼
┌──────────────────────────────────────────────────┐
│   影院系列层（Cinema）── 报价（辅助） + 出票          │
│   万达 / SFC(乐影) / UME / H5UME / LMA / 辰星 / 凤凰 / 金逸│
│   职责：登录影院系统 → 计算报价 → 选座锁座 → 获取取票码   │
│   代码位置：src/common/autoTicket/buyTicket/        │
└──────────────────────────────────────────────────┘
```

**重构落地程度（已逐平台代码核实，修正了早期的笼统推测）**：平台层 11 个平台（CLAUDE.md 列出10个，另有一个被遗漏未写入CLAUDE.md的"票圣/PiaoSheng"，详见 `platforms/piaosheng.md`）中，**报价/拉单层**的模板方法复用程度普遍良好——猎人、哈哈、麻花、省APP、芒果、蚂蚁、洋葱、影划算（至少8个已核实）均是真实继承 `BaseOfferQueue`/`BasePlatformAdapter` 并只实现平台特有的 `fetchOrders()`/`fetchOrderList()` 等必需方法，核心调度/去重/证据采集逻辑全部复用基类，并非"占位继承+整段旧代码搬移"。

**出票阶段（当前已接入平台适配器）**：`BaseBuyTicket` 与各影院系列的 `orderManage` 通过 `PlatformFactory` 取得平台适配器，确认接单/解锁/提交取票码/转单/申请换座由适配器执行（T0-6 起按订单 `platform_account` 取账号适配器视图，全流程使用中标账号凭据）；`src/common/autoTicket/buyTicket/platManage.js` 的旧 `PlatCommon` 类仍被部分类构造，但已不承担上述平台侧操作，属待清理旧代码。

另外**商展（Shangzhan）平台已停用**：`PlatformFactory.js` 中的注册已被注释，不再接入报价，但队列/抓取器代码未清理，属"入口已禁用、代码未删除"的中间态。影院系列层（7 个系列：SFC/UME/H5UME/LMA/辰星/凤凰/金逸，均已逐一核实）相对成熟；万达正在开发中，核心出票链路已完整实现并正式接入策略工厂；【再次核实修正，2026-11-30】后端城市映射能力（service/路由/定时任务三层）经二次核实已完整落地并挂载运行，并非最初判断的"未落地"（详见 `cinemas/wanda.md`）。

### 2.1 单活架构改造现状（第 0 批 + 第 1 批 T1-1～T1-7，2026-12-17）

- **运行配置**：`src/store/runConfig.js` 已接入启动拉取/60 秒轮询/本地快照兜底/版本回执/指令分发；配置页 `/set/runConfig`；配置中心 DDL 待统一执行。**未改任何字典值**。
- **配置增量**：同一发布版本整批下发，回滚到未发布时移除本地覆盖。事务内发现草稿已变化时拒绝发布。
- **实例身份与互斥**：同机共享设备号独占创建。实例和 owner 先写完整目录再原子发布，竞争者独占复核陈旧锁。owner 心跳原子更新，发布与分发前验证身份。
- **拉单异常**：部分账号失败保留成功侧，全部失败上抛，猎人失败不推进本轮水位。按平台及列表方法分别批量 ACK。JSONL 写失败报错并从磁盘重建，压缩保留相关回执。
- **拉单 owner（T0-5）**：主进程 `electron/main/pullOwnerHub.ts` 维护每设备每平台唯一 owner（锁+心跳+JSONL+租约/ACK）；渲染层只包装适配器 3 个列表方法（`fetchOrderList` / `fetchTicketOrderList` / `fetchStayConfirmList`），22 个队列/拉单器子类未改；`pullOwnerMode = off（默认）/observe/on`。
- **平台双账号（T0-6）**：`src/store/platTokens.js` 增加按平台→账号的凭据缓存（旧单账号字段保留）；`src/common/core/platformAccounts/` 负责账号配置读取、凭据加载、请求上下文（axios `config.__platformAccount`）、本机报价台账与待出票归属 claim；请求拦截器按账号注入凭据。`BaseOfferQueue` 按 `quoteAccounts` 逐账号报价并写 `offer_record.platform_account`；`adapterWrapper` 按 `quotePullAccounts` / `ticketPullAccounts` 分别拉单并分发 `pullAccount`；`BaseTicketQueue.handleNewOrder` 统一做待出票跨账号去重与中标账号归属判定（旧 claim 须有真实拉单来源或由新拉单印证。按真实待出票拉单账号认领，双账号配置的单一来源可立即出票。同单双来源或双账号无可靠来源时跳过并告警，报价和 is_deal 仅供排查）。`BaseBuyTicket` 用中标账号适配器视图完成平台侧全流程；`ticket_record` 同步写 `platform_account`（缺列自动降级）。**未配置账号时回退当前登录账号单账号**；新增 `/runConfig/platformAccounts` 只读接口与 3 张表可空列脚本均待部署/执行。
- **T1-1-gate入口**：新增 `src/common/core/appGateEntry.js`，报价、提交、出票、重出、换座及辅助锁座按 `app_name` 共用入口（等待不计入报价预算，`on` 超时后未结算任务继续持有租约）。运行配置优先于字典，`on` 对参与者固定并发 1；`offerAppGateTicketEnabled` 默认 `true`（出票优先级 `-Infinity` 优先），`false` 时自动/手工出票、重出、换座及其嵌套锁座合法直通不占租约、可与报价并行，报价和独立锁座仍参与；`observe` 不阻塞，`off` 直通。
- **T1-2 gate 等待控制**：observe 热切 on 后，旧租约释放按剩余活跃数唤醒等待者。on 申请时读取 gate.maxWaitMs（0 不限）、gate.expireDropEnabled（默认关闭，开启后按报价截止减 minOfferHandleEndTime，自动报价保留平台豁免）和 gate.agingEnabled（默认开启）。出票最高优先，普通任务等满 10 秒优先 FIFO，其余按截止排序。申请异常或无有效租约一律拒绝。超限、剩余时间不足、申请异常分别记 gate_wait_timeout、gate_offer_expired、gate_acquire_error。报价按账号写失败，出票保留防重并写失败转人工，换座取码返回失败事件，继续下一单。手工直调与独立锁座入口记录并抛错。
- **T1-3 出票成功失效**：八系列按原支付条件更新卡用量、余额和券库存，BaseBuyTicket 返回前等待结算。BaseTicketQueue 收到成功后清目标 app_name 的旧取价缓存与会员价 L0/L1，等待记录写入并标记 ticketed 后释放。直调与出票绕过同样失效。会员价在途请求按影院代次隔离。普通失败或超时不清，已确认同上下文 diff 独立立即清该影院会员价缓存。
- **T1-4 八系列出票核对**：在现有出票作用域中调用 verifyTicketSettlement → verifyMemberPriceAtTicket。优先 seat_detail 逐座比对，明细不足时用 total_fallback。仅同上下文 diff 清目标影院会员价缓存，不重取、不重报、不阻断。会话、分区或规则不同记 context_changed，混区、缺证或无有效实付记 skipped。核对不新增请求，出票关闭参与时不申请租约。
- **T1-5 出票记录页一键清缓存**：严格按 T0-10 定稿，`memberPriceService.js` 导出 `clearMemberPriceCacheForApp` 与 `handleClearMemberPriceCacheCommand`，仅清除目标 `app_name` 的 L0+L1 全部 key（`clearedCount = removedL1 + removedL0`），不动其他 `app_name`、旧 `cinemaPriceCache`、字典缓存、核对摘要、gate 状态、登录、规则与台账；复用并补全 T1-3 代次隔离，防止旧在途回写、隔离新旧 generation Promise 且旧 `finally` 不误删新在途。`src/main.ts` 与 `src/views/login/index.vue` 均在 `runConfig().start()` 前注册处理器且隔离异常，复用既有 `run_command`/`run_command_ack` 与 `/runConfig/command/*`。`HistoryTicketRecord.vue` 接入清缓存入口（预填 `app_name`、二次确认、调用 `clearMemberPriceCacheByCommand`），`/set/runConfig` 保留清缓存指令 tab 并明确 `status=1` 为「活跃实例已回执」且直接展示 `ok / failed / skipped` 统计与明细。
- **T1-6 超时守卫配置消费与监控**：新增 `src/common/core/offerTimeoutGuard.js`，`BaseOfferQueue` 与 `BaseOfferPrice` 接入 `runConfig` 覆盖消费 `offerTimeoutGuardMode`、`offerTimeoutGuardApps`、`offerSubmitReserveMs`、`offerHandleTimeout`（优先级 `runConfig > sys_dict > 默认 off`，平台硬编码如麻花 120s 最高，不改字典、不硬编码全局 `on`）。开启且命中名单后，预算从 `orderHandleStartAt` 起算，覆盖入口前、全系列 `BaseOfferPrice` 三阶段与金逸取价循环（保留 `err_type=13` 与 `failure_stage="timeout_guard"`）及提交前防线；纯内存维护全局与单 `app_name` 监控统计（拦截量/拦截率/成功率/超时率/提交失败率/reserve 触发/落库缺失异常）并内置 §9.12 回滚判据评估与三步热止血支持。真实配置发布、真实 `on` 与线上监控待验收。
- **T1-7 gate 指标与埋点接入**：在 T0-7 / T0-9 / T1-2 基础上彻底隔离真实等待与 `observe`/合法绕过：`offerAppGate.js` 仅在 `on` 模式写入 `gateWaitMs`、`waitOver5s`、`gateWaitRemainingRatio` 与 `queueExpired`（`observe` 租约 `waitedMs=null`，且 `observeExceededRate` 与 `queueExpiredRate`/`waitOver5sRate` 分母分别取 `observeArrivals` / `onArrivals`），按 `app_name` 输出 `gate_wait_ms`、`gate_hold_ms`（含 `gateHoldByKind.{offer,ticket,lock}`）、`preempt_count`、`rejected`（含 `gate_acquire_error`）、`rejectedByKind`、`abandonReasons`（含 `gate_post_wait_expired`）与 `bypassed.ticket`（合法绕过独立计数不污染到达/等待/持有）；消费 `observe.gateStatsEnabled`、`gate.ticketHoldMonitor`、`observe.metricsEnabled`。`offerMetricRuntime.js`、`BaseOfferQueue.js`、`BaseOfferPrice.js`、`BaseTicketQueue.js` 与 `constant.js` 对齐既有 `offer_metric_quote` 白名单（零新增 SQL/服务端改动），补齐门控拒绝、等待后过期跳过、前置超时守卫拦截与直调手工报价埋点（仅 `on` 填 `gate_wait_ms`，仅 `on`/`observe` 填 `gate_hold_ms`，测试单不入生产埋点）以及出票耗时日志中的 gate 字段。真实落库与线上观测待验收。
- **双机专用构建（R4 基线）**：仅 `DUAL_RUN=1` 启用（独立模块 `dualPolicy.js` / `dualRun.js` / `dualAudit.js` / `dualSession.js` / `validationQueues.js` 与 `ValidationPanel.vue`，旧页拆至 `LegacyQueueManage.vue` 且不打入专用包），登录后直达专用极简启停页；使用服务端新增 opt-in 多会话接口（`POST /users/sessionLogin` / `POST /users/sessionLogout`，`auto-ticket-service dev @ b055574` + `user_session` 表，不影响老客户端 `users.token`），401 与登出严格隔离至当前窗口；暂停、异常与 `checkOnly` 预检结束自动释放本窗口持有的 `mayi`/`mangguo` owner 锁，运行守护每 6 秒复核归属以防同机另一窗口静默停单并在技术核对区展示实时 `当前归属`；完成双机预检后纯 `{"*":"*"}` 使用同角色本影院全部有效主号，显式及混合表保留用户交集，仅开放 `mayi`/`mangguo`；四系列按券型+库存降序+基础序位重排；凤凰持卡会员价优先使用持卡登录并对齐缓存键；全链路拦截猎人规则写入、禁用旧快照/崩溃自启并在客户端与服务端全日志通道完成脱敏。生产服务端部署、`user_session` DDL 和认证冒烟已完成，四窗实跑待验。见[实跑验证手册](../runbooks/2026-12-17-user9-user10-实跑验证手册.md)。
- **T1-1a-登录映射（普通构建）**：仅新客户端消费运行配置 `loginPlatformMap`（默认 `{"*":"*"}` 保持原共享实例行为，不改服务端登录可见性）。按 `app_name` 解析映射（精确平台优先于 `*`），基于 `login_record.id` 严格匹配，显式无匹配/非法配置/缺失稳定 `id` 均 fail-closed 并提示；受限订单通过 `createOrderCinemaApi` / `bindOrderCinemaApi` 使用独立隔离影院 API 实例（含 4 系列延迟 manager 绑定及小号锁座隔离），覆盖报价、提交前复核、出票、换号、辅助锁座、手工入口及 8 系列真实请求拦截器与重试/刷新链路，不放宽原有用户隔离与 `need_unsplit_login` 语义。
- **gate 容量数据采集（T0-7，observe）**：`src/common/core/offerAppGate.js` 在获得/释放 lease 时按 `app_name` 采集到达次数/到达率、服务时长（`gateHoldMs`/`serviceMs`）p50/p95/max、等待时长（`gateWaitMs`）分位数、排队过期率、出票占用 gate 时长（当日/窗口占比）与并发/等待峰值；`getOfferAppGateCapacityStats(appName?)` 输出单 app/全部 app 指标，`getOfferAppGateStats()` 旧字段保留并带 `byApp`。报价 `BaseOfferQueue` 传 `kind=offer` / `deadlineAt=offer_end_time`，出票 `BaseTicketQueue` 传 `kind=ticket`；开关走运行配置 `observe.gateStatsEnabled`（默认 true）。采集不阻塞、不改优先级/并发/等待队列；observe 实际等待/过期为 0，on 采真实等待，拒绝计等待不计持有，rejected 分列超限与截止放弃，queueExpired 仅统计实际排队跨过报价截止。observe 的零等待、零过期、零队列峰值不能作为放量依据。D-02 要求真实 on 试点前先完成 observe 容量评估，按目标 app_name 配置正的 gate.maxWaitMs、过期放弃策略及准入和回滚阈值。默认等待上限 0、过期放弃关闭不代表达标。只选一个 app_name 实测 on 的等待、过期率、队列峰值、报价成功率与超时率，全部达标后才可扩大灰度，超限立即回滚。无 DDL/接口/字典变更。
- **双活人工 runbook（T0-8）**：两台 Windows 设备按 `activeAppTypes` 互斥分工，每个 `app_type` 仅一台设备一个实例运行；本轮不做自动接管。实例心跳/归属复用 `run_instance`（`runConfig.pull` 60 秒刷新 `last_seen_at`，10 分钟活跃窗口），同 `app_type` 多活跃实例在 `/runConfig/pull`/`/instances` 返回 `conflicts`，客户端配置页 warning 横幅 + console 告警 + `reportConflicts` 节流 10 分钟的 `logUpload` 留痕，**只告警不阻断启动/配置应用/业务**。人工接管硬闸门是确认旧机已停止写入（失联/心跳超时不等于停机），完整步骤/回切/冲突处置/演练记录见 [`doc/runbooks/2026-12-16-双活人工接管runbook.md`](../runbooks/2026-12-16-双活人工接管runbook.md)；离线接口级冲突演练 25 项通过，真实双机接管演练待本地维护窗口执行。无 DDL/接口/字典变更。
- **埋点补齐（T0-9）**：`BaseOfferPrice` 报价级埋点补报 `api_calls/api_call_count`（本次 managers 的 `appApi` Proxy 统计 `APP_API_OBJ` 方法调用，不改共享 API）、阶段耗时（`resolve_ms/price_calc_ms/card_list_ms/layout_ms/lock_ms`、`submit_ms=null`）、`err_type/failure_stage`、MD5 哈希（`session_hash/card_param_hash/key_hash`）、`offer_type/offer_rule_id/ticket_num/price_policy/device_id/config_version/cache_miss_reason`、`queue_wait_ms/gate_wait_ms/gate_hold_ms/gate_mode`；`l0_shadow_same/diff` 由 L0 shadow `onSource` 元信息逐单累计。`memberPriceService` 的 `onResult/onSource` 追加 `keyHash/cacheMissReason`（L0 含 `hit/same`），`verifyMemberPriceAtTicket` 支持 `verify_method`（优先 `seat_detail`，缺失回退 `total_fallback`，L1 shadow 为 `l1_shadow`）。服务端 `offerMetric.js` 白名单增 12 列 + `verify_method`，遇 `Unknown column` 逐列剔除重试（DDL 未执行仍写旧列）。新增 `doc/sql/2026-12-16-offer-metric-t0-9-columns.sql`（只写未执行）。

## 3. 核心基类（`src/common/core/`）

| 基类 | 职责 | 模板方法 | 子类必须实现 |
| --- | --- | --- | --- |
| `BasePlatformAdapter` | 平台适配器统一接口 | — | `fetchOrderList`、`submitOffer`、`unlockSeat`、`confirmOrder`、`submitTicketCode`、`transferOrder` |
| `BaseOfferQueue` | 报价队列公共逻辑（拉单循环、排队、并发控制、超时保护） | `start()` → `fetchOrders()` → `handleNewOrder()` → 调度器 `tryStartOne()` → `orderHandle()` | `getStayOfferList()`；部分平台（如猎人）还实现 `getRuleId()` |
| `BaseOfferPrice` | 报价计算公共逻辑 | `getEndOfferPrice()` | `initModules()`、`getEndMatchOfferRule()`、`calculateFinalPrice()` |
| `BaseTicketQueue` | 出票队列公共逻辑 | `start()` → `handleNewOrder()` → `orderHandle()` | — (历史上出票队列**未接入**平台适配器，见第6节技术债) |
| `BaseOrderFetcher` | 订单获取公共逻辑 | `start()` → `fetchOrders()` | `recordOrder` 等 |
| `BaseBuyTicket` | 影院出票逻辑公共基类 | `singleTicket()`：`getCinemaLoginInfo()` → `getOrderOfferRule()` → `checkOfferRuleRes()` → 平台解锁 → `oneClickBuyTicket()`（子类实现） | `initModules()`、`oneClickBuyTicket()` |

工厂：
- `PlatformFactory`（`src/common/factories/PlatformFactory.js`）：按平台名创建/缓存适配器实例
- `QueueFactory`（`src/common/factories/QueueFactory.js`）：按平台名创建报价队列，按影院标识创建出票队列

## 4. 目录结构约定

| 目录 | 内容 |
| --- | --- |
| `src/api/` | 各平台 API 模块 |
| `src/utils/http/` | 各平台请求实例 |
| `src/common/platform/adapters/` | 平台适配器（继承 `BasePlatformAdapter`），10 个：Haha/Lieren/Mahua/Mangguo/Mayi/PiaoSheng(省APP)/Shangzhan/Sheng(守兔?)/Shoutu/Yangcong/Yinghuasuan |
| `src/common/platform/queues/` | 报价队列（继承 `BaseOfferQueue`），与适配器一一对应 |
| `src/common/platform/fetchers/` | 订单获取器（继承 `BaseOrderFetcher`） |
| `src/common/platform/configs/platform-config.js` | 平台配置注册表（含平台级 `features` 覆盖，如麻花的 `offerHandleTimeout` 特殊配置） |
| `src/common/autoTicket/buyTicket/` | 影院系列出票逻辑，`index.js` 是 `StrategyFactory` 策略工厂（`STRATEGY_MAP`：`app_type_code` → 出票类） |
| `src/common/autoTicket/buyTicket/common/` | 跨影院系列公共工具：`loginHelper`（登录信息排序）、`cinemaResolver`（影院匹配）、`movieResolver`（影片/场次匹配，含 `SERIES_CONFIG` 各系列数据结构差异表）、`seatResolver`（座位匹配）、`seatPriceHelper`（座位价格统计）、`cardQuanHelper`（卡券通用工具）、`offerHelper`、`retryConfig` |
| `src/common/autoTicket/buyTicket/<系列>/` | 每个影院系列 6 个子模块：`buyTicket.js`(继承BaseBuyTicket)、`offerManage.js`(继承BaseOfferPrice)、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js` |
| `src/store/cinemaList.js` | 影院配置（Pinia store） |
| `src/store/appUserInfo.js` | 登录信息（localStorage） |
| `src/store/platTokens.js` | 平台 Token 存储（旧单账号字段 + T0-6 `platformAccounts` 多账号凭据缓存） |

## 5. 新增平台 / 新增影院的标准步骤

**新增平台**（详见 `src/common/MIGRATION_GUIDE.md`）：

1. `src/common/platform/configs/platform-config.js` 加平台配置
2. `src/common/platform/adapters/` 创建适配器（继承 `BasePlatformAdapter`）
3. `src/common/platform/queues/` 创建报价队列（继承 `BaseOfferQueue`，实现 `getStayOfferList()`）
4. `src/common/platform/fetchers/` 创建订单获取器
5. `src/api/` 创建 API 模块
6. `src/utils/http/` 创建请求实例

**新增影院系列**：参照 `src/common/autoTicket/buyTicket/<已有系列>/` 的 6 文件结构，在 `common/movieResolver.js` 的 `SERIES_CONFIG` 中补充该系列的数据结构映射（`getShowList`/`getShowTime`/`getHallName`/`isNextDayType`），并在 `index.js` 的 `STRATEGY_MAP` 中注册。详细步骤文档：`doc/添加新影院详细设计文档.md`、`doc/添加新平台详细设计文档.md`。

## 6. 已知架构性问题 / 技术债

> 来源：`doc/方案A-核心重构详细设计.md`（P0级重构方案）+ 对全部平台代码的逐一核实（2026-11-30）。

| 问题 | 位置 | 影响 | 状态 |
| --- | --- | --- | --- |
| ~~`fetchOrders()` 公共逻辑在9个平台队列中逐一重复实现~~ **【已核实修正】** 报价/拉单层模板方法复用良好 | 各平台 `*OfferQueue.js` | 至少8个平台（猎人/哈哈/麻花/省APP/芒果/蚂蚁/洋葱/影划算）核实后，均只实现 `fetchOrders()`/`fetchOrderList()` 等平台特有部分，核心调度逻辑全部复用 `BaseOfferQueue`，并非重复搬移。方案A文档描述的是更早期状态，已不代表当前现状 | **已核实：问题已不成立，方案A文档过时** |
| 出票流程未接入平台适配器 | `src/common/autoTicket/buyTicket/platManage.js`（旧 `PlatCommon` 类） | 配置中心已定义的 `unlockSeat()`/`submitTicketCode()`/`transferOrder()` 能力被浪费。**已核实确认**：无论哪个平台（包括猎人），解锁/确认接单/提交取票码/转单的实际执行路径都是 `platManage.js` 按 `plat_name` 字符串分支直接调原始 API，完全不经过 `*Adapter.js`。多平台 `doConfirmOrder()` 是空占位，`platform-config.js` 中 `needConfirmOrder: true` 对这些平台无实际效果。**【补充澄清，2026-11-30，防止误解为"确认接单完全没实现"】**：确认接单这个业务动作本身并非缺失——真正生效的确认接单逻辑在 `platManage.js` 的 `startDeliver()` 方法里，对守兔/票圣等平台会组装参数直接调用 `PLAT_API_OBJ[plat_name].confirmOrder(params)`（真实接口请求），并被 `BaseBuyTicket.js` 出票主流程调用执行。即"没有接入适配器"（技术债，属实）与"确认接单功能未实现"（不属实）是两件不同的事，参考本轮对 shoutu.md/piaosheng.md 的核实修正。 | **已核实：问题确实存在，是当前最主要的架构技术债** |
| 商展（Shangzhan）平台已停用但代码未清理 | `PlatformFactory.js`（注册已注释）、`QueueFactory.js`（队列/抓取器注册仍保留） | 入口已禁用、代码未删除的中间态，容易造成"商展还在用"的误解；商展仍留在 `TEST_NEW_PLAT_LIST` 中（与接入状态无关） | **已核实，当前状态** |
| ~~`singleOffer` 超时竟态（`Promise.race` 误报失败）~~ **【已核实：已修复】** | `BaseOfferQueue.singleOffer()` | 已不存在该问题。当前实现用 `timeoutFlag`（含 `value`/`timeoutAt`）对象传入 `singleOffer`，超时定时器触发时设置 `timeoutFlag.value=true`；`singleOffer` 在 `getEndOfferPrice()` 完成后主动检查该 flag，若已超时则清理超时前日志、直接返回"报价处理超时，已跳过提交"并**不再继续后续 `submitOffer` 流程**，避免了竟态下的脏数据/重复报价问题 | **已核实：已修复，当前实现正是方案A设计的"轻量flag方案"** |
| 各平台适配器/队列单元测试覆盖严重不足 | `tests/` 下仅覆盖基类和配置，10+ 个平台均无真实队列/适配器测试 | 后续改动无安全网 | 待确认（本轮核实未专项验证，仍需确认） |
| 字典配置缺失时的"兜底值"与生产配置不一致 | `BaseOfferQueue.js` 硬编码兜底 | 例：`offerConcurrencyPerSeries` 生产配置 1、代码兜底 2；`offerHandleTimeout` 生产配置 30000、代码兜底 15000。字典一旦缺失会悄悄切换成兜底值 | 需要长期关注，建议排查脚本定期核对 |
| ~~报价调度存在拉单与调度耦合导致的"空转"问题~~ **【已核实：方案A已实施】** | `BaseOfferQueue.start()` / `_startFetchLoop()` | 已不存在该问题。当前 `start()` 直接调用 `_startFetchLoop()`，方法注释明确写明"启动拉单循环（非阻塞，与调度器解耦）"；用 `isFetching` 标志防止拉单并发重入，若上一次拉单未完成则跳过本轮仅调度下一轮；并有 `_getFetchLockTimeout()` 做拉单锁超时强制复位（默认30s，防止翻页/接口卡死长期占锁）。拉单与调度已解耦，不再是严格串行 | **已核实：已实施（方案A），当前实现比原设计文档描述更完善（还加了锁超时复位机制）** |

> **配置死代码提醒（2026-11-30 二次核实，逐字确认属实）**：`platform-config.js` 中 `mayi.features.skipOfferEndTimeCheck: true`，源码注释写明"与旧版 useMayiOffer 一致：旧版注释掉了报价截止时间判断"。但 `MayiOfferQueue.js` 显式覆盖了基类方法：
> ```javascript
> // 覆盖基类的截止时间检查决策：
> // 蚂蚁接口已返回 lastBaojiaTime（真实最后报价时间），offer_end_time 为真实截止时间，
> // 各检查点应恢复校验，返回 false（不跳过）。
> _shouldSkipOfferEndTimeCheck() { return false; }
> ```
> 即配置字段**字面意思是"跳过检查"，但实际代码恒定不跳过**——是货真价实的死配置，不是推测。这提示本表"生产值 vs 代码兜底值"的核对方式本身可能有盲区：被子类方法覆盖的配置，无法仅靠读字典值判断是否生效，需要同时检查对应 Queue 子类是否有 override。详见 `platforms/mayi.md`。

## 7. 关键配置项（字典表驱动，非硬编码）

| 配置项 | 说明 | 生产值 | 代码兜底值（不一致需关注） |
| --- | --- | --- | --- |
| `minOfferHandleEndTime` | 报价执行最小剩余时间(ms)，距截止<此值不报价 | 3000 | 3000（一致） |
| `minOfferQueueEndTime` | 入队最小剩余时间(ms) | 3000 | 3000（一致） |
| `offerConcurrencySeriesKey` | 系列分组 key | `app_name` | — |
| `offerConcurrencyPerSeries` | 每系列并发上限 | 1 | **2（不一致，字典缺失时实际生效值会翻倍）** |
| `offerHandleTimeout` | 报价超时(ms) | 30000 | **15000（不一致）**；麻花平台单独覆盖为 120000 |
| `fixedOfferToPlatList` | 走机器报价的平台白名单 | `lieren` | — |
| `lierenFixedOfferToPlatTimeRange` | 猎人报价时间范围 | `9-23` | — |
| `bigChainSeriesConcurrency` | 大连锁专属并发 | `{"wanda":1,"sfc":1,"ume":1}` | — |
| `handledOrdersCapacity` | 去重 Map 容量 | 500 | 500（一致） |
| `offerTimeoutGuardMode` | 报价超时治理模式（off/on），默认 off | 未配置即 off | off |
| `offerTimeoutGuardApps` | 超时治理启用 app 白名单（逗号分隔，支持 `*`；留空或 `*`=全部 app） | 未配置即全部 app（mode=on 时） | 空=`*`=全部 |
| `offerSubmitReserveMs` | 报价提交阶段预留预算(ms)，默认 2000，最大超时一半 | 未配置即 2000 | 2000 |
| `jinyiSeatCandidateLimit` | 金逸报价取价候选座上限（1~60，默认 10） | 未配置即 10 | 10 |
| `offerAppGateMode` | 设备内按 app_name 的全局执行通道模式（off/observe/on），默认 off | 未配置即 off | off |
| `offerAppGateConcurrency` | 应用级执行通道全局默认并发（数字 1/2 等，默认 1，范围 1~8；兼容旧 JSON map） | 未配置即 1 | 1 |
| `offerAppGateConcurrencyByApp` | 按 app_name 覆盖并发上限 JSON map（如 `{"wanda":2}`），优先于 app_type 与全局默认 | `{}` | `{}` |
| `offerAppGateConcurrencyByAppType` | 按 app_type_code 覆盖并发上限 JSON map，优先于全局默认、低于 app_name 覆盖 | `{}` | `{}` |
| `offerAppGateTicketEnabled` | 出票是否参与应用级执行通道（默认开，1/on 开启，off/0/false 关闭） | 未配置即开启 | 开启 |
| `loginPlatformMap` | 运行配置（仅新客户端按 app_name 消费）：平台到影院登录 ID 映射，默认 `{"*":"*"}` | 未配置即 `{"*":"*"}` | `{"*":"*"}` |
| `memberPriceCacheMode` | 全系列会员价缓存模式 off/observe/shadow/on（默认 off） | off | off |
| `memberPriceCacheAppTypes` | 会员价缓存 app_type 白名单（逗号分隔，留空或 `*`=全部） | 空=`*` | `*` |
| `memberPriceCacheApps` | 会员价缓存 app_name 白名单（留空或 `*`=全部） | 空=`*` | `*` |
| `memberPriceCacheTtlMsByAppType` | 会员价 L1 TTL JSON map（默认 `{"*":90000}`） | `{"*":90000}` | `{"*":90000}` |
| `memberPriceCacheContextTtlMsByAppType` | 会员价 L0 上下文 TTL JSON map（默认 `{"*":90000}`） | `{"*":90000}` | `{"*":90000}` |
| `memberPriceCacheMaxSize` | 会员价 L0/L1 各自 LRU 上限（默认 2000，最大 20000） | 2000 | 2000 |
| `memberPriceCacheContextVersion` | 会员价上下文契约版本（变化使旧缓存失效） | 1 | 1 |

## 8. 最近相关变更

> 仅保留最近 5 条，历史见 doc/changes。

- [R5 双机验证评审修复](../changes/2026-12-17-R5双机验证评审修复.md)
- [双机专用客户端](../changes/2026-12-17-user9-user10-双设备实跑准备.md)
- [T1-7 gate 指标与埋点接入](../changes/2026-12-17-T1-7-gate指标与埋点接入.md)
- [T1-6 超时守卫配置消费与监控](../changes/2026-12-17-T1-6-超时守卫配置消费与监控.md)
- [T1-5 出票记录页一键清缓存](../changes/2026-12-17-T1-5-出票记录页一键清缓存.md)
