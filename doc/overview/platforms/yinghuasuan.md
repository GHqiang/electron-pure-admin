# 平台现状：影划算（Yinghuasuan）

> 最后校订日期：2026-12-17

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `yinghuasuan`（约第 7708 行开始）
- 适配器：`src/common/platform/adapters/YinghuasuanAdapter.js`
- 报价队列：`src/common/platform/queues/YinghuasuanOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/YinghuasuanOrderFetcher.js`
- API 模块：`src/api/yinghuasuan-api.js`（文件存在，已确认）

## 报价逻辑现状

- 待报价拉单接口 `queryStayOfferList`（`POST /open/v1/invitation/index`）：**无分页参数，接口每次固定返回 500 条**（已在 `doc/changes/2026-07-25-待报价拉单分页改造说明.md` §3.7 确认），当前代码 `fetchOrderList` 直接取 `res?.data || []`，不涉及翻页。文档结论是"500 条单次查询足够覆盖当前业务量，本期保持现状"，属于观察项而非已发现问题。
- 订单截止时间（`offer_end_time`）取自接口返回的秒级时间戳 `stop_time` 换算：`offer_end_time: item.stop_time * 1000`，是平台直接给出的绝对时间（单位需要 ×1000 转毫秒），与其它平台取字符串时间或倒计时秒数的做法都不同。
- 报价截止时间检查：`YinghuasuanOfferQueue` **未覆盖** `_shouldSkipOfferEndTimeCheck()`，`platform-config.js` 中 `yinghuasuan.features` 也**没有** `skipOfferEndTimeCheck` 字段 → 走基类默认值 `false`，标准截止时间校验生效。
- 报价手续费率：`getPlatFeeRate` 中影划算走**默认分支 1%**（不在免手续费名单，不是守兔，不是洋葱特例）。
- 价格步进：`platform-config.js` 中 `features.priceStep: 0.1`，且影划算**在** `constant.js` 的 `ONE_STEP_PLAT_LIST`（0.1 步进名单：yinghuasuan/haha/shoutu/mahua/piaosheng）中——两处取值一致，与蚂蚁（声明 0.1 但不在该名单）的不一致情况形成对照。
- 报价提交参数：`offerParams` 返回 `{ invitation_id: String(order.id), quote_price: String(price), offerRule, order }`，接口字段为 `invitation_id`、`quote_price`（两个值都强制转字符串）；`offerRule`/`order` 仅供适配器做秒单利润提醒判断，`YinghuasuanAdapter.submitOffer` 会先剔除再调用接口和记录日志（含测试单/异常日志）。
- 利润达标抢单提醒：影划算无秒单接口，`submitOffer` 在接口返回后异步调用 `maybeNotifyGrabHint(offerRule, order, log)`；按 `localStorage.minGrabProfit` 阈值与 `calcGrabProfit`（默认 1% 手续费）判断，达标时推送 `msgType=16` 微信提醒，同平台同订单 10 分钟冷却；非法/缺失利润返回 `NaN` 不推送，提醒异常不影响报价主流程。
- 订单号字段比其它三个平台更复杂：报价环节用 `invitation_id`（映射为内部 `id`/`order_number`/`order_sn`），存在"限时单"标记字段 `allow_last_time`（大于 0 表示需在该时间戳前出票，属于报价数据里携带的附加业务字段，当前队列代码只是透传该字段，未见额外的调度分支处理它）。

## 出票逻辑现状

