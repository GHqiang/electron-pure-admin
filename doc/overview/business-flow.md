# 业务全链路现状（报价 → 出票 → 锁座 → 订单）

> R5 的同单双报价共享算价及规则，分别提交并归属平台用户。出票按中标账号反查。暂停仅释放未执行的普通等待单，平台重派时逐单核验出票记录。

> 本文档描述**当前**生效的业务链路。发生变化时直接覆盖更新对应小节——历史演变请查 `doc/changes/` 和 `doc/plans/`。
>
> 最后全面校订日期：**2026-11-30**（首次打底 + 18份平台/影院现状文档交叉核实后修正，核对了 `doc/plans/2026-07-13-报价调度全链路深度分析.md`、`doc/各系列影院报价出票逻辑梳理文档.md`、`BaseOfferQueue`/`BaseTicketQueue`/`BaseBuyTicket` 方法签名，以及10个平台+8个影院系列的逐一代码核实）

## 1. 全链路概览

> [双机专用构建（R4 基线）](../changes/2026-12-17-user9-user10-双设备实跑准备.md) 限定 `mayi`/`mangguo` 两平台与 SFC/Wanda/UME H5/凤凰四系列，经 `dualSession.js` 走 opt-in 多会话登录/单窗登出与 401 隔离，经 `ValidationPanel.vue` / `validationQueues.js` 预检启停并在暂停时自动释放拉单 owner 锁、支持同机另一运行窗口重新选主或安全停机；纯通配跨绑定，按券型、库存和基础顺序选择出票登录，凤凰持卡会员价优先取持卡登录；平台账号按待出票真实来源确定，换号不换平台账号。服务端多会话与脱敏代码已完成（`auto-ticket-service dev @ b055574`），生产 DDL、部署与认证冒烟已完成，待清场、四窗登录、配置发布和预检后实跑。

```
【平台层】拉单(fetchOrders) → 入队(handleNewOrder) → 调度派单(tryStartOne)
   → 报价(orderHandle→singleOffer→submitOffer) → 提交报价给平台
                                                        │
                                   平台确认订单(confirmOrder) 后产生"待出票"订单
                                                        ▼
【影院层】出票(BaseTicketQueue.orderHandle) → 选座策略(StrategyFactory)
   → 登录信息排序(getCinemaLoginInfo) → 报价规则核实(getOrderOfferRule/checkOfferRuleRes)
   → 解锁座位(platManage.unlockSeatByPlat，失败则转单transferOrder)
   → 一键出票(oneClickBuyTicket，各影院系列自实现：选座→锁座→下单→支付→取票码)
   → 提交取票码给平台(submitTicketCode) → 订单完结
```

## 2. 报价（Offer）现状

### 2.1 调度链路（`BaseOfferQueue`）

