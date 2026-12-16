# 平台现状：麻花

> [双账号待出票](../../changes/2026-12-17-R06-按拉单账号归属.md) 订单详情随归属账号查询，绑定账号的 devCode 和 token 不允许被调用参数覆盖。

> 最后校订日期：2026-12-17

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `mahua`
- 适配器：`src/common/platform/adapters/MahuaAdapter.js`
- 报价队列：`src/common/platform/queues/MahuaOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/MahuaOrderFetcher.js`
- API 模块：`src/api/mahua-api.js`

## 报价逻辑现状

- `features.priceStep: 0.1`，`features.hasTransferFee: false`，`features.unlockBeforeTicket: false`（麻花不需要解锁，`params.unlockParams` 注释"麻花平台特殊处理，不需要解锁"），`features.needConfirmOrder: true`。
- **`offerHandleTimeout` 核实结果（委托任务核实点 b）**：已在 `src/common/platform/configs/platform-config.js` 的 `mahua.features.offerHandleTimeout` 中确认存在，值为 `120 * 1000`（即 120000ms）。该值通过 `BaseOfferQueue._getSeriesTimeout()` 读取 `this.platformAdapter?.config?.features?.offerHandleTimeout`，是**最高优先级**覆盖（高于系列级字典 `bigChainSeriesTimeout` 与全局字典 `offerHandleTimeout`，全局默认兜底 15s）。确认生效，非配置摆设。
- 该 120s 超时的设置原因有明确历史记录：2026-07-11 `doc/changes/2026-07-11-麻花报价超时与失败记录修复.md` 记录了金逸系列锁座候选多（最多10个候选、每个候选含重试可达约30s）导致麻花报价经常超过原 60s 全局超时，超时后 `Promise.race` 用 `resolve()` 而非 `reject()`，且不会中止后台仍在跑的 `singleOffer`，导致"我们记录报价失败、但平台可能已收到报价提交"的不一致。该次修复同时在 `BaseOfferQueue.js` 引入了 `timeoutFlag` 中止机制（超时后在 `getEndOfferPrice` 返回后、`submitOffer` 提交前两处检查标志位，阻止继续提交），并将麻花超时从全局 60s 提升为平台级 120s。
- 报价参数转换 `offerParams`（platform-config.js）接收 `{ order, price, ruleId, memberPrice, offerRule }`，返回 `{ order_id, price, offerRule, order }`——注意这不是最终提交给麻花接口的参数，`MahuaAdapter.submitOffer()` 内部会再次转换为接口真正需要的 `{ putOrderId, biddingPrice, isDirectGetOrder }`，并按 `_getProfit()` 计算预计利润、对比 `localStorage.minGrabProfit` 决定 `isDirectGetOrder` 是否置 1。`_getProfit()` 现已委托 `offerHelper.calcGrabProfit(offerRule, order)`（与票圣、无秒单接口平台的抢单提醒共用同一实现）：关键字段缺失/非法返回 `NaN`（比较恒为 false，不置 1），合法零成本/零利润返回数值 `0`；正常有效输入的公式与手续费口径保持不变。异常日志只记录转换后的 `apiParams`，不记录整单 `order`/`offerRule`。
- 拉单字段映射中 `tpp_price` 留空（`tpp_price: ""`，在 Fetcher 层；而 OfferQueue 层的 `normalized` 用 `salePrice` 映射到 `tpp_price`），两处字段来源不同（报价队列读 `queryStayOfferList`，出票拉单读 `stayTicketingList`），接口返回结构不同，不要混用字段假设。

## 出票逻辑现状

