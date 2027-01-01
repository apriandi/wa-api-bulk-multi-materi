'use strict';

const assert = require('assert');
const geminiRag = require('../modules/gemini_rag');

async function main() {
  const values = {
    ai_enabled: '1',
    ai_provider: 'huggingface_local',
    ai_providers_registry: JSON.stringify({ providers: [], deletedBuiltins: [] }),
    rag_embedding_enabled: '1',
    rag_embedding_provider: 'huggingface_local',
    rag_embedding_model: ''
  };
  const db = {
    async query(sql, params = []) {
      if (/SELECT setting_key, setting_value FROM chatbot_settings/i.test(sql)) {
        return [
          Object.entries(values).map(([setting_key, setting_value]) => ({
            setting_key,
            setting_value
          }))
        ];
      }
      if (/INSERT INTO chatbot_settings/i.test(sql)) {
        values.ai_providers_registry = params[0];
        return [{ affectedRows: 1 }];
      }
      return [[]];
    }
  };

  try {
    geminiRag.invalidateSettingsCache();
    const provider = await geminiRag.addCustomProvider(db, {
      name: 'Hugging Face lokal',
      type: 'huggingface_transformers',
      model: 'onnx-community/Qwen2.5-0.5B-Instruct',
      enabled: true
    });

    assert.strictEqual(provider.type, 'huggingface_transformers');
    assert.strictEqual(provider.apiKey, '');
    assert.strictEqual(provider.baseUrl, '');

    const minRequiredMemory = 3 * 1024 ** 3;
    assert.throws(
      () => geminiRag.assertTransformersMemory(minRequiredMemory, 1024 ** 3),
      (error) => error.code === 'ERR_TRANSFORMERS_INSUFFICIENT_MEMORY'
    );
    geminiRag.assertTransformersMemory(1024, 2048);

    const question = 'Apa ada syarat formal mengajukan keberatan?';
    const buildLocalPrompt = (context) =>
      geminiRag.buildTransformersAnswerPrompt(context, question, {
        issueHint: 'Fokus pada persyaratan formal.'
      });
    const boundedPrompt = geminiRag.buildTransformersRequest(
      'system'.repeat(500),
      Array.from({ length: 30 }, (_, index) => `${index}: ${'aturan '.repeat(300)}`).join(
        '\n\n---\n\n'
      ),
      buildLocalPrompt
    );
    const boundedChars =
      boundedPrompt.systemPrompt.length +
      boundedPrompt.userPrompt.length +
      boundedPrompt.chatHistory.reduce((total, turn) => total + turn.content.length, 0);
    assert(boundedChars <= 8000);
    assert(boundedPrompt.userPrompt.includes(`PERTANYAAN WAJIB PAJAK:\n${question}`));
    assert(boundedPrompt.userPrompt.includes('Jangan mengarang pasal'));

    assert.throws(
      () =>
        geminiRag.buildTransformersRequest('system', '', (context) =>
          `${'x'.repeat(11000)}${context}`
        ),
      /terlalu besar/
    );

    values.rag_embedding_provider = provider.id;
    geminiRag.invalidateSettingsCache();
    const settings = await geminiRag.getGeminiSettings(db);
    assert.strictEqual(
      settings.rag_embedding_model,
      'Xenova/all-MiniLM-L6-v2'
    );
    assert(geminiRag.getSequentialProviderChain(settings).includes(provider.id));

    const updated = await geminiRag.updateProviderConfig(db, provider.id, {
      type: 'huggingface_transformers',
      model: 'onnx-community/Qwen2.5-0.5B-Instruct'
    });
    assert.strictEqual(updated.baseUrl, '');
    assert.strictEqual(typeof geminiRag.getTransformersStatus, 'function');
    assert.strictEqual(typeof geminiRag.testTransformersEmbedding, 'function');
    const transformerStatus = geminiRag.getTransformersStatus();
    assert(Array.isArray(transformerStatus.pipelineKeys));
    assert.strictEqual(typeof transformerStatus.freeMemoryBytes, 'number');
    console.log('[OK] Provider Transformers lokal dapat dikonfigurasi tanpa API key.');
  } finally {
    geminiRag.invalidateSettingsCache();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
