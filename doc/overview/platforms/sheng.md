# 平台现状：省APP

> [双账号待出票](../../changes/2026-12-17-R06-按拉单账号归属.md) 待出票请求按账号覆盖 supplierCode，并使用相应账号凭据。

> 最后校订日期：2026-11-30
> 注：源码文件名核实为 `Sheng`（非 `ShengAPP`/`ShengApp`），即 `ShengAdapter.js` / `ShengOfferQueue.js` / `ShengOrderFetcher.js` / `sheng-api.js`；`platform-config.js` 中 key 为 `sheng`，`displayName` 为"省APP"。

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `sheng`
- 适配器：`src/common/platform/adapters/ShengAdapter.js`
- 报价队列：`src/common/platform/queues/ShengOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/ShengOrderFetcher.js`
- API 模块：`src/api/sheng-api.js`

## 报价逻辑现状

- `features.priceStep: 1`，`features.hasTransferFee: true`，`features.unlockBeforeTicket: true`，`features.needConfirmOrder: true`；未覆盖 `offerHandleTimeout`，走全局字典默认值（15s 兜底）。
- `ShengAdapter.fetchOrderList` 实现了**按 count + 满页20翻页**的拉单逻辑（`PAGE_SIZE=20`、`MAX_PAGE=5` 单轮最多100条）：以接口返回的 `count`（`status:"0"` 待报价总数）作为主判断依据，"当前页满20条"作为辅助信号，任一终止条件满足（不满页/已拉够count/空页）即停止；单页失败独立 try/catch，失败时保留已拉到的数据降级返回，不会让整轮返回空数组。
- 报价参数需要 `supplierCode`（即 `shengPlatToken`，存于 `localStorage`）与按座位计算的 `seatInfo`（`offerParams` 中 `seatInfo: JSON.stringify(order.seats.map(seat => ({ seatId, supplierPrice: price })))`），说明省APP报价是**按座位单价提交**，不是按订单总价提交，与其它平台不同。
- 订单奖励字段 `property`（0/1/2/3）对应不同奖励百分比（`rewardsTypeObj`：0→0%，1→1.5%，2→2.5%，3→0%），在 `ShengOfferQueue.fetchOrders` 中转换为 `rewards` 字段；同时还有 `order.quick` 字段区分"快捷订单"（12分钟内须发货）与"特惠订单"（45分钟内须发货）。
- 报价流程同样复用 `_collectQuoteableOrders`/`_recordQuoteableEvidence` 公共管线（2026-10-21 起接入，`doc/changes/2026-10-21-非猎人平台拉单证据.md`），但省APP**不在**拉单证据白名单字典 `pullEvidencePlatList` 的默认 Top5 名单内（默认 Top5 为 `lieren,haha,mahua,yinghuasuan,mayi`），需要运维在 `sys_dict` 手动加入 `sheng` 才会写 C1/C2 证据。

## 出票逻辑现状

- 出票阶段（确认接单 `startDeliver`、解锁、发货/提交取票码）的真正执行路径是 `platManage.js` 的 `PlatCommon` 类，按 `plat_name === "sheng"` 分支调用 `PLAT_API_OBJ.sheng`（`shengApi`），**不经过 `ShengAdapter.js`**。`ShengAdapter.doConfirmOrder()` 是空占位（返回"确认接单功能待实现"），与 `features.needConfirmOrder: true` 配置不一致——该 feature 对省APP当前无实际效果。
- **接单后延迟发货规则（平台强制要求，长期生效）**：省平台要求"接单成功后10秒内调发货接口会失败"，客户端必须保证"接单→发货"间隔 ≥ 10秒。实现在 `platManage.js`：`startDeliver()` 成功时记录 `order.shengConfirmAt` 时间戳；`submitTicketCode()` 发货前调用 `_waitShengDeliverGap()` 按 `SHENG_DELIVER_MIN_GAP=10*1000` 补足等待缺口。该等待受字典开关 `shengDeliverDelayEnable` 控制（`1`=开启等待，未配置/其它值/字典项停用=不等待，等同改造前行为），需要客户端重新拉取字典（刷新页面/重启）才会生效。重新出票（`isAgain`，未走接单流程）不会记录 `shengConfirmAt`，因此不会触发等待。
- `ShengOrderFetcher.fetchOrders` 同时拉取两个状态的待出票列表（`status:"2"` 未接单 + `status:"5"` 已接单）并按 `code` 去重合并，这是省APP特有的双状态拉单模式，其它平台均为单次拉单。
- 换座支持（字典 `supportChangeSeatPlatList` 含 `sheng` 时）：与猎人逻辑对称，按 `changeSeatApplyStatus`（1-拒绝，2-同意/换座成功）判断是否需要重新出票，换座成功同样派发 `newOrder_<appName>` 事件。
- 报价单号与出票单号现状：省APP未被列入 2026-08-04 "影划算/票圣/麻花订单号关联整改"的三平台名单中（该文档仅处理影划算、票圣、麻花），`ShengAdapter`/`ShengOrderFetcher` 当前未见 `plat_order_sn` 字段处理，`order_number` 直接取自平台 `orderCode`/`code`，报价单号与出票单号是否存在不一致问题本次未在代码或变更记录中找到证据，如遇排查需单独确认。

