-- ============================================================================
-- DATABASE MIGRATION: MULTI-MATERI CHATBOT PERATURAN PERPAJAKAN
-- Mendukung KEP-239/PJ/2026, PMK, PER Dirjen, PP, UU, SE dengan Enable/Disable
-- Kompatibel dengan MySQL 5.7+, MySQL 8.0+, dan MariaDB 10.3+
-- Skrip tambahan untuk upgrade tertentu; bukan sumber skema lengkap.
-- Untuk instalasi baru atau migrasi lengkap, gunakan: node install.js --migrate-only
-- ============================================================================

SET NAMES utf8mb4;

-- 1. Tabel Master Materi Peraturan (chatbot_topics)
CREATE TABLE IF NOT EXISTS `chatbot_topics` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `topic_code` VARCHAR(64) NOT NULL,
  `title` VARCHAR(200) NOT NULL,
  `category` VARCHAR(32) NOT NULL DEFAULT 'PMK',
  `description` TEXT NULL,
  `trigger_keywords` TEXT NULL,
  `system_prompt_addon` TEXT NULL,
  `has_wizard` TINYINT(1) NOT NULL DEFAULT 0,
  `sort_order` INT NOT NULL DEFAULT 10,
  `is_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_topic_code` (`topic_code`),
  KEY `idx_topics_enabled_sort` (`is_enabled`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Pastikan Tabel Knowledge Base (chatbot_knowledge) Ada
CREATE TABLE IF NOT EXISTS `chatbot_knowledge` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `topic_code` VARCHAR(64) NOT NULL DEFAULT 'general',
  `category` VARCHAR(100) NOT NULL DEFAULT 'general',
  `question` TEXT NOT NULL,
  `keywords` TEXT NULL,
  `answer` MEDIUMTEXT NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_kb_topic_code` (`topic_code`),
  KEY `idx_kb_active` (`is_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Tambahkan kolom topic_code ke tabel chatbot_knowledge lama jika belum ada
DROP PROCEDURE IF EXISTS `sp_add_topic_code_column`;
DELIMITER $$
CREATE PROCEDURE `sp_add_topic_code_column`()
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'chatbot_knowledge'
      AND COLUMN_NAME = 'topic_code'
  ) THEN
    ALTER TABLE `chatbot_knowledge`
      ADD COLUMN `topic_code` VARCHAR(64) NOT NULL DEFAULT 'general' AFTER `id`;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'chatbot_knowledge'
      AND INDEX_NAME = 'idx_kb_topic_code'
  ) THEN
    ALTER TABLE `chatbot_knowledge`
      ADD INDEX `idx_kb_topic_code` (`topic_code`);
  END IF;
END$$
DELIMITER ;
CALL `sp_add_topic_code_column`();
DROP PROCEDURE IF EXISTS `sp_add_topic_code_column`;

