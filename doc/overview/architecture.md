# 技术架构现状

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

**重构落地程度（已逐平台代码核实，修正了早期的笼统推测）**：平台层 11 个平台（CLAUDE.md 列出10个，另有一个被遗漏未写入CLAUDE.md的"票圣/PiaoSheng"，详见 `platforms/piaosheng.md`）中，**报价/拉单层**的模板方法复用程度普遍良好——猎人、哈哈、麻花、省APP、芒果、蚂蚁、洋葱、影划算（至少8个已核实）均是真实继承 `BaseOfferQueue`/`BasePlatformAdapter` 并只实现平台特有的 `fetchOrders()`/`fetchOrderList()` 等必需方法，核心调度/去重/证据采集逻辑全部复用基类，并非"占位继承+整段旧代码搬移"。**但出票阶段是真正的技术债**：无论哪个平台，解锁/确认接单/提交取票码/转单的实际执行路径都走 `src/common/autoTicket/buyTicket/platManage.js` 里的旧 `PlatCommon` 类，按 `plat_name` 字符串分支直接调原始 API，完全不经过任何 `*Adapter.js`；多个平台的 `doConfirmOrder()` 是空占位，与 `platform-config.js` 里 `needConfirmOrder: true` 的配置不一致（配置无实际效果）。另外**商展（Shangzhan）平台已停用**：`PlatformFactory.js` 中的注册已被注释，不再接入报价，但队列/抓取器代码未清理，属"入口已禁用、代码未删除"的中间态。影院系列层（7 个系列：SFC/UME/H5UME/LMA/辰星/凤凰/金逸，均已逐一核实）相对成熟；万达正在开发中，核心出票链路已完整实现并正式接入策略工厂；【再次核实修正，2026-11-30】后端城市映射能力（service/路由/定时任务三层）经二次核实已完整落地并挂载运行，并非最初判断的"未落地"（详见 `cinemas/wanda.md`）。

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
| `src/store/platTokens.js` | 平台 Token 存储 |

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
| `memberPriceCacheMode` | 全系列会员价缓存模式 off/observe/shadow/on（默认 off） | off | off |
| `memberPriceCacheAppTypes` | 会员价缓存 app_type 白名单（逗号分隔，留空或 `*`=全部） | 空=`*` | `*` |
| `memberPriceCacheApps` | 会员价缓存 app_name 白名单（留空或 `*`=全部） | 空=`*` | `*` |
| `memberPriceCacheTtlMsByAppType` | 会员价 L1 TTL JSON map（默认 `{"*":90000}`） | `{"*":90000}` | `{"*":90000}` |
| `memberPriceCacheContextTtlMsByAppType` | 会员价 L0 上下文 TTL JSON map（默认 `{"*":90000}`） | `{"*":90000}` | `{"*":90000}` |
| `memberPriceCacheMaxSize` | 会员价 L0/L1 各自 LRU 上限（默认 2000，最大 20000） | 2000 | 2000 |
| `memberPriceCacheContextVersion` | 会员价上下文契约版本（变化使旧缓存失效） | 1 | 1 |

## 8. 最近相关变更

> 仅保留最近 3~5 条，指向 `doc/changes/` 对应文件，更早的历史直接查 changes 目录。

- （打底完成后，后续按规则持续追加/替换）
- `2026-12-15-报价超时与应用级并发治理.md` — 报价超时治理（预算 deadline/提交预留/金逸单候选单次锁座/候选可扩量/清定时器）+ 设备内按 app_name 全局执行通道（出票优先、最早截止优先）+ 取价缓存协同
- `2026-12-15-应用级并发通道分级配置与出票接入.md` — 应用级并发通道支持全局默认并发 + app_name/app_type 覆盖（优先级 app_name > app_type > 全局）+ 出票默认参与/可开关
- `2026-12-15-全系列会员价取价服务与分层缓存实现.md` — 统一会员价取价服务（L0/L1、sessionId+取价卡参数 key、策略2绕过、observe/shadow/on、两级白名单）+ 八系列接入 + 埋点表/上报接口
