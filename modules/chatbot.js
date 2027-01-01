'use strict';

const kep239Wizard = require('./kep239_wizard');
const specialMenuManager = require('./special_menu_manager');
const geminiRag = require('./gemini_rag');
const chatRealtime = require('./chat_realtime');

const SESSION_TIMEOUT = 15 * 60 * 1000;
const DEBOUNCE_BASE_MS = 1850;
const AI_WAITING_MIN_MS = 2200;
const AI_WAITING_MAX_MS = 2900;
const AI_WAITING_NOTICES = [
  '⏳ _Mohon tunggu sebentar, sistem sedang menelusuri dan memvalidasi dokumen peraturan terkait..._',
  '🔍 _Sebentar ya Bapak/Ibu, sedang menganalisis dasar hukum lintas peraturan yang berlaku..._',
  '⏳ _Mohon ditunggu sebentar, sedang memverifikasi pasal-pasal pada materi peraturan aktif..._'
];
const BOT_DISPLAY_NAME = 'Asisten Virtual Layanan Informasi Perpajakan';

let enabled = true;
let aiEnabled = true;
let deterministicFallbackEnabled = true;
let autoLearnEnabled = true;
let ragKbRequireReview = false;
let aiLearnedTargetMode = 'auto';
let aiLearnedDefaultTopic = 'general';
let botName = BOT_DISPLAY_NAME;
let customGreetingHeader = '';
let idleTimeoutMinutes = 5;
let customSystemPrompt = '';
let pendingReviewCount = 0;

let activeDbRef = null;
let runtimeCtxRef = null;
let topicsCache = [];
let specialMenusCache = [];
let activeTopicSet = new Set();
let aiLearnedTopicSet = new Set();
let knowledgeCache = [];
let greetingsCache = { intro: [], closing: [] };

// Deteksi kolom audit pada chatbot_knowledge secara dinamis (aman bila migrasi SQL belum/sebagian dijalankan)
const kbColumnsByConnection = new WeakMap();
let kbAuditColsSupported = false;

let globalIndex = { docs: [], idfMap: new Map(), avgDocLen: 12 };
let topicIndexes = new Map();

const sessions = Object.create(null);
const takeover = Object.create(null);
const takeoverAdminNames = Object.create(null);
const debounceBuffers = new Map();
const pendingFollowupMessages = new Map();
const userProcessingLock = new Set();
const closingIdleSessions = new Set();

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function normalizePhoneKey(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const withoutDomain = str.split('@')[0].split(':')[0];
  let digits = withoutDomain.replace(/\D/g, '');
  if (!digits) return '';
  if (!str.endsWith('@lid')) {
    if (digits.startsWith('0')) {
      digits = '62' + digits.slice(1);
    } else if (digits.startsWith('8') && digits.length >= 9 && digits.length <= 13) {
      digits = '62' + digits;
    }
  }
  return digits;
}

function normalizeSessionKey(raw) {
  const rawStr = String(raw || '').trim();
  if (!rawStr) return '';
  if (
    /^[+\d\s()-]+$/.test(rawStr) ||
    rawStr.endsWith('@s.whatsapp.net') ||
    rawStr.endsWith('@lid')
  ) {
    return normalizePhoneKey(rawStr) || rawStr.replace(/[^a-zA-Z0-9_]/g, '');
  }
  return rawStr.replace(/[^a-zA-Z0-9_]/g, '');
}

function isPhoneUnderTakeover(phone) {
  const key = normalizePhoneKey(phone);
  if (!key) return false;
  const exp = takeover[key];
  if (!exp) return false;
  if (typeof exp === 'number' && Date.now() > exp) {
    delete takeover[key];
    return false;
  }
  return true;
}

if (global.__pajakBotSessionCleaner) {
  clearInterval(global.__pajakBotSessionCleaner);
}
async function runIdleSessionCleanup(now = Date.now()) {
  const timeoutMs = Math.max(1, idleTimeoutMinutes) * 60 * 1000;
  for (const phone of Object.keys(sessions)) {
    if (isPhoneUnderTakeover(phone)) continue;
    const s = sessions[phone];
    const lastActivity = Number(s?.lastActivity);
    if (
      !s ||
      !Number.isFinite(lastActivity) ||
      now - lastActivity <= timeoutMs ||
      closingIdleSessions.has(phone)
    ) {
      continue;
    }

    closingIdleSessions.add(phone);
    const expiredActivity = lastActivity;
    const isSimulator = Boolean(s.isSimulator);
    const targetId = s.senderIdentifier || phone;
    const message = `⏳✨ Sesi percakapan ditutup otomatis karena tidak ada aktivitas selama ${idleTimeoutMinutes} menit.\n\n💬 Ingin bertanya lagi? Ketik *menu* untuk memulai sesi chat baru. 🌟`;
    try {
      if (!isSimulator) {
        const runtimeContext = runtimeCtxRef;
        if (runtimeContext && typeof runtimeContext.sendWAMessage === 'function') {
          try {
            await runtimeContext.sendWAMessage(s.jid || `${phone}@s.whatsapp.net`, message);
            if (typeof runtimeContext.onBotReply === 'function') {
              await runtimeContext.onBotReply(targetId, message, {
                source: 'bot_idle_close',
                topicCode: 'general'
              });
            } else if (
              activeDbRef &&
              chatRealtime &&
              typeof chatRealtime.insertChatRecord === 'function'
            ) {
              await chatRealtime.insertChatRecord(activeDbRef, {
                phone: targetId,
                direction: 'out',
                message,
                source: 'bot_idle_close',
                topic_code: 'general',
                msg_type: 'text'
              });
            }
          } catch (err) {
            console.warn('[CHATBOT IDLE CLOSE SEND WARN]', err?.message || err);
          }
        } else {
          console.warn('[CHATBOT IDLE CLOSE WARN] Runtime pengiriman WhatsApp belum tersedia.');
        }
      }
    } finally {
      if (sessions[phone] === s && s.lastActivity === expiredActivity) {
        delete sessions[phone];
      }
      closingIdleSessions.delete(phone);
    }
  }
}

global.__pajakBotSessionCleaner = setInterval(() => {
  runIdleSessionCleanup().catch((err) => {
    console.warn('[CHATBOT IDLE CLEANUP ERROR]', err?.message || err);
  });
}, 15000);

const STOPWORDS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'pada', 'dengan', 'adalah',
  'ini', 'itu', 'atau', 'jika', 'bila', 'kalau', 'apa', 'apakah', 'bagaimana',
  'gimana', 'berapa', 'kapan', 'siapa', 'mana', 'dimana', 'kenapa', 'mengapa',
  'saya', 'aku', 'kami', 'kita', 'anda', 'bapak', 'ibu', 'pak', 'bu', 'kak',
  'min', 'admin', 'bot', 'tolong', 'mohon', 'minta', 'tanya', 'mau', 'ingin',
  'bisa', 'dapat', 'boleh', 'harus', 'wajib', 'sudah', 'udah', 'belum',
  'tidak', 'gak', 'nggak', 'ya', 'iya', 'dong', 'sih', 'nih', 'deh', 'lah',
  'kah', 'pun', 'juga', 'lagi', 'aja', 'saja', 'tentang', 'mengenai', 'terkait',
  'soal', 'dalam', 'atas', 'oleh', 'sebagai', 'secara', 'tersebut', 'nya'
]);

const TAX_SYNONYMS = {
  telat: 'terlambat', terlambat: 'terlambat', keterlambatan: 'terlambat',
  denda: 'sanksi', bunga: 'sanksi', kenaikan: 'sanksi', sanksi: 'sanksi',
  diskon: 'kurang', potongan: 'kurang', pengurangan: 'kurang', dikurangi: 'kurang',
  penghapusan: 'hapus', dihapuskan: 'hapus', hapus: 'hapus',
  pembatalan: 'batal', dibatalkan: 'batal',
  pembetulan: 'betul', dibetulkan: 'betul',
  mengajukan: 'aju', pengajuan: 'aju', diajukan: 'aju', ajukan: 'aju',
  menghitung: 'hitung', perhitungan: 'hitung', hitungkan: 'hitung', simulasi: 'hitung',
  lapor: 'lapor', pelaporan: 'lapor', melaporkan: 'lapor',
  bayar: 'bayar', pembayaran: 'bayar', setor: 'bayar', penyetoran: 'bayar',
  lunas: 'lunas', pelunasan: 'lunas', dilunasi: 'lunas',
  efaktur: 'faktur', faktur: 'faktur', coretax: 'coretax', portal: 'coretax',
  syarat: 'syarat', persyaratan: 'syarat', ketentuan: 'syarat', kelengkapan: 'syarat',
  batas: 'batas', jatuh: 'batas', tempo: 'batas', tenggat: 'batas',
  keberatan: 'keberatan', banding: 'banding', pemeriksaan: 'periksa', diperiksa: 'periksa',
  kuasa: 'kuasa', wakil: 'kuasa', perwakilan: 'kuasa', diwakili: 'kuasa',
  mencabut: 'cabut', dicabut: 'cabut', mengubah: 'ubah', diubah: 'ubah',
  update: 'ubah', terbaru: 'baru', berlaku: 'berlaku', peralihan: 'peralihan'
};

function stemIndonesianWord(word) {
  let w = String(word || '').toLowerCase().trim();
  if (w.length <= 3) return w;
  if (TAX_SYNONYMS[w]) return TAX_SYNONYMS[w];
  w = w.replace(/(lah|kah|tah|pun)$/, '');
  w = w.replace(/(ku|mu|nya)$/, '');
  if (w.length > 5) {
    w = w.replace(/^(meng|meny|men|mem|me|peng|peny|pen|pem|pe|ber|ter|per|di|ke|se)/, '');
  }
  if (w.length > 4) {
    w = w.replace(/(kan|an|i)$/, '');
  }
  if (TAX_SYNONYMS[w]) return TAX_SYNONYMS[w];
  return w;
}

function tokenizeAndNormalize(text) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s\-/]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const result = [];
  for (const tok of rawTokens) {
    if (STOPWORDS.has(tok)) continue;
    const stemmed = stemIndonesianWord(tok);
    if (stemmed && stemmed.length >= 2 && !STOPWORDS.has(stemmed)) {
      result.push(stemmed);
    }
  }
  return result;
}

function buildTokenNgrams(tokens, n = 2) {
  const set = new Set();
  for (let i = 0; i <= tokens.length - n; i++) {
    set.add(tokens.slice(i, i + n).join('_'));
  }
  return set;
}

