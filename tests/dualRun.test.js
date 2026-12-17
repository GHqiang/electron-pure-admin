const seed = require("../doc/runbooks/2026-12-17-user9-user10-配置种子.json");
const schema = require("../auto-ticket-service/controllers/runConfigSchema");
const mockStore = {version:4,serverVersion:4,lastApplyResult:"ok", conflicts:[],
  getString(k){return this.items.find(i=>i.configKey===k)?.configValue || "";},
  getJson(k){return JSON.parse(this.getString(k)||"null");},
  resolveRaw(k){return this.getString(k);}
};
const mockUser = {user_id:9,rule:"2",phone:"own"};
const mockLog = [];
const mockApi = {queryLoginList:jest.fn(), queryRunConfigInstances:jest.fn()};
jest.mock("@/api/sv-api",()=>({__esModule:true,default:mockApi}));
jest.mock("@/store/runConfig",()=>({runConfig:()=>mockStore}));
jest.mock("@/store/platTokens",()=>({platTokens:()=>({userInfo:mockUser})}));
jest.mock("@/common/constant",()=>({GET_APP_INFO:app=>({app_type_code:app==="A"?"sfc_applet":"ume_h5"})}));
jest.mock("@/common/logger",()=>class {
  init() {}
  infoSave() {}
  errorSave() {}
  log(...args){mockLog.push(args);}
  async logUpload(){}
});
jest.mock("@/utils/utils",()=>({
  getCurrentTime:()=>"now", formatErrInfo:()=>"failure", getDeviceId:()=>"A",getInstanceId:()=>"A-sfc_applet",getInstanceAppType:()=>"sfc_applet",
  getCinemaFlagDetail:row=>({app_name:row.cinema_code}),
  getCinemaLoginInfoList:(split,rows=[])=>rows.filter(r=>!split||!r.link_user_id||r.link_user_id==9)
}));
jest.mock("@/common/core/pullOwner/pullOwnerState",()=>({
  getPullOwnerState:()=>({mode:"on",role:"owner"}),
  ensurePullOwnerRole:jest.fn(async()=>({mode:"on",role:"owner",port:1}))
}));
jest.mock("@/common/core/platformAccounts/index",()=>({}));
jest.mock("@/common/core/platformAccounts/accountService",()=>({
  ensurePlatformAccounts:async()=>[9,10].map(platformAccount=>({platformAccount,token:"x",subToken:"x",userUUID:"x"}))
}));
jest.mock("@/utils/http/lieren-request",()=>({post:jest.fn()}));
global.__DUAL_RUN__ = true;
const policy=require("@/common/core/dualPolicy");
const runtime=require("@/common/core/dualRun");
const {routeOrders}=require("@/common/core/pullOwner/adapterWrapper");
const {orderLogins,checkLoginAccess,checkLoginRequest}=require("@/common/core/loginMapping");
const {sortLoginByQuanPhones,sortLoginByCardPhones}=require("@/common/autoTicket/buyTicket/common/loginHelper");
const {audit,stockProbe}=require("@/common/core/dualAudit");
const order={app_name:"A",plat_name:"mayi",order_number:"ord",platform_account:"10"};
const rows=[9,10,11,12].map((id,i)=>({id,rule:2,app_name:i===3?"B":"A",mobile:"m"+id,
  link_user_id:id,session_id:"secret"+id,member_pwd:i?"password":"",is_xiaohao:i===2?1:0}));
