'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT_DIR = path.join(__dirname, '..');
const ENGINE_VERSION = '2.5.1-comprehensive-crossfile';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.vscode',
  '.idea',
  'backup',
  'backups',
  'auth',
  'auth_info_baileys',
  'uploads',
  'logs',
  'peraturan_pdf',
  'dist',
  'build-runtime',
  'tmp',
  'temp',
  'coverage'
]);

const DOMAIN_META = {
  XSS: { label: 'XSS & HTML Injection', badgeClass: 'danger' },
  SQLI: { label: 'SQL Injection', badgeClass: 'danger' },
  CROSS_FILE: { label: 'Keterkaitan Antar File', badgeClass: 'info' },
  WA_SEC: { label: 'Keamanan WhatsApp', badgeClass: 'warning text-dark' },
  WEB_SEC: { label: 'Keamanan Web, Auth & RCE', badgeClass: 'dark' },
  CODE_BUG: { label: 'Kualitas Kode & Sintaks', badgeClass: 'primary' }
};

const SEVERITY_ORDER = {
  CRITICAL: 1,
  HIGH: 2,
  MEDIUM: 3,
  LOW: 4
};

function isBackupOrIgnoredDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith('.') || /^backups?([_-]|$)/i.test(name);
}

function decodeFileBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function collectProjectJsFiles() {
  const files = [];

  function walkDir(absDir, relPrefix) {
    if (!fs.existsSync(absDir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (isBackupOrIgnoredDir(ent.name)) continue;
        const nextAbs = path.join(absDir, ent.name);
        const nextRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        walkDir(nextAbs, nextRel);
        continue;
      }

      if (!ent.isFile() || !ent.name.endsWith('.js')) continue;
      if (/\.(bak|backup)\.js$/i.test(ent.name)) continue;

      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      let stat = null;
      try {
        stat = fs.statSync(abs);
      } catch (_) {}

      files.push({
        rel: rel.replace(/\\/g, '/'),
        abs,
        sizeBytes: stat ? stat.size : 0,
        mtime: stat ? stat.mtime.toISOString() : null
      });
    }
  }

  walkDir(ROOT_DIR, '');
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function stripCommentsPreserveLines(raw) {
  let out = '';
  let state = 'NORMAL';
  const len = raw.length;

  for (let i = 0; i < len; i++) {
    const ch = raw[i];
    const next = i + 1 < len ? raw[i + 1] : '';

    if (state === 'NORMAL') {
      if (ch === "'") { state = 'SINGLE_QUOTE'; out += ch; }
      else if (ch === '"') { state = 'DOUBLE_QUOTE'; out += ch; }
      else if (ch === '`') { state = 'TEMPLATE'; out += ch; }
      else if (ch === '/' && next === '/') { state = 'LINE_COMMENT'; out += '  '; i++; }
      else if (ch === '/' && next === '*') { state = 'BLOCK_COMMENT'; out += '  '; i++; }
      else { out += ch; }
      continue;
    }

    if (state === 'SINGLE_QUOTE' || state === 'DOUBLE_QUOTE' || state === 'TEMPLATE') {
      if (ch === '\\' && i + 1 < len) {
        out += ch + next;
        i++;
        continue;
      }
      if (
        (state === 'SINGLE_QUOTE' && ch === "'") ||
        (state === 'DOUBLE_QUOTE' && ch === '"') ||
        (state === 'TEMPLATE' && ch === '`')
      ) {
        state = 'NORMAL';
      }
      out += ch;
      continue;
    }

    if (state === 'LINE_COMMENT') {
      if (ch === '\n') { state = 'NORMAL'; out += '\n'; }
      else { out += ' '; }
      continue;
    }

    if (state === 'BLOCK_COMMENT') {
      if (ch === '*' && next === '/') { state = 'NORMAL'; out += '  '; i++; }
      else if (ch === '\n') { out += '\n'; }
      else { out += ' '; }
    }
  }

  return out;
}

function getLineNumber(content, index) {
  if (!index || index <= 0) return 1;
  return content.slice(0, index).split(/\r?\n/).length;
}

function hasAuditIgnore(rawLines, targetLine) {
  if (!Array.isArray(rawLines) || targetLine < 1) return false;
  const curr = rawLines[targetLine - 1] || '';
  const prev = targetLine >= 2 ? rawLines[targetLine - 2] || '' : '';
  return /\baudit-ignore\b/.test(curr) || /\baudit-ignore\b/.test(prev);
}

function findDbQueryClosingLine(stripped, templateStart, templateEnd) {
  const beforeTemplate = stripped.slice(Math.max(0, templateStart - 160), templateStart);
  if (!/\b(?:db|pool|conn|connection)\.query\s*\(\s*$/.test(beforeTemplate)) return 0;

  let depth = 1;
  let quote = '';
  for (let i = templateEnd; i < stripped.length; i++) {
    const ch = stripped[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')' && --depth === 0) {
      return getLineNumber(stripped, i);
    }
  }
  return 0;
}

function hasSqlAuditIgnore(rawLines, stripped, templateStart, templateEnd) {
  const templateLine = getLineNumber(stripped, templateStart);
  if (hasAuditIgnore(rawLines, templateLine)) return true;

  const closingLine = findDbQueryClosingLine(stripped, templateStart, templateEnd);
  if (!closingLine) return false;
  const closingText = rawLines[closingLine - 1] || '';
  const followingText = rawLines[closingLine] || '';
  return (
    /\baudit-ignore\b/.test(closingText) ||
    /^\s*(?:\/\/|\/\*)[^\r\n]*\baudit-ignore\b/.test(followingText)
  );
}

function extractCodeSnippet(raw, targetLine, radius = 2) {
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  const out = [];
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === targetLine ? '>>' : '  ';
    out.push(`${marker} ${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
  }
  return out.join('\n');
}

function parseStaticExports(stripped) {
  // Cari blok module.exports = { ... } terakhir dengan pencacah kurung seimbang
  const exportRegex = /\bmodule\.exports\s*=\s*\{/g;
  let lastMatch = null;
  let m;
  while ((m = exportRegex.exec(stripped)) !== null) {
    lastMatch = m;
  }

  if (lastMatch) {
    let idx = lastMatch.index + lastMatch[0].length;
    let depth = 1;
    let body = '';
    while (idx < stripped.length && depth > 0) {
      const ch = stripped[idx];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      if (depth > 0) body += ch;
      idx++;
    }
    const keys = new Set();
    let cur = '';
    let innerDepth = 0;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === '{' || ch === '(' || ch === '[') innerDepth++;
      else if (ch === '}' || ch === ')' || ch === ']') innerDepth = Math.max(0, innerDepth - 1);
      if (ch === ',' && innerDepth === 0) {
        const cleaned = cur.trim();
        const keyName = cleaned.split(':')[0].trim();
        if (/^[a-zA-Z0-9_$]+$/.test(keyName)) keys.add(keyName);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) {
      const keyName = cur.trim().split(':')[0].trim();
      if (/^[a-zA-Z0-9_$]+$/.test(keyName)) keys.add(keyName);
    }
    return { type: 'object', keys };
  }

  if (/module\.exports\s*=\s*(?:async\s+)?function\b/.test(stripped)) {
    return { type: 'function', keys: new Set() };
  }

  const namedMatches = [...stripped.matchAll(/\bexports\.([a-zA-Z0-9_$]+)\s*=/g)];
  if (namedMatches.length > 0) {
    return { type: 'object', keys: new Set(namedMatches.map((x) => x[1])) };
  }

  return { type: 'unknown', keys: new Set() };
}

function resolveLocalModuleFile(fromAbsFile, spec) {
  const baseTarget = path.resolve(path.dirname(fromAbsFile), spec);
  const candidates = [baseTarget, `${baseTarget}.js`, path.join(baseTarget, 'index.js')];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return path.relative(ROOT_DIR, cand).replace(/\\/g, '/');
    }
  }
  return null;
}

function findCircularDependencies(depGraph) {
  const visited = new Set();
  const inStack = new Set();
  const stack = [];
  const seenCycles = new Set();
  const cycles = [];

  function dfs(node) {
    visited.add(node);
    inStack.add(node);
    stack.push(node);

    const neighbors = depGraph.get(node) || [];
    for (const next of neighbors) {
      if (!depGraph.has(next)) continue;
      if (!visited.has(next)) {
        dfs(next);
      } else if (inStack.has(next)) {
        const startIdx = stack.indexOf(next);
        const rawCycle = stack.slice(startIdx);
        // Normalisasi urutan rotasi agar siklus yang sama tidak dilaporkan berulang
        const rotations = rawCycle.map((_, i) =>
          [...rawCycle.slice(i), ...rawCycle.slice(0, i)].join('->')
        );
        const canonical = rotations.sort()[0];
        if (!seenCycles.has(canonical)) {
          seenCycles.add(canonical);
          cycles.push([...rawCycle, next]);
        }
      }
    }

    stack.pop();
    inStack.delete(node);
  }

  for (const node of depGraph.keys()) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}

function validateJsSyntax(relPath, code) {
  const cleaned = String(code || '').replace(/^#!.*\n/, '');
  new vm.Script(cleaned, { filename: relPath });
}

function assertSafeTargetProjectJsFile(relFile) {
  const cleanRel = String(relFile || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || !cleanRel.endsWith('.js')) {
    throw new Error('Path file target tidak valid (wajib file .js).');
  }
  if (cleanRel === 'tools/preflight_check.js') {
    throw new Error('File mesin scanner tidak diizinkan diubah melalui auto-fix.');
  }
  const topDir = cleanRel.split('/')[0];
  if (cleanRel === '.env' || isBackupOrIgnoredDir(topDir)) {
    throw new Error('Direktori file target tidak diizinkan.');
  }
  const absFile = path.resolve(ROOT_DIR, cleanRel);
  if (!absFile.startsWith(ROOT_DIR + path.sep) || !fs.existsSync(absFile)) {
    throw new Error(`File "${cleanRel}" tidak ditemukan di direktori proyek.`);
  }
  return { relFile: cleanRel, absFile };
}

// ============================================================================
// AUTO-FIX DETERMINISTIK (TANPA AI) UNTUK ATURAN STATIS YANG AMAN
// ============================================================================
function planSingleIssueFix(rawCode, relFile, issue) {
  if (!rawCode || !relFile || !issue) {
    return { fixable: false, reason: 'Konteks file tidak tersedia.' };
  }

  const ruleId = String(issue.ruleId || '');
  const lineNum = Number(issue.line || 0);
  const eol = rawCode.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawCode.split(/\r?\n/);
  const idx = lineNum - 1;

  if (idx < 0 || idx >= lines.length) {
    return { fixable: false, reason: 'Nomor baris berada di luar jangkauan file.' };
  }

  const origLine = lines[idx];
  let newLine = origLine;
  let extraNote = '';

  if (ruleId === 'SEC-001') {
    if (!/\badminSession\b/.test(rawCode)) {
      return { fixable: false, reason: 'Middleware adminSession belum di-import pada file ini.' };
    }
    const routeStartRegex = /^(\s*app\.(?:get|post|put|delete)\s*\(\s*(?:\[[^\]]+\]|`[^`]+`|'[^']+'|"[^"]+")\s*,)(\s*)/;
    if (!routeStartRegex.test(origLine)) {
      return { fixable: false, reason: 'Definisi route multi-baris perlu penyesuaian via AI.' };
    }
    newLine = origLine.replace(routeStartRegex, '$1 adminSession,$2');
    extraNote = 'Menambahkan middleware adminSession pada route admin.';
  } else if (ruleId === 'SEC-002') {
    if (!/\bonlyAdmin\b/.test(rawCode)) {
      return { fixable: false, reason: 'Middleware onlyAdmin belum tersedia di file ini; gunakan AI.' };
    }
    if (/\badminSession\s*,/.test(origLine)) {
      newLine = origLine.replace(/\badminSession\s*,/, 'adminSession, onlyAdmin,');
      extraNote = 'Menambahkan middleware onlyAdmin setelah adminSession.';
    } else {
      return { fixable: false, reason: 'Posisi adminSession tidak pada satu baris; gunakan AI.' };
    }
  } else if (ruleId === 'SEC-004') {
    if (!/\bcsrfProtection\b/.test(rawCode)) {
      return { fixable: false, reason: 'Middleware csrfProtection belum tersedia di file ini.' };
    }
    if (/\badminSession\s*,/.test(origLine)) {
      newLine = origLine.replace(/\badminSession\s*,/, 'adminSession, csrfProtection,');
      extraNote = 'Menambahkan middleware csrfProtection pada route pengubah data.';
    } else {
      return { fixable: false, reason: 'Definisi route multi-baris; gunakan AI.' };
    }
  } else if (ruleId === 'SEC-005') {
    if (!/\bpath\b/.test(rawCode)) {
      return { fixable: false, reason: 'Modul path belum di-import pada file ini.' };
    }
    const reqExprRegex = /\breq\.(body|query|params)((?:\.[a-zA-Z0-9_$]+|\[\s*['"][^'"]+['"]\s*\])+)/g;
    if (!reqExprRegex.test(origLine)) {
      return { fixable: false, reason: 'Argumen file path kompleks; gunakan AI untuk validasi path.resolve().' };
    }
    newLine = origLine.replace(reqExprRegex, (full) => `path.basename(String(${full} || ''))`);
    extraNote = 'Membungkus nama file input dengan path.basename().';
  } else if (ruleId === 'XSS-003') {
    const reqExprRegex = /\breq\.(query|body|params)((?:\.[a-zA-Z0-9_$]+|\[\s*['"][^'"]+['"]\s*\])+)/g;
    if (!reqExprRegex.test(origLine) || !/\bescapeHtml\b/.test(rawCode)) {
      return { fixable: false, reason: 'Gunakan Rekomendasi AI agar sanitasi escapeHtml() terpasang rapi.' };
    }
    newLine = origLine.replace(reqExprRegex, (full) => `escapeHtml(${full})`);
    extraNote = 'Membungkus input req.* dengan escapeHtml().';
  } else if (ruleId === 'SQLI-001') {
    const qMatch = origLine.match(/^(\s*(?:await\s+)?(?:db|pool|conn|connection)\.query\s*\()\s*`([^`]+)`\s*(\)\s*;?\s*)$/);
    if (!qMatch) {
      return { fixable: false, reason: 'Query SQL multi-baris atau dinamis kompleks; gunakan AI.' };
    }
    const params = [];
    let nested = false;
    const sqlText = qMatch[2].replace(/(['"]?)\$\{([^}]+)\}\1/g, (_m, _q, expr) => {
      const clean = expr.trim();
      if (clean.includes('{') || clean.includes('`')) nested = true;
      params.push(clean);
      return '?';
    });
    if (nested || params.length === 0) {
      return { fixable: false, reason: 'Ekspresi SQL kompleks; gunakan Rekomendasi AI.' };
    }
    newLine = `${qMatch[1]}'${sqlText.replace(/'/g, "\\'")}', [${params.join(', ')}]${qMatch[3]}`;
    extraNote = `Mengubah ${params.length} interpolasi SQL menjadi parameterized query (?).`;
  } else if (ruleId === 'WA-006') {
    const contextSlice = lines.slice(Math.max(0, idx - 35), idx + 1).join('\n');
    if (!/\basync\b/.test(contextSlice)) {
      return { fixable: false, reason: 'Baris tidak berada di dalam fungsi async; gunakan AI.' };
    }
    const loopMatch = origLine.match(
      /^(\s*)(?:await\s+Promise\.all\s*\(\s*)?([a-zA-Z0-9_$.]+)\.(?:forEach|map)\s*\(\s*(?:async\s*)?\(?\s*([a-zA-Z0-9_$]+)\s*\)?\s*=>\s*([^{;]+sendMessage\s*\([^;]+\))\s*\)?\s*\)?\s*;?\s*$/
    );
    if (!loopMatch) {
      return { fixable: false, reason: 'Pola loop pengiriman WA multi-baris; gunakan AI.' };
    }
    const [, indent, listExpr, itemVar, rawCall] = loopMatch;
    const callExpr = rawCall.replace(/^await\s+/, '');
    newLine = `${indent}for (const ${itemVar} of ${listExpr}) { await ${callExpr}; await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500))); }`;
    extraNote = 'Mengubah pengiriman paralel menjadi sequential dengan jeda acak 1.5–3 detik.';
  } else if (ruleId === 'BUG-010') {
    if (relFile === 'server.js') {
      return { fixable: false, reason: 'server.js adalah entry point utama; jangan nonaktifkan dotenv di sini.' };
    }
    newLine = origLine.replace(/^(\s*)/, '$1// [AUTO-FIXED BUG-010] ');
    extraNote = 'Menonaktifkan dotenv.config() duplikat (cukup dipanggil sekali di server.js).';
  } else if (ruleId === 'BUG-014') {
    const catchMatch = origLine.match(/catch\s*(?:\(\s*([a-zA-Z0-9_$]*)\s*\))?\s*\{\s*\}/);
    if (!catchMatch) {
      return { fixable: false, reason: 'Blok catch tidak dalam format satu baris.' };
    }
    const errVar = catchMatch[1];
    if (errVar && errVar !== '_') {
      newLine = origLine.replace(
        /catch\s*\(\s*[a-zA-Z0-9_$]+\s*\)\s*\{\s*\}/,
        `catch (${errVar}) { console.warn('[WARN]', ${errVar}?.message || ${errVar}); }`
      );
    } else {
      newLine = origLine.replace(
        /catch\s*(?:\(\s*_\s*\))?\s*\{\s*\}/,
        errVar === '_' ? 'catch (_) { /* intentionally ignored */ }' : 'catch { /* intentionally ignored */ }'
      );
    }
    extraNote = 'Menambahkan pencatatan atau keterangan eksplisit pada blok catch kosong.';
  } else if (ruleId === 'BUG-002') {
    if (relFile === 'server.js' || relFile.startsWith('public/') || relFile.startsWith('tools/')) {
      return { fixable: false, reason: 'File ini bukan modul CommonJS yang wajib mengekspor API.' };
    }
    const fnNames = [...rawCode.matchAll(/^(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*\(/gm)].map((m) => m[1]);
    const exportLine = fnNames.length > 0 ? `module.exports = { ${fnNames.join(', ')} };` : 'module.exports = {};';
    const updatedCode = `${rawCode.replace(/\s*$/, '')}${eol}${eol}${exportLine}${eol}`;
    try {
      validateJsSyntax(relFile, updatedCode);
    } catch (e) {
      return { fixable: false, reason: `Validasi sintaks gagal: ${e.message}` };
    }
    return {
      fixable: true,
      note: 'Menambahkan module.exports di akhir file.',
      beforeSnippet: origLine,
      afterSnippet: `${origLine}\n\n${exportLine}`,
      updatedCode
    };
  } else {
    return { fixable: false, reason: `Aturan ${ruleId} memerlukan analisis kontekstual (gunakan Rekomendasi AI).` };
  }

  if (newLine === origLine) {
    return { fixable: false, reason: 'Tidak ada perubahan baris yang dihasilkan.' };
  }

  lines[idx] = newLine;
  const updatedCode = lines.join(eol);
  try {
    validateJsSyntax(relFile, updatedCode);
  } catch (synErr) {
    return { fixable: false, reason: `Patch dibatalkan karena gagal validasi sintaks (${synErr.message}).` };
  }

  return {
    fixable: true,
    note: extraNote,
    beforeSnippet: origLine,
    afterSnippet: newLine,
    updatedCode
  };
}

// ============================================================================
// RUNNER AUDIT UTAMA (XSS, SQLI, CROSS-FILE, WEB_SEC, WA_SEC, CODE_BUG)
// ============================================================================
function runPreflightAudit() {
  const startedAt = Date.now();
  const issues = [];
  const allFiles = collectProjectJsFiles();
  const fileContents = new Map();
  const strippedContents = new Map();
  const fileLinesMap = new Map();
  const fileReadStatus = new Map();
  const exportMap = new Map();
  const depGraph = new Map();

  function addIssue(issue) {
    const fileKey = String(issue.location || '').split(':')[0];
    const lineNum = Number(String(issue.location || '').split(':')[1] || 1);
    const raw = fileContents.get(fileKey) || '';
    const rawLines = fileLinesMap.get(fileKey) || [];

    if (lineNum > 0 && hasAuditIgnore(rawLines, lineNum)) return;

    const domain = issue.domain || 'CODE_BUG';
    const dMeta = DOMAIN_META[domain] || DOMAIN_META.CODE_BUG;
    const relatedFiles = Array.isArray(issue.relatedFiles)
      ? Array.from(new Set(issue.relatedFiles.filter(Boolean)))
      : [];

    const baseIssue = {
      ruleId: issue.ruleId || 'BUG-000',
      domain,
      domainLabel: dMeta.label,
      domainBadgeClass: dMeta.badgeClass,
      severity: issue.severity || 'MEDIUM',
      category: issue.category || 'GENERAL',
      location: issue.location,
      file: fileKey,
      line: lineNum,
      relatedFiles,
      message: issue.message,
      fixHint: issue.fixHint,
      snippet: issue.snippet !== undefined ? issue.snippet : extractCodeSnippet(raw, lineNum, 2)
    };

    const plan = planSingleIssueFix(raw, fileKey, baseIssue);
    baseIssue.autoFixable = Boolean(plan.fixable);
    baseIssue.autoFixNote = plan.fixable ? plan.note : plan.reason;
    baseIssue.fixPreview = plan.fixable ? { before: plan.beforeSnippet, after: plan.afterSnippet } : null;

    issues.push(baseIssue);
  }

  // TAHAP 1: BACA FILE, VALIDASI SINTAKS V8, DAN PETA EKSPOR
  for (const f of allFiles) {
    let raw = '';
    try {
      raw = decodeFileBuffer(fs.readFileSync(f.abs));
    } catch (readErr) {
      fileReadStatus.set(f.rel, { readOk: false, lines: 0, error: readErr.message });
      addIssue({
        ruleId: 'BUG-000',
        domain: 'CODE_BUG',
        severity: 'CRITICAL',
        category: 'FILE_READ',
        location: f.rel,
        message: `Gagal membaca file: ${readErr.message}`,
        fixHint: 'Periksa permission atau kunci file.'
      });
      continue;
    }

    const linesArr = raw.length > 0 ? raw.split(/\r?\n/) : [];
    if (!raw.trim() || linesArr.length === 0) {
      fileReadStatus.set(f.rel, { readOk: false, lines: 0, error: 'File kosong / 0 baris' });
      addIssue({
        ruleId: 'BUG-000',
        domain: 'CODE_BUG',
        severity: 'CRITICAL',
        category: 'EMPTY_FILE',
        location: f.rel,
        message: `File kosong (0 baris, ${f.sizeBytes} byte).`,
        fixHint: 'Pulihkan file dari folder backups/.'
      });
      continue;
    }

    fileReadStatus.set(f.rel, { readOk: true, lines: linesArr.length, error: null });
    fileContents.set(f.rel, raw);
    fileLinesMap.set(f.rel, linesArr);
    const stripped = stripCommentsPreserveLines(raw);
    strippedContents.set(f.rel, stripped);
    exportMap.set(f.rel, parseStaticExports(stripped));
    depGraph.set(f.rel, new Set());

    try {
      validateJsSyntax(f.rel, raw);
    } catch (syntaxErr) {
      const isEsmPublic =
        f.rel.startsWith('public/') &&
        /Cannot use import statement|Unexpected token 'export'/.test(syntaxErr.message);
      if (!isEsmPublic) {
        const stackMatch = String(syntaxErr.stack || '').match(/:(\d+)/);
        const errLine = stackMatch ? Number(stackMatch[1]) : 1;
        addIssue({
          ruleId: 'BUG-001',
          domain: 'CODE_BUG',
          severity: 'CRITICAL',
          category: 'SYNTAX_ERROR',
          location: `${f.rel}:${errLine}`,
          message: `SyntaxError V8: ${syntaxErr.message}`,
          fixHint: 'Periksa kurung kurawal/tutup, tanda kutip, atau baris akhir yang terpotong.'
        });
      }
    }

    const isEntryOrStandalone =
      f.rel === 'server.js' ||
      f.rel.startsWith('public/') ||
      /\brequire\.main\s*===\s*module\b/.test(stripped);

    if (!isEntryOrStandalone && !/\b(?:module\.exports|exports\.)/.test(stripped)) {
      addIssue({
        ruleId: 'BUG-002',
        domain: 'CROSS_FILE',
        severity: 'HIGH',
        category: 'MISSING_EXPORTS',
        location: `${f.rel}:${linesArr.length}`,
        message: `Modul ${f.rel} tidak memiliki module.exports atau exports.* sehingga tidak bisa di-import file lain.`,
        fixHint: 'Tambahkan module.exports di bagian akhir file.'
      });
    }
  }

  // TAHAP 2: ANALISIS LINTAS-FILE, KEAMANAN (XSS/SQLI/WA/WEB), DAN KUALITAS KODE
  const routeRegistry = new Map();
  const renderStyles = [];
  let dotenvCount = 0;
  const dotenvLocations = [];

  const localReqRegex = /(?:const|let|var)\s+(\{[^}]+\}|[a-zA-Z0-9_$]+)?\s*=?\s*require\s*\(\s*(['"])(\.\.?\/[^'"]+)\2\s*\)/g;
  const bareReqRegex = /(?:^|[^\w.$])require\s*\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/gm;
  const routeDefRegex = /\bapp\.(get|post|put|delete)\s*\(\s*(\[[\s\S]*?\]|[`'"][^`'"]*[`'"])\s*,([\s\S]{0,420}?)(?:async\s*)?\(\s*req\s*,\s*res/g;

  for (const f of allFiles) {
    if (f.rel === 'tools/preflight_check.js') continue;
    const stripped = strippedContents.get(f.rel);
    if (!stripped) continue;
    const rawLines = fileLinesMap.get(f.rel) || [];

    // A. KETERKAITAN REQUIRE() & MODULE.EXPORTS (CROSS_FILE)
    let bm;
    bareReqRegex.lastIndex = 0;
    while ((bm = bareReqRegex.exec(stripped)) !== null) {
      const spec = bm[2];
      const line = getLineNumber(stripped, bm.index);
      const resolvedRel = resolveLocalModuleFile(f.abs, spec);
      if (!resolvedRel) {
        addIssue({
          ruleId: 'BUG-003',
          domain: 'CROSS_FILE',
          severity: 'CRITICAL',
          category: 'BROKEN_REQUIRE',
          location: `${f.rel}:${line}`,
          relatedFiles: [spec],
          message: `Target require('${spec}') tidak ditemukan di proyek.`,
          fixHint: 'Periksa ejaan nama file atau path relatif direktori.'
        });
      } else {
        depGraph.get(f.rel)?.add(resolvedRel);
      }
    }

    let lm;
    localReqRegex.lastIndex = 0;
    while ((lm = localReqRegex.exec(stripped)) !== null) {
      const binding = (lm[1] || '').trim();
      const spec = lm[3];
      const line = getLineNumber(stripped, lm.index);
      const resolvedRel = resolveLocalModuleFile(f.abs, spec);
      if (!resolvedRel) continue;
      depGraph.get(f.rel)?.add(resolvedRel);

      if (!binding.startsWith('{')) continue;
      const targetExp = exportMap.get(resolvedRel);
      if (!targetExp) continue;

      if (targetExp.type === 'function') {
        addIssue({
          ruleId: 'BUG-004',
          domain: 'CROSS_FILE',
          severity: 'CRITICAL',
          category: 'EXPORT_MISMATCH',
          location: `${f.rel}:${line}`,
          relatedFiles: [resolvedRel],
          message: `Destructuring ${binding} dari "${resolvedRel}", padahal file target mengekspor fungsi tunggal.`,
          fixHint: `Ubah menjadi const mod = require('${spec}'); tanpa kurung kurawal.`
        });
      } else if (targetExp.type === 'object' && targetExp.keys.size > 0) {
        const inner = binding.slice(1, -1);
        for (const item of inner.split(',')) {
          const origName = item.split(':')[0].trim();
          if (!origName || !/^[a-zA-Z0-9_$]+$/.test(origName)) continue;
          if (!targetExp.keys.has(origName)) {
            addIssue({
              ruleId: 'BUG-004',
              domain: 'CROSS_FILE',
              severity: 'CRITICAL',
              category: 'EXPORT_MISMATCH',
              location: `${f.rel}:${line}`,
              relatedFiles: [resolvedRel],
              message: `Properti/fungsi "${origName}" diimpor dari "${resolvedRel}", tetapi tidak ada di module.exports target.`,
              fixHint: `Tambahkan "${origName}" ke module.exports di ${resolvedRel} atau koreksi nama impornya.`
            });
          }
        }
      }
    }

    // B. KONSISTENSI RENDERPAGE LINTAS FILE
    const rpRegex = /\brenderPage\s*\(\s*req\s*,\s*res\s*,\s*\{([\s\S]{0,240}?)\}\s*\)/g;
    let rpm;
    while ((rpm = rpRegex.exec(stripped)) !== null) {
      const objBody = rpm[1];
      const line = getLineNumber(stripped, rpm.index);
      const usesModern = /\bpageTitle\b/.test(objBody) || /\bbodyHtml\b/.test(objBody);
      const usesLegacy = /\btitle\b/.test(objBody) || /\bcontent\b/.test(objBody);
      if (usesModern || usesLegacy) {
        renderStyles.push({
          file: f.rel,
          line,
          style: usesModern ? 'pageTitle/bodyHtml' : 'title/content'
        });
      }
    }

    // C. ROUTE EXPRESS: DUPLIKASI, AUTH, RBAC, CSRF, URUTAN MULTER & TRY/CATCH
    let rm;
    routeDefRegex.lastIndex = 0;
    while ((rm = routeDefRegex.exec(stripped)) !== null) {
      const method = rm[1].toUpperCase();
      const rawRouteArg = rm[2].trim();
      const middlewaresPart = rm[3] || '';
      const line = getLineNumber(stripped, rm.index);

      const routePaths = rawRouteArg.startsWith('[')
        ? rawRouteArg
            .slice(1, -1)
            .split(',')
            .map((p) => p.trim().replace(/^[`'"]|[`'"]$/g, ''))
            .filter(Boolean)
        : [rawRouteArg.replace(/^[`'"]|[`'"]$/g, '').trim()];

      for (const routePath of routePaths) {
        const key = `${method} ${routePath}`;
        if (!routeRegistry.has(key)) routeRegistry.set(key, []);
        routeRegistry.get(key).push(`${f.rel}:${line}`);
      }

      const combinedPath = routePaths.join(', ');
      const isAdminRoute = routePaths.some(
        (p) => p.includes('/admin/') && !/\/admin\/(login|logout)$/.test(p)
      );

      if (isAdminRoute && !/\badminSession\b/.test(middlewaresPart)) {
        addIssue({
          ruleId: 'SEC-001',
          domain: 'WEB_SEC',
          severity: 'CRITICAL',
          category: 'MISSING_ADMIN_AUTH',
          location: `${f.rel}:${line}`,
          message: `Route admin ${method} ${combinedPath} tidak dilindungi middleware adminSession.`,
          fixHint: 'Tambahkan adminSession setelah path route.'
        });
      }

      const isHighPrivilege = routePaths.some((p) =>
        /\/admin\/(users|worker|system-update|bug-scanner|preflight|db\/|settings|ai-providers|backup)/.test(p)
      );
      if (isHighPrivilege && /\badminSession\b/.test(middlewaresPart) && !/\bonlyAdmin\b/.test(middlewaresPart)) {
        addIssue({
          ruleId: 'SEC-002',
          domain: 'WEB_SEC',
          severity: 'HIGH',
          category: 'PRIVILEGE_ESCALATION',
          location: `${f.rel}:${line}`,
          message: `Route sensitif ${method} ${combinedPath} memakai adminSession tanpa onlyAdmin.`,
          fixHint: 'Tambahkan onlyAdmin setelah adminSession agar hanya role admin yang dapat mengakses.'
        });
      }

      const csrfIdx = middlewaresPart.indexOf('csrfProtection');
      const uploadMatch = middlewaresPart.match(/\b(handleUpload|upload\.|uploadPdf\.)/);
      if (csrfIdx !== -1 && uploadMatch && uploadMatch.index < csrfIdx) {
        addIssue({
          ruleId: 'SEC-003',
          domain: 'WEB_SEC',
          severity: 'HIGH',
          category: 'MIDDLEWARE_ORDER_CSRF',
          location: `${f.rel}:${line}`,
          message: `Middleware upload (${uploadMatch[1]}) dipasang sebelum csrfProtection pada ${method} ${combinedPath}.`,
          fixHint: 'Pastikan alur CSRF multipart konsisten (kirim ?_csrf= pada action URL dan urutkan middleware secara tepat).'
        });
      }

      if (['POST', 'PUT', 'DELETE'].includes(method) && isAdminRoute && csrfIdx === -1) {
        addIssue({
          ruleId: 'SEC-004',
          domain: 'WEB_SEC',
          severity: 'HIGH',
          category: 'MISSING_CSRF_POST',
          location: `${f.rel}:${line}`,
          message: `Route pengubah data ${method} ${combinedPath} tidak menyertakan csrfProtection.`,
          fixHint: 'Tambahkan csrfProtection setelah adminSession.'
        });
      }

      const afterHeader = stripped.slice(rm.index + rm[0].length, rm.index + rm[0].length + 340);
      if (/\basync\s*\(\s*req\s*,\s*res/.test(rm[0]) && !/\btry\s*\{/.test(afterHeader)) {
        addIssue({
          ruleId: 'BUG-008',
          domain: 'CODE_BUG',
          severity: 'MEDIUM',
          category: 'UNHANDLED_ASYNC_ROUTE',
          location: `${f.rel}:${line}`,
          message: `Handler async pada ${method} ${combinedPath} tidak langsung dibungkus try { ... } catch.`,
          fixHint: 'Bungkus isi handler async dengan try/catch agar request tidak menggantung saat error.'
        });
      }
    }

    // D. AUDIT XSS
    const innerHtmlTplRegex = /\.innerHTML\s*(?:\+?=)\s*`([\s\S]*?)`/g;
    let xh;
    while ((xh = innerHtmlTplRegex.exec(stripped)) !== null) {
      const exprMatches = [...xh[1].matchAll(/\$\{([^}]+)\}/g)];
      const unsafe = exprMatches
        .map((x) => x[1].trim())
        .filter((expr) => {
          if (/\b(?:esc|escapeHtml|escapeChunkHtml|sanitizeHtml|DOMPurify|Number|parseInt)\s*\(/.test(expr)) return false;
          if (/^[a-zA-Z0-9_$.]+(?:Html|Rows|Items|Options|Badges|Cards|Snippet|Table|List|Markup)$/.test(expr)) return false;
          return true;
        });
      if (unsafe.length > 0) {
        addIssue({
          ruleId: 'XSS-001A',
          domain: 'XSS',
          severity: 'HIGH',
          category: 'UNESCAPED_INNER_HTML_TPL',
          location: `${f.rel}:${getLineNumber(stripped, xh.index)}`,
          message: `Potensi DOM XSS pada .innerHTML: ekspresi (${unsafe.slice(0, 3).join(', ')}) tanpa esc()/escapeHtml().`,
          fixHint: 'Bungkus variabel teks dinamis dengan esc(...) atau escapeHtml(...).'
        });
      }
    }

    const innerHtmlConcatRegex = /\.innerHTML\s*(?:\+?=)\s*(['"])[^'"]*<[^'"]*\1\s*\+\s*([^;\n]+)/g;
    let xhc;
    while ((xhc = innerHtmlConcatRegex.exec(stripped)) !== null) {
      const rhs = xhc[2].trim();
      if (/^(?:esc|escapeHtml|escapeChunkHtml|sanitizeHtml|DOMPurify|Number|parseInt)\s*\(/.test(rhs)) continue;
      if (/^[a-zA-Z0-9_$.]+(?:Html|Rows|Items|Options|Badges|Cards|Snippet|Table|List|Markup)\b/.test(rhs)) continue;
      addIssue({
        ruleId: 'XSS-001B',
        domain: 'XSS',
        severity: 'HIGH',
        category: 'UNESCAPED_INNER_HTML_CONCAT',
        location: `${f.rel}:${getLineNumber(stripped, xhc.index)}`,
        message: 'Potensi DOM XSS pada .innerHTML: penggabungan string HTML (+) tanpa fungsi escape.',
        fixHint: 'Bungkus variabel dinamis dengan esc(...) atau escapeHtml(...).'
      });
    }

    const onclickUnsafeRegex = /\bon[a-z]+\s*=\s*(['"])[^'"]*\$\{(?!\s*(?:escapeHtml|esc)\s*\()([^}]+)\}[^'"]*\1/gi;
    let xo;
    while ((xo = onclickUnsafeRegex.exec(stripped)) !== null) {
      const expr = xo[2].trim();
      if (/^(?:BASE_PATH|basePath|csrfToken|idx|index|id|Number\()/.test(expr)) continue;
      addIssue({
        ruleId: 'XSS-002',
        domain: 'XSS',
        severity: 'HIGH',
        category: 'UNESCAPED_EVENT_ATTR',
        location: `${f.rel}:${getLineNumber(stripped, xo.index)}`,
        message: `Potensi XSS pada atribut event HTML: menyisipkan \${${expr}} tanpa escapeHtml().`,
        fixHint: 'Gunakan atribut data-* + addEventListener, atau bungkus nilai dengan escapeHtml(...).'
      });
    }

    const reflectedXssRegex = /\bres\.send\s*\(\s*`[^`]*\$\{[^}]*\breq\.(?:query|body|params)\b[^}]*\}[^`]*`\s*\)/g;
    let xr;
    while ((xr = reflectedXssRegex.exec(stripped)) !== null) {
      if (/\b(?:escapeHtml|esc)\s*\(/.test(xr[0])) continue;
      addIssue({
        ruleId: 'XSS-003',
        domain: 'XSS',
        severity: 'CRITICAL',
        category: 'REFLECTED_XSS',
        location: `${f.rel}:${getLineNumber(stripped, xr.index)}`,
        message: 'Reflected XSS: res.send() merender req.query/body/params langsung tanpa escapeHtml().',
        fixHint: 'Sanitasi input dengan escapeHtml() sebelum dikirim dalam respons HTML.'
      });
    }

    const hrefSrcRegex = /\b(?:href|src)\s*=\s*["']\$\{(?!\s*(?:escapeHtml|esc|encodeURIComponent)\s*\()([^}]+)\}["']/gi;
    let xhs;
    while ((xhs = hrefSrcRegex.exec(stripped)) !== null) {
      const expr = xhs[1].trim();
      if (/^(?:BASE_PATH|basePath|icon|statusIcon)/.test(expr)) continue;
      addIssue({
        ruleId: 'XSS-004',
        domain: 'XSS',
        severity: 'MEDIUM',
        category: 'DANGEROUS_HREF_SRC',
        location: `${f.rel}:${getLineNumber(stripped, xhs.index)}`,
        message: `Atribut URL (href/src) menyisipkan \${${expr}} tanpa escapeHtml() atau validasi protokol.`,
        fixHint: 'Validasi protokol (^https?:// atau /) dan bungkus dengan escapeHtml().'
      });
    }

    // E. AUDIT SQL INJECTION
    const sqlTplRegex = /`\s*(?:SELECT|INSERT|UPDATE|DELETE|ALTER|DROP|REPLACE|TRUNCATE)\b([\s\S]*?)`/gi;
    let sq;
    while ((sq = sqlTplRegex.exec(stripped)) !== null) {
      const fullSql = sq[0];
      const interps = [...fullSql.matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1].trim());
      if (interps.length === 0) continue;
      if (hasSqlAuditIgnore(rawLines, stripped, sq.index, sq.index + fullSql.length)) continue;
      const isIdentifier = /\b(?:ALTER\s+TABLE|ORDER\s+BY|GROUP\s+BY)\b/i.test(fullSql);
      addIssue({
        ruleId: isIdentifier ? 'SQLI-003' : 'SQLI-001',
        domain: 'SQLI',
        severity: isIdentifier ? 'HIGH' : 'CRITICAL',
        category: isIdentifier ? 'SQL_DYNAMIC_IDENTIFIER' : 'SQL_TEMPLATE_INJECTION',
        location: `${f.rel}:${getLineNumber(stripped, sq.index)}`,
        message: `Potensi SQL Injection: interpolasi (${interps.slice(0, 3).join(', ')}) langsung di dalam query SQL.`,
        fixHint: isIdentifier
          ? 'Validasi nama tabel/kolom/ORDER BY dengan whitelist Set/Array statis.'
          : 'Gunakan parameterized query (?) dengan array parameter terpisah.'
      });
    }

    const sqlConcatRegex = /(['"])\s*(?:SELECT|INSERT|UPDATE|DELETE|ALTER|DROP)\b[^'"]*\1\s*\+/gi;
    let sqc;
    while ((sqc = sqlConcatRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'SQLI-002',
        domain: 'SQLI',
        severity: 'CRITICAL',
        category: 'SQL_STRING_CONCAT',
        location: `${f.rel}:${getLineNumber(stripped, sqc.index)}`,
        message: 'Potensi SQL Injection: konkatenasi string SQL menggunakan operator (+).',
        fixHint: 'Ganti dengan parameterized query placeholder (?).'
      });
    }

    // F. AUDIT KEAMANAN WHATSAPP & BAILEYS
    const upsertIdx = stripped.indexOf('messages.upsert');
    if (upsertIdx !== -1) {
      const line = getLineNumber(stripped, upsertIdx);
      const handlerWindow = stripped.slice(upsertIdx, upsertIdx + 1200);
      if (!/\bfromMe\b/.test(handlerWindow)) {
        addIssue({
          ruleId: 'WA-001',
          domain: 'WA_SEC',
          severity: 'CRITICAL',
          category: 'WA_SELF_REPLY_LOOP',
          location: `${f.rel}:${line}`,
          message: 'Handler messages.upsert tidak memeriksa msg.key?.fromMe (risiko infinite auto-reply loop).',
          fixHint: 'Tambahkan if (!msg || !msg.message || msg.key?.fromMe) return;.'
        });
      }
      if (!/status@broadcast/.test(stripped)) {
        addIssue({
          ruleId: 'WA-002',
          domain: 'WA_SEC',
          severity: 'HIGH',
          category: 'WA_STATUS_BROADCAST_REPLY',
          location: `${f.rel}:${line}`,
          message: 'Handler pesan masuk belum mengabaikan remoteJid === "status@broadcast".',
          fixHint: 'Abaikan pesan status/story broadcast.'
        });
      }
    }

    const staticRegex = /\bexpress\.static\s*\(([^)]+)\)/g;
    let st;
    while ((st = staticRegex.exec(stripped)) !== null) {
      if (/\b__dirname\s*\)/.test(st[1]) || /['"](?:\/?auth|auth_info_baileys)['"]/.test(st[1])) {
        addIssue({
          ruleId: 'WA-003',
          domain: 'WA_SEC',
          severity: 'CRITICAL',
          category: 'WA_AUTH_SESSION_EXPOSURE',
          location: `${f.rel}:${getLineNumber(stripped, st.index)}`,
          message: 'express.static() mengekspos root direktori atau folder sesi auth WhatsApp.',
          fixHint: 'Arahkan express.static() hanya ke folder public/.'
        });
      }
    }

    const waCredLogRegex = /\b(?:console\.log|console\.error|log)\s*\([^)]*\b(?:noiseKey|signedIdentityKey|advSecretKey|pairingEphemeralKeyPair)\b/g;
    let wcl;
    while ((wcl = waCredLogRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'WA-004',
        domain: 'WA_SEC',
        severity: 'MEDIUM',
        category: 'WA_CREDENTIAL_LOG',
        location: `${f.rel}:${getLineNumber(stripped, wcl.index)}`,
        message: 'Kunci kriptografi sesi WA berpotensi tercetak ke log.',
        fixHint: 'Hapus pencetakan objek kredensial penuh dari log.'
      });
    }

    if (f.rel === 'modules/chatbot.js') {
      const lidMatch = stripped.match(/const\s+logIdentifier\s*=\s*sessions\[phone\]\?\.senderIdentifier\s*\|\|\s*phone/);
      if (lidMatch) {
        addIssue({
          ruleId: 'WA-005',
          domain: 'WA_SEC',
          severity: 'MEDIUM',
          category: 'LID_IDENTITY_SPLIT',
          location: `${f.rel}:${getLineNumber(stripped, lidMatch.index)}`,
          message: 'Identitas @lid vs 628xx berpotensi terpecah saat sesi kedaluwarsa.',
          fixHint: 'Prioritaskan meta.senderIdentifier || sessions[phone]?.senderIdentifier || phone.'
        });
      }
    }

    // G. WEB_SEC (PATH TRAVERSAL, COMMAND INJECTION, EVAL, SECRETS, COOKIE)
    const pathTraversalRegex = /\b(?:fs\.(?:readFile|readFileSync|writeFile|writeFileSync|unlink|unlinkSync|rm|rmSync|createReadStream)|res\.(?:sendFile|download))\s*\(([^)]+)\)/g;
    let pt;
    while ((pt = pathTraversalRegex.exec(stripped)) !== null) {
      if (!/\breq\.(?:query|body|params)\b/.test(pt[1]) || /\bpath\.basename\b/.test(pt[1])) continue;
      addIssue({
        ruleId: 'SEC-005',
        domain: 'WEB_SEC',
        severity: 'CRITICAL',
        category: 'PATH_TRAVERSAL',
        location: `${f.rel}:${getLineNumber(stripped, pt.index)}`,
        message: 'Potensi Path Traversal: operasi file memakai req.* tanpa path.basename() atau validasi direktori.',
        fixHint: 'Gunakan path.basename() dan verifikasi path.resolve() berada di dalam direktori yang diizinkan.'
      });
    }

    const cmdInjRegex = /\bexec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{[^}]+\}[^`]*`|['"][^'"]*['"]\s*\+)/g;
    let ci;
    while ((ci = cmdInjRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'SEC-006',
        domain: 'WEB_SEC',
        severity: 'CRITICAL',
        category: 'COMMAND_INJECTION',
        location: `${f.rel}:${getLineNumber(stripped, ci.index)}`,
        message: 'Potensi Command Injection (RCE) melalui exec() dengan interpolasi variabel.',
        fixHint: 'Ganti dengan execFile()/spawn() menggunakan argumen array terpisah.'
      });
    }

    const winShellMatch = stripped.match(/execFile\([\s\S]{0,260}shell\s*:\s*process\.platform\s*===\s*['"]win32['"]/);
    if (winShellMatch) {
      addIssue({
        ruleId: 'SEC-006B',
        domain: 'WEB_SEC',
        severity: 'MEDIUM',
        category: 'NODE_DEP0190_SHELL',
        location: `${f.rel}:${getLineNumber(stripped, winShellMatch.index)}`,
        message: 'execFile() dengan shell: true di Windows memicu peringatan keamanan Node.js DEP0190.',
        fixHint: 'Gunakan spawn() atau cmd.exe /c secara eksplisit tanpa shell: true.'
      });
    }

    const secretRegex = /(['"`])(AIza[0-9A-Za-z_-]{25,}|sk-[0-9A-Za-z]{24,}|ghp_[0-9A-Za-z]{25,}|xox[baprs]-[0-9A-Za-z-]{20,})\1/g;
    let sc;
    while ((sc = secretRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'SEC-007',
        domain: 'WEB_SEC',
        severity: 'HIGH',
        category: 'HARDCODED_SECRET',
        location: `${f.rel}:${getLineNumber(stripped, sc.index)}`,
        message: 'API Key / Secret Token tertulis langsung (hardcoded) di source code.',
        fixHint: 'Pindahkan kredensial ke .env atau tabel konfigurasi terenkripsi.'
      });
    }

    const sensLogRegex = /\bconsole\.(?:log|info|warn|error)\s*\([^)]*\b(?:password|apiKey|api_key|SESSION_SECRET|WA_ADMIN_KEY)\b/g;
    let sl;
    while ((sl = sensLogRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'SEC-008',
        domain: 'WEB_SEC',
        severity: 'MEDIUM',
        category: 'SENSITIVE_LOG',
        location: `${f.rel}:${getLineNumber(stripped, sl.index)}`,
        message: 'Variabel sensitif berpotensi tercetak di log konsol.',
        fixHint: 'Masking nilai sensitif sebelum dicatat ke log.'
      });
    }

    const insecureCookie = stripped.match(/\bhttpOnly\s*:\s*false\b/);
    if (insecureCookie) {
      addIssue({
        ruleId: 'SEC-009',
        domain: 'WEB_SEC',
        severity: 'MEDIUM',
        category: 'INSECURE_COOKIE',
        location: `${f.rel}:${getLineNumber(stripped, insecureCookie.index)}`,
        message: 'Cookie disetel httpOnly: false sehingga rawan dicuri lewat XSS.',
        fixHint: 'Ubah menjadi httpOnly: true.'
      });
    }

    // H. CODE QUALITY & RELIABILITY
    const definesRedirectFlash =
      /\bfunction\s+redirectFlash\b|\b(?:const|let|var)\s+redirectFlash\s*=/.test(stripped);
    if (!definesRedirectFlash) {
      const rfRegex = /\bredirectFlash\s*\(/g;
      let rfm;
      while ((rfm = rfRegex.exec(stripped)) !== null) {
        addIssue({
          ruleId: 'BUG-006',
          domain: 'CODE_BUG',
          severity: 'CRITICAL',
          category: 'UNDEFINED_HELPER',
          location: `${f.rel}:${getLineNumber(stripped, rfm.index)}`,
          message: 'Memanggil redirectFlash() yang tidak didefinisikan di file ini.',
          fixHint: 'Definisikan redirectFlash() atau ganti dengan redirectWithFlash().'
        });
      }
    }

    const createConnRegex = /\bcreateConnection\s*\(/g;
    let ccm;
    while ((ccm = createConnRegex.exec(stripped)) !== null) {
      const lookahead = stripped.slice(ccm.index, ccm.index + 600);
      if (!/\.on\s*\(\s*['"]error['"]/.test(lookahead)) {
        addIssue({
          ruleId: 'BUG-007',
          domain: 'CODE_BUG',
          severity: 'HIGH',
          category: 'UNHANDLED_DB_ERROR',
          location: `${f.rel}:${getLineNumber(stripped, ccm.index)}`,
          message: 'createConnection() dibuat tanpa listener .on("error", ...).',
          fixHint: 'Pasang conn.on("error", ...) setelah koneksi dibuat.'
        });
      }
    }

    const flashRegex = /\.flash\s*=\s*\{\s*type\s*:/g;
    let flm;
    while ((flm = flashRegex.exec(stripped)) !== null) {
      addIssue({
        ruleId: 'BUG-009',
        domain: 'CODE_BUG',
        severity: 'LOW',
        category: 'FLASH_FORMAT',
        location: `${f.rel}:${getLineNumber(stripped, flm.index)}`,
        message: 'Format session.flash memakai { type, text } tanpa properti msg.',
        fixHint: 'Standarkan menjadi { msg, type }.'
      });
    }

    const dotenvMatch = stripped.match(/require\s*\(\s*['"]dotenv['"]\s*\)\.config/);
    if (dotenvMatch) {
      dotenvCount++;
      dotenvLocations.push(`${f.rel}:${getLineNumber(stripped, dotenvMatch.index)}`);
    }

    // Pemindaian per-baris untuk eval, WA sendMessage paralel, dan silent catch
    rawLines.forEach((lineText, idx) => {
      const ln = idx + 1;
      const trimmed = lineText.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) return;

      if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(lineText)) {
        addIssue({
          ruleId: 'SEC-011',
          domain: 'WEB_SEC',
          severity: 'CRITICAL',
          category: 'CODE_INJECTION',
          location: `${f.rel}:${ln}`,
          message: 'Penggunaan eval() / new Function() berisiko Remote Code Execution.',
          fixHint: 'Hapus eval()/new Function() dan ganti dengan parser atau logika eksplisit.'
        });
      }

      if (/\.(forEach|map)\s*\([^)]*sendMessage\s*\(/.test(lineText)) {
        addIssue({
          ruleId: 'WA-006',
          domain: 'WA_SEC',
          severity: 'HIGH',
          category: 'WA_BAN_RISK',
          location: `${f.rel}:${ln}`,
          message: 'Pemanggilan sendMessage() di dalam .forEach()/.map() tanpa jeda berisiko memicu banned WA.',
          fixHint: 'Gunakan loop sequential dengan jeda acak atau antrean worker.'
        });
      }

      if (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(lineText)) {
        addIssue({
          ruleId: 'BUG-014',
          domain: 'CODE_BUG',
          severity: 'LOW',
          category: 'SILENT_CATCH',
          location: `${f.rel}:${ln}`,
          message: 'Blok catch {} kosong menelan error diam-diam.',
          fixHint: 'Catat error ke console.warn() atau beri komentar alasan jika sengaja diabaikan.'
        });
      }
    });
  }

  // TAHAP 3: DETEKSI AGREGAT LINTAS-FILE (CIRCULAR DEP, DUPLICATE ROUTE, DOTENV, RENDERPAGE)
  const cycles = findCircularDependencies(depGraph);
  for (const cycle of cycles) {
    addIssue({
      ruleId: 'BUG-011',
      domain: 'CROSS_FILE',
      severity: 'HIGH',
      category: 'CIRCULAR_DEPENDENCY',
      location: `${cycle[0]}:1`,
      relatedFiles: cycle.slice(0, -1),
      message: `Ketergantungan melingkar (Circular Dependency): ${cycle.join(' -> ')}.`,
      fixHint: 'Pindahkan helper bersama ke modul terpisah atau gunakan lazy require() di dalam fungsi.'
    });
  }

  for (const [routeKey, locs] of routeRegistry.entries()) {
    if (locs.length > 1) {
      const filesInvolved = locs.map((l) => l.split(':')[0]);
      addIssue({
        ruleId: 'BUG-005',
        domain: 'CROSS_FILE',
        severity: 'CRITICAL',
        category: 'DUPLICATE_ROUTE',
        location: locs[0],
        relatedFiles: filesInvolved,
        message: `Route ganda "${routeKey}" didefinisikan ${locs.length} kali di: ${locs.join(', ')}.`,
        fixHint: 'Hapus definisi route duplikat agar handler pertama tidak menutupi handler berikutnya.'
      });
    }
  }

  if (dotenvCount > 1) {
    addIssue({
      ruleId: 'BUG-010',
      domain: 'CROSS_FILE',
      severity: 'LOW',
      category: 'DUPLICATE_DOTENV',
      location: dotenvLocations[0],
      relatedFiles: dotenvLocations.map((l) => l.split(':')[0]),
      message: `dotenv.config() dipanggil di ${dotenvCount} file: ${dotenvLocations.join(', ')}.`,
      fixHint: 'Cukup panggil require("dotenv").config() satu kali di baris atas server.js.'
    });
  }

  const uniqueStyles = new Set(renderStyles.map((r) => r.style));
  if (uniqueStyles.size > 1) {
    const legacyCall = renderStyles.find((r) => r.style === 'title/content');
    if (legacyCall) {
      addIssue({
        ruleId: 'BUG-012',
        domain: 'CROSS_FILE',
        severity: 'LOW',
        category: 'RENDER_PAGE_CONTRACT',
        location: `${legacyCall.file}:${legacyCall.line}`,
        relatedFiles: ['server.js', 'inc/admin_layout.js'],
        message: `Inkonsistensi parameter renderPage(): file ini memakai { title, content }, sedangkan route lain memakai { pageTitle, bodyHtml }.`,
        fixHint: 'Samakan ke { pageTitle, bodyHtml } agar selaras dengan kontrak layout admin.'
      });
    }
  }

  for (const rf of ['package.json', '.env']) {
    if (!fs.existsSync(path.join(ROOT_DIR, rf))) {
      if (rf === '.env' && fs.existsSync(path.join(ROOT_DIR, '.env.example'))) {
        continue;
      }
      addIssue({
        ruleId: 'SEC-010',
        domain: 'WEB_SEC',
        severity: rf === 'package.json' ? 'CRITICAL' : 'HIGH',
        category: 'MISSING_CONFIG',
        location: rf,
        message: `File konfigurasi "${rf}" tidak ditemukan di root proyek.`,
        fixHint: rf === '.env' ? 'Buat file .env dengan SESSION_SECRET dan kredensial DB yang kuat.' : 'Pastikan package.json tersedia di root.',
        snippet: ''
      });
    }
  }

  issues.sort((a, b) => {
    const diff = (SEVERITY_ORDER[a.severity] || 9) - (SEVERITY_ORDER[b.severity] || 9);
    if (diff !== 0) return diff;
    return a.location.localeCompare(b.location);
  });

  let totalLinesScanned = 0;
  let readableFilesCount = 0;
  const issuesByFile = new Map();
  for (const iss of issues) {
    if (!issuesByFile.has(iss.file)) issuesByFile.set(iss.file, []);
    issuesByFile.get(iss.file).push(iss);
  }

  const scannedFiles = allFiles.map((f) => {
    const rStat = fileReadStatus.get(f.rel) || { readOk: false, lines: 0, error: 'Tidak diproses' };
    const lineCount = Number(rStat.lines || 0);
    const readOk = Boolean(rStat.readOk && lineCount > 0);
    if (readOk) {
      readableFilesCount++;
      totalLinesScanned += lineCount;
    }
    const fIssues = issuesByFile.get(f.rel) || [];
    return {
      file: f.rel,
      readOk,
      readError: rStat.error || null,
      lines: lineCount,
      sizeBytes: f.sizeBytes,
      mtime: f.mtime,
      status: fIssues.length > 0 ? fIssues[0].severity : (readOk ? 'OK' : 'UNREADABLE'),
      issueCount: fIssues.length
    };
  });

  let dependencyEdgesCount = 0;
  for (const edges of depGraph.values()) dependencyEdgesCount += edges.size;

  const criticalCount = issues.filter((i) => i.severity === 'CRITICAL').length;
  const highCount = issues.filter((i) => i.severity === 'HIGH').length;
  const mediumCount = issues.filter((i) => i.severity === 'MEDIUM').length;
  const lowCount = issues.filter((i) => i.severity === 'LOW').length;

  const byDomain = {
    XSS: issues.filter((i) => i.domain === 'XSS').length,
    SQLI: issues.filter((i) => i.domain === 'SQLI').length,
    CROSS_FILE: issues.filter((i) => i.domain === 'CROSS_FILE').length,
    WA_SEC: issues.filter((i) => i.domain === 'WA_SEC').length,
    WEB_SEC: issues.filter((i) => i.domain === 'WEB_SEC').length,
    CODE_BUG: issues.filter((i) => i.domain === 'CODE_BUG').length
  };

  return {
    ok: criticalCount === 0 && highCount === 0 && readableFilesCount === allFiles.length,
    engineVersion: ENGINE_VERSION,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    scannedFilesCount: allFiles.length,
    readableFilesCount,
    totalLinesScanned,
    dependencyEdgesCount,
    scannedFiles,
    summary: {
      totalIssues: issues.length,
      autoFixableCount: issues.filter((i) => i.autoFixable).length,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      cleanFilesCount: scannedFiles.filter((f) => f.status === 'OK').length,
      unreadableFilesCount: scannedFiles.filter((f) => !f.readOk).length,
      byDomain
    },
    issues
  };
}

// ============================================================================
// EKSEKUSI AUTO-FIX (TANPA AI) + AUTO-BACKUP WAJIB
// ============================================================================
function applySingleIssueFix(target = {}) {
  const { relFile, absFile } = assertSafeTargetProjectJsFile(target.file);
  const lineNum = Number(target.line || 0);
  const ruleId = String(target.ruleId || '').trim();
  if (!lineNum || !ruleId) throw new Error('Parameter file, line, dan ruleId wajib diisi.');

  const freshReport = runPreflightAudit();
  const matched = freshReport.issues.find(
    (iss) => iss.file === relFile && Number(iss.line) === lineNum && iss.ruleId === ruleId
  );
  if (!matched) throw new Error(`Temuan ${ruleId} pada ${relFile}:${lineNum} sudah berubah atau selesai.`);
  if (!matched.autoFixable) throw new Error(matched.autoFixNote || `Temuan ${ruleId} memerlukan AI atau perbaikan manual.`);

  const rawCode = fs.readFileSync(absFile, 'utf8');
  const plan = planSingleIssueFix(rawCode, relFile, matched);
  if (!plan.fixable || !plan.updatedCode || plan.updatedCode === rawCode) {
    throw new Error(plan.reason || 'Tidak ada perubahan kode yang dihasilkan.');
  }

  validateJsSyntax(relFile, plan.updatedCode);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupAbs = path.join(ROOT_DIR, 'backups', `autofix_${stamp}`, relFile);
  fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
  fs.copyFileSync(absFile, backupAbs);
  fs.writeFileSync(absFile, plan.updatedCode, 'utf8');

  const verify = fs.readFileSync(absFile, 'utf8');
  if (verify !== plan.updatedCode) {
    throw new Error('Verifikasi penulisan file gagal.');
  }

  return {
    ok: true,
    mode: 'RULE_NO_AI',
    file: relFile,
    line: lineNum,
    ruleId,
    note: plan.note,
    beforeSnippet: plan.beforeSnippet,
    afterSnippet: plan.afterSnippet,
    backupRelativePath: path.relative(ROOT_DIR, backupAbs).replace(/\\/g, '/'),
    requiresRestart: relFile === 'server.js'
  };
}

// ============================================================================
// PLAYBOOK PROMPT AI SPESIFIK PER KASUS + KONTEKS LINTAS FILE
// ============================================================================
function buildCaseSpecificAiPlaybook(issue, rawCode) {
  const ruleId = String(issue.ruleId || '').toUpperCase();
  const domain = String(issue.domain || '').toUpperCase();

  if (domain === 'XSS' || ruleId.startsWith('XSS-')) {
    const hasEscapeHtml = /\bescapeHtml\b/.test(rawCode);
    const hasEscClient = /\besc\s*\(/.test(rawCode);
    return [
      'PLAYBOOK ANTI-XSS:',
      '- Sanitasi semua data dinamis (req.query/body/params, data DB/API) sebelum disisipkan ke HTML atau DOM.',
      hasEscapeHtml ? '- Gunakan helper `escapeHtml(...)` yang sudah tersedia di file ini.' : '- Definisikan atau lakukan escape `& < > " \'` sebelum output HTML.',
      hasEscClient ? '- Untuk client-side DOM gunakan `esc(...)` atau ubah `.innerHTML` menjadi `.textContent` untuk teks biasa.' : '- Untuk client-side DOM gunakan `.textContent` atau escape HTML penuh.',
      '- Untuk atribut event (`onclick`), ganti menjadi atribut `data-*` + `addEventListener` agar bebas injeksi kutip.'
    ].join('\n');
  }

  if (domain === 'SQLI' || ruleId.startsWith('SQLI-')) {
    return [
      'PLAYBOOK ANTI-SQL INJECTION:',
      '- Hapus interpolasi `${...}` dan konkatenasi `+` di dalam query SQL.',
      '- Gunakan parameterized query `?` dengan array parameter argumen kedua.',
      '- Untuk klausa `LIKE`, pindahkan wildcard `%` ke array parameter.',
      '- Untuk nama tabel/kolom/ORDER BY dinamis, validasi dengan `Set` whitelist statis sebelum dipakai.'
    ].join('\n');
  }

  if (domain === 'CROSS_FILE' || ['BUG-003', 'BUG-004', 'BUG-005', 'BUG-010', 'BUG-011', 'BUG-012'].includes(ruleId)) {
    return [
      'PLAYBOOK KETERKAITAN ANTAR FILE JS:',
      '- Pastikan nama fungsi/properti yang di-import cocok 100% dengan `module.exports` di file target (periksa konteks lintas-file yang dilampirkan).',
      '- Jika terjadi circular dependency, pindahkan fungsi bersama ke modul utilitas atau gunakan lazy `require()` di dalam fungsi.',
      '- Jika route ganda atau `dotenv.config()` duplikat, hapus definisi yang redundan tanpa mengubah perilaku utama.'
    ].join('\n');
  }

  if (domain === 'WEB_SEC' || ruleId.startsWith('SEC-')) {
    return [
      'PLAYBOOK KEAMANAN WEB, AUTH & RCE:',
      '- `SEC-001/002/004`: pasang `adminSession`, `onlyAdmin`, dan `csrfProtection` sesuai kebutuhan route.',
      '- `SEC-005` (Path Traversal): gunakan `path.basename()` dan verifikasi `path.resolve()` diawali direktori yang diizinkan.',
      '- `SEC-006/011` (RCE): ganti `exec()` dengan `execFile(cmd, [args])` dan hapus `eval()`/`new Function()`.',
      '- `SEC-007/008/009`: pindahkan secret ke `process.env`, masking log sensitif, dan set `httpOnly: true`.'
    ].join('\n');
  }

  if (domain === 'WA_SEC' || ruleId.startsWith('WA-')) {
    return [
      'PLAYBOOK KEAMANAN WHATSAPP & ANTI-BAN:',
      '- Pastikan `messages.upsert` mengabaikan `msg.key?.fromMe` dan `status@broadcast`.',
      '- Ganti pengiriman massal paralel (`.forEach`/`.map`) dengan loop berurutan + jeda acak 1500–3000 ms.',
      '- Jangan ekspos folder root/auth lewat `express.static()` dan jangan mencetak kredensial sesi ke log.'
    ].join('\n');
  }

  return [
    'PLAYBOOK PERBAIKAN BUG KODE:',
    '- Perbaiki akar masalah sintaks, error handling `try/catch`, listener `error` DB, atau blok `catch` kosong.',
    '- Pastikan hasil akhir valid secara sintaks JavaScript Node.js dan tidak mengubah perilaku bisnis yang benar.'
  ].join('\n');
}

function buildCrossFileContextSnippet(relatedFiles) {
  if (!Array.isArray(relatedFiles) || !relatedFiles.length) return '';
  const chunks = [];
  for (const rel of relatedFiles.slice(0, 3)) {
    const clean = String(rel || '').replace(/\\/g, '/');
    if (!clean.endsWith('.js')) continue;
    const abs = path.resolve(ROOT_DIR, clean);
    if (!abs.startsWith(ROOT_DIR + path.sep) || !fs.existsSync(abs)) continue;
    try {
      const content = decodeFileBuffer(fs.readFileSync(abs));
      const lines = content.split(/\r?\n/);
      const head = lines.slice(0, 20).join('\n');
      const tail = lines.length > 25 ? lines.slice(-25).join('\n') : '';
      chunks.push(`### File Terkait: ${clean} (${lines.length} baris)\n[Header]\n${head}${tail ? `\n[Bagian Akhir / module.exports]\n${tail}` : ''}`);
    } catch (_) {}
  }
  return chunks.join('\n\n');
}

function extractJsonPayload(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) {
    throw new Error('Respons AI tidak mengandung objek JSON valid.');
  }
  return JSON.parse(cleaned.slice(first, last + 1));
}

function sanitizeAiReplacementLines(rawCodeBlock) {
  return String(rawCodeBlock ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/^```(?:javascript|js)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .split('\n')
    .map((line) => line.replace(/^(?:>>|\s{2})\s*\d+\s*\|\s?/, ''));
}

async function generateAiFixRecommendation(options = {}) {
  const { db, getGeminiRag, file, line, ruleId, providerId, message, fixHint, domain, severity, relatedFiles } = options;
  const geminiRag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
  if (!geminiRag || typeof geminiRag.askGeneralAi !== 'function') {
    throw new Error('Koneksi AI sistem (modules/gemini_rag.js -> askGeneralAi) belum tersedia.');
  }

  const { relFile, absFile } = assertSafeTargetProjectJsFile(file);
  const lineNum = Number(line || 1);
  const cleanRuleId = String(ruleId || '').trim();
  if (!cleanRuleId) throw new Error('Parameter ruleId wajib diisi.');

  const rawCode = decodeFileBuffer(fs.readFileSync(absFile));
  const eol = rawCode.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawCode.split(/\r?\n/);

  const headerEnd = Math.min(lines.length, 35);
  const headerContext = lines.slice(0, headerEnd).map((l, idx) => `${String(idx + 1).padStart(4, ' ')} | ${l}`).join('\n');

  const winStart = Math.max(1, lineNum - 25);
  const winEnd = Math.min(lines.length, lineNum + 25);
  const windowContext = [];
  for (let ln = winStart; ln <= winEnd; ln++) {
    const marker = ln === lineNum ? '>>' : '  ';
    windowContext.push(`${marker} ${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
  }

  const issueCtx = {
    ruleId: cleanRuleId,
    domain: domain || 'CODE_BUG',
    severity: severity || 'MEDIUM',
    message: message || '',
    fixHint: fixHint || ''
  };
  const crossFileCtx = buildCrossFileContextSnippet(relatedFiles);
  const playbook = buildCaseSpecificAiPlaybook(issueCtx, rawCode);

  const systemPrompt = [
    'Anda adalah Principal Node.js & Application Security Engineer.',
    'Tugas Anda membuat patch perbaikan kode yang NYATA dan SIAP DITERAPKAN untuk 1 temuan bug/keamanan.',
    '',
    playbook,
    '',
    'ATURAN WAJIB OUTPUT:',
    '1. `replacementCode` HARUS BERBEDA dari kode asli dan benar-benar memperbaiki baris target (`>>`).',
    '2. `replacementCode` HANYA berisi kode JavaScript murni (TANPA nomor baris, TANPA `>>`, TANPA markdown ```).',
    '3. Pertahankan indentasi asli, nama variabel, dan logika bisnis.',
    '4. Kembalikan HANYA 1 objek JSON valid dengan format:',
    '{"analysis":"Penjelasan singkat akar masalah & solusi dalam Bahasa Indonesia","startLine":123,"endLine":125,"replacementCode":"kode pengganti lengkap","confidence":"HIGH"}'
  ].join('\n');

  const userParts = [
    `File Target: ${relFile} (Total ${lines.length} baris)`,
    `Rule ID: ${cleanRuleId} [${issueCtx.severity}] (${issueCtx.domain})`,
    `Baris Target Utama: ${lineNum}`,
    `Deskripsi Masalah: ${issueCtx.message}`,
    `Panduan Dasar: ${issueCtx.fixHint}`,
    '',
    `--- HEADER & IMPORT FILE (Baris 1-${headerEnd}) ---`,
    headerContext,
    '',
    `--- KONTEKS KODE SEKITAR TEMUAN (Baris ${winStart}-${winEnd}, target ditandai >>) ---`,
    windowContext.join('\n')
  ];
  if (crossFileCtx) {
    userParts.push('', '--- KONTEKS FILE TERKAIT (ANALISIS LINTAS-FILE) ---', crossFileCtx);
  }

  const aiRes = await geminiRag.askGeneralAi(db, systemPrompt, userParts.join('\n'), {
    providerId: providerId || undefined,
    maxTokens: 2600,
    timeoutMs: 55000
  });

  const parsed = extractJsonPayload(aiRes.answer);
  let startLine = Number(parsed.startLine || lineNum);
  let endLine = Number(parsed.endLine || startLine);
  if (!Number.isInteger(startLine) || startLine < winStart) startLine = lineNum;
  if (!Number.isInteger(endLine) || endLine > winEnd || endLine < startLine) endLine = Math.max(startLine, lineNum);
  if (startLine > lineNum || endLine < lineNum) {
    startLine = Math.min(startLine, lineNum);
    endLine = Math.max(endLine, lineNum);
  }

  const originalSlice = lines.slice(startLine - 1, endLine);
  const replacementLines = sanitizeAiReplacementLines(parsed.replacementCode);
  if (replacementLines.join('\n').trim() === originalSlice.join('\n').trim()) {
    throw new Error('AI mengembalikan kode yang sama persis dengan kode asli. Silakan klik Minta Ulang AI.');
  }

  const candidateFull = [...lines.slice(0, startLine - 1), ...replacementLines, ...lines.slice(endLine)].join(eol);
  let syntaxValid = true;
  let syntaxWarning = '';
  try {
    validateJsSyntax(relFile, candidateFull);
  } catch (synErr) {
    syntaxValid = false;
    syntaxWarning = `Peringatan sintaks V8: ${synErr.message}. Perbaiki sedikit di kotak editor sebelum menerapkan.`;
  }

  return {
    ok: true,
    file: relFile,
    line: lineNum,
    ruleId: cleanRuleId,
    aiProvider: `${aiRes.provider} (${aiRes.model})`,
    analysis: String(parsed.analysis || 'Rekomendasi patch keamanan & kualitas kode dari AI sistem.'),
    confidence: String(parsed.confidence || 'HIGH').toUpperCase(),
    startLine,
    endLine,
    beforeSnippet: originalSlice.join('\n'),
    afterSnippet: replacementLines.join('\n'),
    syntaxValid,
    syntaxWarning
  };
}

function applyAiRecommendedFix(target = {}) {
  const { relFile, absFile } = assertSafeTargetProjectJsFile(target.file);
  const startLine = Number(target.startLine || 0);
  const endLine = Number(target.endLine || 0);
  const expectedBefore = String(target.expectedBefore ?? '').replace(/\r\n/g, '\n');
  const replacementLines = sanitizeAiReplacementLines(target.replacementCode);
  const cleanReplacement = replacementLines.join('\n');

  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new Error('Rentang baris startLine / endLine tidak valid.');
  }

  const rawCode = decodeFileBuffer(fs.readFileSync(absFile));
  const eol = rawCode.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawCode.split(/\r?\n/);
  if (endLine > lines.length) {
    throw new Error(`Baris akhir (${endLine}) melebihi panjang file (${lines.length} baris).`);
  }

  const currentSlice = lines.slice(startLine - 1, endLine).join('\n');
  if (expectedBefore && currentSlice.trim() !== expectedBefore.trim()) {
    throw new Error('Isi baris di file sudah berubah sejak rekomendasi AI dibuat. Minta ulang rekomendasi AI.');
  }
  if (currentSlice === cleanReplacement) {
    throw new Error('Kode pengganti identik dengan kode asli di file.');
  }

  const updatedCode = [...lines.slice(0, startLine - 1), ...replacementLines, ...lines.slice(endLine)].join(eol);
  if (updatedCode === rawCode) {
    throw new Error('Tidak ada perubahan byte pada file target.');
  }

  validateJsSyntax(relFile, updatedCode);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupAbs = path.join(ROOT_DIR, 'backups', `autofix_ai_${stamp}`, relFile);
  fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
  fs.copyFileSync(absFile, backupAbs);
  fs.writeFileSync(absFile, updatedCode, 'utf8');

  const written = decodeFileBuffer(fs.readFileSync(absFile));
  if (written !== updatedCode) {
    throw new Error('Verifikasi penulisan disk gagal: isi file tidak sesuai patch.');
  }

  return {
    ok: true,
    mode: 'AI_SYSTEM_PATCH',
    file: relFile,
    startLine,
    endLine,
    backupRelativePath: path.relative(ROOT_DIR, backupAbs).replace(/\\/g, '/'),
    requiresRestart: relFile === 'server.js'
  };
}

if (require.main === module) {
  const report = runPreflightAudit();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }
  console.log(`\n=== JS BUG & SECURITY AUDIT v${report.engineVersion} (${report.readableFilesCount}/${report.scannedFilesCount} file, ${report.totalLinesScanned} baris, ${report.dependencyEdgesCount} relasi require, ${report.durationMs}ms) ===`);
  console.log(`Ringkasan: CRITICAL=${report.summary.criticalCount} | HIGH=${report.summary.highCount} | MEDIUM=${report.summary.mediumCount} | LOW=${report.summary.lowCount}`);
  console.log(`Domain   : XSS=${report.summary.byDomain.XSS} | SQLi=${report.summary.byDomain.SQLI} | CrossFile=${report.summary.byDomain.CROSS_FILE} | WA=${report.summary.byDomain.WA_SEC} | WebSec=${report.summary.byDomain.WEB_SEC} | Bug=${report.summary.byDomain.CODE_BUG}\n`);
  report.issues.forEach((item, idx) => {
    console.log(`${idx + 1}. [${item.severity}] [${item.ruleId}] ${item.location} — ${item.message}`);
  });
  process.exit(report.ok ? 0 : 1);
}

module.exports = {
  runPreflightAudit,
  applySingleIssueFix,
  generateAiFixRecommendation,
  applyAiRecommendedFix,
  collectProjectJsFiles,
  ENGINE_VERSION
};