```
start()
  └ while(isRunning):
      【已核实修正，2026-11-30】实际实现与下方旧描述不同：start() 直接调用 _startFetchLoop()，
      拉单循环与调度器是并行的两条独立链路，不是严格串行的 while 循环。拉单侧用 setInterval 风格的
      定时 tick（间隔取 getFetchInterval()，通常2-5s）+ isFetching 防重入标志；调度器侧持续运行，
      不等待拉单。以下仍保留原 handleNewOrder 之后的处理描述（这部分不变）：
        ├ _collectQuoteableOrders(stayList) 统一过滤（10 个平台队列共用）：
        │   ├ 影院未识别 / 系列禁用 / 无可用登录 — 丢弃并写证据（err_type 17-19）
        │   └ 全局影片屏蔽（blockedFilm，localStorage 本机生效）— reason=blocked_film、err_type=20，不入队
        └ handleNewOrder(item) 逐个处理新单：
            ├ minOfferQueueEndTime 过滤  — 距截止 <3s 不入队
            ├ handledOrders Map 去重    — 容量 handledOrdersCapacity(500)
            ├ insertOrderIntoQueue      — 按 offer_end_time 插入队列（O(n) 线性查找，见技术债）
            ├ 若调度器空闲且本系列未满并发 → 立即派出当前这一单
            └ 若调度器空闲 → 唤醒 startProcessingQueue()

startProcessingQueue()  # 调度器
  └ tryStartOne() 同步循环：
      while(isRunning):
        next = findNextOrderToRun()   # O(n) 扫描整个队列找可执行订单（见技术债）
        if (!next) break               # 队列中没有可派的单（都在并发限制内）就退出，等待外部唤醒
        从队列移除 next → runningCountBySeries++
        orderHandle(next).finally(() => { count--; tryStartOne() })  # 执行完后递归唤醒

orderHandle(order)  # 单订单报价执行
  ├ 影片全局屏蔽即时检查 — 出队执行时再校验一次（覆盖"已入队后才被屏蔽"），命中则补记丢弃证据（force）并直接跳过，不调用平台
  ├ offerHandleTimeout 超时保护与超时守卫（Promise.race，默认 30s，麻花特例 120s；T1-6 起支持由 runConfig 覆盖 offerTimeoutGuardMode/Apps/offerSubmitReserveMs/offerHandleTimeout，默认 off，开启时从 orderHandle 入口起算预算并在入口前/BaseOfferPrice 阶段/金逸候选循环/提交前协作拦截，记录 err_type=13 及 §9.12 监控统计）。**已核实修正**：竟态问题已修复——通过 `timeoutFlag`（`{value, timeoutAt}`）对象传入 `singleOffer`，超时定时器触发后设置 `timeoutFlag.value=true`；`singleOffer` 在 `getEndOfferPrice()` 完成后主动检查该 flag，若已超时则直接返回"报价处理超时，已跳过提交"、**不再继续走 submitOffer**，不会产生竟态脏数据
  ├ minOfferHandleEndTime 截止检查 — 距截止<3s不报价（**已核实：蚂蚁平台并非例外**，`platform-config.js`里`mayi.features.skipOfferEndTimeCheck:true`字面像是跳过，但`MayiOfferQueue`显式覆盖`_shouldSkipOfferEndTimeCheck()`恒返回false，实际对蚂蚁也执行此项检查，该配置字段已是死代码，详见`platforms/mayi.md`）
  ├ fixedOfferToPlatList 检查 — 猎人平台若已走机器报价则跳过（仅限配置的平台）
  ├ lierenFixedOfferToPlatTimeRange — 猎人平台仅9-23点走机器报价，否则走人工/其他渠道
  ├ singleOffer():
  │   ├ getEndOfferPrice()  → 规则匹配 + 成本价计算 + 查询链（券成本/会员价）
  │   ├ calculateFinalPrice() → 动态调价 → 利润加价 → 夜间顶价 → 超限处理 → 成本利润拆分
  │   └ submitOffer() → 提交报价给平台
  └ addOrderHandleRecord() → 写 offer_duration + queue_wait_ms（排队耗时监控指标）
```

### 2.2 并发控制维度

- 分组维度由 `offerConcurrencySeriesKey` 决定（生产配置：按 `app_name`，即每个影院一次只能跑一单）
- 大连锁影院（万达/SFC/UME）可通过 `bigChainSeriesConcurrency` 单独调大并发
- 猎人平台有专属的"是否已走机器报价"检查和时间窗口限制，其余平台没有这类特例

### 2.3 已知瓶颈（详见 architecture.md 技术债表，摘要）

- ~~拉单与调度严格串行，调度器空转~~ **【已核实修正，2026-11-30】此问题已不存在**：当前 `start()` 直接走 `_startFetchLoop()`，拉单与调度是并行的两条独立链路（详见本文档 2.1 节），不再是严格串行的 `await fetchDelay → await fetchOrders`。原方案A的"拉单与调度解耦"已经落地
- **【已核实，2026-11-30】`findNextOrderToRun` 确认仍是线性遍历**：源码 `for (let i = 0; i < this.queue.length; i++)` 从头扫描。**【2026-12-08 已按方案C 优化】**：单次扫描内用 `blockedSeries` 记录已达并发上限的系列、同系列后续订单直接跳过；`bigChainSeriesConcurrency` / `bigChainSeriesTimeout` 的 JSON 解析改为按字典原始字符串缓存，不再"每订单每扫描解析一次"。剩余现状：仍是线性遍历，但每次循环成本已降为"取系列键 + Set 查找"；万级积压时才有明显开销（详见 `known-issues.md` A2）。
- **【已核实修正，2026-11-30】"不会触发批量调度"的判断已过时，实际已优化**：调度器核心循环已从旧设计的 `tryStartOne`（单次只派一单后退出，等 `finally` 回调唤醒下一次）升级为 `_dispatchBatch()`——用 `while (this.isRunning)` 持续循环调用 `findNextOrderToRun()`，直到队列中再无可执行订单才退出，即一次调度即可批量派出所有当前畅通的订单。`handleNewOrder` 的"立即派出当前一单"（路径①）和调度器的 `_dispatchBatch()` 批量派单是并存的两条路径，并非只有前者、没有后者。

