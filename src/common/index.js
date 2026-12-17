import { dualRun } from "@/common/core/dualPolicy";
import {
  filterLoginRows,
  orderLogins,
  checkLoginRequest
} from "./core/loginMapping";
import lierenApi from "@/api/lieren-api";
import shengApi from "@/api/sheng-api";
import mangguoApi from "@/api/mangguo-api";
import mayiApi from "@/api/mayi-api";
import yangcongApi from "@/api/yangcong-api";
import hahaApi from "@/api/haha-api";
import yinghuasuanApi from "@/api/yinghuasuan-api";
import shoutuApi from "@/api/shoutu-api";
import mahuaApi from "@/api/mahua-api";
import piaoshengApi from "@/api/piaosheng-api";

import createSfcApi from "@/api/sfc-api";
import createUmeApi from "@/api/ume-api";
import createLmaApi from "@/api/lma-api";
import createH5UmeApi from "@/api/h5ume-api";
import createChenxingApi from "@/api/chenxing-api";
import createFenghuangApi from "@/api/fenghuang-api";
import createJinyiApi from "@/api/jinyi-api";
import createWandaApi from "@/api/wanda-film-api";
import {
  GET_UME_LIST,
  GET_H5_UME_LIST,
  GET_SFC_APP_LIST,
  GET_CHENXING_LIST,
  GET_FENGHUANG_LIST,
  GET_JINYI_LIST,
  GET_APP_INFO
} from "@/common/constant";
const SFC_API_OBJ = {};
const UME_API_OBJ = {};
const H5_UME_API_OBJ = {};
const CHENXING_API_OBJ = {};
const FENGHUANG_API_OBJ = {};
const JINYI_API_OBJ = {};
const WANDA_API_OBJ = {};

GET_SFC_APP_LIST().forEach(item => {
  SFC_API_OBJ[item] = createSfcApi({
    group: GET_APP_INFO(item)?.sfc_group_id,
    app_name: item
  });
});
GET_CHENXING_LIST().forEach(item => {
  CHENXING_API_OBJ[item] = createChenxingApi({
    app_name: item
  });
});
GET_UME_LIST().forEach(item => {
  UME_API_OBJ[item] = createUmeApi({
    app_name: item
  });
});
GET_FENGHUANG_LIST().forEach(item => {
  FENGHUANG_API_OBJ[item] = createFenghuangApi({
    app_name: item
  });
});
GET_JINYI_LIST().forEach(item => {
  JINYI_API_OBJ[item] = createJinyiApi({
    app_name: item
  });
});

GET_H5_UME_LIST().forEach(item => {
  H5_UME_API_OBJ[item] = createH5UmeApi({
    app_name: item
  });
  // 这里已改为在请求拦截器做兼容处理
  // let loginInfoList = getCinemaLoginInfoList();
  // let isLogin = loginInfoList.find(
  //   itemA => itemA.app_name === item && itemA.session_id
  // );
  // const IS_DEV = process.env.NODE_ENV === "development";
  // if (isLogin && !IS_DEV) {
  //   // 这里执行一下主要是为了解决上来就请求非getCinemaList接口会报错，这里调一下是为了补充令牌（cookie里的_m_h5_tk）
  //   H5_UME_API_OBJ[item].getCinemaList();
  // }
});

const APP_API_OBJ = {
  ...SFC_API_OBJ,
  ...UME_API_OBJ,
  ...H5_UME_API_OBJ,
  ...CHENXING_API_OBJ,
  ...FENGHUANG_API_OBJ,
  ...JINYI_API_OBJ,
  wanda: createWandaApi({
    app_name: "wanda"
  }),
  lma: createLmaApi({
    app_name: "lma"
  }),
  guangmeiwenhua: createJinyiApi({
    app_name: "guangmeiwenhua"
  })
};
window.APP_API_OBJ = APP_API_OBJ;
const PLAT_API_OBJ = {
  lieren: lierenApi,
  sheng: shengApi,
  mangguo: mangguoApi,
  mayi: mayiApi,
  yangcong: yangcongApi,
  haha: hahaApi,
  yinghuasuan: yinghuasuanApi,
  shoutu: shoutuApi,
  mahua: mahuaApi,
  piaosheng: piaoshengApi
};
window.PLAT_API_OBJ = PLAT_API_OBJ;
// console.log("SFC_API_OBJ"), SFC_API_OBJ;
export { APP_API_OBJ, PLAT_API_OBJ };

