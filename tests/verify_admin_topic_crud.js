'use strict';

const assert = require('assert');
const registerAdminChatbotRoutes = require('../routes/admin_chatbot');

function createHarness({
  topic = { id: 7, topic_code: 'topic_a', is_enabled: 0 },
  knowledgeRows = [],
  activeSessions = [],
  settings = [
    { setting_key: 'ai_learned_default_topic', setting_value: 'general' },
    { setting_key: 'ai_learned_allowed_topics', setting_value: '[]' },
    { setting_key: 'pdf_topic_mapping', setting_value: '{}' }
  ],
  pdfFiles = []
} = {}) {
  const registeredRoutes = new Map();
  const calls = [];
  let reloaded = false;
  let renderedBodyHtml = '';
  const connection = {
    async beginTransaction() {
      calls.push('begin');
    },
    async commit() {
      calls.push('commit');
    },
    async rollback() {
      calls.push('rollback');
    },
    release() {
      calls.push('release');
    },
    async query(sql) {
      calls.push(sql);
      if (sql.includes('SELECT id, topic_code, is_enabled FROM chatbot_topics')) {
        return [[topic], []];
      }
      if (sql.includes('SELECT topic_code, COUNT(*) AS total FROM chatbot_knowledge')) {
        return [knowledgeRows, []];
      }
      if (sql.includes('SELECT setting_key, setting_value FROM chatbot_settings')) {
        return [settings, []];
      }
      if (sql.startsWith('DELETE FROM chatbot_topics')) {
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected connection query: ${sql}`);
    }
  };
  const db = {
    async getConnection() {
      return connection;
    },
    async query(sql, params) {
      calls.push(sql);
      if (sql.startsWith('SELECT * FROM chatbot_topics')) return [[topic], []];
      if (sql.startsWith('SELECT topic_code, COUNT(*) AS total FROM chatbot_knowledge')) {
        return [knowledgeRows, []];
      }
      if (sql.startsWith('SELECT setting_key, setting_value FROM chatbot_settings')) {
        return [settings, []];
      }
      if (sql.startsWith('SELECT id FROM chatbot_topics WHERE topic_code')) return [[], []];
      if (sql.startsWith('SELECT topic_code FROM chatbot_topics WHERE id')) {
        return [[{ topic_code: topic.topic_code }], []];
      }
      if (sql.startsWith('INSERT INTO chatbot_topics')) return [{ insertId: 9 }, []];
      if (sql.startsWith('UPDATE chatbot_topics')) return [{ affectedRows: 1 }, []];
      throw new Error(`Unexpected pool query: ${sql}`);
    }
  };
  const app = {
    get(path, ...handlers) {
      registeredRoutes.set(`GET ${path}`, handlers);
    },
    post(path, ...handlers) {
      registeredRoutes.set(`POST ${path}`, handlers);
    }
  };
  const ctx = {
    db,
    BASE_PATH: '/wa-api',
    getChatbot: () => ({
      getState: () => ({ activeSessions }),
      async loadKnowledge() {
        reloaded = true;
      }
    }),
    getGeminiRag: () => ({ listPdfFiles: () => pdfFiles }),
    reloadChatbotModule: () => {},
    uploadPdf: {},
    csrfProtection: () => {},
    adminSession: (req, res, next) => next(),
    escapeHtml: (value) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    log: () => {},
    renderPage: (req, res, options) => {
      renderedBodyHtml = options.content;
      return renderedBodyHtml;
    }
  };

  registerAdminChatbotRoutes(app, ctx);

  function handler(method, path) {
    const stack = registeredRoutes.get(`${method} ${path}`);
    assert(stack, `Expected route ${method} ${path} to be registered`);
    return stack[stack.length - 1];
  }

  async function invoke(method, path, body = {}) {
    const response = {
      redirectUrl: '',
      redirect(url) {
        this.redirectUrl = url;
        return this;
      }
    };
    const request = {
      body,
      csrfToken: () => 'csrf-test-token',
      session: {
        flash: null,
        save(callback) {
          callback();
        }
      }
    };
    await handler(method, path)(request, response);
    return { request, response };
  }

  return {
    calls,
    handler,
    invoke,
    get reloaded() { return reloaded; },
    get renderedBodyHtml() { return renderedBodyHtml; }
  };
}

async function main() {
  const base = '/wa-api/admin/chatbot/topics';

  const topicPage = createHarness({
    topic: { id: 7, topic_code: 'topic_a', title: 'Topik A', category: 'UU', is_enabled: 1 }
  });
  await topicPage.invoke('GET', base);
  assert.match(topicPage.renderedBodyHtml, /id="createTopicModal"/);
  assert.match(topicPage.renderedBodyHtml, /fa-lock/);
  assert.doesNotMatch(topicPage.renderedBodyHtml, /table-responsive/);
  assert.doesNotMatch(
    topicPage.renderedBodyHtml,
    /topik masih aktif; nonaktifkan terlebih dahulu/
  );

  const activeTopic = createHarness({
    topic: { id: 7, topic_code: 'topic_a', is_enabled: 1 }
  });
  const activeResult = await activeTopic.invoke('POST', `${base}/delete`, { id: '7' });
  assert(activeTopic.calls.includes('rollback'));
  assert(!activeTopic.calls.some((sql) => String(sql).startsWith('DELETE FROM chatbot_topics')));
  assert.match(activeResult.request.session.flash.text, /masih aktif/);

  const assignedPdf = createHarness({
    topic: { id: 7, topic_code: 'topic_a', is_enabled: 0 },
    settings: [
      { setting_key: 'ai_learned_default_topic', setting_value: 'general' },
      { setting_key: 'ai_learned_allowed_topics', setting_value: '[]' },
      { setting_key: 'pdf_topic_mapping', setting_value: '{"law.pdf":"topic_a"}' }
    ]
  });
  const pdfResult = await assignedPdf.invoke('POST', `${base}/delete`, { id: '7' });
  assert(!assignedPdf.calls.some((sql) => String(sql).startsWith('DELETE FROM chatbot_topics')));
  assert.match(pdfResult.request.session.flash.text, /PDF\/peraturan masih terdaftar/);

  const referencedKnowledge = createHarness({
    topic: { id: 7, topic_code: 'topic_a', is_enabled: 0 },
    knowledgeRows: [{ topic_code: 'topic_a', total: 2 }]
  });
  const knowledgeResult = await referencedKnowledge.invoke('POST', `${base}/delete`, { id: '7' });
  assert(!referencedKnowledge.calls.some((sql) => String(sql).startsWith('DELETE FROM chatbot_topics')));
  assert.match(knowledgeResult.request.session.flash.text, /Knowledge Base masih memakai/);

  const activeSessionTopic = createHarness({
    topic: { id: 7, topic_code: 'topic_a', is_enabled: 0 },
    activeSessions: [{ lastTopicCode: 'topic_a', remainingIdleSec: 60 }]
  });
  const sessionResult = await activeSessionTopic.invoke('POST', `${base}/delete`, { id: '7' });
  assert(
    !activeSessionTopic.calls.some((sql) => String(sql).startsWith('DELETE FROM chatbot_topics'))
  );
  assert.match(sessionResult.request.session.flash.text, /sesi percakapan aktif/);

  const deletableTopic = createHarness({
    topic: { id: 7, topic_code: 'topic_a', is_enabled: 0 }
  });
  const deleteResult = await deletableTopic.invoke('POST', `${base}/delete`, { id: '7' });
  assert(deletableTopic.calls.some((sql) => String(sql).startsWith('DELETE FROM chatbot_topics')));
  assert(deletableTopic.calls.includes('commit'));
  assert(deletableTopic.reloaded);
  assert.match(deleteResult.request.session.flash.text, /berhasil dihapus/);

  const malformedDelete = createHarness();
  const malformedResult = await malformedDelete.invoke('POST', `${base}/delete`, null);
  assert.match(malformedResult.request.session.flash.text, /Gagal menghapus topik/);
  assert.deepStrictEqual(malformedDelete.calls, []);

  const saveTopic = createHarness();
  await saveTopic.invoke('POST', `${base}/save`, {
    topic_code: 'new_topic',
    title: 'Topik Baru',
    category: 'UU',
    sort_order: '12',
    is_enabled: '1',
    is_ai_learned_target: '1'
  });
  assert(saveTopic.calls.some((sql) => String(sql).startsWith('INSERT INTO chatbot_topics')));
  assert(saveTopic.reloaded);

  const updateTopic = createHarness();
  await updateTopic.invoke('POST', `${base}/save`, {
    id: '7',
    topic_code: 'attempted_code_change',
    title: 'Judul Diperbarui',
    category: 'UU',
    sort_order: '14',
    is_enabled: '0'
  });
  const updateSql = updateTopic.calls.find((sql) =>
    String(sql).startsWith('UPDATE chatbot_topics')
  );
  assert(updateSql);
  assert(!updateSql.includes('topic_code ='));
  assert(updateTopic.reloaded);

  console.log('[OK] CRUD topik, blokir referensi, dan penghapusan aman terverifikasi.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
