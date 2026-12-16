# 本地双机分 app_type 架构：现状、问题与设计整改方案

> 归档提示：本文为过程稿。最终评审材料见 [`final-architecture-review.md`](./final-architecture-review.md)（含最新架构图与按 app_name 并发=1 的最终口径）。

> 状态：**设计整改方案（讨论稿，未实施）**  
> 日期：2026-12-16  
> 依据：本会话中用户确认的最新运行约束；不再以“全量服务端集中执行”作为默认方案。  
> 范围：报价、锁座、提交、出票；平台账号、拉单配置、影院登录/会员卡、会员价缓存。  
> 说明：本文不含服务器地址、数据库账号密码或敏感凭据；本轮不修改代码和配置。

---

## 1. 最新架构结论（本次整改必须遵守）

### 1.1 运行拓扑

```text
Windows 客户端服务器 A（例如设备 9）        Windows 客户端服务器 B（例如设备 10）
  ├─ 活跃 app_type 子集 A1/A2...               ├─ 活跃 app_type 子集 B1/B2...
  ├─ 同一 app_type 一个软件进程                ├─ 同一 app_type 一个软件进程
  ├─ 每个平台按配置使用拉单账号                ├─ 每个平台按配置使用拉单账号
  ├─ 本机根据 active app_type 过滤订单          ├─ 本机根据 active app_type 过滤订单
  ├─ 本地报价、锁座、提交、出票                ├─ 本地报价、锁座、提交、出票
  └─ 本进程本地会员价缓存                      └─ 本进程本地会员价缓存

正常状态：两台设备的 active app_type 集合互不重叠
故障接管（后续优化）：另一台设备承接全部 app_type；同一 app_type 同一时刻只能有一个活跃 owner
```

### 1.2 已确认的约束

1. **不做拉单去重**：每台设备只用配置的平台拉单账号拉单；不建设跨机器订单分发，各自机器各自拉单。
2. **平台拉单/报价账号可配置**：
   - 每台设备每个平台默认使用 1 个主账号拉单；
   - 报价账号默认配置全部账号都报；特殊平台（如省平台）可配置只报 1 个账号；
   - 省平台也可以配置 2 个账号拉单，但要记录订单来源账号，作为可选项预留；
   - 拉单账号与报价账号分开配置。
3. **影院登录信息按平台配置，默认全部可用**；
4. **目标：同一设备、同一 app_name 的应用级串行通道（并发上限 1）覆盖报价、锁座、提交、出票全部流程；不要用 app_type 系列级并发限制**；
5. **两台 Windows 设备按 app_type 分类运行**，一台故障时另一台可以全量接管（接管/自动备机后续优化，本期先设计好归属边界）；
6. **所有使用某张会员卡的流量都在同一台机器同一个进程内，且没有外部消耗**（至少在当前阶段作为容量/正确性假设）；
7. **服务端不大改**：报价、出票、本地缓存仍以 Windows 客户端本地执行为主；服务端保留现有接口/配置/上报能力，不做中央报价/出票 worker、共享价格缓存表或后端登录资源池。

---

## 2. 目前现状

### 2.1 生产配置现状（截至 2026-12-16）

| 配置项 | 当前值 | 说明 |
|---|---|---|
| `memberPriceCacheMode` | `shadow` | 全量 shadow，不改实际报价结果，只做比对/埋点 |
| `memberPriceCacheAppTypes` | `*` | 全系列开放 shadow |
| `memberPriceCacheApps` | `*` | 全 app |
| `memberPriceCacheTtlMsByAppType` | `{"*":90000}` | L1 TTL 仍 90 秒；300 秒尚未实施 |
| `memberPriceCacheContextTtlMsByAppType` | `{"*":90000}` | L0 上下文 TTL 90 秒 |
| `offerAppGateMode` | `off` | 应用级串行通道已实现框架但未启用 |
| `offerAppGateTicketEnabled` | `1` | 出票默认参与通道（等 mode 开启后生效） |
| `offerTimeoutGuardMode` | `off` | 超时治理通道未启用 |
| `memberPriceCacheContextVersion` | `1` | 上下文版本 |

### 2.2 已实现的代码能力

已实现/已提交的主要能力：

- 报价超时治理框架、应用级并发通道框架；
- 全系列会员价接入：`memberPriceService` 包含 L0 `movieInfo` 上下文缓存、L1 `real_member_price` 缓存、single-flight、LRU/TTL、`off / observe / shadow / on` 四态、app_type/app_name 白名单、策略 2 绕过；
- `memberPriceMetrics` 批量上报 `/svpi/offerMetric/add`，后端已建 `offer_metric_quote`、`offer_metric_price_verify` 等表；
- 8 个系列 `offerManage` 已接入会员价缓存；
- 金逸出票阶段已有 `verifyMemberPriceAtTicket` 调用；
- 本地出票成功后 `BaseTicketQueue.saveTicketRecord` 会调用 `invalidateMemberPriceCache({ appName })` 清本机缓存；
- 本地 `offerAppGate` 模块已存在，有 off/observe/on、并发上限、等待队列、出票优先级等基础能力。