-- 4. Pastikan Tabel Pendukung Chatbot & Admin Tersedia
CREATE TABLE IF NOT EXISTS `chatbot_settings` (
  `setting_key` VARCHAR(100) NOT NULL,
  `setting_value` MEDIUMTEXT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `chatbot_chat_logs` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `phone` VARCHAR(40) NOT NULL,
  `direction` ENUM('in','out') NOT NULL,
  `message` MEDIUMTEXT NOT NULL,
  `source` VARCHAR(64) NULL,
  `topic_code` VARCHAR(64) NULL DEFAULT 'general',
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_logs_phone` (`phone`),
  KEY `idx_logs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `chatbot_unanswered` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `phone` VARCHAR(40) NOT NULL,
  `question` TEXT NOT NULL,
  `hit_count` INT NOT NULL DEFAULT 1,
  `is_resolved` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_unanswered_resolved` (`is_resolved`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Seed Materi Bawaan (KEP-239/PMK 71, PMK Umum, PER Dirjen, PP, UU, SE)
INSERT IGNORE INTO `chatbot_topics`
  (`topic_code`, `title`, `category`, `description`, `trigger_keywords`, `system_prompt_addon`, `has_wizard`, `sort_order`, `is_enabled`)
VALUES
  (
    'psa_kep239',
    'KEP-239/PJ/2026 & PMK 71/2026 (Pengurangan Sanksi Administratif)',
    'KEP',
    'Kebijakan pengurangan sanksi administratif atas ketetapan pajak/STP berdasarkan KEP-239/PJ/2026 dan PMK 71/2026, termasuk simulasi klaster dan studi kasus.',
    'kep 239, kep239, pmk 71, pmk71, pengurangan sanksi, psa, sanksi administratif, klaster, studi kasus',
    'Prioritaskan acuan KEP-239/PJ/2026 dan PMK 71/2026 saat menjawab pertanyaan seputar pengurangan sanksi administratif, klaster kebijakan, dan syarat permohonan.',
    1,
    1,
    1
  ),
  (
    'pmk_umum',
    'Peraturan Menteri Keuangan (PMK) Perpajakan',
    'PMK',
    'Ketentuan pelaksanaan perpajakan tingkat Peraturan Menteri Keuangan (PMK), termasuk Coretax, PPh, PPN, KUP, dan tata cara administrasi perpajakan.',
    'pmk, peraturan menteri keuangan, coretax',
    'Jawab berdasarkan Peraturan Menteri Keuangan (PMK) yang relevan dan berlaku. Sebutkan nomor dan pasal PMK secara jelas bila tersedia di dokumen.',
    0,
    2,
    1
  ),
  (
    'per_dirjen',
    'Peraturan Direktur Jenderal Pajak (PER Dirjen)',
    'PER',
    'Petunjuk teknis dan tata cara pelaksanaan administrasi perpajakan tingkat Peraturan Direktur Jenderal Pajak (PER-PJ).',
    'per dirjen, per-dirjen, peraturan dirjen, per pj',
    'Jawab berdasarkan Peraturan Direktur Jenderal Pajak (PER-PJ) yang diunggah atau tersimpan di basis pengetahuan. Jelaskan langkah teknis dengan runtut.',
    0,
    3,
    1
  ),
  (
    'pp_pajak',
    'Peraturan Pemerintah (PP) Bidang Perpajakan',
    'PP',
    'Peraturan Pemerintah (PP) di bidang perpajakan seperti PP 55/2022, PP 44/2022, PP 50/2022, dan ketentuan turunan undang-undang pajak.',
    'pp, peraturan pemerintah, pp 55, pp 44, pp 50',
    'Jawab berdasarkan Peraturan Pemerintah (PP) di bidang perpajakan dengan menyebutkan nomor PP, tahun, dan pasal terkait.',
    0,
    4,
    1
  ),
  (
    'uu_kup_hpp',
    'Undang-Undang Perpajakan (UU KUP, PPh, PPN & UU HPP)',
    'UU',
    'Ketentuan pokok perpajakan berdasarkan UU KUP, UU PPh, UU PPN, dan UU Harmonisasi Peraturan Perpajakan (UU HPP).',
    'uu kup, uu hpp, uu pph, uu ppn, undang-undang pajak',
    'Jawab berdasarkan ketentuan Undang-Undang Perpajakan (UU KUP, UU PPh, UU PPN, UU HPP) secara akurat dan sistematis.',
    0,
    5,
    1
  ),
  (
    'se_dirjen',
    'Surat Edaran Direktur Jenderal Pajak (SE Dirjen)',
    'SE',
    'Penegasan dan pedoman internal/pelayanan berdasarkan Surat Edaran Direktur Jenderal Pajak (SE-PJ).',
    'se dirjen, surat edaran, se pj',
    'Jawab berdasarkan Surat Edaran Direktur Jenderal Pajak (SE-PJ) yang relevan.',
    0,
    6,
    0
  );

-- 6. Migrasi Data Knowledge Base Lama ke psa_kep239 (Kecuali Entri Umum/Sapaan)
UPDATE `chatbot_knowledge`
SET `topic_code` = 'psa_kep239'
WHERE (`topic_code` IS NULL OR `topic_code` = '' OR `topic_code` = 'general')
  AND LOWER(CONCAT(IFNULL(`category`, ''), ' ', IFNULL(`question`, ''), ' ', IFNULL(`keywords`, '')))
      REGEXP 'kep.?239|pmk.?71|sanksi|klaster|skpkb|skpkbt|stp|pasal 36|pasal 14|faktur';

-- 7. Seed Default Settings jika belum ada
INSERT IGNORE INTO `chatbot_settings` (`setting_key`, `setting_value`) VALUES
  ('chatbot_enabled', '1'),
  ('ai_enabled', '1'),
  ('bot_name', 'Asisten Virtual Layanan Informasi Perpajakan'),
  ('pdf_topic_mapping', '{}');
