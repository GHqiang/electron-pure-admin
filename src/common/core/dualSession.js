import { dualRun } from "@/common/core/dualPolicy";
import { getDeviceId, getInstanceAppType, getInstanceId } from "@/utils/utils";
import { removeToken } from "@/utils/auth";
import { platTokens } from "@/store/platTokens";

const ALLOWED_DUAL_RUN_USERS = ["9", "10"];

/**
 * 构造双设备专用客户端多会话登录载荷（POST body，不把密码放 URL 查询串）
 */
export function buildSessionLoginPayload({ name, pwd }) {
  return {
    name: String(name || "").trim(),
    pwd: String(pwd || ""),
    clientMode: "dual_run",
    deviceId: getDeviceId(),
    instanceId: getInstanceId(),
    appType: getInstanceAppType()
  };
}

/**
 * 双设备专用客户端多会话登录：
 * - 调用 POST /svpi/users/sessionLogin（不覆盖服务端 users.token，不影响老客户端）
 * - 非 user 9 / user 10 立即吊销刚签发的临时会话，不写入本地凭据
 */
export async function loginWithDualSession({ name, pwd, api } = {}) {
  const svApi = api || (await import("@/api/sv-api")).default;
  const payload = buildSessionLoginPayload({ name, pwd });
  const loginRes = await svApi.sessionLogin(payload);
  const userId = loginRes?.data?.user?.user_id;
  if (!ALLOWED_DUAL_RUN_USERS.includes(String(userId))) {
    const tempToken = loginRes?.data?.token;
    if (tempToken && typeof svApi.sessionLogout === "function") {
      try {
        await svApi.sessionLogout(
          {},
          {
            headers: { Authorization: `Bearer ${tempToken}` },
            skipAuthExpired: true
          }
        );
      } catch {
        /* 尽力吊销临时会话，不影响拒登提示 */
      }
    }
    return { allowed: false, loginRes };
  }
  return { allowed: true, loginRes };
}

/**
 * 清理当前窗口会话与本地状态（严格只影响当前窗口，不触碰同账号其他窗口与老客户端）
 * - revokeServer=true（主动退出）：调用 POST /svpi/users/sessionLogout 仅吊销当前 jti
 * - revokeServer=false（收到 401）：不调用服务端退出，仅停本窗口队列、释放本窗口 owner 锁并清本窗口本地凭据
 */
export async function cleanupCurrentWindowSession({
  revokeServer = false,
  api,
  pauseQueues,
  stopRunConfig
} = {}) {
  const tokens = platTokens();
  const currentToken =
    tokens.selfToken || window.localStorage.getItem("selfToken") || "";

  if (dualRun) {
    try {
      const pause =
        pauseQueues ||
        (await import("@/common/core/validationQueues")).pauseValidation;
      if (typeof pause === "function") pause();
    } catch {
      /* 清理流程不因队列模块异常中断 */
    }
    try {
      const stopCfg =
        stopRunConfig ||
        (() => import("@/store/runConfig").then(m => m.runConfig().stop()));
      await stopCfg();
    } catch {
      /* 清理流程不因配置模块异常中断 */
    }
  }

  if (revokeServer && currentToken) {
    try {
      const svApi = api || (await import("@/api/sv-api")).default;
      if (typeof svApi.sessionLogout === "function") {
        await svApi.sessionLogout(
          {},
          {
            headers: { Authorization: `Bearer ${currentToken}` },
            skipAuthExpired: true
          }
        );
      }
    } catch {
      /* 尽力吊销当前窗口会话，网络失败不阻塞本地清理 */
    }
  }

  try {
    tokens.removeSelfPlatToken();
    if (typeof tokens.removePlatformAccounts === "function") {
      tokens.removePlatformAccounts();
    }
  } catch {
    /* ignore */
  }
  try {
    window.localStorage.removeItem("selfToken");
    window.localStorage.removeItem("userInfo");
    window.localStorage.removeItem("user-info");
    removeToken();
  } catch {
    /* ignore */
  }
}
