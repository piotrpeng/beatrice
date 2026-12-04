-- Control Plane 表结构升级：1.3.0 → 1.4.0。schema 版本 12 → 13。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--
-- 何时执行
--   已有 1.3.0 环境（schema v12）升级到 1.4.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   账号跨节点迁移改成「按清单比对、只传差异」的多轮同步，大头在用户照常使用时预拷贝，
--   冻结后只补增量；管理端显示每一轮的进度并能取消。operator_migrations 随之：
--     新增 bytes_total / bytes_done   当前这一轮要传 / 已传的字节数，每轮从 0 开始
--     新增 files_total                账号的普通文件总数
--     新增 cancel_requested           管理员已请求取消（冻结前生效）
--     删除 payload_bytes / sha256     整包归档时代的归档大小与摘要，不再产生
--   老作业行新列留空，取消标记为 0；删掉的两列是历史迁移的归档信息，不影响任何功能。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   CP 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。
--   执行前请备份；本脚本没有反向脚本。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'control-plane';   -- 应返回 13
--   SHOW COLUMNS FROM operator_migrations;                               -- 有 bytes_total 等四列，无 sha256

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'bytes_total') = 0,
    'ALTER TABLE operator_migrations ADD COLUMN bytes_total BIGINT NULL COMMENT ''当前这一轮同步要传的字节数（含帧头）'' AFTER error_text',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'bytes_done') = 0,
    'ALTER TABLE operator_migrations ADD COLUMN bytes_done BIGINT NULL COMMENT ''当前这一轮已传字节数'' AFTER bytes_total',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'files_total') = 0,
    'ALTER TABLE operator_migrations ADD COLUMN files_total BIGINT NULL COMMENT ''账号的普通文件总数'' AFTER bytes_done',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'cancel_requested') = 0,
    'ALTER TABLE operator_migrations ADD COLUMN cancel_requested TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''管理员已请求取消；冻结前生效'' AFTER files_total',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'payload_bytes') > 0,
    'ALTER TABLE operator_migrations DROP COLUMN payload_bytes',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations' AND COLUMN_NAME = 'sha256') > 0,
    'ALTER TABLE operator_migrations DROP COLUMN sha256',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 13, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
