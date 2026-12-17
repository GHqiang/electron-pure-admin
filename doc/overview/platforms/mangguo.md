# 平台现状：芒果（Mangguo）

> 双机专包的报价倒计时从原分页取单时起算，重放不延期。分页失败计入拉单异常。双账号同价提交并按中标账号回查。

> 最后校订日期：2026-12-16

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `mangguo`（约第 4032 行开始）
- 适配器：`src/common/platform/adapters/MangguoAdapter.js`
- 报价队列：`src/common/platform/queues/MangguoOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/MangguoOrderFetcher.js`
- API 模块：`src/api/mangguo-api.js`（文件存在，已确认）

## 报价逻辑现状

- 待报价拉单接口 `queryStayOfferList`：`MangguoAdapter.fetchOrderList` 实现**翻页拉取**——`page_size=300`，按响应 `res.data.count`（总数）与"当前页是否满页"双条件判断是否继续翻页，最多翻 `MAX_PAGE=5`（即单轮最多拉 1500 条），任一页失败时保留已拉到的数据降级返回，不整轮作废。这与 `doc/changes/2026-07-25-待报价拉单分页改造说明.md` 中记录的改造方案（page_size 由 100→300 + 按 count 翻页）完全一致，说明该方案已落地到当前代码。
- 订单截止时间（`offer_end_time`）取自接口返回的 `quote_countdown`（倒计时秒数）换算：`+new Date() + item.quote_countdown * 1000`，即以"本地当前时间 + 倒计时"模拟一个到期时间戳，并非平台直接返回的绝对时间戳。
- 报价截止时间检查：`MangguoOfferQueue` **未覆盖** `BaseOfferQueue._shouldSkipOfferEndTimeCheck()`，`platform-config.js` 中 `mangguo.features` 也**没有** `skipOfferEndTimeCheck` 字段 → 按基类默认值 `false`，即芒果走标准的 `minOfferHandleEndTime` 截止时间校验（距截止 ≤ 该毫秒数则跳过报价/移出队列），在 `findNextOrderToRun`、`orderHandle` 入口、`orderHandle` 提交前二次校验三处生效。
- 报价手续费率：`getPlatFeeRate`（`src/common/autoTicket/buyTicket/common/offerHelper.js`）中芒果不在 `NO_FEE_PLAT_LIST`（仅 haha/mahua 免手续费）、不是 shoutu，走**默认分支 1%**。
- 价格步进：`platform-config.js` 中 `features.priceStep: 1`（整数步进，非 0.1），且不在 `constant.js` 的 `ONE_STEP_PLAT_LIST`（0.1 步进名单：yinghuasuan/haha/shoutu/mahua/piaosheng）中，两处互相印证。
- 价格单位换算与提交参数：`offerParams` 返回 `{ order_id: order.id, price: price * 100, offerRule, order }`——芒果提交报价时价格需要 ×100（代码注释明确标注"芒果平台价格需要乘以100"）；`offerRule`/`order` 仅供适配器做秒单利润提醒判断，`MangguoAdapter.submitOffer` 会先解构剔除再调用接口和记录日志（含测试单/异常日志）。
- 利润达标抢单提醒：芒果无秒单接口，`submitOffer` 在接口返回后会异步调用 `maybeNotifyGrabHint(offerRule, order, log)`；当 `localStorage.minGrabProfit` 配置了阈值且 `calcGrabProfit` 计算结果达标时，通过 `sendWxPusherMessage` 推送 `msgType=16`“符合秒单条件，请手动抢单”微信提醒，同平台同订单 10 分钟冷却；非法/缺失利润返回 `NaN` 不推送，提醒异常不影响报价主流程。
- 报价提交 `submitOffer`：测试单模式（`isTestOrder`）直接返回 `{ code: 1, msg: "测试单" }`，不真实调用平台接口。

## 出票逻辑现状

- `features.unlockBeforeTicket: true`：出票前需要调用解锁座位接口（`unlockSeat`，走 `BasePlatformAdapter.unlockSeat` 默认模板实现，芒果适配器未覆盖）。
- `features.needConfirmOrder: false`：无需确认接单，`confirmOrder` 走基类默认空实现。
- `features.hasTransferFee: true`：转单有手续费（具体费率未在本次代码阅读范围内单独确认数值，依据通用转单费率逻辑）。
- 待出票列表翻页：`fetchTicketOrderList` 固定 `page_size: 12`，**未做翻页**（与待报价列表的翻页改造不同，仅待报价侧做了分页改造）。
- 待出票订单数据转换：取 `relation_to_seat` 拼成 `lockseat`（座位号以空格分隔）；按 `getCinemaFlag(item)` 过滤掉无法映射到本地影院的订单；取历史出票记录 `queryTicketList` 做远端去重，避免已出票订单重复下发。
- 出票记录中 `oldOrder` 匹配键与转换后 `order_number` 来源一致（即 `order_number` 字段本身），经 `doc/changes/2026-08-19-各平台待出票订单日志补齐oldOrder.md` 核查确认"无需修改"，当前仍成立。

