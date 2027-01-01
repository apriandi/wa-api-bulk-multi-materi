'use strict';

const assert = require('assert');
const http = require('http');
const geminiRag = require('../modules/gemini_rag');
const fastEmbedLocal = require('../modules/fastembed_local');

async function startProviderServer(statusCode, answer, delayMs = 0) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(statusCode, {
          'Content-Type': 'application/json',
          ...(statusCode === 429 ? { 'Retry-After': '2' } : {})
        });
        res.end(
          JSON.stringify(
            statusCode >= 200 && statusCode < 300
              ? {
                  choices: [{ message: { content: answer } }],
                  usage: { prompt_tokens: 11, completion_tokens: 7 }
                }
              : { error: { message: 'Provider lokal gagal.' } }
          )
        );
      }, delayMs);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    server,
    get requests() {
      return requests;
    },
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`
  };
}

function provider(id, baseUrl, priority) {
  return {
    id,
    name: id,
    type: 'openai_compatible',
    baseUrl,
    apiKey: 'local-test-key',
    model: 'local-test-model',
    enabled: true,
    priority
  };
}

function settingsDb(providers, primaryId, extraSettings = {}) {
  const values = {
    ai_enabled: '1',
    ai_provider: primaryId,
    ai_providers_registry: JSON.stringify(providers),
    ...extraSettings
  };
  const usageLogs = [];
  return {
    usageLogs,
    async query(sql, params = []) {
      if (/CREATE TABLE IF NOT EXISTS ai_provider_usage_logs/i.test(sql)) {
        return [{ affectedRows: 0 }];
      }
      if (/INSERT INTO ai_provider_usage_logs/i.test(sql)) {
        usageLogs.push({
          providerId: params[0],
          credentialTag: params[1],
          providerName: params[2],
          providerType: params[3],
          model: params[4],
          purpose: params[5],
          status: params[6],
          httpStatus: params[7],
          inputTokens: params[8],
          outputTokens: params[9]
        });
        return [{ affectedRows: 1 }];
      }
      return [
        Object.entries(values).map(([setting_key, setting_value]) => ({
          setting_key,
          setting_value
        }))
      ];
    }
  };
}

async function main() {
  const activeTopics = [
    { topic_code: 'general', title: 'Umum', is_enabled: 1 },
    { topic_code: 'psa_kep239', title: 'KEP-239', is_enabled: 1 },
    { topic_code: 'pmk_umum', title: 'PMK', is_enabled: 1 },
    { topic_code: 'per_dirjen', title: 'PER Dirjen', is_enabled: 1 },
    { topic_code: 'pp_pajak', title: 'PP', is_enabled: 1 },
    { topic_code: 'uu_kup_hpp', title: 'UU KUP / UU HPP', is_enabled: 1 },
    { topic_code: 'se_dirjen', title: 'SE Dirjen', is_enabled: 1 }
  ];
  const pph23Question =
    'Apakah instansi pemerintah wajib memotong PPh Pasal 23 atas transaksi dari rekanan WP badan?';
  const pph23Retrieval = await geminiRag.retrieveTopRelevantContext(pph23Question, {
    settings: {
      rag_query_rewrite: '0',
      rag_embedding_enabled: '0',
      rag_max_chunks: 8,
      rag_max_context_chars: 8000,
      rag_min_retrieval_score: 0.8,
      rag_min_query_coverage: 0.15
    },
    activeTopics,
    forcePdfOnly: true,
    _precomputedQueryPlan: {
      standaloneQuery: pph23Question,
      subQueries: [pph23Question],
      explicitRegCodes: [],
      legalIssues: [],
      intent: 'tax_question',
      isCaseStudy: false,
      needsMultiReg: false
    }
  });
  assert.strictEqual(typeof pph23Retrieval.retrievalScope.versionFilteredRelevant, 'boolean');
  assert(
    pph23Retrieval.retrievalTrace.methods.includes('bm25_phrase_entity'),
    'Trace retrieval harus mencatat pencarian leksikal yang menghasilkan kandidat.'
  );
  assert.strictEqual(pph23Retrieval.retrievalTrace.embedding.enabled, false);
  assert.strictEqual(pph23Retrieval.retrievalTrace.embedding.queryVectorGenerated, false);
  assert.strictEqual(
    pph23Retrieval.retrievalTrace.answerContextSources.length,
    pph23Retrieval.retrievalTrace.selectedSources.length
  );

  const retrieval = await geminiRag.retrieveTopRelevantContext('pembukuan UU KUP', {
    settings: {
      rag_query_rewrite: '0',
      rag_embedding_enabled: '0',
      rag_max_chunks: 14,
      rag_max_context_chars: 20000,
      rag_min_retrieval_score: 1.4,
      rag_min_query_coverage: 0.22
    },
    activeTopics,
    boostedTopicCode: 'uu_kup_hpp'
  });
  assert.strictEqual(retrieval.retrievalConfidence.passedGate, true);
  assert(
    retrieval.topChunks.some(
      (chunk) =>
        chunk.filename === 'SDSN_2023_7.1_0.pdf' &&
        chunk.topicCode === 'uu_kup_hpp' &&
        /pembukuan/i.test(chunk.text)
    ),
    'Pencarian topik UU KUP harus membawa chunk pembukuan dari dokumen SDSN.'
  );

  const sptRestitutionRetrieval = await geminiRag.retrieveTopRelevantContext(
    'syarat melaporkan spt restitusi',
    {
      settings: {
        rag_query_rewrite: '0',
        rag_embedding_enabled: '0',
        rag_max_chunks: 16,
        rag_max_context_chars: 24000,
        rag_min_retrieval_score: 0.8,
        rag_min_query_coverage: 0.15
      },
      activeTopics,
      boostedTopicCode: 'general'
    }
  );
  assert.strictEqual(
    sptRestitutionRetrieval.retrievalConfidence.passedGate,
    true,
    'Topik general tidak boleh menyaring PDF resmi untuk pertanyaan SPT restitusi.'
  );
  assert(
    sptRestitutionRetrieval.topChunks.some(
      (chunk) =>
        chunk.filename === 'PMK_81_tahun_2024.pdf' &&
        /restitusi|pengembalian/i.test(chunk.text)
    ),
    'Pencarian SPT restitusi harus dapat mengambil chunk pengembalian dari PMK 81/2024.'
  );

  const scopedFallbackRetrieval = await geminiRag.retrieveTopRelevantContext(
    'syarat melaporkan spt restitusi',
    {
      settings: {
        rag_query_rewrite: '0',
        rag_embedding_enabled: '0',
        rag_max_chunks: 16,
        rag_max_context_chars: 24000,
        rag_min_retrieval_score: 0.8,
        rag_min_query_coverage: 0.15
      },
      activeTopics,
      boostedTopicCode: 'se_dirjen'
    }
  );
  assert.strictEqual(scopedFallbackRetrieval.retrievalConfidence.passedGate, true);
  assert.strictEqual(scopedFallbackRetrieval.scopeFallback?.broadPassedGate, true);
  assert.strictEqual(scopedFallbackRetrieval.retrievalScope.mode, 'active_topics');
  assert(
    scopedFallbackRetrieval.topChunks.some(
      (chunk) => chunk.filename === 'PMK_81_tahun_2024.pdf'
    ),
    'Pencarian harus mencoba semua topik aktif jika scope topik awal gagal.'
  );

  const unmatchedRetrieval = await geminiRag.retrieveTopRelevantContext(
    'quantum meteorite xyzzy',
    {
      settings: {
        rag_query_rewrite: '0',
        rag_embedding_enabled: '0',
        rag_max_chunks: 16,
        rag_max_context_chars: 24000,
        rag_min_retrieval_score: 0.8,
        rag_min_query_coverage: 0.15
      },
      activeTopics,
      boostedTopicCode: 'se_dirjen'
    }
  );
  assert.strictEqual(unmatchedRetrieval.retrievalConfidence.passedGate, false);
  assert.strictEqual(unmatchedRetrieval.scopeFallback?.broadPassedGate, false);

  const twoHopQuery = 'PMK 118 tahun 2024 ketentuan pembukuan';
  const twoHopRetrieval = await geminiRag.retrieveTopRelevantContext(twoHopQuery, {
    settings: {
      rag_query_rewrite: '0',
      rag_embedding_enabled: '0',
      rag_max_chunks: 8,
      rag_max_context_chars: 12000,
      rag_min_retrieval_score: 0.8,
      rag_min_query_coverage: 0.15
    },
    activeTopics,
    boostedTopicCode: 'pmk_umum',
    forcePdfOnly: true,
    _precomputedQueryPlan: {
      standaloneQuery: twoHopQuery,
      subQueries: [twoHopQuery],
      explicitRegCodes: [],
      legalIssues: [],
      intent: 'tax_question',
      isCaseStudy: false,
      needsMultiReg: false
    }
  });
  assert(
    twoHopRetrieval.topChunks.some((chunk) => chunk.matchReason?.includes('2-hop')),
    'Pencarian harus dapat menambahkan sumber PDF melalui relasi peraturan dua hop.'
  );

  let embeddingRequests = 0;
  const embeddingServer = http.createServer((req, res) => {
    embeddingRequests += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }));
    });
  });
  await new Promise((resolve, reject) => {
    embeddingServer.once('error', reject);
    embeddingServer.listen(0, '127.0.0.1', resolve);
  });
  try {
    const embeddingProvider = provider(
      'local-embedding',
      `http://127.0.0.1:${embeddingServer.address().port}/v1`,
      1
    );
    const fallbackSettings = {
      rag_query_rewrite: '0',
      rag_embedding_enabled: '1',
      rag_embedding_model: 'local-embedding-model',
      rag_embedding_provider: embeddingProvider.id,
      rag_min_retrieval_score: 0.8,
      rag_min_query_coverage: 0.15,
      providersList: [embeddingProvider]
    };
    await geminiRag.answerWithoutAi('syarat pembukuan wajib pajak', {
      settings: fallbackSettings,
      activeTopics
    });
    assert.strictEqual(
      embeddingRequests,
      1,
      'Fallback harus menggunakan API embedding saat rag_embedding_enabled aktif.'
    );

    await geminiRag.answerWithoutAi('syarat pembukuan wajib pajak', {
      settings: { ...fallbackSettings, rag_embedding_enabled: '0' },
      activeTopics
    });
    assert.strictEqual(
      embeddingRequests,
      1,
      'Fallback tidak boleh memanggil API embedding saat flag dinonaktifkan.'
    );

    const originalFastEmbed = fastEmbedLocal.createEmbedding;
    let localEmbeddingRequests = 0;
    try {
      fastEmbedLocal.createEmbedding = async () => {
        localEmbeddingRequests += 1;
        return Array(384).fill(1 / Math.sqrt(384));
      };
      const localFallback = await geminiRag.answerWithoutAi(
        'syarat pembukuan wajib pajak',
        {
          settings: {
            ...fallbackSettings,
            rag_embedding_provider: geminiRag.FASTEMBED_PROVIDER_ID,
            rag_embedding_model: geminiRag.FASTEMBED_DEFAULT_MODEL,
            providersList: []
          },
          activeTopics
        }
      );
      assert.strictEqual(localFallback.provider, 'deterministic');
      assert.strictEqual(
        localEmbeddingRequests,
        1,
        'Fallback tanpa AI harus membuat query vector dengan provider FastEmbed lokal.'
      );
      assert.strictEqual(
        embeddingRequests,
        1,
        'FastEmbed lokal tidak boleh mengirim embedding ke provider API.'
      );
    } finally {
      fastEmbedLocal.createEmbedding = originalFastEmbed;
    }
  } finally {
    await new Promise((resolve, reject) => {
      embeddingServer.close((err) => (err ? reject(err) : resolve()));
    });
  }

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Koneksi lokal berhasil.' } }] }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = server.address();
    const result = await geminiRag.testSingleProvider('local-test', {
      type: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'local-test-key',
      model: 'local-test-model'
    });

    assert.strictEqual(result.ok, true, result.error || 'Provider lokal seharusnya terhubung.');
    assert.strictEqual(result.reply, 'Koneksi lokal berhasil.');
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  const authFailure = await startProviderServer(401, '');
  const rateLimited = await startProviderServer(429, '');
  const balancedA = await startProviderServer(200, 'Provider seimbang A.', 80);
  const balancedB = await startProviderServer(200, 'Provider seimbang B.', 80);
  const totalFailure = await startProviderServer(401, '');
  const servers = [authFailure, rateLimited, balancedA, balancedB, totalFailure];
  try {
    const balanceDb = settingsDb(
      [
        provider('local-auth-failure', authFailure.baseUrl, 1),
        provider('local-rate-limited', rateLimited.baseUrl, 2),
        provider('local-balanced-a', balancedA.baseUrl, 3),
        provider('local-balanced-b', balancedB.baseUrl, 4)
      ],
      'local-auth-failure'
    );
    geminiRag.invalidateSettingsCache();

    const failoverResult = await geminiRag.askGeneralAi(
      balanceDb,
      'Jawab singkat.',
      'Uji failover provider.'
    );
    assert.strictEqual(failoverResult.answer, 'Provider seimbang A.');
    assert.strictEqual(authFailure.requests, 1, 'Provider 401 harus gagal lalu diistirahatkan.');
    assert.strictEqual(rateLimited.requests, 1, 'Provider 429 harus gagal lalu diistirahatkan.');
    assert(
      balanceDb.usageLogs.some(
        (entry) => entry.providerId === 'local-auth-failure' && entry.httpStatus === 401
      ),
      'Kegagalan 401 harus tercatat pada log penggunaan.'
    );
    assert(
      balanceDb.usageLogs.some(
        (entry) => entry.providerId === 'local-rate-limited' && entry.httpStatus === 429
      ),
      'Kegagalan 429 harus tercatat pada log penggunaan.'
    );
    assert(
      balanceDb.usageLogs.some(
        (entry) =>
          entry.providerId === 'local-balanced-a' &&
          entry.status === 'success' &&
          entry.inputTokens === 11 &&
          entry.outputTokens === 7 &&
          /^[a-f0-9]{64}$/.test(entry.credentialTag)
      ),
      'Penggunaan token harus dicatat bersama fingerprint key tanpa menyimpan key aslinya.'
    );

    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        geminiRag.askGeneralAi(
          balanceDb,
          'Jawab singkat.',
          `Uji pemerataan beban ${index}.`
        )
      )
    );
    assert(
      balancedA.requests >= 3 && balancedB.requests >= 3,
      `Permintaan harus terbagi ke provider siap; A=${balancedA.requests}, B=${balancedB.requests}.`
    );
    assert.strictEqual(
      authFailure.requests,
      1,
      'Provider yang sedang cooldown tidak boleh terus menerima permintaan.'
    );
    assert.strictEqual(rateLimited.requests, 1);

    const outageDb = settingsDb(
      [provider('local-total-failure', totalFailure.baseUrl, 1)],
      'local-total-failure',
      { rag_query_rewrite: '0', rag_embedding_enabled: '0', rag_verify_enabled: '0' }
    );
    geminiRag.invalidateSettingsCache();
    const unavailableResult = await geminiRag.askGeminiRegulation(
      'pembukuan UU KUP',
      [],
      { db: outageDb, activeTopics }
    );
    assert.strictEqual(unavailableResult.fallbackReason, 'provider_unavailable');
    assert.match(unavailableResult.answer, /coba kembali beberapa saat lagi/i);

    let capturedSql = '';
    let capturedParams = [];
    const summaryDb = {
      async query(sql, params = []) {
        if (/CREATE TABLE IF NOT EXISTS ai_provider_usage_logs/i.test(sql)) {
          return [{ affectedRows: 0 }];
        }
        if (/FROM ai_provider_usage_logs/i.test(sql)) {
          capturedSql = sql;
          capturedParams = params;
        }
        return [[
          {
            period_key: '2026-12',
            provider_id: 'local-balanced-a',
            credential_tag: 'a'.repeat(64),
            provider_name: 'local-balanced-a',
            provider_type: 'openai_compatible',
            model: 'local-test-model',
            purpose: 'general_ai',
            request_count: 4,
            success_count: 3,
            error_count: 1,
            input_tokens: 44,
            output_tokens: 28,
            token_record_count: 3
          }
        ]];
      }
    };
    const summary = await geminiRag.getAiProviderUsageSummary(summaryDb, {
      period: 'monthly',
      year: 2026
    });
    assert.match(capturedSql, /YEAR\(created_at\) = \?/);
    assert.deepStrictEqual(capturedParams, ['monthly', 'monthly', 'monthly', 2026, 'monthly']);
    assert.strictEqual(summary.period, 'monthly');
    assert.strictEqual(summary.totals.requests, 4);
    assert.strictEqual(summary.totals.errors, 1);
    assert.strictEqual(summary.rows[0].credentialTag, 'a'.repeat(64));
    await geminiRag.getAiProviderUsageSummary(summaryDb, { period: 'daily' });
    assert.match(capturedSql, /INTERVAL 29 DAY/);
    const currentYear = new Date().getFullYear();
    await geminiRag.getAiProviderUsageSummary(summaryDb, { period: 'yearly' });
    assert.match(capturedSql, /ELSE CAST\(YEAR\(created_at\) AS CHAR\)/);
    assert.deepStrictEqual(capturedParams, ['yearly', 'yearly', 'yearly', currentYear, 'yearly']);
    const unsafePeriod = await geminiRag.getAiProviderUsageSummary(summaryDb, {
      period: "daily'); DROP TABLE ai_provider_usage_logs; --"
    });
    assert.strictEqual(unsafePeriod.period, 'daily');
    assert.doesNotMatch(capturedSql, /DROP TABLE/i);
    assert.deepStrictEqual(capturedParams, ['daily', 'daily', 'daily', currentYear, 'daily']);
  } finally {
    await Promise.all(
      servers.map(
        ({ server }) =>
          new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          })
      )
    );
    geminiRag.invalidateSettingsCache();
  }
}

if (require.main === module) {
  main()
    .then(() =>
      console.log('[OK] Logging request, token, rekap periode, pembagian beban, dan failover lulus.')
    )
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = { main };
