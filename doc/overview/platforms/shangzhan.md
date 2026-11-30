# 平台现状：商展

> 最后校订日期：2026-11-30

## 基本信息

- 平台配置位置：`src/common/platform/configs/platform-config.js` 中的 `shangzhan`
- 适配器：`src/common/platform/adapters/ShangzhanAdapter.js`
- 报价队列：`src/common/platform/queues/ShangzhanOfferQueue.js`
- 订单获取器：`src/common/platform/fetchers/ShangzhanOrderFetcher.js`
- API 模块：`src/api/shangzhan-api.js`（内部顶部注释写的是"商战平台api列表"，属命名笔误，`platform-config.js` 中 `displayName` 为"商展"，以此为准）

## ⚠️ 当前接入状态：已停用（关键）

商展平台**目前处于停用状态**，不是正常接入平台。证据（均为亲自读取代码确认）：

1. `src/common/factories/PlatformFactory.js` 第 14、43 行，`ShangzhanAdapter` 的 import 与 `registerAdapter("shangzhan", ShangzhanAdapter)` 均被注释：
   ```js
   // import ShangzhanAdapter from "../platform/adapters/ShangzhanAdapter.js";
   ...
   // this.registerAdapter("shangzhan", ShangzhanAdapter);
   ```
   这意味着任何代码路径调用 `platformFactory.create("shangzhan")` / `.get("shangzhan")` 都会抛出"平台 shangzhan 的适配器类未注册"。
2. `src/common/constant.js` 第 15 行，`ORDER_FORM`（订单来源枚举/平台展示名映射）中商展被注释：
   ```js
   // shangzhan: "商展",
   ```
3. `src/common/constant.js` 第 38 行，商展仍留在 `TEST_NEW_PLAT_LIST = ["shangzhan"]` 中——该名单的作用是报价利润校验环节跳过"最终报价低于真实成本"的拦截（见 `wanda/offerManage.js` 等多处 `if (profitDiff <= 0 && !TEST_NEW_PLAT_LIST.includes(this.plat_name))`），属于"新平台试跑期豁免利润下限检查"的标记，和"是否接入"是两件事，目前该标记未清理。
4. `doc/changes/2026-07-25-待报价拉单分页改造说明.md` 的平台现状总览表中明确写道："商展 —（已停用）... **已停用**（PlatformFactory 注册已注释，不再接入，本文不再考虑）"，与上面 1、2 点代码现状一致。

但 `src/common/factories/QueueFactory.js` 中 `ShangzhanOfferQueue`（第14、50行）与 `shangzhanFetchOrder`（第23、147行）两个队列仍正常注册（未注释），`ShangzhanAdapter.js`、`ShangzhanOfferQueue.js`、`ShangzhanOrderFetcher.js`、`src/api/shangzhan-api.js`、`src/utils/http/shangzhan-request.js` 等文件代码本体也都完整保留，并未删除。即：**队列/抓取器层面代码仍在仓库中可被实例化，但由于适配器未在 `PlatformFactory` 注册、展示名被注释，正常业务流程（前端下拉、登录信息匹配、`BasePlatformAdapter` 构造时的 `getPlatformConfig` 校验等）不会把商展当作一个可用平台走通。** 这是一个"代码未删除、但入口已被禁用"的中间态，不应理解为完全失效的死代码，也不应理解为正常在线平台。

## 报价逻辑现状（代码层面仍保留的逻辑，供恢复接入时参考）

- `platform-config.js` 中 `shangzhan` 配置：`hasTransferFee: true`（有转单手续费）、`priceStep: 1`（整数步进报价）、`unlockBeforeTicket: true`、`needConfirmOrder: false`（不需要确认接单）。
- `ShangzhanAdapter.fetchOrderList` 调用 `queryStayOfferList`，参数 `page/limit/keyword/citys`，默认 `page:1, limit:20`；返回路径 `res?.data?.list`。
- `ShangzhanOfferQueue.fetchOrders` 将原始字段 `order_sn` 映射为 `id`/`order_number`，报价金额来自 `order_detail[0]?.price_ori`，`supplier_max_price` 取 `order_detail[0]?.check_price`；`rewards` 固定为 0（注释"商展无奖励，只有快捷"）。
- 报价提交参数（`offerParams`，来自 `platform-config.js`）需要 `order_sn`、`seat_data: { area_id, quoted }`、`bidd_notify`，与旧版 `useShangzhanOffer` 保持一致。
- 转单参数固定 `order_status: "3"`，取消理由默认"价格过低无法出票"。

## 出票逻辑现状

- 出票前需解锁座位（`unlockBeforeTicket: true`），解锁参数仅需 `order_id`。
- 提交取票码参数为 `order_sn` + `order_status: "9"` + `ticket_list[{ticket_code, ticket_msg_code}]`（二维码按 `|` 分隔取前后两段）。
- `ShangzhanOrderFetcher.fetchOrders` 走 `fetchTicketOrderList` 拉中签订单，字段 `bidding_data[0]?.price_ori` 作为 `supplier_end_price`，`seatdata` 转换为空格分隔的 `lockseat`。
- 出票记录按 `svApi.queryTicketList` 核对历史，避免重复出票；新订单事件走 `logOrderEvent` 记录 `newOrder`/`oldOrder`。

## 已知限制 / 坑

- **最重要的一条**：平台目前未在 `PlatformFactory` 注册（见上文"当前接入状态"），实际业务中不可用，任何涉及商展的问题排查应先确认这一前提，而不是直接假设它和其他平台一样在正常跑单。
- 商展被列入 `TEST_NEW_PLAT_LIST`，报价环节会跳过"最终报价低于真实成本"的拦截——若未来重新启用适配器注册，需同时评估是否要把商展从该豁免名单移除，否则可能出现负利润报价不被拦截的风险。
- `src/api/shangzhan-api.js` 文件头注释写的是"商战平台api列表"，与 `displayName: "商展"` 不一致，属历史命名笔误，不代表另有一个"商战"平台。
- 根据 `2026-07-25-待报价拉单分页改造说明.md`，商展在停用前的分页能力评估是"已停用，不再考虑"，即该文档没有给出商展的分页/翻页现状结论，恢复接入时需要重新评估拉单是否会漏单。

## 关联影院系列

- 代码中无平台与影院系列的硬编码绑定关系：`getCinemaFlag`/`getCinemaFlagDetail`（`src/utils/utils.js`）按订单的影院名称/code 与各影院系列登录配置（`cinemaList.js` store）动态匹配，商展订单理论上可关联任意已配置登录信息的影院系列，与其他平台机制一致。因平台当前停用，暂无法通过实际拉单验证具体关联了哪些影院系列。

## 最近相关变更

> 仅保留最近 3~5 条，指向 `doc/changes/` 对应文件。

- `doc/changes/2026-07-25-待报价拉单分页改造说明.md`——明确记录商展"已停用（PlatformFactory 注册已注释，不再接入）"，是当前停用状态的直接出处。
- `doc/changes/2026-08-19-各平台待出票订单日志补齐oldOrder.md`——核查包括商展在内的"芒果/蚂蚁/商展/守兔/洋葱/影划算"平台 `oldOrder` 匹配键（`order_sn`）与转换后 `order_number` 一致，未修改商展代码。
