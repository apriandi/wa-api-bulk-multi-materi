'use strict';

const fs = require('fs');
const path = require('path');

let downloadMediaMessage = null;
try {
  const baileys = require('@whiskeysockets/baileys');
  downloadMediaMessage = baileys.downloadMediaMessage || baileys.default?.downloadMediaMessage || null;
} catch (err) {
  console.warn('[chat_realtime] Optional dependency @whiskeysockets/baileys not loaded (sync):', err.message);
}

async function ensureBaileysMediaDownloader() {
  if (typeof downloadMediaMessage === 'function') return downloadMediaMessage;
  try {
    const baileys = await import('@whiskeysockets/baileys');
    downloadMediaMessage = baileys.downloadMediaMessage || baileys.default?.downloadMediaMessage || null;
  } catch (err) {
    console.warn('[chat_realtime] Optional dependency @whiskeysockets/baileys not loaded (async):', err.message);
  }
  return downloadMediaMessage;
}

const sseClients = new Set();
let schemaEnsured = false;

function normalizeThreadPhone(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const noDevice = str.replace(/:\d+(?=@)/, '');
  if (noDevice.endsWith('@lid')) {
    const lidDigits = noDevice.split('@')[0].replace(/\D/g, '');
    return lidDigits ? `${lidDigits}@lid` : '';
  }
  const base = noDevice.split('@')[0].replace(/\D/g, '');
  if (!base) return '';
  if (base.startsWith('0')) return '62' + base.slice(1);
  if (base.startsWith('8') && base.length >= 9 && base.length <= 13) return '62' + base;
  return base;
}

