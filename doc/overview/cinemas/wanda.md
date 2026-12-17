# 影院系列现状：万达（wanda）

> 最后校订日期：2026-11-30（二次核实修正，推翻了首次打底时"城市映射后端未落地"的错误结论）
>
> **状态：开发中（in_development）**，但比首次打底时判断的更成熟。本文档内容基于直接阅读代码（`src/common/autoTicket/buyTicket/wanda/`）、
> 3 份万达专项设计文档、`doc/changes/` 下 10 篇含"万达/wanda"关键词的变更记录、以及项目根目录的 2 份影院映射数据文件得出。
> 文中逐条标注【已实现】/【设计中未落地】，不确定的地方如实写"未确认"。

## 基本信息

- `app_type_code` 标识：`wanda_applet`，已注册进策略工厂 `STRATEGY_MAP`（`src/common/autoTicket/buyTicket/index.js`），
  即**代码路径是完整可路由的**，不是半成品占位。
- 影院配置位置：`src/store/cinemaList.js`
- 代码目录：`src/common/autoTicket/buyTicket/wanda/`【已实现，6 个子模块均存在】
  - `buyTicket.js`（35KB）、`cardQuanManage.js`（53KB，全系列里体量最大的卡券模块）、`cinemaManage.js`（22KB）、
    `offerManage.js`（26KB）、`orderManage.js`（31KB）、`seatManage.js`（9KB）
  - 对比：金逸 6 个模块合计约 157KB，万达合计约 176KB——万达代码量已经不小，複杂度主要集中在卡券/支付。
- 对接目标：万达电影直连 API（`wandafilm.com`，小程序渠道 `XIAOCHENGXUGP`），经后端 `auto-ticket-service` 代理转发并统一加签。

## 支持的报价平台

未在代码或变更记录中找到万达专属的平台限定逻辑；`2026-10-21-失败文案统一.md` 顺带提到万达也会产出失败文案，但未列出接入平台清单。**未确认**具体接哪些拉单平台，建议以线上报价规则配置为准，不在此处臆断。

## 已确认实现的部分

1. **影院/影片/场次解析【已实现】**：`cinemaManage.js` 按订单的 `city_name` 实时调万达城市列表接口做名称匹配取 `city_id`，
   再并行请求该城市的影院列表与影片列表，找到目标影院后做卡券关联处理。这条路径是**运行时实时查询**，不依赖下面第 5 节提到的
   后端城市映射表（那张表目前并不存在）。

2. **网关路由（2026-06-05 切换）【已实现】**：万达拆成多个业务域网关——影院/排期走 `cinema-api-prd-mx`，
   座位/订单/支付走统一网关 `front-gateway-c`（而不是小程序端强制要求走微信云网关的 `ticket-api-prd-mx`，
   后端直连会被拒 403），会员卡/优惠券/活动各自独立网关。该切换是万达能在服务端直连出票的前提，上线当天同时修复了
   多个因为对照小程序源码时翻译错误导致的严重 bug（方法名拼错、座位可售字段判断错误、价格取错字段等）——
   这说明万达早期（6-05 当天）的实现质量不算稳，是边集成边修复出来的。

3. **锁座后的订单就绪轮询 + 手机绑定（2026-06-19）【已实现】**：对照万达小程序源码发现锁座（`create_order.api`）
   后不能立刻查订单，必须以 500ms 间隔轮询 `order_status.api` 直到子订单状态变为 `40`（待付款）才算就绪，
   目前 `orderManage.waitForOrderReady()` 仍在代码中，且比设计文档描述的更完善（外层包了多次锁座重试）。