## 已知限制 / 坑

- 待报价拉单存在 `MAX_PAGE=5` 的硬上限（1500 条/轮），超出部分依赖下一轮从 page=1 重拉 + `handledOrders` 去重兜底，理论上不会漏单，但若平台侧瞬时积压超过 1500 条会出现跨轮延迟。
- `fetchOrderList` 与 `fetchTicketOrderList` 为两套独立接口（`queryStayOfferList` 报价池 / `stayTicketingList` 待出票池），待出票列表未做翻页改造，如果该接口单页条数被平台调低，可能出现待出票漏拉（本次未读到迹象，仅为结构性关注点）。
- 价格需要 ×100 提交，若后续规则引擎传入值的单位假设出错，容易出现数量级错误的报价，需要留意该平台特有的单位转换点。

## 关联影院系列

- 芒果作为聚合票务平台，订单按 `relation_to_cinema.cinema_code` 映射到本地已注册的影院（`getCinemaFlag`），不绑定单一院线；`doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md` 中明确提到"猎人+芒果都有万达订单"，说明芒果订单可覆盖万达等大连锁系列，具体覆盖范围取决于该账号下已对接的影院，不是固定系列。

## 最近相关变更

> 仅列最重要的 3~5 条，均来自 `doc/changes/`。

- [R5 双机验证评审修复](../../changes/2026-12-17-R5双机验证评审修复.md)
- `2026-12-16-利润阈值提醒修复与日志收口.md`：统一利润计算为 `calcGrabProfit`，修复非法利润在阈值 0 下误推提醒，收口接口参数与日志中的 `order`/`offerRule`。
- `2026-08-19-各平台待出票订单日志补齐oldOrder.md`：核查芒果待出票日志 `oldOrder` 匹配键无需修改（与转换后 `order_number` 来源一致）。
- `2026-10-21-非猎人平台拉单证据.md`：芒果接入 C1/C2 拉单证据采集（`_collectQuoteableOrders` + `_recordQuoteableEvidence`），白名单默认 Top5 不含芒果，需手动在 `pullEvidencePlatList` 字典中加入才会产生 C1/C2 记录。
- `2026-10-17-报价规则影院code类型归一化.md`：排查指出芒果的 `cinema_code` 本身是字符串类型，不受该问题影响（问题只影响猎人平台的数字型 `cinema_code`）。

## 关于"模板方法是否真正被使用"的核实结论

**结论：芒果的适配器/队列/获取器确认是按模板方法模式实现的，不是"占位继承+内部整段旧代码搬移"。**

证据：
1. `MangguoOfferQueue` 只实现了 `fetchOrders()`（数据格式转换）与 `getStayOfferList()`（拉单包装），调度核心逻辑（`findNextOrderToRun`、`orderHandle`、截止时间检查、同系列并发控制、报价证据采集 `_collectQuoteableOrders`/`_recordQuoteableEvidence`）全部定义且仅定义在 `BaseOfferQueue.js` 中，芒果没有重复实现或绕过这些方法。
2. `MangguoOrderFetcher` 只实现了 `fetchOrders()`（数据转换）与 `mangguoOrderFetch()`/`getTicketList()`（接口包装），轮询循环 `start()`、日志心跳告警、`filterNewOrders`、`recordOrder`、`sendNewOrderMsg`、`logOrderEvent` 等全部复用 `BaseOrderFetcher.js` 基类实现，未覆盖、未重复。
3. `MangguoAdapter` 未覆盖任何 `BasePlatformAdapter` 的默认实现（`unlockSeat`/`confirmOrder`/`submitTicketCode`/`transferOrder` 全部走基类模板方法，由 `platform-config.js` 的 `params`/`api` 配置驱动），仅新增了平台特有的 `fetchOrderList`（翻页逻辑）、`fetchTicketOrderList`、`submitOffer` 三个必须实现的方法。
4. 唯一的"平台特殊代码"集中在数据字段映射（接口返回字段名→内部统一字段名）和分页循环，这正是模板方法模式期望子类做的事，而不是重复搬移基类已有逻辑。
