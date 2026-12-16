# 平台现状：票圣（PiaoSheng）

> [双账号待出票](../../changes/2026-12-17-R06-按拉单账号归属.md) 订单详情随归属账号查询，绑定账号的 devCode 和 token 不允许被调用参数覆盖。

> 最后校订日期：2026-12-17
>
> **命名澄清（先读这段）**：`src/common/platform/adapters/PiaoShengAdapter.js` 对应的平台中文名是**"票圣"**，
> 不是"省APP"。"省APP"对应的是另一个独立文件 `ShengAdapter.js`（`platform-config.js` 中 key 为 `sheng`）。
> `piaosheng`（票圣）与 `sheng`（省APP）是两个完全不同、各自独立接入的平台，CLAUDE.md 中"猎人/省APP/芒果/
> 蚂蚁/洋葱/影划算/商展/哈哈/守兔/麻花"的平台清单遗漏了"票圣"，实际平台数应为 11 个。
>
> 核实依据（均为亲自读取代码后确认，非推测）：
> 1. `src/common/platform/configs/platform-config.js` 中存在两个独立配置块：
>    - `piaosheng: { name: "piaosheng", displayName: "票圣", ... }`
>    - `sheng: { name: "sheng", displayName: "省APP", ... }`
>    两者字段结构完全独立（`piaosheng` 的 `unlockBeforeTicket: false`，`sheng` 无此字段设为默认；两者 `api`/`params` 的字段形状均不同），不是同一配置的两种写法。
> 2. `PiaoShengAdapter.js` 文件头注释：`// 票圣平台适配器` / `// 实现票圣平台特定的API调用和参数转换逻辑`，类的 JSDoc 注释同样写"票圣平台适配器"；构造函数内部 `super("piaosheng", piaoshengApi, logger, isTestOrder)`，对应 API 模块 `@/api/piaosheng-api.js`。
> 3. `ShengAdapter.js` 文件头注释：`// 省APP平台适配器` / `// 实现省APP平台特定的API调用和参数转换逻辑`，构造函数 `super("sheng", shengApi, logger, isTestOrder)`，对应 API 模块 `@/api/sheng-api.js`。两者 API 请求实例、store token 字段（`tokens.shengToken` 仅 `ShengAdapter` 使用）均不同。
> 4. `src/common/constant.js` 的 `ORDER_FORM` 枚举中二者同时存在且分列两条：`sheng: "省APP"` 与 `piaosheng: "票圣"`，进一步印证平台体系里二者是并列的两个平台，而非别名关系。
> 5. `doc/changes/2026-07-14-批量同步新平台报价规则.md` 的"使用场景"举例"新增'票圣'平台，参考'猎人'平台报价 → 批量同步"，说明票圣是作为一个独立的新平台被引入系统的，有自己的报价规则同步需求。
> 6. `src/common/platform/adapters/` 目录下同时存在 `ShengAdapter.js` 与 `PiaoShengAdapter.js` 两个文件（而不是只有其中一个），这本身就说明两者是不同类，不存在"用英文名代替中文名"的情况。
>
> 结论：PiaoSheng = 票圣（第 11 个平台，CLAUDE.md 清单遗漏），与"省APP"（Sheng）无关。本文档只覆盖票圣；"省APP"的现状文档请建 `doc/overview/platforms/sheng.md`（本次任务未要求，未创建）。

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `piaosheng`
- 适配器：`src/common/platform/adapters/PiaoShengAdapter.js`
- 报价队列：`src/common/platform/queues/PiaoShengOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/PiaoShengOrderFetcher.js`
- API 模块：`src/api/piaosheng-api.js`

票圣在 `PlatformFactory.js`、`QueueFactory.js`、`src/common/constant.js` 的 `ORDER_FORM` 中均为正常注册状态，是当前正常接入的平台。

## 报价逻辑现状