const instances=Object.entries(policy.assignments).flatMap(([user,types])=>types.map(app_type=>{
  const device_id=user==="9"?"A":"B";
  return {device_id,app_type,heartbeatAgeMs:0,sessionUserId:Number(user),active:true,instance_id:device_id+"-"+app_type,config_version:4,apply_result:"ok"};
}));
beforeEach(async()=>{
  mockStore.lastPullAt=Date.now();
  mockStore.items=seed.map(r=>({...r,status:1,scopeKey:r.scopeKey.replace("REPLACE_DEVICE_",""),configValue:r.value}));
  mockApi.queryLoginList.mockResolvedValue({data:{loginList:rows,totalNum:4}});
  mockApi.queryRunConfigInstances.mockResolvedValue({data:{serverVersion:4,instanceList:instances}});
  window.ipcRenderer={invoke:async()=>({ok:true,instanceId:"A-sfc_applet",owned:["mayi","mangguo"]})};
  await runtime.preflight();
  mockLog.length=0;
});
test("28 schema values and negative controls",()=>{
  expect(seed).toHaveLength(28);
  expect(seed.filter(r=>r.configKey.startsWith("platform.") && r.scopeType!=="device")).toHaveLength(0);
  expect(seed.filter(r=>!schema.validateConfig(r).ok)).toEqual([]);
  expect(schema.validateConfig({...seed[0],value:"[]"}).ok).toBe(false);
  expect(schema.validateConfig({...seed[6],scopeType:"device",scopeKey:"A"}).ok).toBe(false);
});
test("cross-user full pool, ticket password, no extra accounts or logging secrets",()=>{
  expect(orderLogins(order).map(r=>r.id)).toEqual([9,10]);
  expect(checkLoginAccess(order,{offer_type:"1"})).toHaveLength(2);
  expect(checkLoginAccess(order,{offer_type:"2"}).map(r=>r.id)).toEqual([10]);
  expect(order.platform_account).toBe("10");
  expect(()=>checkLoginAccess({...order,app_name:"B"})).toThrow();
  expect(JSON.stringify(mockLog)).not.toMatch(/secret|password":"|m10/);
});
test.each(['{"mayi":"*"}','{"*":["login_9","login_10"]}','{"*":"*","mangguo":[10]}'])("mixed mappings cannot expand %s",raw=>{
  mockStore.items[6].configValue=raw;
  expect(orderLogins({...order,need_unsplit_login:true},false).map(r=>r.id)).toEqual([9]);
  expect(()=>checkLoginAccess(order,{offer_type:"2"})).toThrow(/密码/);
});
test.each(["{}","bad",'{"*":[]}','{"*":[10]}','{"*":[9,"oops"]}','{"mangguo":[9]}'])("denied %s",raw=>{
  mockStore.items[6].configValue=raw;
  expect(()=>orderLogins(order)).toThrow();
});
test("request and missing id fail closed",()=>{
  const allowed=orderLogins(order);
  expect(()=>checkLoginRequest(allowed,{headers:{token:"secret11"}})).toThrow();
  expect(()=>checkLoginRequest(allowed,{url:"/x?session_id=secret9&session_id=secret11"})).toThrow();
  expect(()=>checkLoginRequest(allowed,{originalData:{session_id:"secret10"}})).not.toThrow();
  runtime.activeRows().push({...rows[0],id:null});
  expect(()=>orderLogins(order)).toThrow();
});
test("raw routes use real identifiers and discard other device",()=>{
  const a=routeOrders([{tradeno:"1",cinemaStdCode:"A"},{tradeno:"2",cinemaStdCode:"B"}],"mayi");
  expect(a.routed.map(i=>i.orderNo)).toEqual(["1"]);
  expect(a.discarded).toHaveLength(1);
  expect(routeOrders([{order_number:"3",relation_to_cinema:{cinema_code:"A"}}],"mangguo").routed[0].orderNo).toBe("3");
});
test("preflight requires separate devices, version, complete snapshots and on",async()=>{
  mockStore.items[18].configValue="[]";
  await expect(runtime.preflight()).rejects.toThrow();
  mockStore.items[18].configValue=seed[18].value;
  mockApi.queryLoginList.mockResolvedValueOnce({data:{loginList:rows,totalNum:5}});
  await expect(runtime.preflight()).rejects.toThrow();
  expect(()=>orderLogins(order)).toThrow();
  expect(()=>policy.verifyInstances({serverVersion:4,instanceList:[...instances,instances[0]]},"A",9,4)).toThrow();
});
test("ticket ranking respects threshold, type, stock, ties and original fallback",()=>{
  const phones=["a","b","c","d","e"];
  const list=phones.map(mobile=>({mobile}));
  const stock=(quan_value,pairs)=>({quan_value,quanStockList:pairs.map(([phone,quan_stock])=>({phone,quan_stock}))});
  const ranks=policy.rankPhones([stock("y",[["a",50]]),stock("x",[["a",1],["c",2],["b",2],["d",3]])],["x","y"],2,phones);
  expect(sortLoginByQuanPhones(list,ranks).map(r=>r.mobile)).toEqual(["d","b","c","a","e"]);
  expect(sortLoginByCardPhones(list,["c"])[0].mobile).toBe("c");
});
test("hunter writes rejected at API, read remains available",async()=>{
  const api=require("@/api/lieren-api").default;
  const http=require("@/utils/http/lieren-request");
  for(const name of ["ruleAdd","ruleState","ruleDel"]) await expect(api[name]({})).rejects.toThrow();
  expect(http.post).not.toHaveBeenCalled();
  api.ruleList({});
  expect(http.post).toHaveBeenCalledTimes(1);
});
test("audit is searchable per account, without raw request or credentials",()=>{
  for(const platform_account of [9,10])audit({...order,platform_account},"quote_result",rows[1]);
  const p=stockProbe(order);p.query(rows[0]);p.fail({status:429});p.finish();
  expect(mockLog.map(x=>x[3].platform_account)).toEqual([9,10,"10"]);
  expect(mockLog[2][3]).toMatchObject({queries:1,reason:"429",config_version:4});
  expect(JSON.stringify(mockLog)).not.toMatch(/password|secret|mobile/);
});

