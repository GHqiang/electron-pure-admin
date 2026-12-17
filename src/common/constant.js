import { useCinemaList } from "@/store/cinemaList.js";
const cinemaStore = useCinemaList();

import { appUserInfo } from "@/store/appUserInfo.js";
const appInfoStore = appUserInfo();

// 订单来源枚举，即平台
const ORDER_FORM = {
  lieren: "猎人",
  sheng: "省APP",
  mangguo: "芒果",
  mayi: "蚂蚁",
  yangcong: "洋葱",
  yinghuasuan: "影划算",
  // shangzhan: "商展",
  haha: "哈哈",
  shoutu: "守兔",
  mahua: "麻花",
  piaosheng: "票圣"
};

// 最小允许报价时间差(报价结束时间距离当前时间差)
const MIN_ALLOW_OFFER_SJC = 1 * 1000;

// 无手续费平台（守兔已按 needInvoice 分档收取，移出此名单）
const NO_FEE_PLAT_LIST = ["haha", "mahua"];

// 0.1步进报价平台
const ONE_STEP_PLAT_LIST = [
  "yinghuasuan",
  "haha",
  "shoutu",
  "mahua",
  "piaosheng"
];

// 测试新平台列表
const TEST_NEW_PLAT_LIST = ["shangzhan"];

// 院线状态枚举
const CINEMA_STATUS_OBJ = {
  1: "正常",
  2: "禁用",
  3: "已删除"
};

// 出票状态枚举
const TICKET_STATUS = {
  1: "成功",
  2: "失败",
  3: "已退票",
  4: "仅报价",
  5: "重新出票中",
  9: "申请换座中"
};

// sfc系列v3版本影院
const sfcV3AppList = ["hbchyxd"];

// 猎人订单类型奖励金额
const LIERENR_REWARDS = {
  0: 0, // 普通
  1: 1.5, // 加急
  2: 2.5, // 特急
  3: 2.5 // vip
};

// 含有影院标识的影院列表
const GROUP_LIST = [
  "sfc", // 上影
  "hbchyxd", // hbc华谊兄弟
  "zhongying", // 中影
  "bailaohui", // 百老汇

  "lma", // 卢米埃

  "ume", // UME
  "yaolai", // 耀莱
  "wanmei", // 完美
  "tpyyc", // 太平洋影城
  "zheyingshidai", // 浙影时代
  "yinghuang", // 英皇

  "hsmzyc", // 海上明珠
  "wanxiang", // 万象
  "wanxiangh5", // 万象h5
  "gzfyyc", // 广州飞扬影城
  "cqshyc", // 唐阁
  "miruiku", // 米瑞酷影城
  "suning", // 苏宁影城
  "shoudu" // 首都影城
];

// 可用影院列表
const GET_APP_LIST = () => cinemaStore.getUsableAppList;
// 全部影院列表
const GET_ALL_APP_LIST = () => cinemaStore.getAllAppList;
// 可用影院列表
const GET_USABLE_APP_LIST = () => cinemaStore.getUsableAppList;
// SFC影院集合列表
const GET_SFC_APP_LIST = () => cinemaStore.getSfcList;
// ume系统影院
const GET_UME_LIST = () => cinemaStore.getUmeList;

// umeh5系列影院集合
const GET_H5_UME_LIST = () => cinemaStore.getH5UmeList;
// 辰星系列影院集合
const GET_CHENXING_LIST = () => cinemaStore.getChenxingList;
// 凤凰新版系列影院集合
const GET_FENGHUANG_LIST = () => cinemaStore.getFenghuangList;

// 金逸系列影院集合
const GET_JINYI_LIST = () => cinemaStore.getJinyiList;

// 获取某个院线配置信息
const GET_APP_INFO = app_name =>
  cinemaStore.allAppList.find(item => item.app_name === app_name);
// 可用院线类型
const GET_APP_TYPE_LIST = () => cinemaStore.getCanAppTypeList;
// 全部院线类型
const GET_ALL_APP_TYPE_LIST = () => cinemaStore.getAllAppTypeList;
// 全部登录信息
const GET_ALL_APP_LOGIN_LIST = () => appInfoStore.getAllLoginInfoList;

// 院线类型集合
const APP_TYPE_OBJ = {
  ume_applet: "凤凰云智小程序",
  ume_h5: "凤凰云智H5",
  sfc_applet: "乐影",
  lma_applet: "卢米埃",
  chenxing_applet: "辰星小程序",
  fenghuang_applet: "凤凰云智新版小程序",
  jinyi_applet: "金逸小程序",
  wanda_applet: "万达小程序"
};

window.APP_TYPE_LIST = GET_APP_TYPE_LIST();

// 可以同步影院code映射的院线类型列表
const SYNC_CINEMA_CODE_APP_TYPE_LIST = [
  "ume_applet",
  "chenxing_applet",
  "jinyi_applet"
];

// 内部角色列表
const IN_RULE_LIST = [2];

// 换座出票（仅取票码模式）出票完成事件：出票队列派发，出票记录页监听后弹取票码。
// 用本地事件而不是轮询列表接口，可以绕开各平台订单号字段差异
// （影划算/票圣/麻花的出票记录里 order_number 是报价单号、出票单号在 plat_order_sn）
const TICKET_CODE_READY_EVENT = "ticketCodeReady";

