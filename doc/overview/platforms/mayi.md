# 平台现状：蚂蚁（Mayi）

> 双机专包按配置对 9、10 同价分别提交，出票及定时中标标记按平台账号匹配。待出票精确核对记录，保留登录检查。

> 最后校订日期：2026-11-30

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `mayi`（约第 5351 行开始）
- 适配器：`src/common/platform/adapters/MayiAdapter.js`
- 报价队列：`src/common/platform/queues/MayiOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/MayiOrderFetcher.js`
- API 模块：`src/api/mayi-api.js`（文件存在，已确认）

## 报价逻辑现状

- 待报价拉单接口 `queryStayOfferList`（`GET /newwww/open/api/order/pool/list`）：**无分页参数，一次性返回当前全部待报价订单**，`MayiAdapter.fetchOrderList` 直接取 `res?.data || []`，不存在分页漏单问题（已在 `doc/changes/2026-07-25-待报价拉单分页改造说明.md` §3.5 确认）。
- 订单截止时间（`offer_end_time`）取自接口返回的 **`lastBaojiaTime`**（真实最后报价时间）：`offer_end_time: +new Date(lastBaojiaTime)`，是平台直接给出的绝对时间戳，不是本地倒计时换算。
- 报价手续费率：`getPlatFeeRate` 中蚂蚁走**默认分支 1%**（不在免手续费名单，不是守兔）。
- 价格步进：`platform-config.js` 中 `features.priceStep: 0.1`；但蚂蚁**不在** `constant.js` 的 `ONE_STEP_PLAT_LIST`（0.1 步进名单只含 yinghuasuan/haha/shoutu/mahua/piaosheng）——配置声明的步进值与该全局名单不完全同步，属于需要留意的不一致点（未验证哪一处是实际生效口径，仅如实记录两处取值不同）。
- 报价提交参数：`offerParams: ({ order, price }) => ({ tradeno: order.id, price })`，接口字段为 `tradeno`、`price`，注释注明"与旧版 useMayiOffer 一致"。
- 平台限流（已在 `doc/changes/2026-07-25-待报价拉单分页改造说明.md` 确认）：**1 分钟不能超过 60 次请求**。该文档建议将蚂蚁"订单获取间隔"（队列管理页 `getInterval`）调整为 1 秒以加快拉单，并提示若触发限流需回退为 2 秒；该调整是纯前端配置项（`localStorage.platQueueRule`），不在本次阅读的源代码文件中，无法从代码确认当前实际生效值。

## 出票逻辑现状

- `features.unlockBeforeTicket: true`：出票前需解锁座位，走 `BasePlatformAdapter.unlockSeat` 默认模板实现。
- `features.needConfirmOrder: false`：无需确认接单。
- `features.hasTransferFee: true`：转单有手续费。
- 待出票列表 `fetchTicketOrderList`：无分页参数，`res?.data || []` 直接返回；`MayiOrderFetcher` 按 `tradeno` 去重已记录订单，按 `getCinemaFlag` 过滤未映射影院的订单，座位号取 `seat` 字段按逗号拆分后转空格分隔。
- 出票记录中 `oldOrder` 匹配键（`order.tradeno === item.order_number`）与转换后 `order_number` 来源一致，经 `doc/changes/2026-08-19-各平台待出票订单日志补齐oldOrder.md` 核查确认"无需修改"，当前仍成立。

## 已知限制 / 坑

### 核实结论：报价截止时间检查（minOfferHandleEndTime，距截止<3s 不报价）对蚂蚁**并未失效**，而是被显式恢复生效

这是本次重点核实的不确定点，结论如下：

1. `platform-config.js` 中 `mayi.features.skipOfferEndTimeCheck: true`（第 210 行附近），注释写明"与旧版 useMayiOffer 一致：旧版注释掉了报价截止时间判断，不做「小于等于1秒则不处理」"——这条配置**字面上**看似让蚂蚁跳过截止时间检查。
2. 但 `MayiOfferQueue.js` 中**显式覆盖**了基类方法：

   ```js
   // src/common/platform/queues/MayiOfferQueue.js
   /**
    * 覆盖基类的截止时间检查决策：
    * 蚂蚁接口已返回 lastBaojiaTime（真实最后报价时间），offer_end_time 为真实截止时间，
    * 各检查点应恢复校验，返回 false（不跳过）。
    */
   _shouldSkipOfferEndTimeCheck() {
     return false;
   }
   ```

