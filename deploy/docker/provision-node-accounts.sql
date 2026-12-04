-- Install as the local MySQL administrator. Give the executor EXECUTE on
-- these two procedures and database privileges on `bn\_%`.*.
CREATE DATABASE IF NOT EXISTS kwork_node_provision;

DELIMITER //
CREATE PROCEDURE IF NOT EXISTS kwork_node_provision.ensure_node_account(
    IN job_id VARCHAR(64), IN source_host VARCHAR(253), IN db_password VARCHAR(128)
)
SQL SECURITY DEFINER
BEGIN
    DECLARE node_database VARCHAR(19);
    DECLARE account_name VARCHAR(280);
    IF job_id IS NULL OR NOT REGEXP_LIKE(job_id, '^[a-f0-9]{16}$', 'c')
        OR source_host IS NULL OR NOT REGEXP_LIKE(source_host, '^[A-Za-z0-9.%_:-]+$', 'c')
        OR db_password IS NULL OR NOT REGEXP_LIKE(db_password, '^[A-Za-z0-9_-]{32,128}$', 'c') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Invalid Kwork node account';
    END IF;

    SET node_database = CONCAT('bn_', job_id);
    SET account_name = CONCAT(QUOTE(node_database), '@', QUOTE(source_host));
    SET @kwork_node_account_sql = CONCAT('CREATE USER IF NOT EXISTS ', account_name,
        ' IDENTIFIED BY ', QUOTE(db_password), ' REQUIRE SSL');
    PREPARE kwork_node_account_stmt FROM @kwork_node_account_sql;
    EXECUTE kwork_node_account_stmt;
    DEALLOCATE PREPARE kwork_node_account_stmt;
    SET @kwork_node_account_sql = NULL;

    -- Escape the underscore in the database-level grant.
    SET @kwork_node_account_sql = CONCAT('GRANT ALL PRIVILEGES ON `bn', CHAR(92), '_',
        job_id, '`.* TO ', account_name);
    PREPARE kwork_node_account_stmt FROM @kwork_node_account_sql;
    EXECUTE kwork_node_account_stmt;
    DEALLOCATE PREPARE kwork_node_account_stmt;
    SET @kwork_node_account_sql = NULL;
END//

CREATE PROCEDURE IF NOT EXISTS kwork_node_provision.drop_node_account(
    IN job_id VARCHAR(64), IN source_host VARCHAR(253)
)
SQL SECURITY DEFINER
BEGIN
    IF job_id IS NULL OR NOT REGEXP_LIKE(job_id, '^[a-f0-9]{16}$', 'c')
        OR source_host IS NULL OR NOT REGEXP_LIKE(source_host, '^[A-Za-z0-9.%_:-]+$', 'c') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Invalid Kwork node account';
    END IF;

    SET @kwork_node_account_sql = CONCAT('DROP USER IF EXISTS ',
        QUOTE(CONCAT('bn_', job_id)), '@', QUOTE(source_host));
    PREPARE kwork_node_account_stmt FROM @kwork_node_account_sql;
    EXECUTE kwork_node_account_stmt;
    DEALLOCATE PREPARE kwork_node_account_stmt;
    SET @kwork_node_account_sql = NULL;
END//
DELIMITER ;
