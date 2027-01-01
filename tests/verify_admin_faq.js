'use strict';

const assert = require('assert');
const registerAdminCoreRoutes = require('../routes/admin_core');
const renderAdminLayout = require('../inc/admin_layout');
const { renderAdminFaq } = require('../inc/admin_faq');

async function main() {
  const routes = new Map();
  let pageOptions = null;
  const app = {
    get(route, ...handlers) {
      routes.set(`GET ${route}`, handlers);
    },
    post(route, ...handlers) {
      routes.set(`POST ${route}`, handlers);
    },
    all(route, ...handlers) {
      routes.set(`ALL ${route}`, handlers);
    }
  };
  const passThrough = (_req, _res, next) => next();
  registerAdminCoreRoutes(app, {
    BASE_PATH: '/test',
    csrfProtection: passThrough,
    adminSession: passThrough,
    onlyAdmin: passThrough,
    renderPage: (_req, _res, options) => {
      pageOptions = options;
      return options.bodyHtml;
    }
  });

  const route = routes.get('GET /test/admin/faq');
  assert(route, 'Route FAQ admin harus terdaftar.');
  await route[route.length - 1]({ session: {}, csrfToken: () => 'csrf' }, {});
  assert.strictEqual(pageOptions.activeMenu, 'faq');
  assert.match(pageOptions.pageTitle, /Panduan & FAQ/);
  assert.match(pageOptions.bodyHtml, /Gambaran Alur Chatbot/);
  assert.match(pageOptions.bodyHtml, /faq-flow-title/);
  assert.match(pageOptions.bodyHtml, /Kirim Email Uji|Email Uji/);
  assert.match(pageOptions.bodyHtml, /Buat Database &amp; Tabel/);
  assert.match(pageOptions.bodyHtml, /password acak/);
  assert.match(pageOptions.bodyHtml, /bot menangani peraturan yang diubah atau dicabut/i);
  assert.match(pageOptions.bodyHtml, /bukan verifikasi ke basis data hukum resmi/i);
  assert.match(pageOptions.bodyHtml, /Buka semua/);
  assert.match(pageOptions.bodyHtml, /faqSearch/);
  assert.match(pageOptions.bodyHtml, /href="\/test\/admin\/dashboard"/);

  const hostileBasePath = renderAdminFaq('//attacker.example');
  assert.match(hostileBasePath, /href="\/wa-api\/admin\/dashboard"/);
  assert.doesNotMatch(hostileBasePath, /href="\/\/attacker\.example/);

  const layout = renderAdminLayout({
    basePath: '/test',
    activeMenu: 'faq',
    bodyHtml: pageOptions.bodyHtml,
    pageTitle: pageOptions.pageTitle
  });
  assert.match(layout, /Panduan &amp; FAQ/);
  assert.match(layout, /href="\/test\/admin\/faq"/);
  assert.match(layout, /href="\/test\/admin\/gemini-ai\/relations"/);
  assert.match(layout, /Keterkaitan Peraturan/);
  console.log('[OK] Menu dan halaman Panduan & FAQ dirender dengan diagram, pencarian, serta tautan internal.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
