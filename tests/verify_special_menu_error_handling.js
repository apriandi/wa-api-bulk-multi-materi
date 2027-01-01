'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const chatbot = require('../modules/chatbot');
const specialMenuManager = require('../modules/special_menu_manager');

const menuCode = 'error_menu_test';
const modulePath = path.join(__dirname, '..', 'modules', 'special_menus', `${menuCode}.js`);
const db = {
  async query(sql) {
    if (sql.includes('FROM chatbot_settings')) return [[]];
    if (sql.includes('FROM chatbot_topics')) {
      return [[{
        topic_code: 'error_menu_topic',
        title: 'Menu uji error',
        category: 'Uji',
        is_enabled: 1,
        is_ai_learned_target: 0
      }]];
    }
    if (sql.includes('FROM chatbot_special_menus')) {
      return [[{
        id: 987654,
        menu_code: menuCode,
        module_file: `special_menus/${menuCode}.js`,
        menu_type: 'wizard',
        title: 'Submenu uji',
        topic_code: 'error_menu_topic',
        trigger_keywords: 'jalankan uji',
        is_enabled: 1,
        topic_is_enabled: 1
      }]];
    }
    if (sql.includes('FROM chatbot_special_menu_pdfs')) return [[]];
    if (sql.includes('SHOW COLUMNS FROM chatbot_knowledge')) return [[]];
    if (sql.includes('FROM chatbot_knowledge')) return [[]];
    if (sql.includes('FROM wa_greetings')) return [[]];
    if (sql.includes('FROM chatbot_unanswered')) return [[{ cnt: 0 }]];
    return [[]];
  }
};

async function main() {
  fs.mkdirSync(path.dirname(modulePath), { recursive: true });
  fs.writeFileSync(modulePath, [
    'const specialMenu = { menuCode: "error_menu_test", type: "wizard", title: "Submenu uji", topicCode: "error_menu_topic" };',
    'function isWizardTrigger() { throw new Error("trigger failure"); }',
    'function handleWizardStep() { throw new Error("step failure"); }',
    'module.exports = { specialMenu, isWizardTrigger, handleWizardStep };'
  ].join('\n'));

  try {
    await chatbot.loadKnowledge(db);
    const result = await chatbot.simulateChat(db, 'special_menu_error_test', 'jalankan uji', { reset: true });
    assert.strictEqual(result.source, 'special_menu_wizard_error');
    assert(result.reply.includes('submenu *Submenu uji* sedang mengalami kendala'));
    assert.strictEqual(chatbot.getActiveSessions().special_menu_error_test.specialMenuCode, null);
    assert.strictEqual(chatbot.getActiveSessions().special_menu_error_test.stepKey, null);
    console.log('[OK] Error pada trigger dan langkah submenu wizard tertangani tanpa menggagalkan chat.');
  } finally {
    chatbot.clearSession('special_menu_error_test');
    chatbot.stop();
    specialMenuManager.deleteGeneratedModule(menuCode);
    if (global.__pajakBotSessionCleaner) {
      clearInterval(global.__pajakBotSessionCleaner);
      global.__pajakBotSessionCleaner = null;
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
