ALTER TABLE coin_packages ADD COLUMN IF NOT EXISTS description VARCHAR(500) NULL;
ALTER TABLE coin_packages ADD COLUMN IF NOT EXISTS archived_at DATETIME NULL;
SET @idx_exists := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='coin_packages' AND index_name='idx_coin_packages_filters');
SET @idx_sql := IF(@idx_exists=0,'CREATE INDEX idx_coin_packages_filters ON coin_packages(active,popular,currency,display_order)','SELECT 1');
PREPARE idx_stmt FROM @idx_sql;
EXECUTE idx_stmt;
DEALLOCATE PREPARE idx_stmt;
INSERT INTO schema_migrations(version) VALUES ('005_coin_package_management') ON DUPLICATE KEY UPDATE version=VALUES(version);
