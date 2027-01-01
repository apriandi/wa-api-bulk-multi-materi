'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const specialMenuManager = require('../modules/special_menu_manager');

async function main() {
  const menuCode = 'token_limit_test';
  const captured = [];
  const geminiRag = {
    getFileChunks(filename) {
      return {
        chunks: [{ text: `${filename === 'first.pdf' ? 'FIRST_SOURCE_MARKER' : 'SECOND_SOURCE_MARKER'} ${'materi '.repeat(5000)}` }]
      };
    },
    async askGeneralAi(db, systemPrompt, userPrompt, options) {
      captured.push({ systemPrompt, userPrompt, options });
      return {
        answer: [
          `const specialMenu = { menuCode: '${menuCode}', type: 'wizard', title: 'Tes', description: '', topicCode: 'sm_test', triggerKeywords: [] };`,
          'function isWizardTrigger(rawText) { return false; }',
          'function handleWizardStep(session, rawText) { return null; }',
          'module.exports = { specialMenu, isWizardTrigger, handleWizardStep };'
        ].join('\n')
      };
    }
  };

  try {
    await specialMenuManager.createAiWizardModule({
      menuCode,
      title: 'Tes batas token',
      description: 'Uji pembuatan menu',
      topicCode: 'sm_test',
      sourcePdfs: ['first.pdf', 'second.pdf'],
      triggerKeywords: 'tes, token'
    }, geminiRag, null);
    await specialMenuManager.updateAiWizardModule({
      menuCode,
      title: 'Tes batas token',
      description: 'Uji pembaruan wizard',
      topicCode: 'sm_test',
      sourcePdfs: ['first.pdf', 'second.pdf'],
      triggerKeywords: 'tes, token',
      existingSource: 'PILIHAN_LAMA_YANG_HARUS_DIPERTAHANKAN'
    }, geminiRag, null);

    assert.strictEqual(captured.length, 2, 'Setiap pembuatan/pembaruan menu memakai satu permintaan AI.');
    for (const { systemPrompt, userPrompt, options } of captured) {
      assert(systemPrompt.length + userPrompt.length <= 6500, 'Prompt gabungan harus tetap dalam anggaran karakter.');
      assert(userPrompt.includes('FIRST_SOURCE_MARKER'));
      assert(userPrompt.includes('SECOND_SOURCE_MARKER'), 'Batas prompt harus membagi ruang untuk setiap sumber.');
      assert.strictEqual(options.maxTokens, 1400, 'Token keluaran harus dibatasi untuk provider berkuota rendah.');
    }
    assert(captured[1].systemPrompt.includes('MODE EDIT'));
    assert(captured[1].userPrompt.includes('PILIHAN_LAMA_YANG_HARUS_DIPERTAHANKAN'));
  } finally {
    specialMenuManager.deleteGeneratedModule(menuCode);
  }

  const sourceTextFilename = 'verify-special-menu-prompt-source.txt';
  const sourceTextPath = path.join(__dirname, '..', 'peraturan_text', sourceTextFilename);
  try {
    fs.writeFileSync(sourceTextPath, 'Materi teks untuk prompt menu khusus.');
    const sourceContext = specialMenuManager.collectSourceContext(
      { sourceTexts: [sourceTextFilename] },
      {},
      500
    );
    assert(sourceContext.includes('Materi teks untuk prompt menu khusus.'));
    assert(sourceContext.length <= 500, 'Sumber teks prompt harus mengikuti batas ukuran.');
  } finally {
    if (fs.existsSync(sourceTextPath)) fs.unlinkSync(sourceTextPath);
  }

  console.log('[OK] Pembuatan menu memakai satu prompt AI dengan batas input/output.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
