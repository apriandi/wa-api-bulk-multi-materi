'use strict';

const assert = require('assert');
const http = require('http');
const geminiRag = require('../modules/gemini_rag');

async function main() {
  let capturedPrompt = '';
  let providerRequestCount = 0;
  const server = http.createServer((req, res) => {
    providerRequestCount += 1;
    const bodyChunks = [];
    req.on('data', (chunk) => bodyChunks.push(chunk));
    req.on('end', () => {
      const requestBody = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
      capturedPrompt = requestBody.messages
        .map((message) => String(message.content || ''))
        .join('\n');
      const answer = capturedPrompt.includes('MODE PERTANYAAN PROSEDUR UBAH PASSWORD')
        ? 'Setelah login, buka menu Manajemen Akses lalu pilih Ubah Password. Sumber: 154_5.3.1_Login_gagal_invalid_grant.pdf, Hlm 1.'
        : 'PIC pusat adalah orang pribadi yang ditunjuk oleh wajib pajak badan atau instansi pemerintah untuk mewakilinya dalam menjalankan hak dan memenuhi kewajiban perpajakan di Coretax DJP. Sumber: 019_1.4.1_Apa_itu_penanggung_jawabPIC.pdf, Hlm 1.';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: answer }
            }
          ],
          usage: { prompt_tokens: 200, completion_tokens: 60 }
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const settingsRows = [
    ['ai_enabled', '1'],
    ['gemini_enabled', '1'],
    ['rag_query_rewrite', '0'],
    ['rag_embedding_enabled', '0'],
    ['rag_verify_enabled', '1'],
    ['rag_min_retrieval_score', '0.8'],
    ['rag_min_query_coverage', '0.15'],
    ['ai_provider', 'localtest'],
    [
      'ai_providers_registry',
      JSON.stringify({
        providers: [
          {
            id: 'localtest',
            name: 'Local Test Provider',
            type: 'openai_compatible',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'test-key',
            model: 'mock-model',
            enabled: true,
            priority: 1
          }
        ]
      })
    ]
  ].map(([setting_key, setting_value]) => ({ setting_key, setting_value }));
  const db = {
    query: async (sql) =>
      sql.includes('SELECT setting_key, setting_value FROM chatbot_settings')
        ? [settingsRows]
        : [[]]
  };

  try {
    geminiRag.invalidateSettingsCache();
    const result = await geminiRag.askGeminiRegulation('Apa itu PIC?', [], {
      db,
      activeTopics: [{ topic_code: 'coretax', title: 'Coretax', is_enabled: 1 }],
      boostedTopicCode: 'coretax',
      forcePdfOnly: true
    });

    assert.strictEqual(result.isFallback, false);
    assert.strictEqual(result.retrievalConfidence.distinctPdfCount, 1);
    assert.strictEqual(result.validation.status, 'pending_review');
    assert.deepStrictEqual(result.validation.hardBlocks, []);
    assert.strictEqual(providerRequestCount, 1, 'Definisi tidak perlu panggilan AI Critic tambahan.');
    assert.deepStrictEqual(result.sources, [
      '019_1.4.1_Apa_itu_penanggung_jawabPIC.pdf (Bagian 1, Hlm 1)'
    ]);
    assert.match(capturedPrompt, /MODE PERTANYAAN DEFINISI/);
    assert.match(capturedPrompt, /019_1\.4\.1_Apa_itu_penanggung_jawabPIC\.pdf/);
    assert.doesNotMatch(capturedPrompt, /Bagaimana cara mengganti PIC/);

    const procedureResult = await geminiRag.askGeminiRegulation(
      'cara ubah password coretax',
      [],
      {
        db,
        activeTopics: [{ topic_code: 'coretax', title: 'Coretax', is_enabled: 1 }],
        boostedTopicCode: 'coretax',
        forcePdfOnly: true
      }
    );
    assert.strictEqual(procedureResult.isFallback, false);
    assert.strictEqual(procedureResult.retrievalConfidence.distinctPdfCount, 1);
    assert.strictEqual(procedureResult.validation.status, 'pending_review');
    assert.deepStrictEqual(procedureResult.validation.hardBlocks, []);
    assert.strictEqual(providerRequestCount, 2, 'Prosedur tidak perlu panggilan AI Critic tambahan.');
    assert.deepStrictEqual(procedureResult.sources, [
      '154_5.3.1_Login_gagal_invalid_grant.pdf (Bagian 1, Hlm 1)'
    ]);
    assert.match(capturedPrompt, /MODE PERTANYAAN PROSEDUR UBAH PASSWORD/);
    assert.match(capturedPrompt, /154_5\.3\.1_Login_gagal_invalid_grant\.pdf/);
    assert.doesNotMatch(capturedPrompt, /006_1\.1\.5_Akses_bagi_WNA\.pdf/);
    console.log(
      '[OK] AI aktif menerima sumber tepat untuk definisi PIC dan prosedur'
    );
  } finally {
    geminiRag.invalidateSettingsCache();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
