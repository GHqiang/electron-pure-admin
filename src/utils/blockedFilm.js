import { nameSpecialHandle, getNameSpecialMatch } from "@/utils/utils.js";

// 全局电影黑名单：命中后所有报价规则（任意状态）都不报价。
// 与报价规则内的影片筛选相互独立、优先级更高：这里屏蔽了，规则里配没配都不报。
// 存储沿用其他全局开关的做法（localStorage，仅本机生效，不跨客户端同步）。
export const BLOCKED_FILM_STORAGE_KEY = "blockedFilmNames";

// 版本/制式后缀：允许「片名」与「片名 + 纯版本后缀」视为同一部影片
// （如「XX」vs「XX（国语）」「XX IMAX」「XX 3D」）；数字续集（流浪地球2/3）不算后缀。
const VERSION_SUFFIX_PATTERN =
  /^(国语|粤语|英语|日语|韩语|普通话|原版|中文|中字|字幕|配音|译制|点映|重映|修复|加长|双语|3d|2d|imax|4dx|dolby|杜比|cinity|巨幕|中国巨幕|激光|数字|版)+$/i;

// 名称规范化：与 getMovieInfoFromFilmName 内部一致（只保留英文/数字/中文并转小写）
const normalizeFilmName = name => {
  try {
    return nameSpecialHandle(String(name ?? "")) || "";
  } catch {
    return "";
  }
};

/**
 * 是否为同一部影片
 * 匹配口径与工具类 getMovieInfoFromFilmName 的前 4 步一致：
 *  1) 规范化后完全相等（覆盖全角/半角、大小写、空格、标点、括号差异）
 *  2) name_match 表（type=1 影片）的别名映射相等
 *  3) 一方是另一方 + 纯版本/制式后缀（如「XX」vs「XX（国语）」「XX IMAX」）
 * 刻意不走它的第 5 步相似度匹配：那一步只看公共字符数（>=4），会把
 * 「哪吒之魔童闹海」和「哪吒之魔童降世」、「流浪地球2」和「流浪地球3」判成同一部，
 * 用在"整片屏蔽"上会误伤其它影片。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
const isSameFilmName = (a, b) => {
  const x = normalizeFilmName(a);
  const y = normalizeFilmName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const mappedX = normalizeFilmName(getNameSpecialMatch(a, 1) || "");
  const mappedY = normalizeFilmName(getNameSpecialMatch(b, 1) || "");
  if (mappedX && mappedX === y) return true;
  if (mappedY && mappedY === x) return true;
  if (mappedX && mappedY && mappedX === mappedY) return true;

  const [shortName, longName] = x.length <= y.length ? [x, y] : [y, x];
  if (shortName.length < 2 || !longName.startsWith(shortName)) return false;
  return VERSION_SUFFIX_PATTERN.test(longName.slice(shortName.length));
};

// 拉单/报价链路是按订单调用的，这里用 localStorage 原始串做缓存，避免每单都 JSON.parse
let cachedRawValue = null;
let cachedFilmList = [];

/**
 * 读取全局屏蔽电影清单
 * @returns {string[]} 电影名数组（原始输入，未规范化）
 */
export const getBlockedFilms = () => {
  try {
    const raw = window.localStorage.getItem(BLOCKED_FILM_STORAGE_KEY);
    if (!raw) {
      cachedRawValue = "";
      cachedFilmList = [];
      return cachedFilmList;
    }
    if (raw === cachedRawValue) return cachedFilmList;
    const list = JSON.parse(raw);
    cachedRawValue = raw;
    cachedFilmList = Array.isArray(list)
      ? list
          .filter(Boolean)
          .map(String)
          .filter(item => normalizeFilmName(item))
      : [];
    return cachedFilmList;
  } catch {
    return [];
  }
};

/**
 * 保存全局屏蔽电影清单（按规范化名称去重，保留首次录入的原始写法）
 * @param {string[]} list - 电影名数组
 */
export const setBlockedFilms = list => {
  const normalized = [];
  const seen = new Set();
  if (Array.isArray(list)) {
    for (const item of list) {
      const name = String(item || "").trim();
      if (!name) continue;
      const key = normalizeFilmName(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      normalized.push(name);
    }
  }
  window.localStorage.setItem(
    BLOCKED_FILM_STORAGE_KEY,
    JSON.stringify(normalized)
  );
};

/**
 * 订单影片是否命中全局黑名单
 * @param {string} filmName - 订单影片名
 * @returns {{ blocked: boolean, matched: string }} 是否屏蔽及命中的规则项
 */
export const checkFilmBlocked = filmName => {
  const list = getBlockedFilms();
  if (!list.length || !filmName) return { blocked: false, matched: "" };
  const target = String(filmName);
  const matched = list.find(item => isSameFilmName(item, target));
  return { blocked: !!matched, matched: matched || "" };
};
