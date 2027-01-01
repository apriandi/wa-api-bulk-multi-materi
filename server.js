'use strict';

// ============================================================================
// FILTER LOG NOISE BAILEYS
// ============================================================================
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

const NOISY_PATTERNS = [
  'Closing session',
  'Closing open session',
  'SessionEntry',
  '_chains',
  'Bad MAC',
  'Session error',
  'Failed to decrypt message'
];

console.log = function (...args) {
  const msg = args.map((a) => String(a)).join(' ');
  if (NOISY_PATTERNS.some((p) => msg.includes(p))) return;
  originalConsoleLog.apply(console, args);
};
console.error = function (...args) {
  const msg = args.map((a) => String(a)).join(' ');
  if (NOISY_PATTERNS.some((p) => msg.includes(p))) return;
  originalConsoleError.apply(console, args);
};
console.warn = function (...args) {
  const msg = args.map((a) => String(a)).join(' ');
  if (NOISY_PATTERNS.some((p) => msg.includes(p))) return;
  originalConsoleWarn.apply(console, args);
};

require('dotenv').config(process.env.ENV_FILE ? { path: process.env.ENV_FILE } : undefined);

// ============================================================================
// OPSI STARTUP APLIKASI (WHATSAPP & MYSQL)
// ============================================================================
const CLI_ARGS = new Set(process.argv.slice(2));

const STARTUP_OPTIONS = {
  // Default: false -> Server menyala TANPA menghubungkan WhatsApp meski folder auth/ valid.
  // Ubah ke true, atau set WA_AUTO_START=true di .env, atau jalankan `node server.js --with-wa`
  // untuk mengaktifkan auto-connect WhatsApp saat startup.
  autoStartWA: CLI_ARGS.has('--no-wa')
    ? false
    : CLI_ARGS.has('--with-wa')
    ? true
    : String(process.env.WA_AUTO_START || 'false').toLowerCase() === 'true',

  // Default: false -> Jika MySQL offline saat startup, server tetap lanjut jalan dan menunggu
  // tombol "Start / Konek MySQL" di Web Admin (set true / DB_AUTO_RECONNECT=true untuk auto-retry).
  dbAutoReconnect: CLI_ARGS.has('--db-auto-reconnect')
    ? true
    : String(process.env.DB_AUTO_RECONNECT || 'false').toLowerCase() === 'true'
};

// ============================================================================
// IMPORT DEPENDENCIES & MODUL INTERNAL
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const express = require('express');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const csurf = require('csurf');
const { rateLimit } = require('express-rate-limit');
const multer = require('multer');
const P = require('pino');
const axios = require('axios');
const mime = require('mime-types');

const db = require('./inc/db');
const ConnectionRetry = require('./modules/connection_retry');
const { createSystemAlerts } = require('./modules/system_alerts');
const dbInit = require('./inc/db_init');
let verifyDatabaseSchema = dbInit.verifyDatabaseSchema;
let syncAdminCredentials = dbInit.syncAdminCredentials;
let renderAdminLayout = require('./inc/admin_layout');
let { escapeHtml } = renderAdminLayout;

let chatbot = require('./modules/chatbot');
let geminiRag = require('./modules/gemini_rag');
let chatRealtime = require('./modules/chat_realtime');
const { createOfflineMessageBatcher } = require('./modules/offline_message_batch');


// Baileys dynamic loader (CommonJS & ESM compatible)
let makeWASocket;
let useMultiFileAuthState;
let DisconnectReason;
let fetchLatestBaileysVersion;
let Browsers;

async function loadBaileysModule() {
  try {
    const baileys = require('@whiskeysockets/baileys');
    makeWASocket = baileys.default || baileys.makeWASocket;
    useMultiFileAuthState = baileys.useMultiFileAuthState;
    DisconnectReason = baileys.DisconnectReason;
    fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
    Browsers = baileys.Browsers;
  } catch (_) {
    const baileys = await import('@whiskeysockets/baileys');
    makeWASocket = baileys.default || baileys.makeWASocket;
    useMultiFileAuthState = baileys.useMultiFileAuthState;
    DisconnectReason = baileys.DisconnectReason;
    fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
    Browsers = baileys.Browsers;
  }
}

// ============================================================================
// KONFIGURASI DIREKTORI & KONSTANTA
// ============================================================================
const PORT = Number(process.env.PORT || 3000);
const BASE_PATH = (process.env.BASE_PATH || '/wa-api').replace(/\/$/, '');
const DESKTOP_USER_DATA_DIR = String(process.env.WA_DESKTOP_USER_DATA || '').trim();
const AUTH_DIR = DESKTOP_USER_DATA_DIR
  ? path.join(DESKTOP_USER_DATA_DIR, 'auth')
  : path.join(__dirname, 'auth');
const LEGACY_PACKAGED_AUTH_DIR = DESKTOP_USER_DATA_DIR ? path.join(__dirname, 'auth') : '';
if (DESKTOP_USER_DATA_DIR && !fs.existsSync(AUTH_DIR) && LEGACY_PACKAGED_AUTH_DIR && fs.existsSync(LEGACY_PACKAGED_AUTH_DIR)) {
  try {
    fs.cpSync(LEGACY_PACKAGED_AUTH_DIR, AUTH_DIR, { recursive: true });
  } catch (authMigrationError) {
    console.warn('[AUTH MIGRATION WARN] Gagal memindahkan folder auth lama:', authMigrationError.message);
  }
}
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const LOG_DIR = path.join(__dirname, 'logs');
const PDF_DIR = geminiRag.PDF_DIR || path.join(__dirname, 'peraturan_pdf');
const systemAlerts = createSystemAlerts({
  cachePath: path.join(AUTH_DIR, 'system-alert-settings.json'),
  keyPath: path.join(AUTH_DIR, 'system-alert-settings.key')
});
const SERVER_START_TIME = Date.now();
const SINGLE_DELAY = Number(process.env.SINGLE_DELAY_MS || 2200);
const HOURLY_LIMIT = Number(process.env.HOURLY_LIMIT || 120);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const dir of [AUTH_DIR, UPLOADS_DIR, LOG_DIR, PDF_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function log(...args) {
  const now = new Date();
  const ts = now.toISOString();
  const formatted = args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object' && a !== null) {
        try {
          return JSON.stringify(a);
        } catch (_) {
          return String(a);
        }
      }
      return String(a);
    })
    .join(' ');
  const line = `[${ts}] ${formatted}`;
  originalConsoleLog(line);

  const day = ts.slice(0, 10);
  const logFile = path.join(LOG_DIR, `wa-${day}.log`);
  fs.appendFile(logFile, line + '\n', () => {});
}

// ============================================================================
// SINGLE INSTANCE LOCK (MYSQL)
// ============================================================================
let instanceLockConn = null;
let lockAcquired = false;
const LOCK_NAME = 'WA_API_SINGLE_INSTANCE';

async function acquireSingleInstanceLock() {
  if (lockAcquired && instanceLockConn) return true;
  try {
    const pool = db.raw || db;
    if (typeof pool.getConnection !== 'function') return true;
    instanceLockConn = await pool.getConnection();
    instanceLockConn.on('error', (err) => {
      log('[LOCK CONN ERROR]', err.message);
      lockAcquired = false;
      instanceLockConn = null;
    });
    const [[row]] = await instanceLockConn.query('SELECT GET_LOCK(?, 0) AS gotLock', [LOCK_NAME]);
    if (row && Number(row.gotLock) === 1) {
      lockAcquired = true;
      log('🔒 Single-instance MySQL lock berhasil diperoleh.');
      return true;
    }
    instanceLockConn.release();
    instanceLockConn = null;
    return false;
  } catch (err) {
    log('[LOCK WARN] Gagal mengecek MySQL lock, lanjut startup:', err.message);
    return true;
  }
}

// ============================================================================
// STATE GLOBAL MYSQL DATABASE & MONITORING
// ============================================================================
let dbReady = false;
let dbConnecting = false;
let dbInitialized = false;
let dbStatus = 'OFFLINE'; // 'CONNECTED' | 'CONNECTING' | 'OFFLINE' | 'DISCONNECTED'
let dbLastError = null;
let dbLastCheckedAt = null;
let dbConnectedSince = null;
let dbLatencyMs = null;
let dbServerVersion = null;
let dbAutoReconnect = STARTUP_OPTIONS.dbAutoReconnect;
const dbRetryPolicy = new ConnectionRetry(20);

async function notifyEmailAdmin(subject, details) {
  try {
    await systemAlerts.sendConnectionAlert(subject, details);
    log('[SYSTEM ALERT] Notifikasi email berhasil dikirim:', subject);
  } catch (err) {
    log('[SYSTEM ALERT WARN] Gagal mengirim email admin:', err.message);
  }
}

async function notifyDatabaseRetryExhausted(errorMessage) {
  const details = `Koneksi database MySQL gagal setelah ${dbRetryPolicy.maxAttempts} percobaan otomatis.\nError terakhir: ${errorMessage}\nRetry otomatis dihentikan untuk mencegah log berulang.`;
  const config = systemAlerts.getSettings();
  if (waReady && config.adminWa) {
    try {
      await sendWAMessage(config.adminWa, `🚨 PajakBot: koneksi database gagal setelah ${dbRetryPolicy.maxAttempts} percobaan. Retry otomatis dihentikan.\nError: ${errorMessage}`);
      log('[SYSTEM ALERT] Notifikasi DB terkirim melalui WhatsApp admin.');
    } catch (err) {
      log('[SYSTEM ALERT WARN] Pengiriman WhatsApp admin gagal:', err.message);
    }
  }
  await notifyEmailAdmin('PajakBot: koneksi database terputus', details);
}

function getDbPoolMetrics() {
  try {
    const rawPool = (db.raw || db).pool;
    if (!rawPool) return { total: 0, free: 0, active: 0, queued: 0 };
    const total = Array.isArray(rawPool._allConnections) ? rawPool._allConnections.length : 0;
    const free = Array.isArray(rawPool._freeConnections) ? rawPool._freeConnections.length : 0;
    const queued = Array.isArray(rawPool._connectionQueue) ? rawPool._connectionQueue.length : 0;
    return {
      total,
      free,
      active: Math.max(0, total - free),
      queued
    };
  } catch (_) {
    return { total: 0, free: 0, active: 0, queued: 0 };
  }
}

function getDbState() {
  return {
    dbReady,
    dbConnecting,
    dbInitialized,
    status: dbStatus,
    host: process.env.DB_HOST || '',
    port: Number(process.env.DB_PORT || 0),
    database: process.env.DB_NAME || '',
    user: process.env.DB_USER || '',
    latencyMs: dbLatencyMs,
    serverVersion: dbServerVersion,
    lastError: dbLastError,
    lastCheckedAt: dbLastCheckedAt,
    connectedSince: dbConnectedSince,
    autoReconnect: dbAutoReconnect,
    reconnectAttempts: dbRetryPolicy.getState().attempts,
    maxReconnectAttempts: dbRetryPolicy.maxAttempts,
    retryExhausted: dbRetryPolicy.getState().exhausted,
    pool: getDbPoolMetrics()
  };
}

