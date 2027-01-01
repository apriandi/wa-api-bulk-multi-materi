'use strict';

const assert = require('assert');
const chatbot = require('../modules/chatbot');
const geminiRag = require('../modules/gemini_rag');

async function main() {
  const originalAnswerWithoutAi = geminiRag.answerWithoutAi;
  const originalAskGeminiRegulation = geminiRag.askGeminiRegulation;
  const answer = {
    answer: 'KUTIPAN CADANGAN DARI REFERENSI AKTIF',
    provider: 'deterministic',
    model: 'extractive-rag',
    sources: [],
    trace: {
      answer: { type: 'extractive', provider: 'deterministic', model: 'extractive-rag' },
      retrieval: {
        methods: ['bm25_phrase_entity', 'vector_embedding'],
        embedding: {
          enabled: true,
          provider: 'FastEmbed lokal',
          queryVectorGenerated: true
        }
      }
    }
  };
  let aiCalls = 0;
  let fallbackCalls = 0;

  geminiRag.answerWithoutAi = async () => {
    fallbackCalls++;
    return answer;
  };

  try {
    const query = 'Apa ketentuan PPh Pasal 23 atas jasa rekanan?';
    const simulate = (phone) =>
      chatbot.simulateChat(null, phone, query, { reset: true });

    chatbot.restoreState({
      enabled: true,
      aiEnabled: false,
      deterministicFallbackEnabled: true
    });
    const aiDisabledResult = await simulate('deterministic-fallback-ai-off');
    assert.strictEqual(aiDisabledResult.source, 'rag_deterministic_fallback');
    assert.match(aiDisabledResult.reply, /KUTIPAN CADANGAN/);
    assert.deepStrictEqual(aiDisabledResult.trace, answer.trace);
    assert.strictEqual(aiCalls, 0);

    geminiRag.askGeminiRegulation = async () => {
      aiCalls++;
      return {
        isFallback: true,
        fallbackReason: 'provider_unavailable',
        answer: 'Jawaban standar provider'
      };
    };
    chatbot.restoreState({
      enabled: true,
      aiEnabled: true,
      deterministicFallbackEnabled: true
    });
    const providerFallbackResult = await simulate('deterministic-fallback-provider');
    assert.strictEqual(providerFallbackResult.source, 'rag_deterministic_fallback');
    assert.match(providerFallbackResult.reply, /KUTIPAN CADANGAN/);

    geminiRag.askGeminiRegulation = async () => {
      aiCalls++;
      throw new Error('simulated provider failure');
    };
    const providerErrorResult = await simulate('deterministic-fallback-error');
    assert.strictEqual(providerErrorResult.source, 'rag_deterministic_fallback');
    assert.match(providerErrorResult.reply, /KUTIPAN CADANGAN/);

    chatbot.restoreState({
      enabled: true,
      aiEnabled: false,
      deterministicFallbackEnabled: false
    });
    const disabledFallbackResult = await simulate('deterministic-fallback-disabled');
    assert.strictEqual(disabledFallbackResult.source, 'unanswered_fallback');
    assert.doesNotMatch(disabledFallbackResult.reply, /KUTIPAN CADANGAN/);

    assert.strictEqual(aiCalls, 2);
    assert.strictEqual(fallbackCalls, 3);
    console.log(
      '[OK] Fallback terpakai saat AI nonaktif, provider gagal, atau melempar error; toggle OFF menonaktifkannya.'
    );
  } finally {
    geminiRag.answerWithoutAi = originalAnswerWithoutAi;
    geminiRag.askGeminiRegulation = originalAskGeminiRegulation;
    clearInterval(global.__pajakBotSessionCleaner);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
