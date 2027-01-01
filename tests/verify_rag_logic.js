'use strict';

/**
 * Pengujian mandiri tanpa koneksi DB / API eksternal.
 * Jalankan dari root proyek (setelah file modules/ disalin) dengan:
 *   node tests/verify_rag_logic.js
 * Atau langsung dari folder ekstrak ZIP ini:
 *   node tests/verify_rag_logic.js
 */

const assert = require('assert');
const path = require('path');

const geminiRag = require(path.join(__dirname, '..', 'modules', 'gemini_rag'));

function verifyRagLogic() {
// Verifikasi semua export penting tersedia
const requiredRagExports = [
  'PDF_DIR',
  'CACHE_FILE',
  'AI_PROVIDERS',
  'DEFAULT_SYSTEM_PROMPT',
  'STANDARD_FALLBACK_REPLY',
  'AI_ANSWER_DISCLAIMER',
  'DETERMINISTIC_ANSWER_DISCLAIMER',
  'PARTIAL_CASE_NOTICE',
  'invalidateSettingsCache',
  'getGeminiSettings',
  'getProviders',
  'saveProvidersRegistry',
  'addCustomProvider',
  'updateProviderConfig',
  'toggleProviderEnabled',
  'deleteProvider',
  'restoreDefaultProviders',
  'getSequentialProviderChain',
  'testSingleProvider',
  'indexAllPdfs',
  'setPdfTopicMapping',
  'deletePdfFile',
  'getDbPdfTopicMapping',
  'listPdfFiles',
  'getPdfIndexStatus',
  'getFileChunks',
  'clearFileCache',
  'guessTopicFromFilename',
  'buildMultiTopicSystemPrompt',
  'retrieveTopRelevantContext',
  'narrowDefinitionRetrieval',
  'narrowPasswordChangeRetrieval',
  'composeNikNpwpAnswer',
  'composePsaProcedureAnswer',
  'composePsaRequirementsAnswer',
  'composeDeterministicAnswer',
  'classifyDeterministicIntent',
  'composeComprehensiveDeterministicAnswer',
  'composeDynamicDeterministicAnswer',
  'formatRegulationSource',
  'evaluateDeterministicContext',
  'answerWithoutAi',
  'askGeminiRegulation',
  'askGeneralAi',
  'isCaseStudyQuery',
  'isCrossRegulationQuery',
  'isLikelyFollowUpQuestion',
  'extractCanonicalRegCodes',
  'extractLegalRelationsFromText',
  'buildRegulationRelationshipSummary',
  'getRegulationRelationshipSummary',
  'isHistoricalRegulationQuery',
  'getHistoricalRegulationQueryYear',
  'getRegulationChunkVersionState',
  'extractMeaningfulPhrases',
  'getLocalSynthesisStatus',
  'prepareLocalSynthesis',
  'stopLocalSynthesis',
  'synthesizeAnswerLocally',
  'findBestFaqAnswerPair',
  'composeFaqAnswerPair',
  'extractQuestionAnswerPairs',
  'extractPasalRefs',
  'extractNumbersForAudit',
  'verifyAnswerGroundingAndCitations',
  'shouldVerifyWithAiCritic',
  'computeKnowledgeValidationScore'
];

for (const fn of requiredRagExports) {
  assert.ok(geminiRag[fn] !== undefined, `Export gemini_rag.${fn} hilang!`);
}
console.log('[OK] Semua', requiredRagExports.length, 'export gemini_rag.js lengkap.');
assert.strictEqual(
  geminiRag.classifyDeterministicIntent('Bagaimana cara mengajukan keberatan?'),
  'procedure'
);
assert.strictEqual(
  geminiRag.classifyDeterministicIntent('Bagaimana pajak global minimum tax?'),
  'general',
  'Pertanyaan penjelasan pajak tidak boleh salah diklasifikasikan sebagai langkah penggunaan aplikasi.'
);
assert.strictEqual(
  geminiRag.classifyDeterministicIntent('Apa syarat pengajuan banding?'),
  'requirements'
);
assert.strictEqual(
  geminiRag.classifyDeterministicIntent('Apakah instansi pemerintah wajib memotong PPh 23?'),
  'yes_no'
);
assert.strictEqual(
  geminiRag.formatRegulationSource(
    {
      sourceType: 'PDF',
      filename: 'PER-11_PJ_2025.pdf',
      identity: { primaryCode: 'PER-11-2025', allCodes: ['PER-11-2025'] }
    },
    'Hlm 110-111'
  ),
  'PER Nomor 11 Tahun 2025, Hlm 110-111'
);
assert.doesNotMatch(
  geminiRag.formatRegulationSource({
    sourceType: 'PDF',
    filename: 'PMK_81_tahun_2024.pdf',
    identity: { primaryCode: 'PMK-81-2024', allCodes: ['PMK-81-2024'] }
  }, 'Hlm 259'),
  /\.pdf/i
);
assert.match(geminiRag.AI_ANSWER_DISCLAIMER, /Jawaban disusun menggunakan AI/);
assert.match(geminiRag.AI_ANSWER_DISCLAIMER, /ketentuan dalam regulasi yang berlaku tetap menjadi acuan/);
assert.match(geminiRag.DETERMINISTIC_ANSWER_DISCLAIMER, /tanpa bantuan AI/);
assert.match(geminiRag.DETERMINISTIC_ANSWER_DISCLAIMER, /ketentuan dalam regulasi yang berlaku tetap menjadi acuan/);

const certificatePhrases = geminiRag.extractMeaningfulPhrases(
  'Bagaimana cara permohonan sertifikat elektronik untuk wajib pajak badan?',
  24
);
assert.ok(
  certificatePhrases.includes('sertifikat elektronik'),
  'Frasa "sertifikat elektronik" harus dipertahankan sebagai satu kesatuan dalam retrieval.'
);
assert.doesNotMatch(
  certificatePhrases.join(' | '),
  /^sertifikat$|^elektronik$/i,
  'Tidak boleh hanya menghasilkan kata tunggal untuk istilah ini.'
);
console.log('[OK] Retrieval mempertahankan frasa semantik utuh dan case-law yang kompleks.');

const routineAudit = {
  verifiedRegs: ['PMK-81-2024'],
  verifiedPasals: ['Pasal 1'],
  unverifiedRegs: [],
  unverifiedPasals: [],
  unverifiedAyats: [],
  pasalRegMismatches: [],
  numbersAudit: { unverifiedRatesOrDurations: [], unverifiedRp: [] },
  hasUncertaintyPhrase: false
};
const routineRetrieval = {
  isCaseStudy: false,
  needsMultiReg: false,
  retrievalConfidence: { queryCoverage: 0.9, multiRegWarning: false }
};
assert.strictEqual(
  geminiRag.shouldVerifyWithAiCritic(routineRetrieval, routineAudit, {
    rag_verify_enabled: '1',
    rag_verify_all: '0'
  }),
  false,
  'Jawaban sederhana dengan sitasi terverifikasi cukup menggunakan audit deterministik.'
);
assert.strictEqual(
  geminiRag.shouldVerifyWithAiCritic(
    { ...routineRetrieval, needsMultiReg: true },
    routineAudit,
    { rag_verify_enabled: '1', rag_verify_all: '0' }
  ),
  true,
  'Jawaban lintas peraturan harus tetap mendapat verifikasi AI.'
);
assert.strictEqual(
  geminiRag.shouldVerifyWithAiCritic(routineRetrieval, routineAudit, {
    rag_verify_enabled: '1',
    rag_verify_all: '1'
  }),
  true,
  'Mode verifikasi semua harus mempertahankan verifikasi AI untuk setiap jawaban.'
);
const sourceGroundedDefinition = {
  ...routineRetrieval,
  intent: 'definition',
  retrievalConfidence: {
    passedGate: true,
    officialPdfChunksCount: 1,
    officialNonSlideCount: 1,
    distinctPdfCount: 1,
    distinctPdfFiles: ['faq-pic.pdf'],
    queryCoverage: 0.6,
    bestRawScore: 4,
    bestVecSim: 0
  }
};
const definitionAudit = {
  verifiedRegs: [],
  verifiedPasals: [],
  unverifiedRegs: [],
  unverifiedPasals: [],
  unverifiedAyats: [],
  pasalRegMismatches: [],
  numbersAudit: { unverifiedRatesOrDurations: [], unverifiedRp: [] },
  hasUncertaintyPhrase: false,
  hasRedirectMention: false,
  isExplicitRefusal: false,
  isRedirectFallback: false
};
assert.strictEqual(
  geminiRag.shouldVerifyWithAiCritic(sourceGroundedDefinition, definitionAudit, {
    rag_verify_enabled: '1',
    rag_verify_all: '0'
  }),
  false,
  'Definisi/prosedur yang retrieval-nya sudah ter-grounding tidak perlu menambah panggilan Critic.'
);
const definitionValidation = geminiRag.computeKnowledgeValidationScore(
  'Apa itu PIC dalam Coretax?',
  'PIC adalah penanggung jawab yang ditunjuk untuk mengelola akun badan. Jawaban ini dirangkum dari FAQ resmi yang ditemukan dalam dokumen sumber. Silakan tinjau detailnya sebelum digunakan.',
  sourceGroundedDefinition,
  definitionAudit,
  { available: false },
  {}
);
assert.strictEqual(definitionValidation.status, 'pending_review');
assert.deepStrictEqual(definitionValidation.hardBlocks, []);
console.log('[OK] AI Critic hanya dipanggil untuk jawaban berisiko atau mode verifikasi penuh; FAQ tanpa sitasi hukum masuk review.');

// 1. Uji ekstraksi kode regulasi
const regs = geminiRag.extractCanonicalRegCodes(
  'Sesuai PMK Nomor 71/PMK.03/2026 dan KEP-239/PJ/2026 serta Undang-Undang Nomor 28 Tahun 2007'
);
assert.ok(regs.includes('PMK-71-2026'), 'Gagal deteksi PMK-71-2026: ' + regs);
assert.ok(regs.includes('KEP-239-2026'), 'Gagal deteksi KEP-239-2026: ' + regs);
assert.ok(regs.includes('UU-28-2007'), 'Gagal deteksi UU-28-2007: ' + regs);
console.log('[OK] extractCanonicalRegCodes:', regs);
assert.deepStrictEqual(
  geminiRag.extractCanonicalRegCodes('59_PMK.03_2022Per.pdf'),
  ['PMK-59-2022'],
  'Pola nama file nomor_jenis_tahun harus tetap mengenali identitas PMK.'
);
assert.deepStrictEqual(
  geminiRag.parseDocIdentity('59_PMK.03_2022Per.pdf', 'NOMOR /PMK.03/2022').primaryCode,
  'PMK-59-2022',
  'Identitas pada nama file harus mengatasi OCR yang kehilangan nomor peraturan.'
);
assert.ok(
  geminiRag.extractCanonicalRegCodes('PMK Nomor 231jPMK.03j2019').includes('PMK-231-2019'),
  'Separator slash yang terbaca sebagai huruf j oleh OCR tetap harus dikenali.'
);

// 1a. Status versi: perubahan parsial mengganti pasal sasaran, bukan seluruh peraturan.
const relationCheck = geminiRag.extractLegalRelationsFromText(
  'Ketentuan Pasal 4 pada PMK Nomor 10 Tahun 2020 diubah sehingga berbunyi sebagai berikut.',
  ['PMK-5-2024']
);
assert.ok(relationCheck.amends.includes('PMK-10-2020'));
assert.ok(relationCheck.amendedPasals['PMK-10-2020'].includes('pasal 4'));
const partialRevokeCheck = geminiRag.extractLegalRelationsFromText(
  'Ketentuan Pasal 5 PMK Nomor 10 Tahun 2020 tidak berlaku lagi.',
  ['PMK-5-2024']
);
assert.ok(partialRevokeCheck.partialRevokes['PMK-10-2020'].includes('pasal 5'));
const fullRevokeCheck = geminiRag.extractLegalRelationsFromText(
  'PMK Nomor 10 Tahun 2020 dicabut dan dinyatakan tidak berlaku.',
  ['PMK-5-2024']
);
assert.ok(fullRevokeCheck.revokes.includes('PMK-10-2020'));
const multilineAmendmentTitle = geminiRag.extractLegalRelationsFromText(
  'PERATURAN MENTERI KEUANGAN NOMOR 71 TAHUN 2026\nTENTANG\nPERUBAHAN\nATAS\nPERATURAN MENTERI KEUANGAN NOMOR 118 TAHUN 2024',
  ['PMK-71-2026']
);
assert.deepStrictEqual(
  multilineAmendmentTitle.amends,
  ['PMK-118-2024'],
  'Judul perubahan yang terpecah menjadi beberapa baris harus menghubungkan regulasi lama.'
);
const historicalConsiderations = geminiRag.extractLegalRelationsFromText(
  'Mengingat: 1. Undang-Undang Nomor 6 Tahun 1983 sebagaimana telah beberapa kali diubah terakhir dengan Undang-Undang Nomor 6 Tahun 2023; 2. Undang-Undang Nomor 12 Tahun 1985 sebagaimana telah diubah terakhir dengan Undang-Undang Nomor 12 Tahun 1994.',
  ['PMK-71-2026']
);
assert.deepStrictEqual(
  historicalConsiderations.amends,
  [],
  'Riwayat perubahan pada konsiderans tidak boleh dianggap sebagai perubahan oleh dokumen saat ini.'
);
const multilineArticleAmendment = geminiRag.extractLegalRelationsFromText(
  'Ketentuan Pasal 14 pada PMK Nomor 118 Tahun 2024\n diubah sehingga berbunyi sebagai berikut.',
  ['PMK-71-2026']
);
assert.ok(multilineArticleAmendment.amends.includes('PMK-118-2024'));
assert.ok(multilineArticleAmendment.amendedPasals['PMK-118-2024'].includes('pasal 14'));
const officialRegulationSummary = geminiRag.buildRegulationRelationshipSummary({
  files: {
    'PMK_71_2026.pdf': {
      identity: { primaryCode: 'PMK-71-2026', allCodes: ['PMK-71-2026'] },
      chunks: [
        {
          pageRange: 'Hlm 1-3',
          text: [
            'PERATURAN MENTERI KEUANGAN NOMOR 71 TAHUN 2026',
            'TENTANG PERUBAHAN ATAS PERATURAN MENTERI KEUANGAN NOMOR 118 TAHUN 2024.',
            'Mengingat: Undang-Undang Nomor 12 Tahun 1985 sebagaimana telah diubah terakhir dengan Undang-Undang Nomor 12 Tahun 1994;',
            'Pasal I. Ketentuan Pasal 14 pada PMK Nomor 118 Tahun 2024 diubah sehingga berbunyi sebagai berikut.',
            'Agar setiap orang mengetahuinya, memerintahkan pengundangan dengan penempatannya dalam Berita Negara Republik Indonesia Tahun 2026.',
            'LAMPIRAN',
            'Perubahan atas Undang-Undang Nomor 12 Tahun 1985 tentang Pajak Bumi dan Bangunan.'
          ].join('\n')
        }
      ]
    },
    'PMK_118_2024.pdf': {
      identity: { primaryCode: 'PMK-118-2024', allCodes: ['PMK-118-2024'] },
      chunks: []
    },
    'UU_12_1994.pdf': {
      identity: { primaryCode: 'UU-12-1994', allCodes: ['UU-12-1994'] },
      chunks: []
    }
  }
});
assert.strictEqual(officialRegulationSummary.totalAmendments, 1);
assert.ok(
  officialRegulationSummary.edges.some(
    (edge) => edge.relation === 'amends' && edge.targetCode === 'PMK-118-2024'
  ),
  'PMK baru harus ditautkan ke PMK lama yang disebut pada judul/perubahan pasal.'
);
assert.ok(
  !officialRegulationSummary.edges.some(
    (edge) => edge.relation === 'amends' && edge.targetCode === 'UU-12-1994'
  ),
  'Konsiderans riwayat aturan dan lampiran tidak boleh dianggap sebagai perubahan oleh PMK baru.'
);
const pmk81RepealClause = [
  'Pasal 483',
  'Pada saat Peraturan Menteri ini mulai berlaku:',
  '1. Peraturan Menteri Keuangan Nomor 10/PMK.03/2013 dicabut dan dinyatakan tidak berlaku;',
  '30. Pasa12 sampai dengan Pasal 7 dan Pasa123 Peraturan Menteri Keuangan Nomor 231jPMK.03j2019 tentang Tata Cara Pendaftaran sebagaimana telah diubah dengan Peraturan Menteri Keuangan Nomor 59jPMK.03j2022 tentang Perubahan atas Peraturan Menteri Keuangan Nomor 231jPMK.03j2019;',
  'Pasal 484',
  'Peraturan Menteri ini mulai berlaku.'
].join('\n');
const pmk81Relations = geminiRag.extractLegalRelationsFromText(pmk81RepealClause, [
  'PMK-81-2024'
]);
assert.deepStrictEqual(
  pmk81Relations.partialRevokes['PMK-231-2019'],
  ['pasal 2', 'pasal 3', 'pasal 4', 'pasal 5', 'pasal 6', 'pasal 7', 'pasal 23'],
  'Daftar pencabutan di pasal penutup harus menangkap pasal PMK 231 yang dicabut PMK 81.'
);
assert.ok(
  !pmk81Relations.amends.includes('PMK-59-2022'),
  'Riwayat PMK 59 yang disebut sebagai perubahan terdahulu tidak boleh disalahklasifikasikan.'
);
assert.ok(
  !pmk81Relations.partialRevokes['PMK-59-2022'],
  'PMK 59 yang hanya disebut sebagai riwayat perubahan tidak boleh dianggap ikut dicabut.'
);
const pmkChainedHistory = geminiRag.buildRegulationRelationshipSummary({
  files: {
    '231_PMK.03_2019Per.pdf': {
      identity: { primaryCode: 'PMK-231-2019', allCodes: ['PMK-231-2019'] },
      chunks: []
    },
    '59_PMK.03_2022Per.pdf': {
      identity: { primaryCode: 'PMK-59-2022', allCodes: ['PMK-59-2022'] },
      relations: {
        amends: ['PMK-231-2019'],
        amendedPasals: { 'PMK-231-2019': ['pasal 2', 'pasal 7', 'pasal 23'] }
      },
      chunks: [
        {
          text: 'PERUBAHAN ATAS PERATURAN MENTERI KEUANGAN NOMOR\n231/PMK.03/2019 TENTANG TATA CARA PENDAFTARAN',
          pageRange: 'Hlm 1'
        }
      ]
    },
    'PMK_81_tahun_2024.pdf': {
      identity: { primaryCode: 'PMK-81-2024', allCodes: ['PMK-81-2024'] },
      relations: pmk81Relations,
      chunks: [{ text: pmk81RepealClause, pageRange: 'Hlm 339' }]
    }
  }
});
const pmk231History = pmkChainedHistory.histories.find(
  (history) => history.targetCode === 'PMK-231-2019'
);
assert.deepStrictEqual(
  pmk231History.events.map((event) => [event.sourceCode, event.relation]),
  [
    ['PMK-59-2022', 'amends'],
    ['PMK-81-2024', 'partialRevokes']
  ],
  'Riwayat PMK 231 harus mengurutkan perubahan oleh PMK 59 dan pencabutan sebagian oleh PMK 81.'
);
assert.deepStrictEqual(
  pmk231History.events[1].targetPasals,
  ['pasal 2', 'pasal 3', 'pasal 4', 'pasal 5', 'pasal 6', 'pasal 7', 'pasal 23']
);
assert.match(pmk231History.events[0].evidence, /PERUBAHAN ATAS/);
assert.match(pmk231History.events[1].evidence, /231jPMK\.03j2019/);
const relationshipSummary = geminiRag.buildRegulationRelationshipSummary({
  files: {
    'PMK_10_2020.pdf': {
      identity: { primaryCode: 'PMK-10-2020', allCodes: ['PMK-10-2020'] },
      chunks: []
    },
    'PMK_5_2024.pdf': {
      identity: { primaryCode: 'PMK-5-2024', allCodes: ['PMK-5-2024'] },
      relations: relationCheck,
      chunks: [
        {
          pageRange: 'Hlm 2',
          text: 'Ketentuan Pasal 4 pada PMK Nomor 10 Tahun 2020 diubah sehingga berbunyi sebagai berikut.'
        }
      ]
    },
    'PMK_12_2018.pdf': {
      identity: { primaryCode: 'PMK-12-2018', allCodes: ['PMK-12-2018'] },
      chunks: [],
      readabilityPercent: 60,
      warning: 'Sebagian halaman tidak terbaca'
    }
  }
});
assert.strictEqual(relationshipSummary.totalAmendments, 1);
assert.strictEqual(relationshipSummary.edges[0].targetCode, 'PMK-10-2020');
assert.deepStrictEqual(relationshipSummary.edges[0].targetFiles, ['PMK_10_2020.pdf']);
assert.strictEqual(relationshipSummary.edges[0].pageRange, 'Hlm 2');
assert.match(relationshipSummary.edges[0].evidence, /diubah/);
assert.deepStrictEqual(
  relationshipSummary.documentsWithoutDetectedRelationship.map((doc) => doc.filename),
  ['PMK_12_2018.pdf']
);
const multipleUpdateHistory = geminiRag.buildRegulationRelationshipSummary({
  files: {
    'PMK_10_2020.pdf': {
      identity: { primaryCode: 'PMK-10-2020', allCodes: ['PMK-10-2020'] },
      chunks: []
    },
    'PMK_5_2022.pdf': {
      identity: { primaryCode: 'PMK-5-2022', allCodes: ['PMK-5-2022'] },
      relations: {
        amends: ['PMK-10-2020'],
        amendedPasals: { 'PMK-10-2020': ['pasal 4'] }
      },
      chunks: [{
        text: 'Ketentuan Pasal 4 PMK Nomor 10 Tahun 2020 diubah.',
        pageRange: 'Hlm 2'
      }]
    },
    'PMK_8_2024.pdf': {
      identity: { primaryCode: 'PMK-8-2024', allCodes: ['PMK-8-2024'] },
      relations: {
        amends: ['PMK-10-2020'],
        amendedPasals: { 'PMK-10-2020': ['pasal 4', 'pasal 6'] }
      },
      chunks: [{
        text: 'Ketentuan Pasal 4 dan Pasal 6 PMK Nomor 10 Tahun 2020 diubah.',
        pageRange: 'Hlm 3'
      }]
    }
  }
});
assert.strictEqual(multipleUpdateHistory.histories.length, 1);
assert.deepStrictEqual(
  multipleUpdateHistory.histories[0].events.map((event) => event.sourceCode),
  ['PMK-5-2022', 'PMK-8-2024'],
  'Histori perubahan diurutkan dari update lama ke update terbaru.'
);
assert.deepStrictEqual(
  multipleUpdateHistory.histories[0].events[1].targetPasals,
  ['pasal 4', 'pasal 6']
);
assert.strictEqual(multipleUpdateHistory.histories[0].hasMultipleUpdates, true);
const filenameFallbackSummary = geminiRag.buildRegulationRelationshipSummary({
  files: {
    'PMK_10_2020.pdf': {
      identity: { primaryCode: 'PMK-10-2020', allCodes: ['PMK-10-2020'] },
      chunks: []
    },
    'Peraturan_terbaru.pdf': {
      identity: {
        primaryCode: 'PMK-5-2024',
        allCodes: ['PMK-5-2024', 'PMK-10-2020']
      },
      chunks: [
        {
          text: 'Ketentuan Pasal 4 pada PMK Nomor 10 Tahun 2020 diubah sehingga berbunyi sebagai berikut.',
          pageRange: 'Hlm 2'
        }
      ]
    }
  }
});
assert.strictEqual(
  filenameFallbackSummary.edges[0].targetCode,
  'PMK-10-2020',
  'Kode peraturan yang dikutip tetap dapat dikenali meski tercantum pada identitas dokumen.'
);
const missingTargetSummary = geminiRag.buildRegulationRelationshipSummary({
  files: {
    'PMK_5_2024.pdf': {
      identity: { primaryCode: 'PMK-5-2024', allCodes: ['PMK-5-2024'] },
      relations: relationCheck,
      chunks: [
        {
          text: 'Ketentuan Pasal 4 pada PMK Nomor 10 Tahun 2020 diubah sehingga berbunyi sebagai berikut.',
          pageRange: 'Hlm 2'
        }
      ]
    }
  }
});
assert.strictEqual(
  missingTargetSummary.edges.length,
  0,
  'Hubungan hanya ditampilkan setelah PDF kedua peraturan tersedia.'
);
assert.deepStrictEqual(
  missingTargetSummary.documentsWithoutDetectedRelationship.map((doc) => doc.filename),
  ['PMK_5_2024.pdf']
);

const versionGraph = {
  docs: {
    'PMK_10_2020.pdf': {
      identity: { allCodes: ['PMK-10-2020'], year: 2020 },
      relations: {}
    },
    'PMK_5_2022.pdf': {
      identity: { allCodes: ['PMK-5-2022'], year: 2022 },
      relations: { amendedPasals: { 'PMK-10-2020': ['pasal 4'] } }
    },
    'PMK_8_2024.pdf': {
      identity: { allCodes: ['PMK-8-2024'], year: 2024 },
      relations: { amendedPasals: { 'PMK-10-2020': ['pasal 4'] } }
    }
  },
  revCitedBy: {
    'PMK-10-2020': [
      {
        byFile: 'PMK_5_2022.pdf',
        byYear: 2022,
        relType: 'amends',
        targetPasals: ['pasal 4']
      },
      {
        byFile: 'PMK_8_2024.pdf',
        byYear: 2024,
        relType: 'amends',
        targetPasals: ['pasal 4']
      },
      {
        byFile: 'PMK_8_2024.pdf',
        byYear: 2024,
        relType: 'partialRevokes',
        targetPasals: ['pasal 5']
      }
    ]
  }
};
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_10_2020.pdf',
    'Pasal 4',
    'Ketentuan lama',
    versionGraph
  ).excluded,
  true,
  'Pasal yang diubah harus dikeluarkan dari jawaban masa kini.'
);
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_10_2020.pdf',
    'Pasal 6',
    'Ketentuan yang tidak diubah',
    versionGraph
  ).excluded,
  false,
  'Pasal yang tidak diubah tetap dapat digunakan.'
);
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_10_2020.pdf',
    'Pasal 5',
    'Ketentuan dicabut sebagian',
    versionGraph
  ).excluded,
  true,
  'Pencabutan parsial hanya menandai pasal yang dicabut.'
);
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_5_2022.pdf',
    'Pasal 4',
    'Teks perubahan pertama',
    versionGraph
  ).excluded,
  true,
  'Perubahan lama pada pasal yang sama harus digantikan oleh perubahan yang lebih baru.'
);
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_8_2024.pdf',
    'Pasal 4',
    'Teks perubahan terbaru',
    versionGraph
  ).excluded,
  false,
  'Perubahan terbaru harus tetap tersedia sebagai sumber.'
);
const sameYearGraph = {
  docs: {
    'PMK_8A_2024.pdf': {
      identity: { allCodes: ['PMK-8-2024'], year: 2024 },
      relations: { amendedPasals: { 'PMK-10-2020': ['pasal 4'] } }
    }
  },
  revCitedBy: {
    'PMK-10-2020': [
      {
        byFile: 'PMK_8A_2024.pdf',
        byYear: 2024,
        relType: 'amends',
        targetPasals: ['pasal 4']
      },
      {
        byFile: 'PMK_8B_2024.pdf',
        byYear: 2024,
        relType: 'amends',
        targetPasals: ['pasal 4']
      }
    ]
  }
};
assert.strictEqual(
  geminiRag.getRegulationChunkVersionState(
    'PMK_8A_2024.pdf',
    'Pasal 4',
    'Teks perubahan yang urutannya tidak jelas',
    sameYearGraph
  ).excluded,
  true,
  'Dua perubahan pada tahun yang sama tidak boleh dipilih secara arbitrer.'
);
const unmappedTargetAmendmentGraph = {
  docs: {
    'UU_6_2023.pdf': {
      identity: { allCodes: ['UU-6-2023'], year: 2023 },
      relations: {
        amends: ['UU-12-1985'],
        amendedPasals: { 'UU-12-1985': [] }
      }
    }
  },
  revCitedBy: {
    'UU-12-1985': [
      {
        byFile: 'UU_6_2023.pdf',
        byYear: 2023,
        relType: 'amends',
        targetPasals: []
      },
      {
        byFile: 'UU_7_2025.pdf',
        byYear: 2025,
        relType: 'amends',
        targetPasals: []
      }
    ]
  }
};
const unmappedTargetAmendmentState = geminiRag.getRegulationChunkVersionState(
  'UU_6_2023.pdf',
  'Pasal 28',
  'Ketentuan tentang pembukuan.',
  unmappedTargetAmendmentGraph
);
assert.strictEqual(
  unmappedTargetAmendmentState.excluded,
  false,
  'Perubahan lebih baru pada aturan sasaran tidak otomatis membuang seluruh naskah pengubah.'
);
assert.strictEqual(
  unmappedTargetAmendmentState.status,
  'perubahan terdeteksi; pasal sasaran belum terpetakan'
);
assert.strictEqual(
  geminiRag.isHistoricalRegulationQuery('Apa bunyi Pasal 4 sebelum diubah?'),
  true
);
assert.strictEqual(
  geminiRag.isHistoricalRegulationQuery('Apa ketentuan Pasal 4 yang berlaku saat ini?'),
  false
);
assert.strictEqual(geminiRag.getHistoricalRegulationQueryYear('Apa aturan berlaku pada tahun 2022?'), 2022);
assert.strictEqual(geminiRag.getHistoricalRegulationQueryYear('Apa aturan sebelum 2022?'), 2021);
console.log('[OK] Retrieval hukum membedakan perubahan parsial, versi terbaru, dan pertanyaan historis.');
const deterministicReply = geminiRag.composeDeterministicAnswer(
  'Apakah instansi pemerintah memotong PPh Pasal 23 atas transaksi rekanan?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        sourceName: 'PMK_123_2024.pdf (Bagian 2, Hlm 5)',
        pageRange: 'Hlm 5',
        identity: { primaryCode: 'PMK-123-2024', allCodes: ['PMK-123-2024'] },
        text: 'Instansi Pemerintah wajib melakukan pemotongan PPh Pasal 23 atas transaksi tertentu dengan rekanan. Ketentuan lain di Pasal 17 mengatur objek yang berbeda.'
      }
    ]
  }
);
assert.match(deterministicReply, /pemotongan PPh Pasal 23/);
assert.match(deterministicReply, /PMK Nomor 123 Tahun 2024/);
assert.match(deterministicReply, /Pasal 23/);
assert.doesNotMatch(deterministicReply, /Hlm 5|Pasal 17/);
const globalMinimumTaxReply = geminiRag.composeDeterministicAnswer(
  'Bagaimana pajak global minimum tax?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PER-8-PJ-2026.pdf',
        identity: { primaryCode: 'PER-8-2026', allCodes: ['PER-8-2026'] },
        text: 'Pajak tambahan berdasarkan Domestic Minimum Top-Up Tax (DMTT) merupakan bagian dari penerapan Global Minimum Tax (GMT).'
      },
      {
        sourceType: 'PDF',
        filename: 'panduan_coretax.pdf',
        text: 'Klik nomor penunjukan untuk wajib pajak yang ada pada tabel.'
      }
    ]
  },
  { summaryEnabled: false }
);
assert.match(globalMinimumTaxReply, /Domestic Minimum Top-Up Tax/);
assert.doesNotMatch(globalMinimumTaxReply, /Klik nomor|Langkah atau prosedur/);
const pph23Reply = geminiRag.composeDeterministicAnswer(
  'Apakah instansi pemerintah wajib memotong PPh Pasal 23?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'panduan_pph_22.pdf',
        text: 'Bukti pungut PPh 22 dibuat oleh instansi pemerintah, layaknya pemotongan PPh 23.'
      },
      {
        sourceType: 'PDF',
        filename: 'pmk_231.pdf',
        text: 'Instansi Pemerintah ditunjuk sebagai pemotong dan/atau pemungut PPh yang terutang atas setiap pembayaran.'
      },
      {
        sourceType: 'PDF',
        filename: 'pmk_59.pdf',
        text: 'Instansi Pemerintah wajib memotong PPh Pasal 23 atas transaksi tertentu dengan rekanan.'
      }
    ]
  }
);
assert.match(pph23Reply, /wajib memotong PPh Pasal 23/);
assert.doesNotMatch(pph23Reply, /layaknya pemotongan PPh 23/);
assert.doesNotMatch(pph23Reply, /pemotong dan\/atau pemungut PPh yang terutang/);
const picDefinitionReply = geminiRag.composeDeterministicAnswer('Apa itu PIC?', {
  retrievalConfidence: { passedGate: true },
  topChunks: [
    {
      sourceType: 'PDF',
      filename: 'panduan_mengganti_PIC.pdf',
      pageRange: 'Hlm 1',
      text: 'Q: Bagaimana cara mengganti PIC? A: Buka menu profil dan pilih PIC baru.'
    },
    {
      sourceType: 'PDF',
      filename: 'Apa_itu_penanggung_jawab_PIC.pdf',
      pageRange: 'Hlm 1',
      text: 'Q: Apa yang dimaksud dengan penanggung jawab (person in charge/PIC) dalam Coretax DJP?\nA: Penanggung jawab atau PIC pusat adalah orang pribadi yang ditunjuk oleh wajib pajak badan atau instansi pemerintah untuk mewakilinya dalam menjalankan hak dan memenuhi kewajiban perpajakan di Coretax DJP. Untuk dapat ditunjuk sebagai PIC, orang pribadi tersebut harus terlebih dahulu tercantum sebagai Pihak Terkait.'
    }
  ]
});
assert.match(picDefinitionReply, /Pengertian PIC/);
assert.match(picDefinitionReply, /PIC pusat adalah orang pribadi/);
assert.doesNotMatch(picDefinitionReply, /Bagaimana cara mengganti PIC/);
const aiDefinitionContext = geminiRag.narrowDefinitionRetrieval('Apa itu PIC?', {
  retrievalConfidence: { passedGate: true, distinctPdfCount: 3 },
  topChunks: [
    {
      sourceType: 'PDF',
      filename: 'panduan_mengganti_PIC.pdf',
      sourceName: 'panduan_mengganti_PIC.pdf, Hlm 1',
      pageRange: 'Hlm 1',
      text: 'Q: Bagaimana cara mengganti PIC? A: Buka menu profil dan pilih PIC baru.'
    },
    {
      sourceType: 'PDF',
      filename: 'Apa_itu_penanggung_jawab_PIC.pdf',
      sourceName: 'Apa_itu_penanggung_jawabPIC.pdf, Hlm 1',
      pageRange: 'Hlm 1',
      text: 'Q: Apa yang dimaksud dengan penanggung jawab (person in charge/PIC) dalam Coretax DJP?\nA: Penanggung jawab atau PIC pusat adalah orang pribadi yang ditunjuk.'
    }
  ]
});
assert.strictEqual(aiDefinitionContext.retrieval.topChunks.length, 1);
assert.match(aiDefinitionContext.retrieval.contextText, /PIC pusat adalah orang pribadi/);
assert.doesNotMatch(aiDefinitionContext.retrieval.contextText, /Bagaimana cara mengganti PIC/);
assert.strictEqual(aiDefinitionContext.retrieval.intent, 'definition');
const passwordChunks = [
  {
    sourceType: 'PDF',
    filename: '024_1.4.14_Pengamanan_akun_badan.pdf',
    sourceName: '024_1.4.14_Pengamanan_akun_badan.pdf (Hlm 1)',
    pageRange: 'Hlm 1',
    text: 'Q: Bagaimana mengamankan akun badan? A: Pengamanan Password - Ubah password di menu "Manajemen Akses" Sub menu "Ubah Kata Sandi".'
  },
  {
    sourceType: 'PDF',
    filename: '006_1.1.5_Akses_bagi_WNA.pdf',
    sourceName: '006_1.1.5_Akses_bagi_WNA.pdf (Hlm 1)',
    pageRange: 'Hlm 1',
    text: 'Q: Bagaimana mengatasi aktivasi akun? A: Pastikan password tidak mengandung karakter yang ditolak.'
  },
  {
    sourceType: 'PDF',
    filename: '154_5.3.1_Login_gagal_invalid_grant.pdf',
    sourceName: '154_5.3.1_Login_gagal_invalid_grant.pdf (Hlm 1)',
    pageRange: 'Hlm 1',
    text: 'Q: Saya gagal aktivasi akun dan mencoba lupa kata sandi. A: Adapun proses mengubah kata sandi juga dapat dilakukan setelah login di menu > Manajemen Akses > Ubah Password.'
  }
];
const passwordReply = geminiRag.composeDeterministicAnswer('cara ubah password coretax', {
  retrievalConfidence: { passedGate: true },
  topChunks: passwordChunks
});
assert.match(passwordReply, /(Langkah|Manajemen Akses|Ubah Password)/);
assert.doesNotMatch(passwordReply, /\.pdf/i);
assert.match(passwordReply, /password|kata sandi|manajemen akses/i);
const disabledSummaryUsage = { calls: 0, failures: 0 };
const passwordReplyWithoutSummary = geminiRag.composeDeterministicAnswer(
  'cara ubah password coretax',
  { retrievalConfidence: { passedGate: true }, topChunks: passwordChunks },
  { summaryEnabled: false, summaryUsage: disabledSummaryUsage }
);
assert.match(passwordReplyWithoutSummary, /Manajemen Akses.*Ubah Password/);
assert.deepStrictEqual(disabledSummaryUsage, { calls: 0, failures: 0 });
const aiPasswordContext = geminiRag.narrowPasswordChangeRetrieval(
  'cara ubah password coretax',
  { retrievalConfidence: { passedGate: true }, topChunks: passwordChunks }
);
assert.strictEqual(aiPasswordContext.retrieval.topChunks.length, 1);
assert.strictEqual(aiPasswordContext.retrieval.intent, 'procedure');
assert.match(aiPasswordContext.retrieval.contextText, /Manajemen Akses.*Ubah Password/);
assert.doesNotMatch(aiPasswordContext.retrieval.contextText, /karakter yang ditolak|aktivasi akun/);
const psaReply = geminiRag.composeDeterministicAnswer('Bagaimana cara pengajuan PSA?', {
  retrievalConfidence: { passedGate: true },
  topChunks: [
    {
      sourceType: 'PDF',
      filename: '151_5.2.7_Pengajuan_penghapusan_sanksi.pdf',
      chunkIdx: 0,
      pageRange: 'Hlm 1',
      identity: { primaryCode: 'PMK-118-2024', allCodes: ['PMK-118-2024'], isSummaryOrSlide: false },
      text: [
        '5.2.7 Pengajuan penghapusan sanksi',
        'Cara Mengajukan Penghapusan Sanksi',
        'Ajukan permohonan tertulis dalam Bahasa Indonesia',
        'Sampaikan ke KPP tempat WP terdaftar atau melalui Coretax.',
        'Sanksi belum dilunasi/dibayar oleh WP',
        'Pokok pajak yang menjadi dasar penerbitan sanksi dalam STP sudah dibayar lunas',
        'Satu surat permohonan hanya untuk satu STP'
      ].join('\n')
    }
  ]
});
assert.match(psaReply, /Cara pengajuan PSA berdasarkan referensi/);
assert.match(psaReply, /permohonan tertulis dalam Bahasa Indonesia/i);
assert.match(psaReply, /\*Sumber:\*/);
assert.doesNotMatch(psaReply, /\.pdf/i);
const psaReference = geminiRag.getFileChunks('KEP-239_PJ_2026.pdf').chunks.find((chunk) =>
  /\bPSA\b/i.test(chunk.text)
);
if (psaReference) {
  const psaRequirementsReply = geminiRag.composeDeterministicAnswer('apa syarat PSA', {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'KEP-239_PJ_2026.pdf',
        identity: { primaryCode: 'KEP-239-2026', allCodes: ['KEP-239-2026'] },
        text: psaReference.text
      }
    ]
  });
  assert.match(psaRequirementsReply, /Syarat pengajuan PSA berdasarkan referensi/);
  assert.match(psaRequirementsReply, /Pasal 23 dan Pasal 24/);
}
const comprehensivePphReply = geminiRag.composeDeterministicAnswer(
  'Apakah instansi pemerintah wajib memotong PPh Pasal 23 atas transaksi rekanan?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        pageRange: 'Hlm 10',
        identity: { primaryCode: 'PMK-123-2024', allCodes: ['PMK-123-2024'] },
        text: 'Instansi Pemerintah wajib memotong PPh Pasal 23 atas pembayaran jasa kepada rekanan.'
      },
      {
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        pageRange: 'Hlm 11',
        identity: { primaryCode: 'PMK-123-2024', allCodes: ['PMK-123-2024'] },
        text: 'Pemotongan dilakukan berdasarkan jumlah bruto tidak termasuk Pajak Pertambahan Nilai.'
      },
      {
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        pageRange: 'Hlm 12',
        identity: { primaryCode: 'PMK-123-2024', allCodes: ['PMK-123-2024'] },
        text: 'PPh yang dipotong harus disetor dan bukti potong diberikan kepada rekanan.'
      }
    ]
  }
);
assert.match(comprehensivePphReply, /Jawaban|ketentuan|Pemotongan|PPh/i);
assert.match(comprehensivePphReply, /memotong PPh Pasal 23/);
assert.match(comprehensivePphReply, /dasar/i);
const focusedSummary = geminiRag.composeComprehensiveDeterministicAnswer(
  'Apa ketentuan PPh Pasal 23 atas jasa instansi pemerintah?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PMK_123_2024.pdf',
        pageRange: 'Hlm 10',
        text: [
          'Instansi pemerintah wajib memotong PPh Pasal 23 atas pembayaran jasa tertentu yang diterima rekanan.',
          'Pemotongan PPh Pasal 23 dihitung dari jumlah bruto, tidak termasuk Pajak Pertambahan Nilai.',
          'PPh Pasal 22 berlaku atas impor barang dan penyerahan bahan bakar kepada badan usaha.',
          'Pelaporan PPh Pasal 21 dilakukan setiap masa pajak sesuai batas waktu.',
          'Ketentuan PPh Pasal 23 berlaku untuk jasa konsultansi yang dibayarkan instansi pemerintah.'
        ].join(' ')
      }
    ]
  },
  false
);
assert.match(focusedSummary, /PPh Pasal 23 atas pembayaran jasa/);
assert.match(focusedSummary, /PPh Pasal 23 dihitung dari jumlah bruto/);
assert.doesNotMatch(focusedSummary, /PPh Pasal 22|PPh Pasal 21/);
const fakturReply = geminiRag.composeDeterministicAnswer(
  'pak, nanya tentang faktur pajak',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: '080_2.2.2_Cara_membuat_faktur.pdf',
        pageRange: 'Hlm 1',
        identity: { primaryCode: 'PER-11-2025', allCodes: ['PER-11-2025'], isSummaryOrSlide: false },
        text: 'Q: Bagaimana cara membuat faktur pajak di Coretax DJP?\nA: Cara membuat faktur pajak adalah sebagai berikut:\n1. Login ke akun Coretax DJP.\n2. Masuk pada menu e-Faktur kemudian pilih Pajak Keluaran.\n3. Klik Buat Faktur dan lengkapi formulir.'
      }
    ]
  }
);
assert.match(fakturReply, /(Cara|Jawaban).*berdasarkan referensi/i);
assert.match(fakturReply, /Login ke akun Coretax DJP/);
assert.doesNotMatch(fakturReply, /\.pdf/i);
const nikNpwpReply = geminiRag.composeNikNpwpAnswer(
  'Bagaimana cara aktivasi NIK menjadi NPWP?',
  {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: '011_1.2.1_Pendaftaran_WP_OP.pdf',
        pageRange: 'Hlm 1-2',
        identity: { primaryCode: 'PMK-112-2022', allCodes: ['PMK-112-2022'], isSummaryOrSlide: false },
        text: 'Pendaftaran wajib pajak baru dapat dilakukan melalui Coretax DJP. Pilih Perorangan, pilih Pendaftaran dengan Aktivasi NIK, lengkapi isian, ambil swafoto, kirim pengajuan.'
      },
      {
        sourceType: 'PDF',
        filename: '194_FAQ_Terkait_NIK-NPWP.pdf',
        pageRange: 'Hlm 19-20',
        identity: { primaryCode: 'PMK-112-2022', allCodes: ['PMK-112-2022'], isSummaryOrSlide: true },
        text: 'Pemutakhiran Mandiri pada DJPOnline dapat dilakukan Wajib Pajak. Portal pemadanan NPWP dapat digunakan untuk pemadanan data NIK-NPWP.'
      }
    ]
  }
);
assert.match(nikNpwpReply, /Cara aktivasi NIK menjadi NPWP/);
assert.match(nikNpwpReply, /Pilih Pendaftaran dengan Aktivasi NIK/);
assert.match(nikNpwpReply, /DJP Online/);
assert.doesNotMatch(nikNpwpReply, /\.pdf/i);
assert.strictEqual(
  geminiRag.composeDeterministicAnswer('Apa itu XPT?', {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'referensi.pdf',
        text: 'PIC disebut dalam dokumen ini, tetapi tidak ada uraian pengertian XPT.'
      }
    ]
  }),
  '',
  'Pertanyaan definisi harus kosong jika sumber hanya menyebut istilah tanpa definisinya.'
);
assert.strictEqual(
  geminiRag.composeDeterministicAnswer('pertanyaan tidak terkait', {
    retrievalConfidence: { passedGate: false },
    topChunks: []
  }),
  '',
  'Jawaban deterministik harus berhenti jika gerbang referensi tidak lolos.'
);
assert.strictEqual(
  geminiRag.composeDeterministicAnswer('quantum meteorite xyzzy', {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PMK_81_tahun_2024.pdf',
        pageRange: 'Hlm 259',
        identity: { primaryCode: 'PMK-81-2024', allCodes: ['PMK-81-2024'] },
        text: 'Ketentuan pemotongan Pajak Penghasilan berlaku bagi wajib pajak.'
      }
    ]
  }),
  '',
  'Jawaban deterministik tidak boleh keluar jika istilah pertanyaan tidak memiliki konteks pada chunk.'
);
assert.strictEqual(
  geminiRag.evaluateDeterministicContext('quantum meteorite xyzzy', {
    retrievalConfidence: { passedGate: true },
    topChunks: [
      {
        sourceType: 'PDF',
        filename: 'PMK_81_tahun_2024.pdf',
        identity: { primaryCode: 'PMK-81-2024', allCodes: ['PMK-81-2024'] },
        text: 'Ketentuan pemotongan Pajak Penghasilan berlaku bagi wajib pajak.'
      }
    ]
  }).passed,
  false,
  'Gate konteks harus menolak pertanyaan yang tidak ada kaitannya dengan referensi.'
);
console.log('[OK] Fallback deterministik hanya merangkai kutipan bersumber dan lolos gerbang RAG.');