### 2.3 观察数据现状（2026-12-16）

全量 shadow 观察（用户 10 使用新版客户端，其他用户仍可能是旧客户端）：

- 09:03 开始全量 shadow；
- 截至 12:43：
  - shadow 报价记录 18,794 条；
  - 进入会员价取价服务 6,967 条；
  - 实际发生 L1 缓存值比对 139 条（约 2.0%）；
  - 139 条全部 `same`，0 `diff`；
  - `offer_metric_price_verify` 的 shadow 事件 220 条 same、0 diff（服务调用事件口径，与 quote 指标不同）；
- 截至 14:10：
  - shadow 报价记录 28,248 条；
  - 进入会员价取价 8,905 条；
  - 实际比对 200 条（约 2.25%）；
  - 仍为 same > 0、diff = 0；
- 12:43 数据中超过平台限价 5,196 条，其中 5,073 条已进入会员价取价路径（会员价路径失败中大多数是超限，不是缓存 diff）；
- 登录记录（`is_xiaohao='2' AND link_user_id IS NULL AND rule=2`）共 105 条，涉及 4 个 user_id、60 个 app_name、9 个手机号；60 个 app 中 39 个只有一个 user_id 归属（45 条），21 个涉及多个 user_id（60 条）；`link_user_id IS NULL` 在客户端过滤逻辑中为同角色可见，所以“user_id 归属”不等于“仅该用户使用”。

### 2.4 当前工作区状态

- 代码工作区无未提交业务代码改动；
- 本会话新增的 `doc/architecture/` 文档是未入库文档；
- 本文只设计方案，不执行代码修改。

---

## 3. 当前问题清单

### 3.1 P0：会影响正确性/上线前置条件

| 编号 | 问题 | 现状/证据 | 整改方向 |
|---|---|---|---|
| P0-1 | **应用级串行通道未启用，且覆盖范围/配置粒度需按 app_name 固化** | `offerAppGate.js` 已按 `appName` 建 key，方向正确；同一 app_type 下多个 app_name 各自独立并发是预期行为，不能把并发限制做成 app_type 系列级；`offerAppGateMode=off`；仅包住队列的 `orderHandle`，需审计手工/锁座/异步路径 | 保持 gate key=`app_name`、每 app_name 并发上限 1；不使用 app_type 系列级并发限制；覆盖同一 app_name 下报价、锁座、提交、出票全流程；先 observe→on 按 app_name 灰度 |
| P0-2 | **出票成功清缓存发生在 gate lease 释放之后** | `BaseTicketQueue` 当前在 `orderHandle` 返回后 `finally` 释放 gate，之后才 `saveTicketRecord` 调 `invalidateMemberPriceCache`；按 app_name 串行时仍可能有“刚出票→释放 gate→同一 app_name 的下一笔报价命中旧缓存”的竞态 | 出票成功后必须在释放该 app_name 的 gate 租约前完成本地缓存/额度失效；或将 `saveTicketRecord` 的失效前置到出票处理段内 |
| P0-3 | **全系列出票实时核对未覆盖** | 只有金逸 `jinyi/buyTicket.js` 调用 `verifyMemberPriceAtTicket`；其他 7 个系列无出票核对 | 8 个系列逐个接入同上下文实时真实会员价核对；提交前 diff 阻断/重取，提交后告警+失效 |
| P0-4 | **缺少平台拉单/报价账号配置** | 当前没有“每台设备每平台用哪个账号拉单、哪些账号报价”的运行时配置；两个账号默认行为未明确 | 设计并实现本机配置：`pull_accounts`（默认 1 个主号，省可选 2 个）、`quote_accounts`（默认全部，省可配置）、可选来源账号字段；默认不建拉单去重 |
| P0-5 | **缺少登录信息按平台配置能力** | 登录信息默认全平台可用；虽有平台/用户归属数据，但没有可配置的登录-平台映射 | 设计 `login_platform_map`：默认 `*` 全部可用；可选按 `app_name + platform` 限定登录/卡；不用于跨设备并发隔离（当前靠同一设备同一 app_name 串行） |
| P0-6 | **名额型优惠的缓存安全边界未在代码/配置上固化** | 会员卡限票数优惠的名额会被出票消耗；当前缓存按普通会员价缓存，未显式区分名额敏感规则；`ticket_num` 进 key 解决不了剩余名额变化 | 按系列/规则标记名额敏感；优先不缓存最终名额价或只缓存基础价；当前“同机同进程、无外部消耗”假设下，至少保证出票成功 gate 内失效/额度更新；补全核对 |
| P0-7 | **L0 shadow 对价不可观测** | L0 shadow same/diff 只存在日志/内部统计，没有写入 `offer_metric_*`；L1 shadow 的 `l1_hit` 也未显式填充 | 增加 `l0_shadow_same/shadow_diff` 指标或等价日志结构化字段；允许按 app_type/key 分析 |
| P0-8 | **关键埋点不足** | `offer_metric_quote` 缺 `api_calls/api_call_count`、阶段耗时、`err_type`、`failure_stage`、`session_hash`、`card_param_hash`、`key_hash`、`offer_type/offer_rule_id`；`success` 仅代表算出最终价；`processing_time` 为批量上报时间 | 定义并上报完整关键字段；补本地 gate 等待/活跃指标和出票核对事件 |

