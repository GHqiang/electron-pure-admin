# T1-1a 登录信息全量通配详细设计（业务口径已确认）

2026-12-17 · 已确认并完成本地构建，未上线 · 主仓 fix @ c052fd9231789f30cfde811644e88d8707f6aa52 · auto-ticket-service dev @ 9a960d7707f4fa4e04c5b7431dbb27beb55cee44

## 1. 已确认范围

**仅发给 9、10 的新版，在已分配给本机的影院上，明确配置纯 `{"*":"*"}` 后，报价和出票均跳过 link_user_id。** 全量指同一 rule、当前 app_name、原有业务允许的有效主号。所有平台共享该池。小号独立。管理页、原查询接口、字典、旧包均保持原样。首轮两机同时实跑四系列，仅 mayi、mangguo。

采用新版能力 + 明确的配置行 + 设备职责三重条件，无需新增开关。仅在指定新版启用此部署模式，不能根据登录用户或字典推断版本。禁用报价系列无法停止旧机接单。**灰度切断手段是停队列、停实例并核实在途，删除配置不能替代停机。**

### 依据与差异

- [原 T1-1a](./2026-12-17-T1-1a-登录映射.md)“规则与依赖 / 执行边界 / 请求隔离与验证”要求交集、默认共享实例。双机专用包覆盖旧设计的用户隔离和共享实例语义。显式配置继续收窄。
- [架构评审](../architecture/final-architecture-review.md) §4.4（322 起）、§9.10（755 起）约束拉单归属，§4.5（347 起）“沿用原流程”与新目标冲突，§9.13（794 起）规定 owner 本机分发、ACK、重放和去重。文中的设计目标不能充当上线验证。
- 运行分配以本轮任务和[双设备实跑验证手册](../runbooks/2026-12-17-user9-user10-实跑验证手册.md)为准，不依赖外部手册。另参见[双活人工接管手册](../runbooks/2026-12-16-双活人工接管runbook.md) 25–31、66、95、122–127 行。
- 下文路径相对主仓，行号以本次基线为准。生产数字来自任务说明，未连接生产或读取实际机器快照。

## 2. 数据来源与信任边界

1. `src/api/sv-api.js:235` 的 queryLoginList → /svpi/loginRecord/query → `auto-ticket-service/routes/login_record.js:22–26` 将 ctx.query 传给 `api/loginRecord.js:56–99` findRecordData。除分页字段外逐项等值过滤，按 app_name 升序、update_time 降序，仅同时传页号和页大小才分页。仅传 rule 时，代码并未追加当前用户或 link_user_id 条件。因此可获得同角色跨用户记录，无法由此推出跨角色可用，亦无法保证实际代理、缓存和部署与源码一致。
2. `src/views/login/index.vue:166`、`views/appLogin/appLoginSet.vue:341` 的 setLocalLoginList 和 `common/core/BaseOfferQueue.js:224` 的 _refreshLoginInfoList 都按 rule 拉取，投影 id、影院、手机号、sid、tid、密码、first、小号标记、归属、日限额、更新时间。`store/appUserInfo.js:110–132` 把非小号写入 loginInfoList 和 localStorage，含小号全集写入另一状态。管理页 387/568 的查询不充当已验全量快照。报价刷新失败会沿用旧数据，单独出票不能假设报价已刷新。
3. `src/utils/utils.js:677–744` 才按未绑定或绑定当前用户筛选。getCinemaLoginInfoList 先保留非研发账号排除规则及特例，user 1 按 9 兼容，再依据 split 过滤。仅 phone 存在时执行 first 严格字符串 "1" 优先、同组本人手机优先、余者保序。isLoginByAppName 单独读存储，无 1→9 替换。禁止全局把默认 split 改成 false。
4. `common/core/loginMapping.js:44–130` 的 allowedIds 把缺配置、纯通配、混合映射命中星号都折叠为 null。orderLogins 先 split 再筛选，checkLoginAccess 遇 null 直接返回，导致 `common/index.js:135` 返回共享 APP_API_OBJ。只改 allowedIds 或仅调用一次 false 都不覆盖全链路。

**首选客户端方案。** 沿用同角色查询，基线服务端无需部署。启动或恢复队列、仅出票首用、手工首用先等待同一次成功拉取。用请求时的 user、rule、设备、登录代次和请求序号验收响应，验证成功状态、数组、totalNum 与原始条数一致（分主小号前）、非空目标行身份、角色匹配。旧请求晚到丢弃。成功空集清空，失败不得标记已就绪。内存记录来源和代次，不给旧 localStorage 单独授予全量资格。沿用现有刷新周期，独立出票在到期前触发同一刷新；失败暂停新操作并提示，恢复须重新成功。注销、切角色、设备变更立即失效。首发前用授权的脱敏计数对比 9/10 同 rule 同影院的返回数、有效数、跨绑定数及排除原因，不能只比较 454 与缓存长度。若不同 rule 或服务实际裁剪，暂停该影院灰度。

