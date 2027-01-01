'use strict';

const assert = require('assert');
const geminiRag = require('../modules/gemini_rag');
const fastEmbedLocal = require('../modules/fastembed_local');

async function main() {
  const values = {
    ai_providers_registry: JSON.stringify({ providers: [], deletedBuiltins: [] }),
    rag_embedding_enabled: '1',
    rag_embedding_provider: geminiRag.FASTEMBED_PROVIDER_ID
  };
  const db = {
    async query(sql) {
      if (/SELECT setting_key, setting_value FROM chatbot_settings/i.test(sql)) {
        return [
          Object.entries(values).map(([setting_key, setting_value]) => ({
            setting_key,
            setting_value
          }))
        ];
      }
      return [[]];
    }
  };

  const originalCreateEmbedding = fastEmbedLocal.createEmbedding;
  let embeddedText = '';
  try {
    geminiRag.invalidateSettingsCache();
    const settings = await geminiRag.getGeminiSettings(db);
    assert.strictEqual(settings.rag_embedding_model, geminiRag.FASTEMBED_DEFAULT_MODEL);

    fastEmbedLocal.createEmbedding = async (text) => {
      embeddedText = text;
      return [0.25, 0.75];
    };
    const vector = await geminiRag.fetchEmbeddingVector('Cari syarat keberatan', settings);
    assert.deepStrictEqual(vector, [0.25, 0.75]);
    assert.strictEqual(embeddedText, 'Cari syarat keberatan');

    const disabledVector = await geminiRag.fetchEmbeddingVector('Pertanyaan lain', {
      ...settings,
      rag_embedding_enabled: '0'
    });
    assert.strictEqual(disabledVector, null);
    assert.strictEqual(embeddedText, 'Cari syarat keberatan');
    console.log('[OK] Provider FastEmbed lokal dipakai untuk embedding RAG tanpa API key.');
  } finally {
    fastEmbedLocal.createEmbedding = originalCreateEmbedding;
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
