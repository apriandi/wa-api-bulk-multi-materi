'use strict';

const assert = require('assert');
const registerAdminChatbotRoutes = require('../routes/admin_chatbot');
const geminiRag = require('../modules/gemini_rag');

function createHarness(dbReady, query) {
  const routes = new Map();
  const app = {
    get(path, ...handlers) {
      routes.set(`GET ${path}`, handlers);
    },
    post(path, ...handlers) {
      routes.set(`POST ${path}`, handlers);
    }
  };
  const context = {
    db: { query },
    getDbState: () => ({ dbReady }),
    adminSession: (_req, _res, next) => next(),
    onlyAdmin: (_req, _res, next) => next(),
    csrfProtection: (_req, _res, next) => next(),
    escapeHtml: (value) => String(value),
    renderPage: (_req, res, page) => {
      res.renderedPage = page;
    },
    getChatbot: () => ({
      loadKnowledge: async () => ({}),
      getState: () => ({ activeSessions: [] })
    }),
    getGeminiRag: () => ({
      FASTEMBED_PROVIDER_ID: geminiRag.FASTEMBED_PROVIDER_ID,
      FASTEMBED_DEFAULT_MODEL: geminiRag.FASTEMBED_DEFAULT_MODEL,
      getProviders: async () => [{ id: 'hf-local', name: 'Hugging Face lokal' }]
    })
  };
  registerAdminChatbotRoutes(app, context);
  return routes;
}

function createRequest(path, accept = 'text/html,application/xhtml+xml,*/*') {
  return {
    path,
    csrfToken: () => 'test-csrf-token',
    session: {
      user: { role: 'admin' },
      save(callback) {
        callback();
      }
    },
    get: (name) => name.toLowerCase() === 'accept' ? accept : ''
  };
}

function createResponse() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
    send(payload) {
      this.payload = payload;
      return this;
    },
    redirect(location) {
      this.location = location;
      return this;
    }
  };
}

async function main() {
  const offlineMessage = 'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.';

  const offlineRoutes = createHarness(false, async () => [[]]);
  const offlineReq = createRequest('/wa-api/admin/chatbot/topics');
  const offlineRes = createResponse();
  const offlineHandlers = offlineRoutes.get('GET /wa-api/admin/chatbot/topics');
  offlineHandlers[0](offlineReq, offlineRes, () => {
    throw new Error('Route should stop when MySQL is offline.');
  });
  assert.strictEqual(offlineRes.location, '/wa-api/admin/dashboard');
  assert.strictEqual(offlineReq.session.flash.text, offlineMessage);

  const jsonReq = createRequest('/wa-api/admin/chatbot/topics', 'application/json');
  const jsonRes = createResponse();
  offlineHandlers[0](jsonReq, jsonRes, () => {
    throw new Error('Route should stop when MySQL is offline.');
  });
  assert.strictEqual(jsonRes.statusCode, 503);
  assert.deepStrictEqual(jsonRes.payload, { ok: false, error: offlineMessage });

  const pageRoutes = createHarness(true, async () => [[]]);
  const pageReq = createRequest('/wa-api/admin/chatbot');
  const pageRes = createResponse();
  await pageRoutes.get('GET /wa-api/admin/chatbot')[2](pageReq, pageRes);
  assert(
    pageRes.renderedPage?.content.includes('hf-local'),
    'Halaman chatbot harus merender daftar provider embedding.'
  );
  assert(
    pageRes.renderedPage?.content.includes('FastEmbed Lokal — multilingual Indonesia (ONNX)'),
    'Halaman chatbot harus menawarkan provider FastEmbed lokal.'
  );

  const connectionError = Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED'
  });
  const failingRoutes = createHarness(true, async () => {
    throw connectionError;
  });
  const failingReq = createRequest('/wa-api/admin/chatbot/greetings');
  const failingRes = createResponse();
  const failingHandlers = failingRoutes.get('GET /wa-api/admin/chatbot/greetings');
  failingHandlers[0](failingReq, failingRes, () => {});
  failingHandlers[1](failingReq, failingRes, () => {});
  await failingHandlers[2](failingReq, failingRes);
  assert.strictEqual(failingRes.location, '/wa-api/admin/dashboard');
  assert.strictEqual(failingReq.session.flash.text, offlineMessage);

  console.log('[OK] Menu Chatbot & AI menangani MySQL offline tanpa redirect berulang.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