### 3.2 P1：性能/命中率/灰度优化

| 编号 | 问题 | 现状 | 整改方向 |
|---|---|---|---|
| P1-1 | L1 TTL 仍为 90 秒 | 用户已决定 TTL 先调 300 秒，但目前配置仍 `{"*":90000}` | 改为 L1 300000；L0 建议暂留 90000 单独验证；按系列白名单灰度 |
| P1-2 | 全量 shadow 命中率约 2% | 139/6967（12:43）、200/8905（14:10）；只有用户 10 新客户端参与 | 补 key 诊断字段，分析 session/card/ticket_num/场次/缓存命中原因；TTL 300 秒实验；不要凭低命中贸然删关键 key 维度 |
| P1-3 | `ticket_num` 是否必须进 key 未逐系列验证 | 当前所有系列 key 都含 `ticket_num`；凤凰/H5UME/SFC/金逸有按票数选座/校验依赖 | 逐系列 shadow 对比不同 ticket_num 的真实会员价；验证前不删；优先验证 Wanda/辰星/LMA 等可能可去掉的系列 |
| P1-4 | `memberPriceCacheMode` 只有全局配置，难按系列灰度 `on` | 当前 mode=shadow 应用于全部 app_type；无法让某系列先 on、其他保持 shadow（除非修改 appTypes 白名单并同步全机） | 增加按 app_type/app_name 覆盖模式/TTL 的配置能力，或明确每台机器运行不同 app_type 时的灰度方案 |
| P1-5 | `offerTimeoutGuardMode=off` | 超时配置数值化 bug 已修（BaseOfferQueue），但超时治理开关仍未开 | 先在阴影/小流量观察 `observe`，再逐系列 on；与 gate 配合避免长尾拖慢 |
| P1-6 | `offerAppGateMode=off` | 框架已实现但未启用 | 修复 P0-1/P0-2 后，先 observe 统计超限，再对 app_type 灰度 on；确认不会死锁/性能退化 |
| P1-7 | 出票成功后清缓存目前只清 appName | 符合当前本地进程架构；但需要与 app_name gate 的失效顺序绑定 | 保证在 gate lease 释放前失效；按 appName/cache key 清理；保留失败/超时路径不清成功缓存 |

### 3.3 P2：后续架构/运维项（本期不实现但设计保留）

| 编号 | 事项 | 说明 |
|---|---|---|
| P2-1 | 两机故障接管 | 正常按 app_type 分机；一台故障另一台全量跑；需单活归属、人工切换 runbook、防双活、登录/状态准备；自动备机后续优化 |
| P2-2 | 登录/平台映射可视化/审计 | 默认全平台可用，可选挂接映射；导出配置、版本/审计 |
| P2-3 | 省平台动态权限（限时单） | 限时单资格会随 3 日/7 日接单量、有责退单率变化；需要支持拉单账号配置/切换，能观测权限状态（若接口可得） |
| P2-4 | 负缓存/超限失败缓存 | 不做；只做正向稳定价缓存；超限依赖平台限价/规则/卡券/名额实时状态 |
| P2-5 | 平台账号级跨设备限流/锁 | 当前明确先不做；作为已知风险观察 429/风控/超时，后续再补 |

---

## 4. 最新目标架构与职责边界

### 4.1 逻辑架构

