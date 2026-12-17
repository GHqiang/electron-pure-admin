// T0-7 / T1-7：gate 容量采集与出票持有监控的运行配置读取
//
// 读取 observe.gateStatsEnabled / gate.ticketHoldMonitor（global / app_type / app_name，默认 true）。
// 动态加载 runConfig/utils，避免 BaseTicketQueue 在部分旧单测仅 mock 部分 pinia 时
// 于模块加载期抛错；任何异常按默认开启处理，不影响报价/出票主流程。

export async function resolveGateStatsContext({ appName = "", appType = "" } = {}) {
  try {
    const [{ runConfig }, { getDeviceId }] = await Promise.all([
      import("@/store/runConfig"),
      import("@/utils/utils")
    ]);
    const deviceId =
      typeof getDeviceId === "function" ? getDeviceId() || "" : "";
    const store = runConfig();
    const ctx = {
      appName,
      appType,
      deviceId,
      fallback: true
    };
    const enabled = store.getBool("observe.gateStatsEnabled", ctx);
    const ticketHoldMonitor = store.getBool("gate.ticketHoldMonitor", ctx);
    return {
      enabled: enabled !== false,
      deviceId,
      ticketHoldMonitor: ticketHoldMonitor !== false
    };
  } catch (error) {
    return { enabled: true, deviceId: "", ticketHoldMonitor: true };
  }
}