// 2. Uji deteksi studi kasus & lintas peraturan
assert.strictEqual(
  geminiRag.isCaseStudyQuery(
    'Misalnya PT Maju Jaya terlambat lapor SPT Tahunan Badan dan sudah terbit STP, apakah bisa ajukan pengurangan denda?'
  ),
  true,
  'Harusnya terdeteksi sebagai studi kasus'
);
assert.strictEqual(
  geminiRag.isCaseStudyQuery('Berapa denda telat lapor SPT Tahunan OP?'),
  false,
  'Pertanyaan faktual singkat tidak boleh dianggap studi kasus'
);
assert.strictEqual(
  geminiRag.isCrossRegulationQuery('Apa perbedaan PMK 71 Tahun 2026 dengan PMK 118 Tahun 2024?'),
  true,
  'Harusnya terdeteksi sebagai lintas peraturan'
);
console.log('[OK] isCaseStudyQuery & isCrossRegulationQuery akurat.');

// 3. Uji deteksi follow-up (pertanyaan pajak baru tidak boleh terkunci ke topik lama)
assert.strictEqual(geminiRag.isLikelyFollowUpQuestion('lalu syaratnya?'), true);
assert.strictEqual(geminiRag.isLikelyFollowUpQuestion('berapa tarif PPh final UMKM sekarang?'), false);
console.log('[OK] isLikelyFollowUpQuestion akurat.');