```text
Windows 设备 A（active app_types = 子集 A）           Windows 设备 B（active app_types = 子集 B）
┌─────────────────────────────────────────┐          ┌─────────────────────────────────────────┐
│ 平台配置：pull_accounts / quote_accounts │          │ 平台配置：pull_accounts / quote_accounts │
│ 每个平台主号拉单（可配置，默认 1 个）      │          │ 每个平台主号拉单（可配置，默认 1 个）      │
│ 拉单 → 按本机 active_app_types 过滤       │          │ 拉单 → 按本机 active_app_types 过滤       │
│                                           │          │                                           │
│ app_type 进程 1（如 wanda_applet）        │          │ app_type 进程 2（如 ume_h5）              │
│   [app_name 应用级串行通道，并发=1]        │          │   [app_name 应用级串行通道，并发=1]        │
│   规则匹配 → 选登录 → 查会员价/缓存        │          │   规则匹配 → 选登录 → 查会员价/缓存        │
│   → 锁座 → 提交 → 出票 → 失效缓存          │          │   → 锁座 → 提交 → 出票 → 失效缓存          │
│                                           │          │                                           │
│ app_type 进程 3 ...                       │          │ app_type 进程 ...                         │
└──────────────────┬──────────────────────┘          └──────────────────┬──────────────────────┘
                   │ 独立拉单/各自执行（无跨机器分发）                    │
                   └────────────────────┬───────────────────────────────┘
                                        │
                                服务端（轻量）
                   现有账号/规则/字典/指标接口、必要的配置读取/上报
                   不承担中央报价、出票、共享会员价缓存或登录资源池
```

### 4.2 关键边界

- 正常状态两机活跃 app_type 集合互斥；
- 每台机器每个平台只按配置的拉单账号拉单（默认主号）；可选多拉单账号只在本机/本平台配置内支持；
- 订单按本机 active_app_types 过滤，不跨机器分发；
- 每个 app_type 只在一个客户端进程内活跃；**每个 app_name 一把串行通道（并发=1）**，同一 app_name 的所有平台队列共享；不同 app_name 不互相串行；
- 登录信息/会员卡属于影院系列资源，本地进程内使用；默认全平台可用，可按平台配置限制；
- 本地缓存只属于当前进程，不跨设备共享；
- 失效事件只在本进程内生效；两机故障切换时备机缓存为空，先实时取价是安全行为。

---

## 5. 详细整改设计

### WP1：设备与平台运行配置

#### 5.1.1 配置对象

建议新增一份**本机运行时配置**（JSON 文件或本机配置表均可；两机各一份，带版本号/校验和）：

```json
{
  "deviceId": "device-9",
  "activeAppTypes": ["wanda_applet", "ume_h5"],
  "platforms": {
    "lieren": {
      "pullAccounts": ["main"],
      "quoteAccounts": ["main", "secondary"],
      "allowedAppTypes": ["wanda_applet", "ume_h5"]
    },
    "sheng": {
      "pullAccounts": ["sheng_main"],
      "quoteAccounts": ["sheng_main"],
      "allowedAppTypes": ["wanda_applet"]
    }
  },
  "loginPlatformMap": {
    "*": "*"
  },
  "gate": {
    "enabled": true,
    "concurrency": 1
  }
}
```

字段说明：

| 字段 | 默认 | 说明 |
|---|---|---|
| `deviceId` | 必填 | 设备/实例标识，便于日志与故障定位 |
| `activeAppTypes` | 必填 | 本机正常运行的 app_type 列表；两机互斥 |
| `platforms.<platform>.pullAccounts` | `[主号]` | 拉单账号列表；默认 1 个；省平台可配置 1 或 2 个；只在需要时配置多个 |
| `platforms.<platform>.quoteAccounts` | 所有账号 | 报价账号列表；默认全部；省平台可配置只报 1 个 |
| `platforms.<platform>.allowedAppTypes` | `activeAppTypes` | 本机该平台拉单后允许处理的 app_type（用于按本机职责过滤） |
| `loginPlatformMap` | `{"*":"*"}` | 登录信息按平台映射；默认全部可用；可选指定 app_name/platform 的登录集合 |
| `gate.enabled/ concurrency` | true / 1 | 应用级 **app_name** 串行通道；每个 app_name 并发=1；不得按 app_type 系列合并并发上限 |

> 若省平台需要支持 2 个拉单账号，订单记录增加 `source_account` 字段；默认不新增拉单去重逻辑。两个拉单账号只用于“账号权限不同、订单来源不同”的可选场景；报价尝试按账号独立记录，出票唯一性仍依赖现有订单状态/幂等机制。

#### 5.1.2 配置读取和生效

- 配置加载时校验：
  - 同一设备内不要有两个进程订阅同一个 app_type；
  - `quoteAccounts` 包含的账号必须是该平台已配置账号；
  - `pullAccounts` 非空，且在需要时能区分 `source_account`；
  - 两机配置的 active app_type 集合在正常状态互不重叠（故障接管时由人工/后续开关显式调整）；
- 配置变更需要记录版本；运行中的 app_type 进程重启或热加载后生效；生效日志记录 `deviceId/configVersion`；
- 暂不做远程动态权限切换；省平台限时单权限变化由人工调整配置或后续功能扩展。

