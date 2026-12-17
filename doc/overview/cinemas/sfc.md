# 影院系列现状：SFC（乐影）

> 最后校订日期：2026-11-30

## 基本信息

- `app_type_code` 标识：`sfc_applet`（在 `src/common/autoTicket/buyTicket/index.js` 的 `STRATEGY_MAP` 中注册为 `SfcBuyTicket`）
  - `sfc/SFC_README.md` 中写的是 `STRATEGY_MAP.sfc` / `STRATEGY_MAP.sfc_applet` 两个 key，实际代码只有 `sfc_applet` 一个 key 生效，README 表述不够精确（以代码为准）。
  - `src/common/constant.js` 中 `APP_TYPE_OBJ.sfc_applet = "乐影"`，故本系列对内也常被称为"乐影"或"SFC"。
- `isV3App` 区分：`sfcV3AppList = ["hbchyxd"]`（`src/common/constant.js`）。命中该列表的具体影院走 V3 接口分支（如 `member_price` 用 `normal_price`、下单支付用 `pay_type: "wallet"` + 加密密码、券接口参数略有差异）。
- 影院配置位置：`src/store/cinemaList.js`（`getSfcList` getter 按 `app_type_code === "sfc_applet"` 从 `allAppList` 中筛出影院列表）。
- 代码目录：`src/common/autoTicket/buyTicket/sfc/`，6 个子模块：`buyTicket.js`（继承 `BaseBuyTicket`）、`offerManage.js`（继承 `BaseOfferPrice`）、`cinemaManage.js`、`seatManage.js`、`orderManage.js`、`cardQuanManage.js`。另有模块说明文档 `sfc/SFC_README.md`（较详细，内容基本与代码一致，个别入口 key 描述有误，见上）与历史重构对比文档 `sfc/VALIDATION.md`。

## 支持的报价平台

报价规则匹配走通用框架（`offerRuleMatch` + `getMinAmountOfferRule`），不区分平台专门适配；`plat_name` 只是订单来源标识，没有在 SFC 代码里看到按平台硬编码排除某个 plat_name 的逻辑。以下是代码中能确认与 SFC 相关的平台差异点：

| 平台 / 分组 | 说明 |
| --- | --- |
| 猎人（lieren） | 命中 `dictStore.dictInfo.supportChangeSeatPlatList` 的平台（猎人等）在锁座/选座失败时可触发 `platManage.applyChangeSeat()` 申请换座；B 钱包加价（`pay_type==1`）走基类 `BaseOfferPrice.getBWalletMarkup`，SFC 未覆写，与其它系列一致 |
| 蚂蚁（mayi）等一步报价平台（`ONE_STEP_PLAT_LIST`） | 会员成本价向上取整步进为 0.1（而非默认 0.5），影响 `round_member_price` 计算 |
| `TEST_NEW_PLAT_LIST`（如 shangzhan） | 利润/成本校验环节放宽（允许利润为负/低于成本时不直接拦截），用于新平台测试期 |
| 洋葱/蚂蚁等（超限报价环节，走基类 `handleOverrunCheck`） | 超限时取整方式不同，详见 `common/offerHelper.js` |

> 结论：SFC 不是"只支持特定平台"，而是对所有走该系列的平台订单统一处理，差异仅体现在上述几个通用字典/常量名单上。旧梳理文档未单独列出平台表，这里是本次核实后新增的说明。

## 特殊业务规则

- **V3/普通版本区分**：`hbchyxd` 等 V3 影院的会员价计算用 `normal_price`（`cinemaManage.getMovieInfo` 内 `if (this.appFlag === "hbchyxd") targetShow.member_price = targetShow.normal_price;`），下单支付用 `pay_type: "wallet"` + `encode()` 加密的会员卡密码（`src/utils/sfc-member-password.js`），非 V3 版本按卡号+密码逐卡试价。
- **乐影券兑换比例"N 张券抵 1 张票"**（2026-10-30 整改，代码已确认存在，`doc/changes/2026-10-30-乐影券兑换比例一票多张整改说明.md`）：
  - 仅对**乐影系列 + 固定报价规则**（`offerType==="1"`）可配置，字段为 `rule_record.quanExchangeRatio`（规则维护页表单项，受内部角色 `IN_RULE_LIST` 可见性限制）。
  - 归一化读取用 `src/common/autoTicket/quanPerTicket.js` 的 `getQuanPerTicket(rule)`：取不到/非正整数一律回退为 1（老规则/脏数据零感知）。
  - 影响面覆盖报价（券库存门槛×N、券成本×N）与出票（选券张数、券不足判断、异步绑券补货、用券价格校验、出票后核销扣减）共 19 个消费点；详见该 changes 文档"三、修改文件清单"。
  - 该比例配置的规则**不同步猎人平台**（`isSyncPlat = 2`），全程本地报价+本地出票，不存在平台口径分裂。
