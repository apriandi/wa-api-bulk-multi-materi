'use strict';

const assert = require('assert');
const { selectTopicFromQuery } = require('../modules/chatbot');

const topics = [
  {
    topic_code: 'general',
    is_enabled: 1,
    trigger_keywords: 'pajak,npwp,efin,spt,djp'
  },
  {
    topic_code: 'pmk_umum',
    is_enabled: 1,
    trigger_keywords: 'pmk, peraturan menteri keuangan'
  },
  {
    topic_code: 'coretax',
    is_enabled: 1,
    trigger_keywords: 'coretax, sistem inti administrasi perpajakan'
  }
];

function main() {
  assert.strictEqual(selectTopicFromQuery('Coretax', topics)?.topic_code, 'coretax');
  assert.strictEqual(selectTopicFromQuery('syarat SPT Coretax', topics)?.topic_code, 'coretax');
  assert.strictEqual(selectTopicFromQuery('PMK Coretax', topics)?.topic_code, 'coretax');
  assert.strictEqual(
    selectTopicFromQuery('Coretax', topics.map((topic) => ({ ...topic, is_enabled: 0 }))),
    null
  );
  console.log('[OK] Coretax mengungguli topik general pada kata pemicu yang sama.');
}

if (require.main === module) {
  try {
    main();
  } finally {
    if (global.__pajakBotSessionCleaner) {
      clearInterval(global.__pajakBotSessionCleaner);
      global.__pajakBotSessionCleaner = null;
    }
  }
}

module.exports = { main };
