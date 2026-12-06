CREATE TABLE IF NOT EXISTS marketing_campaigns (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  internal_name VARCHAR(120) NOT NULL UNIQUE,
  title VARCHAR(160) NOT NULL,
  subtitle VARCHAR(255) NULL,
  description TEXT NULL,
  campaign_type VARCHAR(50) NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'draft',
  artwork_url TEXT NULL,
  background_image_url TEXT NULL,
  floating_icon_url TEXT NULL,
  desktop_artwork_url TEXT NULL,
  mobile_artwork_url TEXT NULL,
  background_color CHAR(7) NULL,
  gradient_start CHAR(7) NULL,
  gradient_end CHAR(7) NULL,
  accent_color CHAR(7) NULL,
  button_color CHAR(7) NULL,
  animation_style VARCHAR(40) NULL,
  decorative_elements JSON NULL,
  original_price DECIMAL(12,2) NULL,
  discounted_price DECIMAL(12,2) NULL,
  discount_percent DECIMAL(5,2) NULL,
  fixed_discount DECIMAL(12,2) NULL,
  purchased_coins BIGINT UNSIGNED NULL,
  bonus_coins BIGINT UNSIGNED NULL,
  currency CHAR(3) NULL,
  featured_package_id BIGINT UNSIGNED NULL,
  max_redemptions INT UNSIGNED NULL,
  max_redemptions_per_user INT UNSIGNED NULL,
  start_at DATETIME NULL,
  end_at DATETIME NULL,
  timezone VARCHAR(80) NULL,
  countdown_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  automatic_activation BOOLEAN NOT NULL DEFAULT TRUE,
  automatic_expiration BOOLEAN NOT NULL DEFAULT TRUE,
  primary_button_text VARCHAR(80) NULL,
  secondary_button_text VARCHAR(80) NULL,
  destination VARCHAR(120) NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  archived_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (featured_package_id) REFERENCES coin_packages(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id),
  INDEX idx_marketing_campaign_status(status,start_at,end_at,priority),
  INDEX idx_marketing_campaign_type(campaign_type,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_targeting (
  campaign_id BIGINT UNSIGNED PRIMARY KEY,
  audience_type VARCHAR(50) NOT NULL DEFAULT 'all_eligible',
  countries JSON NULL,
  selected_user_ids JSON NULL,
  minimum_coin_balance BIGINT UNSIGNED NULL,
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_placements (
  campaign_id BIGINT UNSIGNED NOT NULL,
  placement VARCHAR(50) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  display_delay_seconds INT UNSIGNED NOT NULL DEFAULT 0,
  max_impressions INT UNSIGNED NULL,
  frequency_limit INT UNSIGNED NULL,
  cooldown_minutes INT UNSIGNED NULL,
  once_per_session BOOLEAN NOT NULL DEFAULT FALSE,
  once_per_day BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (campaign_id,placement),
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  INDEX idx_campaign_placement(placement,enabled)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_packages (
  campaign_id BIGINT UNSIGNED NOT NULL,
  coin_package_id BIGINT UNSIGNED NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  price_override DECIMAL(12,2) NULL,
  bonus_coins_override BIGINT UNSIGNED NULL,
  PRIMARY KEY (campaign_id,coin_package_id),
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (coin_package_id) REFERENCES coin_packages(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  campaign_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  event_type VARCHAR(40) NOT NULL,
  placement VARCHAR(50) NULL,
  viewer_key VARCHAR(160) NULL,
  metadata JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX idx_campaign_events(campaign_id,event_type,created_at),
  INDEX idx_campaign_viewer(campaign_id,viewer_key,event_type,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_checkout_attribution (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  campaign_id BIGINT UNSIGNED NULL,
  coupon_id BIGINT UNSIGNED NULL,
  payment_id BIGINT UNSIGNED NOT NULL UNIQUE,
  user_id BIGINT UNSIGNED NOT NULL,
  coin_package_id BIGINT UNSIGNED NOT NULL,
  original_amount DECIMAL(12,2) NOT NULL,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  final_amount DECIMAL(12,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (coin_package_id) REFERENCES coin_packages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS campaign_redemptions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  campaign_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  payment_id BIGINT UNSIGNED NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_campaign_user_payment(campaign_id,user_id,payment_id),
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS coupons (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(80) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(500) NULL,
  coupon_type VARCHAR(30) NOT NULL,
  discount_value DECIMAL(12,2) NOT NULL,
  currency CHAR(3) NULL,
  eligible_package_ids JSON NULL,
  minimum_purchase DECIMAL(12,2) NULL,
  maximum_discount DECIMAL(12,2) NULL,
  starts_at DATETIME NULL,
  expires_at DATETIME NULL,
  total_usage_limit INT UNSIGNED NULL,
  per_user_usage_limit INT UNSIGNED NULL,
  first_purchase_only BOOLEAN NOT NULL DEFAULT FALSE,
  audience JSON NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'draft',
  created_by BIGINT UNSIGNED NOT NULL,
  archived_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by) REFERENCES users(id),
  INDEX idx_coupon_status(status,starts_at,expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  coupon_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  payment_id BIGINT UNSIGNED NOT NULL UNIQUE,
  discount_amount DECIMAL(12,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_coupon_user_payment(coupon_id,user_id,payment_id),
  FOREIGN KEY (coupon_id) REFERENCES coupons(id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS email_templates (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  template_key VARCHAR(80) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL,
  subject_template VARCHAR(255) NOT NULL,
  body_html TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by BIGINT UNSIGNED NOT NULL,
  archived_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS scheduled_deliveries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  delivery_type VARCHAR(30) NOT NULL,
  campaign_id BIGINT UNSIGNED NULL,
  notification_campaign_id BIGINT UNSIGNED NULL,
  template_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  scheduled_at DATETIME NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  provider_reference VARCHAR(255) NULL,
  last_error VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (notification_campaign_id) REFERENCES notification_campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (template_id) REFERENCES email_templates(id) ON DELETE SET NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_scheduled_delivery(status,scheduled_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO schema_migrations(version) VALUES('018_marketing_foundation') ON DUPLICATE KEY UPDATE version=VALUES(version);
