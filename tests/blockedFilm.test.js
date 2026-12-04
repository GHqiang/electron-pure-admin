// 全局电影黑名单工具的单元测试
// mock utils 的全角转半角（保持与线上同口径：映射 + 转大写 + 去空格）
jest.mock("@/utils/utils.js", () => ({
  convertFullwidthToHalfwidth: str =>
    String(str)
      .replace(/（/g, "(")
      .replace(/）/g, ")")
      .replace(/：/g, ":")
      .toUpperCase()
      .replace(/\s/g, "")
}));

const {
  getBlockedFilms,
  setBlockedFilms,
  checkFilmBlocked,
  BLOCKED_FILM_STORAGE_KEY
} = require("@/utils/blockedFilm.js");

describe("全局电影黑名单", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  test("空清单不屏蔽任何影片", () => {
    expect(getBlockedFilms()).toEqual([]);
    expect(checkFilmBlocked("流浪地球").blocked).toBe(false);
  });

  test("保存后去重去空", () => {
    setBlockedFilms(["电影A", "电影A", "  ", "电影B"]);
    expect(getBlockedFilms()).toEqual(["电影A", "电影B"]);
    expect(window.localStorage.getItem(BLOCKED_FILM_STORAGE_KEY)).toBeTruthy();
  });

  test("完全相等匹配（与规则影片筛选口径一致）", () => {
    setBlockedFilms(["哪吒之魔童闹海"]);
    expect(checkFilmBlocked("哪吒之魔童闹海").blocked).toBe(true);
    expect(checkFilmBlocked("哪吒之魔童降世").blocked).toBe(false);
    expect(checkFilmBlocked("哪吒").blocked).toBe(false);
  });

  test("全角括号、大小写、空格差异仍能命中", () => {
    setBlockedFilms(["Avatar（国语）"]);
    expect(checkFilmBlocked("avatar(国语)").blocked).toBe(true);
    expect(checkFilmBlocked("AVATAR (国语)").blocked).toBe(true);
  });

  test("命中返回匹配项，便于日志记录", () => {
    setBlockedFilms(["封神第二部"]);
    const res = checkFilmBlocked("封神第二部");
    expect(res).toEqual({ blocked: true, matched: "封神第二部" });
  });

  test("非法存储内容不崩溃", () => {
    window.localStorage.setItem(BLOCKED_FILM_STORAGE_KEY, "not-json");
    expect(getBlockedFilms()).toEqual([]);
    expect(checkFilmBlocked("任意电影").blocked).toBe(false);
  });
});