**备选独立服务接口。** 当前 query 路由未像 update 那样显式挂 auth，客户端过滤只约束正常使用，无法证明服务端鉴权。若需要服务端强制隔离或现网缺行，另审新增只读业务接口，保留老路由。服务端从认证主体取 user/rule，校验授权设备绑定、版本资格、服务端有效分工和映射、影院所属系列及主小号用途，禁止信任自报身份或任意查询条件。只返回单影院必要字段，按用途控制密码等字段，内存使用、禁日志和持久化扩散。设备身份无法可信验证则不放行。先部署兼容服务并验拒绝路径，再发新包，失败不降级扩大查询。新接口本身不能收紧旧路由。跨角色、修改既有可见性、旧接口鉴权治理另立项。禁止去掉 rule、改用全表接口、拼接他人缓存。

## 3. 策略决策矩阵

`B` 为同角色同影院有效主号基础序列（含研发排除），`U` 为 B 中未绑定或当前用户绑定，`O` 为可信补全路径设置 need_unsplit_login 时取 B，否则取 U。有效要求 mobile、session_id，出票再按系列要求 member_pwd 等。过期会话走合法刷新，非空不代表在线有效。所有订单先验证真实 user、app_name、系列归属、配置来源、登录快照。以下按优先级执行。

|场景|报价 / 出票 / 辅助操作|拒绝或兼容行为|
|---|---|---|
|旧包、纯管理查询|沿用原逻辑|旧 1/17 均禁止开队列，靠运维停用旧包|
|专用新版用户非 9/10，设备未注册，配置未同步成功，activeAppTypes 缺失、空、非法、含 *、不含目标系列，实例职责冲突|不启动或不处理对应业务，手工也拒绝|允许登录、注册和修复配置。非本机单计数上报。平台 allowedAppTypes 只能取交集|
|无显式有效 map 行，仅 schema 默认、字典或 fallback|专用包暂停该影院，等待显式下发|避免默认值和配置撤销静默授权。通用旧路径不改|
|app_name 优先，其次 global，整张表只有 `{"*":"*"}`|B，与 need_unsplit_login 无关|不增加平台白名单。纯通配本身无需平台键，平台操作仍须已知平台和账号|
|`{"*":["login_101"]}` 或精确平台数组|U ∩ ID 集合|普通单不可用他人绑定，专用包补全也不扩大显式集合。按全量直接选 ID 会放宽原合同，不建议|
|混合表精确值 "*" 或回退 "*"|U，仍隔离 API|精确优先，精确空数组拒绝，不回退。非纯表缺 plat_name 或无匹配键拒绝|
|非法 JSON、空对象、非法键值、任一非法 ID、目标无匹配、目标有效快照缺 id 或身份冲突|拒绝并提示刷新或修配置|目标有效行部分缺 id 也拒绝，较原 filterLoginRows 仅零命中才报缺 id 更严格。其他影院不连带|
|无有效主号、仅小号、出票无合格密码|拒绝相应操作|新版连无需取价的固定价也须有候选，避免无法履约。出票在确认或解锁前拒绝|
|辅助小号锁座|同 rule + app_name + is_xiaohao=1 原查询，再应用映射 ID 条件|不从 B 借主号，不给主流程混入小号。单独校验返回行和会话|

配置中心以 app_name 作 scopeKey，值直接为平台对象，架构示例外层影院名不能再嵌套进值。ID 兼容正整数、正十进制字符串及 login_ 前缀，拒绝零、负数、小数、空白标识、手机号推断和不安全数字。精确行非法不回退 global。补全许可仅来自 BaseTicketQueue:401 的猎人固定规则和既有字典条件，禁止从手工输入、IPC、重放订单直接信任该标志。无 phone 时专用包仍按 first 保序。

## 4. 业务链路和优先级

