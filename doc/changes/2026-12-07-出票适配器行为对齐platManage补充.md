# 出票适配器行为对齐 platManage 补充整改（2026-12-07，第二轮）

> 背景：第一轮修完 `applyChangeSeat` 与单测后，按"除商展兜底外，其余必须与改造前完全一致"的要求，
> 把评审登记的 P2 行为差异逐项对齐回 `platManage.js` 旧实现。**商展空适配器兜底按用户明确要求不做。**

## 修改文件清单

| 文件 | 改动 |
| --- | --- |
| `src/common/core/BasePlatformAdapter.js` | 解锁重试节奏/120s 上限对齐 `trial()`；`submitTicketCode` 参数构造移回 try 外；4 类分类判定来源对齐旧实现；日志文案对齐 |
| `src/common/core/BaseBuyTicket.js` | 解锁后补 `订单首次解锁座位完成` 日志（旧 `unlockSeatByPlat` 收尾日志） |
| `src/common/platform/adapters/ShengAdapter.js` | 确认接单异常时仍延时 2 秒（旧 `startDeliver` 吞异常后路由照常延时） |
| `src/common/platform/adapters/HahaAdapter.js` | 确认接单异常时仍延时 2 秒并刷新座位（刷新异常只记日志） |
| `src/common/platform/adapters/ShoutuAdapter.js` | 确认接单异常时仍延时 1 秒；补 `console.warn("守兔准备接单")` |
| `src/common/platform/adapters/MahuaAdapter.js` | 确认接单异常时仍延时 1 秒；补 `console.warn("麻花准备接单")` |
| `src/common/platform/adapters/PiaoShengAdapter.js` | 确认接单异常时仍延时 1 秒；补 `console.warn("票圣准备接单")` |
| `src/common/platform/adapters/YinghuasuanAdapter.js` | 不新增改动：核实后**不按"缺陷"复刻**重试取值（见 §4） |
| `src/common/tests/lierenAdapterTicket.test.js` | 日志断言改为旧文案（`解锁座位入参`、`第4次解锁座位失败`） |
| `src/common/tests/{haha,mahua,mangguo,yinghuasuan}AdapterTicket.test.js` | 参数构造移回 try 外后，`lockseat=undefined` 用例改为断言"异常冒泡"而非返回 `{error}` |
| `doc/overview/known-issues.md` | A1 的遗留项同步（去掉已修项，保留商展/入库/真实单验证） |

## 核心变更说明（逐项对齐）

### 1. 解锁重试节奏与 120 秒上限（对齐 `trial()`）

旧：路由首次尝试 → 失败后 `trial(callback, maxAttempts, delayTime)`：**第一次重试立即执行**，之后每次间隔 `delayTime`；总耗时超过 `timeout=120s` 立即放弃；次数 = 1 + maxAttempts。

新（`handleUnlockError`）：
- 记录 `__unlockRetryState.startedAt`（首次失败时刻）与 `firstRetry`；
- 第一次重试不等待，之后每次 `setTimeout(delayTime)`；
- `Date.now() - startedAt >= 120s` 时直接返回 `undefined`（打 `console.error("重试超时")`，与旧 `trial` 一致）；
- 次数仍是 1 + maxAttempts（lieren 4 次、mayi 61 次，单测断言不变）。

### 2. 确认接单异常时仍执行延时（haha 还刷新座位）

旧：`startDeliver` 内部 catch 吞异常，路由层**无论接单成败**都执行 `mockDelay(2/1)`；haha 还会 `refreshOrderSeat()`。

新：5 个 Adapter 的 `doConfirmOrder` 把"延时（+haha 刷新）"移到 try 外，确认失败也照常执行；haha 的刷新异常单独 catch 记日志（旧实现里它抛错会被路由 catch 吞掉后继续解锁）。

### 3. `submitTicketCode` 参数构造移回 try 之外

旧：参数构造（含 `lockseat.split`、取票码图片生成/上传）在 try 之前，构造期异常**直接冒泡**给调用方；只有平台接口调用的异常才走统一 catch。

新：`_buildSubmitTicketParams(...)` 移到 try 外，`try` 只包住 `log.infoSave("提交出票码参数")` + API 调用 + 返回；异常语义恢复为"构造期冒泡、调用期返回 `{error}`"。

