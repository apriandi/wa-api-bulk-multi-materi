'use strict';

const assert = require('assert');
const chatbot = require('../modules/chatbot');

async function main() {
  const inserted = [];
  let nextId = 1;
  const db = {
    async query(sql, params = []) {
      if (sql === 'SHOW COLUMNS FROM chatbot_knowledge') {
        return [
          [
            'confidence_score',
            'validation_status',
            'citation_refs',
            'source_files',
            'is_case_study'
          ].map((Field) => ({ Field }))
        ];
      }
      if (sql.startsWith('SELECT id FROM chatbot_knowledge')) return [[]];
      if (sql.startsWith('INSERT INTO chatbot_knowledge')) {
        inserted.push({ sql, params });
        return [{ insertId: nextId++ }];
      }
      return [[]];
    }
  };
  const citationAudit = {
    verifiedRegs: [],
    unverifiedRegs: [],
    verifiedPasals: [],
    unverifiedPasals: [],
    pasalRegMismatches: []
  };

  try {
    chatbot.restoreState({
      autoLearnEnabled: true,
      ragKbRequireReview: false,
      aiLearnedTargetMode: 'auto'
    });

    const faqResult = await chatbot.saveAiAnswerToKnowledge(
      db,
      'Apa itu PIC dalam Coretax?',
      'PIC pusat adalah orang pribadi yang ditunjuk oleh wajib pajak badan atau instansi pemerintah untuk mewakilinya dalam menjalankan hak dan memenuhi kewajiban perpajakan di Coretax DJP. Sumber: 019_1.4.1_Apa_itu_penanggung_jawabPIC.pdf, Hlm 1.',
      'coretax',
      {
        isFallback: false,
        intent: 'definition',
        validation: { status: 'auto_approved', hardBlocks: [], score: 90, breakdown: {} },
        citationAudit,
        retrievalConfidence: { passedGate: true },
        sources: ['019_1.4.1_Apa_itu_penanggung_jawabPIC.pdf (Hlm 1)'],
        distinctPdfFiles: ['019_1.4.1_Apa_itu_penanggung_jawabPIC.pdf'],
        relationLinks: []
      }
    );

    assert.strictEqual(faqResult.saved, true);
    assert.strictEqual(faqResult.status, 'pending_review');
    assert.strictEqual(faqResult.isActive, false);
    assert.match(inserted[0].sql, /validation_status/);
    assert.strictEqual(inserted[0].params[8], 0);

    const legalResult = await chatbot.saveAiAnswerToKnowledge(
      db,
      'Apa aturan pemotongan PPh Pasal 23?',
      'PMK Nomor 59 Tahun 2022 mengatur pemotongan PPh Pasal 23 atas jenis penghasilan tertentu. Sumber: PMK-59-2022.',
      'coretax',
      {
        isFallback: false,
        intent: 'general',
        validation: { status: 'auto_approved', hardBlocks: [], score: 94, breakdown: {} },
        citationAudit: {
          ...citationAudit,
          verifiedRegs: ['PMK-59-2022']
        },
        retrievalConfidence: { passedGate: true },
        sources: ['59_PMK.03_2022Per.pdf (Hlm 59)'],
        distinctPdfFiles: ['59_PMK.03_2022Per.pdf'],
        relationLinks: []
      }
    );
    assert.strictEqual(legalResult.saved, true);
    assert.strictEqual(legalResult.status, 'auto_approved');
    assert.strictEqual(legalResult.isActive, true);
    assert.strictEqual(inserted[1].params[8], 1);

    const lowScoreLegalResult = await chatbot.saveAiAnswerToKnowledge(
      db,
      'pembukuan UU KUP',
      'Pembukuan wajib diselenggarakan sesuai ketentuan perpajakan yang berlaku. Berdasarkan Pasal 28 UU Nomor 6 Tahun 1983 tentang Ketentuan Umum dan Tata Cara Perpajakan, wajib pajak badan harus menyelenggarakan pembukuan. Sumber: SDSN_2023_7.1_0.pdf.',
      'uu_kup_hpp',
      {
        isFallback: false,
        intent: 'tax_question',
        validation: { status: 'pending_review', hardBlocks: [], score: 37, breakdown: {} },
        citationAudit: {
          ...citationAudit,
          verifiedRegs: ['UU-6-1983'],
          verifiedPasals: ['Pasal 28']
        },
        retrievalConfidence: {
          passedGate: true,
          officialPdfChunksCount: 1,
          distinctPdfFiles: ['SDSN_2023_7.1_0.pdf']
        },
        sources: ['SDSN_2023_7.1_0.pdf (Hlm 12)'],
        distinctPdfFiles: ['SDSN_2023_7.1_0.pdf'],
        relationLinks: []
      }
    );
    assert.strictEqual(lowScoreLegalResult.saved, true);
    assert.strictEqual(lowScoreLegalResult.status, 'pending_review');
    assert.strictEqual(lowScoreLegalResult.isActive, false);
    assert.strictEqual(inserted[2].params[8], 0);
    console.log(
      '[OK] FAQ tanpa sitasi dan jawaban legal berskor rendah tersimpan untuk review; auto-approve legal tetap berjalan.'
    );
  } finally {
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