// 4. Uji audit sitasi & pasal (termasuk deteksi pasal fiktif dan salah pasangan dokumen)
const mockRetrieval = {
  isCaseStudy: false,
  needsMultiReg: false,
  topChunks: [
    {
      sourceType: 'PDF',
      filename: 'PMK_71_Tahun_2026.pdf',
      chunkIdx: 0,
      identity: { allCodes: ['PMK-71-2026'], year: 2026, isSummaryOrSlide: false },
      chunkRefs: ['UU-28-2007'],
      text: 'Pasal 14 (1) Wajib Pajak dapat mengajukan pengurangan sanksi denda sebesar 50% dalam jangka waktu 30 hari. Pasal 14 ayat (2) berlaku untuk STP pertama sesuai UU Nomor 28 Tahun 2007.'
    },
    {
      sourceType: 'PDF',
      filename: 'KEP_239_PJ_2026.pdf',
      chunkIdx: 0,
      identity: { allCodes: ['KEP-239-2026'], year: 2026, isSummaryOrSlide: false },
      chunkRefs: ['PMK-71-2026'],
      text: 'Pasal 5 (1) Permohonan disampaikan melalui portal Coretax DJP sesuai PMK 71 Tahun 2026.'
    }
  ],
  retrievalConfidence: {
    officialPdfChunksCount: 2,
    officialNonSlideCount: 2,
    distinctPdfFiles: ['PMK_71_Tahun_2026.pdf', 'KEP_239_PJ_2026.pdf'],
    distinctPdfCount: 2,
    bestRawScore: 5.5,
    bestVecSim: 0,
    queryCoverage: 0.72,
    passedGate: true
  }
};