### WP2：订单拉取与平台账号语义

#### 5.2.1 默认拉单

- 每台设备对每个平台使用 `pullAccounts[0]`（主号）拉单；
- 拉回订单后按本机 `activeAppTypes` 过滤，丢弃不属于本机职责的 app_type；
- 不建立跨机器订单分发；
- 不做拉单去重表/去重逻辑（按最新要求）；订单正常由本机实际拉取并处理；
- 订单记录带 `platform`、`pull_account`（拉单账号）、`source_account`（可选多拉单时来源）、`platform_order_no`。

#### 5.2.2 报价账号

- `quoteAccounts` 默认等于平台全部账号（两个账号都报价）；
- 省平台等可配置为只报一个账号；
- 每个报价尝试用**独立账号上下文**：
  - 记录 `quote_account`；
  - 报价请求使用对应平台账号的登录/凭证；
  - 同一订单被两个账号分别报价时，是两条独立的报价尝试，不应被“订单处理一次”误吞；
- 拉单账号（`source_account`）和报价账号（`quote_account`）可能不同，日志和指标必须分别记录。

#### 5.2.3 省平台限时单/权限差异

- 支持 `pullAccounts` 配置为 1 或 2 个账号；若配置为 2 个，则记录每个订单的来源账号；
- 是否合并/去重双拉账号的重复订单不在本期默认逻辑内；如需开启，必须业务单独确认（不能误删两个账号的独立报价机会）；
- 截图中的限时单规则说明平台账号权限是动态的（3日接单量/7日有责退单率阈值）；建议至少记录/展示相关权限变化或告警，具体以平台接口能力为准；
- 不在代码中硬编码账号权限，只把账号配置/来源字段/权限状态做成可扩展配置。

### WP3：同一 app_name 全流程应用级串行通道（核心整改）

#### 5.3.1 目标

在同一设备、同一 **app_name** 内，**所有平台、报价、锁座、提交、出票**涉及影院接口的流程互斥串行，默认并发 **1**。

**不要按 app_type（系列）统一串行或设置系列级并发上限**：同一 app_type 下不同 app_name 各自拥有独立通道，可以并发；只有同一个 app_name 才互斥串行。

#### 5.3.2 当前实现差距

- `offerAppGate.js` 已按 `appName` 建 key，方向正确；同一 app_type 下不同 app_name 各自独立通道是预期行为，**不应改为 app_type key**；
- `offerAppGateMode=off` 当前未生效；
- 报价队列与出票队列分别申请 gate，但需要验证所有入口（自动报价、出票、锁座、手工操作、可能的异步任务）都走同一个 app_name key；
- 当前配置支持 `offerAppGateConcurrencyByAppType` 覆盖；本方案**不启用 app_type 系列级覆盖**（确保每个 app_name 并发上限=1），不要把同系列多个 app_name 合并成一把锁；
- `BaseTicketQueue` 的缓存失效发生在 gate 释放之后的 `saveTicketRecord`，存在失效前被下一报价读旧缓存的竞态（见 P0-2）。

#### 5.3.3 设计

1. **Gate key = `app_name`，并发上限 = 1**
   - 从 `order.app_name` 或进程运行配置获取 app_name；
   - 同一 app_name 下所有平台队列共享同一 gate；
   - 同一 app_type 下不同 app_name 各自拥有独立 gate，可以并发；
   - 不使用 app_type 系列级并发上限（不启用 `offerAppGateConcurrencyByAppType` 对通道的合并/覆盖效果）；
   - 不支持跨进程/跨设备互斥（同一 app_name/其 app_type 必须只在一个进程/设备活跃；由运行归属约束保证）；
   - 配置可设 1；禁止 >1 除非业务另行确认；
3. **覆盖范围全流程**
   - 报价任务：从进入影院/平台相关处理开始申请 gate，直到报价提交结果落库/释放；
   - 出票任务：从锁座/取价/核对/提交出票开始申请 gate，出票成功后**先更新额度/清缓存/记录状态**，再释放 gate；
   - 手工报价/锁座/提交/出票等入口统一通过同一 gate 服务获取租约；
   - 纯本地规则筛选/日志写入/指标上报不占 gate；
   - 同一任务不要重复获取同一 gate 造成自锁：使用任务上下文传递 lease 或可重入标记，明确嵌套调用边界；出票不能反向等待自己；
4. **出票优先**
   - 出票等待请求使用最高优先级，可优先于普通报价等待者；
   - 等 gate 的等待时间不计入原有 `offerHandleTimeout`；需要记录 `gate_wait_ms`；
