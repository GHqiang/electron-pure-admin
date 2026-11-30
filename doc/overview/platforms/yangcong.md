# 平台现状：洋葱（Yangcong）

> 最后校订日期：2026-11-30

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `yangcong`（约第 6635 行开始）
- 适配器：`src/common/platform/adapters/YangcongAdapter.js`
- 报价队列：`src/common/platform/queues/YangcongOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/YangcongOrderFetcher.js`
- API 模块：`src/api/yangcong-api.js`（文件存在，已确认）

## 报价逻辑现状

- 待报价拉单接口 `queryStayOfferList`：`YangcongAdapter.fetchOrderList` **不传分页参数**，取 `res?.data?.records || []`。`doc/changes/2026-07-25-待报价拉单分页改造说明.md` 明确将洋葱列为"本期不涉及（缺接口文档）"，容量是否够用尚无结论，文档标注为风险观察点——即当前代码**没有翻页逻辑，也没有分页改造的计划落地**，与芒果/守兔/省三个已改造平台不同。
- 订单截止时间（`offer_end_time`）取自接口返回的绝对时间字符串 `orderExpireTime` 换算：`+new Date(item.orderExpireTime)`，是平台直接给出的时间戳（字符串格式类似 `"2024-09-22 21:02:55"`），不是倒计时换算。
- 报价截止时间检查：`YangcongOfferQueue` **未覆盖** `_shouldSkipOfferEndTimeCheck()`，`platform-config.js` 中 `yangcong.features` 也**没有** `skipOfferEndTimeCheck` 字段 → 走基类默认值 `false`，标准截止时间校验生效。
- **报价手续费率为 2%，是四个平台里唯一的例外**（其余默认 1%）：`getPlatFeeRate`（`src/common/autoTicket/buyTicket/common/offerHelper.js`）中显式分支 `if (plat_name === "yangcong") return 0.02;`。此为 2026-10-10 变更（`doc/changes/2026-10-10-洋葱手续费率调整为百分之二.md`）落地后的现状，**仅洋葱调整为 2%，其它平台维持 1%**，历史旧报价记录（`fee_rate` 为 NULL）仍按 1% 展示兜底，不受影响。该费率在报价计算、出票复核（用券/用卡利润复核）、费率落库（`fee_rate` 字段）、历史记录展示等环节统一通过这一个函数生效，无需逐处修改。
- 价格步进：`platform-config.js` 中 `features.priceStep: 1`（整数步进），且不在 `ONE_STEP_PLAT_LIST`（0.1 步进名单）中，两处一致。
- 报价提交参数：`offerParams: ({ order, price }) => ({ tradeno: order.order_number, price })`，接口字段为 `tradeno`（取值为 `order.order_number`，与芒果/蚂蚁取 `order.id` 不同）、`price`，注释注明"与旧版 useYangcongOffer 一致"。
- 转单手续费：【已核实修正】源码实际位置是 `platManage.js:993-1001`（原文引用的 `:888` 行号已过时/不准确，`:888` 实际是换座重试的另一段代码），且该 3%（`* 3 / 10000`）`transfer_fee` 计算是 `orderTransferByPlat` 里**所有平台共用的通用转单手续费公式，并非洋葱专属**——代码注释写的是"洋葱转单是原价的百分之三"，但计算本身不含 `plat_name` 分支判断，对 `hasTransferFee:true` 的平台（芒果、蚂蚁、洋葱、省APP、商展）转单时都会按同一公式算出 3%；`plat_name` 分支（`["yangcong","mayi"].includes(plat_name)`）只用于决定 `supplier_end_price` 取值来源（洋葱/蚂蚁取 `tpp_price`），不影响费率本身是否为 3%。与上面的报价手续费 2% 是两个独立的费率，互不影响（已在 `doc/changes/2026-10-10-洋葱手续费率调整为百分之二.md` 中明确排除混淆点，但该变更文档同样误写了行号 `:888` 且未指出此公式是跨平台共用的，本次核实一并澄清）。

## 出票逻辑现状

- `features.unlockBeforeTicket: true`：出票前需解锁座位，走基类默认模板实现。
- `features.needConfirmOrder: false`：无需确认接单。
- `features.hasTransferFee: true`：转单有手续费（固定 3%，见上节；【已核实修正】该 3% 公式是跨平台共用的通用逻辑，非洋葱独有）。
- 待出票列表 `fetchTicketOrderList`：无翻页，`res?.data || []` 直接返回；`YangcongOrderFetcher` 按 `tradeno` 去重，按 `item.cinema_code && getCinemaFlag(item)` 过滤（**比芒果/蚂蚁多了一层 `cinema_code` 非空前置判断**，其余平台只判断 `getCinemaFlag(item)`），座位号取 `seatNames` 按 `|` 拆分后转空格分隔。
- 出票记录中 `oldOrder` 匹配键与转换后 `order_number` 来源一致，经 `doc/changes/2026-08-19-各平台待出票订单日志补齐oldOrder.md` 核查确认"无需修改"，当前仍成立。

