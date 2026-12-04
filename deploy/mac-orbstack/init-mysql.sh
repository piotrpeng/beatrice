#!/usr/bin/env bash
set -euo pipefail

mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<EOSQL
CREATE DATABASE IF NOT EXISTS kwork_control
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kwork_cp'@'%' IDENTIFIED BY '${AWB_CP_DB_PASSWORD}';
ALTER USER 'kwork_cp'@'%' IDENTIFIED BY '${AWB_CP_DB_PASSWORD}';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON kwork_control.* TO 'kwork_cp'@'%';

CREATE DATABASE IF NOT EXISTS kwork_node_01
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kwork_node_01'@'%' IDENTIFIED BY '${AWB_NODE_DB_PASSWORD}';
ALTER USER 'kwork_node_01'@'%' IDENTIFIED BY '${AWB_NODE_DB_PASSWORD}';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES
  ON kwork_node_01.* TO 'kwork_node_01'@'%';

FLUSH PRIVILEGES;
EOSQL

mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" kwork_control < /sql/init-schema-control.sql
mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" kwork_node_01 < /sql/init-schema-node.sql
