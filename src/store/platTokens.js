import { dualRun } from "@/common/core/dualPolicy";
import { defineStore } from "pinia";

const PLATFORM_ACCOUNTS_KEY = "platAccountTokens";
let platformAccounts = {};
try {
  platformAccounts =
    dualRun ? {} : JSON.parse(window.localStorage.getItem(PLATFORM_ACCOUNTS_KEY) || "{}") || {};
} catch {
  platformAccounts = {};
}

let user = window.localStorage.getItem("userInfo");
if (user) {
  user = JSON.parse(user);
}
export const platTokens = defineStore("platTokens", {
  state: () => ({
    lierenToken: "",
    mangguoToken: "",
    mayiToken: "",
    yangcongToken: "",
    hahaToken: "",
    shengToken: "",
    yinghuasuanToken: "", // 密钥
    yinghuasuanRealToken: "", // 真实token
    shangzhanToken: "",
    shoutuToken: "", // 守兔平台token
    mahuaToken: "", // 麻花平台token
    piaoShengToken: "", // 票圣平台token
    // eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJzb20uempscm1vdmllLmNuIiwiYXVkIjoic29tLnpqbHJtb3ZpZS5jbiIsImlhdCI6MTcxNTM0NDk2MywibmJmIjoxNzE1MzQ0OTYzLCJleHAiOjE3MTc3NjQxNjMsImRhdGEiOnsiaWQiOjcxNDYzMiwidXNlcm5hbWUiOjcxNDYzMiwic3RhdHVzIjoxLCJvcGVuaWQiOiJvUXpFZjQ3a1ZLQ3F6bzRPSXl1ZHBZVllwX2g0In19.mwidYdjsGHIEnDxWlihB2LVdCtt0o1v_rrdbvSbSe50
    selfToken: "", // 平台自身token
    // T0-6：按平台→账号缓存凭据包（只给带账号上下文的请求使用，旧单账号字段保持原样）
    platformAccounts,
    userInfo:
      user ||
      {
        // rule: "1", 1-管理员 2-内部用户 3-外部用户
        // "user_id":1,
        // "name":"张三",
        // "phone":"15237761435",
        // "member_pwd":"123123"
      } // 用户信息
  }),
  getters: {
    // sfc上影token
    isAdmin(state) {
      return state.userInfo.name === "暖光";
    },
    loginMobile(state) {
      return state.userInfo.mobile;
    }
  },
  actions: {
    // 设置猎人票务平台token
    setLierenPlatToken(data) {
      console.warn("设置猎人平台token", data);
      window.localStorage.setItem("lierenToken", data);
      this.lierenToken = data;
    },
    // 设置芒果票务平台token
    setMangguoPlatToken(data) {
      console.warn("设置芒果平台token", data);
      window.localStorage.setItem("mangguoToken", data);
      this.mangguoToken = data;
    },
    // 设置蚂蚁票务平台token
    setMayiPlatToken(data) {
      console.warn("设置蚂蚁平台token", data);
      window.localStorage.setItem("mayiToken", data);
      this.mayiToken = data;
    },
    // 设置洋葱票务平台token
    setYangcongPlatToken(data) {
      console.warn("设置洋葱平台token", data);
      window.localStorage.setItem("yangcongToken", data);
      this.yangcongToken = data;
    },
    // 设置哈哈票务平台token
    setHahaPlatToken(data) {
      console.warn("设置哈哈平台token", data);
      window.localStorage.setItem("hahaToken", data);
      this.hahaToken = data;
    },
    // 设置省平台token
    setShengPlatToken(data) {
      console.warn("设置省平台token", data);
      window.localStorage.setItem("shengToken", data);
      this.shengToken = data;
    },
    // 设置守兔平台token
    setShoutuPlatToken(data) {
      console.warn("设置守兔平台token", data);
      window.localStorage.setItem("shoutuToken", data);
      this.shoutuToken = data;
    },
    // 设置麻花平台token
    setMahuaPlatToken(data) {
      console.warn("设置麻花平台token", data);
      window.localStorage.setItem("mahuaToken", data);
      this.mahuaToken = data;
    },
    // 设置票圣平台token
    setPiaoShengPlatToken(data) {
      console.warn("设置票圣平台token", data);
      window.localStorage.setItem("piaoShengToken", data);
      this.piaoShengToken = data;
    },
    // 设置影划算平台token
    setYinghuasuanPlatToken(data) {
      console.warn("设置影划算平台token", data);
      window.localStorage.setItem("yinghuasuanToken", data);
      this.yinghuasuanToken = data;
    },
    // 设置影划算平台token
    setYinghuasuanPlatRealToken(data) {
      console.warn("设置影划算平台真实token", data);
      this.yinghuasuanRealToken = data;
    },
    // 设置商展平台token
    setShangzhanPlatToken(data) {
      console.warn("设置商展平台token", data);
      window.localStorage.setItem("shangzhanToken", data);
      this.shangzhanToken = data;
    },
    // 设置自身平台token
    setSelfPlatToken(data) {
      if (!dualRun) console.warn("设置自身平台token", data);
      this.selfToken = data.token;
      // 测试使用
      if (!dualRun && data.user.user_id == 1) {
        data.user.user_id = 9;
        data.user.phone = "13073792313";
        // data.user.user_id = 10;
        // data.user.phone = "13937705167";
      }
      this.userInfo = data.user;

      window.localStorage.setItem("selfToken", data.token);
      window.localStorage.setItem("userInfo", JSON.stringify(data.user));
    },
    // 删除自身平台token
    removeSelfPlatToken() {
      window.localStorage.removeItem("selfToken");
      this.selfToken = "";
    },
    setMemberPwd(data) {
      if (!dualRun) console.log("设置会员卡密码", data);
      this.userInfo.member_pwd = data;
    },
    // T0-6：合并写入某平台的账号凭据包并持久化（不触碰旧单账号字段）
    setPlatformAccounts(plat, accounts = []) {
      if (!plat) return;
      const nextPlat = { ...(this.platformAccounts[plat] || {}) };
      accounts.forEach(account => {
        const id = String(account?.platformAccount || account?.userId || "");
        if (!id) return;
        nextPlat[id] = { ...(nextPlat[id] || {}), ...account, platformAccount: id };
      });
      this.platformAccounts = { ...this.platformAccounts, [plat]: nextPlat };
      this.persistPlatformAccounts();
    },
    // T0-6：更新单个账号（token 续期等），返回更新后的引用
    updatePlatformAccount(plat, accountId, patch = {}) {
      const id = String(accountId || "");
      if (!plat || !id) return null;
      const current = this.platformAccounts?.[plat]?.[id] || {
        platformAccount: id,
        userId: id
      };
      const next = { ...current, ...patch, platformAccount: id };
      this.platformAccounts = {
        ...this.platformAccounts,
        [plat]: { ...(this.platformAccounts?.[plat] || {}), [id]: next }
      };
      this.persistPlatformAccounts();
      return next;
    },
    persistPlatformAccounts() {
      if (dualRun) return;
      try {
        window.localStorage.setItem(
          PLATFORM_ACCOUNTS_KEY,
          JSON.stringify(this.platformAccounts || {})
        );
      } catch (error) {
        console.warn("[平台账号] 持久化账号凭据缓存失败", error);
      }
    },
    removePlatformAccounts() {
      this.platformAccounts = {};
      try {
        window.localStorage.removeItem(PLATFORM_ACCOUNTS_KEY);
      } catch {
        /* 清理失败不影响主流程 */
      }
    }
  }
});