async function connectDatabase(source = 'manual') {
  if (dbConnecting) return getDbState();
  dbConnecting = true;
  dbStatus = 'CONNECTING';
  const t0 = Date.now();

  try {
    const [[verRow]] = await db.query('SELECT VERSION() AS ver');
    dbLatencyMs = Date.now() - t0;
    dbServerVersion = verRow?.ver || 'MySQL';
    dbLastCheckedAt = new Date().toISOString();

    const gotLock = await acquireSingleInstanceLock();
    if (!gotLock) {
      throw new Error('Instance server lain sedang memegang MySQL Lock aktif.');
    }

    if (!dbInitialized) {
      await verifyDatabaseSchema(db);
      try {
        await db.query("UPDATE wa_bulk_queue SET status = 'pending' WHERE status = 'processing'");
      } catch (err) {
        console.warn('⚠️ Gagal memperbarui status bulk queue:', err.message);
      }
      await reloadChatbotKnowledge();
      dbInitialized = true;
      log('✅ Skema database terverifikasi & Knowledge Base berhasil dimuat.');
    }

    try {
      await systemAlerts.loadSettingsFromDb(db);
    } catch (alertConfigErr) {
      log('[SYSTEM ALERTS WARN] Gagal memuat konfigurasi notifikasi dari database:', alertConfigErr.message);
    }
	dbReady = true;
	
    dbStatus = 'CONNECTED';
    dbRetryPolicy.reset();
    dbLastError = null;
    if (!dbConnectedSince) dbConnectedSince = dbLastCheckedAt;
    log(`✅ MySQL Terhubung (${source}) — ${dbServerVersion} (${dbLatencyMs} ms)`);
	syncChatbotRuntimeContext();
    tryStartWorker();
  } catch (err) {
    dbReady = false;
    dbStatus = 'OFFLINE';
    dbLastError = err.message;
    dbConnectedSince = null;
    dbLatencyMs = null;
    dbLastCheckedAt = new Date().toISOString();
    log(`[DB OFFLINE] (${source}) MySQL belum tersedia: ${err.message}`);
  } finally {
    dbConnecting = false;
  }

  return getDbState();
}

function disconnectDatabaseManual() {
  dbAutoReconnect = false;
  dbRetryPolicy.reset();
  dbReady = false;
  dbStatus = 'DISCONNECTED';
  dbConnectedSince = null;
  dbLatencyMs = null;
  dbLastCheckedAt = new Date().toISOString();
  workerGeneration++;
  workerRunning = false;
  log('⏸️ Koneksi MySQL diputus/dijeda secara manual oleh Admin.');
  return getDbState();
}

// ============================================================================
// STATE GLOBAL WHATSAPP, WORKER, & MESSAGE STORE
// ============================================================================
let sock = null;
let waAutoStart = STARTUP_OPTIONS.autoStartWA;
let waManuallyStopped = !STARTUP_OPTIONS.autoStartWA;
let waReady = false;
let waStarting = false;
let waConnecting = false;
let waLoggedOut = false;
let qrCode = null;
let qrTimestamp = null;
let connectedNumber = null;
let connectedName = null;
let reconnectTimer = null;
const waRetryPolicy = new ConnectionRetry(20);
let waRetryStopped = false;

function scheduleWAReconnect(delayMs) {
  if (waManuallyStopped || waRetryStopped || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWA(true);
  }, delayMs);
}

function handleWAReconnectFailure(isRetry, errorMessage) {
  if (!isRetry) {
    scheduleWAReconnect(4000);
    return;
  }
  const retry = waRetryPolicy.recordFailure();
  log(`[WA RECONNECT] Percobaan ${retry.attempts}/${waRetryPolicy.maxAttempts} gagal.`);
  if (retry.exhausted) {
    waRetryStopped = true;
    log('[WA RECONNECT] Batas retry tercapai; percobaan otomatis dihentikan.');
    void notifyEmailAdmin(
      'PajakBot: WhatsApp terputus',
      `Koneksi WhatsApp gagal setelah ${waRetryPolicy.maxAttempts} percobaan otomatis.\nError terakhir: ${errorMessage}\nRetry otomatis dihentikan untuk mencegah log berulang.`
    );
    return;
  }
  scheduleWAReconnect(4000);
}

let workerRunning = false;
let workerManuallyStopped = false;
let currentJobId = null;
let hourlyCounter = 0;
let hourlyWindowStart = Date.now();
let lastSend = 0;

const phoneToJidMap = new Map();
const knownContactsCache = new Map();
const messageStore = Object.create(null);
const pendingOfflineBotMessages = new Map();
let incomingUpsertPromise = Promise.resolve();
let pendingIncomingUpsertBatches = 0;
const offlineMessageBatcher = createOfflineMessageBatcher({
  delayMs: 10000,
  onMessage: dispatchOfflineBotMessage,
  onError: (err, phone) => console.error(`[WA OFFLINE BOT ERROR] ${phone}: ${err.message}`)
});

function hasValidAuthSession() {
  try {
    const credsFile = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsFile)) return false;
    const stat = fs.statSync(credsFile);
    if (!stat.isFile() || stat.size < 50) return false;
    const parsed = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    return Boolean(parsed && (parsed.me || parsed.noiseKey || parsed.signedIdentityKey));
  } catch (_) {
    return false;
  }
}

function getWaStatusLabel() {
  if (waReady) return 'CONNECTED';
  if (waLoggedOut) return 'LOGGED_OUT';
  if (qrCode) return 'WAITING_QR';
  if (waConnecting || waStarting) return 'CONNECTING';
  if (waManuallyStopped) return 'STANDBY_MANUAL';
  return 'DISCONNECTED';
}

function normalizeIndoPhone(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (str.endsWith('@lid') || str.endsWith('@s.whatsapp.net') || str.endsWith('@g.us')) {
    return str.replace(/:\d+(?=@)/, '');
  }
  let digits = str.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  } else if (digits.startsWith('8') && digits.length >= 9 && digits.length <= 13) {
    digits = '62' + digits;
  }
  return digits;
}

function rememberSenderJid(key, jid) {
  if (!key || !jid) return;
  if (phoneToJidMap.size > 15000) phoneToJidMap.clear();
  phoneToJidMap.set(String(key), String(jid).replace(/:\d+(?=@)/, ''));
}

function pushMessageToStore(phone, text, fromMe = false) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!clean) return;
  if (!messageStore[clean]) messageStore[clean] = [];
  messageStore[clean].push({
    phone: clean,
    message: String(text || ''),
    fromMe: Boolean(fromMe),
    time: new Date().toISOString()
  });
  if (messageStore[clean].length > 200) {
    messageStore[clean] = messageStore[clean].slice(-200);
  }
}

async function saveChatSession(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!clean || !Array.isArray(messageStore[clean]) || messageStore[clean].length === 0) return;

  const msgs = messageStore[clean].splice(0);
  delete messageStore[clean];

  if (!dbReady) {
    messageStore[clean] = msgs;
    return;
  }

  try {
    const startedAt = new Date(msgs[0].time);
    const endedAt = new Date(msgs[msgs.length - 1].time);
    const [res] = await db.query(
      'INSERT INTO wa_chat_sessions (phone, started_at, ended_at, total_messages) VALUES (?, ?, ?, ?)',
      [clean, startedAt, endedAt, msgs.length]
    );
    const sessionId = res.insertId;
    const values = msgs.map((m) => [
      sessionId,
      clean,
      m.message,
      m.fromMe ? 1 : 0,
      new Date(m.time)
    ]);
    await db.query(
      'INSERT INTO wa_chat_messages (session_id, phone, message, from_me, message_time) VALUES ?',
      [values]
    );
  } catch (err) {
    if (!messageStore[clean]) messageStore[clean] = [];
    messageStore[clean].unshift(...msgs);
    log('[SAVE SESSION ERROR]', err.message);
  }
}

async function singleSendDelay() {
  const jitterDelay = SINGLE_DELAY + Math.floor(Math.random() * 1200) - 300;
  const diff = Date.now() - lastSend;
  if (diff < jitterDelay) {
    await sleep(jitterDelay - diff);
  }
  lastSend = Date.now();
}

function extractIncomingText(messageObj) {
  if (!messageObj || typeof messageObj !== 'object') return '';
  const inner =
    messageObj.ephemeralMessage?.message ||
    messageObj.viewOnceMessage?.message ||
    messageObj.viewOnceMessageV2?.message ||
    messageObj.viewOnceMessageV2Extension?.message ||
    messageObj.documentWithCaptionMessage?.message ||
    messageObj;

  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    inner.buttonsResponseMessage?.selectedDisplayText ||
    inner.listResponseMessage?.title ||
    ''
  );
}

// ============================================================================
// SAFE ADAPTERS UNTUK MODULES/CHATBOT.JS & MODULES/GEMINI_RAG.JS
// ============================================================================
async function reloadChatbotKnowledge() {
  const fn =
    chatbot.reloadKnowledge ||
    chatbot.loadKnowledge ||
    chatbot.reload ||
    chatbot.refreshKnowledge ||
    chatbot.init;

  if (typeof fn === 'function') {
    return await fn.call(chatbot, db);
  }
  log('[CHATBOT] Peringatan: Fungsi reloadKnowledge/loadKnowledge tidak ditemukan di modules/chatbot.js');
}

function reloadGeminiRagModule() {
  const ragPath = require.resolve('./modules/gemini_rag');
  delete require.cache[ragPath];
  geminiRag = require('./modules/gemini_rag');
  log('♻️ Modul gemini_rag.js berhasil di-reload otomatis');
}

function syncChatbotRuntimeContext() {
  if (typeof chatbot.registerRuntimeContext === 'function') {
    chatbot.registerRuntimeContext({
      sock,
      sendWAMessage,
      waReady,
      db: dbReady ? db : null
    });
  }
}

async function reloadChatbotModule() {
  reloadGeminiRagModule();
  const prevState = typeof chatbot.getState === 'function' ? chatbot.getState() : { enabled: true };
  const modulePath = require.resolve('./modules/chatbot');
  delete require.cache[modulePath];
  chatbot = require('./modules/chatbot');
  if (typeof chatbot.restoreState === 'function') {
    chatbot.restoreState(prevState);
  } else if (typeof chatbot.start === 'function' && prevState.enabled) {
    chatbot.start();
  }
  syncChatbotRuntimeContext();
  if (dbReady) {
    await reloadChatbotKnowledge();
  }
  log('♻️ Modul chatbot.js & gemini_rag.js berhasil di-reload tanpa memutus WA');
}

