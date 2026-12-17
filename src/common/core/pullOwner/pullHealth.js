// 每种拉单方法单独计数。双账号只要有一个失败，适配器就会拒绝本轮结果。
let checks = new Map();

export function resetPullHealth(platforms = []) {
  checks = new Map();
  for (const plat of platforms) {
    for (const method of ["fetchOrderList", "fetchTicketOrderList"]) {
      checks.set(plat + "." + method, { lastOk: Date.now(), failures: 0 });
    }
  }
}

export function assertPullHealth() {
  for (const [key, check] of checks) {
    if (check.failures >= 3 || Date.now() - check.lastOk >= 120000) {
      throw new Error(key + " 拉单连续失败或超时");
    }
  }
}

export async function observePull(plat, method, fetch) {
  const key = plat + "." + method;
  const check = checks.get(key);
  const guard = () => {
    if (!check || check !== checks.get(key)) throw new Error("本轮拉单已停止");
  };
  guard();
  try {
    const rows = await fetch(guard);
    guard();
    check.lastOk = Date.now();
    check.failures = 0;
    return rows;
  } catch (error) {
    check.failures++;
    throw error;
  }
}
