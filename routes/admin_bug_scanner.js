'use strict';

const preflight = require('../tools/preflight_check');

let schemaReady = false;

function getPreflightEngine() {
  try {
    const modPath = require.resolve('../tools/preflight_check');
    delete require.cache[modPath];
    return require(modPath);
  } catch (err) {
    console.warn('[BUG_SCANNER] Gagal reload preflight_check:', err.message);
    return preflight;
  }
}

async function ensureBugScannerSchema(db) {
  if (schemaReady) return;
  try {
    await db.query(
      `SELECT id, scan_id, scanned_at, scanned_by, engine_version, total_files, total_lines,
              duration_ms, rule_id, domain, severity, category, file_path, line_no, related_files,
              message, fix_hint, code_snippet, status, auto_fixable, auto_fix_note, auto_fix_preview,
              ai_provider, ai_analysis, ai_start_line, ai_end_line, ai_before_code, ai_after_code,
              ai_confidence, ai_generated_at, resolved_at, resolved_by, backup_path, created_at, updated_at
       FROM app_bug_findings LIMIT 0`
    );
  } catch (err) {
    throw new Error(
      `Skema pemindai bug belum dimigrasikan. Jalankan "node install.js --migrate-only". Detail: ${err.message}`
    );
  }

  schemaReady = true;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

async function loadLatestScanFromDb(db) {
  await ensureBugScannerSchema(db);
  const [metaRows] = await db.query(
    'SELECT * FROM app_bug_findings WHERE rule_id = ? ORDER BY id DESC LIMIT 1',
    ['__SCAN_META__']
  );

  if (!metaRows.length) {
    return { hasScan: false, meta: null, findings: [] };
  }

  const metaRow = metaRows[0];
  const extra = safeJsonParse(metaRow.message, {});
  const scannedFiles = safeJsonParse(metaRow.code_snippet, []);

  const [rows] = await db.query(
    `SELECT * FROM app_bug_findings
     WHERE rule_id <> ?
     ORDER BY FIELD(status, 'open', 'ignored', 'resolved'),
              FIELD(severity, 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'),
              file_path ASC, line_no ASC`,
    ['__SCAN_META__']
  );

  const findings = rows.map((r) => ({
    id: r.id,
    rule_id: r.rule_id,
    domain: r.domain,
    severity: r.severity,
    category: r.category,
    file_path: r.file_path,
    line_no: r.line_no,
    related_files: safeJsonParse(r.related_files, []),
    message: r.message,
    fix_hint: r.fix_hint || '',
    code_snippet: r.code_snippet || '',
    status: r.status,
    auto_fixable: Number(r.auto_fixable) === 1,
    auto_fix_note: r.auto_fix_note || '',
    auto_fix_preview: safeJsonParse(r.auto_fix_preview, null),
    ai_provider: r.ai_provider || '',
    ai_analysis: r.ai_analysis || '',
    ai_start_line: r.ai_start_line || null,
    ai_end_line: r.ai_end_line || null,
    ai_before_code: r.ai_before_code || '',
    ai_after_code: r.ai_after_code || '',
    ai_confidence: r.ai_confidence || '',
    ai_generated_at: r.ai_generated_at || null,
    resolved_at: r.resolved_at || null,
    resolved_by: r.resolved_by || '',
    backup_path: r.backup_path || ''
  }));

  return {
    hasScan: true,
    meta: {
      scan_id: metaRow.scan_id,
      scanned_at: metaRow.scanned_at,
      scanned_by: metaRow.scanned_by,
      engine_version: metaRow.engine_version,
      total_files: Number(metaRow.total_files || 0),
      total_lines: Number(metaRow.total_lines || 0),
      duration_ms: Number(metaRow.duration_ms || 0),
      readable_files: Number(extra.readableFilesCount || 0),
      clean_files: Number(extra.cleanFilesCount || 0),
      unreadable_files: Number(extra.unreadableFilesCount || 0),
      dependency_edges: Number(extra.dependencyEdgesCount || 0),
      auto_fixable_count: Number(extra.autoFixableCount || 0),
      by_domain: extra.byDomain || {},
      scanned_files: Array.isArray(scannedFiles) ? scannedFiles : []
    },
    findings
  };
}

function buildOfflineReportSnapshot() {
  const engine = getPreflightEngine();
  if (typeof engine.runPreflightAudit !== 'function') {
    throw new Error('Fungsi runPreflightAudit() tidak ditemukan di tools/preflight_check.js.');
  }
  const report = engine.runPreflightAudit();
  const summary = report.summary || {};
  const scannedFiles = Array.isArray(report.scannedFiles) ? report.scannedFiles : [];
  const issuesList = Array.isArray(report.issues) ? report.issues : [];

  const findings = issuesList.map((iss, idx) => ({
    id: idx + 1,
    rule_id: String(iss.ruleId || 'BUG-000'),
    domain: String(iss.domain || 'CODE_BUG'),
    severity: String(iss.severity || 'MEDIUM'),
    category: String(iss.category || 'GENERAL'),
    file_path: String(iss.file || ''),
    line_no: Number(iss.line || 1),
    related_files: Array.isArray(iss.relatedFiles) ? iss.relatedFiles : [],
    message: String(iss.message || ''),
    fix_hint: iss.fixHint || '',
    code_snippet: iss.snippet || '',
    status: 'open',
    auto_fixable: Boolean(iss.autoFixable),
    auto_fix_note: iss.autoFixNote || '',
    auto_fix_preview: iss.fixPreview || null,
    ai_provider: '',
    ai_analysis: '',
    ai_start_line: null,
    ai_end_line: null,
    ai_before_code: '',
    ai_after_code: '',
    ai_confidence: '',
    ai_generated_at: null,
    resolved_at: null,
    resolved_by: '',
    backup_path: ''
  }));

  const meta = {
    scan_id: 'LIVE_OFFLINE',
    scanned_at: report.checkedAt || new Date().toISOString(),
    scanned_by: 'live-readonly',
    engine_version: report.engineVersion || 'unknown',
    total_files: Number(report.scannedFilesCount || scannedFiles.length),
    total_lines: Number(report.totalLinesScanned || 0),
    duration_ms: Number(report.durationMs || 0),
    readable_files: Number(report.readableFilesCount || 0),
    clean_files: Number(summary.cleanFilesCount || 0),
    unreadable_files: Number(summary.unreadableFilesCount || 0),
    dependency_edges: Number(report.dependencyEdgesCount || 0),
    auto_fixable_count: Number(summary.autoFixableCount || 0),
    by_domain: summary.byDomain || {},
    scanned_files: scannedFiles
  };

  return { hasScan: true, meta, findings, offlineMode: true };
}

module.exports = function registerAdminBugScannerRoutes(app, ctx = {}) {
  const {
    BASE_PATH = '/wa-api',
    db,
    adminSession,
    csrfProtection,
    renderPage,
    logAdminAction
  } = ctx;

  const onlyAdmin =
    typeof ctx.onlyAdmin === 'function'
      ? ctx.onlyAdmin
      : (req, res, next) => {
          const role = String(req.session?.user?.role || '').toLowerCase();
          if (role === 'admin' || role === 'superadmin') return next();
          return res.status(403).send('Akses ditolak: fitur ini khusus Administrator.');
        };

  const escapeHtml =
    typeof ctx.escapeHtml === 'function'
      ? ctx.escapeHtml
      : (s) =>
          String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');

  const getGeminiRag =
    typeof ctx.getGeminiRag === 'function'
      ? ctx.getGeminiRag
      : () => {
          try {
            return require('../modules/gemini_rag');
          } catch (_) {
            return null;
          }
        };

  function isDbOnline() {
    if (!db || typeof db.query !== 'function') return false;
    return typeof ctx.getDbState === 'function' ? Boolean(ctx.getDbState()?.dbReady) : true;
  }

  function consumeFlash(req) {
    const f = req.session?.flash || null;
    if (req.session) delete req.session.flash;
    return f;
  }

  function getCsrf(req) {
    return typeof req.csrfToken === 'function' ? req.csrfToken() : '';
  }

  async function safeLogAdmin(req, action, detail) {
    if (typeof logAdminAction !== 'function') return;
    try {
      await logAdminAction(req, action, detail);
    } catch (err) {
      console.warn('[BUG_SCANNER] Gagal mencatat logAdminAction:', err.message);
    }
  }

  async function getSystemAiConnectionInfo() {
    if (!isDbOnline()) {
      return {
        available: false,
        reason: 'Database MySQL sedang offline (pengaturan AI tidak dapat dibaca).',
        providers: [],
        activeProviderLabel: '-'
      };
    }

    const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : ctx.geminiRag || null;
    if (!rag) {
      return {
        available: false,
        reason: 'Modul modules/gemini_rag.js belum terhubung ke sharedCtx.',
        providers: [],
        activeProviderLabel: '-'
      };
    }

    try {
      const settings = typeof rag.getGeminiSettings === 'function' ? await rag.getGeminiSettings(db) : null;
      const rawProviders =
        (settings && Array.isArray(settings.providersList) && settings.providersList) ||
        (typeof rag.getProviders === 'function' ? await rag.getProviders(db) : []);

      const activeProviders = (Array.isArray(rawProviders) ? rawProviders : []).filter((p) => {
        if (!p) return false;
        const enabled = p.enabled !== undefined ? Boolean(p.enabled) : Number(p.is_active ?? 1) === 1;
        if (!enabled) return false;
        const isLocal = p.type !== 'gemini' && /localhost|127\.0\.0\.1/.test(String(p.baseUrl || ''));
        return Boolean(p.apiKey) || isLocal;
      });

      const primaryId = settings?.ai_provider || '';
      const primary = activeProviders.find((p) => p.id === primaryId) || activeProviders[0] || null;
      const hasAskFn = typeof rag.askGeneralAi === 'function';

      return {
        available: activeProviders.length > 0 && hasAskFn,
        reason:
          activeProviders.length === 0
            ? 'Belum ada provider AI aktif dengan API Key di menu Pengaturan AI.'
            : !hasAskFn
            ? 'Fungsi askGeneralAi belum diekspor pada modules/gemini_rag.js.'
            : '',
        providers: activeProviders.map((p) => ({
          id: String(p.id || ''),
          name: String(p.name || p.id || 'Provider'),
          model: String(p.model || '-')
        })),
        activeProviderLabel: primary ? `${primary.name} (${primary.model})` : '-'
      };
    } catch (err) {
      return {
        available: false,
        reason: err.message,
        providers: [],
        activeProviderLabel: '-'
      };
    }
  }

  // --------------------------------------------------------------------------
  // 1. HALAMAN UTAMA AUDIT BUG & KEAMANAN JS (DB + FALLBACK LIVE READ-ONLY)
  // --------------------------------------------------------------------------
  app.get(`${BASE_PATH}/admin/bug-scanner`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      const flash = consumeFlash(req);
      const csrfToken = getCsrf(req);
      const dbOnline = isDbOnline();

      const snapshot = dbOnline ? await loadLatestScanFromDb(db) : buildOfflineReportSnapshot();
      const { hasScan, meta, findings } = snapshot;
      const offlineMode = !dbOnline;
      const aiInfo = await getSystemAiConnectionInfo();

      const findingsJson = safeInlineJson(findings);
      const metaJson = safeInlineJson(meta || null);
      const aiInfoJson = safeInlineJson(aiInfo);

      const openCount = findings.filter((f) => f.status === 'open').length;
      const critHighOpen = findings.filter(
        (f) => f.status === 'open' && (f.severity === 'CRITICAL' || f.severity === 'HIGH')
      ).length;
      const crossFileOpen = findings.filter((f) => f.status === 'open' && f.domain === 'CROSS_FILE').length;
      const xssSqliOpen = findings.filter(
        (f) => f.status === 'open' && (f.domain === 'XSS' || f.domain === 'SQLI')
      ).length;
      const autoFixOpen = findings.filter((f) => f.status === 'open' && f.auto_fixable).length;
      const scannedCount = hasScan ? Number(meta.total_files || 0) : 0;

      const scannedAtText =
        hasScan && meta?.scanned_at ? new Date(meta.scanned_at).toLocaleString('id-ID') : '-';

      const providerOptionsHtml = aiInfo.providers
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} — ${escapeHtml(p.model)}</option>`
        )
        .join('');

      const offlineAlertHtml = offlineMode
        ? `<div class="alert alert-warning py-2 small mb-3">
             <i class="fas fa-exclamation-triangle mr-1"></i>
             <b>Mode Darurat Read-Only (MySQL Offline):</b> Menampilkan hasil scan langsung dari disk tanpa menyimpan ke database.
             Fitur simpan histori, ubah status, auto-fix, dan rekomendasi AI dinonaktifkan sementara hingga MySQL kembali online.
             <b>Export JSON</b> tetap dapat digunakan.
           </div>`
        : '';

      const bodyHtml = `
        <style>
          .code-box-dark {
            background: #1e293b;
            color: #e2e8f0;
            border-radius: 6px;
            padding: 10px 12px;
            font-size: 12px;
            font-family: Consolas, Monaco, monospace;
            white-space: pre;
            overflow-x: auto;
            max-height: 220px;
          }
          .bug-row-resolved { opacity: 0.62; }
          .bug-row-ignored { opacity: 0.55; background: #f8fafc; }
          .ai-diff-textarea {
            font-family: Consolas, Monaco, monospace;
            font-size: 12px;
            line-height: 1.45;
            background: #f0f9ff;
            border-color: #0284c7;
          }
          .kpi-clickable { cursor: pointer; transition: transform 0.12s ease; }
          .kpi-clickable:hover { transform: translateY(-2px); }
          .inv-file-row { cursor: pointer; }
        </style>

        ${offlineAlertHtml}

        <div class="card card-outline card-primary mb-3">
          <div class="card-body py-3 d-flex flex-wrap justify-content-between align-items-center" style="gap:10px;">
            <div>
              <h5 class="font-weight-bold mb-1">
                <i class="fas fa-shield-alt text-primary mr-1"></i> Audit Bug &amp; Keamanan Kode JS
                ${
                  offlineMode
                    ? '<span class="badge badge-warning text-dark ml-1">Live Read-Only</span>'
                    : '<span class="badge badge-light border ml-1">Tersimpan di MySQL</span>'
                }
              </h5>
              <div class="small text-muted" id="scanMetaSubtitle">
                ${
                  hasScan
                    ? `Scan terakhir: <b>${escapeHtml(scannedAtText)}</b> oleh <b>${escapeHtml(meta.scanned_by)}</b> • Engine v${escapeHtml(meta.engine_version)} • ${meta.readable_files || meta.total_files}/${meta.total_files} file (${Number(meta.total_lines || 0).toLocaleString('id-ID')} baris, ${Number(meta.dependency_edges || 0)} relasi require) • ${Number(meta.duration_ms || 0)} ms`
                    : 'Belum ada hasil scan tersimpan di tabel app_bug_findings. Klik tombol <b>Mulai Scan Sekarang</b>.'
                }
              </div>
              <div class="small text-info mt-1">
                <i class="fas fa-database mr-1"></i>
                ${
                  offlineMode
                    ? 'Saat MySQL offline, setiap refresh membaca ulang file dari disk secara read-only.'
                    : 'Halaman ini <b>tidak melakukan scan ulang otomatis</b>. Folder <code>backups/</code>, <code>node_modules/</code>, <code>auth/</code>, dan <code>logs/</code> selalu dikecualikan.'
                }
              </div>
            </div>
            <div class="d-flex flex-wrap align-items-center" style="gap:6px;">
              <a id="btnExportJson" href="${BASE_PATH}/admin/bug-scanner/export-json" class="btn btn-sm btn-outline-secondary ${hasScan ? '' : 'disabled'}">
                <i class="fas fa-download mr-1"></i> Export JSON
              </a>
              <button type="button" id="btnRunRescan" class="btn btn-sm btn-danger font-weight-bold">
                <i class="fas fa-sync-alt mr-1"></i> ${
                  offlineMode
                    ? 'Refresh Scan Langsung'
                    : hasScan
                    ? 'Scan Ulang Semua File JS'
                    : 'Mulai Scan Sekarang'
                }
              </button>
            </div>
          </div>
          <div class="card-footer py-2 bg-light">
            <div class="form-row align-items-center">
              <div class="col-md-4 mb-1 mb-md-0 small">
                <span class="badge badge-success mr-1">Cara 1: Tanpa AI</span>
                <b>Rule-Based</b> — <span id="topAutoFixCount">${autoFixOpen}</span> temuan open siap instan
              </div>
              <div class="col-md-5 mb-1 mb-md-0 small">
                <span class="badge badge-${aiInfo.available ? 'primary' : 'secondary'} mr-1">Cara 2: AI Sistem</span>
                ${
                  aiInfo.available
                    ? `<span class="text-success font-weight-bold">Terhubung (${escapeHtml(aiInfo.activeProviderLabel)})</span>`
                    : `<span class="text-danger">${escapeHtml(aiInfo.reason)}</span>`
                }
              </div>
              <div class="col-md-3">
                <select id="topAiProviderSelect" class="form-control form-control-sm" ${aiInfo.available ? '' : 'disabled'}>
                  <option value="">Provider AI: Otomatis (Failover Sistem)</option>
                  ${providerOptionsHtml}
                </select>
              </div>
            </div>
          </div>
        </div>

        <div class="row mb-3">
          <div class="col-6 col-lg-3 mb-2">
            <div class="small-box bg-info mb-0 kpi-clickable" id="kpiCardFiles" title="Lihat Inventaris File JS">
              <div class="inner">
                <h4 class="font-weight-bold mb-0" id="kpiTotalFiles">${scannedCount}</h4>
                <p class="mb-0 small">File JS Dipindai (Klik Daftar)</p>
              </div>
            </div>
          </div>
          <div class="col-6 col-lg-3 mb-2">
            <div class="small-box bg-primary mb-0 kpi-clickable" id="kpiCardOpen" title="Tampilkan Semua Bug Open">
              <div class="inner">
                <h4 class="font-weight-bold mb-0" id="kpiOpenIssues">${openCount}</h4>
                <p class="mb-0 small">Bug Aktif (Open)</p>
              </div>
            </div>
          </div>
          <div class="col-6 col-lg-3 mb-2">
            <div class="small-box bg-danger mb-0 kpi-clickable" id="kpiCardCritHigh" title="Filter Level Critical">
              <div class="inner">
                <h4 class="font-weight-bold mb-0" id="kpiCritHigh">${critHighOpen}</h4>
                <p class="mb-0 small">Critical / High Open</p>
              </div>
            </div>
          </div>
          <div class="col-6 col-lg-3 mb-2">
            <div class="small-box bg-warning mb-0 kpi-clickable" id="kpiCardCross" title="Filter Lintas-File">
              <div class="inner">
                <h4 class="font-weight-bold mb-0" id="kpiXssSqliCross">${xssSqliOpen} / ${crossFileOpen}</h4>
                <p class="mb-0 small">XSS+SQLi / Lintas-File</p>
              </div>
            </div>
          </div>
        </div>

        <div class="card card-outline card-secondary">
          <div class="card-header p-2 pb-0 border-bottom-0">
            <ul class="nav nav-tabs" role="tablist">
              <li class="nav-item">
                <a class="nav-link active font-weight-bold" id="tabBtnFindings" href="#tabFindingsPane" role="tab">
                  <i class="fas fa-bug mr-1"></i> Temuan Audit (<span id="tabFindingsCount">${openCount}</span>)
                </a>
              </li>
              <li class="nav-item">
                <a class="nav-link font-weight-bold" id="tabBtnInventory" href="#tabInventoryPane" role="tab">
                  <i class="fas fa-file-code mr-1"></i> Inventaris File JS (<span id="tabInventoryCount">${scannedCount}</span>)
                </a>
              </li>
            </ul>
          </div>

          <div id="tabFindingsPane">
            <div class="card-body py-2 border-bottom bg-light">
              <div class="form-row align-items-center">
                <div class="col-6 col-md-2 mb-2">
                  <select id="filterBugStatus" class="form-control form-control-sm">
                    <option value="open" ${offlineMode ? '' : 'selected'}>Status: Open</option>
                    <option value="all" ${offlineMode ? 'selected' : ''}>Semua Status</option>
                    <option value="resolved" ${offlineMode ? 'disabled' : ''}>Sudah Diperbaiki</option>
                    <option value="ignored" ${offlineMode ? 'disabled' : ''}>Diabaikan</option>
                  </select>
                </div>
                <div class="col-6 col-md-2 mb-2">
                  <select id="filterBugDomain" class="form-control form-control-sm">
                    <option value="all">Semua Kategori</option>
                    <option value="XSS">XSS &amp; HTML Injection</option>
                    <option value="SQLI">SQL Injection</option>
                    <option value="CROSS_FILE">Keterkaitan Antar File</option>
                    <option value="WEB_SEC">Keamanan Web, Auth &amp; RCE</option>
                    <option value="WA_SEC">Keamanan WhatsApp</option>
                    <option value="CODE_BUG">Kualitas Kode &amp; Sintaks</option>
                  </select>
                </div>
                <div class="col-6 col-md-2 mb-2">
                  <select id="filterBugSeverity" class="form-control form-control-sm">
                    <option value="all">Semua Level</option>
                    <option value="CRITICAL">CRITICAL</option>
                    <option value="HIGH">HIGH</option>
                    <option value="MEDIUM">MEDIUM</option>
                    <option value="LOW">LOW</option>
                  </select>
                </div>
                <div class="col-6 col-md-2 mb-2">
                  <select id="filterBugMode" class="form-control form-control-sm">
                    <option value="all">Semua Mode</option>
                    <option value="1">Siap Tanpa-AI</option>
                    <option value="0">Non-Rule / AI</option>
                  </select>
                </div>
                <div class="col-md-4 mb-2">
                  <select id="filterBugFile" class="form-control form-control-sm">
                    <option value="all">Semua File JS</option>
                  </select>
                </div>
              </div>
              <div class="form-row align-items-center">
                <div class="col-md-9 mb-1 mb-md-0">
                  <input type="text" id="filterBugSearch" class="form-control form-control-sm" placeholder="Cari file, rule ID, relasi modul, atau pesan bug...">
                </div>
                <div class="col-md-3 text-md-right">
                  <span class="small text-muted mr-2">Tampil: <b id="visibleIssueCount">0</b></span>
                  <button type="button" id="btnResetFilters" class="btn btn-xs btn-outline-secondary">Reset Filter</button>
                </div>
              </div>
            </div>
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light">
                  <tr>
                    <th style="width:130px;">Level / Rule</th>
                    <th style="width:230px;">File &amp; Keterkaitan</th>
                    <th>Temuan &amp; Indikasi Bug</th>
                    <th style="width:135px;">Status / AI</th>
                    <th style="width:205px;" class="text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody id="bugTableBody"></tbody>
              </table>
            </div>
          </div>

          <div id="tabInventoryPane" class="d-none">
            <div class="card-body py-2 border-bottom bg-light d-flex flex-wrap justify-content-between align-items-center" style="gap:8px;">
              <input type="text" id="filterInvSearch" class="form-control form-control-sm" style="max-width:360px;" placeholder="Cari path file JS...">
              <small class="text-muted">Klik baris file untuk langsung memfilter temuannya di tab Temuan Audit.</small>
            </div>
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light">
                  <tr>
                    <th>Path File</th>
                    <th class="text-right" style="width:120px;">Jumlah Baris</th>
                    <th class="text-right" style="width:110px;">Ukuran</th>
                    <th class="text-center" style="width:130px;">Status Scan</th>
                    <th class="text-right" style="width:120px;">Temuan Open</th>
                    <th class="text-right" style="width:110px;">Total Scan</th>
                  </tr>
                </thead>
                <tbody id="inventoryTableBody"></tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- MODAL DETAIL BUG, DIFF TANPA AI & REKOMENDASI PERBAIKAN AI -->
        <div class="modal fade" id="bugDetailModal" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-xl modal-dialog-scrollable" role="document">
            <div class="modal-content">
              <div class="modal-header py-2 bg-light">
                <h5 class="modal-title font-weight-bold" id="modalBugTitle">Detail Temuan &amp; Rekomendasi AI</h5>
                <button type="button" class="close" data-dismiss="modal" data-bs-dismiss="modal" data-close-modal="bugDetailModal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
              </div>
              <div class="modal-body">
                <div class="mb-2 d-flex flex-wrap align-items-center" style="gap:6px;" id="modalBugBadges"></div>
                <p class="mb-2 font-weight-bold" id="modalBugMessage"></p>
                <div class="alert alert-light border py-2 small mb-2">
                  <b>Panduan Dasar:</b> <span id="modalBugHint">-</span>
                  <div id="modalBugRelatedWrap" class="mt-1 d-none">
                    <b>File Terkait:</b> <span id="modalBugRelated"></span>
                  </div>
                  <div id="modalBugBackupWrap" class="mt-1 d-none">
                    <b>Backup Terakhir:</b> <code id="modalBugBackup"></code>
                  </div>
                </div>

                <label class="small font-weight-bold mb-1">Cuplikan Kode Saat Scan</label>
                <div class="code-box-dark mb-3" id="modalBugSnippet"></div>

                <!-- CARA 1: PATCH STATIS TANPA AI -->
                <div class="border rounded p-2 mb-3 bg-light">
                  <div class="d-flex flex-wrap justify-content-between align-items-center" style="gap:8px;">
                    <div class="small">
                      <span class="badge badge-success mr-1">Cara 1: Tanpa AI</span>
                      <span id="modalRuleNoteText">-</span>
                    </div>
                    <button type="button" id="btnRuleAutoFixModal" class="btn btn-sm btn-success font-weight-bold d-none">
                      <i class="fas fa-wrench mr-1"></i> Terapkan Tanpa AI (Auto-Backup)
                    </button>
                  </div>
                  <div id="modalRulePreviewWrap" class="form-row mt-2 d-none">
                    <div class="col-md-6 mb-1 mb-md-0">
                      <div class="small font-weight-bold text-danger mb-1">Sebelum (Rule Tanpa AI):</div>
                      <pre class="p-2 rounded mb-0 small" style="background:#2b1d1e;color:#f8d7da;font-size:11.5px;overflow-x:auto;"><code id="modalRuleBeforeCode"></code></pre>
                    </div>
                    <div class="col-md-6">
                      <div class="small font-weight-bold text-success mb-1">Sesudah (Rule Tanpa AI):</div>
                      <pre class="p-2 rounded mb-0 small" style="background:#16261d;color:#d4edda;font-size:11.5px;overflow-x:auto;"><code id="modalRuleAfterCode"></code></pre>
                    </div>
                  </div>
                </div>

                <!-- CARA 2: REKOMENDASI PERBAIKAN AI SISTEM -->
                <div class="d-flex flex-wrap justify-content-between align-items-center mb-2 pb-2 border-bottom" style="gap:8px;">
                  <div>
                    <h6 class="font-weight-bold mb-0"><i class="fas fa-robot text-primary mr-1"></i> Cara 2: Rekomendasi Perbaikan AI Sistem</h6>
                    <small class="text-muted" id="modalAiMetaText">Belum pernah meminta rekomendasi AI untuk temuan ini.</small>
                  </div>
                  <div class="d-flex flex-wrap align-items-center" style="gap:6px;">
                    <select id="modalAiProviderSelect" class="form-control form-control-sm" style="width:auto;min-width:210px;" ${aiInfo.available ? '' : 'disabled'}>
                      <option value="">Otomatis (Failover Sistem)</option>
                      ${providerOptionsHtml}
                    </select>
                    <button type="button" id="btnAskAiFix" class="btn btn-sm btn-primary font-weight-bold" ${aiInfo.available && !offlineMode ? '' : 'disabled'}>
                      <i class="fas fa-magic mr-1"></i> Minta Rekomendasi AI
                    </button>
                  </div>
                </div>

                <div id="modalAiResultPanel" class="d-none">
                  <div class="alert alert-info py-2 small mb-2" id="modalAiAnalysis"></div>
                  <div id="modalAiSyntaxWarn" class="alert alert-warning py-2 small mb-2 d-none"></div>

                  <div class="form-row">
                    <div class="col-md-6 mb-2">
                      <label class="small font-weight-bold text-danger mb-1">
                        Kode Asli (<span id="modalAiLineRange">Baris -</span>)
                      </label>
                      <textarea id="modalAiBeforeBox" class="form-control form-control-sm" rows="10" readonly style="font-family:Consolas,monospace;font-size:12px;background:#fef2f2;"></textarea>
                    </div>
                    <div class="col-md-6 mb-2">
                      <label class="small font-weight-bold text-success mb-1">
                        Kode Perbaikan AI (Dapat diedit sebelum disimpan)
                      </label>
                      <textarea id="modalAiAfterBox" class="form-control form-control-sm ai-diff-textarea" rows="10"></textarea>
                    </div>
                  </div>
                  <div class="text-right">
                    <button type="button" id="btnApplyAiPatch" class="btn btn-sm btn-success font-weight-bold" ${offlineMode ? 'disabled' : ''}>
                      <i class="fas fa-save mr-1"></i> Terapkan Perbaikan AI (Auto-Backup)
                    </button>
                  </div>
                </div>
              </div>
              <div class="modal-footer py-2 d-flex justify-content-between">
                <div class="d-flex" style="gap:6px;">
                  <button type="button" id="btnMarkResolvedModal" class="btn btn-sm btn-outline-success" ${offlineMode ? 'disabled' : ''}>Tandai Selesai</button>
                  <button type="button" id="btnMarkIgnoredModal" class="btn btn-sm btn-outline-secondary" ${offlineMode ? 'disabled' : ''}>Abaikan</button>
                  <button type="button" id="btnReopenModal" class="btn btn-sm btn-outline-warning d-none" ${offlineMode ? 'disabled' : ''}>Buka Lagi</button>
                </div>
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal" data-bs-dismiss="modal" data-close-modal="bugDetailModal">Tutup</button>
              </div>
            </div>
          </div>
        </div>

        <script>
          const SCANNER_BASE_PATH = ${safeInlineJson(BASE_PATH)};
          const SCANNER_CSRF = ${safeInlineJson(csrfToken)};
          const SCANNER_OFFLINE_MODE = ${offlineMode ? 'true' : 'false'};
          const SCANNER_AI_INFO = ${aiInfoJson};
          let allFindings = ${findingsJson};
          let currentScanMeta = ${metaJson};
          let activeFindingId = null;

          const DOMAIN_LABELS = {
            XSS: 'XSS',
            SQLI: 'SQL Injection',
            CROSS_FILE: 'Lintas-File',
            WA_SEC: 'Keamanan WA',
            WEB_SEC: 'Keamanan Web',
            CODE_BUG: 'Bug Kode'
          };

          function esc(str) {
            return String(str == null ? '' : str)
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#039;');
          }

          function sevBadgeClass(sev) {
            if (sev === 'CRITICAL') return 'badge-danger';
            if (sev === 'HIGH') return 'badge-warning text-dark';
            if (sev === 'MEDIUM') return 'badge-info';
            return 'badge-secondary';
          }

          function switchTab(tabName) {
            const btnFind = document.getElementById('tabBtnFindings');
            const btnInv = document.getElementById('tabBtnInventory');
            const paneFind = document.getElementById('tabFindingsPane');
            const paneInv = document.getElementById('tabInventoryPane');
            const showInv = tabName === 'inventory';
            btnFind.classList.toggle('active', !showInv);
            btnInv.classList.toggle('active', showInv);
            paneFind.classList.toggle('d-none', showInv);
            paneInv.classList.toggle('d-none', !showInv);
          }

          function showModal() {
            const el = document.getElementById('bugDetailModal');
            if (!el) return;
            if (el.classList.contains('show') && getComputedStyle(el).display !== 'none') {
              return;
            }
            el.style.removeProperty('display');
            el.style.removeProperty('background');
            el.removeAttribute('aria-hidden');
            el.setAttribute('aria-modal', 'true');

            if (window.bootstrap && window.bootstrap.Modal) {
              window.bootstrap.Modal.getOrCreateInstance(el).show();
            } else if (window.jQuery && typeof window.jQuery(el).modal === 'function') {
              window.jQuery(el).modal('show');
            } else {
              el.classList.add('show');
              el.style.display = 'block';
              el.style.background = 'rgba(0,0,0,0.5)';
              document.body.classList.add('modal-open');
              document.body.style.overflow = 'hidden';
            }
          }

          function hideModal() {
            const el = document.getElementById('bugDetailModal');
            if (!el) return;

            let handledByLib = false;
            if (window.bootstrap && window.bootstrap.Modal) {
              const inst = window.bootstrap.Modal.getInstance(el) || window.bootstrap.Modal.getOrCreateInstance(el);
              if (inst) {
                inst.hide();
                handledByLib = true;
              }
            } else if (window.jQuery && typeof window.jQuery(el).modal === 'function') {
              window.jQuery(el).modal('hide');
              handledByLib = true;
            }

            const forceCleanup = function () {
              el.classList.remove('show');
              el.style.display = 'none';
              el.style.removeProperty('background');
              el.setAttribute('aria-hidden', 'true');
              el.removeAttribute('aria-modal');
              document.querySelectorAll('.modal-backdrop').forEach(function (b) { b.remove(); });
              document.body.classList.remove('modal-open');
              document.body.style.removeProperty('overflow');
              document.body.style.removeProperty('padding-right');
            };

            if (handledByLib) {
              setTimeout(function () {
                if (el.classList.contains('show') || getComputedStyle(el).display !== 'none') {
                  forceCleanup();
                }
              }, 350);
            } else {
              forceCleanup();
            }
          }

          function populateFileFilterOptions() {
            const sel = document.getElementById('filterBugFile');
            if (!sel) return;
            const currentVal = sel.value || 'all';
            const filesMap = new Map();

            const inv = (currentScanMeta && Array.isArray(currentScanMeta.scanned_files))
              ? currentScanMeta.scanned_files
              : [];
            inv.forEach(function (item) {
              if (item && item.file) {
                filesMap.set(item.file, { lines: Number(item.lines || 0), count: 0 });
              }
            });

            allFindings.forEach(function (f) {
              if (!f.file_path) return;
              if (!filesMap.has(f.file_path)) {
                filesMap.set(f.file_path, { lines: 0, count: 0 });
              }
              if (f.status === 'open') {
                filesMap.get(f.file_path).count += 1;
              }
            });

            const sortedFiles = Array.from(filesMap.keys()).sort(function (a, b) {
              return a.localeCompare(b);
            });

            const opts = ['<option value="all">Semua File JS (' + sortedFiles.length + ')</option>'];
            sortedFiles.forEach(function (fp) {
              const meta = filesMap.get(fp);
              const label = meta.lines > 0
                ? fp + ' (' + meta.lines + ' baris • ' + meta.count + ' open)'
                : fp + ' (' + meta.count + ' open)';
              opts.push('<option value="' + esc(fp) + '">' + esc(label) + '</option>');
            });

            const optionsHtml = opts.join('');
            sel.innerHTML = optionsHtml;
            if (filesMap.has(currentVal)) {
              sel.value = currentVal;
            } else {
              sel.value = 'all';
            }
          }

          function refreshKpis() {
            const openItems = allFindings.filter(function (f) { return f.status === 'open'; });
            const critHigh = openItems.filter(function (f) { return f.severity === 'CRITICAL' || f.severity === 'HIGH'; }).length;
            const crossOpen = openItems.filter(function (f) { return f.domain === 'CROSS_FILE'; }).length;
            const xssSqli = openItems.filter(function (f) { return f.domain === 'XSS' || f.domain === 'SQLI'; }).length;
            const autoFixOpen = openItems.filter(function (f) { return f.auto_fixable; }).length;
            const totalFiles = currentScanMeta ? Number(currentScanMeta.total_files || 0) : 0;

            document.getElementById('kpiTotalFiles').textContent = totalFiles;
            document.getElementById('kpiOpenIssues').textContent = openItems.length;
            document.getElementById('kpiCritHigh').textContent = critHigh;
            document.getElementById('kpiXssSqliCross').textContent = xssSqli + ' / ' + crossOpen;
            document.getElementById('topAutoFixCount').textContent = autoFixOpen;
            document.getElementById('tabFindingsCount').textContent = openItems.length;
            document.getElementById('tabInventoryCount').textContent = totalFiles;
          }

          function renderInventoryTable() {
            const tbody = document.getElementById('inventoryTableBody');
            if (!tbody) return;
            const q = (document.getElementById('filterInvSearch').value || '').trim().toLowerCase();
            const inv = (currentScanMeta && Array.isArray(currentScanMeta.scanned_files))
              ? currentScanMeta.scanned_files
              : [];

            if (!inv.length) {
              const emptyMsg = currentScanMeta
                ? 'Belum ada detail inventaris file pada hasil scan lama. Klik Scan Ulang Semua File JS untuk memperbarui.'
                : 'Belum ada hasil scan tersimpan.';
              const emptyHtml = '<tr><td colspan="6" class="text-center text-muted py-4">' + esc(emptyMsg) + '</td></tr>';
              tbody.innerHTML = emptyHtml;
              return;
            }

            const openByFile = new Map();
            allFindings.forEach(function (f) {
              if (f.status === 'open') {
                openByFile.set(f.file_path, (openByFile.get(f.file_path) || 0) + 1);
              }
            });

            const filteredInv = inv.filter(function (item) {
              if (!q) return true;
              return String(item.file || '').toLowerCase().includes(q);
            });

            if (!filteredInv.length) {
              const noMatchHtml = '<tr><td colspan="6" class="text-center text-muted py-4">Tidak ada file yang cocok dengan pencarian.</td></tr>';
              tbody.innerHTML = noMatchHtml;
              return;
            }

            const rowsHtml = filteredInv.map(function (f) {
              const openCnt = openByFile.get(f.file) || 0;
              const st = String(f.status || 'OK');
              const stBadge = st === 'OK'
                ? '<span class="badge badge-success">OK</span>'
                : (st === 'UNREADABLE'
                  ? '<span class="badge badge-dark">UNREADABLE</span>'
                  : '<span class="badge ' + sevBadgeClass(st) + '">' + esc(st) + '</span>');
              const errHint = f.readError ? '<div class="small text-danger">' + esc(f.readError) + '</div>' : '';

              return (
                '<tr class="inv-file-row" data-action="filter-file" data-file="' + esc(f.file) + '">' +
                  '<td><code>' + esc(f.file) + '</code>' + errHint + '</td>' +
                  '<td class="text-right">' + Number(f.lines || 0).toLocaleString('id-ID') + '</td>' +
                  '<td class="text-right">' + (Number(f.sizeBytes || 0) / 1024).toFixed(1) + ' KB</td>' +
                  '<td class="text-center">' + stBadge + '</td>' +
                  '<td class="text-right font-weight-bold ' + (openCnt > 0 ? 'text-danger' : 'text-success') + '">' + openCnt + '</td>' +
                  '<td class="text-right text-muted">' + Number(f.issueCount || 0) + '</td>' +
                '</tr>'
              );
            }).join('');

            tbody.innerHTML = rowsHtml;
          }

          function renderFindingsTable() {
            const st = document.getElementById('filterBugStatus').value;
            const dom = document.getElementById('filterBugDomain').value;
            const sev = document.getElementById('filterBugSeverity').value;
            const mode = document.getElementById('filterBugMode').value;
            const fileFilter = document.getElementById('filterBugFile').value;
            const q = document.getElementById('filterBugSearch').value.trim().toLowerCase();

            const filtered = allFindings.filter(function (f) {
              if (st !== 'all' && f.status !== st) return false;
              if (dom !== 'all' && f.domain !== dom) return false;
              if (sev !== 'all' && f.severity !== sev) return false;
              if (mode === '1' && !f.auto_fixable) return false;
              if (mode === '0' && f.auto_fixable) return false;
              if (fileFilter !== 'all' && f.file_path !== fileFilter) return false;
              if (q) {
                const hay = [f.file_path, f.rule_id, f.domain, f.message, f.category, (f.related_files || []).join(' ')].join(' ').toLowerCase();
                if (!hay.includes(q)) return false;
              }
              return true;
            });

            const tbody = document.getElementById('bugTableBody');
            if (!tbody) return;
            refreshKpis();
            document.getElementById('visibleIssueCount').textContent = filtered.length;

            if (!filtered.length) {
              const msg = allFindings.length === 0
                ? 'Belum ada data bug tersimpan. Klik Scan Ulang Semua File JS untuk memeriksa aplikasi.'
                : 'Tidak ada temuan yang cocok dengan filter saat ini.';
              const emptyHtml = '<tr><td colspan="5" class="text-center text-muted py-4">' + esc(msg) + '</td></tr>';
              tbody.innerHTML = emptyHtml;
              return;
            }

            const rowsHtml = filtered.map(function (f) {
              const relList = Array.isArray(f.related_files) && f.related_files.length
                ? '<div class="small text-info mt-1"><i class="fas fa-link mr-1"></i>' + esc(f.related_files.slice(0, 3).join(', ')) + '</div>'
                : '';
              const statusBadge = f.status === 'resolved'
                ? '<span class="badge badge-success">Selesai</span>'
                : (f.status === 'ignored' ? '<span class="badge badge-secondary">Diabaikan</span>' : '<span class="badge badge-primary">Open</span>');
              const modeBadge = f.auto_fixable
                ? '<div class="mt-1"><span class="badge badge-success">Siap Tanpa-AI</span></div>'
                : '';
              const aiBadge = (f.ai_analysis || f.ai_after_code)
                ? '<div class="mt-1"><span class="badge badge-info"><i class="fas fa-robot mr-1"></i>AI Ready</span></div>'
                : '';
              const rowCls = f.status === 'resolved' ? 'bug-row-resolved' : (f.status === 'ignored' ? 'bug-row-ignored' : '');
              const ruleFixBtn = (!SCANNER_OFFLINE_MODE && f.status === 'open' && f.auto_fixable)
                ? '<button type="button" class="btn btn-xs btn-outline-success mr-1" data-action="rule-fix" data-id="' + Number(f.id) + '" title="' + esc(f.auto_fix_note) + '">Fix</button>'
                : '';

              return (
                '<tr class="' + rowCls + '">' +
                  '<td>' +
                    '<span class="badge ' + sevBadgeClass(f.severity) + '">' + esc(f.severity) + '</span>' +
                    '<div class="small font-weight-bold mt-1">' + esc(f.rule_id) + '</div>' +
                    '<span class="badge badge-light border small">' + esc(DOMAIN_LABELS[f.domain] || f.domain) + '</span>' +
                  '</td>' +
                  '<td>' +
                    '<div><code>' + esc(f.file_path) + ':' + Number(f.line_no || 1) + '</code></div>' +
                    relList +
                  '</td>' +
                  '<td>' +
                    '<div class="small font-weight-bold">' + esc(f.message) + '</div>' +
                    '<div class="small text-muted mt-1">' + esc(f.fix_hint) + '</div>' +
                  '</td>' +
                  '<td>' + statusBadge + modeBadge + aiBadge + '</td>' +
                  '<td class="text-right text-nowrap">' +
                    ruleFixBtn +
                    '<button type="button" class="btn btn-xs btn-primary font-weight-bold" data-action="detail" data-id="' + Number(f.id) + '"><i class="fas fa-robot mr-1"></i>Detail / AI</button>' +
                  '</td>' +
                '</tr>'
              );
            }).join('');

            tbody.innerHTML = rowsHtml;
          }

          function openFindingModal(id, shouldShow) {
            const showPopup = shouldShow !== false;
            const f = allFindings.find(function (x) { return Number(x.id) === Number(id); });
            if (!f) return;
            activeFindingId = f.id;

            document.getElementById('modalBugTitle').textContent = f.rule_id + ' — ' + f.file_path + ':' + f.line_no;
            const badgesHtml =
              '<span class="badge ' + sevBadgeClass(f.severity) + '">' + esc(f.severity) + '</span>' +
              '<span class="badge badge-info">' + esc(DOMAIN_LABELS[f.domain] || f.domain) + '</span>' +
              '<span class="badge badge-light border">' + esc(f.category) + '</span>' +
              (f.auto_fixable ? '<span class="badge badge-success">Siap Tanpa-AI</span>' : '<span class="badge badge-secondary">Non-Rule</span>');
            document.getElementById('modalBugBadges').innerHTML = badgesHtml;

            document.getElementById('modalBugMessage').textContent = f.message;
            document.getElementById('modalBugHint').textContent = f.fix_hint || '-';
            document.getElementById('modalBugSnippet').textContent = f.code_snippet || '(Tidak ada cuplikan kode)';

            const relWrap = document.getElementById('modalBugRelatedWrap');
            const relEl = document.getElementById('modalBugRelated');
            if (Array.isArray(f.related_files) && f.related_files.length) {
              relEl.textContent = f.related_files.join(', ');
              relWrap.classList.remove('d-none');
            } else {
              relWrap.classList.add('d-none');
            }

            const backupWrap = document.getElementById('modalBugBackupWrap');
            const backupEl = document.getElementById('modalBugBackup');
            if (f.backup_path) {
              backupEl.textContent = f.backup_path;
              backupWrap.classList.remove('d-none');
            } else {
              backupWrap.classList.add('d-none');
            }

            // Cara 1: Tanpa AI (catatan + pratinjau diff Sebelum vs Sesudah)
            const ruleNoteEl = document.getElementById('modalRuleNoteText');
            const ruleBtn = document.getElementById('btnRuleAutoFixModal');
            const rulePrevWrap = document.getElementById('modalRulePreviewWrap');
            if (f.auto_fixable) {
              ruleNoteEl.textContent = f.auto_fix_note || 'Siap diperbaiki otomatis tanpa AI.';
              ruleBtn.classList.toggle('d-none', SCANNER_OFFLINE_MODE || f.status !== 'open');
              if (f.auto_fix_preview && (f.auto_fix_preview.before || f.auto_fix_preview.after)) {
                document.getElementById('modalRuleBeforeCode').textContent = f.auto_fix_preview.before || '';
                document.getElementById('modalRuleAfterCode').textContent = f.auto_fix_preview.after || '';
                rulePrevWrap.classList.remove('d-none');
              } else {
                rulePrevWrap.classList.add('d-none');
              }
            } else {
              ruleNoteEl.textContent = f.auto_fix_note || 'Tidak tersedia patch statis; gunakan Rekomendasi AI di bawah.';
              ruleBtn.classList.add('d-none');
              rulePrevWrap.classList.add('d-none');
            }

            document.getElementById('btnMarkResolvedModal').classList.toggle('d-none', f.status === 'resolved');
            document.getElementById('btnMarkIgnoredModal').classList.toggle('d-none', f.status === 'ignored');
            document.getElementById('btnReopenModal').classList.toggle('d-none', f.status === 'open');

            const aiPanel = document.getElementById('modalAiResultPanel');
            const aiMeta = document.getElementById('modalAiMetaText');
            const askBtn = document.getElementById('btnAskAiFix');
            const warnEl = document.getElementById('modalAiSyntaxWarn');
            warnEl.textContent = '';
            warnEl.classList.add('d-none');

            if (f.ai_analysis || f.ai_after_code) {
              const synLabel = f.ai_syntax_valid === false
                ? ' • Sintaks Perlu Dicek'
                : (f.ai_syntax_valid === true ? ' • V8 Sintaks Valid' : '');
              aiMeta.textContent = 'Provider: ' + (f.ai_provider || '-') + ' • Confidence: ' + (f.ai_confidence || 'HIGH') + synLabel;
              askBtn.innerHTML = '<i class="fas fa-redo mr-1"></i> Minta Ulang AI';
              document.getElementById('modalAiAnalysis').textContent = f.ai_analysis || '-';
              document.getElementById('modalAiLineRange').textContent = 'Baris ' + (f.ai_start_line || f.line_no) + '–' + (f.ai_end_line || f.line_no);
              document.getElementById('modalAiBeforeBox').value = f.ai_before_code || '';
              document.getElementById('modalAiAfterBox').value = f.ai_after_code || '';
              if (f.ai_syntax_warning) {
                warnEl.textContent = f.ai_syntax_warning;
                warnEl.classList.remove('d-none');
              }
              aiPanel.classList.remove('d-none');
            } else {
              aiMeta.textContent = SCANNER_AI_INFO.available
                ? 'Belum pernah meminta rekomendasi AI untuk temuan ini.'
                : ('AI nonaktif: ' + (SCANNER_AI_INFO.reason || 'Periksa menu Pengaturan AI.'));
              askBtn.innerHTML = '<i class="fas fa-magic mr-1"></i> Minta Rekomendasi AI';
              document.getElementById('modalAiAnalysis').textContent = '';
              document.getElementById('modalAiBeforeBox').value = '';
              document.getElementById('modalAiAfterBox').value = '';
              aiPanel.classList.add('d-none');
            }

            if (showPopup) showModal();
          }

          async function postJson(url, payload) {
            const sep = url.includes('?') ? '&' : '?';
            const fullUrl = url + sep + '_csrf=' + encodeURIComponent(SCANNER_CSRF);
            const resp = await fetch(fullUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-CSRF-Token': SCANNER_CSRF
              },
              body: JSON.stringify(payload || {})
            });
            const rawText = await resp.text();
            let data = null;
            try {
              data = JSON.parse(rawText);
            } catch (_) {
              const snippet = rawText.replace(/<[^>]*>/g, '').trim().slice(0, 220);
              throw new Error(snippet || ('HTTP ' + resp.status + ' (respons bukan JSON)'));
            }
            if (!resp.ok || !data.ok) {
              throw new Error(data.error || ('HTTP ' + resp.status));
            }
            return data;
          }

          async function runFullScan() {
            if (SCANNER_OFFLINE_MODE) {
              window.location.href = SCANNER_BASE_PATH + '/admin/bug-scanner?t=' + Date.now();
              return;
            }
            if (allFindings.length > 0 && !confirm('Jalankan scan ulang seluruh file JS? Hasil scan sebelumnya akan diperbarui (rekomendasi AI pada kode yang belum berubah tetap disimpan).')) {
              return;
            }
            const btn = document.getElementById('btnRunRescan');
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Memindai...';
            try {
              const d = await postJson(SCANNER_BASE_PATH + '/admin/bug-scanner/scan', {});
              allFindings = Array.isArray(d.findings) ? d.findings : [];
              currentScanMeta = d.meta || null;
              if (currentScanMeta) {
                const dtText = currentScanMeta.scanned_at
                  ? new Date(currentScanMeta.scanned_at).toLocaleString('id-ID')
                  : '-';
                document.getElementById('scanMetaSubtitle').textContent =
                  'Scan terakhir: ' + dtText +
                  ' • ' + (currentScanMeta.readable_files || currentScanMeta.total_files) + '/' + currentScanMeta.total_files +
                  ' file (' + Number(currentScanMeta.total_lines || 0).toLocaleString('id-ID') + ' baris, ' +
                  Number(currentScanMeta.dependency_edges || 0) + ' relasi require) • ' +
                  Number(currentScanMeta.duration_ms || 0) + ' ms';
                const expBtn = document.getElementById('btnExportJson');
                if (expBtn) expBtn.classList.remove('disabled');
              }
              populateFileFilterOptions();
              renderFindingsTable();
              renderInventoryTable();
              btn.innerHTML = '<i class="fas fa-sync-alt mr-1"></i> Scan Ulang Semua File JS';
              alert('Scan selesai: ' + allFindings.length + ' temuan disimpan ke tabel app_bug_findings.');
            } catch (err) {
              btn.innerHTML = origHtml;
              alert('Gagal scan: ' + err.message);
            } finally {
              btn.disabled = false;
            }
          }

          async function requestAiFix() {
            if (!activeFindingId || SCANNER_OFFLINE_MODE) return;
            const targetId = activeFindingId;
            const provSel = document.getElementById('modalAiProviderSelect');
            const providerId = provSel ? provSel.value : '';
            const btn = document.getElementById('btnAskAiFix');
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Menganalisis via AI...';
            try {
              const d = await postJson(SCANNER_BASE_PATH + '/admin/bug-scanner/ai-recommend', {
                id: targetId,
                providerId: providerId
              });
              const idx = allFindings.findIndex(function (x) { return Number(x.id) === Number(targetId); });
              if (idx !== -1) {
                allFindings[idx] = Object.assign({}, allFindings[idx], d.finding, {
                  ai_syntax_valid: typeof d.syntaxValid === 'boolean' ? d.syntaxValid : undefined,
                  ai_syntax_warning: d.syntaxWarning || ''
                });
              }
              if (Number(activeFindingId) === Number(targetId)) {
                openFindingModal(targetId, false);
              } else {
                btn.innerHTML = origHtml;
              }
              renderFindingsTable();
            } catch (err) {
              btn.innerHTML = origHtml;
              alert('Gagal meminta rekomendasi AI: ' + err.message);
            } finally {
              btn.disabled = false;
            }
          }

          async function applyAiFix() {
            if (SCANNER_OFFLINE_MODE) return;
            const f = allFindings.find(function (x) { return Number(x.id) === Number(activeFindingId); });
            if (!f) return;
            const replacementCode = document.getElementById('modalAiAfterBox').value;
            if (!replacementCode.trim()) {
              alert('Kode perbaikan AI masih kosong. Silakan minta rekomendasi AI atau isi kode perbaikan terlebih dahulu.');
              return;
            }
            if (!confirm('Terapkan kode perbaikan AI ke "' + f.file_path + '"? Backup otomatis akan dibuat di folder backups/.')) return;
            const btn = document.getElementById('btnApplyAiPatch');
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Menyimpan...';
            try {
              const d = await postJson(SCANNER_BASE_PATH + '/admin/bug-scanner/ai-apply', {
                id: f.id,
                startLine: f.ai_start_line || f.line_no,
                endLine: f.ai_end_line || f.line_no,
                expectedBefore: document.getElementById('modalAiBeforeBox').value,
                replacementCode: replacementCode
              });
              f.status = 'resolved';
              f.backup_path = d.backupRelativePath || '';
              f.ai_after_code = replacementCode;
              renderFindingsTable();
              renderInventoryTable();
              if (Number(activeFindingId) === Number(f.id)) openFindingModal(f.id, false);
              alert('Berhasil diterapkan! Backup tersimpan di: ' + (d.backupRelativePath || '-') + (d.requiresRestart ? '\\nCatatan: restart server.js agar perubahan aktif.' : ''));
            } catch (err) {
              alert('Gagal menerapkan patch AI: ' + err.message);
            } finally {
              btn.disabled = false;
              btn.innerHTML = origHtml;
            }
          }

          async function applyRuleFix(id) {
            if (SCANNER_OFFLINE_MODE) return;
            const f = allFindings.find(function (x) { return Number(x.id) === Number(id); });
            if (!f) return;
            if (!confirm('Jalankan auto-fix tanpa AI untuk ' + f.rule_id + ' pada "' + f.file_path + ':' + f.line_no + '"? Backup otomatis akan dibuat.')) return;
            try {
              const d = await postJson(SCANNER_BASE_PATH + '/admin/bug-scanner/fix-single', { id: f.id });
              f.status = 'resolved';
              f.backup_path = d.backupRelativePath || '';
              renderFindingsTable();
              renderInventoryTable();
              if (Number(activeFindingId) === Number(f.id)) openFindingModal(f.id, false);
              alert('Auto-fix selesai! Backup: ' + (d.backupRelativePath || '-') + (d.requiresRestart ? '\\nCatatan: restart server.js agar perubahan aktif.' : ''));
            } catch (err) {
              alert('Gagal auto-fix: ' + err.message);
            }
          }

          async function updateFindingStatus(id, nextStatus) {
            if (SCANNER_OFFLINE_MODE) return;
            try {
              await postJson(SCANNER_BASE_PATH + '/admin/bug-scanner/update-status', { id: id, status: nextStatus });
              const f = allFindings.find(function (x) { return Number(x.id) === Number(id); });
              if (f) f.status = nextStatus;
              renderFindingsTable();
              renderInventoryTable();
              if (Number(activeFindingId) === Number(id)) openFindingModal(id, false);
            } catch (err) {
              alert('Gagal mengubah status: ' + err.message);
            }
          }

          function resetAllFilters() {
            document.getElementById('filterBugStatus').value = SCANNER_OFFLINE_MODE ? 'all' : 'open';
            document.getElementById('filterBugDomain').value = 'all';
            document.getElementById('filterBugSeverity').value = 'all';
            document.getElementById('filterBugMode').value = 'all';
            document.getElementById('filterBugFile').value = 'all';
            document.getElementById('filterBugSearch').value = '';
            renderFindingsTable();
          }

          // Sinkronisasi dropdown Provider AI (Bar atas <-> Modal)
          const topProvSel = document.getElementById('topAiProviderSelect');
          const modalProvSel = document.getElementById('modalAiProviderSelect');
          if (topProvSel && modalProvSel) {
            topProvSel.addEventListener('change', function () {
              modalProvSel.value = topProvSel.value;
            });
            modalProvSel.addEventListener('change', function () {
              topProvSel.value = modalProvSel.value;
            });
          }

          document.getElementById('tabBtnFindings').addEventListener('click', function (ev) {
            ev.preventDefault();
            switchTab('findings');
          });
          document.getElementById('tabBtnInventory').addEventListener('click', function (ev) {
            ev.preventDefault();
            switchTab('inventory');
          });

          document.getElementById('kpiCardFiles').addEventListener('click', function () {
            switchTab('inventory');
          });
          document.getElementById('kpiCardOpen').addEventListener('click', function () {
            switchTab('findings');
            resetAllFilters();
          });
          document.getElementById('kpiCardCritHigh').addEventListener('click', function () {
            switchTab('findings');
            document.getElementById('filterBugSeverity').value = 'CRITICAL';
            renderFindingsTable();
          });
          document.getElementById('kpiCardCross').addEventListener('click', function () {
            switchTab('findings');
            const domEl = document.getElementById('filterBugDomain');
            domEl.value = domEl.value === 'CROSS_FILE' ? 'all' : 'CROSS_FILE';
            renderFindingsTable();
          });

          document.getElementById('btnRunRescan').addEventListener('click', runFullScan);
          document.getElementById('btnResetFilters').addEventListener('click', resetAllFilters);
          document.getElementById('btnAskAiFix').addEventListener('click', requestAiFix);
          document.getElementById('btnApplyAiPatch').addEventListener('click', applyAiFix);
          document.getElementById('btnRuleAutoFixModal').addEventListener('click', function () {
            if (activeFindingId) applyRuleFix(activeFindingId);
          });
          document.getElementById('btnMarkResolvedModal').addEventListener('click', function () {
            if (activeFindingId) updateFindingStatus(activeFindingId, 'resolved');
          });
          document.getElementById('btnMarkIgnoredModal').addEventListener('click', function () {
            if (activeFindingId) updateFindingStatus(activeFindingId, 'ignored');
          });
          document.getElementById('btnReopenModal').addEventListener('click', function () {
            if (activeFindingId) updateFindingStatus(activeFindingId, 'open');
          });

          ['filterBugStatus', 'filterBugDomain', 'filterBugSeverity', 'filterBugMode', 'filterBugFile'].forEach(function (elId) {
            document.getElementById(elId).addEventListener('change', renderFindingsTable);
          });
          document.getElementById('filterBugSearch').addEventListener('input', renderFindingsTable);
          document.getElementById('filterInvSearch').addEventListener('input', renderInventoryTable);

          document.getElementById('bugTableBody').addEventListener('click', function (ev) {
            const btn = ev.target.closest('button[data-action]');
            if (!btn) return;
            const action = btn.getAttribute('data-action');
            const id = Number(btn.getAttribute('data-id') || 0);
            if (action === 'detail') openFindingModal(id, true);
            else if (action === 'rule-fix') applyRuleFix(id);
          });

          document.getElementById('inventoryTableBody').addEventListener('click', function (ev) {
            const row = ev.target.closest('tr[data-action="filter-file"]');
            if (!row) return;
            const targetFile = row.getAttribute('data-file') || 'all';
            document.getElementById('filterBugStatus').value = 'all';
            document.getElementById('filterBugFile').value = targetFile;
            switchTab('findings');
            renderFindingsTable();
          });

          const bugModalEl = document.getElementById('bugDetailModal');
          if (bugModalEl) {
            bugModalEl.addEventListener('click', function (ev) {
              if (ev.target.closest('[data-close-modal="bugDetailModal"]') || ev.target === bugModalEl) {
                hideModal();
              }
            });
          }

          document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape' && bugModalEl && (bugModalEl.classList.contains('show') || bugModalEl.style.display === 'block')) {
              hideModal();
            }
          });

          populateFileFilterOptions();
          renderFindingsTable();
          renderInventoryTable();
        <\/script>
      `;

      return renderPage(req, res, {
        activeMenu: 'bug-scanner',
        pageTitle: 'Audit Bug & Keamanan JS',
        csrfToken,
        flash,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat halaman Audit Bug JS: ' + escapeHtml(err.message));
    }
  });

  // --------------------------------------------------------------------------
  // 2. SCAN ULANG SELURUH FILE JS DAN SIMPAN KE TABEL MYSQL
  // --------------------------------------------------------------------------
  app.post(`${BASE_PATH}/admin/bug-scanner/scan`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return res.status(503).json({ ok: false, error: 'Database MySQL sedang offline.' });
      }
      const engine = getPreflightEngine();
      if (typeof engine.runPreflightAudit !== 'function') {
        return res.status(500).json({ ok: false, error: 'Fungsi runPreflightAudit() tidak ditemukan di tools/preflight_check.js.' });
      }
      await ensureBugScannerSchema(db);

      const [prevRows] = await db.query(
        `SELECT rule_id, file_path, line_no, code_snippet, status,
                ai_provider, ai_analysis, ai_start_line, ai_end_line,
                ai_before_code, ai_after_code, ai_confidence, ai_generated_at
         FROM app_bug_findings WHERE rule_id <> ?`,
        ['__SCAN_META__']
      );
      const prevCache = new Map();
      for (const r of prevRows) {
        prevCache.set(`${r.rule_id}::${r.file_path}::${r.line_no}`, r);
      }

      const report = engine.runPreflightAudit();
      const summary = report.summary || {};
      const scanId = `SCAN_${Date.now()}`;
      const scannedAt = new Date();
      const scannedBy = String(req.session?.user?.username || 'admin').slice(0, 100);
      const engineVersion = String(report.engineVersion || 'unknown').slice(0, 64);

      const metaExtra = JSON.stringify({
        readableFilesCount: Number(report.readableFilesCount || 0),
        cleanFilesCount: Number(summary.cleanFilesCount || 0),
        unreadableFilesCount: Number(summary.unreadableFilesCount || 0),
        dependencyEdgesCount: Number(report.dependencyEdgesCount || 0),
        byDomain: summary.byDomain || {},
        autoFixableCount: Number(summary.autoFixableCount || 0)
      });

      const scannedFilesJson = JSON.stringify(Array.isArray(report.scannedFiles) ? report.scannedFiles : []);

      // Urutan 29 kolom tepat sesuai INSERT di bawah
      const metaRow = [
        scanId,
        scannedAt,
        scannedBy,
        engineVersion,
        Number(report.scannedFilesCount || 0),
        Number(report.totalLinesScanned || 0),
        Number(report.durationMs || 0),
        '__SCAN_META__',
        'META',
        'LOW',
        'SCAN_SUMMARY',
        '*',
        0,
        null,
        metaExtra,
        null,
        scannedFilesJson,
        'resolved',
        0,
        null,
        null,
        null, null, null, null, null, null, null, null
      ];

      const issuesList = Array.isArray(report.issues) ? report.issues : [];
      const findingValues = issuesList.map((iss) => {
        const prev = prevCache.get(`${iss.ruleId}::${iss.file}::${iss.line}`);
        const keepAi =
          prev &&
          (prev.ai_analysis || prev.ai_after_code) &&
          String(prev.code_snippet || '') === String(iss.snippet || '');
        const keepIgnored = prev && prev.status === 'ignored';

        return [
          scanId,
          scannedAt,
          scannedBy,
          engineVersion,
          Number(report.scannedFilesCount || 0),
          Number(report.totalLinesScanned || 0),
          Number(report.durationMs || 0),
          String(iss.ruleId || 'BUG-000').slice(0, 32),
          String(iss.domain || 'CODE_BUG').slice(0, 32),
          String(iss.severity || 'MEDIUM').slice(0, 16),
          String(iss.category || 'GENERAL').slice(0, 64),
          String(iss.file || '').slice(0, 255),
          Number(iss.line || 1),
          JSON.stringify(Array.isArray(iss.relatedFiles) ? iss.relatedFiles : []),
          String(iss.message || ''),
          iss.fixHint || null,
          iss.snippet || null,
          keepIgnored ? 'ignored' : 'open',
          iss.autoFixable ? 1 : 0,
          iss.autoFixNote || null,
          iss.fixPreview ? JSON.stringify(iss.fixPreview) : null,
          keepAi ? prev.ai_provider : null,
          keepAi ? prev.ai_analysis : null,
          keepAi ? prev.ai_start_line : null,
          keepAi ? prev.ai_end_line : null,
          keepAi ? prev.ai_before_code : null,
          keepAi ? prev.ai_after_code : null,
          keepAi ? prev.ai_confidence : null,
          keepAi ? prev.ai_generated_at : null
        ];
      });

      const insertSql = `
        INSERT INTO app_bug_findings (
          scan_id, scanned_at, scanned_by, engine_version, total_files, total_lines, duration_ms,
          rule_id, domain, severity, category, file_path, line_no, related_files,
          message, fix_hint, code_snippet, status, auto_fixable, auto_fix_note, auto_fix_preview,
          ai_provider, ai_analysis, ai_start_line, ai_end_line, ai_before_code, ai_after_code, ai_confidence, ai_generated_at
        ) VALUES ?
      `;

      const conn = typeof db.getConnection === 'function' ? await db.getConnection() : null;
      if (conn) {
        try {
          await conn.beginTransaction();
          await conn.query('DELETE FROM app_bug_findings');
          await conn.query(insertSql, [[metaRow, ...findingValues]]);
          await conn.commit();
        } catch (txErr) {
          await conn.rollback();
          throw txErr;
        } finally {
          conn.release();
        }
      } else {
        await db.query('DELETE FROM app_bug_findings');
        await db.query(insertSql, [[metaRow, ...findingValues]]);
      }

      await safeLogAdmin(
        req,
        'BUG_SCANNER_SCAN',
        `Scan selesai: ${report.scannedFilesCount} file, ${issuesList.length} temuan (${report.durationMs}ms)`
      );

      const fresh = await loadLatestScanFromDb(db);
      return res.json({ ok: true, meta: fresh.meta, findings: fresh.findings });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 3. MINTA REKOMENDASI PERBAIKAN MENGGUNAKAN AI SISTEM (TERSIMPAN KE DB)
  // --------------------------------------------------------------------------
  app.post(`${BASE_PATH}/admin/bug-scanner/ai-recommend`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return res.status(503).json({ ok: false, error: 'Database MySQL sedang offline.' });
      }
      const engine = getPreflightEngine();
      if (typeof engine.generateAiFixRecommendation !== 'function') {
        return res.status(500).json({
          ok: false,
          error: 'Fungsi generateAiFixRecommendation() tidak tersedia di tools/preflight_check.js.'
        });
      }
      await ensureBugScannerSchema(db);
      const id = Number(req.body?.id || 0);
      if (!id) return res.status(400).json({ ok: false, error: 'ID temuan wajib diisi.' });

      const [rows] = await db.query(
        'SELECT * FROM app_bug_findings WHERE id = ? AND rule_id <> ? LIMIT 1',
        [id, '__SCAN_META__']
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Temuan tidak ditemukan.' });
      const row = rows[0];

      const aiRes = await engine.generateAiFixRecommendation({
        db,
        getGeminiRag,
        file: row.file_path,
        line: row.line_no,
        ruleId: row.rule_id,
        domain: row.domain,
        severity: row.severity,
        message: row.message,
        fixHint: row.fix_hint,
        relatedFiles: safeJsonParse(row.related_files, []),
        providerId: req.body?.providerId || undefined
      });

      const safeProvider = String(aiRes.aiProvider || '').slice(0, 120);
      const safeConfidence = String(aiRes.confidence || 'HIGH').slice(0, 20);
      const safeAnalysis = String(aiRes.analysis || '');
      const safeBefore = String(aiRes.beforeSnippet || '');
      const safeAfter = String(aiRes.afterSnippet || '');
      const safeStart = Number(aiRes.startLine || row.line_no);
      const safeEnd = Number(aiRes.endLine || row.line_no);

      await db.query(
        `UPDATE app_bug_findings
         SET ai_provider = ?, ai_analysis = ?, ai_start_line = ?, ai_end_line = ?,
             ai_before_code = ?, ai_after_code = ?, ai_confidence = ?, ai_generated_at = NOW()
         WHERE id = ?`,
        [safeProvider, safeAnalysis, safeStart, safeEnd, safeBefore, safeAfter, safeConfidence, id]
      );

      return res.json({
        ok: true,
        syntaxValid: Boolean(aiRes.syntaxValid),
        syntaxWarning: aiRes.syntaxWarning || '',
        attemptsUsed: Number(aiRes.attemptsUsed || 1),
        finding: {
          ai_provider: safeProvider,
          ai_analysis: safeAnalysis,
          ai_start_line: safeStart,
          ai_end_line: safeEnd,
          ai_before_code: safeBefore,
          ai_after_code: safeAfter,
          ai_confidence: safeConfidence
        }
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 4. TERAPKAN PATCH AI (AUTO-BACKUP + VERIFIKASI SINTAKS + AUDIT LOG)
  // --------------------------------------------------------------------------
  app.post(`${BASE_PATH}/admin/bug-scanner/ai-apply`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return res.status(503).json({ ok: false, error: 'Database MySQL sedang offline.' });
      }
      const engine = getPreflightEngine();
      if (typeof engine.applyAiRecommendedFix !== 'function') {
        return res.status(500).json({
          ok: false,
          error: 'Fungsi applyAiRecommendedFix() tidak tersedia di tools/preflight_check.js.'
        });
      }
      await ensureBugScannerSchema(db);
      const id = Number(req.body?.id || 0);
      if (!id) return res.status(400).json({ ok: false, error: 'ID temuan wajib diisi.' });

      const [rows] = await db.query(
        'SELECT * FROM app_bug_findings WHERE id = ? AND rule_id <> ? LIMIT 1',
        [id, '__SCAN_META__']
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Temuan tidak ditemukan.' });
      const row = rows[0];

      const applyRes = engine.applyAiRecommendedFix({
        file: row.file_path,
        startLine: req.body?.startLine,
        endLine: req.body?.endLine,
        expectedBefore: req.body?.expectedBefore,
        replacementCode: req.body?.replacementCode
      });

      const resolvedBy = String(req.session?.user?.username || 'admin').slice(0, 100);
      const safeBackupPath = String(applyRes.backupRelativePath || '').slice(0, 255);
      await db.query(
        `UPDATE app_bug_findings
         SET status = 'resolved', resolved_at = NOW(), resolved_by = ?, backup_path = ?, ai_after_code = ?
         WHERE id = ?`,
        [resolvedBy, safeBackupPath, String(req.body?.replacementCode || ''), id]
      );

      await safeLogAdmin(
        req,
        'BUG_SCANNER_FIX_AI',
        `Terapkan patch AI [${row.rule_id}] pada ${applyRes.file}:${applyRes.startLine}-${applyRes.endLine}`
      );

      return res.json({ ok: true, ...applyRes });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 5. AUTO-FIX TANPA AI (ATURAN STATIS + AUTO-BACKUP + AUDIT LOG)
  // --------------------------------------------------------------------------
  app.post(`${BASE_PATH}/admin/bug-scanner/fix-single`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return res.status(503).json({ ok: false, error: 'Database MySQL sedang offline.' });
      }
      const engine = getPreflightEngine();
      if (typeof engine.applySingleIssueFix !== 'function') {
        return res.status(500).json({
          ok: false,
          error: 'Fungsi applySingleIssueFix() tidak tersedia di tools/preflight_check.js.'
        });
      }
      await ensureBugScannerSchema(db);
      const id = Number(req.body?.id || 0);
      if (!id) return res.status(400).json({ ok: false, error: 'ID temuan wajib diisi.' });

      const [rows] = await db.query(
        'SELECT * FROM app_bug_findings WHERE id = ? AND rule_id <> ? LIMIT 1',
        [id, '__SCAN_META__']
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Temuan tidak ditemukan.' });
      const row = rows[0];

      const fixRes = engine.applySingleIssueFix({
        file: row.file_path,
        line: row.line_no,
        ruleId: row.rule_id
      });

      const resolvedBy = String(req.session?.user?.username || 'admin').slice(0, 100);
      const safeBackupPath = String(fixRes.backupRelativePath || '').slice(0, 255);
      await db.query(
        `UPDATE app_bug_findings
         SET status = 'resolved', resolved_at = NOW(), resolved_by = ?, backup_path = ?
         WHERE id = ?`,
        [resolvedBy, safeBackupPath, id]
      );

      await safeLogAdmin(
        req,
        'BUG_SCANNER_FIX_NO_AI',
        `Auto-fix tanpa AI [${fixRes.ruleId}] pada ${fixRes.file}:${fixRes.line}`
      );

      return res.json({ ok: true, ...fixRes });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 6. UPDATE STATUS MANUAL (OPEN / RESOLVED / IGNORED)
  // --------------------------------------------------------------------------
  app.post(`${BASE_PATH}/admin/bug-scanner/update-status`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return res.status(503).json({ ok: false, error: 'Database MySQL sedang offline.' });
      }
      await ensureBugScannerSchema(db);
      const id = Number(req.body?.id || 0);
      const status = String(req.body?.status || '').trim();
      const allowed = new Set(['open', 'resolved', 'ignored']);
      if (!id || !allowed.has(status)) {
        return res.status(400).json({ ok: false, error: 'Parameter id atau status tidak valid.' });
      }

      const username = String(req.session?.user?.username || 'admin').slice(0, 100);
      if (status === 'resolved') {
        await db.query(
          'UPDATE app_bug_findings SET status = ?, resolved_at = NOW(), resolved_by = ? WHERE id = ? AND rule_id <> ?',
          [status, username, id, '__SCAN_META__']
        );
      } else {
        await db.query(
          'UPDATE app_bug_findings SET status = ?, resolved_at = NULL, resolved_by = NULL WHERE id = ? AND rule_id <> ?',
          [status, id, '__SCAN_META__']
        );
      }

      await safeLogAdmin(req, 'BUG_SCANNER_STATUS', `Status temuan #${id} diubah menjadi ${status}`);
      return res.json({ ok: true, id, status });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 7. EXPORT HASIL SCAN KE FILE JSON (DB ATAU LIVE READ-ONLY SAAT OFFLINE)
  // --------------------------------------------------------------------------
  app.get(`${BASE_PATH}/admin/bug-scanner/export-json`, adminSession, onlyAdmin, async (req, res) => {
    try {
      const data = isDbOnline()
        ? await loadLatestScanFromDb(db)
        : buildOfflineReportSnapshot();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="laporan-bug-js-${Date.now()}.json"`);
      return res.send(JSON.stringify(data, null, 2));
    } catch (err) {
      return res.status(500).send('Gagal export laporan: ' + escapeHtml(err.message));
    }
  });

  // --------------------------------------------------------------------------
  // 8. REDIRECT & KOMPATIBILITAS ENDPOINT LAMA (/admin/preflight)
  // --------------------------------------------------------------------------
  app.get(`${BASE_PATH}/admin/preflight`, adminSession, onlyAdmin, (req, res) => {
    return res.redirect(302, `${BASE_PATH}/admin/bug-scanner`);
  });

  app.get(`${BASE_PATH}/admin/preflight/export.json`, adminSession, onlyAdmin, (req, res) => {
    return res.redirect(302, `${BASE_PATH}/admin/bug-scanner/export-json`);
  });

  app.post(`${BASE_PATH}/admin/preflight/run`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    try {
      const report = getPreflightEngine().runPreflightAudit();
      return res.json({ ok: true, report });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
};

module.exports.ensureBugScannerSchema = ensureBugScannerSchema;