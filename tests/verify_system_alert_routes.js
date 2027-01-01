'use strict';

const assert = require('assert');
const registerAdminCoreRoutes = require('../routes/admin_core');

async function main() {
  const routes = new Map();
  let renderedPage = null;
  let savedSettings = null;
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
  const ctx = {
    BASE_PATH: '/admin',
    csrfProtection: passThrough,
    adminSession: passThrough,
    onlyAdmin: passThrough,
    normalizeIndoPhone: () => '628123456789',
    getSystemAlertSettings: () => ({
      adminWa: '628123456789',
      adminEmail: 'admin@example.com',
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'sender@example.com',
      smtpFrom: '',
      smtpPasswordConfigured: true
    }),
    saveSystemAlertSettings: async (settings) => {
      savedSettings = settings;
    },
    isDbReady: () => true,
    renderPage: (_req, _res, options) => {
      renderedPage = options;
      return options.bodyHtml;
    }
  };
  registerAdminCoreRoutes(app, ctx);

  const getRoute = routes.get('GET /admin/admin/system-alerts');
  assert(getRoute);
  const req = { query: {}, session: {}, csrfToken: () => 'csrf-token' };
  await getRoute[getRoute.length - 1](req, {});
  assert.strictEqual(renderedPage.activeMenu, 'system-alerts');
  assert.match(renderedPage.bodyHtml, /Email SMTP/);
  assert.match(renderedPage.bodyHtml, /Kirim Email Uji/);
  assert.match(renderedPage.bodyHtml, /name="smtpPassword" type="password"[^>]*value=""/);
  assert.doesNotMatch(renderedPage.bodyHtml, /smtp-app-secret/);

  const postRoute = routes.get('POST /admin/admin/system-alerts');
  assert(postRoute);
  const postReq = {
    body: {
      adminWa: '08123456789',
      adminEmail: 'admin@example.com',
      smtpHost: 'smtp.example.com',
      smtpPort: '587',
      smtpSecure: '1',
      smtpUser: 'sender@example.com',
      smtpPassword: '',
      smtpFrom: 'sender@example.com'
    },
    session: {
      save(callback) {
        callback();
      }
    }
  };
  let redirected = '';
  await postRoute[postRoute.length - 1](postReq, {
    redirect(url) {
      redirected = url;
    }
  });
  assert.strictEqual(savedSettings.adminWa, '628123456789');
  assert.strictEqual(savedSettings.smtpSecure, true);
  assert.strictEqual(savedSettings.smtpPassword, '');
  assert.strictEqual(redirected, '/admin/admin/system-alerts');
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write('Pengujian halaman notifikasi sistem gagal.\n');
    process.exitCode = 1;
  });
}

module.exports = { main };
