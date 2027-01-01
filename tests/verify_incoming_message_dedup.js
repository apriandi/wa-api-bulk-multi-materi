'use strict';

const assert = require('assert');
const chatRealtime = require('../modules/chat_realtime');

async function main() {
  let storedMessage = false;
  let insertedMessages = 0;
  const db = {
    async query(sql) {
      if (sql.includes('SELECT id FROM chatbot_chat_logs WHERE wa_msg_id')) {
        return [storedMessage ? [{ id: 1 }] : []];
      }
      if (sql.includes('INSERT INTO chatbot_chat_logs')) {
        storedMessage = true;
        insertedMessages += 1;
        return [{ insertId: insertedMessages }];
      }
      if (sql.includes('INSERT INTO chatbot_chat_threads')) return [{ insertId: 1 }];
      return [[]];
    }
  };
  const msg = {
    key: {
      id: 'offline-message-1',
      remoteJid: '6281234567890@s.whatsapp.net',
      fromMe: false
    },
    message: { conversation: 'Pesan saat WhatsApp offline' }
  };

  const first = await chatRealtime.processIncomingWaMessage({ db, msg });
  const replay = await chatRealtime.processIncomingWaMessage({ db, msg });

  assert.strictEqual(first.saved.message, 'Pesan saat WhatsApp offline');
  assert.strictEqual(replay.duplicate, true);
  assert.strictEqual(insertedMessages, 1);
  console.log('[OK] Pesan replayed dari Baileys tidak disimpan dua kali.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
