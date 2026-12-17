# 影院系列现状：金逸（jinyi）

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`jinyi_applet`
- 影院配置位置：`src/store/cinemaList.js`
- 代码目录：`src/common/autoTicket/buyTicket/jinyi/`
  - `buyTicket.js`（出票主流程）、`offerManage.js`（报价）、`cinemaManage.js`（影院/影片/场次匹配）、
    `seatManage.js`（座位）、`orderManage.js`（订单/算价/支付）、`cardQuanManage.js`（卡券）
  - `quanListAdapter.js`（新增的第 7 个纯函数模块，双接口取券结构适配，无网络/无 store 依赖）

## 支持的报价平台

| 平台 | 说明 |
| --- | --- |
| 猎人 / 哈哈 / 芒果 / 省APP / 蚂蚁 / 洋葱 等 | 走通用 `BaseBuyTicket` 模板方法流程，金逸属于"辰星模式"系列（延迟初始化 cinemaManage/cardQuanManage） |

## 特殊业务规则

金逸区别于其他系列（辰星/凤凰等）的核心差异都集中在**券**上，近几个月的变更几乎都是围绕"金逸的券比想象中复杂"展开的：

1. **无主动释放接口**：金逸没有显式的释放座位/取消订单 API。`releaseSeat()`、`cancelOrder()` 直接返回 `{msg: "无释放座位/取消订单接口"}`；转单前改用"重新查询该场次座位接口"来间接触发平台侧释放（`releaseSeatByQuerySeat`）。

2. **券分两条完全不同的链路：电子券 vs 实体券**（`quan_kind`：1=电子券，2=实体券，DB 默认 1，由调用方在 `getNewQuan` 入参时传入，卡券模块自身不做本地判定）：
   - **电子券**：走旧接口 `vistax/voucher/bind` 绑券，算价时 `discount_type` 留空、`voucher_code_type` 固定 `VISTAX_VOUCHER`，这条链路自改造以来逐字段保持不变。
   - **实体券**：绑券要先调 `getQuanSecurityNeed`（预检接口，此前文档写作`security_need`，已更正为实际方法名）预检是否需要安全码——需要就跳过绑定（不调 `add`）、发一次微信提醒、把券置为"绑券异常"状态 3。**【已核实修正】该状态并非不可逆**：源码里给用户的提醒文案原话是"对应券码已置为绑定异常(3)，如需重新启用请在券管理页把券码状态从 3 复位为 1"，支持人工在券管理页改回状态复用，不是永久失效，准确说法应为"不会自动复位，需人工干预"；不需要安全码才继续调 `user/voucher/add` 真正绑定。实体券算价必须传 `discount_type=TP_VOUCHER`、`voucher_code_type=VGC_T`、`card_id` 清空、`pay_type=WECHAT`（不能带会员卡，纯券抵扣），这组参数是对生产抓包逐字段核对出来的，中途出过两次参数错误（先用错 `voucher_code_type`，后又漏传 `discount_type`/`card_id`/`pay_type`）。此外实体券**算价前必须先逐张调验券接口**（`order/voucher/price/`，只接受单张券码，多张票就串行调用），否则算价会报"获取兑换券验券异常"。
   - 两条链路由同一套 `offerRule.quan_kind` 驱动，从卖券→绑券→算价→支付方式全链路保持一致；券种本身不在卡券模块里查库判定，而是由上层"实际选中并用于出票的那条券记录"决定，避免同名不同类型的券混用时被整批当成同一种处理。

3. **双接口取券与合并**：金逸取券需同时请求旧接口 `vistax/voucher/list`（数组结构，`show_name`/`show_desc`/`coupon_code`）和新接口 `user/voucher/list`（用户券包，含团购券，结构为 `{unused,used,disabled}`，字段 `voucher_name`/`voucher_desc`/`voucher_code` 且中文可能以 `\uXXXX` 字面量下发、过期时间是秒级时间戳）。两者并行请求、按券码去重合并（旧接口优先，无券码的条目直接剔除），单侧失败不影响另一侧取券结果（用独立 thunk 隔离同步异常）。这部分结构适配被抽成了独立的纯函数模块 `quanListAdapter.js`。

4. **同名不同类型的券用 `quan_desc` 二次过滤**：金逸同一影院可能存在券名相同但面额/类型不同（`quan_value`）的多种券。选券、库存同步、绑券签名三处都在"券名匹配"基础上叠加了"券描述（`quan_desc` ↔ 接口 `show_desc`）二次过滤"，未配置 `quan_desc` 的券类型行为不变（过滤条件退化为 `true`），避免把同名不同类型的券混在一起核销、拉高虚假库存。

5. **目标座位获取有重试，且现在有"无座位串快速失败"前置判断**：金逸 `/hall/saleable/` 接口偶发返回不完整的座位数据（短时间内多次调用结果不一致），早期固定重试 6 次 × 2 秒，后扩大到 10 次 × 2 秒；2026-11-18 又补了一个前置判断——如果订单本身 `lockseat` 为空（典型场景是对接哈哈平台时座位在"中签"后才由平台回填，拉单时抓到空快照），直接判定失败并给出"订单无座位信息"提示，不再做 10 次盲重试。这一处理挂在金逸自己的 `seatManage.js` 里（因为取座代码各系列互不相同），但触发场景本质是平台层问题，真正的修复（出票前刷新座位回填）落在平台公共层，只对哈哈生效。

