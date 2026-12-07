import { convertFullwidthToHalfwidth } from "@/utils/utils.js";

// 全局电影黑名单：命中后所有报价规则（任意状态）都不报价。
// 与报价规则内的影片筛选相互独立、优先级更高：这里屏蔽了，规则里配没配都不报。
// 存储沿用其他全局开关的做法（localStorage），key 与 ruleConfig 页面共用。
export const BLOCKED_FILM_STORAGE_KEY = "blockedFilmNames";

/**
 * 读取全局屏蔽电影清单
 * @returns {string[]} 电影名数组（原始输入，未规范化）
 */
export const getBlockedFilms = () => {
  try {
    const raw = window.localStorage.getItem(BLOCKED_FILM_STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter(Boolean).map(String) : [];
  } catch {
    return [];
  }
};

/**
 * 保存全局屏蔽电影清单
 * @param {string[]} list - 电影名数组
 */
export const setBlockedFilms = list => {
  const normalized = Array.isArray(list)
    ? [...new Set(list.map(item => String(item || "").trim()).filter(Boolean))]
    : [];
  window.localStorage.setItem(
    BLOCKED_FILM_STORAGE_KEY,
    JSON.stringify(normalized)
  );
};

/**
 * 订单影片是否命中全局黑名单
 * 口径与 offerRuleMatch 的影片筛选一致：全角转半角 + 转大写 + 去空格后完全相等
 * @param {string} filmName - 订单影片名
 * @returns {{ blocked: boolean, matched: string }} 是否屏蔽及命中的规则项
 */
export const checkFilmBlocked = filmName => {
  const list = getBlockedFilms();
  if (!list.length || !filmName) return { blocked: false, matched: "" };
  const target = convertFullwidthToHalfwidth(String(filmName));
  const matched = list.find(
    item => convertFullwidthToHalfwidth(item) === target
  );
  return { blocked: !!matched, matched: matched || "" };
};