// 4a. Jawaban valid
const goodAnswer =
  'Pengurangan sanksi denda STP dapat diajukan sebesar 50% dalam jangka waktu 30 hari untuk STP pertama melalui portal Coretax DJP.\n\n*Dasar Hukum:* Pasal 14 ayat (1) dan (2) PMK Nomor 71 Tahun 2026 serta Pasal 5 ayat (1) KEP-239/PJ/2026.';
const goodAudit = geminiRag.verifyAnswerGroundingAndCitations(
  goodAnswer,
  mockRetrieval,
  'Bagaimana pengurangan denda STP sesuai PMK 71 Tahun 2026?'
);
assert.strictEqual(goodAudit.unverifiedRegs.length, 0, 'Harusnya 0 reg unverified');
assert.strictEqual(goodAudit.unverifiedPasals.length, 0, 'Harusnya 0 pasal unverified');
assert.strictEqual(goodAudit.unverifiedAyats.length, 0, 'Harusnya 0 ayat unverified');
assert.strictEqual(goodAudit.pasalRegMismatches.length, 0, 'Harusnya 0 mismatch');
assert.strictEqual(goodAudit.numbersAudit.unverifiedRatesOrDurations.length, 0);

const goodScore = geminiRag.computeKnowledgeValidationScore(
  'Bagaimana pengurangan denda STP sesuai PMK 71 Tahun 2026?',
  goodAnswer,
  mockRetrieval,
  goodAudit,
  {
    available: true,
    isSupportedByContext: true,
    hasHallucination: false,
    sufficientForQuestion: true,
    multiRegSynthesized: true,
    accuracyScore: 95
  },
  { rag_kb_auto_approve_score: 85, rag_kb_review_score: 70, rag_kb_require_review: '0' }
);
assert.strictEqual(goodScore.status, 'auto_approved', 'Jawaban valid harusnya auto_approved: ' + JSON.stringify(goodScore));
console.log('[OK] Jawaban valid -> score:', goodScore.score, 'status:', goodScore.status);