- **报价**：owner 分发或平台队列 → 影院识别 → BaseOfferQueue:2145 的 requireSession 和 2152 的同角色诊断 → BaseOfferPrice:310 绑定影院 API → 系列 offerManage → 券库存、日限额、卡、会员价 → BaseOfferQueue:1759 提交复核。前面的 getCinemaFlagDetail 已可能误丢只有他人绑定号的影院，不能只改报价策略。保留原禁报价系列、内部禁用影院、规则及角色限制。
- **券与卡**：SFC offerManage:494 调公共 getQuanTypeListByApp，Wanda offerManage:526 用本系列 cardQuanManage。读取已存券列表，按允许手机号过滤，每券型看单号最大可用量，**不可将两个各有一张的号码拼作一个可出两张的号**。日限额也按号判断，同一号须同时满足券量和限额。固定、自动用券、非固定和会员卡分支都在允许集合内评估，不固定一个“报价号”。卡仍受关联影院、余额、次数等原限制。对无允许库存的券型归零，不继承未过滤总量。出票需要密码的资源报价时也排除无密码号，避免只有无法兑现的资源支撑报价。
- **取价**：BaseOfferPrice:669 取首个有 mobile、session 的对应影院行，现有次选仅 session，异常会返回空串。新版禁止通过空串绕过拒绝。会员价首选基础序列第一条，实际指定卡或登录时以真实请求身份为准。memberPriceService:383/412 的 L1 和 L0 都含 session，L1 另含显式卡参数，L0 含 need_unsplit_login。命中前验权，按有效集合及凭据变更隔离缓存代次，旧异步结果不能回写。辰星场次标识与登录凭证分开。
- **出票**：平台 fetcher → BaseOrderFetcher 分发 → BaseTicketQueue 匹配/补全 → BaseBuyTicket:117 校验、绑定、getCinemaLoginInfo → 系列重排 → 锁座、支付、回传。可重试失败按列表换号，:472 对 nextLogin.id 复核，失权或用尽沿用转单。新方案重新从实时行取凭据，禁止沿用旧行。支付状态不明时先查单并人工核对，禁止盲目换号再付。换座、重出和手工重试重新授权，已锁座操作要绑定原登录，不能拿另一个号解原锁。
- **排序实测前的代码结论**：SFC cardQuanHelper.sortPhonesByQuanValueAndStock:244 及 Wanda cardQuanManage.getSortedPhones:1385 先生成券型顺序、库存降序的手机号列表，但 loginHelper.sortLoginByQuanPhones:81 和 Wanda cinemaManage.cinemaLinkCardHandle:281 只比较是否在列表中。两号都入选时返回 0。Wanda buyTicket:153 接收重排结果。非固定卡按有可用卡优先，同组保序。本轮按明确的业务目标修正四个首发系列。H5UME buyTicket:250 和凤凰 cinemaManage:317 同样只看入选。提取公共稳定排序，输入须保留券型和库存，不只传拍平的手机号列表。排序为每号最优券型序位升序、该型可用量降序、基础序位升序、未达票数置后，跨型重复号只取最佳，禁止用简单 indexOf 打破库存平局。这样会改变实际扣券和限额消耗，须在首发前验收。
- **账号与接单**：机器 9 登录 9、10 登录 10。quotePullAccounts=[9]、quoteAccounts=[9,10]、ticketPullAccounts=[9,10]。保留平台订单号与账号维度去重，真实 ticketMeta / pullAccount 唯一且在配置内才认领。双来源、冲突、缺来源或未配置账号跳过告警，不能看报价成功猜中标。平台确认、解锁、换座、转单、取消、回传全用中标凭据。影院换号不换平台账号。影划算待确认先于普通待出票筛选，必须在确认重试前就验权。
- **手工与锁座**：HistoryTicketRecord:1139 派发前检查，消费者再查。普通锁座沿用订单主号上下文，辅助 lockSeatQueue:335 另查小号，独立实例不得修改调用方参数。offerAppGateTicketEnabled=false 时出票和内嵌锁座仍不申请或等待租约，独立报价与锁座沿用既有串行规则。gate、owner、ticketMeta 均不提供跨设备互斥。

## 5. 实施 STEP（已确认）

路径相对 src，表中“复用”指验证上游改动已贯通，满足条件就不改该文件。新增逻辑不将登录行放入订单、队列消息或持久化 owner 日志。