6. **券类型维护页支持"券种"字段，但范围严格限定在金逸小程序系列**：`quan_kind` 配置仅对 `app_type_code = jinyi_applet` 生效，辰星等其它系列不受影响；编辑/复制券类型时必须注意表单回填（`QuanDialog.open()` 是逐字段显式拷贝，漏填会把已有的 `quan_kind=2` 悄悄覆盖回默认值 1）。

## 已知限制 / 坑

- 需要安全码的实体券一旦被跳过绑定，券码会被置为状态 3（绑券异常）且**不会自动复位**，只能由管理员在券管理页手工改状态；批量导入同一批券前这些券会被过滤掉，不会重新生效。
- `offerRule.quan_kind` 必须由后端 `queryOfferInfo` 通用合并下发，若后端升级顺序落后于客户端，实体券会静默按电子券处理（不报错，容易被忽略）。
- 金逸接口的重试白名单条目全部在请求拦截器替换占位符之后比对，导致写入白名单里的条目实际上永远不会命中、金逸现有接口基本不会触发网络重试——这是现状而非本次改动引入，排查接口偶发失败时不要误以为会自动重试。
- `voucher_code_type` 是否需要搭配其他字段才能支持"实体券手续费从会员卡扣"的场景尚未验证（目前实体券固定走 WECHAT 支付、不带卡）。
- 报价取会员价已迁移到全系列统一 `memberPriceService`（默认 `memberPriceCacheMode=off`；字典 `memberPriceCacheMode`(off/observe/shadow/on) + `memberPriceCacheAppTypes`/`memberPriceCacheApps` 两级白名单灰度）：L0 可缓存 movieInfo 上下文，L1 缓存每票真实会员价 `real_member_price`；key 必含 sessionId 与实际传给 priceCalculation 的 card_id；只在实际锁到最高价分区时写缓存；本设备出票成功按 app 失效，默认 TTL 90s。旧 `cinemaPriceCache*` 字典不再读取（旧模块保留未删）。详见 `doc/plans/2026-12-15-全系列会员价取价服务与分层缓存设计.md`。
- 报价超时治理（字典 `offerTimeoutGuardMode=off/on`，`offerTimeoutGuardApps` 留空或 `*` 时对所有 app 生效）开启后：金逸取价预算从 orderHandle 入口起算，取价截止为总超时减 `offerSubmitReserveMs`（默认 2000ms）；每个候选座只锁一次（不再最后候选同座 trial / 二层重试），候选上限由 `jinyiSeatCandidateLimit`（默认 10、可调至 60）控制，预算耗尽记 `报价处理超时，取价预算耗尽`；出票锁座重试逻辑不变。应用级执行通道（`offerAppGateMode`）可与出票队列共用；出票首次实时算价后会核对报价会员价与实时价（`verifyMemberPriceAtTicket`，仅同上下文确认 diff 立即失效该 app 会员价缓存。不同上下文记 context_changed，混合分区或本地报价摘要缺失、歧义记 skipped，均不因核对清缓存），详见 `doc/plans/2026-12-15-报价链路超时与应用级并发治理设计.md` 与 `doc/plans/2026-12-15-全系列会员价取价服务与分层缓存设计.md`。

## 最近相关变更

- [T1-3 出票成功失效前置](../../changes/2026-12-17-T1-3-出票成功失效前置.md)

> 按时间顺序，指向 `doc/changes/` 对应文件。

- `2026-12-15-报价超时与应用级并发治理.md` — 金逸取价链路接入超时预算/单候选单次锁座/候选上限字典、应用级执行通道协同（默认 off 灰度）
- `2026-12-15-影院取价本地缓存.md` — 金逸报价「锁座取会员价」接入本地 LRU/TTL 取价缓存，字典 off/shadow/on 灰度；同 key 并发合并、本设备出票成功按 app 失效
- `2026-12-15-全系列会员价取价服务与分层缓存实现.md` — 金逸取价缓存迁移到统一会员价服务（L0/L1、真实会员价、sessionId+card_id key、策略2绕过）；旧阶段一字典不再读取
- `2026-10-30-金逸实体券验券与支付方式.md` — 补上算价前的逐张验券步骤，支付方式按券种分支（实体券 WECHAT、不挂会员卡）
- `2026-10-22-金逸实体券算价传参校正.md` — 用生产抓包校正实体券算价的 `discount_type`/`voucher_code_type`/`card_id`/`pay_type` 取值
- `2026-10-17-金逸实体券算价传券种.md` — 算价接口开始按券种区分 `voucher_code_type`（首版取值后被 10-22 修正）
- `2026-10-15-金逸券种区分与绑券接口分支.md` — 新增 `quan_kind` 字段与双接口绑券分支（电子券/实体券），含两轮评审修订
- `2026-10-12-金逸双接口获取优惠券.md` — 接入新版用户券包接口，与旧接口并行取券、合并去重
- `2026-08-29-金逸用券支持quan_desc区分同名券.md` — 选券/库存同步/绑券三处补充 `quan_desc` 二次过滤
- `2026-07-11-金逸首次出票目标座位缺失修复.md` — 目标座位获取增加重试（后续被 2026-11-18 的哈哈专项变更进一步调整为 10 次重试 + 空座位串快速失败）
- 另见（文件名未含"金逸"但改动涉及 `jinyi/seatManage.js`）：`2026-11-18-哈哈确认后座位下发整改说明.md` — 本质是哈哈平台座位回填时机问题，顺带给金逸取座逻辑加了"空 `lockseat` 快速失败"保护
