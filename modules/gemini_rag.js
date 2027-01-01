'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const os = require('os');
const fastEmbedLocal = require('./fastembed_local');
const localSynthesisLlm = require('./local_synthesis_llm');
let deterministicSummarizer = null;
try {
  const { TextSummarizer } = require('fast-ai-text-summary');
  deterministicSummarizer = new TextSummarizer();
} catch (_) {
  deterministicSummarizer = null;
}

const LOG_DIR = path.join(__dirname, '..', 'logs');

function sanitizeLogText(input) {
  return String(input || '')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
    .replace(
      /(AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{10,}|gsk_[0-9A-Za-z_-]{10,}|xai-[0-9A-Za-z_-]{10,})/g,
      '[REDACTED]'
    )
    .slice(0, 600);
}

function logRagIssue(context, err, meta = null, level = 'ERROR') {
  const ts = getWibNowString();
  const code = err?.code ? ` [${err.code}]` : '';
  const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown error');
  const msg = sanitizeLogText(rawMsg);
  let metaText = '';
  if (meta && typeof meta === 'object') {
    try {
      metaText = ' | ' + sanitizeLogText(JSON.stringify(meta));
    } catch (_) {
      metaText = ' | [meta unserializable]';
    }
  }
  const line = `[${ts}] [GEMINI_RAG ${level}] [${context}]${code} ${msg}${metaText}`;

  if (level === 'WARN') {
    console.warn(line);
  } else {
    console.error(line);
  }

  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    const day = ts.slice(0, 10);
    const logFile = path.join(LOG_DIR, `gemini-rag-error-${day}.log`);
    fs.appendFile(logFile, line + '\n', (writeErr) => {
      if (writeErr) {
        console.error(
          `[${ts}] [GEMINI_RAG LOG_WRITE_WARN] Gagal menulis log error: ${writeErr.message}`
        );
      }
    });
  } catch (fsErr) {
    console.error(
      `[${ts}] [GEMINI_RAG LOG_WRITE_WARN] Gagal menyiapkan folder/file log: ${fsErr.message}`
    );
  }
}

let pdfParseModule = null;
let PDFParseClass = null;
let pdfParseLegacyFn = null;
try {
  pdfParseModule = require('pdf-parse');
  if (pdfParseModule && typeof pdfParseModule.PDFParse === 'function') {
    PDFParseClass = pdfParseModule.PDFParse;
  } else if (pdfParseModule?.default && typeof pdfParseModule.default.PDFParse === 'function') {
    PDFParseClass = pdfParseModule.default.PDFParse;
  } else if (typeof pdfParseModule === 'function') {
    pdfParseLegacyFn = pdfParseModule;
  } else if (typeof pdfParseModule?.default === 'function') {
    pdfParseLegacyFn = pdfParseModule.default;
  }
} catch (err) {
  pdfParseModule = null;
  logRagIssue('init.loadPdfParse', err, null, 'WARN');
}

const PDF_DIR = path.join(__dirname, '..', 'peraturan_pdf');
const TEXT_SOURCE_DIR = path.join(__dirname, '..', 'peraturan_text');
const CACHE_FILE = path.join(PDF_DIR, '.pdf_chunks_cache.json');
const CACHE_VERSION = 14;

// Anggaran karakter & output khusus Groq Free Tier (limit 8.000 TPM)
// Teks PDF hukum RI padat simbol/angka (~2.3-2.8 char/token), sehingga ±12.500 char + 1.500 max_tokens tetap di bawah 8.000 TPM
const GROQ_MAX_TOTAL_CHARS = 12500;
const GROQ_GEN_MAX_TOKENS = 1500;
const TRANSFORMERS_PROVIDER_TYPE = 'huggingface_transformers';
const TRANSFORMERS_DEFAULT_MODEL = 'onnx-community/Qwen2.5-0.5B-Instruct';
const FASTEMBED_PROVIDER_ID = 'fastembed_local';
const FASTEMBED_DEFAULT_MODEL = fastEmbedLocal.MODEL_ID;
const TRANSFORMERS_MAX_INPUT_CHARS = 8000;
const TRANSFORMERS_MAX_OUTPUT_TOKENS = 512;
const TRANSFORMERS_MIN_TEXT_LOAD_MEMORY = 3 * 1024 ** 3;
const TRANSFORMERS_MIN_TEXT_INFERENCE_MEMORY = 1536 * 1024 ** 2;
const TRANSFORMERS_MIN_EMBEDDING_LOAD_MEMORY = 512 * 1024 ** 2;
const TRANSFORMERS_MIN_EMBEDDING_INFERENCE_MEMORY = 384 * 1024 ** 2;
let transformersModulePromise = null;
const transformersPipelines = new Map();
let transformersInferenceQueue = Promise.resolve();
let transformersProgress = {
  active: false,
  stage: 'idle',
  message: 'Belum ada pemeriksaan Hugging Face.',
  progress: 0,
  modelId: '',
  updatedAt: null
};

function setTransformersProgress(patch) {
  transformersProgress = {
    ...transformersProgress,
    ...(patch && typeof patch === 'object' ? patch : {}),
    updatedAt: new Date().toISOString()
  };
  return transformersProgress;
}

function queueTransformersInference(operation) {
  const current = transformersInferenceQueue.then(operation, operation);
  transformersInferenceQueue = current.then(
    () => undefined,
    () => undefined
  );
  return current;
}

function assertTransformersMemory(requiredBytes, freeBytes = os.freemem()) {
  if (Number(freeBytes) >= requiredBytes) return;

  const error = new Error(
    `Memori bebas tidak cukup untuk Hugging Face lokal: tersedia ${(Number(freeBytes) / 1024 ** 3).toFixed(1)} GB, perlu sekitar ${(requiredBytes / 1024 ** 3).toFixed(1)} GB.`
  );
  error.code = 'ERR_TRANSFORMERS_INSUFFICIENT_MEMORY';
  throw error;
}

if (!fs.existsSync(PDF_DIR)) {
  fs.mkdirSync(PDF_DIR, { recursive: true });
}
if (!fs.existsSync(TEXT_SOURCE_DIR)) {
  fs.mkdirSync(TEXT_SOURCE_DIR, { recursive: true });
}

const STANDARD_FALLBACK_REPLY =
  'Mohon maaf Bapak/Ibu, *jawaban untuk pertanyaan tersebut tidak ditemukan dalam referensi peraturan yang tersedia*.\n\n' +
  'Agar Bapak/Ibu memperoleh kepastian hukum yang tepat, silakan menanyakan hal tersebut langsung ke *KPP terdaftar* (melalui Account Representative / Helpdesk) atau menghubungi *Kring Pajak 1500200*.\n\n' +
  'Terima kasih atas pengertiannya.';
const AI_TEMPORARY_UNAVAILABLE_REPLY =
  'Mohon maaf, layanan AI sedang sibuk atau mengalami gangguan sementara karena permintaan sedang tinggi. Silakan coba kembali beberapa saat lagi. Jika kendala berlanjut, hubungi Petugas Layanan Informasi.';

const PARTIAL_CASE_NOTICE =
  '\n\n_Catatan: Dokumen peraturan aktif yang tersedia belum mencakup seluruh aspek skenario kasus di atas. Untuk kepastian penafsiran resmi atas kasus spesifik tersebut, silakan konsultasikan langsung ke *KPP terdaftar* (AR/Helpdesk) atau hubungi *Kring Pajak 1500200*._';

const AI_ANSWER_DISCLAIMER =
  'Jawaban disusun menggunakan AI berdasarkan referensi peraturan yang tersedia. Jika terdapat perbedaan atau pertentangan, ketentuan dalam regulasi yang berlaku tetap menjadi acuan.';
const DETERMINISTIC_ANSWER_DISCLAIMER =
  'Jawaban disusun dari kutipan referensi peraturan yang tersedia tanpa bantuan AI. Jika terdapat perbedaan atau pertentangan, ketentuan dalam regulasi yang berlaku tetap menjadi acuan.';
const LOCAL_AI_ANSWER_NOTICE =
  '🤖 *PENYUSUN JAWABAN: AI Lokal Qwen 2.5-0.5B (node-llama-cpp)*';
const LOCAL_AI_ANSWER_DISCLAIMER =
  'Jawaban disusun oleh AI lokal Qwen 2.5-0.5B (node-llama-cpp) berdasarkan referensi yang tersedia. Jika terdapat perbedaan atau pertentangan, ketentuan dalam regulasi yang berlaku tetap menjadi acuan.';

const AI_PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    type: 'gemini',
    baseUrl: '',
    defaultModel: 'gemini-2.5-flash',
    docsUrl: 'https://aistudio.google.com/apikey',
    models: [
      { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash (Cepat & Akurat)' },
      { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro (Analisis Mendalam)' },
      { id: 'gemini-2.0-flash', name: 'gemini-2.0-flash' }
    ]
  },
  groq: {
    id: 'groq',
    name: 'Groq Cloud (GPT-OSS / Qwen)',
    type: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b',
    docsUrl: 'https://console.groq.com/keys',
    models: [
      { id: 'openai/gpt-oss-120b', name: 'openai/gpt-oss-120b (Rekomendasi Utama)' },
      { id: 'openai/gpt-oss-20b', name: 'openai/gpt-oss-20b (Cepat & Hemat)' },
      { id: 'qwen/qwen3.8-27b', name: 'qwen/qwen3.8-27b' }
    ]
  },
  openai: {
    id: 'openai',
    name: 'OpenAI (GPT)',
    type: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    docsUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'gpt-4o-mini', name: 'gpt-4o-mini' },
      { id: 'gpt-4o', name: 'gpt-4o' },
      { id: 'gpt-4.1-mini', name: 'gpt-4.1-mini' }
    ]
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek AI',
    type: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    docsUrl: 'https://platform.deepseek.com/api_keys',
    models: [
      { id: 'deepseek-chat', name: 'deepseek-chat (V3)' },
      { id: 'deepseek-reasoner', name: 'deepseek-reasoner (R1)' }
    ]
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter (Multi-Model)',
    type: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    docsUrl: 'https://openrouter.ai/keys',
    models: [
      { id: 'google/gemini-2.5-flash', name: 'google/gemini-2.5-flash' },
      { id: 'meta-llama/llama-3.3-70b-instruct', name: 'meta-llama/llama-3.3-70b-instruct' },
      { id: 'deepseek/deepseek-chat', name: 'deepseek/deepseek-chat' }
    ]
  },
  huggingface_transformers: {
    id: 'huggingface_transformers',
    name: 'Hugging Face Transformers (Lokal)',
    type: TRANSFORMERS_PROVIDER_TYPE,
    baseUrl: '',
    defaultModel: TRANSFORMERS_DEFAULT_MODEL,
    docsUrl: '',
    models: [
      {
        id: TRANSFORMERS_DEFAULT_MODEL,
        name: `${TRANSFORMERS_DEFAULT_MODEL} (lokal, ONNX)`
      }
    ]
  }
};

const DEFAULT_SYSTEM_PROMPT = [
  'Anda adalah Asisten Virtual Layanan Informasi Perpajakan Direktorat Jenderal Pajak (DJP) yang ramah, profesional, analitis, dan sangat akurat di WhatsApp.',
  'Tugas utama Anda adalah menjawab pertanyaan Wajib Pajak secara komprehensif dan dapat dipertanggungjawabkan berdasarkan seluruh dokumen peraturan perpajakan (PDF) dan basis pengetahuan resmi dari materi yang sedang AKTIF dalam konteks.',
  'ATURAN PENTING:',
  '1. Pahami KALIMAT UTUH dan maksud pertanyaan Wajib Pajak secara menyeluruh, bukan sekadar satu kata kunci.',
  '2. Untuk pertanyaan bertipe STUDI KASUS atau yang membutuhkan penafsiran lebih lanjut, WAJIB telaah seluruh peraturan pendukung yang tersedia dalam konteks (aturan induk UU/PP, ketentuan teknis PMK, aturan pelaksana PER/KEP, pengecualian, perubahan, pencabutan, dan ketentuan peralihan), bukan hanya satu peraturan saja.',
  '3. Gunakan bahasa Indonesia yang sopan, lugas, dan rapi untuk WhatsApp (gunakan *tebal* untuk poin penting, daftar bernomor/strip seperlunya).',
  '4. Sebutkan dasar hukum (jenis & nomor peraturan, tahun, pasal/ayat, serta file & halaman) secara jujur dan persis sesuai isi konteks.',
  '5. DILARANG mengarang nomor pasal, ayat, angka tarif, batas waktu, tanggal berlaku, atau menyatakan suatu aturan dicabut jika tidak tertulis di dalam konteks. Jika hasil analisis menunjukkan jawaban yang sesuai tidak ditemukan pada dokumen aktif, nyatakan dengan jujur dan arahkan Wajib Pajak untuk menanyakan ke KPP terdaftar atau Kring Pajak 1500200.',
  '6. Untuk pertanyaan sederhana yang sudah terjawab tuntas oleh pasal dalam konteks, JANGAN menambahkan kalimat disclaimer KPP/1500200 yang tidak perlu.',
  '7. Hindari pembuka kaku seperti "Berdasarkan konteks yang diberikan...". Langsung jawab inti pertanyaan Wajib Pajak.'
].join('\n');

const STOPWORDS_ID = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'pada', 'dengan', 'atau', 'ini', 'itu',
  'apa', 'apakah', 'bagaimana', 'gimana', 'berapa', 'kapan', 'siapa', 'mana', 'dimana',
  'kenapa', 'mengapa', 'jika', 'bila', 'kalau', 'atas', 'dalam', 'oleh', 'sebagai',
  'adalah', 'dapat', 'tidak', 'gak', 'nggak', 'bisa', 'ada', 'ya', 'iya', 'pak', 'bu',
  'bapak', 'ibu', 'kak', 'min', 'admin', 'bot', 'halo', 'hai', 'selamat', 'pagi',
  'siang', 'sore', 'malam', 'mohon', 'tolong', 'info', 'informasi', 'tanya', 'bertanya',
  'tentang', 'mengenai', 'terkait', 'soal', 'saya', 'aku', 'kami', 'kita', 'anda',
  'nya', 'tersebut', 'lain', 'serta', 'maupun', 'secara', 'sudah', 'udah', 'belum',
  'akan', 'harus', 'boleh', 'mau', 'ingin', 'dong', 'sih', 'nih', 'deh',
  'lah', 'kah', 'pun', 'juga', 'aja', 'saja'
]);

const TAX_SYNONYMS_RAG = {
  telat: 'terlambat', terlambat: 'terlambat', keterlambatan: 'terlambat',
  denda: 'sanksi', bunga: 'sanksi', kenaikan: 'sanksi', sanksi: 'sanksi',
  diskon: 'kurang', pengurangan: 'kurang', dikurangi: 'kurang',
  penghapusan: 'hapus', dihapuskan: 'hapus', hapus: 'hapus',
  pembatalan: 'batal', dibatalkan: 'batal',
  pembetulan: 'betul', dibetulkan: 'betul',
  mengajukan: 'aju', pengajuan: 'aju', diajukan: 'aju', ajukan: 'aju', aju: 'aju',
  permohonan: 'permohonan', dimohonkan: 'permohonan', memohon: 'permohonan',
  menghitung: 'hitung', perhitungan: 'hitung', penghitungan: 'hitung', hitungkan: 'hitung', simulasi: 'hitung',
  lapor: 'lapor', pelaporan: 'lapor', melaporkan: 'lapor',
  bayar: 'bayar', pembayaran: 'bayar', setor: 'bayar', penyetoran: 'bayar',
  lunas: 'lunas', pelunasan: 'lunas', dilunasi: 'lunas',
  menyampaikan: 'sampai', penyampaian: 'sampai', disampaikan: 'sampai', sampaikan: 'sampai', sampai: 'sampai',
  penagihan: 'tagih', tagihan: 'tagih', menagih: 'tagih', ditagih: 'tagih', tagih: 'tagih',
  penyitaan: 'sita', menyita: 'sita', disita: 'sita', sitaan: 'sita', sita: 'sita',
  penerbitan: 'terbit', diterbitkan: 'terbit', menerbitkan: 'terbit', terbit: 'terbit',
  pemotongan: 'potong', potongan: 'potong', memotong: 'potong', dipotong: 'potong', potong: 'potong',
  tindakan: 'tindak', menindak: 'tindak', ditindak: 'tindak', tindak: 'tindak',
  pembukuan: 'buku', pencatatan: 'catat',
  efaktur: 'faktur', faktur: 'faktur',
  coretax: 'coretax', portal: 'coretax',
  syarat: 'syarat', persyaratan: 'syarat', ketentuan: 'syarat', kelengkapan: 'syarat',
  batas: 'batas', tenggat: 'batas',
  keberatan: 'keberatan', banding: 'banding',
  pemeriksaan: 'periksa', diperiksa: 'periksa',
  kuasa: 'kuasa', wakil: 'kuasa', perwakilan: 'kuasa', diwakili: 'kuasa', konsultan: 'kuasa',
  mencabut: 'cabut', dicabut: 'cabut',
  mengubah: 'ubah', diubah: 'ubah', update: 'ubah',
  terbaru: 'baru', berlaku: 'berlaku', peralihan: 'peralihan',
  stp: 'stp', skp: 'skp', skpkb: 'skpkb', skpkbt: 'skpkbt',
  spt: 'spt', pph: 'pph', ppn: 'ppn', pkp: 'pkp',
  npwp: 'npwp', nik: 'nik', ptkp: 'ptkp', omzet: 'omzet', bruto: 'bruto',
  milyar: 'miliar', miliar: 'miliar',
  kredit: 'kredit', restitu: 'restitusi', restitusi: 'restitusi', pengembalian: 'restitusi'
};

const GLOBAL_MINIMUM_TAX_QUERY_RE =
  /\b(?:global\s+minimum\s+tax|pajak\s+minimum\s+global|gmt)\b/i;
const GLOBAL_MINIMUM_TAX_SEARCH_TERMS =
  'pajak tambahan GloBE Income Inclusion Rules IIR Undertaxed Payment Rules UTPR Domestic Minimum Top-Up Tax DMTT';
const GLOBAL_MINIMUM_TAX_ANCHORS = new Set([
  'globe',
  'iir',
  'utpr',
  'dmtt',
  'minimum',
  'undertaxed',
  'inclusion',
  'top',
  'up'
]);
const GENERIC_TAX_QUERY_TERMS = new Set(['pajak', 'tax', 'wajib']);

function addKnownQueryAliasTokens(userQuery, tokenSet) {
  if (!GLOBAL_MINIMUM_TAX_QUERY_RE.test(String(userQuery || ''))) return;
  for (const token of normalizeTokens(GLOBAL_MINIMUM_TAX_SEARCH_TERMS, true)) {
    tokenSet.add(token);
  }
}

const ID_NUM_TO_WORDS = {
  '1': ['satu'],
  '2': ['dua'],
  '3': ['tiga'],
  '4': ['empat'],
  '5': ['lima'],
  '6': ['enam'],
  '7': ['tujuh'],
  '8': ['delapan'],
  '9': ['sembilan'],
  '10': ['sepuluh'],
  '11': ['sebelas'],
  '12': ['dua belas'],
  '13': ['tiga belas'],
  '14': ['empat belas'],
  '15': ['lima belas'],
  '20': ['dua puluh'],
  '24': ['dua puluh empat'],
  '30': ['tiga puluh'],
  '60': ['enam puluh'],
  '90': ['sembilan puluh']
};

const DOC_HIERARCHY = { UU: 5, PERPU: 5, PP: 4, PMK: 3, KMK: 3, PER: 2, KEP: 2, SE: 1 };

let settingsCache = null;
let settingsCacheAt = 0;
let providersSyncCache = buildDefaultProvidersList({});
const SETTINGS_TTL_MS = 15000;

const providerCooldowns = new Map();
const providerInFlight = new Map();
const usageTableReadyByDb = new WeakMap();
let providerRotationCursor = 0;
let multiTopicPdfIndex = new Map();
let regulationGraph = { docs: {}, revCitedBy: {} };
let bm25Stats = { avgDocLen: 120, idfMap: new Map() };

function invalidateSettingsCache() {
  settingsCache = null;
  settingsCacheAt = 0;
}

function parseBooleanFlag(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return false;
  return !['0', 'false', 'off', 'no'].includes(normalized);
}

function isLocalEndpoint(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function normalizeProviderType(rawType) {
  const type = String(rawType || '').toLowerCase();
  return type === 'gemini' || type === TRANSFORMERS_PROVIDER_TYPE
    ? type
    : 'openai_compatible';
}

async function getTransformersPipeline(task, model) {
  const modelId = String(model || '').trim();
  if (!modelId) throw new Error('Nama model Hugging Face belum diisi.');

  const key = `${task}:${modelId}`;
  if (!transformersPipelines.has(key)) {
    const requiredMemory =
      task === 'text-generation'
        ? TRANSFORMERS_MIN_TEXT_LOAD_MEMORY
        : TRANSFORMERS_MIN_EMBEDDING_LOAD_MEMORY;
    const pipelinePromise = queueTransformersInference(async () => {
      assertTransformersMemory(requiredMemory);
      if (!transformersModulePromise) {
        transformersModulePromise = import('@huggingface/transformers').catch((err) => {
          transformersModulePromise = null;
          throw err;
        });
      }
      const transformers = await transformersModulePromise;
      if (typeof transformers.pipeline !== 'function') {
        throw new Error('Paket @huggingface/transformers tidak menyediakan pipeline().');
      }
      return transformers.pipeline(task, modelId, {
        dtype: task === 'feature-extraction' ? 'q8' : 'q4'
      });
    });
    transformersPipelines.set(key, pipelinePromise);
  }

  try {
    return await transformersPipelines.get(key);
  } catch (err) {
    transformersPipelines.delete(key);
    throw err;
  }
}

async function createTransformersEmbedding(text, model) {
  const extractor = await getTransformersPipeline('feature-extraction', model);
  const output = await queueTransformersInference(() => {
    assertTransformersMemory(TRANSFORMERS_MIN_EMBEDDING_INFERENCE_MEMORY);
    return extractor(String(text || '').slice(0, 6000), {
      pooling: 'mean',
      normalize: true
    });
  });
  try {
    const values = typeof output?.tolist === 'function' ? output.tolist() : output;
    const vector = Array.isArray(values?.[0]) ? values[0] : values;
    return Array.isArray(vector) && vector.every(Number.isFinite) ? vector : null;
  } finally {
    if (typeof output?.dispose === 'function') output.dispose();
  }
}

function getTransformersStatus() {
  const pipelines = [];
  for (const key of transformersPipelines.keys()) {
    pipelines.push(key);
  }
  return {
    type: TRANSFORMERS_PROVIDER_TYPE,
    packageLoaded: Boolean(transformersModulePromise),
    pipelineKeys: pipelines,
    pipelineLoadedCount: pipelines.length,
    freeMemoryBytes: os.freemem(),
    minimumEmbeddingMemoryBytes: TRANSFORMERS_MIN_EMBEDDING_LOAD_MEMORY,
    progress: { ...transformersProgress }
  };
}

async function testTransformersEmbedding(model, onProgress = null) {
  const modelId =
    String(model || '').trim() ||
    'Xenova/all-MiniLM-L6-v2';
  const startedAt = Date.now();
  const update = (patch) => {
    const status = setTransformersProgress(patch);
    if (typeof onProgress === 'function') onProgress(status);
  };
  update({
    active: true,
    stage: 'package',
    message: 'Memuat paket Hugging Face Transformers...',
    progress: 10,
    modelId
  });
  let first;
  let second;
  try {
    update({
      stage: 'download',
      message: 'Menyiapkan/mengunduh model embedding dari cache atau Hugging Face...',
      progress: 35
    });
    first = await createTransformersEmbedding(
      'Tes Bahasa Indonesia: sertifikat elektronik',
      modelId
    );
    update({
      stage: 'inference',
      message: 'Membuat vektor pertama dan menguji inferensi ONNX...',
      progress: 75
    });
    second = await createTransformersEmbedding(
      'Pengujian lokal pencarian semantik perpajakan',
      modelId
    );
  } catch (err) {
    const raw = String(err?.message || err);
    let userMessage = raw;
    if (/API version|only API versions|opset/i.test(raw)) {
      userMessage =
        'Model ONNX membutuhkan versi ONNX Runtime yang lebih baru atau model opset lebih rendah. Runtime saat ini tidak mendukung format model ini.';
    }
    update({
      active: false,
      stage: 'error',
      message: userMessage,
      progress: 100
    });
    const error = new Error(userMessage);
    error.code = 'ERR_TRANSFORMERS_INFERENCE';
    error.originalMessage = raw;
    throw error;
  }
  let cosineSimilarity = 0;
  if (Array.isArray(first) && Array.isArray(second) && first.length === second.length) {
    let dot = 0;
    let firstNorm = 0;
    let secondNorm = 0;
    for (let i = 0; i < first.length; i++) {
      dot += first[i] * second[i];
      firstNorm += first[i] * first[i];
      secondNorm += second[i] * second[i];
    }
    cosineSimilarity =
      firstNorm && secondNorm ? dot / (Math.sqrt(firstNorm) * Math.sqrt(secondNorm)) : 0;
  }
  return {
    ok: Array.isArray(first) && first.length > 0,
    modelId,
    modelLoaded: Boolean(transformersPipelines.has(`feature-extraction:${modelId}`)),
    dimensions: Array.isArray(first) ? first.length : 0,
    inferenceMs: Date.now() - startedAt,
    cosineSimilarity: Number(cosineSimilarity.toFixed(4)),
    progress: setTransformersProgress({
      active: false,
      stage: 'complete',
      message: 'Uji Hugging Face selesai: vektor berhasil dibuat.',
      progress: 100,
      modelId
    })
  };
}

function getPriorityValue(provider) {
  const raw = provider?.priority;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 999;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 999;
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripThinkingTags(raw) {
  return String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function extractBalancedJsonObject(rawText) {
  const cleaned = stripThinkingTags(rawText)
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();

  const start = cleaned.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return cleaned.slice(start, i + 1);
      }
    }
  }
  return null;
}

function stemIdRag(word) {
  let w = String(word || '').toLowerCase().trim();
  if (w.length <= 3) return w;
  if (TAX_SYNONYMS_RAG[w]) return TAX_SYNONYMS_RAG[w];
  if (w.length > 5) {
    w = w.replace(/(lah|kah|tah|pun)$/, '');
  }
  if (w.length > 5) {
    w = w.replace(/(ku|mu|nya)$/, '');
  }
  if (TAX_SYNONYMS_RAG[w]) return TAX_SYNONYMS_RAG[w];
  if (w.length > 5) {
    w = w.replace(/^(meng|meny|men|mem|me|peng|peny|pen|pem|pe|ber|ter|per|di|ke|se)/, '');
  }
  if (w.length > 4) {
    w = w.replace(/(kan|an|i)$/, '');
  }
  return TAX_SYNONYMS_RAG[w] || w;
}

function normalizeTokens(text, removeStopwords = true) {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/[_/\-]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  const out = [];
  for (const w of raw) {
    if (removeStopwords && STOPWORDS_ID.has(w)) continue;
    const stemmed = stemIdRag(w);
    if (stemmed && stemmed.length >= 2 && (!removeStopwords || !STOPWORDS_ID.has(stemmed))) {
      out.push(stemmed);
    }
  }
  return out.length > 0 ? out : raw;
}

function buildNgrams(tokens, n = 2) {
  const set = new Set();
  for (let i = 0; i <= tokens.length - n; i++) {
    set.add(tokens.slice(i, i + n).join(' '));
  }
  return set;
}

function normalizePhraseText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[_/\-]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMeaningfulPhrases(text, maxPhrases = 24) {
  const normalized = normalizePhraseText(text);
  if (!normalized) return [];

  const words = normalized.split(' ').filter((word) => word.length >= 2);
  const contentWords = words.filter((word) => !STOPWORDS_ID.has(word));
  const phrases = new Set();

  for (let n = 2; n <= 5; n++) {
    for (let i = 0; i <= contentWords.length - n; i++) {
      const phraseWords = contentWords.slice(i, i + n);
      const phrase = phraseWords.join(' ');
      if (
        phrase.length >= 8 &&
        !phraseWords.every((word) => STOPWORDS_ID.has(word)) &&
        !/^(?:apakah|bagaimana|kenapa|berapa|jelaskan|terkait|tentang|suatu|dalam|atas|oleh)\s/.test(
          phrase
        )
      ) {
        phrases.add(phrase);
      }
    }
  }

  for (const phrase of [
    'sertifikat elektronik',
    'surat setoran pajak',
    'penghapusan sanksi',
    'pengurangan sanksi',
    'pembatalan surat ketetapan pajak',
    'keberatan atas surat ketetapan pajak',
    'pengujian peraturan perundang undangan'
  ]) {
    if (normalized.includes(phrase)) phrases.add(phrase);
  }

  return Array.from(phrases).slice(0, maxPhrases);
}

function mapRegType(rawType) {
  const t = String(rawType || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (t.includes('undang')) return 'UU';
  if (t.includes('perpu') || t.includes('perppu')) return 'PERPU';
  if (t.includes('peraturan pemerintah') || t === 'pp') return 'PP';
  if (t.includes('peraturan menteri') || t === 'pmk') return 'PMK';
  if (t.includes('keputusan menteri') || t === 'kmk') return 'KMK';
  if (t.includes('peraturan direktur') || t.includes('peraturan dirjen') || t === 'per') {
    return 'PER';
  }
  if (t.includes('keputusan direktur') || t.includes('keputusan dirjen') || t === 'kep') {
    return 'KEP';
  }
  if (t.includes('surat edaran') || t === 'se') return 'SE';
  return '';
}

function extractCanonicalRegCodes(rawText) {
  const text = String(rawText || '').replace(/[_]+/g, ' ');
  const found = new Set();

  // 1. Pola lengkap: "Peraturan Menteri Keuangan Nomor 81 Tahun 2024", "Perdirjen Pajak Nomor PER-11/PJ/2025"
  const fullRe =
    /\b(undang[\s-]undang|perppu|perpu|peraturan\s+pemerintah|peraturan\s+menteri\s+keuangan|keputusan\s+menteri\s+keuangan|peraturan\s+(?:direktur\s+jenderal|dirjen)\s+pajak|keputusan\s+(?:direktur\s+jenderal|dirjen)\s+pajak|surat\s+edaran(?:\s+(?:direktur\s+jenderal|dirjen)\s+pajak)?|uu|pp|pmk|kmk|per|kep|se)\s*(?:nomor|no\.?)\s*(?:(?:uu|pp|pmk|kmk|per|kep|se)[\s-]*)?(\d{1,4})(?:\s*\/\s*[a-z0-9.]{1,12}){0,3}\s*(?:tahun|thn\.?|\/)\s*((?:19|20)\d{2})\b/gi;
  let m;
  while ((m = fullRe.exec(text)) !== null) {
    const type = mapRegType(m[1]);
    if (type) found.add(`${type}-${parseInt(m[2], 10)}-${m[3]}`);
  }

  // 2. Pola ringkas: "KEP-239/PJ/2026", "PMK-168-2023", "PMK 141 tahun 2015", "PMK 71/PMK.03/2026"
  const shortRe =
    /\b(uu|perppu|perpu|pp|pmk|kmk|per|kep|se)[\s\-/]{0,3}(\d{1,4})(?:[\s\-/]{1,3}(?:pj(?:\.\d{1,3})?|pmk\.\d{1,3}|kmk\.\d{1,3}|tahun|thn\.?))?[\s\-/]{1,3}((?:19|20)\d{2})\b/gi;
  while ((m = shortRe.exec(text)) !== null) {
    const type = mapRegType(m[1]);
    if (type) found.add(`${type}-${parseInt(m[2], 10)}-${m[3]}`);
  }

  // Filename convention: "59_PMK.03_2022Per.pdf".
  const filenameRe =
    /\b(\d{1,4})\s+(pmk|kmk)\.?\d{0,3}\s+((?:19|20)\d{2})(?:per)?\b/gi;
  while ((m = filenameRe.exec(text)) !== null) {
    found.add(`${m[2].toUpperCase()}-${parseInt(m[1], 10)}-${m[3]}`);
  }

  // 3. Pola slash Indonesia: "22/PMK.03/2008", "141/PMK.03/2015", "KEP-239/PJ/2026"
  const slashRe =
    /\b(kep|per|se)?[\s-]{0,2}(\d{1,4})\s*[\/j]\s*(pmk|kmk|pj)(?:\.\d{1,3})?\s*[\/j]\s*((?:19|20)\d{2})\b/gi;
  while ((m = slashRe.exec(text)) !== null) {
    const suffix = m[3].toLowerCase();
    let type = '';
    if (suffix === 'pmk') type = 'PMK';
    else if (suffix === 'kmk') type = 'KMK';
    else if (suffix === 'pj' && m[1]) type = mapRegType(m[1]);
    if (type) found.add(`${type}-${parseInt(m[2], 10)}-${m[4]}`);
  }

  return Array.from(found);
}

function parseDocIdentity(filename, firstChunkText = '') {
  const fromName = extractCanonicalRegCodes(filename);
  const fromHead =
    fromName.length > 0 ? [] : extractCanonicalRegCodes(String(firstChunkText || '').slice(0, 3500));
  const allCodes = Array.from(new Set([...fromName, ...fromHead]));

  const parsed = allCodes.map((code) => {
    const [type, num, year] = code.split('-');
    return {
      code,
      type,
      number: Number(num) || 0,
      year: Number(year) || 0,
      rank: DOC_HIERARCHY[type] || 1
    };
  });
  parsed.sort((a, b) => b.year - a.year || b.rank - a.rank);
  const primary = parsed[0] || { code: '', type: '', number: 0, year: 0, rank: 1 };

  const isSummaryOrSlide =
    fromName.length > 1 ||
    /(slide|sosialisasi|materi|ringkasan|contoh[\s_]*kasus|paparan|deck)/i.test(filename);

  return {
    primaryCode: primary.code,
    allCodes,
    docType: primary.type,
    year: primary.year,
    hierarchyRank: primary.rank,
    isSummaryOrSlide
  };
}

function extractLegalRelationsFromText(text, ownCodes = []) {
  const ownSet = new Set(ownCodes);
  const protectedText = String(text || '')
    .replace(/\r/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\b(no|nomor|thn|tgl|hlm|lamp|jo|s\.d|a\.n|u\.b|d\.a|dkk|dsb|dst)\.\s+/gi, '$1\u0000 ');
  const sentences = protectedText
    .split(/(?<=[.;])\s+/)
    .map((s) => s.replace(/\u0000/g, '.').trim())
    .filter(Boolean);

  const refs = new Set();
  const revokes = new Set();
  const amends = new Set();
  const implementsSet = new Set();
  const partialRevokes = {};
  const amendedPasals = {};
  const allDetectedAmendmentPasals = new Set();

  const addTargetPasals = (targetMap, code, pasals) => {
    if (!targetMap[code]) targetMap[code] = new Set();
    for (const pasal of pasals) targetMap[code].add(pasal);
  };

  const extractAmendmentPasals = (sentence) => {
    const pasals = new Set();
    const patterns = [
      /(?:perubahan\s+(?:atas|terhadap)|mengubah(?:\s+ketentuan)?)\s+(?:ketentuan\s+)?pasal\s+(\d{1,4}[a-z]?)/gi,
      /(?:ketentuan\s+)?pasal\s+(\d{1,4}[a-z]?)(?:(?![.;\n]).){0,120}?(?:diubah|diganti|dihapus|ditambahkan|disisipkan)/gi,
      /(?:diubah|diganti|dihapus|ditambahkan|disisipkan)(?:(?![.;\n]).){0,120}?\bpasal\s+(\d{1,4}[a-z]?)/gi
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(sentence))) {
        pasals.add(`pasal ${match[1].toLowerCase()}`);
      }
    }
    return Array.from(pasals);
  };

  for (const s of sentences) {
    const isHistoricalAmendment =
      /\b(?:sebagaimana\s+telah|telah\s+(?:beberapa\s+kali\s+)?diubah|diubah\s+terakhir\s+dengan|terakhir\s+dengan)\b/i.test(
        s
      );
    const isActiveAmend =
      !isHistoricalAmendment &&
      /\b(?:mengubah|diubah|mengganti|menggantikan|perubahan\s+(?:atas|terhadap|ke|pertama|kedua|ketiga|keempat|kelima))\b/i.test(
        s
      );
    if (isActiveAmend) {
      extractAmendmentPasals(s).forEach((pasal) => allDetectedAmendmentPasals.add(pasal));
    }

    const codes = extractCanonicalRegCodes(s).filter((c) => !ownSet.has(c));
    if (codes.length === 0) continue;

    for (const c of codes) refs.add(c);

    const isActiveRevoke =
      /(mencabut|dicabut|dinyatakan\s+tidak\s+berlaku|tidak\s+berlaku\s+lagi)/i.test(s) &&
      !/(?:telah\s+)?dicabut\s+(?:dengan|oleh)/i.test(s);
    if (isActiveRevoke) {
      const revokePasals = extractArticleNumbers(s);
      const isPartialRevoke =
        revokePasals.length > 0 || /(?:sebagian|ketentuan\s+pasal)/i.test(s);
      for (const c of codes) {
        if (isPartialRevoke) addTargetPasals(partialRevokes, c, revokePasals);
        else revokes.add(c);
      }
    }

    if (isActiveAmend) {
      const targetPasals = extractAmendmentPasals(s);
      for (const c of codes) {
        amends.add(c);
        addTargetPasals(amendedPasals, c, targetPasals);
      }
    }

    if (
      /(melaksanakan\s+ketentuan|sebagai\s+pelaksanaan|aturan\s+pelaksana|tindak\s+lanjut\s+dari|merupakan\s+pelaksanaan|ketentuan\s+pelaksanaan)/i.test(
        s
      )
    ) {
      for (const c of codes) implementsSet.add(c);
    }
  }

  const repealHeadingRegex =
    /(?:^|\n)\s*pasa[l1]\s*\d{1,4}\s*[\r\n]+[\s\S]{0,140}?pada saat peraturan menteri ini mulai berlaku\s*:/gi;
  let repealHeading;
  let lastRepealHeading = null;
  while ((repealHeading = repealHeadingRegex.exec(String(text || ''))) !== null) {
    lastRepealHeading = repealHeading;
  }
  if (lastRepealHeading) {
    const repealList = String(text || '').slice(
      lastRepealHeading.index + lastRepealHeading[0].length
    );
    if (/\bdicabut\s+dan\s+dinyatakan\s+tidak\s+berlaku\b/i.test(repealList)) {
      const itemStarts = Array.from(
        repealList.matchAll(/(?:^|[\n;])\s*\d{1,2}\.\s+/g),
        (match) => match.index + match[0].length
      );
      for (let index = 0; index < itemStarts.length; index++) {
        const itemStart = itemStarts[index];
        const itemEnd = index + 1 < itemStarts.length ? itemStarts[index + 1] : repealList.length;
        const item = repealList.slice(itemStart, itemEnd);
        const historicalChange = item.search(
          /\bsebagaimana\s+telah\s+(?:beberapa\s+kali\s+)?diubah\b|\bdiubah\s+terakhir\s+dengan\b/i
        );
        const targetText = (historicalChange >= 0 ? item.slice(0, historicalChange) : item).replace(
          /\bpasa1(?=\s*\d)/gi,
          'pasal '
        );
        const targets = extractCanonicalRegCodes(targetText)
          .filter((code) => !ownSet.has(code))
          .slice(0, 1);
        if (!targets.length) continue;

        const targetPasals = new Set(extractArticleNumbers(targetText));
        const pasalRanges =
          /\bpasal\s+(\d{1,4})\s+sampai(?:\s+dengan)?\s+pasal\s+(\d{1,4})\b/gi;
        let pasalRange;
        while ((pasalRange = pasalRanges.exec(targetText)) !== null) {
          const firstPasal = Number(pasalRange[1]);
          const lastPasal = Number(pasalRange[2]);
          if (lastPasal >= firstPasal && lastPasal - firstPasal <= 50) {
            for (let pasal = firstPasal; pasal <= lastPasal; pasal++) {
              targetPasals.add(`pasal ${pasal}`);
            }
          }
        }
        const orderedTargetPasals = Array.from(targetPasals).sort((a, b) => {
          const [, numberA = '0', suffixA = ''] =
            a.match(/^pasal\s+(\d+)([a-z]*)$/i) || [];
          const [, numberB = '0', suffixB = ''] =
            b.match(/^pasal\s+(\d+)([a-z]*)$/i) || [];
          return Number(numberA) - Number(numberB) || suffixA.localeCompare(suffixB);
        });
        for (const code of targets) {
          refs.add(code);
          if (orderedTargetPasals.length) addTargetPasals(partialRevokes, code, orderedTargetPasals);
          else revokes.add(code);
        }
      }
    }
  }

  if (amends.size === 1) {
    const targetCode = Array.from(amends)[0];
    addTargetPasals(amendedPasals, targetCode, Array.from(allDetectedAmendmentPasals));
  }

  return {
    references: Array.from(refs),
    revokes: Array.from(revokes),
    amends: Array.from(amends),
    implements: Array.from(implementsSet),
    partialRevokes: Object.fromEntries(
      Object.entries(partialRevokes).map(([code, pasals]) => [code, Array.from(pasals)])
    ),
    amendedPasals: Object.fromEntries(
      Object.entries(amendedPasals).map(([code, pasals]) => [code, Array.from(pasals)])
    )
  };
}

function getRegulationRelationshipScanText(text) {
  const rawText = String(text || '');
  const publicationEnd =
    /agar\s+setiap\s+orang\s+mengetahuinya[\s\S]{0,1600}?berita\s+negara\s+republik\s+indonesia/i.exec(
      rawText
    );
  if (!publicationEnd) return rawText;

  const bodyEnd = publicationEnd.index + publicationEnd[0].length;
  const appendix = /\bLAMPIRAN(?:\s+(?:I{1,3}|IV|V|\d+))?\b/i.exec(rawText.slice(bodyEnd));
  return appendix ? rawText.slice(0, bodyEnd + appendix.index) : rawText;
}

function extractArticleNumbers(text) {
  const pasals = new Set();
  const regex = /\bpasal\s+(\d{1,4}[a-z]?)\b/gi;
  const normalizedText = String(text || '').replace(/\bpasa1(?=\s*\d)/gi, 'pasal ');
  let match;
  while ((match = regex.exec(normalizedText))) {
    pasals.add(`pasal ${match[1].toLowerCase()}`);
  }
  return Array.from(pasals);
}

function isHistoricalRegulationQuery(query) {
  return /\b(sebelum\s+(?:diubah|perubahan|dicabut|berlakunya)|versi\s+(?:lama|sebelum)|aturan\s+lama|historis|riwayat\s+perubahan|(?:pada|per|hingga|sampai)\s+(?:tahun\s+)?(?:19|20)\d{2}|berlaku\s+pada\s+(?:tahun\s+)?(?:19|20)\d{2}|sebelum\s+(?:tahun\s+)?(?:19|20)\d{2})\b/i.test(
    String(query || '')
  );
}

function getHistoricalRegulationQueryYear(query) {
  const text = String(query || '');
  const beforeYear = text.match(/\bsebelum\s+(?:tahun\s+)?((?:19|20)\d{2})\b/i);
  if (beforeYear) return Number(beforeYear[1]) - 1;
  const year = text.match(
    /\b(?:(?:pada|per|hingga|sampai)\s+(?:tahun\s+)?|berlaku\s+pada\s+(?:tahun\s+)?|tahun\s+)((?:19|20)\d{2})\b/i
  );
  return year ? Number(year[1]) : null;
}

function getRegulationChunkVersionState(filename, heading, text, graph = regulationGraph) {
  const doc = graph?.docs?.[filename];
  if (!doc) return { excluded: false, status: 'status tidak terdeteksi', reasons: [] };

  const ownCodes = doc.identity?.allCodes || [];
  const docYear = Number(doc.identity?.year || 0);
  const headingPasals = extractArticleNumbers(heading || '');
  const articleNumbers = new Set(
    headingPasals.length ? headingPasals : extractArticleNumbers(text || '')
  );
  const reasons = [];
  let excluded = false;
  let unmappedAmendment = false;
  const ownAmendments = doc.relations?.amendedPasals || {};
  const isAmendmentDocument =
    Object.keys(ownAmendments).length > 0 || (doc.relations?.amends || []).length > 0;
  const hasUnmappedAmendmentDocument = Object.values(ownAmendments).some(
    (pasals) => !pasals || pasals.length === 0
  );

  for (const code of ownCodes) {
    const reverseEdges = graph.revCitedBy?.[code] || [];
    for (const edge of reverseEdges) {
      if (edge.byFile === filename || (edge.byYear && docYear && edge.byYear < docYear)) continue;
      if (edge.relType === 'revokes') {
        excluded = true;
        reasons.push(`dicabut oleh ${edge.byFile}`);
      } else if (edge.relType === 'amends' || edge.relType === 'partialRevokes') {
        const targetPasals = edge.targetPasals || [];
        if (!targetPasals.length) {
          if (edge.relType === 'amends' || edge.relType === 'partialRevokes') {
            unmappedAmendment = true;
          }
          continue;
        }
        if (targetPasals.some((pasal) => articleNumbers.has(pasal))) {
          excluded = true;
          reasons.push(
            `${edge.relType === 'amends' ? 'diubah' : 'dicabut sebagian'} pada ${targetPasals.filter((pasal) => articleNumbers.has(pasal)).join(', ')} oleh ${edge.byFile}`
          );
        }
      }
    }
  }

  for (const [targetCode, targetPasals] of Object.entries(ownAmendments)) {
    const chunkTargets = (targetPasals || []).filter((pasal) => articleNumbers.has(pasal));
    if (!chunkTargets.length) continue;
    const laterAmendments = (graph.revCitedBy?.[targetCode] || []).filter(
      (edge) =>
        edge.relType === 'amends' &&
        edge.byFile !== filename &&
        edge.byYear &&
        docYear &&
        edge.byYear > docYear &&
        (!(edge.targetPasals || []).length ||
          edge.targetPasals.some((pasal) => chunkTargets.includes(pasal)))
    );
    const sameYearAmendments = (graph.revCitedBy?.[targetCode] || []).filter(
      (edge) =>
        edge.relType === 'amends' &&
        edge.byFile !== filename &&
        edge.byYear &&
        docYear &&
        edge.byYear === docYear &&
        (!(edge.targetPasals || []).length ||
          edge.targetPasals.some((pasal) => chunkTargets.includes(pasal)))
    );
    if (laterAmendments.length) {
      excluded = true;
      reasons.push(
        `ketentuan ${chunkTargets.join(', ')} diperbarui lagi oleh ${laterAmendments
          .map((edge) => edge.byFile)
          .join(', ')}`
      );
    } else if (sameYearAmendments.length) {
      excluded = true;
      reasons.push(
        `urutan perubahan untuk ${chunkTargets.join(', ')} pada tahun yang sama tidak dapat dipastikan`
      );
    }
  }

  if (unmappedAmendment) {
    excluded = true;
    reasons.push('peraturan ini diketahui telah diubah, tetapi pasal yang berubah tidak terpetakan');
  }

  return {
    excluded,
    status: excluded
      ? 'versi terdampak perubahan/pencabutan'
      : hasUnmappedAmendmentDocument
        ? 'perubahan terdeteksi; pasal sasaran belum terpetakan'
      : isAmendmentDocument
        ? 'naskah perubahan terbaru yang terdeteksi dalam koleksi'
        : 'tidak ada perubahan terdeteksi dalam koleksi',
    reasons
  };
}

function isStatusClauseChunk(text) {
  return /(ketentuan\s+peralihan|ketentuan\s+penutup|mencabut|dicabut\s+sebagian|dinyatakan\s+tidak\s+berlaku|tetap\s+berlaku|sepanjang\s+tidak\s+bertentangan|diubah\s+dengan|perubahan\s+atas|perubahan\s+terhadap|mulai\s+berlaku\s+pada\s+tanggal|mulai\s+berlaku\s+sejak|berlaku\s+sejak|berlaku\s+surut|dicabut|mengingat\s*:)/i.test(
    String(text || '')
  );
}

function isCaseStudyQuery(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  const lower = text.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);

  if (/\b(studi\s+kasus|contoh\s+kasus|kronologi|simulasi\s+kasus|skenario\s+kasus|kasus\s+berikut)\b/i.test(lower)) {
    return true;
  }

  let signals = 0;
  if (words.length >= 18 || text.length >= 120) signals++;
  if (
    /\b(misal|misalnya|apabila|seandainya|ilustrasi|posisi\s+saya|kasus|kondisi\s+kami|perusahaan\s+kami|klien\s+saya|kami\s+sudah|saya\s+sudah|pt\s+[a-z0-9]|cv\s+[a-z0-9])\b/i.test(
      lower
    )
  ) {
    signals++;
  }
  if (
    /\b(bagaimana\s+perlakuan|bagaimana\s+penyelesaian|bagaimana\s+jika|kalau\s+misalnya|apakah\s+tetap|apakah\s+bisa|apakah\s+dikenakan|apakah\s+terkena|mana\s+yang\s+berlaku|seharusnya\s+bagaimana)\b/i.test(
      lower
    )
  ) {
    signals++;
  }
  if (
    /\b(namun|tetapi|sedangkan|sebaliknya|selain\s+itu|sementara\s+itu|terlanjur|sekaligus|padahal|meskipun|walaupun)\b/i.test(
      lower
    )
  ) {
    signals++;
  }
  if (
    /\b(rp\.?\s*\d|juta|miliar|milyar|ribu|persen|%|masa\s+pajak|tahun\s+pajak|skpkb|skpkbt|faktur\s+pajak)\b/i.test(
      lower
    )
  ) {
    signals++;
  }
  if (extractCanonicalRegCodes(text).length >= 2) signals += 2;

  return signals >= 3;
}

function isCrossRegulationQuery(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  if (extractCanonicalRegCodes(text).length >= 2) return true;
  return /\b(terbaru|update|perubahan|diubah|ubah|dicabut|mencabut|cabut|perbedaan\s+antara|beda\s+antara|dibandingkan|hubungan\s+antara|keterkaitan|kaitannya|relasi|aturan\s+lain|aturan\s+lama|aturan\s+baru|peralihan|mana\s+yang\s+berlaku|berlaku\s+saat\s+ini|masih\s+berlaku|pengaruhnya|lintas\s+aturan|lintas\s+peraturan)\b/i.test(
    text
  );
}

function isLikelyFollowUpQuestion(rawText) {
  const clean = String(rawText || '').toLowerCase().trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (extractCanonicalRegCodes(clean).length > 0) return false;
  if (
    /\b(pph|ppn|kup|npwp|spt|stp|skpkb|skpkbt|skp|faktur|pkp|ebupot|coretax|denda|bunga|sanksi|tarif|kuasa|keberatan|banding)\b/i.test(
      clean
    ) &&
    words.length >= 4
  ) {
    return false;
  }
  if (
    words.length <= 4 &&
    /^(lalu|terus|kalau|jika|trus|maksudnya|contohnya|detailnya|syaratnya|lanjutannya|berapa|kapan|dimana|caranya|bagaimana)\b/i.test(
      clean
    )
  ) {
    return true;
  }
  return /^(bagaimana\s+jika|kalau\s+misalnya|kalau\s+gitu|kalau\s+begitu|terus\s+kalau|selain\s+itu|yang\s+tadi|untuk\s+hal\s+tersebut)\b/i.test(
    clean
  );
}

function extractPasalRefs(rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ');
  const basePasals = new Set();
  const pasalAyats = [];
  const seenAyat = new Set();

  const addAyat = (pNumRaw, ayatRaw) => {
    const pNum = String(pNumRaw || '').toLowerCase();
    const ayat = String(ayatRaw || '').toLowerCase();
    if (!pNum || !ayat) return;
    const base = `pasal ${pNum}`;
    basePasals.add(base);
    const key = `${base}|${ayat}`;
    if (!seenAyat.has(key)) {
      seenAyat.add(key);
      pasalAyats.push({
        base,
        pNum,
        ayat,
        label: `Pasal ${pNum.toUpperCase()} ayat (${ayat})`
      });
    }
  };

  // Format dasar & daftar ayat: "Pasal 14", "Pasal 14A", "Pasal 14 ayat (4)", "Pasal 14 ayat (1), (2), dan (4)"
  const re =
    /\bpasal\s+(\d{1,4}[a-z]?)(?:\s+ayat\s*(\(?(\d{1,3}[a-z]?)\)?(?:\s*(?:,|dan|atau|serta)\s*\(\d{1,3}[a-z]?\))*))?/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const pNum = m[1].toLowerCase();
    basePasals.add(`pasal ${pNum}`);
    if (m[2]) {
      const firstSingle = m[3];
      const extraParen = m[2].match(/\(\s*(\d{1,3}[a-z]?)\s*\)/gi) || [];
      if (extraParen.length > 0) {
        for (const ep of extraParen) {
          const val = ep.replace(/[()\s]/g, '');
          addAyat(pNum, val);
        }
      } else if (firstSingle) {
        addAyat(pNum, firstSingle);
      }
    }
  }
  return { basePasals, pasalAyats };
}

function normalizeCompactNumber(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/rp\.?\s*/g, '')
    .replace(/\s+/g, '')
    .replace(/\.(?=\d{3}(\D|$))/g, '')
    .replace(/,/g, '.')
    .replace(/\.0+$/, '');
}

function expandScaleNumbers(str) {
  return String(str || '').replace(
    /rp\.?\s*(\d+(?:\.\d+)?)\s*(ribu|juta|miliar|milyar|triliun)\b/gi,
    (_, numStr, unit) => {
      const n = parseFloat(numStr);
      if (!Number.isFinite(n)) return numStr;
      const mult =
        { ribu: 1e3, juta: 1e6, miliar: 1e9, milyar: 1e9, triliun: 1e12 }[unit.toLowerCase()] || 1;
      return `rp ${Math.round(n * mult)}`;
    }
  );
}

function extractNumbersForAudit(answerText, contextText, userQueryText = '') {
  // Audit angka bermakna hukum: persentase, durasi hari/bulan/tahun, dan nominal Rp
  const answer = String(answerText || '');
  const ctxLower = String(contextText || '').toLowerCase();
  const ctxNormalized = expandScaleNumbers(
    ctxLower
      .replace(/\.(?=\d{3}(\D|$))/g, '')
      .replace(/,/g, '.')
      .replace(/(\d+)\.0+\b/g, '$1')
  );
  const usrLower = String(userQueryText || '').toLowerCase();
  const usrNormalized = expandScaleNumbers(
    usrLower
      .replace(/\.(?=\d{3}(\D|$))/g, '')
      .replace(/,/g, '.')
      .replace(/(\d+)\.0+\b/g, '$1')
  );

  const targets = new Set();
  const pctRe = /\b(\d{1,3}(?:[.,]\d{1,2})?)\s*%/g;
  const durRe = /\b(\d{1,4})\s*(?:\([^)]*\)\s*)?(hari(?:\s+kerja|\s+kalender)?|bulan|tahun)\b/gi;
  const rpRe = /rp\.?\s*(\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?)/gi;

  let m;
  while ((m = pctRe.exec(answer)) !== null) {
    const norm = normalizeCompactNumber(m[1]);
    if (Number(norm) > 0) targets.add(`pct|${norm}%`);
  }
  while ((m = durRe.exec(answer)) !== null) {
    const num = m[1];
    const unit = m[2].toLowerCase().split(/\s+/)[0];
    if (Number(num) >= 1990 && unit === 'tahun') continue;
    if (Number(num) === 0) continue;
    targets.add(`dur|${num} ${unit}`);
  }
  while ((m = rpRe.exec(answer)) !== null) {
    const norm = normalizeCompactNumber(m[1]);
    if (Number(norm) >= 1000) targets.add(`rp|rp ${norm}`);
  }

  const verified = [];
  const fromUserInput = [];
  const unverifiedRatesOrDurations = [];
  const unverifiedRp = [];

  for (const entry of targets) {
    const [kind, label] = entry.split('|');
    let foundInCtx = false;
    let foundInUser = false;

    if (kind === 'pct') {
      const val = label.slice(0, -1);
      const re = new RegExp(`(^|[^0-9.])${escapeRegExp(val)}\\s*(%|persen)`, 'i');
      foundInCtx = re.test(ctxNormalized);
      if (!foundInCtx && ID_NUM_TO_WORDS[val]) {
        foundInCtx = ID_NUM_TO_WORDS[val].some((w) =>
          new RegExp(`\\b${escapeRegExp(w)}\\s*(%|persen)`, 'i').test(ctxLower)
        );
      }
      foundInUser = !foundInCtx && re.test(usrNormalized);
    } else if (kind === 'rp') {
      const val = label.slice(3);
      const re = new RegExp(`(^|[^0-9])${escapeRegExp(val)}([^0-9]|$)`);
      foundInCtx = re.test(ctxNormalized);
      foundInUser = !foundInCtx && re.test(usrNormalized);
    } else {
      const [num, unit] = label.split(' ');
      const re = new RegExp(
        `\\b${escapeRegExp(num)}\\b(?:\\s*\\([^)]{1,30}\\))?\\s*${escapeRegExp(unit)}`,
        'i'
      );
      foundInCtx = re.test(ctxLower);
      if (!foundInCtx && ID_NUM_TO_WORDS[num]) {
        foundInCtx = ID_NUM_TO_WORDS[num].some((w) =>
          new RegExp(
            `\\b${escapeRegExp(w)}\\b(?:\\s*\\([^)]{1,30}\\))?\\s*${escapeRegExp(unit)}`,
            'i'
          ).test(ctxLower)
        );
      }
      foundInUser = !foundInCtx && re.test(usrLower);
    }

    if (foundInCtx) {
      verified.push(label);
    } else if (foundInUser) {
      fromUserInput.push(label);
    } else if (kind === 'rp') {
      unverifiedRp.push(label);
    } else {
      unverifiedRatesOrDurations.push(label);
    }
  }

  return {
    total: targets.size,
    verified,
    fromUserInput,
    unverifiedRatesOrDurations,
    unverifiedRp,
    unverified: [...unverifiedRatesOrDurations, ...unverifiedRp]
  };
}

function isExplicitRefusalText(text) {
  const raw = String(text || '').trim();
  if (raw.includes('TIDAK_DITEMUKAN_DALAM_KONTEKS')) return true;
  // Jawaban panjang/substansial (>500 karakter) tidak boleh dianggap penolakan penuh hanya karena 1 kalimat catatan
  if (raw.length > 500) return false;
  const lower = raw.toLowerCase();
  return /(tidak\s+ditemukan\s+secara\s+spesifik|belum\s+ditemukan\s+pada\s+peraturan|jawaban\s+spesifik.*belum\s+ditemukan|belum\s+tersedia\s+pada\s+materi|tidak\s+terdapat\s+dalam\s+konteks|tidak\s+diatur\s+dalam\s+dokumen|belum\s+diatur\s+dalam\s+materi|dokumen\s+aktif\s+tidak\s+memuat|tidak\s+memuat\s+ketentuan\s+spesifik|di\s+luar\s+cakupan\s+materi|maaf,?\s+saya\s+belum\s+memiliki\s+informasi|tidak\s+dapat\s+menjawab\s+secara\s+pasti|tidak\s+dapat\s+dipastikan\s+dari\s+dokumen|belum\s+dapat\s+dipastikan\s+dari\s+peraturan)/i.test(
    lower
  );
}

function hasKppOr1500200Redirect(text) {
  const lower = String(text || '').toLowerCase();
  return /(1500200|kpp\s+terdaftar|kpp\s+pratama|ar\/helpdesk|account\s+representative|kring\s+pajak)/i.test(
    lower
  );
}

function isRedirectFallbackAnswer(text) {
  const lower = String(text || '').toLowerCase();
  if (!hasKppOr1500200Redirect(lower)) return false;
  if (String(text || '').trim().length < 420) return true;
  return /(belum\s+ditemukan|tidak\s+ditemukan|belum\s+tercakup|belum\s+diatur|di\s+luar\s+dokumen|silakan\s+menanyakan|silakan\s+tanyakan|tanyakan\s+langsung\s+ke\s+kpp|untuk\s+kepastian\s+hukum|belum\s+tersedia)/i.test(
    lower
  );
}

function hasUncertaintyHedging(text) {
  const lower = String(text || '').toLowerCase();
  return /(kemungkinan\s+besar|kemungkinan\s+saja|sepertinya|diduga|kira[\s-]?kira|kurang\s+lebih\s+sekitar|diasumsikan\s+bahwa|belum\s+tentu\s+berlaku)/i.test(
    lower
  );
}

function computeTextHash(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

function getWibNowString() {
  return (
    new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Jakarta',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
      .format(new Date())
      .replace(' ', 'T') + '+07:00'
  );
}

function isLoopbackAddress(address) {
  const normalized = String(address || '').toLowerCase().split('%')[0];
  if (normalized === '::1') return true;
  if (net.isIP(normalized) !== 4) return false;
  return Number(normalized.split('.')[0]) === 127;
}

function isPublicAddress(address) {
  const normalized = String(address || '').toLowerCase().split('%')[0];
  const family = net.isIP(normalized);
  if (family === 4) {
    const [a, b, c] = normalized.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (family === 6) {
    if (normalized.startsWith('::ffff:') || normalized.startsWith('2001:db8:')) return false;
    const firstGroup = Number.parseInt(normalized.split(':')[0] || '0', 16);
    return firstGroup >= 0x2000 && firstGroup <= 0x3fff;
  }
  return false;
}

async function resolveSafeOutboundAddress(parsedUrl) {
  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const literalFamily = net.isIP(hostname);
  const loopbackHost =
    hostname === 'localhost' ||
    (literalFamily !== 0 && isLoopbackAddress(hostname));

  if (parsedUrl.protocol === 'http:' && !loopbackHost) {
    throw new Error('Endpoint eksternal harus menggunakan HTTPS.');
  }

  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await dns.lookup(hostname, { all: true, verbatim: true });

  if (
    !addresses.length ||
    addresses.some(({ address }) =>
      loopbackHost ? !isLoopbackAddress(address) : !isPublicAddress(address)
    )
  ) {
    throw new Error('Endpoint mengarah ke alamat jaringan privat atau tidak diizinkan.');
  }
  return addresses[0];
}

async function postJsonRequest(targetUrl, headers, bodyObj, timeoutMs = 30000) {
  const safeTimeout = Math.max(1000, Number(timeoutMs) || 30000);
  let parsedUrl;
  let outboundAddress;
  try {
    parsedUrl = new URL(targetUrl);
    if (
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      parsedUrl.username ||
      parsedUrl.password
    ) {
      throw new Error('URL endpoint tidak valid.');
    }
    outboundAddress = await resolveSafeOutboundAddress(parsedUrl);
  } catch (err) {
    const safeUrl = sanitizeLogText(targetUrl);
    logRagIssue('postJsonRequest.invalidUrl', err, { target: safeUrl });
    throw new Error('Endpoint tidak valid atau tidak diizinkan: ' + err.message);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const payload = JSON.stringify(bodyObj);
    const lib = parsedUrl.protocol === 'http:' ? http : https;

    const req = lib.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        lookup: (_hostname, lookupOptions, callback) => {
          if (typeof lookupOptions === 'function') {
            callback = lookupOptions;
            lookupOptions = {};
          }
          if (lookupOptions && lookupOptions.all) {
            return callback(null, [outboundAddress]);
          }
          return callback(null, outboundAddress.address, outboundAddress.family);
        },
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers
        },
        timeout: safeTimeout
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (raw && raw.trim()) {
            try {
              json = JSON.parse(raw);
            } catch (err) {
              logRagIssue(
                'postJsonRequest.parseJson',
                err,
                {
                  host: parsedUrl.hostname,
                  path: parsedUrl.pathname,
                  statusCode: res.statusCode,
                  rawPreview: raw.slice(0, 120)
                },
                'WARN'
              );
            }
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            return finishResolve({ statusCode: res.statusCode, data: json, raw });
          }
          const errMsg =
            json?.error?.message ||
            json?.message ||
            (raw ? raw.slice(0, 240) : `HTTP ${res.statusCode}`);
          const error = new Error(errMsg);
          error.statusCode = Number(res.statusCode) || 0;
          const retryAfter = String(res.headers['retry-after'] || '').trim();
          if (retryAfter) {
            const retryAfterSeconds = Number(retryAfter);
            const retryAfterDate = Date.parse(retryAfter);
            if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
              error.retryAfterMs = retryAfterSeconds * 1000;
            } else if (Number.isFinite(retryAfterDate)) {
              error.retryAfterMs = Math.max(0, retryAfterDate - Date.now());
            }
          }
          return finishReject(error);
        });
        res.on('error', (err) => finishReject(err));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finishReject(new Error(`Timeout setelah ${Math.round(safeTimeout / 1000)} detik`));
    });
    req.on('error', (err) => finishReject(err));
    req.write(payload);
    req.end();
  });
}

function buildDefaultProvidersList(rawMap = {}) {
  const envKeys = {
    gemini: process.env.GEMINI_API_KEY || rawMap.gemini_api_key || '',
    groq: process.env.GROQ_API_KEY || rawMap.groq_api_key || '',
    openai: process.env.OPENAI_API_KEY || rawMap.openai_api_key || '',
    deepseek: process.env.DEEPSEEK_API_KEY || rawMap.deepseek_api_key || '',
    openrouter: process.env.OPENROUTER_API_KEY || rawMap.openrouter_api_key || ''
  };
  return Object.values(AI_PROVIDERS).map((def) => ({
    id: def.id,
    name: def.name,
    type: def.type,
    baseUrl: def.baseUrl || '',
    apiKey: String(envKeys[def.id] || '').trim(),
    model: def.defaultModel,
    docsUrl: def.docsUrl,
    enabled: Boolean(envKeys[def.id]),
    isBuiltIn: true
  }));
}

async function getGeminiSettings(db) {
  if (settingsCache && Date.now() - settingsCacheAt < SETTINGS_TTL_MS) {
    return settingsCache;
  }

  const rawMap = {};
  let dbQueryOk = false;
  if (db) {
    try {
      const [rows] = await db.query('SELECT setting_key, setting_value FROM chatbot_settings');
      for (const r of rows) {
        rawMap[r.setting_key] = r.setting_value;
      }
      dbQueryOk = true;
    } catch (err) {
      logRagIssue('getGeminiSettings.queryDb', err);
    }
  }

  let providersList = [];
  let deletedBuiltins = [];
  if (rawMap.ai_providers_registry) {
    try {
      const parsed = JSON.parse(rawMap.ai_providers_registry);
      if (Array.isArray(parsed)) {
        providersList = parsed;
      } else if (parsed && Array.isArray(parsed.providers)) {
        providersList = parsed.providers;
        deletedBuiltins = Array.isArray(parsed.deletedBuiltins) ? parsed.deletedBuiltins : [];
      }
    } catch (err) {
      logRagIssue('getGeminiSettings.parseRegistry', err);
    }
  }

  if (providersList.length === 0 && deletedBuiltins.length === 0) {
    providersList = buildDefaultProvidersList(rawMap);
  }
  providersList = providersList.filter((p) => p && typeof p === 'object' && p.id);
  providersList.sort((a, b) => getPriorityValue(a) - getPriorityValue(b));

  let aiEnabledFlag = '1';
  if (rawMap.gemini_enabled === '0' || rawMap.ai_enabled === '0') {
    aiEnabledFlag = '0';
  } else if (rawMap.gemini_enabled !== undefined) {
    aiEnabledFlag = rawMap.gemini_enabled;
  } else if (rawMap.ai_enabled !== undefined) {
    aiEnabledFlag = rawMap.ai_enabled;
  }

  // Perbaikan bug: nilai kosong pada custom_system_prompt tidak lagi menghidupkan system_prompt lama
  const systemPromptText =
    rawMap.custom_system_prompt !== undefined
      ? String(rawMap.custom_system_prompt || '').trim() || DEFAULT_SYSTEM_PROMPT
      : (rawMap.system_prompt && rawMap.system_prompt.trim()) ||
        (rawMap.gemini_system_prompt && rawMap.gemini_system_prompt.trim()) ||
        DEFAULT_SYSTEM_PROMPT;

  const embeddingProviderId = String(rawMap.rag_embedding_provider || 'gemini').trim();
  const defaultEmbeddingModel =
    embeddingProviderId === FASTEMBED_PROVIDER_ID
      ? FASTEMBED_DEFAULT_MODEL
      : providersList.some(
            (provider) =>
              provider.id === embeddingProviderId &&
              provider.type === TRANSFORMERS_PROVIDER_TYPE
          )
        ? 'Xenova/all-MiniLM-L6-v2'
        : '';
  let embeddingModel = String(rawMap.rag_embedding_model || defaultEmbeddingModel).trim();
  const isTransformersEmbeddingProvider = providersList.some(
    (provider) =>
      provider.id === embeddingProviderId &&
      provider.type === TRANSFORMERS_PROVIDER_TYPE
  );
  if (
    isTransformersEmbeddingProvider &&
    (
      !embeddingModel ||
      embeddingModel === FASTEMBED_DEFAULT_MODEL ||
      embeddingModel === 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2' ||
      /\b(?:qwen|llama|mistral|phi|gemma)\b/i.test(embeddingModel)
    )
  ) {
    embeddingModel = 'Xenova/all-MiniLM-L6-v2';
  }
  const result = {
    ai_enabled: aiEnabledFlag,
    gemini_enabled: aiEnabledFlag,
    ai_provider: rawMap.ai_provider || providersList[0]?.id || 'gemini',
    custom_system_prompt: systemPromptText,
    system_prompt: systemPromptText,
    gemini_system_prompt: systemPromptText,
    rag_max_context_chars: Number(rawMap.rag_max_context_chars || 24000),
    rag_max_chunks: Number(rawMap.rag_max_chunks || 16),
    rag_case_study_max_chars: Number(rawMap.rag_case_study_max_chars || 28000),
    rag_case_study_max_chunks: Number(rawMap.rag_case_study_max_chunks || 18),
    rag_query_rewrite:
      rawMap.rag_query_rewrite !== undefined ? String(rawMap.rag_query_rewrite) : '1',
    local_synthesis_enabled:
      rawMap.local_synthesis_enabled !== undefined
        ? String(rawMap.local_synthesis_enabled)
        : '0',
    rag_embedding_enabled:
      rawMap.rag_embedding_enabled !== undefined ? String(rawMap.rag_embedding_enabled) : '0',
    deterministic_summary_enabled:
      rawMap.deterministic_summary_enabled !== undefined
        ? String(rawMap.deterministic_summary_enabled)
        : '1',
    rag_embedding_model: embeddingModel,
    rag_embedding_provider: embeddingProviderId,
    rag_verify_enabled:
      rawMap.rag_verify_enabled !== undefined ? String(rawMap.rag_verify_enabled) : '1',
    rag_verify_all:
      rawMap.rag_verify_all !== undefined ? String(rawMap.rag_verify_all) : '0',
    rag_critic_cross_provider:
      rawMap.rag_critic_cross_provider !== undefined
        ? String(rawMap.rag_critic_cross_provider)
        : '0',
    rag_min_retrieval_score: Number(rawMap.rag_min_retrieval_score ?? 0.8),
    rag_min_query_coverage: Number(rawMap.rag_min_query_coverage ?? 0.15),
    rag_kb_auto_approve_score: Number(rawMap.rag_kb_auto_approve_score || 85),
    rag_kb_review_score: Number(rawMap.rag_kb_review_score || 70),
    rag_kb_require_review:
      rawMap.rag_kb_require_review !== undefined ? String(rawMap.rag_kb_require_review) : '0',
    providersList,
    deletedBuiltins
  };

  if (dbQueryOk) {
    providersSyncCache = providersList;
    settingsCache = result;
    settingsCacheAt = Date.now();
  }
  return result;
}

function getProviders(db) {
  if (!db) {
    return Array.isArray(providersSyncCache) ? providersSyncCache : [];
  }
  return getGeminiSettings(db).then((settings) =>
    Array.isArray(settings.providersList) ? settings.providersList : []
  );
}

async function saveProvidersRegistry(db, providersList, deletedBuiltins = []) {
  const sorted = [...providersList].sort((a, b) => getPriorityValue(a) - getPriorityValue(b));
  const payload = JSON.stringify({ providers: sorted, deletedBuiltins });
  await db.query(
    `INSERT INTO chatbot_settings (setting_key, setting_value)
     VALUES ('ai_providers_registry', ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [payload]
  );
  invalidateSettingsCache();
  providersSyncCache = sorted;
}

async function addCustomProvider(db, input = {}) {
  const name = String(input.name || '').trim();
  const rawType = String(input.type || '').toLowerCase();
  const type = normalizeProviderType(rawType);
  const rawBaseUrl = input.baseUrl !== undefined ? input.baseUrl : input.base_url;
  const rawApiKey = input.apiKey !== undefined ? input.apiKey : input.api_key;
  const rawDocsUrl = input.docsUrl !== undefined ? input.docsUrl : input.docs_url;

  const presetUrl = AI_PROVIDERS[rawType]?.baseUrl || '';
  const baseUrl =
    type === 'gemini' || type === TRANSFORMERS_PROVIDER_TYPE
      ? ''
      : String(rawBaseUrl || presetUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(rawApiKey || '').trim();
  const model =
    String(input.model || '').trim() ||
    AI_PROVIDERS[rawType]?.defaultModel ||
    (type === 'gemini'
      ? 'gemini-2.5-flash'
      : type === TRANSFORMERS_PROVIDER_TYPE
      ? TRANSFORMERS_DEFAULT_MODEL
      : 'gpt-4o-mini');
  const docsUrl = String(rawDocsUrl || AI_PROVIDERS[rawType]?.docsUrl || '').trim();
  const isLocalOllama = type !== 'gemini' && isLocalEndpoint(baseUrl);

  if (!name || (!apiKey && !isLocalOllama && type !== TRANSFORMERS_PROVIDER_TYPE)) {
    throw new Error(
      'Nama provider dan API Key wajib diisi (kecuali endpoint lokal atau Hugging Face Transformers).'
    );
  }
  if (type === 'openai_compatible' && !baseUrl) {
    throw new Error('Base URL endpoint wajib diisi untuk provider OpenAI-Compatible.');
  }

  const settings = await getGeminiSettings(db);
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const id = `${slug || 'custom'}_${Date.now().toString(36)}`;
  const rawPriority = Number(input.priority);
  const priority =
    input.priority !== undefined &&
    input.priority !== null &&
    String(input.priority).trim() !== '' &&
    Number.isFinite(rawPriority)
      ? rawPriority
      : settings.providersList.length + 1;

  const newEntry = {
    id,
    name,
    type,
    baseUrl,
    apiKey,
    model,
    docsUrl,
    priority,
    enabled: parseBooleanFlag(input.enabled, true),
    isBuiltIn: false
  };

  const nextList = [...settings.providersList, newEntry];
  await saveProvidersRegistry(db, nextList, settings.deletedBuiltins || []);
  return newEntry;
}

async function updateProviderConfig(db, providerId, patch = {}) {
  const settings = await getGeminiSettings(db);
  const rawApiKey = patch.apiKey !== undefined ? patch.apiKey : patch.api_key;
  const rawBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : patch.base_url;

  let updated = null;
  const nextList = settings.providersList.map((p) => {
    if (p.id === providerId) {
      const nextType =
        patch.type !== undefined
          ? normalizeProviderType(patch.type)
          : p.type;
      const nextBaseUrl =
        nextType === 'gemini' || nextType === TRANSFORMERS_PROVIDER_TYPE
          ? ''
          : rawBaseUrl !== undefined && String(rawBaseUrl).trim() !== ''
          ? String(rawBaseUrl).trim().replace(/\/+$/, '')
          : p.baseUrl || AI_PROVIDERS[p.id]?.baseUrl || '';
      const rawPriority = Number(patch.priority);
      const nextPriority =
        patch.priority !== undefined &&
        patch.priority !== null &&
        String(patch.priority).trim() !== '' &&
        Number.isFinite(rawPriority)
          ? rawPriority
          : p.priority;

      updated = {
        ...p,
        name:
          patch.name !== undefined && String(patch.name).trim() !== ''
            ? String(patch.name).trim()
            : p.name,
        type: nextType,
        apiKey:
          rawApiKey !== undefined && String(rawApiKey).trim() !== ''
            ? String(rawApiKey).trim()
            : p.apiKey,
        model:
          patch.model !== undefined && String(patch.model).trim() !== ''
            ? String(patch.model).trim()
            : p.model,
        baseUrl: nextBaseUrl,
        docsUrl:
          patch.docsUrl !== undefined
            ? String(patch.docsUrl).trim()
            : (patch.type && AI_PROVIDERS[String(patch.type).toLowerCase()]?.docsUrl)
              || p.docsUrl
              || '',
        priority: nextPriority,
        enabled:
          patch.enabled !== undefined
            ? parseBooleanFlag(patch.enabled, Boolean(p.enabled))
            : p.enabled
      };
      return updated;
    }
    return p;
  });
  if (!updated) throw new Error('Provider tidak ditemukan.');
  await saveProvidersRegistry(db, nextList, settings.deletedBuiltins || []);
  return updated;
}

async function toggleProviderEnabled(db, providerId, targetEnabled) {
  return updateProviderConfig(db, providerId, {
    enabled: parseBooleanFlag(targetEnabled, false)
  });
}

async function deleteProvider(db, providerId) {
  const settings = await getGeminiSettings(db);
  const target = settings.providersList.find((p) => p.id === providerId);
  if (!target) {
    throw new Error('Provider tidak ditemukan.');
  }
  const nextList = settings.providersList.filter((p) => p.id !== providerId);
  const deletedBuiltins = new Set(settings.deletedBuiltins || []);
  if (target.isBuiltIn) {
    deletedBuiltins.add(providerId);
  }
  await saveProvidersRegistry(db, nextList, Array.from(deletedBuiltins));
  return target;
}

async function restoreDefaultProviders(db) {
  const settings = await getGeminiSettings(db);
  const existingIds = new Set(settings.providersList.map((p) => p.id));
  const defaults = buildDefaultProvidersList({});
  const restored = [...settings.providersList];
  for (const def of defaults) {
    if (!existingIds.has(def.id)) {
      restored.push(def);
    }
  }
  await saveProvidersRegistry(db, restored, []);
}

function getSequentialProviderChain(settings) {
  const list = Array.isArray(settings?.providersList) ? [...settings.providersList] : [];
  list.sort((a, b) => getPriorityValue(a) - getPriorityValue(b));

  const valid = list.filter((p) => {
    if (!p || !parseBooleanFlag(p.enabled, false)) return false;
    if (p.type === TRANSFORMERS_PROVIDER_TYPE) {
      return Boolean(String(p.model || '').trim());
    }
    const isLocalOllama = p.type !== 'gemini' && isLocalEndpoint(p.baseUrl);
    return Boolean(p.apiKey) || isLocalOllama;
  });

  const primaryId = settings?.ai_provider;
  const primary = valid.find((p) => p.id === primaryId);
  const others = valid.filter((p) => p.id !== primaryId);
  const ordered = primary ? [primary, ...others] : others;
  return ordered.map((p) => p.id);
}

function getBalancedProviderOrder(providerIds) {
  const ids = Array.from(new Set(providerIds || []));
  if (ids.length < 2) return ids;

  const offset = providerRotationCursor % ids.length;
  providerRotationCursor = (providerRotationCursor + 1) % ids.length;
  const rotated = ids.slice(offset).concat(ids.slice(0, offset));
  const rotationRank = new Map(rotated.map((id, index) => [id, index]));
  return ids.sort(
    (a, b) =>
      (providerInFlight.get(a) || 0) - (providerInFlight.get(b) || 0) ||
      rotationRank.get(a) - rotationRank.get(b)
  );
}

function getAvailableProviderIds(providerIds) {
  const now = Date.now();
  return providerIds.filter((id) => (providerCooldowns.get(id) || 0) <= now);
}

function getProviderCooldownDuration(err) {
  const statusCode = Number(err?.statusCode || 0);
  if (statusCode === 401 || statusCode === 403) return 5 * 60 * 1000;
  if (statusCode === 429) {
    return Math.min(15 * 60 * 1000, Math.max(60 * 1000, Number(err?.retryAfterMs) || 0));
  }
  if (statusCode >= 500) return 30 * 1000;
  if (statusCode >= 400) return 2 * 60 * 1000;
  return 30 * 1000;
}

function markProviderFailure(providerId, err) {
  const statusCode = Number(err?.statusCode || 0);
  const errorText = String(err?.message || err || '');
  if (
    statusCode === 0 &&
    !err?.code &&
    !/(timeout|timed out|network|fetch failed|socket|econn|ehost|enotfound)/i.test(errorText)
  ) {
    return;
  }
  const cooldownMs = getProviderCooldownDuration(err);
  providerCooldowns.set(providerId, Date.now() + cooldownMs);
}

async function ensureAiProviderUsageTable(db) {
  if (!db || typeof db.query !== 'function') {
    throw new Error('Koneksi database tidak tersedia untuk mencatat penggunaan AI.');
  }
  const pending = usageTableReadyByDb.get(db);
  if (pending) return pending;

  const createTable = db.query(`CREATE TABLE IF NOT EXISTS ai_provider_usage_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    provider_id VARCHAR(100) NOT NULL,
    credential_tag CHAR(64) NOT NULL,
    provider_name VARCHAR(150) NOT NULL,
    provider_type VARCHAR(40) NOT NULL,
    model VARCHAR(150) NOT NULL,
    purpose VARCHAR(32) NOT NULL DEFAULT 'chat',
    status ENUM('success', 'error') NOT NULL,
    http_status SMALLINT UNSIGNED NULL,
    input_tokens BIGINT UNSIGNED NULL,
    output_tokens BIGINT UNSIGNED NULL,
    duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY idx_ai_usage_created (created_at),
    KEY idx_ai_usage_provider_created (provider_id, created_at),
    KEY idx_ai_usage_credential_created (credential_tag, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  usageTableReadyByDb.set(db, createTable);
  try {
    await createTable;
  } catch (err) {
    usageTableReadyByDb.delete(db);
    throw err;
  }
}

function normalizeTokenCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
}

async function recordAiProviderUsage(db, provider, context, completion, err, durationMs) {
  if (!db || typeof db.query !== 'function') return;
  const purpose = String(context?.purpose || 'chat').slice(0, 32);
  try {
    await ensureAiProviderUsageTable(db);
    await db.query(
      `INSERT INTO ai_provider_usage_logs
        (provider_id, credential_tag, provider_name, provider_type, model, purpose, status, http_status,
         input_tokens, output_tokens, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(provider?.id || 'unknown').slice(0, 100),
        provider?.apiKey
          ? crypto.createHash('sha256').update(String(provider.apiKey).trim()).digest('hex')
          : 'no-api-key',
        String(provider?.name || provider?.id || 'Unknown').slice(0, 150),
        String(provider?.type || 'unknown').slice(0, 40),
        String(completion?.model || provider?.model || 'unknown').slice(0, 150),
        purpose,
        err ? 'error' : 'success',
        normalizeTokenCount(completion?.statusCode ?? err?.statusCode),
        normalizeTokenCount(completion?.usage?.inputTokens),
        normalizeTokenCount(completion?.usage?.outputTokens),
        Math.max(0, Math.min(2147483647, Math.floor(Number(durationMs) || 0)))
      ]
    );
  } catch (logErr) {
    logRagIssue(
      'recordAiProviderUsage',
      logErr,
      { providerId: provider?.id || 'unknown', purpose },
      'ERROR'
    );
  }
}

async function executeProviderWithLoad(provider, context = {}, ...args) {
  const providerId = provider?.id;
  const startedAt = Date.now();
  let completion = null;
  let requestError = null;
  if (providerId) {
    providerInFlight.set(providerId, (providerInFlight.get(providerId) || 0) + 1);
  }
  try {
    completion = await executeProviderCompletion(provider, ...args);
    return completion;
  } catch (err) {
    requestError = err;
    throw err;
  } finally {
    if (providerId) {
      const remaining = Math.max(0, (providerInFlight.get(providerId) || 1) - 1);
      if (remaining === 0) providerInFlight.delete(providerId);
      else providerInFlight.set(providerId, remaining);
    }
    await recordAiProviderUsage(
      context?.db,
      provider,
      context,
      completion,
      requestError,
      Date.now() - startedAt
    );
  }
}

async function getAiProviderUsageSummary(db, options = {}) {
  await ensureAiProviderUsageTable(db);
  const allowedPeriods = new Set(['daily', 'monthly', 'yearly']);
  const period = allowedPeriods.has(String(options.period || '').toLowerCase())
    ? String(options.period).toLowerCase()
    : 'daily';
  const currentYear = new Date().getFullYear();
  const requestedYear = Number(options.year);
  const year =
    Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= currentYear + 1
      ? requestedYear
      : currentYear;
  let rangeLabel;

  if (period === 'daily') {
    rangeLabel = '30 hari terakhir, termasuk hari ini';
  } else if (period === 'monthly') {
    rangeLabel = `Januari–Desember ${year}`;
  } else {
    rangeLabel = 'Seluruh tahun yang memiliki catatan';
  }

  const [rows] = await db.query(
    `SELECT CASE ? 
              WHEN 'daily' THEN DATE_FORMAT(created_at, '%Y-%m-%d')
              WHEN 'monthly' THEN DATE_FORMAT(created_at, '%Y-%m')
              ELSE CAST(YEAR(created_at) AS CHAR)
            END AS period_key, provider_id, credential_tag, provider_name, provider_type, model, purpose,
            COUNT(*) AS request_count,
            SUM(status = 'success') AS success_count,
            SUM(status = 'error') AS error_count,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            SUM(input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AS token_record_count
     FROM ai_provider_usage_logs
     WHERE (
       (? = 'daily' AND created_at >= DATE_SUB(CURDATE(), INTERVAL 29 DAY) AND created_at < DATE_ADD(CURDATE(), INTERVAL 1 DAY))
       OR (? = 'monthly' AND YEAR(created_at) = ?)
       OR (? = 'yearly')
     )
     GROUP BY period_key, provider_id, credential_tag, provider_name, provider_type, model, purpose
     ORDER BY period_key DESC, request_count DESC`,
    [period, period, period, year, period]
  );
  const resultRows = rows.map((row) => ({
    period: String(row.period_key),
    providerId: String(row.provider_id),
    credentialTag: String(row.credential_tag),
    providerName: String(row.provider_name),
    providerType: String(row.provider_type),
    model: String(row.model),
    purpose: String(row.purpose),
    requests: Number(row.request_count) || 0,
    successes: Number(row.success_count) || 0,
    errors: Number(row.error_count) || 0,
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    tokenRecordCount: Number(row.token_record_count) || 0
  }));
  const seenCredentials = new Set(
    resultRows.map((row) => `${row.providerId}:${row.credentialTag}`)
  );
  const settings = await getGeminiSettings(db);
  for (const provider of settings.providersList || []) {
    const credentialTag = provider.apiKey
      ? crypto.createHash('sha256').update(String(provider.apiKey).trim()).digest('hex')
      : 'no-api-key';
    const credentialKey = `${provider.id}:${credentialTag}`;
    if (seenCredentials.has(credentialKey)) continue;
    resultRows.push({
      period: '-',
      providerId: String(provider.id),
      credentialTag,
      providerName: String(provider.name || provider.id),
      providerType: String(provider.type || 'unknown'),
      model: String(provider.model || 'unknown'),
      purpose: '-',
      requests: 0,
      successes: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokenRecordCount: 0
    });
  }
  const totals = resultRows.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      successes: sum.successes + row.successes,
      errors: sum.errors + row.errors,
      inputTokens: sum.inputTokens + row.inputTokens,
      outputTokens: sum.outputTokens + row.outputTokens,
      tokenRecordCount: sum.tokenRecordCount + row.tokenRecordCount
    }),
    {
      requests: 0,
      successes: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokenRecordCount: 0
    }
  );
  return { period, year, rangeLabel, totals, rows: resultRows };
}

function buildNormalizedTurns(chatHistory, finalUserPrompt, geminiMode = false) {
  const rawTurns = [];
  for (const h of Array.isArray(chatHistory) ? chatHistory.slice(-6) : []) {
    const content = String(h?.content || '').trim();
    if (!content) continue;
    const role =
      h.role === 'assistant' || h.role === 'model'
        ? geminiMode
          ? 'model'
          : 'assistant'
        : 'user';
    rawTurns.push({ role, content });
  }

  // Untuk Gemini: tidak boleh diawali role 'model' (cegah HTTP 400)
  while (geminiMode && rawTurns.length > 0 && rawTurns[0].role === 'model') {
    rawTurns.shift();
  }

  // Gabungkan giliran berurutan dengan role sama (cegah HTTP 400 pada Gemini & OpenAI strict)
  const merged = [];
  for (const t of rawTurns) {
    if (merged.length > 0 && merged[merged.length - 1].role === t.role) {
      merged[merged.length - 1].content += `\n\n${t.content}`;
    } else {
      merged.push({ role: t.role, content: t.content });
    }
  }

  const finalTxt = String(finalUserPrompt || '').trim();
  if (merged.length > 0 && merged[merged.length - 1].role === 'user') {
    merged[merged.length - 1].content += `\n\n${finalTxt}`;
  } else {
    merged.push({ role: 'user', content: finalTxt });
  }
  return merged;
}

function isGroqProvider(provider) {
  const id = String(provider?.id || '').toLowerCase();
  const baseUrl = String(provider?.baseUrl || '').toLowerCase();
  return id.includes('groq') || baseUrl.includes('api.groq.com');
}

function trimContextByChunks(contextText, maxChars) {
  const raw = String(contextText || '');
  const limit = Math.max(1200, Number(maxChars) || 6000);
  if (raw.length <= limit) return raw;

  const parts = raw.split('\n\n---\n\n');
  const kept = [];
  let used = 0;
  for (const part of parts) {
    const sepLen = kept.length > 0 ? 7 : 0; // panjang '\n\n---\n\n'
    if (used + sepLen + part.length <= limit) {
      kept.push(part);
      used += sepLen + part.length;
    } else if (kept.length === 0) {
      kept.push(part.slice(0, limit));
      break;
    } else {
      break;
    }
  }
  return kept.join('\n\n---\n\n');
}

function buildTransformersRequest(systemPrompt, contextText, buildUserPrompt, chatHistory = []) {
  const boundedSystemPrompt = String(systemPrompt || '').slice(0, 2600);
  const boundedHistory = (Array.isArray(chatHistory) ? chatHistory.slice(-2) : []).map((turn) => ({
    role: turn?.role === 'assistant' || turn?.role === 'model' ? 'assistant' : 'user',
    content: String(turn?.content || '').slice(0, 350)
  }));
  const historyChars = boundedHistory.reduce((total, turn) => total + turn.content.length, 0);
  const fixedChars =
    boundedSystemPrompt.length + String(buildUserPrompt('') || '').length + historyChars + 300;
  const contextBudget = TRANSFORMERS_MAX_INPUT_CHARS - fixedChars;
  if (contextBudget < 1200) {
    throw new Error('Prompt terlalu besar untuk diproses oleh model Hugging Face lokal.');
  }

  const boundedUserPrompt = buildUserPrompt(trimContextByChunks(contextText, contextBudget));
  if (
    boundedSystemPrompt.length +
      String(boundedUserPrompt || '').length +
      historyChars >
    TRANSFORMERS_MAX_INPUT_CHARS
  ) {
    throw new Error('Prompt terlalu besar untuk diproses oleh model Hugging Face lokal.');
  }

  return {
    systemPrompt: boundedSystemPrompt,
    userPrompt: boundedUserPrompt,
    chatHistory: boundedHistory
  };
}

function buildTransformersAnswerPrompt(context, userQuery, options = {}) {
  const standaloneQuery =
    options.standaloneQuery && options.standaloneQuery !== userQuery
      ? `Rumusan maksud: ${options.standaloneQuery}`
      : '';
  return [
    `KONTEKS PERATURAN AKTIF:\n${context}`,
    String(options.issueHint || '').slice(0, 1000),
    String(options.relationHint || '').slice(0, 1000),
    String(options.multiRegNotice || '').slice(0, 500),
    `PERTANYAAN WAJIB PAJAK:\n${userQuery}`,
    standaloneQuery,
    'Jawab dalam Bahasa Indonesia hanya berdasarkan konteks. Jangan mengarang pasal, nomor aturan, tarif, atau tanggal. Cantumkan dasar hukum dan sumber yang tersedia; jika konteks tidak cukup, nyatakan keterbatasannya.'
  ]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('\n\n');
}

async function executeProviderCompletion(
  provider,
  systemPrompt,
  userPrompt,
  chatHistory = [],
  maxTokens = 2400,
  timeoutMs = 35000,
  temperature = 0.2
) {
  const type = String(provider.type || 'gemini').toLowerCase();
  const apiKey = String(provider.apiKey || '').trim();
  const model =
    String(provider.model || '').trim() ||
    (type === 'gemini'
      ? 'gemini-2.5-flash'
      : type === TRANSFORMERS_PROVIDER_TYPE
      ? TRANSFORMERS_DEFAULT_MODEL
      : 'gpt-4o-mini');

  if (type === TRANSFORMERS_PROVIDER_TYPE) {
    const normalizedTurns = buildNormalizedTurns(chatHistory, userPrompt, false);
    const inputChars =
      String(systemPrompt || '').length +
      normalizedTurns.reduce((total, turn) => total + String(turn.content || '').length, 0);
    if (inputChars > TRANSFORMERS_MAX_INPUT_CHARS) {
      const error = new Error('Prompt terlalu besar untuk diproses oleh model Hugging Face lokal.');
      error.code = 'ERR_TRANSFORMERS_INPUT_TOO_LARGE';
      throw error;
    }
    const generator = await getTransformersPipeline('text-generation', model);
    const messages = [{ role: 'system', content: systemPrompt }, ...normalizedTurns];
    const output = await queueTransformersInference(() => {
      assertTransformersMemory(TRANSFORMERS_MIN_TEXT_INFERENCE_MEMORY);
      return generator(messages, {
        max_new_tokens: Math.max(
          1,
          Math.min(TRANSFORMERS_MAX_OUTPUT_TOKENS, Number(maxTokens) || 600)
        ),
        do_sample: temperature > 0,
        ...(temperature > 0 ? { temperature } : {}),
        return_full_text: false
      });
    });
    const result = Array.isArray(output) ? output[0] : output;
    const generatedText = result?.generated_text;
    const answer = Array.isArray(generatedText)
      ? String(
          [...generatedText]
            .reverse()
            .find((message) => message?.role === 'assistant')?.content || ''
        ).trim()
      : typeof generatedText === 'string'
      ? generatedText.trim()
      : '';
    if (!answer) throw new Error('Hugging Face Transformers mengembalikan respons kosong.');
    return {
      answer: stripThinkingTags(answer),
      provider: provider.name || 'Hugging Face Transformers',
      model,
      usage: { inputTokens: null, outputTokens: null }
    };
  }

  if (type === 'gemini') {
    if (!apiKey) throw new Error('API Key Gemini belum diisi');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const normalizedTurns = buildNormalizedTurns(chatHistory, userPrompt, true);
    const contents = normalizedTurns.map((t) => ({
      role: t.role,
      parts: [{ text: t.content }]
    }));

    const isGemini25 = /gemini-2\.5/i.test(model);
    const generationConfig = {
      temperature,
      maxOutputTokens: maxTokens
    };
    // Batasi thinking budget hanya saat jatah token cukup besar agar respons tidak terpotong
    if (isGemini25 && maxTokens >= 2048) {
      generationConfig.thinkingConfig = { thinkingBudget: 1024 };
    }

    const resp = await postJsonRequest(
      url,
      {},
      {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig
      },
      timeoutMs
    );

    const rawText = (resp.data?.candidates?.[0]?.content?.parts || [])
      .filter((p) => p && !p.thought)
      .map((p) => p.text || '')
      .join('')
      .trim();
    const text = stripThinkingTags(rawText);
    if (!text) throw new Error('Gemini mengembalikan respons kosong');
    const tokenUsage = resp.data?.usageMetadata || {};
    return {
      answer: text,
      provider: provider.name || 'Gemini',
      model,
      statusCode: resp.statusCode,
      usage: {
        inputTokens: normalizeTokenCount(tokenUsage.promptTokenCount),
        outputTokens: normalizeTokenCount(tokenUsage.candidatesTokenCount)
      }
    };
  }

  let baseUrl = String(provider.baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!baseUrl) {
    const def = AI_PROVIDERS[provider.id];
    if (def?.baseUrl) {
      baseUrl = def.baseUrl;
    } else {
      throw new Error(`Base URL belum diisi untuk provider "${provider.name || provider.id}"`);
    }
  }
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const normalizedTurns = buildNormalizedTurns(chatHistory, userPrompt, false);
  const messages = [{ role: 'system', content: systemPrompt }, ...normalizedTurns];

  const headers = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const resp = await postJsonRequest(
    endpoint,
    headers,
    { model, messages, temperature, max_tokens: maxTokens },
    timeoutMs
  );

  const choice = resp.data?.choices?.[0];
  const rawContent = choice?.message?.content;
  const rawText =
    typeof rawContent === 'string'
      ? rawContent.trim()
      : Array.isArray(rawContent)
      ? rawContent.map((p) => p?.text || '').join('').trim()
      : '';
  const text = stripThinkingTags(rawText);
  if (!text) {
    const reason =
      choice?.finish_reason === 'length'
        ? ' (token habis untuk proses reasoning; naikkan max_tokens)'
        : '';
    throw new Error(`${provider.name || provider.id} mengembalikan respons kosong${reason}`);
  }
  const tokenUsage = resp.data?.usage || {};
  return {
    answer: text,
    provider: provider.name || provider.id,
    model,
    statusCode: resp.statusCode,
    usage: {
      inputTokens: normalizeTokenCount(tokenUsage.prompt_tokens),
      outputTokens: normalizeTokenCount(tokenUsage.completion_tokens)
    }
  };
}

async function testSingleProvider(providerId, overrideConfig = {}, db = null) {
  const start = Date.now();
  const conn = db || overrideConfig.db || null;
  const rawOverrideType = overrideConfig.type ? String(overrideConfig.type).toLowerCase() : '';
  const rawOverrideBaseUrl =
    overrideConfig.baseUrl !== undefined ? overrideConfig.baseUrl : overrideConfig.base_url;
  const rawOverrideApiKey =
    overrideConfig.apiKey !== undefined ? overrideConfig.apiKey : overrideConfig.api_key;
  const overrideModel =
    overrideConfig.model !== undefined ? String(overrideConfig.model).trim() : '';

  const fallbackType = rawOverrideType
    ? normalizeProviderType(rawOverrideType)
    : providerId === 'gemini'
    ? 'gemini'
    : 'openai_compatible';

  let baseProvider = {
    id: providerId,
    name: overrideConfig.name || providerId,
    type: fallbackType,
    baseUrl:
      fallbackType === 'gemini' || fallbackType === TRANSFORMERS_PROVIDER_TYPE
        ? ''
        : String(rawOverrideBaseUrl || AI_PROVIDERS[providerId]?.baseUrl || '')
            .trim()
            .replace(/\/+$/, ''),
    apiKey: String(rawOverrideApiKey || '').trim(),
    model:
      overrideModel ||
      AI_PROVIDERS[providerId]?.defaultModel ||
      (fallbackType === 'gemini'
        ? 'gemini-2.5-flash'
        : fallbackType === TRANSFORMERS_PROVIDER_TYPE
        ? TRANSFORMERS_DEFAULT_MODEL
        : 'gpt-4o-mini')
  };

  if (conn) {
    try {
      const settings = await getGeminiSettings(conn);
      const found = settings.providersList.find((p) => p.id === providerId);
      if (found) {
        const mergedType = rawOverrideType ? normalizeProviderType(rawOverrideType) : found.type;
        baseProvider = {
          ...found,
          name: overrideConfig.name || found.name,
          type: mergedType,
          baseUrl:
            mergedType === 'gemini' || mergedType === TRANSFORMERS_PROVIDER_TYPE
              ? ''
              : rawOverrideBaseUrl !== undefined && String(rawOverrideBaseUrl).trim() !== ''
              ? String(rawOverrideBaseUrl).trim().replace(/\/+$/, '')
              : found.baseUrl || AI_PROVIDERS[found.id]?.baseUrl || '',
          apiKey:
            rawOverrideApiKey !== undefined && String(rawOverrideApiKey).trim() !== ''
              ? String(rawOverrideApiKey).trim()
              : found.apiKey,
          model: overrideModel || found.model
        };
      }
    } catch (err) {
      logRagIssue('testSingleProvider.loadSettings', err, { providerId }, 'WARN');
    }
  }

  const testPrompt =
    String(overrideConfig.prompt || '').trim() ||
    'Halo, tes koneksi API layanan informasi perpajakan.';

  try {
    const res = await executeProviderWithLoad(
      baseProvider,
      { db: conn, purpose: 'provider_test' },
      'Anda adalah asisten pengujian API. Balas singkat maksimal 25 kata dalam bahasa Indonesia.',
      testPrompt,
      [],
      600,
      25000
    );
    return {
      ok: true,
      provider: baseProvider.id,
      name: baseProvider.name,
      model: res.model,
      latencyMs: Date.now() - start,
      reply: res.answer
    };
  } catch (err) {
    logRagIssue(
      'testSingleProvider.completion',
      err,
      { providerId: baseProvider.id, model: baseProvider.model },
      'WARN'
    );
    return {
      ok: false,
      provider: baseProvider.id,
      name: baseProvider.name,
      model: baseProvider.model,
      latencyMs: Date.now() - start,
      error: err.message
    };
  }
}

async function fetchEmbeddingVector(text, settings) {
  if (!settings || settings.rag_embedding_enabled !== '1') return null;
  const model = String(settings.rag_embedding_model || '').trim();
  const providerId = String(settings.rag_embedding_provider || 'gemini').trim();
  if (!model) return null;

  try {
    if (providerId === FASTEMBED_PROVIDER_ID) {
      if (model !== FASTEMBED_DEFAULT_MODEL) {
        throw new Error(`Model FastEmbed lokal yang didukung: ${FASTEMBED_DEFAULT_MODEL}`);
      }
      return await fastEmbedLocal.createEmbedding(text);
    }

    const provider = (settings.providersList || []).find(
      (p) =>
        p.id === providerId &&
        (p.apiKey ||
          p.type === TRANSFORMERS_PROVIDER_TYPE ||
          (p.type !== 'gemini' && isLocalEndpoint(p.baseUrl)))
    );
    if (!provider) return null;

    if (provider.type === TRANSFORMERS_PROVIDER_TYPE) {
      return await createTransformersEmbedding(text, model);
    }
    if (provider.type === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:embedContent?key=${encodeURIComponent(provider.apiKey)}`;
      const res = await postJsonRequest(
        url,
        {},
        { content: { parts: [{ text: String(text || '').slice(0, 6000) }] } },
        12000
      );
      return Array.isArray(res.data?.embedding?.values) ? res.data.embedding.values : null;
    }
    const base = String(provider.baseUrl || AI_PROVIDERS[provider.id]?.baseUrl || '').replace(
      /\/+$/,
      ''
    );
    if (!base) {
      throw new Error(`Base URL embedding belum diisi untuk provider "${provider.id}"`);
    }
    const headers = {};
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const res = await postJsonRequest(
      `${base}/embeddings`,
      headers,
      { model, input: String(text || '').slice(0, 6000) },
      12000
    );
    return Array.isArray(res.data?.data?.[0]?.embedding) ? res.data.data[0].embedding : null;
  } catch (err) {
    logRagIssue('fetchEmbeddingVector', err, { providerId, model }, 'WARN');
    return null;
  }
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function isReadableText(str) {
  const clean = String(str || '').trim();
  if (clean.length < 30) return false;
  const normalChars = (
    clean.match(/[a-zA-Z0-9\s.,;:!?()\-–—/"'’“”%Rp&@+=]/g) || []
  ).length;
  const ratio = normalChars / clean.length;
  const words = clean.match(/[a-zA-Z]{3,}/g) || [];
  return ratio >= 0.8 && words.length >= 4;
}

function guessTopicFromFilename(filename) {
  const f = String(filename || '').toLowerCase();
  if (f.includes('kep-239') || f.includes('kep239') || f.includes('pmk-71') || f.includes('pmk71')) {
    return 'psa_kep239';
  }
  if (f.includes('per-') || f.includes('per_') || f.includes('dirjen')) return 'per_dirjen';
  if (f.includes('pp-') || f.includes('pp_') || f.includes('pemerintah')) return 'pp_pajak';
  if (f.includes('uu-') || f.includes('uu_') || f.includes('kup') || f.includes('hpp')) return 'uu_kup_hpp';
  if (f.includes('se-') || f.includes('se_') || f.includes('edaran')) return 'se_dirjen';
  if (f.includes('pmk')) return 'pmk_umum';
  return 'general';
}

function normalizeExtractedPageText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractFallbackPdfStrings(buffer) {
  const raw = buffer.toString('latin1');
  if (/\/FlateDecode\b/.test(raw)) {
    const pageMatches = raw.match(/\/Type\s*\/Page\b/g) || [];
    return {
      text: '',
      pageTexts: [],
      pageBreakdown: [],
      totalPages: Math.max(1, pageMatches.length),
      extractor: 'fallback-skipped-compressed'
    };
  }

  const matches = raw.match(/\(([^()\\]{3,})\)/g) || [];
  const cleaned = matches
    .map((m) => m.slice(1, -1).replace(/[^\x20-\x7E\n]/g, ' ').trim())
    .filter((s) => isReadableText(s));
  const pageMatches = raw.match(/\/Type\s*\/Page\b/g) || [];
  const totalPages = Math.max(1, pageMatches.length);
  const fullText = cleaned.join(' ');
  return {
    text: isReadableText(fullText) ? fullText : '',
    pageTexts: [],
    pageBreakdown: [],
    totalPages,
    extractor: 'fallback-literal'
  };
}

async function extractPdfContent(fullPath) {
  const buffer = fs.readFileSync(fullPath);

  // Dukungan pdf-parse v2.x (class PDFParse) — pertahankan \n agar pemotong BAB/Pasal bekerja
  if (PDFParseClass) {
    const parser = new PDFParseClass({ data: new Uint8Array(buffer) });
    try {
      const parsed = await parser.getText();
      const totalPages = Math.max(1, Number(parsed?.total) || 1);
      const rawPages = Array.isArray(parsed?.pages) ? parsed.pages : [];

      const pageTexts = rawPages.map((p) => normalizeExtractedPageText(p?.text || ''));

      const pageBreakdown = pageTexts.map((txt, idx) => ({
        page: Number(rawPages[idx]?.num) || idx + 1,
        chars: txt.length,
        hasText: txt.length >= 30 && isReadableText(txt)
      }));

      const readablePages = pageBreakdown.filter((p) => p.hasText).length;
      const combinedText =
        pageTexts.filter(Boolean).join('\n\n') || normalizeExtractedPageText(parsed?.text || '');

      const readabilityPercent =
        pageBreakdown.length > 0
          ? Math.min(100, Math.round((readablePages / totalPages) * 100))
          : isReadableText(combinedText)
          ? 100
          : 0;

      return {
        text: readabilityPercent > 0 ? combinedText : '',
        pageTexts: readablePages > 0 ? pageTexts : [],
        pageBreakdown,
        totalPages,
        readablePages: readablePages || (readabilityPercent > 0 ? totalPages : 0),
        readabilityPercent,
        extractor: 'pdf-parse-v2'
      };
    } finally {
      if (typeof parser.destroy === 'function') {
        await parser.destroy().catch((err) => {
          logRagIssue(
            'extractPdfContent.parserDestroy',
            err,
            { file: path.basename(fullPath) },
            'WARN'
          );
        });
      }
    }
  }

  // Dukungan pdf-parse v1.x (function) — pertahankan EOL per baris
  if (pdfParseLegacyFn) {
    const pageTexts = [];
    const parsed = await pdfParseLegacyFn(buffer, {
      pagerender: (pageData) =>
        pageData.getTextContent().then((tc) => {
          let str = '';
          for (const it of tc.items || []) {
            str += it.str + (it.hasEOL ? '\n' : ' ');
          }
          const clean = normalizeExtractedPageText(str);
          pageTexts.push(clean);
          return clean;
        })
    });

    const totalPages = Math.max(1, parsed.numpages || pageTexts.length || 1);
    const pageBreakdown = pageTexts.map((txt, idx) => ({
      page: idx + 1,
      chars: txt.length,
      hasText: txt.length >= 30 && isReadableText(txt)
    }));
    const readablePages = pageBreakdown.filter((p) => p.hasText).length;
    const readabilityPercent = Math.min(100, Math.round((readablePages / totalPages) * 100));

    return {
      text: parsed.text || pageTexts.join('\n\n'),
      pageTexts,
      pageBreakdown,
      totalPages,
      readablePages,
      readabilityPercent,
      extractor: 'pdf-parse'
    };
  }

  const fb = extractFallbackPdfStrings(buffer);
  const hasText = fb.text.trim().length >= 80;
  return {
    text: fb.text,
    pageTexts: fb.pageTexts,
    pageBreakdown: fb.pageBreakdown,
    totalPages: fb.totalPages,
    readablePages: hasText ? fb.totalPages : 0,
    readabilityPercent: hasText ? 75 : 0,
    extractor: fb.extractor
  };
}

function chunkText(text, chunkSize = 2200, overlap = 350) {
  const clean = normalizeExtractedPageText(text);
  if (!clean) return [];
  const chunks = [];
  let start = 0;
  let lastHeading = '';
  while (start < clean.length) {
    let end = Math.min(start + chunkSize, clean.length);
    if (end < clean.length) {
      const windowStart = start + Math.floor(chunkSize * 0.55);
      const slice = clean.slice(windowStart, end);
      const legalMatches = Array.from(
        slice.matchAll(/(?:^|\n)(?=(?:BAB\s+[IVXLC]+|Pasal\s+(?:I\s+)?\d+[A-Z]?|Pasal\s+[A-Z]+)\b)/gi)
      );
      if (legalMatches.length > 0) {
        const latest = legalMatches[legalMatches.length - 1];
        const boundary = windowStart + latest.index;
        if (boundary > start + chunkSize * 0.55) end = boundary;
      } else {
        const lastPeriod = clean.lastIndexOf('.', end);
        const lastNewline = clean.lastIndexOf('\n', end);
        const cut = Math.max(lastPeriod, lastNewline);
        if (cut > windowStart) end = cut + 1;
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece.length > 30) {
      const headings = piece.match(/(?:BAB\s+[IVXLC]+[^\n]{0,50}|Pasal\s+\d+[A-Z]?)/gi);
      const currentHeading = headings ? headings[headings.length - 1].trim() : lastHeading;
      if (headings) lastHeading = currentHeading;
      chunks.push({ text: piece, heading: currentHeading, charLength: piece.length });
    }
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

function chunkPagesLegalAware(pageTexts, chunkSize = 2200, overlap = 350, pageNumbers = []) {
  if (!Array.isArray(pageTexts) || pageTexts.length === 0) return [];

  let combined = '';
  const pageSpans = [];
  for (let i = 0; i < pageTexts.length; i++) {
    const pText = normalizeExtractedPageText(pageTexts[i] || '');
    if (!pText) continue;
    const startOffset = combined.length;
    combined += (combined ? '\n\n' : '') + pText;
    const endOffset = combined.length;
    const pageNo = Number(pageNumbers[i]) || i + 1;
    pageSpans.push({ page: pageNo, startOffset, endOffset });
  }
  if (!combined) return [];

  const results = [];
  let start = 0;
  let lastHeading = '';

  while (start < combined.length) {
    let end = Math.min(start + chunkSize, combined.length);
    if (end < combined.length) {
      const windowStart = start + Math.floor(chunkSize * 0.55);
      const slice = combined.slice(windowStart, end);

      const legalMatches = Array.from(
        slice.matchAll(/(?:^|\n)(?=(?:BAB\s+[IVXLC]+|Pasal\s+(?:I\s+)?\d+[A-Z]?|Pasal\s+[A-Z]+)\b)/gi)
      );
      if (legalMatches.length > 0) {
        const latest = legalMatches[legalMatches.length - 1];
        const boundary = windowStart + latest.index;
        if (boundary > start + chunkSize * 0.55) end = boundary;
      } else {
        const lastPeriod = combined.lastIndexOf('.', end);
        const lastNewline = combined.lastIndexOf('\n', end);
        const cut = Math.max(lastPeriod, lastNewline);
        if (cut > windowStart) end = cut + 1;
      }
    }

    const piece = combined.slice(start, end).trim();
    if (piece.length > 30) {
      const headings = piece.match(/(?:BAB\s+[IVXLC]+[^\n]{0,50}|Pasal\s+\d+[A-Z]?)/gi);
      const currentHeading = headings ? headings[headings.length - 1].trim() : lastHeading;
      if (headings) lastHeading = currentHeading;

      const overlappingPages = pageSpans.filter(
        (sp) => sp.endOffset > start && sp.startOffset < end
      );
      let pageRange = '-';
      if (overlappingPages.length === 1) {
        pageRange = `Hlm ${overlappingPages[0].page}`;
      } else if (overlappingPages.length > 1) {
        pageRange = `Hlm ${overlappingPages[0].page}-${overlappingPages[overlappingPages.length - 1].page}`;
      }
      results.push({
        text: piece,
        heading: currentHeading,
        pageRange,
        charLength: piece.length
      });
    }
    if (end >= combined.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return results;
}

function readCacheFile() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = fs.readFileSync(CACHE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.files) {
        return parsed;
      }
    }
  } catch (err) {
    logRagIssue('readCacheFile', err, { cacheFile: path.basename(CACHE_FILE) });
  }
  return { version: CACHE_VERSION, indexedAt: null, files: {} };
}

function writeCacheFile(cacheData) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cacheData, null, 2), 'utf8');
  } catch (err) {
    logRagIssue('writeCacheFile', err, { cacheFile: path.basename(CACHE_FILE) });
  }
}

function clearFileCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      fs.unlinkSync(CACHE_FILE);
    }
  } catch (err) {
    logRagIssue('clearFileCache', err, { cacheFile: path.basename(CACHE_FILE) });
  }
  multiTopicPdfIndex = new Map();
  regulationGraph = { docs: {}, revCitedBy: {} };
  bm25Stats = { avgDocLen: 120, idfMap: new Map() };
}

function rebuildMultiTopicPdfIndex(cacheData) {
  const nextIndex = new Map();
  const docsMeta = {};
  const revCitedBy = {};
  const revSeen = new Set();
  const df = new Map();
  let totalDocLen = 0;
  let totalChunks = 0;

  for (const [filename, fileObj] of Object.entries(cacheData.files || {})) {
    const tCode = fileObj.topicCode || 'general';
    if (!nextIndex.has(tCode)) {
      nextIndex.set(tCode, []);
    }

    const chunks = Array.isArray(fileObj.chunks) ? fileObj.chunks : [];
    const firstTxt = typeof chunks[0] === 'string' ? chunks[0] : chunks[0]?.text || '';
    const identity = fileObj.identity || parseDocIdentity(filename, firstTxt);
    const ownCodes = identity.primaryCode ? [identity.primaryCode] : identity.allCodes;
    const relations =
      fileObj.relations ||
      extractLegalRelationsFromText(
        getRegulationRelationshipScanText(
          chunks
            .map((chunk) => (typeof chunk === 'string' ? chunk : String(chunk?.text || '')))
            .join('\n')
        ),
        ownCodes
      );

    docsMeta[filename] = {
      filename,
      topicCode: tCode,
      identity,
      relations
    };

    const addRevEdge = (targetCode, relType) => {
      if (!targetCode) return;
      const key = `${targetCode}|${filename}|${relType}`;
      if (revSeen.has(key)) return;
      revSeen.add(key);
      if (!revCitedBy[targetCode]) revCitedBy[targetCode] = [];
      const targetPasals =
        relType === 'amends'
          ? relations.amendedPasals?.[targetCode] || []
          : relType === 'partialRevokes'
            ? relations.partialRevokes?.[targetCode] || []
            : [];
      revCitedBy[targetCode].push({
        byFile: filename,
        byCodes: identity.allCodes,
        byYear: identity.year,
        relType,
        targetPasals
      });
    };

    // Hindari slide/ringkasan multi-aturan dianggap sebagai dokumen pencabut/pengubah/pelaksana resmi
    if (identity.primaryCode && !identity.isSummaryOrSlide) {
      (relations.revokes || []).forEach((c) => addRevEdge(c, 'revokes'));
      (relations.amends || []).forEach((c) => addRevEdge(c, 'amends'));
      Object.keys(relations.partialRevokes || {}).forEach((c) =>
        addRevEdge(c, 'partialRevokes')
      );
      (relations.implements || []).forEach((c) => addRevEdge(c, 'implements'));
    }
    (relations.references || []).forEach((c) => addRevEdge(c, 'references'));

    chunks.forEach((ch, idx) => {
      const text = typeof ch === 'string' ? ch : ch.text || '';
      const pageRange = typeof ch === 'object' && ch.pageRange ? ch.pageRange : '';
      const heading = typeof ch === 'object' && ch.heading ? ch.heading : '';
      const embedding =
        typeof ch === 'object' && Array.isArray(ch.embedding) ? ch.embedding : null;
      if (!text) return;

      const amendmentTargets = Object.entries(relations.amendedPasals || {}).map(
        ([code, pasals]) => ({ code, pasals })
      );
      const targetTerms = amendmentTargets
        .flatMap((target) => [target.code, ...(target.pasals || [])])
        .join(' ');
      const contextHeader = `${filename.replace(/[_]+/g, ' ')} ${identity.allCodes.join(' ')} ${heading} ${targetTerms}`;
      const tokensArr = normalizeTokens(`${contextHeader} ${text}`, true);
      const tokenSet = new Set(tokensArr);

      const tf = new Map();
      for (const t of tokensArr) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tokenSet) df.set(t, (df.get(t) || 0) + 1);

      const docLen = Math.max(1, tokensArr.length);
      totalDocLen += docLen;
      totalChunks++;

      const chunkRel = extractLegalRelationsFromText(
        text,
        identity.primaryCode ? [identity.primaryCode] : identity.allCodes
      );
      nextIndex.get(tCode).push({
        filename,
        chunkIdx: idx,
        pageRange,
        heading,
        topicCode: tCode,
        identity,
        chunkRefs: Array.from(
          new Set([...chunkRel.references, ...Object.keys(relations.amendedPasals || {})])
        ),
        amendmentTargets,
        isStatusClause: isStatusClauseChunk(text),
        text,
        textLower: text.toLowerCase(),
        tokens: tokenSet,
        tf,
        docLen,
        bigrams: buildNgrams(tokensArr, 2),
        trigrams: buildNgrams(tokensArr, 3),
        embedding
      });
    });
  }

  const N = Math.max(1, totalChunks);
  const idfMap = new Map();
  for (const [tok, count] of df.entries()) {
    idfMap.set(tok, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
  }

  multiTopicPdfIndex = nextIndex;
  regulationGraph = { docs: docsMeta, revCitedBy };
  bm25Stats = { avgDocLen: totalDocLen / N, idfMap };
}

function buildRegulationRelationshipSummary(cacheData) {
  const entries = Object.entries(cacheData?.files || {});
  const documents = entries.map(([filename, fileObj]) => {
    const chunks = Array.isArray(fileObj?.chunks) ? fileObj.chunks : [];
    const firstText = typeof chunks[0] === 'string' ? chunks[0] : chunks[0]?.text || '';
    const identity = fileObj?.identity || parseDocIdentity(filename, firstText);
    const ownCodes = identity.primaryCode ? [identity.primaryCode] : identity.allCodes;
    const relations =
      fileObj?.relations ||
      extractLegalRelationsFromText(
        getRegulationRelationshipScanText(
          chunks
            .map((chunk) => (typeof chunk === 'string' ? chunk : String(chunk?.text || '')))
            .join('\n')
        ),
        ownCodes
      );
    return {
      filename,
      fileObj,
      chunks,
      identity,
      relations,
      code: identity.primaryCode || identity.allCodes?.[0] || ''
    };
  });
  const filesByCode = new Map();
  for (const document of documents) {
    if (!document.code) continue;
    if (!filesByCode.has(document.code)) filesByCode.set(document.code, []);
    filesByCode.get(document.code).push(document.filename);
  }

  const relationDefinitions = [
    { type: 'amends', targets: (r) => r.amends || [] },
    { type: 'revokes', targets: (r) => r.revokes || [] },
    {
      type: 'partialRevokes',
      targets: (r) => Object.keys(r.partialRevokes || {})
    },
    { type: 'implements', targets: (r) => r.implements || [] },
    { type: 'references', targets: (r) => r.references || [] }
  ];
  const relationLabels = {
    amends: 'Mengubah',
    revokes: 'Mencabut',
    partialRevokes: 'Mencabut sebagian',
    implements: 'Melaksanakan',
    references: 'Rujukan umum'
  };
  const edges = [];
  const seenEdges = new Set();
  const findEvidence = (document, relationType, targetCode) => {
    for (const chunk of document.chunks) {
      const text = typeof chunk === 'string' ? chunk : String(chunk?.text || '');
      const sentences = text
        .split(/(?<=[.;])\s+|\n+/)
        .map((sentence) => sentence.trim())
        .filter(Boolean);
      for (const sentence of sentences) {
        const found = extractLegalRelationsFromText(
          sentence,
          document.identity.primaryCode
            ? [document.identity.primaryCode]
            : document.identity.allCodes
        );
        const targets =
          relationType === 'partialRevokes'
            ? Object.keys(found.partialRevokes || {})
            : found[relationType] || [];
        if (!targets.includes(targetCode)) continue;
        return {
          pageRange: typeof chunk === 'object' ? String(chunk.pageRange || '') : '',
          text: sentence.slice(0, 500)
        };
      }
      if (relationType === 'partialRevokes' || relationType === 'amends') {
        const expectedPasals =
          relationType === 'partialRevokes'
            ? document.relations.partialRevokes?.[targetCode] || []
            : document.relations.amendedPasals?.[targetCode] || [];
        const codes = extractCanonicalRegCodes(text);
        const pasals = extractArticleNumbers(text);
        const hasRelevantEvidence =
          relationType === 'amends'
            ? /\b(?:perubahan\s+(?:atas|terhadap)|diubah|mengubah)\b/i.test(text)
            : expectedPasals.some((pasal) => pasals.includes(pasal));
        if (codes.includes(targetCode) && hasRelevantEvidence) {
          const [, number, year] = targetCode.split('-');
          const targetReference = new RegExp(
            `\\b${number}\\s*[\\/j]\\s*pmk(?:\\.\\d{1,3})?[\\/j]\\s*${year}\\b`,
            'i'
          );
          const matchIndex = text.search(targetReference);
          const start = matchIndex >= 0 ? Math.max(0, matchIndex - 220) : 0;
          return {
            pageRange: typeof chunk === 'object' ? String(chunk.pageRange || '') : '',
            text: text.slice(start, start + 500).trim()
          };
        }
      }
    }
    return { pageRange: '', text: '' };
  };

  for (const document of documents) {
    if (!document.code) continue;
    for (const definition of relationDefinitions) {
      if (document.identity.isSummaryOrSlide && definition.type !== 'references') continue;
      for (const targetCode of definition.targets(document.relations)) {
        if (!targetCode || targetCode === document.code) continue;
        const targetFiles = filesByCode.get(targetCode) || [];
        if (targetFiles.length === 0) continue;
        const edgeKey = `${document.code}|${targetCode}|${definition.type}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        const evidence = findEvidence(document, definition.type, targetCode);
        const [sourceType, sourceNumberRaw, sourceYearRaw] = document.code.split('-');
        const pasals =
          definition.type === 'amends'
            ? document.relations.amendedPasals?.[targetCode] || []
            : definition.type === 'partialRevokes'
              ? document.relations.partialRevokes?.[targetCode] || []
              : [];
        edges.push({
          sourceCode: document.code,
          sourceFile: document.filename,
          sourceType,
          sourceNumber: Number(sourceNumberRaw) || 0,
          sourceYear: Number(sourceYearRaw) || 0,
          targetCode,
          targetFiles,
          relation: definition.type,
          relationLabel: relationLabels[definition.type],
          targetPasals: pasals,
          pageRange: evidence.pageRange,
          evidence: evidence.text,
          reviewRecommended: definition.type !== 'references'
        });
      }
    }
  }

  const connectedFiles = new Set();
  for (const edge of edges) {
    connectedFiles.add(edge.sourceFile);
    edge.targetFiles.forEach((filename) => connectedFiles.add(filename));
  }
  const documentsWithoutDetectedRelationship = documents
    .filter((document) => !connectedFiles.has(document.filename))
    .map((document) => ({
      filename: document.filename,
      regulationCode: document.code,
      readabilityPercent: Number(document.fileObj?.readabilityPercent || 0),
      warning: String(document.fileObj?.warning || '')
    }));
  const historiesByTarget = new Map();
  for (const edge of edges) {
    if (!['amends', 'revokes', 'partialRevokes'].includes(edge.relation)) continue;
    if (!historiesByTarget.has(edge.targetCode)) {
      historiesByTarget.set(edge.targetCode, {
        targetCode: edge.targetCode,
        targetFiles: edge.targetFiles,
        events: []
      });
    }
    const history = historiesByTarget.get(edge.targetCode);
    if (
      history.events.some(
        (event) => event.sourceCode === edge.sourceCode && event.relation === edge.relation
      )
    ) {
      continue;
    }
    history.events.push({
      sourceCode: edge.sourceCode,
      sourceFile: edge.sourceFile,
      sourceYear: edge.sourceYear,
      sourceNumber: edge.sourceNumber,
      relation: edge.relation,
      relationLabel: edge.relationLabel,
      targetPasals: edge.targetPasals,
      pageRange: edge.pageRange,
      evidence: edge.evidence
    });
  }
  const histories = Array.from(historiesByTarget.values())
    .map((history) => {
      history.events.sort(
        (a, b) =>
          a.sourceYear - b.sourceYear ||
          a.sourceNumber - b.sourceNumber ||
          a.sourceCode.localeCompare(b.sourceCode)
      );
      return {
        ...history,
        hasMultipleUpdates: history.events.length > 1,
        sameYearOrderUncertain: history.events.some(
          (event, index) =>
            index > 0 &&
            event.sourceYear > 0 &&
            event.sourceYear === history.events[index - 1].sourceYear
        )
      };
    })
    .sort((a, b) => a.targetCode.localeCompare(b.targetCode));

  return {
    totalDocuments: documents.length,
    totalEdges: edges.length,
    totalAmendments: edges.filter((edge) => edge.relation === 'amends').length,
    totalRevocations: edges.filter(
      (edge) => edge.relation === 'revokes' || edge.relation === 'partialRevokes'
    ).length,
    edges,
    histories,
    documentsWithoutDetectedRelationship
  };
}

function getRegulationRelationshipSummary() {
  return buildRegulationRelationshipSummary(readCacheFile());
}

async function getDbPdfTopicMapping(db) {
  if (!db) return {};
  try {
    const [rows] = await db.query(
      "SELECT setting_value FROM chatbot_settings WHERE setting_key = 'pdf_topic_mapping' LIMIT 1"
    );
    if (rows.length && rows[0].setting_value) {
      const parsed = JSON.parse(rows[0].setting_value);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    logRagIssue('getDbPdfTopicMapping', err);
  }
  return {};
}

async function saveDbPdfTopicMapping(db, mapping) {
  if (!db) return;
  await db.query(
    `INSERT INTO chatbot_settings (setting_key, setting_value)
     VALUES ('pdf_topic_mapping', ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [JSON.stringify(mapping || {})]
  );
}

async function indexAllPdfs(db = null, options = {}) {
  const force = Boolean(options.force);
  const targetFile = options.targetFile ? path.basename(String(options.targetFile)) : null;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  if (!fs.existsSync(PDF_DIR)) {
    fs.mkdirSync(PDF_DIR, { recursive: true });
  }

  let settings = null;
  if (db) {
    try {
      settings = await getGeminiSettings(db);
    } catch (err) {
      logRagIssue('indexAllPdfs.getGeminiSettings', err, null, 'WARN');
    }
  }

  const cache =
    force && !targetFile ? { version: CACHE_VERSION, indexedAt: null, files: {} } : readCacheFile();
  const dbMapping = await getDbPdfTopicMapping(db);
  let mappingChanged = false;

  const diskFiles = fs.readdirSync(PDF_DIR).filter((fn) => fn.toLowerCase().endsWith('.pdf'));
  for (const cachedName of Object.keys(cache.files)) {
    if (!diskFiles.includes(cachedName)) {
      delete cache.files[cachedName];
    }
  }
  if (!targetFile) {
    for (const mappedName of Object.keys(dbMapping)) {
      if (!diskFiles.includes(mappedName)) {
        delete dbMapping[mappedName];
        mappingChanged = true;
      }
    }
  }

  const embEnabled = Boolean(
    settings && settings.rag_embedding_enabled === '1' && settings.rag_embedding_model
  );
  const embeddingSignature = embEnabled
    ? `${settings.rag_embedding_provider || 'gemini'}:${settings.rag_embedding_model}`
    : '';
  const hasRealPdfParser = Boolean(PDFParseClass || pdfParseLegacyFn);
  const filesToProcess = diskFiles.filter((filename) => !targetFile || filename === targetFile);
  let processedFiles = 0;
  onProgress({ stage: 'indexing', current: 0, total: filesToProcess.length });

  for (const filename of diskFiles) {
    if (targetFile && filename !== targetFile) continue;

    const fullPath = path.join(PDF_DIR, filename);
    const stat = fs.statSync(fullPath);
    const existing = cache.files[filename];
    const assignedTopic =
      dbMapping[filename] || (existing && existing.topicCode) || guessTopicFromFilename(filename);

    if (!dbMapping[filename]) {
      dbMapping[filename] = assignedTopic;
      mappingChanged = true;
    }

    // Re-index otomatis jika sebelumnya memakai parser fallback namun kini pdf-parse v1/v2 tersedia
    const upgradedFromFallback =
      hasRealPdfParser &&
      existing &&
      String(existing.extractor || '').startsWith('fallback');

    const needsParse =
      force ||
      !existing ||
      upgradedFromFallback ||
      existing.cacheVersion !== CACHE_VERSION ||
      existing.mtimeMs !== stat.mtimeMs ||
      existing.size !== stat.size ||
      Boolean(existing.indexError) ||
      !Array.isArray(existing.chunks);

    if (needsParse) {
      try {
        onProgress({
          stage: 'reading',
          current: processedFiles + 1,
          total: filesToProcess.length,
          filename
        });
        const extracted = await extractPdfContent(fullPath);
        const pageNumbers = (extracted.pageBreakdown || []).map((p) => p.page);
        const rangedChunks =
          extracted.pageTexts && extracted.pageTexts.length > 0
            ? chunkPagesLegalAware(extracted.pageTexts, 2200, 350, pageNumbers)
            : chunkText(extracted.text, 2200, 350).map((item) => ({
                text: item.text,
                heading: item.heading || '',
                pageRange: `Hlm 1-${extracted.totalPages}`,
                charLength: item.charLength
              }));

        const oldHashToEmb = new Map();
        if (
          existing &&
          existing.embeddingSignature === embeddingSignature &&
          Array.isArray(existing.chunks)
        ) {
          for (const oc of existing.chunks) {
            if (oc && oc.textHash && Array.isArray(oc.embedding)) {
              oldHashToEmb.set(oc.textHash, oc.embedding);
            }
          }
        }

        const chunks = [];
        for (let idx = 0; idx < rangedChunks.length; idx++) {
          const item = rangedChunks[idx];
          const textHash = computeTextHash(item.text);
          let embedding = oldHashToEmb.get(textHash) || null;
          if (!embedding && embEnabled) {
            const embInput = `${filename.replace(/[_]+/g, ' ')} ${item.heading || ''}\n${item.text}`;
            embedding = await fetchEmbeddingVector(embInput, settings);
          }
          chunks.push({
            index: idx + 1,
            id: `${filename}#chunk_${idx + 1}`,
            pageRange: item.pageRange,
            heading: item.heading || '',
            charLength: item.charLength,
            textHash,
            ...(embedding ? { embedding } : {}),
            text: item.text
          });
          onProgress({
            stage: 'chunking',
            current: processedFiles + 1,
            total: filesToProcess.length,
            filename,
            chunkCurrent: idx + 1,
            chunkTotal: rangedChunks.length
          });
        }

        const identity = parseDocIdentity(filename, extracted.text.slice(0, 4000));
        const relations = extractLegalRelationsFromText(
          getRegulationRelationshipScanText(chunks.map((chunk) => chunk.text).join('\n')),
          identity.primaryCode ? [identity.primaryCode] : identity.allCodes
        );

        const warning =
          extracted.readabilityPercent === 0 || chunks.length === 0
            ? 'Teks PDF kosong/hasil scan gambar (membutuhkan OCR)'
            : extracted.readabilityPercent < 100
            ? `Sebagian halaman (${extracted.readablePages}/${extracted.totalPages} hlm) terbaca; sisanya kemungkinan hasil scan gambar`
            : '';

        cache.files[filename] = {
          cacheVersion: CACHE_VERSION,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          topicCode: assignedTopic,
          extractor: extracted.extractor,
          totalPages: extracted.totalPages,
          readablePages: extracted.readablePages,
          readabilityPercent: extracted.readabilityPercent,
          pageBreakdown: extracted.pageBreakdown || [],
          totalChars: extracted.text.length,
          chunkCount: chunks.length,
          warning,
          identity,
          relations,
          embeddingSignature: embEnabled
            ? embeddingSignature
            : existing?.embeddingSignature || '',
          chunks
        };

        logger(
          `[PDF INDEX] ${filename} -> ${chunks.length} chunks (${extracted.readabilityPercent}%, topic=${assignedTopic}, kode=${identity.primaryCode || '-'})`
        );
      } catch (err) {
        logRagIssue('indexAllPdfs.parseFile', err, { filename });
        logger(`[PDF INDEX ERROR] ${filename}: ${err.message}`);
        const failedEntry = cache.files[filename] || {
          topicCode: assignedTopic,
          chunks: [],
          chunkCount: 0
        };
        failedEntry.chunks = [];
        failedEntry.chunkCount = 0;
        failedEntry.indexError = true;
        cache.files[filename] = failedEntry;
        onProgress({
          stage: 'file-failed',
          current: processedFiles + 1,
          total: filesToProcess.length,
          filename
        });
      }
    } else if (existing) {
      existing.topicCode = assignedTopic;
      if (embEnabled) {
        const embeddingModelChanged = existing.embeddingSignature !== embeddingSignature;
        const chunks = Array.isArray(existing.chunks) ? existing.chunks : [];
        for (const chunk of chunks) {
          if (!chunk || typeof chunk !== 'object' || !chunk.text) continue;
          if (!embeddingModelChanged && Array.isArray(chunk.embedding)) continue;
          const embInput = `${filename.replace(/[_]+/g, ' ')} ${chunk.heading || ''}\n${chunk.text}`;
          const embedding = await fetchEmbeddingVector(embInput, settings);
          if (embedding) chunk.embedding = embedding;
          else delete chunk.embedding;
        }
        existing.embeddingSignature = embeddingSignature;
        existing.chunks = chunks;
      }
    }

    processedFiles += 1;
    onProgress({
      stage: 'indexing',
      current: processedFiles,
      total: filesToProcess.length,
      filename
    });
  }

  cache.version = CACHE_VERSION;
  cache.indexedAt = getWibNowString();
  writeCacheFile(cache);
  if (mappingChanged && db) {
    await saveDbPdfTopicMapping(db, dbMapping);
  }
  rebuildMultiTopicPdfIndex(cache);
  return getPdfIndexStatus();
}

async function setPdfTopicMapping(db, filename, topicCode) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName || !safeName.toLowerCase().endsWith('.pdf')) {
    throw new Error('Nama file PDF tidak valid');
  }
  const cleanTopic = String(topicCode || 'general').trim() || 'general';
  const dbMapping = await getDbPdfTopicMapping(db);
  dbMapping[safeName] = cleanTopic;
  await saveDbPdfTopicMapping(db, dbMapping);

  const cache = readCacheFile();
  if (cache.files[safeName]) {
    cache.files[safeName].topicCode = cleanTopic;
    writeCacheFile(cache);
  }
  rebuildMultiTopicPdfIndex(cache);
}

async function deletePdfFile(db, filename) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName || !safeName.toLowerCase().endsWith('.pdf')) {
    throw new Error('Nama file PDF tidak valid');
  }
  const fullPath = path.join(PDF_DIR, safeName);
  if (fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
  }
  const dbMapping = await getDbPdfTopicMapping(db);
  if (dbMapping[safeName]) {
    delete dbMapping[safeName];
    await saveDbPdfTopicMapping(db, dbMapping);
  }
  const cache = readCacheFile();
  if (cache.files[safeName]) {
    delete cache.files[safeName];
    writeCacheFile(cache);
  }
  rebuildMultiTopicPdfIndex(cache);
}

function listPdfFiles() {
  if (!fs.existsSync(PDF_DIR)) return [];
  const cache = readCacheFile();
  const diskFiles = fs.readdirSync(PDF_DIR).filter((fn) => fn.toLowerCase().endsWith('.pdf'));

  return diskFiles.map((filename) => {
    const stat = fs.statSync(path.join(PDF_DIR, filename));
    const entry = cache.files[filename] || null;
    const sizeKb = Math.max(1, Math.round(stat.size / 1024));
    const totalPages = entry?.totalPages || 0;
    const chunks = Array.isArray(entry?.chunks) ? entry.chunks : [];
    const indexFresh = Boolean(
      entry &&
        !entry.indexError &&
        entry.cacheVersion === CACHE_VERSION &&
        entry.mtimeMs === stat.mtimeMs &&
        entry.size === stat.size
    );
    const chunkingComplete =
      indexFresh && chunks.length > 0 && Number(entry.chunkCount) === chunks.length;
    return {
      name: filename,
      filename,
      sizeKb,
      sizeKB: sizeKb,
      topicCode: entry?.topicCode || guessTopicFromFilename(filename),
      indexed: Boolean(indexFresh && Array.isArray(entry.chunks)),
      chunkingPercent: chunkingComplete ? 100 : 0,
      chunkingStatus: chunkingComplete
        ? 'success'
        : entry?.indexError || (indexFresh && chunks.length === 0)
          ? 'failed'
          : indexFresh && Number(entry.chunkCount) !== chunks.length
            ? 'failed'
          : 'pending',
      extractor:
        entry?.extractor ||
        (PDFParseClass ? 'pdf-parse-v2' : pdfParseLegacyFn ? 'pdf-parse' : 'fallback'),
      totalPages,
      numPages: totalPages,
      readablePages: entry?.readablePages || 0,
      readabilityPercent: entry?.readabilityPercent || 0,
      totalChars: entry?.totalChars || 0,
      chunkCount: chunks.length,
      warning: entry?.warning || ''
    };
  });
}

function getPdfIndexStatus() {
  const cache = readCacheFile();
  const files = listPdfFiles();
  const indexedFiles = files.filter((f) => f.indexed);
  const totalChunks = indexedFiles.reduce((acc, f) => acc + (f.chunkCount || 0), 0);
  const avgReadability =
    indexedFiles.length > 0
      ? Math.round(
          indexedFiles.reduce((acc, f) => acc + (f.readabilityPercent || 0), 0) /
            indexedFiles.length
        )
      : 0;

  return {
    hasPdfParse: Boolean(PDFParseClass || pdfParseLegacyFn),
    totalFiles: files.length,
    indexedFilesCount: indexedFiles.length,
    avgReadability,
    totalChunks,
    indexedAt: cache.indexedAt || null,
    files
  };
}

function getFileChunks(filename) {
  const safeName = path.basename(String(filename || ''));
  const cache = readCacheFile();
  const entry = cache.files[safeName] || null;
  if (!entry) {
    return { meta: null, chunks: [] };
  }

  const rawChunks = Array.isArray(entry.chunks) ? entry.chunks : [];
  const chunks = rawChunks.map((ch, idx) => {
    if (typeof ch === 'string') {
      return {
        index: idx + 1,
        id: `${safeName}#chunk_${idx + 1}`,
        pageRange: '-',
        heading: '',
        charLength: ch.length,
        text: ch
      };
    }
    const txt = String(ch.text || '');
    return {
      index: ch.index || idx + 1,
      id: ch.id || `${safeName}#chunk_${idx + 1}`,
      pageRange: ch.pageRange || '-',
      heading: ch.heading || '',
      charLength: ch.charLength || txt.length,
      text: txt
    };
  });

  const readabilityPercent = Number(entry.readabilityPercent || 0);
  const completenessStatus =
    readabilityPercent >= 100 && chunks.length > 0 ? 'COMPLETE' : 'PARTIAL';

  return {
    meta: {
      filename: safeName,
      topicCode: entry.topicCode || 'general',
      extractor:
        entry.extractor ||
        (PDFParseClass ? 'pdf-parse-v2' : pdfParseLegacyFn ? 'pdf-parse' : 'fallback'),
      completenessStatus,
      readabilityPercent,
      readablePages: Number(entry.readablePages || 0),
      totalPages: Number(entry.totalPages || 0),
      totalChars: Number(entry.totalChars || 0),
      pageBreakdown: Array.isArray(entry.pageBreakdown) ? entry.pageBreakdown : [],
      warning: entry.warning || '',
      identity: entry.identity || null,
      relations: entry.relations || null
    },
    chunks
  };
}

function isAiLearnedKbRow(row) {
  const cat = String(row?.category || '');
  const intent = String(row?.intent || '');
  return (
    cat.startsWith('ai_learned_') ||
    intent.startsWith('ai_learned_') ||
    cat.startsWith('ai_review_') ||
    intent.startsWith('ai_review_')
  );
}

function detectTopicBoostFromQuery(queryLower, activeTopicMap) {
  let bestTopic = null;
  let bestHits = 0;

  for (const [tCode, topicMeta] of activeTopicMap.entries()) {
    const rawKw = String(topicMeta.trigger_keywords || '').trim();
    if (!rawKw) continue;
    const kwList = rawKw
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= 2);

    let hits = 0;
    for (const kw of kwList) {
      const escaped = escapeRegExp(kw);
      if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(queryLower)) {
        hits++;
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestTopic = tCode;
    }
  }
  return bestTopic;
}

function computeBm25Score(item, queryTokens, idfMap, avgDocLen, k1 = 1.4, b = 0.72) {
  let score = 0;
  const dl = Math.max(1, item.docLen || 120);
  const uniqueQ = new Set(queryTokens);

  for (const qt of uniqueQ) {
    const tf = item.tf ? item.tf.get(qt) || 0 : item.tokens?.has(qt) ? 1 : 0;
    if (tf <= 0) continue;
    const idf = idfMap.get(qt) || 1.2;
    const denom = tf + k1 * (1 - b + b * (dl / Math.max(1, avgDocLen)));
    score += idf * ((tf * (k1 + 1)) / denom);
  }
  return score;
}

function buildHeuristicSubQueries(userQuery, caseStudy) {
  const raw = String(userQuery || '');
  const subs = [raw];

  if (GLOBAL_MINIMUM_TAX_QUERY_RE.test(raw)) {
    subs.push(GLOBAL_MINIMUM_TAX_SEARCH_TERMS);
  }

  // Ekspansi akronim perpajakan umum agar cocok dengan judul/isi peraturan resmi
  const acronymPairs = [
    [/\bnppn\b/gi, 'Norma Penghitungan Penghasilan Neto'],
    [/\bskpkbt\b/gi, 'Surat Ketetapan Pajak Kurang Bayar Tambahan'],
    [/\bskpkb\b/gi, 'Surat Ketetapan Pajak Kurang Bayar'],
    [/\bskplb\b/gi, 'Surat Ketetapan Pajak Lebih Bayar'],
    [/\bskpn\b/gi, 'Surat Ketetapan Pajak Nihil'],
    [/\bptkp\b/gi, 'Penghasilan Tidak Kena Pajak'],
    [/\bppsp\b/gi, 'Penagihan Pajak dengan Surat Paksa']
  ];
  let expanded = raw;
  let hasExpansion = false;
  for (const [re, full] of acronymPairs) {
    if (re.test(expanded)) {
      expanded = expanded.replace(re, full);
      hasExpansion = true;
    }
  }
  if (hasExpansion && expanded !== raw) {
    subs.push(expanded);
  }

  if (caseStudy) {
    const clauses = raw
      .split(/(?:\?|;|\.|,\s*(?:sedangkan|namun|tetapi|serta|sekaligus|lalu|apakah|bagaimana))/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 12 && s.split(/\s+/).length >= 3)
      .slice(0, 3);
    for (const cl of clauses) subs.push(cl);
  }
  return Array.from(new Set(subs)).slice(0, 5);
}

async function analyzeAndRewriteQuery(
  userQuery,
  chatHistory = [],
  settings = null,
  activeTopics = [],
  options = {}
) {
  const heuristicCase = isCaseStudyQuery(userQuery);
  const heuristicCross = isCrossRegulationQuery(userQuery);
  const heuristicMulti = heuristicCase || heuristicCross;

  const fallback = {
    standaloneQuery: userQuery,
    subQueries: buildHeuristicSubQueries(userQuery, heuristicCase),
    legalIssues: heuristicCase ? buildHeuristicSubQueries(userQuery, true).slice(0, 3) : [],
    intent: heuristicCase
      ? 'case_study'
      : /(terbaru|update|perubahan|ubah|cabut|dicabut|berlaku|peralihan)/i.test(userQuery)
      ? 'update_check'
      : heuristicCross
      ? 'cross_regulation'
      : 'general',
    explicitRegCodes: extractCanonicalRegCodes(userQuery),
    isCaseStudy: heuristicCase,
    isCrossRegulation: heuristicCross,
    needsMultiReg: heuristicMulti
  };

  if (!settings || settings.rag_query_rewrite === '0') return fallback;
  if (String(userQuery || '').trim().length < 6) return fallback;

  const chainIds = getSequentialProviderChain(settings);
  if (chainIds.length === 0) return fallback;

  const providersList = settings.providersList || [];
  const readyIds = getAvailableProviderIds(chainIds);
  // Utamakan provider non-Groq untuk query rewrite agar kuota 10 RPM / 8K TPM Groq dihemat untuk jawaban utama
  const nonGroqReady = readyIds.filter((pid) => {
    const p = providersList.find((x) => x.id === pid);
    return p && !isGroqProvider(p);
  });
  const targetPid = getBalancedProviderOrder(nonGroqReady.length ? nonGroqReady : readyIds)[0];
  const provider = providersList.find(
    (p) => p.id === targetPid && parseBooleanFlag(p.enabled, false)
  );
  if (!provider) return fallback;

  const isFollowUp = isLikelyFollowUpQuestion(userQuery);
  const recentHist = isFollowUp
    ? (chatHistory || [])
        .slice(-4)
        .map(
          (h) => `${h.role === 'assistant' ? 'Bot' : 'User'}: ${String(h.content || '').slice(0, 220)}`
        )
        .join('\n')
    : '';

  const topicTitles = (activeTopics || []).map((t) => t.title).join('; ');
  const sys = [
    'Anda adalah analis kueri hukum perpajakan Indonesia. Keluarkan HANYA JSON valid tanpa markdown.',
    'Tugas: Pahami KALIMAT UTUH pertanyaan user (bukan kata tunggal) dan buat variasi pencarian formal DJP (termasuk memperluas singkatan seperti NPPN, SKPKB, STP, PTKP).',
    'Set isCaseStudy=true HANYA jika pertanyaan berupa studi kasus / kronologi kompleks / multi-kondisi / simulasi perhitungan transaksi. Untuk pertanyaan aturan umum atau tanya jawab tunggal, set isCaseStudy=false.',
    'Jika benar-benar studi kasus / lintas aturan, pecah menjadi 3-4 subQueries formal yang mencakup lapisan hukum berbeda: (1) aturan pokok UU/PP, (2) ketentuan teknis PMK, (3) aturan pelaksana PER/KEP/prosedur, (4) perubahan/pengecualian/ketentuan peralihan/sanksi.',
    'Format JSON wajib:',
    '{"standaloneQuery":"kalimat tanya lengkap mandiri","subQueries":["frasa 1","frasa 2"],"legalIssues":[],"intent":"general|case_study|update_check|cross_regulation|procedure|calculation","isCaseStudy":false,"needsMultiReg":false}'
  ].join('\n');

  const usr = [
    recentHist ? `RIWAYAT SINGKAT:\n${recentHist}` : '',
    topicTitles ? `MATERI AKTIF: ${topicTitles}` : '',
    `PERTANYAAN USER SAAT INI:\n${userQuery}`
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const res = await executeProviderWithLoad(
      provider,
      { db: options.db, purpose: 'query_rewrite' },
      sys,
      usr,
      [],
      800,
      12000,
      0.1
    );
    const jsonStr = extractBalancedJsonObject(res?.answer || '');
    if (!jsonStr) return fallback;

    const parsed = JSON.parse(jsonStr);
    const standalone = String(parsed.standaloneQuery || userQuery).trim() || userQuery;
    const isCaseStudy = Boolean(
      parsed.isCaseStudy || parsed.intent === 'case_study' || heuristicCase
    );
    const needsMultiReg = Boolean(parsed.needsMultiReg || isCaseStudy || heuristicMulti);
    const subs = Array.isArray(parsed.subQueries)
      ? parsed.subQueries
          .map((x) => String(x || '').trim())
          .filter((x) => x.length >= 6)
          .slice(0, 4)
      : [];
    const issues = Array.isArray(parsed.legalIssues)
      ? parsed.legalIssues
          .map((x) => String(x || '').trim())
          .filter((x) => x.length >= 5)
          .slice(0, 4)
      : fallback.legalIssues;

    return {
      standaloneQuery: standalone,
      subQueries: Array.from(new Set([userQuery, standalone, ...fallback.subQueries, ...subs])).slice(
        0,
        6
      ),
      legalIssues: issues,
      intent: String(parsed.intent || fallback.intent),
      explicitRegCodes: Array.from(
        new Set([...extractCanonicalRegCodes(userQuery), ...extractCanonicalRegCodes(standalone)])
      ),
      isCaseStudy,
      isCrossRegulation:
        heuristicCross ||
        parsed.intent === 'cross_regulation' ||
        parsed.intent === 'update_check',
      needsMultiReg
    };
  } catch (err) {
    markProviderFailure(targetPid, err);
    logRagIssue(
      'analyzeAndRewriteQuery',
      err,
      { providerId: targetPid, model: provider.model },
      'WARN'
    );
    return fallback;
  }
}

async function retrieveTopRelevantContext(userQuery, options = {}) {
  const settings = options.settings || (options.db ? await getGeminiSettings(options.db) : null);
  const activeTopics = Array.isArray(options.activeTopics) ? options.activeTopics : [];
  const activeTopicMap = new Map();
  for (const t of activeTopics) {
    if (Number(t.is_enabled) === 1) {
      activeTopicMap.set(t.topic_code, t);
    }
  }

  if (multiTopicPdfIndex.size === 0) {
    rebuildMultiTopicPdfIndex(readCacheFile());
  }

  // 1. Pahami kalimat utuh & dekomposisi isu studi kasus
  const queryPlan =
    options._precomputedQueryPlan ||
    (await analyzeAndRewriteQuery(
      userQuery,
      options.chatHistory || [],
      settings,
      activeTopics,
      { db: options.db }
    ));

  const isCaseStudy = Boolean(queryPlan.isCaseStudy);
  const needsMultiReg = Boolean(queryPlan.needsMultiReg || isCaseStudy);
  const isHistoricalQuery = isHistoricalRegulationQuery(userQuery);
  const historicalYear = isHistoricalQuery
    ? getHistoricalRegulationQueryYear(userQuery)
    : null;
  const explicitBoost = options.boostedTopicCode || options.topicCode || null;
  const forceExplicitTopic = Boolean(
    options.forceTopicScope && explicitBoost && explicitBoost !== 'general'
  );
  const forcePdfOnly = Boolean(options.forcePdfOnly);
  const allowedPdfFilenames = new Set(
    (Array.isArray(options.allowedPdfFilenames) ? options.allowedPdfFilenames : [])
      .map((filename) => path.basename(String(filename || '')))
      .filter(Boolean)
  );
  const allowedTextSources = new Set(
    (Array.isArray(options.allowedTextSources) ? options.allowedTextSources : [])
      .map((filename) => path.basename(String(filename || '')))
      .filter(Boolean)
  );
  const scopeToExplicitTopic = Boolean(
    forceExplicitTopic ||
      (explicitBoost && explicitBoost !== 'general' && !isCaseStudy && !needsMultiReg)
  );

  const MAX_CONTEXT_CHARS = isCaseStudy
    ? Math.max(12000, Number(settings?.rag_case_study_max_chars || 28000))
    : Math.max(8000, Number(settings?.rag_max_context_chars || 24000));
  const MAX_CHUNKS = isCaseStudy
    ? Math.max(12, Math.min(24, Number(settings?.rag_case_study_max_chunks || 18)))
    : Math.max(8, Math.min(20, Number(settings?.rag_max_chunks || 16)));
  const MAX_PER_FILE_HOP1 = isCaseStudy || needsMultiReg ? 2 : 4;

  // Kumpulkan seluruh kandidat PDF aktif + KB (untuk studi kasus/lintas aturan, kecualikan cache ai_learned_*)
  const knowledgeRows = Array.isArray(options.knowledgeRows) ? options.knowledgeRows : [];
  const hasTopicFilter = activeTopics.length > 0;
  const candidates = [];
  const candidatePdfFiles = new Set();
  const versionFilteredCandidates = [];
  let versionFilteredChunks = 0;

  for (const [tCode, chunkEntries] of multiTopicPdfIndex.entries()) {
    if (forceExplicitTopic && tCode !== explicitBoost) continue;
    if (scopeToExplicitTopic && tCode !== 'general' && tCode !== explicitBoost) continue;
    if (hasTopicFilter && tCode !== 'general' && !activeTopicMap.has(tCode)) continue;
    const topicMeta = activeTopicMap.get(tCode);
    for (const item of chunkEntries) {
      if (allowedPdfFilenames.size && !allowedPdfFilenames.has(path.basename(item.filename))) continue;
      const versionState = getRegulationChunkVersionState(
        item.filename,
        item.heading,
        item.text
      );
      if (historicalYear && Number(item.identity?.year || 0) > historicalYear) continue;
      if (!isHistoricalQuery && versionState.excluded) {
        versionFilteredChunks++;
        versionFilteredCandidates.push(item);
        continue;
      }
      candidatePdfFiles.add(item.filename);
      const pageInfo = item.pageRange ? `, ${item.pageRange}` : '';
      candidates.push({
        sourceType: 'PDF',
        isAutoLearned: false,
        id: `${item.filename}#${item.chunkIdx}`,
        filename: item.filename,
        chunkIdx: item.chunkIdx,
        pageRange: item.pageRange || '-',
        heading: item.heading || '',
        sourceName: `${item.filename} (Bagian ${item.chunkIdx + 1}${pageInfo})`,
        topicCode: tCode,
        topicTitle: topicMeta ? topicMeta.title : 'Umum / Lintas Materi',
        identity: item.identity || {
          allCodes: [],
          year: 0,
          hierarchyRank: 1,
          isSummaryOrSlide: false
        },
        chunkRefs: item.chunkRefs || [],
        amendmentTargets: item.amendmentTargets || [],
        versionState,
        isStatusClause: Boolean(item.isStatusClause),
        text: item.text,
        textLower: item.textLower || item.text.toLowerCase(),
        tokens: item.tokens,
        tf: item.tf,
        docLen: item.docLen,
        bigrams: item.bigrams,
        trigrams: item.trigrams,
        embedding: item.embedding || null
      });
    }
  }

  if (allowedTextSources.size && fs.existsSync(TEXT_SOURCE_DIR)) {
    for (const filename of allowedTextSources) {
      const textPath = path.join(TEXT_SOURCE_DIR, filename);
      if (!fs.existsSync(textPath) || path.basename(textPath) !== filename) continue;
      try {
        const text = fs.readFileSync(textPath, 'utf8').replace(/\r\n/g, '\n').slice(0, 120000);
        if (!text.trim()) continue;
        const tokens = normalizeTokens(text, true);
        const tf = new Map();
        for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
        candidates.push({
          sourceType: 'TEXT',
          isAutoLearned: false,
          id: `TEXT#${filename}`,
          filename,
          chunkIdx: 0,
          pageRange: '-',
          heading: 'Materi teks',
          sourceName: filename,
          topicCode: explicitBoost || 'general',
          topicTitle: 'Materi Menu Khusus',
          identity: {
            allCodes: [],
            year: 0,
            hierarchyRank: 1,
            isSummaryOrSlide: false
          },
          chunkRefs: [],
          isStatusClause: false,
          text,
          textLower: text.toLowerCase(),
          tokens,
          tf,
          docLen: tokens.length,
          bigrams: new Set(),
          trigrams: new Set(),
          embedding: null
        });
        candidatePdfFiles.add(filename);
      } catch (err) {
        logRagIssue('retrieveTopRelevantContext.readTextSource', err, { filename });
      }
    }
  }

  for (let rIdx = 0; rIdx < knowledgeRows.length; rIdx++) {
    if (forcePdfOnly) continue;
    const row = knowledgeRows[rIdx];
    if (row.is_active !== undefined && Number(row.is_active) !== 1) continue;
    if (String(row.validation_status || '') === 'pending_review') continue;
    if (String(row.validation_status || '') === 'rejected') continue;
    const isAuto = isAiLearnedKbRow(row);
    // Cegah cache auto-learned ikut memengaruhi studi kasus atau perbandingan lintas peraturan
    if ((isCaseStudy || needsMultiReg) && isAuto) continue;

    const tCode = row.topic_code || 'general';
    if (scopeToExplicitTopic && tCode !== 'general' && tCode !== explicitBoost) continue;
    if (hasTopicFilter && tCode !== 'general' && !activeTopicMap.has(tCode)) continue;
    const topicMeta = activeTopicMap.get(tCode);
    const titleLabel = row.question || row.intent || '';
    const fullText = `Topik: ${titleLabel}\nJawaban: ${row.answer}`;
    const tokArr = normalizeTokens(fullText, true);
    const tf = new Map();
    for (const t of tokArr) tf.set(t, (tf.get(t) || 0) + 1);
    candidates.push({
      sourceType: 'KB',
      isAutoLearned: isAuto,
      id: `KB#${row.id !== undefined ? row.id : rIdx}`,
      filename: `KB#${row.id !== undefined ? row.id : rIdx}`,
      chunkIdx: 0,
      pageRange: '-',
      heading: titleLabel,
      sourceName: `KB #${row.id !== undefined ? row.id : rIdx}: ${String(
        titleLabel || row.keywords || ''
      ).slice(0, 60)}`,
      topicCode: tCode,
      topicTitle: topicMeta ? topicMeta.title : 'Umum / Lintas Materi',
      identity: {
        allCodes: extractCanonicalRegCodes(fullText),
        year: 0,
        hierarchyRank: 0,
        isSummaryOrSlide: false
      },
      chunkRefs: extractCanonicalRegCodes(fullText),
      isStatusClause: false,
      text: fullText,
      textLower: fullText.toLowerCase(),
      tokens: new Set(tokArr),
      tf,
      docLen: Math.max(1, tokArr.length),
      bigrams: buildNgrams(tokArr, 2),
      trigrams: buildNgrams(tokArr, 3),
      embedding: null
    });
  }

  const candidatePdfTopics = Array.from(
    new Set(candidates.filter((item) => item.sourceType === 'PDF').map((item) => item.topicCode))
  ).sort();
  // 2. Hybrid Retrieval: BM25 + Bigram/Trigram Frasa + Identitas Regulasi/Pasal -> Reciprocal Rank Fusion
  const rrfScores = new Map();
  const detailScores = new Map();
  const rawPdfScores = new Map();
  const wholePhraseScores = new Map();
  const subQueryTopLists = [];

  const pasalSet = new Set(
    queryPlan.subQueries
      .flatMap((q) => String(q).toLowerCase().match(/\bpasal\s*\d+[a-z]?\b/g) || [])
      .map((p) => p.replace(/\s+/g, ''))
  );
  const explicitRegs = new Set(queryPlan.explicitRegCodes || []);
  const userQueryTokens = new Set(normalizeTokens(userQuery, true));
  const versionFilteredRelevant = !isHistoricalQuery && versionFilteredCandidates.some((item) => {
    if (
      Array.from(explicitRegs).some(
        (code) =>
          (item.identity?.allCodes || []).includes(code) ||
          (item.chunkRefs || []).includes(code)
      )
    ) {
      return true;
    }
    if (
      Array.from(pasalSet).some((pasal) =>
        extractArticleNumbers(`${item.heading || ''}\n${item.text || ''}`).some(
          (article) => article.replace(/\s+/g, '') === pasal
        )
      )
    ) {
      return true;
    }
    let overlap = 0;
    for (const token of userQueryTokens) {
      if (item.tokens?.has(token)) overlap++;
    }
    return overlap >= Math.max(2, Math.ceil(userQueryTokens.size * 0.25));
  });
  const retrievalScope = {
    mode: scopeToExplicitTopic ? 'topic' : 'active_topics',
    legalVersionMode: isHistoricalQuery ? 'historical' : 'current',
    historicalYear,
    topicCode: scopeToExplicitTopic ? explicitBoost : null,
    candidatePdfChunks: candidates.filter((item) => item.sourceType === 'PDF').length,
    candidatePdfFiles: candidatePdfFiles.size,
    versionFilteredChunks,
    versionFilteredRelevant,
    candidateTopics: candidatePdfTopics
  };

  const keywordBoost =
    !explicitBoost && activeTopicMap.size > 0
      ? detectTopicBoostFromQuery(String(userQuery || '').toLowerCase(), activeTopicMap)
      : null;
  const gentleTopicBoost = explicitBoost || keywordBoost;
  const originalMeaningPhrases = extractMeaningfulPhrases(userQuery, 24);
  const standaloneMeaningPhrases = extractMeaningfulPhrases(
    queryPlan.standaloneQuery || userQuery,
    24
  );
  const wholeMeaningPhrases = Array.from(
    new Set([...originalMeaningPhrases, ...standaloneMeaningPhrases])
  ).slice(0, 32);
  const originalPhraseText = normalizePhraseText(userQuery);
  const standalonePhraseText = normalizePhraseText(queryPlan.standaloneQuery || userQuery);

  for (const subQ of queryPlan.subQueries) {
    const qTokens = normalizeTokens(subQ, true);
    const qBigrams = buildNgrams(qTokens, 2);
    const qTrigrams = buildNgrams(qTokens, 3);
    const qLower = subQ.toLowerCase().trim();
    const isOriginalSubQuery =
      normalizePhraseText(subQ) === originalPhraseText ||
      normalizePhraseText(subQ) === standalonePhraseText;

    const subRanked = [];
    for (const item of candidates) {
      const bm25 = computeBm25Score(item, qTokens, bm25Stats.idfMap, bm25Stats.avgDocLen);
      let phraseBonus = 0;

      if (qLower.length >= 10 && item.textLower.includes(qLower)) {
        phraseBonus += 2.5;
      }
      const itemPhraseText = normalizePhraseText(item.text || '');
      let phraseHitCount = 0;
      let knownPhraseHitCount = 0;
      const knownQuestionPhrases = [
        'sertifikat elektronik',
        'surat setoran pajak',
        'penghapusan sanksi',
        'pengurangan sanksi',
        'pembatalan surat ketetapan pajak',
        'keberatan atas surat ketetapan pajak'
      ];
      if (wholeMeaningPhrases.length > 0) {
        for (const phrase of wholeMeaningPhrases) {
          if (itemPhraseText.includes(phrase)) phraseHitCount++;
        }
      }
      for (const knownPhrase of knownQuestionPhrases) {
        if (
          originalPhraseText.includes(knownPhrase) &&
          itemPhraseText.includes(knownPhrase)
        ) {
          knownPhraseHitCount++;
        }
      }
      const phraseCoverage =
        wholeMeaningPhrases.length > 0 ? phraseHitCount / wholeMeaningPhrases.length : 0;
      if (phraseHitCount > 0) {
        phraseBonus += 2.5 + phraseCoverage * 5.5;
      }
      if (knownPhraseHitCount > 0) {
        phraseBonus += knownPhraseHitCount * 12;
      }
      const semanticPhraseScore =
        phraseCoverage * 10 +
        knownPhraseHitCount * 100 +
        (
          isOriginalSubQuery &&
          originalPhraseText.length >= 12 &&
          itemPhraseText.includes(originalPhraseText)
            ? 20
            : 0
        );
      wholePhraseScores.set(
        item.id,
        Math.max(wholePhraseScores.get(item.id) || 0, semanticPhraseScore)
      );
      if (
        isOriginalSubQuery &&
        originalPhraseText.length >= 12 &&
        itemPhraseText.includes(originalPhraseText)
      ) {
        phraseBonus += 8.0;
      }
      if (
        isOriginalSubQuery &&
        originalMeaningPhrases.length > 0 &&
        phraseCoverage < 0.15 &&
        !itemPhraseText.includes(originalPhraseText)
      ) {
        phraseBonus -= 1.5;
      }
      if (qBigrams.size > 0 && item.bigrams.size > 0) {
        let bgHits = 0;
        for (const bg of qBigrams) if (item.bigrams.has(bg)) bgHits++;
        phraseBonus += (bgHits / qBigrams.size) * 2.2;
      }
      if (qTrigrams.size > 0 && item.trigrams.size > 0) {
        let tgHits = 0;
        for (const tg of qTrigrams) if (item.trigrams.has(tg)) tgHits++;
        phraseBonus += (tgHits / qTrigrams.size) * 3.0;
      }

      let entityBonus = 0;
      const docCodes = item.identity?.allCodes || [];
      for (const rc of explicitRegs) {
        if (docCodes.includes(rc)) entityBonus += 3.0;
        else if (item.chunkRefs.includes(rc)) entityBonus += 1.8;
      }
      for (const pasal of pasalSet) {
        if (
          (item.amendmentTargets || []).some((target) =>
            (target.pasals || []).some(
              (targetPasal) => targetPasal.replace(/\s+/g, '') === pasal.toLowerCase()
            )
          )
        ) {
          entityBonus += 1.5;
        }
      }
      if (pasalSet.size > 0) {
        const docCompact = item.textLower.replace(/\s+/g, '');
        for (const p of pasalSet) {
          if (docCompact.includes(p)) entityBonus += 1.5;
        }
      }

      const rawScore = bm25 + phraseBonus + entityBonus;
      // Tidak pernah memberi bonus skor pada chunk yang tidak cocok secara isi!
      if (rawScore <= 0.15) continue;

      let adjusted = rawScore;
      // Bonus topik sangat ringan HANYA bila isi chunk sudah relevan
      if (gentleTopicBoost && item.topicCode === gentleTopicBoost) {
        adjusted *= 1.08;
      }
      // Tie-break halus untuk peraturan lebih baru tanpa membuang aturan lama
      const yr = Number(item.identity?.year || 0);
      if (yr >= 2020) adjusted += (yr - 2019) * 0.06;
      // Utamakan PDF sumber resmi dibanding entri KB (khususnya cache ai_learned_*)
      if (item.sourceType === 'KB') {
        adjusted *= item.isAutoLearned ? 0.55 : isCaseStudy ? 0.65 : 0.82;
      }
      // Tie-break ringan agar teks peraturan resmi sedikit di atas slide ringkasan bila skor setara
      if (item.sourceType === 'PDF' && !item.identity?.isSummaryOrSlide) {
        adjusted += 0.08;
      }

      subRanked.push({ item, score: adjusted, rawScore });
    }

    subRanked.sort((a, b) => b.score - a.score);
    subQueryTopLists.push({ subQ, ranked: subRanked.slice(0, 12) });

    subRanked.slice(0, 35).forEach((entry, rankIdx) => {
      const id = entry.item.id;
      const originalQuestionWeight = isOriginalSubQuery ? 1.25 : 1;
      rrfScores.set(
        id,
        (rrfScores.get(id) || 0) + (originalQuestionWeight / (40 + rankIdx))
      );
      detailScores.set(id, Math.max(detailScores.get(id) || 0, entry.score));
      if (entry.item.sourceType === 'PDF' || entry.item.sourceType === 'TEXT') {
        rawPdfScores.set(id, Math.max(rawPdfScores.get(id) || 0, entry.rawScore));
      }
    });
  }

  // (Opsional) Fusi skor Vector Embedding kalimat utuh bila diaktifkan di chatbot_settings
  const lexicalCandidateCount = rrfScores.size;
  const vecSimScores = new Map();
  const allVecSimScores = new Map();
  const vectorFusionIds = new Set();
  const queryVec = Object.prototype.hasOwnProperty.call(options, '_precomputedQueryVector')
    ? options._precomputedQueryVector
    : await fetchEmbeddingVector(queryPlan.standaloneQuery, settings);
  const indexedVectorCount = candidates.filter((c) => Array.isArray(c.embedding)).length;
  let vectorScoredChunkCount = 0;
  let bestVectorSimilarity = 0;
  let vecRanked = [];
  if (queryVec) {
    const vectorScored = candidates
      .filter((c) => Array.isArray(c.embedding))
      .map((item) => {
        const sim = cosineSimilarity(queryVec, item.embedding);
        allVecSimScores.set(item.id, sim);
        if (item.sourceType === 'PDF') vecSimScores.set(item.id, sim);
        return { item, sim };
      })
      .sort((a, b) => b.sim - a.sim);
    vectorScoredChunkCount = vectorScored.length;
    bestVectorSimilarity = vectorScored[0]?.sim || 0;
    vecRanked = vectorScored.filter((entry) => entry.sim >= 0.45);
    vecRanked.slice(0, 30).forEach((entry, rankIdx) => {
      vectorFusionIds.add(entry.item.id);
      rrfScores.set(entry.item.id, (rrfScores.get(entry.item.id) || 0) + 1.35 / (40 + rankIdx));
    });
  }
  const candidateById = new Map(candidates.map((c) => [c.id, c]));
  const rankedHop1 = Array.from(rrfScores.entries())
    .map(([id, rrf]) => ({ item: candidateById.get(id), rrf, raw: detailScores.get(id) || 0 }))
    .filter((x) => x.item)
    .sort((a, b) => {
      const semanticA = wholePhraseScores.get(a.item.id) || 0;
      const semanticB = wholePhraseScores.get(b.item.id) || 0;
      if (semanticA !== semanticB) {
        return semanticB - semanticA;
      }
      return b.rrf - a.rrf;
    });

  // 3. Selection Hop 1 + Multi-Issue Reservation untuk Studi Kasus
  const selected = [];
  const selectedIds = new Set();
  const seenSig = new Set();
  const fileCounts = new Map();
  let kbSelectedCount = 0;
  let totalChars = 0;

  const tryAddChunk = (
    item,
    reasonTag = 'direct',
    ignorePerFileCap = false,
    perFileCapOverride = null
  ) => {
    if (!item || selectedIds.has(item.id)) return false;
    const sig = item.textLower.slice(0, 140).replace(/\s+/g, ' ');
    if (seenSig.has(sig)) return false;

    if (item.sourceType === 'KB') {
      const maxKb = isCaseStudy || needsMultiReg ? 1 : 2;
      if (kbSelectedCount >= maxKb) return false;
    }

    const cap = perFileCapOverride !== null ? perFileCapOverride : MAX_PER_FILE_HOP1;
    const currentFileCount = fileCounts.get(item.filename) || 0;
    if (!ignorePerFileCap && item.sourceType === 'PDF' && currentFileCount >= cap) {
      return false;
    }
    if (totalChars + item.text.length > MAX_CONTEXT_CHARS && selected.length >= 4) return false;
    if (selected.length >= MAX_CHUNKS) return false;

    selected.push({ ...item, matchReason: reasonTag });
    selectedIds.add(item.id);
    seenSig.add(sig);
    fileCounts.set(item.filename, currentFileCount + 1);
    if (item.sourceType === 'KB') kbSelectedCount++;
    totalChars += item.text.length;
    return true;
  };

  // Hop 1A: Reservasi 1 chunk PDF terbaik dari tiap subQuery agar seluruh isu kasus terwakili
  if (isCaseStudy || needsMultiReg) {
    for (const sq of subQueryTopLists) {
      const pdfOnly = sq.ranked.filter((e) => e.item.sourceType === 'PDF' && e.rawScore >= 1.0);
      if (pdfOnly.length === 0) continue;
      // Utamakan PDF yang belum masuk konteks jika skornya masih >= 72% dari skor terbaik subQuery ini
      const topRaw = pdfOnly[0].rawScore;
      const diversePick = pdfOnly.find(
        (e) => !fileCounts.has(e.item.filename) && e.rawScore >= topRaw * 0.72
      );
      const chosen = diversePick || pdfOnly[0];
      tryAddChunk(chosen.item, 'subquery_cover', false, 1);
      if (selected.length >= Math.max(4, MAX_CHUNKS - 8)) break;
    }
  }

  // Hop 1B: Isi dari ranking RRF utama (utamakan PDF resmi dulu)
  const hop1Target = isCaseStudy
    ? Math.min(10, Math.max(5, MAX_CHUNKS - 8))
    : Math.min(10, Math.max(4, MAX_CHUNKS - 6));

  for (const r of rankedHop1) {
    if (selected.length >= hop1Target) break;
    if (r.item.sourceType !== 'PDF') continue;
    tryAddChunk(r.item, 'direct', false);
  }

  // 4. Ekspansi graf relasi sampai dua hop dengan prioritas (MENCABUT > MENGUBAH > PELAKSANA > MERUJUK)
  const relationNotes = [];
  const relatedFilesMap = new Map();

  const registerRelated = (filename, priority, label, depth = 1) => {
    const meta = regulationGraph.docs[filename];
    const year = Number(meta?.identity?.year || 0);
    const existing = relatedFilesMap.get(filename);
    if (!existing || depth < existing.depth || (depth === existing.depth && priority > existing.priority)) {
      relatedFilesMap.set(filename, { filename, priority, year, label, depth });
    }
  };

  for (const ch of [...selected]) {
    if (ch.sourceType !== 'PDF') continue;
    const docMeta = regulationGraph.docs[ch.filename];
    if (!docMeta) continue;

    // A. Reverse edge: apakah peraturan ini DIUBAH / DICABUT / DILAKSANAKAN / DIRUJUK oleh aturan lain
    for (const code of docMeta.identity?.allCodes || []) {
      const revList = regulationGraph.revCitedBy[code] || [];
      for (const edge of revList) {
        if (edge.byFile === ch.filename || !candidatePdfFiles.has(edge.byFile)) continue;
        let prio = 1;
        let priorityLabel = `MERUJUK ${code}`;
        if (edge.relType === 'revokes') {
          prio = 4;
          priorityLabel = `MENCABUT ${code}`;
        } else if (edge.relType === 'amends') {
          prio = 3;
          priorityLabel = `MENGUBAH ${code}`;
        } else if (edge.relType === 'implements') {
          prio = 2;
          priorityLabel = `ATURAN PELAKSANA ${code}`;
        }

        if (prio >= 2 || needsMultiReg) {
          registerRelated(edge.byFile, prio, priorityLabel);
          relationNotes.push(`${edge.byFile} (${priorityLabel})`);
        }
      }
    }

    // B. Forward edge: aturan lain yang dirujuk / diubah / dicabut / dilaksanakan oleh dokumen ini
    const strongRefs = new Set([
      ...(docMeta.relations?.revokes || []),
      ...(docMeta.relations?.amends || [])
    ]);
    const refCodes = new Set([
      ...strongRefs,
      ...(docMeta.relations?.implements || []),
      ...(ch.chunkRefs || [])
    ]);
    for (const refCode of refCodes) {
      for (const [fName, meta] of Object.entries(regulationGraph.docs)) {
        if (fName === ch.filename || !candidatePdfFiles.has(fName)) continue;
        if ((meta.identity?.allCodes || []).includes(refCode)) {
          const prio = strongRefs.has(refCode) ? 3 : 2;
          registerRelated(fName, prio, `DIRUJUK OLEH ${ch.filename} (${refCode})`);
          relationNotes.push(`${ch.filename} -> ${fName} (${refCode})`);
        }
      }
    }
  }

  const seedFiles = new Set(
    selected.filter((chunk) => chunk.sourceType === 'PDF').map((chunk) => chunk.filename)
  );
  const firstHopFiles = Array.from(relatedFilesMap.keys());
  const firstHopFileSet = new Set(firstHopFiles);
  for (const viaFile of firstHopFiles) {
    if (seedFiles.has(viaFile)) continue;
    const viaMeta = regulationGraph.docs[viaFile];
    if (!viaMeta) continue;

    for (const code of viaMeta.identity?.allCodes || []) {
      for (const edge of regulationGraph.revCitedBy[code] || []) {
        if (
          edge.byFile === viaFile ||
          seedFiles.has(edge.byFile) ||
          firstHopFileSet.has(edge.byFile) ||
          !candidatePdfFiles.has(edge.byFile)
        ) {
          continue;
        }
        let priority = 1;
        let relationLabel = `MERUJUK ${code}`;
        if (edge.relType === 'revokes' || edge.relType === 'partialRevokes') {
          priority = 4;
          relationLabel = `MENCABUT ${code}`;
        } else if (edge.relType === 'amends') {
          priority = 3;
          relationLabel = `MENGUBAH ${code}`;
        } else if (edge.relType === 'implements') {
          priority = 2;
          relationLabel = `ATURAN PELAKSANA ${code}`;
        }
        const label = `2-hop via ${viaFile}: ${relationLabel}`;
        registerRelated(edge.byFile, priority, label, 2);
        relationNotes.push(`${edge.byFile} (${label})`);
      }
    }

    const viaRelations = viaMeta.relations || {};
    const viaRefCodes = new Set([
      ...(viaRelations.revokes || []),
      ...(viaRelations.amends || []),
      ...(viaRelations.implements || []),
      ...(viaRelations.references || []),
      ...Object.keys(viaRelations.partialRevokes || {}),
      ...Object.keys(viaRelations.amendedPasals || {})
    ]);
    for (const refCode of viaRefCodes) {
      for (const [filename, meta] of Object.entries(regulationGraph.docs)) {
        if (
          filename === viaFile ||
          seedFiles.has(filename) ||
          firstHopFileSet.has(filename) ||
          !candidatePdfFiles.has(filename) ||
          !(meta.identity?.allCodes || []).includes(refCode)
        ) {
          continue;
        }
        const priority =
          viaRelations.revokes?.includes(refCode) || viaRelations.amends?.includes(refCode)
            ? 3
            : viaRelations.implements?.includes(refCode)
              ? 2
              : 1;
        const label = `2-hop via ${viaFile}: DIRUJUK (${refCode})`;
        registerRelated(filename, priority, label, 2);
        relationNotes.push(`${viaFile} -> ${filename} (${label})`);
      }
    }
  }

  const relatedSorted = Array.from(relatedFilesMap.values()).sort(
    (a, b) => a.depth - b.depth || b.priority - a.priority || b.year - a.year
  );

  // Untuk pertanyaan biasa, batasi ekspansi Hop 2 agar sisa slot masih bisa dipakai dokumen utama di Hop 1C
  const hop2MaxAdd =
    isCaseStudy || needsMultiReg
      ? MAX_CHUNKS
      : Math.min(4, Math.max(0, MAX_CHUNKS - selected.length));
  const hasSecondHop = relatedSorted.some((item) => item.depth === 2);
  const firstHopAddLimit = hasSecondHop
    ? Math.max(1, Math.floor(hop2MaxAdd / 2))
    : hop2MaxAdd;
  const secondHopAddLimit = hasSecondHop ? hop2MaxAdd - firstHopAddLimit : 0;
  const hopDepthAdded = new Map();
  let hop2Added = 0;

  for (const rel of relatedSorted) {
    if (selected.length >= MAX_CHUNKS || hop2Added >= hop2MaxAdd) break;
    const depthLimit = rel.depth === 1 ? firstHopAddLimit : secondHopAddLimit;
    if ((hopDepthAdded.get(rel.depth) || 0) >= depthLimit) continue;
    const pool = candidates.filter((c) => c.filename === rel.filename && !selectedIds.has(c.id));
    if (pool.length === 0) continue;

    // 1) Chunk paling relevan terhadap query
    const rankedTopical = [...pool].sort((a, b) => {
      const scoreA =
        (rrfScores.get(a.id) || 0) * 10 +
        (rawPdfScores.get(a.id) || 0) * 0.25 +
        (a.isStatusClause ? 0.2 : 0);
      const scoreB =
        (rrfScores.get(b.id) || 0) * 10 +
        (rawPdfScores.get(b.id) || 0) * 0.25 +
        (b.isStatusClause ? 0.2 : 0);
      return scoreB - scoreA;
    });
    const bestTopical = rankedTopical[0];
    const addedFirst = tryAddChunk(bestTopical, `cross_reg: ${rel.label}`, true);
    if (addedFirst) {
      hop2Added++;
      hopDepthAdded.set(rel.depth, (hopDepthAdded.get(rel.depth) || 0) + 1);
    }

    // 2) Untuk studi kasus atau aturan pencabut/pengubah/pelaksana: tarik 1 chunk ketentuan status/peralihan tambahan jika berbeda
    if (
      selected.length < MAX_CHUNKS &&
      hop2Added < hop2MaxAdd &&
      (hopDepthAdded.get(rel.depth) || 0) < depthLimit &&
      (isCaseStudy || needsMultiReg || rel.priority >= 2) &&
      (fileCounts.get(rel.filename) || 0) < 2
    ) {
      const statusCandidate = pool
        .filter(
          (c) =>
            !selectedIds.has(c.id) &&
            c.isStatusClause &&
            (!addedFirst || c.id !== bestTopical.id)
        )
        .sort((a, b) => (rrfScores.get(b.id) || 0) - (rrfScores.get(a.id) || 0))[0];
      if (statusCandidate) {
        if (tryAddChunk(statusCandidate, `cross_reg_status: ${rel.label}`, true)) {
          hop2Added++;
          hopDepthAdded.set(rel.depth, (hopDepthAdded.get(rel.depth) || 0) + 1);
        }
      }
    }
  }

  // Hop 1C: Isi sisa kapasitas jika masih ada ruang chunk & karakter
  for (const r of rankedHop1) {
    if (selected.length >= MAX_CHUNKS || totalChars >= MAX_CONTEXT_CHARS - 800) break;
    if (r.item.sourceType === 'PDF' || r.item.sourceType === 'TEXT') {
      tryAddChunk(r.item, 'direct_extra', true);
    }
  }
  // Untuk pertanyaan biasa (bukan studi kasus/lintas aturan), boleh sertakan KB manual pendukung di slot sisa
  if (!isCaseStudy && !needsMultiReg) {
    for (const r of rankedHop1) {
      if (selected.length >= MAX_CHUNKS || totalChars >= MAX_CONTEXT_CHARS - 800) break;
      if (r.item.sourceType === 'KB' && !r.item.isAutoLearned) {
        tryAddChunk(r.item, 'kb_support', true);
      }
    }
  }

  // 5. Hitung metrik keyakinan retrieval (Pra-LLM Gate)
  const pdfChunks = selected.filter((c) => c.sourceType === 'PDF' || c.sourceType === 'TEXT');
  const manualKbChunks = selected.filter((c) => c.sourceType === 'KB' && !c.isAutoLearned);
  const officialNonSlideCount = pdfChunks.filter((c) => !c.identity?.isSummaryOrSlide).length;
  const distinctPdfFiles = Array.from(new Set(pdfChunks.map((c) => c.filename)));
  const distinctPdfCount = distinctPdfFiles.length;

  let bestRawScore = 0;
  let bestRrfScore = 0;
  let bestVecSim = 0;
  let bestKbRawScore = 0;
  const unionPdfTokens = new Set();

  for (const c of pdfChunks) {
    bestRawScore = Math.max(bestRawScore, rawPdfScores.get(c.id) || 0);
    bestRrfScore = Math.max(bestRrfScore, rrfScores.get(c.id) || 0);
    bestVecSim = Math.max(bestVecSim, vecSimScores.get(c.id) || 0);
    if (c.tokens) {
      for (const tok of c.tokens) unionPdfTokens.add(tok);
    }
  }
  for (const c of manualKbChunks) {
    bestKbRawScore = Math.max(bestKbRawScore, detailScores.get(c.id) || 0);
  }

  // Hitung queryCoverage HANYA dari token pertanyaan asli user (agar hasil rewrite formal tidak mengecilkan rasio)
  const userQueryTokenSet = new Set(normalizeTokens(userQuery, true));
  let coveredTokens = 0;
  for (const qt of userQueryTokenSet) {
    if (unionPdfTokens.has(qt)) coveredTokens++;
  }
  const queryCoverage = userQueryTokenSet.size > 0 ? coveredTokens / userQueryTokenSet.size : 0;

  let coveredSubQueries = 0;
  for (const sq of subQueryTopLists) {
    if (
      sq.ranked.some(
        (e) => selectedIds.has(e.item.id) && e.item.sourceType === 'PDF' && e.rawScore >= 0.8
      )
    ) {
      coveredSubQueries++;
    }
  }
  const issueCoverage =
    subQueryTopLists.length > 0 ? coveredSubQueries / subQueryTopLists.length : 0;

  const minScore = Math.max(0.4, Number(settings?.rag_min_retrieval_score ?? 0.8));
  const minCoverage = Math.max(0.1, Math.min(0.8, Number(settings?.rag_min_query_coverage ?? 0.15)));

  let gateFailReason = '';
  if (pdfChunks.length === 0) {
    if (versionFilteredRelevant) {
      gateFailReason = 'no_current_version_pdf_chunks';
    } else if (manualKbChunks.length > 0 && bestKbRawScore >= minScore) {
      gateFailReason = '';
    } else {
      gateFailReason =
        'no_official_pdf_chunks';
    }
  } else if (bestRawScore < minScore && bestVecSim < 0.55 && queryCoverage < 0.4) {
    gateFailReason = 'low_retrieval_score';
  } else if (queryCoverage < minCoverage && bestRawScore < minScore * 1.45 && bestVecSim < 0.58) {
    gateFailReason = 'low_query_coverage';
  }

  const retrievalConfidence = {
    officialPdfChunksCount: pdfChunks.length,
    officialNonSlideCount,
    distinctPdfFiles,
    distinctPdfCount,
    bestRawScore: Number(bestRawScore.toFixed(3)),
    bestRrfScore: Number(bestRrfScore.toFixed(4)),
    bestVecSim: Number(bestVecSim.toFixed(3)),
    queryCoverage: Number(queryCoverage.toFixed(3)),
    issueCoverage: Number(issueCoverage.toFixed(3)),
    multiRegWarning: Boolean((isCaseStudy || needsMultiReg) && distinctPdfCount < 2),
    passedGate: !gateFailReason,
    gateFailReason
  };

  let matchedTopicCode = 'general';
  let matchedTopicTitle = 'Umum / Lintas Peraturan';
  if (selected.length > 0) {
    const firstNonGeneral = selected.find(
      (c) => c.sourceType === 'PDF' && c.topicCode && c.topicCode !== 'general'
    );
    if (firstNonGeneral) {
      matchedTopicCode = firstNonGeneral.topicCode;
      matchedTopicTitle = firstNonGeneral.topicTitle;
    }
  } else if (activeTopicMap.size === 1) {
    const [onlyTopic] = activeTopicMap.values();
    matchedTopicCode = onlyTopic.topic_code;
    matchedTopicTitle = onlyTopic.title;
  }

  const contextText = selected
    .map((c, i) => {
      const codesStr = (c.identity?.allCodes || []).join(', ') || '-';
      const yrNum = Number(c.identity?.year || 0);
      const yrStr = yrNum ? `Tahun ${yrNum}` : '-';
      const docTypeLabel =
        c.sourceType === 'KB'
          ? c.isAutoLearned
            ? 'Basis Pengetahuan (AI)'
            : 'Basis Pengetahuan (Manual)'
          : c.identity?.isSummaryOrSlide
          ? 'Materi/Slide Sosialisasi'
          : 'Peraturan Resmi';

      const revStatus = [];
      if (c.versionState?.reasons?.length) {
        revStatus.push(...c.versionState.reasons);
      }
      if (c.sourceType === 'PDF') {
        for (const code of c.identity?.allCodes || []) {
          const revs = (regulationGraph.revCitedBy[code] || []).filter(
            (e) =>
              e.byFile !== c.filename &&
              candidatePdfFiles.has(e.byFile) &&
              (e.relType === 'revokes' || e.relType === 'amends') &&
              (!e.byYear || !yrNum || e.byYear >= yrNum)
          );
          for (const rv of revs) {
            revStatus.push(`${rv.relType === 'revokes' ? 'DICABUT' : 'DIUBAH'} oleh ${rv.byFile}`);
          }
        }
      }
      const statusInfo = revStatus.length
        ? ` | Status: ${Array.from(new Set(revStatus)).join('; ')}`
        : c.versionState?.status
          ? ` | Status: ${c.versionState.status}`
          : '';
      const relTag =
        c.matchReason && c.matchReason !== 'direct' ? ` | Jalur: ${c.matchReason}` : '';
      return `[Sumber ${i + 1} | Tipe: ${docTypeLabel} | Kode: ${codesStr} (${yrStr}) | Materi: ${c.topicTitle} | Dokumen: ${c.sourceName}${statusInfo}${relTag}]\n${c.text}`;
    })
    .join('\n\n---\n\n');

  const embeddingProviderId = String(settings?.rag_embedding_provider || 'gemini');
  const embeddingProvider = embeddingProviderId === FASTEMBED_PROVIDER_ID
    ? 'FastEmbed lokal'
    : (settings?.providersList || []).find((provider) => provider.id === embeddingProviderId)?.name ||
      embeddingProviderId;
  const selectedVectorRanked = selected.filter((chunk) => vectorFusionIds.has(chunk.id));
  const graphSelected = selected.filter((chunk) => String(chunk.matchReason || '').startsWith('cross_reg'));
  const retrievalMethods = [];
  if (lexicalCandidateCount > 0) retrievalMethods.push('bm25_phrase_entity');
  if (queryVec && vecRanked.length > 0) retrievalMethods.push('vector_embedding');
  if (graphSelected.length > 0) retrievalMethods.push('regulation_graph');
  const retrievalTrace = {
    methods: retrievalMethods,
    semanticQuestion: {
      originalQuestion: String(userQuery || ''),
      standaloneQuestion: String(queryPlan.standaloneQuery || userQuery || ''),
      meaningfulPhrases: wholeMeaningPhrases,
      wholeQueryPhraseMatched: Boolean(
        originalPhraseText &&
          candidates.some((candidate) =>
            normalizePhraseText(candidate.text || '').includes(originalPhraseText)
          )
      )
    },
    lexical: {
      candidateCount: lexicalCandidateCount
    },
    embedding: {
      enabled: settings?.rag_embedding_enabled === '1',
      provider: embeddingProvider,
      providerId: embeddingProviderId,
      model: String(settings?.rag_embedding_model || ''),
      queryVectorGenerated: Boolean(queryVec),
      indexedChunkCount: indexedVectorCount,
      scoredChunkCount: vectorScoredChunkCount,
      matchedChunkCount: vecRanked.length,
      selectedVectorRankedChunkCount: selectedVectorRanked.length,
      bestSimilarity: Number(bestVectorSimilarity.toFixed(3))
    },
    graph: {
      selectedRelatedChunkCount: graphSelected.length,
      relationCount: relationNotes.length
    },
    selectedSources: selected.map((chunk) => ({
      document: chunk.sourceName || chunk.filename || 'referensi',
      type: chunk.sourceType || 'unknown',
      topic: chunk.topicCode || 'general',
      page: chunk.pageRange || '',
      selectionReason: chunk.matchReason || 'direct',
      vectorSimilarity: Number((allVecSimScores.get(chunk.id) || 0).toFixed(3))
    }))
  };
  retrievalTrace.answerContextSources = retrievalTrace.selectedSources;

  const result = {
    contextText,
    topChunks: selected,
    matchedTopicCode,
    matchedTopicTitle,
    sources: selected.map((c) => c.sourceName),
    standaloneQuery: queryPlan.standaloneQuery,
    rewrittenQueries: queryPlan.subQueries,
    legalIssues: queryPlan.legalIssues,
    intent: queryPlan.intent,
    isCaseStudy,
    needsMultiReg,
    relationLinks: Array.from(new Set(relationNotes)).slice(0, 14),
    retrievalScope,
    retrievalConfidence,
    retrievalTrace,
    isHistoricalQuery
  };

  if (
    scopeToExplicitTopic &&
    !options._disableScopeFallback &&
    (!retrievalConfidence.passedGate || retrievalConfidence.officialPdfChunksCount === 0)
  ) {
    const broadResult = await retrieveTopRelevantContext(userQuery, {
      ...options,
      settings,
      boostedTopicCode: null,
      topicCode: null,
      _precomputedQueryPlan: queryPlan,
      _precomputedQueryVector: queryVec,
      _disableScopeFallback: true
    });
    const broadConfidence = broadResult.retrievalConfidence || {};
    const broadAttempt = {
      fromTopic: explicitBoost,
      scopedGateFailReason: retrievalConfidence.gateFailReason,
      scopedCandidatePdfChunks: retrievalScope.candidatePdfChunks,
      broadScope: broadResult.retrievalScope,
      broadPassedGate: Boolean(broadConfidence.passedGate),
      broadGateFailReason: broadConfidence.gateFailReason || ''
    };

    if (
      broadConfidence.passedGate &&
      (!retrievalConfidence.passedGate ||
        Number(broadConfidence.officialPdfChunksCount || 0) >
          retrievalConfidence.officialPdfChunksCount)
    ) {
      logRagIssue(
        'retrieveTopRelevantContext.scopeFallback',
        new Error('Topic-scoped retrieval failed; active-topic retrieval passed'),
        {
          fromTopic: explicitBoost,
          scopedGateFailReason: retrievalConfidence.gateFailReason,
          scopedCandidatePdfChunks: retrievalScope.candidatePdfChunks,
          broadScope: broadResult.retrievalScope,
          broadPdfChunks: broadConfidence.officialPdfChunksCount || 0,
          broadBestRawScore: broadConfidence.bestRawScore,
          broadQueryCoverage: broadConfidence.queryCoverage
        },
        'WARN'
      );
      return { ...broadResult, scopeFallback: broadAttempt };
    }
    return { ...result, scopeFallback: broadAttempt };
  }

  return result;
}

function parseDefinitionQuery(userQuery) {
  const definitionQuery = String(userQuery || '').match(
    /\b(?:apa\s+(?:itu|pengertian|arti)|apa\s+yang\s+dimaksud(?:\s+dengan)?|pengertian(?:\s+dari)?|arti(?:\s+dari)?|definisi(?:\s+dari)?)\s+(.+?)\s*[?!.]*$/i
  );
  if (!definitionQuery) return null;

  const target = definitionQuery[1]
    .replace(/\b(?:di|dalam|pada|untuk|menurut)\s+.*$/i, '')
    .replace(/[?!.,;:]+$/g, '')
    .trim();
  const targetTokens = normalizeTokens(target, true);
  return targetTokens.length ? { target, targetTokens } : null;
}

function formatRegulationSource(chunk, pageRange = '', fallbackCode = '') {
  const identity = chunk?.identity || {};
  let code = String(identity.primaryCode || identity.allCodes?.[0] || '').trim();
  if (!code) code = String(
    Array.isArray(chunk?.chunkRefs) && chunk.chunkRefs.length
      ? chunk.chunkRefs.find((ref) => /^[A-Z]+\-\d+\-\d{4}$/.test(ref)) || ''
      : ''
  ).trim();
  if (!code) {
    const sourceText = `${chunk?.filename || ''} ${chunk?.sourceName || ''} ${chunk?.text || ''}`;
    code = extractCanonicalRegCodes(sourceText)[0] || '';
  }
  if (!code) code = String(fallbackCode || '').trim();

  let label = '';
  if (code) {
    const [type, number, year] = code.split('-');
    if (type && number && year) {
      label = `${type} Nomor ${number} Tahun ${year}`;
    }
  }
  if (!label) {
    label = chunk?.sourceType === 'KB'
      ? 'Basis Pengetahuan'
      : 'Referensi peraturan';
  }

  const pageText = String(pageRange || '').trim();
  const pageLabel = pageText
    ? `, Hlm ${pageText.replace(/^Hlm\s*/i, '').replace(/^,\s*/, '')}`
    : '';
  return `${label}${pageLabel}`;
}

function formatDeterministicLegalSource(chunk, relevantText, userQuery, fallbackCode = '') {
  const label = formatRegulationSource(chunk, '', fallbackCode);
  const sourceText = String(chunk?.text || '');
  const sourcePasals = extractPasalRefs(sourceText).basePasals;
  const queryPasals = extractPasalRefs(userQuery).basePasals;
  const requestedPasals = Array.from(queryPasals).filter((pasal) => sourcePasals.has(pasal));
  const relevantPasals = Array.from(extractPasalRefs(relevantText).basePasals).filter(
    (pasal) => sourcePasals.has(pasal)
  );
  const pasals = queryPasals.size ? requestedPasals : relevantPasals;
  if (!pasals.length) return label;
  return `${label}, ${pasals.map((pasal) => pasal.replace(/^pasal\s+/i, 'Pasal ')).join(', ')}`;
}

function extractQuestionAnswerPairs(text) {
  const qaPattern =
    /\b(?:Q|Pertanyaan):\s*([\s\S]*?)\s*\b(?:A|Jawaban):\s*([\s\S]*?)(?=\n\s*(?:Q|Pertanyaan):|$)/gi;
  return Array.from(String(text || '').replace(/\r/g, '').matchAll(qaPattern), (match) => ({
    question: match[1].replace(/\s+/g, ' ').trim(),
    answer: match[2].replace(/\s+/g, ' ').trim()
  }));
}

function findBestFaqAnswerPair(userQuery, topChunks) {
  const query = normalizePhraseText(userQuery);
  const queryTokens = new Set(normalizeTokens(userQuery, true));
  if (!queryTokens.size) return null;

  const candidates = [];
  for (const chunk of Array.isArray(topChunks) ? topChunks : []) {
    if (!chunk?.text || !['PDF', 'KB'].includes(chunk.sourceType)) continue;
    for (const pair of extractQuestionAnswerPairs(chunk.text)) {
      if (!pair.answer) continue;
      const questionPhrase = normalizePhraseText(pair.question);
      const questionTokens = new Set(normalizeTokens(pair.question, true));
      let overlap = 0;
      for (const token of queryTokens) if (questionTokens.has(token)) overlap++;
      const coverage = overlap / Math.max(queryTokens.size, questionTokens.size);
      const exactMeaning =
        query === questionPhrase || query.includes(questionPhrase) || questionPhrase.includes(query);
      const candidateText = `${pair.question}\n${pair.answer}\n${chunk.filename || ''}`;
      const isPsaQuestion =
        /\b(?:psa|penghapusan\s+sanksi|pengurangan\s+sanksi)\b/i.test(String(userQuery || ''));
      const isPsaCandidate =
        /\b(?:psa|penghapusan\s+sanksi|pengurangan\s+sanksi)\b/i.test(candidateText);
      if (isPsaQuestion && !isPsaCandidate) continue;
      let psaFaqBonus = 0;
      if (isPsaQuestion && isPsaCandidate) {
        if (
          /\b(?:syarat|persyaratan)\b/i.test(String(userQuery || '')) &&
          /\b(?:syarat|persyaratan|dokumen|dilunasi|ditandatangani)\b/i.test(candidateText)
        ) {
          psaFaqBonus = 220;
        }
      }

      const isNikNpwpQuestion = /\b(?:nik|npwp)\b/i.test(String(userQuery || ''));
      const isNikNpwpCandidate = /\b(?:nik|npwp)\b/i.test(candidateText);
      if (isNikNpwpQuestion && !isNikNpwpCandidate) continue;

      const isFakturQuestion = /\b(?:faktur|e-faktur)\b/i.test(String(userQuery || ''));
      const isFakturCandidate = /\b(?:faktur|e-faktur)\b/i.test(candidateText);
      if (isFakturQuestion && !isFakturCandidate) continue;

      const isPasswordQuestion =
        /\b(?:password|kata sandi|ubah sandi)\b/i.test(String(userQuery || ''));
      const isPasswordCandidate =
        /\b(?:manajemen akses|ubah password|ubah kata sandi|mengubah kata sandi|mengubah password)\b/i.test(
          candidateText
        );
      if (isPasswordQuestion && !isPasswordCandidate) continue;

      const nikActivationIntent =
        /\b(?:aktivasi|menjadi)\b.*\bnik\b.*\bnpwp\b/i.test(userQuery) ||
        /\bnik\b.*\bnpwp\b/i.test(userQuery);
      const nikCoretaxAlias =
        nikActivationIntent &&
        /\b(?:pendaftaran|mendaftar|mengaktifkan|aktivasi\s+nik)\b/i.test(pair.question) &&
        /\b(?:wajib\s+pajak|pendaftaran|aktivasi\s+nik)\b/i.test(pair.answer);
      const score =
        coverage * 100 +
        (exactMeaning ? 80 : 0) +
        (nikCoretaxAlias ? 160 : 0) +
        psaFaqBonus +
        (pair.answer.length >= 40 ? 5 : 0);
      const hasTwoDomainTokens =
        overlap >= 2 &&
        Array.from(queryTokens).filter((token) => ['faktur', 'pajak', 'psa', 'nik', 'npwp', 'pph', 'spt', 'coretax', 'pbb'].includes(token)).length >= 2;
      if (
        coverage >= 0.24 ||
        exactMeaning ||
        nikCoretaxAlias ||
        hasTwoDomainTokens ||
        psaFaqBonus > 0
      ) {
        candidates.push({ chunk, pair, coverage, score });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function cleanFaqAnswerText(answer) {
  return String(answer || '')
    .replace(/\r/g, '')
    .replace(/[●•▪▫❑✓➢➤]/g, '')
    .replace(/^\s*\d{1,2}[.)]\s*/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.])/g, '$1')
    .trim();
}

function composeFaqAnswerPair(
  userQuery,
  faqMatch,
  fallbackCode = '',
  summaryEnabled = true,
  summaryUsage = null
) {
  if (!faqMatch?.pair?.answer) return null;
  const { chunk, pair } = faqMatch;
  const answer = cleanFaqAnswerText(pair.answer);
  if (answer.length < 20) return null;

  const sourceLabel = formatDeterministicLegalSource(
    chunk,
    pair.answer,
    userQuery,
    fallbackCode
  );

  const procedureIntent =
    /\b(?:cara|bagaimana|langkah|prosedur|tahapan|mekanisme|aktivasi|mengajukan|pengajuan|nanya|bagaimana)\b/i.test(
      String(userQuery || '')
    ) ||
    /\b(?:klik|pilih|login|buka|kunjungi|unggah|centang|kirim|lengkapi|isi|simpan)\b/i.test(answer);
  const heading = procedureIntent
    ? '*Cara atau prosedur berdasarkan referensi:*'
    : '*Jawaban berdasarkan referensi:*';

  const originalLines = String(pair.answer || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => cleanFaqAnswerText(line))
    .filter((line) => line.length >= 12);
  const numberedSteps = originalLines.filter((line) =>
    /\b(?:kunjungi|pilih|lengkapi|kunjungi|klik|buka|login|unggah|centang|kirim|periksa|ambil|validasi|isi|sampaikan|ajukan)\b/i.test(
      line
    )
  );
  const inlineNumberedSteps = Array.from(
    String(pair.answer || '').matchAll(/(?:^|\s)(\d{1,2})\.\s+(.+?)(?=(?:\s+\d{1,2}\.\s+)|(?:Pada bagian|Tahap terakhir|Periksa email|Selesai|$))/gs),
    (match) => cleanFaqAnswerText(match[2])
  ).filter((step) => step.length >= 12);

  const lines = answer
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length >= 12);
  const inlineSteps = Array.from(
    answer.matchAll(/\b(?:^|\s)(\d{1,2})\.\s+([^0-9]*?)(?=\s+\d{1,2}\.\s+|Pada bagian Detail Kontak|Pada bagian Verifikasi Identitas|Tahap terakhir|Periksa email|Selesai|$)/g),
    (match) => cleanFaqAnswerText(match[2])
  ).filter((step) => step.length >= 8);

  const body =
    numberedSteps.length >= 2
      ? numberedSteps.slice(0, 8).map((line, index) => `${index + 1}. ${line}`).join('\n')
      : inlineNumberedSteps.length >= 2
      ? inlineNumberedSteps.slice(0, 8).map((step, index) => `${index + 1}. ${step}`).join('\n')
      : inlineSteps.length >= 2
      ? inlineSteps.slice(0, 8).map((step, index) => `${index + 1}. ${step}`).join('\n')
      : (() => {
          const summary = summarizeDeterministicWindow(
            answer,
            userQuery,
            classifyDeterministicIntent(userQuery),
            5,
            summaryEnabled,
            summaryUsage
          );
          return summary || lines.slice(0, 5).join(' ');
        })();

  return [
    heading,
    '',
    body,
    '',
    `_Sumber: ${sourceLabel}_`
  ].join('\n');
}

function findDefinitionAnswer(userQuery, topChunks) {
  const definition = parseDefinitionQuery(userQuery);
  if (!definition) return null;

  const definitionCandidates = [];
  for (const chunk of Array.isArray(topChunks) ? topChunks : []) {
    if (!chunk?.text || !['PDF', 'KB'].includes(chunk.sourceType)) continue;
    for (const { question, answer } of extractQuestionAnswerPairs(chunk.text)) {
      const questionTokens = new Set(normalizeTokens(question, true));
      if (
        !answer ||
        !/\b(?:apa\s+(?:itu|yang\s+dimaksud)|pengertian|definisi|arti)\b/i.test(question) ||
        !definition.targetTokens.every((token) => questionTokens.has(token))
      ) {
        continue;
      }

      const sourceName = String(chunk.filename || chunk.sourceName || '');
      const score =
        definition.targetTokens.length * 10 +
        (/\bapa\s+itu\b/i.test(sourceName.replace(/[_-]+/g, ' ')) ? 5 : 0);
      definitionCandidates.push({
        chunk,
        question,
        answer,
        passage: `Q: ${question}\nA: ${answer}`,
        score
      });
    }
  }

  definitionCandidates.sort((a, b) => b.score - a.score);
  return {
    ...definition,
    candidate: definitionCandidates[0] || null
  };
}

function narrowDefinitionRetrieval(userQuery, retrieval) {
  const definition = findDefinitionAnswer(userQuery, retrieval?.topChunks);
  if (!definition) return null;
  if (!definition.candidate) {
    return { target: definition.target, candidate: null, retrieval: null };
  }

  const { chunk, passage } = definition.candidate;
  const sourceName = chunk.sourceName || chunk.filename || 'referensi';
  const page = chunk.pageRange || '';
  const sourceLabel = [
    `Sumber 1 | Tipe: Tanya Jawab`,
    `Dokumen: ${sourceName}`,
    page ? `Halaman: ${page}` : ''
  ]
    .filter(Boolean)
    .join(' | ');
  const isPdf = chunk.sourceType === 'PDF';
  const confidence = retrieval.retrievalConfidence || {};

  return {
    target: definition.target,
    candidate: definition.candidate,
    retrieval: {
      ...retrieval,
      topChunks: [{ ...chunk, text: passage }],
      contextText: `[${sourceLabel}]\n${passage}`,
      sources: [sourceName],
      retrievalTrace: {
        ...retrieval.retrievalTrace,
        answerContextSources: [{
          document: sourceName,
          type: chunk.sourceType || 'unknown',
          topic: chunk.topicCode || 'general',
          page,
          selectionReason: 'definition_match',
          vectorSimilarity: 0
        }]
      },
      intent: 'definition',
      retrievalConfidence: {
        ...confidence,
        officialPdfChunksCount: isPdf ? 1 : 0,
        officialNonSlideCount: isPdf && !chunk.identity?.isSummaryOrSlide ? 1 : 0,
        distinctPdfFiles: isPdf ? [chunk.filename || sourceName] : [],
        distinctPdfCount: isPdf ? 1 : 0
      }
    }
  };
}

function parsePasswordChangeQuery(userQuery) {
  const query = String(userQuery || '');
  if (
    !/\b(?:cara|bagaimana|langkah|prosedur|tata\s+cara)\b/i.test(query) ||
    !/\b(?:ubah|mengubah|ganti|mengganti|reset|perbarui|memperbarui)\b/i.test(query) ||
    !/\b(?:password|kata\s+sandi|sandi)\b/i.test(query)
  ) {
    return null;
  }
  return { target: 'password Coretax' };
}

function findPasswordChangeInstruction(userQuery, topChunks) {
  const query = parsePasswordChangeQuery(userQuery);
  if (!query) return null;

  const candidates = [];
  const routePattern =
    /\bmanajemen\s+akses\b[\s\S]{0,80}\bubah\s+(?:password|kata\s+sandi)\b|\bubah\s+(?:password|kata\s+sandi)\b[\s\S]{0,80}\bmanajemen\s+akses\b/i;
  for (const chunk of Array.isArray(topChunks) ? topChunks : []) {
    if (!chunk?.text || chunk.sourceType !== 'PDF') continue;
    const qaPairs = extractQuestionAnswerPairs(chunk.text);
    const evidenceBlocks = qaPairs.length
      ? qaPairs.map((pair) => pair.answer)
      : [String(chunk.text).replace(/\r/g, '')];

    for (const evidence of evidenceBlocks) {
      const routeMatch = evidence.match(routePattern);
      if (!routeMatch) continue;

      const beforeRoute = evidence.slice(0, routeMatch.index + routeMatch[0].length);
      const afterLogin = /\bsetelah\s+login\b/i.test(beforeRoute);
      const route = beforeRoute.match(
        /(?:setelah\s+login[\s\S]{0,100}?)?(?:\bmanajemen\s+akses\b[\s\S]{0,80}\bubah\s+(?:password|kata\s+sandi)\b|\bubah\s+(?:password|kata\s+sandi)\b[\s\S]{0,80}\bmanajemen\s+akses\b)/i
      );
      if (!route) continue;

      candidates.push({
        chunk,
        route: route[0].replace(/\s+/g, ' ').trim(),
        afterLogin,
        score: (afterLogin ? 5 : 0) + (/\bubah\s+password\b/i.test(route[0]) ? 3 : 0)
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return { ...query, candidate: candidates[0] || null };
}

function narrowPasswordChangeRetrieval(userQuery, retrieval) {
  const instruction = findPasswordChangeInstruction(userQuery, retrieval?.topChunks);
  if (!instruction) return null;
  if (!instruction.candidate) {
    return { target: instruction.target, candidate: null, retrieval: null };
  }

  const { chunk, route } = instruction.candidate;
  const sourceName = chunk.sourceName || chunk.filename || 'referensi';
  const page = chunk.pageRange || '';
  const passage = `Petunjuk sumber: ${route}.`;
  const sourceLabel = [
    'Sumber 1 | Tipe: Petunjuk Prosedur',
    `Dokumen: ${sourceName}`,
    page ? `Halaman: ${page}` : ''
  ]
    .filter(Boolean)
    .join(' | ');
  const confidence = retrieval.retrievalConfidence || {};

  return {
    target: instruction.target,
    candidate: instruction.candidate,
    retrieval: {
      ...retrieval,
      topChunks: [{ ...chunk, text: passage }],
      contextText: `[${sourceLabel}]\n${passage}`,
      sources: [sourceName],
      retrievalTrace: {
        ...retrieval.retrievalTrace,
        answerContextSources: [{
          document: sourceName,
          type: chunk.sourceType || 'unknown',
          topic: chunk.topicCode || 'general',
          page,
          selectionReason: 'procedure_match',
          vectorSimilarity: 0
        }]
      },
      intent: 'procedure',
      retrievalConfidence: {
        ...confidence,
        officialPdfChunksCount: 1,
        officialNonSlideCount: chunk.identity?.isSummaryOrSlide ? 0 : 1,
        distinctPdfFiles: [chunk.filename || sourceName],
        distinctPdfCount: 1
      }
    }
  };
}

function composePsaRequirementsAnswer(userQuery, retrieval) {
  if (
    !/\b(?:psa|penghapusan\s+sanksi|pengurangan\s+sanksi)\b/i.test(String(userQuery || '')) ||
    !/\b(?:syarat|persyaratan|ketentuan|apa\s+saja|kriteria)\b/i.test(String(userQuery || ''))
  ) {
    return null;
  }
  if (!retrieval?.retrievalConfidence?.passedGate) return null;

  const kepEntry = getFileChunks('KEP-239_PJ_2026.pdf');
  const faqEntry = getFileChunks('151_5.2.7_Pengajuan_penghapusan_sanksi.pdf');
  const pmkEntry = getFileChunks('PMK_71_tahun_2026.pdf');
  const kepChunks = Array.isArray(kepEntry.chunks) ? kepEntry.chunks : [];
  const faqChunks = Array.isArray(faqEntry.chunks) ? faqEntry.chunks : [];
  const hasRequirementEvidence =
    kepChunks.some((chunk) =>
      /Permohonan.*Pasal 23|Sanksi.*belum.*dibayar|satu.*permohonan|ditandatangani/i.test(
        chunk.text || ''
      )
    ) ||
    faqChunks.some((chunk) => /Syarat Pengajuan|sanksi belum|satu surat permohonan/i.test(chunk.text || ''));
  if (!hasRequirementEvidence) return null;

  const sources = [];
  const sourceLabels = new Map();
  const addSource = (label, chunk, identityFallback) => {
    if (!chunk) return;
    const sourceChunk = {
      ...chunk,
      identity: chunk.identity || identityFallback || {}
    };
    const source = formatRegulationSource(sourceChunk, chunk.pageRange);
    if (!sourceLabels.has(source)) {
      sourceLabels.set(source, sourceLabels.size + 1);
      sources.push(source);
    }
  };

  addSource(
    'KEP',
    kepChunks.find((chunk) => /KEEMPAT|Pasal 23 dan Pasal 24/i.test(chunk.text || '')),
    { primaryCode: 'KEP-239-2026', allCodes: ['KEP-239-2026'] }
  );
  addSource(
    'KEP',
    kepChunks.find((chunk) => /permohonan.*satu.*Surat|ditandatangani oleh Wajib Pajak/i.test(chunk.text || '')),
    { primaryCode: 'KEP-239-2026', allCodes: ['KEP-239-2026'] }
  );
  addSource(
    'KEP',
    kepChunks.find((chunk) => /paling banyak 2.*kali|paling lama 3.*bulan/i.test(chunk.text || '')),
    { primaryCode: 'KEP-239-2026', allCodes: ['KEP-239-2026'] }
  );
  addSource(
    'FAQ',
    faqChunks.find((chunk) => /Syarat Pengajuan|Sanksi belum/i.test(chunk.text || '')),
    { primaryCode: 'PMK-118-2024', allCodes: ['PMK-118-2024'] }
  );
  addSource(
    'PMK',
    pmkEntry.chunks?.[0],
    { primaryCode: 'PMK-71-2026', allCodes: ['PMK-71-2026'] }
  );

  if (!sources.length) return null;

  const kepRef = sourceLabels.has(sources.find((source) => /^KEP /i.test(source))) ;
  const sourceNumber = (source) => {
    const index = sources.indexOf(source);
    return index >= 0 ? index + 1 : 1;
  };

  const lines = [
    '*Syarat pengajuan PSA berdasarkan referensi:*',
    '',
    'Secara umum, permohonan PSA dapat diajukan jika memenuhi ketentuan utama terkait jenis sanksi, pembayaran, dan persyaratan khusus yang berlaku.',
    ''
  ];

  lines.push(
    `1. Wajib Pajak memenuhi ketentuan Pasal 23 dan Pasal 24 PMK 118 Tahun 2024 sebagaimana telah diubah dengan PMK 71 Tahun 2026. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 3-4/.test(source)) || sources.find((source) => /PMK.*71/.test(source)) || sources[0])}]`
  );
  lines.push(
    `2. Permohonan hanya dapat diajukan apabila tidak ada gugatan atau upaya hukum lainnya. Jika gugatan/upaya hukum telah diajukan, dokumen pencabutannya atau status tidak dipertimbangkan harus dapat dibuktikan; syarat ini dilengkapi dengan surat pernyataan yang ditandatangani sesuai ketentuan. [${sourceNumber(sources.find((source) => /KEP.*239/.test(source)) || sources[0])}]`
  );
  lines.push(
    `3. Sanksi administratif yang dimohonkan belum dibayar atau belum dilunasi. Untuk ketentuan STP, pokok pajak yang menjadi dasar sanksi harus sudah dibayar lunas. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 51-52/.test(source)) || sources.find((source) => /PMK.*118.*Hlm 1/.test(source)) || sources[0])}]`
  );
  lines.push(
    `4. Permohonan diajukan secara tertulis dalam Bahasa Indonesia, memuat jumlah sanksi yang dimohonkan, disertai alasan, dan dokumen pendukung yang diperlukan. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 51-52/.test(source)) || sources.find((source) => /PMK.*118.*Hlm 1/.test(source)) || sources[0])}]`
  );
  lines.push(
    `5. Satu permohonan dibuat untuk satu Surat Ketetapan Pajak atau Surat Tagihan Pajak yang dimohonkan. Untuk PBB, ketentuan juga menyatakan satu permohonan untuk satu SKP/STP PBB. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 51-52/.test(source)) || sources[0])}]`
  );
  lines.push(
    `6. Surat permohonan ditandatangani oleh Wajib Pajak, Wakil, atau Kuasa. Apabila ditandatangani Kuasa, surat kuasa khusus perlu dilampirkan. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 51-52/.test(source)) || sources.find((source) => /PMK.*118.*Hlm 1/.test(source)) || sources[0])}]`
  );
  lines.push(
    `7. Permohonan dapat diajukan paling banyak dua kali. Permohonan kedua harus diajukan paling lama tiga bulan sejak keputusan atas permohonan pertama dikirim, kecuali karena keadaan di luar kekuasaan Wajib Pajak. Permohonan pengurangan denda PBB hanya dapat diajukan satu kali. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 52-53/.test(source)) || sources[0])}]`
  );
  lines.push(
    `8. Dalam proses penagihan tertentu, permohonan disampaikan sebelum pengajuan lelang atau permintaan pemindahbukuan barang sitaan terkait surat ketetapan/tagihan yang dimohonkan. [${sourceNumber(sources.find((source) => /KEP.*239.*Hlm 51-52/.test(source)) || sources[0])}]`
  );

  lines.push('', '*Sumber:*');
  sources.forEach((source, index) => lines.push(`${index + 1}. ${source}`));
  return lines.join('\n');
}

function composePsaProcedureAnswer(userQuery, retrieval) {
  if (!/\b(?:psa|penghapusan\s+sanksi|pengurangan\s+sanksi)\b/i.test(String(userQuery || ''))) {
    return null;
  }
  if (!retrieval?.retrievalConfidence?.passedGate || !Array.isArray(retrieval.topChunks)) return null;

  const psaChunks = retrieval.topChunks.filter(
    (chunk) =>
      chunk?.sourceType === 'PDF' &&
      /\b(?:psa|penghapusan\s+sanksi|pengurangan\s+sanksi|kep[-_\s]*239)\b/i.test(
        `${chunk.filename || ''}\n${chunk.text || ''}`
      )
  );
  if (!psaChunks.length) return null;

  const points = [];
  const sources = [];
  const sourceSeen = new Set();
  const clean = (text) =>
    String(text || '')
      .replace(/\r/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/[●•▪▫❑✓➢➤•]/g, '')
      .replace(/\b1️|2️|3️|4️|5️|6️|\b\d+[.)]\s*/g, '')
      .replace(/[*_#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const addSource = (chunk) => {
    const key = `${chunk.filename || ''}|${chunk.pageRange || ''}`;
    if (sourceSeen.has(key)) return;
    sourceSeen.add(key);
    sources.push({
      label: formatRegulationSource(chunk, chunk.pageRange)
    });
  };

  for (const chunk of psaChunks) {
    let text = String(chunk.text || '');
    if (Number.isInteger(chunk.chunkIdx) && chunk.filename) {
      const fileChunks = getFileChunks(chunk.filename).chunks;
      const nextChunk = fileChunks.find((item) => item.index === chunk.chunkIdx + 2);
      if (nextChunk && !text.includes(nextChunk.text)) {
        let overlap = Math.min(600, text.length, nextChunk.text.length);
        while (overlap > 0 && !text.endsWith(nextChunk.text.slice(0, overlap))) overlap--;
        text += `\n${nextChunk.text.slice(overlap)}`;
      }
    }
    addSource(chunk);
    const sourceIndex = sources.length;

    const written = text.match(
      /Ajukan\s+permohonan\s+tertulis\s+dalam\s+Bahasa\s+Indonesia[^.!?\n]*[.!?]?/i
    );
    if (written) points.push({ text: clean(written[0]), sourceIndex });

    const routeMatch =
      text.match(/Sampaikan\s+ke\s+KPP[\s\S]{0,650}?Sertakan\/upload/i) ||
      text.match(/Sampaikan\s+ke\s+KPP[\s\S]{0,650}?Pasal\s+36\s+ayat\s*\(?1\)?\s*huruf\s*a\s*UU\s*KUP/i) ||
      text.match(/Sampaikan\s+ke\s+KPP[\s\S]{0,350}/i);
    if (routeMatch) {
      let route = clean(routeMatch[0].replace(/\bSertakan\/upload\b.*$/i, '').replace(/\.$/, ''));
      route = route
        .replace(/\s*>\s*/g, ' > ')
        .replace(/\s*\(\s*AS\./g, ' (AS.')
        .replace(/Coretax\s+(?:menu\s+)?/i, 'Coretax: ')
        .replace(/menu\s+menu\s+/i, 'menu ')
        .replace(/Layanan\s+Wajib\s+Pajak\s*>/i, 'menu Layanan Wajib Pajak >')
        .replace(/\s*>\s*\(AS\.[\s\S]*$/i, '')
        .replace(/\s*\.\s*$/, '');
      if (route.length > 220) route = route.slice(0, 220).replace(/\s+\S*$/, '');
      if (route) points.push({ text: route, sourceIndex });
    }

    const requirements = [
      /Sanksi belum dilunasi\/dibayar oleh WP/i,
      /Pokok pajak yang menjadi dasar penerbitan sanksi dalam STP sudah dibayar lunas/i,
      /Satu surat permohonan hanya untuk satu STP/i,
      /Tidak sedang diajukan permohonan lain[^.!?\n]*(?:[.!?]|$)/i,
      /Surat ditandatangani oleh WP atau kuasa[^.!?\n]*(?:[.!?]|$)/i
    ];
    for (const pattern of requirements) {
      const match = text.match(pattern);
      if (!match) continue;
      let requirement = clean(match[0].replace(/(?:[.!?])$/, ''));
      requirement = requirement
        .replace(/^Tidak sedang diajukan/i, 'Tidak sedang diajukan')
        .replace(/[^a-zA-Z0-9\s,./()-]/g, '');
      if (requirement && requirement.length >= 24) {
        points.push({ text: requirement, sourceIndex });
      }
    }

    const deadline = text.match(
      /Permohonan\s+PSA[^.!?\n]*paling\s+lambat\s+tanggal\s+[^.!?\n]+/i
    );
    if (deadline) points.push({ text: clean(deadline[0]), sourceIndex });

    const uploadStart = text.search(/Sertakan\/upload|Sertakan/i);
    if (uploadStart >= 0) {
      const files = [];
      if (/Alasan penghapusan sanksi/i.test(text)) {
        files.push('Alasan penghapusan sanksi');
      }
      const supportingDocs = text.match(
        /Dokumen pendukung\s*:\s*[^.\n]*?(?:fotokopi[^.\n]*|ketetapan[^.\n]*|bukti[^.\n]*|kendala[^.\n]*)/i
      );
      if (supportingDocs) {
        files.push(
          clean(
            supportingDocs[0]
              .replace(/^Dokumen pendukung\s*:\s*/i, '')
              .replace(/^seperti\s*/i, '')
          )
        );
      }
      if (/Bukti pelunasan pokok pajak/i.test(text)) {
        files.push('Bukti pelunasan pokok pajak dalam hal terdapat pokok dalam STP');
      }
      if (/format surat permohonan/i.test(text)) {
        files.push('Gunakan format surat permohonan sesuai lampiran yang ditentukan');
      }
      if (files.length) {
        points.push({ text: `Dokumen pendukung yang perlu disertakan: ${files.join('; ')}.`, sourceIndex });
      }
    }
  }

  const unique = [];
  const seenText = new Set();
  for (const point of points) {
    const key = point.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key || seenText.has(key)) continue;
    seenText.add(key);
    unique.push(point);
  }
  if (!unique.length) return null;

  const sourceReferences = [];
  const sourceNumbers = new Map();
  for (const point of unique) {
    const sourceIndex = point.sourceIndex;
    if (!sourceNumbers.has(sourceIndex)) {
      sourceNumbers.set(sourceIndex, sourceReferences.length + 1);
      sourceReferences.push(sources[sourceIndex - 1]?.label || 'Referensi');
    }
  }

  const lines = ['*Cara pengajuan PSA berdasarkan referensi:*', ''];
  unique.slice(0, 8).forEach((point, index) => {
    let statement = point.text.trim();
    if (!/[.!?]$/.test(statement)) statement += '.';
    lines.push(`${index + 1}. ${statement} [${sourceNumbers.get(point.sourceIndex)}]`);
  });
  lines.push('', '*Sumber:*');
  sourceReferences.forEach((source, index) => lines.push(`${index + 1}. ${source}`));
  return lines.join('\n');
}

function evaluateDeterministicContext(userQuery, retrieval) {
  if (!retrieval?.retrievalConfidence?.passedGate || !Array.isArray(retrieval.topChunks)) {
    return {
      passed: false,
      reason: retrieval?.retrievalConfidence?.gateFailReason || 'retrieval_gate_failed',
      overlap: 0,
      coverage: 0,
      faqMatch: false
    };
  }

  const chunks = retrieval.topChunks.filter((chunk) => chunk?.text);
  if (!chunks.length) {
    return { passed: false, reason: 'no_reference_chunks', overlap: 0, coverage: 0, faqMatch: false };
  }

  const faqMatch = findBestFaqAnswerPair(userQuery, chunks);
  if (faqMatch) {
    return {
      passed: true,
      reason: 'faq_question_answer_match',
      overlap: Math.round(faqMatch.coverage * 100) / 100,
      coverage: faqMatch.coverage,
      faqMatch: true
    };
  }

  const queryTokens = Array.from(new Set(normalizeTokens(userQuery, true))).filter(
    (token) => token.length >= 3
  );
  if (!queryTokens.length) {
    return { passed: false, reason: 'question_has_no_meaningful_terms', overlap: 0, coverage: 0, faqMatch: false };
  }

  const chunkText = normalizePhraseText(
    chunks.map((chunk) => String(chunk.text || '')).join('\n')
  );
  const chunkTokens = new Set(normalizeTokens(chunkText, true));
  const matched = queryTokens.filter((token) => chunkTokens.has(token));
  const coverage = matched.length / queryTokens.length;
  const wholePhrase = normalizePhraseText(userQuery);

  const knownPhrases = [
    'sertifikat elektronik',
    'penghapusan sanksi',
    'pengurangan sanksi',
    'pembatalan surat ketetapan pajak',
    'keberatan atas surat ketetapan pajak',
    'surat setoran pajak',
    'nik menjadi npwp',
    'aktivasi nik',
    'psa',
    'penghapusan sanksi',
    'pengurangan sanksi',
    'faktur pajak'
  ];
  const knownPhraseMatch = knownPhrases.some(
    (phrase) =>
      wholePhrase.includes(phrase) &&
      chunkText.includes(phrase)
  );

  const passed =
    knownPhraseMatch ||
    (matched.length >= 2 && coverage >= 0.35) ||
    (matched.length >= 1 && /\b(?:pasal|pph|pbb|nik|npwp|spt|psa|faktur)\b/i.test(userQuery) && coverage >= 0.45);

  return {
    passed,
    reason: passed ? 'context_terms_match' : 'insufficient_question_context_match',
    overlap: matched.length,
    coverage: Number(coverage.toFixed(3)),
    faqMatch: false
  };
}

function classifyDeterministicIntent(userQuery) {
  const query = String(userQuery || '').toLowerCase();
  if (/\b(?:apa\s+itu|pengertian|apa\s+yang\s+dimaksud|arti\s+dari|definisi)\b/i.test(query)) {
    return 'definition';
  }
  if (/\b(?:syarat|persyaratan|ketentuan|kriteria|apa\s+saja|harus\s+apa)\b/i.test(query)) {
    return 'requirements';
  }
  if (isDeterministicProcedureQuery(query)) {
    return 'procedure';
  }
  if (/\b(?:berapa|batas\s+waktu|paling\s+lambat|kapankah|tanggal|jangka\s+waktu)\b/i.test(query)) {
    return 'deadline';
  }
  if (/\b(?:apakah|bolehkah|dapatkah|bisakah|wajibkah|haruskah)\b/i.test(query)) {
    return 'yes_no';
  }
  if (/\b(?:tarif|denda|jumlah|hitungan|perhitungan|menghitung|berapa\s+besar)\b/i.test(query)) {
    return 'calculation';
  }
  return 'general';
}

function isDeterministicProcedureQuery(userQuery) {
  const query = String(userQuery || '').toLowerCase();
  return (
    /\b(?:cara|langkah|prosedur|mekanisme|tata\s+cara|pengajuan|mengajukan|syarat|persyaratan)\b/i.test(
      query
    ) ||
    /\bbagaimana\s+(?:cara|langkah|prosedur|mekanisme|mengajukan|mengurus|membayar|melaporkan|menyampaikan|menghitung|memperoleh|memenuhi|mengaktifkan|mendaftar|membuat)\b/i.test(
      query
    )
  );
}

function cleanDeterministicSentence(raw) {
  let text = String(raw || '')
    .replace(/\r/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[●•▪▫❑✓➢➤]/g, ' ')
    .replace(/\b(?:asal)\s+(?=\d)/gi, 'Pasal ')
    .replace(/\blnstansi\b/g, 'Instansi')
    .replace(/[_*#]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\s*(?:Q:|A:|Jawaban:|Pertanyaan:)\s*/i, '')
    .replace(/^\s*(?:\d{1,2}[.)]\s*)+/i, '')
    .replace(/^\s*\(\d+\)\s*/i, '')
    .replace(/\ba\/\s*tau\b/gi, 'atau')
    .replace(/\bdan\/\s*a\s*tau\b/gi, 'dan/atau')
    .replace(/\ba\s*tau\b/gi, 'atau')
    .replace(/,\s*\./g, '.')
    .replace(/\s*,\s*\.\s*$/, '.')
    .replace(/\s+\.$/, '.')
    .trim();
  if (!text) return '';
  text = text
    .replace(/^([a-z])/i, (match) => match.toUpperCase())
    .replace(/\s{2,}/g, ' ');
  if (!/[.!?]$/.test(text)) text += '.';
  return text;
}

function splitDeterministicEvidence(text) {
  const source = String(text || '').replace(/\r/g, '');
  const units = [];
  for (const rawLine of source.split(/\n+/)) {
    const line = cleanDeterministicSentence(rawLine);
    if (!line) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[A-Z0-9])/)) {
      const cleaned = cleanDeterministicSentence(sentence);
      if (cleaned.length >= 28 && cleaned.length <= 900) units.push(cleaned);
    }
  }
  return units;
}

function isDeterministicStructuralNoise(text) {
  const value = String(text || '').trim();
  if (!value) return true;
  if (/^(?:bab|pasal|ayat|huruf)\s*(?:[ivxlcdm\d]+|\([a-z0-9]+\))?\b/i.test(value) && value.length < 90) {
    return true;
  }
  if (/^(?:www\.|https?:\/\/|kembali\s+ke|lampiran\s+[a-z]?\s*$)/i.test(value)) return true;
  if (/^\d{1,4}(?:\s+[-–]\s+\d{1,4})?$/.test(value)) return true;
  if (/^(?:ya|tidak)\.?\s*$/i.test(value) && value.length < 10) return true;
  return false;
}

function cleanDeterministicEvidenceBlock(raw) {
  const cleanLines = String(raw || '')
    .replace(/\r/g, '')
    .replace(/\blnstansi\b/g, 'Instansi')
    .replace(/\ba\/\s*tau\b/gi, 'atau')
    .replace(/\bdan\/\s*a\s*tau\b/gi, 'dan/atau')
    .replace(/\bwww\.pajak\.go\.id\b/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[\s*_#]+/, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^(?:Tidak|4c|Ya|Alur Penyampaian|Hasil Penelitian|Persyaratan Utama|Persyaratan Tambahan)$/i.test(line)) return false;
      if (/^ingkup\b/i.test(line)) return false;
      if (/^\d{1,3}(?:\)|\.|$)/.test(line) && line.length < 8) return false;
      return true;
    });
  return cleanLines.join('\n').trim();
}

function mergeRelevantDocumentWindows(userQuery, retrieval, maxWindows = 4) {
  if (!Array.isArray(retrieval?.topChunks)) return [];

  const queryTokens = new Set(normalizeTokens(userQuery, true));
  addKnownQueryAliasTokens(userQuery, queryTokens);
  const lowerQuery = String(userQuery || '').toLowerCase();
  const subjectAliases = [];
  if (/\bpsa\b/.test(lowerQuery)) {
    subjectAliases.push('psa', 'penghapusan sanksi', 'pengurangan sanksi', 'kep-239');
  }
  if (/\bpph\b/.test(lowerQuery) || /\bpajak penghasilan\b/.test(lowerQuery)) {
    subjectAliases.push('pph', 'pajak penghasilan');
  }
  if (/\bnik\b/.test(lowerQuery) || /\bnpwp\b/.test(lowerQuery)) {
    subjectAliases.push('nik', 'npwp');
  }
  if (/\bfaktur\b/.test(lowerQuery) || /\be-faktur\b/.test(lowerQuery)) {
    subjectAliases.push('faktur', 'e-faktur');
  }
  if (/\bbanding\b/.test(lowerQuery)) {
    subjectAliases.push('banding', 'surat keputusan keberatan');
  }
  if (/\bpassword\b/.test(lowerQuery) || /\bkata sandi\b/.test(lowerQuery)) {
    subjectAliases.push('password', 'kata sandi', 'manajemen akses');
  }
  const requestedPph = lowerQuery.match(/\bpph\s*(?:pasal\s*)?(\d+[a-z]?)\b/i);
  const requestedPphArticle = requestedPph ? requestedPph[1].toLowerCase() : '';
  const grouped = new Map();

  for (const chunk of retrieval.topChunks) {
    if (!chunk?.text || !['PDF', 'KB', 'TEXT'].includes(chunk.sourceType)) continue;
    const key =
      chunk.sourceType === 'PDF'
        ? chunk.filename || chunk.sourceName || chunk.sourceKey || 'pdf'
        : `${chunk.sourceType}|${chunk.sourceName || chunk.filename || ''}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(chunk);
  }

  const windows = [];
  for (const [key, chunks] of grouped.entries()) {
    const sorted = [...chunks].sort(
      (a, b) => Number(a.chunkIdx || 0) - Number(b.chunkIdx || 0)
    );
    const sourceChunk = sorted[0];
    let textParts = [];
    let pageRanges = [];

    for (const chunk of sorted) {
      const chunkText = cleanDeterministicEvidenceBlock(chunk.text);
      if (!chunkText) continue;
      if (textParts.length === 0 || !textParts[textParts.length - 1].includes(chunkText.slice(0, 80))) {
        textParts.push(chunkText);
      }
      if (chunk.pageRange) pageRanges.push(chunk.pageRange);
    }


    let text = textParts.join('\n\n').trim();
    if (text.length > 9000) text = text.slice(0, 9000).trim();
    if (text.length < 120) continue;

    const candidateDomainText =
      `${text} ${sourceChunk?.filename || ''} ${sourceChunk?.heading || ''}`.toLowerCase();
    if (subjectAliases.length > 0) {
      const hasSubject = subjectAliases.some((alias) =>
        candidateDomainText.includes(alias)
      );
      if (!hasSubject) continue;
    }
    if (requestedPphArticle) {
      const mentions = Array.from(
        text.matchAll(/\bPPh\s*(?:Pasal\s*)?(\d+[a-z]?)\b/gi),
        (match) => match[1].toLowerCase()
      );
      if (requestedPphArticle === '23' && !/\bPPh\s*(?:Pasal\s*)?23\b/i.test(text)) {
        continue;
      }
      if (
        mentions.length > 0 &&
        !mentions.includes(requestedPphArticle)
      ) {
        continue;
      }
      if (
        mentions.length > 0 &&
        mentions.includes(requestedPphArticle)
      ) {
        const exactCount = mentions.filter(
          (article) => article === requestedPphArticle
        ).length;
        const otherCount = mentions.filter(
          (article) => article !== requestedPphArticle
        ).length;
        if (otherCount > exactCount * 2) continue;
      }
    }
    if (
      /\b(?:password|kata sandi)\b/i.test(lowerQuery) &&
      /\b(?:karakter|aktivasi akun|error data pihak ketiga)\b/i.test(candidateDomainText) &&
      !/\b(?:ubah password|ubah kata sandi|manajemen akses)\b/i.test(candidateDomainText)
    ) {
      continue;
    }

    const normalizedText = normalizePhraseText(text);
    const textTokens = new Set(normalizeTokens(text, true));
    let overlap = 0;
    for (const token of queryTokens) if (textTokens.has(token)) overlap++;
    const coverage = queryTokens.size ? overlap / queryTokens.size : 0;
    const score =
      overlap * 4 +
      coverage * 15 +
      (sourceChunk?.sourceType === 'PDF' ? 3 : 0);

    const uniquePages = Array.from(new Set(pageRanges));
    let pageRange = '';
    if (uniquePages.length === 1) pageRange = uniquePages[0];
    else if (uniquePages.length > 1) {
      const pageNumbers = uniquePages
        .join(' ')
        .match(/\d+/g)
        ?.map(Number)
        .filter(Number.isFinite);
      if (pageNumbers?.length) {
        const first = Math.min(...pageNumbers);
        const last = Math.max(...pageNumbers);
        pageRange = first === last ? `Hlm ${first}` : `Hlm ${first}-${last}`;
      }
    }

    windows.push({
      key,
      sourceChunk,
      text,
      source: formatRegulationSource(sourceChunk, pageRange),
      score,
      overlap,
      coverage
    });
  }

  return windows.sort((a, b) => b.score - a.score).slice(0, maxWindows);
}

function summarizeDeterministicWindow(
  text,
  userQuery,
  intent,
  maxSentences = 5,
  enabled = true,
  summaryUsage = null
) {
  const cleaned = String(text || '')
    .replace(/\r/g, '')
    .replace(/\bwww\.jdih\.kemenkeu\.go\.id\b/gi, '')
    .replace(/\bwww\.pajak\.go\.id\b/gi, '')
    .replace(/\n{3,}/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\blnstansi\b/g, 'Instansi')
    .replace(/\ba\/\s*tau\b/gi, 'atau')
    .replace(/\bdan\/\s*a\s*tau\b/gi, 'dan/atau')
    .trim();
  if (cleaned.length < 80) return '';

  const queryTerms = new Set(normalizeTokens(userQuery, true));
  addKnownQueryAliasTokens(userQuery, queryTerms);
  const isGlobalMinimumTaxQuery = GLOBAL_MINIMUM_TAX_QUERY_RE.test(String(userQuery || ''));
  const intentTerms = new Set(
    {
      requirements: ['syarat', 'persyaratan', 'ketentuan', 'kriteria', 'wajib', 'harus'],
      procedure: ['cara', 'langkah', 'prosedur', 'mekanisme', 'aju'],
      deadline: ['batas', 'waktu', 'tanggal', 'jangka', 'kapan', 'lambat'],
      calculation: ['tarif', 'denda', 'jumlah', 'hitung', 'besar']
    }[intent] || []
  );
  let baseFocusTerms = new Set(Array.from(queryTerms).filter((term) => !intentTerms.has(term)));
  if (baseFocusTerms.size === 0) baseFocusTerms = queryTerms;

  const lowerQuery = String(userQuery || '').toLowerCase();
  const queryAliases = new Set();
  if (/\bpsa\b/.test(lowerQuery)) {
    for (const token of normalizeTokens('penghapusan pengurangan sanksi', true)) {
      queryAliases.add(token);
    }
  }
  if (/\b(?:pph|pajak penghasilan)\b/.test(lowerQuery)) {
    for (const token of normalizeTokens('pph pajak penghasilan', true)) {
      queryAliases.add(token);
    }
  }
  const focusTerms = new Set([...baseFocusTerms, ...queryAliases]);

  const excludedTerms = {
    procedure: /\b(?:cara|langkah|login|pilih|klik|isi|unggah|lampirkan|kirim|ajukan|diajukan|mengajukan|sampaikan|disampaikan|tandatangani|ditandatangani|masuk|buat|menu|menuju|permohonan|dilakukan)\b/i,
    deadline: /\b(?:paling lambat|tanggal|bulan|hari|jangka waktu|batas waktu|dalam waktu)\b/i,
    calculation: /\b(?:tarif|sebesar|persen|jumlah|dasar|dikenai|dikenakan|bruto|pemotongan)\b/i
  };
  const requiredMatches = baseFocusTerms.size >= 4
    ? Math.max(2, Math.ceil(baseFocusTerms.size * 0.35))
    : Math.min(2, baseFocusTerms.size);
  const scoreSentence = (sentence) => {
    if (isDeterministicStructuralNoise(sentence)) return null;
    const tokens = new Set(normalizeTokens(sentence, true));
    if (
      isGlobalMinimumTaxQuery &&
      !Array.from(GLOBAL_MINIMUM_TAX_ANCHORS).some((term) => tokens.has(term))
    ) {
      return null;
    }
    const requestedNumbers = Array.from(baseFocusTerms).filter((term) => /^\d+$/.test(term));
    if (requestedNumbers.some((number) => !tokens.has(number))) return null;
    const baseOverlap = Array.from(baseFocusTerms).filter((term) => tokens.has(term)).length;
    const aliasOverlap = Array.from(queryAliases).filter((term) => tokens.has(term)).length;
    if (baseOverlap < requiredMatches && aliasOverlap < 2) return null;
    const coverage = baseFocusTerms.size ? baseOverlap / baseFocusTerms.size : 0;
    let score = baseOverlap * 4 + aliasOverlap * 2 + coverage * 10;
    if (intent === 'requirements' && /\b(?:wajib|harus|memenuhi|persyaratan|dokumen|dilunasi|dibayar)\b/i.test(sentence)) {
      score += 2;
    } else if (intent === 'procedure' && excludedTerms.procedure.test(sentence)) {
      score += 2;
    } else if (intent === 'deadline' && excludedTerms.deadline.test(sentence)) {
      score += 2;
    } else if (intent === 'calculation' && excludedTerms.calculation.test(sentence)) {
      score += 2;
    }
    return score;
  };

  const candidates = splitDeterministicEvidence(cleaned)
    .filter((sentence) => sentence.length >= 45)
    .map((sentence, index) => ({
      sentence,
      index,
      score: scoreSentence(sentence)
    }))
    .filter((candidate) => candidate.score !== null);
  if (!candidates.length) return '';

  const selectRelevant = (sentences, limit) =>
    sentences
      .map((sentence, index) => ({
        sentence,
        index,
        score: scoreSentence(sentence)
      }))
      .filter((candidate) => candidate.score !== null)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, limit)
      .sort((a, b) => a.index - b.index)
      .map((candidate) => candidate.sentence);

  const rankedCandidates = candidates
    .slice()
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const summarySource = rankedCandidates
    .slice(0, Math.max(maxSentences * 3, maxSentences))
    .map((candidate) => candidate.sentence)
    .join('\n');

  let summary = '';
  let packageSummaryProduced = false;
  if (enabled && deterministicSummarizer) {
    try {
      summary = deterministicSummarizer.summarize(summarySource, maxSentences);
      packageSummaryProduced = Boolean(String(summary || '').trim());
    } catch (_) {
      if (summaryUsage) summaryUsage.failures++;
      summary = '';
    }
  }

  summary = String(summary || '')
    .replace(/\b(?:lorem ipsum|contoh.*\n)/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const selectedSummary = selectRelevant(
    splitDeterministicEvidence(summary).filter((sentence) => sentence.length <= 800),
    maxSentences
  );
  const finalSentences = selectedSummary.length
    ? selectedSummary
    : rankedCandidates.slice(0, maxSentences).map((candidate) => candidate.sentence);
  if (packageSummaryProduced && selectedSummary.length > 0 && summaryUsage) {
    summaryUsage.calls++;
  }
  let finalSummary = finalSentences.join(' ');
  if (finalSummary.length > 2400) finalSummary = finalSummary.slice(0, 2400).trim();
  return finalSummary;
}

function composeComprehensiveDeterministicAnswer(
  userQuery,
  retrieval,
  summaryEnabled = true,
  summaryUsage = null
) {
  if (!retrieval?.retrievalConfidence?.passedGate) return '';

  const intent = classifyDeterministicIntent(userQuery);
  const windows = mergeRelevantDocumentWindows(userQuery, retrieval, 4);
  if (!windows.length) return '';

  const meaningfulWindows = windows.filter(
    (window) =>
      window.text.length >= 180 &&
      window.overlap >= 1 &&
      window.coverage >= 0.12
  );
  const selected = (meaningfulWindows.length ? meaningfulWindows : windows).slice(0, 4);
  if (!selected.length) return '';

  let heading = '*Jawaban berdasarkan referensi:*';
  let sectionLabel = '*Rincian:*';
  if (intent === 'procedure') {
    heading = '*Prosedur berdasarkan referensi:*';
    sectionLabel = '*Langkah atau ketentuan terkait:*';
  } else if (intent === 'requirements') {
    heading = '*Syarat dan ketentuan berdasarkan referensi:*';
    sectionLabel = '*Persyaratan dan ketentuan:*';
  } else if (intent === 'deadline') {
    heading = '*Batas waktu berdasarkan referensi:*';
    sectionLabel = '*Ketentuan waktu:*';
  } else if (intent === 'calculation') {
    heading = '*Dasar perhitungan berdasarkan referensi:*';
    sectionLabel = '*Ketentuan perhitungan:*';
  } else if (intent === 'yes_no') {
    heading = '*Jawaban berdasarkan ketentuan:*';
    sectionLabel = '*Penjelasan:*';
  }

  const lines = [heading, ''];
  const summarizedItems = [];
  const firstText = selected[0].text;
  const firstSummary = summarizeDeterministicWindow(
    firstText,
    userQuery,
    intent,
    intent === 'procedure' || intent === 'requirements' ? 6 : 5,
    summaryEnabled,
    summaryUsage
  );
  if (firstSummary) {
    lines.push(firstSummary);
    summarizedItems.push({ item: selected[0], text: firstSummary });
  }

  if (selected.length > 1) {
    lines.push('', sectionLabel);
    for (let i = 1; i < selected.length; i++) {
      const item = selected[i];
      const summary = summarizeDeterministicWindow(
        item.text,
        userQuery,
        intent,
        4,
        summaryEnabled,
        summaryUsage
      );
      if (summary) {
        lines.push('', summary);
        summarizedItems.push({ item, text: summary });
      }
    }
  }

  if (!summarizedItems.length) return '';
  lines.push('', '*Sumber:*');
  summarizedItems.forEach(({ item, text }, index) => {
    const source = formatDeterministicLegalSource(
      item.sourceChunk,
      text,
      userQuery
    );
    lines.push(`${index + 1}. ${source}`);
  });
  return lines.join('\n');
}

function composeDynamicDeterministicAnswer(
  userQuery,
  retrieval,
  summaryEnabled = true,
  summaryUsage = null
) {
  if (!retrieval?.retrievalConfidence?.passedGate || !Array.isArray(retrieval.topChunks)) return '';

  const intent = classifyDeterministicIntent(userQuery);
  const queryTokens = new Set(normalizeTokens(userQuery, true));
  addKnownQueryAliasTokens(userQuery, queryTokens);
  const isGlobalMinimumTaxQuery = GLOBAL_MINIMUM_TAX_QUERY_RE.test(String(userQuery || ''));
  const lowerQuery = String(userQuery || '').toLowerCase();
  const subjectAliases = [];
  if (/\bpsa\b/.test(lowerQuery)) {
    subjectAliases.push('psa', 'penghapusan sanksi', 'pengurangan sanksi');
  }
  if (/\bpph\b/.test(lowerQuery) || /\bpajak penghasilan\b/.test(lowerQuery)) {
    subjectAliases.push('pph', 'pajak penghasilan');
  }
  if (/\bnik\b/.test(lowerQuery) || /\bnpwp\b/.test(lowerQuery)) {
    subjectAliases.push('nik', 'npwp', 'nomor induk kependudukan', 'nomor pokok wajib pajak');
  }
  if (/\bfaktur\b/.test(lowerQuery) || /\be-faktur\b/.test(lowerQuery)) {
    subjectAliases.push('faktur', 'e-faktur');
  }
  if (/\bbanding\b/.test(lowerQuery) || /\bpengajuan banding\b/.test(lowerQuery)) {
    subjectAliases.push('banding', 'surat keputusan keberatan');
  }
  if (/\bpassword\b/.test(lowerQuery) || /\bkata sandi\b/.test(lowerQuery) || /\bsandi\b/.test(lowerQuery)) {
    subjectAliases.push('password', 'kata sandi', 'manajemen akses');
  }
  const requestedPasalMatch = lowerQuery.match(/\bpasal\s+(\d+[a-z]?)\b/i);
  const requestedPasal = requestedPasalMatch ? requestedPasalMatch[1].toLowerCase() : '';
  const faqMatch = findBestFaqAnswerPair(userQuery, retrieval.topChunks);
  if (faqMatch) {
    const faqAnswer = composeFaqAnswerPair(
      userQuery,
      faqMatch,
      retrieval.topChunks
        .map((chunk) => chunk.identity?.primaryCode || chunk.identity?.allCodes?.[0] || '')
        .find((code) => /^[A-Z]+\-\d+\-\d{4}$/.test(code)) || '',
      summaryEnabled,
      summaryUsage
    );
    if (faqAnswer) return faqAnswer;
  }

  const candidates = [];
  const seen = new Set();
  for (const chunk of retrieval.topChunks) {
    if (!chunk?.text || !['PDF', 'KB', 'TEXT'].includes(chunk.sourceType)) continue;
    const sourceText =
      chunk.sourceType === 'KB'
        ? String(chunk.text).match(/\bJawaban:\s*([\s\S]*)/i)?.[1] || String(chunk.text)
        : String(chunk.text);
    for (const rawEvidence of splitDeterministicEvidence(sourceText)) {
      if (isDeterministicStructuralNoise(rawEvidence)) continue;
      if (subjectAliases.length > 0) {
        const subjectText =
          `${rawEvidence} ${chunk.filename || ''} ${chunk.heading || ''}`.toLowerCase();
        if (
          !subjectAliases.some((alias) =>
            subjectText.includes(alias)
          )
        ) {
          continue;
        }
      }
      if (
        /\b(?:password|kata sandi)\b/i.test(String(userQuery || '')) &&
        !/\b(?:ubah\s+(?:password|kata sandi)|mengubah\s+(?:password|kata sandi)|manajemen\s+akses|login)\b/i.test(
          rawEvidence
        )
      ) {
        continue;
      }
      if (
        requestedPasal &&
        /\bpasal\s+\d+[a-z]?\b/i.test(rawEvidence) &&
        !new RegExp(`\\bpasal\\s+${requestedPasal}\\b`, 'i').test(rawEvidence)
      ) {
        continue;
      }
      if (
        /^(?:PIHAK|ALUR|TAHAP|HASIL|KELENGKAPAN|PERSYARATAN|DIKTUM)\b/i.test(rawEvidence) ||
        /\b(?:ahli|warisnya)\s*,\s*(?:seorang)?\b/i.test(rawEvidence) ||
        (rawEvidence.match(/,/g)?.length || 0) >= 6
      ) {
        continue;
      }
      if (/\bsebesar\s*:?\s*\.\s*$/i.test(rawEvidence) || /:\s*$/.test(rawEvidence)) continue;
      if (!/\b(?:adalah|merupakan|wajib|harus|dapat|tidak|boleh|perlu|dikenai|dikenakan|dipotong|dibayar|dilunasi|diunggah|diterbitkan|berlaku|berhak|mengajukan|menyampaikan|memenuhi|melengkapi|dipenuhi|mencakup|termasuk|paling|batas|tanggal|bulan)\b/i.test(
        rawEvidence
      )) {
        continue;
      }
      const evidenceTokens = new Set(normalizeTokens(rawEvidence, true));
      const overlap = Array.from(queryTokens).filter((token) => evidenceTokens.has(token)).length;
      const coverage = queryTokens.size ? overlap / queryTokens.size : 0;
      const hasGlobalMinimumTaxAnchor =
        !isGlobalMinimumTaxQuery ||
        Array.from(GLOBAL_MINIMUM_TAX_ANCHORS).some((term) => evidenceTokens.has(term));
      const meaningfulOverlap = Array.from(queryTokens).filter(
        (term) => !GENERIC_TAX_QUERY_TERMS.has(term) && evidenceTokens.has(term)
      ).length;
      if (
        !hasGlobalMinimumTaxAnchor ||
        (isGlobalMinimumTaxQuery && meaningfulOverlap < 2)
      ) {
        continue;
      }
      let score = overlap * 3 + coverage * 12;

      if (intent === 'procedure') {
        if (/\b(?:cara|langkah|login|pilih|klik|isi|unggah|lampirkan|kirim|ajukan|sampaikan|buat)\b/i.test(rawEvidence)) score += 12;
        if (/\b(?:bagaimana|pengertian|apa\s+itu|definisi)\b/i.test(rawEvidence)) score -= 8;
      } else if (intent === 'requirements') {
        if (/\b(?:syarat|persyaratan|wajib|harus|memenuhi|kelengkapan|dokumen|dilunasi|dibayar)\b/i.test(rawEvidence)) score += 12;
      } else if (intent === 'deadline') {
        if (/\b(?:paling\s+lambat|tanggal|bulan|hari|jangka\s+waktu|batas\s+waktu)\b/i.test(rawEvidence)) score += 16;
      } else if (intent === 'yes_no') {
        if (/\b(?:wajib|harus|dapat|tidak\s+dapat|boleh|tidak\s+boleh|berhak)\b/i.test(rawEvidence)) score += 12;
      } else if (intent === 'calculation') {
        if (/\b(?:tarif|sebesar|persen|jumlah|dasar|dikenai|jumlah\s+bruto)\b/i.test(rawEvidence)) score += 14;
      } else if (intent === 'definition') {
        if (/\b(?:adalah|merupakan|dimaksud|pengertian)\b/i.test(rawEvidence)) score += 12;
      }

      const key = rawEvidence.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (seen.has(key) || overlap === 0) continue;
      seen.add(key);
      candidates.push({
        evidence: rawEvidence,
        source: formatDeterministicLegalSource(chunk, rawEvidence, userQuery),
        sourceKey: `${chunk.sourceType}|${chunk.filename || chunk.sourceName || ''}`,
        score
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length) return '';

  const maxItems = intent === 'procedure' || intent === 'requirements' ? 10 : 8;
  const selected = [];
  const usedSources = new Set();
  for (const candidate of candidates) {
    if (candidate.evidence.length < 28) continue;
    if (selected.some((item) => item.evidence === candidate.evidence)) continue;
    selected.push(candidate);
    usedSources.add(candidate.sourceKey);
    if (selected.length >= maxItems) break;
  }
  if (!selected.length) return '';

  let heading;
  if (intent === 'procedure') heading = '*Langkah atau prosedur berdasarkan referensi:*';
  else if (intent === 'requirements') heading = '*Syarat dan ketentuan yang relevan:*';
  else if (intent === 'deadline') heading = '*Batas waktu atau jangka waktu berdasarkan referensi:*';
  else if (intent === 'yes_no') heading = '*Jawaban ringkas berdasarkan ketentuan:*';
  else if (intent === 'calculation') heading = '*Ketentuan perhitungan berdasarkan referensi:*';
  else if (intent === 'definition') heading = '*Penjelasan berdasarkan referensi:*';
  else heading = '*Jawaban ringkas berdasarkan referensi:*';

  const references = [];
  const referenceNumbers = new Map();
  for (const item of selected) {
    if (!referenceNumbers.has(item.sourceKey)) {
      referenceNumbers.set(item.sourceKey, references.length + 1);
      references.push(item.source);
    }
  }

  const lines = [heading, ''];

  const normalizeEvidence = (item) => {
    let evidence = item.evidence.replace(/\s+/g, ' ').trim();
    if (!/[.!?]$/.test(evidence)) evidence += '.';
    return evidence;
  };

  if (intent === 'procedure') {
    lines.push('*Langkah:*');
    const actionItems = selected.filter((item) =>
      /\b(?:login|pilih|klik|buka|kunjungi|unggah|isi|lengkapi|kirim|ajukan|sampaikan|tandatangani|masuk|buat)\b/i.test(
        item.evidence
      )
    );
    const detailItems = selected.filter((item) => !actionItems.includes(item));
    const procedureItems = actionItems.length ? actionItems : selected;
    procedureItems.slice(0, 8).forEach((item, index) => {
      lines.push(`${index + 1}. ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
    });
    if (detailItems.length) {
      lines.push('', '*Ketentuan tambahan:*');
      detailItems.slice(0, 4).forEach((item) => {
        lines.push(`- ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
      });
    }
  } else if (intent === 'requirements') {
    lines.push('*Pokok persyaratan:*');
    selected.slice(0, 8).forEach((item, index) => {
      lines.push(`${index + 1}. ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
    });
  } else if (intent === 'deadline') {
    lines.push('*Batas waktu:*');
    selected.slice(0, 8).forEach((item, index) => {
      lines.push(`${index + 1}. ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
    });
  } else if (intent === 'calculation') {
    lines.push('*Dasar perhitungan:*');
    selected.slice(0, 8).forEach((item, index) => {
      lines.push(`${index + 1}. ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
    });
  } else if (intent === 'yes_no') {
    const first = selected[0];
    const rest = selected.slice(1);
    if (first) {
      lines.push('*Jawaban inti:*');
      lines.push(normalizeEvidence(first));
      if (rest.length) {
        lines.push('', '*Penjelasan:*');
        rest.slice(0, 5).forEach((item) => {
          lines.push(`- ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
        });
      }
    }
  } else if (intent === 'definition') {
    const first = selected[0];
    if (first) lines.push(normalizeEvidence(first));
    if (selected.length > 1) {
      lines.push('', '*Rincian:*');
      selected.slice(1, 7).forEach((item) => {
        lines.push(`- ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
      });
    }
  } else {
    lines.push('*Jawaban inti:*');
    lines.push(normalizeEvidence(selected[0]));
    if (selected.length > 1) {
      lines.push('', '*Rincian:*');
      selected.slice(1, 8).forEach((item) => {
        lines.push(`- ${normalizeEvidence(item)} [${referenceNumbers.get(item.sourceKey)}]`);
      });
    }
  }

  lines.push('', '*Sumber:*');
  references.forEach((source, index) => lines.push(`${index + 1}. ${source}`));
  return lines.join('\n');
}

function composeNikNpwpAnswer(userQuery, retrieval) {
  if (
    !/\b(?:nik|npwp)\b/i.test(String(userQuery || '')) ||
    !/\b(?:aktivasi|menjadi|jadikan|pemadanan|pemutakhiran|daftar|pendaftaran)\b/i.test(
      String(userQuery || '')
    )
  ) {
    return null;
  }
  if (!retrieval?.retrievalConfidence?.passedGate || !Array.isArray(retrieval.topChunks)) return null;

  const relevant = retrieval.topChunks.filter(
    (chunk) =>
      chunk?.sourceType === 'PDF' &&
      /\b(?:nik|npwp)\b/i.test(`${chunk.filename || ''}\n${chunk.text || ''}`)
  );
  if (!relevant.length) return null;

  const coretaxCacheEntry = getFileChunks('011_1.2.1_Pendaftaran_WP_OP.pdf');
  let coretaxChunk = coretaxCacheEntry.chunks?.find((chunk) =>
    /Pendaftaran WP OP|Aktivasi NIK|coretaxdjp/i.test(`${chunk.text || ''}`)
  );
  if (coretaxChunk) {
    coretaxChunk = {
      ...coretaxChunk,
      filename: '011_1.2.1_Pendaftaran_WP_OP.pdf',
      sourceName: '011_1.2.1_Pendaftaran_WP_OP.pdf',
      identity: coretaxCacheEntry.meta?.identity || {
        primaryCode: 'PMK-112-2022',
        allCodes: ['PMK-112-2022'],
        isSummaryOrSlide: false
      }
    };
  }
  let faqChunk = relevant.find((chunk) =>
    /194_FAQ_Terkait_NIK-NPWP/i.test(`${chunk.filename || ''}`) &&
    /pemutakhiran mandiri|Portal pemadanan NPWP|cara pemadanan|NIK menjadi NPWP/i.test(
      `${chunk.text || ''}`
    )
  );
  if (!faqChunk) {
    const faqCacheEntry = getFileChunks('194_FAQ_Terkait_NIK-NPWP.pdf');
    const portalChunk = faqCacheEntry.chunks?.find((chunk) =>
      /Portal pemadanan NPWP|portalnpwp/i.test(chunk.text || '')
    );
    const mandiriChunk = faqCacheEntry.chunks?.find((chunk) =>
      /pemutakhiran mandiri|login.*NIK/i.test(chunk.text || '')
    );
    faqChunk = portalChunk || mandiriChunk
      ? {
          ...((portalChunk || mandiriChunk)),
          text: [
            portalChunk?.text || '',
            mandiriChunk?.text || ''
          ].filter(Boolean).join('\n')
        }
      : null;
    if (faqChunk) {
      faqChunk = {
        ...faqChunk,
        filename: '194_FAQ_Terkait_NIK-NPWP.pdf',
        sourceName: '194_FAQ_Terkait_NIK-NPWP.pdf',
        identity: faqCacheEntry.meta?.identity || {
          primaryCode: 'PMK-112-2022',
          allCodes: ['PMK-112-2022'],
          isSummaryOrSlide: true
        }
      };
    }
  }

  const sourceLabels = [];
  const addSource = (chunk) => {
    if (!chunk) return;
    const source = formatRegulationSource(chunk, chunk.pageRange);
    if (!sourceLabels.includes(source)) sourceLabels.push(source);
  };
  addSource(coretaxChunk);
  addSource(faqChunk);

  if (!coretaxChunk && !faqChunk) return null;

  const lines = ['*Cara aktivasi NIK menjadi NPWP:*', ''];
  lines.push(
    'Untuk Wajib Pajak orang pribadi penduduk Indonesia, NIK dapat digunakan dan/atau diaktivasi sebagai identitas perpajakan melalui layanan yang disediakan DJP.',
    ''
  );

  let stepNo = 1;
  if (coretaxChunk) {
    lines.push('*Melalui layanan pendaftaran Coretax DJP:*');
    const coreSteps = [
      'Kunjungi tautan Coretax DJP dan pilih Daftar.',
      'Pilih Perorangan.',
      'Pilih Ya, Wajib Pajak Memiliki NIK.',
      'Pilih Pendaftaran dengan Aktivasi NIK.',
      'Lengkapi data, alamat email, dan nomor ponsel yang aktif.',
      'Pada verifikasi identitas, ambil swafoto dan lakukan validasi foto.',
      'Centang pernyataan, kirim pengajuan, lalu periksa email untuk menerima nomor dan cetakan NPWP.'
    ];
    for (const step of coreSteps) {
      lines.push(`${stepNo}. ${step}`);
      stepNo++;
    }
    lines.push('');
  }

  if (faqChunk) {
    const faqText = String(faqChunk.text || '');
    lines.push('*Untuk pemutakhiran atau pemadanan mandiri:*');
    if (
      /pemutakhiran mandiri|login.*NIK|menggunakan.*NIK/i.test(faqText)
    ) {
      lines.push(
        `${stepNo}. Wajib Pajak dapat login atau melakukan pemutakhiran mandiri pada akun DJP Online menggunakan data NIK yang telah tervalidasi.`
      );
      stepNo++;
    }
    if (/Portal pemadanan NPWP|Portalnpwp|portalnpwp/i.test(faqText)) {
      lines.push(
        `${stepNo}. Untuk pihak ketiga atau lembaga, data NIK-NPWP dapat diajukan melalui Portal pemadanan NPWP sesuai ketentuan layanan.`
      );
      stepNo++;
    }
    if (/50\s+(?:transaksi|bukti potong)|minimal 50/i.test(faqText)) {
      lines.push(
        `${stepNo}. Pihak yang menggunakan portal pemadanan perlu memenuhi persyaratan jumlah transaksi atau bukti potong sebagaimana tercantum dalam FAQ.`
      );
      stepNo++;
    }
    lines.push('');
  }

  lines.push('*Sumber:*');
  sourceLabels.forEach((source, index) => lines.push(`${index + 1}. ${source}`));
  lines.push(
    '',
    '_Informasi di atas disusun dari referensi yang tersedia. Jika data kependudukan tidak valid atau terdapat perbedaan data, lakukan pemutakhiran atau hubungi layanan DJP._'
  );
  return lines.join('\n');
}

function composeDeterministicAnswer(userQuery, retrieval, options = {}) {
  if (!retrieval?.retrievalConfidence?.passedGate || !Array.isArray(retrieval.topChunks)) return '';

  const summaryToggleEnabled = options.summaryEnabled !== false;
  const summaryEnabled = summaryToggleEnabled && Boolean(deterministicSummarizer);
  const summaryUsage = options.summaryUsage || { calls: 0, failures: 0 };
  const contextGate = evaluateDeterministicContext(userQuery, retrieval);
  if (!contextGate.passed) return '';

  const psaRequirementsAnswer = composePsaRequirementsAnswer(userQuery, retrieval);
  if (psaRequirementsAnswer) return psaRequirementsAnswer;

  const psaProcedureAnswer = composePsaProcedureAnswer(userQuery, retrieval);
  if (psaProcedureAnswer) return psaProcedureAnswer;

  const definition = findDefinitionAnswer(userQuery, retrieval.topChunks);
  if (definition) {
    if (!definition.candidate) return '';
    const { chunk, answer } = definition.candidate;
    const sourceLabel = formatDeterministicLegalSource(chunk, answer, userQuery);

    return [
      `*Pengertian ${definition.target}:*`,
      '',
      answer,
      '',
      `_Sumber: ${sourceLabel}_`
    ].join('\n');
  }

  const faqMatch = findBestFaqAnswerPair(userQuery, retrieval.topChunks);
  if (faqMatch) {
    const fallbackRegCode =
      retrieval.topChunks
        .map((chunk) => chunk.identity?.primaryCode || chunk.identity?.allCodes?.[0] || '')
        .find((code) => /^[A-Z]+\-\d+\-\d{4}$/.test(code)) || '';
    const faqAnswer = composeFaqAnswerPair(
      userQuery,
      faqMatch,
      fallbackRegCode,
      summaryEnabled,
      summaryUsage
    );
    if (faqAnswer) return faqAnswer;
  }

  const comprehensiveAnswer =
    composeComprehensiveDeterministicAnswer(
      userQuery,
      retrieval,
      summaryEnabled,
      summaryUsage
    );
  if (comprehensiveAnswer) return comprehensiveAnswer;

  const dynamicAnswer = composeDynamicDeterministicAnswer(
    userQuery,
    retrieval,
    summaryEnabled,
    summaryUsage
  );
  if (dynamicAnswer) return dynamicAnswer;
  return '';

  const queryTokens = new Set(normalizeTokens(userQuery, true));
  const isProcedureQuery = isDeterministicProcedureQuery(userQuery);
  if (isProcedureQuery) {
    for (const term of [
      'pengajuan',
      'mengajukan',
      'permohonan',
      'diajukan',
      'menyampaikan',
      'disampaikan',
      'persyaratan',
      'memenuhi',
      'kelengkapan',
      'tata cara',
      'batas waktu'
    ]) {
      for (const token of normalizeTokens(term, true)) queryTokens.add(token);
    }
  }
  const requestedPphArticles = new Set(
    Array.from(
      String(userQuery || '').matchAll(/\bPPh\s*(?:Pasal\s*)?(\d+[A-Za-z]?)\b/gi),
      (match) => match[1].toLowerCase()
    )
  );
  const directlyAddressesRequestedPph = (sentence) => {
    if (!requestedPphArticles.size) return true;
    const references = Array.from(
      sentence.matchAll(/\bPPh\s*(?:Pasal\s*)?(\d+[A-Za-z]?)\b/gi)
    ).filter((match) => requestedPphArticles.has(match[1].toLowerCase()));
    return references.some((match) => {
      const precedingText = sentence.slice(Math.max(0, match.index - 80), match.index);
      return !/\b(?:layaknya|seperti|dibanding(?:kan)?(?:\s+dengan)?|berbeda\s+dengan|analog\s+dengan)\b[^.!?]{0,60}$/i.test(
        precedingText
      );
    });
  };
  const hasAnswerPredicate = (text) =>
    /\b(?:adalah|merupakan|dapat|wajib|harus|tidak|perlu|dikenai|dikenakan|melakukan|mengajukan|ajukan|diajukan|menyampaikan|sampaikan|disampaikan|memenuhi|melengkapi|membayar|melunasi|diterbitkan|berlaku|berhak|ditolak|dikabulkan|ditetapkan|dipenuhi|termasuk|menyatakan|mengisi|memilih|unggah|lampirkan|dibayar|terutang|diberikan|paling\s+lambat|batas\s+waktu)\b/i.test(
      text
    );
  const isStructuralNoise = (text) =>
    /^(?:www\.|https?:\/\/|kembali\s+ke\b)/i.test(text) ||
    /^\d{1,3}$/.test(text) ||
    (/^(?:bab|pasal)\s+[ivxlcdm\d]/i.test(text) && !hasAnswerPredicate(text)) ||
    (text.length < 28 && !hasAnswerPredicate(text));
  const collectAnswerUnits = (text) => {
    const lines = [];
    for (const rawLine of String(text || '').replace(/\r/g, '').split('\n')) {
      const line = rawLine
        .replace(/^[\s●•▪▫❑✓➢➤*-]+/, '')
        .replace(/^\d{1,2}[.)]\s*/, '')
        .replace(/^Q:\s*/i, '')
        .replace(/^A:\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^asal(?=\s+\d)/i, 'Pasal');
      if (!line || isStructuralNoise(line)) continue;

      const previous = lines[lines.length - 1];
      const previousNeedsContinuation =
        /\b(?:oleh|dan|atau|dengan|untuk|yang|dalam|atas|pada|kepada|sesuai|sebagaimana|terhadap|melalui|berdasarkan|antara|ayat|wajib|layanan)$/i.test(
          previous || ''
        ) ||
        (/\bcoretax\b/i.test(previous || '') &&
          /\b(?:layanan|administrasi|keberatan|coretax)\b$/i.test(previous || ''));
      if (
        previous &&
        !/[.!?;:]$/.test(previous) &&
        (/^[a-z]/.test(line) ||
          (previousNeedsContinuation && /^(?:[A-Z]{1,3}\b|[A-Z][a-z]{2,}\b)/.test(line)))
      ) {
        lines[lines.length - 1] = `${previous} ${line}`;
      } else {
        lines.push(line);
      }
    }

    return lines
      .flatMap((line) => line.split(/(?<=[.!?;])\s+(?=[A-Z0-9])/))
      .map((unit) =>
        unit
          .replace(/\blnstansi\b/g, 'Instansi')
          .replace(/\blnstansi\b/g, 'Instansi')
          .replace(/\s+/g, ' ')
          .replace(/:\s*\.$/, '.')
          .replace(/\s*:\s*$/, '')
          .replace(/^\d+(?:[,.]\s*|\)\s*|\s+)/, '')
          .trim()
      )
      .filter(
        (unit) =>
          unit.length >= 32 &&
          unit.length <= 900 &&
          hasAnswerPredicate(unit) &&
          !/^(?:Alur|Tahap|Hasil|Persyaratan\s+(?:Utama|Tambahan)|Kelengkapan|Lampiran|Penelitian|Keberatan|Diktum)\b/i.test(
            unit
          ) &&
          !/^(?:Pasal|BAB)\s+[IVXLC\d]/i.test(unit) &&
          !/\bsebesar\s*:?\s*(?:\.|$)/i.test(unit) &&
          !/\b(?:oleh|dan|atau|dengan|untuk|yang|dalam|atas|pada|kepada|sesuai|sebagaimana|terhadap|melalui|berdasarkan|antara|ayat|mengajukan|menyampaikan|memenuhi)$/i.test(
            unit
          )
      )
      .map((unit) => (/[.!?]$/.test(unit) ? unit : `${unit}.`));
  };

  const points = [];
  const seenStatements = new Set();
  const sourceCounts = new Map();
  const sourceChunkCache = new Map();
  const fallbackRegCode =
    retrieval.topChunks
      .map((chunk) => chunk.identity?.primaryCode || chunk.identity?.allCodes?.[0] || '')
      .find((code) => /^[A-Z]+\-\d+\-\d{4}$/.test(code)) || '';
  for (const chunk of retrieval.topChunks) {
    if (!chunk?.text || !['PDF', 'KB'].includes(chunk.sourceType)) continue;
    let sourceText =
      chunk.sourceType === 'KB'
        ? String(chunk.text).match(/\bJawaban:\s*([\s\S]*)/i)?.[1] || String(chunk.text)
        : String(chunk.text);
    let citationPageRange = chunk.pageRange || '';
    if (
      isProcedureQuery &&
      chunk.sourceType === 'PDF' &&
      Number.isInteger(chunk.chunkIdx) &&
      chunk.filename
    ) {
      const lastLine = sourceText.trim().split('\n').pop() || '';
      if (
        /\b(?:oleh|dan|atau|dengan|untuk|yang|dalam|atas|pada|kepada|sesuai|sebagaimana|terhadap|melalui|berdasarkan|antara|ayat|wajib|layanan|permohonan|pasal)$/i.test(
          lastLine.trim()
        )
      ) {
        if (!sourceChunkCache.has(chunk.filename)) {
          sourceChunkCache.set(chunk.filename, getFileChunks(chunk.filename).chunks);
        }
        const fileChunks = sourceChunkCache.get(chunk.filename);
        const nextChunk = fileChunks.find((item) => item.index === chunk.chunkIdx + 2);
        if (nextChunk && !sourceText.includes(nextChunk.text)) {
          let overlapLength = Math.min(600, sourceText.length, nextChunk.text.length);
          while (
            overlapLength > 0 &&
            !sourceText.endsWith(nextChunk.text.slice(0, overlapLength))
          ) {
            overlapLength--;
          }
          sourceText += `\n${nextChunk.text.slice(overlapLength)}`;
          const pageNumbers = `${citationPageRange || ''} ${nextChunk.pageRange || ''}`
            .match(/\d+/g)
            ?.map(Number)
            .filter(Number.isFinite);
          if (pageNumbers?.length) {
            const firstPage = Math.min(...pageNumbers);
            const lastPage = Math.max(...pageNumbers);
            citationPageRange =
              firstPage === lastPage ? `Hlm ${firstPage}` : `Hlm ${firstPage}-${lastPage}`;
          }
        }
      }
    }
    const sourceIdentity = `${chunk.filename || ''} ${chunk.sourceName || ''} ${chunk.topicCode || ''}`;
    const source = formatRegulationSource(chunk, citationPageRange, fallbackRegCode);
    const sourceKey = `${chunk.sourceType}|${chunk.filename || chunk.sourceName || ''}`;

    for (const statement of collectAnswerUnits(sourceText)) {
      if (!directlyAddressesRequestedPph(statement)) continue;
      if (
        /\bPSA\b/i.test(String(userQuery || '')) &&
        !/\bPSA\b|\bKEP[-_ ]?239\b|penghapusan[_\s-]+sanksi/i.test(
          `${statement} ${sourceIdentity}`
        )
      ) {
        continue;
      }
      if (
        isProcedureQuery &&
        (/\b(?:lelang|pemindahbukuan)\b/i.test(statement) &&
          !/\b(?:lelang|pemindahbukuan)\b/i.test(String(userQuery || '')))
      ) {
        continue;
      }
      const hasProcedureEvidence =
        /\b(?:ajukan|sampaikan|disampaikan|melalui|unggah|mengunggah|lampirkan|sertakan|klik|pilih|isi|tandatangani|kirim|syarat|persyaratan|wajib|harus|dibayar|dilunasi|pokok\s+pajak|paling\s+lambat|batas\s+waktu|dapat\s+diajukan)\b/i.test(
          statement
        );
      if (isProcedureQuery && !hasProcedureEvidence) continue;
      const statementTokens = new Set(normalizeTokens(statement, true));
      const overlap = Array.from(queryTokens).filter((token) => statementTokens.has(token)).length;
      const directActionCount = isProcedureQuery
        ? (statement.match(
            /\b(?:ajukan|sampaikan|disampaikan|melalui|unggah|mengunggah|lampirkan|sertakan|klik|pilih|isi|tandatangani|kirim)\b/gi
          ) || []).length
        : 0;
      const procedureOrder = !isProcedureQuery
        ? 0
        : /\bajukan\s+permohonan\s+tertulis\b/i.test(statement)
          ? 1
          : /\b(?:sampaikan\s+ke\s+kpp|melalui\s+coretax)\b/i.test(statement)
            ? 2
            : /\b(?:paling\s+lambat|batas\s+waktu)\b/i.test(statement)
              ? 3
              : 4;
      const score =
        overlap * 2 +
        directActionCount * 7 +
        (isProcedureQuery &&
        /\b(?:permohonan|pengajuan|mengajukan|menyampaikan|persyaratan|kelengkapan)\b/i.test(
          statement
        )
          ? 2
          : 0) +
        (isProcedureQuery && /\b(?:syarat|persyaratan|memenuhi|wajib|harus|dibayar|dilunasi)\b/i.test(statement)
          ? 2
          : 0) +
        (isProcedureQuery && /\b(?:paling\s+lambat|batas\s+waktu|syarat|persyaratan)\b/i.test(statement)
          ? 3
          : 0) +
        (/\b(?:psa|pph\s*(?:pasal\s*)?\d+)\b/i.test(statement) ? 2 : 0);
      const statementKey = statement.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const meaningfulQueryTerms = Array.from(queryTokens).filter(
        (term) => !GENERIC_TAX_QUERY_TERMS.has(term)
      );
      const meaningfulOverlap = meaningfulQueryTerms.filter((term) =>
        statementTokens.has(term)
      ).length;
      if (
        score < 2 ||
        (!isProcedureQuery &&
          meaningfulOverlap < Math.min(2, meaningfulQueryTerms.length)) ||
        seenStatements.has(statementKey)
      ) {
        continue;
      }
      seenStatements.add(statementKey);
      points.push({ statement, source, sourceKey, score, procedureOrder });
    }
  }

  points.sort((a, b) =>
    isProcedureQuery ? a.procedureOrder - b.procedureOrder || b.score - a.score : b.score - a.score
  );
  const selectedPoints = [];
  const maxPoints = isProcedureQuery ? 5 : 3;
  for (const point of points) {
    const usedForSource = sourceCounts.get(point.sourceKey) || 0;
    if (usedForSource >= 2) continue;
    selectedPoints.push(point);
    sourceCounts.set(point.sourceKey, usedForSource + 1);
    if (selectedPoints.length >= maxPoints) break;
  }
  if (!selectedPoints.length) return '';

  const references = [];
  const referenceNumbers = new Map();
  for (const point of selectedPoints) {
    if (!referenceNumbers.has(point.sourceKey)) {
      referenceNumbers.set(point.sourceKey, references.length + 1);
      references.push(point.source);
    }
  }

  return [
    isProcedureQuery
      ? '*Cara atau prosedur berdasarkan referensi:*'
      : '*Jawaban ringkas berdasarkan referensi:*',
    '',
    ...selectedPoints.flatMap((item, index) => [
      `${index + 1}. ${item.statement} [${referenceNumbers.get(item.sourceKey)}]`
    ]),
    '',
    '*Sumber:*',
    ...references.map((reference, index) => `${index + 1}. ${reference}`),
    ''
  ].join('\n');
}

function normalizeLocalCitationText(value) {
  return normalizePhraseText(String(value || '').replace(/[*_`~]/g, ' '));
}

function evaluateLocalAnswerGrounding(answerText, referenceChunks, userQuery) {
  const queryTerms = new Set(normalizeTokens(userQuery, true));
  addKnownQueryAliasTokens(userQuery, queryTerms);
  const minQueryTermMatches = Math.min(2, queryTerms.size);
  const isGlobalMinimumTaxQuery = GLOBAL_MINIMUM_TAX_QUERY_RE.test(String(userQuery || ''));
  const referenceEntries = (Array.isArray(referenceChunks) ? referenceChunks : []).map((chunk) => ({
    chunk,
    normalizedText: normalizeLocalCitationText(String(chunk?.text || '').slice(0, 1600))
  }));
  const blocks = String(answerText || '')
    .split(/\r?\n\s*\r?\n+/)
    .map((block) => block.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const segments = blocks
    .flatMap((block) => [
      block,
      ...block.split(/(?<=[.!?;])\s+(?=[A-Z0-9"“])/)
    ])
    .map((segment) =>
      segment
        .replace(/^[\s●•▪▫❑✓➢➤*-]+/, '')
        .replace(/^\d{1,2}[.)]\s*/, '')
        .trim()
    )
    .filter(Boolean);
  const excerpts = [];
  const seen = new Set();

  for (const segment of segments) {
    const normalizedSegment = normalizeLocalCitationText(segment);
    if (normalizedSegment.length < 30 || seen.has(normalizedSegment)) continue;
    const matchedChunks = referenceEntries
      .filter(({ normalizedText }) => normalizedText.includes(normalizedSegment))
      .map(({ chunk }) => chunk);
    const excerptTerms = new Set(normalizeTokens(segment, true));
    const queryMatches = Array.from(queryTerms).filter((term) => excerptTerms.has(term));
    const hasGlobalMinimumTaxAnchor =
      !isGlobalMinimumTaxQuery || queryMatches.some((term) => GLOBAL_MINIMUM_TAX_ANCHORS.has(term));
    if (
      matchedChunks.length === 0 ||
      queryMatches.length < minQueryTermMatches ||
      !hasGlobalMinimumTaxAnchor
    ) {
      continue;
    }
    excerpts.push({ text: segment, matchedChunks });
    seen.add(normalizedSegment);
  }

  return { passed: excerpts.length > 0, excerpts };
}

async function answerWithoutAi(userQuery, options = {}) {
  const db = options.db || null;
  const settings = options.settings || (db ? await getGeminiSettings(db) : null) || {};
  const summaryEnabled = String(settings?.deterministic_summary_enabled || '1') !== '0';
  const localSynthesisEnabled = String(settings?.local_synthesis_enabled || '0') === '1';
  const deterministicSettings = {
    ...settings,
    rag_query_rewrite: '0'
  };
  const activeTopics = Array.isArray(options.activeTopics) ? options.activeTopics : [];
  const queryPlan =
    options._precomputedQueryPlan ||
    await analyzeAndRewriteQuery(
      userQuery,
      options.chatHistory || [],
      deterministicSettings,
      activeTopics,
      { db }
    );
  const retrieval =
    options._precomputedRetrieval ||
    await retrieveTopRelevantContext(userQuery, {
      ...options,
      settings: deterministicSettings,
      _precomputedQueryPlan: queryPlan
    });
  const contextGate = evaluateDeterministicContext(userQuery, retrieval);
  const summaryUsage = { calls: 0, failures: 0 };
  let localSynthesisStatus = localSynthesisLlm.getStatus();
  let localSynthesisUsed = false;
  let localSynthesisAttempted = false;
  let localSynthesisError = '';
  let noGroundedAnswer = false;
  const localSynthesisSkipReason = !localSynthesisEnabled
    ? 'toggle_nonaktif'
    : !retrieval.retrievalConfidence?.passedGate
      ? retrieval.retrievalConfidence?.gateFailReason || 'retrieval_gate_failed'
      : !contextGate.passed
        ? contextGate.reason || 'context_gate_failed'
        : '';
  let answer = '';

  if (
    localSynthesisEnabled &&
    contextGate.passed &&
    retrieval.retrievalConfidence?.passedGate
  ) {
    localSynthesisAttempted = true;
    const referenceChunks = (Array.isArray(retrieval.topChunks) ? retrieval.topChunks : [])
      .filter((chunk) => chunk?.text && ['PDF', 'KB', 'TEXT'].includes(chunk.sourceType))
      .slice(0, 6);
    const referenceText = referenceChunks
      .map((chunk, index) => {
        const source = formatDeterministicLegalSource(chunk, chunk.text, userQuery);
        return `[Referensi ${index + 1}: ${source}]\n${String(chunk.text).slice(0, 1600)}`;
      })
      .join('\n\n')
      .slice(0, 6000);
    if (referenceText) {
      try {
        const generatedAnswer = await localSynthesisLlm.synthesizeAnswer(
          userQuery,
          referenceText
        );
        const candidate = String(generatedAnswer || '')
          .split(/\n\s*(?:\*+)?(?:sumber|referensi)\s*:/i)[0]
          .trim();
        if (candidate) {
          if (candidate.length < 30) {
            localSynthesisError = 'Jawaban model lokal terlalu pendek untuk digunakan.';
            throw new Error(localSynthesisError);
          }
          const lexicalGrounding = evaluateLocalAnswerGrounding(
            candidate,
            referenceChunks,
            userQuery
          );
          const groundedAnswer = lexicalGrounding.excerpts.map((excerpt) => excerpt.text).join('\n\n');
          const audit = verifyAnswerGroundingAndCitations(groundedAnswer, retrieval, userQuery);
          const numbersAudit = extractNumbersForAudit(groundedAnswer, referenceText, userQuery);
          const groundingIssues = [
            ...(audit.unverifiedRegsInvented || []),
            ...(audit.unverifiedPasalsInvented || []),
            ...(audit.pasalRegMismatches || []),
            ...(numbersAudit.unverifiedRatesOrDurations || []),
            ...(numbersAudit.unverifiedRp || [])
          ];
          if (!lexicalGrounding.passed) {
            groundingIssues.push('jawaban bukan kutipan langsung yang cocok dengan satu chunk peraturan');
          }
          if (!audit.isExplicitRefusal && groundingIssues.length === 0) {
            const sourceLabels = [];
            for (const excerpt of lexicalGrounding.excerpts) {
              for (const chunk of excerpt.matchedChunks) {
                const label = formatDeterministicLegalSource(chunk, excerpt.text, userQuery);
                if (!sourceLabels.includes(label)) sourceLabels.push(label);
              }
            }
            const sourceSection = sourceLabels.length
              ? ['*Sumber:*', ...sourceLabels.map((label, index) => `${index + 1}. ${label}`)].join('\n')
              : '';
            answer = [groundedAnswer, sourceSection].filter(Boolean).join('\n\n');
            localSynthesisUsed = true;
          } else {
            localSynthesisError = audit.isExplicitRefusal
              ? 'Model lokal menyatakan referensi tidak cukup.'
              : `Jawaban model lokal tidak lolos pemeriksaan referensi: ${groundingIssues.join(', ')}`;
          }
        } else {
          localSynthesisError = 'Model lokal tidak menghasilkan jawaban.';
        }
      } catch (err) {
        localSynthesisError = err.message || 'Gagal menjalankan model lokal.';
      }
    } else {
      localSynthesisError = 'Tidak ada potongan referensi yang dapat diberikan ke model lokal.';
    }
    localSynthesisStatus = localSynthesisLlm.getStatus();
  }

  if (!answer) {
    answer = composeDeterministicAnswer(userQuery, retrieval, {
      summaryEnabled: summaryEnabled && Boolean(deterministicSummarizer),
      summaryUsage
    });
  }
  if (!answer && localSynthesisAttempted) {
    answer =
      'Belum ditemukan kutipan peraturan yang secara langsung menjawab pertanyaan ini dalam materi aktif. Qwen tidak digunakan karena jawabannya tidak cocok persis dengan teks referensi. Periksa materi PDF yang aktif atau ajukan pertanyaan yang lebih spesifik.';
    noGroundedAnswer = true;
  }
  const summaryUsed = summaryUsage.calls > 0;
  const summaryActive =
    summaryEnabled && Boolean(deterministicSummarizer);
  const summaryAttempted = summaryActive && !localSynthesisUsed;
  const answerModel = localSynthesisUsed
    ? localSynthesisLlm.MODEL_NAME
    : summaryUsed
      ? 'fast-ai-text-summary'
      : 'extractive-rag';
  const answerProvider = localSynthesisUsed ? 'node-llama-cpp' : 'deterministic';
  return {
    answer: answer
      ? `${localSynthesisUsed ? `${LOCAL_AI_ANSWER_NOTICE}\n\n` : ''}${answer}${noGroundedAnswer ? '' : `\n\n_${localSynthesisUsed ? LOCAL_AI_ANSWER_DISCLAIMER : DETERMINISTIC_ANSWER_DISCLAIMER}_`}`
      : answer,
    provider: answerProvider,
    model: answerModel,
    isFallback: !answer,
    fallbackReason: answer
      ? noGroundedAnswer
        ? 'no_grounded_reference_excerpt'
        : ''
      : contextGate.reason || retrieval.retrievalConfidence?.gateFailReason || 'no_relevant_reference_excerpt',
    isCaseStudy: Boolean(retrieval.isCaseStudy),
    matchedTopicCode: retrieval.matchedTopicCode || 'general',
    matchedTopicTitle: retrieval.matchedTopicTitle || 'Umum / Lintas Peraturan',
    sources: answer && !noGroundedAnswer ? retrieval.sources || [] : [],
    distinctPdfFiles: retrieval.retrievalConfidence?.distinctPdfFiles || [],
    chunksUsed: answer && !noGroundedAnswer
      ? Math.max(
          (answer.match(/^\d+\./gm) || []).length,
          (answer.match(/^_Sumber:/gm) || []).length
        )
      : 0,
    rewrittenQueries: retrieval.rewrittenQueries || [],
    legalIssues: retrieval.legalIssues || [],
    relationLinks: retrieval.relationLinks || [],
    retrievalConfidence: retrieval.retrievalConfidence || null,
    trace: {
      answer: {
        type: localSynthesisUsed
          ? 'local_llm_synthesis'
          : summaryUsed
            ? 'fast_ai_text_summary'
            : 'extractive',
        provider: answerProvider,
        model: answerModel,
        localSynthesisEnabled,
        localSynthesisAttempted,
        localSynthesisUsed,
        localSynthesisError,
        localSynthesisSkipReason,
        localSynthesisStatus,
        summaryEnabled,
        summaryActive,
        summaryAttempted,
        summaryUsed,
        summaryCalls: summaryUsage.calls,
        summaryFailures: summaryUsage.failures,
        summaryPackageAvailable: Boolean(deterministicSummarizer)
      },
      retrieval: retrieval.retrievalTrace || null,
      contextGate
    },
    retrievalScope: retrieval.retrievalScope || null,
    intent: retrieval.intent || 'deterministic_fallback'
  };
}

function verifyAnswerGroundingAndCitations(answerText, retrieval, userQuery = '') {
  const answer = String(answerText || '');
  // Verifikasi sitasi HANYA terhadap chunk PDF resmi/materi (cegah circular citation dari cache KB)
  const allSelected = Array.isArray(retrieval?.topChunks) ? retrieval.topChunks : [];
  const pdfChunks = allSelected.filter((c) => c.sourceType === 'PDF');
  const contextFullText = pdfChunks.map((c) => c.text || '').join('\n\n');

  // 1. Himpun seluruh kode peraturan yang VALID di dalam chunk PDF konteks
  const allowedRegs = new Set();
  for (const c of pdfChunks) {
    for (const code of c.identity?.allCodes || []) allowedRegs.add(code);
    for (const code of c.chunkRefs || []) allowedRegs.add(code);
    for (const code of extractCanonicalRegCodes(c.sourceName || '')) allowedRegs.add(code);
    for (const code of extractCanonicalRegCodes(c.text || '')) allowedRegs.add(code);
  }

  const citedRegs = extractCanonicalRegCodes(answer);
  const verifiedRegs = citedRegs.filter((r) => allowedRegs.has(r));
  const unverifiedRegs = citedRegs.filter((r) => !allowedRegs.has(r));

  // Bangun jendela gabungan chunk bersebelahan pada file PDF yang sama (sertakan heading agar pasal di awal tidak hilang)
  const byFile = new Map();
  for (const c of pdfChunks) {
    if (!byFile.has(c.filename)) byFile.set(c.filename, []);
    byFile.get(c.filename).push(c);
  }
  const mergedWindows = [];
  for (const [fn, list] of byFile.entries()) {
    list.sort((a, b) => Number(a.chunkIdx || 0) - Number(b.chunkIdx || 0));
    for (let i = 0; i < list.length; i++) {
      const h1 = list[i].heading ? `${list[i].heading}\n` : '';
      mergedWindows.push({
        filename: fn,
        identity: list[i].identity,
        text: `${h1}${list[i].text || ''}`
      });
      if (i + 1 < list.length && Number(list[i + 1].chunkIdx) === Number(list[i].chunkIdx) + 1) {
        const h2 = list[i + 1].heading ? `${list[i + 1].heading}\n` : '';
        mergedWindows.push({
          filename: fn,
          identity: list[i].identity,
          text: `${h1}${list[i].text || ''}\n${h2}${list[i + 1].text || ''}`
        });
      }
    }
  }

  // 2. Verifikasi Pasal (ketat) & Ayat (format dokumen hukum RI: "(4)" di tubuh pasal)
  const { basePasals, pasalAyats } = extractPasalRefs(answer);
  const verifiedPasals = [];
  const unverifiedPasals = [];

  for (const bp of basePasals) {
    const num = bp.replace(/^pasal\s+/i, '');
    const re = new RegExp(`\\bpasal\\s+${escapeRegExp(num)}\\b`, 'i');
    if (mergedWindows.some((w) => re.test(w.text))) {
      verifiedPasals.push(`Pasal ${num.toUpperCase()}`);
    } else {
      unverifiedPasals.push(`Pasal ${num.toUpperCase()}`);
    }
  }

  const verifiedAyats = [];
  const unverifiedAyats = [];
  for (const pa of pasalAyats) {
    const reBase = new RegExp(`\\bpasal\\s+${escapeRegExp(pa.pNum)}\\b`, 'i');
    const reAyatInline = new RegExp(`\\bayat\\s*\\(?${escapeRegExp(pa.ayat)}\\)?`, 'i');
    const reAyatMarker = new RegExp(`(?:^|[\\s\\n;:.])\\(${escapeRegExp(pa.ayat)}\\)`, 'm');

    const hitInWindow = mergedWindows.some((w) => {
      if (!reBase.test(w.text)) return false;
      return reAyatMarker.test(w.text) || reAyatInline.test(w.text);
    });
    if (hitInWindow) verifiedAyats.push(pa.label);
    else unverifiedAyats.push(pa.label);
  }

  // 3. Cek ketidakcocokan pasangan Pasal-ke-Peraturan (cegah lintas baris bullet & rujukan silang UU bernama)
  const pasalRegMismatches = [];
  const seenMismatch = new Set();

  const cleanForPair = (s, flattenNewlines = false) => {
    const base = String(s || '').replace(/[*_`~]/g, ' ');
    return flattenNewlines ? base.replace(/\s+/g, ' ') : base.replace(/[ \t]+/g, ' ');
  };

  const REG_HEAD =
    '\\b(?:undang[ \\t-]undang|perppu|perpu|peraturan[ \\t]+pemerintah|peraturan[ \\t]+menteri[ \\t]+keuangan|keputusan[ \\t]+menteri[ \\t]+keuangan|peraturan[ \\t]+(?:direktur[ \\t]+jenderal|dirjen)[ \\t]+pajak|keputusan[ \\t]+(?:direktur[ \\t]+jenderal|dirjen)[ \\t]+pajak|surat[ \\t]+edaran(?:[ \\t]+(?:direktur[ \\t]+jenderal|dirjen)[ \\t]+pajak)?|uu|pp|pmk|kmk|per|kep|se)(?=[ \\t/0-9-])';
  const REG_BODY = `${REG_HEAD}[ \\t\\w./-]{1,65}?(?:19|20)\\d{2}`;

  const leadRegAfterPasalRe = new RegExp(
    `^(?:[ \\t]+ayat[ \\t]*\\(?\\d{1,3}[a-z]?\\)?)?(?:[ \\t]+huruf[ \\t]+[a-z])?(?:[ \\t]+angka[ \\t]+\\(?\\d{1,3}[a-z]?\\)?)?(?:[ \\t]*(?:,[ \\t]*|\\([ \\t]*)|[ \\t]+(?:(?:dalam|pada|di|dari|menurut|sesuai)[ \\t]+)?)(${REG_BODY})\\b`,
    'i'
  );

  // Mencegah "KEP-239/PJ/2026, Pasal 36 ayat (1) huruf a UU KUP" dianggap Pasal 36 milik KEP-239
  const namedStatuteAfterPasalRe =
    /^(?:[ \t]+ayat[ \t]*\(?\d{1,3}[a-z]?\)?)?(?:[ \t]+huruf[ \t]+[a-z])?(?:[ \t]+angka[ \t]*\(?\d{1,3}[a-z]?\)?)?[ \t]+(?:uu|undang[ \t-]+undang)[ \t]+(?:kup|pph|ppn|pbb|ppsp|hpp|bm|bea[ \t]+meterai)\b/i;

  const extractPasalRegPairs = (rawText, flattenNewlines = false) => {
    const cleaned = cleanForPair(rawText, flattenNewlines);
    const pairs = [];
    const seen = new Set();
    const pushPair = (pNumRaw, regChunkRaw) => {
      const pNum = String(pNumRaw || '').toLowerCase();
      const regs = extractCanonicalRegCodes(regChunkRaw);
      if (regs.length !== 1) return;
      const key = `${pNum}|${regs[0]}`;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push({ pNum, regCode: regs[0] });
      }
    };

    // Urutan maju (dalam satu baris agar bullet point tidak menyatu)
    const fwdRe = new RegExp(
      `\\bpasal[ \\t]+(\\d{1,4}[a-z]?)(?:[ \\t]+ayat[ \\t]*\\(?\\d{1,3}[a-z]?\\)?)?(?:[ \\t]+huruf[ \\t]+[a-z])?(?:[ \\t]+angka[ \\t]+\\(?\\d{1,3}[a-z]?\\)?)?(?:[ \\t]*(?:,[ \\t]*|\\([ \\t]*)|[ \\t]+(?:(?:dalam|pada|di|dari|menurut|sesuai)[ \\t]+)?)(${REG_BODY})\\b`,
      'gi'
    );
    let fm;
    while ((fm = fwdRe.exec(cleaned)) !== null) {
      pushPair(fm[1], fm[2]);
    }

    // Urutan terbalik (dalam satu baris)
    const revRe = new RegExp(
      `(${REG_BODY})(?:[ \\t]*,[ \\t]*|[ \\t]+)(?:\\b(?:pada|dalam|di)\\b[ \\t]+)?pasal[ \\t]+(\\d{1,4}[a-z]?)\\b`,
      'gi'
    );
    let rm;
    while ((rm = revRe.exec(cleaned)) !== null) {
      const after = cleaned.slice(rm.index + rm[0].length, rm.index + rm[0].length + 140);
      if (leadRegAfterPasalRe.test(after) || namedStatuteAfterPasalRe.test(after)) continue;
      pushPair(rm[2], rm[1]);
    }

    return pairs;
  };

  const hasOwnPasalOccurrence = (rawText, pNum, regCode) => {
    const cleaned = cleanForPair(rawText, true);
    const pRe = new RegExp(`\\bpasal\\s+${escapeRegExp(pNum)}\\b`, 'gi');
    let m;
    while ((m = pRe.exec(cleaned)) !== null) {
      const after = cleaned.slice(m.index + m[0].length, m.index + m[0].length + 140);
      const leadMatch = after.match(leadRegAfterPasalRe);
      if (leadMatch) {
        const tailRegs = extractCanonicalRegCodes(leadMatch[1]);
        // Jika "Pasal X" langsung diikuti kode peraturan LAIN, itu rujukan silang (bukan milik regCode)
        if (tailRegs.length > 0 && !tailRegs.includes(regCode)) continue;
      }
      return true;
    }
    return false;
  };

  const answerPairs = extractPasalRegPairs(answer, false);
  for (const { pNum, regCode } of answerPairs) {
    if (!allowedRegs.has(regCode)) continue;

    // Utamakan primaryCode agar dokumen lain yang hanya menyebut regCode tidak ikut dianggap pemilik
    const regPrimaryChunks = pdfChunks.filter((c) => {
      if (c.identity?.isSummaryOrSlide) return false;
      if (c.identity?.primaryCode) return c.identity.primaryCode === regCode;
      return (c.identity?.allCodes || []).includes(regCode);
    });
    if (regPrimaryChunks.length === 0) continue;

    const foundInOwnDoc = regPrimaryChunks.some((c) =>
      hasOwnPasalOccurrence(c.text || '', pNum, regCode)
    );

    // Terima kutipan dari dokumen lain HANYA jika benar-benar berpasangan eksplisit (bukan satu chunk kebetulan)
    const foundQuotedInSameChunk =
      !foundInOwnDoc &&
      pdfChunks.some((c) =>
        extractPasalRegPairs(c.text || '', true).some(
          (x) => x.pNum === pNum && x.regCode === regCode
        )
      );

    if (!foundInOwnDoc && !foundQuotedInSameChunk) {
      const tag = `Pasal ${pNum.toUpperCase()} (${regCode})`;
      if (!seenMismatch.has(tag)) {
        seenMismatch.add(tag);
        pasalRegMismatches.push(tag);
      }
    }
  }

  // 4. Audit angka tarif / durasi / nominal Rp
  const numbersAudit = extractNumbersForAudit(answer, contextFullText, userQuery);

  // 5. Pisahkan sitasi yang sekadar mengulang pertanyaan user, bersumber dari KB manual, atau nama jenis pajak (mis. "PPh Pasal 21")
  const userRegs = new Set(extractCanonicalRegCodes(userQuery));
  const userPasals = new Set(
    Array.from(extractPasalRefs(userQuery).basePasals).map(
      (bp) => `Pasal ${bp.replace(/^pasal\s+/i, '').toUpperCase()}`
    )
  );
  const manualKbText = allSelected
    .filter((c) => c.sourceType === 'KB' && !c.isAutoLearned)
    .map((c) => c.text || '')
    .join('\n');
  const manualKbRegs = new Set(extractCanonicalRegCodes(manualKbText));
  const manualKbPasals = new Set(
    Array.from(extractPasalRefs(manualKbText).basePasals).map(
      (bp) => `Pasal ${bp.replace(/^pasal\s+/i, '').toUpperCase()}`
    )
  );

  const isTaxNameOnly = (pasalLabel) => {
    const num = pasalLabel.replace(/^Pasal\s+/i, '');
    if (!/^(4|15|21|22|23|25|26|29)$/i.test(num)) return false;
    const allRe = new RegExp(`\\bpasal\\s+${escapeRegExp(num)}\\b`, 'gi');
    const pphRe = new RegExp(`\\bpph\\s+pasal\\s+${escapeRegExp(num)}\\b`, 'gi');
    const allCount = (answer.match(allRe) || []).length;
    const pphCount = (answer.match(pphRe) || []).length;
    return allCount > 0 && allCount === pphCount;
  };

  const unverifiedRegsInvented = unverifiedRegs.filter(
    (r) => !userRegs.has(r) && !manualKbRegs.has(r)
  );
  const unverifiedPasalsInvented = unverifiedPasals.filter(
    (p) => !userPasals.has(p) && !manualKbPasals.has(p) && !isTaxNameOnly(p)
  );

  return {
    citedRegs,
    verifiedRegs,
    unverifiedRegs,
    unverifiedRegsInvented,
    verifiedPasals,
    unverifiedPasals,
    unverifiedPasalsInvented,
    verifiedAyats,
    unverifiedAyats,
    pasalRegMismatches,
    numbersAudit,
    isExplicitRefusal: isExplicitRefusalText(answer),
    hasRedirectMention: hasKppOr1500200Redirect(answer),
    isRedirectFallback: isRedirectFallbackAnswer(answer),
    hasUncertaintyPhrase: hasUncertaintyHedging(answer)
  };
}

function shouldVerifyWithAiCritic(retrieval, detAudit, settings) {
  if (settings?.rag_verify_enabled === '0') return false;
  if (settings?.rag_verify_all === '1') return true;
  if (['definition', 'procedure'].includes(String(retrieval?.intent || ''))) return false;

  const confidence = retrieval?.retrievalConfidence || {};
  const numbersAudit = detAudit?.numbersAudit || {};
  const coverage = Number(confidence.queryCoverage);
  const lowQueryCoverage =
    confidence.queryCoverage !== undefined &&
    confidence.queryCoverage !== null &&
    Number.isFinite(coverage) &&
    coverage < 0.3;

  return Boolean(
    retrieval?.isCaseStudy ||
      retrieval?.needsMultiReg ||
      confidence.multiRegWarning ||
      lowQueryCoverage ||
      (detAudit?.verifiedRegs?.length === 0 && detAudit?.verifiedPasals?.length === 0) ||
      detAudit?.unverifiedRegs?.length > 0 ||
      detAudit?.unverifiedPasals?.length > 0 ||
      detAudit?.unverifiedAyats?.length > 0 ||
      detAudit?.pasalRegMismatches?.length > 0 ||
      numbersAudit.unverifiedRatesOrDurations?.length > 0 ||
      numbersAudit.unverifiedRp?.length > 0 ||
      detAudit?.hasUncertaintyPhrase
  );
}

async function runLegalVerifierCritic(
  userQuery,
  draftAnswer,
  retrieval,
  detAudit,
  settings,
  orderedIds,
  providerMap,
  db
) {
  if (!shouldVerifyWithAiCritic(retrieval, detAudit, settings)) {
    return {
      available: false,
      skipped: true,
      reason: 'Risiko rendah; audit deterministik digunakan untuk menghemat token'
    };
  }

  // Opsional: gunakan provider berbeda jika rag_critic_cross_provider='1' dan tersedia >1 provider siap pakai
  const criticPid =
    settings?.rag_critic_cross_provider === '1' && orderedIds.length > 1
      ? orderedIds[1]
      : orderedIds[0];
  const provider = criticPid ? providerMap.get(criticPid) : null;
  if (!provider) {
    return { available: false, skipped: true, reason: 'Provider critic tidak tersedia' };
  }

  const sys = [
    'Anda adalah Auditor Kepatuhan Hukum Perpajakan DJP yang objektif dan akurat.',
    'Bandingkan DRAF JAWABAN terhadap KONTEKS PERATURAN AKTIF. Keluarkan HANYA JSON valid tanpa markdown.',
    'Tugas audit:',
    '1. Apakah ada klaim hukum, nomor pasal, ayat, tarif, pengecualian, atau tanggal yang BERTENTANGAN atau dikarang tanpa dasar di konteks (hasHallucination)? Catatan: JANGAN anggap halusinasi jika draf sekadar mengulang istilah/angka/nomor pasal dari PERTANYAAN WAJIB PAJAK, melakukan perhitungan aritmatika yang benar, atau menyebut ejaan huruf dari angka di konteks.',
    '2. Untuk studi kasus / lintas aturan, apakah draf sudah menimbang peraturan pendukung relevan yang tersedia di konteks (bukan cuma 1 aturan padahal ada aturan perubahan/pencabutan/pelaksana lain)?',
    '3. Apakah draf menjawab seluruh poin pertanyaan secara tuntas dan akurat?',
    '4. Jika ada angka hasil perhitungan pajak (mis. nominal Rp hasil perkalian tarif), periksa kebenaran matematikanya terhadap tarif di konteks dan angka di pertanyaan user.',
    'Format JSON wajib:',
    '{"isSupportedByContext":true,"hasHallucination":false,"sufficientForQuestion":true,"multiRegSynthesized":true,"accuracyScore":90,"unsupportedClaims":[],"missingAngles":[],"reason":"penjelasan singkat"}'
  ].join('\n');

  let criticCtx = String(retrieval.contextText || '');
  let criticDraft = String(draftAnswer || '');
  let criticMaxTokens = 900;
  if (provider.type === TRANSFORMERS_PROVIDER_TYPE) {
    criticMaxTokens = 384;
    criticDraft = criticDraft.slice(0, 2500);
  }
  if (isGroqProvider(provider)) {
    criticMaxTokens = 800;
    if (criticDraft.length > 3500) {
      criticDraft = criticDraft.slice(0, 3500);
    }
    const nonCtxEst =
      sys.length + String(userQuery || '').length + criticDraft.length + 1400;
    criticCtx = trimContextByChunks(
      criticCtx,
      Math.max(2000, GROQ_MAX_TOTAL_CHARS - nonCtxEst)
    );
  }

  // Kirim konteks penuh untuk provider non-Groq agar chunk terakhir tetap diaudit
  const buildCriticUserPrompt = (context) =>
    [
      `KONTEKS PERATURAN AKTIF:\n${context}`,
      `INFORMASI KASUS:\n- Tipe studi kasus: ${retrieval.isCaseStudy ? 'YA' : 'TIDAK'}\n- Lintas peraturan dibutuhkan: ${retrieval.needsMultiReg ? 'YA' : 'TIDAK'}\n- File PDF dalam konteks (${retrieval.retrievalConfidence?.distinctPdfCount || 0}): ${(retrieval.retrievalConfidence?.distinctPdfFiles || []).join(', ') || '-'}\n- Relasi terdeteksi: ${(retrieval.relationLinks || []).join('; ') || '-'}`,
      `PERTANYAAN WAJIB PAJAK:\n${userQuery}`,
      `DRAF JAWABAN:\n${criticDraft}`,
      `TEMUAN AUDIT OTOMATIS:\n- Regulasi terverifikasi: ${detAudit.verifiedRegs.join(', ') || '-'}\n- Regulasi baru tidak ditemukan di konteks: ${(detAudit.unverifiedRegsInvented || detAudit.unverifiedRegs).join(', ') || '-'}\n- Pasal baru tidak ditemukan di konteks: ${(detAudit.unverifiedPasalsInvented || detAudit.unverifiedPasals).join(', ') || '-'}\n- Ketidakcocokan pasangan Pasal-Regulasi: ${detAudit.pasalRegMismatches.join(', ') || '-'}\n- Ayat tidak terverifikasi: ${detAudit.unverifiedAyats.join(', ') || '-'}\n- Tarif/durasi tidak ditemukan verbatim: ${detAudit.numbersAudit.unverifiedRatesOrDurations.join(', ') || '-'}\n- Nominal Rp tidak ditemukan verbatim (cek hitungan jika simulasi): ${detAudit.numbersAudit.unverifiedRp.join(', ') || '-'}`
    ].join('\n\n');

  let criticSystemPrompt = sys;
  try {
    let usr;
    let criticHistory = [];
    if (provider.type === TRANSFORMERS_PROVIDER_TYPE) {
      const bounded = buildTransformersRequest(sys, criticCtx, buildCriticUserPrompt);
      criticSystemPrompt = bounded.systemPrompt;
      usr = bounded.userPrompt;
      criticHistory = bounded.chatHistory;
    } else {
      usr = buildCriticUserPrompt(criticCtx);
    }
    const res = await executeProviderWithLoad(
      provider,
      { db, purpose: 'legal_verification' },
      criticSystemPrompt,
      usr,
      criticHistory,
      criticMaxTokens,
      22000,
      0.0
    );
    const jsonStr = extractBalancedJsonObject(res?.answer || '');
    if (!jsonStr) {
      return { available: false, reason: 'Output critic bukan JSON valid' };
    }
    const p = JSON.parse(jsonStr);
    return {
      available: true,
      criticProvider: provider.name || provider.id,
      criticModel: res.model || provider.model,
      isSupportedByContext: Boolean(p.isSupportedByContext),
      hasHallucination: Boolean(p.hasHallucination),
      sufficientForQuestion: Boolean(p.sufficientForQuestion),
      multiRegSynthesized: Boolean(p.multiRegSynthesized),
      accuracyScore: Math.max(0, Math.min(100, Number(p.accuracyScore ?? 0))),
      unsupportedClaims: Array.isArray(p.unsupportedClaims)
        ? p.unsupportedClaims.map(String).slice(0, 8)
        : [],
      missingAngles: Array.isArray(p.missingAngles)
        ? p.missingAngles.map(String).slice(0, 8)
        : [],
      reason: String(p.reason || '')
    };
  } catch (err) {
    markProviderFailure(provider.id, err);
    logRagIssue('runLegalVerifierCritic', err, { providerId: provider.id }, 'WARN');
    return { available: false, reason: err.message };
  }
}

function computeKnowledgeValidationScore(
  userQuery,
  answerText,
  retrieval,
  detAudit,
  criticResult,
  settings
) {
  const q = String(userQuery || '').trim();
  const a = String(answerText || '').trim();
  const conf = retrieval?.retrievalConfidence || {};
  const autoApproveThreshold = Math.max(
    75,
    Math.min(98, Number(settings?.rag_kb_auto_approve_score || 85))
  );
  const reviewThreshold = Math.max(
    55,
    Math.min(autoApproveThreshold - 1, Number(settings?.rag_kb_review_score || 70))
  );
  const requireAdminReview = settings?.rag_kb_require_review === '1';
  const sourceGroundedReviewOnly =
    ['definition', 'procedure'].includes(String(retrieval?.intent || '')) &&
    conf.passedGate === true &&
    Number(conf.officialPdfChunksCount || 0) > 0 &&
    Array.isArray(conf.distinctPdfFiles) &&
    conf.distinctPdfFiles.length > 0;
  const sourceGroundedLegalReview =
    conf.passedGate === true &&
    Number(conf.officialPdfChunksCount || 0) > 0 &&
    Array.isArray(conf.distinctPdfFiles) &&
    conf.distinctPdfFiles.length > 0 &&
    (detAudit.verifiedRegs.length > 0 || detAudit.verifiedPasals.length > 0);

  const hardBlocks = [];
  if (q.length < 12) hardBlocks.push('pertanyaan_terlalu_pendek');
  if (a.length < 100) hardBlocks.push('jawaban_terlalu_pendek');
  if (isLikelyFollowUpQuestion(q)) hardBlocks.push('pertanyaan_lanjutan_tidak_mandiri');
  if (detAudit.isExplicitRefusal) hardBlocks.push('jawaban_fallback_atau_penolakan');
  if (detAudit.isRedirectFallback) hardBlocks.push('mengandung_pengalihan_kpp_1500200');
  if ((conf.officialPdfChunksCount || 0) === 0) hardBlocks.push('tanpa_sumber_pdf_resmi');
  if (detAudit.unverifiedRegs.length > 0) {
    hardBlocks.push(`regulasi_tidak_terverifikasi:${detAudit.unverifiedRegs.join(',')}`);
  }
  if (detAudit.unverifiedPasals.length > 0) {
    hardBlocks.push(`pasal_tidak_terverifikasi:${detAudit.unverifiedPasals.join(',')}`);
  }
  if (detAudit.pasalRegMismatches.length > 0) {
    hardBlocks.push(`pasal_tidak_cocok_peraturan:${detAudit.pasalRegMismatches.join(',')}`);
  }
  if (
    detAudit.verifiedRegs.length === 0 &&
    detAudit.verifiedPasals.length === 0 &&
    !sourceGroundedReviewOnly
  ) {
    hardBlocks.push('tidak_ada_sitasi_pasal_atau_peraturan_terverifikasi');
  }
  if (
    criticResult?.available &&
    (criticResult.hasHallucination || !criticResult.isSupportedByContext)
  ) {
    hardBlocks.push('gagal_verifikasi_critic_halusinasi');
  }

  // 1. Kualitas Retrieval (0–25)
  const chunkPts =
    (conf.officialPdfChunksCount || 0) >= 3
      ? 8
      : (conf.officialPdfChunksCount || 0) === 2
      ? 6
      : 3;
  const covPts = Math.round(Math.min(1, (conf.queryCoverage || 0) / 0.7) * 9);
  const scoreNorm = Math.max(
    Math.min(1, (conf.bestRawScore || 0) / 6.0),
    Math.min(1, (conf.bestVecSim || 0) / 0.85)
  );
  const rawPts = Math.round(scoreNorm * 8);
  const retrievalPts = chunkPts + covPts + rawPts;

  // 2. Grounding Dasar Hukum & Pasal (0–35)
  const regPts =
    detAudit.verifiedRegs.length >= 2 ? 15 : detAudit.verifiedRegs.length === 1 ? 11 : 0;
  const pasalPts =
    detAudit.verifiedPasals.length >= 2 ? 15 : detAudit.verifiedPasals.length === 1 ? 12 : 0;
  const ayatPts = detAudit.unverifiedAyats.length === 0 ? 5 : 0;
  const citationPts = regPts + pasalPts + ayatPts;

  // 3. Kedalaman Lintas Peraturan (0–15)
  let multiRegPts = 0;
  if (retrieval.isCaseStudy || retrieval.needsMultiReg) {
    multiRegPts =
      (conf.distinctPdfCount || 0) >= 3
        ? 15
        : (conf.distinctPdfCount || 0) === 2
        ? 12
        : 4;
  } else {
    multiRegPts =
      (conf.distinctPdfCount || 0) >= 2
        ? 15
        : (conf.distinctPdfCount || 0) === 1
        ? 10
        : 0;
  }

  // 4. Skor Auditor AI / Critic (0–25) — jika critic mati/gagal, TIDAK boleh auto_approved
  const criticPts = criticResult?.available
    ? Math.round((criticResult.accuracyScore / 100) * 20) +
      (criticResult.sufficientForQuestion ? 5 : 0)
    : 0;

  // 5. Penalti
  let penalty = 0;
  if (detAudit.hasUncertaintyPhrase) penalty += 8;
  if (detAudit.hasRedirectMention && !detAudit.isRedirectFallback) penalty += 8;
  if (detAudit.unverifiedAyats.length > 0) penalty += 6;
  if (detAudit.numbersAudit.unverifiedRatesOrDurations.length > 0) penalty += 10;
  if (detAudit.numbersAudit.unverifiedRp.length > 0) penalty += 4;
  if ((conf.officialNonSlideCount || 0) === 0) penalty += 10;
  if (criticResult?.available && !criticResult.sufficientForQuestion) penalty += 12;
  if (
    criticResult?.available &&
    (retrieval.isCaseStudy || retrieval.needsMultiReg) &&
    !criticResult.multiRegSynthesized &&
    (conf.distinctPdfCount || 0) >= 2
  ) {
    penalty += 6;
  }

  let totalScore = Math.max(
    0,
    Math.min(100, retrievalPts + citationPts + multiRegPts + criticPts - penalty)
  );
  if (hardBlocks.length > 0) totalScore = Math.min(totalScore, 49);

  // Tentukan status masuk chatbot_knowledge
  let status = 'rejected';
  if (hardBlocks.length === 0) {
    const canAutoApprove =
      !requireAdminReview &&
      !retrieval.isCaseStudy && // Semua studi kasus wajib diverifikasi admin sebelum jadi FAQ aktif
      totalScore >= autoApproveThreshold &&
      detAudit.verifiedRegs.length >= 1 &&
      detAudit.verifiedPasals.length >= 1 &&
      detAudit.unverifiedAyats.length === 0 &&
      detAudit.numbersAudit.unverifiedRatesOrDurations.length === 0 &&
      detAudit.numbersAudit.unverifiedRp.length === 0 &&
      !detAudit.hasRedirectMention &&
      (conf.officialNonSlideCount || 0) >= 1 &&
      (!retrieval.needsMultiReg || (conf.distinctPdfCount || 0) >= 2) &&
      criticResult?.available &&
      criticResult.sufficientForQuestion &&
      !criticResult.hasHallucination &&
      criticResult.isSupportedByContext &&
      (!retrieval.needsMultiReg ||
        criticResult.multiRegSynthesized ||
        (conf.distinctPdfCount || 0) < 2);

    if (
      sourceGroundedReviewOnly &&
      detAudit.verifiedRegs.length === 0 &&
      detAudit.verifiedPasals.length === 0
    ) {
      status = 'pending_review';
    } else if (canAutoApprove) {
      status = 'auto_approved';
    } else if (totalScore >= reviewThreshold || sourceGroundedLegalReview) {
      status = 'pending_review';
    }
  }

  return {
    score: Number(totalScore.toFixed(2)),
    status, // 'auto_approved' | 'pending_review' | 'rejected'
    hardBlocks,
    breakdown: { retrievalPts, citationPts, multiRegPts, criticPts, penalty }
  };
}

// ai_learned_target_mode TIDAK lagi mengunci prioritas materi pada system prompt
function buildMultiTopicSystemPrompt(basePrompt, activeTopics) {
  const enabledList = (activeTopics || []).filter((t) => Number(t.is_enabled) === 1);
  if (enabledList.length === 0) return basePrompt;

  const lines = [
    basePrompt,
    '',
    '=== DAFTAR MATERI PERATURAN YANG SEDANG AKTIF ===',
    'Anda diperbolehkan dan wajib merujuk pada seluruh materi peraturan aktif berikut ini sesuai pertanyaan Wajib Pajak:'
  ];
  enabledList.forEach((t, idx) => {
    lines.push(`${idx + 1}. [${t.category}] ${t.title} (Kode: ${t.topic_code})`);
    if (t.description) lines.push(`   Cakupan: ${t.description}`);
    if (t.system_prompt_addon) lines.push(`   Instruksi Khusus: ${t.system_prompt_addon}`);
  });
  return lines.join('\n');
}

function buildFallbackPayload(
  retrieval,
  reason,
  providerName = 'rag_gate',
  modelName = 'deterministic',
  detAudit = null,
  critic = null
) {
  const conf = retrieval?.retrievalConfidence || {};
  logRagIssue(
    'askGeminiRegulation.fallback',
    new Error(reason || 'fallback'),
    {
      provider: providerName,
      isCaseStudy: Boolean(retrieval?.isCaseStudy),
      pdfChunks: conf.officialPdfChunksCount || 0,
      retrievalScope: retrieval?.retrievalScope || null,
      scopeFallback: retrieval?.scopeFallback || null,
      bestRawScore: conf.bestRawScore,
      queryCoverage: conf.queryCoverage,
      unverifiedRegs: detAudit?.unverifiedRegs || [],
      unverifiedRegsInvented: detAudit?.unverifiedRegsInvented || [],
      unverifiedPasals: detAudit?.unverifiedPasals || [],
      unverifiedPasalsInvented: detAudit?.unverifiedPasalsInvented || [],
      pasalRegMismatches: detAudit?.pasalRegMismatches || [],
      criticScore: critic?.accuracyScore ?? null,
      criticSupported: critic?.isSupportedByContext ?? null,
      criticHallucination: critic?.hasHallucination ?? null,
      criticReason: critic?.reason || ''
    },
    'WARN'
  );

  return {
    answer:
      reason === 'no_current_version_pdf_chunks'
        ? 'Saya belum dapat memastikan jawaban berdasarkan versi peraturan yang berlaku. Dokumen yang tersedia terindikasi telah diubah atau dicabut, tetapi teks perubahan/konsolidasi yang cukup belum ditemukan. Mohon perbarui dokumen PDF sumber terlebih dahulu; untuk kepastian, hubungi KPP terdaftar atau Kring Pajak 1500200.'
        : STANDARD_FALLBACK_REPLY,
    provider: providerName,
    model: modelName,
    isFallback: true,
    fallbackReason: reason,
    selfCorrected: false,
    isCaseStudy: Boolean(retrieval?.isCaseStudy),
    matchedTopicCode: retrieval?.matchedTopicCode || 'general',
    matchedTopicTitle: retrieval?.matchedTopicTitle || 'Umum / Lintas Peraturan',
    sources: [],
    distinctPdfFiles: conf.distinctPdfFiles || [],
    retrievalScope: retrieval?.retrievalScope || null,
    scopeFallback: retrieval?.scopeFallback || null,
    rewrittenQueries: retrieval?.rewrittenQueries || [],
    legalIssues: retrieval?.legalIssues || [],
    relationLinks: retrieval?.relationLinks || [],
    intent: retrieval?.intent || 'general',
    retrievalConfidence: conf,
    retrievalTrace: retrieval?.retrievalTrace || null,
    trace: {
      answer: { type: 'fallback', provider: providerName, model: modelName },
      retrieval: retrieval?.retrievalTrace || null
    },
    citationAudit: detAudit,
    critic,
    validation: {
      score: 0,
      status: 'rejected',
      hardBlocks: [reason || 'tidak_ditemukan_jawaban_valid'],
      breakdown: { retrievalPts: 0, citationPts: 0, multiRegPts: 0, criticPts: 0, penalty: 0 }
    }
  };
}

function buildProviderUnavailablePayload(retrieval = null) {
  const confidence = retrieval?.retrievalConfidence || {};
  return {
    answer: AI_TEMPORARY_UNAVAILABLE_REPLY,
    provider: 'unavailable',
    model: 'unavailable',
    isFallback: true,
    fallbackReason: 'provider_unavailable',
    selfCorrected: false,
    isCaseStudy: Boolean(retrieval?.isCaseStudy),
    matchedTopicCode: retrieval?.matchedTopicCode || 'general',
    matchedTopicTitle: retrieval?.matchedTopicTitle || 'Umum / Lintas Peraturan',
    sources: [],
    distinctPdfFiles: confidence.distinctPdfFiles || [],
    retrievalScope: retrieval?.retrievalScope || null,
    scopeFallback: retrieval?.scopeFallback || null,
    rewrittenQueries: retrieval?.rewrittenQueries || [],
    legalIssues: retrieval?.legalIssues || [],
    relationLinks: retrieval?.relationLinks || [],
    intent: retrieval?.intent || 'general',
    retrievalConfidence: confidence,
    retrievalTrace: retrieval?.retrievalTrace || null,
    trace: {
      answer: { type: 'canned_fallback', provider: 'chatbot', model: null },
      retrieval: retrieval?.retrievalTrace || null
    },
    citationAudit: null,
    critic: null,
    validation: {
      score: 0,
      status: 'unavailable',
      hardBlocks: ['provider_unavailable'],
      breakdown: { retrievalPts: 0, citationPts: 0, multiRegPts: 0, criticPts: 0, penalty: 0 }
    }
  };
}

async function askGeminiRegulation(userQuery, chatHistory = [], options = {}) {
  const db = options.db || null;
  const settings = db
    ? await getGeminiSettings(db)
    : {
        ai_enabled: '1',
        gemini_enabled: '1',
        rag_max_context_chars: 24000,
        rag_max_chunks: 16,
        rag_case_study_max_chars: 28000,
        rag_case_study_max_chunks: 18,
        rag_query_rewrite: '1',
        rag_embedding_enabled: '0',
        rag_verify_enabled: '1',
        rag_verify_all: '0',
        rag_critic_cross_provider: '0',
        rag_min_retrieval_score: 0.8,
        rag_min_query_coverage: 0.15,
        rag_kb_auto_approve_score: 85,
        rag_kb_review_score: 70,
        rag_kb_require_review: '0',
        providersList: buildDefaultProvidersList({})
      };

  if (settings.gemini_enabled !== '1' && settings.ai_enabled !== '1') return null;

  const chainIds = getSequentialProviderChain(settings);
  if (chainIds.length === 0) return buildProviderUnavailablePayload();

  const rawHistory =
    Array.isArray(chatHistory) && chatHistory.length > 0
      ? chatHistory
      : Array.isArray(options.chatHistory)
      ? options.chatHistory
      : [];

  // Hindari duplikasi pesan user terakhir jika pemanggil ikut menyertakannya dalam chatHistory
  const cleanHistory =
    rawHistory.length > 0 &&
    rawHistory[rawHistory.length - 1]?.role === 'user' &&
    String(rawHistory[rawHistory.length - 1]?.content || '').trim() ===
      String(userQuery || '').trim()
      ? rawHistory.slice(0, -1)
      : rawHistory;

  const providerMap = new Map(settings.providersList.map((p) => [p.id, p]));
  const activeTopics = Array.isArray(options.activeTopics) ? options.activeTopics : [];
  let retrieval = await retrieveTopRelevantContext(userQuery, {
    ...options,
    settings,
    chatHistory: cleanHistory
  });

  // Gerbang Pra-LLM: jika tidak ada PDF resmi maupun KB manual yang memadai, arahkan ke KPP / 1500200 tanpa mengarang
  if (!retrieval.retrievalConfidence?.passedGate) {
    return buildFallbackPayload(
      retrieval,
      retrieval.retrievalConfidence?.gateFailReason || 'insufficient_context'
    );
  }

  const definitionContext = narrowDefinitionRetrieval(userQuery, retrieval);
  if (definitionContext) {
    if (!definitionContext.retrieval) {
      return buildFallbackPayload(retrieval, 'definition_reference_not_found');
    }
    retrieval = definitionContext.retrieval;
  }
  const procedureContext = definitionContext
    ? null
    : narrowPasswordChangeRetrieval(userQuery, retrieval);
  if (procedureContext) {
    if (!procedureContext.retrieval) {
      return buildFallbackPayload(retrieval, 'password_change_reference_not_found');
    }
    retrieval = procedureContext.retrieval;
  }

  const effectiveBasePrompt =
    (options.customSystemPrompt && String(options.customSystemPrompt).trim()) ||
    settings.custom_system_prompt ||
    settings.system_prompt ||
    settings.gemini_system_prompt ||
    DEFAULT_SYSTEM_PROMPT;
  const fullSystemPrompt = buildMultiTopicSystemPrompt(effectiveBasePrompt, activeTopics);

  const isCase = Boolean(retrieval.isCaseStudy);
  const needsMulti = Boolean(retrieval.needsMultiReg || isCase);
  const isDefinitionQuestion = Boolean(definitionContext);
  const isProcedureQuestion = Boolean(procedureContext);

  const waLegalSynthesisRules = isDefinitionQuestion
    ? [
        'MODE PERTANYAAN DEFINISI:',
        `1. Jelaskan pengertian ${definitionContext.target} secara langsung dan ringkas berdasarkan pasangan Q/A yang disediakan saja.`,
        '2. Gunakan kalimat yang alami dan mudah dipahami; jangan menyalin instruksi atau pertanyaan sumber sebagai jawaban.',
        '3. Jangan mencampurkan prosedur lain yang hanya menyebut istilah tersebut dan jangan menambah fakta dari pengetahuan umum.',
        '4. Cantumkan nama dokumen dan halaman pada sumber. Jangan mengarang nomor peraturan atau pasal bila sumber bukan peraturan bernomor.',
        '5. Jika pasangan Q/A tidak memuat pengertian yang diminta, balas persis TIDAK_DITEMUKAN_DALAM_KONTEKS.'
      ].join('\n')
    : isProcedureQuestion
    ? [
        'MODE PERTANYAAN PROSEDUR UBAH PASSWORD CORETAX:',
        '1. Jawab hanya langkah yang didukung petunjuk sumber yang diberikan.',
        '2. Sebutkan menu Manajemen Akses dan submenu Ubah Password/Ubah Kata Sandi secara ringkas.',
        '3. Abaikan potongan yang membahas aktivasi akun, lupa password, atau prosedur Coretax lain jika tidak ditanyakan.',
        '4. Cantumkan nama dokumen dan halaman. Jangan menambah langkah yang tidak ada pada sumber.'
      ].join('\n')
    : [
    'ATURAN ANALISIS & BALASAN WHATSAPP (PROFESIONAL, MULTI-PERATURAN & ANTI-HALUSINASI):',
    '1. ANALISIS KALIMAT UTUH: Jawab inti persoalan Wajib Pajak secara langsung dan tuntas berdasarkan seluruh konteks kalimat yang ditanyakan, bukan potongan satu kata.',
    retrieval.isHistoricalQuery
      ? '2. MODE HISTORIS: Jawab sesuai periode/versi yang diminta. Jangan menerapkan perubahan yang terbit setelah periode itu sebagai ketentuan yang sudah berlaku. Tahun identitas dokumen bukan otomatis tanggal efektif; jika tanggal mulai berlaku atau urutan antarversi tidak jelas dari konteks, nyatakan keterbatasan tersebut.'
      : '2. VALIDASI VERSI TERKINI: Status hanya dapat disimpulkan dari relasi antar-PDF yang tersedia, bukan dari verifikasi basis data hukum resmi. Gunakan hanya pasal yang tidak terindikasi sudah dicabut/diubah, serta naskah perubahan terbaru yang tersedia di konteks. Gabungkan perubahan parsial dengan ketentuan lama hanya untuk pasal yang tidak terdampak; jangan menganggap versi lama berlaku pada pasal yang berubah. Jika dokumen perubahan tidak memetakan pasal atau konteks tidak cukup untuk menyusun ketentuan terkini, nyatakan bahwa sumber belum cukup dan jangan menebak.',
    isCase
      ? '3. PROTOKOL WAJIB STUDI KASUS (MULTI-PERATURAN):\n' +
        '   - Pecah dan identifikasi setiap isu/kondisi dalam kasus.\n' +
        '   - WAJIB menelaah dan memadukan SEMUA peraturan pendukung yang relevan di konteks (aturan induk UU/PP, ketentuan teknis PMK, aturan pelaksana PER/KEP, pengecualian, perubahan, pencabutan, dan ketentuan peralihan), JANGAN hanya bergantung pada satu peraturan saja bila terdapat aturan pendukung lain di konteks.\n' +
        '   - Bedakan dengan tegas mana ketentuan dari "Peraturan Resmi" dan mana dari "Materi/Slide Sosialisasi".\n' +
        '   - Jika ada aspek kasus yang TIDAK tercakup dalam dokumen aktif, sebutkan bagian itu secara jujur dan arahkan ke KPP terdaftar / Kring Pajak 1500200.'
      : '3. PEMERIKSAAN UPDATE & KETERKAITAN PERATURAN:\n' +
        '   - Jika terdapat beberapa peraturan dari tahun berbeda atau label Status (DICABUT / DIUBAH / ATURAN PELAKSANA / DIRUJUK), WAJIB bandingkan dan utamakan ketentuan yang PALING BARU/BERLAKU.\n' +
        '   - Jelaskan secara singkat keterkaitan antar-peraturan tersebut (aturan induk vs pelaksana, atau aturan lama vs baru dan ketentuan peralihan bila ada di konteks).',
    '4. STRUKTUR RAPI UNTUK WHATSAPP (gunakan *tebal* untuk subjudul, hindari tabel Markdown & #):',
    '   - Kalimat/paragraf pertama: *Jawaban Inti* secara tegas.',
    isCase
      ? '   - Bagian *Analisis Kasus:* uraian tiap isu, syarat, pengecualian, dan simulasi angka (bila ditanyakan) yang mengacu ke pasal spesifik.\n' +
        '   - Bagian *Keterkaitan & Status Peraturan:* jelaskan dukungan lintas peraturan (aturan pokok, teknis, pelaksana, perubahan/pencabutan) yang benar-benar ada di konteks.'
      : '   - Poin bernomor/strip: Ketentuan, syarat, mekanisme, pengecualian, atau perbedaan aturan lama vs baru.\n' +
        '   - Bagian *Keterkaitan & Status Peraturan:* (tampilkan bila ada lebih dari satu peraturan terkait dalam konteks).',
    '   - Baris akhir *Dasar Hukum & Sumber:* sebutkan hanya Jenis & Nomor Peraturan beserta Tahun dan Pasal/Ayat yang relevan. JANGAN tampilkan nama file/PDF, cukup nomor peraturan dan halaman bila tersedia.',
    isCase
      ? '5. PANJANG ADAPTIF: Studi kasus lintas aturan boleh dijabarkan lengkap hingga ±2400–3200 karakter agar penafsiran, syarat, dan pengecualian tidak terpotong.'
      : '5. PANJANG ADAPTIF: Pertanyaan sederhana cukup ringkas (±400–900 karakter). Pertanyaan kompleks/lintas aturan boleh lebih lengkap hingga ±1800–2400 karakter.',
    '6. ANTI-HALUSINASI KETAT:',
    '   - DILARANG mengarang nomor peraturan, tahun, pasal, ayat, tarif, batas waktu, atau menyatakan suatu aturan dicabut jika TIDAK tertulis di KONTEKS PERATURAN AKTIF.',
    '   - Jika pertanyaan menyebut "UU KUP"/"UU PPh"/"UU PPN" tanpa nomor & tahun di konteks, cukup tulis singkat (mis. "UU KUP") tanpa menambahkan nomor/tahun dari ingatan.',
    '   - Jika sebagian pertanyaan terjawab oleh konteks aktif namun sebagian aspek spesifik belum diatur, JAWAB bagian yang ada di konteks dengan jelas lalu sebutkan aspek yang belum tercakup.',
    '   - Hanya balas PERSIS dengan teks TIDAK_DITEMUKAN_DALAM_KONTEKS apabila sama sekali tidak ada ketentuan dalam konteks yang relevan untuk menjawab inti pertanyaan.',
    '   - Jika pertanyaan sudah terjawab tuntas dan akurat oleh pasal dalam konteks, JANGAN menambahkan disclaimer KPP/1500200.'
    ].join('\n');

  const issueHint =
    !isDefinitionQuestion &&
    !isProcedureQuestion &&
    retrieval.legalIssues &&
    retrieval.legalIssues.length > 0
      ? `\nISU HUKUM YANG PERLU DIANALISIS:\n${retrieval.legalIssues.map((x, idx) => `${idx + 1}. ${x}`).join('\n')}\n`
      : '';
  const relationHint =
    !isDefinitionQuestion &&
    !isProcedureQuestion &&
    retrieval.relationLinks &&
    retrieval.relationLinks.length > 0
      ? `\nRELASI ANTAR-PERATURAN TERDETEKSI:\n${retrieval.relationLinks.map((x) => `- ${x}`).join('\n')}\n`
      : '';
  const multiRegNotice = retrieval.retrievalConfidence?.multiRegWarning
    ? '\nCATATAN PENTING: Untuk pertanyaan kasus/lintas aturan ini hanya ditemukan 1 file PDF yang relevan di koleksi aktif. Jika pertanyaan memerlukan peraturan pendukung lain yang tidak ada dalam konteks, sampaikan keterbatasan tersebut secara jujur.\n'
    : '';

  const buildFinalUserPrompt = (ctxText) =>
    `KONTEKS PERATURAN AKTIF:\n${ctxText}\n` +
    `${issueHint}${relationHint}${multiRegNotice}\n` +
    `${waLegalSynthesisRules}\n\n` +
    `PERTANYAAN WAJIB PAJAK:\n${userQuery}` +
    (retrieval.standaloneQuery && retrieval.standaloneQuery !== userQuery
      ? `\n(Rumusan maksud utuh: ${retrieval.standaloneQuery})`
      : '');

  const buildTransformersUserPrompt = (ctxText) =>
    buildTransformersAnswerPrompt(ctxText, userQuery, {
      issueHint,
      relationHint,
      multiRegNotice,
      standaloneQuery: retrieval.standaloneQuery
    });

  const finalUserPrompt = buildFinalUserPrompt(retrieval.contextText);

  // Hindari riwayat percakapan lama yang tidak relevan membiasakan studi kasus mandiri
  const isFollowUp = isLikelyFollowUpQuestion(userQuery);
  const historyForGen = isFollowUp
    ? cleanHistory.slice(-4)
    : isCase || needsMulti
    ? []
    : cleanHistory.slice(-4);

  const readyIds = getAvailableProviderIds(chainIds);
  if (readyIds.length === 0) return buildProviderUnavailablePayload(retrieval);
  const orderedIds = getBalancedProviderOrder(readyIds);

  const genMaxTokens = isDefinitionQuestion || isProcedureQuestion ? 600 : isCase ? 3000 : 2400;
  const genTimeoutMs = isCase ? 55000 : 45000;
  const genTemp = isDefinitionQuestion || isProcedureQuestion || isCase ? 0.1 : 0.15;

  let genResult = null;
  let usedProviderId = null;

  for (const pid of orderedIds) {
    const provider = providerMap.get(pid);
    if (!provider) continue;

    let reqSystemPrompt = fullSystemPrompt;
    let reqUserPrompt = finalUserPrompt;
    let reqHistory = historyForGen;
    let reqMaxTokens = genMaxTokens;

    if (isGroqProvider(provider)) {
      reqMaxTokens = GROQ_GEN_MAX_TOKENS;
      reqHistory = isFollowUp
        ? historyForGen.slice(-2).map((h) => ({
            ...h,
            content: String(h.content || '').slice(0, 350)
          }))
        : [];
      if (reqSystemPrompt.length > 2600) {
        reqSystemPrompt = reqSystemPrompt.slice(0, 2600);
      }
      const overheadLen = buildFinalUserPrompt('').length;
      const histLen = reqHistory.reduce((sum, h) => sum + String(h.content || '').length, 0);
      const ctxBudget = Math.max(
        2000,
        GROQ_MAX_TOTAL_CHARS - reqSystemPrompt.length - overheadLen - histLen - 300
      );
      reqUserPrompt = buildFinalUserPrompt(
        trimContextByChunks(retrieval.contextText, ctxBudget)
      );
    }

    try {
      if (provider.type === TRANSFORMERS_PROVIDER_TYPE) {
        reqMaxTokens = TRANSFORMERS_MAX_OUTPUT_TOKENS;
        const bounded = buildTransformersRequest(
          reqSystemPrompt,
          retrieval.contextText,
          buildTransformersUserPrompt,
          reqHistory
        );
        reqSystemPrompt = bounded.systemPrompt;
        reqUserPrompt = bounded.userPrompt;
        reqHistory = bounded.chatHistory;
      }
      const completion = await executeProviderWithLoad(
        provider,
        { db, purpose: 'answer_generation' },
        reqSystemPrompt,
        reqUserPrompt,
        reqHistory,
        reqMaxTokens,
        genTimeoutMs,
        genTemp
      );
      if (!String(completion?.answer || '').trim()) {
        const error = new Error('Provider tidak menghasilkan jawaban.');
        error.code = 'ERR_EMPTY_AI_RESPONSE';
        throw error;
      }
      genResult = completion;
      providerCooldowns.delete(pid);
      usedProviderId = pid;
      break;
    } catch (err) {
      markProviderFailure(pid, err);
      logRagIssue(
        'askGeminiRegulation.failover',
        err,
        { providerId: pid, providerName: provider.name, model: provider.model },
        'WARN'
      );
      if (typeof options.log === 'function') {
        options.log(`[MULTI-AI FAILOVER] Provider ${provider.name} gagal: ${err.message}`);
      }
    }
  }

  if (!genResult || !genResult.answer) return buildProviderUnavailablePayload(retrieval);

  let currentAnswer = genResult.answer;
  let finalProvider = genResult.provider;
  let finalModel = genResult.model;
  let selfCorrected = false;

  // 1. Audit deterministik pasal, ayat, pasangan pasal-regulasi, dan angka
  let detAudit = verifyAnswerGroundingAndCitations(currentAnswer, retrieval, userQuery);

  // Jika model secara jujur menyatakan tidak ditemukan dalam konteks, langsung kembalikan fallback KPP / 1500200
  if (detAudit.isExplicitRefusal) {
    return buildFallbackPayload(
      retrieval,
      'model_explicit_refusal',
      genResult.provider,
      genResult.model,
      detAudit,
      null
    );
  }

  // Susun urutan provider aktif untuk Critic (utamakan non-Groq bila jawaban utama berasal dari Groq agar tidak kena 429 TPM)
  const nonGroqIds = orderedIds.filter((id) => !isGroqProvider(providerMap.get(id)));
  const verifierOrderedIds =
    usedProviderId && !isGroqProvider(providerMap.get(usedProviderId))
      ? [usedProviderId, ...orderedIds.filter((id) => id !== usedProviderId)]
      : nonGroqIds.length > 0
      ? nonGroqIds
      : usedProviderId
      ? [usedProviderId]
      : orderedIds;

  // 2. Audit AI Critic / Verifier Pass (temperature 0.0)
  let criticResult = await runLegalVerifierCritic(
    userQuery,
    currentAnswer,
    retrieval,
    detAudit,
    settings,
    verifierOrderedIds,
    providerMap,
    db
  );

  // 3. 1x Self-Correction jika ditemukan halusinasi baru, pasal/regulasi tidak valid, atau sintesis lintas aturan kurang
  const needsCorrection =
    detAudit.unverifiedRegsInvented.length > 0 ||
    detAudit.unverifiedPasalsInvented.length > 0 ||
    detAudit.pasalRegMismatches.length > 0 ||
    (criticResult?.available &&
      (criticResult.hasHallucination ||
        !criticResult.isSupportedByContext ||
        ((isCase || needsMulti) &&
          !criticResult.multiRegSynthesized &&
          (retrieval.retrievalConfidence?.distinctPdfCount || 0) >= 2)));

  if (needsCorrection && usedProviderId && providerMap.get(usedProviderId)) {
    const fixerProvider = providerMap.get(usedProviderId);
    const fixIssues = [];
    if (detAudit.unverifiedRegsInvented.length > 0) {
      fixIssues.push(
        `Nomor peraturan TIDAK ada di konteks (hapus/ganti): ${detAudit.unverifiedRegsInvented.join(', ')}`
      );
    }
    if (detAudit.unverifiedPasalsInvented.length > 0) {
      fixIssues.push(
        `Nomor pasal TIDAK ada di konteks (hapus/koreksi): ${detAudit.unverifiedPasalsInvented.join(', ')}`
      );
    }
    if (detAudit.pasalRegMismatches.length > 0) {
      fixIssues.push(
        `Pasal tidak sesuai dengan dokumen peraturan yang dirujuk: ${detAudit.pasalRegMismatches.join(', ')}`
      );
    }
    if (criticResult?.available && criticResult.unsupportedClaims?.length > 0) {
      fixIssues.push(`Klaim tidak didukung konteks: ${criticResult.unsupportedClaims.join('; ')}`);
    }
    if (criticResult?.available && criticResult.missingAngles?.length > 0) {
      fixIssues.push(
        `Sudut/peraturan pendukung yang belum dibahas: ${criticResult.missingAngles.join('; ')}`
      );
    }
    if (criticResult?.available && criticResult.reason) {
      fixIssues.push(`Catatan auditor: ${criticResult.reason}`);
    }

    const buildFixUserPrompt = (ctxText, draftText) =>
      [
        `KONTEKS PERATURAN AKTIF:\n${ctxText}`,
        `PERTANYAAN WAJIB PAJAK:\n${userQuery}`,
        `DRAF SEBELUMNYA (MEMILIKI KESALAHAN):\n${draftText}`,
        `DAFTAR KOREKSI WAJIB:\n${fixIssues.map((x) => `- ${x}`).join('\n')}`,
        '',
        'INSTRUKSI KOREKSI:',
        '1. Tulis ulang jawaban yang setia HANYA pada KONTEKS PERATURAN AKTIF.',
        '2. Hapus seluruh nomor pasal, nomor peraturan, tarif, atau klaim baru yang tidak tertulis di konteks (jika menyebut "UU KUP"/"UU PPh"/"UU PPN" tanpa nomor/tahun di konteks, jangan tambahkan nomor/tahun dari ingatan).',
        '3. Untuk studi kasus / lintas aturan, padukan seluruh peraturan pendukung yang relevan di konteks.',
        '4. Jika hanya sebagian pertanyaan yang didukung konteks, tetap jawab bagian tersebut dengan jelas dan nyatakan bagian yang belum tercakup. Balas PERSIS TIDAK_DITEMUKAN_DALAM_KONTEKS hanya bila sama sekali tidak ada ketentuan yang relevan.'
      ].join('\n\n');

    let fixSystemPrompt = fullSystemPrompt;
    let fixDraft = String(currentAnswer || '');
    let fixMaxTokens = genMaxTokens;
    let fixCtx = String(retrieval.contextText || '');

    if (isGroqProvider(fixerProvider)) {
      fixMaxTokens = GROQ_GEN_MAX_TOKENS;
      if (fixSystemPrompt.length > 2600) {
        fixSystemPrompt = fixSystemPrompt.slice(0, 2600);
      }
      if (fixDraft.length > 3500) {
        fixDraft = fixDraft.slice(0, 3500);
      }
      const fixOverhead = buildFixUserPrompt('', fixDraft).length;
      const fixCtxBudget = Math.max(
        2000,
        GROQ_MAX_TOTAL_CHARS - fixSystemPrompt.length - fixOverhead - 300
      );
      fixCtx = trimContextByChunks(fixCtx, fixCtxBudget);
    }

    try {
      let finalFixUserPrompt;
      if (fixerProvider.type === TRANSFORMERS_PROVIDER_TYPE) {
        fixMaxTokens = TRANSFORMERS_MAX_OUTPUT_TOKENS;
        fixDraft = fixDraft.slice(0, 2500);
        const bounded = buildTransformersRequest(
          fixSystemPrompt,
          String(retrieval.contextText || ''),
          (context) => buildFixUserPrompt(context, fixDraft)
        );
        fixSystemPrompt = bounded.systemPrompt;
        finalFixUserPrompt = bounded.userPrompt;
      } else {
        finalFixUserPrompt = buildFixUserPrompt(fixCtx, fixDraft);
      }
      const fixRes = await executeProviderWithLoad(
        fixerProvider,
        { db, purpose: 'self_correction' },
        fixSystemPrompt,
        finalFixUserPrompt,
        [],
        fixMaxTokens,
        genTimeoutMs,
        0.05
      );
      if (fixRes && fixRes.answer) {
        currentAnswer = fixRes.answer;
        finalProvider = fixRes.provider || finalProvider;
        finalModel = fixRes.model || finalModel;
        selfCorrected = true;
        detAudit = verifyAnswerGroundingAndCitations(currentAnswer, retrieval, userQuery);

        if (detAudit.isExplicitRefusal) {
          const fb = buildFallbackPayload(
            retrieval,
            'self_correction_refusal',
            fixRes.provider,
            fixRes.model,
            detAudit,
            criticResult
          );
          fb.selfCorrected = true;
          return fb;
        }

        criticResult = await runLegalVerifierCritic(
          userQuery,
          currentAnswer,
          retrieval,
          detAudit,
          settings,
          verifierOrderedIds,
          providerMap,
          db
        );
      }
    } catch (err) {
      markProviderFailure(fixerProvider.id, err);
      logRagIssue(
        'askGeminiRegulation.selfCorrection',
        err,
        { providerId: fixerProvider.id },
        'WARN'
      );
    }
  }

  // 4. Gerbang Keselamatan Akhir (tetap cegah halusinasi berat, namun tidak membunuh jawaban valid akibat false positive kecil)
  const hasInventedReg = (detAudit.unverifiedRegsInvented || detAudit.unverifiedRegs).length > 0;
  const hasInventedPasal =
    (detAudit.unverifiedPasalsInvented || detAudit.unverifiedPasals).length > 0;

  const fatalGroundingFailure =
    hasInventedReg ||
    (hasInventedPasal && criticResult?.available && criticResult.hasHallucination) ||
    (detAudit.pasalRegMismatches.length > 0 &&
      criticResult?.available &&
      criticResult.accuracyScore < 70) ||
    (criticResult?.available && criticResult.hasHallucination && criticResult.accuracyScore < 60);

  if (fatalGroundingFailure) {
    const fb = buildFallbackPayload(
      retrieval,
      'failed_grounding_verification',
      finalProvider,
      finalModel,
      detAudit,
      criticResult
    );
    fb.selfCorrected = selfCorrected;
    return fb;
  }

  // 5. Jika jawaban valid namun belum seluruh aspek skenario tercakup di PDF aktif, tambahkan catatan KPP/1500200
  let finalAnswer = currentAnswer;
  if (
    criticResult?.available &&
    ((isCase && !criticResult.sufficientForQuestion) || !criticResult.isSupportedByContext) &&
    !hasKppOr1500200Redirect(finalAnswer)
  ) {
    finalAnswer += PARTIAL_CASE_NOTICE;
    detAudit = verifyAnswerGroundingAndCitations(finalAnswer, retrieval, userQuery);
  }

  // 6. Rubrik skoring validasi untuk menentukan kelayakan masuk chatbot_knowledge (tetap ketat!)
  const validation = computeKnowledgeValidationScore(
    userQuery,
    finalAnswer,
    retrieval,
    detAudit,
    criticResult,
    settings
  );

  return {
    answer:
      finalAnswer && finalAnswer.trim()
        ? `${finalAnswer.trim()}\n\n_${AI_ANSWER_DISCLAIMER}_`
        : finalAnswer,
    provider: finalProvider,
    model: finalModel,
    isFallback: false,
    fallbackReason: '',
    selfCorrected,
    isCaseStudy: isCase,
    matchedTopicCode: retrieval.matchedTopicCode,
    matchedTopicTitle: retrieval.matchedTopicTitle,
    sources: retrieval.sources,
    distinctPdfFiles: retrieval.retrievalConfidence?.distinctPdfFiles || [],
    retrievalScope: retrieval.retrievalScope,
    scopeFallback: retrieval.scopeFallback || null,
    rewrittenQueries: retrieval.rewrittenQueries,
    legalIssues: retrieval.legalIssues || [],
    relationLinks: retrieval.relationLinks,
    intent: retrieval.intent,
    retrievalConfidence: retrieval.retrievalConfidence,
    retrievalTrace: retrieval.retrievalTrace || null,
    trace: {
      answer: { type: 'llm', provider: finalProvider, model: finalModel },
      retrieval: retrieval.retrievalTrace || null
    },
    citationAudit: detAudit,
    critic: criticResult,
    validation
  };
}

async function askGeneralAi(db, systemPrompt, userPrompt, options = {}) {
  const settings = db
    ? await getGeminiSettings(db)
    : { providersList: buildDefaultProvidersList({}) };

  const chainIds = getSequentialProviderChain(settings);
  if (chainIds.length === 0) {
    throw new Error(
      'Tidak ada provider AI aktif dengan API Key. Atur terlebih dahulu di menu Pengaturan AI.'
    );
  }

  const providerMap = new Map(settings.providersList.map((p) => [p.id, p]));
  const maxTokens = Number(options.maxTokens || 8192);
  const timeoutMs = Number(options.timeoutMs || 90000);
  const preferredId = options.providerId ? String(options.providerId).trim() : '';

  const readyIds = getAvailableProviderIds(chainIds);
  const orderedIds =
    preferredId && chainIds.includes(preferredId)
      ? [
          preferredId,
          ...getBalancedProviderOrder(readyIds.filter((id) => id !== preferredId))
        ]
      : getBalancedProviderOrder(readyIds);
  if (orderedIds.length === 0) {
    throw new Error('Semua provider AI sedang dalam jeda sementara setelah mengalami gangguan.');
  }

  let lastError = null;
  for (const pid of orderedIds) {
    const provider = providerMap.get(pid);
    if (!provider) continue;
    const reqMaxTokens = isGroqProvider(provider)
      ? Math.min(maxTokens, GROQ_GEN_MAX_TOKENS)
      : maxTokens;
    try {
      const completion = await executeProviderWithLoad(
        provider,
        { db, purpose: 'general_ai' },
        systemPrompt,
        userPrompt,
        [],
        reqMaxTokens,
        timeoutMs,
        Number(options.temperature ?? 0.2)
      );
      if (!String(completion?.answer || '').trim()) {
        const error = new Error('Provider tidak menghasilkan jawaban.');
        error.code = 'ERR_EMPTY_AI_RESPONSE';
        throw error;
      }
      providerCooldowns.delete(pid);
      return completion;
    } catch (err) {
      lastError = err;
      markProviderFailure(pid, err);
      logRagIssue(
        'askGeneralAi.failover',
        err,
        { providerId: pid, providerName: provider.name, model: provider.model },
        'WARN'
      );
    }
  }

  throw new Error(lastError?.message || 'Semua provider AI gagal merespons.');
}

module.exports = {
  PDF_DIR,
  CACHE_FILE,
  AI_PROVIDERS,
  FASTEMBED_PROVIDER_ID,
  FASTEMBED_DEFAULT_MODEL,
  DEFAULT_SYSTEM_PROMPT,
  STANDARD_FALLBACK_REPLY,
  PARTIAL_CASE_NOTICE,
  invalidateSettingsCache,
  getGeminiSettings,
  fetchEmbeddingVector,
  getTransformersStatus,
  testTransformersEmbedding,
  getProviders,
  assertTransformersMemory,
  buildTransformersRequest,
  buildTransformersAnswerPrompt,
  getAiProviderUsageSummary,
  saveProvidersRegistry,
  addCustomProvider,
  updateProviderConfig,
  toggleProviderEnabled,
  deleteProvider,
  restoreDefaultProviders,
  getSequentialProviderChain,
  testSingleProvider,
  indexAllPdfs,
  setPdfTopicMapping,
  deletePdfFile,
  getDbPdfTopicMapping,
  listPdfFiles,
  getPdfIndexStatus,
  getFileChunks,
  clearFileCache,
  guessTopicFromFilename,
  buildMultiTopicSystemPrompt,
  retrieveTopRelevantContext,
  narrowDefinitionRetrieval,
  narrowPasswordChangeRetrieval,
  composeNikNpwpAnswer,
  composePsaProcedureAnswer,
  composePsaRequirementsAnswer,
  composeDeterministicAnswer,
  classifyDeterministicIntent,
  composeComprehensiveDeterministicAnswer,
  composeDynamicDeterministicAnswer,
  formatRegulationSource,
  evaluateDeterministicContext,
  answerWithoutAi,
  askGeminiRegulation,
  askGeneralAi,
  isCaseStudyQuery,
  isCrossRegulationQuery,
  isLikelyFollowUpQuestion,
  extractCanonicalRegCodes,
  parseDocIdentity,
  extractLegalRelationsFromText,
  buildRegulationRelationshipSummary,
  getRegulationRelationshipSummary,
  isHistoricalRegulationQuery,
  getHistoricalRegulationQueryYear,
  getRegulationChunkVersionState,
  extractMeaningfulPhrases,
  getLocalSynthesisStatus: () => localSynthesisLlm.getStatus(),
  prepareLocalSynthesis: (onProgress) => localSynthesisLlm.prepareModel(onProgress),
  stopLocalSynthesis: () => localSynthesisLlm.stop(),
  synthesizeAnswerLocally: (question, referenceText, onProgress) =>
    localSynthesisLlm.synthesizeAnswer(question, referenceText, onProgress),
  getFastAiSummaryStatus: () => ({
    packageAvailable: Boolean(deterministicSummarizer),
    packageName: 'fast-ai-text-summary',
    mode: 'extractive',
    networkRequired: false
  }),
  AI_ANSWER_DISCLAIMER,
  DETERMINISTIC_ANSWER_DISCLAIMER,
  findBestFaqAnswerPair,
  composeFaqAnswerPair,
  extractQuestionAnswerPairs,
  extractPasalRefs,
  extractNumbersForAudit,
  verifyAnswerGroundingAndCitations,
  shouldVerifyWithAiCritic,
  computeKnowledgeValidationScore
};