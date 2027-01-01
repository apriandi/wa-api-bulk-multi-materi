#!/usr/bin/env node
'use strict';

/**
 * ============================================================================
 * INSTALLER & MIGRATOR NODE.JS — CHATBOT PERPAJAKAN MULTI-MATERI
 * ============================================================================
 * Mendukung:
 *  - Mode Interaktif     : node install.js
 *  - Mode Otomatis (CI)  : node install.js --auto
 *  - Hanya Migrasi DB    : node install.js --migrate-only
 *  - Lewati npm install  : node install.js --skip-npm
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execSync, execFileSync } = require('child_process');

const args = new Set(process.argv.slice(2));
const isAuto = args.has('--auto');
const isMigrateOnly = args.has('--migrate-only');
const skipNpm = args.has('--skip-npm');

const ROOT_DIR = __dirname;
const ENV_FILE = process.env.ENV_FILE
  ? path.resolve(process.env.ENV_FILE)
  : path.join(ROOT_DIR, '.env');
const ENV_EXAMPLE_FILE = path.join(ROOT_DIR, '.env.example');

const REQUIRED_DATABASE_TABLES = [
  'admin_audit_logs',
  'admin_users',
  'app_bug_findings',
  'ai_provider_usage_logs',
  'chatbot_chat_logs',
  'chatbot_chat_tabs',
  'chatbot_chat_threads',
  'chatbot_greetings',
  'chatbot_knowledge',
  'chatbot_settings',
  'chatbot_stats',
  'chatbot_topics',
  'chatbot_special_menus',
  'chatbot_special_menu_pdfs',
  'chatbot_unanswered',
  'sessions',
  'users',
  'wa_bulk_config',
  'wa_bulk_jobs',
  'wa_bulk_queue',
  'wa_chat_messages',
  'wa_chat_sessions',
  'wa_contact_groups',
  'wa_contacts',
  'wa_greetings',
  'wa_outbox_logs',
  'wa_templates'
];

const REQUIRED_DATABASE_COLUMNS = {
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
  app_bug_findings: ['auto_fix_preview'],
  chatbot_chat_tabs: ['tab_key', 'label', 'icon', 'badge_color', 'sort_order', 'is_system'],
  chatbot_chat_threads: ['tab_key', 'last_read_msg_id'],
  chatbot_unanswered: ['hit_count', 'is_resolved'],
  chatbot_stats: ['topic_code']
};

function logInfo(msg) {
  console.log(`\x1b[36m[INFO]\x1b[0m ${msg}`);
}

function logOk(msg) {
  console.log(`\x1b[32m[OK]\x1b[0m   ${msg}`);
}

function logWarn(msg) {
  console.log(`\x1b[33m[WARN]\x1b[0m ${msg}`);
}

function logErr(msg) {
  console.error(`\x1b[31m[ERR]\x1b[0m  ${msg}`);
}

function isPlaceholderValue(value) {
  return /^(?:ganti_dengan|change[_ -]?me|your[_ -])/i.test(String(value || '').trim());
}

function needsGeneratedValue(value) {
  const normalized = String(value || '').trim();
  return !normalized || isPlaceholderValue(normalized);
}

function prepareInstallEnv(envObj = {}) {
  const env = { ...envObj };
  if (needsGeneratedValue(env.SESSION_SECRET)) {
    env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  }
  if (needsGeneratedValue(env.WA_ADMIN_KEY)) {
    env.WA_ADMIN_KEY = crypto.randomBytes(32).toString('hex');
  }
  if (needsGeneratedValue(env.WA_USER_KEY)) {
    env.WA_USER_KEY = crypto.randomBytes(32).toString('hex');
  }
  if (needsGeneratedValue(env.ADMIN_PASSWORD)) {
    env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('base64url');
  }
  if (needsGeneratedValue(env.ADMIN_USERNAME)) {
    env.ADMIN_USERNAME = 'admin';
  }
  for (const key of [
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENROUTER_API_KEY'
  ]) {
    if (isPlaceholderValue(env[key])) env[key] = '';
  }
  return env;
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    throw new Error(`Versi Node.js Anda (${process.versions.node}) terlalu lama. Minimal dibutuhkan Node.js v18+.`);
  }
  logOk(`Node.js v${process.versions.node} terdeteksi.`);
}

function parseEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    result[key] = val;
  }
  return result;
}

function writeEnvFile(envObj) {
  const env = prepareInstallEnv(envObj);
  const lines = [
    '# ==========================================',
    '# KONFIGURASI SERVER & WHATSAPP API',
    '# ==========================================',
    `PORT=${env.PORT || '3000'}`,
    `BASE_PATH=${env.BASE_PATH || '/wa-api'}`,
    `APP_NAME=${env.APP_NAME || 'PajakBot Multi-Materi'}`,
    `SESSION_SECRET=${env.SESSION_SECRET}`,
    '',
    `WA_ADMIN_KEY=${env.WA_ADMIN_KEY}`,
    `WA_USER_KEY=${env.WA_USER_KEY}`,
    '',
    `ADMIN_USERNAME=${env.ADMIN_USERNAME}`,
    `ADMIN_PASSWORD=${env.ADMIN_PASSWORD}`,
    `AUTO_UPDATE_BAILEYS=${env.AUTO_UPDATE_BAILEYS || 'false'}`,
    '',
    '# ==========================================',
    '# KONFIGURASI DATABASE MYSQL / MARIADB',
    '# ==========================================',
    `DB_HOST=${env.DB_HOST || ''}`,
    `DB_PORT=${env.DB_PORT || ''}`,
    `DB_USER=${env.DB_USER || ''}`,
    `DB_PASS=${env.DB_PASS || ''}`,
    `DB_NAME=${env.DB_NAME || ''}`,
    `DB_USE_BUNDLED=${env.DB_USE_BUNDLED || 'true'}`,
    '',
    '# ==========================================',
    '# KONFIGURASI MULTI-AI RAG (OPSIONAL)',
    '# ==========================================',
    `GEMINI_API_KEY=${env.GEMINI_API_KEY || ''}`,
    `GEMINI_MODEL=${env.GEMINI_MODEL || 'gemini-2.5-flash'}`,
    `GROQ_API_KEY=${env.GROQ_API_KEY || ''}`,
    `GROQ_MODEL=${env.GROQ_MODEL || 'llama-3.3-70b-versatile'}`,
    `OPENAI_API_KEY=${env.OPENAI_API_KEY || ''}`,
    `OPENAI_MODEL=${env.OPENAI_MODEL || 'gpt-4o-mini'}`,
    `DEEPSEEK_API_KEY=${env.DEEPSEEK_API_KEY || ''}`,
    `DEEPSEEK_MODEL=${env.DEEPSEEK_MODEL || 'deepseek-chat'}`,
    `OPENROUTER_API_KEY=${env.OPENROUTER_API_KEY || ''}`,
    `OPENROUTER_MODEL=${env.OPENROUTER_MODEL || 'google/gemini-2.5-flash'}`,
    ''
  ];
  fs.writeFileSync(ENV_FILE, lines.join('\n'), 'utf8');
}

function askQuestion(rl, promptText, defaultVal = '') {
  return new Promise((resolve) => {
    const suffix = defaultVal !== '' ? ` [${defaultVal}]` : '';
    rl.question(`${promptText}${suffix}: `, (answer) => {
      const val = answer.trim();
      resolve(val !== '' ? val : defaultVal);
    });
  });
}

async function setupEnvInteractive() {
  const fileEnv = fs.existsSync(ENV_FILE)
    ? parseEnvFile(ENV_FILE)
    : parseEnvFile(ENV_EXAMPLE_FILE);
  for (const key of Object.keys(fileEnv)) {
    if (process.env[key] !== undefined) fileEnv[key] = process.env[key];
  }
  const existing = prepareInstallEnv(fileEnv);

  if (isAuto || isMigrateOnly) {
    if (!fs.existsSync(ENV_FILE)) {
      writeEnvFile(existing);
      logOk('File .env dibuat otomatis dari konfigurasi default.');
    } else {
      logOk('Menggunakan file .env yang sudah ada.');
    }
    const config = parseEnvFile(ENV_FILE);
    for (const key of Object.keys(config)) {
      if (process.env[key] !== undefined) config[key] = process.env[key];
    }
    return config;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    console.log('\n--- Konfigurasi Database & Server (.env) ---');
    existing.PORT = await askQuestion(rl, 'Port Server HTTP', existing.PORT || '3000');
    existing.DB_HOST = await askQuestion(rl, 'MySQL Host', existing.DB_HOST || '');
    existing.DB_PORT = await askQuestion(rl, 'MySQL Port', existing.DB_PORT || '');
    existing.DB_USER = await askQuestion(rl, 'MySQL User', existing.DB_USER || '');
    existing.DB_PASS = await askQuestion(rl, 'MySQL Password', existing.DB_PASS || '');
    existing.DB_NAME = await askQuestion(rl, 'Nama Database', existing.DB_NAME || '');
    existing.DB_USE_BUNDLED = await askQuestion(
      rl,
      'Gunakan MariaDB portabel bawaan Windows (true/false)',
      existing.DB_USE_BUNDLED || 'true'
    );
    existing.ADMIN_USERNAME = await askQuestion(
      rl,
      'Username Login Web Admin',
      existing.ADMIN_USERNAME || 'admin'
    );
    existing.ADMIN_PASSWORD = await askQuestion(
      rl,
      'Password Login Web Admin',
      existing.ADMIN_PASSWORD
    );
    existing.GEMINI_API_KEY = await askQuestion(
      rl,
      'Gemini API Key (opsional, bisa diisi nanti di Web Admin)',
      existing.GEMINI_API_KEY || ''
    );
  } finally {
    rl.close();
  }

  writeEnvFile(existing);
  logOk('Konfigurasi .env berhasil disimpan.');
  return parseEnvFile(ENV_FILE);
}

function installDependencies() {
  if (isMigrateOnly || skipNpm) {
    logInfo('Melewati tahap npm install.');
    return;
  }
  logInfo('Menginstal dependensi Node.js (npm install)... Mohon tunggu sebentar.');
  try {
    execSync('npm install --no-audit --no-fund', {
      cwd: ROOT_DIR,
      stdio: 'inherit'
    });
  } catch (err) {
    throw new Error(`Gagal menjalankan npm install: ${err.message}`);
  }
  logOk('Seluruh dependensi npm berhasil terinstal.');
}

async function withPortableMariaDB(envCfg, callback) {
  const {
    shouldUsePortableMariaDB,
    startPortableMariaDB,
    stopPortableMariaDB
  } = require('./scripts/portable-mariadb');
  if (!shouldUsePortableMariaDB(envCfg)) return callback();

  const dataDir = process.env.WA_DESKTOP_USER_DATA
    ? path.join(process.env.WA_DESKTOP_USER_DATA, 'mariadb-data')
    : path.join(ROOT_DIR, '.mariadb-data');
  const instance = await startPortableMariaDB({
    projectRoot: ROOT_DIR,
    mariadbRoot: process.env.MARIADB_ROOT || undefined,
    dataDir,
    host: '127.0.0.1',
    port: parseDatabasePort(envCfg.DB_PORT),
    password: envCfg.DB_PASS || '',
    log: logInfo
  });
  try {
    return await callback();
  } finally {
    await stopPortableMariaDB(instance, logWarn);
  }
}

function quoteMysqlIdentifier(value) {
  const identifier = String(value || '');
  if (!identifier || identifier.length > 64 || identifier.includes('\0')) {
    throw new Error('Nama database harus berisi 1-64 karakter dan tidak boleh berisi NUL.');
  }
  return `\`${identifier.replace(/`/g, '``')}\``;
}

function parseDatabasePort(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error('DB_PORT wajib diisi pada file .env');
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port MySQL tidak valid: ${value}`);
  }
  return port;
}

async function verifyRequiredTables(conn) {
  const [rows] = await conn.query(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`
  );
  const found = new Set(rows.map((row) => String(row.TABLE_NAME || row.table_name || '')));
  const missing = REQUIRED_DATABASE_TABLES.filter((tableName) => !found.has(tableName));
  if (missing.length) {
    throw new Error(`Tabel aplikasi belum tersedia: ${missing.join(', ')}`);
  }

  const columnsByTable = new Map();
  for (const tableName of Object.keys(REQUIRED_DATABASE_COLUMNS)) {
    const [columnRows] = await conn.query(
      'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [tableName]
    );
    columnsByTable.set(
      tableName,
      new Set(columnRows.map((row) => String(row.COLUMN_NAME || row.column_name || '')))
    );
  }
  const missingColumns = [];
  for (const [tableName, columns] of Object.entries(REQUIRED_DATABASE_COLUMNS)) {
    const actualColumns = columnsByTable.get(tableName) || new Set();
    for (const columnName of columns) {
      if (!actualColumns.has(columnName)) missingColumns.push(`${tableName}.${columnName}`);
    }
  }
  if (missingColumns.length) {
    throw new Error(`Kolom aplikasi belum tersedia: ${missingColumns.join(', ')}`);
  }

  logOk(`${REQUIRED_DATABASE_TABLES.length} tabel aplikasi terverifikasi.`);
}

async function runDatabaseMigration(envCfg) {
  logInfo('Menyiapkan database MySQL/MariaDB dan seluruh tabel aplikasi...');
  const mysql = require('mysql2/promise');
  for (const key of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_NAME']) {
    if (!String(envCfg[key] || '').trim()) {
      throw new Error(`Konfigurasi database ${key} wajib diisi pada file .env`);
    }
  }
  const dbName = envCfg.DB_NAME;
  const quotedDbName = quoteMysqlIdentifier(dbName);
  const connectionConfig = {
    host: envCfg.DB_HOST,
    port: parseDatabasePort(envCfg.DB_PORT),
    user: envCfg.DB_USER,
    password: envCfg.DB_PASS || '',
    charset: 'utf8mb4'
  };

  const adminConn = await mysql.createConnection(connectionConfig);
  adminConn.on('error', (err) => logWarn(`[DB ADMIN CONNECTION] ${err.message}`));
  try {
    await adminConn.query(
      `CREATE DATABASE IF NOT EXISTS ${quotedDbName} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } finally {
    await adminConn.end();
  }

  const conn = await mysql.createConnection({ ...connectionConfig, database: dbName });
  conn.on('error', (err) => logWarn(`[DB CONNECTION] ${err.message}`));
  try {
    const ensureDatabaseReady = require('./inc/db_init');
    await ensureDatabaseReady(conn, (msg) => logInfo(msg), {
      adminUsername: envCfg.ADMIN_USERNAME || 'admin',
      adminPassword: envCfg.ADMIN_PASSWORD
    });

    const [migrationResult] = await conn.query(`
      UPDATE chatbot_knowledge
      SET topic_code = 'psa_kep239'
      WHERE (topic_code IS NULL OR topic_code = '' OR topic_code = 'general')
        AND LOWER(CONCAT(IFNULL(category, ''), ' ', IFNULL(question, ''), ' ', IFNULL(keywords, '')))
            REGEXP 'kep.?239|pmk.?71|sanksi|klaster|skpkb|skpkbt|stp|pasal 36|pasal 14|faktur'
    `);
    if (migrationResult.affectedRows > 0) {
      logOk(`${migrationResult.affectedRows} entri Knowledge Base dimigrasikan ke materi psa_kep239.`);
    }

    await conn.query(`
      INSERT IGNORE INTO chatbot_settings (setting_key, setting_value) VALUES
        ('bot_name', 'Asisten Virtual Layanan Informasi Perpajakan'),
        ('pdf_topic_mapping', '{}')
    `);

    await verifyRequiredTables(conn);
  } finally {
    await conn.end();
  }

  logOk('Skema database dan migrasi aplikasi selesai.');
}

function collectApplicationJsFiles() {
  const ignoredDirs = new Set([
    'node_modules',
    'backups',
    'auth',
    'auth_info_baileys',
    'uploads',
    'logs',
    'peraturan_pdf'
  ]);
  const files = [];

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        files.push(fullPath);
      }
    }
  }

  walk(ROOT_DIR);
  return files;
}

function verifySyntax() {
  const files = collectApplicationJsFiles();
  for (const fullPath of files) {
    execFileSync(process.execPath, ['--check', fullPath], { stdio: 'inherit' });
  }
  logOk(`Verifikasi sintaks ${files.length} file JavaScript berhasil (0 error).`);
}

async function main() {
  console.log('====================================================================');
  console.log(' INSTALLER CHATBOT PERPAJAKAN MULTI-MATERI (ENABLE/DISABLE PER TOPIK)');
  console.log('====================================================================');

  checkNodeVersion();
  const envCfg = await setupEnvInteractive();
  installDependencies();
  await withPortableMariaDB(envCfg, async () => {
    await runDatabaseMigration(envCfg);
    verifySyntax();
  });

  const port = envCfg.PORT || '3000';
  const basePath = envCfg.BASE_PATH || '/wa-api';
  console.log('\n====================================================================');
  console.log(' ✅ INSTALASI & MIGRASI BERHASIL!');
  console.log('====================================================================');
  console.log(` 1. Jalankan server : npm start  (atau: pm2 start npm --name wa-api -- start)`);
  console.log(` 2. Buka Web Admin  : http://localhost:${port}${basePath}/admin/chatbot`);
  console.log(' 3. Login Admin     : Gunakan kredensial login yang tersimpan di konfigurasi lingkungan aplikasi');
  console.log('====================================================================\n');
}

if (require.main === module) {
  main().catch((err) => {
    logErr('Terjadi kesalahan saat instalasi: ' + err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  logInfo,
  logOk,
  logWarn,
  logErr,
  checkNodeVersion,
  parseEnvFile,
  isPlaceholderValue,
  needsGeneratedValue,
  prepareInstallEnv,
  writeEnvFile,
  askQuestion,
  setupEnvInteractive,
  installDependencies,
  quoteMysqlIdentifier,
  parseDatabasePort,
  verifyRequiredTables,
  requiredDatabaseTables: REQUIRED_DATABASE_TABLES,
  requiredDatabaseColumns: REQUIRED_DATABASE_COLUMNS,
  runDatabaseMigration,
  collectApplicationJsFiles,
  verifySyntax,
  main
};
