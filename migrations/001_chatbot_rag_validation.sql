-- ============================================================================
-- MIGRASI DATABASE: RAG MULTI-PERATURAN, ANTI-HALUSINASI & AUDIT SKORING KB
-- Kompatibel: MySQL 8.0.19+ / MySQL 8.4 / MariaDB 10.6+
-- Bebas Warning 1287 (VALUES() deprecated) & aman dijalankan ulang (idempoten)
-- ============================================================================

-- 1. Tambahkan pengaturan default ke chatbot_settings (tidak menimpa nilai yang sudah ada)
INSERT INTO chatbot_settings (setting_key, setting_value) VALUES
  ('rag_max_context_chars', '24000'),
  ('rag_max_chunks', '16'),
  ('rag_case_study_max_chars', '28000'),
  ('rag_case_study_max_chunks', '18'),
  ('rag_query_rewrite', '1'),
  ('rag_verify_enabled', '1'),
  ('rag_verify_all', '0'),
  ('rag_critic_cross_provider', '0'),
  ('rag_min_retrieval_score', '1.4'),
  ('rag_min_query_coverage', '0.22'),
  ('rag_kb_auto_approve_score', '85'),
  ('rag_kb_review_score', '70'),
  ('rag_kb_require_review', '0')
AS new_vals
ON DUPLICATE KEY UPDATE
  setting_value = chatbot_settings.setting_value;

-- Catatan: Jika Anda ingin mengaktifkan mode moderasi penuh (semua jawaban AI baru
-- wajib ditinjau admin dulu sebelum aktif melayani Wajib Pajak), jalankan:
-- UPDATE chatbot_settings SET setting_value = '1' WHERE setting_key = 'rag_kb_require_review';

-- 2. Tambahkan kolom audit ke tabel chatbot_knowledge secara idempoten
SET @db_name = DATABASE();

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'confidence_score') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN confidence_score DECIMAL(5,2) NULL DEFAULT NULL AFTER is_active',
  'SELECT "Kolom confidence_score sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'validation_status') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN validation_status VARCHAR(32) NOT NULL DEFAULT ''manual'' AFTER confidence_score',
  'SELECT "Kolom validation_status sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'citation_refs') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN citation_refs LONGTEXT NULL AFTER validation_status',
  'SELECT "Kolom citation_refs sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'source_files') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN source_files VARCHAR(500) NULL DEFAULT NULL AFTER citation_refs',
  'SELECT "Kolom source_files sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'is_case_study') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN is_case_study TINYINT(1) NOT NULL DEFAULT 0 AFTER source_files',
  'SELECT "Kolom is_case_study sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'verified_by') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN verified_by VARCHAR(100) NULL DEFAULT NULL AFTER is_case_study',
  'SELECT "Kolom verified_by sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND COLUMN_NAME = 'updated_at') = 0,
  'ALTER TABLE chatbot_knowledge ADD COLUMN updated_at DATETIME NULL DEFAULT NULL AFTER created_at',
  'SELECT "Kolom updated_at sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3. Index untuk mempercepat query antrean moderasi & reload knowledge base
SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'chatbot_knowledge' AND INDEX_NAME = 'idx_kb_active_validation') = 0,
  'CREATE INDEX idx_kb_active_validation ON chatbot_knowledge (is_active, validation_status)',
  'SELECT "Index idx_kb_active_validation sudah ada" AS info'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. Pastikan baris ai_learned_* lama (bila ada) tidak otomatis tercampur dengan pending_review baru
SELECT
  validation_status,
  is_active,
  COUNT(*) AS total_rows
FROM chatbot_knowledge
GROUP BY validation_status, is_active;
