'use strict';

const assert = require('assert');
const chatbot = require('../modules/chatbot');

async function main() {
  const phone = '628123456789';
  const sentMessages = [];
  const loggedReplies = [];
  const now = Date.now();

  chatbot.restoreState({
    idleTimeoutMinutes: 1,
    _rawSessions: {
      [phone]: {
        phone,
        jid: `${phone}@s.whatsapp.net`,
        senderIdentifier: phone,
        isSimulator: false,
        lastActivity: now - 61_000,
        messages: []
      }
    }
  });
  chatbot.registerRuntimeContext({
    async sendWAMessage(jid, message) {
      sentMessages.push({ jid, message });
    },
    async onBotReply(target, message, meta) {
      loggedReplies.push({ target, message, meta });
    }
  });

  try {
    await chatbot.runIdleSessionCleanup(now);

    const notice = '⏳✨ Sesi percakapan ditutup otomatis karena tidak ada aktivitas selama 1 menit.\n\n💬 Ingin bertanya lagi? Ketik *menu* untuk memulai sesi chat baru. 🌟';
    assert.deepStrictEqual(sentMessages, [{ jid: `${phone}@s.whatsapp.net`, message: notice }]);
    assert.strictEqual(loggedReplies.length, 1);
    assert.strictEqual(loggedReplies[0].target, phone);
    assert.strictEqual(loggedReplies[0].message, notice);
    assert.strictEqual(loggedReplies[0].meta.source, 'bot_idle_close');
    assert.strictEqual(chatbot.getActiveSessions()[phone], undefined);
    console.log('[OK] Penutupan sesi idle mengirim notifikasi WhatsApp dan mencatat balasan.');
  } finally {
    chatbot.clearSession(phone);
    chatbot.stop();
    if (global.__pajakBotSessionCleaner) {
      clearInterval(global.__pajakBotSessionCleaner);
      global.__pajakBotSessionCleaner = null;
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
