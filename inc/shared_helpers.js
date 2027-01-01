'use strict';

const fs = require('fs');

/**
 * Normalisasi identitas WhatsApp secara seragam di seluruh modul
 * (server.js, chatbot.js, chat_realtime.js, dan routes/*).
 * Mendukung format: 08xx, 8xx, 628xx, JID @s.whatsapp.net, :device, dan @lid.
 */
function normalizeWaIdentity(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';

  const isLid = str.toLowerCase().endsWith('@lid');
  const withoutDomain = str.split('@')[0].split(':')[0];
  let digits = withoutDomain.replace(/\D/g, '');
  if (!digits) return '';

  if (isLid) {
    return `${digits}@lid`;
  }

  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  } else if (digits.startsWith('8') && digits.length >= 9 && digits.length <= 13) {
    digits = '62' + digits;
  }

  return digits;
}

/**
 * Mengambil hanya digit inti nomor/ID tanpa domain @lid / @s.whatsapp.net
 * untuk kebutuhan key map sesi in-memory.
 */
function normalizeSessionKey(raw) {
  const normalized = normalizeWaIdentity(raw);
  return normalized.split('@')[0];
}

/**
 * Menyimpan pesan flash dengan format ganda { msg, type, text }
 * agar kompatibel dengan inc/admin_layout.js dan seluruh route admin.
 */
function setFlash(req, msg, type = 'success') {
  if (!req || !req.session) return;
  const cleanMsg = String(msg || '').trim();
  req.session.flash = {
    msg: cleanMsg,
    text: cleanMsg,
    type: String(type || 'success')
  };
}

/**
 * Membaca sekaligus menghapus pesan flash dari session.
 */
function consumeFlash(req) {
  if (!req || !req.session || !req.session.flash) return null;
  const flash = req.session.flash;
  delete req.session.flash;
  return flash;
}

/**
 * Menyimpan flash lalu redirect dengan memastikan session tersimpan terlebih dahulu.
 */
function redirectWithFlash(req, res, targetUrl, msg, type = 'success') {
  if (req && req.session) {
    setFlash(req, msg, type);
    return req.session.save(() => res.redirect(targetUrl));
  }
  return res.redirect(targetUrl);
}

/**
 * Menghapus file upload sementara/terpindah secara aman saat validasi atau query gagal.
 */
function cleanupUploadedFiles(files) {
  if (!files) return 0;
  const list = Array.isArray(files) ? files : [files];
  let removed = 0;

  for (const item of list) {
    const targetPath = typeof item === 'string' ? item : item && (item.path || item.dest);
    if (!targetPath) continue;
    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        removed++;
      }
    } catch (err) {
      console.warn('Gagal menghapus file sementara:', err.message);
    }
    }
  return removed;
}

module.exports = {
  normalizeWaIdentity,
  normalizeSessionKey,
  setFlash,
  consumeFlash,
  redirectWithFlash,
  cleanupUploadedFiles
};