4. **用券支付全链路（2026-07-10）【已实现，但是全系列里最复杂的编码/签名链路】**：
   - 万达的券支付需要 `ncoupons.api`（取可用券）→ `selectcoupon.api`（预选，拿 `allotseat`）→
     `conponuse.api`（确认并拿实际抵扣价）→ `merge_payment.api`（支付）四步，`cardQuanManage.js` 与
     `buyTicket.js` 已实现这条链路，且做了抵扣金额双重封顶（`discountPrice` 不能超过订单总价，
     否则万达直接拒单返回 `93330020`）。
   - 这条链路同时暴露了万达 API **网关对中文编码支持不一致**的问题：GET 请求的签名必须用签名计算时的
     query string 直拼 URL（不能信任 axios 的参数序列化器，否则冒号/逗号编码方式不一致导致签名校验失败）；
     POST 请求中文字段（如券名“非一线”）如果用标准 `encodeURIComponent` 会导致 WASM 签名不兼容报 403，
     用小程序原生的 `urlEncodeUnicode`（`%uXXXX` 格式）又会被 `front-gateway-c` 网关拒绝返回 500——
     最终方案是在编码前把中文预先转成 JSON 标准的 `\uXXXX` ASCII 转义序列，绕开两边限制。这部分逻辑在后端
     `auto-ticket-service/middlewares/proxyWandaFilmApi.js`（`escapeNonAscii`）里已确认存在。
   - 这套编码/签名经验已整理成独立的参考文档 `doc/changes/2026-07-10-wanda-encoding-guide.md`，建议后续
     任何涉及万达中文字段传输的改动都先查这份对照表。

5. **V3 字段采集整改（2026-08-19）【已实现】**：报价链路补了 `calc_path`/`hit_rule_name` 过程记录，
   出票链路补了 `paymentAmount`/`cardBalance`/`coupons`/`usePath` 结果采集，照金逸已完成的样板实现，
   不改业务逻辑。这说明万达在可观测性整改上已经被纳入和其他成熟系列同等的治理范畴，不是被排除在外的。

6. **失败文案去"万达"前缀（2026-10-21）【已实现】**：`cinemaManage.js` 原有 10 处失败文案带"万达"字样
   （含 3 处"匹配万达影片放映场次失败"），统一改成与其他系列一致、不带平台名的措辞；后端 `getOfferFailType`
   保留旧文案做兼容，不影响历史数据统计。

## 【二次核实修正】原判定为"未落地"，实际已完整实现

**本结论为第一次打底的错误判断，经2026-11-30二次代码核实已纠正**：之前仅检查了 `routes/`、`controllers/` 两个具体
子目录名下是否存在 `wandaCinemaCity.js`，未发现就断定"未落地"，但实际代码放在 `auto-ticket-service/api/wandaCinemaCity.js`
（命名位置与预期不同，不是没写）。完整核实链路：

1. **Service 层【已实现】**：`auto-ticket-service/api/wandaCinemaCity.js`（8KB）包含 `findAll`/`findAllMap`/`fullRefresh`
   （临时表+原子RENAME交换，分批500条写入，避免长时间锁表）/`isEmpty` 等完整方法，管理 `wanda_cinema_city` 表。
2. **路由层【已实现】**：`auto-ticket-service/routes/wanda_cinema_city.js` 真实注册了 `GET /cinema/cinema/list-with-city`
   （与前端 `getCinemaListWithCity()` 调用的路径一致）和 `POST /cinema/cinema/refresh-city-map`，且 `list-with-city`
   接口有"映射表为空自动触发刷新"的自愈逻辑。该路由已在 `auto-ticket-service/app.js` 中用
   `app.use(wandaCinemaCity.routes(), wandaCinemaCity.allowedMethods())` 真实挂载。
3. **定时任务【已实现】**：`auto-ticket-service/cron/index.js` 中有 `cron.schedule(...)` 注册的定时刷新任务，遍历全部
   城市、5个一批并发请求万达城市接口、失败超过阈值则放弃本次刷新保留旧数据，成功则调用 `fullRefresh` 原子换表。

即：设计文档（`doc/万达影院城市映射方案设计.md`）里的后端能力**已经完整实现并在运行**，前端 `getCinemaListWithCity()`
调用大概率不会失败（除非数据库里 `wanda_cinema_city` 表为空且登录凭证缺失，这种边界情况路由本身也做了兜底处理）。
**唯一未直接确认的点**：数据库里 `wanda_cinema_city` 表当前是否已有数据、定时任务是否正常在跑（本次核实只看到了代码
存在且逻辑完整，未接入运维后台或数据库查看实际运行状态）。
2. **影片列表的"点播电影"合并是否完整未经核实**：`getMoviePlayInfo` 把热映/即将上映/点播三个来源按
   `movieId` 去重合并，06-05 测试记录"北京 20 家影院、52 部影片字段映射正确"，但近期没有更大范围的验证记录，
   **未确认**这套合并逻辑在全量 854 家影院场景下是否都稳定。

