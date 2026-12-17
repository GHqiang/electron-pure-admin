-- 新客户端 opt-in 多会话建表脚本（2026-12-17，阻断 1 修复）
-- 与 auto-ticket-service/doc/sql/2026-12-17-user-session-table.sql 保持完全一致
--
-- 说明：
-- 1. 全部为【只增新表】，不修改现有 users 表及 users.token 列，不修改 sys_dict，老客户端零影响。
-- 2. 数据库仅存储 token 的 SHA-256 哈希（token_hash），绝不存储明文 JWT。
-- 3. 本脚本需由有权限的运维/DBA 在生产库手动执行；服务端不自动建表（表不存在时新登录接口 fail-closed 返回明确提示）。
-- 4. 配套接口：POST /users/sessionLogin、POST /users/sessionLogout（老客户端不调用）。

CREATE TABLE IF NOT EXISTS `user_session` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `jti` VARCHAR(64) NOT NULL COMMENT '会话唯一标识（UUID）',
  `token_hash` CHAR(64) NOT NULL COMMENT 'JWT SHA-256 十六进制摘要（不存明文 token）',
  `user_id` BIGINT NOT NULL COMMENT '关联 users.id',
  `device_id` VARCHAR(64) NOT NULL DEFAULT '' COMMENT '客户端设备标识',
  `instance_id` VARCHAR(96) NOT NULL DEFAULT '' COMMENT '客户端实例标识（deviceId-appType）',
  `app_type` VARCHAR(40) NOT NULL DEFAULT '' COMMENT '影院系列标识',
  `client_mode` VARCHAR(32) NOT NULL DEFAULT 'dual_run' COMMENT '客户端模式标记：dual_run/multi_session',
  `status` TINYINT NOT NULL DEFAULT 1 COMMENT '1=有效 0=已吊销/已过期',
  `issued_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '签发时间',
  `expires_at` DATETIME(3) NOT NULL COMMENT '过期时间（与 JWT 120h 保持一致）',
  `last_seen_at` DATETIME(3) NULL COMMENT '最近活跃时间（节流更新）',
  `revoked_at` DATETIME(3) NULL COMMENT '吊销时间',
  `revoke_reason` VARCHAR(32) NULL COMMENT 'logout/relogin/limit/expired/manual',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_session_jti` (`jti`),
  KEY `idx_user_session_user_status` (`user_id`, `status`, `expires_at`),
  KEY `idx_user_session_instance` (`user_id`, `device_id`, `instance_id`, `status`),
  KEY `idx_user_session_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='新客户端多会话表（只增不改 users.token，老客户端保持单会话兼容）';

-- 执行后自检（只读）：
-- SHOW CREATE TABLE `user_session`;
-- SELECT COUNT(*) AS total_sessions FROM `user_session`;

-- 回滚脚本（仅在确认所有新客户端已停机且需撤销本表时由 DBA 手动执行；不影响 users 表与老客户端）：
-- DROP TABLE IF EXISTS `user_session`;