|STEP / 文件与函数|实现方式|影响范围|
|---|---|---|
|1 store/runConfig.js resolveRaw、applyItems；common/core/pullOwner/pullOwnerConfig.js:61–89、adapterWrapper.js:91|新增只读来源解析，从已完成同步的有效 items 取 app_name/global 和本 device 精确行，不走 resolveRaw 的字典兜底。首次校验全量配置或已验证增量基线，版本断档、撤销、失联超过允许同步窗口停用。现 owner 先取平台允许列表且异常返回 null，改专用模式为设备交集，未知系列拒绝|启动、owner 分发及消费、手工，其他设置保持原解析|
|2 views/login/index.vue、views/appLogin/appLoginSet.vue setLocalLoginList；store/appUserInfo.js setLoginInfoList/setAllLoginInfoList；common/core/BaseOfferQueue.js _ensureLoginInfoList/_refreshLoginInfoList|抽共用拉取与投影，保留 id，按第 2 节校验并原子发布。现 5 分钟节流仅白名单且不等待，改专用包共用可等待 Promise，以最近成功时间计 5 分钟，失败可重试。删除完整列表日志|三处写入、出票独立首用和恢复|
|3 utils/utils.js getCinemaLoginInfoList、isLoginByAppName、getCinemaFlagDetail/getCinemaFlag|保留原工具默认值。抽无 store 依赖的基础筛选和稳定排序。订单传入登录判定回调，解析影院后取策略，替代两处 split 预筛。避免 utils 反向 import loginMapping。普通 UI 不注入|报价早筛、平台 fetcher，保留 isTicketQueue 早返后独立验权|
|3 common/core/loginMapping.js allowedIds、isLoginRestricted、filterLoginRows、orderLogins、checkLoginAccess、checkLoginRequest|将 null 三义拆成 legacy / full / mapped 或抛拒绝。策略含 app、plat、purpose、split、ids、配置与快照代次。新版 full 和 mapped 都返回非空 rows 并隔离。orderLogins 不接受调用方任意 false 扩权，缺 order 拒绝。filterLoginRows 对小号先验用途。请求联合核对同一登录的 sid/tid 和头|统一授权入口，旧路径保留 null 合同|
|4 common/core/BaseOfferQueue.js:1759/2145；common/platform/queues/ShangzhanOfferQueue.js:87–98|初筛和提交传完整订单及平台。删除双重旧过滤。hasAnyRoleLogin 仅用于诊断，拒绝不得被静默吞掉|普通及商战报价|
|4 common/core/BaseOfferPrice.js getMemberPriceSessionId、取价入口；memberPriceService.js buildMemberPriceCacheKey/buildMemberPriceContextKey|从同一选中行发请求及构键，禁止跨策略复用。在相关成员、顺序、凭据变化时更新上下文代次，拒绝异常向上传递。保留原有清缓存与防旧写机制|直接取价、缓存命中、预热|
|4 common/autoTicket/commonQuanStock.js getQuanTypeListByApp:652、syncUpdateQuanStock:84、filterFixedRulesByDailyTicketCount:738 附近|读取、逐号请求、限额查询都取策略行，保留 plat_name 和可信补全标志。异步逐次和写回前复验，过期结束，捕获异步拒绝。更新只合并目标号，保留其他号，检查后续规则同步副作用|库存、日限额、规则联动|
|4 common/autoTicket/buyTicket/common/loginHelper.js getBaseLoginList、sortLoginByFirstAndCurrentUser、sortLoginByCardPhones、sortLoginByQuanPhones；cardQuanHelper.js getLoginMobileList、filterCardsByLoginMobiles、buildUsableCardList、getSortPhoneByQuanTypeListCommon|复用策略行，外传手机号也取交集，不能以手机号授权。相同手机号对应多凭据时不能重复计库存，身份无法唯一关联则拒绝该资源。卡保持稳定分组，券按第 4 节排序|卡券资格和换号列表|
|5 views/queueManage/index.vue:339/495、common/queueRestore.js:94/141|启动和恢复按设备职责、影院主号潜在可用性判断。显式配置按已启用平台逐一判定，任一可用才启动，不用伪造空平台。真正执行按单复查|避免只有其他绑定号时队列根本未启动|
|5 common/platform/fetchers/{Haha,Mahua,Mangguo,Mayi,PiaoSheng,Shangzhan,Sheng,Shoutu,Yangcong,Yinghuasuan}OrderFetcher.js 的 getCinemaFlag；LierenOrderFetcher.js:52/54|本轮只开放 Mayi 和 Mangguo 并替换二者用户预筛。其余平台由专用包启动与拉取检查阻断。若将来扩平台，需先补影划算确认前归属和影院校验等独立验收|待出票、提前接单|
|5 common/core/BaseOrderFetcher.js:319、BaseTicketQueue.js:401、BaseBuyTicket.js getLoginInfoList/入口/换号|ACK 超时诊断改报本单可用性。消费重新验证归属与职责，可信补全后构建集合。确认、解锁、支付及换号前校验 id 和有效凭据，授权变化不扩大在途列表|自动、手工、重放和降级|
|6 components/HistoryTicketRecord.vue:1139、common/autoTicket/lockSeatQueue.js getLocalLoginContext|手工报价、出票、换号、换座、重出在派发与执行两端验权，手选 ID 取交集。小号 staticRows 每请求复核设备、策略、角色、用途和有效期，撤销即作废|手工及锁座|
|6 common/index.js createOrderCinemaApi / bindOrderCinemaApi，utils/http 下八个拦截器见下表|full/mapped 强制独立实例，覆盖延迟创建的 cinema/seat/cardQuan/order manager。实时允许 ID 与初始 ID 交集，按 id 保存刷新凭据，撤销、换主体或快照替换后作废旧凭据。校验最终发送值，失败不退共享实例|并发、预热、重试、刷新|
|7 各调用点日志、离线测试及上线文档|按第 6–8 节脱敏和验收，获批实施时同步架构 §4.5、原方案替代说明、现状与手册|发布门槛|

### STEP 4–5 八系列逐文件核对

目录 `src/common/autoTicket/buyTicket/`。以下为直接 orderLogins / this.getLoginInfoList 调用。通过上游统一策略复用，只有上下文缺失、凭据回退或日志问题才改对应函数。

