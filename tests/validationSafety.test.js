global.__DUAL_RUN__ = true;
const mockApi={ getPlatformAccounts:jest.fn() };
jest.mock("@/api/sv-api",()=>({__esModule:true, default:mockApi}));
const {setActivePinia,createPinia}=require("pinia");
const {platTokens}=require("@/store/platTokens");
const {ensurePlatformAccounts}=require("@/common/core/platformAccounts/accountService");
const {resolvePlatformCredentials}=require("@/common/core/platformAccounts/credentialStore");
beforeEach(()=>{
  setActivePinia(createPinia());
  localStorage.clear();
});
test("dedicated login does not impersonate user 9",()=>{
  platTokens().setSelfPlatToken({user:{user_id:1}});
  expect(platTokens().userInfo.user_id).toBe(1);
});
test("preflight requires new config-center bundles; stale and legacy credentials cannot pass",async()=>{
  const store=platTokens();
  store.userInfo={user_id:9};
  store.mangguoToken="legacy";
  expect(resolvePlatformCredentials("mangguo",9)).toBeNull();
  const load=()=>ensurePlatformAccounts("mangguo",["9","10"],true,true);
  const accounts=[10,9].map(userId=>({userId,tokens:{mangguo:{platToken:"test"+userId}}}));
  mockApi.getPlatformAccounts.mockResolvedValueOnce({data:{accounts}});
  expect((await load()).map(a=>a.platformAccount)).toEqual(["9","10"]);
  expect(resolvePlatformCredentials("mangguo",9).token).toBe("test9");
  expect(localStorage.getItem("platAccountTokens")).toBeNull();
  mockApi.getPlatformAccounts.mockResolvedValueOnce({data:{accounts:accounts.slice(1)}});
  expect(await load()).toEqual([]);
  mockApi.getPlatformAccounts.mockRejectedValueOnce(new Error("offline"));
  expect(await load()).toEqual([]);
});
test("dedicated page has no legacy controls or user credential form",()=>{
  const fs=require("fs");
  const panel=fs.readFileSync("src/components/ValidationPanel.vue","utf8");
  const route=fs.readFileSync("src/views/queueManage/index.vue","utf8");
  expect(route).toMatch(/__DUAL_RUN__\s*\? .*ValidationPanel/);
  expect(panel).not.toMatch(/updateUser|platQueueRule|plat_offer_queue|一键|singleStart|el-input|token|session/i);
  for(const label of ["开始验证","暂停验证","继续验证","请暂停并联系技术"]) expect(panel).toContain(label);
});

jest.mock("@/common/core/dualRun",()=>({assertReady:jest.fn()}));
jest.mock("@/common/core/loginMapping",()=>({}));
jest.mock("@/common/logger",()=>class{logUpload(){return Promise.resolve();}});
jest.mock("@/store/dictTable",()=>({dictTable:()=>({})}));
jest.mock("@/common/core/fetchAlarmMonitor",()=>({startFetchAlarmMonitor:jest.fn(),stopFetchAlarmMonitor:jest.fn(),countFetchFailLogs:()=>0}));
jest.mock("@/common/core/pullOwner/index",()=>({flushPullDispatchAck:jest.fn(),registerPullOwnerPlatform:jest.fn(),wrapAdapterListMethods:jest.fn()}));
jest.mock("@/common/core/platformAccounts/ownership",()=>({}));
jest.mock("@/utils/utils",()=>({mockDelay:()=>new Promise(r=>setTimeout(r,5000))}));
test("a paused fetcher never wakes its previous polling loop on resume",async()=>{
  jest.useFakeTimers();
  try {
    const Fetcher=require("@/common/core/BaseOrderFetcher").default;
    const q=new Fetcher({},"mayi");
    q.fetchOrders=jest.fn(async()=>{});
    const old=q.start();
    q.stop();
    const next=q.start();
    await jest.advanceTimersByTimeAsync(5000);
    expect(q.fetchOrders).toHaveBeenCalledTimes(1);
    q.stop();
    await jest.advanceTimersByTimeAsync(5000);
    await Promise.all([old,next]);
    expect(q.fetchOrders).toHaveBeenCalledTimes(1);
  } finally {jest.useRealTimers();}
});