// 报价失败原因分类
const OFFER_FAIL_TYPE = {
  1: "超限价",
  2: "该影院无规则",
  3: "有规则但未开启",
  4: "券无库存",
  5: "无可用卡",
  6: "该影厅未包含规则",
  7: "官网拉取数据失败",
  8: "平台已报价",
  9: "座位数不符",
  10: "低于成本价",
  11: "订单张数超出促销数",
  12: "提交异常",
  // 13/14：原「报价失败原因整改」WIP 的分类，2026-10-21 与实现一并落地
  // （此前实现只在 stash 里，导致这两类文案长期落成 err_type=NULL）
  13: "超时或过期未提交",
  14: "黑名单或售罄不报价",
  15: "原价不符",
  // 16-19：入队前丢弃（非真实报价失败；报表统计按 err_type>=16 排除，见
  // doc/plans/2026-10-16-报价入队前丢弃补日志方案.md §5.3）
  16: "入队前丢弃-距报价截止不足",
  17: "入队前丢弃-无可用登录",
  18: "入队前丢弃-系列或影院被禁用",
  19: "入队前丢弃-影院未识别",
  20: "入队前丢弃-影片被全局屏蔽"
};

/**
 * 根据 err_msg 自动推断报价失败原因分类
 * @param {string} err_msg - 失败原因描述
 * @returns {number|null} 分类编号，无法匹配时返回 null
 */
const getOfferFailType = err_msg => {
  if (!err_msg) return null;
  // 超限价
  if (/超过平台限价|超限报价|超过平台限价不报价/.test(err_msg)) return 1;
  // 该影院无规则（含城市/影片/电影格式/星期几/会员日等筛选变体）
  if (
    /按(影院|城市|影片|电影格式|电影格式存|星期几|会员日)筛选后.*报价规则为空|最终匹配到的报价规则为空/.test(
      err_msg
    )
  )
    return 2;
  // 有规则但未开启
  if (/按启用状态筛选后.*报价规则为空|按允许报价时间筛选后.*报价规则为空/.test(err_msg))
    return 3;
  // 券无库存
  if (/按券库存筛选后.*报价规则为空/.test(err_msg)) return 4;
  // 无可用卡
  if (/该影院没有可用会员卡/.test(err_msg)) return 5;
  // 该影厅未包含规则
  if (/按影厅筛选后.*报价规则为空/.test(err_msg)) return 6;
  // 官网拉取数据失败（2026-10-21：失败文案去掉平台前缀，统一为「获取城市影院列表失败」等；
  // 带「万达」前缀的旧文案仅用于兼容历史数据，新代码不再产生）
  if (
    /获取目标影片信息失败|获取万达目标影片信息失败|获取目标影院失败|获取万达目标影院失败|获取万达城市列表为空|获取万达城市列表异常|获取万达城市影院列表为空|获取万达城市影院列表异常|获取目标城市影院列表失败|获取城市影院列表失败|获取城市列表为空|获取城市列表异常|获取城市影院列表为空|获取城市影院列表异常|获取城市ID失败|匹配影片放映场次失败|匹配万达影片放映场次失败|匹配影片放映日期失败|获取电影放映信息返回空|获取万达电影放映信息返回空|获取电影放映信息异常|获取万达电影放映信息异常|获取电影信息失败|该影院没有此影片的排期|未获取到最贵座位价格|获取座位价格前获取座位失败|获取座位布局异常|获取成本价失败|获取会员价为0|未获取到最终报价|场次\/影片\/价格\/规则匹配失败/.test(
      err_msg
    )
  )
    return 7;
  // 平台已报价
  if (/猎人已自动报价|该规则由平台进行报价|平台已报价/.test(err_msg)) return 8;
  // 座位数不符
  if (/按座位数筛选后.*报价规则为空/.test(err_msg)) return 9;
  // 低于成本价
  if (/低于真实成本|最终报价.*低于真实成本/.test(err_msg)) return 10;
  // 订单张数超出促销数
  if (/促销票数低于订单票数/.test(err_msg)) return 11;
  // 提交异常
  if (/提交报价异常|提交报价未确认成功/.test(err_msg)) return 12;
  // 超时或过期未提交
  if (
    /报价已过截止时间|提交报价前检测到已过截止时间|订单报价处理超时|订单报价截止时间小于等于|报价处理超时|应用级通道等待超限|应用级通道报价剩余时间不足/.test(
      err_msg
    )
  )
    return 13;
  // 黑名单或售罄不报价
  if (/命中万达黑名单标签|当前场次已售罄|当前场次座位已售罄|该电影标签为影展/.test(err_msg))
    return 14;
  // 原价不符（原价不在配置的报价区间内）
  if (/按原价区间筛选后.*报价规则为空/.test(err_msg)) return 15;
  return null;
};

export {
  SYNC_CINEMA_CODE_APP_TYPE_LIST,
  ORDER_FORM,
  TICKET_STATUS,
  ONE_STEP_PLAT_LIST,
  NO_FEE_PLAT_LIST,
  TEST_NEW_PLAT_LIST,
  sfcV3AppList,
  GET_UME_LIST,
  GET_H5_UME_LIST,
  GET_CHENXING_LIST,
  GET_FENGHUANG_LIST,
  GET_JINYI_LIST,
  GET_SFC_APP_LIST,
  GET_APP_LIST,
  GET_ALL_APP_LIST,
  GET_USABLE_APP_LIST,
  GET_APP_TYPE_LIST,
  GET_ALL_APP_TYPE_LIST,
  GET_APP_INFO,
  GET_ALL_APP_LOGIN_LIST,
  APP_TYPE_OBJ,
  LIERENR_REWARDS,
  GROUP_LIST,
  IN_RULE_LIST,
  TICKET_CODE_READY_EVENT,
  CINEMA_STATUS_OBJ,
  MIN_ALLOW_OFFER_SJC,
  OFFER_FAIL_TYPE,
  getOfferFailType
};