|文件|函数及基线行|实现方式|影响|
|---|---|---|---|
|chenxing/buyTicket.js|getCinemaLoginInfo:88|复用基类，过滤出票凭据并同步首选行|出票及重试|
|chenxing/cardQuanManage.js|getQuanTypeListByApp:757、syncUpdateQuanStock:818、getSortPhoneByQuanTypeList:1117|复用策略，库存和排序只看同一允许池|卡券及出票|
|chenxing/cinemaManage.js|filterUsableCardList:386|对关联卡取允许手机号交集|影院卡筛选|
|chenxing/offerManage.js|fetchAvailableCards:584、validateQuanStock:831|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|fenghuang/buyTicket.js|getCinemaLoginInfo:90|复用基类，过滤出票凭据并同步首选行|出票及重试|
|fenghuang/cardQuanManage.js|getQuanTypeListByApp:761、syncUpdateQuanStock:823、getSortPhoneByQuanTypeList:1101|复用策略，库存和排序只看同一允许池|卡券及出票|
|fenghuang/cinemaManage.js|filterUsableCardList:379|对关联卡取允许手机号交集|影院卡筛选|
|fenghuang/offerManage.js|getMemberPrice:238、fetchAvailableCards:618、validateQuanStock:877|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|h5ume/buyTicket.js|getCinemaLoginInfo:92|复用基类，过滤出票凭据并同步首选行|出票及重试|
|h5ume/cardQuanManage.js|getSortPhoneByQuanTypeList:268、getUsableCardList:344|复用策略，库存和排序只看同一允许池|卡券及出票|
|h5ume/offerManage.js|getMinAmountOfferRule:431、getQuanListByPhone:648、getOptimalCardQuanCompose:1019、getCanUseCardList:1111|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|jinyi/buyTicket.js|getCinemaLoginInfo:91|复用基类，过滤出票凭据并同步首选行|出票及重试|
|jinyi/cardQuanManage.js|getQuanTypeListByApp:862、syncUpdateQuanStock:924、getSortPhoneByQuanTypeList:1137|复用策略，库存和排序只看同一允许池|卡券及出票|
|jinyi/cinemaManage.js|filterUsableCardList:330|对关联卡取允许手机号交集|影院卡筛选|
|jinyi/offerManage.js|getMemberPrice:440、getMaxPriceBySeatInfo:765、getMaxPriceBySeatInfoWithCache:846、validateQuanStock:1120|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|lma/buyTicket.js|getCinemaLoginInfo:94、getSortPhoneByQuanTypeList:1161|复用基类，过滤出票凭据并同步首选行，内置券排序同池|出票及重试|
|lma/cardQuanManage.js|getUsableCardList:406|复用策略，库存和排序只看同一允许池|卡券及出票|
|lma/offerManage.js|getMinAmountOfferRule:440、getMemberPrice:830|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|sfc/buyTicket.js|getCinemaLoginInfo:111|复用基类，过滤出票凭据并同步首选行|出票及重试|
|sfc/offerManage.js|getMinAmountOfferRule:494、getMemberPrice:848|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|ume/buyTicket.js|getCinemaLoginInfo:99|复用基类，过滤出票凭据并同步首选行|出票及重试|
|ume/cardQuanManage.js|getUsableCardList:262、getSortPhoneByQuanTypeList:376|复用策略，库存和排序只看同一允许池|卡券及出票|
|ume/offerManage.js|getMinAmountOfferRule:369、getMemberPrice:715|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|wanda/buyTicket.js|getCinemaLoginInfo:61|复用基类，过滤出票凭据并同步首选行|出票及重试|
|wanda/cardQuanManage.js|getQuanTypeListByApp:846、syncUpdateQuanStock:908、getSortPhoneByQuanTypeList:1438|复用策略，库存和排序只看同一允许池|卡券及出票|
|wanda/cinemaManage.js|filterUsableCardList:337|对关联卡取允许手机号交集|影院卡筛选|
|wanda/offerManage.js|validateQuanStock:538|统一 order 与 this.order 来源，指定卡号或会话再验权|报价及取价|
|sfc/cardQuanManage.js|getUsableCardList:194、getSortPhoneByQuanTypeList:212|通过公共 helper 传 this.order，保留按 quan_value 处理|卡券排序|
|wanda/cinemaManage.js|cinemaLinkCardHandle:239|缓存与非缓存路径均验证排序结果，返回后同步当前手机号与 session|卡券排序及实际请求|

### STEP 3–6 全局直接读取审计

`rg -n 'getCinemaLoginInfoList' src` 排除注释、导入、声明后，25 处普通调用和 1 处 window 可选调用。下表覆盖上述实施表内外所有位置。