function mapRegTypeShort(rawType) {
  const t = String(rawType || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (t.includes('undang')) return 'uu';
  if (t.includes('perpu') || t.includes('perppu')) return 'perpu';
  if (t.includes('peraturan pemerintah') || t === 'pp') return 'pp';
  if (t.includes('peraturan menteri') || t === 'pmk') return 'pmk';
  if (t.includes('keputusan menteri') || t === 'kmk') return 'kmk';
  if (t.includes('peraturan direktur') || t === 'per') return 'per';
  if (t.includes('keputusan direktur') || t === 'kep') return 'kep';
  if (t.includes('surat edaran') || t === 'se') return 'se';
  return '';
}

function extractLegalEntities(text) {
  const lower = String(text || '').toLowerCase().replace(/[_]+/g, ' ');
  const entities = {
    docTypes: new Set(),
    regBases: new Set(),
    regWithYear: new Set(),
    pasals: new Set()
  };

  if (/\bstp\b|surat tagihan pajak/.test(lower)) entities.docTypes.add('stp');
  if (/\bskpkbt\b/.test(lower)) entities.docTypes.add('skpkbt');
  if (/\bskpkb\b/.test(lower)) entities.docTypes.add('skpkb');
  if (/\bskp\b|surat ketetapan pajak/.test(lower)) entities.docTypes.add('skp');
  if (/\bspt\b|surat pemberitahuan/.test(lower)) entities.docTypes.add('spt');
  if (/\bfaktur\b|efaktur|e-faktur/.test(lower)) entities.docTypes.add('faktur');
  if (/\bnpwp\b/.test(lower)) entities.docTypes.add('npwp');
  if (/\bcoretax\b/.test(lower)) entities.docTypes.add('coretax');

  const fullRe =
    /\b(undang[\s-]undang|perppu|perpu|peraturan\s+pemerintah|peraturan\s+menteri\s+keuangan|keputusan\s+menteri\s+keuangan|peraturan\s+direktur\s+jenderal\s+pajak|keputusan\s+direktur\s+jenderal\s+pajak|surat\s+edaran(?:\s+direktur\s+jenderal\s+pajak)?|uu|pp|pmk|kmk|per|kep|se)\s*(?:nomor|no\.?)\s*(?:(?:uu|pp|pmk|kmk|per|kep|se)[\s-]*)?(\d{1,4})(?:\s*\/\s*[a-z0-9.]{1,12}){0,3}\s*(?:tahun|thn\.?|\/)\s*((?:19|20)\d{2})\b/gi;
  let m;
  while ((m = fullRe.exec(lower)) !== null) {
    const type = mapRegTypeShort(m[1]);
    if (type) {
      const num = parseInt(m[2], 10);
      entities.regBases.add(`${type}${num}`);
      entities.regWithYear.add(`${type}${num}-${m[3]}`);
    }
  }

  const shortRe =
    /\b(uu|perppu|perpu|pp|pmk|kmk|per|kep|se)[\s\-/]{0,3}(\d{1,4})(?:[\s\-/]{1,3}(?:pj(?:\.\d{1,3})?|pmk\.\d{1,3}|kmk\.\d{1,3}|tahun|thn\.?))?[\s\-/]{1,3}((?:19|20)\d{2})\b/gi;
  while ((m = shortRe.exec(lower)) !== null) {
    const type = mapRegTypeShort(m[1]);
    if (type) {
      const num = parseInt(m[2], 10);
      entities.regBases.add(`${type}${num}`);
      entities.regWithYear.add(`${type}${num}-${m[3]}`);
    }
  }

  const baseRe = /\b(uu|perppu|perpu|pp|pmk|kmk|per|kep|se)[\s\-/]{0,3}(\d{1,4})\b/gi;
  while ((m = baseRe.exec(lower)) !== null) {
    const type = mapRegTypeShort(m[1]);
    if (type) entities.regBases.add(`${type}${parseInt(m[2], 10)}`);
  }

  const pasals = lower.match(/\bpasal\s*\d+[a-z]?\b/g) || [];
  for (const p of pasals) entities.pasals.add(p.replace(/\s+/g, ''));

  return entities;
}

function computeEntityAdjustment(qEnt, dEnt) {
  let delta = 0;

  if (qEnt.regWithYear.size > 0) {
    let yearHits = 0;
    let yearConflict = false;
    for (const rc of qEnt.regWithYear) {
      if (dEnt.regWithYear.has(rc)) {
        yearHits++;
      } else {
        const base = rc.split('-')[0];
        const hasDifferentYearSameBase = Array.from(dEnt.regWithYear).some(
          (dc) => dc.startsWith(base + '-') && dc !== rc
        );
        if (hasDifferentYearSameBase) yearConflict = true;
      }
    }
    if (yearHits > 0) {
      delta += 0.2 * (yearHits / qEnt.regWithYear.size);
    } else if (yearConflict) {
      delta -= 0.35;
    } else if (dEnt.regBases.size > 0) {
      delta -= 0.24;
    }
  } else if (qEnt.regBases.size > 0) {
    let hits = 0;
    for (const rc of qEnt.regBases) if (dEnt.regBases.has(rc)) hits++;
    delta +=
      hits > 0 ? 0.16 * (hits / qEnt.regBases.size) : dEnt.regBases.size > 0 ? -0.22 : -0.1;
  }

  if (qEnt.pasals.size > 0) {
    let hits = 0;
    for (const ps of qEnt.pasals) if (dEnt.pasals.has(ps)) hits++;
    delta += hits > 0 ? 0.14 * (hits / qEnt.pasals.size) : dEnt.pasals.size > 0 ? -0.18 : 0;
  }

  if (qEnt.docTypes.size > 0) {
    let hits = 0;
    for (const dt of qEnt.docTypes) if (dEnt.docTypes.has(dt)) hits++;
    delta += hits > 0 ? 0.1 * (hits / qEnt.docTypes.size) : dEnt.docTypes.size > 0 ? -0.16 : 0;
  }

  return delta;
}

function boundedLevenshtein(a, b, maxDist = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;

  const prev = new Array(lb + 1);
  const curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return prev[lb];
}

function hasKeywordWordBoundary(textLower, kw) {
  const cleanKw = String(kw || '').trim().toLowerCase();
  if (!cleanKw) return false;
  const escaped = cleanKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(textLower);
}

function getOrCreateSession(phone, jid, senderIdentifier = null, isSimulator = false) {
  const key = normalizeSessionKey(phone);
  if (!sessions[key]) {
    sessions[key] = {
      phone: key,
      jid: jid || `${key}@s.whatsapp.net`,
      senderIdentifier: senderIdentifier || (jid && jid.endsWith('@lid') ? `${key}@lid` : key),
      isSimulator: Boolean(isSimulator),
      stepKey: null,
      stepData: {},
      lastTopicCode: null,
      messages: [],
      lastActivity: Date.now()
    };
  }
  const s = sessions[key];
  if (jid) s.jid = jid;
  if (senderIdentifier) s.senderIdentifier = senderIdentifier;
  if (isSimulator) s.isSimulator = true;
  s.lastActivity = Date.now();
  return s;
}

function pushSessionHistory(session, role, content) {
  session.messages.push({
    role,
    content: String(content || ''),
    timestamp: new Date().toISOString()
  });
  if (session.messages.length > 20) {
    session.messages = session.messages.slice(-20);
  }
}

function getWibTimeGreeting() {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    hour12: false,
    hourCycle: 'h23',
    timeZone: 'Asia/Jakarta'
  }).format(new Date());
  const hour = parseInt(hourStr, 10);
  if (hour >= 4 && hour < 11) return 'Selamat pagi';
  if (hour >= 11 && hour < 15) return 'Selamat siang';
  if (hour >= 15 && hour < 18) return 'Selamat sore';
  return 'Selamat malam';
}

