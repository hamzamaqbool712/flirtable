ALTER TABLE coin_packages ADD COLUMN IF NOT EXISTS original_price DECIMAL(12,2) NULL, ADD COLUMN IF NOT EXISTS artwork_url TEXT NULL;
ALTER TABLE gifts ADD COLUMN IF NOT EXISTS category VARCHAR(80) NULL, ADD COLUMN IF NOT EXISTS animation_asset_url TEXT NULL;
ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(160) NULL UNIQUE;
INSERT INTO schema_migrations(version) VALUES('016_financial_admin_completion') ON DUPLICATE KEY UPDATE version=VALUES(version);