|文件与行|处理方式|范围|
|---|---|---|
|common/core/loginMapping.js 121、129；utils/utils.js 523|按 STEP 3 处理，另覆盖 513 的 isLoginByAppName|策略与报价早筛|
|common/queueRestore.js 94；views/queueManage/index.vue 339、495；common/platform/queues/ShangzhanOfferQueue.js 89；common/core/BaseOrderFetcher.js 319|按 STEP 4–5 处理|恢复、启动、商战、ACK 诊断|
|components/SpecialNameDialog.vue 219；views/permission/cinemaCodeMatch/index.vue 761、1025；views/appBalanceQuery/cardList.vue 610；mixins/useCinemaBaseFun.js 418|管理用途维持用户范围。若由订单复用则显式传独立 API 和已验 session，禁止默认首行|别名、匹配、余额与辅助查卡|
|utils/http/chenxing-request.js 99、236、317；fenghuang-request.js 322；h5ume-request.js 602|订单仅用 login.rows()，预热、刷新、失败重试继承实例。凤凰与 H5UME 仅接受允许 tid 及同身份刷新结果|默认登录和刷新|
|utils/http/jinyi-request.js 76；lma-request.js 36、148；sfc-request.js 60、199；ume-request.js 40、141；wanda-film-request.js 51|同上，重试保留显式选择，特别覆盖 LMA 与 Wanda。无上下文共享回退仅供旧路径或管理页|默认登录和重试|

检查 params、data、originalParams、originalData、嵌套 data.data、URLSearchParams、实际 URL 查询串、重试保存字段及大小写不同的鉴权头。按系列识别 session_id、sid、wanda_token、lmaToken、umeToken、fenghuangToken、larkSid、k、tid、refreshToken、user-identifier 等，避免把场次号当登录。多个位置冲突或重复参数夹带不允许值则拒绝。无显式身份时仅在请求允许默认选择时从本实例取首行。有指定身份不得回退。刷新前后核对同一 ID，失效后重试禁止借用其他行。

## 6. 性能、安全与可观测性

|任务提供的口径|user 9|全量|单次刷新影响|
|---|---|---|---|
|SFC 61 个 app_name|121，均值 1.98，最大 6|148，均值 2.43，最大 8|均匀触发约 +22.3%，最大值之比 1.33|
|Wanda 1 个 app_name|1|4|同频率约 4 倍|

总记录 454，9 可见 333、10 可见 337。以上非线上复测，最大值可能来自不同影院。库存查询按当前影院执行。公共 commonQuanStock:100–146 与 Wanda cardQuanManage:916 起看各券型最大库存对应行是否缺失或超过 1 小时，触发才异步串行查各号。当前报价主要用已存库存。新增号码可能因已有最大值仍新鲜而暂未探测，灰度前核对每号库存覆盖，等待有效刷新再开放依赖缺失库存的规则。未查到不视为可用。

- 单轮耗时约为各号耗时之和加写回。若每号 500 ms，8/4 个号约 4/2 秒加写回，仅为估算。分页、重试、多次触发及并发订单可放大实际 HTTP 次数。无刷新时逐号调用为 0。异步不代表无连接压力。
- 本期不增券缓存、并发或限流。按系列/影院记录策略模式、拒绝原因、配置代次、基础/合格/实际请求去重数、尝试序号、触发/跳过、在途轮数、耗时 p50/p95/max、超时、429、失败、旧结果丢弃、报价超期和转单率。比较同流量旧口径与灰度。若重叠刷新、限流或超时明显上升，先暂停扩量，再另案评估按 rule、影院、用途、允许 ID 及凭据代次和查询参数合并同轮请求，失败释放；限流与退避独立评审。
- 上线前清除 appUserInfo:125 附近列表日志、lockSeatQueue:345 的 loginRes、公共及 Wanda 库存 targetLoginList、系列 currentParamsList、券手机号、原始响应、Axios error.config、请求头和缓存键。控制台、Logger 上传、告警、诊断、重试统一字段白名单，拒绝信息仅原因码和必要影院平台信息。禁止明文 mobile、session、tid、token、密码、卡号、完整订单或登录行。检查服务端 login_record.js 更新路由现有请求体日志，若刷新会写入敏感值，须先落实日志脱敏或停用相关灰度，服务端整改独立审批。现有本地明文存储风险仍在，不新增持久化副本。

## 7. 验收矩阵（离线覆盖范围见第 9 节，其余待实机验收）

构造 A 影院同角色本人、他人、共享、无密码、小号、缺会话行，B 影院和异角色作负控。对 9、10 互换运行，捕获实际出站桩、平台账号、缓存命中、日志与写回。拒绝用例断言相关副作用调用为零。