const lowScoreSourceRetrieval = {
  ...mockRetrieval,
  retrievalConfidence: {
    ...mockRetrieval.retrievalConfidence,
    officialPdfChunksCount: 1,
    officialNonSlideCount: 1,
    distinctPdfCount: 1,
    distinctPdfFiles: ['SDSN_2023_7.1_0.pdf'],
    bestRawScore: 1,
    bestVecSim: 0,
    queryCoverage: 0.22,
    passedGate: true
  }
};
const lowScoreAnswer =
  'Pembukuan wajib diselenggarakan sesuai ketentuan perpajakan yang berlaku. Berdasarkan Pasal 28 UU Nomor 6 Tahun 1983 tentang Ketentuan Umum dan Tata Cara Perpajakan, wajib pajak badan harus menyelenggarakan pembukuan. Sumber: SDSN_2023_7.1_0.pdf.';
const lowScoreAudit = {
  ...goodAudit,
  verifiedRegs: ['UU-6-1983'],
  verifiedPasals: ['Pasal 28']
};
const lowScoreValidation = geminiRag.computeKnowledgeValidationScore(
  'pembukuan UU KUP',
  lowScoreAnswer,
  lowScoreSourceRetrieval,
  lowScoreAudit,
  {
    available: true,
    isSupportedByContext: true,
    hasHallucination: false,
    sufficientForQuestion: false,
    accuracyScore: 20
  },
  { rag_kb_auto_approve_score: 85, rag_kb_review_score: 70, rag_kb_require_review: '0' }
);
assert.ok(lowScoreValidation.score < 70, 'Kasus regresi harus tetap berada di bawah ambang skor review.');
assert.strictEqual(
  lowScoreValidation.status,
  'pending_review',
  'Jawaban bersumber dan bersitasi dengan skor rendah harus tetap dapat diperiksa admin.'
);
const noSourceValidation = geminiRag.computeKnowledgeValidationScore(
  'pembukuan UU KUP',
  lowScoreAnswer,
  {
    ...lowScoreSourceRetrieval,
    retrievalConfidence: {
      ...lowScoreSourceRetrieval.retrievalConfidence,
      officialPdfChunksCount: 0,
      officialNonSlideCount: 0,
      distinctPdfCount: 0,
      distinctPdfFiles: [],
      passedGate: false
    }
  },
  lowScoreAudit,
  { available: false },
  {}
);
assert.strictEqual(noSourceValidation.status, 'rejected');
console.log('[OK] Jawaban legal bersumber dengan skor rendah masuk review; tanpa PDF tetap ditolak.');

