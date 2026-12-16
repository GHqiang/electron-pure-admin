# 平台现状：猎人

> 最后校订日期：2026-11-30

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `lieren`
- 适配器：`src/common/platform/adapters/LierenAdapter.js`
- 报价队列：`src/common/platform/queues/LierenOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/LierenOrderFetcher.js`
- API 模块：`src/api/lieren-api.js`

## 报价逻辑现状

- `features.isNeedRuleId: true`，猎人是唯一需要 `ruleId` 的平台：`LierenOfferQueue.getRuleId()` 覆盖了 `BaseOfferQueue` 中原本抛异常的抽象方法，按"固定报价规则 + 已同步猎人平台"判断是否跳过本地规则 id（2026-06-04 修复过"未同步猎人平台的固定规则"误判为跳过的问题，`doc/changes/2026-06-04-fix-lieren-getRuleId.md`）。
- 拉单用**时间戳水位线增量拉取**（`getStayOfferList`）：首次以当前时间起步，之后用上一轮水位线 `-2s` 做重叠缓冲防漏单，请求失败不提交水位线；`stop→start` 重启会调用基类钩子 `resetFetchState()` 清零水位线。重复订单由 `handledOrders`（`lieren_<order_number>` 维度）去重兜底。
- 拉单/筛单走与其它平台一致的公共管线：`_collectQuoteableOrders` + `_recordQuoteableEvidence`（`BaseOfferQueue.js`），C1/C2/A17 拉单证据与同角色登录列表刷新已收口到基类，`LierenOfferQueue` 自身不再维护这部分逻辑（2026-10-21，`doc/changes/2026-10-21-非猎人平台拉单证据.md`）。
- 报价超时：未在 `features` 中覆盖 `offerHandleTimeout`，走字典全局值兜底默认 15s（基类 `_getSeriesTimeout` 优先级：平台级 features > 系列级字典 `bigChainSeriesTimeout` > 全局字典 `offerHandleTimeout` > 15s 默认）。
- `pay_type` 区分 A/B 钱包（0-A钱包，1-B钱包），仅猎人平台存在该字段：
  - 未同步猎人平台的规则：B钱包订单报价 = 规则计算报价（A钱包口径）+ 规则级字段「B钱包加价」，在 `BaseOfferPrice.getEndOfferPrice` 统一模板方法中叠加，不需要改各影线系列代码（2026-09-30，`doc/changes/2026-09-30-猎人B钱包加价报价整改说明.md`）。
  - 已同步猎人平台的规则：本地不参与算价，改为把「B钱包加价」同步到平台字段 `extra_amount`，由平台报价时相加（2026-10-10，`doc/changes/2026-10-10-猎人B钱包加价同步平台extra_amount.md`）。
- `_checkPlatformAlreadyQuoted`（基类通用机制，针对字典 `fixedOfferToPlatList` 中配置的平台，猎人是主要适用对象）：查最近报价记录判断平台是否已主动报价中标，命中则跳过本地报价流程，带 30s 缓存 + Promise 锁防并发击穿（该 Promise 锁本身是 2026-07-18 429 限流修复的产物，见"已知限制/坑"）。

## 出票逻辑现状

- 出票阶段（解锁、确认接单、提交取票码、转单）的实际执行路径是 `src/common/autoTicket/buyTicket/platManage.js` 的 `PlatCommon` 类，按 `plat_name === "lieren"` 分支直接调用 `PLAT_API_OBJ.lieren`（即 `lierenApi`，`src/common/index.js`），**不经过 `LierenAdapter.js`**。`LierenAdapter` 中定义的 `confirmOrder` 覆盖方法（调用 `this.api.confirmOrder`）目前仅服务于 `BaseOrderFetcher` 在拉取待出票列表阶段的"先确认接单占位"，与 `platManage.js` 里走 `startDeliver`/`unlockSeat` 的真正发货链路是两条独立路径。
- 待出票拉单 `LierenOrderFetcher.fetchOrders`：猎人的影院过滤 `getCinemaFlag(item, false, true)` 故意跳过登录信息/系列禁用检查（第三参 `true`），因为猎人有"确认接单"机制需要先接单占位，即使未登录/系列被禁用的订单也要抢占，这是**有意为之的设计**，不是遗漏（`doc/changes/2026-08-23-省平台待出票订单不接单排查与修复.md` 第 4 节明确记录："仅猎人有意跳过……其余平台保持登录检查为既有设计，本次不改动"）。
- 支持换座（字典 `supportChangeSeatPlatList` 包含 `lieren` 时）：拉单不再单纯按订单号去重，改为按出票记录的 `order_status`/`seat_status` 判断是否为换座成功需要重新出票的订单，换座成功会派发 `newOrder_<appName>` 事件并带 `isFromChangeSeat: true` 标记，供 `buyTicket` 跳过重复申请换座。

