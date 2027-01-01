'use strict';

const assert = require('assert');
const chatbot = require('../modules/chatbot');

const topics = [
  {
    topic_code: 'pmk_umum',
    title: 'Materi Aktif dari DB',
    category: 'PMK',
    is_enabled: 1,
    is_ai_learned_target: 0,
    trigger_keywords: 'pmk'
  },
  {
    topic_code: 'disabled_topic',
    title: 'Materi Nonaktif',
    category: 'TEST',
    is_enabled: 0,
    is_ai_learned_target: 0,
    trigger_keywords: 'nonaktif'
  }
];

const specialMenus = [
  {
    id: 1,
    menu_code: 'kep239',
    module_file: 'kep239_wizard.js',
    menu_type: 'wizard',
    title: 'Panduan KEP-239',
    description: 'Panduan khusus.',
    topic_code: 'pmk_umum',
    trigger_keywords: 'kep 239,simulasi',
    is_enabled: 1,
    topic_is_enabled: 1,
    source_pdf_filename: null
  },
  {
    id: 2,
    menu_code: 'gmt',
    module_file: 'special_menus/gmt.js',
    menu_type: 'pdf_qa',
    title: 'Global Minimum Tax dari DB',
    description: 'Menu khusus.',
    topic_code: 'pmk_umum',
    trigger_keywords: 'gmt,minimum tax',
    is_enabled: 1,
    topic_is_enabled: 1,
    source_pdf_filename: 'gmt.pdf'
  }
];

const db = {
  async query(sql) {
    if (sql.includes('FROM chatbot_settings')) {
      return [[
        { setting_key: 'bot_name', setting_value: 'Bot Uji' },
        {
          setting_key: 'custom_greeting_header',
          setting_value: 'Perkenalkan, saya {admin}, Petugas Layanan Informasi.'
        }
      ]];
    }
    if (sql.includes('FROM chatbot_topics')) return [topics];
    if (sql.includes('FROM chatbot_special_menus')) return [specialMenus];
    if (sql.includes('FROM chatbot_special_menu_pdfs')) return [[]];
    if (sql.includes('SHOW COLUMNS FROM chatbot_knowledge')) return [[]];
    if (sql.includes('FROM chatbot_knowledge')) return [[]];
    if (sql.includes('FROM wa_greetings')) {
      return [[{
        type: 'intro',
        content: 'Perkenalkan, saya {admin}, Petugas Layanan Informasi.'
      }]];
    }
    if (sql.includes('FROM chatbot_unanswered')) return [[{ cnt: 0 }]];
    return [[]];
  }
};

async function main() {
  try {
    await chatbot.loadKnowledge(db);
    const result = await chatbot.simulateChat(db, 'greeting_test', 'halo', { reset: true });
    const reply = result.reply;

    assert(reply.includes('Perkenalkan, saya *Bot Uji*'));
    assert(!reply.includes('{admin}'));
    assert(!reply.includes('Petugas Layanan Informasi'));
    assert(reply.includes('📚 *Materi aktif:* *PMK*'));
    assert(!reply.includes('Materi Nonaktif'));
    assert(!reply.includes('*1.*'));
    assert(reply.includes('💬 Silakan ketik pertanyaan Anda.'));
    assert(reply.includes('🔹 Ketik *kep 239* untuk Panduan KEP-239'));
    assert(reply.includes('🔹 Ketik *gmt* untuk Global Minimum Tax dari DB'));
    assert(!reply.includes(' · 🔹'));
    console.log('[OK] Sapaan bot, materi aktif DB, dan submenu khusus tampil tanpa nomor pilihan.');
  } finally {
    chatbot.clearSession('greeting_test');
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