5. **失效顺序**
   - 出票成功事件（`submitRes` 成功）在 gate lease 释放前：
     - 调用 `invalidateMemberPriceCache({ appName })` 或更新本地额度/版本（按 app_name 清理）；
     - 持久化出票状态或至少完成内存缓存失效；
   - 失败/超时不失效成功缓存（或按原逻辑处理）；
   - 之后才释放 gate，保证下一任务不会读到旧名额/旧价格；
6. **observe → on 灰度**
   - 先 `offerAppGateMode=observe` 统计当前真正并发峰值、超限次数、等待时间；
   - 再按 **app_name** 逐一 `on`（可先将 `offerAppGateConcurrency=1`，`offerAppGateTicketEnabled=1`）；不要按 app_type 系列合并通道；
   - 任何系列先验证长任务不会导致队列停顿过久/超时，再扩量；
   - 监控字段：`device_id`、`app_type`、`app_name`（gate 维度）、`active`、`waiting`、`maxConcurrent`、`observeExceeded`、`gate_wait_ms`、`gate_hold_ms`、`preempt_count`。

> 前提：同一 app_type 只在同一台设备的一个进程中运行；同一 app_name 更不能跨机同时活跃；如果未来两机同时开启同一 app_type，进程内 gate 无法保护跨设备并发，必须禁止双活/增加归属锁。

### WP4：会员卡与平台登录配置

#### 5.4.1 登录信息按平台配置

- 默认：`loginPlatformMap` 为 `* → *`，即全平台可用（因同一 app_name 的通道串行，同一 app_name 下各平台不会并发；不同 app_name 可并发但使用各自影院登录资源）；
- 可选配置示例：

```json
{
  "wanda": {
    "lieren": ["login_101", "login_102"],
    "mahua": ["login_103"]
  }
}
```

- 配置粒度建议支持 `app_name`（影院系列）+ `platform`（必要时扩展 `app_name + platform + platform_account`）；
- 实际选择登录时：
  - 当前同一 app_name 串行，所以不需要为同一 app_name 下各平台拆分登录；
  - 按平台配置找到可用登录/卡；
  - 登录 session 失效时按原登录刷新逻辑处理；不在不同 app_type 进程间共享内存登录态；
- `login_record.user_id / link_user_id` 仅作为配置/归属参考，不直接作为本机登录选择的唯一依据；以本机运行配置为准。

#### 5.4.2 会员卡与名额假设

- 当前假设：同一会员卡的所有使用流量在同一台机器、同一 app_type 进程内，且无外部渠道消耗；
- 因此允许本地进程内：
  - 出票成功 → 清对应缓存/更新本地名额；
  - 串行 gate 保证下一报价不会与出票成功事件交错；
- 仍要做的保护：
  - 名额敏感系列/规则优先不缓存最终名额价，或只缓存基础价、名额实时计算；
  - 若后续出现跨 app_type/跨机器/外部渠道使用同一卡，必须切换到共享缓存+全局版本或不缓存名额价；
  - 不得把 `ticket_num` 作为解决名额变化的唯一手段。

### WP5：本地缓存整改

#### 5.5.1 本地缓存边界

- 维持每个 app_type 进程独立的内存缓存（L0 上下文 + L1 `real_member_price`），不做后端共享表/跨设备失效；
- 缓存键继续包含：app_type/app_name、影院/影片/场次/影厅/时间、`ticket_num`、`pricePolicy`、`sessionId`、`cardParam`（如系列使用）、`areaInfo`（金逸等）、日期/contextVersion；后续按系列验证后才决定是否去掉某些维度；
- 本地出票成功清对应 app_name 缓存，必须在 app_name gate 释放前完成；
- 缓存读写失败/服务异常必须回退实时取价。

#### 5.5.2 TTL 与灰度

- L1：建议将 `memberPriceCacheTtlMsByAppType` 从 `{"*":90000}` 调整为 `{"*":300000}`（用户决定先调 300 秒）；
- L0：建议 `memberPriceCacheContextTtlMsByAppType` 暂留 `{"*":90000}`，因为 L0 含场次/座位/价格相关上下文，风险高于 L1；如需统一 300 秒另行评估；
- 增加按 app_type/app_name 的 mode 覆盖配置（或等效灰度机制），使某系列 `on` 时其他系列仍可保持 `shadow`；
- 灰度顺序：
  1. 修复 gate/失效顺序/全系列核对；
  2. 补 key/命中/Shadow L0 指标；
  3. TTL 300 秒观察命中率；
  4. 按 app_type `shadow → on`，每个系列要求 shadow diff=0 + 足够样本 + 出票核对通过；
  5. 出现 diff/异常时回退该系列到 shadow/off，清本地缓存。

#### 5.5.3 优惠类型处理

