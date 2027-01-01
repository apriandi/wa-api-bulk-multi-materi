CREATE TABLE IF NOT EXISTS ai_provider_usage_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  provider_id VARCHAR(100) NOT NULL,
  credential_tag CHAR(64) NOT NULL,
  provider_name VARCHAR(150) NOT NULL,
  provider_type VARCHAR(40) NOT NULL,
  model VARCHAR(150) NOT NULL,
  purpose VARCHAR(32) NOT NULL DEFAULT 'chat',
  status ENUM('success', 'error') NOT NULL,
  http_status SMALLINT UNSIGNED NULL,
  input_tokens BIGINT UNSIGNED NULL,
  output_tokens BIGINT UNSIGNED NULL,
  duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ai_usage_created (created_at),
  KEY idx_ai_usage_provider_created (provider_id, created_at),
  KEY idx_ai_usage_credential_created (credential_tag, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
