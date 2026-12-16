-- T0-9 埋点补齐：offer_metric_quote / offer_metric_price_verify 增量可空列
-- 关联设计：doc/plans/2026-12-16-T0-9-埋点补齐详细设计.md
-- 关联旧表 DDL：doc/sql/2026-12-15-offer-metric-tables.sql（3 张表已存在于生产）
--
-- 约束：只新增可空列（NULL DEFAULT NULL），不改已有列类型/默认值/索引、不删列。
-- 执行时机：统一最后执行（本轮只写脚本，不执行）。服务端 offerMetric.js 已实现缺列自动剔除重试，
--   即使客户端先上报，DDL 未执行也不会导致旧列埋点整批丢失。
-- 回滚（如需）：
-- ALTER TABLE offer_metric_quote DROP COLUMN failure_stage, DROP COLUMN key_hash, DROP COLUMN offer_type,
--   DROP COLUMN offer_rule_id, DROP COLUMN ticket_num, DROP COLUMN price_policy, DROP COLUMN device_id,
--   DROP COLUMN config_version, DROP COLUMN gate_hold_ms, DROP COLUMN l0_shadow_same,
--   DROP COLUMN l0_shadow_diff, DROP COLUMN cache_miss_reason;
-- ALTER TABLE offer_metric_price_verify DROP COLUMN verify_method;

-- 0. 执行前核对（应无返回行）
SELECT TABLE_NAME, COLUMN_NAME
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('offer_metric_quote', 'offer_metric_price_verify')
  AND COLUMN_NAME IN (
    'failure_stage', 'key_hash', 'offer_type', 'offer_rule_id', 'ticket_num', 'price_policy',
    'device_id', 'config_version', 'gate_hold_ms', 'l0_shadow_same', 'l0_shadow_diff',
    'cache_miss_reason', 'verify_method'
  );

-- 1. 报价执行埋点表：12 个新列
ALTER TABLE offer_metric_quote
  ADD COLUMN failure_stage VARCHAR(32) NULL DEFAULT NULL COMMENT '失败阶段：rule_match/platform_quote/cost_price/price_calc/exception 等',
  ADD COLUMN key_hash VARCHAR(64) NULL DEFAULT NULL COMMENT '缓存 key 的 md5（不存原始 session/card/key）',
  ADD COLUMN offer_type VARCHAR(16) NULL DEFAULT NULL COMMENT '报价类型快照（与 offer_record.offer_type 口径一致）',
  ADD COLUMN offer_rule_id BIGINT NULL DEFAULT NULL COMMENT '命中的 rule_record.id',
  ADD COLUMN ticket_num INT NULL DEFAULT NULL COMMENT '订单票数',
  ADD COLUMN price_policy VARCHAR(64) NULL DEFAULT NULL COMMENT '会员价策略（memberPriceRule）',
  ADD COLUMN device_id VARCHAR(64) NULL DEFAULT NULL COMMENT '设备标识（T0-4 deviceId）',
  ADD COLUMN config_version BIGINT NULL DEFAULT NULL COMMENT '客户端本地已应用的运行配置版本（runConfig.version）',
  ADD COLUMN gate_hold_ms INT NULL DEFAULT NULL COMMENT '报价计算结束时已持有 gate 的耗时 ms（不含后续提交）',
  ADD COLUMN l0_shadow_same TINYINT NULL DEFAULT NULL COMMENT 'L0 上下文 shadow 比对一致次数（无比较为 NULL）',
  ADD COLUMN l0_shadow_diff TINYINT NULL DEFAULT NULL COMMENT 'L0 上下文 shadow 比不一致次数（无比较为 NULL）',
  ADD COLUMN cache_miss_reason VARCHAR(64) NULL DEFAULT NULL COMMENT '缓存未命中/绕过原因：l1_missing/l1_expired/single_flight/mode_off/mode_observe/app_disabled/bypass_strategy2 等';

-- 2. 价格核对事件表：记录核对取价口径
ALTER TABLE offer_metric_price_verify
  ADD COLUMN verify_method VARCHAR(32) NULL DEFAULT NULL COMMENT '核对取价口径：total_fallback（总价/票数）或 seat_detail（座位实付明细）等';

-- 3. 执行后核对（应返回 13 行，IS_NULLABLE=YES, COLUMN_DEFAULT=NULL）
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND (
    (TABLE_NAME = 'offer_metric_quote' AND COLUMN_NAME IN (
      'failure_stage', 'key_hash', 'offer_type', 'offer_rule_id', 'ticket_num', 'price_policy',
      'device_id', 'config_version', 'gate_hold_ms', 'l0_shadow_same', 'l0_shadow_diff',
      'cache_miss_reason'
    ))
    OR (TABLE_NAME = 'offer_metric_price_verify' AND COLUMN_NAME = 'verify_method')
  )
ORDER BY TABLE_NAME, COLUMN_NAME;