jest.mock("@/common/index",()=>({}));
jest.mock("@/common/factories/PlatformFactory",()=>({}));
jest.mock("@/common/core/appGateEntry",()=>({}));
jest.mock("@/store/dictTable",()=>({dictTable:()=>({})}));
jest.mock("@/common/core/memberPriceMetrics",()=>({}));
jest.mock("@/common/core/offerMetricRuntime",()=>({}));
jest.mock("@/common/ruleStoreRefresh",()=>jest.fn());
const mockHunter=jest.fn();
jest.mock("@/mixins/useLierenOfferRuleSyncFun",()=>()=>({lierenOfferRuleSyncPlat:mockHunter}));
test("base price session and both cache keys follow policy",()=>{
  const Base=require("@/common/core/BaseOfferPrice").default;
  const price=Object.create(Base.prototype);
  const service=require("@/common/core/memberPriceService");
  const before=price.getMemberPriceSessionId(order);
  expect(before).toBe("secret9");
  runtime.activeRows().reverse();
  const after=price.getMemberPriceSessionId(order);
  expect(after).toBe("secret10");
  for(const key of [service.buildMemberPriceContextKey,service.buildMemberPriceCacheKey])
    expect(key({order,sessionId:before})).not.toEqual(key({order,sessionId:after}));
});
test("actual switch revalidates next id and never changes the platform winner",async()=>{
  const Base=require("@/common/core/BaseBuyTicket").default;
  const ticket=Object.assign(Object.create(Base.prototype),{order,offerRule:{offer_type:"1"},
    currentParamsList:orderLogins(order),currentParamsInx:0,logger:{errorSave:jest.fn()},
    oneClickBuyTicket:jest.fn(), orderManage:{transferOrder:jest.fn()}});
  await ticket.fallbackWithChangePhoneOrTransfer({});
  expect(ticket.currentParamsInx).toBe(1);
  expect(ticket.oneClickBuyTicket).toHaveBeenCalledTimes(1);
  await ticket.fallbackWithChangePhoneOrTransfer({});
  ticket.currentParamsInx=0;
  mockStore.items[6].configValue='{"mayi":[9]}';
  await ticket.fallbackWithChangePhoneOrTransfer({});
  expect(ticket.orderManage.transferOrder).toHaveBeenCalledTimes(2);
  expect(ticket.order.platform_account).toBe("10");
});
test("coupon write does not sync hunter, fee requires password on the qualifying phone",async()=>{
  const stock=require("@/common/autoTicket/commonQuanStock");
  mockApi.batchUpdateQuanType=jest.fn(async()=>({data:{}}));
  mockApi.getLoginDailyTicketUsedCount=jest.fn(async()=>({data:{list:[]}}));
  const logger={logUpload:jest.fn(),infoSave:jest.fn(),errorSave:jest.fn()};
  await stock.batchUpdateQuanStockWithSync({list:[{id:1,quan_value:"x",quanStockList:"[]"}],app_name:"A",logger});
  expect(mockApi.batchUpdateQuanType).toHaveBeenCalledTimes(1);
  expect(mockHunter).not.toHaveBeenCalled();
  const args={fixedAmountRuleList:[{quanValue:"x",quanFee:2},{quanValue:"x",quanFee:0}],
    useMobileList:["m9","m10"],order:{...order,ticket_num:2},logger,
    appQuanTypeList:[{quan_value:"x",quan_stock:3,quanStockListByPhone:[{phone:"m9",quan_stock:3}]}]};
  expect(await stock.filterFixedRulesByDailyTicketCount(args)).toEqual([args.fixedAmountRuleList[1]]);
});
test("no owner or wrong mode blocks preflight",async()=>{
  const state=require("@/common/core/pullOwner/pullOwnerState");
  state.ensurePullOwnerRole.mockResolvedValueOnce({role:"none",mode:"on"});
  await expect(runtime.preflight()).rejects.toThrow();
  mockStore.items[19].configValue="off";
  await expect(runtime.preflight()).rejects.toThrow();
});
test("rejects cross-login credential combinations",()=>{
  const both=orderLogins(order).map(r=>({...r,tid:"t"+r.id}));
  expect(()=>checkLoginRequest(both,{data:{session_id:"secret10",tid:"t9"}})).toThrow();
});

