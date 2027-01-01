'use strict';

const bcrypt = require('bcryptjs');
const defaultDb = require('./db');

const REQUIRED_TABLES = [
  'users',
  'admin_users',
  'admin_audit_logs',
  'app_bug_findings',
  'sessions',
  'wa_templates',
  'wa_contacts',
  'wa_contact_groups',
  'wa_bulk_config',
  'wa_bulk_jobs',
  'wa_bulk_queue',
  'wa_chat_sessions',
  'wa_chat_messages',
  'wa_outbox_logs',
  'wa_greetings',
  'chatbot_topics',
  'chatbot_special_menus',
  'chatbot_special_menu_pdfs',
  'chatbot_knowledge',
  'chatbot_settings',
  'chatbot_chat_logs',
  'chatbot_chat_tabs',
  'chatbot_chat_threads',
  'chatbot_unanswered',
  'chatbot_stats',
  'chatbot_greetings',
  'ai_provider_usage_logs'
];

const REQUIRED_COLUMNS = {
  users: ['role', 'is_active'],
  wa_contacts: ['group_tag'],
  wa_bulk_config: ['hourly_limit'],
  wa_bulk_jobs: ['status'],
  chatbot_topics: ['is_ai_learned_target'],
  chatbot_knowledge: [
    'topic_code',
    'category',
    'question',
    'match_type',
    'priority',
    'step_key',
    'next_step',
    'confidence_score',
    'validation_status',
    'citation_refs',
    'source_files',
    'is_case_study',
    'verified_by',
    'updated_at'
  ],
  ai_provider_usage_logs: [
    'provider_id',
    'credential_tag',
    'provider_name',
    'provider_type',
    'model',
    'purpose',
    'status',
    'http_status',
    'input_tokens',
    'output_tokens',
    'duration_ms',
    'created_at'
  ],
  chatbot_chat_logs: [
    'topic_code',
    'msg_type',
    'media_url',
    'media_mime',
    'media_name',
    'wa_msg_id',
    'quoted_text',
    'meta_json'
  ],
  chatbot_chat_tabs: ['tab_key', 'label', 'icon', 'badge_color', 'sort_order', 'is_system'],
  chatbot_chat_threads: ['tab_key', 'last_read_msg_id'],
  chatbot_unanswered: ['hit_count', 'is_resolved'],
  chatbot_stats: ['topic_code'],
  app_bug_findings: ['auto_fix_preview']
};