// 4b. Jawaban dengan pasal fiktif -> harus REJECTED
const badAnswer =
  'Berdasarkan Pasal 99 ayat (3) PMK Nomor 71 Tahun 2026, denda dihapuskan otomatis sebesar 100%.';
const badAudit = geminiRag.verifyAnswerGroundingAndCitations(badAnswer, mockRetrieval, 'Apakah denda dihapus otomatis?');
assert.ok(badAudit.unverifiedPasals.includes('Pasal 99'), 'Harusnya tangkap Pasal 99 fiktif');
const badScore = geminiRag.computeKnowledgeValidationScore(
  'Apakah denda dihapus otomatis menurut PMK 71 2026?',
  badAnswer,
  mockRetrieval,
  badAudit,
  { available: true, isSupportedByContext: false, hasHallucination: true, sufficientForQuestion: false, accuracyScore: 20 },
  { rag_kb_auto_approve_score: 85, rag_kb_review_score: 70, rag_kb_require_review: '0' }
);
assert.strictEqual(badScore.status, 'rejected', 'Jawaban halusinasi wajib rejected');
console.log('[OK] Jawaban halusinasi -> score:', badScore.score, 'status:', badScore.status, 'blocks:', badScore.hardBlocks);

// 4c. Salah pasangan Pasal-ke-Peraturan (Pasal 5 ada di KEP-239, tapi diklaim di PMK-71)
const mismatchAnswer =
  'Sesuai Pasal 5 PMK Nomor 71 Tahun 2026, permohonan diajukan lewat Coretax DJP untuk mengurangi sanksi denda.';
