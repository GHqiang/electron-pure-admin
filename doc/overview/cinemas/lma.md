# 影院系列现状：LMA（卢米埃影城）

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`lma_applet`（在 `src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP` 中注册）
  - 注意：`src/common/autoTicket/buyTicket/lma/LMA_README.md` 中写的是 `STRATEGY_MAP.lma`，与当前代码不一致，实际 key 为 `lma_applet`（已核实 `buyTicket/index.js` 源码），文档已过时，此处以代码为准。
  - 报价入口 `src/common/autoTicket/commonOfferHandle.js` 中对 LMA 走的是字面量判断 `appFlag == "lma"`（LMA 目前只有单一具体影院 `appFlag = "lma"`，不是按 `app_type_code` 分发）。
- 影院配置位置：`src/store/cinemaList.js`（`getLmaList` getter 按 `app_type_code === "lma_applet"` 从 `allAppList` 中筛出影院列表；具体影院记录来自后端/本地缓存，不在代码里硬编码）
- 代码目录：`src/common/autoTicket/buyTicket/lma/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `lma/LMA_README.md`（内容详细，但入口映射键名已过时，见上）。

## 支持的报价平台

报价规则匹配为通用框架（`offerRuleMatch` + `getMinAmountOfferRule`），不区分平台专门适配；按猎人平台的 B 钱包加价等通用逻辑走基类 `BaseOfferPrice`，LMA 未见平台专属分支。

| 平台 | 说明 |
| --- | --- |
| 猎人（lieren）等通用供应平台 | 走基类统一的报价规则匹配、B 钱包加价、平台报价过滤判断（`isPlatQuotedRule`），LMA 侧无特殊处理 |

## 特殊业务规则

- **锁座即创建订单**：LMA 的 `seatManage.lockseatByApp()` 调用成功即返回 `order_str`，等价于下单，不存在单独的"创建订单"步骤；随后 `orderManage.priceCalculation({order_str, lmaToken})` 调 `get_order` 接口拿到实际支付价格 `price_str`（需去除 `￥` 前缀）。
- **-5 元券机制**：`localStorage.lmaIsUseQuan == "1"` 且 `real_member_price >= 33` 时，会员价先减 5 元再乘折扣，再加上查询 `"lma-5"` 得到的券成本（代码位置：`offerManage.js` 约 L856-888）。该逻辑在报价与出票两侧的会员价计算中均生效，当前代码仍保留，与旧技术梳理文档一致。
- **日期格式**：LMA 使用 `formatTimeStrByLma`（`YYYYMMDD`）格式化放映日期，`lmaToken` 字段即登录信息的 `session_id`。
- **指定卡优先出票**（2026-08-04 整改，代码已确认存在）：
  - 字典表 `dict_type = lmaPriorityCardNos`（逗号分隔卡号）配置"优先出票卡号"。
  - **纯用卡场景**（`offerRule.offer_type != "1"`）：指定卡绑定账号在登录信息排序中绝对优先（`buyTicket.js` 内 `getPriorityCardMobileList()` 排序 `currentParamsList`）；换卡时指定卡在 `otherCardList` 中排最前（`cardQuanManage.js` 的 `getPriorityCardNos()`/用卡排序逻辑）。
  - **用券补差价场景**（`offer_type == "1"` 且 `quan_fee`，2026-08-27 补充）：语义反转——指定卡在换卡候选中沉底，活跃卡恰为指定卡时让位到候选末尾，仅在其它卡都付不起时才兜底使用指定卡；登录账号排序不受影响（仍由券库存排序主导）。
  - 配套修复：`useCard()` 内卡余额判断补了 `toNum()` 归一化（`money_str` 为 `"￥123.45"` 格式，原直接数值比较会得 `NaN` 恒为 false，导致"余额不足"判断失真、指定卡兜底链路实际从未触发）。该修复已确认在当前代码 `cardQuanManage.js` 中生效（约 L248、L283）。
- **券已使用 → 换券重新锁座**（2026-08-23 整改，代码已确认存在）：LMA 账号常被多订单公用，先后出票时后一单可能选到前一单刚消耗、尚未落库的券，导致锁座报"券已使用"。现有处理：锁座异常时若错误文案命中 `QUAN_USED_ERROR_KEYS=["券已使用"]`，触发 `retryLockSeatWithQuanSwap()`——优先用 `useQuanHandle` 返回的备选券池（`remainQuanList`）整批替换，不足再重拉账号最新券（排除已试券码），最多 2 次全量替换（`QUAN_SWAP_RETRY_LIMIT`），每次间隔 1 秒；耗尽后非最后账号走换号，最后账号走转单。LMA 代码内注释称此设计"对齐 h5ume COUPON_RETRY_LIMIT"。
  - 【已核实修正】原文称该能力"只有 LMA 实现，其它系列（含辰星/凤凰）仍是待优化项"——经交叉核实为**不准确**：`src/common/autoTicket/buyTicket/h5ume/orderManage.js` 中已存在同类机制 `retryCreateOrderWithCouponSwap()`（配合 `COUPON_RETRY_LIMIT`/`COUPON_SINGLE_RETRY_LIMIT`，定义于 `src/common/autoTicket/buyTicket/common/retryConfig.js`），且 `doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md` 的现状表格明确写明"h5ume 已有换券重试（`retryCreateOrderWithCouponSwap`）"。准确表述应为：**该能力目前仅 LMA 与 h5ume 实现**（触发关键词、重试策略细节不同——LMA 按锁座异常文案 `"券已使用"` 触发，h5ume 按建单异常文案如 `"优惠券优惠计算异常"`/`"券数量和票数量不一致"` 触发），辰星/凤凰/金逸/sfc/wanda/ume（非 h5 版）仍未实现，与 `doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md` 列出的"参考 lma 方案、暂不实施"系列一致（该文档把 ume 标注为"待确认"，经核实 `ume/orderManage.js`、`ume/buyTicket.js` 均未发现相关实现，可确认 ume 非 h5 版本确实未实现）。
- **缓存版本错配兜底**（2026-10-19 整改，代码已确认存在）：LMA 同一影片按版本（如 2D/IMAX）拆成不同 `short_code`，而"第三方 ID 缓存"的 key 只含影院+影片名、不含版本，缓存命中旧版本短码时场次会匹配失败。`cinemaManage.js` 新增 `matchShowByFilmVersions()` 两级兜底（后端候选版本优先，救不回来再查影片列表并按影片全名/场次时间重新匹配），并引入进程内"影片版本短码记忆"（Map，TTL 6 小时、上限 500，兜底成功才写入）避免同版本后续订单重复查询。此为纯客户端+可选后端参数（`with_versions=1`）的向下兼容实现，旧版本无影响。

## 已知限制 / 坑

- `LMA_README.md` 中记载的策略注册 key `STRATEGY_MAP.lma`与当前代码不符（实际是 `STRATEGY_MAP.lma_applet`），引用该文档时需注意纠正。
- 换卡/换号链路强依赖账号手机号与卡的 `mobile` 字段关联；若指定卡字典配置的卡号没有对应登录账号，排序静默失效（不报错），需要靠日志排查。
- 指定卡优先级逆转逻辑（纯卡 vs 券单补差价两种相反语义）耦合在同一方法里，维护时容易改错方向，需对照 `doc/changes/2026-08-04-lma指定卡优先出票整改说明.md` 第 8 节核对。
- 缓存版本兜底只覆盖"同影片按版本拆 short_code"这一类错配，若放映场次确实不存在（撤场/满场），兜底也会失败，表现与原有"匹配影片放映场次失败"一致。
- 【已核实修正】"券已使用换券重试"并非 LMA 独有——h5ume 已有同类机制 `retryCreateOrderWithCouponSwap()`（见上文说明）。准确表述：辰星/凤凰/金逸/sfc/wanda/ume（非h5版）尚未实现，公用账号并发出票场景下这些系列仍可能因争抢同一张券而转单。

## 出票价格核对

卢米埃从 priceInfo 读取逐座实付，缺失时沿用去掉人民币符号的 price_str（元）。对比 price_type，有券抵扣时跳过以免将券后金额当作会员价。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 以下按时间从新到旧排列，均已核对代码仍生效。

- `doc/changes/2026-10-19-lma缓存版本错配场次兜底.md`（2026-10-19）：修复卢米埃同影片多版本 `short_code` 缓存串用导致的"匹配影片放映场次失败"问题，新增两级兜底 + 进程内版本短码记忆。
- `doc/changes/2026-08-23-lma券已使用换券重新锁座.md`（2026-08-23）：公用账号先后出票选到已消耗券时，新增备选池/重拉换券重试机制，耗尽后换号或转单。
- `doc/changes/2026-08-19-lma-v3字段采集整改.md`（2026-08-19）：报价/出票侧新增 `calc_path`、`hit_rule_name`、`paymentAmount`、`cardBalance`、`coupons`、`usePath` 等字段采集，用于 V3 日志追踪与根因分析，不涉及业务逻辑改动。
- `doc/changes/2026-08-04-lma指定卡优先出票整改说明.md`（2026-08-04，含 08-27 补充）：新增字典表配置"优先出票卡号"，纯用卡场景优先使用指定卡，用券补差价场景反向沉底；并修复余额判断 `NaN` 比较失真的隐藏 bug。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.4 节）的差异说明

该文档对 LMA 报价/出票主流程（锁座即建单、-5 元券、日期格式等）的描述与当前代码一致，可继续作为基础参考。但以下内容是该文档生成之后新增的，旧文档未覆盖，均已在本文档中补充：

1. 指定卡优先出票/反向沉底机制（2026-08-04 + 08-27）；
2. 券已使用换券重试机制（2026-08-23）；
3. V3 字段采集（calc_path/payment_amount 等，2026-08-19，主要是可观测性增强，不改变业务结果）；
4. 缓存版本错配两级兜底 + 版本短码记忆（2026-10-19）。