// 显式限制的请求使用独立实例，避免并发订单共享默认登录、预热及刷新状态。
const loginFactories = {
  chenxing_applet: createChenxingApi, fenghuang_applet: createFenghuangApi,
  jinyi_applet: createJinyiApi, lma_applet: createLmaApi,
  wanda_applet: createWandaApi, sfc_applet: createSfcApi,
  ume_applet: createUmeApi, ume_h5: createH5UmeApi
};

const MANAGER_SLOTS = [
  "cinemaManage",
  "seatManage",
  "cardQuanManage",
  "orderManage"
];

export function createOrderCinemaApi(order, rows, options = {}) {
  const app_name = order?.app_name || order?.appName;
  const info = GET_APP_INFO(app_name);
  if (!rows) return APP_API_OBJ[app_name];
  const factory = loginFactories[info?.app_type_code];
  if (!factory) throw new Error("未找到可隔离登录的影院 API：" + app_name);
  const { staticRows = false } = options;
  // 按 login_record.id 记录本次隔离实例内合法刷新出的 sid/tid，热更新移除该账号后自动失效
  const initialIds = new Set(rows.map(r => String(r.id)));
  const refreshedById = new Map();
  const resolveRows = () =>
    (staticRows
      ? filterLoginRows(order, rows)
      : orderLogins(order, !order?.need_unsplit_login)
    ).filter(row => row && row.app_name === app_name && row.mobile && row.session_id && (!dualRun || initialIds.has(String(row.id))));
  const collectRefreshed = currentRows => {
    const refreshedSessions = new Set();
    const refreshedTids = new Set();
    for (const row of currentRows) {
      const key = String(row.id);
      const entry = refreshedById.get(key);
      if (!entry) continue;
      for (const s of entry.sessions) refreshedSessions.add(s);
      for (const t of entry.tids) refreshedTids.add(t);
    }
    return { refreshedSessions, refreshedTids };
  };
  let api;
  const login = {
    rows: () => resolveRows(),
    check: config => {
      const currentRows = resolveRows();
      const { refreshedSessions, refreshedTids } = collectRefreshed(currentRows);
      return checkLoginRequest(currentRows, config, {
        appName: app_name,
        platName: order?.plat_name,
        refreshedSessions,
        refreshedById,
        refreshedTids
      });
    },
    isAllowedTid: tid => {
      if (!tid) return false;
      const target = String(tid);
      const currentRows = resolveRows();
      if (currentRows.some(row => row?.tid && String(row.tid) === target)) {
        return true;
      }
      const { refreshedTids } = collectRefreshed(currentRows);
      return refreshedTids.has(target);
    },
    allowRefreshed: ({ mobile, session_id, tid } = {}) => {
      if (!mobile) return false;
      const currentRows = resolveRows();
      const matched = currentRows.filter(row => row.mobile === mobile);
      if (!matched.length || (dualRun && matched.length !== 1)) return false;
      for (const row of matched) {
        const key = String(row.id);
        let entry = refreshedById.get(key);
        if (!entry) {
          entry = { sessions: new Set(), tids: new Set() };
          refreshedById.set(key, entry);
        }
        if (session_id) entry.sessions.add(String(session_id));
        if (tid) entry.tids.add(String(tid));
      }
      return true;
    },
    api: () => api
  };
  api = factory({ app_name, group: info.sfc_group_id, login });
  return api;
}

export function bindOrderCinemaApi(strategy, order, rows) {
  const api = createOrderCinemaApi(order, rows);
  if (!strategy || typeof strategy !== "object") return api;
  if ("appApi" in strategy && strategy.appApi) strategy.appApi = api;
  const applyToManager = target => {
    if (target && typeof target === "object" && "appApi" in target) {
      target.appApi = api;
    }
  };
  for (const slot of MANAGER_SLOTS) {
    const current = strategy[slot];
    applyToManager(current);
    if (rows) {
      let holder = current;
      Object.defineProperty(strategy, slot, {
        configurable: true,
        enumerable: true,
        get() {
          return holder;
        },
        set(next) {
          applyToManager(next);
          holder = next;
        }
      });
    } else {
      const desc = Object.getOwnPropertyDescriptor(strategy, slot);
      if (desc && (desc.get || desc.set)) {
        Object.defineProperty(strategy, slot, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: current
        });
      }
    }
  }
  return api;
}
