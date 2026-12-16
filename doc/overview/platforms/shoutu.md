# 平台现状：守兔

> 最后校订日期：2026-12-16

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `shoutu`
- 适配器：`src/common/platform/adapters/ShoutuAdapter.js`
- 报价队列：`src/common/platform/queues/ShoutuOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/ShoutuOrderFetcher.js`
- API 模块：`src/api/shoutu-api.js`

守兔在 `PlatformFactory.js`、`QueueFactory.js`、`src/common/constant.js` 的 `ORDER_FORM` 中均为正常注册状态（未被注释），是当前正常接入的平台。

## 报价逻辑现状

- `platform-config.js` 中 `shoutu` 配置：`hasTransferFee: false`、`priceStep: 0.1`（0.1 步进报价，`constant.js` 的 `ONE_STEP_PLAT_LIST` 中也包含 `shoutu`）、`unlockBeforeTicket: true`、`needConfirmOrder: true`（需要确认接单）。
- `ShoutuAdapter.fetchOrderList` 对待报价列表做了翻页加固（见代码注释）：接口固定每页上限 50 条（`PAGE_SIZE = 50`），单轮最多翻 `MAX_PAGE = 5` 页（上限 250 条）；翻页依据 `res?.data?.total` 与 `res?.data?.totalPage` 双保险终止，`totalPage` 取不到时用 `total` 估算，仍取不到则靠"当前页不满页"自然终止；单页失败时保留已拉到的数据降级返回，不再整轮返回空数组。
- `ShoutuOfferQueue.fetchOrders` 将待报价原始字段 `orderUUID`→`id`、`unitInitPrice`→`tpp_price`、`maxPrice`→`supplier_max_price`、`orderId`→`order_number`，并额外取出 `needInvoice`（手续费分档依据）和 `isLovers`（是否情侣座）挂到订单对象上；`rewards` 固定为 0（注释"守兔无奖励，只有快捷"）。
- 报价提交参数（`offerParams`）需要 `orderUUID`、`userUUID`（从 `localStorage` 的 `shoutuPlatUserUUID` 取）、`price`，并附带供适配器判断秒单利润的 `offerRule`/`order`；`ShoutuAdapter.submitOffer` 会先剔除后两者再调用接口和记录日志（含测试单/异常日志），实际提交仍与旧版 `useShoutuOffer` 保持一致。
- 利润达标抢单提醒：守兔无秒单接口，`submitOffer` 在接口返回后异步调用 `maybeNotifyGrabHint(offerRule, order, log)`，按 `minGrabProfit` 阈值与 `calcGrabProfit`（手续费按 `getPlatFeeRate` 的 `needInvoice` 分档）判断，达标时推送 `msgType=16` 微信提醒，同平台同订单 10 分钟冷却；非法/缺失利润返回 `NaN` 不推送，提醒异常不影响报价主流程。
- **手续费按 `needInvoice` 分档（当前生效的核心规则）**：守兔已不在免手续费名单 `NO_FEE_PLAT_LIST`（`constant.js` 第 26 行【已核实修正：原文误写"第 23 行"，23 行实际是 `MIN_ALLOW_OFFER_SJC`，`NO_FEE_PLAT_LIST` 定义在第 26 行】：`["haha", "mahua"]`，守兔已被移出）。统一费率函数 `getPlatFeeRate(order)`（`src/common/autoTicket/buyTicket/common/offerHelper.js`）对守兔订单的规则：
  - `needInvoice == 1`（需发票）→ 费率 1%（0.01）
  - `needInvoice == 0` 或字段缺失/异常（不需发票或取不到）→ 费率 6%（0.06，保守处理，避免少收）
  - 该费率在报价环节（`calculateCostProfit`）与出票环节（`cardQuanManage` 等用卡/用券利润复核，共 15 处）保持一致计算，避免报价和出票两端口径不一致。
- `needInvoice` 字段需要在**两条独立拉单链路**都解析出来才能让 `getPlatFeeRate` 拿到正确值：
  - 报价链路：`ShoutuOfferQueue.js`（待报价列表接口 `queryStayOfferList` / `list-wait-quote-order`）
  - 出票链路：`ShoutuOrderFetcher.js`（中签订单接口 `stayTicketingList` / `pc-order/page-order`）
  两处代码目前均已正确取出 `needInvoice` 挂到 order 对象上（历史上报价链路曾经漏改，已修复，见下方"最近相关变更"）。

## 出票逻辑现状