async function verifyDatabaseSchema(db) {
  if (!db || typeof db.query !== 'function') {
    throw new Error('Koneksi database tidak tersedia untuk verifikasi skema.');
  }
  const [tableRows] = await db.query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`
  );
  const existingTables = new Set(tableRows.map((row) => String(row.TABLE_NAME || row.table_name || '')));
  const missingTables = REQUIRED_TABLES.filter((tableName) => !existingTables.has(tableName));
  const columnsByTable = new Map();
  for (const tableName of Object.keys(REQUIRED_COLUMNS)) {
    const [columnRows] = await db.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    );
    columnsByTable.set(
      tableName,
      new Set(columnRows.map((row) => String(row.COLUMN_NAME || row.column_name || '')))
    );
  }
  const missingColumns = [];
  for (const [tableName, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const existingColumns = columnsByTable.get(tableName) || new Set();
    for (const columnName of columns) {
      if (!existingColumns.has(columnName)) missingColumns.push(`${tableName}.${columnName}`);
    }
  }
  if (missingTables.length || missingColumns.length) {
    const details = [
      missingTables.length ? `tabel: ${missingTables.join(', ')}` : '',
      missingColumns.length ? `kolom: ${missingColumns.join(', ')}` : ''
    ].filter(Boolean).join('; ');
    throw new Error(
      `Skema database belum lengkap (${details}). Jalankan "node install.js --migrate-only" sebelum menyalakan aplikasi.`
    );
  }
  return { tableCount: REQUIRED_TABLES.length };
}

async function ensureColumnExists(db, tableName, columnName, alterSql) {
  const [cols] = await db.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [tableName, columnName]
  );
  if (cols.length === 0) {
    await db.query(alterSql);
  }
}

async function tableExists(db, tableName) {
  const [rows] = await db.query(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName]
  );
  return rows.length > 0;
}

async function ensureDatabaseReady(customDb, log = console.log, options = {}) {
  const db = customDb && typeof customDb.query === 'function' ? customDb : defaultDb;
  const adminUsername = options.adminUsername || process.env.ADMIN_USERNAME || 'admin';
  const adminPassword = options.adminPassword || process.env.ADMIN_PASSWORD || '';
  const syncAdminCredentials = options.syncAdminCredentials !== false;

  // 1. Tabel Users & RBAC
  await db.query(`CREATE TABLE IF NOT EXISTS users (
    id INT NOT NULL AUTO_INCREMENT,
    username VARCHAR(64) NOT NULL,
    password VARCHAR(255) NOT NULL,
    role ENUM('admin','user') NOT NULL DEFAULT 'user',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_users_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'users',
    'role',
    "ALTER TABLE users ADD COLUMN role ENUM('admin','user') NOT NULL DEFAULT 'user' AFTER password"
  );
  await ensureColumnExists(
    db,
    'users',
    'is_active',
    'ALTER TABLE users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER role'
  );

  await db.query(`CREATE TABLE IF NOT EXISTS admin_users (
    id INT NOT NULL AUTO_INCREMENT,
    username VARCHAR(64) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_admin_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // Migrasi otomatis akun lama dari admin_users jika ada, atau buat admin default
  const [existingUsers] = await db.query('SELECT id FROM users LIMIT 1');
  if (existingUsers.length === 0) {
    let migrated = false;
    if (await tableExists(db, 'admin_users')) {
      const [oldAdmins] = await db.query('SELECT username, password_hash FROM admin_users');
      for (const oa of oldAdmins) {
        await db.query(
          "INSERT IGNORE INTO users (username, password, role, is_active) VALUES (?, ?, 'admin', 1)",
          [oa.username, oa.password_hash]
        );
        migrated = true;
      }
    }
    if (!migrated) {
      if (!adminPassword) {
        throw new Error('Password admin wajib dikonfigurasi sebelum membuat akun admin awal.');
      }
      const hash = bcrypt.hashSync(adminPassword, 10);
      await db.query(
        "INSERT INTO users (username, password, role, is_active) VALUES (?, ?, 'admin', 1)",
        [adminUsername, hash]
      );
      log(`[DB INIT] Akun admin dibuat (${adminUsername})`);
    }
  }

  // Sinkronkan akun admin ke tabel admin_users dan tabel users.
  const [activeAdmins] = await db.query(
    "SELECT username, password FROM users WHERE role = 'admin' LIMIT 1"
  );
  for (const activeAdmin of activeAdmins) {
    await db.query(
      "INSERT IGNORE INTO admin_users (username, password_hash) VALUES (?, ?)",
      [activeAdmin.username, activeAdmin.password]
    );
  }
  if (syncAdminCredentials || adminPassword) {
    if (!adminPassword && syncAdminCredentials) {
      throw new Error('Password admin wajib dikonfigurasi sebelum membuat akun admin awal.');
    }
    const [defaultAdmin] = await db.query(
      'SELECT id FROM users WHERE username = ? LIMIT 1',
      [adminUsername]
    );
    if (defaultAdmin.length === 0 && adminPassword) {
      const defaultHash = bcrypt.hashSync(adminPassword, 10);
      await db.query(
        "INSERT INTO users (username, password, role, is_active) VALUES (?, ?, 'admin', 1)",
        [adminUsername, defaultHash]
      );
      await db.query(
        'INSERT IGNORE INTO admin_users (username, password_hash) VALUES (?, ?)',
        [adminUsername, defaultHash]
      );
    } else if (syncAdminCredentials) {
      const synchronizedHash = bcrypt.hashSync(adminPassword, 10);
      await db.query(
        "UPDATE users SET password = ?, role = 'admin', is_active = 1 WHERE username = ?",
        [synchronizedHash, adminUsername]
      );
      await db.query(
        `INSERT INTO admin_users (username, password_hash)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
        [adminUsername, synchronizedHash]
      );
    }
  }

  // 2. Tabel Audit Log Admin
  await db.query(`CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id BIGINT NOT NULL AUTO_INCREMENT,
    admin_id INT NULL,
    username VARCHAR(64) NULL,
    action VARCHAR(100) NOT NULL,
    description TEXT NULL,
    ip_address VARCHAR(64) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_audit_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS app_bug_findings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    scan_id VARCHAR(64) NOT NULL,
    scanned_at DATETIME NOT NULL,
    scanned_by VARCHAR(100) NOT NULL DEFAULT 'admin',
    engine_version VARCHAR(64) NOT NULL,
    total_files INT NOT NULL DEFAULT 0,
    total_lines INT NOT NULL DEFAULT 0,
    duration_ms INT NOT NULL DEFAULT 0,
    rule_id VARCHAR(32) NOT NULL,
    domain VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    category VARCHAR(64) NOT NULL,
    file_path VARCHAR(255) NOT NULL,
    line_no INT NOT NULL DEFAULT 1,
    related_files TEXT NULL,
    message TEXT NOT NULL,
    fix_hint TEXT NULL,
    code_snippet MEDIUMTEXT NULL,
    status ENUM('open','resolved','ignored') NOT NULL DEFAULT 'open',
    auto_fixable TINYINT(1) NOT NULL DEFAULT 0,
    auto_fix_note TEXT NULL,
    auto_fix_preview MEDIUMTEXT NULL,
    ai_provider VARCHAR(120) NULL,
    ai_analysis MEDIUMTEXT NULL,
    ai_start_line INT NULL,
    ai_end_line INT NULL,
    ai_before_code MEDIUMTEXT NULL,
    ai_after_code MEDIUMTEXT NULL,
    ai_confidence VARCHAR(20) NULL,
    ai_generated_at DATETIME NULL,
    resolved_at DATETIME NULL,
    resolved_by VARCHAR(100) NULL,
    backup_path VARCHAR(255) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_scan_id (scan_id),
    INDEX idx_status_sev (status, severity),
    INDEX idx_file_line (file_path, line_no)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureColumnExists(
    db,
    'app_bug_findings',
    'auto_fix_preview',
    'ALTER TABLE app_bug_findings ADD COLUMN auto_fix_preview MEDIUMTEXT NULL AFTER auto_fix_note'
  );

  // 3. Tabel WA Templates
  await db.query(`CREATE TABLE IF NOT EXISTS wa_templates (
    id INT NOT NULL AUTO_INCREMENT,
    name VARCHAR(150) NOT NULL,
    content MEDIUMTEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // 4. Tabel Kontak & Bulk Queue Worker
  await db.query(`CREATE TABLE IF NOT EXISTS wa_contacts (
    id INT NOT NULL AUTO_INCREMENT,
    lid VARCHAR(64) NULL,
    phone VARCHAR(64) NOT NULL,
    name VARCHAR(150) NULL,
    push_name VARCHAR(150) NULL,
    group_tag VARCHAR(100) NULL DEFAULT 'umum',
    is_whatsapp TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_contact_phone (phone)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'wa_contacts',
    'group_tag',
    "ALTER TABLE wa_contacts ADD COLUMN group_tag VARCHAR(100) NULL DEFAULT 'umum' AFTER push_name"
  );

  await db.query(`CREATE TABLE IF NOT EXISTS wa_contact_groups (
    id INT NOT NULL AUTO_INCREMENT,
    name VARCHAR(100) NOT NULL,
    description VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_contact_group_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query('ALTER TABLE wa_contact_groups CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  await db.query('ALTER TABLE wa_contacts MODIFY COLUMN group_tag VARCHAR(100) NULL DEFAULT NULL');

  await db.query(`CREATE TABLE IF NOT EXISTS wa_bulk_config (
    id INT NOT NULL PRIMARY KEY,
    min_delay INT NOT NULL DEFAULT 3000,
    max_delay INT NOT NULL DEFAULT 7000,
    hourly_limit INT NOT NULL DEFAULT 60,
    is_active TINYINT(1) NOT NULL DEFAULT 1
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'wa_bulk_config',
    'hourly_limit',
    'ALTER TABLE wa_bulk_config ADD COLUMN hourly_limit INT NOT NULL DEFAULT 60 AFTER max_delay'
  );

  await db.query(
    'INSERT IGNORE INTO wa_bulk_config (id, min_delay, max_delay, hourly_limit, is_active) VALUES (1, 3000, 7000, 60, 1)'
  );

  await db.query(`CREATE TABLE IF NOT EXISTS wa_bulk_jobs (
    id INT NOT NULL AUTO_INCREMENT,
    client_ref VARCHAR(100) NOT NULL,
    payload LONGTEXT NULL,
    total_target INT NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL DEFAULT 'running',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'wa_bulk_jobs',
    'status',
    "ALTER TABLE wa_bulk_jobs ADD COLUMN status VARCHAR(24) NOT NULL DEFAULT 'running' AFTER total_target"
  );

  await db.query(`CREATE TABLE IF NOT EXISTS wa_bulk_queue (
    id BIGINT NOT NULL AUTO_INCREMENT,
    job_id INT NOT NULL,
    phone VARCHAR(64) NOT NULL,
    message MEDIUMTEXT NOT NULL,
    image_path TEXT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    error VARCHAR(255) NULL,
    sent_at DATETIME(3) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_queue_status (status),
    KEY idx_queue_job (job_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query("UPDATE wa_bulk_queue SET status = 'pending' WHERE status = 'processing'");

  // 5. Tabel Arsip Live Chat Sessions, Messages & Outbox
  await db.query(`CREATE TABLE IF NOT EXISTS wa_chat_sessions (
    id BIGINT NOT NULL AUTO_INCREMENT,
    phone VARCHAR(64) NOT NULL,
    started_at DATETIME NULL,
    ended_at DATETIME NULL,
    total_messages INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_session_phone (phone)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS wa_chat_messages (
    id BIGINT NOT NULL AUTO_INCREMENT,
    session_id BIGINT NOT NULL,
    phone VARCHAR(64) NOT NULL,
    message MEDIUMTEXT NOT NULL,
    from_me TINYINT(1) NOT NULL DEFAULT 0,
    message_time DATETIME NULL,
    PRIMARY KEY (id),
    KEY idx_msg_session (session_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS wa_outbox_logs (
    id BIGINT NOT NULL AUTO_INCREMENT,
    phone VARCHAR(64) NOT NULL,
    message MEDIUMTEXT NOT NULL,
    channel VARCHAR(32) NOT NULL DEFAULT 'web',
    status VARCHAR(32) NOT NULL DEFAULT 'SENT',
    error_msg TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_outbox_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS sessions (
    session_id VARCHAR(128) COLLATE utf8mb4_bin NOT NULL,
    expires INT(11) UNSIGNED NOT NULL,
    data MEDIUMTEXT COLLATE utf8mb4_bin NULL,
    PRIMARY KEY (session_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // 6. Tabel Multi-Materi Peraturan
  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_topics (
    id INT NOT NULL AUTO_INCREMENT,
    topic_code VARCHAR(64) NOT NULL,
    title VARCHAR(200) NOT NULL,
    category VARCHAR(32) NOT NULL DEFAULT 'PMK',
    description TEXT NULL,
    trigger_keywords TEXT NULL,
    system_prompt_addon TEXT NULL,
    has_wizard TINYINT(1) NOT NULL DEFAULT 0,
    is_ai_learned_target TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 10,
    is_enabled TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_topic_code (topic_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'chatbot_topics',
    'is_ai_learned_target',
    'ALTER TABLE chatbot_topics ADD COLUMN is_ai_learned_target TINYINT(1) NOT NULL DEFAULT 1 AFTER has_wizard'
  );

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_special_menus (
    id INT NOT NULL AUTO_INCREMENT,
    menu_code VARCHAR(64) NOT NULL,
    module_file VARCHAR(128) NOT NULL,
    menu_type ENUM('wizard', 'pdf_qa') NOT NULL,
    title VARCHAR(200) NOT NULL,
    description TEXT NULL,
    topic_code VARCHAR(64) NOT NULL,
    source_pdf_filename VARCHAR(255) NULL,
    trigger_keywords TEXT NOT NULL,
    is_enabled TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 10,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_special_menu_code (menu_code),
    UNIQUE KEY uq_special_menu_module (module_file),
    KEY idx_special_menu_topic (topic_code),
    KEY idx_special_menu_enabled (is_enabled),
    CONSTRAINT fk_chatbot_special_menu_topic
      FOREIGN KEY (topic_code) REFERENCES chatbot_topics (topic_code)
      ON DELETE RESTRICT ON UPDATE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_special_menu_pdfs (
    id BIGINT NOT NULL AUTO_INCREMENT,
    menu_id INT NOT NULL,
    filename VARCHAR(255) NOT NULL,
    previous_topic_code VARCHAR(64) NOT NULL DEFAULT 'general',
    sort_order INT NOT NULL DEFAULT 10,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_special_menu_pdf (menu_id, filename),
    UNIQUE KEY uq_special_pdf_owner (filename),
    KEY idx_special_menu_pdf_menu (menu_id),
    CONSTRAINT fk_special_menu_pdf_menu
      FOREIGN KEY (menu_id) REFERENCES chatbot_special_menus (id)
      ON DELETE CASCADE ON UPDATE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // 7. Tabel Knowledge Base Multi-Materi
  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_knowledge (
    id INT NOT NULL AUTO_INCREMENT,
    topic_code VARCHAR(64) NOT NULL DEFAULT 'general',
    category VARCHAR(100) NOT NULL DEFAULT 'manual',
    intent VARCHAR(150) NULL,
    question TEXT NULL,
    keywords TEXT NULL,
    match_type VARCHAR(20) NOT NULL DEFAULT 'contains',
    answer MEDIUMTEXT NOT NULL,
    priority INT NOT NULL DEFAULT 5,
    step_key VARCHAR(64) NULL,
    next_step VARCHAR(64) NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    confidence_score DECIMAL(5,2) NULL DEFAULT NULL,
    validation_status VARCHAR(32) NOT NULL DEFAULT 'manual',
    citation_refs LONGTEXT NULL,
    source_files VARCHAR(500) NULL DEFAULT NULL,
    is_case_study TINYINT(1) NOT NULL DEFAULT 0,
    verified_by VARCHAR(100) NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NULL DEFAULT NULL,
    PRIMARY KEY (id),
    KEY idx_kb_topic_code (topic_code),
    KEY idx_kb_active_validation (is_active, validation_status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'topic_code',
    "ALTER TABLE chatbot_knowledge ADD COLUMN topic_code VARCHAR(64) NOT NULL DEFAULT 'general' AFTER id, ADD INDEX idx_kb_topic_code (topic_code)"
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'category',
    "ALTER TABLE chatbot_knowledge ADD COLUMN category VARCHAR(100) NOT NULL DEFAULT 'manual' AFTER topic_code"
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'question',
    'ALTER TABLE chatbot_knowledge ADD COLUMN question TEXT NULL AFTER intent'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'match_type',
    "ALTER TABLE chatbot_knowledge ADD COLUMN match_type VARCHAR(20) NOT NULL DEFAULT 'contains' AFTER keywords"
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'priority',
    'ALTER TABLE chatbot_knowledge ADD COLUMN priority INT NOT NULL DEFAULT 5 AFTER answer'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'step_key',
    'ALTER TABLE chatbot_knowledge ADD COLUMN step_key VARCHAR(64) NULL AFTER priority'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'next_step',
    'ALTER TABLE chatbot_knowledge ADD COLUMN next_step VARCHAR(64) NULL AFTER step_key'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'confidence_score',
    'ALTER TABLE chatbot_knowledge ADD COLUMN confidence_score DECIMAL(5,2) NULL DEFAULT NULL AFTER is_active'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'validation_status',
    "ALTER TABLE chatbot_knowledge ADD COLUMN validation_status VARCHAR(32) NOT NULL DEFAULT 'manual' AFTER confidence_score"
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'citation_refs',
    'ALTER TABLE chatbot_knowledge ADD COLUMN citation_refs LONGTEXT NULL AFTER validation_status'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'source_files',
    'ALTER TABLE chatbot_knowledge ADD COLUMN source_files VARCHAR(500) NULL DEFAULT NULL AFTER citation_refs'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'is_case_study',
    'ALTER TABLE chatbot_knowledge ADD COLUMN is_case_study TINYINT(1) NOT NULL DEFAULT 0 AFTER source_files'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'verified_by',
    'ALTER TABLE chatbot_knowledge ADD COLUMN verified_by VARCHAR(100) NULL DEFAULT NULL AFTER is_case_study'
  );
  await ensureColumnExists(
    db,
    'chatbot_knowledge',
    'updated_at',
    'ALTER TABLE chatbot_knowledge ADD COLUMN updated_at DATETIME NULL DEFAULT NULL AFTER created_at'
  );
  const [validationIndexRows] = await db.query(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chatbot_knowledge' AND INDEX_NAME = ?`,
    ['idx_kb_active_validation']
  );
  if (!validationIndexRows.length) {
    await db.query(
      'CREATE INDEX idx_kb_active_validation ON chatbot_knowledge (is_active, validation_status)'
    );
  }

  await db.query(
    "UPDATE chatbot_knowledge SET question = intent WHERE (question IS NULL OR question = '') AND intent IS NOT NULL"
  );
  await db.query(
    "UPDATE chatbot_knowledge SET intent = LEFT(question, 140) WHERE (intent IS NULL OR intent = '') AND question IS NOT NULL"
  );
  await db.query(
    "UPDATE chatbot_knowledge SET category = intent WHERE intent LIKE 'ai_learned_%' AND category NOT LIKE 'ai_learned_%'"
  );

  // 8. Tabel Settings, Chat Logs, Unanswered, Stats & Greetings
  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_settings (
    setting_key VARCHAR(100) NOT NULL,
    setting_value MEDIUMTEXT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (setting_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_chat_logs (
    id BIGINT NOT NULL AUTO_INCREMENT,
    phone VARCHAR(64) NOT NULL,
    direction ENUM('in','out') NOT NULL,
    message MEDIUMTEXT NOT NULL,
    source VARCHAR(64) NULL,
    topic_code VARCHAR(64) NULL DEFAULT 'general',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_logs_phone (phone)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'chatbot_chat_logs',
    'topic_code',
    "ALTER TABLE chatbot_chat_logs ADD COLUMN topic_code VARCHAR(64) NULL DEFAULT 'general' AFTER source"
  );

  await ensureColumnExists(
    db,
    'chatbot_chat_logs',
    'msg_type',
    "ALTER TABLE chatbot_chat_logs ADD COLUMN msg_type VARCHAR(30) NOT NULL DEFAULT 'text'"
  );
  await ensureColumnExists(db, 'chatbot_chat_logs', 'media_url', 'ALTER TABLE chatbot_chat_logs ADD COLUMN media_url VARCHAR(500) NULL');
  await ensureColumnExists(db, 'chatbot_chat_logs', 'media_mime', 'ALTER TABLE chatbot_chat_logs ADD COLUMN media_mime VARCHAR(120) NULL');
  await ensureColumnExists(db, 'chatbot_chat_logs', 'media_name', 'ALTER TABLE chatbot_chat_logs ADD COLUMN media_name VARCHAR(255) NULL');
  await ensureColumnExists(db, 'chatbot_chat_logs', 'wa_msg_id', 'ALTER TABLE chatbot_chat_logs ADD COLUMN wa_msg_id VARCHAR(128) NULL');
  await ensureColumnExists(db, 'chatbot_chat_logs', 'quoted_text', 'ALTER TABLE chatbot_chat_logs ADD COLUMN quoted_text TEXT NULL');
  await ensureColumnExists(db, 'chatbot_chat_logs', 'meta_json', 'ALTER TABLE chatbot_chat_logs ADD COLUMN meta_json TEXT NULL');

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_chat_tabs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tab_key VARCHAR(64) NOT NULL UNIQUE,
    label VARCHAR(80) NOT NULL,
    icon VARCHAR(64) NOT NULL DEFAULT 'fas fa-folder',
    badge_color VARCHAR(32) NOT NULL DEFAULT 'primary',
    sort_order INT NOT NULL DEFAULT 10,
    is_system TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'tab_key',
    "ALTER TABLE chatbot_chat_tabs ADD COLUMN tab_key VARCHAR(64) NOT NULL DEFAULT 'live'"
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'label',
    "ALTER TABLE chatbot_chat_tabs ADD COLUMN label VARCHAR(80) NOT NULL DEFAULT 'Tab'"
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'icon',
    "ALTER TABLE chatbot_chat_tabs ADD COLUMN icon VARCHAR(64) NOT NULL DEFAULT 'fas fa-folder'"
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'badge_color',
    "ALTER TABLE chatbot_chat_tabs ADD COLUMN badge_color VARCHAR(32) NOT NULL DEFAULT 'primary'"
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'sort_order',
    'ALTER TABLE chatbot_chat_tabs ADD COLUMN sort_order INT NOT NULL DEFAULT 10'
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_tabs',
    'is_system',
    'ALTER TABLE chatbot_chat_tabs ADD COLUMN is_system TINYINT(1) NOT NULL DEFAULT 0'
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_chat_tabs (tab_key, label, icon, badge_color, sort_order, is_system)
     VALUES
       ('live', 'Pesan Masuk', 'fas fa-inbox', 'danger', 1, 1),
       ('done', 'Selesai', 'fas fa-check-circle', 'success', 2, 1)`
  );

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_chat_threads (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    phone VARCHAR(100) NOT NULL UNIQUE,
    status VARCHAR(20) NOT NULL DEFAULT 'live',
    tab_key VARCHAR(64) NOT NULL DEFAULT 'live',
    unread_count INT NOT NULL DEFAULT 0,
    last_read_msg_id BIGINT NOT NULL DEFAULT 0,
    last_message TEXT NULL,
    last_direction VARCHAR(10) NOT NULL DEFAULT 'in',
    last_activity DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    archived_at DATETIME NULL,
    archive_reason VARCHAR(64) NULL,
    opened_by VARCHAR(64) NULL,
    opened_at DATETIME NULL,
    INDEX idx_status_activity (status, last_activity),
    INDEX idx_tab_activity (tab_key, last_activity)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureColumnExists(
    db,
    'chatbot_chat_threads',
    'tab_key',
    "ALTER TABLE chatbot_chat_threads ADD COLUMN tab_key VARCHAR(64) NOT NULL DEFAULT 'live'"
  );
  await ensureColumnExists(
    db,
    'chatbot_chat_threads',
    'last_read_msg_id',
    'ALTER TABLE chatbot_chat_threads ADD COLUMN last_read_msg_id BIGINT NOT NULL DEFAULT 0'
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_chat_threads
       (phone, status, tab_key, unread_count, last_read_msg_id, last_message, last_direction, last_activity, archived_at, archive_reason)
     SELECT l.phone, 'archived', 'done', 0, l.id, l.message, l.direction, l.created_at, NOW(), 'migrated_history'
     FROM chatbot_chat_logs l
     INNER JOIN (
       SELECT phone, MAX(id) AS max_id FROM chatbot_chat_logs GROUP BY phone
     ) latest ON l.id = latest.max_id`
  );
  await db.query(
    `UPDATE chatbot_chat_threads
     SET tab_key = 'done'
     WHERE status = 'archived' AND (tab_key IS NULL OR tab_key = '' OR tab_key = 'live')`
  );

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_unanswered (
    id BIGINT NOT NULL AUTO_INCREMENT,
    phone VARCHAR(64) NOT NULL,
    question TEXT NOT NULL,
    hit_count INT NOT NULL DEFAULT 1,
    is_resolved TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'chatbot_unanswered',
    'hit_count',
    'ALTER TABLE chatbot_unanswered ADD COLUMN hit_count INT NOT NULL DEFAULT 1'
  );
  await ensureColumnExists(
    db,
    'chatbot_unanswered',
    'is_resolved',
    'ALTER TABLE chatbot_unanswered ADD COLUMN is_resolved TINYINT(1) NOT NULL DEFAULT 0'
  );

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_stats (
    id BIGINT NOT NULL AUTO_INCREMENT,
    intent VARCHAR(100) NOT NULL,
    topic_code VARCHAR(64) NULL DEFAULT 'general',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_stats_intent (intent)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS ai_provider_usage_logs (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await ensureColumnExists(
    db,
    'chatbot_stats',
    'topic_code',
    "ALTER TABLE chatbot_stats ADD COLUMN topic_code VARCHAR(64) NULL DEFAULT 'general' AFTER intent"
  );

  await db.query(`CREATE TABLE IF NOT EXISTS wa_greetings (
    id INT NOT NULL AUTO_INCREMENT,
    type ENUM('intro','closing') NOT NULL DEFAULT 'closing',
    content TEXT NOT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await db.query(`CREATE TABLE IF NOT EXISTS chatbot_greetings (
    id INT NOT NULL AUTO_INCREMENT,
    type VARCHAR(32) NULL,
    content TEXT NULL,
    greeting_type VARCHAR(32) NULL,
    message TEXT NULL,
    \`text\` TEXT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // 9. Seed Topik Peraturan Default
  const [topicCheck] = await db.query('SELECT id FROM chatbot_topics LIMIT 1');
  if (topicCheck.length === 0) {
    await db.query(`INSERT IGNORE INTO chatbot_topics
      (topic_code, title, category, description, trigger_keywords, system_prompt_addon, has_wizard, is_ai_learned_target, sort_order, is_enabled) VALUES
      ('psa_kep239', 'KEP-239/PJ/2026 & PMK 71/2026 (Pengurangan Sanksi Administratif)', 'KEP', 'Kebijakan pengurangan sanksi administratif atas SKP/STP berdasarkan KEP-239/PJ/2026 & PMK 71/2026.', 'kep 239, kep239, pmk 71, pmk71, pengurangan sanksi, psa, klaster, studi kasus', 'Prioritaskan acuan KEP-239/PJ/2026 dan PMK 71/2026 saat menjawab pertanyaan pengurangan sanksi administratif.', 1, 1, 1, 1),
      ('pmk_umum', 'Peraturan Menteri Keuangan (PMK) Perpajakan', 'PMK', 'Ketentuan pelaksanaan perpajakan tingkat Peraturan Menteri Keuangan (PMK).', 'pmk, peraturan menteri keuangan', 'Jawab berdasarkan Peraturan Menteri Keuangan (PMK) yang relevan dan berlaku.', 0, 1, 2, 1),
      ('per_dirjen', 'Peraturan Direktur Jenderal Pajak (PER Dirjen)', 'PER', 'Petunjuk teknis dan tata cara pelaksanaan administrasi perpajakan (PER-PJ).', 'per dirjen, per-dirjen, peraturan dirjen, per pj', 'Jawab berdasarkan Peraturan Direktur Jenderal Pajak (PER-PJ) yang diunggah atau ada di basis pengetahuan.', 0, 1, 3, 1),
      ('pp_pajak', 'Peraturan Pemerintah (PP) Bidang Perpajakan', 'PP', 'Peraturan Pemerintah (PP) di bidang perpajakan seperti PP 55/2022, PP 44/2022, dll.', 'pp, peraturan pemerintah, pp 55, pp 44', 'Jawab berdasarkan Peraturan Pemerintah (PP) di bidang perpajakan.', 0, 1, 4, 1),
      ('uu_kup_hpp', 'Undang-Undang Perpajakan (UU KUP, PPh, PPN & UU HPP)', 'UU', 'Ketentuan pokok perpajakan berdasarkan UU KUP, UU PPh, UU PPN, dan UU HPP.', 'uu kup, uu hpp, undang-undang pajak', 'Jawab berdasarkan Undang-Undang Perpajakan yang berlaku.', 0, 1, 5, 1),
      ('se_dirjen', 'Surat Edaran Direktur Jenderal Pajak (SE Dirjen)', 'SE', 'Penegasan dan pedoman pelayanan berdasarkan Surat Edaran Direktur Jenderal Pajak (SE-PJ).', 'se dirjen, surat edaran, se pj', 'Jawab berdasarkan Surat Edaran Direktur Jenderal Pajak (SE-PJ).', 0, 0, 6, 0)`);
  }

  // Migrasi keyword lama agar Coretax diarahkan ke topik khusus.
  await db.query(
    `UPDATE chatbot_topics
     SET trigger_keywords = ?
     WHERE topic_code = ? AND trigger_keywords = ?`,
    ['pmk, peraturan menteri keuangan', 'pmk_umum', 'pmk, peraturan menteri keuangan, coretax']
  );
  await db.query(
    `UPDATE chatbot_topics
     SET trigger_keywords = ?
     WHERE topic_code = ? AND trigger_keywords = ?`,
    ['pajak,npwp,efin,spt,djp', 'general', 'pajak,npwp,efin,spt,djp,coretax']
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_topics
     (topic_code, title, category, description, trigger_keywords, system_prompt_addon,
      has_wizard, is_ai_learned_target, sort_order, is_enabled)
     VALUES (?, ?, ?, ?, ?, ?, 0, 1, 7, 1)`,
    [
      'coretax',
      'Coretax - Sistem Inti Administrasi Perpajakan',
      'Coretax',
      'Panduan penggunaan Coretax DJP berdasarkan dokumen resmi yang diunggah dan dipetakan ke topik ini.',
      'coretax, sistem inti administrasi perpajakan, sistem inti perpajakan, portal wajib pajak, aktivasi akun coretax, login coretax, akun coretax, sertifikat elektronik coretax, kode otorisasi djp, hak akses coretax, role access coretax, impersonasi coretax, spt coretax, faktur pajak coretax, bukti potong coretax, pembayaran coretax, pendaftaran coretax',
      'Jawab pertanyaan penggunaan Coretax hanya berdasarkan dokumen resmi DJP atau Kementerian Keuangan yang tersedia dalam konteks. Bedakan panduan teknis aplikasi dari dasar hukum. Jangan mengarang nama menu, langkah, persyaratan, tenggat, atau status layanan. Jika dokumen yang tersedia tidak memuat jawabannya, jelaskan keterbatasan dan arahkan pengguna ke kanal resmi DJP. Untuk pertanyaan hukum, kutip hanya regulasi yang benar-benar tercantum dalam konteks.'
    ]
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_topics
     (topic_code, title, category, description, trigger_keywords, system_prompt_addon,
      has_wizard, is_ai_learned_target, sort_order, is_enabled)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1)`,
    [
      'psa_kep239',
      'KEP-239/PJ/2026 & PMK 71/2026 (Pengurangan Sanksi Administratif)',
      'KEP',
      'Panduan klaster dan simulasi estimasi pengurangan sanksi administratif berdasarkan KEP-239/PJ/2026 & PMK 71/2026.',
      'kep 239, kep239, pmk 71, pmk71, pengurangan sanksi, psa, klaster, studi kasus',
      'Prioritaskan acuan KEP-239/PJ/2026 dan PMK 71/2026 saat menjawab pertanyaan pengurangan sanksi administratif.'
    ]
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_special_menus
     (menu_code, module_file, menu_type, title, description, topic_code, source_pdf_filename,
      trigger_keywords, is_enabled, sort_order)
     VALUES (?, ?, 'wizard', ?, ?, ?, NULL, ?, 1, 1)`,
    [
      'kep239',
      'kep239_wizard.js',
      'Panduan & Simulasi KEP-239/PJ/2026',
      'Panduan klaster dan simulasi estimasi pengurangan sanksi administratif.',
      'psa_kep239',
      'kep 239,klaster,studi kasus,simulasi,hitung sanksi'
    ]
  );
  await db.query(
    `INSERT IGNORE INTO chatbot_special_menu_pdfs (menu_id, filename, previous_topic_code)
     SELECT id, source_pdf_filename, 'general'
     FROM chatbot_special_menus
     WHERE source_pdf_filename IS NOT NULL AND source_pdf_filename <> ''`
  );

  // 10. Seed Greeting Default
  const [greetCheck] = await db.query('SELECT id FROM wa_greetings LIMIT 1');
  if (greetCheck.length === 0) {
    await db.query(`INSERT INTO wa_greetings (type, content, is_active) VALUES
      ('intro', 'Assalamualaikum Wr. Wb. 🙏\\nHalo Bapak/Ibu, perkenalkan saya *{admin}*, Petugas Layanan Informasi Perpajakan. Saya akan membantu menjawab pertanyaan Anda secara langsung.', 1),
      ('closing', 'Terima kasih telah menghubungi Layanan Informasi Perpajakan 🙏\\nSemoga informasi yang disampaikan bermanfaat. Jika ada pertanyaan lain, silakan hubungi kami kembali.', 1)`);
  }

  // 11. Seed Pengaturan Default
  await db.query(`INSERT IGNORE INTO chatbot_settings (setting_key, setting_value) VALUES
    ('app_name', 'PajakBot Multi-Materi'),
    ('chatbot_enabled', '1'),
    ('ai_enabled', '1'),
    ('auto_learn_enabled', '1'),
    ('ai_learned_target_mode', 'auto'),
    ('ai_learned_default_topic', 'psa_kep239'),
    ('webhook_enabled', '0'),
    ('webhook_url', '')`);
}

async function syncAdminCredentials(customDb, log = console.log, options = {}) {
  const db = customDb && typeof customDb.query === 'function' ? customDb : defaultDb;
  const username = String(options.adminUsername || process.env.ADMIN_USERNAME || 'admin').trim();
  const password = String(
    options.adminPassword !== undefined ? options.adminPassword : process.env.ADMIN_PASSWORD || ''
  ).trim();
  if (!username || !password) {
    throw new Error('ADMIN_USERNAME dan ADMIN_PASSWORD wajib dikonfigurasi untuk sinkronisasi kredensial admin.');
  }

  await db.query(`CREATE TABLE IF NOT EXISTS users (
    id INT NOT NULL AUTO_INCREMENT,
    username VARCHAR(64) NOT NULL,
    password VARCHAR(255) NOT NULL,
    role ENUM('admin','user') NOT NULL DEFAULT 'user',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_users_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS admin_users (
    id INT NOT NULL AUTO_INCREMENT,
    username VARCHAR(64) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_admin_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  const hash = bcrypt.hashSync(password, 10);
  await db.query(
    `INSERT INTO users (username, password, role, is_active)
     VALUES (?, ?, 'admin', 1)
     ON DUPLICATE KEY UPDATE password = VALUES(password), role = 'admin', is_active = 1`,
    [username, hash]
  );
  await db.query(
    `INSERT INTO admin_users (username, password_hash)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [username, hash]
  );
  log(`[DB INIT] Kredensial admin disinkronkan (${username})`);
  return { username };
}

ensureDatabaseReady.ensureDatabaseReady = ensureDatabaseReady;
ensureDatabaseReady.ensureColumnExists = ensureColumnExists;
ensureDatabaseReady.syncAdminCredentials = syncAdminCredentials;
ensureDatabaseReady.verifyDatabaseSchema = verifyDatabaseSchema;
ensureDatabaseReady.requiredTables = REQUIRED_TABLES;
ensureDatabaseReady.requiredColumns = REQUIRED_COLUMNS;

module.exports = ensureDatabaseReady;