## 已知限制 / 坑

- **拉单无分页能力评估**：待报价接口容量未知（接口文档缺失），`doc/changes/2026-07-25-待报价拉单分页改造说明.md` 列为本期不涉及的风险项，一旦平台侧同刻待报价量超出接口单次返回上限会漏单，但目前无法从代码判断具体上限数值。
- **特有的 `yangcongCinemaListObj` 状态对象**：`YangcongOfferQueue.js` 与 `YangcongOrderFetcher.js` 均从 `@/store/specialNameRule.js` 引入 `useYangcongCinemaList()`，`YangcongOfferQueue.js` 额外把它挂到 `window.yangcongCinemaListObj`。经代码检索（`fetchOrders`/`handleNewOrder` 等方法体内），**该对象在队列/获取器的实际业务逻辑中并未被调用**，仅在构造时创建实例并挂载到 `window`，推测用于外部调试/手动同步影院列表（如通过浏览器控制台写入），属于游离状态，建议后续确认其真实用途或清理。
- 手续费 2% 生效后对洋葱的报价利润门槛变相收紧（成本上升 1 个点），`doc/changes/2026-10-10-洋葱手续费率调整为百分之二.md` 的风险评估中标注为"中风险"，上线后需要关注洋葱报价成功率变化。

## 关联影院系列

- 洋葱作为聚合票务平台，订单按 `standardCode` 映射到本地已注册影院（`getCinemaFlag`），不绑定单一院线。未发现限定洋葱只服务特定系列的代码或文档证据。

## 最近相关变更

> 仅列最重要的 3~5 条，均来自 `doc/changes/`。

- `2026-10-10-洋葱手续费率调整为百分之二.md`：洋葱报价手续费由默认 1% 调整为 2%，全链路（报价计算/出票复核/费率落库/历史展示）统一通过 `getPlatFeeRate` 生效，当前仍是生效中的规则。
- `2026-07-25-待报价拉单分页改造说明.md`：明确洋葱"本期不涉及"分页改造（缺接口文档），容量风险未解除。
- `2026-10-21-非猎人平台拉单证据.md`：洋葱接入 C1/C2 拉单证据采集，但不在白名单默认 Top5（`lieren,haha,mahua,yinghuasuan,mayi`）内，需手动加入 `pullEvidencePlatList` 字典才会产生拉单证据记录。
- `2026-10-17-报价规则影院code类型归一化.md`：该次修复主要影响猎人平台的数字型 `cinema_code`，洋葱未被列为受影响平台（未在该文档中被提及为问题方）。

## 关于"模板方法是否真正被使用"的核实结论

**结论：洋葱的适配器/队列/获取器确认是按模板方法模式实现的，不是"占位继承+内部整段旧代码搬移"。**

证据：
1. `YangcongOfferQueue` 只实现了 `fetchOrders()`（数据格式转换）与 `getStayOfferList()`（拉单包装），未覆盖任何基类调度方法；核心调度逻辑（`findNextOrderToRun`、`orderHandle`、截止时间检查、同系列并发控制、`_collectQuoteableOrders`/`_recordQuoteableEvidence` 证据采集）全部只在 `BaseOfferQueue.js` 中定义一次，洋葱复用而非重复实现。
2. `YangcongOrderFetcher` 只实现了 `fetchOrders()`、`yangcongOrderFetch()`、`getTicketList()`，轮询循环 `start()`、日志心跳告警、`filterNewOrders`、`recordOrder`、`sendNewOrderMsg`、`logOrderEvent` 均复用 `BaseOrderFetcher.js`。
3. `YangcongAdapter` 未覆盖 `BasePlatformAdapter` 的任何默认实现（`unlockSeat`/`confirmOrder`/`submitTicketCode`/`transferOrder` 均走基类模板方法 + `platform-config.js` 配置驱动），只新增了平台必须实现的 `fetchOrderList`、`fetchTicketOrderList`、`submitOffer` 三个方法。
4. 唯一略显特殊、游离于模板方法体系之外的是上面提到的 `yangcongCinemaListObj`（挂载到 `window` 但未被队列/获取器实际调用），属于局部的历史遗留痕迹，不构成"整段搬移旧代码"的证据，影响范围很小。