function buildMatchedGreetingReply(rawText) {
  const t = String(rawText || '').toLowerCase();
  if (/ass?alamu\s*'?alaikum|asswrwb|askum/.test(t)) return "Wa'alaikumussalam warahmatullahi wabarakatuh 🙏";
  if (/shalom|syalom/.test(t)) return 'Shalom, salam sejahtera untuk Bapak/Ibu 🙏';
  if (/om\s*swastiastu/.test(t)) return 'Om Swastiastu 🙏';
  if (/namo\s*buddhaya/.test(t)) return 'Namo Buddhaya 🙏';
  if (/salam\s*kebajikan/.test(t)) return 'Salam Kebajikan 🙏';
  if (/sampurasun/.test(t)) return 'Rampes 🙏';
  if (/kulonuwun|kulo\s*nuwun/.test(t)) return 'Monggo, silakan 🙏';
  if (/punten/.test(t)) return 'Mangga, silakan 🙏';
  return `${getWibTimeGreeting()} 🙏`;
}

function isPureGreetingMessage(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[!.,?~_*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  return /^(ass?alamu\s*'?alaikum(\s*(wr\s*wb|warahmatullahi\s*wabarakatuh))?|asswrwb|askum|shalom|syalom|om\s*swastiastu|namo\s*buddhaya|salam\s*kebajikan|sampurasun|kulonuwun|kulo\s*nuwun|punten|halo+|hallo+|hai+|hi+|hello+|selamat\s*(pagi|siang|sore|malam)|pagi+|siang+|sore+|malam+|permisi|p|tes|test|min|admin|kak|pak|bu)(\s+(min|admin|kak|pak|bu|bot|cs))?$/.test(
    clean
  );
}

function stripLeadingGreeting(text) {
  return String(text || '')
    .trim()
    .replace(
      /^(ass?alamu\s*'?alaikum(\s*(wr\.?\s*wb\.?|warahmatullahi\s*wabarakatuh))?|asswrwb|askum|shalom|syalom|om\s*swastiastu|namo\s*buddhaya|salam\s*kebajikan|sampurasun|kulonuwun|kulo\s*nuwun|punten|halo+|hallo+|hai+|hi+|hello+|selamat\s*(pagi|siang|sore|malam)|permisi)[,!?.\s-]*/i,
      ''
    )
    .trim();
}

function isThankYouMessage(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[!.,?~_*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean.length > 65) return false;
  return /^(terima\s*kasih|terimakasih|makasih|makasi|mksh|trims|trimakasih|thank\s*you|thanks|tq|ty|hatur\s*nuhun|nuhun|matur\s*nuwun|matur\s*suwun|oke\s*terima\s*kasih|baik\s*terima\s*kasih|siap\s*terima\s*kasih|mantap\s*makasih)(\s+(banyak|min|admin|kak|pak|bu|bot|infonya|penjelasannya|bantuannya|ya|yah))*$/.test(
    clean
  );
}

function isTopicEnabled(topicCode) {
  const code = String(topicCode || '').trim();
  if (!code || code === 'general' || topicsCache.length === 0) return true;
  return activeTopicSet.has(code);
}

function getEnabledTopics() {
  return topicsCache.filter((t) => Number(t.is_enabled) === 1);
}

function buildDynamicFooter() {
  return '\n\n_Ketik *menu* untuk kembali ke menu utama._';
}

function composeGreetingResponse(rawGreetingText = '') {
  const greetLine = buildMatchedGreetingReply(rawGreetingText);
  const enabledTopics = getEnabledTopics();

  // Urutan fallback: custom_greeting_header / greeting_header -> greetingsCache.intro -> default botName
  const introFromTable =
    greetingsCache.intro.length > 0
      ? greetingsCache.intro[Math.floor(Math.random() * greetingsCache.intro.length)]
      : '';
  const configuredHeader =
    customGreetingHeader && customGreetingHeader.trim()
      ? customGreetingHeader.trim()
      : String(introFromTable || '').trim();
  const isOperatorIntroduction =
    /\{admin\}|(?:saya|perkenalkan)[\s\S]{0,80}\b(?:admin|operator)\b|petugas\s+layanan/i.test(
      configuredHeader
    );
  const botIntroduction = `Perkenalkan, saya *${botName}* 🤖.`;
  const headerText =
    configuredHeader && !isOperatorIntroduction
      ? `${botIntroduction}\n\n${configuredHeader}`
      : botIntroduction;

  if (enabledTopics.length === 0) {
    return (
      `${greetLine}\n\n` +
      `${headerText}\n\n` +
      'Silakan ketik pertanyaan perpajakan Bapak/Ibu secara langsung.'
    );
  }

  const topicLabels = Array.from(
    new Set(
      enabledTopics
        .map((topic) => String(topic.category || topic.title || '').trim())
        .filter(Boolean)
    )
  );
  const menuLines = [
    `📚 *Materi aktif:* ${topicLabels.map((label) => `*${label}*`).join(' · ')}`,
    '💬 Silakan ketik pertanyaan Anda.'
  ];

  const activeSpecialMenus = specialMenusCache.filter((menu) => menu.isEnabled);
  if (activeSpecialMenus.length) {
    const menuChoices = activeSpecialMenus.map((menu) => {
      const firstTrigger = String(menu.triggerKeywords || '').split(',')[0].trim();
      return `🔹 Ketik *${firstTrigger || menu.menuCode}* untuk ${menu.title}`;
    });
    menuLines.push(`🧭 *Untuk masuk menu khusus:*\n${menuChoices.join('\n')}`);
  }
  menuLines.push('Ketik *menu* untuk melihat info ini lagi.');

  return (
    `${greetLine}\n\n` +
    `${headerText}\n\n` +
    menuLines.join('\n')
  );
}

function buildThankYouReply() {
  if (greetingsCache.closing.length > 0) {
    const pick = greetingsCache.closing[Math.floor(Math.random() * greetingsCache.closing.length)];
    if (pick) return pick;
  }
  return (
    'Sama-sama Bapak/Ibu, senang dapat membantu 🙏\n\n' +
    'Jika di lain waktu Bapak/Ibu ingin berkonsultasi kembali seputar peraturan perpajakan yang aktif, silakan kirim pesan kapan saja.\n' +
    'Semoga aktivitas perpajakannya berjalan lancar!'
  );
}

function detectTopicFromQuery(text) {
  const lower = String(text || '').toLowerCase().trim();
  if (!lower) return null;

  return selectTopicFromQuery(lower, getEnabledTopics());
}

function selectTopicFromQuery(query, topics) {
  const lower = String(query || '').toLowerCase().trim();
  let bestTopic = null;
  let bestHits = 0;

  for (const t of topics || []) {
    if (Number(t.is_enabled) !== 1) continue;
    let hits = 0;
    if (t.topic_code && hasKeywordWordBoundary(lower, t.topic_code.toLowerCase())) {
      hits += 2;
    }
    const keywords = String(t.trigger_keywords || '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= 2);
    for (const kw of keywords) {
      if (hasKeywordWordBoundary(lower, kw)) hits++;
    }
    const prefersSpecificTie =
      hits === bestHits && t.topic_code !== 'general' && bestTopic?.topic_code === 'general';
    if (hits > bestHits || prefersSpecificTie) {
      bestHits = hits;
      bestTopic = t;
    }
  }
  return bestTopic;
}

function isTopicIntroCommand(text) {
  const lower = String(text || '').toLowerCase().trim();
  if (!lower || lower.split(/\s+/).length > 4) return null;

  for (const t of getEnabledTopics()) {
    const keywords = String(t.trigger_keywords || '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    if (keywords.includes(lower) || t.topic_code.toLowerCase() === lower) {
      return t;
    }
  }
  return null;
}

function isAiLearnedRow(row) {
  const cat = String(row?.category || '');
  const intent = String(row?.intent || '');
  return (
    cat.startsWith('ai_learned_') ||
    intent.startsWith('ai_learned_') ||
    cat.startsWith('ai_review_') ||
    intent.startsWith('ai_review_')
  );
}

// ai_learned_target_mode HANYA mengatur lokasi penyimpanan di saveAiAnswerToKnowledge(),
// BUKAN menyembunyikan jawaban KB tervalidasi dari topik aktif lainnya.
function isKbRowPermittedForAnswer(row) {
  if (!row || Number(row.is_active) !== 1) return false;
  if (row.step_key) return false;
  const valStatus = String(row.validation_status || '');
  if (valStatus === 'pending_review' || valStatus === 'rejected') return false;
  if (
    String(row.category || '').startsWith('ai_review_') ||
    String(row.intent || '').startsWith('ai_review_')
  ) {
    return false;
  }
  const tc = row.topic_code || 'general';
  if (tc === 'general' || activeTopicSet.size === 0) return true;
  return activeTopicSet.has(tc);
}

function buildIndexBucket(rows) {
  const df = new Map();
  let totalLen = 0;

  const docs = rows.map((row) => {
    const titleText = row.question || row.intent || '';
    const kwText = String(row.keywords || '');
    const ansText = String(row.answer || '').slice(0, 900);

    const titleTokens = tokenizeAndNormalize(titleText);
    const kwTokens = tokenizeAndNormalize(kwText);
    const ansTokens = tokenizeAndNormalize(ansText);

    const primaryTokens = titleTokens.length > 0 ? titleTokens : kwTokens;
    const combinedTokens = [...titleTokens, ...titleTokens, ...kwTokens];
    const uniqueTokens = new Set([...combinedTokens, ...ansTokens]);

    for (const tok of uniqueTokens) {
      df.set(tok, (df.get(tok) || 0) + 1);
    }
    totalLen += Math.max(1, combinedTokens.length);

    const tf = new Map();
    for (const tok of combinedTokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }

    const phraseBase = primaryTokens.length > 0 ? primaryTokens : kwTokens;

    return {
      row,
      tokens: combinedTokens,
      primaryTokens,
      primarySet: new Set(primaryTokens),
      kwSet: new Set(kwTokens),
      ansSet: new Set(ansTokens),
      uniqueTokens,
      bigrams: buildTokenNgrams(phraseBase, 2),
      trigrams: buildTokenNgrams(phraseBase, 3),
      entities: extractLegalEntities(`${titleText} ${kwText} ${ansText.slice(0, 420)}`),
      tf,
      docLen: Math.max(1, combinedTokens.length)
    };
  });

  const N = Math.max(1, docs.length);
  const avgDocLen = totalLen / N;
  const idfMap = new Map();
  for (const [tok, count] of df.entries()) {
    const idf = Math.log(1 + (N - count + 0.5) / (count + 0.5));
    idfMap.set(tok, Math.max(0.15, idf));
  }

  return { docs, idfMap, avgDocLen };
}

function rebuildSearchIndex() {
  const activeRows = knowledgeCache.filter((row) => isKbRowPermittedForAnswer(row));
  globalIndex = buildIndexBucket(activeRows);

  topicIndexes = new Map();
  const grouped = new Map();
  for (const row of activeRows) {
    const tc = row.topic_code || 'general';
    if (!grouped.has(tc)) grouped.set(tc, []);
    grouped.get(tc).push(row);
  }
  for (const [tc, rows] of grouped.entries()) {
    topicIndexes.set(tc, buildIndexBucket(rows));
  }
}

function scoreIndexBucket(bucket, rawLowerQuery, queryTokens, boostedTopicCode = null) {
  if (!bucket || !bucket.docs.length || !queryTokens.length) return null;

  const cleanNormalizedQuery = rawLowerQuery
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const querySet = new Set(queryTokens);
  const queryBigrams = buildTokenNgrams(queryTokens, 2);
  const queryTrigrams = buildTokenNgrams(queryTokens, 3);
  const queryEntities = extractLegalEntities(rawLowerQuery);

  let maxPossibleIdf = 0;
  for (const qt of querySet) {
    maxPossibleIdf += bucket.idfMap.get(qt) || 1.1;
  }
  maxPossibleIdf = Math.max(1, maxPossibleIdf);

  let bestDoc = null;
  let bestScore = 0;
  let bestCoverage = 0;
  let bestMatchedCount = 0;

  for (const doc of bucket.docs) {
    if (!isKbRowPermittedForAnswer(doc.row)) continue;

    const kwList = String(doc.row.keywords || '')
      .toLowerCase()
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);

    const exactTitle = String(doc.row.question || '')
      .toLowerCase()
      .replace(/[?!.]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (doc.row.match_type === 'exact') {
      if (
        kwList.includes(rawLowerQuery) ||
        kwList.includes(cleanNormalizedQuery) ||
        (exactTitle && exactTitle === cleanNormalizedQuery)
      ) {
        return {
          row: doc.row,
          score: 1.0,
          queryCoverage: 1.0,
          matchedCount: querySet.size,
          exactHit: true
        };
      }
      continue;
    }

    if (exactTitle && exactTitle === cleanNormalizedQuery) {
      return {
        row: doc.row,
        score: 1.0,
        queryCoverage: 1.0,
        matchedCount: querySet.size,
        exactHit: true
      };
    }

    let matchedIdfSum = 0;
    let matchedQueryTokens = 0;
    let primaryHits = 0;
    let kwHits = 0;

    for (const qTok of querySet) {
      let inPrimary = doc.primarySet.has(qTok);
      let inKw = doc.kwSet.has(qTok);
      let inAns = doc.ansSet.has(qTok);
      let fuzzyFactor = 1.0;

      if (!inPrimary && !inKw && !inAns && qTok.length >= 5) {
        const maxD = qTok.length >= 7 ? 2 : 1;
        for (const dTok of doc.primarySet) {
          if (boundedLevenshtein(qTok, dTok, maxD) <= maxD) {
            inPrimary = true;
            fuzzyFactor = 0.85;
            break;
          }
        }
        if (!inPrimary) {
          for (const dTok of doc.kwSet) {
            if (boundedLevenshtein(qTok, dTok, maxD) <= maxD) {
              inKw = true;
              fuzzyFactor = 0.85;
              break;
            }
          }
        }
      }

      if (inPrimary || inKw || inAns) {
        matchedQueryTokens++;
        const idf = bucket.idfMap.get(qTok) || 1.0;
        const fieldWeight = inPrimary ? 1.0 : inKw ? 0.85 : 0.25;
        matchedIdfSum += idf * fieldWeight * fuzzyFactor;
        if (inPrimary) primaryHits++;
        if (inKw) kwHits++;
      }
    }

    if (matchedQueryTokens === 0) continue;

    const idfRecall = Math.min(1, matchedIdfSum / maxPossibleIdf);
    const queryCoverage = matchedQueryTokens / querySet.size;
    const docPrecision = Math.min(
      1,
      (primaryHits + kwHits * 0.6) / Math.max(1, doc.primarySet.size)
    );
    const f1Score =
      queryCoverage + docPrecision > 0
        ? (2 * queryCoverage * docPrecision) / (queryCoverage + docPrecision)
        : 0;

    let bigramBonus = 0;
    if (queryBigrams.size > 0 && doc.bigrams.size > 0) {
      let bgHits = 0;
      for (const bg of queryBigrams) if (doc.bigrams.has(bg)) bgHits++;
      bigramBonus = (bgHits / queryBigrams.size) * 0.2;
    }
    let trigramBonus = 0;
    if (queryTrigrams.size > 0 && doc.trigrams.size > 0) {
      let tgHits = 0;
      for (const tg of queryTrigrams) if (doc.trigrams.has(tg)) tgHits++;
      trigramBonus = (tgHits / queryTrigrams.size) * 0.14;
    }

    const entityAdj = computeEntityAdjustment(queryEntities, doc.entities);

    let phraseBonus = 0;
    for (const kw of kwList) {
      if (kw.includes(' ') && kw.length >= 6 && hasKeywordWordBoundary(cleanNormalizedQuery, kw)) {
        phraseBonus = 0.14;
        break;
      }
    }

    const isAuto = isAiLearnedRow(doc.row);
    const prioBonus = isAuto ? 0.0 : Math.min(0.06, (Number(doc.row.priority) || 5) * 0.012);
    const tCode = doc.row.topic_code || 'general';
    const topicBonus = boostedTopicCode && tCode === boostedTopicCode ? 0.05 : 0;

    const finalScore =
      idfRecall * 0.42 +
      f1Score * 0.34 +
      bigramBonus +
      trigramBonus +
      entityAdj +
      phraseBonus +
      prioBonus +
      topicBonus;

    if (finalScore > bestScore) {
      bestScore = finalScore;
      bestDoc = doc;
      bestCoverage = queryCoverage;
      bestMatchedCount = matchedQueryTokens;
    }
  }

  return bestDoc
    ? {
        row: bestDoc.row,
        score: Number(bestScore.toFixed(4)),
        queryCoverage: Number(bestCoverage.toFixed(3)),
        matchedCount: bestMatchedCount,
        exactHit: false
      }
    : null;
}

function findBestKnowledge(userQuery, boostedTopicCode = null) {
  const rawLower = String(userQuery || '').toLowerCase().trim();
  const queryTokens = tokenizeAndNormalize(userQuery);
  if (!rawLower || queryTokens.length === 0) return null;

  const uniqueTokenCount = new Set(queryTokens).size;

  const isReliableHit = (hit) => {
    if (!hit || !hit.row) return false;
    if (hit.exactHit) return true;

    const isAuto = isAiLearnedRow(hit.row);
    const minScore = isAuto ? 0.8 : 0.58;
    const minCoverage = isAuto
      ? uniqueTokenCount <= 2
        ? 0.85
        : 0.7
      : uniqueTokenCount <= 2
      ? 0.6
      : 0.55;

    let minMatchedTokens = 1;
    if (uniqueTokenCount >= 4) minMatchedTokens = isAuto ? 3 : 2;
    else if (uniqueTokenCount === 3) minMatchedTokens = 2;

    return (
      hit.score >= minScore &&
      (hit.queryCoverage || 0) >= minCoverage &&
      (hit.matchedCount || 0) >= minMatchedTokens
    );
  };

  let bestCandidate = null;
  if (boostedTopicCode && topicIndexes.has(boostedTopicCode)) {
    const topicHit = scoreIndexBucket(
      topicIndexes.get(boostedTopicCode),
      rawLower,
      queryTokens,
      boostedTopicCode
    );
    if (isReliableHit(topicHit)) {
      bestCandidate = topicHit;
    }
  }

  const globalHit = scoreIndexBucket(globalIndex, rawLower, queryTokens, boostedTopicCode);
  if (isReliableHit(globalHit) && (!bestCandidate || globalHit.score > bestCandidate.score)) {
    bestCandidate = globalHit;
  }

  return bestCandidate;
}

function isLikelyFollowUp(text) {
  if (typeof geminiRag.isLikelyFollowUpQuestion === 'function') {
    return geminiRag.isLikelyFollowUpQuestion(text);
  }
  const clean = String(text || '').toLowerCase().trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (
    words.length <= 4 &&
    /^(lalu|terus|trus|maksudnya|contohnya|detailnya|syaratnya|lanjutannya)\b/i.test(clean)
  ) {
    return true;
  }
  return /^(bagaimana\s+jika|kalau\s+misalnya|kalau\s+gitu|kalau\s+begitu|terus\s+kalau|selain\s+itu|yang\s+tadi)\b/i.test(
    clean
  );
}

function supportsKbAuditColumns(cols) {
  return (
    cols.has('confidence_score') &&
    cols.has('validation_status') &&
    cols.has('citation_refs') &&
    cols.has('source_files') &&
    cols.has('is_case_study')
  );
}

async function ensureKbAuditColDetection(conn) {
  if (!conn || (typeof conn !== 'object' && typeof conn !== 'function')) {
    kbAuditColsSupported = false;
    return new Set();
  }
  const cachedCols = kbColumnsByConnection.get(conn);
  if (cachedCols) {
    if (!activeDbRef || conn === activeDbRef) {
      kbAuditColsSupported = supportsKbAuditColumns(cachedCols);
    }
    return cachedCols;
  }

  const cols = new Set();
  try {
    const [rows] = await conn.query('SHOW COLUMNS FROM chatbot_knowledge');
    for (const r of rows || []) {
      if (r && r.Field) cols.add(String(r.Field).toLowerCase());
    }
  } catch (err) {
    console.warn('[CHATBOT AUDIT COL CHECK WARN]', err?.message || err);
  }
  kbColumnsByConnection.set(conn, cols);
  if (!activeDbRef || conn === activeDbRef) {
    kbAuditColsSupported = supportsKbAuditColumns(cols);
  }
  return cols;
}

function resolveAiLearnedTopicCode(detectedTopicCode, forceDetectedTopic = false) {
  if (
    forceDetectedTopic &&
    detectedTopicCode &&
    detectedTopicCode !== 'general' &&
    activeTopicSet.has(detectedTopicCode)
  ) {
    return detectedTopicCode;
  }
  if (aiLearnedTargetMode === 'fixed') {
    if (
      aiLearnedDefaultTopic &&
      (aiLearnedDefaultTopic === 'general' || activeTopicSet.has(aiLearnedDefaultTopic))
    ) {
      return aiLearnedDefaultTopic;
    }
    return 'general';
  }
  if (aiLearnedTargetMode === 'selected_only') {
    if (detectedTopicCode && aiLearnedTopicSet.has(detectedTopicCode)) return detectedTopicCode;
    if (aiLearnedDefaultTopic && aiLearnedTopicSet.has(aiLearnedDefaultTopic)) {
      return aiLearnedDefaultTopic;
    }
    return Array.from(aiLearnedTopicSet)[0] || 'general';
  }
  if (
    detectedTopicCode &&
    detectedTopicCode !== 'general' &&
    activeTopicSet.has(detectedTopicCode)
  ) {
    return detectedTopicCode;
  }
  return 'general';
}

function evaluateKbEligibility(aiResult) {
  if (!aiResult || aiResult.isFallback || !aiResult.validation) {
    return { eligible: false, reason: 'no_validation_or_fallback' };
  }
  const v = aiResult.validation;
  if (v.status === 'rejected' || (Array.isArray(v.hardBlocks) && v.hardBlocks.length > 0)) {
    return { eligible: false, reason: `rejected:${(v.hardBlocks || []).join(',') || 'low_score'}` };
  }

  // Verifikasi lapis kedua: tidak boleh masuk KB tanpa minimal 1 regulasi/pasal terverifikasi dan 0 unverified
  const audit = aiResult.citationAudit;
  const sourceGroundedReviewOnly =
    ['definition', 'procedure'].includes(String(aiResult.intent || '')) &&
    aiResult.retrievalConfidence?.passedGate === true &&
    Array.isArray(aiResult.sources) &&
    aiResult.sources.length > 0 &&
    Array.isArray(aiResult.distinctPdfFiles) &&
    aiResult.distinctPdfFiles.length > 0;
  let hasVerifiedLegalCitation = false;
  if (audit) {
    hasVerifiedLegalCitation =
      (Array.isArray(audit.verifiedRegs) && audit.verifiedRegs.length > 0) ||
      (Array.isArray(audit.verifiedPasals) && audit.verifiedPasals.length > 0);
    if (!hasVerifiedLegalCitation && !sourceGroundedReviewOnly) {
      return { eligible: false, reason: 'no_verified_legal_citation' };
    }
    if (
      (audit.unverifiedRegs && audit.unverifiedRegs.length > 0) ||
      (audit.unverifiedPasals && audit.unverifiedPasals.length > 0) ||
      (audit.pasalRegMismatches && audit.pasalRegMismatches.length > 0)
    ) {
      return { eligible: false, reason: 'unverified_legal_citation_detected' };
    }
  } else {
    return { eligible: false, reason: 'missing_citation_audit' };
  }

  const finalStatus =
    hasVerifiedLegalCitation &&
    v.status === 'auto_approved' &&
    !ragKbRequireReview &&
    !aiResult.isCaseStudy
      ? 'auto_approved'
      : 'pending_review';
  return { eligible: true, finalStatus, score: Number(v.score || 0) };
}

async function saveAiAnswerToKnowledge(
  db,
  question,
  answer,
  detectedTopicCode = 'general',
  aiResult = null,
  saveOptions = {}
) {
  const conn = db || activeDbRef;
  if (!conn || !autoLearnEnabled) return { saved: false, reason: 'disabled_or_no_db' };

  const gate = evaluateKbEligibility(aiResult);
  if (!gate.eligible) {
    return { saved: false, reason: gate.reason };
  }

  const v = aiResult.validation;
  const finalStatus = gate.finalStatus;
  const isActive = finalStatus === 'auto_approved' ? 1 : 0;

  try {
    const cleanTopic = resolveAiLearnedTopicCode(
      detectedTopicCode,
      Boolean(saveOptions.forceDetectedTopic)
    );
    const prefix = isActive ? 'ai_learned_' : 'ai_review_';
    const intentTag = `${prefix}${cleanTopic}`;
    const cleanQuestion = String(question || '').trim().slice(0, 500);
    const cleanAnswer = String(answer || '').trim();

    if (cleanQuestion.length < 12 || cleanAnswer.length < 100) {
      return { saved: false, reason: 'text_too_short' };
    }

    // Deduplikasi lintas semua topik agar tidak menumpuk entri kembar
    const [dupCheck] = await conn.query(
      'SELECT id FROM chatbot_knowledge WHERE LOWER(TRIM(question)) = LOWER(?) LIMIT 1',
      [cleanQuestion]
    );
    if (dupCheck.length > 0) {
      return { saved: false, reason: 'duplicate_question', existingId: dupCheck[0].id };
    }

    const tokens = tokenizeAndNormalize(cleanQuestion).slice(0, 12);
    const keywords = Array.from(new Set(tokens)).join(', ');

    const citationPayload = JSON.stringify({
      regs: aiResult.citationAudit?.verifiedRegs || [],
      pasals: aiResult.citationAudit?.verifiedPasals || [],
      ayats: aiResult.citationAudit?.verifiedAyats || [],
      unverifiedAyats: aiResult.citationAudit?.unverifiedAyats || [],
      criticScore: aiResult.critic?.available ? aiResult.critic.accuracyScore : null,
      criticReason: aiResult.critic?.reason || '',
      selfCorrected: Boolean(aiResult.selfCorrected),
      relationLinks: (aiResult.relationLinks || []).slice(0, 8),
      breakdown: v.breakdown || null
    });
    const sourceFilesStr = (aiResult.distinctPdfFiles || aiResult.sources || [])
      .join(', ')
      .slice(0, 500);
    const priority = isActive ? 3 : 2;

    const cols = await ensureKbAuditColDetection(conn);

    // Susun kolom INSERT secara dinamis agar aman pada skema lama maupun hasil migrasi penuh/parsial
    const insertCols = [
      'topic_code',
      'category',
      'intent',
      'question',
      'keywords',
      'match_type',
      'answer',
      'priority',
      'is_active',
      'created_at'
    ];
    const insertVals = [
      cleanTopic,
      intentTag,
      intentTag,
      cleanQuestion,
      keywords,
      'contains',
      cleanAnswer,
      priority,
      isActive
    ];
    const placeholders = ['?', '?', '?', '?', '?', '?', '?', '?', '?', 'NOW()'];

    if (cols.has('confidence_score')) {
      insertCols.push('confidence_score');
      insertVals.push(Number(v.score || 0));
      placeholders.push('?');
    }
    if (cols.has('validation_status')) {
      insertCols.push('validation_status');
      insertVals.push(finalStatus);
      placeholders.push('?');
    }
    if (cols.has('citation_refs')) {
      insertCols.push('citation_refs');
      insertVals.push(citationPayload);
      placeholders.push('?');
    }
    if (cols.has('source_files')) {
      insertCols.push('source_files');
      insertVals.push(sourceFilesStr);
      placeholders.push('?');
    }
    if (cols.has('is_case_study')) {
      insertCols.push('is_case_study');
      insertVals.push(aiResult.isCaseStudy ? 1 : 0);
      placeholders.push('?');
    }
    if (cols.has('verified_by')) {
      insertCols.push('verified_by');
      insertVals.push(isActive ? 'ai_critic_auto' : null);
      placeholders.push('?');
    }
    if (cols.has('updated_at')) {
      insertCols.push('updated_at');
      placeholders.push('NOW()');
    }

    const allowedColumns = new Set([
      'topic_code', 'category', 'intent', 'question', 'keywords',
      'match_type', 'answer', 'priority', 'is_active', 'created_at',
      'confidence_score', 'validation_status', 'citation_refs',
      'source_files', 'is_case_study', 'verified_by', 'updated_at'
    ]);

    for (const col of insertCols) {
      if (!allowedColumns.has(col)) {
        throw new Error(`Kolom tidak diizinkan pada chatbot_knowledge: ${col}`);
      }
    }

    const safeCols = insertCols.filter((col) => allowedColumns.has(col));
    if (safeCols.length !== placeholders.length) {
      throw new Error(`Jumlah kolom (${safeCols.length}) tidak cocok dengan placeholder (${placeholders.length})`);
    }

    const parameterCount = placeholders.filter((placeholder) => placeholder === '?').length;
    if (parameterCount !== insertVals.length) {
      throw new Error(
        `Jumlah nilai (${insertVals.length}) tidak cocok dengan parameter (${parameterCount})`
      );
    }

    const sql = `INSERT INTO chatbot_knowledge (${safeCols.join(', ')}) VALUES (${placeholders.join(', ')})`; // audit-ignore: kolom di-whitelist dan semua nilai variabel diparameterisasi
    const [result] = await conn.query(sql, insertVals);
    const auditColsUsed = supportsKbAuditColumns(cols);

    // Hanya masukkan ke cache aktif bila sudah auto_approved (is_active = 1)
    if (isActive === 1) {
      knowledgeCache.push({
        id: result.insertId,
        topic_code: cleanTopic,
        category: intentTag,
        intent: intentTag,
        question: cleanQuestion,
        keywords,
        match_type: 'contains',
        answer: cleanAnswer,
        priority,
        step_key: null,
        next_step: null,
        is_active: 1,
        confidence_score: Number(v.score || 0),
        validation_status: finalStatus,
        citation_refs: citationPayload,
        source_files: sourceFilesStr,
        is_case_study: aiResult.isCaseStudy ? 1 : 0
      });
      rebuildSearchIndex();
    } else {
      pendingReviewCount++;
    }

    return {
      saved: true,
      id: result.insertId,
      status: finalStatus,
      isActive: Boolean(isActive),
      score: Number(v.score || 0),
      topicCode: cleanTopic,
      auditColsUsed
    };
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return { saved: false, reason: 'duplicate_key' };
    }
    console.error('[CHATBOT AUTO-LEARN ERROR]', err.message);
    return { saved: false, reason: err.message };
  }
}

async function recordIntentStat(db, intentName, topicCode = 'general') {
  const conn = db || activeDbRef;
  if (!conn || !intentName) return;
  const cleanIntent = String(intentName).slice(0, 100);
  const cleanTopic = String(topicCode || 'general').slice(0, 64);
  try {
    await conn.query(
      'INSERT INTO chatbot_stats (intent, topic_code, created_at) VALUES (?, ?, NOW())',
      [cleanIntent, cleanTopic]
    );
  } catch {
    try {
      await conn.query(
        'INSERT INTO chatbot_stats (intent, created_at) VALUES (?, NOW())',
        [cleanIntent]
      );
    } catch (err) {
      console.warn('[CHATBOT STATS ERROR]', err.message);
    }
  }
}

async function recordUnanswered(db, phone, question) {
  const conn = db || activeDbRef;
  if (!conn || !question) return;
  const cleanQ = String(question).trim().slice(0, 500);
  try {
    const [existing] = await conn.query(
      'SELECT id FROM chatbot_unanswered WHERE is_resolved = 0 AND LOWER(TRIM(question)) = LOWER(?) LIMIT 1',
      [cleanQ]
    );
    if (existing.length > 0) {
      await conn.query(
        'UPDATE chatbot_unanswered SET hit_count = hit_count + 1, phone = ?, updated_at = NOW() WHERE id = ?',
        [phone, existing[0].id]
      );
    } else {
      await conn.query(
        'INSERT INTO chatbot_unanswered (phone, question, hit_count, is_resolved, created_at) VALUES (?, ?, 1, 0, NOW())',
        [phone, cleanQ]
      );
    }
  } catch (err) {
    console.warn('[RECORD UNANSWERED ERROR]', err.message);
  }
}

async function sendHumanLikeReply(ctx, jid, phone, replyText, meta = {}) {
  const { sock, sendWAMessage, sendTyping, sleep, waReady, onBotReply, rawMsgJid } = ctx;
  if (!waReady || !sock) return;

  const rawText = String(replyText || '').trim();
  if (!rawText) return;

  const skipPreRead = Boolean(meta.skipPreRead);
  const isShortNotice = Boolean(meta.isShortNotice);

  const botFooter = `\n\n─────────────────\n🤖 _Dijawab otomatis oleh Bot (${botName})_`;
  const text =
    !isShortNotice && !rawText.includes('Dijawab otomatis oleh Bot')
      ? `${rawText}${botFooter}`
      : rawText;

  const emitTyping = async (state) => {
    try {
      if (typeof sendTyping === 'function') {
        await sendTyping(jid, state, rawMsgJid || null);
      } else if (sock) {
        if (state === 'composing') {
          await sock.sendPresenceUpdate('available', jid).catch(() => {});
        }
        await sock.sendPresenceUpdate(state, jid).catch(() => {});
      }
    } catch (err) {
      console.warn('[Chatbot] Gagal mengirim status typing:', err.message);
    }
  };

  try {
    if (!skipPreRead && !isShortNotice) {
      await sleep(randomInt(750, 2350));
    }

    const charCount = text.length;
    const charsPerSec = randomInt(30, 56);
    const jitter = 0.8 + Math.random() * 0.45;
    let totalTypingMs = Math.floor((charCount / charsPerSec) * 1000 * jitter) + randomInt(450, 1150);

    if (isShortNotice) {
      totalTypingMs = randomInt(650, 1150);
    } else {
      totalTypingMs = Math.max(1500, Math.min(totalTypingMs, 8800));
    }

    if (!isShortNotice && charCount > 150 && totalTypingMs >= 2600) {
      const firstBurst = Math.floor(totalTypingMs * (0.45 + Math.random() * 0.15));
      const secondBurst = totalTypingMs - firstBurst;

      await emitTyping('composing');
      await sleep(firstBurst);

      await emitTyping('paused');
      await sleep(randomInt(420, 1050));

      await emitTyping('composing');
      let rem = secondBurst;
      while (rem > 0) {
        const slice = Math.min(rem, 3500);
        await sleep(slice);
        rem -= slice;
        if (rem > 200) {
          await emitTyping('composing');
        }
      }
    } else {
      await emitTyping('composing');
      let rem = totalTypingMs;
      while (rem > 0) {
        const slice = Math.min(rem, 3500);
        await sleep(slice);
        rem -= slice;
        if (rem > 200) {
          await emitTyping('composing');
        }
      }
    }

    await emitTyping('paused');
    await sleep(randomInt(150, 420));
  } catch (err) {
    console.warn('[chatbot] Error during typing/pause simulation:', err.message);
  }

  await sendWAMessage(jid, text);
  if (typeof onBotReply === 'function') {
    const logIdentifier = meta.senderIdentifier || sessions[phone]?.senderIdentifier || phone;
    await onBotReply(logIdentifier, text, meta);
  }
}

async function evaluateUserTurn(db, phone, jid, combinedText, options = {}) {
  const isSimulator = Boolean(options.dryRun);
  const session = getOrCreateSession(phone, jid, options.senderIdentifier, isSimulator);
  const rawText = String(combinedText || '').trim();
  if (!rawText) return null;

  pushSessionHistory(session, 'user', rawText);

  // 1. Sapaan murni
  if (isPureGreetingMessage(rawText)) {
    session.stepKey = null;
    session.stepData = {};
    session.specialMenuCode = null;
    const reply = composeGreetingResponse(rawText);
    pushSessionHistory(session, 'assistant', reply);
    if (!isSimulator) await recordIntentStat(db, 'greeting', 'general');
    return { reply, source: 'greeting', topicCode: 'general' };
  }

  // 2. Menu / Daftar materi aktif
  if (/^(menu|info|topik|peraturan|materi|daftar\s*peraturan|bantuan|help)$/i.test(rawText)) {
    session.stepKey = null;
    session.stepData = {};
    session.specialMenuCode = null;
    const reply = composeGreetingResponse('Halo');
    pushSessionHistory(session, 'assistant', reply);
    if (!isSimulator) await recordIntentStat(db, 'menu_materi', 'general');
    return { reply, source: 'menu_materi', topicCode: 'general' };
  }

  // 3. Ucapan terima kasih / Penutup
  if (isThankYouMessage(rawText)) {
    session.stepKey = null;
    session.stepData = {};
    session.specialMenuCode = null;
    const reply = buildThankYouReply();
    pushSessionHistory(session, 'assistant', reply);
    if (!isSimulator) await recordIntentStat(db, 'closing', 'general');
    return { reply, source: 'closing', topicCode: 'general' };
  }

  const hadLeadingGreeting = stripLeadingGreeting(rawText);
  const effectiveQuery = hadLeadingGreeting.length >= 3 ? hadLeadingGreeting : rawText;
  const greetingPrefix =
    hadLeadingGreeting.length >= 3 && hadLeadingGreeting !== rawText
      ? `${buildMatchedGreetingReply(rawText)}\n\n`
      : '';

  const selectedPdfMenu = specialMenuManager.matchPdfMenuTrigger(
    effectiveQuery,
    specialMenusCache
  );
  if (selectedPdfMenu) {
    session.specialMenuCode = selectedPdfMenu.menuCode;
    session.stepKey = null;
    session.stepData = {};
    session.lastTopicCode = selectedPdfMenu.topicCode;
    const menuReply =
      `📚 *${selectedPdfMenu.title}*\n\n` +
      `${selectedPdfMenu.description || 'Silakan ajukan pertanyaan terkait peraturan ini.'}\n\n` +
      `📄 Referensi: *${(selectedPdfMenu.sourcePdfs || [selectedPdfMenu.sourcePdf]).join(', ')}*\n\n` +
      'Silakan ketik pertanyaan Anda. Jawaban akan dibatasi pada PDF referensi submenu ini. Ketik *menu* untuk keluar.';
    pushSessionHistory(session, 'assistant', menuReply);
    if (!isSimulator) await recordIntentStat(db, `special_menu_${selectedPdfMenu.menuCode}`, selectedPdfMenu.topicCode);
    return {
      reply: greetingPrefix + menuReply,
      source: 'special_menu_entry',
      topicCode: selectedPdfMenu.topicCode
    };
  }
  const selectedWizardMenu = specialMenuManager.matchWizardMenuTrigger(
    effectiveQuery,
    specialMenusCache
  );
  if (selectedWizardMenu) {
    session.specialMenuCode = selectedWizardMenu.menuCode;
    session.stepKey = null;
    session.stepData = {};
    session.lastTopicCode = selectedWizardMenu.topicCode;
  }
  const kep239MenuTrigger =
    kep239Wizard &&
    typeof kep239Wizard.isWizardTrigger === 'function' &&
    kep239Wizard.isWizardTrigger(effectiveQuery);
  if (kep239MenuTrigger) session.specialMenuCode = null;
  let activePdfMenu = session.specialMenuCode
    ? specialMenusCache.find(
        (menu) => menu.menuCode === session.specialMenuCode && menu.type === 'pdf_qa'
      )
    : null;
  const activeWizardMenuBeforePdfCheck = session.specialMenuCode
    ? specialMenusCache.find(
        (menu) => menu.menuCode === session.specialMenuCode && menu.type === 'wizard'
      )
    : null;
  if (session.specialMenuCode &&
      (!activePdfMenu?.isEnabled && !activeWizardMenuBeforePdfCheck?.isEnabled)) {
    session.specialMenuCode = null;
    session.lastTopicCode = null;
    const disabledReply =
      'Menu khusus yang sedang digunakan sudah tidak aktif. Ketik *menu* untuk memilih menu lainnya.';
    pushSessionHistory(session, 'assistant', disabledReply);
    return { reply: disabledReply, source: 'special_menu_disabled', topicCode: 'general' };
  }
  activePdfMenu = session.specialMenuCode
    ? specialMenusCache.find(
        (menu) =>
          menu.menuCode === session.specialMenuCode &&
          menu.type === 'pdf_qa' &&
          menu.isEnabled
      )
    : null;
  if (activePdfMenu && /^(batal|keluar|stop|selesai|cancel|exit)$/i.test(effectiveQuery)) {
    session.specialMenuCode = null;
    session.lastTopicCode = null;
    const closeReply = 'Baik, Anda telah keluar dari menu khusus. Ketik *menu* untuk memilih kembali.';
    pushSessionHistory(session, 'assistant', closeReply);
    return {
      reply: greetingPrefix + closeReply,
      source: 'special_menu_exit',
      topicCode: activePdfMenu.topicCode
    };
  }

  const activeWizardMenu = session.specialMenuCode
    ? specialMenusCache.find(
        (menu) =>
          menu.menuCode === session.specialMenuCode &&
          menu.type === 'wizard' &&
          menu.isEnabled &&
          menu.module &&
          typeof menu.module.handleWizardStep === 'function'
      )
    : null;
  if (activeWizardMenu) {
    if (/^(batal|keluar|stop|selesai|cancel|exit)$/i.test(effectiveQuery)) {
      session.specialMenuCode = null;
      session.stepKey = null;
      session.stepData = {};
      session.lastTopicCode = null;
      const closeReply = 'Baik, Anda telah keluar dari menu khusus. Ketik *menu* untuk memilih kembali.';
      pushSessionHistory(session, 'assistant', closeReply);
      return {
        reply: greetingPrefix + closeReply,
        source: 'special_menu_wizard_exit',
        topicCode: activeWizardMenu.topicCode
      };
    }
    let wizardReply;
    try {
      wizardReply = activeWizardMenu.module.handleWizardStep(session, effectiveQuery);
    } catch (err) {
      console.error(`[CHATBOT SPECIAL MENU ERROR] ${activeWizardMenu.menuCode}: ${err.message}`);
      session.specialMenuCode = null;
      session.stepKey = null;
      session.stepData = {};
      session.lastTopicCode = null;
      const errorReply =
        `Maaf, submenu *${activeWizardMenu.title}* sedang mengalami kendala. ` +
        'Ketik *menu* untuk memilih menu lainnya.';
      pushSessionHistory(session, 'assistant', errorReply);
      return {
        reply: greetingPrefix + errorReply,
        source: 'special_menu_wizard_error',
        topicCode: activeWizardMenu.topicCode
      };
    }
    if (wizardReply) {
      session.lastTopicCode = activeWizardMenu.topicCode;
      pushSessionHistory(session, 'assistant', wizardReply);
      if (!isSimulator) await recordIntentStat(db, `wizard_${activeWizardMenu.menuCode}`, activeWizardMenu.topicCode);
      return {
        reply: greetingPrefix + wizardReply,
        source: `special_menu_wizard_${activeWizardMenu.menuCode}`,
        topicCode: activeWizardMenu.topicCode
      };
    }
  }

  // 4. Step flow berbasis KB
  if (
    session.stepKey &&
    !session.stepKey.startsWith('KEP239_') &&
    !session.stepKey.startsWith('WIZARD') &&
    !activeWizardMenu
  ) {
    const stepCandidates = knowledgeCache.filter(
      (r) => Number(r.is_active) === 1 && r.step_key === session.stepKey
    );
    const lowerEff = effectiveQuery.toLowerCase();
    const matchedStep = stepCandidates.find((r) =>
      String(r.keywords || '')
        .toLowerCase()
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .some((kw) => hasKeywordWordBoundary(lowerEff, kw))
    );

    if (matchedStep) {
      session.stepKey = matchedStep.next_step || null;
      const reply = greetingPrefix + matchedStep.answer;
      const tCode = matchedStep.topic_code || 'general';
      pushSessionHistory(session, 'assistant', matchedStep.answer);
      if (!isSimulator) await recordIntentStat(db, matchedStep.intent || 'step_flow', tCode);
      return { reply, source: 'step_flow', topicCode: tCode };
    }
    session.stepKey = null;
  }

  // 5. Wizard Interaktif KEP-239
  const inKep239Step = Boolean(
    session.stepKey &&
    (
      session.stepKey.startsWith('KEP239_') ||
      session.stepKey.startsWith('WIZARD')
    )
  );
  const isKep239Triggered =
    inKep239Step ||
    (kep239Wizard &&
      typeof kep239Wizard.isWizardTrigger === 'function' &&
      kep239Wizard.isWizardTrigger(effectiveQuery));

  if (isKep239Triggered) {
    const kep239Menu = specialMenusCache.find((menu) => menu.menuCode === 'kep239');
    const kep239MenuEnabled = kep239Menu
      ? kep239Menu.isEnabled
      : isTopicEnabled('psa_kep239');
    if (
      topicsCache.length > 0 &&
      (!isTopicEnabled('psa_kep239') || !kep239MenuEnabled)
    ) {
      session.stepKey = null;
      session.stepData = {};
      const disabledMsg =
        `${greetingPrefix}Mohon maaf Bapak/Ibu, modul panduan & simulasi interaktif *KEP-239/PJ/2026 & PMK 71/2026* saat ini sedang *dinonaktifkan sementara* oleh admin.\n\n` +
        'Silakan ketik *menu* untuk melihat daftar materi peraturan perpajakan lain yang sedang aktif.';
      pushSessionHistory(session, 'assistant', disabledMsg);
      return { reply: disabledMsg, source: 'wizard_disabled', topicCode: 'psa_kep239' };
    }

    if (kep239Wizard && typeof kep239Wizard.handleWizardStep === 'function') {
      const wizardReply = kep239Wizard.handleWizardStep(session, effectiveQuery);
      if (wizardReply) {
        session.lastTopicCode = 'psa_kep239';
        const finalWizardReply = greetingPrefix + wizardReply;
        pushSessionHistory(session, 'assistant', wizardReply);
        if (!isSimulator) await recordIntentStat(db, 'wizard_kep239', 'psa_kep239');
        return { reply: finalWizardReply, source: 'wizard_kep239', topicCode: 'psa_kep239' };
      }
      if (inKep239Step) {
        session.stepKey = null;
        session.stepData = {};
      }
    }
  }

  // 6. Perintah intro topik singkat
  const matchedTopicIntro = isTopicIntroCommand(effectiveQuery);
  if (matchedTopicIntro && matchedTopicIntro.topic_code !== 'psa_kep239') {
    session.lastTopicCode = matchedTopicIntro.topic_code;
    const topicIntroReply =
      `${greetingPrefix}📘 *[${matchedTopicIntro.category}] ${matchedTopicIntro.title}*\n\n` +
      `${matchedTopicIntro.description || 'Modul peraturan ini aktif dan siap menjawab pertanyaan Anda.'}\n\n` +
      'Silakan langsung ketik pertanyaan Bapak/Ibu terkait peraturan ini (contoh: ketentuan, tarif, syarat administrasi, atau nomor pasal).';
    pushSessionHistory(session, 'assistant', topicIntroReply);
    if (!isSimulator) {
      await recordIntentStat(
        db,
        `topic_${matchedTopicIntro.topic_code}`,
        matchedTopicIntro.topic_code
      );
    }
    return {
      reply: topicIntroReply,
      source: 'topic_intro',
      topicCode: matchedTopicIntro.topic_code
    };
  }

  // Deteksi topik (dengan batas kata ketat) & deteksi studi kasus / lintas peraturan
  const explicitTopic = detectTopicFromQuery(effectiveQuery);
  const isFollowUpTurn = isLikelyFollowUp(effectiveQuery);
  const activeSpecialMenu = activePdfMenu || activeWizardMenu;
  const boostedTopicCode = activeSpecialMenu
    ? activeSpecialMenu.topicCode
    : explicitTopic
    ? explicitTopic.topic_code
    : isFollowUpTurn && session.lastTopicCode && isTopicEnabled(session.lastTopicCode)
    ? session.lastTopicCode
    : null;

  const isCaseStudy =
    typeof geminiRag.isCaseStudyQuery === 'function'
      ? geminiRag.isCaseStudyQuery(effectiveQuery)
      : false;
  const isCrossReg =
    typeof geminiRag.isCrossRegulationQuery === 'function'
      ? geminiRag.isCrossRegulationQuery(effectiveQuery)
      : false;
  const mustUseFreshMultiRegRag = aiEnabled && (isCaseStudy || isCrossReg);

  // 7. Cari di Knowledge Base tervalidasi (hanya jika BUKAN studi kasus / pertanyaan lintas peraturan)
  if (!mustUseFreshMultiRegRag && !activePdfMenu && !activeWizardMenu) {
    const kbMatch = findBestKnowledge(effectiveQuery, boostedTopicCode);
    if (kbMatch) {
      const matchedTopic =
        kbMatch.row.topic_code && kbMatch.row.topic_code !== 'general'
          ? kbMatch.row.topic_code
          : boostedTopicCode || 'general';
      session.lastTopicCode = matchedTopic !== 'general' ? matchedTopic : null;
      if (kbMatch.row.next_step) {
        session.stepKey = kbMatch.row.next_step;
      }

      const reply = greetingPrefix + kbMatch.row.answer + buildDynamicFooter();
      const kbSource = isAiLearnedRow(kbMatch.row) ? 'kb_ai_learned' : 'kb_manual';
      pushSessionHistory(session, 'assistant', kbMatch.row.answer);
      if (!isSimulator) await recordIntentStat(db, kbMatch.row.intent || kbSource, matchedTopic);
      return {
        reply,
        source: kbSource,
        trace: {
          answer: { type: 'stored_knowledge', provider: kbSource, model: null },
          retrieval: {
            methods: ['knowledge_base_match'],
            matchScore: Number(kbMatch.score || 0),
            queryCoverage: Number(kbMatch.queryCoverage || 0),
            selectedSources: [{
              document: kbMatch.row.question || kbMatch.row.intent || kbSource,
              type: 'knowledge_base',
              topic: matchedTopic,
              selectionReason: 'knowledge_base_match'
            }],
            answerContextSources: [{
              document: kbMatch.row.question || kbMatch.row.intent || kbSource,
              type: 'knowledge_base',
              topic: matchedTopic,
              selectionReason: 'knowledge_base_match'
            }]
          }
        },
        isFallback: false,
        isCaseStudy: false,
        topicCode: matchedTopic,
        matchedQuestion: kbMatch.row.question || kbMatch.row.intent,
        score: kbMatch.score,
        queryCoverage: kbMatch.queryCoverage
      };
    }
  }

  const buildDeterministicFallback = async () => {
    if (!deterministicFallbackEnabled || typeof geminiRag.answerWithoutAi !== 'function') {
      return null;
    }

    let fallbackResult;
    try {
      const activeTopics = getEnabledTopics();
      const permittedKbRows = knowledgeCache.filter(
        (row) => isKbRowPermittedForAnswer(row) && (!mustUseFreshMultiRegRag || !isAiLearnedRow(row))
      );
      fallbackResult = await geminiRag.answerWithoutAi(effectiveQuery, {
        db: db || activeDbRef,
        activeTopics,
        boostedTopicCode,
        knowledgeRows: permittedKbRows,
        forceTopicScope: Boolean(activePdfMenu || activeWizardMenu),
        forcePdfOnly: Boolean(activePdfMenu || activeWizardMenu),
        allowedPdfFilenames: activePdfMenu
          ? activePdfMenu.sourcePdfs || [activePdfMenu.sourcePdf]
          : activeWizardMenu
          ? activeWizardMenu.sourcePdfs || [activeWizardMenu.sourcePdf]
          : [],
        allowedTextSources: activeWizardMenu
          ? activeWizardMenu.sourceTexts || []
          : activePdfMenu
          ? activePdfMenu.sourceTexts || []
          : []
      });
    } catch (err) {
      const message = `[CHATBOT DETERMINISTIC FALLBACK ERROR] ${err.message}`;
      if (typeof options.log === 'function') options.log(message);
      else console.error(message);
      return null;
    }
    if (!fallbackResult?.answer) return null;

    const topicCode =
      fallbackResult.matchedTopicCode && fallbackResult.matchedTopicCode !== 'general'
        ? fallbackResult.matchedTopicCode
        : boostedTopicCode || 'general';
    session.lastTopicCode = topicCode !== 'general' ? topicCode : null;
    pushSessionHistory(session, 'assistant', fallbackResult.answer);
    if (!isSimulator) await recordIntentStat(db, 'deterministic_rag_fallback', topicCode);

    return {
      reply: greetingPrefix + fallbackResult.answer + buildDynamicFooter(),
      source: 'rag_deterministic_fallback',
      isFallback: true,
      fallbackReason: 'ai_unavailable_or_disabled',
      topicCode,
      provider: fallbackResult.provider,
      model: fallbackResult.model,
      trace: fallbackResult.trace || {
        answer: {
          type: 'extractive',
          provider: fallbackResult.provider || 'deterministic',
          model: fallbackResult.model || 'extractive-rag'
        },
        retrieval: fallbackResult.retrievalTrace || null
      },
      ragSources: fallbackResult.sources || [],
      distinctPdfFiles: fallbackResult.distinctPdfFiles || [],
      chunksUsed: fallbackResult.chunksUsed || 0,
      rewrittenQueries: fallbackResult.rewrittenQueries || [],
      legalIssues: fallbackResult.legalIssues || [],
      relationLinks: fallbackResult.relationLinks || [],
      retrievalConfidence: fallbackResult.retrievalConfidence || null,
      retrievalScope: fallbackResult.retrievalScope || null,
      intent: fallbackResult.intent || 'deterministic_fallback',
      kbSave: { saved: false, reason: 'deterministic_answer_not_learned' }
    };
  };

  // 8. Legal RAG + Multi-Regulation Synthesis + Deterministic Audit + AI Critic + 1x Self-Correction
  if (aiEnabled) {
    if (typeof options.onBeforeAi === 'function') options.onBeforeAi();
    try {
      const activeTopics = getEnabledTopics();
      const permittedKbRows = knowledgeCache.filter(
        (r) => isKbRowPermittedForAnswer(r) && (!mustUseFreshMultiRegRag || !isAiLearnedRow(r))
      );
      const priorHistory = session.messages.slice(0, -1);

      const aiResult = await geminiRag.askGeminiRegulation(effectiveQuery, priorHistory, {
        db: db || activeDbRef,
        log: options.log,
        activeTopics,
        boostedTopicCode,
        knowledgeRows: permittedKbRows,
        customSystemPrompt: activePdfMenu
          ? `${customSystemPrompt}\n\nJawab pertanyaan submenu "${activePdfMenu.title}" dengan hanya menggunakan PDF referensi yang ditetapkan. Jangan mengisi kekosongan dari pengetahuan umum atau dokumen lain.`
          : activeWizardMenu
          ? `${customSystemPrompt}\n\nJawab pertanyaan submenu "${activeWizardMenu.title}" hanya dengan PDF atau teks referensi submenu tersebut. Jika pertanyaan adalah studi kasus, gunakan data sumber dan nyatakan bila syarat atau rumus tidak tersedia.`
          : customSystemPrompt,
        forceTopicScope: Boolean(activePdfMenu || activeWizardMenu),
        forcePdfOnly: Boolean(activePdfMenu || activeWizardMenu),
        allowedPdfFilenames: activePdfMenu
          ? activePdfMenu.sourcePdfs || [activePdfMenu.sourcePdf]
          : activeWizardMenu
          ? activeWizardMenu.sourcePdfs || [activeWizardMenu.sourcePdf]
          : [],
        allowedTextSources: activeWizardMenu
          ? activeWizardMenu.sourceTexts || []
          : activePdfMenu
          ? activePdfMenu.sourceTexts || []
          : [],
        allowedTextSources: activePdfMenu
          ? activePdfMenu.sourceTexts || []
          : [],
        aiLearnedConfig: {
          mode: aiLearnedTargetMode,
          defaultTopic: aiLearnedDefaultTopic,
          allowedTopicCodes: Array.from(aiLearnedTopicSet)
        }
      });

      if (typeof options.onAfterAi === 'function') options.onAfterAi();

      if (aiResult && aiResult.isFallback) {
        const deterministicReply = await buildDeterministicFallback();
        if (deterministicReply) return deterministicReply;

        const providerUnavailable = aiResult.fallbackReason === 'provider_unavailable';
        const detectedTopic =
          aiResult.matchedTopicCode && aiResult.matchedTopicCode !== 'general'
            ? aiResult.matchedTopicCode
            : boostedTopicCode || 'general';
        session.lastTopicCode = null;

        const cleanFallback =
          greetingPrefix +
          (aiResult.answer || geminiRag.STANDARD_FALLBACK_REPLY) +
          '\n\n_Ketik *menu* untuk melihat daftar materi peraturan yang aktif._';
        pushSessionHistory(
          session,
          'assistant',
          aiResult.answer || geminiRag.STANDARD_FALLBACK_REPLY
        );

        if (!isSimulator) {
          if (!providerUnavailable) {
            await recordUnanswered(db, session.senderIdentifier || phone, effectiveQuery);
          }
          await recordIntentStat(
            db,
            providerUnavailable ? 'ai_provider_unavailable' : 'unanswered_rag_fallback',
            detectedTopic
          );
        }

        return {
          reply: cleanFallback,
          source: providerUnavailable ? 'ai_provider_unavailable' : 'rag_fallback_kpp',
          isFallback: true,
          fallbackReason: aiResult.fallbackReason || 'insufficient_grounding',
          selfCorrected: Boolean(aiResult.selfCorrected),
          isCaseStudy: Boolean(aiResult.isCaseStudy),
          topicCode: detectedTopic,
          provider: aiResult.provider,
          model: aiResult.model,
          trace: aiResult.trace || null,
          ragSources: [],
          distinctPdfFiles: aiResult.distinctPdfFiles || [],
          chunksUsed: 0,
          rewrittenQueries: aiResult.rewrittenQueries || [],
          legalIssues: aiResult.legalIssues || [],
          relationLinks: aiResult.relationLinks || [],
          retrievalConfidence: aiResult.retrievalConfidence || null,
          citationAudit: aiResult.citationAudit || null,
          critic: aiResult.critic || null,
          validation: aiResult.validation || null,
          kbSave: {
            saved: false,
            reason: providerUnavailable ? 'provider_unavailable' : 'rag_fallback'
          },
          intent: aiResult.intent || 'general'
        };
      }

      if (aiResult && aiResult.answer) {
        const detectedTopic =
          aiResult.matchedTopicCode && aiResult.matchedTopicCode !== 'general'
            ? aiResult.matchedTopicCode
            : boostedTopicCode || 'general';
        session.lastTopicCode = detectedTopic !== 'general' ? detectedTopic : null;

        const aiAnswerText = String(aiResult.answer || '');
        const aiDisclaimer =
          geminiRag.AI_ANSWER_DISCLAIMER &&
          !aiAnswerText.includes(geminiRag.AI_ANSWER_DISCLAIMER)
            ? `\n\n_${geminiRag.AI_ANSWER_DISCLAIMER}_`
            : '';
        const finalAiReply =
          greetingPrefix +
          aiResult.answer +
          aiDisclaimer +
          buildDynamicFooter();
        pushSessionHistory(session, 'assistant', aiResult.answer);

        let kbSaveResult = { saved: false, reason: 'simulator_dry_run' };
        if (!isSimulator) {
          const statTag = aiResult.isCaseStudy ? `ai_case_${detectedTopic}` : `ai_${detectedTopic}`;
          await recordIntentStat(db, statTag, detectedTopic);
          kbSaveResult = await saveAiAnswerToKnowledge(
            db,
            effectiveQuery,
            aiResult.answer,
            detectedTopic,
            aiResult,
            { forceDetectedTopic: Boolean(activePdfMenu) }
          );
          if (!kbSaveResult.saved) {
            const saveWarning = `[CHATBOT AUTO-LEARN] Jawaban tidak disimpan: ${kbSaveResult.reason || 'alasan_tidak_diketahui'} (topik: ${detectedTopic}).`;
            if (typeof options.log === 'function') options.log(saveWarning);
            else console.warn(saveWarning);
          }
        } else {
          const previewGate = evaluateKbEligibility(aiResult);
          kbSaveResult = {
            saved: false,
            dryRunPreview: true,
            wouldSave: previewGate.eligible,
            targetStatus: previewGate.finalStatus || 'rejected',
            reason: previewGate.reason || 'eligible',
            score: aiResult.validation?.score ?? 0
          };
        }

        const sourcesList = Array.isArray(aiResult.sources) ? aiResult.sources : [];
        return {
          reply: finalAiReply,
          source: `ai_${aiResult.provider || 'rag'}`,
          isFallback: false,
          selfCorrected: Boolean(aiResult.selfCorrected),
          isCaseStudy: Boolean(aiResult.isCaseStudy),
          topicCode: detectedTopic,
          provider: aiResult.provider,
          model: aiResult.model,
          trace: aiResult.trace || null,
          ragSources: sourcesList,
          distinctPdfFiles: aiResult.distinctPdfFiles || [],
          chunksUsed: sourcesList.length,
          rewrittenQueries: aiResult.rewrittenQueries || [],
          legalIssues: aiResult.legalIssues || [],
          relationLinks: aiResult.relationLinks || [],
          retrievalConfidence: aiResult.retrievalConfidence || null,
          citationAudit: aiResult.citationAudit || null,
          critic: aiResult.critic || null,
          validation: aiResult.validation || null,
          kbSave: kbSaveResult,
          intent: aiResult.intent || 'general'
        };
      }
    } catch (err) {
      if (typeof options.onAfterAi === 'function') options.onAfterAi();
      if (typeof options.log === 'function') {
        options.log('[CHATBOT AI ERROR] ' + err.message);
      }
    }
  }

  const deterministicReply = await buildDeterministicFallback();
  if (deterministicReply) return deterministicReply;

  // 9. Tidak ditemukan di KB maupun AI (arahkan jelas ke KPP terdaftar atau Kring Pajak 1500200)
  if (!isSimulator) {
    await recordUnanswered(db, session.senderIdentifier || phone, effectiveQuery);
    await recordIntentStat(db, 'unanswered', boostedTopicCode || 'general');
  }

  const fallbackReply =
    `${greetingPrefix}${
      geminiRag.STANDARD_FALLBACK_REPLY ||
      'Mohon maaf Bapak/Ibu, jawaban yang dapat dipertanggungjawabkan untuk pertanyaan tersebut belum ditemukan. Silakan tanyakan langsung ke *KPP terdaftar* atau hubungi *Kring Pajak 1500200*.'
    }\n\n` + '_Ketik *menu* untuk melihat daftar materi peraturan yang aktif._';

  pushSessionHistory(session, 'assistant', fallbackReply);
  return {
    reply: fallbackReply,
    source: 'unanswered_fallback',
    isFallback: true,
    topicCode: boostedTopicCode || 'general'
  };
}

async function executeCombinedUserMessage(ctx, phone, jid, combinedText, senderIdentifier) {
  if (!enabled || isPhoneUnderTakeover(phone)) return;

  const { db, log } = ctx;
  let waitingTimer = null;
  let waitingNoticeSent = false;
  let waitingNoticePromise = null;

  const clearWaiting = () => {
    if (waitingTimer) {
      clearTimeout(waitingTimer);
      waitingTimer = null;
    }
  };

  const outcome = await evaluateUserTurn(db, phone, jid, combinedText, {
    log,
    dryRun: false,
    senderIdentifier,
    onBeforeAi: () => {
      const waitMs = randomInt(AI_WAITING_MIN_MS, AI_WAITING_MAX_MS);
      waitingTimer = setTimeout(() => {
        if (!enabled || isPhoneUnderTakeover(phone)) return;
        waitingNoticeSent = true;
        const noticeText = AI_WAITING_NOTICES[randomInt(0, AI_WAITING_NOTICES.length - 1)];
        waitingNoticePromise = sendHumanLikeReply(ctx, jid, phone, noticeText, {
          source: 'system_notice',
          topicCode: 'general',
          skipDbLog: true,
          isShortNotice: true
        }).catch(() => {});
      }, waitMs);
    },
    onAfterAi: () => {
      clearWaiting();
    }
  });

  clearWaiting();
  if (waitingNoticePromise) {
    await waitingNoticePromise;
  }

  if (!enabled || isPhoneUnderTakeover(phone)) return;

  if (outcome && outcome.reply) {
    await sendHumanLikeReply(ctx, jid, phone, outcome.reply, {
      source: outcome.source,
      topicCode: outcome.topicCode,
      trace: outcome.trace || {
        answer: { type: 'chatbot_flow', provider: 'chatbot', model: null, source: outcome.source },
        retrieval: null
      },
      skipPreRead: waitingNoticeSent,
      senderIdentifier
    });
  }
}

async function drainUserQueue(ctx, phone, jid, senderIdentifier) {
  if (userProcessingLock.has(phone)) return;
  userProcessingLock.add(phone);
  try {
    while (pendingFollowupMessages.has(phone) && pendingFollowupMessages.get(phone).length > 0) {
      const batch = pendingFollowupMessages.get(phone).splice(0);
      if (isPhoneUnderTakeover(phone)) continue;
      const merged = batch.join(' ');
      try {
        await executeCombinedUserMessage(ctx, phone, jid, merged, senderIdentifier);
      } catch (err) {
        if (typeof ctx.log === 'function') {
          ctx.log('[CHATBOT EXEC ERROR] ' + err.message);
        }
      }
    }
  } finally {
    const remaining = pendingFollowupMessages.get(phone);
    const hasMore = Array.isArray(remaining) && remaining.length > 0;
    if (!hasMore) {
      pendingFollowupMessages.delete(phone);
    }
    userProcessingLock.delete(phone);
    if (hasMore) {
      drainUserQueue(ctx, phone, jid, senderIdentifier).catch(() => {});
    }
  }
}

async function handleMessage(ctx) {
  if (!enabled || !ctx || !ctx.msg) return;
  const { msg, waReady } = ctx;
  if (!waReady) return;
  if (!msg.message || msg.key.fromMe) return;

  if (ctx.db && !activeDbRef) {
    activeDbRef = ctx.db;
  }
  runtimeCtxRef = ctx;

  const rawJid = msg.key.remoteJid || '';
  if (!rawJid || rawJid.endsWith('@g.us') || rawJid === 'status@broadcast') return;

  let effectiveJid =
    rawJid.endsWith('@lid') && msg.key.remoteJidAlt ? msg.key.remoteJidAlt : rawJid;

  if (effectiveJid.endsWith('@lid') && ctx.sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const mappedPn = await ctx.sock.signalRepository.lidMapping.getPNForLID(effectiveJid);
      const cleanPn = String(mappedPn || '').split('@')[0].split(':')[0].replace(/\D/g, '');
      if (cleanPn) effectiveJid = `${cleanPn}@s.whatsapp.net`;
    } catch (err) {
      console.warn('[Chatbot] Gagal memetakan LID ke PN:', err?.message || err);
    }
  }

  const phone = normalizePhoneKey(effectiveJid);
  if (!phone) return;

  const senderIdentifier = effectiveJid.endsWith('@lid') ? `${phone}@lid` : phone;

  const inner =
    msg.message.ephemeralMessage?.message ||
    msg.message.viewOnceMessage?.message ||
    msg.message.viewOnceMessageV2?.message ||
    msg.message.viewOnceMessageV2Extension?.message ||
    msg.message.documentWithCaptionMessage?.message ||
    msg.message;

  const text =
    ctx.extractedText ||
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    inner.buttonsResponseMessage?.selectedDisplayText ||
    inner.listResponseMessage?.title ||
    '';

  if (!text.trim()) return;

  const session = getOrCreateSession(phone, effectiveJid, senderIdentifier, false);

  if (isPhoneUnderTakeover(phone)) {
    pushSessionHistory(session, 'user', text.trim());
    return;
  }

  if (!debounceBuffers.has(phone)) {
    debounceBuffers.set(phone, { texts: [], timer: null });
  }
  const buf = debounceBuffers.get(phone);
  buf.texts.push(text.trim());

  if (buf.timer) clearTimeout(buf.timer);
  const jitterDebounce = DEBOUNCE_BASE_MS + randomInt(-400, 450);

  buf.timer = setTimeout(() => {
    const entry = debounceBuffers.get(phone);
    debounceBuffers.delete(phone);
    if (!entry || !entry.texts.length || !enabled || isPhoneUnderTakeover(phone)) return;

    if (!pendingFollowupMessages.has(phone)) {
      pendingFollowupMessages.set(phone, []);
    }
    pendingFollowupMessages.get(phone).push(...entry.texts);
    drainUserQueue(ctx, phone, effectiveJid, senderIdentifier).catch((err) => {
      if (typeof ctx.log === 'function') {
        ctx.log('[CHATBOT QUEUE ERROR] ' + err.message);
      }
    });
  }, Math.max(900, jitterDebounce));
}

async function loadKnowledge(db, options = {}) {
  const conn = db || activeDbRef;
  if (!conn) return { loaded: false, reason: 'no_db', ...getState() };
  activeDbRef = conn;

  try {
    // 1. Muat pengaturan chatbot
    const settingsMap = {};
    try {
      const [sRows] = await conn.query('SELECT setting_key, setting_value FROM chatbot_settings');
      for (const r of sRows || []) {
        settingsMap[r.setting_key] = r.setting_value;
      }
    } catch (err) {
      console.warn('[CHATBOT LOAD SETTINGS WARN]', err.message);
    }

    if (settingsMap.chatbot_enabled !== undefined) {
      enabled = settingsMap.chatbot_enabled !== '0';
    }
    if (settingsMap.gemini_enabled === '0' || settingsMap.ai_enabled === '0') {
      aiEnabled = false;
    } else if (settingsMap.gemini_enabled !== undefined || settingsMap.ai_enabled !== undefined) {
      aiEnabled = true;
    }
    deterministicFallbackEnabled = settingsMap.deterministic_fallback_enabled !== '0';

    // Dukung key admin baru (auto_learn_enabled) maupun lama (ai_auto_learn)
    const rawAutoLearn =
      settingsMap.auto_learn_enabled !== undefined
        ? settingsMap.auto_learn_enabled
        : settingsMap.ai_auto_learn;
    autoLearnEnabled = rawAutoLearn !== '0';

    ragKbRequireReview = settingsMap.rag_kb_require_review === '1';
    aiLearnedTargetMode = ['auto', 'fixed', 'selected_only'].includes(
      String(settingsMap.ai_learned_target_mode || '')
    )
      ? String(settingsMap.ai_learned_target_mode)
      : 'auto';
    aiLearnedDefaultTopic =
      String(settingsMap.ai_learned_default_topic || 'general').trim() || 'general';
    botName = String(settingsMap.bot_name || BOT_DISPLAY_NAME).trim() || BOT_DISPLAY_NAME;

    // Dukung custom_greeting_header maupun key lama greeting_header
    customGreetingHeader = String(
      settingsMap.custom_greeting_header !== undefined
        ? settingsMap.custom_greeting_header
        : settingsMap.greeting_header || ''
    );
    idleTimeoutMinutes = Math.max(1, Math.min(120, Number(settingsMap.idle_timeout_minutes || 5)));

    // String kosong pada custom_system_prompt tidak lagi jatuh ke nilai lama
    customSystemPrompt =
      settingsMap.custom_system_prompt !== undefined
        ? String(settingsMap.custom_system_prompt || '')
        : settingsMap.system_prompt || settingsMap.gemini_system_prompt || '';

    // 2. Muat topik peraturan (prioritaskan sort_order ASC, id ASC)
    try {
      let tRows = [];
      try {
        [tRows] = await conn.query('SELECT * FROM chatbot_topics ORDER BY sort_order ASC, id ASC');
      } catch {
        [tRows] = await conn.query('SELECT * FROM chatbot_topics ORDER BY is_enabled DESC, id ASC');
      }
      topicsCache = Array.isArray(tRows) ? tRows : [];
      activeTopicSet = new Set(
        topicsCache.filter((t) => Number(t.is_enabled) === 1).map((t) => t.topic_code)
      );

      // Parse konfigurasi whitelist topik auto-learn jika memakai selected_only
      aiLearnedTopicSet = new Set();
      if (settingsMap.ai_learned_allowed_topics) {
        try {
          const arr = JSON.parse(settingsMap.ai_learned_allowed_topics);
          if (Array.isArray(arr)) {
            arr.forEach((tc) => {
              const cleanTc = String(tc || '').trim();
              if (cleanTc) aiLearnedTopicSet.add(cleanTc);
            });
          }
        } catch {
          String(settingsMap.ai_learned_allowed_topics)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
            .forEach((tc) => aiLearnedTopicSet.add(tc));
        }
      }
      if (aiLearnedTopicSet.size === 0) {
        topicsCache.forEach((t) => {
          const flag = t.ai_learned_allowed ?? t.is_ai_learned_target ?? 1;
          if (Number(t.is_enabled) === 1 && Number(flag) === 1) {
            aiLearnedTopicSet.add(t.topic_code);
          }
        });
      }
    } catch (err) {
      console.warn('[CHATBOT LOAD TOPICS WARN]', err.message);
      topicsCache = [];
      activeTopicSet = new Set();
      aiLearnedTopicSet = new Set();
    }

    try {
      const [specialMenuRows] = await conn.query(
        `SELECT m.*, t.is_enabled AS topic_is_enabled
         FROM chatbot_special_menus m
         JOIN chatbot_topics t ON t.topic_code = m.topic_code
         ORDER BY m.sort_order ASC, m.id ASC`
      );
      const [specialMenuPdfRows] = await conn.query(
        'SELECT menu_id, filename FROM chatbot_special_menu_pdfs ORDER BY sort_order ASC, id ASC'
      );
      const pdfsByMenu = new Map();
      for (const reference of specialMenuPdfRows || []) {
        const menuId = Number(reference.menu_id);
        if (!pdfsByMenu.has(menuId)) pdfsByMenu.set(menuId, []);
        pdfsByMenu.get(menuId).push(reference.filename);
      }
      for (const menu of specialMenuRows || []) {
        menu.source_pdf_filenames = pdfsByMenu.get(Number(menu.id)) ||
          (menu.source_pdf_filename ? [menu.source_pdf_filename] : []);
      }
      specialMenusCache = specialMenuManager.loadMenuRows(specialMenuRows);
    } catch (err) {
      console.warn('[CHATBOT LOAD SPECIAL MENUS WARN]', err.message);
      specialMenusCache = [];
    }

    // 3. Reset deteksi kolom audit (agar langsung mengenali migrasi SQL baru saat Reload)
    kbColumnsByConnection.delete(conn);
    const cols = await ensureKbAuditColDetection(conn);

    // 4. Muat knowledge aktif + hitung jumlah antrean pending_review langsung dari DB
    try {
      const [kRows] = await conn.query(
        'SELECT * FROM chatbot_knowledge WHERE is_active = 1 ORDER BY priority DESC, id ASC'
      );
      knowledgeCache = Array.isArray(kRows) ? kRows : [];
    } catch (err) {
      console.warn('[CHATBOT LOAD KB WARN]', err.message);
      knowledgeCache = [];
    }

    if (cols.has('validation_status')) {
      try {
        const [cntRows] = await conn.query(
          "SELECT COUNT(*) AS cnt FROM chatbot_knowledge WHERE is_active = 0 AND validation_status = 'pending_review'"
        );
        pendingReviewCount = Number(cntRows?.[0]?.cnt || 0);
      } catch {
        pendingReviewCount = 0;
      }
    } else {
      try {
        const [cntRows] = await conn.query(
          "SELECT COUNT(*) AS cnt FROM chatbot_knowledge WHERE is_active = 0 AND category LIKE 'ai_review_%'"
        );
        pendingReviewCount = Number(cntRows?.[0]?.cnt || 0);
      } catch {
        pendingReviewCount = 0;
      }
    }

    // 5. Muat sapaan & penutup dinamis (prioritaskan wa_greetings lalu fallback chatbot_greetings)
    try {
      let gRows = [];
      try {
        [gRows] = await conn.query('SELECT type, content FROM wa_greetings WHERE is_active = 1');
      } catch {
        [gRows] = await conn.query('SELECT * FROM chatbot_greetings WHERE is_active = 1');
      }
      const intro = [];
      const closing = [];
      for (const g of gRows || []) {
        const gType = String(g.type || g.greeting_type || '').toLowerCase();
        const msgText = String(g.content || g.message || g.text || '').trim();
        if (!msgText) continue;
        if (gType.includes('close') || gType.includes('closing') || gType.includes('penutup')) {
          closing.push(msgText);
        } else {
          intro.push(msgText);
        }
      }
      greetingsCache = { intro, closing };
    } catch {
      greetingsCache = { intro: [], closing: [] };
    }

    // 6. Rebuild index lokal & segarkan cache settings RAG
    rebuildSearchIndex();
    if (typeof geminiRag.invalidateSettingsCache === 'function') {
      geminiRag.invalidateSettingsCache();
    }

    // Hanya panggil indexAllPdfs bila diminta eksplisit (saat init/syncPdfs) agar reload KB bebas lag
    if (options.syncPdfs && typeof geminiRag.indexAllPdfs === 'function') {
      await geminiRag.indexAllPdfs(conn, { force: Boolean(options.forcePdfReindex) });
    }

    return {
      loaded: true,
      ...getState()
    };
  } catch (err) {
    console.error('[CHATBOT LOAD ERROR]', err.message);
    return { loaded: false, error: err.message, ...getState() };
  }
}

async function init(db) {
  return loadKnowledge(db, { syncPdfs: true });
}

async function reloadKnowledge(db, options = {}) {
  return loadKnowledge(db, options);
}

async function reload(db, options = {}) {
  return loadKnowledge(db, options);
}

async function refreshKnowledge(db, options = {}) {
  return loadKnowledge(db, options);
}

function registerRuntimeContext(ctx) {
  runtimeCtxRef = ctx || null;
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'db')) {
    activeDbRef = ctx.db || null;
  }
}