- **灵活用券（autoUseQuanStatus）**：会员价加价规则（`offer_type !== "1"`）下，若该规则绑定的 `autoUseQuanStatus === "1"` 且 `supplier_end_price > autoUseQuanPrice`，出票侧会把 `offerRule.quan_value` 重置为 `auto_quan_value`，改走用券出票（逻辑与 UME/H5UME 完全一致，**不是 UME 独有**——旧梳理文档把"灵活用券"仅列在 UME 节下，经本次核实 SFC 的 `buyTicket.js`/`cardQuanManage.js` 同样包含该机制，属于旧文档的遗漏，已在此补充）。
- **三种券类型与黑名单/券码统一**（2026-08-20 整改，`doc/changes/2026-08-20-sfc系列券码与黑名单券处理整改说明.md`）：SFC 用券分线下券（`quan_code`）、线上券（`coupon_id`）、线下会员券（`member_coupon_id`）三种，只有线下券的 `quan_code` 是真实券码，其余两种下单传的是券 ID。整改后 `useQuanOrCard()` 统一返回 `coupon_nums`（三种类型统一的真实券码串），创建订单失败时的黑名单更新、出票记录券码、`coupons` 快照、券库存扣减均改为优先取 `coupon_nums`，修复了此前线上券/线下会员券场景黑名单从不生效、出票记录存的是券 ID 而非真实券码、出票成功后库存不扣减三个问题。
- **第三方 ID 缓存复用**（`cinemaManage.tryGetCachedThirdPartyIds`，代码中存在但未见于旧梳理文档和 README）：按 `app_name + cinema_code + film_name + show_time` 查询近期（默认 7 天，字典可配）报价记录里已解析出的 `city_id`/`cinema_id`，命中则跳过城市列表、影院列表查询，本地 LRU（6 小时 TTL、容量 2000）+ 远端缓存两级命中；SFC 为"精简版"，命中后仍需实时查一次 `getMoviePlayInfo` 获取影片与场次（与 UME/H5UME 的"完整版缓存"不同，UME/H5UME 命中后可以连影片/场次一起跳过，见对应文档）。
- 纯卡支付按原条件调用 updateDayUsage 更新日/月用量。支付后的余额与券库存更新在出票返回前等待结算，券扣减沿用兑换比例。
- **券库存更新改走批量接口**（2026-08-03 整改，`doc/changes/2026-08-03-sfc出票流程券库存更新整改说明.md`）：出票流程券库存更新原逐条调 `svApi.updateQuanType`（N 次 HTTP、无事务），现改为收集后调用 `batchUpdateQuanStockWithSync` 批量落库；同时修复了 `this.curPhone` 从未赋值导致异步绑券后库存修正从未生效的 bug。
- **连续错误检测（checkConsecutiveErrors）**：若最近出票记录中连续两条因"计算订单价格异常"+"请求接口超时,请重试"失败，且字典开关 `isAnomaly==="1"`，`getEndOfferPrice` 会判定系统疑似故障，直接不报价（`offerManage.js` 内 `getSfcOfferPrice.getEndOfferPrice` 覆写基类方法实现）。
- **卡/券排序与限额**：用卡检查卡余额是否 ≥ 锁座总价、日/月出票量限制（`use_limit_day`/`use_limit_month`）、是否关联指定影院（`linkCinemaIds`）；用券检查库存与黑名单（`black_quans`，按券码 `coupon_num` 精确匹配）。

## 已知限制 / 坑