// ============================================================================
// HELPER RESOLVE JID, SEND WA, LOGGING & WEBHOOK
// ============================================================================
async function resolveTargetJid(rawTarget) {
  const normalized = normalizeIndoPhone(rawTarget);
  if (!normalized) throw new Error('Nomor atau JID tujuan tidak valid');

  if (
    normalized.endsWith('@lid') ||
    normalized.endsWith('@s.whatsapp.net') ||
    normalized.endsWith('@g.us')
  ) {
    return normalized.replace(/:\d+(?=@)/, '');
  }

  if (phoneToJidMap.has(normalized)) {
    return phoneToJidMap.get(normalized);
  }

  if (typeof chatbot.getActiveSessions === 'function') {
    const sessions = chatbot.getActiveSessions();
    if (sessions && sessions[normalized]?.jid) {
      return String(sessions[normalized].jid).replace(/:\d+(?=@)/, '');
    }
  }

  if (sock && typeof sock.onWhatsApp === 'function') {
    try {
      const [waCheck] = await Promise.race([
        sock.onWhatsApp(normalized),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Timeout cek nomor WhatsApp')), 12000)
        )
      ]);
      if (waCheck && waCheck.exists && waCheck.jid) {
        rememberSenderJid(normalized, waCheck.jid);
        return waCheck.jid.replace(/:\d+(?=@)/, '');
      }
    } catch (err) {
      console.warn('Gagal mengecek nomor di WhatsApp:', err.message);
    }
  }

  if (/^\d{14,16}$/.test(normalized)) {
    return `${normalized}@lid`;
  }

  return `${normalized}@s.whatsapp.net`;
}

async function sendWAMessage(jid, message, fileData = null, replyContext = null) {
  if (!waReady || waConnecting || !sock) {
    throw new Error('WhatsApp belum terhubung (' + getWaStatusLabel() + ')');
  }

  const targetJid = await resolveTargetJid(jid);
  const resolvedUploadsRoot = path.resolve(UPLOADS_DIR);
  let lastSentResult = null;

  try {
    if (fileData) {
      let paths = [];
      if (typeof fileData === 'string' && fileData.trim().startsWith('[')) {
        try {
          const parsed = JSON.parse(fileData);
          paths = Array.isArray(parsed) ? parsed : [fileData];
        } catch (_) {
          paths = [fileData];
        }
      } else if (Array.isArray(fileData)) {
        paths = fileData;
      } else {
        paths = [fileData];
      }

for (let i = 0; i < paths.length; i++) {
        const filePath = String(paths[i] || '').trim();
        if (!filePath) continue;

        const resolvedPath = path.resolve(filePath);
        const relPath = path.relative(resolvedUploadsRoot, resolvedPath);
        if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath) || !fs.existsSync(resolvedPath)) {
          continue;
        }

        const ext = path.extname(resolvedPath).toLowerCase();
        const fileName = path.basename(resolvedPath);
        const caption = i === 0 ? String(message || '') : '';
        const fileBuffer = fs.readFileSync(resolvedPath);
        const detectedMime = mime.lookup(resolvedPath) || 'application/octet-stream';

        let mediaPayload;
        if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
          mediaPayload = { image: fileBuffer, caption };
        } else if (['.mp4', '.mov', '.3gp'].includes(ext)) {
          mediaPayload = { video: fileBuffer, caption };
        } else if (['.mp3', '.ogg', '.m4a', '.aac'].includes(ext)) {
          mediaPayload = {
            audio: fileBuffer,
            mimetype: ext === '.ogg' ? 'audio/ogg; codecs=opus' : detectedMime
          };
        } else {
          mediaPayload = {
            document: fileBuffer,
            fileName,
            mimetype: detectedMime,
            caption
          };
        }

        const mediaSendOptions = replyContext?.waMsgId
          ? { quoted: { key: { remoteJid: targetJid, fromMe: false, id: String(replyContext.waMsgId) }, message: { conversation: String(replyContext.text || '') } } }
          : undefined;
        lastSentResult = await Promise.race([
          sock.sendMessage(targetJid, mediaPayload, mediaSendOptions),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Timeout kirim media WhatsApp')), 35000)
          )
        ]);

        await sleep(1000);
      }

      if (!lastSentResult) {
        throw new Error('File lampiran tidak ditemukan atau path tidak valid.');
      }

      return lastSentResult;
    } else {
      const textSendOptions = replyContext?.waMsgId
        ? { quoted: { key: { remoteJid: targetJid, fromMe: false, id: String(replyContext.waMsgId) }, message: { conversation: String(replyContext.text || '') } } }
        : undefined;
      return await Promise.race([
        sock.sendMessage(targetJid, { text: String(message || '') }, textSendOptions),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Timeout kirim pesan WhatsApp')), 25000)
        )
      ]);
    }
  } catch (err) {
    log('[SEND WA ERROR]', err.message);
    throw err;
  }
}

// ============================================================================
// HELPER TYPING INDICATOR (BAILEYS V6/V7 + @LID SYNC + KEEP-ALIVE LOOP)
// ============================================================================
async function sendTyping(jid, state = 'composing', rawMsgJid = null) {
  if (!waReady || !sock || !jid) return;
  try {
    const targetJid = await resolveTargetJid(jid);
    const jidsToNotify = new Set([targetJid]);
    if (rawMsgJid && typeof rawMsgJid === 'string') {
      jidsToNotify.add(rawMsgJid.replace(/:\d+(?=@)/, ''));
    }

    for (const destJid of jidsToNotify) {
      if (state === 'composing') {
        await sock.presenceSubscribe(destJid).catch(() => {});
        await sock.sendPresenceUpdate('available', destJid).catch(() => {});
      }
      await sock.sendPresenceUpdate(state, destJid).catch(() => {});
    }
  } catch (e) {
    log('[TYPING ERROR] ' + e.message);
  }
}

function startTypingLoop(jid, rawMsgJid = null) {
  let stopped = false;
  void sendTyping(jid, 'composing', rawMsgJid);

  const timer = setInterval(() => {
    if (stopped) return;
    void sendTyping(jid, 'composing', rawMsgJid);
  }, 3500);

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await sendTyping(jid, 'paused', rawMsgJid);
    }
  };
}

async function sendReaction(jid, waMsgId, emoji = '❤️', fromMe = false) {
  if (!waReady || !sock || !jid || !waMsgId) return;
  try {
    const targetJid = await resolveTargetJid(jid);
    await sock.sendMessage(targetJid, {
      react: {
        text: String(emoji || ''),
        key: {
          remoteJid: targetJid,
          fromMe: Boolean(fromMe),
          id: String(waMsgId)
        }
      }
    });
  } catch (e) {
    log('[REACTION ERROR] ' + e.message);
  }
}

async function logChatMessage(phone, direction, message, source = null, topicCode = 'general') {
  if (!dbReady) return;
  try {
    await db.query(
      'INSERT INTO chatbot_chat_logs (phone, direction, message, source, topic_code) VALUES (?, ?, ?, ?, ?)',
      [String(phone || ''), direction, String(message || ''), source, topicCode || 'general']
    );
  } catch (e) {
    console.warn('[DB LOG ERROR] Failed to log chat message:', e.message);
  }
}

async function logOutboxMessage(phone, message, channel = 'web', status = 'SENT', errorMsg = null) {
  if (!dbReady) return;
  try {
    await db.query(
      'INSERT INTO wa_outbox_logs (phone, message, channel, status, error_msg) VALUES (?, ?, ?, ?, ?)',
      [String(phone || ''), String(message || ''), channel, status, errorMsg]
    );
  } catch (e) {
    console.warn('[DB LOG OUTBOX ERROR] Failed to log outbox message:', e.message);
  }
}

function formatWebhookEndpoint(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const safePath = url.pathname
      .split('/')
      .map((segment) => segment.length >= 16 ? '[REDACTED]' : segment)
      .join('/');
    return `${url.origin}${safePath}`;
  } catch {
    return '[invalid webhook URL]';
  }
}

function isSelfSendEndpoint(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback =
      hostname === 'localhost' ||
      hostname === '::1' ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname);
    const urlPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const path = url.pathname.replace(/\/+$/, '');

    return (
      isLoopback &&
      urlPort === PORT &&
      path === `${BASE_PATH}/api/send`
    );
  } catch {
    return false;
  }
}

function formatWebhookResponse(data) {
  if (data == null) return '';
  let text;
  try {
    text = typeof data === 'string' ? data : JSON.stringify(data);
  } catch {
    text = String(data);
  }
  return String(text)
    .replace(/("(?:authorization|access[_-]?token|api[_-]?key|secret|password|token)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/\b(authorization|access[_-]?token|api[_-]?key|secret|password|token)\b(\s*[:=]\s*)["']?[^,\s"'&}]+/gi, '$1$2[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => formatWebhookEndpoint(url))
    .replace(/\s+/g, ' ')
    .slice(0, 500);
}

let lastWarnedSelfWebhookUrl = '';