| 类型 | 处理 |
|---|---|
| 普通会员价 | 可缓存；L1 300 秒 + 本地失效；按系列灰度 |
| 会员日特惠 | key 包含活动日期/周期/活动 id；TTL 不跨日/活动；可缓存 |
| 会员卡限票数优惠 | 名额敏感；优先不缓存最终名额价或只缓存基础价；同机同进程无外部消耗时，至少保证出票成功在 gate 内失效；不把 `ticket_num` 当名额版本 |
| 卡折扣/券成本/最终报价/超限失败 | 不缓存 |

### WP6：全系列出票价格核对

1. 8 个系列（`wanda/ume/h5ume/chenxing/fenghuang/sfc/lma/jinyi`）逐个提供**同上下文实时真实会员价读取**入口，不走缓存；
2. 在提交/出票前核对：
   - 上下文：影院/场次/分区/票数/登录/session/card/pricePolicy；
   - 结果分类：`same / diff / context_changed / skipped`；
   - 金逸等区域差异记 `context_changed`，不能当缓存 diff；
3. `diff` 处理：
   - 提交前：阻断或重新实时取价（需业务确认是否允许中止/重新报价）；
   - 提交后：告警 + 清本地缓存 + 留证；
4. 核对事件入 `offer_metric_price_verify`，放量判据只看 `verify_type='shadow'` 的 diff=0；ticket 核对单独统计、结合上下文判断；
5. 核对执行路径同样必须在同一 app_name 串行 gate 内完成，避免和该 app_name 的下一报价并发。

### WP7：关键埋点与观测

#### 5.7.1 `offer_metric_quote` 增加字段

建议逐步补齐：

- `offer_type` / `offer_rule_id`（固定价/加价/会员价分类）
- `ticket_num`、`price_policy`（若当前表未存）
- `session_hash`、`card_param_hash`、`key_hash`
- `l1_hit`、`l0_hit`、`shadow_checked`、`shadow_same` 的 shadow 口径
- `l0_shadow_same` / `l0_shadow_diff`（L0 上下文 shadow 对价）
- `api_calls` / `api_call_count`（分阶段接口计数）
- 阶段耗时：`resolve_ms`、`card_list_ms`、`layout_ms`、`lock_ms`、`price_calc_ms`、`submit_ms`、`queue_wait_ms`、`gate_wait_ms`、`gate_hold_ms`
- `err_type`、`failure_stage`
- `cache_miss_reason`（无缓存/过期/未启用/策略 2 绕过等）
- `device_id`、`config_version`（便于定位是哪台设备/配置）

#### 5.7.2 指标解释约束

- `success` 仅表示“算出最终报价”，不等于提交/出票成功；报表需区分；
- `processing_time` 为后端批量收到上报的时间，不是精确报价时间；
- App gate 指标：`observeExceeded`、`maxConcurrent`、`gate wait`、出票抢占次数、平均持有时间；
- 建议增加本地进程/设备心跳日志（不一定是后端新表）以观测运行状态。

### WP8：两机运行归属与故障接管（设计预留）

- 正常状态：两机 `activeAppTypes` 互斥（如设备 9 跑若干系列，设备 10 跑其余系列）；
- 故障接管：
  - 后续实现前，使用明确的手工 runbook：停故障机/确认失联 → 备机加载“全量 app_type”配置并启动 → 校验拉单、登录、出票、缓存冷启动；
  - 备机接管时本地缓存为空，先实时取价，安全；
  - 必须避免两台机器同时运行同一 app_type（进程内 gate 不跨机）；
  - 登录信息/规则/配置需要在两台机器上可用；接管后重新获取/刷新登录 session；不得让旧主机继续用同一登录写操作；
  - 可后续增加 `active_app_type` 归属状态/心跳/一键切换；当前阶段先设计好配置字段和 runbook，不强行做自动高可用。

### WP9：兼容与回退

- 本机配置默认值与现状等价：
  - 拉单账号默认主号；
  - 报价账号默认全部；
  - 登录映射默认 `*→*`；
  - gate `enabled` 默认可先 `off/observe` 验证；
- 所有字典开关支持快速回退：
  - `offerAppGateMode=off`；
  - `memberPriceCacheMode=shadow/off`；
  - `offerTimeoutGuardMode=off`；
  - 回退不影响已保存的订单/日志；
- 本地缓存清空可通过重启进程/显式失效，缓存冷启动只影响速度不影响正确性；
- 所有新增配置先以不改变现状的默认加载，再逐项开启。

---

## 6. 实施优先级与依赖

### 第 1 批：不改变报价结果的前置修复

