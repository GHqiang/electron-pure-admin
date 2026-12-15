-- 报价超时治理 + 应用级执行通道 + 金逸候选座上限 配置字典初始化（2026-12-15）
-- 关联方案：doc/plans/2026-12-15-报价链路超时与应用级并发治理设计.md
-- 表：sys_dict
--
-- 注意：初始值全部为安全值（超时治理 off、应用级通道 off、候选上限 10），
--       发布后先在字典管理页把各项改成灰度值（见设计文档 `doc/plans/2026-12-15-报价链路超时与应用级并发治理设计.md` §9）；
--       如 sys_dict 已存在同名 dict_type，请通过字典管理页修改/删除旧行后再执行本脚本，避免同 dict_type 多行。

INSERT INTO sys_dict (dict_type, dict_label, dict_value, dict_desc, status) VALUES
('offerTimeoutGuardMode', '报价超时治理模式', 'off', 'off=旧行为；on=启用超时治理：预算从 orderHandle 入口起算、取价阶段截止=总deadline-提交预留、金逸报价锁座改为每候选单次尝试并受预算约束', '1'),
('offerTimeoutGuardApps', '报价超时治理启用影院白名单', '*', '逗号分隔 app_name；* 或留空=对所有 app 生效（统一开启只需把 mode 设为 on，无需列全 app_name），也可配置具体名单做灰度。当前协作式截止时间/单次尝试逻辑已在金逸系列 offerManage 接入', '1'),
('offerSubmitReserveMs', '报价提交预留预算(毫秒)', '2000', '给 submitOffer 等尾部步骤预留的时间；取价/锁座不得超过 deadline-offerSubmitReserveMs，最大为报价超时的一半，默认 2000', '1'),
('jinyiSeatCandidateLimit', '金逸报价候选座上限', '10', '金逸报价锁座取会员价的候选座上限，默认 10，范围 1~60；超时治理开启后可按灰度逐步提高到 20/30/48（同价区扩量，每候选仍受预算限制）', '1'),
('offerAppGateMode', '应用级执行通道模式', 'off', 'off=旧行为(各平台队列独立并发)；observe=不阻塞只统计同app并发峰值；on=设备内同一app同时最多N个执行（报价与出票共用通道，出票优先）', '1'),
('offerAppGateConcurrency', '应用级执行通道全局默认并发', '1', '全局默认并发上限，数字 1/2 等（默认 1，范围 1~8）；兼容旧 JSON map {"*":1}。仅在 offerAppGateMode=on 时阻塞生效', '1'),
('offerAppGateConcurrencyByApp', '应用级执行通道按app_name并发覆盖', '{}', 'JSON map，app_name -> 并发上限，例如 {"wanda":2,"jinyiguangmei":1}；优先级高于全局默认与 app_type 覆盖', '1'),
('offerAppGateConcurrencyByAppType', '应用级执行通道按app_type并发覆盖', '{}', 'JSON map，app_type_code -> 并发上限，例如 {"wanda_applet":2}；优先级高于全局默认、低于 app_name 覆盖', '1'),
('offerAppGateTicketEnabled', '出票是否参与应用级执行通道', '1', '1/on=出票参与应用级通道（与报价共用通道，出票 priority=-Infinity 最高优先）；off/0=false=出票不参与；仅 offerAppGateMode 非 off 时有效', '1')
ON DUPLICATE KEY UPDATE
  dict_label = VALUES(dict_label),
  dict_value = VALUES(dict_value),
  dict_desc = VALUES(dict_desc),
  status = VALUES(status);

-- 验证查询
-- SELECT dict_type, dict_label, dict_value, status FROM sys_dict
-- WHERE dict_type IN ('offerTimeoutGuardMode','offerTimeoutGuardApps','offerSubmitReserveMs','jinyiSeatCandidateLimit','offerAppGateMode','offerAppGateConcurrency','offerAppGateConcurrencyByApp','offerAppGateConcurrencyByAppType','offerAppGateTicketEnabled')
-- ORDER BY dict_type;