- `features.unlockBeforeTicket: true`：出票前需解锁座位。
- `features.needConfirmOrder: false`（**注意**：这个字段在配置中是 `false`，但影划算有一套完全独立于该开关的自定义接单确认流程，见下）。
- `features.hasTransferFee: false`：**影划算是四个平台中唯一一个转单无手续费的平台**（其余三个 `hasTransferFee` 均为 `true`）。
- **影划算特有的"待确认订单→确认接单→待出票"两级流程**：`YinghuasuanOrderFetcher.fetchOrders()` 在每轮拉单时，先调用 `getStayConfirmOrderAndSure()` 获取"待确认列表"（`fetchStayConfirmList`，接口返回 `type` 字段，只保留 `type === "invitation"`，即竞价成功的订单，排除"intention"意向单），与本地报价记录（`svApi.queryOfferList`）按 `order_id === in_id` 匹配后，调用 `YinghuasuanAdapter.confirmOrder({ in_id })` 完成接单确认，确认结果缓存进 `this.confirmOrderList`（上限 30 条，超出后裁剪到 20 条）；随后才调用 `yinghuasuanOrderFetch()` 拉取真正的待出票列表，并通过 `record_id` 与 `confirmOrderList` 中的 `in_id` 匹配，取出此前确认时记录的 `offer_order_number` 作为订单的 `order_number`。
- **这套 `confirmOrder` 调用与 `BasePlatformAdapter.confirmOrder(order)` / `features.needConfirmOrder` 开关是两条完全独立的代码路径**：`YinghuasuanAdapter` 直接重写了 `confirmOrder(params)` 方法（签名也不同——基类是 `confirmOrder(order)`，影划算是 `confirmOrder(params)` 且内部固定传 `type: "invitation"`），由 `YinghuasuanOrderFetcher` 直接调用 `this.platformAdapter.confirmOrder(...)`，不经过 `BasePlatformAdapter.confirmOrder` 的 `needConfirmOrder` 判断分支（那个分支目前全局只服务猎人平台的确认接单逻辑，位于 `BaseOrderFetcher.js:169`，与 `plat_name === "lieren"` 强绑定，影划算完全绕开它）。因此 `platform-config.js` 里 `yinghuasuan.features.needConfirmOrder: false` 这个字段对影划算实际没有意义（因为影划算的确认接单从不走这条判断路径），它的确认接单是否发生完全由 `fetchOrders()` 里的硬编码流程决定，与该配置字段无关。
- 待出票记录字段：`order_number` 存**报价单号**（`offer_order_number`，通过 `record_id`/`in_id` 关联链路取得），`plat_order_sn`/`order_sn` 存**平台出票单号**，两者刻意分离以支持报价记录与出票记录互查（见 `doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md`）。
- 座位号取 `demands.seat_no` 按逗号拆分转空格分隔；是否支持换座 `accept_change_seat` 优先取待出票列表顶层字段，缺失时从 `demands` 兜底取。

## 已知限制 / 坑

- **确认接单链路有两个已知的偶发失败点**（`doc/changes/2026-07-11-影划算不接单问题修复.md`，修复后代码已是当前现状）：
  1. `getOfferList()` 查询 SV 报价记录时网络抖动/服务异常会静默返回 `[]`，导致本轮所有待确认订单因匹配不到报价记录而被跳过（无报错，容易被忽略）；
  2. `confirmOrder()` 调用平台确认接口偶发超时/异常时，当时的实现只记录日志不重试，单次失败即丢弃该订单。该文档的修复只是**补充了诊断日志**（接单成功记录 `confirmOrderRes`、接单失败时 `logUpload` 一条"影划算确认接单异常"），并**未增加重试机制**——即失败仍然是一次性放弃，只是现在有日志可查，这一点容易被误读为"已修复"，实际只是"可诊断"。
- `confirmOrderList` 内存数组上限 30 条、超出裁剪到 20 条，如果"待确认→待出票"的时间差较大（超过裁剪窗口覆盖的量级），存在匹配不到、订单被丢弃的理论风险；当前代码未对这种情况做兜底或告警。
- 待出票数据转换中 `if (!demands) return null`，即待出票列表条目若缺少 `demands` 字段会被静默过滤为 `null`（随后被 `.filter(item => item && ...)` 排除），没有日志记录这种丢弃，出现这种情况时排查会比较困难。
- 转单无手续费（`hasTransferFee: false`）是和其它三个平台不同的特例，如果后续通用转单逻辑假设"所有平台都有转单费"，需要特别测试影划算分支。

## 关联影院系列