test("ticketMeta winner remains unchanged after ranking, conflict is denied",async()=>{
  const {setTicketPullAccounts}=require("@/common/core/platformAccounts/ticketMeta");
  const {resolveTicketOwner}=require("@/common/core/platformAccounts/ownership");
  const o={...order,order_number:"winner",platform_account:""};
  setTicketPullAccounts({plat:"mayi",rawOrderNo:"winner",accountIds:["10"]});
  expect((await resolveTicketOwner(o)).ownerAccount).toBe("10");
  sortLoginByQuanPhones(orderLogins(o),["m9"]);
  expect(String(o.platform_account)).toBe("10");
  setTicketPullAccounts({plat:"mayi",rawOrderNo:"winner",accountIds:["9","10"]});
  expect((await resolveTicketOwner(o)).ambiguous).toBe(true);
});
test("old build keeps the original wildcard behavior",()=>{
  global.__DUAL_RUN__=false;
  try {
    jest.isolateModules(()=>{
      const old=require("@/common/core/loginMapping");
      expect(old.checkLoginAccess(order)).toBeNull();
      expect(old.orderLogins(order)).toEqual([]);
    });
  } finally {global.__DUAL_RUN__=true;}
});

describe("dedicated validation controls",()=>{
  const created=[];
  const make=(name,flag="isRunning")=>{
    const q={name,start:jest.fn(()=>{q[flag]=true;}),stop:jest.fn(()=>{q[flag]=false;})};
    created.push(q);
    return q;
  };
  const offer=jest.fn(p=>make("offer:"+p));
  const fetcher=jest.fn(p=>make("fetch:"+p));
  jest.doMock("@/common/factories/QueueFactory.js",()=>({
    offerQueueFactory:{getOfferQueue:offer},fetchOrderQueueFactory:{getFetchOrderQueue:fetcher}
  }));
  jest.doMock("@/common/autoTicket/comTicketHandle",()=>({getTicketQueue:a=>make("ticket:"+a,"isStart")}));
  mockApi.updateUser=jest.fn();
  const get=jest.spyOn(Storage.prototype,"getItem");
  const set=jest.spyOn(Storage.prototype,"setItem");
  const {validation,startValidation,pauseValidation}=require("@/common/core/validationQueues");
  const restore=require("@/common/queueRestore");
  const expected=["ticket:A","offer:mayi","fetch:mayi","offer:mangguo","fetch:mangguo"];
  beforeEach(()=>{
    created.length=0;
    localStorage.setItem("__queueSnapshot","stale");
  });
  afterEach(()=>{
    pauseValidation();
    expect(mockApi.updateUser).not.toHaveBeenCalled();
    for(const spy of [get,set]) expect(spy.mock.calls.some(([key])=>key==="platQueueRule")).toBe(false);
  });
  afterAll(()=>{get.mockRestore();set.mockRestore();});
  test("technical check only reports aggregate counts, no startup",async()=>{
    await startValidation(true);
    expect(validation.report).toContain("可用 2 条");
    expect(validation.report).toContain("跨用户 1");
    expect(validation.report).not.toMatch(/secret|password/);
    expect(created).toHaveLength(0);
    expect(()=>runtime.activeRows()).toThrow();
  });
  test("current series only, fixed pulls, no duplicate start, pause clears snapshot, resume rechecks",async()=>{
    mockApi.queryLoginList.mockClear();
    await Promise.all([startValidation(),startValidation()]);
    expect(validation.status).toBe("运行中");
    expect(created.map(q=>q.name)).toEqual(expected);
    localStorage.setItem("__queueSnapshot","stale");
    pauseValidation();
    expect(validation.status).toBe("已暂停");
    expect(localStorage.getItem("__queueSnapshot")).toBeNull();
    expect(created.every(q=>q.stop.mock.calls.length===1)).toBe(true);
    await startValidation();
    expect(created.map(q=>q.name)).toEqual([...expected,...expected]);
    expect(mockApi.queryLoginList.mock.calls).toEqual([[{rule:"2"}],[{rule:"2"}]]);
  });
  test("legacy start, snapshot and crash restore inert",async()=>{
    localStorage.removeItem("__queueSnapshot");
    restore.saveQueueSnapshot(["lieren"],["B"]);
    expect(localStorage.getItem("__queueSnapshot")).toBeNull();
    restore.startQueues({platNames:["mayi","lieren"],appNames:["B"]});
    expect((await restore.autoRestoreQueues()).restored).toBe(false);
    expect(created).toHaveLength(0);
  });
  test.each(["version","owner","type","mapping","partial"])("preflight blocks %s",async(reason)=>{
    if(reason==="version") mockApi.queryRunConfigInstances.mockResolvedValueOnce({data:{serverVersion:3}});
    if(reason==="owner") require("@/common/core/pullOwner/pullOwnerState").ensurePullOwnerRole.mockResolvedValueOnce({mode:"off"});
    if(reason==="type") mockStore.items.find(i=>i.configKey==="activeAppTypes"&&i.scopeKey==="A").configValue="[]";
    if(reason==="mapping") mockStore.items.find(i=>i.configKey==="loginPlatformMap").configValue='{"mayi":"*"}';
    if(reason==="partial") mockApi.queryLoginList.mockResolvedValueOnce({data:{loginList:rows,totalNum:9}});
    await startValidation();
    expect(validation.status).toBe("异常");
    expect(created).toHaveLength(0);
  });
  test("pause during preflight cancels late completion",async()=>{
    const pending=startValidation();
    pauseValidation();
    await pending;
    expect(created).toHaveLength(0);
    expect(validation.status).toBe("已暂停");
  });
  test("partial start failure stops every attempted queue",async()=>{
    fetcher.mockImplementationOnce(()=>{const q=make("failure"); q.start=()=>Promise.reject(Error("secret"));return q;});
    await startValidation();
    expect(validation.status).toBe("异常");
    expect(created.every(q=>q.stop.mock.calls.length===1)).toBe(true);
    expect(validation.report).toBe("");
  });
  test("stale config stops a running window",async()=>{
    jest.useFakeTimers();
    try {
      await startValidation();
      mockStore.lastPullAt=0;
      jest.advanceTimersByTime(2000);
      expect(validation.status).toBe("异常");
      expect(created.every(q=>q.stop.mock.calls.length===1)).toBe(true);
    } finally { jest.useRealTimers(); }
  });
});

test.each([{heartbeatAgeMs:120001},{heartbeatAgeMs:null},{sessionUserId:10},{sessionUserId:null}])("拒绝过期或身份不一致的心跳 %j",patch=>{
 const instanceList=instances.map((r,i)=>i?r:{...r,...patch});
 expect(()=>policy.verifyInstances({serverVersion:4,instanceList},"A",9,4)).toThrow();
});
