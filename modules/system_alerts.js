'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const SETTING_PREFIX = 'system_alert_';
const FIELDS = {
  adminWa: 'admin_wa',
  adminEmail: 'admin_email',
  smtpHost: 'smtp_host',
  smtpPort: 'smtp_port',
  smtpSecure: 'smtp_secure',
  smtpUser: 'smtp_user',
  smtpPassword: 'smtp_password',
  smtpFrom: 'smtp_from'
};

function createSystemAlerts(options = {}) {
  const cachePath = options.cachePath || null;
  const keyPath = options.keyPath || null;
  const mailer = options.mailer || nodemailer;
  const warn = options.warn || ((...args) => console.warn(...args));
  let settings = {
    adminWa: String(process.env.SYSTEM_ALERT_ADMIN_WA || ''),
    adminEmail: String(process.env.SYSTEM_ALERT_ADMIN_EMAIL || ''),
    smtpHost: String(process.env.SYSTEM_ALERT_SMTP_HOST || ''),
    smtpPort: Number(process.env.SYSTEM_ALERT_SMTP_PORT || 587),
    smtpSecure: String(process.env.SYSTEM_ALERT_SMTP_SECURE || '').toLowerCase() === 'true',
    smtpUser: String(process.env.SYSTEM_ALERT_SMTP_USER || ''),
    smtpPassword: String(process.env.SYSTEM_ALERT_SMTP_PASSWORD || ''),
    smtpFrom: String(process.env.SYSTEM_ALERT_SMTP_FROM || '')
  };

  function getEncryptionKey(create = false) {
    if (!keyPath) throw new Error('Lokasi kunci enkripsi konfigurasi email belum disiapkan.');
    try {
      return fs.readFileSync(keyPath);
    } catch (err) {
      if (err.code !== 'ENOENT' || !create) throw err;
      fs.mkdirSync(path.dirname(keyPath), { recursive: true });
      const key = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
      return key;
    }
  }

  function encryptSecret(value) {
    const text = String(value || '');
    if (!text) return '';
    const key = getEncryptionKey(true);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${encrypted.toString('base64')}`;
  }

  function decryptSecret(value) {
    const text = String(value || '');
    if (!text.startsWith('enc:v1:')) return text;
    const [, , ivText, tagText, encryptedText] = text.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivText, 'base64'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedText, 'base64')),
      decipher.final()
    ]).toString('utf8');
  }

  function normalizeSettings(next) {
    return {
      adminWa: String(next.adminWa ?? settings.adminWa).trim(),
      adminEmail: String(next.adminEmail ?? settings.adminEmail).trim(),
      smtpHost: String(next.smtpHost ?? settings.smtpHost).trim(),
      smtpPort: Number(next.smtpPort ?? settings.smtpPort),
      smtpSecure: Boolean(next.smtpSecure ?? settings.smtpSecure),
      smtpUser: String(next.smtpUser ?? settings.smtpUser).trim(),
      smtpPassword: String(next.smtpPassword ?? settings.smtpPassword),
      smtpFrom: String(next.smtpFrom ?? settings.smtpFrom).trim()
    };
  }

  function applyDbRows(rows) {
    const values = new Map(
      rows.map((row) => [String(row.setting_key), String(row.setting_value ?? '')])
    );
    const next = { ...settings };
    for (const [field, key] of Object.entries(FIELDS)) {
      const storageKey = `${SETTING_PREFIX}${key}`;
      if (!values.has(storageKey)) continue;
      const value = values.get(storageKey);
      if (field === 'smtpPassword' && value) next[field] = decryptSecret(value);
      else if (field === 'smtpPassword') continue;
      else if (field === 'smtpPort') next[field] = Number(value) || 587;
      else if (field === 'smtpSecure') next[field] = value === '1' || value.toLowerCase() === 'true';
      else next[field] = value;
    }
    settings = normalizeSettings(next);
  }

  function persistLocalCache() {
    if (!cachePath) return;
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const serialized = {
      ...settings,
      smtpPassword: encryptSecret(settings.smtpPassword)
    };
    const tempPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(serialized), { mode: 0o600 });
    fs.renameSync(tempPath, cachePath);
  }

  function loadLocalCache() {
    if (!cachePath || !fs.existsSync(cachePath)) return;
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      cached.smtpPassword = decryptSecret(cached.smtpPassword);
      settings = normalizeSettings(cached);
    } catch (err) {
      warn('[SYSTEM ALERTS] Gagal memuat cache konfigurasi lokal:', err.message);
    }
  }

  loadLocalCache();

  async function loadSettingsFromDb(db) {
    const [rows] = await db.query(
      'SELECT setting_key, setting_value FROM chatbot_settings WHERE setting_key LIKE ?',
      [`${SETTING_PREFIX}%`]
    );
    if (rows.length) applyDbRows(rows);
  }

  async function saveSettings(db, nextSettings) {
    const next = normalizeSettings(nextSettings);
    if (!String(nextSettings.smtpPassword || '')) next.smtpPassword = settings.smtpPassword;
    const entries = Object.entries(FIELDS).map(([field, key]) => [
      `${SETTING_PREFIX}${key}`,
      field === 'smtpPassword' ? encryptSecret(next[field]) : String(next[field])
    ]);
    await db.query(
      `INSERT INTO chatbot_settings (setting_key, setting_value) VALUES ?
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [entries]
    );
    settings = next;
    try {
      persistLocalCache();
    } catch (err) {
      warn('[SYSTEM ALERTS] Konfigurasi tersimpan di database, tetapi cache lokal gagal diperbarui:', err.message);
    }
    return getSettings();
  }

  function getSettings() {
    return {
      adminWa: settings.adminWa,
      adminEmail: settings.adminEmail,
      smtpHost: settings.smtpHost,
      smtpPort: settings.smtpPort,
      smtpSecure: settings.smtpSecure,
      smtpUser: settings.smtpUser,
      smtpFrom: settings.smtpFrom,
      smtpPasswordConfigured: Boolean(settings.smtpPassword)
    };
  }

  function createTransport() {
    if (!settings.smtpHost || !settings.smtpPort || !settings.smtpUser || !settings.smtpPassword) {
      throw new Error('Konfigurasi SMTP belum lengkap. Isi host, port, username, dan password.');
    }
    return mailer.createTransport({
      host: settings.smtpHost,
      port: settings.smtpPort,
      secure: settings.smtpSecure,
      auth: { user: settings.smtpUser, pass: settings.smtpPassword },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000
    });
  }

  async function sendEmail(subject, text) {
    if (!settings.adminEmail) throw new Error('Email admin belum diatur.');
    const transport = createTransport();
    return transport.sendMail({
      from: settings.smtpFrom || settings.smtpUser,
      to: settings.adminEmail,
      subject,
      text
    });
  }

  async function sendTestEmail() {
    return sendEmail(
      'Tes notifikasi sistem PajakBot',
      `Email uji berhasil dikirim pada ${new Date().toISOString()}.\nNotifikasi gangguan koneksi akan dikirim ke alamat ini.`
    );
  }

  async function sendConnectionAlert(subject, details) {
    return sendEmail(
      subject,
      `${details}\n\nWaktu: ${new Date().toISOString()}\nServer: ${process.env.HOSTNAME || process.env.COMPUTERNAME || 'PajakBot'}`
    );
  }

  return {
    getSettings,
    loadSettingsFromDb,
    saveSettings,
    sendTestEmail,
    sendConnectionAlert
  };
}

module.exports = { createSystemAlerts };
