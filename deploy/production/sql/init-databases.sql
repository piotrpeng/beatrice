-- Kwork 共享 MySQL：建库、建账号、授最小权限。
--
-- 何时执行
--   首次部署：DBA 替换下方占位符后，在共享 MySQL 上执行一次。
--   新增 Node：只复制对应 Node 段，改库名、账号、来源主机、密码后再执行。
--   日常升级应用：不要重跑本文件。
--
-- 执行前必须替换
--   <CP来源主机> / <Node-01来源主机> / <Node-02来源主机>
--     填该角色访问 MySQL 的精确来源，不要用 % 或 _。
--   <CP数据库密码> / <Node-01数据库密码> / <Node-02数据库密码>
--     各至少 24 个字符。不要把真实密码写回本文件或 git。
--
-- 本文件不建表。建库完成后：
--   CP 库执行 init-schema-control.sql
--   每个 Node 库执行 init-schema-node.sql
-- 已有环境改表结构，执行同目录 ALTER，不要重跑本文件。

-- Control Plane
CREATE DATABASE IF NOT EXISTS kwork_control
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kwork_cp'@'<CP来源主机>' IDENTIFIED BY '<CP数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON kwork_control.* TO 'kwork_cp'@'<CP来源主机>';

-- Execution Node 01
CREATE DATABASE IF NOT EXISTS kwork_node_01
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kwork_node_01'@'<Node-01来源主机>' IDENTIFIED BY '<Node-01数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON kwork_node_01.* TO 'kwork_node_01'@'<Node-01来源主机>';

-- Execution Node 02。没有第二台 Node 可删本段。
-- 再加 Node 时复制本段，改库名、账号、来源主机、密码。
CREATE DATABASE IF NOT EXISTS kwork_node_02
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kwork_node_02'@'<Node-02来源主机>' IDENTIFIED BY '<Node-02数据库密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON kwork_node_02.* TO 'kwork_node_02'@'<Node-02来源主机>';

FLUSH PRIVILEGES;
