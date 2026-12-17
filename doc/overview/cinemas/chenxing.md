# 影院系列现状：辰星（chenxing）

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`chenxing_applet`（`src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP.chenxing_applet` → `ChenxingBuyTicket`；报价入口 `commonOfferHandle.js` 中按 `GET_CHENXING_LIST().includes(appFlag)` 分发到 `chenxing/offerManage.js`）。
- 涉及的具体影院（`appFlag`，示例）：`xingfulanhai`（幸福蓝海自营）、`guangmeiwenhua` 等，均为同一套辰星代码，按 `app_name` 区分登录信息与个性化开关。
- 影院配置位置：`src/store/cinemaList.js`（`getChenxingList` getter 按 `app_type_code === "chenxing_applet"` 筛选）。
- 代码目录：`src/common/autoTicket/buyTicket/chenxing/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `chenxing/CHENXING_README.md`。
- **API 版本区分**：通过 `GET_APP_INFO(appFlag)?.api_version` 判断，支持 `"3.0C"` 与 `"C"` 两套接口形态，影响城市影院列表获取、座位布局参数、会员价取价方式、卡券使用方式、价格计算参数等多处（代码中 `this.api_version` 在 `buyTicket.js`/`offerManage.js`/`cinemaManage.js`/`seatManage.js` 构造时统一读取）。目前生产重点使用的幸福蓝海（`xingfulanhai`）为 **3.0C** 版本。

## 支持的报价平台

报价规则匹配走通用框架，辰星侧无平台专属报价分支；但有辰星专属的"排除特殊会员活动档位"过滤（见下）。

| 平台 | 说明 |
| --- | --- |
| 猎人（lieren）等通用供应平台 | 走基类统一报价匹配、B 钱包加价判断，辰星侧另加特殊会员活动过滤后再参与竞价 |

## 特殊业务规则

- **延迟初始化**：`cinemaManage` 和 `cardQuanManage` 不在 `initModules()` 中创建，而是在 `oneClickBuyTicket()` 首次调用时才 `new`（因为它们依赖 `offerRule` 和 `currentParamsList`，这些在 `getOrderOfferRule()` 之后才可用）。报价侧 `offerManage.js` 的 `initModules(order)` 则在报价场景下直接传 `undefined` 初始化 `cinemaManage`。代码已确认与此描述一致。
- **登录信息要求**：辰星要求登录信息必须含 `member_pwd`（会员密码），`getCinemaLoginInfo()` 过滤条件为 `mobile && session_id && member_pwd` 三者齐全，缺一不可用于出票。
- **3.0C / C 双版本差异**（代码已逐一核实存在）：
  - 会员价获取：3.0C 从座位布局的 `discountList` 取有卡优惠活动最低价（`price - cinemaPayAmount + serviceAddFee`），无则取无卡优惠，再无则用 `cinemaPlanDto.standardPrice`；C 版本从 `areaInfoList` 取区域最高价，`memberPriceRule=="2"` 时按座位占比取价。
  - 锁座参数：3.0C 用 `featureAppNo`/`sessionCode`；C 版本用 `sessionId`。
  - 卡券使用：3.0C 必须有卡（`defaultCardNo`）；C 版本支持无卡场景。
  - 价格计算参数：3.0C 用 `ticketCouponCode`；C 版本用 `activityKey`。
- **辰星报价取价过滤强化**（2026-08-27 整改，代码已确认存在于 `offerManage.js`/`seatManage.js`）：幸福蓝海等门店的"周X会员日/会员活动"特惠档位（如 19.9/30 元）名义价很低，但兑现条件是"持特定等级储值卡 + 服务端身份校验扣款"，自动化渠道无法保证命中，若把这类档位当成本价会导致"用完卡发现无利润"连环转单。现用 `src/utils/specialMemberActivity.js` 中的 `isSpecialMemberActivity(item)` 统一过滤：
  - 优惠组名匹配 `/会员日|周[一二三四五六日天]会员活动/` 的档位直接排除；
  - 或 `ruleName` 本身是 `NN_N` 价格格式且数值等于该档位有效价（原有判定保留）。
  - 【已核实修正】原文称"过滤发生在 3.0C 的 `discountList` 处理环节（`chenxing/seatManage.js` 约 L270 附近，`offerManage.js` 消费其结果）"——经核实文件归属有误：`isSpecialMemberActivity` 的实际过滤调用点在 `chenxing/offerManage.js` 内（约 L270-272），该处先从 `this.seatManage.getSeatLayout()` 取回 `discountList`，再用 `.filter(item => !isSpecialMemberActivity(item))` 就地过滤；`chenxing/seatManage.js` 本身并不包含 `isSpecialMemberActivity` 或该过滤逻辑（`getSeatLayout()` 只负责取座位布局原始数据，不做会员活动档位过滤）。准确表述：过滤发生在 `chenxing/offerManage.js` 约 L270-272，被排除档位记 L2 日志"过滤会员特惠类优惠档位"。
  - 配套在 `orderManage.js` 的 `priceCalculation` 增加 `priceMatched` 标记（试算结果是否与预计会员价一致），仅用于日志留痕排查，不改变转单/换卡流转逻辑。
  - **已知遗留**（文档自述，未实施）：目前无法区分持卡等级与活动等级，只能整体排除这类档位，后续治本方案（卡等级字段入库 + 交集校验）尚未落地。
- **幸福蓝海（xingfulanhai）上游限流韧性整改**（2026-11-08 一期+二期，2026-11-14 文案补充，代码已确认存在，作用范围仅 `app_name="xingfulanhai"`）：
  - 识别文案：`src/utils/http/rateLimitGuard.js` 的 `RATE_LIMIT_PATTERN` 现含"人太多/请耐心等待/系统繁忙/访问过于频繁/请求过于频繁/活动太火爆/访问异常/限流保护"（最后两项为 2026-11-14 因厂商变更限流文案而补充，否则旧正则不再命中）。
  - 熔断器：仅 `RESILIENCE_APP_NAMES = new Set(["xingfulanhai"])` 生效，2 分钟窗口累计 5 次限流 → 冷却 60 秒快速失败；只拦只读查询（URL 含 `/cticket/`），锁座/下单/支付/取消等写接口（`/trade/`）永不快速失败。
  - 场次短缓存：`src/common/core/showTimeCache.js`，TTL 90 秒、仅缓存非空结果，仅幸福蓝海报价链路启用；出票链路强制 `forceFresh` 不走缓存。
  - Toast 节流：同一限流文案 30 秒内只弹一次；幸福蓝海场次/影片/影院只读查询失败走 `config.silent` 静默。
  - 上游异常时不再做"前一日"补查（仅幸福蓝海），避免无效请求翻倍。
  - **其它辰星子品牌（如 `yonglesuzhou` 幸福蓝海和乐影院）不在本次范围**，若后续出现同类限流需手动在 `RESILIENCE_APP_NAMES` 加一项。
- **座位锁定机制**：支持 `lockseatByApp()`（主锁座）、`retryLockSeat()`（失败重试）、`assistLockSeat()`（遇"座位旁边不要留空"等特定错误触发辅助锁座）。
- **异步更新券库存**：报价时异步调用 `syncUpdateQuanStock()` 更新所有券库存，提升后续报价准确性。

## 已知限制 / 坑

- **公用账号券已使用场景无换券重试**：辰星目前没有实现类似 LMA 的"备选券池换券重新锁座"机制（`doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md` 明确将辰星列为"参考 LMA 方案、暂不实施"），公用账号并发/先后出票选到已用券时仍走转单或手动处理。
- **特殊会员活动过滤无运营级开关**：原设计中基于字典表的动态黑名单在评审后被移除，当前版本若发现某条"内置过滤"误杀了合法优惠档位，只能走代码 revert，没有现成的后台停用入口。
- **限流韧性整改范围局限**：熔断/缓存/静默只对 `xingfulanhai` 生效且仅覆盖 3.0C 的 `/cticket/` 只读路径；C 版本辰星门店（路径不含 `cticket`）、以及辰星其它子品牌一旦出现同类限流，当前代码不会自动生效，需要单独扩展。
- **熔断键粒度为 `app_name`**：同一客户端若同时用多个幸福蓝海登录号，一个号被限流会让其它号的只读查询在冷却期内一起被快速失败（写接口不受影响）。
- 3.0C/C 双版本分支散落在多个方法内（offerManage/seatManage/orderManage/cinemaManage 均有），修改时必须同时检查两个版本分支，遗漏一处就会造成某一版本行为异常。

## 出票价格核对

辰星以 priceDetail 的逐座实付或 totalRealPayAmount（元）核对。C 版对比目标分区，3.0C 采用 featureAppNo 对应的场次级价格。场次号与登录会话分别比对。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 以下按时间从新到旧排列，均已核对代码仍生效。

- `doc/changes/2026-11-14-幸福蓝海限流文案补充.md`（2026-11-14）：厂商限流文案变更（"检测到访问异常，已触发限流保护…"），补充识别关键词，否则 11-08 的熔断机制对新文案完全失效。
- `doc/changes/2026-11-08-辰星上游限流韧性整改.md`（2026-11-08）：幸福蓝海场次接口被限流引发报错风暴，新增熔断、场次短缓存、Toast 节流、跳过前一日补查等一期+二期整改，范围仅 `xingfulanhai`。
- `doc/changes/2026-08-27-辰星报价取价过滤强化特殊会员活动.md`（2026-08-27）：幸福蓝海连锁多店"周X会员日"特惠档位名义价低但无法兑现，导致批量无利润转单；新增 `isSpecialMemberActivity` 统一过滤规则，并在价格试算环节加 `priceMatched` 留痕标记。
- `doc/changes/2026-08-18-chenxing-v3字段采集示范.md`（2026-08-18）：作为 V3 日志分层字段采集的示范系列，新增 `calc_path`/`hit_rule_name`/`payment_amount`/`card_balance`/`coupons`/`use_path` 等字段采集，仅增强可观测性，不改变业务逻辑（该方案后来被 LMA/SFC/UME 等系列照搬）。
- `doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md`（2026-08-23）：记录辰星（与凤凰、金逸、SFC、万达等）尚未实现换券重试，明确"参考 LMA 方案、暂不实施"，为已知限制的直接依据。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.5 节）的差异说明

该文档对辰星 3.0C/C 双版本的会员价获取、锁座参数、延迟初始化机制的描述与当前代码一致，可继续作为基础参考。以下内容是该文档生成之后新增的，旧文档未覆盖，均已在本文档中补充：

1. 特殊会员活动档位过滤（`isSpecialMemberActivity`，2026-08-27）——旧文档完全未提及这类"名义低价但不可兑现"的会员日活动问题；
2. 幸福蓝海上游限流熔断/缓存/静默整改（2026-11-08、2026-11-14）——旧文档没有涉及限流应对机制，这是当前辰星系列最重要的新增韧性能力；
3. V3 字段采集（2026-08-18）——主要是可观测性增强。
