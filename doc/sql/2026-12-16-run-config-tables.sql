-- 运行配置中心建表脚本（2026-12-16，T0-2）
-- 关联设计：doc/plans/2026-12-16-T0-2-运行配置中心服务端详细设计.md
-- 关联任务：doc/plans/2026-12-16-客户端单活架构改造任务清单.md（T0-2）
--
-- 说明：
-- 1. 全部为【新增表】，不修改任何现有表结构、不改任何字典值，老客户端零影响。
-- 2. 本脚本需由运维在生产库手动执行；服务端不自动建表（表不存在时接口返回明确提示）。
-- 3. 服务端接口：/runConfig/*（新增，老客户端不调用）。
-- 4. 敏感信息：本配置中心只存 user_id 等引用，不存平台 AK/SK、登录 session 等明文凭据。

-- 1) 配置项（当前发布值 + 草稿值）
CREATE TABLE IF NOT EXISTS `run_config` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `scope_type` VARCHAR(16) NOT NULL DEFAULT 'global' COMMENT '维度类型：global/device/instance/app_type/app_name',
  `scope_key` VARCHAR(96) NOT NULL DEFAULT '' COMMENT '维度取值；global 固定为空串',
  `config_key` VARCHAR(96) NOT NULL COMMENT '配置项 key（白名单见 controllers/runConfigSchema.js）',
  `config_value` TEXT NULL COMMENT '已发布值（客户端唯一消费来源；未发布为 NULL）',
  `draft_value` TEXT NULL COMMENT '草稿值（NULL=无草稿；草稿不下发）',
  `value_type` VARCHAR(16) NOT NULL DEFAULT 'string' COMMENT '取值类型：enum/bool/int/number/string/accountArray/appTypeArray/instanceId/loginPlatformMap',
  `status` TINYINT NOT NULL DEFAULT 1 COMMENT '1=启用 0=停用（含未发布草稿行） 3=已逻辑删除',
  `version` BIGINT NOT NULL DEFAULT 0 COMMENT '最近一次生效变更的全局版本号；0=从未发布',
  `updated_by` VARCHAR(64) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `remark` VARCHAR(255) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_run_config_scope_key` (`scope_type`, `scope_key`, `config_key`),
  KEY `idx_run_config_version` (`version`),
  KEY `idx_run_config_key` (`config_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='运行配置（客户端界面维护、存服务端）';

-- 2) 全局版本号（单行；行锁保证版本分配与事务提交顺序一致，客户端增量拉取不漏变更）
CREATE TABLE IF NOT EXISTS `run_config_meta` (
  `id` TINYINT NOT NULL,
  `version` BIGINT NOT NULL DEFAULT 0,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='运行配置全局版本号（固定单行 id=1）';

INSERT INTO `run_config_meta` (`id`, `version`) VALUES (1, 0)
ON DUPLICATE KEY UPDATE `version` = `version`;

-- 3) 变更审计 / 版本历史
CREATE TABLE IF NOT EXISTS `run_config_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `config_id` BIGINT NULL,
  `scope_type` VARCHAR(16) NOT NULL DEFAULT '',
  `scope_key` VARCHAR(96) NOT NULL DEFAULT '',
  `config_key` VARCHAR(96) NOT NULL DEFAULT '',
  `action` VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'draft/draft_discard/publish/rollback',
  `before_value` TEXT NULL,
  `after_value` TEXT NULL,
  `before_status` TINYINT NULL,
  `after_status` TINYINT NULL,
  `version` BIGINT NULL COMMENT '生效版本号；草稿类操作为 NULL（不影响客户端版本）',
  `operator` VARCHAR(64) NULL,
  `source` VARCHAR(16) NOT NULL DEFAULT 'ui' COMMENT 'ui/publish/rollback',
  `remark` VARCHAR(255) NULL,
  `operated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_run_config_log_config` (`config_id`, `id`),
  KEY `idx_run_config_log_key` (`scope_type`, `scope_key`, `config_key`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='运行配置变更审计与版本历史';

-- 4) 实例心跳 + 配置生效回执（同时用于归属冲突告警与配置页“各实例生效状态”）
CREATE TABLE IF NOT EXISTS `run_instance` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `device_id` VARCHAR(64) NOT NULL,
  `instance_id` VARCHAR(96) NOT NULL,
  `app_type` VARCHAR(40) NULL,
  `user_data_dir` VARCHAR(255) NULL COMMENT '仅记录，服务端不做校验',
  `config_version` BIGINT NULL COMMENT '实例已生效的配置版本',
  `apply_result` VARCHAR(16) NULL COMMENT 'ok/rejected/failed/skipped',
  `apply_message` VARCHAR(255) NULL,
  `applied_at` DATETIME(3) NULL,
  `last_seen_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_run_instance` (`device_id`, `instance_id`),
  KEY `idx_run_instance_app_type` (`app_type`, `last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='客户端实例心跳与运行配置生效回执';

-- 5) 指令（一键清缓存；广播到所有实例/两台机器）
CREATE TABLE IF NOT EXISTS `run_command` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `command_type` VARCHAR(32) NOT NULL DEFAULT 'clear_member_price_cache',
  `scope_type` VARCHAR(16) NOT NULL DEFAULT 'app_name',
  `scope_key` VARCHAR(64) NOT NULL DEFAULT '',
  `payload` JSON NULL,
  `status` TINYINT NOT NULL DEFAULT 0 COMMENT '0=待执行 1=全部活跃实例已回执 2=已撤销',
  `created_by` VARCHAR(64) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expire_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '过期后不再下发',
  `remark` VARCHAR(255) NULL,
  PRIMARY KEY (`id`),
  KEY `idx_run_command_status` (`status`, `expire_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='运行指令（服务端下发、客户端执行并回执）';

-- 6) 指令回执
CREATE TABLE IF NOT EXISTS `run_command_ack` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `command_id` BIGINT NOT NULL,
  `device_id` VARCHAR(64) NOT NULL,
  `instance_id` VARCHAR(96) NOT NULL,
  `app_type` VARCHAR(40) NULL,
  `result` VARCHAR(16) NULL COMMENT 'ok/failed/skipped',
  `cleared_count` INT NULL COMMENT '清除的缓存 key 数量',
  `message` VARCHAR(255) NULL,
  `acked_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_run_command_ack` (`command_id`, `device_id`, `instance_id`),
  KEY `idx_run_command_ack_cmd` (`command_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='运行指令执行回执';

-- 验证查询（执行后自检）
-- SHOW TABLES LIKE 'run\_%';
-- SELECT * FROM run_config_meta;
-- SELECT id, scope_type, scope_key, config_key, config_value, draft_value, status, version FROM run_config;
-- SELECT * FROM run_config_log ORDER BY id DESC LIMIT 20;
-- SELECT * FROM run_instance ORDER BY last_seen_at DESC;
-- SELECT * FROM run_command ORDER BY id DESC LIMIT 20;