async function forwardToWebhook(payload) {
  if (!dbReady) return;
  let rows;
  try {
    [rows] = await db.query(
      "SELECT setting_key, setting_value FROM chatbot_settings WHERE setting_key IN ('webhook_enabled', 'webhook_url')"
    );
  } catch (e) {
    console.warn('[WEBHOOK CONFIG ERROR] Failed to load webhook settings:', e.message);
    return;
  }

  const cfg = {};
  for (const r of rows) cfg[r.setting_key] = r.setting_value;
  if (cfg.webhook_enabled !== '1' || !cfg.webhook_url || !/^https?:\/\//i.test(cfg.webhook_url)) return;

  if (isSelfSendEndpoint(cfg.webhook_url)) {
    if (cfg.webhook_url !== lastWarnedSelfWebhookUrl) {
      console.warn(
        `[WEBHOOK CONFIG ERROR] ${formatWebhookEndpoint(cfg.webhook_url)} is this app's WhatsApp send API, not an incoming-event receiver. Set webhook_url to a real event receiver or disable webhook_enabled.`
      );
      lastWarnedSelfWebhookUrl = cfg.webhook_url;
    }
    return;
  }
  lastWarnedSelfWebhookUrl = '';

  const endpoint = formatWebhookEndpoint(cfg.webhook_url);
  try {
    await axios.post(cfg.webhook_url, payload, { timeout: 8000 });
  } catch (e) {
    const response = e.response;
    if (response) {
      const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
      const reason = formatWebhookResponse(response.data) || e.message || 'No response details';
      console.warn(`[WEBHOOK ERROR] POST ${endpoint} returned ${status}: ${reason}`);
      return;
    }

    const reason = formatWebhookResponse(e.message) || String(e);
    console.warn(`[WEBHOOK ERROR] POST ${endpoint} failed (${e.code || 'UNKNOWN'}): ${reason}`);
  }
}

async function recordContactIfNew(cleanLid, cleanPhone, pushName) {
  if (!cleanPhone || !dbReady) return;
  const cacheKey = `${cleanLid || ''}_${cleanPhone}`;
  const cleanPushName = String(pushName || '').trim();
  if (knownContactsCache.has(cacheKey) &&
      (!cleanPushName || knownContactsCache.get(cacheKey) === cleanPushName)) return;

  try {
    const name = cleanPushName || 'WhatsApp User';
    const [rows] = await db.query(
      'SELECT id FROM wa_contacts WHERE lid = ? OR phone = ? LIMIT 1',
      [cleanLid || null, cleanPhone]
    );

    if (!rows.length) {
      await db.query(
        `INSERT INTO wa_contacts (lid, phone, name, push_name, is_whatsapp, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, NOW(), NOW())`,
        [cleanLid || null, cleanPhone, name, pushName || null]
      );
      log('CONTACT INSERTED: ' + cleanPhone);
    } else if (cleanPushName) {
      await db.query(
        `UPDATE wa_contacts
         SET name = CASE
               WHEN name IS NULL OR TRIM(name) = '' OR name = 'WhatsApp User' THEN ?
               ELSE name
             END,
             push_name = COALESCE(?, push_name),
             lid = COALESCE(?, lid),
             updated_at = NOW()
         WHERE id = ?`,
        [cleanPushName, cleanPushName, cleanLid || null, rows[0].id]
      );
    }

    if (knownContactsCache.size > 10000) knownContactsCache.clear();
    knownContactsCache.set(cacheKey, cleanPushName);
  } catch (err) {
    console.warn('Gagal menyimpan atau memperbarui kontak:', err.message);
  }
}

async function sendWhatsAppText(phone, text, channel = 'api', fileData = null) {
  const cleanPhone = normalizeIndoPhone(phone);
  if (!cleanPhone) throw new Error('Nomor tujuan tidak valid');

  if (!waReady || waConnecting || !sock) {
    await logOutboxMessage(cleanPhone, text, channel, 'FAILED', `WA Status: ${getWaStatusLabel()}`);
    throw new Error(`WhatsApp belum terhubung (${getWaStatusLabel()})`);
  }

  try {
    await sendWAMessage(cleanPhone, text, fileData);
    await logOutboxMessage(cleanPhone, text, channel, 'SENT', null);
    return cleanPhone;
  } catch (err) {
    await logOutboxMessage(cleanPhone, text, channel, 'FAILED', err.message);
    throw err;
  }
}

// ============================================================================
// WHATSAPP CONNECTION & PARALLEL AUTOBOT LISTENER
// ============================================================================
async function handleSingleIncomingUpsert(msg) {
  try {
    if (!msg || !msg.message || msg.key?.fromMe) return null;

    const jid = msg.key.remoteJid;
    if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return null;

    let effectiveJid =
      jid.endsWith('@lid') && msg.key.remoteJidAlt ? msg.key.remoteJidAlt : jid;

    if (effectiveJid.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const mappedPn = await sock.signalRepository.lidMapping.getPNForLID(effectiveJid);
        const cleanPn = String(mappedPn || '').split('@')[0].split(':')[0].replace(/\D/g, '');
        if (cleanPn) effectiveJid = `${cleanPn}@s.whatsapp.net`;
      } catch (err) {
        console.warn('Gagal memetakan LID ke PN:', err.message);
      }
    }

    const rawPhone = msg.key.participant
      ? msg.key.participant.split('@')[0]
      : effectiveJid.split('@')[0];
    const rawLid = jid.split('@')[0].split(':')[0];
    const cleanDigits = String(rawPhone).split(':')[0].replace(/\D/g, '');
    const cleanLid = String(rawLid).replace(/\D/g, '');
    if (!cleanDigits) return null;

    const senderIdentifier = effectiveJid.endsWith('@lid')
      ? `${cleanDigits}@lid`
      : cleanDigits;

    rememberSenderJid(cleanDigits, effectiveJid);
    rememberSenderJid(senderIdentifier, effectiveJid);
    if (cleanLid) rememberSenderJid(cleanLid, jid);

    await recordContactIfNew(cleanLid, cleanDigits, msg.pushName || null);

    const incomingRes = await chatRealtime.processIncomingWaMessage({
      sock,
      msg,
      db: dbReady ? db : null,
      uploadsDir: UPLOADS_DIR,
      basePath: BASE_PATH,
      normalizeIndoPhone: () => senderIdentifier
    });

    if (!incomingRes) return null;
    if (incomingRes.duplicate) {
      return { phone: cleanDigits, botCandidate: null };
    }

    const text = String(incomingRes.saved?.message || extractIncomingText(msg.message) || '').trim();
    if (text) {
      log(`[WA IN] (${senderIdentifier}) ${text.slice(0, 150)}`);
      pushMessageToStore(cleanDigits, text, false);

      forwardToWebhook({
        event: 'message.received',
        phone: senderIdentifier,
        pushName: msg.pushName || '',
        message: text,
        msgType: incomingRes.saved?.msg_type || 'text',
        mediaUrl: incomingRes.saved?.media_url || null,
        timestamp: new Date().toISOString()
      }).catch((err) => log('[WEBHOOK ERROR] ' + err.message));
    }

    const botCandidate = incomingRes.handledAsMediaOnly || !text
      ? null
      : { msg, jid, effectiveJid, cleanDigits, senderIdentifier, text };
    return { phone: cleanDigits, botCandidate };
  } catch (err) {
    log('[CHATBOT ERROR] ' + err.message);
    return null;
  }
}

async function processIncomingBotMessage(candidate) {
  const { msg, jid, effectiveJid, cleanDigits, senderIdentifier, text } = candidate;
  if (typeof chatbot.handleMessage === 'function') {
    await chatbot.handleMessage({
      sock,
      db: dbReady ? db : null,
      sendWAMessage,
      sendTyping,
      sendReaction,
      startTypingLoop,
      sleep,
      msg,
      rawMsgJid: jid,
      extractedText: text,
      waReady,
      workerRunning,
      log,
      onBotReply: async (targetPhone, replyText, meta = {}) => {
        const storeDigits = String(targetPhone || cleanDigits).replace(/\D/g, '');
        if (storeDigits && replyText) pushMessageToStore(storeDigits, replyText, true);
        if (!meta.skipDbLog) {
          await chatRealtime.insertChatRecord(dbReady ? db : null, {
            phone: targetPhone || senderIdentifier,
            direction: 'out',
            message: replyText,
            source: meta.source || 'bot',
            topic_code: meta.topicCode || 'general',
            msg_type: 'text',
            meta: meta.trace ? { trace: meta.trace } : null
          });
        }
      }
    });
  } else if (typeof chatbot.processUserMessage === 'function') {
    const resBot = await chatbot.processUserMessage({
      phone: senderIdentifier,
      text,
      pushName: msg.pushName || '',
      db: dbReady ? db : null
    });
    if (resBot && resBot.reply) {
      await sendTyping(effectiveJid, 'composing', jid);
      await sleep(800);
      await sendTyping(effectiveJid, 'paused', jid);
      await sendWAMessage(effectiveJid, resBot.reply);
      pushMessageToStore(cleanDigits, resBot.reply, true);
      await chatRealtime.insertChatRecord(dbReady ? db : null, {
        phone: senderIdentifier,
        direction: 'out',
        message: resBot.reply,
        source: resBot.source || 'bot',
        topic_code: resBot.topicCode || 'general',
        msg_type: 'text'
      });
    }
  }
}

async function dispatchOfflineBotMessage(candidate, force = false) {
  if (!waReady) {
    pendingOfflineBotMessages.set(candidate.cleanDigits, candidate);
    return;
  }
  if (!force && pendingIncomingUpsertBatches > 0) {
    offlineMessageBatcher.enqueue(candidate.cleanDigits, candidate);
    return;
  }
  pendingOfflineBotMessages.delete(candidate.cleanDigits);
  await processIncomingBotMessage(candidate);
}

function flushPendingOfflineBotMessages() {
  if (!waReady || pendingOfflineBotMessages.size === 0) return;
  const pending = Array.from(pendingOfflineBotMessages.values());
  pendingOfflineBotMessages.clear();
  for (const candidate of pending) {
    processIncomingBotMessage(candidate).catch((err) => {
      log('[WA OFFLINE BOT ERROR] ' + err.message);
    });
  }
}