- `SFC_README.md` 记载的策略注册 key 有两个（`STRATEGY_MAP.sfc` / `STRATEGY_MAP.sfc_applet`），实际代码里只有 `sfc_applet` 生效，引用该文档时需注意纠正。
- 三种券类型（线下券/线上券/线下会员券）字段形态差异大，新增与券相关的逻辑时很容易只处理 `quan_code` 而漏掉线上券/会员券——2026-08-20 之前就因此发生过黑名单失效、库存不扣减的问题，修改相关代码时要检查是否已切到统一的 `coupon_nums`。
- 乐影券兑换比例功能有 19 个独立消费点分散在 `offerManage.js`/`cardQuanManage.js`/`buyTicket.js`/`commonQuanStock.js` 四个文件里，新增消费点必须统一调用 `getQuanPerTicket()`，不能各自写 `Number(rule.quanExchangeRatio) || 1`（会漏判空串/非整数/负数等脏值）。
- 第三方 ID 缓存命中后仍需要实时查一次 `getMoviePlayInfo`（非完整版缓存），性能收益小于 UME/H5UME；如果要对齐 UME 的"完整版缓存"需要额外改造。
- V3 影院（`hbchyxd`）与普通影院在会员价字段（`normal_price` vs `member_price`）、支付方式（`wallet` + 加密密码 vs 逐卡试价）上分支较多，新增 V3 影院时要仔细核对 `isV3App` 判断覆盖的所有分支。

## 出票价格核对

SFC 从实际选用的 priceInfo 读取逐座实付，缺失时沿用 total_price 或 price（元）。缺少座位分区证据时跳过。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

- [T1-3 出票成功失效前置](../../changes/2026-12-17-T1-3-出票成功失效前置.md)

> 以下按时间从新到旧排列，均已核对代码仍生效。

- `doc/changes/2026-10-30-乐影券兑换比例一票多张整改说明.md`（2026-10-30，V6 已实施）：新增"N 张券抵 1 张票"兑换比例配置，仅限乐影系列固定报价规则，19 个消费点统一走 `getQuanPerTicket()` 归一化。
- `doc/changes/2026-08-20-sfc系列券码与黑名单券处理整改说明.md`（2026-08-20，已实施）：统一三种券类型的真实券码来源（`coupon_nums`），修复黑名单失效、出票记录券码不准、库存不扣减三个问题。
- `doc/changes/2026-08-19-sfc-v3字段采集整改.md`（2026-08-19）：报价/出票侧新增 `calc_path`、`hit_rule_name`、`paymentAmount`、`cardBalance`、`coupons`、`usePath` 等字段采集，用于 V3 日志追踪与根因分析，不涉及业务逻辑改动；`cardBalance` 在 SFC 口径下已是"元"（不同于 UME/H5UME 的"分"，采集时无需再 /100）。
- `doc/changes/2026-08-03-sfc出票流程券库存更新整改说明.md`（2026-08-03，已实施）：券库存更新改走批量接口 + 修复 `curPhone` 未赋值导致异步绑券库存修正失效的 bug。
- `doc/changes/2026-07-11-报价队列同系列并发控制优化方案.md`（2026-07-11，跨系列通用改造，涉及 SFC）：SFC 与万达、UME 同属"大连锁、订单量级大、2 并发下排队风险高"的系列，新增按 `app_type_code` 配置的同系列并发上限（字典 `offerConcurrencyPerSeries`），避免同一影院并发报价导致锁座冲突。

## 与 `doc/各系列影院报价出票逻辑梳理文档.md`（2026-06-07，第 4.1 节）的差异说明

该文档对 SFC 报价/出票主流程（规则匹配→电影格式过滤→会员价/固定价比较、出票的城市影院匹配→场次→座位→卡券→下单→支付→取票码）的描述与当前代码一致，可继续作为基础参考。但以下内容是该文档生成之后新增、或该文档归类有误的地方，均已在本文档中补充/纠正：

1. **乐影券兑换比例"N 张券抵 1 张票"**（2026-10-30 新增，旧文档完全没有，影响报价与出票共 19 处）；
2. **三种券类型统一券码（coupon_nums）与黑名单修复**（2026-08-20 新增，旧文档只按单一 `quan_code` 描述用券逻辑）；
3. **第三方 ID 缓存复用**（代码中已存在，旧文档和 SFC_README 均未提及）；
4. **"灵活用券"机制归类纠正**：旧文档把该机制仅写在 UME 一节，但经代码核实 SFC 的 `cardQuanManage.useQuanOrCard()` / `buyTicket.js` 同样包含完全一致的实现，SFC 并非没有该能力；
5. **V3 字段采集**（calc_path/paymentAmount 等，2026-08-19，可观测性增强，不改变业务结果，`cardBalance` 口径为元）；
6. 券库存更新链路改为批量接口（2026-08-03，性能与一致性改造，不改变业务结果）。