- 出票前需解锁座位（`unlockBeforeTicket: true`），解锁参数为 `{ orderUUID: order.id }`。
- 提交取票码参数为 JSON 字符串形式：`{ orderUUID, orderTicketCodeList: [{ code, realSeat, splitType: 0, realSeatIndexList, id: 0 }] }`，`realSeat`/`realSeatIndexList` 均从 `order.lockseat`（空格分隔的座位字符串）解析排、座信息。
- 转单参数需要 `operatorId`/`userUUID`（均取自 `localStorage.shoutuPlatUserUUID`）与取消理由 `reason`。
- `ShoutuAdapter.fetchTicketOrderList` 固定 `queryStatus: 3`，返回路径为 `res?.data?.page?.list`（注意比待报价列表多一层 `page`）。
- `ShoutuOrderFetcher.fetchOrders` 中座位字符串处理：`lockseat` 先用 `removeParenthesesContent` 去括号内容，再把"号"替换为"座"。
- 守兔需要确认接单（`needConfirmOrder: true`）。`ShoutuAdapter.doConfirmOrder` 本身确实是占位实现（`// 守兔平台需要确认接单，但旧实现中没有相关逻辑`，直接返回 `{ msg: "确认接单功能待实现" }`），且该方法从未被实际调用（唯一会调用 `platformAdapter.confirmOrder()`→`doConfirmOrder()` 的地方是 `BaseOrderFetcher.js`，但那里限定 `plat_name === "lieren"` 才触发，守兔不走这条路径）。
  **【已核实修正】但这不等于"确认接单功能未实现/未对接"**：真正生效的确认接单逻辑在另一个文件里——`src/common/autoTicket/buyTicket/platManage.js` 的 `startDeliver()` 方法，对 `plat_name === "shoutu"` 会组装 `{ orderUUID }` 参数并调用 `PLAT_API_OBJ["shoutu"].confirmOrder(params)`（即 `src/api/shoutu-api.js` 的 `confirmOrder` → `/yp-api/ticket/order/confirm-issue`），是真实的接口调用而非占位。该方法在 `platManage.unlockSeatByPlat()` 中对守兔分支有调用：`console.warn("守兔准备接单", ...) → await this.startDeliver({ plat_name, orderUUID: id }) → await this.unlockSeat(...)`，且 `unlockSeatByPlat()` 被 `src/common/core/BaseBuyTicket.js`（出票主流程第 4 步"平台解锁座位"）在非测试单、非重新出票场景下实际调用。即：**确认接单在出票流程里是生效的，只是实现位置在 `platManage.js` 而不是 `ShoutuAdapter.doConfirmOrder`**——这与适配器类里按平台分支实现业务逻辑的常见模式不同，排查"确认接单"问题时应该去看 `platManage.js` 的 `startDeliver`，而不是误以为这一步完全没有实现。

## 已知限制 / 坑

- **【已核实修正】`doConfirmOrder` 占位 ≠ 确认接单未实现，真实逻辑在 `platManage.js`**：`ShoutuAdapter.doConfirmOrder` 确实只是占位且从未被调用（经交叉核实：`platformAdapter.confirmOrder()` 只在 `BaseOrderFetcher.js` 中限定 `plat_name === "lieren"` 时触发，守兔不走这条路径）。但真正生效的确认接单逻辑在 `src/common/autoTicket/buyTicket/platManage.js` 的 `startDeliver()` 方法里：对守兔会调用 `PLAT_API_OBJ["shoutu"].confirmOrder({ orderUUID })`（真实接口 `/yp-api/ticket/order/confirm-issue`），并在 `platManage.unlockSeatByPlat()`（被出票主流程 `BaseBuyTicket.js` 实际调用）中对守兔分支生效执行。排查"确认接单"问题时应该看 `platManage.js` 的 `startDeliver`，而不是误以为这一步完全没有实现——此前的表述方式与"万达城市映射文档误判后端服务不存在"是同一类错误（只是搜索范围没扩到 `platManage.js`）。
- **手续费分档是 2026-08-11 才生效的规则**，之前守兔是免手续费平台（曾在 `NO_FEE_PLAT_LIST` 内）。如果看到更早的分析/日志假设守兔手续费为 0，已经不成立。
- `needInvoice` 字段仅守兔订单有，缺失/异常时保守按 6% 计算（即不会出现"少收手续费"的情况，但可能出现"原本 1% 的单因为字段暂时取不到被误按 6% 计算、利润被低估、报价竞争力下降"的情况）。
- 待报价拉单翻页存在平台侧硬上限：单页最多 50 条、单轮最多翻 5 页（250 条）；超过该规模的瞬时积压订单仍可能拉不全，需关注该上限是否够用。
- `ShoutuOfferQueue` 的 `handledOrders` 去重 key 是 `` `${platName}_${order_number}` ``（带平台前缀），与部分其他平台队列直接用 `order_number` 做 key 不同，混用/对照日志时需注意。

## 关联影院系列

- 代码中无平台与影院系列的硬编码绑定：`getCinemaFlag`/`getCinemaFlagDetail`（`src/utils/utils.js`）按订单的影院名称/`cinema_code` 与各影院系列登录配置（`cinemaList.js` store）动态匹配，守兔订单可关联任意已配置登录信息的影院系列，与其他平台机制一致。

## 最近相关变更

> 仅保留最近 3~5 条，指向 `doc/changes/` 对应文件。

- `doc/changes/2026-08-11-守兔手续费按needInvoice分档整改说明.md`——当前生效的手续费分档规则（1%/6%）的完整设计与实施记录，含报价/出票两端口径统一、报价链路曾漏改 `needInvoice` 的修订说明。
- `doc/changes/2026-07-25-待报价拉单分页改造说明.md`——守兔待报价拉单翻页加固方案（本文档"报价逻辑现状"中翻页上限 50/5页 的出处）。
- `doc/changes/2026-08-19-各平台待出票订单日志补齐oldOrder.md`——核查守兔等平台"新的待出票订单"日志的 `oldOrder` 匹配键（`orderId`）与转换后 `order_number` 一致，未改动守兔业务逻辑。
- `doc/changes/2026-12-16-利润阈值提醒修复与日志收口.md`——统一利润计算为 `calcGrabProfit`，修复非法利润在阈值 0 下误推提醒，收口接口参数与日志中的 `order`/`offerRule`。
