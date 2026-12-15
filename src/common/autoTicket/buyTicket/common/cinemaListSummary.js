/**
 * 影院列表摘要（仅用于日志/失败记录的 meta，不改动任何业务数据）
 *
 * 背景（2026-12-14 生产实测）：
 *   `获取目标影院失败` 等 errorSave 会把整份影院列表写进 meta，经
 *   logger.getLastErrMsgAndInfo() -> formatErrInfo() 序列化成 err_info 落库。
 *   实测 165 家影院的完整对象（address/telephone/经纬度/featuredServices）超过 100KB，
 *   而 offer_record_fail / ticket_record 的 err_info 是 TEXT（上限 65535 字节），
 *   超长时整条失败记录 INSERT 失败被丢弃（ER_DATA_TOO_LONG）。
 *
 * 保留口径（2026-12-14 用户裁定）：
 *   - 全量：每家影院只留「影院id + 中文名」两个字段（定位映射问题够用，体积小）；
 *   - 样本：前 3 家保留完整对象（需要看地址/特色服务等细节时用）。
 */

const SAMPLE_SIZE = 3;

// 只留 id + 中文名。
// id 优先级：cinemaId 是 getTargetCinemaCommon 匹配用的字段（utils.js:1354），
// 各平台都把它规范化成有值；cinemaCode 反而常为空（凤凰恒为 ""，星轶实测全空），
// 所以 cinemaCode 只作最后兜底。用 || 而非 ??：空字符串也应视为缺失。
const toBrief = item => ({
  cinemaId:
    item?.cinemaId ||
    item?.cinemaLinkId ||
    item?.cinema_id ||
    item?.id ||
    item?.cinemaCode ||
    "",
  cinemaName: item?.cinemaName || item?.cinema_name || item?.name || ""
});

/**
 * 影院列表摘要
 * @param {Array} list 影院列表
 * @returns {Object} { cinemaCount, cinemas: [{cinemaId, cinemaName}], sample: [前3家完整对象] }
 */
export function summarizeCinemaList(list) {
  const cinemas = Array.isArray(list) ? list : [];
  return {
    cinemaCount: cinemas.length,
    cinemas: cinemas.map(toBrief),
    sample: cinemas.slice(0, SAMPLE_SIZE)
  };
}

/**
 * 城市-影院列表摘要（辰星等按城市分组的结构，展平后同口径处理）
 * @param {Array} list [{ cityName, cinemaList: [...] }]
 * @returns {Object} { cityCount, cinemaCount, cinemas, sample }
 */
export function summarizeCityCinemaList(list) {
  const cities = Array.isArray(list) ? list : [];
  const cinemas = [];
  for (const city of cities) {
    const group = city?.cinemaList || city?.cinemas || [];
    if (Array.isArray(group)) cinemas.push(...group);
  }
  return {
    cityCount: cities.length,
    cinemaCount: cinemas.length,
    cinemas: cinemas.map(toBrief),
    sample: cinemas.slice(0, SAMPLE_SIZE)
  };
}
