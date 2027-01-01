'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const GENERATED_DIR = path.join(__dirname, 'special_menus');
const MENU_CODE_PATTERN = /^[a-z][a-z0-9_]{1,54}$/;
const MAX_SOURCE_CONTEXT_CHARS = 3000;
const MAX_GENERATION_INPUT_CHARS = 6500;
const MAX_GENERATION_TOKENS = 1400;

function getGeneratedModuleFile(menuCode) {
  const code = String(menuCode || '').trim();
  if (!MENU_CODE_PATTERN.test(code)) {
    throw new Error('Kode menu khusus tidak valid.');
  }
  return `special_menus/${code}.js`;
}

function writePdfQaModule(menu, overwrite) {
  const moduleFile = getGeneratedModuleFile(menu.menuCode);
  const sourcePdfs = Array.isArray(menu.sourcePdfs)
    ? menu.sourcePdfs
    : menu.sourcePdf
      ? [menu.sourcePdf]
      : [];
  const cleanSourcePdfs = Array.from(
    new Set(sourcePdfs.map((filename) => path.basename(String(filename || ''))).filter(Boolean))
  );
  const cleanSourceTexts = Array.from(
    new Set((Array.isArray(menu.sourceTexts) ? menu.sourceTexts : [])
      .map((filename) => path.basename(String(filename || '')))
      .filter((filename) => /\.(txt|md|csv|json)$/i.test(filename)))
  );
  if (!cleanSourcePdfs.length && !cleanSourceTexts.length) {
    throw new Error('Minimal satu PDF atau file teks referensi wajib dipilih.');
  }
  const definition = {
    menuCode: menu.menuCode,
    type: 'pdf_qa',
    title: menu.title,
    description: menu.description || '',
    topicCode: menu.topicCode,
    sourcePdf: cleanSourcePdfs[0],
    sourcePdfs: cleanSourcePdfs,
    sourceTexts: cleanSourceTexts,
    triggerKeywords: String(menu.triggerKeywords || '')
      .split(',')
      .map((keyword) => keyword.trim())
      .filter(Boolean)
  };
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const targetPath = path.join(GENERATED_DIR, `${menu.menuCode}.js`);
  const encodedDefinition = Buffer.from(JSON.stringify(definition), 'utf8').toString('base64');
  const source =
    `'use strict';\n\n` +
    `module.exports = Object.freeze(JSON.parse(Buffer.from('${encodedDefinition}', 'base64').toString('utf8')));\n`;
  fs.writeFileSync(targetPath, source, { encoding: 'utf8', flag: overwrite ? 'w' : 'wx' });
  return moduleFile;
}

function createPdfQaModule(menu) {
  return writePdfQaModule(menu, false);
}

function updatePdfQaModule(menu) {
  return writePdfQaModule(menu, true);
}

function stripMarkdownCodeFence(text) {
  let source = String(text || '').trim();
  source = source.replace(/^```(?:javascript|js)?\s*\n?/i, '').replace(/\n?```$/i, '').trim();
  return source;
}