function start() {
  enabled = true;
  return { enabled: true };
}

function stop() {
  enabled = false;
  for (const [, entry] of debounceBuffers.entries()) {
    if (entry && entry.timer) clearTimeout(entry.timer);
  }
  debounceBuffers.clear();
  pendingFollowupMessages.clear();
  return { enabled: false };
}

function isEnabled() {
  return Boolean(enabled);
}

// Kompatibel dengan simulateChat(db, 'admin_simulator', msg, booleanReset) maupun (..., optionsObj)
async function simulateChat(db, phone, messageText, optionsOrReset = false) {
  const conn = db || activeDbRef;
  const cleanPhone = normalizeSessionKey(phone || 'admin_simulator') || 'admin_simulator';
  const isObj = Boolean(optionsOrReset && typeof optionsOrReset === 'object');
  const shouldReset = isObj
    ? Boolean(optionsOrReset.reset || optionsOrReset.resetSession)
    : Boolean(optionsOrReset);
  const extraOpts = isObj ? optionsOrReset : {};

  if (shouldReset && sessions[cleanPhone]) {
    delete sessions[cleanPhone];
  }

  const jid = `${cleanPhone}@s.whatsapp.net`;
  return evaluateUserTurn(conn, cleanPhone, jid, String(messageText || ''), {
    senderIdentifier: cleanPhone,
    ...extraOpts,
    dryRun: true
  });
}

