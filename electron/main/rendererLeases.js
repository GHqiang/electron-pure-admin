// 双机窗口每 6 秒重新确认角色。主进程本身存活不足以证明渲染进程仍在工作。
export function rendererLeases() {
  const entries = new Map();
  return {
    begin(plat, now = Date.now()) {
      const lease = entries.get(plat) || {};
      lease.lastSeen = now;
      entries.set(plat, lease);
      return lease;
    },
    current: (plat, lease) => entries.get(plat) === lease,
    expired: (plat, now = Date.now()) => entries.has(plat) && now - entries.get(plat).lastSeen >= 30000,
    platforms: () => [...entries.keys()],
    release: plat => entries.delete(plat)
  };
}
