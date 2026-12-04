-- Control Plane 表结构升级：0.3.0 → 1.0.0。schema 版本 2 → 3。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。不要对 Node 库执行。
--   Node 库另有 alter-node-0.3.0-to-1.0.0.sql，两份不能互换。
--
-- 何时执行
--   已有 0.3.0 环境升级到 1.0.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   nodes.maintenance：建表时就有，但从来没有写入方，读出来第一件事就是丢掉。删列。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   CP 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'nodes' AND COLUMN_NAME = 'maintenance') > 0,
    'ALTER TABLE nodes DROP COLUMN maintenance',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 3, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 3，且 nodes 里没有 maintenance 列。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- SHOW COLUMNS FROM nodes LIKE 'maintenance';
