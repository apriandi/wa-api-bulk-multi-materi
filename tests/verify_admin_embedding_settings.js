'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function main() {
  const routePath = path.join(__dirname, '..', 'routes', 'admin_chatbot.js');
  const routeSource = fs.readFileSync(routePath, 'utf8');
  const saveStart = routeSource.indexOf('app.post(`${BASE_PATH}/admin/chatbot/settings/save`');
  assert(saveStart >= 0, 'Route penyimpanan pengaturan chatbot tidak ditemukan.');
  const saveSource = routeSource.slice(saveStart, saveStart + 10000);

  assert.doesNotMatch(
    saveSource,
    /Cannot access 'geminiRag' before initialization/i,
    'Pesan TDZ tidak boleh dimasukkan sebagai kode kerja.'
  );
  assert(
    saveSource.includes("const rag = typeof getGeminiRag === 'function'"),
    'Block penyimpanan harus mengambil modul RAG melalui getGeminiRag().'
  );
  assert(
    saveSource.includes("embeddingProviderId === 'fastembed_local'"),
    'Provider FastEmbed harus dinormalisasi pada penyimpanan.'
  );
  assert(
    saveSource.includes("'Xenova/all-MiniLM-L6-v2'"),
    'Provider Transformers harus memakai model embedding lokal yang kompatibel.'
  );
  assert(
    saveSource.includes("const savedRagModule"),
    'Cache settings harus dibersihkan memakai alias lokal yang aman.'
  );

  console.log('[OK] Penyimpanan pengaturan embedding tidak memakai alias geminiRag yang berisiko TDZ.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