## 影院映射机制（人工维护为主，不依赖上面未落地的自动化表）

实际生效的万达影院映射走的是全系列通用的 `cinemaCodeMatch`（影院编码匹配）表，不是设计文档里的 `wanda_cinema_city` 新表：

- **`万达影院映射导入表_完整版.xlsx`**（项目根目录，可读取）：3 个 sheet——
  - `全部影院`：854 行，与设计文档提到的万达全量影院数一致；
  - `可直接导入`：842 行，字段为 `app_type_code=wanda_applet / app_name=wanda / app_cinema_name /
    app_cinema_code（格式 cityId_storeId，如 290_7121） / plat_cinema_code`（平台侧影院编码），
    可直接按这几列批量导入 `cinemaCodeMatch` 表；
  - `仍需人工填写`：12 行，`plat_cinema_code` 为空，需要人工核对后补齐才能导入。
  - 即 854 家万达影院里，目前约 98.6%（842/854）已有平台编码可自动对应，剩余 12 家需要人工介入。
- **`平台-影院名字映射.json`**（项目根目录，可读取，但**文件本身有数据质量问题**）：内容是多段 JSON 数组
  被直接拼接在一起（无分隔符地 `]` 紧跟 `[`），作为单一 JSON 文档解析会报 `Extra data` 错误；按数组边界
  拆开重新解析可以拿到 670 条有效记录（其中 1 段因为文本本身格式错误被丢弃），字段为
  `cinemaId="WanDaFilm"`（固定值）/`cinemaName="万达影院"`（固定值）/`cinemaCode`（平台侧编码）/
  `appName`（平台侧显示的影院名）。这份文件看起来是从某个拉单平台侧导出的"万达影院名称"原始映射源，
  是上面 Excel 里 `plat_cinema_code`/`app_cinema_name` 的数据来源候选之一，但两份文件之间没有看到自动关联
  脚本，**未确认**当前导入 Excel 是否已经消费过这份 JSON，或是否还需要定期用它更新。

## 已知限制 / 坑

- 【已核实修正，2026-11-30，此前残留的过时表述】`getCinemaListWithCity` 前端方法对应的后端路由**并非不存在**——`auto-ticket-service/routes/wanda_cinema_city.js` 已实现并在 `app.js` 中挂载，service/路由/定时任务三层均已完整落地（详见上方"二次核实修正"章节）。日常是否仍同时存在人工 Excel 导入表与自动化表并行的过渡态，尚未进一步确认，建议向开发团队核实当前实际生效的是哪一套、以及 `wanda_cinema_city` 表当前是否已有数据、定时任务是否正常在跑。
- 万达的中文字段编码规则**因接口網关而不同**（见上文"用券支付全链路"），任何新增万达接口调用、尤其是带中文参数的
  POST 请求，上线前都应该先核对目标网关在 `doc/changes/2026-07-10-wanda-encoding-guide.md` 的兼容矩阵里属于哪一类，
  不能直接套用其他系列的编码方式。
- `万达影院映射导入表_完整版.xlsx` 里"仍需人工填写"的 12 家影院若未处理，这些影院的订单在拉单后会因缺少平台编码
  映射而无法匹配到万达影院，具体失败表现未在本次调研范围内验证。
- `平台-影院名字映射.json` 文件格式本身不是合法单一 JSON（多段数组拼接），任何工具/脚本直接 `JSON.parse` 整个文件
  会报错，需要先按 `][` 边界拆分再逐段解析。
- 本次调研没有找到万达专属的单元测试文件（全系列的 `src/common/tests/` 目录在 `.gitignore` 中，不代表没写过，
  只是本地看不到），无法从测试覆盖率判断万达链路的回归保护程度。

