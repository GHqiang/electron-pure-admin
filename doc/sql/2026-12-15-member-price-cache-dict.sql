-- 全系列会员价取价服务与分层缓存字典初始化（2026-12-15 v4）
-- 关联设计：doc/plans/2026-12-15-全系列会员价取价服务与分层缓存设计.md
-- 表：sys_dict
-- 注意：初始值全部安全关闭（mode=off）；仅新增键，不修改旧客户端会读取的既有 dict_type。
-- 前端通过 svApi.queryDictList 读取：首次/无缓存最多等 3s（超时回退 off）；有缓存后 60s 内直接使用，过期后立即返回旧配置并后台单飞刷新（stale-while-revalidate），
-- 因此字典改动通常约 60~120s 生效，灰度切换/回滚请留足观察窗口；
-- 灰度顺序：off -> observe -> shadow（每个放量单元至少 1 天且仅看 shadow diff=0） -> on。
-- 生效判定：mode 非 off 且 app_type 命中 memberPriceCacheAppTypes（留空或 *=全部）且 app_name 命中 memberPriceCacheApps（留空或 *=该 app_type 下全部）。
-- memberPriceRule=2 规则在代码中直接绕过缓存（不读不写），与本字典无关。

INSERT INTO sys_dict (dict_type, dict_label, dict_value, dict_desc, status) VALUES
('memberPriceCacheMode', '全系列会员价缓存模式', 'off', 'off=旧行为；observe=只埋点不读写缓存不改路径；shadow=实时取价+写缓存+影子比对；on=命中走缓存；非法回退 off', '1'),
('memberPriceCacheAppTypes', '会员价缓存启用app_type白名单', '*', '逗号分隔 app_type_code；留空或 *=所有已接入系列；可按 app_type 灰度（如 jinyi_applet,chenxing_applet）；统一开启无需列全 app_name', '1'),
('memberPriceCacheApps', '会员价缓存启用app_name白名单', '*', '逗号分隔 app_name；留空或 *=该 app_type 下全部 app_name；用于在 app_type 白名单内再按应用精细放量/回退', '1'),
('memberPriceCacheTtlMsByAppType', '会员价缓存L1 TTL(ms)按app_type', '{"*":90000}', 'JSON map，app_type_code -> 毫秒；默认 {"*":90000}，限制 [1000,600000]；按读取时当前 TTL 判断过期，缩短立即生效', '1'),
('memberPriceCacheContextTtlMsByAppType', '会员价缓存L0上下文TTL(ms)按app_type', '{"*":90000}', 'JSON map，movieInfo 上下文缓存 TTL；默认 {"*":90000}，限制 [1000,600000]；场次可能变化，保守短 TTL', '1'),
('memberPriceCacheMaxSize', '会员价缓存最大条数', '2000', 'L0/L1 各自 LRU 上限，默认 2000，范围 1~20000', '1'),
('memberPriceCacheContextVersion', '会员价缓存上下文契约版本', '1', '上下文/策略字段契约版本；修改后旧缓存 key 变化自然失效', '1');

-- 验证：
-- SELECT dict_type, dict_value FROM sys_dict WHERE dict_type LIKE 'memberPriceCache%';
