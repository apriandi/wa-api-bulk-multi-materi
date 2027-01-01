'use strict';

const assert = require('assert');
const geminiRag = require('../modules/gemini_rag');
const localSynthesis = require('../modules/local_synthesis_llm');

async function main() {
  const query = 'Apakah instansi pemerintah memotong PPh Pasal 23 atas transaksi rekanan?';
  const globalMinimumRetrieval = await geminiRag.retrieveTopRelevantContext(
    'bagaimana pajak global minimum tax',
    {
      settings: {
        rag_query_rewrite: '0',
        rag_embedding_enabled: '0',
        rag_max_context_chars: 24000,
        rag_max_chunks: 16
      },
      activeTopics: []
    }
  );
  assert.ok(
    globalMinimumRetrieval.topChunks.some(
      (chunk) =>
        chunk.filename === 'PER-8-PJ-2026.pdf' &&
        /\b(?:Income Inclusion Rules|Domestic Minimum Top-Up Tax|DMTT)\b/i.test(chunk.text)
    ),
    'Pencarian Global Minimum Tax harus menemukan ketentuan GloBE/IIR/UTPR/DMTT, bukan hanya potongan pajak umum.'
  );

  const retrieval = {
    retrievalConfidence: { passedGate: true, distinctPdfFiles: ['PMK_123_2024.pdf'] },
    sources: ['PMK_123_2024.pdf'],
    topChunks: Array.from({ length: 6 }, (_, index) => ({
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        sourceName: 'PMK_123_2024.pdf (Hlm 5)',
        pageRange: 'Hlm 5',
        chunkIdx: index,
        identity: { primaryCode: 'PMK-123-2024', allCodes: ['PMK-123-2024'] },
        text: `Instansi Pemerintah wajib melakukan pemotongan PPh Pasal 23 atas transaksi tertentu dengan rekanan. Rincian pemeriksaan ke-${index + 1} mendukung ketentuan ini.`
      }))
  };
  const originalSynthesizeAnswer = localSynthesis.synthesizeAnswer;
  let localCalls = 0;

  try {
    geminiRag.invalidateSettingsCache();
    const enabledSettings = await geminiRag.getGeminiSettings({
      async query() {
        return [[
          { setting_key: 'local_synthesis_enabled', setting_value: '1' },
          { setting_key: 'deterministic_summary_enabled', setting_value: '0' },
          { setting_key: 'rag_query_rewrite', setting_value: '0' },
          { setting_key: 'rag_embedding_enabled', setting_value: '0' }
        ]];
      }
    });
    assert.strictEqual(
      enabledSettings.local_synthesis_enabled,
      '1',
      'getGeminiSettings harus meneruskan toggle Qwen yang tersimpan.'
    );
    geminiRag.invalidateSettingsCache();

    const globalMinimumChunk = globalMinimumRetrieval.topChunks.find(
      (chunk) =>
        chunk.filename === 'PER-8-PJ-2026.pdf' &&
        /\bDomestic Minimum Top-Up Tax\b/i.test(chunk.text)
    );
    const globalMinimumQuote = globalMinimumChunk?.text.match(
      /630 Pajak Tambahan[\s\S]{0,180}/i
    )?.[0].trim();
    assert.ok(globalMinimumQuote, 'Chunk Global Minimum Tax harus memiliki kutipan ketentuan yang dapat diuji.');
    localSynthesis.synthesizeAnswer = async () => globalMinimumQuote;
    const groundedGlobalMinimumAnswer = await geminiRag.answerWithoutAi(
      'bagaimana pajak global minimum tax',
      {
        settings: { ...enabledSettings, deterministic_summary_enabled: '0' },
        _precomputedQueryPlan: {},
        _precomputedRetrieval: globalMinimumRetrieval
      }
    );
    assert.strictEqual(groundedGlobalMinimumAnswer.trace.answer.localSynthesisUsed, true);
    assert.match(groundedGlobalMinimumAnswer.answer, /Domestic Minimum Top-Up Tax/);
    assert.doesNotMatch(groundedGlobalMinimumAnswer.answer, /Klik nomor|Milik daerah/);

    localSynthesis.synthesizeAnswer = async () => 'Jawaban resminya adalah Perkongsi.';
    const rejectedGlobalMinimumAnswer = await geminiRag.answerWithoutAi(
      'bagaimana pajak global minimum tax',
      {
        settings: { ...enabledSettings, deterministic_summary_enabled: '0' },
        _precomputedQueryPlan: {},
        _precomputedRetrieval: globalMinimumRetrieval
      }
    );
    assert.strictEqual(rejectedGlobalMinimumAnswer.trace.answer.localSynthesisUsed, false);
    assert.strictEqual(rejectedGlobalMinimumAnswer.fallbackReason, 'no_grounded_reference_excerpt');
    assert.match(rejectedGlobalMinimumAnswer.answer, /Belum ditemukan kutipan peraturan/);
    assert.deepStrictEqual(rejectedGlobalMinimumAnswer.sources, []);

    localSynthesis.synthesizeAnswer = async (askedQuestion, references) => {
      localCalls++;
      assert.strictEqual(askedQuestion, query);
      assert.match(references, /PMK Nomor 123 Tahun 2024/);
      assert.match(references, /\[Referensi 6:/, 'Semua enam chunk teratas harus diteruskan ke Qwen.');
      return `Berikut kutipan yang relevan:\n\n"Instansi Pemerintah wajib melakukan pemotongan PPh Pasal 23 atas transaksi tertentu dengan rekanan."`;
    };

    const localResult = await geminiRag.answerWithoutAi(query, {
      settings: enabledSettings,
      _precomputedQueryPlan: {},
      _precomputedRetrieval: retrieval
    });
    assert.strictEqual(localResult.trace.answer.localSynthesisAttempted, true);
    assert.strictEqual(localResult.trace.answer.localSynthesisUsed, true);
    assert.strictEqual(localResult.provider, 'node-llama-cpp');
    assert.match(localResult.answer, /^🤖 \*PENYUSUN JAWABAN: AI Lokal Qwen 2\.5-0\.5B \(node-llama-cpp\)\*/);
    assert.match(localResult.answer, /AI lokal Qwen 2\.5-0\.5B \(node-llama-cpp\)/);
    assert.match(localResult.answer, /Sumber:[\s\S]*Pasal 23/);
    assert.doesNotMatch(localResult.answer, /Berikut kutipan yang relevan/);
    assert.doesNotMatch(localResult.answer, /Hlm 5/);

    localSynthesis.synthesizeAnswer = async () =>
      'Instansi pemerintah melakukan pemotongan PPh Pasal 23 atas transaksi tertentu dengan rekanan.';
    const paraphrasedResult = await geminiRag.answerWithoutAi(query, {
      settings: enabledSettings,
      _precomputedQueryPlan: {},
      _precomputedRetrieval: retrieval
    });
    assert.strictEqual(paraphrasedResult.trace.answer.localSynthesisUsed, false);
    assert.match(paraphrasedResult.trace.answer.localSynthesisError, /bukan kutipan langsung/);
    assert.strictEqual(paraphrasedResult.provider, 'deterministic');

    localSynthesis.synthesizeAnswer = async () =>
      `Jawaban resmi untuk pertanyaan "${query}" adalah: Perkongsi.`;
    const ungroundedResult = await geminiRag.answerWithoutAi(query, {
      settings: enabledSettings,
      _precomputedQueryPlan: {},
      _precomputedRetrieval: retrieval
    });
    assert.strictEqual(ungroundedResult.trace.answer.localSynthesisAttempted, true);
    assert.strictEqual(ungroundedResult.trace.answer.localSynthesisUsed, false);
    assert.match(ungroundedResult.trace.answer.localSynthesisError, /bukan kutipan langsung/);
    assert.strictEqual(ungroundedResult.provider, 'deterministic');
    assert.doesNotMatch(ungroundedResult.answer, /AI Lokal Qwen/);
    assert.doesNotMatch(ungroundedResult.answer, /Perkongsi/);

    const disabledResult = await geminiRag.answerWithoutAi(query, {
      settings: {
        local_synthesis_enabled: '0',
        deterministic_summary_enabled: '0',
        rag_query_rewrite: '0'
      },
      _precomputedQueryPlan: {},
      _precomputedRetrieval: retrieval
    });
    assert.strictEqual(localCalls, 1, 'Toggle OFF tidak boleh memanggil model lokal.');
    assert.strictEqual(disabledResult.trace.answer.localSynthesisAttempted, false);
    assert.strictEqual(disabledResult.trace.answer.localSynthesisUsed, false);
    assert.strictEqual(disabledResult.trace.answer.localSynthesisSkipReason, 'toggle_nonaktif');
    assert.strictEqual(disabledResult.provider, 'deterministic');
    assert.doesNotMatch(disabledResult.answer, /AI lokal Qwen/);

    localSynthesis.synthesizeAnswer = async () => {
      localCalls++;
      throw new Error('simulated native worker failure');
    };
    const failedResult = await geminiRag.answerWithoutAi(query, {
      settings: {
        local_synthesis_enabled: '1',
        deterministic_summary_enabled: '0',
        rag_query_rewrite: '0'
      },
      _precomputedQueryPlan: {},
      _precomputedRetrieval: retrieval
    });
    assert.strictEqual(failedResult.trace.answer.localSynthesisAttempted, true);
    assert.strictEqual(failedResult.trace.answer.localSynthesisUsed, false);
    assert.match(failedResult.trace.answer.localSynthesisError, /simulated native worker failure/);
    assert.strictEqual(failedResult.provider, 'deterministic');
    assert.match(failedResult.answer, /pemotongan PPh Pasal 23/i);

    console.log('[OK] AI lokal mengikuti toggle, menambahkan sumber terverifikasi, dan fallback saat worker gagal.');
  } finally {
    localSynthesis.synthesizeAnswer = originalSynthesizeAnswer;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