- 出票阶段（解锁占位、确认接单、提交取票码）的真正执行路径是 `platManage.js` 的 `PlatCommon` 类，按 `plat_name === "mahua"` 分支调用 `PLAT_API_OBJ.mahua`（`mahuaApi`），**不经过 `MahuaAdapter.js`**。`MahuaAdapter.doConfirmOrder()` 是空占位（返回"确认接单功能待实现"），与 `features.needConfirmOrder: true` 配置不一致——该 feature 对麻花当前无实际效果。
- `MahuaOrderFetcher.fetchOrders` 在转换订单后会对每条订单额外调用 `orderDetail()`（`queryOrderInfo` 接口）获取 `standardId`（影院code）与 `putOrderId`（报价单号），**是逐条串行 await 的循环**，订单量大时存在拉单耗时随订单数线性增长的风险（代码未见并发限制或批量接口）。
- 报价单号与出票单号不一致问题：麻花待出票列表返回的 `id` 是出票单号，报价记录里的单号是 `putOrderId`（报价单号）。整改后（2026-08-04，`doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md`）出票记录同时保存 `plat_order_sn`（出票单号，平台操作用）与 `order_number`（报价单号，用于与报价记录互查/展示）；`HistoryTicketRecord.vue` 对麻花等三平台的订单号搜索会自动转换成 `plat_order_sn` 查询。

## 已知限制 / 坑

- **架构现状核实（委托任务核实点 a）**：麻花在**报价队列层**（`MahuaAdapter`/`MahuaOfferQueue`）是真实继承基类并实现模板方法（`fetchOrders`/`getStayOfferList`/`submitOffer`），复用 `_collectQuoteableOrders`/`_recordQuoteableEvidence`，不是占位继承。但 `doConfirmOrder()` 同样是空占位，且**出票阶段完全不经过 `MahuaAdapter`**，走的是 `platManage.js` 里的旧 `PlatCommon` 分支直调 `mahuaApi`。与猎人/哈哈/省APP一致：新架构目前只覆盖报价与拉单两层，出票层全平台仍为旧代码。
- 历史 bug（已修复，记录仅供排查参考，不是当前规则）：`MahuaOrderFetcher.js` 中 `acceptChangeseat` 字段曾被误写成 `acceptChangeSeat`（大小写不一致）引用未定义变量，在 `.map()` 内抛 `ReferenceError` 被外层 `catch` 吞掉，导致整轮拉单中断、麻花长时间不接单（2026-08-20 修复）。当前代码已统一使用 `acceptChangeseat`（小写s），但提示：这类"map 内异常被整体 catch 吞掉导致静默失败"的结构性风险在麻花及其它平台的 Fetcher 中依然存在，非麻花独有。
- 麻花报价 120s 超时是刻意设置且仍在生效的配置，不要在未核实金逸锁座耗时现状的前提下擅自调低；若未来金逸锁座流程优化，该值可能需要重新评估，但本文档只记录现状。

## 关联影院系列

- 2026-07-11 变更文档明确指出 120s 超时是为"金逸系列锁座候选多"而设，表明麻花主要出票落在金逸（jinyi）系列上。麻花作为 `plat_name` 同样可对接其它系列（万达、H5UME、LMA、辰星、UME、凤凰、SFC），实际归属由 `getCinemaFlag` 按订单影院动态解析。

## 最近相关变更

> 仅列最重要的变更，完整列表见 `doc/changes/` 中文件名含"麻花"的文档。

- `doc/changes/2026-07-11-麻花报价超时与失败记录修复.md` — 麻花报价超时阈值从全局 60s 提升为平台级 120s 的根本原因文档；同时修复了 `Promise.race` 超时不中止后台报价提交的通用问题（影响所有平台，不止麻花）。**这是核实 offerHandleTimeout=120000ms 的权威出处。**
- `doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md` — 麻花出票记录拆分 `plat_order_sn`（出票单号）与 `order_number`（报价单号）两个字段，解决报价单号与出票单号不一致导致的排查困难。
- `doc/changes/2026-10-21-非猎人平台拉单证据.md` — 麻花报价队列接入统一 C1/C2/A17 拉单证据与登录列表刷新（与猎人同口径），麻花在默认白名单 Top5 内。
- `doc/changes/2026-12-16-利润阈值提醒修复与日志收口.md` — 统一秒单预计利润实现为 `calcGrabProfit`、非法利润返回 `NaN` 避免阈值 0 误判、异常日志剔除整单对象。