## 已知限制 / 坑

- **架构现状核实（委托任务核实点 a）**：省APP在**报价队列层**（`ShengAdapter`/`ShengOfferQueue`）是真实继承基类并实现模板方法（`fetchOrderList` 含独立的翻页算法、`fetchOrders`/`getStayOfferList`），复用 `_collectQuoteableOrders`/`_recordQuoteableEvidence`，不是占位继承，实现复杂度不低于猎人（翻页逻辑比猎人的水位线拉取更复杂）。但 `doConfirmOrder()` 同样是空占位，且**出票阶段完全不经过 `ShengAdapter`**，走的是 `platManage.js` 里的旧 `PlatCommon` 分支直调 `shengApi`。与猎人/哈哈/麻花一致：新架构只覆盖报价与拉单两层，出票层全平台仍为旧代码。
- 历史 bug（已修复，供排查参考）：2026-06-16 修复了"换座报价检查导致新订单被过滤"问题——启用 `supportChangeSeat` 后，无出票记录的新订单会被错误地用报价记录存在与否来判断是否为"新订单"，页面刷新后若新订单已有报价记录（来自之前会话）会被误判为非新订单从而永远不派发。修复后对齐猎人口径：无出票记录直接 `isNewOrder=true`，仅用会话内 `orderRecord` 做二次防重。
- **分布式报价导致的订单归属坑（结构性限制，非一次性bug）**：省平台的接单订单归属于"报价成功的供应商 token"（`listGrabOrder` 按 `supplierCode=tokens.shengToken` 过滤），多个用户/机器竞速报价同一订单时，只有赢单的那个 `supplierCode` 对应的机器能拉到待出票订单。2026-08-23 排查发现：若该机器的待出票队列本身故障（网络异常/拉单循环卡死），订单会**永久挂起无人接单**，且故障本身无告警。该事故推动新增了"队列拉单心跳告警"（`src/common/core/fetchAlarmMonitor.js`，5分钟无拉单日志或连续拉单失败即微信推送），该告警机制是通用的（`BaseOrderFetcher`/`BaseOfferQueue` 均接入），不是省APP专属，但省APP的"赢单后独占拉单"机制使其对该类故障格外敏感。
- 省APP的 `getCinemaFlag` 登录检查维持标准行为（不跳过），2026-08-23 文档明确记录"曾一度按猎人对齐修改省平台跳过登录检查，经确认后已回退"——即省APP**不**采用猎人式"先接单占位"策略，这是确认过的设计决策，不要再按猎人模式改造。

## 关联影院系列

- 2026-08-23 排查记录的两个具体事故订单分别属于 `cdzyzj`（中影紫荆国际影城北城天街店）和 `lma`（卢米埃上海紫荆影城，LMA系列），表明省APP至少对接 LMA 系列。省APP作为 `plat_name` 同样可通过 `getCinemaFlag` 动态对接其它系列（万达、金逸、H5UME、辰星、UME、凤凰、SFC），具体归属由订单影院决定。

## 最近相关变更

> 仅列最重要的变更，完整列表见 `doc/changes/` 中文件名含"省"或"sheng"的文档。

- `doc/changes/2026-09-30-省平台接单后延迟发货及开关说明.md` — 新增"接单后延迟10秒再发货"的强制等待逻辑与字典开关 `shengDeliverDelayEnable`，这是当前仍在生效的省平台特殊出票规则。
- `doc/changes/2026-08-23-省平台待出票订单不接单排查与修复.md` — 分布式竞价导致订单归属到故障机器从而永久挂起的事故根因分析，并推动新增队列心跳告警机制；同时明确"登录检查不跳过"是确认过的设计，不要对齐猎人模式。
- `doc/changes/2026-06-16-sheng-fetcher-offer-check-fix.md` — 修复换座场景下新订单被报价记录检查误判为非新订单的问题，对齐猎人口径（仅用会话内记录防重）。
- `doc/changes/2026-10-21-非猎人平台拉单证据.md` — 省APP接入统一 C1/C2/A17 拉单证据框架，但不在默认白名单 Top5 内，需手动在字典中加入才生效。