- 影划算作为聚合票务平台，订单按 `standard_id`（映射为内部 `cinema_code`）/`demands.standard_id` 关联本地已注册影院（`getCinemaFlag`），不绑定单一院线。`doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md` 把影划算与票圣、麻花并列讨论订单号关联问题，说明三者在"报价单号/出票单号不一致"这类结构性问题上有相似之处，但这不代表它们共享同一院线系列。

## 提前确认归属

确认接单前调用 resolveTicketOwner，未核实则跳过、记录并节流告警。按真实待出票拉单账号认领，双账号配置的单一来源可立即出票。同单双来源或双账号无可靠来源时跳过并告警，报价和 is_deal 不授权。

## 最近相关变更

- [按拉单账号认领](../../changes/2026-12-17-R06-按拉单账号归属.md) — 确认与出票前校验归属，仅冲突或缺证时转人工。

> 仅列最重要的 3~5 条，均来自 `doc/changes/`。

- `2026-08-04-影划算票圣麻花订单号关联整改说明.md`：确认影划算"报价单号/出票单号分离"（`order_number` 存报价单号、`plat_order_sn`/`order_sn` 存出票单号）的处理逻辑**已对齐、本次无需改动**，当前代码即为此状态。
- `2026-07-25-待报价拉单分页改造说明.md`：确认影划算接口无分页、固定返回 500 条，本期保持现状，容量接近 500 时需重新评估。
- `2026-10-21-非猎人平台拉单证据.md`：影划算是 C1/C2 拉单证据白名单**默认 Top5** 内的平台之一（`lieren,haha,mahua,yinghuasuan,mayi`）。
- `2026-08-19-各平台待出票订单日志补齐oldOrder.md`：核查影划算待出票日志 `oldOrder` 匹配键无需修改。
- `2026-12-16-利润阈值提醒修复与日志收口.md`：统一利润计算为 `calcGrabProfit`，修复非法利润在阈值 0 下误推提醒，收口接口参数与日志中的 `order`/`offerRule`。

## 关于"模板方法是否真正被使用"的核实结论

**结论：影划算的队列/获取器大体遵循模板方法模式，但适配器层存在一处真正值得标注的"绕过基类语义"的特殊重写——不是简单复制旧代码，而是引入了一套基类模板方法没有预期覆盖的自定义两级流程。**

证据：
1. `YinghuasuanOfferQueue` 的结构与另外三个平台完全一致：只实现 `fetchOrders()`/`getStayOfferList()`，调度核心（`findNextOrderToRun`、`orderHandle`、截止时间检查、`_collectQuoteableOrders`/`_recordQuoteableEvidence`）全部复用 `BaseOfferQueue.js`，未重写。
2. `YinghuasuanOrderFetcher` 的 `start()`/轮询/日志/告警同样复用 `BaseOrderFetcher.js`，但它在 `fetchOrders()` 内部新增了 `getStayConfirmOrderAndSure()` 这一整段"确认接单"流程，并维护了额外的实例状态 `this.confirmOrderList`——这部分是基类完全没有的概念（基类只有"拉单→转换→去重→派发"的单级流程），属于影划算平台业务本身决定的必要扩展，而不是对已有基类逻辑的重复搬移。
3. `YinghuasuanAdapter.confirmOrder(params)` 重写了 `BasePlatformAdapter.confirmOrder(order)`，但两者的方法签名、调用语义、触发条件完全不同（基类版本由 `needConfirmOrder` 开关控制、服务猎人平台专用链路；影划算版本是硬编码必须执行的业务步骤，服务自己的接单确认接口）。这种重写**没有破坏**基类的方法契约（因为基类的 `confirmOrder` 本来就设计成可被子类覆盖的模板钩子），但确实说明"基类语义"与"影划算真实业务需求"有错位，提示这是一个在设计模板方法基类时未充分预料到的平台特例。
4. 综合看：影划算不属于"占位继承+整段旧代码搬移"（它确实复用了队列/获取器层面的公共调度骨架），但适配器层的接单确认逻辑是影划算独有、无法被其它平台复用的定制代码，是四个平台里模板方法复用程度相对最低、特殊逻辑最多的一个。