// Kembalikan map objek agar kompatibel dengan server.js (sessions[normalized]?.jid)
function getActiveSessions() {
  return sessions;
}

// Kembalikan map objek agar kompatibel dengan routes/admin_messaging.js (list[phone])
function getTakeoverList() {
  const now = Date.now();
  for (const [phone, exp] of Object.entries(takeover)) {
    if (typeof exp === 'number' && now > exp) {
      delete takeover[phone];
    }
  }
  return takeover;
}

function isAdminTakeoverActive(phone) {
  return isPhoneUnderTakeover(phone);
}

// Dukung setAdminTakeover(phone, 30), setAdminTakeover(phone, false), dan setAdminTakeover(phone, true, 60)
function setAdminTakeover(phone, activeOrMinutes = true, durationMinutes = 60, adminName = '') {
  const key = normalizePhoneKey(phone);
  if (!key) return false;

  let shouldEnable = false;
  let mins = Math.max(1, Number(durationMinutes || 60));

  if (typeof activeOrMinutes === 'number') {
    if (activeOrMinutes > 0) {
      shouldEnable = true;
      mins = activeOrMinutes;
    }
  } else {
    shouldEnable = Boolean(activeOrMinutes);
  }

  if (shouldEnable) {
    takeover[key] = Date.now() + mins * 60 * 1000;
    const cleanAdminName = String(adminName || '').trim();
    if (cleanAdminName) takeoverAdminNames[key] = cleanAdminName;
    else if (!takeoverAdminNames[key]) takeoverAdminNames[key] = 'Admin';
    const buf = debounceBuffers.get(key);
    if (buf && buf.timer) clearTimeout(buf.timer);
    debounceBuffers.delete(key);
    pendingFollowupMessages.delete(key);
    return true;
  }
  delete takeover[key];
  delete takeoverAdminNames[key];
  return false;
}

