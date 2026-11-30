# 平台现状：哈哈

> 最后校订日期：2026-11-30

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `haha`
- 适配器：`src/common/platform/adapters/HahaAdapter.js`
- 报价队列：`src/common/platform/queues/HahaOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/HahaOrderFetcher.js`
- API 模块：`src/api/haha-api.js`

## 报价逻辑现状

- `features.priceStep: 0.1`，`features.hasTransferFee: false`，`features.needConfirmOrder: true`，`features.unlockBeforeTicket: true`；未覆盖 `offerHandleTimeout`，走全局字典默认值（15s 兜底）。
- 哈哈无奖励机制（`rewards: 0`，代码注释"哈哈无奖励，只有快捷"），无紧急单标识（`is_urgent: 0` 固定）。
- `fetchOrderList` 固定传 `limit: 200`（`HahaAdapter.fetchOrderList`），未见分页逻辑，单轮最多拉 200 条。
- 拉单字段映射：`cinema_code` 由 `getCinemaCode(item)` 解析（不像猎人/省APP那样平台直接返回），`offer_end_time = item.endDownTime * 1000`。
- 报价流程走与其它平台一致的公共管线（`_collectQuoteableOrders` + `_recordQuoteableEvidence`），C1/C2/A17 拉单证据与同角色登录列表刷新复用 `BaseOfferQueue` 基类实现（2026-10-21 起，`doc/changes/2026-10-21-非猎人平台拉单证据.md`）；哈哈在拉单证据白名单（字典 `pullEvidencePlatList`）默认 Top5 名单内。
- `submitParams`（platform-config.js）字段为 `{ oid, bid, seat }`，但代码注释标注"哈哈平台需要特殊处理，这里先返回基础结构，具体实现在适配器中"——需留意该参数转换函数当前可能未被实际出票链路使用（见"已知限制/坑"）。

## 出票逻辑现状

- 出票阶段（确认接单 `startDeliver`、解锁、提交取票码）的真正执行路径是 `src/common/autoTicket/buyTicket/platManage.js` 的 `PlatCommon` 类，按 `plat_name === "haha"` 分支调用 `PLAT_API_OBJ.haha`（即 `hahaApi`），**不经过 `HahaAdapter.js`**。`HahaAdapter.doConfirmOrder()` 当前是一个空实现占位（返回 `{ msg: "确认接单功能待实现" }`，注释"哈哈平台需要确认接单，但旧实现中没有相关逻辑"），与 `platform-config.js` 中 `features.needConfirmOrder: true` 的配置不一致——该 feature 开关目前对哈哈不产生实际效果，因为确认接单逻辑并未走 `BasePlatformAdapter.confirmOrder()` 这条默认实现链路，而是在 `platManage.js` 里单独硬编码处理。
- **座位延迟下发坑（长期生效的平台特性，非一次性bug）**：哈哈的座位信息在订单"确认接单"（中签）时才由平台回填，`HahaOrderFetcher` 拉单抓到的 `seatInfo` 可能是回填前的空快照（`lockseat=""`）。整改后（2026-11-18）在确认接单成功后会调用 `refreshOrderSeat()` 轮询刷新一次座位（最多 6 次 × 1s，总截止 6s，命中即停；仅 `lockseat` 为空时触发，正常单零额外请求），刷新逻辑位于 `platManage.js` + `src/common/platform/hahaSeat.js`（`normalizeHahaSeatInfo`/`refreshHahaSeatInfo`）。这是哈哈特有的平台行为，不是其它平台共有的时序问题。
- 哈哈待出票列表分页键历史上曾被误写为 `pageNo`（服务端忽略后只返回第1页），2026-11-18 已修正为 `current`（与网页端、旧版一致），`HahaAdapter.fetchTicketOrderList` 固定传 `current: 1, pageSize: 10, total: 0, tab: 0, type: 1, mold: 1`。

## 已知限制 / 坑

- **架构现状核实（委托任务核实点 a）**：`HahaAdapter`/`HahaOfferQueue` 在**报价队列层**是真实继承 `BasePlatformAdapter`/`BaseOfferQueue` 并实现模板方法（`fetchOrders`/`getStayOfferList`），复用 `_collectQuoteableOrders`/`_recordQuoteableEvidence` 等基类 helper，不是简单的占位继承。但 `doConfirmOrder()` 是明确的未实现占位（返回"功能待实现"），且**出票阶段的实际逻辑完全不在适配器里**，而是在 `platManage.js` 的旧 `PlatCommon` 类中按字符串分支直接调 `hahaApi`。因此准确表述应为：哈哈在"拉单 + 报价"两层已采用新架构并有实质实现，但在"出票"层仍是旧代码路径，且适配器里声明的确认接单能力是空壳——这与猎人、麻花、省APP的情况一致（即新架构并非仅猎人独有，但出票层统一未迁移）。
- 座位延迟下发是哈哈独有的平台限制：历史上固定重试 10 次 × 2s（约 20s 空转）才判定"获取目标座位失败"，2026-11-18 之前曾造成金逸系列连续失败单（`HH111511194226148`、`HH111811200128636`）。整改后仍有最坏约 8s 的刷新等待，且只阻塞该订单自身出票流程（同系列队列串行），不阻塞其它系列/报价队列。
- 遗留事项（截至 2026-11-18 整改文档）：尚未与哈哈平台确认 `seatInfo` 回填的确切时点与上限、是否有按订单号查详情的接口（目前靠轮询列表）；报价阶段锁座不释放（金逸无取消接口），无座单报价会占座直到自动过期。

## 关联影院系列

- 哈哈订单的影院系列由 `getCinemaFlag(item)` 动态解析（走标准登录/系列禁用检查，不像猎人那样跳过）。座位延迟下发问题目前在金逸（jinyi）系列上有实际失败记录；哈哈作为 `plat_name` 同样可对接其它系列（万达、H5UME、LMA、辰星、UME、凤凰、SFC），具体取决于订单对应影院归属哪条系列线。

## 最近相关变更

> 仅列最重要的变更，完整列表见 `doc/changes/` 中文件名含"哈哈"的文档（当前仅 1 篇）。

- `doc/changes/2026-11-18-哈哈确认后座位下发整改说明.md` — 核心变更：新增 `src/common/platform/hahaSeat.js` 座位串归一化与轮询刷新；`platManage.js` 哈哈分支确认接单后调用 `refreshOrderSeat()`；`BaseBuyTicket.js` 为未走解锁的路径（重新出票/测试单）补一次刷新；`HahaAdapter.fetchTicketOrderList` 分页键 `pageNo`→`current` 修正；金逸 `seatManage.getTargetSeat` 空 `lockseat` 快速失败不再盲重试 10 次。本条是哈哈当前"座位下发时序"这一长期平台特性的权威说明，后续排查哈哈座位相关问题应先读此文档。
- `doc/changes/2026-10-21-非猎人平台拉单证据.md` — 哈哈接入统一 C1/C2/A17 拉单证据与登录列表刷新（与猎人同口径），哈哈在默认白名单 Top5 内。
