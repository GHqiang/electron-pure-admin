// 平台双账号（T0-6）统一入口
export {
  getQuotePullAccounts,
  getTicketPullAccounts,
  getQuoteAccounts,
  getAllPlatformAccountIds,
  getAccountParamContext,
  normalizeAccountIds
} from "./accountConfig";
export { ensurePlatformAccounts } from "./accountService";
export {
  runWithPlatformAccount,
  capturePlatformAccount,
  bindPlatformRequestInstance,
  getPlatformRequestCredentials,
  createAccountBoundApi,
  createAccountView
} from "./requestContext";
export {
  getCurrentPlatformAccountId,
  getStoredPlatformAccount,
  resolvePlatformCredentials,
  resolveUploadAuthToken
} from "./credentialStore";
export { recordQuoteOutcome, getSuccessfulQuoteAccounts } from "./quoteLedger";
export {
  registerTicketPullAccount,
  setTicketPullAccounts,
  getTicketPullMeta,
  resolveMetaKeys
} from "./ticketMeta";
export {
  resolveTicketOwner,
  markOwnershipTicketed,
  getOwnershipClaim,
  resetOwnershipCache
} from "./ownership";