const mismatchAudit = geminiRag.verifyAnswerGroundingAndCitations(
  mismatchAnswer,
  mockRetrieval,
  'Lewat mana permohonan diajukan?'
);
assert.ok(
  mismatchAudit.pasalRegMismatches.length > 0,
  'Harusnya mendeteksi mismatch Pasal 5 dengan PMK-71-2026'
);
console.log('[OK] Deteksi mismatch Pasal-ke-Peraturan:', mismatchAudit.pasalRegMismatches);

// 4d. Studi kasus valid -> wajib pending_review (tidak langsung auto_approved)
const caseRetrieval = { ...mockRetrieval, isCaseStudy: true, needsMultiReg: true };
const caseScore = geminiRag.computeKnowledgeValidationScore(
  'Misalnya PT Maju Jaya mendapat STP pertama kali, apakah bisa mengajukan pengurangan denda lewat Coretax?',
  goodAnswer,
  caseRetrieval,
  goodAudit,
  {
    available: true,
    isSupportedByContext: true,
    hasHallucination: false,
    sufficientForQuestion: true,
    multiRegSynthesized: true,
    accuracyScore: 95
  },
  { rag_kb_auto_approve_score: 85, rag_kb_review_score: 70, rag_kb_require_review: '0' }
);
assert.strictEqual(
  caseScore.status,
  'pending_review',
  'Studi kasus valid wajib masuk pending_review dulu: ' + JSON.stringify(caseScore)
);
console.log('[OK] Studi kasus valid -> score:', caseScore.score, 'status:', caseScore.status);