function addSseClient(req, res) {
  if (!res && req && typeof req.writeHead === 'function') {
    res = req;
    req = null;
  }
  if (req && req.socket && typeof req.socket.setTimeout === 'function') {
    req.socket.setTimeout(0);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  res.write(`retry: 3000\nevent: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
  if (typeof res.flush === 'function') {
    try { res.flush(); } catch (err) { console.warn('[chat_realtime] Failed to flush initial SSE headers:', err.message); }
  }

  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch (_) {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
}

function broadcastChatEvent(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
      if (typeof client.flush === 'function') client.flush();
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

async function ensureChatMediaSchema(db) {
  if (schemaEnsured) return;
  if (!db || typeof db.query !== 'function') {
    throw new Error('Koneksi database tidak tersedia untuk memeriksa skema chat realtime.');
  }
  try {
    await db.query(
      'SELECT id, msg_type, media_url, media_mime, media_name, wa_msg_id, quoted_text, meta_json FROM chatbot_chat_logs LIMIT 0'
    );
    await db.query('SELECT id, tab_key, label, icon, badge_color, sort_order, is_system FROM chatbot_chat_tabs LIMIT 0');
    await db.query('SELECT tab_key, last_read_msg_id FROM chatbot_chat_threads LIMIT 0');
    schemaEnsured = true;
  } catch (err) {
    throw new Error(
      `Skema chat realtime belum dimigrasikan. Jalankan "node install.js --migrate-only". Detail: ${err.message}`
    );
  }
}

async function syncThreadStateOnMessage(db, { phone, direction, message, source, insertId }) {
  if (!db || typeof db.query !== 'function' || !phone) return;
  const cleanPhone = normalizeThreadPhone(phone);
  if (!cleanPhone) return;

  const preview = String(message || '').slice(0, 500);
  const msgId = Number(insertId || 0);

  try {
    if (direction === 'in') {
      await db.query(
        `INSERT INTO chatbot_chat_threads
          (phone, status, tab_key, unread_count, last_read_msg_id, last_message, last_direction, last_activity, archived_at, archive_reason)
         VALUES (?, 'live', 'live', 1, ?, ?, 'in', NOW(), NULL, NULL)
         ON DUPLICATE KEY UPDATE
          last_read_msg_id = IF(tab_key = 'done' OR status = 'archived', GREATEST(last_read_msg_id, ? - 1), last_read_msg_id),
          tab_key = IF(tab_key = 'done' OR status = 'archived' OR tab_key = '', 'live', tab_key),
          status = 'live',
          unread_count = unread_count + 1,
          last_message = VALUES(last_message),
          last_direction = 'in',
          last_activity = NOW(),
          archived_at = NULL,
          archive_reason = NULL`,
        [cleanPhone, Math.max(0, msgId - 1), preview, msgId]
      );
      broadcastChatEvent('thread_updated', { phone: cleanPhone, tabKey: 'live', status: 'live', unreadDelta: 1 });
    } else if (source === 'bot_idle_close') {
      await db.query(
        `INSERT INTO chatbot_chat_threads
          (phone, status, tab_key, unread_count, last_read_msg_id, last_message, last_direction, last_activity, archived_at, archive_reason)
         VALUES (?, 'archived', 'done', 0, ?, ?, 'out', NOW(), NOW(), 'idle_timeout')
         ON DUPLICATE KEY UPDATE
          status = 'archived',
          tab_key = 'done',
          unread_count = 0,
          last_read_msg_id = GREATEST(last_read_msg_id, ?),
          last_message = VALUES(last_message),
          last_direction = 'out',
          last_activity = NOW(),
          archived_at = NOW(),
          archive_reason = 'idle_timeout'`,
        [cleanPhone, msgId, preview, msgId]
      );
      broadcastChatEvent('thread_archived', { phone: cleanPhone, tabKey: 'done', reason: 'idle_timeout' });
    } else if (source === 'admin_takeover' || source === 'admin_manual') {
      await db.query(
        `INSERT INTO chatbot_chat_threads
          (phone, status, tab_key, unread_count, last_read_msg_id, last_message, last_direction, last_activity)
         VALUES (?, 'live', 'live', 0, ?, ?, 'out', NOW())
         ON DUPLICATE KEY UPDATE
          status = 'live',
          tab_key = IF(tab_key = 'done' OR tab_key = '', 'live', tab_key),
          unread_count = 0,
          last_read_msg_id = GREATEST(last_read_msg_id, ?),
          last_message = VALUES(last_message),
          last_direction = 'out',
          last_activity = NOW()`,
        [cleanPhone, msgId, preview, msgId]
      );
      broadcastChatEvent('thread_updated', { phone: cleanPhone, tabKey: 'live', unreadCount: 0 });
	} else {
      await db.query(
        `INSERT INTO chatbot_chat_threads
          (phone, status, tab_key, unread_count, last_message, last_direction, last_activity)
         VALUES (?, 'live', 'live', 0, ?, 'out', NOW())
         ON DUPLICATE KEY UPDATE
          last_message = VALUES(last_message),
          last_direction = 'out',
          last_activity = NOW()`,
        [cleanPhone, preview]
      );
      broadcastChatEvent('thread_updated', { phone: cleanPhone });
    }
  } catch (err) {
    console.warn('[chat_realtime] Error updating thread state:', err.message);
  }
}

async function getConversationBoundaryAndMarkRead(db, phone, adminUsername = 'admin') {
  if (!db || typeof db.query !== 'function' || !phone) {
    return { boundaryMsgId: 0, unreadBeforeOpen: 0, tabKey: 'live' };
  }
  await ensureChatMediaSchema(db);
  const cleanPhone = normalizeThreadPhone(phone);
  const digits = cleanPhone.replace(/@lid$/, '');
  if (!digits) return { boundaryMsgId: 0, unreadBeforeOpen: 0, tabKey: 'live' };

  let boundaryMsgId = 0;
  let unreadBeforeOpen = 0;
  let tabKey = 'live';

  try {
    const [rows] = await db.query(
      'SELECT last_read_msg_id, unread_count, tab_key FROM chatbot_chat_threads WHERE phone = ? OR phone = ? OR phone = ? LIMIT 1',
      [cleanPhone, digits, `${digits}@lid`]
    );
    if (rows.length > 0) {
      boundaryMsgId = Number(rows[0].last_read_msg_id || 0);
      unreadBeforeOpen = Number(rows[0].unread_count || 0);
      tabKey = rows[0].tab_key || 'live';
    }

    const [maxRows] = await db.query(
      'SELECT COALESCE(MAX(id), 0) AS max_id FROM chatbot_chat_logs WHERE phone = ? OR phone = ? OR phone = ?',
      [cleanPhone, digits, `${digits}@lid`]
    );
    const currentMaxId = Number(maxRows[0]?.max_id || 0);

    await db.query(
      `UPDATE chatbot_chat_threads
       SET unread_count = 0,
           last_read_msg_id = GREATEST(last_read_msg_id, ?),
           opened_by = ?,
           opened_at = NOW()
       WHERE phone = ? OR phone = ? OR phone = ?`,
      [currentMaxId, String(adminUsername || 'admin').slice(0, 64), cleanPhone, digits, `${digits}@lid`]
    );
    broadcastChatEvent('thread_updated', { phone: cleanPhone, unreadCount: 0, openedBy: adminUsername });
  } catch (err) {
    console.warn('[chat_realtime] Error updating thread read state:', err.message);
  }
  return { boundaryMsgId, unreadBeforeOpen, tabKey };
}

async function moveThreadToTab(db, phone, targetTabKey = 'done', reason = 'manual_admin') {
  if (!db || typeof db.query !== 'function' || !phone) {
    throw new Error('Database atau nomor WA tidak valid');
  }
  await ensureChatMediaSchema(db);
  const cleanPhone = normalizeThreadPhone(phone);
  const digits = cleanPhone.replace(/@lid$/, '');
  if (!digits) {
    throw new Error('Format nomor WA tidak valid');
  }

  let cleanTab = String(targetTabKey || 'done')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 64) || 'done';

  if (cleanTab === 'archived') cleanTab = 'done';

  const [tabRows] = await db.query(
    'SELECT tab_key FROM chatbot_chat_tabs WHERE tab_key = ? LIMIT 1',
    [cleanTab]
  );
  if (!tabRows.length) {
    throw new Error(`Tab tujuan "${cleanTab}" tidak ditemukan di chatbot_chat_tabs`);
  }

  const isDone = cleanTab === 'done';
  const nextStatus = isDone ? 'archived' : 'live';
  const safeReason = isDone ? String(reason || 'manual_admin').slice(0, 64) : null;

  const [existingRows] = await db.query(
    'SELECT phone FROM chatbot_chat_threads WHERE phone = ? OR phone = ? OR phone = ? LIMIT 1',
    [cleanPhone, digits, `${digits}@lid`]
  );
  const targetPhone = existingRows.length > 0 ? existingRows[0].phone : cleanPhone;

  const [maxRows] = await db.query(
    'SELECT COALESCE(MAX(id), 0) AS max_id FROM chatbot_chat_logs WHERE phone = ? OR phone = ? OR phone = ?',
    [targetPhone, digits, `${digits}@lid`]
  );
  const maxId = Number(maxRows[0]?.max_id || 0);

  if (existingRows.length > 0) {
    await db.query(
       `UPDATE chatbot_chat_threads
        SET status = ?,
            tab_key = ?,
            unread_count = 0,
            last_read_msg_id = GREATEST(last_read_msg_id, ?),
            archived_at = ?,
            archive_reason = ?
        WHERE phone = ? OR phone = ? OR phone = ?`,
       [nextStatus, cleanTab, maxId, isDone ? new Date() : null, safeReason, cleanPhone, digits, `${digits}@lid`]
     );
  } else {
    // Sesuaikan `last_activity` jika kolom di tabel MySQL bernama `last_activity_at`
    await db.query(
      `INSERT INTO chatbot_chat_threads
        (phone, status, tab_key, unread_count, last_read_msg_id, last_activity, archived_at, archive_reason)
       VALUES (?, ?, ?, 0, ?, NOW(), ?, ?)`,
      [targetPhone, nextStatus, cleanTab, maxId, isDone ? new Date() : null, safeReason]
);
  }

  broadcastChatEvent('thread_moved', { phone: targetPhone, tabKey: cleanTab, status: nextStatus, reason: safeReason });
  broadcastChatEvent('thread_updated', { phone: targetPhone, tabKey: cleanTab, status: nextStatus, unreadCount: 0 });
  if (isDone) {
    broadcastChatEvent('thread_archived', { phone: targetPhone, tabKey: cleanTab, reason: safeReason });
  }

  return { phone: targetPhone, tabKey: cleanTab, status: nextStatus };
}

async function archiveChatThread(db, phone, reason = 'manual_admin') {
  return moveThreadToTab(db, phone, 'done', reason);
}

async function getTabsWithCounts(db) {
  if (!db || typeof db.query !== 'function') return [];
  await ensureChatMediaSchema(db);

  try {
    const [tabs] = await db.query(
      'SELECT id, tab_key, label, icon, badge_color, sort_order, is_system FROM chatbot_chat_tabs ORDER BY sort_order ASC, id ASC'
    );
    const [counts] = await db.query(`
      SELECT
        COALESCE(NULLIF(tab_key, ''), 'live') AS tab_key,
        COUNT(*) AS total_threads,
        SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END) AS unread_threads
      FROM chatbot_chat_threads
      GROUP BY COALESCE(NULLIF(tab_key, ''), 'live')
    `);

    const countMap = new Map();
    for (const c of counts) {
      countMap.set(c.tab_key, {
        total: Number(c.total_threads || 0),
        unread: Number(c.unread_threads || 0)
      });
    }

    return tabs.map((t) => {
      const stat = countMap.get(t.tab_key) || { total: 0, unread: 0 };
      return {
        ...t,
        thread_count: stat.total,
        unread_count: stat.unread
      };
    });
  } catch (_) {
    return [
      { tab_key: 'live', label: 'Pesan Masuk', icon: 'fas fa-inbox', badge_color: 'danger', sort_order: 1, is_system: 1, thread_count: 0, unread_count: 0 },
      { tab_key: 'done', label: 'Selesai', icon: 'fas fa-check-circle', badge_color: 'success', sort_order: 2, is_system: 1, thread_count: 0, unread_count: 0 }
    ];
  }
}

async function createCustomTab(db, { label, icon = 'fas fa-folder', badgeColor = 'primary' }) {
  await ensureChatMediaSchema(db);
  const cleanLabel = String(label || '').trim().slice(0, 80);
  if (!cleanLabel) throw new Error('Nama tab wajib diisi');

  const slug = cleanLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'tab';
  const tabKey = `${slug}_${Date.now().toString(36).slice(-4)}`;

  const allowedColors = new Set(['primary', 'secondary', 'success', 'danger', 'warning', 'info', 'dark']);
  const safeColor = allowedColors.has(badgeColor) ? badgeColor : 'primary';
  const safeIcon = String(icon || 'fas fa-folder').replace(/[^a-zA-Z0-9\s-]/g, '').slice(0, 64) || 'fas fa-folder';

  const [[maxRow]] = await db.query('SELECT COALESCE(MAX(sort_order), 2) AS max_ord FROM chatbot_chat_tabs');
  const nextOrder = Number(maxRow?.max_ord || 2) + 1;

  await db.query(
    'INSERT INTO chatbot_chat_tabs (tab_key, label, icon, badge_color, sort_order, is_system) VALUES (?, ?, ?, ?, ?, 0)',
    [tabKey, cleanLabel, safeIcon, safeColor, nextOrder]
  );

  broadcastChatEvent('tabs_updated', { action: 'create', tabKey });
  return { tab_key: tabKey, label: cleanLabel, icon: safeIcon, badge_color: safeColor, sort_order: nextOrder, is_system: 0 };
}

async function updateCustomTab(db, { tabKey, label, icon, badgeColor, sortOrder }) {
  await ensureChatMediaSchema(db);
  const key = String(tabKey || '').trim();
  if (!key) throw new Error('Tab tidak ditemukan');

  const cleanLabel = String(label || '').trim().slice(0, 80);
  if (!cleanLabel) throw new Error('Nama tab wajib diisi');

  const allowedColors = new Set(['primary', 'secondary', 'success', 'danger', 'warning', 'info', 'dark']);
  const safeColor = allowedColors.has(badgeColor) ? badgeColor : 'primary';
  const safeIcon = String(icon || 'fas fa-folder').replace(/[^a-zA-Z0-9\s-]/g, '').slice(0, 64) || 'fas fa-folder';
  const parsedOrder = Number(sortOrder || 10);
  const safeOrder = Number.isFinite(parsedOrder)
    ? Math.max(1, Math.min(999, Math.round(parsedOrder)))
    : 10;

  await db.query(
    'UPDATE chatbot_chat_tabs SET label = ?, icon = ?, badge_color = ?, sort_order = ? WHERE tab_key = ?',
    [cleanLabel, safeIcon, safeColor, safeOrder, key]
  );

  broadcastChatEvent('tabs_updated', { action: 'update', tabKey: key });
  return true;
}

async function deleteCustomTab(db, tabKey) {
  await ensureChatMediaSchema(db);
  const key = String(tabKey || '').trim();
  if (!key || key === 'live' || key === 'done') {
    throw new Error('Tab bawaan sistem (Pesan Masuk / Selesai) tidak dapat dihapus');
  }

  // Kembalikan seluruh percakapan di tab yang dihapus ke tab 'live'
  await db.query(
    "UPDATE chatbot_chat_threads SET tab_key = 'live', status = 'live' WHERE tab_key = ?",
    [key]
  );
  await db.query('DELETE FROM chatbot_chat_tabs WHERE tab_key = ? AND is_system = 0', [key]);

  broadcastChatEvent('tabs_updated', { action: 'delete', tabKey: key });
  return true;
}

async function getThreadsByTab(db, options = {}) {
  const { tab = 'live', search = '', limit = 80 } = options;
  if (!db || typeof db.query !== 'function') {
    return { tabs: [], threads: [], activeTab: 'live', liveCount: 0, liveUnreadCount: 0, archivedCount: 0 };
  }
  await ensureChatMediaSchema(db);

  const tabs = await getTabsWithCounts(db);
  const validKeys = new Set(tabs.map((t) => t.tab_key));
  const requestedTab = tab === 'archived' ? 'done' : String(tab || 'live').trim();
  const activeTab = validKeys.has(requestedTab) ? requestedTab : 'live';

  const liveTabObj = tabs.find((t) => t.tab_key === 'live') || { thread_count: 0, unread_count: 0 };
  const doneTabObj = tabs.find((t) => t.tab_key === 'done') || { thread_count: 0 };

  const cleanSearch = String(search || '').trim();
  const params = [activeTab];
  let whereSql = "COALESCE(NULLIF(t.tab_key, ''), 'live') = ?";

  if (cleanSearch) {
    whereSql += " AND (t.phone LIKE ? OR t.last_message LIKE ? OR COALESCE(NULLIF(w.name, ''), NULLIF(w.push_name, '')) LIKE ?)";
    params.push(`%${cleanSearch}%`, `%${cleanSearch}%`, `%${cleanSearch}%`);
  }

  params.push(Math.max(10, Math.min(Number(limit) || 80, 200)));

  const [rows] = await db.query(
     `SELECT
        t.phone,
        t.status,
        COALESCE(NULLIF(t.tab_key, ''), 'live') AS tab_key,
        t.unread_count,
        t.last_read_msg_id,
        t.last_message,
        t.last_direction,
        t.last_activity,
        t.archived_at,
        t.archive_reason,
        t.opened_by,
        MAX(COALESCE(NULLIF(w.name, ''), NULLIF(w.push_name, ''))) AS contact_name
      FROM chatbot_chat_threads t
      LEFT JOIN wa_contacts w
        ON (
          w.phone COLLATE utf8mb4_unicode_ci = REPLACE(t.phone, '@lid', '') COLLATE utf8mb4_unicode_ci
          OR w.lid COLLATE utf8mb4_unicode_ci = REPLACE(t.phone, '@lid', '') COLLATE utf8mb4_unicode_ci
        )
      WHERE COALESCE(NULLIF(t.tab_key, ''), 'live') = ? ${cleanSearch ? "AND (t.phone LIKE ? OR t.last_message LIKE ? OR COALESCE(NULLIF(w.name, ''), NULLIF(w.push_name, '')) LIKE ?)" : ''}
      GROUP BY
        t.phone, t.status, t.tab_key, t.unread_count, t.last_read_msg_id,
        t.last_message, t.last_direction, t.last_activity, t.archived_at, t.archive_reason, t.opened_by
      ORDER BY t.last_activity DESC
      LIMIT ?`,
     params
  ); // audit-ignore: cleanSearch selects a fixed SQL fragment; all search terms are bound parameters

  return {
    tabs,
    activeTab,
    threads: rows,
    liveCount: liveTabObj.thread_count,
    liveUnreadCount: liveTabObj.unread_count,
    archivedCount: doneTabObj.thread_count
  };
}

async function insertChatRecord(db, payload) {
  if (!db || typeof db.query !== 'function') return null;
  await ensureChatMediaSchema(db);

  const {
    phone,
    direction = 'in',
    message = '',
    source = 'bot',
    topic_code = 'general',
    msg_type = 'text',
    media_url = null,
    media_mime = null,
    media_name = null,
    wa_msg_id = null,
    quoted_text = null,
    meta = null
  } = payload;

  const cleanPhone = normalizeThreadPhone(phone);
  if (!cleanPhone) return null;

  const metaJson = meta ? JSON.stringify(meta) : null;
  const [res] = await db.query(
    `INSERT INTO chatbot_chat_logs
      (phone, direction, message, source, topic_code, msg_type, media_url, media_mime, media_name, wa_msg_id, quoted_text, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      cleanPhone,
      direction,
      String(message || '').slice(0, 4000),
      source,
      topic_code,
      msg_type,
      media_url,
      media_mime,
      media_name,
      wa_msg_id,
      quoted_text ? String(quoted_text).slice(0, 1000) : null,
      metaJson
    ]
  );

  const savedItem = {
    id: res.insertId,
    phone: cleanPhone,
    direction,
    message: String(message || ''),
    source,
    topic_code,
    msg_type,
    media_url,
    media_mime,
    media_name,
    wa_msg_id,
    quoted_text,
    meta: meta || null,
    created_at: new Date().toISOString()
  };

  await syncThreadStateOnMessage(db, {
    phone: cleanPhone,
    direction,
    message: savedItem.message,
    source,
    insertId: res.insertId
  });

  broadcastChatEvent('message', savedItem);
  return savedItem;
}

