'use strict';

const assert = require('assert');
const registerAdminChatbotRoutes = require('../routes/admin_chatbot');

async function main() {
  const routes = new Map();
  const app = {
    get(route, ...handlers) {
      routes.set(`GET ${route}`, handlers);
    },
    post(route, ...handlers) {
      routes.set(`POST ${route}`, handlers);
    }
  };
  let renderedMenuPage;
  const menu = {
    id: 21,
    menu_code: 'prompt_test',
    module_file: 'special_menus/gmt.js',
    menu_type: 'wizard',
    title: 'Menu uji',
    description: 'Uji prompt',
    topic_code: 'sm_prompt_test',
    trigger_keywords: 'prompt test',
    source_pdf_filename: 'menu.pdf'
  };
  const db = {
    async query(sql) {
      if (/SELECT \* FROM chatbot_special_menus/i.test(sql)) return [[menu]];
      if (/SELECT filename FROM chatbot_special_menu_pdfs/i.test(sql)) {
        return [[{ filename: 'menu.pdf' }]];
      }
      return [[]];
    }
  };

  registerAdminChatbotRoutes(app, {
    db,
    BASE_PATH: '/wa-api',
    csrfProtection(_req, _res, next) { next(); },
    adminSession(_req, _res, next) { next(); },
    escapeHtml(value) { return String(value); },
    renderPage(_req, _res, page) {
      renderedMenuPage = page;
      return page;
    },
    getGeminiRag() {
      return {
        listPdfFiles() { return []; },
        getFileChunks(filename) {
          assert.strictEqual(filename, 'menu.pdf');
          return { chunks: [{ id: 1, text: 'ISI_MATERI_PDF_UNTUK_PROMPT' }] };
        }
      };
    }
  });

  const menuPageHandlers = routes.get('GET /wa-api/admin/chatbot/special-menus');
  assert(menuPageHandlers, 'Halaman menu khusus harus terdaftar.');
  await menuPageHandlers[menuPageHandlers.length - 1]({ csrfToken() { return 'csrf-test'; } }, {});
  assert(renderedMenuPage.content.includes('id="specialMenuPromptModal"'));
  assert(renderedMenuPage.content.includes('id="specialMenuPromptLoading"'));
  assert(renderedMenuPage.content.includes('id="specialMenuPromptText"'));
  assert(renderedMenuPage.content.includes('fa-spinner fa-spin'));

  const handlers = routes.get('POST /wa-api/admin/chatbot/special-menus/prompt/:id');
  assert(handlers, 'Endpoint prompt menu khusus harus terdaftar.');
  let response;
  const res = {
    status(status) {
      this.statusCode = status;
      return this;
    },
    json(body) {
      response = { status: this.statusCode || 200, body };
      return this;
    }
  };
  await handlers[handlers.length - 1]({ params: { id: '21' } }, res);

  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.body.ok, true);
  assert(response.body.prompt.includes('ISI_MATERI_PDF_UNTUK_PROMPT'));
  assert(response.body.contextChars <= 3000);
  console.log('[OK] Endpoint rekomendasi prompt mengembalikan prompt beserta materi sumber.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
