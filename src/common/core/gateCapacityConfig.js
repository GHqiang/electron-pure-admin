// T0-7：gate 容量采集的运行配置读取
//
// 读取 observe.gateStatsEnabled（global / app_type / app_name，默认 true）。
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
    const enabled = runConfig().getBool("observe.gateStatsEnabled", {
      appName,
      appType,
      deviceId,
      fallback: true
    });
    return { enabled: enabled !== false, deviceId };
  } catch (error) {
    return { enabled: true, deviceId: "" };
  }
}