1. **WP3 gate 整改**：保持按 app_name 建 key + 覆盖全流程 + 失效顺序修复；先 observe 验证，不直接全量 on；不要按 app_type 系列合并；
2. **WP6 全系列出票核对**：8 个系列接入同上下文实时真实会员价；
3. **WP1/WP2/WP4 配置能力**：本机配置模型、平台拉单/报价账号、登录平台映射；
4. **WP7 基础埋点**：至少补 gate 指标、key hash/session/card hash、L0 shadow、失败阶段、API 调用、阶段耗时；
5. **WP5 失效顺序/名额敏感边界**：出票成功 gate 内失效；标记名额敏感系列，不把名额型价格当普通缓存。

### 第 2 批：灰度启用

1. `offerAppGateMode=observe` → 按 app_name 灰度 `on`（每个 app_name 并发=1，ticket enabled=1）；
2. L1 TTL 300s；L0 暂留 90s；
3. `memberPriceCacheMode` 按 app_type/app_name 灰度 `on`（需混合模式配置）；
4. `offerTimeoutGuardMode` 按系列 observe→on；
5. 检查 shadow diff、ticket verify diff、命中率、gate wait、超时、出票成功率；
6. `ticket_num` 逐系列验证后再决定是否从 key 去掉。

### 第 3 批：两机接管/长期优化

1. 两机手工接管 runbook/演练；
2. 后续自动归属/心跳/备机；
3. 省平台限时单权限状态监控/自动提醒；
4. 平台账号级限流/锁如观测到风险再建设；
5. 共享缓存表/服务端集中执行等方案不再作为默认方向；仅在业务/风控/故障率证明必要时重新评估。

---

## 7. 验收清单（设计落地时使用）

### 7.1 应用级串行 gate

- [ ] 同一 app_name 下不同平台队列并发时，该 app_name 的影院接口同时最多 1 个 active；
- [ ] 同一 app_type 下不同 app_name 可各自并发，不被系列级串行误伤；
- [ ] 报价、锁座、提交、出票、手工入口均经过同一 gate（审计路径清单）；
- [ ] 出票成功在 gate 内完成本地缓存失效/额度更新，再释放 gate；
- [ ] 等 gate 期间不触发原报价超时；出票能优先于报价等待；
- [ ] 无死锁/重复获取导致自锁；长任务有超时/监控；
- [ ] `observe` 统计与 `on` 前后指标可对比。

### 7.2 账号/配置

- [ ] 每台设备每平台默认主号拉单；报价账号默认可配置全部账号；
- [ ] 省平台支持 1 或 2 个拉单账号的配置/来源字段（可选）；
- [ ] 登录信息默认全平台可用；可按 app_type/app_name + platform 配置；
- [ ] 本机配置版本/设备标识记录到日志/指标；
- [ ] 正常两机 active app_type 互斥的配置检查。

### 7.3 缓存/名额

- [ ] L1 TTL 300 秒（如按计划开启），L0 仍 90 秒或单独说明；
- [ ] `on` 按 app_name/系列灰度，其他系列保持 shadow；
- [ ] 名额敏感价格不错误缓存（不缓存最终价或只缓存基础价）；
- [ ] 全系列出票核对接入，diff 处理符合提交前/提交后规则；
- [ ] 本机出票成功清缓存，且顺序在 gate 释放前；
- [ ] 无跨设备缓存/共享表依赖；
- [ ] `ticket_num` 暂不全局删除，逐系列验证后再动作。

### 7.4 观测

- [ ] `offer_metric_quote` 关键字段落地，能按 app_type 分析命中率、diff、gate wait、失败阶段、接口调用；
- [ ] L0 shadow same/diff 可观测；
- [ ] 指标解释清楚 `success`/`processing_time` 口径；
- [ ] 两机/设备/配置版本可定位。

---

## 8. 仍需业务/负责人确认的事项

1. 省平台两个账号拉单是否真的存在订单集差异？若配置双拉单，重复订单是各自保留为独立报价尝试，还是后续需要按订单号合并（本期默认不做拉单去重）？
2. 省平台限时单权限状态是否可从平台接口读取/展示？若不可得，是否只做人工配置与提醒？
3. 会员卡限票数优惠是否确认“全部流量同机同进程且无任何外部消耗”（包括官方 App/其他系统）？若不是，名额敏感系列必须不缓存最终价/只缓存基础价。
4. 全系列出票核对在提交前发现 diff 时，业务允许“阻断/重新取价”还是只能记录告警？（影响出票流程行为）
5. L0 上下文 TTL 是否保持 90 秒，还是一并调整 300 秒？建议先保持 90 秒。
6. 是否需要在 `offerAppGate` 之后重新启用 `offerTimeoutGuardMode`；若要，先 observe 还是直接按系列 on？
7. 两机接管本期是否需要人工 runbook/演练即可，还是必须自动检测/防止双活？