function getAdminTakeoverInfo(phone) {
  const key = normalizePhoneKey(phone);
  if (!key) return { active: false, adminName: '' };
  if (!isPhoneUnderTakeover(key)) {
    delete takeoverAdminNames[key];
    return { active: false, adminName: '' };
  }
  return {
    active: true,
    adminName: String(takeoverAdminNames[key] || 'Admin'),
    expiresAt: takeover[key]
  };
}

function clearSession(phone) {
  const key = normalizeSessionKey(phone);
  if (!key) return false;
  const buf = debounceBuffers.get(key);
  if (buf && buf.timer) clearTimeout(buf.timer);
  debounceBuffers.delete(key);
  pendingFollowupMessages.delete(key);
  const existed = Boolean(sessions[key]);
  delete sessions[key];
  return existed;
}

function getState() {
  const aiLearnedCount = knowledgeCache.filter((k) => isAiLearnedRow(k)).length;
  const now = Date.now();
  const timeoutMs = Math.max(1, idleTimeoutMinutes) * 60 * 1000;
  const activeTakeoverMap = getTakeoverList();
  const realSessionKeys = Object.keys(sessions).filter((p) => !sessions[p]?.isSimulator);

  const allSessionPhones = new Set([
    ...realSessionKeys,
    ...Object.keys(activeTakeoverMap)
  ]);

  const activeSessions = Array.from(allSessionPhones).map((phone) => {
    const s = sessions[phone] || {};
    const isTakenOver = isPhoneUnderTakeover(phone);
    return {
      phone,
      senderIdentifier: s.senderIdentifier || phone,
      isSimulator: Boolean(s.isSimulator),
      lastTopicCode: s.lastTopicCode || 'general',
      stepKey: s.stepKey || null,
      takeover: isTakenOver,
      takeoverRemainingMin: isTakenOver
        ? Math.max(1, Math.ceil((activeTakeoverMap[phone] - now) / 60000))
        : 0,
      remainingIdleSec: Math.max(
        0,
        Math.ceil(((s.lastActivity || now) + timeoutMs - now) / 1000)
      ),
      lastActivity: s.lastActivity || now
    };
  });

  return {
    enabled,
    aiEnabled,
    deterministicFallbackEnabled,
    autoLearnEnabled,
    ragKbRequireReview,
    aiLearnedTargetMode,
    aiLearnedDefaultTopic,
    botName,
    idleTimeoutMinutes,
    customSystemPrompt,
    topicsCount: topicsCache.length,
    activeTopicsCount: activeTopicSet.size,
    topicsSummary: topicsCache.map((t) => ({
      topic_code: t.topic_code,
      title: t.title,
      category: t.category,
      is_enabled: Number(t.is_enabled) === 1,
      is_ai_learned_target: Number(t.ai_learned_allowed ?? t.is_ai_learned_target ?? 1) === 1
    })),
    activeTopics: Array.from(activeTopicSet),
    aiLearnedTopics: Array.from(aiLearnedTopicSet),
    knowledgeCount: knowledgeCache.length,
    aiLearnedCount,
    pendingReviewCount,
    auditColsSupported: kbAuditColsSupported,
    indexedCount: globalIndex.docs.length,
    topicIndexCount: topicIndexes.size,
    activeSessions,
    activeSessionsCount: realSessionKeys.length,
    takeoverCount: Object.keys(activeTakeoverMap).length,
    takeoverSnapshot: { ...activeTakeoverMap },
    _rawTakeover: { ...activeTakeoverMap },
    _rawSessions: { ...sessions }
  };
}