async function processIncomingUpsertBatch(batch) {
  if (!batch || !['notify', 'append'].includes(batch.type)) return;
  const messages = Array.isArray(batch.messages) ? batch.messages : [];
  const offlineQueueFinished = messages.some(
    (msg) => msg?.key?.remoteJid === 'status@broadcast'
  );
  const candidatesByPhone = new Map();
  const latestByPhone = new Map();

  for (const msg of messages) {
    const result = await handleSingleIncomingUpsert(msg);
    if (!result?.phone) continue;

    if (!candidatesByPhone.has(result.phone)) candidatesByPhone.set(result.phone, []);
    if (result.botCandidate) {
      candidatesByPhone.get(result.phone).push(result.botCandidate);
      latestByPhone.set(result.phone, result.botCandidate);
    } else if (!latestByPhone.has(result.phone)) {
      latestByPhone.set(result.phone, null);
    }
  }

  for (const [phone, candidates] of candidatesByPhone) {
    const latestCandidate = latestByPhone.get(phone) || null;
    if (batch.type === 'append' || !waReady || offlineMessageBatcher.has(phone)) {
      offlineMessageBatcher.enqueue(phone, latestCandidate);
      continue;
    }
    for (const candidate of candidates) {
      await processIncomingBotMessage(candidate);
    }
  }
  if (offlineQueueFinished) offlineMessageBatcher.flushAll();
}
async function startWA(isRetry = false) {
  if (isRetry && waRetryStopped) return;
  if (waStarting) {
    log('WA already starting, skip...');
    return;
  }
  waManuallyStopped = false;
  waStarting = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      if (sock.ws) sock.ws.close();
      await sleep(800);
    } catch (e) {
      log('Socket close error: ' + e.message);
    }
    sock = null;
  }

  try {
    if (!makeWASocket) await loadBaileysModule();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (err) {
      console.warn('Gagal mengambil versi Baileys terbaru, menggunakan default:', err.message);
    }
    waConnecting = true;
    waLoggedOut = false;

    sock = makeWASocket({
      version,
      auth: state,
      logger: P({ level: 'silent' }),
      browser: Browsers ? Browsers.macOS('Desktop') : ['WA-Gateway', 'Chrome', '120.0'],
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrCode = qr;
        qrTimestamp = Date.now();
        waReady = false;
        waConnecting = false;
        log('📱 QR Code baru tersedia. Silakan scan di menu Status & QR.');
      }

      if (connection === 'open') {
        waReady = true;
        waStarting = false;
        waConnecting = false;
        waLoggedOut = false;
        waRetryPolicy.reset();
        waRetryStopped = false;
        qrCode = null;
        qrTimestamp = null;
        const meId = sock?.user?.id || '';
        connectedNumber = String(meId).split(':')[0].split('@')[0];
        connectedName = sock?.user?.name || 'WhatsApp Connected';
        log(`✅ WhatsApp Terhubung: ${connectedNumber} (${connectedName})`);
        flushPendingOfflineBotMessages();
        tryStartWorker();
		
		// ⬇️ TARUH DI SINI
		if (typeof chatbot.registerRuntimeContext === 'function') {
		  chatbot.registerRuntimeContext({
			sock,
			sendWAMessage,
			waReady: true,
			db: dbReady ? db : null
		  });
		}
      }

      if (connection === 'close') {
        waReady = false;
        waStarting = false;
        waConnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === (DisconnectReason?.loggedOut || 401);

        if (waManuallyStopped) {
          log('⏸️ Socket WhatsApp dihentikan manual (folder auth tetap dipertahankan).');
          return;
        }

        if (isLoggedOut) {
          waLoggedOut = true;
          qrCode = null;
          connectedNumber = null;
          waRetryStopped = true;
          log('⚠️ WhatsApp Logged Out dari perangkat. Silakan hapus sesi / scan ulang QR.');
          void notifyEmailAdmin(
            'PajakBot: WhatsApp logout',
            'Koneksi WhatsApp logout dari perangkat. Retry otomatis dihentikan karena sesi perlu autentikasi/scan QR ulang.'
          );
        } else {
          const errorMessage = lastDisconnect?.error?.message || `code=${statusCode || 'unknown'}`;
          log(`🔄 Koneksi WA terputus (${errorMessage}).`);
          handleWAReconnectFailure(isRetry, errorMessage);
        }
      }
    });

    sock.ev.on('messages.upsert', (m) => {
      if (!m || !['notify', 'append'].includes(m.type) || !Array.isArray(m.messages)) return;
      const incomingMessages = m.messages.filter(
        (msg) => msg && msg.message && !msg.key?.fromMe
      );
      if (!incomingMessages.length) return;
      const incomingBatch = incomingMessages.length === m.messages.length
        ? m
        : { ...m, messages: incomingMessages };
      pendingIncomingUpsertBatches += 1;
      incomingUpsertPromise = incomingUpsertPromise
        .then(() => processIncomingUpsertBatch(incomingBatch))
        .catch((err) => log('[WA MESSAGE BATCH ERROR] ' + err.message))
        .finally(() => {
          pendingIncomingUpsertBatches = Math.max(0, pendingIncomingUpsertBatches - 1);
        });
    });
	
	// ⬇️ TARUH DI SINI (di dalam startWA, setelah messages.upsert)
    sock.ev.on('presence.update', ({ id, presences }) => {
      const phone = normalizeIndoPhone(id || '');
      if (!phone || !presences) return;
      const firstPresence = Object.values(presences)[0];
      const lastKnown = firstPresence?.lastKnownPresence || 'available';
      chatRealtime.broadcastChatEvent('presence', { phone, state: lastKnown });
    });
	
  } catch (err) {
    waStarting = false;
    waConnecting = false;
    log('[WA INIT ERROR]', err.message);
    if (!waManuallyStopped) handleWAReconnectFailure(isRetry, err.message);
  }
}

function stopWAManual() {
  waManuallyStopped = true;
  waRetryStopped = true;
  offlineMessageBatcher.clear();
  pendingOfflineBotMessages.clear();
  waRetryPolicy.reset();
  waReady = false;
  waStarting = false;
  waConnecting = false;
  qrCode = null;
  qrTimestamp = null;
  connectedNumber = null;
  connectedName = null;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      if (sock.ws) sock.ws.close();
    } catch (err) {
      console.warn('Peringatan saat menutup socket WA:', err.message);
    }
    sock = null;
  }
  log('⏸️ Koneksi WhatsApp diputus secara manual (folder auth/ tetap tersimpan).');
}

// ============================================================================
// BULK QUEUE WORKER & DB MONITOR
// ============================================================================
function tryStartWorker() {
  if (workerRunning || workerManuallyStopped || !dbReady || !waReady) return;
  void runBulkWorker();
}

async function applyHourlyRateLimit(effectiveHourlyLimit) {
  if (Date.now() - hourlyWindowStart > 60 * 60 * 1000) {
    hourlyWindowStart = Date.now();
    hourlyCounter = 0;
  }
  if (hourlyCounter >= effectiveHourlyLimit) {
    log(`Hourly limit (${effectiveHourlyLimit}/jam) tercapai. Jeda 15 menit.`);
    await sleep(15 * 60 * 1000);
    hourlyCounter = 0;
    hourlyWindowStart = Date.now();
  }
}

let workerGeneration = 0;

async function markCompletedBulkJobs() {
  try {
    await db.query(`
      UPDATE wa_bulk_jobs j
      SET j.status = 'completed'
      WHERE j.status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM wa_bulk_queue q
          WHERE q.job_id = j.id AND q.status IN ('pending', 'processing')
        )
    `);
  } catch (err) {
    console.warn('Error marking completed bulk jobs:', err.message);
  }
}

async function runBulkWorker() {
  if (workerRunning) return;
  workerRunning = true;
  const myGen = ++workerGeneration;
  let failStreak = 0;

  try {
    while (!workerManuallyStopped && myGen === workerGeneration && dbReady && waReady) {
      let conn;
      try {
        const pool = db.raw || db;
        if (typeof pool.getConnection !== 'function') {
          const [[cfg]] = await db.query(
            'SELECT min_delay, max_delay, hourly_limit, is_active FROM wa_bulk_config WHERE id = 1'
          );
          if (!cfg || !cfg.is_active) {
            await sleep(4000);
            continue;
          }
          const [[row]] = await db.query(
            `SELECT id, phone, message, job_id, image_path
             FROM wa_bulk_queue
             WHERE status = 'pending'
             ORDER BY id ASC LIMIT 1`
          );
          if (!row) {
            currentJobId = null;
            await markCompletedBulkJobs();
            break;
          }
          currentJobId = row.job_id;
          await db.query("UPDATE wa_bulk_queue SET status = 'processing' WHERE id = ?", [row.id]);

          const effectiveHourlyLimit = Number(cfg.hourly_limit || HOURLY_LIMIT || 60);
          await applyHourlyRateLimit(effectiveHourlyLimit);

          try {
            await sendWAMessage(row.phone, row.message, row.image_path);
            await db.query("UPDATE wa_bulk_queue SET status = 'sent', sent_at = NOW(3) WHERE id = ?", [row.id]);
            await logOutboxMessage(row.phone, row.message, 'bulk_queue', 'SENT', null);
            failStreak = 0;
            hourlyCounter++;
            log(`[WORKER] Terkirim ke ${row.phone} (queue #${row.id}, job #${row.job_id})`);
          } catch (err) {
            failStreak++;
            const errorMsg = String(err?.message || 'Send failed').substring(0, 150);
            await db.query(
              "UPDATE wa_bulk_queue SET status = 'failed', error = ?, sent_at = NOW(3) WHERE id = ?",
              [errorMsg, row.id]
            );
            await logOutboxMessage(row.phone, row.message, 'bulk_queue', 'FAILED', errorMsg);
          }

          if (failStreak >= 3) {
            log('[WORKER] Gagal 3x berturut-turut, cooldown 60 detik...');
            await sleep(60000);
            failStreak = 0;
          }

          const minD = Math.max(1000, Number(cfg.min_delay || 3000));
          const maxD = Math.max(minD, Number(cfg.max_delay || 7000));
          const delay = Math.floor(Math.random() * (maxD - minD + 1)) + minD;
          log(`[WORKER] Menunggu timer anti-ban ${(delay / 1000).toFixed(1)} detik...`);
          await sleep(delay);
          continue;
        }

        conn = await pool.getConnection();
        const [[cfg]] = await conn.query(
          'SELECT min_delay, max_delay, hourly_limit, is_active FROM wa_bulk_config WHERE id = 1'
        );
        if (!cfg || !cfg.is_active) {
          conn.release();
          conn = null;
          await sleep(5000);
          continue;
        }

        await conn.beginTransaction();
        const [[row]] = await conn.query(
          `SELECT id, phone, message, job_id, image_path
           FROM wa_bulk_queue
           WHERE status = 'pending'
           ORDER BY id ASC
           LIMIT 1
           FOR UPDATE`
        );

        if (!row) {
          await conn.rollback();
          conn.release();
          conn = null;
          currentJobId = null;
          await markCompletedBulkJobs();
          break;
        }

        currentJobId = row.job_id;
        await conn.query("UPDATE wa_bulk_queue SET status = 'processing' WHERE id = ?", [row.id]);
        await conn.commit();
        conn.release();
        conn = null;

        if (!waReady || workerManuallyStopped || myGen !== workerGeneration) {
          await db.query("UPDATE wa_bulk_queue SET status = 'pending' WHERE id = ?", [row.id]);
          break;
        }

        const effectiveHourlyLimit = Number(cfg.hourly_limit || HOURLY_LIMIT || 60);
        await applyHourlyRateLimit(effectiveHourlyLimit);

        try {
          await sendWAMessage(row.phone, row.message, row.image_path);
          await db.query("UPDATE wa_bulk_queue SET status = 'sent', sent_at = NOW(3) WHERE id = ?", [row.id]);
          await logOutboxMessage(row.phone, row.message, 'bulk_queue', 'SENT', null);
          failStreak = 0;
          hourlyCounter++;
          log(`[WORKER] Terkirim ke ${row.phone} (queue #${row.id}, job #${row.job_id})`);
        } catch (err) {
          failStreak++;
          const errorMsg = String(err?.message || 'Send failed').substring(0, 150);
          await db.query(
            "UPDATE wa_bulk_queue SET status = 'failed', error = ?, sent_at = NOW(3) WHERE id = ?",
            [errorMsg, row.id]
          );
          await logOutboxMessage(row.phone, row.message, 'bulk_queue', 'FAILED', errorMsg);
        }

        if (failStreak >= 3) {
          log('[WORKER] Gagal 3x berturut-turut, cooldown 60 detik...');
          await sleep(60000);
          failStreak = 0;
        }

        const minD = Math.max(1000, Number(cfg.min_delay || 3000));
        const maxD = Math.max(minD, Number(cfg.max_delay || 7000));
        const delay = Math.floor(Math.random() * (maxD - minD + 1)) + minD;
        log(`[WORKER] Menunggu timer anti-ban ${(delay / 1000).toFixed(1)} detik...`);
        await sleep(delay);
      } catch (e) {
        try { await conn?.rollback(); } catch (rbErr) { console.warn('[WORKER] Rollback warning:', rbErr.message); }
        try { conn?.release(); } catch (rlErr) { console.warn('[WORKER] Release warning:', rlErr.message); }
        conn = null;
        const msg = e.message || '';
        if (
          msg.includes('MySQL server has gone away') ||
          msg.includes('ECONNREFUSED') ||
          msg.includes('PROTOCOL_CONNECTION_LOST') ||
          msg.includes('ECONNRESET')
        ) {
          const wasDbReady = dbReady;
          dbReady = false;
          if (typeof dbStatus !== 'undefined') dbStatus = 'OFFLINE';
          if (typeof dbLastError !== 'undefined') dbLastError = msg;
          if (typeof dbConnectedSince !== 'undefined') dbConnectedSince = null;
          if (wasDbReady) {
            dbAutoReconnect = true;
            dbRetryPolicy.reset();
          }
          break;
        }
        await sleep(5000);
      }
    }
  } finally {
    if (myGen === workerGeneration) {
      workerRunning = false;
    }
  }
}