3. `BaseOfferQueue.js` 中所有用到截止时间判断的位置【已核实修正：实际是 5 处，原文"共 4 处"漏掉了 `handleNewOrder`】（`_isOrderDeadlineRunnable`[L511]、`handleNewOrder`[L666，新订单入队时的截止时间判断]、`findNextOrderToRun`[L801]、`orderHandle` 入口校验[L938]、`orderHandle` 提交前二次校验[L1182]，共 5 处）都统一调用 `this._shouldSkipOfferEndTimeCheck()` 来决定是否跳过，**没有任何位置直接读取 `config.features.skipOfferEndTimeCheck` 绕过这个方法**。
4. 由于 `MayiOfferQueue` 覆盖了该方法并硬编码返回 `false`，上述 5 处检查点对蚂蚁订单**全部正常生效**：距截止时间 ≤ `dictStore.dictInfo.minOfferHandleEndTime` 毫秒时会跳过报价/将订单移出队列。
5. **结论**：`platform-config.js` 里的 `skipOfferEndTimeCheck: true` 配置字段，对蚂蚁平台实际上是**死配置、不生效**——因为队列子类方法覆盖的优先级高于配置读取。这是历史遗留：旧版 `useMayiOffer` 确实不做截止时间判断，但当蚂蚁接口改为返回真实 `lastBaojiaTime` 后，代码作者在 Queue 层加了覆盖以恢复校验，却没有同步清理/修正 `platform-config.js` 里那个已经不再生效的 `true` 配置和其旧注释，造成"配置说跳过、代码其实没跳过"的表里不一致。
6. 对后续维护者的建议：若要判断蚂蚁当前是否跳过截止检查，应以 `MayiOfferQueue._shouldSkipOfferEndTimeCheck()` 的硬编码返回值为准，而不是 `platform-config.js` 的 `features.skipOfferEndTimeCheck` 字段；后者已是过时且有误导性的配置，建议后续重构时一并清理或改为与代码行为一致的 `false`。

### 其他限制

- 平台限流 60 次/分钟是硬约束，拉单间隔调得过快有触发限流风险（文档建议值 1 秒已接近临界，需要观察 429/拒绝/封禁错误率）。
- `priceStep` 配置（0.1）与全局 `ONE_STEP_PLAT_LIST`（不含 mayi）之间的不一致，暂未确认哪个是报价规则引擎实际使用的生效路径，留作后续排查点。

## 关联影院系列

- 蚂蚁作为聚合票务平台，订单按 `cinemaStdCode` 映射到本地已注册影院（`getCinemaFlag`），不绑定单一院线。本次未读到专门限定蚂蚁只服务某个特定院线系列的代码或文档证据。

## 最近相关变更

> 仅列最重要的 3~5 条，均来自 `doc/changes/`。

- [R5 双机验证评审修复](../../changes/2026-12-17-R5双机验证评审修复.md)
- `2026-07-25-待报价拉单分页改造说明.md`：确认蚂蚁接口无分页、一次返回全部，平台限流 60 次/分钟，建议拉单间隔调整为 1 秒（纯前端配置，免改代码）。
- `2026-10-21-非猎人平台拉单证据.md`：蚂蚁是 C1/C2 拉单证据白名单**默认 Top5** 内的平台之一（`lieren,haha,mahua,yinghuasuan,mayi`），意味着蚂蚁默认就会产生拉单返回明细和拉单摘要日志，便于排查"少拉单"问题。
- `2026-08-19-各平台待出票订单日志补齐oldOrder.md`：核查蚂蚁待出票日志 `oldOrder` 匹配键无需修改。
- `2026-10-17-报价规则影院code类型归一化.md`：排查中明确提到蚂蚁的 `cinema_code` 是字符串类型（与猎人的数字类型相对），不受该次修复的 bug 影响。

## 关于"模板方法是否真正被使用"的核实结论

**结论：蚂蚁的适配器/队列/获取器也是按模板方法模式实现，且蚂蚁队列是四个平台中唯一一个"确实需要并正确使用了子类方法覆盖（Template Method 的 Hook 模式）"的例子，而不是简单复制。**

证据：
1. `MayiOfferQueue` 只实现了 `fetchOrders()`（数据转换）、`getStayOfferList()`（拉单包装），并**有意义地**覆盖了基类的一个 Hook 方法 `_shouldSkipOfferEndTimeCheck()`——这正是模板方法模式设计初衷：基类定义算法骨架（何时检查截止时间），子类定制某个步骤的判断逻辑。基类注释也明确写着"子类（如 MayiOfferQueue）可覆盖此方法，根据字典表动态决定"，说明这个扩展点是设计时预留的，不是意外。
2. 核心调度逻辑（`findNextOrderToRun`、`orderHandle`、同系列并发控制、报价证据采集）同样全部定义且仅定义在 `BaseOfferQueue.js`，蚂蚁没有重复实现。
3. `MayiOrderFetcher` 与 `MayiAdapter` 的结构与芒果/洋葱/影划算完全一致：只实现数据转换和平台特有的 API 调用包装，轮询循环、日志、告警等共享逻辑都来自基类。
4. 因此蚂蚁不属于"占位继承但内部整段搬移旧代码"，反而是四个平台中对模板方法 Hook 扩展点使用得最清晰、最有代表性的一个。
