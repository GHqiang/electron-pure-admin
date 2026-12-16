-- 平台双账号（T0-6）：报价/出票记录新增平台账号字段
-- 关联设计：doc/plans/2026-12-16-T0-6-平台双账号详细设计.md
--
-- 语义：platform_account 记录本次报价/出票使用的平台账号（users.id 的字符串形式，如 "9" / "10"）；
--       历史数据保持 NULL，不影响老客户端读写（老客户端 INSERT 不传该列）。
-- 硬约束：只增列、列可空且默认 NULL，不删改已有列、不加 NOT NULL、不建额外索引。
-- 执行时机：统一最后执行（本轮只写入脚本，不执行）。执行前用下方 SHOW COLUMNS 确认列不存在。
--
-- 回滚（如需）：
-- ALTER TABLE offer_record DROP COLUMN platform_account;
-- ALTER TABLE offer_record_fail DROP COLUMN platform_account;
-- ALTER TABLE ticket_record DROP COLUMN platform_account;

-- 0. 执行前核对（应无返回行）
SELECT TABLE_NAME, COLUMN_NAME
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('offer_record', 'offer_record_fail', 'ticket_record')
  AND COLUMN_NAME = 'platform_account';

-- 1. 报价成功记录
ALTER TABLE offer_record
  ADD COLUMN platform_account VARCHAR(64) NULL DEFAULT NULL
  COMMENT '平台账号（users.id 字符串，如 9/10；历史数据 NULL）';

-- 2. 报价失败记录
ALTER TABLE offer_record_fail
  ADD COLUMN platform_account VARCHAR(64) NULL DEFAULT NULL
  COMMENT '平台账号（users.id 字符串，如 9/10；历史数据 NULL）';

-- 3. 出票记录
ALTER TABLE ticket_record
  ADD COLUMN platform_account VARCHAR(64) NULL DEFAULT NULL
  COMMENT '平台账号（users.id 字符串，如 9/10；历史数据 NULL）';

-- 4. 执行后核对（应返回 3 行，IS_NULLABLE=YES, COLUMN_DEFAULT=NULL, COLUMN_TYPE=varchar(64)）
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('offer_record', 'offer_record_fail', 'ticket_record')
  AND COLUMN_NAME = 'platform_account'
ORDER BY TABLE_NAME;