async function monitorDb() {
  while (true) {
    await sleep(10000);
    if (dbReady) {
      const t0 = Date.now();
      try {
        await db.query('SELECT 1');
        dbLatencyMs = Date.now() - t0;
        dbLastCheckedAt = new Date().toISOString();
      } catch (err) {
        dbReady = false;
        dbStatus = 'OFFLINE';
        dbLastError = err.message;
        dbConnectedSince = null;
        dbLatencyMs = null;
        dbLastCheckedAt = new Date().toISOString();
        dbAutoReconnect = true;
        dbRetryPolicy.reset();
        log('[DB MONITOR] Koneksi MySQL terputus:', err.message);
      }
    } else if (dbAutoReconnect && dbStatus !== 'DISCONNECTED') {
      const state = await connectDatabase('auto-monitor');
      if (!state.dbReady && !state.dbConnecting && state.status === 'OFFLINE') {
        const retry = dbRetryPolicy.recordFailure();
        log(`[DB RECONNECT] Percobaan ${retry.attempts}/${dbRetryPolicy.maxAttempts} gagal.`);
        if (retry.exhausted) {
          dbAutoReconnect = false;
          log('[DB RECONNECT] Batas retry tercapai; percobaan otomatis dihentikan.');
          void notifyDatabaseRetryExhausted(state.lastError || dbLastError || 'Error tidak diketahui');
        }
      }
    }
  }
}

// ============================================================================
// DEPENDENCY CHECKER & SYSTEM UPDATE HELPERS
// ============================================================================
let dependencyReport = {
  checkedAt: null,
  baileysCurrent: '-',
  baileysLatest: '-',
  baileysOutdated: false,
  outdatedPackages: []
};

function isValidNpmPackageName(name) {
  return /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(String(name || '').trim());
}

async function checkDependenciesBeforeStart() {
  try {
    const pkgPath = path.join(__dirname, 'package.json');
    const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    const deps = { ...(pkg.dependencies || {}) };
    const baileysSpec = deps['@whiskeysockets/baileys'] || '';
    let installedBaileys = baileysSpec.replace(/^[^0-9]*/, '') || '-';

    try {
      const bPkg = require('@whiskeysockets/baileys/package.json');
      if (bPkg?.version) installedBaileys = bPkg.version;
    } catch (err) {
      console.warn('Gagal membaca version Baileys dari package.json lokal:', err.message);
    }
    let latestBaileys = installedBaileys;
    try {
      const resp = await axios.get('https://registry.npmjs.org/@whiskeysockets/baileys/latest', {
        timeout: 5000
      });
      if (resp.data?.version) latestBaileys = resp.data.version;
    } catch (err) {
      console.warn('Gagal memeriksa versi terbaru Baileys dari registry NPM:', err.message);
    }
    const outdated = [];
    if (installedBaileys !== '-' && latestBaileys !== '-' && installedBaileys !== latestBaileys) {
      outdated.push({
        name: '@whiskeysockets/baileys',
        current: installedBaileys,
        latest: latestBaileys
      });
    }

    dependencyReport = {
      checkedAt: new Date().toISOString(),
      baileysCurrent: installedBaileys,
      baileysLatest: latestBaileys,
      baileysOutdated: outdated.length > 0,
      outdatedPackages: outdated
    };
  } catch (err) {
    console.warn('Gagal memeriksa pembaruan dependensi:', err.message);
  }
  return dependencyReport;
}

function updateBaileysPackage(pkgName = '@whiskeysockets/baileys') {
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    const safePkg = isValidNpmPackageName(pkgName) ? String(pkgName).trim() : '@whiskeysockets/baileys';
    const targetSpec = `${safePkg}@latest`;

    const npmCliCandidates = [
      path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    ];
    const npmCliPath = npmCliCandidates.find((p) => fs.existsSync(p));

    const bin = npmCliPath ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const args = npmCliPath
      ? [npmCliPath, 'install', targetSpec, '--no-audit', '--no-fund']
      : ['install', targetSpec, '--no-audit', '--no-fund'];

    execFile(
      bin,
      args,
      { cwd: __dirname, timeout: 180000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout || 'Updated');
      }
    );
  });
}

// ============================================================================
// HYBRID SESSION STORE (ANTI-CRASH SAAT MYSQL OFFLINE)
// ============================================================================
class HybridSessionStore extends session.Store {
  constructor() {
    super();
    this.memoryStore = new session.MemoryStore();
    this.mysqlStore = null;
  }

  getActiveStore() {
    if (!dbReady) return this.memoryStore;
    if (!this.mysqlStore) {
      try {
        const store = new MySQLStore(
          {
            clearExpired: true,
            checkExpirationInterval: 900000,
            expiration: 86400000,
            createDatabaseTable: true
          },
          db.raw || db
        );
        store.on('error', (err) => {
          log('[SESSION STORE WARN]', err.message);
        });
        this.mysqlStore = store;
      } catch (_) {
        return this.memoryStore;
      }
    }
    return this.mysqlStore;
  }

  get(sid, cb) {
    const active = this.getActiveStore();
    if (active === this.memoryStore) return this.memoryStore.get(sid, cb);
    active.get(sid, (err, sess) => {
      if (err) return this.memoryStore.get(sid, cb);
      if (!sess) return this.memoryStore.get(sid, cb);
      return cb(null, sess);
    });
  }

  set(sid, sess, cb) {
    this.memoryStore.set(sid, sess, () => {});
    const active = this.getActiveStore();
    if (active === this.memoryStore) return cb && cb(null);
    active.set(sid, sess, (err) => {
      if (err) return cb && cb(null);
      return cb && cb(null);
    });
  }

  destroy(sid, cb) {
    this.memoryStore.destroy(sid, () => {});
    const active = this.getActiveStore();
    if (active === this.memoryStore) return cb && cb(null);
    active.destroy(sid, () => cb && cb(null));
  }

  touch(sid, sess, cb) {
    this.memoryStore.touch(sid, sess, () => {});
    const active = this.getActiveStore();
    if (active === this.memoryStore) return cb && cb(null);
    if (typeof active.touch === 'function') {
      return active.touch(sid, sess, () => cb && cb(null));
    }
    return cb && cb(null);
  }
}

// ============================================================================
// EXPRESS APP, SESSION, SECURITY, MULTER & CSRF
// ============================================================================
const app = express();
app.set('trust proxy', 1);

const runtimeSessionSecret =
  String(process.env.SESSION_SECRET || '').trim() ||
  crypto.randomBytes(48).toString('hex');
const runtimeAdminKey =
  String(process.env.WA_ADMIN_KEY || '').trim();
const runtimeUserKey =
  String(process.env.WA_USER_KEY || '').trim();

if (!process.env.SESSION_SECRET) {
  log('[SECURITY WARN] SESSION_SECRET belum diset. Secret acak sementara digunakan untuk proses ini.');
}
if (!runtimeAdminKey || !runtimeUserKey) {
  log('[SECURITY WARN] WA_ADMIN_KEY dan/atau WA_USER_KEY belum diset. REST API key eksternal akan ditolak sampai dikonfigurasi.');
}

app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        objectSrc: ["'none'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://cdn.jsdelivr.net',
          'https://cdnjs.cloudflare.com'
        ],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://cdn.jsdelivr.net',
          'https://cdnjs.cloudflare.com',
          'https://fonts.googleapis.com'
        ],
        fontSrc: [
          "'self'",
          'data:',
          'https://cdn.jsdelivr.net',
          'https://cdnjs.cloudflare.com',
          'https://fonts.gstatic.com'
        ],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://cdn.jsdelivr.net'],
        mediaSrc: ["'self'", 'blob:', 'data:'],
        connectSrc: ["'self'", 'ws:', 'wss:', 'https://cdn.jsdelivr.net']
      }
    },
    crossOriginEmbedderPolicy: false
  })
);
app.use(cookieParser());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const hybridStore = new HybridSessionStore();

app.use(
  session({
    key: 'wa-admin',
    secret: runtimeSessionSecret,
    store: hybridStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      maxAge: 24 * 60 * 60 * 1000
    }
  })
);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.redirect(`${BASE_PATH}/admin/login?err=rate`)
});

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 15 * 1024 * 1024 }
});

const pdfStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, PDF_DIR),
  filename: (req, file, cb) => {
    const safe = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, safe);
  }
});

const uploadPdf = multer({
  storage: pdfStorage,
  limits: { fileSize: 35 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== '.pdf') {
      return cb(new Error('Hanya file format .pdf yang diperbolehkan'));
    }
    const filename = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    const uploadKey = filename.toLowerCase();
    const uploadNames = req.pdfUploadNames || (req.pdfUploadNames = new Set());
    if (uploadNames.has(uploadKey)) {
      const error = new Error(`PDF_DUPLICATE_IN_UPLOAD:${filename}`);
      error.code = 'PDF_DUPLICATE_IN_UPLOAD';
      return cb(error);
    }
    const existing = geminiRag.listPdfFiles().find((pdf) => pdf.filename.toLowerCase() === uploadKey);
    if (existing?.chunkingStatus === 'success') {
      const error = new Error(`PDF_ALREADY_CHUNKED:${filename}`);
      error.code = 'PDF_ALREADY_CHUNKED';
      return cb(error);
    }
    uploadNames.add(uploadKey);
    cb(null, true);
  }
});