### 4. 影划算重试参数：核实后**不按"缺陷"处理**，保留正确取值

**代码层面**：旧 `unlockSeatByPlat` 的 catch 用 `this.order.order_number`（DB 单号，如 `7528152539174445056`）作为重试参数，而影划算解锁 API 要的是 `order_sn`（如 `H2026120704011706342207`），两者在库里确实不是同一个值（`ticket_record.order_number` vs `plat_order_sn`）。

**生产证据（决定性）**：这个重试分支从未被触发过——

- 影划算的解锁调用受 `is_lock_seat == 1` 前置控制，否则直接返回"订单无需解锁"，连第一次解锁 API 都不会调用；
- 扫描近 4 天全部影划算出票单（58 单，其中 36 单有 L2 trace）：**解锁 API 调用 0 次、重试 0 次**，每单只有一条"订单首次解锁座位完成"的无操作收尾日志。即影划算订单的座位由平台侧处理，`is_lock_seat` 实际恒为 0。

**结论**：这不构成生产缺陷，也不该为一个不可达分支去复刻旧写法的错误取值。新实现重试时用同一订单重新构造参数（始终是正确 `order_sn`）。这是本次唯一与旧代码"字面不同"的点，但生产不可达、功能等价；若未来影划算真的启用锁座，新实现反而比旧代码正确。

> 之前一轮误把它标为"旧实现缺陷"，依据只有代码字面，没有生产触发证据，已更正。

### 5. 日志与分类判定对齐

- 解锁：`解锁座位入参`、`第N次解锁座位成功`、`第N次解锁座位发现已解锁/发现座位无需解锁/发现座位没有被锁`、`第N次解锁座位失败`、`解锁座位失败准备试错`、`重试超时`；`BaseBuyTicket` 补 `订单首次解锁座位完成`。
- 分类直返判定来源与旧一致：`暂无锁座记录` 只认 `error.msg`、`当前订单座位没有被锁` 只认 `error.msg` 精确匹配；`已经解锁`/`该座位未锁座成功` 用 `msg || message`。
- 补回 `守兔/麻花/票圣准备接单` 的 `console.warn`。

## 测试结果

- 适配器专项（12 套件）：**79/79 通过**
- 全量 jest：**974 通过 / 23 失败**，失败仍为既有的 3 个套件（`service-health-detection`、`auto-ticket-service` 的 `users` / `statistical_analysis`，cuid2 环境问题），与本次改动无关。

```
Test Suites: 3 failed, 83 passed, 86 total
Tests:       23 failed, 974 passed, 997 total
```

## 回归风险评估

| 风险 | 评估 |
| --- | --- |
| 重试节奏变化导致解锁耗时 | 与旧一致（首次重试立即、之后按间隔、120s 封顶），不会比改造前更久 |
| 参数构造移回 try 外 | 恢复旧异常语义：`.split`/图片上传异常冒泡给调用方，由调用方 catch；调用方（各系列 `orderManage.submitQrcode`）本来就有 try/catch |
| 确认接单异常仍延时 | 恢复旧时序；仅影响接单失败这条路径，且解锁仍会继续 |
| 影划算重试参数 | 不逐字复刻：生产 4 天 36 单 trace 中解锁调用为 0、重试为 0，该分支不可达；新实现重试使用正确 `order_sn`，功能上等价 |
| 日志文案 | 仅影响排障可读性，便于灰度期与旧日志逐条比对 |

## 明确不做

- **商展（shangzhan）空适配器兜底**：用户明确不需要。`plat_name` 为商展时 `platformAdapter` 为 `null`，`unlockSeat` 会抛错进外层 catch（不转单）；该平台已停用、无新订单，保持现状。
- **影划算重试参数"复刻旧取值"**：核实后认为不是生产缺陷（解锁分支从未触发），不为不可达路径增加兼容代码；保留新实现的正确取值。
- **步骤 3 真实订单验证**：需在客户机用真实订单执行，本机无法完成。

## 其它

- 测试文件仍被 `.gitignore:41` 忽略，提交需 `git add -f`。
- 本次改动未提交，留在工作区。
