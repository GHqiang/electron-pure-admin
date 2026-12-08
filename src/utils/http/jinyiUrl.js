/**
 * @description: 金逸小程序请求 URL 构造与重试白名单（纯函数，便于单测）
 *
 * 背景（known-issues C8）：金逸接口路径里 channelCode / cinema_id 是占位符，由请求拦截器
 * 在发请求前替换成真实值。此前的重试白名单却用"替换后"的最终 URL 去比对，导致白名单
 * 永不命中、金逸接口实际没有任何网络重试。
 *
 * 另一个随之暴露的问题：命中重试后 axios 会重新走一遍请求拦截器，若直接拼域名会得到
 * "https://ct.womovie.cnhttps://ct.womovie.cn/..."，且 cinema_id 已在首轮从 params 删除、
 * 重试时会被替换成空串。因此拦截器必须始终用"原始模板 + 已解析的参数"重建 URL。
 */

// 允许重试的接口白名单（查询类接口），匹配对象是"替换占位符之前"的原始模板
export const JINYI_RETRY_WHITELIST = [
  "/ticket/channelCode/citys/",
  "/ticket/channelCode/cinema/cinema_id/movies",
  "/ticket/channelCode/cinema/cinema_id/shows/",
  "/ticket/channelCode/cinema/cinema_id/hall/info/",
  "/ticket/channelCode/cinema/cinema_id/hall/saleable/",
  "/ticket/channelCode/cinema/cinema_id/order/info",
  "/ticket/channelCode/user/orders/",
  "/ticket/channelCode/cinema/cinema_id/user/info/",
  "/ticket/channelCode/cinema/cinema_id/order/vcc/usable/count",
  "/ticket/channelCode/cinema/cinema_id/vistax/voucher/list",
  // 金逸用户券包券列表：该接口不在 /ticket/ 前缀下，拦截器不会改写 URL，
  // 因此按最终 URL 比对即可命中
  "/user/voucher/list/"
];

/**
 * 由原始 URL 模板重建最终请求地址（幂等：重复调用不会叠加域名）
 * @param {Object} params
 * @param {string} params.rawUrl - 未经替换的原始 URL 模板（含 channelCode/cinema_id 占位符）
 * @param {string} params.channelCode - 院线渠道码
 * @param {string} params.cinemaId - 影院 id
 * @param {boolean} params.isDev - 开发环境不拼域名
 * @returns {string} 最终请求地址
 */
export const buildJinyiRequestUrl = ({
  rawUrl,
  channelCode,
  cinemaId,
  isDev
}) => {
  const url = String(rawUrl ?? "");
  const replaced = url
    .replace("channelCode", channelCode ?? "")
    .replace("cinema_id", cinemaId ?? "");
  return (isDev ? "" : "https://ct.womovie.cn") + replaced;
};

/**
 * 解析本次请求使用的 token
 * 重试场景：首轮已把 session_id 从 params 删除，若此时回退到"登录列表第一个号"，
 * 会悄悄换成另一个账号去解锁/算价。因此重试必须复用首轮解析出的 token。
 * @param {Object} params
 * @param {string} params.sessionIdFromParams - 本次参数里显式传入的 session_id
 * @param {string} params.savedToken - 首轮解析后保存在 config.__session_id 上的 token
 * @param {string} params.fallbackToken - 默认登录信息里的 token
 * @returns {string}
 */
export const resolveJinyiSessionToken = ({
  sessionIdFromParams,
  savedToken,
  fallbackToken
}) => sessionIdFromParams || savedToken || fallbackToken || "";