// 4e. Fallback reply wajib menyebut KPP & 1500200
assert.ok(/kpp/i.test(geminiRag.STANDARD_FALLBACK_REPLY));
assert.ok(/1500200/.test(geminiRag.STANDARD_FALLBACK_REPLY));
console.log('[OK] STANDARD_FALLBACK_REPLY memuat arahan KPP & 1500200.');

// 4f. Uji kalkulasi input angka user (Rp500.000.000 dari pertanyaan tidak dihitung unverified)
const numAudit = geminiRag.extractNumbersForAudit(
  'Dengan omzet Rp500.000.000 dan tarif 50%, contoh hitungan Rp250.000.000.',
  'Tarif pengurangan sebesar 50% berlaku dalam 30 hari.',
  'Omzet saya Rp500.000.000, bagaimana hitungannya?'
);
assert.ok(numAudit.fromUserInput.includes('rp 500000000'), 'Input user harusnya masuk fromUserInput');
assert.ok(numAudit.verified.includes('50%'), 'Tarif 50% harusnya verified');
assert.strictEqual(numAudit.unverifiedRatesOrDurations.length, 0);
assert.ok(numAudit.unverifiedRp.includes('rp 250000000'), 'Hasil hitung masuk unverifiedRp untuk dicek Critic');
console.log('[OK] extractNumbersForAudit memisahkan input user, verbatim PDF, dan hasil hitung.');

console.log('\n=== SEMUA UJI LOGIKA DASAR LULUS ===');
}

if (require.main === module) {
  verifyRagLogic();
}

module.exports = { verifyRagLogic };