function unwrapMessageContent(rawMsg) {
  let m = rawMsg || {};
  for (let i = 0; i < 4; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m;
}

function extractQuotedText(msgContent) {
  const ctxInfo =
    msgContent.extendedTextMessage?.contextInfo ||
    msgContent.imageMessage?.contextInfo ||
    msgContent.videoMessage?.contextInfo ||
    msgContent.audioMessage?.contextInfo ||
    msgContent.documentMessage?.contextInfo ||
    msgContent.stickerMessage?.contextInfo;

  const q = ctxInfo?.quotedMessage;
  if (!q) return null;
  const inner = unwrapMessageContent(q);
  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    (inner.imageMessage ? '📷 Gambar' : null) ||
    (inner.videoMessage ? '🎬 Video' : null) ||
    (inner.audioMessage ? '🎤 Pesan Suara' : null) ||
    (inner.stickerMessage ? '💟 Stiker' : null) ||
    null
  );
}

function guessExtFromMime(mime) {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/3gpp': '.3gp',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'application/pdf': '.pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx'
  };
  return map[cleanMime] || '.bin';
}

async function saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime) {
  const downloader = await ensureBaileysMediaDownloader();
  if (typeof downloader !== 'function' || !uploadsDir) return null;
  try {
    const buffer = await downloader(
      msg,
      'buffer',
      {},
      {
        logger: { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; } },
        reuploadRequest:
          sock && typeof sock.updateMediaMessage === 'function'
            ? sock.updateMediaMessage.bind(sock)
            : undefined
      }
    );
    if (!buffer || !buffer.length) return null;

    const chatMediaDir = path.join(uploadsDir, 'chat_media');
    if (!fs.existsSync(chatMediaDir)) {
      fs.mkdirSync(chatMediaDir, { recursive: true });
    }

    const ext = guessExtFromMime(mime);
    const safeFileName = `wa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    const fullPath = path.join(chatMediaDir, safeFileName);
    fs.writeFileSync(fullPath, buffer);

    return `${basePath}/admin/chat-media/${encodeURIComponent(safeFileName)}`;
  } catch (_) {
    return null;
  }
}

async function processIncomingWaMessage({
  sock,
  msg,
  db,
  uploadsDir,
  basePath = '/wa-api',
  normalizeIndoPhone
}) {
  if (!msg || !msg.message || msg.key?.fromMe) return null;
  const rawJid = msg.key?.remoteJid || '';
  if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@g.us')) return null;

  let resolvedJid = rawJid;
  if (rawJid.endsWith('@lid')) {
    if (msg.key?.remoteJidAlt) {
      resolvedJid = msg.key.remoteJidAlt;
    } else if (sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const mapped = await sock.signalRepository.lidMapping.getPNForLID(rawJid);
        if (mapped) resolvedJid = mapped;
      } catch (err) {
        console.warn('[chat_realtime] Failed to resolve PN for LID:', err.message);
      }
}
  }

  const candidatePhone =
    typeof normalizeIndoPhone === 'function' ? normalizeIndoPhone(resolvedJid) : resolvedJid;
  const phone = normalizeThreadPhone(candidatePhone);
  if (!phone) return null;

  const content = unwrapMessageContent(msg.message);
  const waMsgId = msg.key?.id || null;
  const quotedText = extractQuotedText(content);

  if (content.reactionMessage) {
    const targetMsgId = content.reactionMessage.key?.id || '';
    const emoji = content.reactionMessage.text || '';
    if (db && targetMsgId) {
      try {
        const [rows] = await db.query(
          'SELECT id, meta_json FROM chatbot_chat_logs WHERE wa_msg_id = ? ORDER BY id DESC LIMIT 1',
          [targetMsgId]
        );
        if (rows.length > 0) {
          let meta = {};
          try {
            meta = rows[0].meta_json ? JSON.parse(rows[0].meta_json) : {};
          } catch (_) { /* intentionally ignored */ }
          if (!Array.isArray(meta.reactions)) meta.reactions = [];
          meta.reactions = meta.reactions.filter((r) => r.from !== phone);
          if (emoji) meta.reactions.push({ from: phone, emoji });
          await db.query('UPDATE chatbot_chat_logs SET meta_json = ? WHERE id = ?', [
            JSON.stringify(meta),
            rows[0].id
          ]);
          broadcastChatEvent('reaction', {
            phone,
            targetMsgId,
            targetLogId: rows[0].id,
            reactions: meta.reactions
          });
        
        }
      } catch (err) {
        console.warn('[chat_realtime] Error updating message reaction in DB:', err.message);
      }
}
    return { handledAsMediaOnly: true, msgType: 'reaction' };
  }

  if (db && waMsgId) {
    await ensureChatMediaSchema(db);
    const [existingRows] = await db.query(
      'SELECT id FROM chatbot_chat_logs WHERE wa_msg_id = ? LIMIT 1',
      [waMsgId]
    );
    if (existingRows.length) {
      return { duplicate: true, handledAsMediaOnly: true, msgType: 'duplicate' };
    }
  }

  if (content.imageMessage) {
    const mime = content.imageMessage.mimetype || 'image/jpeg';
    const caption = content.imageMessage.caption || '';
    const mediaUrl = await saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime);
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: caption || '📷 [Gambar]',
      source: 'user',
      msg_type: 'image',
      media_url: mediaUrl,
      media_mime: mime,
      media_name: 'image.jpg',
      wa_msg_id: waMsgId,
      quoted_text: quotedText
    });
    return { handledAsMediaOnly: !caption, msgType: 'image', saved };
  }

  if (content.stickerMessage) {
    const mime = content.stickerMessage.mimetype || 'image/webp';
    const isAnimated = Boolean(content.stickerMessage.isAnimated);
    const mediaUrl = await saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime);
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: isAnimated ? '💟 [Stiker Animasi]' : '💟 [Stiker]',
      source: 'user',
      msg_type: 'sticker',
      media_url: mediaUrl,
      media_mime: mime,
      media_name: 'sticker.webp',
      wa_msg_id: waMsgId,
      quoted_text: quotedText,
      meta: { isAnimated }
    });
    return { handledAsMediaOnly: true, msgType: 'sticker', saved };
  }

  if (content.videoMessage) {
    const mime = content.videoMessage.mimetype || 'video/mp4';
    const caption = content.videoMessage.caption || '';
    const isGif = Boolean(content.videoMessage.gifPlayback);
    const mediaUrl = await saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime);
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: caption || (isGif ? '🎞️ [GIF]' : '🎬 [Video]'),
      source: 'user',
      msg_type: 'video',
      media_url: mediaUrl,
      media_mime: mime,
      media_name: 'video.mp4',
      wa_msg_id: waMsgId,
      quoted_text: quotedText,
      meta: { isGif }
    });
    return { handledAsMediaOnly: !caption, msgType: 'video', saved };
  }

  if (content.audioMessage) {
    const mime = content.audioMessage.mimetype || 'audio/ogg; codecs=opus';
    const isPtt = Boolean(content.audioMessage.ptt);
    const seconds = Number(content.audioMessage.seconds || 0);
    const mediaUrl = await saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime);
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: isPtt ? `🎤 [Voice Note ${seconds ? seconds + 'd' : ''}]` : '🎵 [Audio]',
      source: 'user',
      msg_type: isPtt ? 'ptt' : 'audio',
      media_url: mediaUrl,
      media_mime: mime,
      media_name: isPtt ? 'voice_note.ogg' : 'audio.ogg',
      wa_msg_id: waMsgId,
      quoted_text: quotedText,
      meta: { isPtt, seconds }
    });
    return { handledAsMediaOnly: true, msgType: isPtt ? 'ptt' : 'audio', saved };
  }

  if (content.documentMessage) {
    const mime = content.documentMessage.mimetype || 'application/octet-stream';
    const fileName = content.documentMessage.fileName || 'dokumen';
    const caption = content.documentMessage.caption || '';
    const mediaUrl = await saveBaileysMediaToDisk(sock, msg, uploadsDir, basePath, mime);
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: caption || `📄 [Dokumen: ${fileName}]`,
      source: 'user',
      msg_type: 'document',
      media_url: mediaUrl,
      media_mime: mime,
      media_name: fileName,
      wa_msg_id: waMsgId,
      quoted_text: quotedText
    });
    return { handledAsMediaOnly: !caption, msgType: 'document', saved };
  }

  if (content.locationMessage || content.liveLocationMessage) {
    const loc = content.locationMessage || content.liveLocationMessage;
    const lat = Number(loc.degreesLatitude || 0);
    const lng = Number(loc.degreesLongitude || 0);
    const locName = loc.name || loc.address || 'Lokasi dibagikan';
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: `📍 [Lokasi: ${locName}] (${lat}, ${lng})`,
      source: 'user',
      msg_type: 'location',
      wa_msg_id: waMsgId,
      quoted_text: quotedText,
      meta: { lat, lng, name: locName }
    });
    return { handledAsMediaOnly: true, msgType: 'location', saved };
  }

  if (content.contactMessage || content.contactsArrayMessage) {
    const list = content.contactsArrayMessage?.contacts || [content.contactMessage];
    const parsedContacts = list
      .filter(Boolean)
      .map((c) => {
        const vcard = String(c.vcard || '');
        const telMatch = vcard.match(/TEL[^:]*:([^\r\n]+)/i);
        return {
          displayName: c.displayName || 'Kontak WA',
          phone: telMatch ? telMatch[1].trim() : '-'
        };
      });
    const summary = parsedContacts.map((c) => `${c.displayName} (${c.phone})`).join(', ');
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: `👤 [Kontak: ${summary}]`,
      source: 'user',
      msg_type: 'contact',
      wa_msg_id: waMsgId,
      quoted_text: quotedText,
      meta: { contacts: parsedContacts }
    });
    return { handledAsMediaOnly: true, msgType: 'contact', saved };
  }

  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  if (text) {
    const saved = await insertChatRecord(db, {
      phone,
      direction: 'in',
      message: text,
      source: 'user',
      msg_type: 'text',
      wa_msg_id: waMsgId,
      quoted_text: quotedText
    });
    return { handledAsMediaOnly: false, msgType: 'text', saved };
  }

  return null;
}

module.exports = {
  addSseClient,
  broadcastChatEvent,
  ensureChatMediaSchema,
  insertChatRecord,
  processIncomingWaMessage,
  getConversationBoundaryAndMarkRead,
  moveThreadToTab,
  archiveChatThread,
  getTabsWithCounts,
  createCustomTab,
  updateCustomTab,
  deleteCustomTab,
  getThreadsByTab,
  normalizeThreadPhone
};