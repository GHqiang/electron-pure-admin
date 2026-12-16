// 拉单 owner 本机分发（T0-5）对外入口
// 关联设计：doc/plans/2026-12-16-T0-5-拉单owner与本机分发详细设计.md
//
// 基类（BaseOfferQueue / BaseOrderFetcher）只依赖本入口的 3 个方法：
//   registerPullOwnerPlatform  登记平台（start 时）
//   wrapAdapterListMethods     幂等包装适配器列表方法（start 时；off 模式无副作用）
//   flushPullDispatchAck       每轮拉单结束后批量 ACK

export { registerPullOwnerPlatform } from "./pullOwnerState";
export { wrapAdapterListMethods } from "./adapterWrapper";
export { flushPullDispatchAck } from "./dispatchClient";
