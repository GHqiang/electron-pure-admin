# 影院系列现状：凤凰（fenghuang）

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`fenghuang_applet`（`src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP.fenghuang_applet` → `FenghuangBuyTicket`；报价入口 `commonOfferHandle.js` 中按 `GET_FENGHUANG_LIST().includes(appFlag)` 分发到 `fenghuang/offerManage.js`）。
- 涉及的具体影院（`appFlag`，示例）：`umexin` 等。
- 影院配置位置：`src/store/cinemaList.js`（`getFenghuangList` getter 按 `app_type_code === "fenghuang_applet"` 筛选）。
- 代码目录：`src/common/autoTicket/buyTicket/fenghuang/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `fenghuang/FENGHUANG_README.md`。

## 支持的报价平台

报价规则匹配走通用框架，凤凰侧未见平台专属报价分支。

| 平台 | 说明 |
| --- | --- |
| 猎人（lieren）等通用供应平台 | 走基类统一报价匹配、B 钱包加价判断，凤凰侧无额外过滤 |

## 特殊业务规则

- **创建订单即支付**（代码已确认存在，`orderManage.js` 的 `createOrder()`）：与辰星/金逸等"锁座 → 创建订单 → 购买"两步式不同，凤凰的创建订单接口参数直接带支付信息（`payments` 含 `payToken`、`promotions` 券信息），调用成功即完成支付，没有独立的"购买"步骤。若 `createOrder` 未立即返回 `orderId`，延迟 3 秒后从 `getOrderInfoByOrderList()` 兜底获取。
- **payToken / member_pwd 机制**（代码已确认存在）：登录信息必须含 `member_pwd`；`buyTicket.js` 引入 `@/utils/fenghuang-payToken` 挂载的 `window.getPayToken(member_pwd)` 生成支付令牌，创建订单时作为 `payments.payToken` 传入。
- **按票数获取座位总价计算会员价**（代码已确认存在于 `offerManage.js`/`seatManage.js`）：
  1. 从座位布局取 `areaInfoList`（区域价格）与 `seatData`；
  2. 按价格从高到低排序区域，`memberPriceRule=="2"` 时按座位占比排序；
  3. `getSeatPriceByTicket()` 按票数选出对应座位；
  4. `cardQuanManage.getSeatPrice()` 调接口获取这些座位的实际支付总价（接口返回分单位，需 /100）；
  5. 总价 / 票数 = 单张票会员价。该方式比"固定区域单价"更贴近实际支付金额。
- **延迟初始化**：`cinemaManage` 和 `cardQuanManage` 同样采用延迟初始化（首次调 `oneClickBuyTicket()` 时才 `new`），原因与辰星一致——依赖 `offerRule`/`currentParamsList`。
- **登录信息要求**：必须含 `mobile && session_id && member_pwd`，否则无法出票、也无法生成支付令牌。
- **测试模式特殊处理**：因为"创建订单=已支付"，测试模式下（`isTestOrder===true`）**不会调用 `createOrder`**，只打印创建订单参数并调用 `releaseSeat()` 释放座位，不会产生真实支付。
- **同名券按 `quan_desc` 区分**：`cardQuanManage.js` 中 `getQuanInfo`/`getTargetQuanByApp`/券列表匹配均用"券名 + `quan_desc`（券描述）"双重过滤，解决同名不同档位券的歧义问题。该实现被 2026-08-29 的金逸整改文档作为参照先例引用（"先例参照：凤凰系列（`fenghuang/cardQuanManage.js`）同名券双重过滤实现"），说明凤凰该机制比金逸更早落地且已稳定运行。
- **座位锁定机制**：支持 `lockseatByApp()`（凤凰特有参数 `cinemaLinkId`/`scheduleId`/`scheduleKey`/`seatCodes`，代码已确认）、`retryLockSeat()`、`assistLockSeat()`（"座位旁边不要留空"类错误触发）。
- **取票码获取**：同步 `getPayResult()` 直接查询订单详情；异步 `asyncFetchQrcodeSubmit()` 两轮轮询（第一轮每 20 秒查 9 次共 3 分钟，第二轮每 20 秒查 21 次共 7 分钟），`orderId` 缺失时从订单列表兜底匹配。
- **城市影院列表获取带重试**：`getCityCinemaList()` 最大重试 3 次、每次间隔 1 秒，对 `item.cinemas` 做空值保护。

## 已知限制 / 坑

- **公用账号券已使用场景无换券重试**：与辰星同样未实现 LMA 式的"备选券池换券重新锁座"机制（见 `doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md`，凤凰被明确列为"参考 LMA 方案、暂不实施"）。代码中未见 `remainQuanList`/`retryLockSeatWithQuanSwap` 等相关实现，公用账号并发出票选到已消耗券时仍只能转单或手动处理。
  - 【已核实】此断言仅涉及凤凰自身，交叉核实依据同上（多关键词搜索 + 全仓 import 反查均未命中），结论成立。需注意（独立于本断言）：`doc/overview/cinemas/lma.md` 原文曾称该机制"只有 LMA 实现"，经核实该说法不准确（h5ume 已有同类机制 `retryCreateOrderWithCouponSwap`），已在 lma.md 中订正；但这**不影响**本条关于凤凰"未实现"的判断，凤凰确实没有任何形式的换券重试实现。
- **创建订单即支付的不可逆性**：一旦 `createOrder` 调用成功即已扣款，若后续流程（如取票码获取）失败，不能像"先建单后支付"的系列那样简单取消订单重试，只能走异步轮询兜底或人工介入。
- **订单号延迟获取的时间窗口**：`createOrder` 未立即返回 `orderId` 时延迟 3 秒查订单列表，这 3 秒内若发生异常（如网络问题），存在"已支付但本地暂时拿不到订单号"的短暂不确定状态。
- **无上游限流专项韧性整改**：与辰星幸福蓝海不同，凤凰系列目前未发现对应的限流熔断/短缓存等韧性机制（代码与 `doc/changes/` 均未检索到），若凤凰侧上游出现类似限流问题，需要参照辰星 2026-11-08 的方案单独实施。
  - 【已核实】该否定性断言已用多种方式交叉确认，结论成立：①在 `fenghuang/` 全部 6 个子模块 + `FENGHUANG_README.md` 中搜索 `remainQuanList`/`retryLockSeatWithQuanSwap`/`QUAN_USED_ERROR_KEYS`/`限流`/`熔断`/`换券`/`重新锁座` 等关键词均无命中；②按"是否引入限流韧性基础设施"反向核实：全仓搜索 `rateLimitGuard`/`showTimeCache` 的引用方，只有 `chenxing/cinemaManage.js`、`utils/http/chenxing-request.js` 及其单测命中，`fenghuang/` 下任何文件均未引入这两个模块（`fenghuang-request.js` 只用通用 `retry-helper.js` 做网络重试，不含限流识别/熔断逻辑）；③`doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md` 等设计文档虽提到"凤凰查询 API 压力增大，需观察"，但均为风险观察/建议措施，并非已落地的限流熔断实现，与"未实施"结论一致。
- 座位锁定失败重试与"辅助锁座"逻辑与辰星高度相似（代码结构几乎一致），维护时注意两个系列的改动需同步评估，避免行为分叉。

## 出票价格核对

凤凰以 settlement 逐座实付或 totalDiscountedPrice（分转元）核对。按报价试选座位与出票实际座位比对分区，混区或缺证跳过。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 以下按时间从新到旧排列。凤凰系列在 `doc/changes/` 中没有以"凤凰"或"fenghuang"命名的专属变更记录；下列两条是内容中提及凤凰、与现状相关的条目。

- `doc/changes/2026-08-29-金逸用券支持quan_desc区分同名券.md`（2026-08-29）：该文档将凤凰系列"券名 + 券描述双重过滤"列为参照先例并原样对齐到金逸，侧面印证凤凰该机制上线更早、至今仍在生产使用（代码已核实存在于 `fenghuang/cardQuanManage.js`）。
- `doc/changes/2026-08-23-待优化-公用账号先后出票券已使用场景.md`（2026-08-23）：明确记录凤凰（与辰星、金逸等）尚未实现换券重试，是上文"已知限制"的直接依据，也说明该待办截至当前仍未排期实施（代码核实未实现）。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.6 节）的差异说明

该文档对凤凰"创建订单即支付"、payToken 机制、按票数获取座位价格等核心流程的描述与当前代码一致，可继续作为基础参考。核对后未发现 `doc/changes/` 中有专门针对凤凰系列的业务逻辑变更（限流韧性、换券重试等辰星/LMA 已有的能力均未在凤凰复刻），因此本次梳理相对旧文档的主要补充是：

1. 明确标注"同名券 quan_desc 双重过滤"机制存在且是其它系列的参照先例（旧文档未提及这点）；
2. 明确标注凤凰目前**没有**换券重试、**没有**限流专项韧性整改，属已知能力缺口，而非遗漏未梳理。
