CREATE DATABASE IF NOT EXISTS kwork_control CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS kwork_node_a CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS kwork_node_b CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS awb_smoke CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

GRANT ALL PRIVILEGES ON kwork_control.* TO 'awb'@'%';
GRANT ALL PRIVILEGES ON kwork_node_a.* TO 'awb'@'%';
GRANT ALL PRIVILEGES ON kwork_node_b.* TO 'awb'@'%';
GRANT ALL PRIVILEGES ON awb_smoke.* TO 'awb'@'%';
FLUSH PRIVILEGES;