## 出票价格核对

万达从锁座订单中读取逐座实付（分），缺失时用卡抵扣额 cardPayPrice（元）核对。剩余待支付金额不能代表用卡总价。分区按唯一匹配的区域标识或对应销售价档关联。 仅同上下文 diff 告警并清该影院会员价缓存，不重取、不重报、不阻断出票。

## 最近相关变更

- [T1-4 八系列出票核对](../../changes/2026-12-17-T1-4-八系列出票核对.md)

> 按时间顺序，指向 `doc/changes/` 对应文件（文件名含"万达"或"wanda"，外加 1 篇文件名未含但内容涉及万达的）。

- `2026-08-19-wanda-v3字段采集整改.md` — 报价/出票链路补充 calc_path、hit_rule_name、paymentAmount 等可观测性字段（最新一篇万达专项变更，此后 3 个多月无新增）
- `2026-07-10-wanda-encoding-guide.md` — 万达 API 代理编码问题的系统性复盘文档（经验沉淀，非单次修复）
- `2026-07-10-wanda-coupon-payment.md` — 新增用券支付能力，四步链路 + 抵扣金额封顶 + 中文编码三层问题修复
- `2026-06-19-wanda-order-ready-polling.md` — 锁座后补充订单就绪轮询与手机绑定步骤
- `2026-06-05-万达ticket-api网关切换.md` — 从微信云网关切到统一网关 `front-gateway-c`，同日修复多个严重实现错误
- `2026-06-05-wanda-integration.md` — 最初接入：规则新建弹框与影院映射维护的城市/影院/影片下拉
- 另见（文件名未含"万达"但有专节描述其影响）：`2026-10-21-失败文案统一.md` — 去掉万达失败文案里的平台前缀；
  `2026-10-20-未报价记录失败原因为空根因修复.md` — 提到万达系列（鹰花算/哈哈/蚂蚁/蚂蚁花）场次匹配失败时曾静默无报错；
  `2026-08-21-生产updateCardDayUse崩溃修复.md` — 一次影响万达等 4 个系列的生产级 logger 初始化崩溃修复；
  `2026-06-10-card-balance-sync-design.md` — 为万达等系列加入统一余额同步模块

## 当前开发完成度判断

综合代码体量、变更记录密度与"是否接入策略工厂"三个维度：

- **出票主干流程（选座→锁座→算价→支付→取票）已经打通并实现得相当完整**，包括电子券/代金券支付这种复杂链路，
  代码量和复杂度已经超过部分"成熟"系列（如金逸）。
- **最后一篇万达专项变更是 2026-08-19**，此后约 3.5 个月没有新的万达变更记录，与近期仍在密集迭代的金逸（最新到
  2026-10-30，外加 11-18 的联动修复）形成对比——这可能意味着万达的核心链路已经阶段性稳定，也可能意味着
  开发暂停或优先级后移，**变更记录本身无法区分这两种可能**，需要向开发团队直接确认线上实际出单情况。
- **【已核实修正，2026-11-30】后端影院-城市映射自动化并非"尚未完工"**：二次核实发现 service 层
  （`auto-ticket-service/api/wandaCinemaCity.js`）、路由层（`routes/wanda_cinema_city.js`，含 `list-with-city`
  和 `refresh-city-map` 两个接口）、定时任务（`cron/index.js` 里的 `cron.schedule`）三层均已完整实现，且路由
  已在 `app.js` 中真实挂载。首次打底时判断"未落地"是检索范围不足导致的误判（只查了 `routes/`、`controllers/`
  两个预期目录名，没找到就断定不存在，但实际代码放在 `api/` 目录下）。日常运营是否仍同时依赖人工维护的 Excel
  导入表（第5节），两套机制是否已合并，本次未进一步追查，建议向开发团队确认当前实际生效的是哪一套。
- 没有找到万达专属单测、没有找到近期生产出票成功率或故障的统计数据，因此"稳定性"本身无法从本次代码/文档调研
  直接下结论，只能确认"功能链路存在且注册生效"，建议结合运维后台的实际出票成功率再做最终的 ready-for-production 判断。