### 2.4 失败分类

报价失败原因分类机制见 `doc/changes/` 下多篇"报价失败原因分类"相关变更（如 `2026-06-04-报价失败原因分类.md`、`2026-10-21-报价失败分类缺口修复.md`）——此处只记现状结论，具体分类枚举值待后续补充校订。

「入队前丢弃」类（不参与真实报价失败统计，报表按 `err_type >= 16` 排除）目前为：16=距报价截止不足、17=无可用登录、18=系列或影院被禁用、19=影院未识别、20=影片被全局屏蔽（2026-12-07 新增，见 `doc/changes/2026-12-07-影片全局屏蔽补强.md`）。

## 3. 出票（Ticket）现状

### 3.1 调度链路（`BaseTicketQueue`，影院系列侧）

```
handleNewOrder → startProcessingQueue → 申请或合法绕过 gate → 复核归属 → orderHandle(order, logger, gateLease):
  ├ StrategyFactory.createSeatStrategy(order, logger, isTestOrder)
  │   └ 按 GET_APP_INFO(order.app_name).app_type_code 从 STRATEGY_MAP 取出对应影院系列出票类实例
  │       （STRATEGY_MAP 定义于 src/common/autoTicket/buyTicket/index.js）
  └ buyTicket.singleTicket(gateLease)  # BaseBuyTicket 模板方法
      ① getCinemaLoginInfo()       — 取该影院登录信息列表，排序规则见 loginHelper.js
      ② getOrderOfferRule()        — 向后端 svApi.queryOfferInfo 查报价记录，设置 this.offerRule
      ③ checkOfferRuleRes()        — 校验规则存在、未撤回(rule_status!=="3")、非"金保价"特殊值
      ④ platManage.unlockSeatByPlat() — 按 plat_name 调用对应平台的解锁接口；失败走 transferOrder() 转单
      ⑤ oneClickBuyTicket(item)    — 子类（各影院系列）实现的核心出票：选座→锁座→下单→支付→取票码
         在已有实时算价或建单返回后，先核对逐座实付，缺失则用总价。仅同上下文 diff 独立失效，核对不影响支付决策。
      ⑥ 等待本单支付后卡券更新结算，返回 { profit, qrcode, submitRes, quan_code, card_id, cardNum, offerRule }
         或失败: undefined 或 { offerRule, transferParams }
成功 → 按 app_name 失效 → 等待 saveTicketRecord → 标记 ticketed → 释放已有租约
失败 → 释放已有租约 → 记录失败。已确认的同上下文 diff 独立失效。
人工兜底 → 出票记录页（HistoryTicketRecord.vue）一键清缓存（预填 app_name + 二次确认）→ /runConfig/command/clearCache 广播各新客户端实例清除目标 app_name 的 L0+L1 并回执（/set/runConfig 清缓存指令 tab 核对各实例 ok/failed/skipped 及撤销）
```

> **注意**：`BaseTicketQueue` 层面的"提交取票码给平台"目前是否已统一接入 `platformAdapter.submitTicketCode()`，还是仍由各影院系列 `buyTicket.js` 自行提交——需要在下一次打底校订时去代码里确认（`doc/方案A-核心重构详细设计.md` 中记录这是待办重构项，设计方案见该文档"重构B"）。

### 3.2 影院系列侧公共工具（跨系列复用）

| 工具 | 职责 |
| --- | --- |
| `loginHelper.js` | 登录信息排序：按 `first` 标记优先、当前用户手机号优先、按卡/券归属手机号优先排序三种策略 |
| `cinemaResolver.js` | 影院匹配：优先用 `cinema_code` 精确匹配，降级到名称模糊匹配（`getTargetCinemaCommon`） |
| `movieResolver.js` | 影片/场次匹配：`SERIES_CONFIG` 表记录各系列数据结构差异（`getShowList`/`getShowTime`/`getHallName`/跨天判断），同名影厅用字符相似度排序 |
| `seatResolver.js` | 座位匹配：支持按座位名称（"7排1座"格式）或按行列号精确匹配 |
| `seatPriceHelper.js` | 座位价格统计：按分区统计剩余座位最多的分区价格 |
| `cardQuanHelper.js` | 卡券通用工具 |