function validateGeneratedWizardSource(source) {
  const clean = stripMarkdownCodeFence(source);
  if (!clean || clean.length < 100) {
    throw new Error('AI tidak menghasilkan modul JavaScript yang lengkap.');
  }
  if (clean.length > 200000) {
    throw new Error('Modul hasil AI terlalu besar dan ditolak.');
  }
  if (/\b(require|process|child_process|fs|eval|Function)\s*\(/.test(clean) ||
      /(?:require\s*\(|process\.|child_process|globalThis|global\b|import\s*\(|constructor\s*\[|__proto__|constructor\s*\()/i.test(clean)) {
    throw new Error('Kode modul yang dihasilkan AI mengandung API berbahaya dan ditolak.');
  }
  if (!clean.includes('isWizardTrigger') || !clean.includes('handleWizardStep') ||
      !clean.includes('module.exports')) {
    throw new Error('Modul hasil AI tidak memenuhi kontrak wizard chatbot.');
  }
  try {
    new vm.Script(clean, { filename: 'generated-special-menu.js' });
  } catch (error) {
    throw new Error(`Sintaks JavaScript modul hasil AI tidak valid: ${error.message}`);
  }
  return clean;
}

function collectSourceContext(menu, geminiRag, maxChars = MAX_SOURCE_CONTEXT_CHARS) {
  const sources = [];
  for (const filename of Array.isArray(menu.sourcePdfs) ? menu.sourcePdfs : []) {
    if (typeof geminiRag?.getFileChunks !== 'function') continue;
    const chunks = geminiRag.getFileChunks(path.basename(filename)).chunks || [];
    const text = chunks
      .slice(0, 80)
      .map((chunk) => chunk.text || '')
      .filter(Boolean)
      .join('\n\n');
    if (text) sources.push({ label: `SUMBER PDF ${path.basename(filename)}:`, text });
  }

  const textDir = path.join(__dirname, '..', 'peraturan_text');
  for (const filename of Array.isArray(menu.sourceTexts) ? menu.sourceTexts : []) {
    const safeName = path.basename(String(filename));
    const filePath = path.join(textDir, safeName);
    if (!fs.existsSync(filePath)) continue;
    try {
      const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
      if (text.trim()) sources.push({ label: `SUMBER TEKS ${safeName}:`, text });
    } catch (error) {
      console.warn(`[SPECIAL MENU SOURCE WARN] Gagal membaca ${safeName}: ${error.message}`);
    }
  }

  const parts = [];
  let remaining = Math.max(0, Number(maxChars) || 0);
  for (let index = 0; index < sources.length && remaining > 0; index += 1) {
    const source = sources[index];
    const separatorsLength = parts.length ? 2 : 0;
    const share = Math.floor((remaining - separatorsLength) / (sources.length - index));
    const prefix = `${source.label}\n`;
    const content = source.text.slice(0, Math.max(0, share - prefix.length));
    const part = `${prefix}${content}`;
    if (content.trim()) {
      parts.push(part);
      remaining -= part.length + separatorsLength;
    }
  }
  return parts.join('\n\n');
}

async function createAiWizardModule(menu, geminiRag, db) {
  if (typeof geminiRag?.askGeneralAi !== 'function') {
    throw new Error('Fungsi AI tidak tersedia pada aplikasi.');
  }
  const minimalMode = menu.generationMode === 'minimal';

  const triggerKeywords = (Array.isArray(menu.triggerKeywords)
    ? menu.triggerKeywords
    : String(menu.triggerKeywords || '').split(',')
  ).map((item) => String(item).trim()).filter(Boolean).join(', ').slice(0, 500);
  const existingSource = String(menu.existingSource || '').slice(0, 1800);

  const systemPrompt = [
    'Anda adalah pembuat modul Node.js JavaScript yang aman untuk chatbot WhatsApp.',
    'Analisis sumber dan buat SATU file JavaScript CommonJS murni berdasarkan materi sumber.',
    minimalMode
      ? 'Buat menu inti ringkas dan stabil; hindari jawaban atau alur yang panjang.'
      : 'Buat menu yang mencakup pokok materi dengan jawaban ringkas.',
    existingSource
      ? 'MODE EDIT: pertahankan semua pilihan/fungsi lama yang diberikan dan TAMBAHKAN submenu baru berdasarkan materi tambahan. Jangan hanya mengembalikan modul lama.'
      : '',
    'Gabungkan sumber yang diberikan, tetapi jangan gunakan fakta dari luar sumber atau mengarang angka, syarat, tanggal, dan rumus.',
    'Buat pilihan bernomor dengan alias pencarian; bila sumber memuat kalkulasi/alur keputusan, buat wizard bertahap dengan validasi.',
    'Gunakan session.stepKey dan session.stepData; tangani kembali/batal/keluar. Untuk pertanyaan yang tidak cocok, kembalikan null.',
    'Jangan gunakan require, import, process, fs, child_process, eval, Function, fetch, XMLHttpRequest, atau global.',
    'Ekspor pola CommonJS: const specialMenu={menuCode:"KODE_MENU",type:"wizard",title:"...",description:"...",topicCode:"...",triggerKeywords:["kata"]}; function isWizardTrigger(rawText){}; function handleWizardStep(session,rawText){}; module.exports={specialMenu,isWizardTrigger,handleWizardStep};',
    'Kembalikan HANYA source code JavaScript tanpa penjelasan atau code fence.',
  ].join('\n');

  const userPromptPrefix =
    `Metadata: kode=${String(menu.menuCode || '').slice(0, 55)}; judul=${String(menu.title || '').slice(0, 200)}; ` +
    `deskripsi=${String(menu.description || '').slice(0, 500)}; pemicu=${triggerKeywords}\n\n` +
    (existingSource
      ? `MODUL SEBELUMNYA (pertahankan pilihan lama dan tambahkan submenu baru dari sumber):\n${existingSource}\n\n`
      : '') +
    'MATERI SUMBER:\n';
  const sourceBudget = Math.min(
    minimalMode ? 2000 : MAX_SOURCE_CONTEXT_CHARS,
    Math.max(0, MAX_GENERATION_INPUT_CHARS - systemPrompt.length - userPromptPrefix.length)
  );
  const sourceContext = collectSourceContext(menu, geminiRag, sourceBudget);
  if (!sourceContext.trim()) {
    throw new Error('Sumber materi belum dapat dibaca untuk menghasilkan modul wizard.');
  }
  const userPrompt = userPromptPrefix + sourceContext;
  const completion = await geminiRag.askGeneralAi(db, systemPrompt, userPrompt, {
    maxTokens: MAX_GENERATION_TOKENS,
    timeoutMs: 120000,
    temperature: 0.1
  });
  const source = validateGeneratedWizardSource(completion?.answer);

  const moduleFile = getGeneratedModuleFile(menu.menuCode);
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const targetPath = path.join(GENERATED_DIR, `${menu.menuCode}.js`);
  fs.writeFileSync(targetPath, `${source}\n`, 'utf8');

  try {
    delete require.cache[require.resolve(targetPath)];
    const loaded = require(targetPath);
    const exported = loaded?.default && typeof loaded.default === 'object'
      ? loaded.default
      : (loaded?.specialMenu || loaded);
    const exportedMenuCode = String(exported?.menuCode || exported?.specialMenu?.menuCode || '').trim();
    if (exportedMenuCode && exportedMenuCode !== menu.menuCode) {
      throw new Error(`Kode modul AI (${exportedMenuCode}) tidak cocok dengan menu ${menu.menuCode}.`);
    }
    if (typeof loaded?.isWizardTrigger !== 'function' &&
        typeof loaded?.default?.isWizardTrigger !== 'function') {
      throw new Error('Fungsi isWizardTrigger tidak ditemukan pada modul AI.');
    }
    if (typeof loaded?.handleWizardStep !== 'function' &&
        typeof loaded?.default?.handleWizardStep !== 'function') {
      throw new Error('Modul hasil AI tidak dapat dimuat dengan kontrak yang benar.');
    }
  } catch (error) {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    throw new Error(`Modul hasil AI gagal diuji saat dimuat: ${error.message}`);
  }

  return { moduleFile, source };
}

function updateAiWizardModule(menu, geminiRag, db) {
  return createAiWizardModule(menu, geminiRag, db);
}

function validateExternalWizardSource(source, menuCode) {
  const clean = stripMarkdownCodeFence(source);
  validateGeneratedWizardSource(clean);
  const targetPath = path.join(GENERATED_DIR, `${menuCode}.js`);
  const previousSource = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  fs.writeFileSync(targetPath, `${clean}\n`, 'utf8');
  try {
    delete require.cache[require.resolve(targetPath)];
    const loaded = require(targetPath);
    const exported = loaded?.default && typeof loaded.default === 'object'
      ? loaded.default
      : (loaded?.specialMenu || loaded);
    const exportedMenuCode = String(exported?.menuCode || exported?.specialMenu?.menuCode || '').trim();
    if (exportedMenuCode && exportedMenuCode !== menuCode) {
      throw new Error(`Kode modul JS (${exportedMenuCode}) tidak cocok dengan menu ${menuCode}.`);
    }
    if (typeof loaded?.isWizardTrigger !== 'function' &&
        typeof loaded?.default?.isWizardTrigger !== 'function') {
      throw new Error('Fungsi isWizardTrigger tidak ditemukan pada file JS.');
    }
    if (typeof loaded?.handleWizardStep !== 'function' &&
        typeof loaded?.default?.handleWizardStep !== 'function') {
      throw new Error('Fungsi handleWizardStep tidak ditemukan pada file JS.');
    }
  } catch (error) {
    if (previousSource !== null) fs.writeFileSync(targetPath, previousSource, 'utf8');
    else if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    throw new Error(`File JS eksternal gagal diuji: ${error.message}`);
  }
  return clean;
}

function deleteGeneratedModule(menuCode) {
  const moduleFile = getGeneratedModuleFile(menuCode);
  const modulePath = resolveModulePath(moduleFile);
  const resolvedPath = fs.existsSync(modulePath) ? require.resolve(modulePath) : modulePath;
  if (fs.existsSync(modulePath)) fs.unlinkSync(modulePath);
  if (require.cache[resolvedPath]) delete require.cache[resolvedPath];
}

function resolveModulePath(moduleFile) {
  const filename = String(moduleFile || '');
  if (filename === 'kep239_wizard.js') {
    return path.join(__dirname, filename);
  }
  if (!/^special_menus\/[a-z][a-z0-9_]{1,54}\.js$/.test(filename)) {
    throw new Error('Lokasi modul menu khusus tidak diizinkan.');
  }
  const targetPath = path.resolve(__dirname, filename);
  if (!targetPath.startsWith(`${GENERATED_DIR}${path.sep}`)) {
    throw new Error('Lokasi modul menu khusus berada di luar folder yang diizinkan.');
  }
  return targetPath;
}

function loadMenuRows(rows, logger = console.warn) {
  const menus = [];
  for (const row of rows || []) {
    try {
      const modulePath = resolveModulePath(row.module_file);
      delete require.cache[require.resolve(modulePath)];
      const loaded = require(modulePath);
      const exportedWizard = loaded?.default && typeof loaded.default === 'object'
        ? loaded.default
        : (loaded?.specialMenu || loaded);
      const normalizedModule = Object.assign(
        {},
        exportedWizard,
        {
          isWizardTrigger: loaded?.isWizardTrigger || loaded?.default?.isWizardTrigger,
          handleWizardStep: loaded?.handleWizardStep || loaded?.default?.handleWizardStep,
          specialMenu: loaded?.specialMenu || (
            exportedWizard?.menuCode
              ? exportedWizard
              : null
          )
        }
      );
      const isWizard = row.menu_type === 'wizard';
      const definition = isWizard
        ? {
            menuCode: row.menu_code,
            type: row.menu_type,
            title: row.title,
            description: row.description || '',
            topicCode: row.topic_code,
            triggerKeywords: row.trigger_keywords || ''
          }
        : loaded.specialMenu || loaded;
      if (!isWizard && (!definition || definition.menuCode !== row.menu_code)) {
        throw new Error('Kode pada file modul tidak cocok dengan data menu.');
      }
      const sourcePdfs = Array.isArray(row.source_pdf_filenames)
        ? row.source_pdf_filenames
        : Array.isArray(definition.sourcePdfs)
          ? definition.sourcePdfs
          : row.source_pdf_filename
            ? [row.source_pdf_filename]
            : definition.sourcePdf
              ? [definition.sourcePdf]
              : [];
      const cleanSourcePdfs = Array.from(
        new Set(sourcePdfs.map((filename) => path.basename(String(filename || ''))).filter(Boolean))
      );
      const sourceTexts = Array.isArray(row.source_text_filenames)
        ? row.source_text_filenames
        : Array.isArray(definition.sourceTexts)
          ? definition.sourceTexts
          : [];
      const cleanSourceTexts = Array.from(
        new Set(sourceTexts.map((filename) => path.basename(String(filename || ''))).filter(Boolean))
      );
      menus.push(
        Object.assign({}, definition, {
          id: Number(row.id),
          moduleFile: row.module_file,
          type: row.menu_type,
          title: row.title || definition.title,
          description: row.description || definition.description || '',
          topicCode: row.topic_code,
          sourcePdf: cleanSourcePdfs[0] || '',
          sourcePdfs: cleanSourcePdfs,
          sourceTexts: cleanSourceTexts,
          triggerKeywords: row.trigger_keywords || (definition.triggerKeywords || []).join(','),
          isEnabled: Number(row.is_enabled) === 1 && Number(row.topic_is_enabled) === 1,
          sortOrder: Number(row.sort_order || 10),
          module: normalizedModule
        })
      );
    } catch (err) {
      logger(`[SPECIAL MENU LOAD WARN] ${String(row.menu_code || '')}: ${err.message}`);
    }
  }
  return menus;
}

function matchPdfMenuTrigger(text, menus) {
  const normalized = String(text || '').toLowerCase().trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  for (const menu of menus || []) {
    if (menu.type !== 'pdf_qa' || !menu.isEnabled) continue;
    const triggers = String(menu.triggerKeywords || '')
      .split(',')
      .map((trigger) => trigger.trim().toLowerCase().replace(/\s+/g, ' '))
      .filter(Boolean);
    if (triggers.some((trigger) => normalized === trigger || normalized === `menu ${trigger}`)) {
      return menu;
    }
  }
  return null;
}

function matchWizardMenuTrigger(text, menus) {
  const normalized = String(text || '').toLowerCase().trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  for (const menu of menus || []) {
    if (menu.type !== 'wizard' || !menu.isEnabled || menu.menuCode === 'kep239') continue;
    if (menu.module && typeof menu.module.isWizardTrigger === 'function') {
      try {
        if (menu.module.isWizardTrigger(normalized)) return menu;
      } catch (error) {
        console.warn(`[SPECIAL MENU TRIGGER WARN] ${menu.menuCode}: ${error.message}`);
      }
    }
    const triggers = String(menu.triggerKeywords || '')
      .split(',')
      .map((trigger) => trigger.trim().toLowerCase().replace(/\s+/g, ' '))
      .filter(Boolean);
    if (triggers.some((trigger) => normalized === trigger || normalized === `menu ${trigger}`)) {
      return menu;
    }
  }
  return null;
}

module.exports = {
  getGeneratedModuleFile,
  createPdfQaModule,
  updatePdfQaModule,
  deleteGeneratedModule,
  resolveModulePath,
  loadMenuRows,
  matchPdfMenuTrigger,
  matchWizardMenuTrigger,
  createAiWizardModule,
  collectSourceContext,
  updateAiWizardModule,
  validateExternalWizardSource
};