- `platform-config.js` 中 `piaosheng` 配置：`hasTransferFee: false`、`priceStep: 0.1`（`constant.js` 的 `ONE_STEP_PLAT_LIST` 中也包含 `piaosheng`）、`unlockBeforeTicket: false`（注释"票圣不需要解锁"，出票前流程与大多数平台不同）、`needConfirmOrder: true`。
- `PiaoShengOfferQueue.fetchOrders` 将待报价原始字段映射：`salePrice`→`tpp_price`、`discountPriceUp`→`supplier_max_price`、`buyNum`→`ticket_num`、`standardId`→`cinema_code`、`biddingEndtime`→转时间戳的 `offer_end_time`、`buySeats`→`lockseat`；`rewards` 固定为 0（注释"票圣无奖励，只有快捷"）。
- `PiaoShengAdapter.submitOffer` 支持"直接抢单"（`isDirectGetOrder`）特殊逻辑：当传入 `{ order_id, offerRule, order }` 形式的参数时，会内部换算成接口所需的 `putOrderId`/`biddingPrice`，并通过 `_getProfit(offerRule, order)` 估算预计利润；若 `localStorage.minGrabProfit` 设置了阈值且预计利润达标，则把 `isDirectGetOrder` 置为 `1`。`_getProfit` 已委托 `offerHelper.calcGrabProfit(offerRule, order)`（与麻花、无秒单接口平台抢单提醒共用同一实现）：关键字段缺失/非法返回 `NaN`（不置 1），合法零成本/零利润返回数值 `0`；异常日志只记录 `apiParams`，不记录整单 `order`/`offerRule`。
- `_getProfit` 中的手续费费率统一走 `getPlatFeeRate(order)`（`common/offerHelper.js`），票圣不在免手续费名单 `NO_FEE_PLAT_LIST`（`["haha", "mahua"]`）中，按默认 1% 计算（2026-08-11 整改后行为，之前是按 `NO_FEE_PLAT_LIST` 直接判断，行为等价，只是费率来源统一了）。

## 出票逻辑现状

- 出票前**不需要解锁**座位（`unlockBeforeTicket: false`），这是与多数平台的关键差异点。
- 提交取票码参数结构较特殊：`{ getOrderId, imgInfo: [{ url: "", info: qrcode, code, ticketPassword: "", getTicketType: 0, maySeats, realmaySeats, seats, entryType: 0 }] }`，座位信息按空格拆分后分别填入 `maySeats`/`realmaySeats`/`seats`。
- **票圣报价单号与出票单号不一致**（`doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md` 记录的整改）：`PiaoShengOrderFetcher.fetchOrders` 拉到待出票列表后分两步处理——
  1. 初始转换把待出票列表 ID 存为 `plat_order_sn`（平台出票单号），`order_number` 先占位为同一个 ID；
  2. 调用 `orderDetail({ getOrderId })` 获取订单详情后，用返回的 `res.putOrderId`（报价单号）替换 `order_number`/`offer_order_number`，使出票记录的 `order_number` 与报价记录对齐，支持互查。
  前端 `HistoryTicketRecord.vue` 对 `["yinghuasuan", "piaosheng", "mahua"]` 三个平台做了搜索转换：用户按（原始）出票单号搜索时自动转成按 `plat_order_sn` 查询。
- `PiaoShengOrderFetcher` 逐条调用 `orderDetail` 获取 `cinema_code`（`res.standardId`）后才能走 `getCinemaFlag` 过滤匹配影院，与大多数平台"列表接口直接带 cinema_code"不同，拉单链路多了一次详情请求。
- 换座标识字段为 `acceptChangeseat`（注意拼写：中间 `s` 小写，不是 `acceptChangeSeat`）——代码注释特别强调过这一点（见下方"已知限制/坑"）。

## 已知限制 / 坑

