import Logger from "@/common/logger";
import { getDeviceId, getInstanceAppType, getInstanceId } from "@/utils/utils";
import { runConfig } from "@/store/runConfig";
import { dualRun } from "./dualPolicy";

const fields = new Set(["login_id","candidate_count","filtered_count","bypass","mode",
  "attempt","result","reason","queries","elapsed_ms","failures","rank","login_ids","err_type"]);
export function audit(order, stage, details = {}) {
  if (!dualRun) return;
  try {
    const info = {
      deviceId: getDeviceId(), instanceId: getInstanceId(), config_version: runConfig().version,
      app_type: getInstanceAppType(), plat_name: order.plat_name, app_name: order.app_name || order.appName,
      order_number: order.order_number, platform_account: order.platform_account,
      pull_account: order.pull_account || order.pullAccount
    };
    for (const [k,v] of Object.entries(details)) {
      if (fields.has(k) && ["number","boolean","string"].includes(typeof v)) info[k] = v;
    }
    const logger = new Logger({ logType: stage.startsWith("ticket") ? 3 : 1, isPrint:false });
    logger.init(order);
    logger.log("info", "dual_run." + stage, true, info);
    logger.logUpload().catch(() => {});
  } catch { /* Never retry a business action for a telemetry error. */ }
}

export function stockProbe(order) {
  const start = Date.now();
  const ids = [];
  let reason = "";
  return {
    query(row) { ids.push(row.id); },
    fail(e) {
      const code = Number(e?.response?.status || e?.status);
      reason = [401,403,429].includes(code) ? String(code) :
        /timeout|超时/i.test(e?.message || "") ? "timeout" : "query_failed";
    },
    finish() {
      audit(order,"stock",{queries:ids.length,login_ids:ids.join(","),
        elapsed_ms:Date.now()-start, failures:Number(!!reason),reason});
    }
  };
}