### 3.3 已支持的影院系列（8个，含万达）

SFC(乐影)、UME、H5UME、LMA、辰星(chenxing)、凤凰(fenghuang)、金逸(jinyi)、万达(wanda) —— 每个系列固定 6 个子模块：`buyTicket.js`/`offerManage.js`/`cinemaManage.js`/`seatManage.js`/`orderManage.js`/`cardQuanManage.js`。**【已核实修正，2026-11-30】万达并非"开发中未计入"**：核心出票主干流程（选座→锁座→算价→用券支付→取票）已经打通并实现得相当完整，代码量（6文件合计~176KB）已超过金逸（~157KB），已正式注册进策略工厂 `STRATEGY_MAP`（可被调度路由，非占位代码）。【再次核实修正】后端影院-城市映射自动化表/定时任务/接口经二次核实其实已完整落地并挂载运行，首次打底的判断是检索范围不足所致，详见 `doc/overview/cinemas/wanda.md`——该文档也如实说明"稳定性本身无法从代码调研直接下结论，建议结合运维后台的实际出票成功率再做最终判断"。

## 4. 锁座（Seat Lock）现状

锁座逻辑内嵌在各影院系列 `seatManage.js` 中，不同系列的座位数据结构差异较大（见 `movieResolver.js` 的 `SERIES_CONFIG`）。平台侧的"解锁"（订单取消/转单时释放已锁座位）统一走 `platManage.unlockSeatByPlat()` → 对应平台适配器的 `unlockSeat()`。

## 5. 跨平台/跨影院的特殊规则一览

| 平台/影院 | 特殊规则 | 关联现状文档 |
| --- | --- | --- |
| 猎人(Lieren) | 有专属的"已走机器报价"检查和 9-23 点报价时间窗口限制；报价/拉单层模板方法复用良好，但出票层仍是旧代码（与其他平台一致，并非唯一） | [`platforms/lieren.md`](../overview/platforms/lieren.md) |
| 蚂蚁(Mayi) | `platform-config.js` 中 `skipOfferEndTimeCheck: true` 字面像是跳过截止检查，但**已核实为死配置**——`MayiOfferQueue` 显式覆盖方法恒返回 false，蚂蚁实际仍执行该项截止时间保护 | [`platforms/mayi.md`](../overview/platforms/mayi.md) |
| 麻花(Mahua) | 通过 `platform-config.js` 的 `features` 单独覆盖 `offerHandleTimeout=120000`（120s），**已核实确实生效**，优先级高于全局字典配置；根因是金逸系列锁座候选多导致耗时长 | [`platforms/mahua.md`](../overview/platforms/mahua.md) |
| 商展(Shangzhan) | **已核实：已停用**，`PlatformFactory.js` 中注册已注释，不再接入报价；队列/抓取器代码未清理 | [`platforms/shangzhan.md`](../overview/platforms/shangzhan.md) |
| 票圣(PiaoSheng) | **CLAUDE.md 平台清单遗漏的第11个平台**，与"省APP"是完全独立的两个平台（代码、配置均分离），不要混淆 | [`platforms/piaosheng.md`](../overview/platforms/piaosheng.md) |
| 万达/SFC/UME | 大连锁影院，可通过 `bigChainSeriesConcurrency` 单独调大并发上限（而非全局默认的每系列1单） | — |

## 6. 最近相关变更

> 仅保留最近 3~5 条，指向 `doc/changes/` 对应文件。

- [R5 双机验证评审修复](../changes/2026-12-17-R5双机验证评审修复.md)
- [双机专用客户端与 R3 验包准备](../changes/2026-12-17-user9-user10-双设备实跑准备.md)
- [T1-7 gate 指标与埋点接入](../changes/2026-12-17-T1-7-gate指标与埋点接入.md)
- [T1-6 超时守卫配置消费与监控](../changes/2026-12-17-T1-6-超时守卫配置消费与监控.md)
- [T1-5 出票记录页一键清缓存](../changes/2026-12-17-T1-5-出票记录页一键清缓存.md)