|场景|关键断言|
|---|---|
|纯通配，只有他人绑定号；两种 need_unsplit_login|启动、恢复、商战、自动/手工报价、出票均可达。排除异影院、异角色、小号、研发排除项和无效会话|
|精确、受限星号、混合星号、app 覆盖 global|普通仅 U 交集，专用包补全仍为 U 交集。伪造补全无效，精确空不回退，混合星号不扩权|
|空表、非法 JSON、非法 ID 混合法 ID、无匹配、缺平台、快照缺 id、重复身份|拒绝且无共享回退。跨影院单独验证，不误拒其他影院|
|无 device 行、空数组、错误系列、平台配置更宽、字典单独给星号、仅旧缓存、配置撤销|专用业务不启动或停止，手工不能绕过，注册可用。迟到响应不能复活权限|
|仅出票冷启、刷新失败、截断、切角色、同一 ID 换 sid、旧请求晚到|先等待有效快照，失效后停用，旧库存和旧取价不回写|
|四系列固定、自动券、卡、日限额|仅他人号有券或卡可用。两号各 1 张不能支持 2 张，足量号超限且另一号不足也拒绝。无密码号不得独撑需密码的成交|
|会员价、缓存及直接取价|first 优先，同组本人优先，最终序列稳定。首行与实际 session 和键一致，换行、换卡、撤权均不能误命中|
|券优先与卡优先|基础 A/B/C，A 无券、B 有 2、C 有 5，同型需 2，旧行为 B/C/A，新版必须 C/B/A。另测跨型、同库存、卡仅 C 可用时 C 首选、无卡时保序|
|首号失败、换号被撤销、全部失败、支付不确定|合格次号才重试，失权或用尽按既有安全分支转单，未知支付状态不重复扣款|
|平台账号与接单|9 拉报价、两号报价及拉待出票，10 中标在 9 机器也全程用 10。缺来源、矛盾、双候选、影划算影院不明、猎人非本机均不能确认或支付|
|手工重出、换座、普通锁座、辅助小号、gate 关闭|派发后撤销仍被拒绝，小号缺失不借主号，调用参数不变。嵌套锁座不等 gate|
|八系列请求桩，同影院并发两平台|逐个注入越权参数、头、嵌套字段、重试与刷新，跨行 sid/tid 拼接拒绝。合法刷新可重试，懒加载 manager 无共享回退|
|库存负载与日志|模拟 0/1/4/8 号、慢响应、429、超时、并发和撤销。核对串行次数、异步耗时、无未处理拒绝。敏感哨兵在全日志与告警零命中|
|旧包与 owner 回归|原 link_user_id、1→9 工具兼容、管理页范围不变。1/17 不跑队列。owner 失联停拉、重放去重、两机互斥，旧机仅禁报价仍能走待出票作为负控|

## 8. 双机首发补充 STEP 与回滚

按[实跑手册](../runbooks/2026-12-17-user9-user10-实跑验证手册.md)执行。A 登录 9 负责 sfc_applet、wanda_applet；B 登录 10 负责 ume_h5、fenghuang_applet。仅 mayi、mangguo，配置见[种子](../runbooks/2026-12-17-user9-user10-配置种子.json)。上线前完成以下修改和离线测试，旧机清场、四实例只登录完成配置和预检后，两机直接实跑，不设单机先跑或观察阶段。

|STEP / 位置|实施方式|影响与验收|
|---|---|---|
|3 BaseBuyTicket.shouldSplitLoginByUser:230 / getLoginInfoList:238|统一调用策略，pure 跳过 split，其他新版映射不允许补全扩权，避免两处逻辑漂移|四系列及其他系列共用，伪造标志拒绝|
|4 common/loginHelper.js、common/cardQuanHelper.js、sfc/buyTicket.js:254、wanda/cinemaManage.js:281、h5ume/buyTicket.js:250、fenghuang/cinemaManage.js:317|四系列共用第 4 节严格比较器，各自 cardQuanManage.getSortPhoneByQuanTypeList 保留可追溯排名，卡分支不变。其余系列只改允许池并回归原优先级|基础顺序、券型、库存、票数门槛、同库存、换号后实际请求均断言|
|5 BasePlatformAdapter.submitTicketCode:196、MayiAdapter._buildSubmitTicketParams:107、MangguoAdapter 通用路径|生成图片、签名、上传、提交及异步重试前核对原中标账号，缺跨账号凭据禁止退到机主。影院侧补查须重验原登录。已出票平台回传不重新选影院号或重付|双账号交叉用例，含 B 上 9 中标、A 上 10 中标、撤销后仅平台回传|
|6 queueManage.singleStartOrStop、queueRestore.startQueues、pullOwnerState.ensurePullOwnerRole、adapterWrapper 路由|按手册增加无外部拉单的启动前预检，订阅消费限定实例系列。核对人工选择的两个平台和恢复快照，不加伪启停配置|四实例，验证错误职责、无 owner、平台越界与旧快照|
|6 commonQuanStock.batchCheckLierenFixedRule|核实已同步规则及触发条件，隔离测试更新库存不产生猎人外部写入。本轮专用包在调用前按授权范围跳过猎人同步并告警，不动库存写回。猎人网站关闭自动报价并留证|防止意外改规则，也要防止跳过同步造成库存过期。不要求停用存量规则|
|7 BaseOfferQueue.orderHandle、offerMetricRuntime、既有 Logger、库存与出票入口|按手册 §5 增加逐账号关联事件与脱敏计数，沿用 T1-7，保留早退、双账号和实际请求证据|服务端指标白名单不变，离线哨兵验证无敏感输出|

**回滚**按手册 §6 先停两机受影响队列、对账保全，再按历史恢复配置和客户端。无历史不强制删行。现有服务和 DB 不随客户端回退。库存单飞、节流、跨机锁和旧接口鉴权治理后续独立评审。

