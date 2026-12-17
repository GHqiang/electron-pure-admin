# 影院系列现状：UME

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`ume_applet`（在 `src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP` 中注册为 `UmeBuyTicket`，与 `ume/UME_README.md` 描述一致）。
- 涉及的具体影院（`appFlag`，通过 `GET_UME_LIST()` / `cinemaList.js` 的 `getUmeList` getter 按 `app_type_code === "ume_applet"` 筛出）：`hsmzyc`（海上明珠）、`yaolai`（耀莱）等，`orderManage.createOrder()` 里额外看到 `ume`、`renhengmeng`、`tpyyc`（太平洋影城）三个 appFlag 的专属字段分支（见下方"特殊业务规则"）。
- 影院配置位置：`src/store/cinemaList.js`。
- 代码目录：`src/common/autoTicket/buyTicket/ume/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `ume/UME_README.md`（内容详细、与代码基本一致）。

## 支持的报价平台

报价规则匹配走通用框架（`offerRuleMatch` + `getMinAmountOfferRule`），不区分平台专门适配，UME 代码中未见按 `plat_name` 硬编码排除某平台的逻辑。以下是能确认的平台相关差异点（均为跨系列通用常量/字典，非 UME 专属）：

| 平台 / 分组 | 说明 |
| --- | --- |
| 猎人（lieren）等 | 命中 `dictStore.dictInfo.supportChangeSeatPlatList` 的平台在锁座失败时可触发 `platManage.applyChangeSeat()` 申请换座；B 钱包加价走基类，UME 未覆写 |
| 蚂蚁（mayi）等一步报价平台（`ONE_STEP_PLAT_LIST`） | 会员成本价取整步进为 0.1（而非默认 0.5） |
| `TEST_NEW_PLAT_LIST`（如 shangzhan） | 利润为负/低于成本时不直接拦截，用于新平台测试期 |
| lieren/mangguo/sheng/mayi/yangcong/haha/yinghuasuan/shangzhan/shoutu/mahua | 锁座失败重试的"试错次数/间隔"按平台单独配置（`buyTicket.js` 内 `delayConfig` 字典），未命中平台用默认值（10 次、间隔 5 秒） |

> `doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md` 中把 UME 列为"大连锁、订单量级大、2 并发下排队风险高"的系列（与万达、SFC 并列），新增了按 `app_type_code` 配置同系列并发上限的能力，但这是跨系列通用改造，不是 UME 专属平台限制。

## 特殊业务规则

- **灵活用券（autoUseQuanStatus）**：会员价加价规则下，若绑定的 `autoUseQuanStatus === "1"` 且 `supplier_end_price > autoUseQuanPrice`，出票侧登录排序与用卡/用券逻辑都会改走 `auto_quan_value` 对应的灵活用券（`buyTicket.js` 首次出票分支 + `cardQuanManage.useQuanOrCard()`），优先级高于会员卡。
- **会员日报价规则优先**：`offerManage.getMinAmountOfferRule()` 中，`memberDay` 为真且 `offerType === "3"` 的规则会被优先筛出并按 `offerAmount` 从小到大排序，命中即直接返回，不再比较固定价/会员加价。
- **Yaolai（耀莱）专属处理**：
  - 创建订单时（`orderManage.createOrder()`）额外带 `digitalCode: ""`、`isManual: "N"` 两个字段；
  - 耀莱需要先查观影人列表（`findStoreMemberMoviegoersByMemberId`）、再为订单添加观影人（`updateStoreOrderMoviegoers`），这一步在 `buyTicket.js` 里是 `appFlag === "yaolai"` 时才会执行的独立步骤，失败会直接转单；
  - 耀莱绑券逻辑与其它 UME 影院不同（代码注释标注"yaolai绑券逻辑不一样，暂不处理"，当前对耀莱不做异步补券）。
- **`ume`/`renhengmeng`/`tpyyc` 专属字段**：创建订单参数中，`appFlag` 命中这三者时额外带 `fulfillPlace: "影院柜台"`、`fulfillTime: ""`、`fulfillType: ""` 三个字段（`orderManage.createOrder()`），旧梳理文档和 README 均未提及这三个具体 appFlag，本次读代码新发现。
- **第三方 ID 缓存复用（完整版）**：`cinemaManage.getBuyPrevCinemaInfo()` 命中缓存（`cinemaCode`+`cinemaLinkId`+`filmUniqueId` 均存在）时可以跳过城市影院列表查询 + 影片列表查询 + 影片名匹配，比 SFC 的"精简版缓存"覆盖面更大；未见于旧梳理文档和 README。
- **卡余额单位为分**：UME 接口返回的卡余额字段（`cardAmount`）单位是分，出票流程里多处需要 `/100` 转元（如 `cardBalance / 100` 写日志、`syncCardAfterPayment`、V3 字段采集时的 `cardBalanceYuan`），与 SFC（卡余额原生即元）不同，混用时容易算错。
- **锁座失败重试**：非"座位旁边/中间不要留空"类错误时，按平台专属 `delayConfig` 重试（见上表），重试仍失败且命中换座白名单平台则申请换座，否则转单。
- **创建订单接口超时重试**：`orderManage.createOrder()` 检测到 `error.msg` 含"超时"时，延迟 1 秒后重试一次（`isTimeoutRetry` 参数控制，只重试一次避免无限循环）。
- **异步轮询取票码**：与 SFC 类似，`orderManage` 内有异步轮询获取取票码并提交的机制，取不到码时推送消息但不转单（避免重复购票）。

## 已知限制 / 坑

- 卡余额分/元混用是常见踩坑点：读 `cardList` 原始数据（`cardAmount`）时是分，写日志/做差值计算/`syncCardAfterPayment`/V3 字段采集前必须显式 `/100`，新增逻辑时要对照既有代码确认当前变量处于哪个单位。
- Yaolai 的观影人添加、绑券逻辑与其它 UME 影院分叉，维护通用 UME 逻辑时容易忘记排除或适配 yaolai 分支，改动前建议搜索 `appFlag === "yaolai"` 确认影响面。
- `ume`/`renhengmeng`/`tpyyc` 这三个 appFlag 的专属下单字段（`fulfillPlace` 等）散落在 `orderManage.createOrder()` 内联判断里，没有集中说明；新增这三者之外但也需要同样字段的影院时容易漏改。
- 换号出票等待 1 秒是为了避免同 IP 快速换号被风控识别，调整该延迟需要同时考虑风控与出票时效。

## 出票价格核对

UME 读取创建订单后的逐座实付，缺失时回退 paymentAmount（元）。按报价规则保留最高价区或最多座位区，与实际目标座位的 areaId 比对。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 以下按时间从新到旧排列，均已核对代码仍生效。

- `doc/changes/2026-08-19-ume-v3字段采集整改.md`（2026-08-19）：报价/出票侧新增 `calc_path`、`hit_rule_name`、`paymentAmount`、`cardBalance`、`coupons`、`usePath` 等字段采集，用于 V3 日志追踪与根因分析，不涉及业务逻辑改动；`cardBalance` 原始为分，采集时统一转元。
- `doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md`（2026-07-11，跨系列通用改造，涉及 UME）：UME 与万达、SFC 同属"大连锁、订单量级大、2 并发下排队风险高"的系列，新增按 `app_type_code` 配置的同系列并发上限，避免同一影院并发报价导致锁座冲突。
- `doc/changes/2026-08-21-出票队列v3Mode判定修复.md` / `2026-08-21-v3Mode判定竞态补齐修复.md`（2026-08-21，跨系列通用改造，涉及 UME）：修复出票侧订单无 `app_type_code` 时 v3Mode 判定异步完成前的日志错位问题（info 级日志误入异常日志表、明细日志缺失），属日志可观测性修复，不影响出票业务结果。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.2 节）的差异说明

该文档对 UME 报价/出票主流程（规则匹配→会员日优先→会员价/固定价比较、出票的城市影院匹配→场次→座位→最优卡券组合→下单→支付→取票码）的描述与当前代码一致，可继续作为基础参考。但以下内容是该文档生成之后新增、或该文档未覆盖的地方，均已在本文档中补充：

1. **第三方 ID 缓存复用（完整版）**（代码中已存在，旧文档和 README 均未提及，命中后可跳过的查询范围比 SFC 更大）；
2. **`ume`/`renhengmeng`/`tpyyc` 专属下单字段**（旧文档完全没提到这三个具体 appFlag 的字段差异）；
3. **V3 字段采集**（calc_path/paymentAmount 等，2026-08-19，可观测性增强，不改变业务结果，`cardBalance` 口径为分，需 /100 转元，与 SFC 不同）；
4. **同系列并发控制**（2026-07-11，跨系列通用改造，影响报价队列调度节奏，不改变单笔订单的报价/出票逻辑）。

旧文档中记录的"Yaolai 特殊处理""灵活用券机制""会员日报价规则"等核心业务逻辑，经核实在当前代码中均仍然成立，无需修正。