- **`acceptChangeseat` 字段拼写踩坑（已修复，但要记住正确写法）**：`PiaoShengOrderFetcher.js` 代码注释原文："平台返回字段为 acceptChangeseat（小写s）——与解构名/下游 getAllowChangeSeatText 统一。⚠️ 此处曾误写 acceptChangeSeat 简写引用未定义变量，map 阶段抛 ReferenceError 被外层 catch 吞掉 → 整轮拉单中断 → 票圣不接单（2026-08-20 修复）"。即：拼错这个字段大小写会导致**整轮拉单异常被静默吞掉、票圣完全不接单**，且表现为"安静地没有新订单"而不是报错，排查类似"票圣突然不接单"问题时应优先检查这个字段名。
- 出票不需要解锁（`unlockBeforeTicket: false`），如果照搬其他平台"先解锁再出票"的通用流程去排查票圣问题，会误判。
- 报价单号与出票单号不一致，`order_number` 在拉单的"初始转换"和"详情替换后"两个阶段值不同；查日志/数据库时要清楚当前看到的是哪个阶段的值，必要时用 `plat_order_sn` 辅助核对。
- `orderDetail` 详情请求是逐条串行调用（`for` 循环 `await`），待出票订单量较大时该链路耗时会随订单数线性增长。
- **【已核实补充】`PiaoShengAdapter.doConfirmOrder` 同样只是占位，但确认接单在出票主流程里是真实生效的**：经交叉核实，`PiaoShengAdapter.doConfirmOrder` 直接返回 `{ msg: "确认接单功能待实现" }`，且从未被调用（`platformAdapter.confirmOrder()` 只在 `lieren`/`yinghuasuan` 走到）。真正的确认接单逻辑在 `src/common/autoTicket/buyTicket/platManage.js` 的 `startDeliver()`：对 `plat_name === "piaosheng"` 组装 `{ orderId }` 并调用 `PLAT_API_OBJ["piaosheng"].confirmOrder(params)`（真实接口请求），且在 `platManage.unlockSeatByPlat()`（出票主流程 `BaseBuyTicket.js` 第4步会调用）中对票圣分支确实执行了 `await this.startDeliver({ plat_name, orderId: id })`。排查"确认接单"问题时应看 `platManage.js` 而不是 `PiaoShengAdapter.doConfirmOrder`。

## 关联影院系列

- 代码中无平台与影院系列的硬编码绑定：`getCinemaFlag`/`getCinemaFlagDetail`（`src/utils/utils.js`）按订单的 `cinema_code`（来自订单详情接口 `res.standardId`）与各影院系列登录配置（`cinemaList.js` store）动态匹配，票圣订单可关联任意已配置登录信息的影院系列，与其他平台机制一致。

## 最近相关变更

> 仅保留最近 3~5 条，指向 `doc/changes/` 对应文件。

- `doc/changes/2026-08-04-影划算票圣麻花订单号关联整改说明.md`——票圣报价单号/出票单号关联整改的完整设计与实施记录（`plat_order_sn`/`order_number` 两字段方案），本文档"出票逻辑现状"中单号不一致部分的出处。
- `doc/changes/2026-12-16-利润阈值提醒修复与日志收口.md`——记录票圣/麻花统一 `calcGrabProfit`、非法利润返回 `NaN`、异常日志剔除 `order`/`offerRule`。
- `doc/changes/2026-08-11-守兔手续费按needInvoice分档整改说明.md`——该次整改同步把 `PiaoShengAdapter._getProfit` 的手续费费率改为统一走 `getPlatFeeRate(order)`（票圣按默认 1% 计算，行为与改造前等价）。
- `doc/changes/2026-07-25-待报价拉单分页改造说明.md`——票圣待报价拉单 `pageLimit` 由 200 调整为 300（参数微调，未做翻页改造）。
- `doc/changes/2026-07-14-批量同步新平台报价规则.md`——票圣作为新增平台被纳入"批量同步报价规则"功能的典型使用场景（参考猎人平台规则批量同步）。
