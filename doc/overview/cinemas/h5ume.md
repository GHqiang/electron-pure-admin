# 影院系列现状：H5UME

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`ume_h5`（在 `src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP` 中注册为 `UmeH5BuyTicket`，`buyTicket.js` 内类名为 `H5UmeBuyTicket`，与 `h5ume/H5UME_README.md` 描述一致）。
- H5UME 与 UME（小程序）共享影院后端，但走 H5 接口，数据结构与字段名有差异（如 `hallId`、`scheduleId`、`scheduleKey` 等），两者是两套独立的子模块代码，不互相调用。
- 涉及的具体影院（`appFlag`，通过 `GET_H5_UME_LIST()` / `cinemaList.js` 的 `getH5UmeList` getter 按 `app_type_code === "ume_h5"` 筛出）：与 UME 常见共用同一影院标识（如 `hsmzyc`），但 `app_type_code` 为 `ume_h5`。
- 影院配置位置：`src/store/cinemaList.js`。
- 代码目录：`src/common/autoTicket/buyTicket/h5ume/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `h5ume/H5UME_README.md`（内容详细，与代码基本一致）。

## 支持的报价平台

报价规则匹配走通用框架，不区分平台专门适配，H5UME 代码中未见按 `plat_name` 硬编码排除某平台的逻辑。能确认的平台相关差异点（均为跨系列通用常量/字典，非 H5UME 专属）：

| 平台 / 分组 | 说明 |
| --- | --- |
| 蚂蚁（mayi） | 超限报价时向下取整（`Math.floor`），不同于其它平台的向下取 0.5/0.1 倍数 |
| 猎人（lieren）等 | 命中 `dictStore.dictInfo.supportChangeSeatPlatList` 的平台在锁座失败时可触发申请换座 |
| `ONE_STEP_PLAT_LIST`（蚂蚁除外的一步报价平台） | 会员成本价取整步进为 0.1 |
| `TEST_NEW_PLAT_LIST`（如 shangzhan） | 利润为负/低于成本时不直接拦截 |

## 特殊业务规则

- **用券场景"创建订单=支付成功"**（H5UME 核心差异点，旧文档与 README 均已记载，代码核实仍成立）：当 `offerRule.offer_type === "1"` 且 `useQuan?.length`（纯用券、`card_id` 为空）时，创建订单接口返回成功即视为支付完成，`buyTicket.js` 里 `!card_id` 分支直接构造 `{code:1, msg:"纯用券时不需要购买"}`，跳过 `orderManage.buyTicket()` 购买步骤；测试模式下更进一步，在**创建订单前**就打印购买参数并释放座位，完全不调用创建订单接口，避免测试时产生真实订单。
- **用券场景创建订单异常"换券重试"**（本次读代码新发现，旧梳理文档、两个系列 README 均未提及，`doc/changes/` 下也没有专门记录该功能的变更文档）：`orderManage.createOrder()` 在用券场景（`isUseQuanScene`）下，若首次下单因券相关异常失败（`isCouponRetryableError` 判定为可重试错误，非超时），会调用 `retryCreateOrderWithCouponSwap()` 自适应换券：
  - 备选券池（`remainQuanList`）数量 ≥ 票数时整批"全量替换"，受 `COUPON_RETRY_LIMIT` 次数上限；
  - 备选池不足票数但 > 0 时逐张"单个替换"累积定位坏券，受 `COUPON_SINGLE_RETRY_LIMIT` 上限；一旦用过全量替换，后续备选不足票数直接停止走转单，不退化为逐个；
  - 备选池耗尽则停止，走转单；
  - 超时错误不触发换券重试（判定为非券类问题），用卡时内部先按超时重试一次。
  - 成功时返回 `finalUseQuan` 标识最终生效的券，供 `buyTicket.js` 用于替换外层 `useQuan`/`quan_code`（影响后续核销扣减、出票记录券码）。
- **会员价计算**：`offerManage.getMemberPrice()` 中 `member_total_price = Math.max(displayPrice * ticket_num, maxSeatPrice) / 100`（取会员价总价与座位最高价中的较大值）；【已核实修正：原表述有误】`divDecimal` 精确除法实际用于 `real_member_price = divDecimal(member_total_price, ticket_num)`（真实会员价，日志中标注"会员价+手续费+服务费"），而非成本价。成本价 `member_cost_price` 的计算是 `discount ? (member_total_price * 100 * discount) / 10000 : member_total_price`，再除以 `ticket_num` 并 `.toFixed(2)`，用的是普通除法 + 四舍五入到 2 位小数，并未经过 `divDecimal`。
- **单店加价（profitAddPrice）**：报价类型不是用券（`offerType !== "1"`）且影院不在 `GROUP_LIST` 中时，从 `localStorage.getItem("profitAddPrice")` 取加价金额叠加到基础报价上。
- **夜间顶价**：`localStorage.getItem("isOpenisNightMaxPrice") == 1` 且当前时间在 1:00-6:00（含）之间时，直接将报价设为平台最高限价 `supplier_max_price`。
- **超限报价处理**：报价超过平台限价时，若字典开关 `isOverrunOffer !== "1"` 直接不报（返回 null）；开启时蚂蚁平台向下取整，其它平台按 0.5（`ONE_STEP_PLAT_LIST` 为 0.1）向下取整数倍调整为限价。
- **卡余额单位为分**：`cardList` 的 `balance` 字段原始为分（【已核实修正：原文件归属有误】`balanceDivisor: 100` 实际位于 `buyTicket.js`（调用 `syncCardBalanceToSv()` 同步到 SV 库时传入），而非 `cardQuanManage.js`），出票成功后日志、`syncCardAfterPayment`、V3 字段采集均需显式 `/100` 转元，与 SFC（原生为元）不同，与 UME（卡余额字段名为 `cardAmount`，同样是分）口径一致但字段名不同。
- **第三方 ID 缓存复用**：`cinemaManage` 同样包含 `tryGetCachedThirdPartyIds` 缓存逻辑，与 UME 类似（完整版，命中后可跳过影院/影片列表查询），未见于旧梳理文档和 README。
- **订单创建接口超时重试**：与 SFC/UME 一致，检测到超时错误延迟 1 秒后重试一次，仅用卡场景内部重试（用券场景超时不重试，直接返回不透出 error）。

## 已知限制 / 坑

- 用券场景"创建订单=支付成功"的特殊语义会影响很多下游逻辑（测试模式、取消订单 vs 释放座位的分支选择、支付结果判断），新增/修改 H5UME 出票流程代码前必须先确认当前改动是否处于纯用券分支（`!card_id`）。
- 换券重试逻辑（`retryCreateOrderWithCouponSwap`，H5UME 独有的"创建订单阶段"换券重试）：【已核实修正：原"只在H5UME实现"表述不准确，排他性断言范围过窄】经交叉核实，`src/common/autoTicket/buyTicket/common/retryConfig.js` 中集中定义了 `COUPON_RETRY_LIMIT`/`COUPON_SINGLE_RETRY_LIMIT`（供 H5UME 使用），LMA（`lma/buyTicket.js`）也有一套对标实现 `retryLockSeatWithQuanSwap()`（"锁座报券已使用时换券重新锁座"），其 `QUAN_SWAP_RETRY_LIMIT = 2` 的注释明确写着"对齐 h5ume COUPON_RETRY_LIMIT"——说明两者是有意对齐的姊妹机制，而非 H5UME 单独存在。准确的表述应是：**创建订单阶段的换券重试**（`retryCreateOrderWithCouponSwap`，因券相关异常触发）是 H5UME 独有；LMA 的换券重试发生在**锁座阶段**（因"券已使用"锁座失败触发），两者阶段不同、代码不共享，但思路和重试上限常量是对齐的。SFC/UME 确认仍只有黑名单+下次出票绕过，没有主动换券重试能力。三者（H5UME 创建订单换券、LMA 锁座换券、SFC/UME 黑名单绕过）尚未统一抽象到公共层，维护时要注意不要混淆"创建订单阶段"与"锁座阶段"两种换券重试。
- 卡余额分/元混用：读取 `balance` 原始值与采集/日志展示前要确认是否已 `/100`，混用会导致日志展示错误或余额判断错误（尽管目前代码里转换点都已处理正确，但新增逻辑时容易再次踩坑）。
- 夜间顶价、单店加价、超限报价三个开关都依赖 `localStorage`，是客户端本地配置，不同机器/环境可能不一致，排查报价异常时需要先确认这几个开关的本机取值。

## 出票价格核对

H5 UME 优先读取建单或等价实时优惠活动的逐座实付（分）。总价采用实时会员总价对应的 payAmount（转元）。只有报价反推值时跳过总价核对。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 以下按时间从新到旧排列，均已核对代码仍生效。

- `doc/changes/2026-08-19-h5ume-v3字段采集整改.md`（2026-08-19）：报价/出票侧新增 `calc_path`、`hit_rule_name`、`paymentAmount`、`cardBalance`、`coupons`、`usePath` 等字段采集，用于 V3 日志追踪与根因分析，不涉及业务逻辑改动；`cardBalance` 原始为分，采集时统一 `/100` 转元。
- `doc/changes/2026-08-07-渲染进程白屏防护与崩溃自愈整改说明.md`（2026-08-07，跨系列通用改造，涉及 H5UME）：两次生产白屏事故发生前最后的订单均为 `mahua/ume_h5/wanxiangh5` 或 `haha/ume_h5/wanxiangh5` 报价，该文档记录了白屏（渲染进程崩溃/无响应）的排查与自愈整改方案，属基础设施稳定性修复，不改变 H5UME 业务逻辑本身。
- `doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md`（2026-07-11，跨系列通用改造，涉及 H5UME 所在的 UME 大类）：新增按 `app_type_code` 配置同系列并发上限的能力，避免同一影院并发报价导致锁座冲突。

> 说明：`doc/changes/` 目录下未找到专门记录"用券场景创建订单换券重试"（`retryCreateOrderWithCouponSwap`）功能上线的变更文档，该功能是本次读代码时发现、旧文档和两份系列 README 均未提及的能力，建议后续补一份变更说明以便追溯。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.3 节）的差异说明

该文档对 H5UME 与 UME 的关系（共享后端、走 H5 接口、字段名不同）、会员价精确除法计算、单店加价、夜间顶价、超限处理、"用券=支付成功"等核心描述与当前代码一致，可继续作为基础参考。但以下内容是该文档生成之后新增、或该文档完全没有覆盖的地方，均已在本文档中补充：

1. **用券场景创建订单异常"换券重试"机制**（`retryCreateOrderWithCouponSwap`，旧文档、两份 README 均未提及，`doc/changes/` 也没有专门记录，是本次读代码新发现的重要能力）；【已核实修正：不是排他能力】"创建订单阶段"换券重试是 H5UME 独有，但 LMA 有阶段不同、思路对齐的"锁座阶段"换券重试（`retryLockSeatWithQuanSwap`，详见"已知限制/坑"一节），两者共享重试次数对齐的设计意图（见 `common/retryConfig.js` 注释），不宜简单称"H5UME 独有"；
2. **第三方 ID 缓存复用**（代码中已存在，旧文档和 README 均未提及）；
3. **V3 字段采集**（calc_path/paymentAmount 等，2026-08-19，可观测性增强，不改变业务结果，`cardBalance` 口径为分，需 /100 转元）；
4. **渲染进程白屏防护**（2026-08-07，跨系列基础设施修复，与白屏事故现场日志中出现的 `ume_h5` 订单有关，但修复内容不针对 H5UME 业务逻辑）。
