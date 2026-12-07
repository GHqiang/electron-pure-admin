// 全局电影黑名单工具的单元测试
// mock utils 的影片名匹配口径（与线上 nameSpecialHandle 一致：只保留英文/数字/中文并转小写）
jest.mock("@/utils/utils.js", () => ({
  nameSpecialHandle: str =>
    String(str ?? "")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, "")
      .toLowerCase(),
  getNameSpecialMatch: jest.fn(() => undefined)
}));

import { getNameSpecialMatch } from "@/utils/utils.js";
import {
  getBlockedFilms,
  setBlockedFilms,
  checkFilmBlocked,
  BLOCKED_FILM_STORAGE_KEY
} from "@/utils/blockedFilm.js";

describe("全局电影黑名单", () => {
  beforeEach(() => {
    window.localStorage.clear();
    getNameSpecialMatch.mockReset();
    getNameSpecialMatch.mockReturnValue(undefined);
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

  test("按规范化名称去重（全角/大小写/标点差异视为同一部）", () => {
    setBlockedFilms(["Avatar（国语）", "avatar(国语)"]);
    expect(getBlockedFilms()).toEqual(["Avatar（国语）"]);
  });

  test("规范化相等匹配：全角括号、大小写、空格差异仍能命中", () => {
    setBlockedFilms(["Avatar（国语）"]);
    expect(checkFilmBlocked("avatar(国语)").blocked).toBe(true);
    expect(checkFilmBlocked("AVATAR (国语)").blocked).toBe(true);
    expect(checkFilmBlocked("Avatar（英语）").blocked).toBe(false);
  });

  test("版本/制式后缀：片名 + 纯版本后缀视为同一部", () => {
    setBlockedFilms(["封神第二部"]);
    expect(checkFilmBlocked("封神第二部（国语）").blocked).toBe(true);
    expect(checkFilmBlocked("封神第二部 IMAX").blocked).toBe(true);
    expect(checkFilmBlocked("封神第二部3D").blocked).toBe(true);
    expect(checkFilmBlocked("封神第一部").blocked).toBe(false);
  });

  test("数字续集不互相命中（不用相似度匹配，避免误伤）", () => {
    setBlockedFilms(["流浪地球2"]);
    expect(checkFilmBlocked("流浪地球2").blocked).toBe(true);
    expect(checkFilmBlocked("流浪地球3").blocked).toBe(false);
    expect(checkFilmBlocked("流浪地球").blocked).toBe(false);

    window.localStorage.clear();
    setBlockedFilms(["流浪地球"]);
    expect(checkFilmBlocked("流浪地球2").blocked).toBe(false);
  });

  test("短名不匹配长名（哪吒 ≠ 哪吒之魔童闹海）", () => {
    setBlockedFilms(["哪吒之魔童闹海"]);
    expect(checkFilmBlocked("哪吒").blocked).toBe(false);
    expect(checkFilmBlocked("哪吒之魔童降世").blocked).toBe(false);
  });

  test("名称映射（name_match type=1）命中：别名视为同一部", () => {
    setBlockedFilms(["哪吒之魔童闹海"]);
    getNameSpecialMatch.mockImplementation((name, type) => {
      if (type === 1 && name === "哪吒2") return "哪吒之魔童闹海";
      return undefined;
    });
    const res = checkFilmBlocked("哪吒2");
    expect(res).toEqual({ blocked: true, matched: "哪吒之魔童闹海" });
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
