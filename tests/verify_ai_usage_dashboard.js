'use strict';

const assert = require('assert');
const registerAdminChatbotRoutes = require('../routes/admin_chatbot');

async function main() {
  const routes = new Map();
  let renderedContent = '';
  let renderedOptions = null;
  const credentialTag = 'a'.repeat(64);
  const relationshipEvidence = '<Ketentuan Pasal 4 pada PMK Nomor 10 Tahun 2020 diubah.';
  let pdfArrayArguments = null;
  const app = {
    get(path, ...handlers) {
      routes.set(`GET ${path}`, handlers);
    },
    post(path, ...handlers) {
      routes.set(`POST ${path}`, handlers);
    }
  };
  const escapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  registerAdminChatbotRoutes(app, {
    db: {
      async query(sql) {
        if (sql.startsWith('SELECT * FROM chatbot_topics')) return [[], []];
        throw new Error(`Unexpected query: ${sql}`);
      }
    },
    BASE_PATH: '/admin',
    getChatbot: () => ({
      async loadKnowledge() {
        return {};
      }
    }),
    getGeminiRag: () => ({
      AI_PROVIDERS: {},
      async getProviders() {
        return [];
      },
      listPdfFiles() {
        return [];
      },
      getRegulationRelationshipSummary() {
        return {
          totalDocuments: 2,
          totalAmendments: 1,
          totalRevocations: 0,
          edges: [
            {
              targetCode: 'PMK-10-2020',
              targetFiles: ['PMK_10_2020.pdf'],
              sourceCode: 'PMK-5-2024',
              sourceFile: 'PMK_5_2024.pdf',
              relation: 'amends',
              relationLabel: 'Mengubah',
              targetPasals: ['pasal 4'],
              evidence: relationshipEvidence,
              pageRange: 'Hlm 2',
              reviewRecommended: true
            }
          ],
          histories: [
            {
              targetCode: 'PMK-10-2020',
              targetFiles: ['PMK_10_2020.pdf'],
              hasMultipleUpdates: true,
              sameYearOrderUncertain: false,
              events: [
                {
                  sourceCode: 'PMK-5-2022',
                  sourceFile: 'PMK_5_2022.pdf',
                  sourceYear: 2022,
                  relation: 'amends',
                  relationLabel: 'Mengubah',
                  targetPasals: ['pasal 4'],
                  pageRange: 'Hlm 2',
                  evidence: 'Pasal 4 diubah.'
                },
                {
                  sourceCode: 'PMK-8-2024',
                  sourceFile: 'PMK_8_2024.pdf',
                  sourceYear: 2024,
                  relation: 'amends',
                  relationLabel: 'Mengubah',
                  targetPasals: ['pasal 4', 'pasal 6'],
                  pageRange: 'Hlm 3',
                  evidence: 'Pasal 4 dan Pasal 6 diubah.'
                }
              ]
            }
          ],
          documentsWithoutDetectedRelationship: []
        };
      },
      async getAiProviderUsageSummary() {
        return {
          period: 'daily',
          year: 2026,
          rangeLabel: '30 hari terakhir, termasuk hari ini',
          totals: {
            requests: 12,
            successes: 10,
            errors: 2,
            inputTokens: 1200,
            outputTokens: 800
          },
          rows: [
            {
              period: '2026-12-20',
              providerId: 'gemini-primary',
              credentialTag,
              providerName: '<Provider Gemini>',
              providerType: 'gemini',
              model: 'gemini-2.5-flash',
              purpose: 'answer_generation',
              requests: 12,
              successes: 10,
              errors: 2,
              inputTokens: 1200,
              outputTokens: 800
            }
          ]
        };
      }
    }),
    uploadPdf: {
      array(...args) {
        pdfArrayArguments = args;
        return (_req, _res, callback) => callback(null, []);
      }
    },
    csrfProtection: (_req, _res, next) => next(),
    adminSession: (_req, _res, next) => next(),
    escapeHtml,
    renderPage: (_req, _res, options) => {
      renderedOptions = options;
      renderedContent = options.content || options.bodyHtml;
      return renderedContent;
    }
  });

  const stack = routes.get('GET /admin/admin/gemini-ai/usage');
  assert(stack, 'Route rekap penggunaan provider harus terdaftar.');
  await stack[stack.length - 1]({ query: {} }, {});

  assert.strictEqual(renderedOptions.pageTitle, 'Rekap Penggunaan AI');
  assert.strictEqual(renderedOptions.content, undefined);
  assert.match(renderedContent, /Rekap Penggunaan Provider AI/);
  assert.match(renderedContent, /Rekap Penggunaan Provider AI/);
  assert.match(renderedContent, /Total request/);
  assert.match(renderedContent, /2026-12-20/);
  assert.match(renderedContent, /Key ID <code>aaaaaaaa<\/code>/);
  assert.doesNotMatch(renderedContent, new RegExp(credentialTag));
  assert.match(renderedContent, /&lt;Provider Gemini&gt;/);
  assert.match(renderedContent, /Token hanya tersedia jika API provider/);

  const relationsRoute = routes.get('GET /admin/admin/gemini-ai/:section');
  assert(relationsRoute, 'Menu rekap keterkaitan peraturan harus terdaftar.');
  await relationsRoute[relationsRoute.length - 1](
    { params: { section: 'relations' }, query: {}, csrfToken: () => 'csrf-test' },
    {}
  );
  assert.strictEqual(renderedOptions.title, 'Rekap Keterkaitan Peraturan');
  assert.match(renderedContent, /Keterkaitan Peraturan/);
  assert.match(renderedContent, /PMK-10-2020/);
  assert.match(renderedContent, /PMK-5-2024/);
  assert.match(renderedContent, /&lt;Ketentuan Pasal 4/);
  assert.match(renderedContent, /Periksa kutipan/);
  assert.match(renderedContent, /class="table table-sm table-bordered table-hover relation-table"/);
  assert.match(renderedContent, /table-layout:fixed/);
  assert.match(renderedContent, /overflow-x:hidden/);
  assert.match(renderedContent, /content:attr\(data-label\)/);
  assert.match(renderedContent, /Riwayat perubahan \/ pencabutan per peraturan/);
  assert.match(renderedContent, /2 update terdeteksi/);
  assert.match(renderedContent, /PMK-5-2022/);
  assert.match(renderedContent, /PMK-8-2024/);
  assert.match(renderedContent, /id="relationCategoryFilter"/);
  assert.match(renderedContent, /value="implements">Melaksanakan/);
  assert.match(renderedContent, /value="references">Rujukan umum/);

  await relationsRoute[relationsRoute.length - 1](
    { params: { section: 'pdf' }, query: {}, csrfToken: () => 'csrf-test' },
    {}
  );
  assert.match(renderedContent, /Pilih File PDF \(tanpa batas jumlah\)/);
  assert.doesNotMatch(renderedContent, /Maks 20/);
  const pdfUploadRoute = routes.get('POST /admin/admin/gemini-ai/pdf/upload');
  await new Promise((resolve, reject) => {
    pdfUploadRoute[3]({}, {}, (err) => (err ? reject(err) : resolve()));
  });
  assert.deepStrictEqual(
    pdfArrayArguments,
    ['pdf_files'],
    'Upload PDF tidak boleh memberikan batas maxCount ke Multer.'
  );
  console.log('[OK] Dashboard rekap penggunaan AI menampilkan ringkasan dengan aman.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
