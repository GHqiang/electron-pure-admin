// Opt-in at build time. Normal packages and historical clients retain their policy.
export const dualRun = typeof __DUAL_RUN__ !== "undefined" && __DUAL_RUN__;
export const platforms = Object.freeze(["mayi", "mangguo"]);
export const assignments = {
  9: ["sfc_applet", "wanda_applet"],
  10: ["ume_h5", "fenghuang_applet"]
};

export function quoteDeadline(item, pulledAt) {
  const seconds = Number(item?.quote_countdown);
  return Number.isFinite(pulledAt) && pulledAt > 0 && Number.isFinite(seconds) && seconds > 0
    ? pulledAt + seconds * 1000 : 0;
}

export function requireRun(ok, reason) {
  if (!ok) throw new Error("loginPlatformMap " + reason);
}

export function configured(store, key, device, app) {
  for (const [scope, id] of device ? [["device", device]] :
    [["app_name", app], ["global", ""]]) {
    if (id == null) continue;
    const row = store.items.find(r => r.status === 1 && r.configKey === key &&
      r.scopeType === scope && r.scopeKey === id);
    if (row) return row.configValue;
  }
  requireRun(false, "缺少显式配置 " + key);
}

export function deviceTypes(store, device, user) {
  const types = JSON.parse(configured(store, "activeAppTypes", device));
  const expected = assignments[String(user)];
  requireRun(Array.isArray(expected) && Array.isArray(types) &&
    types.length === expected.length && expected.every(t => types.includes(t)),
    "设备分工未验证");
  return types;
}

export function verifyInstances(data, device, user, version) {
  requireRun(data?.serverVersion === version && !data.conflicts?.length, "实例版本或归属冲突");
  const devices = new Set();
  for (const [account, types] of Object.entries(assignments)) {
    const group = types.map(type => {
      const matches = data.instanceList.filter(i => i.active && i.app_type === type);
      const row = matches[0];
      requireRun(matches.length === 1 && Number.isFinite(row.heartbeatAgeMs) &&
        row.heartbeatAgeMs >= 0 && row.heartbeatAgeMs < 120000 && String(row.sessionUserId) === account &&
        row.device_id && row.apply_result === "ok" &&
        Number(row.config_version) === version && row.instance_id === row.device_id + "-" + type,
        "缺少唯一已生效实例 " + type);
      return row.device_id;
    });
    requireRun(group[0] === group[1] && (account !== String(user) || group[0] === device),
      "同机实例不匹配");
    devices.add(group[0]);
  }
  requireRun(devices.size === 2, "设备重叠");
}

export function rankPhones(list, values, count, base) {
  const ranks = new Map();
  const keys = values.map(v => String(v).trim());
  for (const type of list) {
    const index = keys.indexOf(String(type.quan_value).trim());
    if (index < 0) continue;
    for (const row of type.quanStockList || []) {
      const qty = Number(row.quan_stock);
      if (!base.includes(row.phone) || !Number.isFinite(qty) || !(qty >= Number(count) && qty > 0)) continue;
      const old = ranks.get(row.phone);
      if (!old || index < old.index || (index === old.index && qty > old.qty))
        ranks.set(row.phone, { index, qty });
    }
  }
  return [...new Set(base)].filter(p => ranks.has(p)).sort((a,b) =>
    ranks.get(a).index - ranks.get(b).index || ranks.get(b).qty - ranks.get(a).qty);
}

export function compareRank(phones, a, b) {
  const pos = p => phones.includes(p) ? phones.indexOf(p) : Infinity;
  return (pos(a.mobile) - pos(b.mobile)) || 0;
}

export function needsPassword(rule, type) {
  if (!rule) return false;
  if (rule.requiresMemberPwd === true) return true;
  const offer = String(rule.offer_type ?? rule.offerType ?? "");
  const card = (offer === "2" && !rule.quan_value && !rule.quanValue) || Number(rule.quan_fee ?? rule.quanFee) > 0;
  return card && ["sfc_applet","ume_h5","fenghuang_applet"].includes(type);
}

export function eligible(rows, rule, type) {
  return needsPassword(rule,type) ? rows.filter(r => !!r.member_pwd) : rows;
}

export function redactText(value) {
  return String(value ?? "")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[已脱敏]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [已脱敏]")
    .replace(/(^|[^0-9])1[3-9]\d{9}(?=[^0-9]|$)/g, "$1[已脱敏]")
    .replace(
      /(["']?(?:token|selfToken|platToken|platSubToken|subToken|session_id|sid|larkSid|umeToken|fenghuangToken|wanda_token|lmaToken|member_pwd|pwd|password|密码|tid|refreshToken|lieren_sk|lieren_ak|mahua_key|piaosheng_key|authorization|user-token|certificate|mobile|phone)["']?\s*[:=：]\s*)(?:"([^"]*)"|'([^']*)'|([^,\s&}<;"']+))/gi,
      (_, prefix, dq, sq) => prefix + (dq !== undefined ? '"[已脱敏]"' : sq !== undefined ? "'[已脱敏]'" : "[已脱敏]")
    );
}

export function sanitizeDualLogItem(item) {
  if (!dualRun) return item;
  const des = String(item?.des ?? "");
  if (des.startsWith("dual_run.")) return item;
  const level = item?.level || "info";
  return { opera_time: item?.opera_time, level, des: "客户端业务日志 " + level };
}
