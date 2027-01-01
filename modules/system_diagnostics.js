'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const vm = require('vm');
const { execFile } = require('child_process');

const ROOT_DIR = path.join(__dirname, '..');
const SCANNABLE_DIRS = ['', 'modules', 'modules/submenus', 'routes', 'inc'];

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.vscode',
  '.idea',
  'backups',
  'auth',
  'auth_info_baileys',
  'uploads',
  'logs',
  'peraturan_pdf',
  'tmp',
  'temp',
  'coverage'
]);

function fetchNpmLatestVersion(pkgName, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const cleanPkg = String(pkgName || '').trim();
    const encoded = cleanPkg.startsWith('@')
      ? '@' + cleanPkg.slice(1).split('/').map(encodeURIComponent).join('/')
      : encodeURIComponent(cleanPkg);

    const req = https.get(
      `https://registry.npmjs.org/${encoded}/latest`,
      { timeout: timeoutMs, headers: { Accept: 'application/json', 'User-Agent': 'wa-admin-audit/1.0' } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            resolve(parsed.version ? String(parsed.version).trim() : null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function getInstalledPackageVersion(pkgName) {
  try {
    const directPath = path.join(ROOT_DIR, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (fs.existsSync(directPath)) {
      const parsed = JSON.parse(fs.readFileSync(directPath, 'utf8'));
      if (parsed && parsed.version) return String(parsed.version).trim();
    }
  } catch (err) {
    console.warn(`[Diagnostics] Gagal membaca package.json untuk ${pkgName}:`, err.message);
  }
  try {
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`, { paths: [ROOT_DIR] });
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    return parsed.version ? String(parsed.version).trim() : 'terpasang';
  } catch {
    return null;
  }
}

function checkDirectoryHealth(label, dirPath) {
  try {
    if (!fs.existsSync(dirPath)) {
      return { label, path: dirPath, ok: false, detail: 'Folder tidak ditemukan' };
    }
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    const filesCount = fs.readdirSync(dirPath).length;
    return { label, path: dirPath, ok: true, detail: `Read/Write OK (${filesCount} item)` };
  } catch (err) {
    return { label, path: dirPath, ok: false, detail: `Akses ditolak: ${err.message}` };
  }
}

function runNpmSecurityAudit(timeoutMs = 30000) {
  return new Promise((resolve) => {
    const emptyCounts = { total: 0, info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    const checkedAt = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const npmCliCandidates = [
      path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(process.resourcesPath || '', 'runtime', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(process.resourcesPath || '', 'app', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      '/usr/lib/node_modules/npm/bin/npm-cli.js',
      '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
    ];
    const npmCliPath = npmCliCandidates.find((p) => fs.existsSync(p));
    const isWin = process.platform === 'win32';
    const cmd = npmCliPath
      ? process.execPath
      : isWin
      ? process.env.ComSpec || 'cmd.exe'
      : 'npm';
    const args = npmCliPath
      ? [npmCliPath, 'audit', '--json']
      : isWin
      ? ['/d', '/s', '/c', 'npm.cmd', 'audit', '--json']
      : ['audit', '--json'];

    try {
      execFile(
        cmd,
        args,
        {
          cwd: ROOT_DIR,
          timeout: timeoutMs,
          maxBuffer: 5 * 1024 * 1024,
          windowsHide: true
        },
        (err, stdout, stderr) => {
          // npm audit keluar dengan exit code 1 bila ada kerentanan, jadi tetap parse stdout JSON
          const rawStdout = String(stdout || '').trim();
          try {
            if (!rawStdout) {
              throw new Error(
                err?.killed
                  ? 'Waktu eksekusi npm audit habis (timeout).'
                  : String(stderr || err?.message || 'Output npm audit kosong.').trim()
              );
            }

            const parsed = JSON.parse(rawStdout);
            if (parsed && parsed.error) {
              const npmErrMsg =
                parsed.error.summary || parsed.error.code || 'Gagal menjalankan npm audit.';
              return resolve({
                ok: false,
                checkedAt,
                error: String(npmErrMsg).trim(),
                counts: { ...emptyCounts },
                vulnerabilities: []
              });
            }

            if (!parsed || typeof parsed !== 'object' || (!parsed.metadata && !parsed.vulnerabilities)) {
              throw new Error('Format JSON output npm audit tidak dikenali.');
            }

            const v = parsed?.metadata?.vulnerabilities || {};
            const info = Number(v.info || 0);
            const low = Number(v.low || 0);
            const moderate = Number(v.moderate || 0);
            const high = Number(v.high || 0);
            const critical = Number(v.critical || 0);
            const total = Number(v.total ?? info + low + moderate + high + critical);

            const severityRank = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };
            const vulnerabilities = Object.values(parsed?.vulnerabilities || {}).map((item) => {
              const isBreakingFix = Boolean(
                typeof item.fixAvailable === 'object' &&
                  item.fixAvailable &&
                  item.fixAvailable.isSemVerMajor
              );
              const fixInfo =
                typeof item.fixAvailable === 'object' && item.fixAvailable
                  ? `${item.fixAvailable.name}@${item.fixAvailable.version}${
                      isBreakingFix ? ' (breaking change)' : ''
                    }`
                  : item.fixAvailable
                  ? 'Tersedia (cek manual)'
                  : 'Belum tersedia';

              const advisories = Array.isArray(item.via)
                ? item.via
                    .filter((entry) => entry && typeof entry === 'object' && (entry.title || entry.url))
                    .map((entry) => ({
                      title: String(entry.title || ''),
                      url: String(entry.url || '')
                    }))
                : [];

              return {
                name: String(item.name || ''),
                severity: String(item.severity || 'unknown'),
                range: String(item.range || '-'),
                isDirect: Boolean(item.isDirect),
                fixInfo,
                isBreakingFix,
                advisories
              };
            });

            vulnerabilities.sort((a, b) => {
              const ra = severityRank[a.severity] ?? 5;
              const rb = severityRank[b.severity] ?? 5;
              if (ra !== rb) return ra - rb;
              return a.name.localeCompare(b.name);
            });

            return resolve({
              ok: true,
              checkedAt,
              counts: { total, info, low, moderate, high, critical },
              vulnerabilities
            });
          } catch (parseErr) {
            return resolve({
              ok: false,
              checkedAt,
              error: String(
                err?.killed
                  ? 'Waktu eksekusi npm audit habis (timeout).'
                  : stderr || parseErr?.message || err?.message || 'Gagal membaca output npm audit --json'
              ).trim(),
              counts: { ...emptyCounts },
              vulnerabilities: []
            });
          }
        }
      );
    } catch (syncErr) {
      return resolve({
        ok: false,
        checkedAt,
        error: String(syncErr?.message || 'Gagal menjalankan proses npm audit.').trim(),
        counts: { ...emptyCounts },
        vulnerabilities: []
      });
    }
  });
}

async function runFullSystemDiagnostics(options = {}) {
  const {
    db,
    waState = {},
    getWaState,
    getChatbot,
    getGeminiRag,
    checkRegistry = false,
    checkNpm = false,
    dirs = {}
  } = options;

  const shouldCheckNpm = Boolean(checkRegistry || checkNpm);
  const resolvedWaState =
    typeof getWaState === 'function' ? { ...waState, ...getWaState() } : waState;

  // 1. Audit seluruh paket di package.json
  let rootPkg = { name: 'wa-api-app', version: '1.0.0', dependencies: {}, overrides: {} };
  try {
    rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  } catch (err) {
    console.warn('[Diagnostics] Gagal membaca package.json:', err.message);
  }
  const deps = rootPkg.dependencies || {};
  const rawOverrides =
    rootPkg.overrides && typeof rootPkg.overrides === 'object' && !Array.isArray(rootPkg.overrides)
      ? rootPkg.overrides
      : {};
  const pkgNames = Object.keys(deps);

  const packages = await Promise.all(
    pkgNames.map(async (name) => {
      const declaredRange = String(deps[name] || '');
      const installedVersion = getInstalledPackageVersion(name);
      const latestVersion = shouldCheckNpm ? await fetchNpmLatestVersion(name) : null;
      const isBaileys = name.includes('baileys');
      const hasUpdate = Boolean(
        installedVersion &&
          latestVersion &&
          installedVersion !== 'terpasang' &&
          installedVersion !== latestVersion
      );
      const overrideRule = Object.prototype.hasOwnProperty.call(rawOverrides, name)
        ? rawOverrides[name]
        : null;

      return {
        name,
        declaredRange,
        installedVersion,
        latestVersion,
        installed: Boolean(installedVersion),
        hasUpdate,
        isBaileys,
        overrideRule
      };
    })
  );

  // Urutkan Baileys di paling atas, lalu sisanya sesuai abjad
  packages.sort((a, b) => {
    if (a.isBaileys !== b.isBaileys) return a.isBaileys ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // 2. Audit Database & Tabel Inti
  const requiredTables = [
    'chatbot_settings',
    'chatbot_knowledge',
    'chatbot_chat_logs',
    'chatbot_unanswered',
    'wa_templates',
    'wa_contacts',
    'wa_bulk_jobs',
    'wa_bulk_queue',
    'wa_outbox_logs'
  ];

  let dbConnected = false;
  let dbVersion = '-';
  let tableChecks = [];

  if (db && typeof db.query === 'function') {
    try {
      const [verRows] = await db.query('SELECT VERSION() AS ver');
      dbConnected = true;
      dbVersion = verRows[0]?.ver || 'MySQL/MariaDB';

      const [existingTables] = await db.query('SHOW TABLES');
      const tableSet = new Set(
        existingTables.map((row) => String(Object.values(row)[0] || '').toLowerCase())
      );

      tableChecks = requiredTables.map((tbl) => ({
        table: tbl,
        exists: tableSet.has(tbl.toLowerCase())
      }));
    } catch (err) {
      dbConnected = false;
      dbVersion = `Error: ${err.message}`;
    }
  }

  // 3. Audit Modul Chatbot & PDF RAG
  const chatbot = typeof getChatbot === 'function' ? getChatbot() : null;
  const botState = chatbot && typeof chatbot.getState === 'function' ? chatbot.getState() : null;

  const geminiRag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
  const pdfStatus =
    geminiRag && typeof geminiRag.getPdfIndexStatus === 'function'
      ? geminiRag.getPdfIndexStatus()
      : null;

  const providers =
    geminiRag && typeof geminiRag.getProviders === 'function'
      ? await Promise.resolve(geminiRag.getProviders(db)).catch(() => [])
      : [];

  const activeProviders = Array.isArray(providers)
    ? providers.filter((p) => {
        if (!p) return false;
        const isEnabled = p.enabled !== undefined ? Boolean(p.enabled) : Number(p.is_active ?? 1) === 1;
        const isLocalOllama = p.type !== 'gemini' && /localhost|127\.0\.0\.1/.test(String(p.baseUrl || p.base_url || ''));
        return isEnabled && (Boolean(p.apiKey || p.api_key) || isLocalOllama);
      })
    : [];

  // 4. Audit Direktori Penyimpanan
  const folders = [
    checkDirectoryHealth('Folder Upload Media', dirs.UPLOADS_DIR || path.join(ROOT_DIR, 'uploads')),
    checkDirectoryHealth('Folder Log Sistem', dirs.LOG_DIR || path.join(ROOT_DIR, 'logs')),
    checkDirectoryHealth('Folder Peraturan PDF', dirs.PDF_DIR || path.join(ROOT_DIR, 'peraturan_pdf')),
    checkDirectoryHealth('Folder Backup Script', path.join(ROOT_DIR, 'backups'))
  ];

  return {
    checkedAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
    app: {
      name: rootPkg.name || 'wa-api',
      version: rootPkg.version || '1.0.0',
      nodeVersion: process.version,
      platform: `${process.platform} (${process.arch})`,
      uptimeSec: Math.floor(process.uptime()),
      memoryRssMb: Math.round(process.memoryUsage().rss / 1024 / 1024)
    },
    wa: {
      ready: Boolean(resolvedWaState.waReady),
      number: resolvedWaState.connectedNumber || '-',
      statusLabel: resolvedWaState.statusLabel || (resolvedWaState.waReady ? 'Terhubung' : 'Terputus')
    },
    database: {
      connected: dbConnected,
      version: dbVersion,
      tables: tableChecks,
      missingCount: tableChecks.filter((t) => !t.exists).length
    },
    aiAndRag: {
      botLoaded: Boolean(botState),
      activeSessions: botState?.activeSessions?.length || 0,
      pdfFiles: pdfStatus?.totalFiles || 0,
      pdfChunks: pdfStatus?.totalChunks || 0,
      hasPdfParse: Boolean(pdfStatus?.hasPdfParse),
      activeProvidersCount: activeProviders.length,
      activeProviderNames: activeProviders.map((p) => p.name)
    },
    folders,
    overrides: rawOverrides,
    packages
  };
}

function getProjectCodeFiles() {
  const results = [];

  function walkDir(currentDir, relPrefix) {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        const nextDir = path.join(currentDir, ent.name);
        const nextPrefix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        walkDir(nextDir, nextPrefix);
        continue;
      }

      if (!ent.isFile()) continue;
      const isRootPkgJson = !relPrefix && ent.name === 'package.json';
      if (!ent.name.endsWith('.js') && !isRootPkgJson) continue;

      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      results.push({
        relPath,
        fullPath: path.join(currentDir, ent.name)
      });
    }
  }

  walkDir(ROOT_DIR, '');
  return results;
}

function resolveSafeProjectFile(relPath) {
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const allowed = getProjectCodeFiles().find((f) => f.relPath === cleanRel);
  if (!allowed) {
    throw new Error(`File "${relPath}" tidak diizinkan atau tidak ditemukan di proyek.`);
  }
  return allowed;
}

function findPackageUsagesInProject(pkgName) {
  const files = getProjectCodeFiles();
  const usages = [];
  const escapedPkg = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const importRegex = new RegExp(`(['"\`])${escapedPkg}(?:\\/[^'"\`]*)?\\1`);

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath, 'utf8');
    if (file.relPath === 'package.json') {
      usages.push({
        file: 'package.json',
        matchedLines: [1],
        snippet: raw
      });
      continue;
    }

    const lines = raw.split(/\r?\n/);
    const matchedLineNums = [];
    const varNames = new Set();

    lines.forEach((line, idx) => {
      if (importRegex.test(line)) {
        matchedLineNums.push(idx + 1);
        const varMatch = line.match(/(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=/);
        if (varMatch) varNames.add(varMatch[1]);
        const destructuredMatch = line.match(/(?:const|let|var)\s*\{([^}]+)\}\s*=/);
        if (destructuredMatch) {
          destructuredMatch[1].split(',').forEach((part) => {
            const alias = part.split(':').pop().trim();
            if (/^[a-zA-Z0-9_$]+$/.test(alias)) varNames.add(alias);
          });
        }
      }
    });

    if (matchedLineNums.length === 0) continue;

    if (varNames.size > 0) {
      const varPattern = new RegExp(`\\b(${Array.from(varNames).join('|')})\\b`);
      lines.forEach((line, idx) => {
        if (varPattern.test(line) && !matchedLineNums.includes(idx + 1)) {
          matchedLineNums.push(idx + 1);
        }
      });
    }

    matchedLineNums.sort((a, b) => a - b);

    const selectedSet = new Set();
    for (const ln of matchedLineNums.slice(0, 18)) {
      for (let i = Math.max(1, ln - 6); i <= Math.min(lines.length, ln + 8); i++) {
        selectedSet.add(i);
      }
    }

    const snippetLines = Array.from(selectedSet)
      .sort((a, b) => a - b)
      .slice(0, 140)
      .map((ln) => `${ln}: ${lines[ln - 1]}`);

    usages.push({
      file: file.relPath,
      matchedLines: matchedLineNums,
      snippet: snippetLines.join('\n')
    });
  }

  return usages;
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    } catch (e) {
      throw new Error(`Respons JSON AI tidak valid atau terpotong: ${e.message}`);
    }
  }
  return JSON.parse(cleaned);
}

function stripCodeFences(rawText) {
  let text = String(rawText || '').trim();
  const fenceMatch = text.match(/^```(?:javascript|js|json)?\s*\n([\s\S]*?)\n```$/i);
  if (fenceMatch) {
    text = fenceMatch[1];
  } else {
    text = text.replace(/^```(?:javascript|js|json)?\s*\n?/i, '').replace(/\n?```$/i, '');
  }
  return text.trim() + '\n';
}

function validateScriptSyntax(relPath, code) {
  if (relPath === 'package.json') {
    JSON.parse(code);
    return;
  }
  const withoutShebang = code.replace(/^#!.*\n/, '');
  new vm.Script(withoutShebang, { filename: relPath });
}

function createFileBackup(fullPath, relPath, category = 'upgrade') {
  if (!fs.existsSync(fullPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ROOT_DIR, 'backups', `${category}_${stamp}`);
  const backupPath = path.join(backupDir, relPath);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(fullPath, backupPath);
  return path.relative(ROOT_DIR, backupPath).replace(/\\/g, '/');
}

function backupMultipleFiles(relPaths = [], category = 'submenu_sync') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ROOT_DIR, 'backups', `${category}_${stamp}`);
  const backedUp = [];

  for (const rel of relPaths) {
    const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const fullPath = path.resolve(ROOT_DIR, cleanRel);
    if (!fullPath.startsWith(ROOT_DIR + path.sep) || !fs.existsSync(fullPath)) continue;
    const normalizedRel = path.relative(ROOT_DIR, fullPath).replace(/\\/g, '/');
    const topDir = normalizedRel.split('/')[0];
    if (normalizedRel === '.env' || IGNORED_DIRS.has(topDir)) continue;
    const destPath = path.join(backupDir, normalizedRel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(fullPath, destPath);
    backedUp.push(path.relative(ROOT_DIR, destPath).replace(/\\/g, '/'));
  }
  return backedUp;
}

async function auditPackageUpgradeWithAi(options = {}) {
  const { db, getGeminiRag, pkgName, currentVersion, latestVersion, providerId } = options;
  const geminiRag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
  if (!geminiRag || typeof geminiRag.askGeneralAi !== 'function') {
    throw new Error('Fungsi askGeneralAi pada modules/gemini_rag.js belum tersedia.');
  }

  const usages = findPackageUsagesInProject(pkgName);
  const usageContext = usages
    .map((u) => `=== FILE: ${u.file} (Baris: ${u.matchedLines.join(', ')}) ===\n${u.snippet}`)
    .join('\n\n');

  const systemPrompt = [
    'Anda adalah Senior Node.js Architect & Dependency Migration Auditor.',
    'Tugas Anda menganalisis keamanan upgrade paket npm berdasarkan versi saat ini, versi target, dan potongan kode proyek yang sebenarnya.',
    'PENTING: Jika ada bagian script yang perlu disesuaikan agar kompatibel dengan versi baru, WAJIB isi array "codeComparisons" dengan potongan kode asli proyek ("beforeCode") dan potongan kode hasil penyesuaian ("afterCode") yang siap pakai.',
    'Balas HANYA dengan objek JSON valid (tanpa teks tambahan di luar JSON) dengan struktur persis berikut:',
    '{',
    '  "safetyStatus": "AMAN" | "PERLU_PENYESUAIAN" | "BERISIKO_TINGGI",',
    '  "safeToDirectUpgrade": true | false,',
    '  "summary": "Ringkasan singkat 2-3 kalimat dalam bahasa Indonesia",',
    '  "breakingChanges": ["Poin breaking change 1", "Poin 2"],',
    '  "impactedFiles": [',
    '    {',
    '      "file": "path/relatif/file.js",',
    '      "lines": "baris 10, 45",',
    '      "impactDetail": "Penjelasan spesifik bagian kode yang terdampak jika di-upgrade",',
    '      "needsCodeChange": true',
    '    }',
    '  ],',
    '  "codeComparisons": [',
    '    {',
    '      "file": "path/relatif/file.js",',
    '      "lines": "baris 10-25",',
    '      "reason": "Alasan penyesuaian kode",',
    '      "beforeCode": "potongan script asli sebelum diubah",',
    '      "afterCode": "potongan script baru setelah disesuaikan"',
    '    }',
    '  ]',
    '}'
  ].join('\n');

  const userPrompt = [
    `Paket NPM: ${pkgName}`,
    `Versi Terpasang: ${currentVersion || 'tidak diketahui'}`,
    `Versi Target Baru: ${latestVersion || 'latest'}`,
    `Versi Runtime Node.js Server: ${process.version}`,
    '',
    'Berikut adalah seluruh kemunculan paket ini di dalam file aplikasi:',
    usageContext || '(Tidak ditemukan pemanggilan langsung di file .js aplikasi)'
  ].join('\n');

  const aiRes = await geminiRag.askGeneralAi(db, systemPrompt, userPrompt, {
    providerId,
    maxTokens: 4500,
    timeoutMs: 60000
  });

  const parsed = extractJsonObject(aiRes.answer);
  return {
    pkgName,
    currentVersion,
    latestVersion,
    aiProvider: `${aiRes.provider} (${aiRes.model})`,
    detectedFilesCount: usages.filter((u) => u.file !== 'package.json').length,
    safetyStatus: parsed.safetyStatus || 'PERLU_PENYESUAIAN',
    safeToDirectUpgrade: Boolean(parsed.safeToDirectUpgrade),
    summary: String(parsed.summary || ''),
    breakingChanges: Array.isArray(parsed.breakingChanges) ? parsed.breakingChanges : [],
    impactedFiles: Array.isArray(parsed.impactedFiles) ? parsed.impactedFiles : [],
    codeComparisons: Array.isArray(parsed.codeComparisons) ? parsed.codeComparisons : []
  };
}

async function generateAdaptedScriptWithAi(options = {}) {
  const { db, getGeminiRag, pkgName, currentVersion, latestVersion, targetFile, impactDetail, providerId } = options;
  const geminiRag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
  if (!geminiRag || typeof geminiRag.askGeneralAi !== 'function') {
    throw new Error('Fungsi askGeneralAi pada modules/gemini_rag.js belum tersedia.');
  }

  const fileInfo = resolveSafeProjectFile(targetFile);
  const originalCode = fs.readFileSync(fileInfo.fullPath, 'utf8');

  const systemPrompt = [
    'Anda adalah Senior Node.js Engineer.',
    `Tugas Anda menyesuaikan file kode berikut agar 100% kompatibel dengan paket "${pkgName}" versi "${latestVersion}" (sebelumnya "${currentVersion}").`,
    'ATURAN KETAT:',
    '1. Pertahankan SEMUA fitur, route, nama fungsi, ekspor modul, dan logika bisnis yang ada. JANGAN menghapus bagian kode yang tidak terkait.',
    '2. Ubah HANYA bagian yang diperlukan agar kompatibel dengan versi baru paket tersebut.',
    '3. Keluarkan HANYA isi file kode lengkap hasil penyesuaian tanpa penjelasan pembuka/penutup.'
  ].join('\n');

  const userPrompt = [
    `File Target: ${fileInfo.relPath}`,
    `Paket yang Di-upgrade: ${pkgName} (${currentVersion} -> ${latestVersion})`,
    `Catatan Dampak: ${impactDetail || 'Sesuaikan API dengan versi baru'}`,
    '',
    `--- ISI FILE LENGKAP (${fileInfo.relPath}) ---`,
    originalCode
  ].join('\n');

  const aiRes = await geminiRag.askGeneralAi(db, systemPrompt, userPrompt, {
    providerId,
    maxTokens: 12000,
    timeoutMs: 120000
  });

  const adaptedCode = stripCodeFences(aiRes.answer);
  validateScriptSyntax(fileInfo.relPath, adaptedCode);

  return {
    targetFile: fileInfo.relPath,
    aiProvider: `${aiRes.provider} (${aiRes.model})`,
    originalLines: originalCode.split(/\r?\n/).length,
    adaptedLines: adaptedCode.split(/\r?\n/).length,
    originalCode,
    adaptedCode
  };
}

function applyAdaptedScriptWithBackup(options = {}) {
  const { targetFile, adaptedCode } = options;
  const fileInfo = resolveSafeProjectFile(targetFile);
  const cleanCode = String(adaptedCode || '');
  if (!cleanCode.trim()) {
    throw new Error('Isi script hasil penyesuaian kosong.');
  }

  // Validasi sintaks JS/JSON sebelum menimpa file asli
  validateScriptSyntax(fileInfo.relPath, cleanCode);

  // Wajib backup file lama ke folder backups/ sebelum menimpa
  const backupRelativePath = createFileBackup(fileInfo.fullPath, fileInfo.relPath, 'upgrade');

  fs.writeFileSync(fileInfo.fullPath, cleanCode, 'utf8');

  return {
    targetFile: fileInfo.relPath,
    backupRelativePath,
    requiresRestart: fileInfo.relPath === 'server.js' || fileInfo.relPath === 'package.json'
  };
}

// untuk replace
function applyDirectSnippetReplacements(targetFile, replacements = []) {
  const fileInfo = resolveSafeProjectFile(targetFile);
  const originalCode = fs.readFileSync(fileInfo.fullPath, 'utf8');
  const lineCount = originalCode.split(/\r?\n/).length;

  if (!Array.isArray(replacements) || replacements.length === 0) {
    throw new Error('Potongan kode Sebelum/Sesudah tidak ditemukan.');
  }

  let updated = originalCode.replace(/\r\n/g, '\n');
  let replacedCount = 0;

  for (let i = 0; i < replacements.length; i++) {
    const item = replacements[i] || {};
    const before = String(item.before || item.beforeCode || item.oldCode || item.search || '').replace(/\r\n/g, '\n');
    const after = String(item.after || item.afterCode || item.newCode || item.replace || '').replace(/\r\n/g, '\n');
    if (!before.trim()) continue;

    // 1. Pencocokan persis di file asli
    const exactIdx = updated.indexOf(before);
    if (exactIdx !== -1) {
      updated = updated.slice(0, exactIdx) + after + updated.slice(exactIdx + before.length);
      replacedCount++;
      continue;
    }

    // 2. Fallback: pencocokan per baris (toleran spasi/indentasi & nomor baris AI)
    const codeLines = updated.split('\n');
    const beforeLines = before
      .split('\n')
      .map((ln) => ln.replace(/^\s*\d+:\s?/, ''));
    while (beforeLines.length > 0 && beforeLines[0].trim() === '') beforeLines.shift();
    while (beforeLines.length > 0 && beforeLines[beforeLines.length - 1].trim() === '') beforeLines.pop();
    if (beforeLines.length === 0) continue;

    const matchedRows = [];
    for (let row = 0; row <= codeLines.length - beforeLines.length; row++) {
      let match = true;
      for (let k = 0; k < beforeLines.length; k++) {
        if (codeLines[row + k].trim() !== beforeLines[k].trim()) {
          match = false;
          break;
        }
      }
      if (match) matchedRows.push(row);
    }

    if (matchedRows.length === 0) {
      throw new Error(`Blok "SEBELUM" #${i + 1} tidak cocok dengan isi file ${fileInfo.relPath}.`);
    }
    if (matchedRows.length > 1) {
      throw new Error(`Blok "SEBELUM" #${i + 1} ditemukan ${matchedRows.length} kali di ${fileInfo.relPath} (ambigu). Gunakan editor file lengkap.`);
    }

    const cleanAfterLines = after.split('\n').map((ln) => ln.replace(/^\s*\d+:\s?/, ''));
    codeLines.splice(matchedRows[0], beforeLines.length, ...cleanAfterLines);
    updated = codeLines.join('\n');
    replacedCount++;
  }

  if (replacedCount === 0) {
    throw new Error('Tidak ada baris kode yang berhasil diganti.');
  }

  const adaptedCode = updated.endsWith('\n') ? updated : updated + '\n';
  try {
    validateScriptSyntax(fileInfo.relPath, adaptedCode);
  } catch (syntaxErr) {
    throw new Error(`Hasil gabungan replace memiliki error sintaks (${syntaxErr.message}). Periksa potongan SESUDAH dari AI.`);
  }

  return {
    targetFile: fileInfo.relPath,
    aiProvider: `Direct Replace (${replacedCount} blok dari rekomendasi AI)`,
    originalLines: lineCount,
    adaptedLines: adaptedCode.split(/\r?\n/).length,
    originalCode,
    adaptedCode
  };
}

module.exports = {
  runFullSystemDiagnostics,
  runNpmSecurityAudit,
  findPackageUsagesInProject,
  auditPackageUpgradeWithAi,
  generateAdaptedScriptWithAi,
  applyAdaptedScriptWithBackup,
  createFileBackup,
  backupMultipleFiles,
  validateScriptSyntax,
  applyDirectSnippetReplacements
};