function restoreState(snapshot = {}) {
  if (!snapshot || typeof snapshot !== 'object') return;
  if (typeof snapshot.enabled === 'boolean') enabled = snapshot.enabled;
  if (typeof snapshot.aiEnabled === 'boolean') aiEnabled = snapshot.aiEnabled;
  if (typeof snapshot.deterministicFallbackEnabled === 'boolean') {
    deterministicFallbackEnabled = snapshot.deterministicFallbackEnabled;
  }
  if (typeof snapshot.autoLearnEnabled === 'boolean') autoLearnEnabled = snapshot.autoLearnEnabled;
  if (typeof snapshot.ragKbRequireReview === 'boolean') {
    ragKbRequireReview = snapshot.ragKbRequireReview;
  }
  if (typeof snapshot.aiLearnedTargetMode === 'string') {
    aiLearnedTargetMode = snapshot.aiLearnedTargetMode;
  }
  if (typeof snapshot.aiLearnedDefaultTopic === 'string') {
    aiLearnedDefaultTopic = snapshot.aiLearnedDefaultTopic;
  }
  if (typeof snapshot.botName === 'string' && snapshot.botName) botName = snapshot.botName;
  if (typeof snapshot.idleTimeoutMinutes === 'number' && snapshot.idleTimeoutMinutes > 0) {
    idleTimeoutMinutes = snapshot.idleTimeoutMinutes;
  }
  if (typeof snapshot.customSystemPrompt === 'string') {
    customSystemPrompt = snapshot.customSystemPrompt;
  }

  const rawTakeover = snapshot.takeoverSnapshot || snapshot._rawTakeover;
  if (rawTakeover && typeof rawTakeover === 'object') {
    const now = Date.now();
    for (const [k, exp] of Object.entries(rawTakeover)) {
      if (typeof exp === 'number' && exp > now) {
        takeover[k] = exp;
      }
    }
  }
  if (snapshot._rawSessions && typeof snapshot._rawSessions === 'object') {
    for (const [k, s] of Object.entries(snapshot._rawSessions)) {
      if (s && typeof s === 'object') {
        sessions[k] = s;
      }
    }
  }
}

module.exports = {
  SESSION_TIMEOUT,
  registerRuntimeContext,
  start,
  stop,
  runIdleSessionCleanup,
  isEnabled,
  loadKnowledge,
  reloadKnowledge,
  reload,
  refreshKnowledge,
  init,
  handleMessage,
  simulateChat,
  getActiveSessions,
  getTakeoverList,
  isPhoneUnderTakeover,
  isAdminTakeoverActive,
  setAdminTakeover,
  getAdminTakeoverInfo,
  clearSession,
  getState,
  restoreState,
  getEnabledTopics,
  isTopicEnabled,
  normalizePhoneKey,
  isKbRowPermittedForAnswer,
  selectTopicFromQuery,
  saveAiAnswerToKnowledge
};