**已确认**：仅纯通配跨绑定，混合与显式始终限 U，可信补全只在旧流程保留。仅需密码才能兑现的规则排除无密码登录。网站关闭自动报价留证，不要求停用平台存量规则。客户端拦截所有猎人规则写入。四系列严格券序、独立预检和逐账号日志均纳入本轮。


## 9. 实施对照与边界

- `DUAL_RUN=1` 构建注入 `__DUAL_RUN__`，独立 `dualPolicy.js`、`dualRun.js`、`dualAudit.js`、`validationQueues.js` 及专用页面 `ValidationPanel.vue`（`queueManage/index.vue` 按编译常量隔离，旧页迁至 `LegacyQueueManage.vue` 且不打入专用包 `app.asar`）。普通构建与历史客户端授权行为保持不变；未改 `sys_dict`、服务接口或数据库。
- 数据来源与刷新：双机包启动前（`preflight()`）和每次列表拉取（`adapterWrapper.js`）通过 `dualRun.refreshRows()` 按当前 `rule` 独立拉取全量，强校验 `totalNum`、`rule` 并筛本实例系列有效主号，纯内存保存（4 分钟触发刷新、5 分钟硬失效），设备/主体/配置版本不符或刷新失败均 fail-closed 停机，不复用管理页旧快照。
- 专用启停与防错：用户登录后直达 `ValidationPanel.vue`，仅保留「开始验证 / 暂停验证 / 继续验证」及折叠「技术核对 → 双机预检（不启动队列）」。启动前强校验四实例在线唯一、两机 `activeAppTypes` 互斥、`pullOwnerMode=on`、9/10 平台凭据完整、IPC `pull-owner:status` 角色一致及 `loginPlatformMap` 纯通配；先启本系列出票监听再启 `mayi`/`mangguo` 报价与待出票队列；每 2 秒轮询守护配置新鲜度、owner 与队列运行态；暂停清空 `__queueSnapshot` 且禁止崩溃自启；不触碰 `platQueueRule`、不覆盖 `plat_offer_queue`、`updateUser` 仅保留登录时间与版本号；非 9/10 用户登录客户端显式提示拒绝。
- 业务链路复核与 R3/R4 补强：免密纯券不按密码一刀切，SFC/UME H5/凤凰会员卡及补差规则按 `needsPassword` 筛选；Wanda 保留显式 `requiresMemberPwd` 标志；四系列出票严格按券型顺序+可用库存降序+基础序位重排并复核换号权限。R3 修复了 `fenghuang/offerManage.js` `getMemberPrice` 在 `dualRun` 下忽略 `useCardMobileList` 的缺陷与 `checkOnly` 失败态；R4 补齐了同机双窗暂停协调（`pullOwnerHub.ts` `release()` 清内存态、`pullOwnerState.js` 新增 `releasePullOwnerRole`/`releaseAllPullOwnerRoles` 与串行锁保护、`validationQueues.js` 在暂停/异常/`checkOnly` 结束时自动释放 `mayi`/`mangguo` owner 锁，并在运行守护中每 6 秒复核归属，保证单窗暂停时同机运行窗可自动重新选主或安全停机，且在技术核对区实时展示 `当前归属`）。
- 多会话与敏感日志两项阻断修复（R4 + `auto-ticket-service dev @ b055574`）：
  - **多会话认证**：服务端新增只增表 `user_session`（`doc/sql/2026-12-17-user-session-table.sql`，仅存 SHA-256 `token_hash`，不动 `users.token` 与 `sys_dict`）、`POST /users/sessionLogin`（精简 JWT 不含 `member_pwd`/`phone`）与 `POST /users/sessionLogout`（仅吊销当前 `jti`），`controllers/jwt.js` 严格 fail-closed 区分多会话分支与老单会话分支；R4 客户端通过 `src/common/core/dualSession.js` 统一走多会话登录/单会话登出与窗口隔离 401 清理（非 9/10 拒登立即吊销临时会话），老客户端行为零变化。
  - **全链路脱敏**：客户端保留 R3 渲染层 `esbuild.drop=["console"]` 与全通道脱敏；服务端统一引入 `shared/logSanitizer.js` 覆盖 `app.js`、`middlewares/errorHandler.js`、`middlewares/openApiFactory.js`、`api/{users,loginRecord,cardRecord,syncPrice}.js` 与全部业务路由，经 16 哨兵真实 HTTP 负控测试验证零泄漏（反向代理历史/老客户端 GET 访问日志残余风险与历史日志轮转策略见 `auto-ticket-service/doc/changes/2026-12-17-多会话认证与敏感日志脱敏.md`）。
- 离线/真实 HTTP 集成测试与最终 R4 验包结果见[变更记录](../changes/2026-12-17-user9-user10-双设备实跑准备.md)。**生产服务端部署、DDL 建表及全部现场实跑闸门尚未执行，不可宣称已部署或已完成实跑验收。**
