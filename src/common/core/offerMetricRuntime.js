// T0-9：报价埋点运行时上下文（device_id / config_version）
// 动态加载避免旧单测对 utils/pinia 的部分 mock 在模块加载期失败；异常兜底空值，不影响报价。

export async function getOfferMetricRuntimeMeta() {
  let deviceId = "";
  let configVersion = null;
  try {
    const { getDeviceId } = await import("@/utils/utils");
    if (typeof getDeviceId === "function") {
      deviceId = getDeviceId() || "";
    }
  } catch (error) {
    deviceId = "";
  }
  try {
    const { runConfig } = await import("@/store/runConfig");
    const version = Number(runConfig()?.version);
    if (Number.isFinite(version)) configVersion = version;
  } catch (error) {
    configVersion = null;
  }
  return { deviceId, configVersion };
}