const uploadSpecialMenuPdf = multer({
  storage: multer.diskStorage({
    destination: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const destination = ext === '.pdf'
        ? PDF_DIR
        : ext === '.js'
          ? path.join(__dirname, 'modules', 'special_menus')
          : path.join(__dirname, 'peraturan_text');
      fs.mkdirSync(destination, { recursive: true });
      cb(null, destination);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `special_${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: 35 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!['.pdf', '.txt', '.md', '.csv', '.json', '.js'].includes(ext)) {
      return cb(new Error('Format sumber harus PDF, TXT, MD, CSV, JSON, atau JS.'));
    }
    cb(null, true);
  }
});

const csrfProtection = csurf({
  cookie: {
    httpOnly: true,
    sameSite: 'lax'
  }
});

function adminSession(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
    return res.status(401).json({ ok: false, error: 'Sesi admin berakhir. Silakan login ulang.' });
  }
  return res.redirect(`${BASE_PATH}/admin/login`);
}

function onlyAdmin(req, res, next) {
  if (req.session?.user && (req.session.user.role === 'admin' || req.session.user.role === 'superadmin')) {
    return next();
  }
  return res.status(403).send('Akses ditolak: Hanya role Admin yang diizinkan.');
}

async function logAdminAction(req, action, description = '') {
  if (!dbReady) return;
  try {
    const adminId = req.session?.user?.id || null;
    const username = req.session?.user?.username || 'system';
    const ip = req.ip || req.headers['x-forwarded-for'] || '';
    await db.query(
      'INSERT INTO admin_audit_logs (admin_id, username, action, description, ip_address) VALUES (?, ?, ?, ?, ?)',
      [adminId, username, String(action || '').slice(0, 100), String(description || ''), String(ip).slice(0, 64)]
    );
  } catch (err) {
    console.warn('Gagal mencatat admin audit log:', err.message);
  }
}

function renderPage(req, res, options = {}) {
  const isTwoArgs = res && typeof res.send !== 'function';
  const actualOptions = isTwoArgs ? res : options;
  const actualRes = isTwoArgs ? null : res;

  const flash = req.session?.flash || actualOptions.flash || null;
  if (req.session && req.session.flash) {
    delete req.session.flash;
  }

  let csrfToken = actualOptions.csrfToken || '';
  if (!csrfToken && typeof req.csrfToken === 'function') {
    try {
      csrfToken = req.csrfToken();
    } catch (err) {
      console.warn('Gagal menghasilkan CSRF token:', err.message);
    }
}

  const botState = typeof chatbot.getState === 'function' ? chatbot.getState() : {};

  const html = renderAdminLayout({
    basePath: BASE_PATH,
    applicationName: process.env.APP_NAME || 'PajakBot Multi-Materi',
    activeMenu: actualOptions.activeMenu || 'dashboard',
    pageTitle: actualOptions.pageTitle || actualOptions.title || 'Admin Panel',
    csrfToken,
    flash,
    user: req.session?.user || null,
    dbState: getDbState(),
    waState: {
      waReady,
      waConnecting,
      waLoggedOut,
      waAutoStart,
      waManuallyStopped,
      hasSavedAuth: hasValidAuthSession(),
      qrCode,
      qrTimestamp,
      connectedNumber,
      connectedName,
      reconnectAttempts: waRetryPolicy.getState().attempts,
      maxReconnectAttempts: waRetryPolicy.maxAttempts,
      retryExhausted: waRetryPolicy.getState().exhausted,
      statusLabel: getWaStatusLabel()
    },
    botState,
    dependencyReport,
    bodyHtml: actualOptions.bodyHtml ?? actualOptions.content ?? actualOptions.body ?? '',
    pageClass: actualOptions.pageClass || ''
  });

  if (actualRes) {
    if (req.session && typeof req.session.save === 'function') {
      return req.session.save(() => actualRes.send(html));
    }
    return actualRes.send(html);
  }
  return html;
}

// ============================================================================
// PUBLIC REST API ENDPOINTS (TANPA CSRF, MENGGUNAKAN X-API-KEY)
// ============================================================================
function checkApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'] || req.body?.api_key;
  const candidates = [runtimeAdminKey, runtimeUserKey].filter(Boolean);
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(401).json({ ok: false, status: false, message: 'Unauthorized API Key' });
  }
  const apiKeyBuffer = Buffer.from(String(apiKey), 'utf8');
  const authorized = candidates.some((candidate) => {
    const candidateBuffer = Buffer.from(String(candidate), 'utf8');
    return candidateBuffer.length === apiKeyBuffer.length &&
      crypto.timingSafeEqual(candidateBuffer, apiKeyBuffer);
  });
  if (!authorized) {
    return res.status(401).json({ ok: false, status: false, message: 'Unauthorized API Key' });
  }
  return next();
}

app.get(['/health', `${BASE_PATH}/health`], (req, res) => {
  res.json({
    ok: true,
    status: 'UP',
    waStatus: getWaStatusLabel(),
    waReady,
    dbStatus,
    dbReady,
    uptimeSec: Math.floor((Date.now() - SERVER_START_TIME) / 1000)
  });
});

app.get(`${BASE_PATH}/api/status`, checkApiKey, (req, res) => {
  res.json({
    ok: true,
    status: true,
    waStatus: getWaStatusLabel(),
    waReady,
    connectedNumber,
    connectedName,
    dbStatus,
    dbReady,
    workerRunning
  });
});

app.post(`${BASE_PATH}/api/send`, checkApiKey, async (req, res) => {
  try {
    const phone = req.body.phone || req.body.number || req.body.to;
    const message = String(req.body.message || req.body.text || '').trim();
    if (!phone || !message) {
      return res.status(400).json({ ok: false, status: false, message: 'Parameter phone & message wajib diisi' });
    }
    await singleSendDelay();
    const sentTo = await sendWhatsAppText(phone, message, 'api');
    return res.json({ ok: true, status: true, phone: sentTo, message: 'Pesan berhasil dikirim' });
  } catch (err) {
    return res.status(500).json({ ok: false, status: false, message: err.message });
  }
});

app.post([`${BASE_PATH}/api/bulk`, `${BASE_PATH}/api/send-bulk`], checkApiKey, async (req, res) => {
  try {
    if (!dbReady) {
      return res.status(503).json({ ok: false, message: 'Database MySQL sedang offline. Silakan koneksikan MySQL terlebih dahulu.' });
    }

    const rawTargets = Array.isArray(req.body.targets)
      ? req.body.targets
      : Array.isArray(req.body.phones)
      ? req.body.phones.map((p) => ({ phone: p, message: req.body.message }))
      : [];

    const normalized = rawTargets
      .map((t) => ({
        phone: normalizeIndoPhone(typeof t === 'string' ? t : t.phone),
        message: String(typeof t === 'string' ? req.body.message || '' : t.message || req.body.message || '').trim()
      }))
      .filter((x) => x.phone && x.message);

    if (!normalized.length) {
      return res.status(400).json({ ok: false, message: 'Daftar target kosong atau tidak valid' });
    }

    const clientRef = String(req.body.client_ref || `API_${Date.now()}`).slice(0, 100);
    const [job] = await db.query(
      'INSERT INTO wa_bulk_jobs (client_ref, payload, total_target, status) VALUES (?, ?, ?, ?)',
      [clientRef, JSON.stringify({ source: 'api' }), normalized.length, 'running']
    );

    const queueValues = normalized.map((n) => [job.insertId, n.phone, n.message, null]);
    await db.query(
      'INSERT INTO wa_bulk_queue (job_id, phone, message, image_path) VALUES ?',
      [queueValues]
    );

    tryStartWorker();

    return res.json({
      ok: true,
      status: true,
      job_id: job.insertId,
      total_target: normalized.length
    });
  } catch (bulkErr) {
    return res.status(500).json({ ok: false, message: bulkErr.message });
  }
});

// ============================================================================
// SHARED CONTEXT UNTUK ROUTER MODULAR
// ============================================================================
const sharedCtx = {
  db,
  BASE_PATH,
  PORT,
  AUTH_DIR,
  UPLOADS_DIR,
  LOG_DIR,
  PDF_DIR,
  SERVER_START_TIME,
  getChatbot: () => chatbot,
  getGeminiRag: () => geminiRag,
  reloadChatbotModule,
  reloadGeminiRagModule,
  reloadChatbotKnowledge,
  upload,
  uploadPdf,
  uploadSpecialMenuPdf,
  csrfProtection,
  adminSession,
  onlyAdmin,
  loginLimiter,
  escapeHtml,
  normalizeIndoPhone,
  sleep,
  log,
  logAdminAction,
  renderPage,
  getDbState,
  connectDatabaseManual: () => {
    dbRetryPolicy.reset();
    return connectDatabase('web-admin');
  },
  disconnectDatabaseManual,
  setDbAutoReconnect: (enabled) => {
    dbAutoReconnect = Boolean(enabled);
    if (dbAutoReconnect) dbRetryPolicy.reset();
    return getDbState();
  },
  isDbReady: () => dbReady,
  getSystemAlertSettings: () => systemAlerts.getSettings(),
  saveSystemAlertSettings: (settings) => systemAlerts.saveSettings(db, settings),
  sendSystemAlertTest: () => systemAlerts.sendTestEmail(),
  getWaState: () => ({
    waReady,
    waConnecting,
    waLoggedOut,
    waAutoStart,
    waManuallyStopped,
    hasSavedAuth: hasValidAuthSession(),
    qrCode,
    qrTimestamp,
    connectedNumber,
    connectedName,
    statusLabel: getWaStatusLabel()
  }),
  startWAManual: () => {
  if (waReady || waStarting || waConnecting) return;
  waRetryPolicy.reset();
  waRetryStopped = false;
  waManuallyStopped = false;
  waConnecting = true; // agar status langsung terbaca CONNECTING selama jeda 200ms
  setTimeout(() => startWA(), 200);
},
  stopWAManual,
  restartWA: () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    waManuallyStopped = false;
    waRetryPolicy.reset();
    waRetryStopped = false;
    waStarting = false;
    waReady = false;
    waConnecting = false;
    qrCode = null;
    try {
      if (sock) {
        sock.ev.removeAllListeners();
        if (sock.ws) sock.ws.close();
      }
    } catch (err) {
      console.warn('[RESTART_WA_WARN] Gagal menutup socket secara bersih:', err.message);
    }
    sock = null;
    setTimeout(() => startWA(), 500);
  },
  logoutWA: async () => {
    waManuallyStopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sock) {
      try { await sock.logout(); } catch (err) { console.warn('[LOGOUT_WARN] Gagal melakukan logout pada socket:', err.message); }
      try {
        sock.ev.removeAllListeners();
        if (sock.ws) sock.ws.close();
      } catch (err) { console.warn('[LOGOUT_CLEANUP_WARN] Gagal membersihkan socket secara bersih:', err.message); }
      sock = null;
    }
    await sleep(350);
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch (e) {
      log('[LOGOUT CLEANUP WARN]', e.message);
    }
    waManuallyStopped = false;
    waReady = false;
    waStarting = false;
    waLoggedOut = true;
    qrCode = null;
    connectedNumber = null;
    waRetryPolicy.reset();
    waRetryStopped = false;
    setTimeout(() => startWA(), 500);
  },	
  sendWAMessage,
  sendWhatsAppText,
  sendTyping,
  sendReaction,
  singleSendDelay,
  logChatMessage,
  getWorkerState: () => {
    let status = 'IDLE';
    if (workerManuallyStopped) status = 'STOPPED';
    else if (!dbReady) status = 'DB OFFLINE';
    else if (!waReady) status = 'WA NOT READY';
    else if (workerRunning) status = 'RUNNING';
    return {
      status,
      waReady,
      dbReady,
      workerRunning,
      manuallyStopped: workerManuallyStopped,
      currentJobId,
      hourlyCounter,
      hourlyLimit: HOURLY_LIMIT
    };
  },
  startWorkerManual: () => {
    workerManuallyStopped = false;
    tryStartWorker();
  },
  stopWorkerManual: () => {
    workerManuallyStopped = true;
	workerGeneration++;
    workerRunning = false;
  },
  tryStartWorker,
  getMessagesForPhone: (phone) => {
    const clean = String(phone || '').replace(/\D/g, '');
    return messageStore[clean] || [];
  },
  pushMessageToStore,
  saveChatSession,
  getDependencyReport: () => dependencyReport,
  checkDependenciesBeforeStart,
  updateBaileysPackage
};

// Mount Router Modular
// ============================================================================
// HOT-RELOAD SELURUH FILE JS (INC, MODULES, ROUTES) TANPA RESTART SERVER
// ============================================================================
let adminRouter = express.Router();

function collectJsFilesRecursive(dirPath, result = []) {
  if (!fs.existsSync(dirPath)) return result;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectJsFilesRecursive(fullPath, result);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      result.push(fullPath);
    }
  }
  return result;
}

async function hotReloadAllJs() {
  const prevBotState =
    chatbot && typeof chatbot.getState === 'function'
      ? chatbot.getState()
      : { enabled: true };

  // 1. Hapus require.cache untuk seluruh .js di inc/, modules/, dan routes/
  const dbModulePath = require.resolve('./inc/db');
  const targetDirs = ['inc', 'modules', 'routes'].map((d) => path.join(__dirname, d));
  let clearedCount = 0;

  for (const dir of targetDirs) {
    for (const filePath of collectJsFilesRecursive(dir)) {
      if (filePath === dbModulePath) continue; // Jangan reset pool MySQL yang sedang aktif
      if (require.cache[filePath]) {
        delete require.cache[filePath];
        clearedCount++;
      }
    }
  }

  // 2. Muat ulang seluruh modul inti, layout, & realtime
  verifyDatabaseSchema = require('./inc/db_init').verifyDatabaseSchema;
  renderAdminLayout = require('./inc/admin_layout');
  escapeHtml = renderAdminLayout.escapeHtml;
  sharedCtx.escapeHtml = escapeHtml;

  chatRealtime = require('./modules/chat_realtime');
  geminiRag = require('./modules/gemini_rag');
  chatbot = require('./modules/chatbot');

  if (typeof chatbot.restoreState === 'function') {
    chatbot.restoreState(prevBotState);
  } else if (typeof chatbot.start === 'function' && prevBotState.enabled) {
    chatbot.start();
  }

  // Sinkronkan kembali referensi sock, sendWAMessage, & db ke chatbot baru
  syncChatbotRuntimeContext();

  if (dbReady) {
    await verifyDatabaseSchema(db);
    if (typeof reloadChatbotKnowledge === 'function') {
      await reloadChatbotKnowledge();
    }
  }

  // 3. Bangun ulang seluruh Express Router dengan file routes/*.js terbaru
  const freshRouter = express.Router();
  require('./routes/admin_core')(freshRouter, sharedCtx);
  require('./routes/admin_messaging')(freshRouter, sharedCtx);
  require('./routes/admin_chatbot')(freshRouter, sharedCtx);
  require('./routes/admin_bug_scanner')(freshRouter, sharedCtx);
  adminRouter = freshRouter;

  log(`♻️ Hot-Reload selesai: ${clearedCount} file JS dimuat ulang tanpa memutus WhatsApp.`);
  return { clearedCount };
}

// Daftarkan ke sharedCtx agar bisa dipanggil dari route admin
sharedCtx.hotReloadAllJs = hotReloadAllJs;

// Muat router pertama kali & pasang middleware dinamis
const initRouter = express.Router();
require('./routes/admin_core')(initRouter, sharedCtx);
require('./routes/admin_messaging')(initRouter, sharedCtx);
require('./routes/admin_chatbot')(initRouter, sharedCtx);
require('./routes/admin_bug_scanner')(initRouter, sharedCtx);
adminRouter = initRouter;

app.use((req, res, next) => adminRouter(req, res, next));


// ⬇️ TARUH DI SINI (setelah mount router modular & sebelum global error handler)
app.get(`${BASE_PATH}/admin/chat-media/:filename`, adminSession, (req, res) => {
  const safeName = path.basename(String(req.params.filename || '').trim());
  if (!safeName) return res.status(400).send('Invalid filename');
  const mediaDir = path.resolve(UPLOADS_DIR, 'chat_media');
  const filePath = path.resolve(mediaDir, safeName);
  if (!filePath.startsWith(mediaDir + path.sep) || !fs.existsSync(filePath)) {
    return res.status(404).send('Media not found');
  }

  const stat = fs.statSync(filePath);
  const total = stat.size;
  const safeInlineExtensions = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.3gp', '.ogg', '.mp3', '.m4a'
  ]);
  const extension = path.extname(safeName).toLowerCase();
  const canRenderInline = safeInlineExtensions.has(extension);
  const contentType = canRenderInline
    ? mime.lookup(filePath) || 'application/octet-stream'
    : 'application/octet-stream';
  const mediaHeaders = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': canRenderInline ? 'inline' : 'attachment; filename="chat-media.bin"'
  };
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end >= total || start > end) {
      res.setHeader('Content-Range', `bytes */${total}`);
      return res.status(416).send('Requested Range Not Satisfiable');
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...mediaHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize
    });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  res.set(mediaHeaders);
  res.setHeader('Content-Length', total);
  return res.sendFile(filePath, { headers: mediaHeaders });
});

// ============================================================================
// GRACEFUL SHUTDOWN & GLOBAL ERROR HANDLER
// ============================================================================
async function releaseLockAndExit() {
  log('🔻 Shutting down server...');
  try {
    if (sock?.ws) sock.ws.close();
    if (instanceLockConn && lockAcquired) {
      await instanceLockConn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
      instanceLockConn.release();
      lockAcquired = false;
    }
  } catch (err) {
    console.warn('⚠️ Error during releaseLockAndExit:', err.message);
  }
  process.exit(0);
}

process.on('SIGINT', releaseLockAndExit);
process.on('SIGTERM', releaseLockAndExit);

app.use((err, req, res, next) => {
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));

  if (err && err.code === 'EBADCSRFTOKEN') {
    if (wantsJson) {
      return res.status(403).json({
        ok: false,
        error: 'Sesi form/CSRF kadaluarsa. Silakan muat ulang halaman (F5) lalu coba lagi.'
      });
    }
    return res.status(403).send(`
      <div style="font-family:sans-serif;max-width:520px;margin:60px auto;padding:24px;border:1px solid #f5c2c7;background:#f8d7da;color:#842029;border-radius:8px;">
        <h4 style="margin-top:0;">⚠️ Sesi Form Kadaluarsa (CSRF Token Invalid)</h4>
        <p>Silakan kembali ke halaman sebelumnya, muat ulang (F5), lalu kirim ulang form.</p>
        <a href="javascript:history.back()" style="display:inline-block;padding:8px 14px;background:#842029;color:#fff;text-decoration:none;border-radius:4px;">&larr; Kembali</a>
      </div>
    `);
  }

  log('[EXPRESS ERROR]', err?.stack || err?.message || err);
  if (wantsJson) {
    return res.status(500).json({ ok: false, error: 'Terjadi kesalahan internal pada server.' });
  }
  return res.status(500).send('Internal Server Error');
});

// ============================================================================
// BOOTSTRAP STARTUP (NON-BLOCKING MYSQL & OPTIONAL WA AUTO-START)
// ============================================================================
async function bootstrap() {
  try {
	
    // 1. Cek MySQL saat startup; jika masih offline, server tetap lanjut menyala
    await connectDatabase('startup');
    if (!dbReady) {
      log('⚠️ MySQL DB masih offline saat startup. Server tetap berjalan — silakan koneksikan MySQL secara manual via Web Admin.');
    } else {
      try {
      const adminPassword = String(process.env.ADMIN_PASSWORD || '').trim();
      if (adminPassword) {
        await syncAdminCredentials(db, log, {
          adminUsername: process.env.ADMIN_USERNAME || 'admin',
          adminPassword
        });
      } else {
        log('[SECURITY WARN] ADMIN_PASSWORD belum dikonfigurasi; sinkronisasi kredensial admin dilewati.');
      }
        const [nameRows] = await db.query(
          'SELECT setting_value FROM chatbot_settings WHERE setting_key = ? LIMIT 1',
          ['app_name']
        );
        const configuredName = String(nameRows?.[0]?.setting_value || '').trim();
        if (configuredName) process.env.APP_NAME = configuredName;
      } catch (err) {
        log(`⚠️ Gagal memuat nama aplikasi dari database: ${err.message}`);
      }
    }

    checkDependenciesBeforeStart().catch(() => {});

    // 2. Jalankan Express HTTP Server
    app.listen(PORT, () => {
      log(`🚀 Server WA-API Modular berjalan di http://localhost:${PORT}${BASE_PATH}/admin/dashboard`);
    });

    // 3. Jalankan WhatsApp hanya jika opsi startup autoStartWA aktif
    if (waAutoStart) {
      await startWA();
    } else {
      const hasAuth = hasValidAuthSession();
      log(
        `⏸️ Startup WhatsApp dinonaktifkan (WA_AUTO_START=false). ` +
        `Sesi auth tersimpan: ${hasAuth ? 'VALID (siap konek manual tanpa scan QR)' : 'BELUM ADA'}.`
      );
    }

    // 4. Jalankan background monitor MySQL
    void monitorDb();
  } catch (err) {
    console.error('[FATAL] Gagal menjalankan server:', err);
    process.exit(1);
  }
}

bootstrap();	