## 已知限制 / 坑

- **架构现状核实（委托任务核实点 a）**：猎人并不是"唯一完整落地新适配器架构"的平台——四个平台（猎人/哈哈/麻花/省APP）在**报价队列层**（`*OfferQueue.js` + `*Adapter.js`）都是真实继承 `BaseOfferQueue`/`BasePlatformAdapter` 并实现了 `fetchOrders`/`getStayOfferList` 等模板方法，而不是占位继承；差异在于猎人额外实现了 `getRuleId()`（因为只有它需要）和真正起作用的 `confirmOrder()`/`doConfirmOrder()`（用于拉单阶段的接单占位）。但在**出票（买票/解锁/确认接单/提交取票码）阶段**，四个平台（包括猎人自己）都没有用新适配器——真正执行的是 `src/common/autoTicket/buyTicket/platManage.js` 里的旧 `PlatCommon` 类，按 `plat_name` 字符串分支直接调 `PLAT_API_OBJ` 原始 API 模块。换句话说，"新架构"目前只覆盖了报价与拉单两层，出票层全平台（包括猎人）仍是旧代码未迁移。
- 429 限流是猎人的长期已知坑：`openapi/order/record`、`openapi/rule/list`、`openapi/rule/add` 均有过限流/业务层拒绝问题（2026-07-18 `doc/changes/2026-07-18-猎人接口429限流根因修复.md`），已通过 Promise 锁防缓存击穿、同步请求间隔 200ms、重复提交防抖等方式缓解，但平台侧限流规则本身仍存在，新增大批量规则同步操作需注意间隔。
- 规则双向同步（`checkAndUpdateLierenRuleState`，`src/mixins/useLierenOfferRuleSyncFun.js`）与本文档的报价/出票逻辑是分离子系统，但直接影响报价结果：本地规则 store 只在登录和打开规则页时刷新，机器长跑期间内存规则快照可能落后于平台/DB 实际状态，曾导致"平台已用某规则报价中标，机器出票时本地找不到该规则→出票失败"（2026-08-18）、"规则删除未同步到平台，孤儿规则继续报价"（2026-08-23）。这两处已修复，但提示这是一个需要持续关注本地缓存一致性的结构性风险点，而非一次性 bug。
- 猎人孤儿规则清理：平台有、本地无的规则按状态区分处理——已禁用的直接删除，启用中的先禁用等下一轮再删除，避免误删人工在平台手动创建的规则（2026-08-07）。

## 关联影院系列

- 猎人订单的影院系列（`app_name`/`app_type_code`）由 `getCinemaFlag` 在拉单阶段动态解析，不是静态绑定；代码中可见接入猎人报价/出票分支的系列包括万达（wanda）、金逸（jinyi）、幸福蓝海/H5UME（h5ume）、LMA、辰星（chenxing）、UME、凤凰（fenghuang）、SFC 等——这些系列的 `buyTicket.js` 均含 `supportChangeSeatPlatList.includes(plat_name)` 判断，猎人作为 `plat_name` 可命中任意一个系列，取决于具体影院归属哪条系列线。

## 提前确认归属

确认接单前调用 resolveTicketOwner，未核实则跳过、记录并节流告警。按真实待出票拉单账号认领，双账号配置的单一来源可立即出票。同单双来源或双账号无可靠来源时跳过并告警，报价和 is_deal 不授权。

## 最近相关变更

- [按拉单账号认领](../../changes/2026-12-17-R06-按拉单账号归属.md) — 确认与出票前校验归属，仅冲突或缺证时转人工。

> 仅列最重要的 5 条，完整列表见 `doc/changes/` 中文件名含"猎人"或"lieren"的文档。

- `doc/changes/2026-10-21-非猎人平台拉单证据.md` — 将猎人原有的 C1/C2/A17 拉单证据与同角色登录列表刷新收口到 `BaseOfferQueue` 基类，`LierenOfferQueue` 改为纯复用基类 helper，行为不变但代码不再是"猎人专属"。
- `doc/changes/2026-10-10-猎人B钱包加价同步平台extra_amount.md` — 已同步猎人平台的规则，B钱包加价改为同步到平台 `extra_amount` 字段生效。
- `doc/changes/2026-09-30-猎人B钱包加价报价整改说明.md` — 新增 A/B 钱包区分报价规则（`pay_type`），仅猎人平台生效。
- `doc/changes/2026-08-23-猎人规则删除不同步及同步链路隐患修复.md` — 修复规则删除时平台侧残留孤儿规则继续报价导致出票失败的问题，统一"先同步平台成功再删本地"顺序。
- `doc/changes/2026-07-18-猎人接口429限流根因修复.md` — 419 限流根因排查与修复（缓存击穿、批量同步密集请求、重复提交、规则比较逻辑 bug 四个根因）。
