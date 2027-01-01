'use strict';

const path = require('path');
const fs = require('fs');
const specialMenuManager = require('../modules/special_menu_manager');
const chatRealtime = require('../modules/chat_realtime');
const fastEmbedLocal = require('../modules/fastembed_local');

module.exports = function registerAdminChatbotRoutes(app, ctx) {
  const {
    db,
    BASE_PATH = '/wa-api',
    PDF_DIR,
    uploadSpecialMenuPdf,
    getChatbot,
    getGeminiRag,
    reloadChatbotModule,
    sendWhatsAppText,
    singleSendDelay,
    normalizeIndoPhone,
    uploadPdf,
    csrfProtection,
    adminSession: requireAdminSession,
    escapeHtml,
    log,
    renderPage
  } = ctx;

  const pdfProgressJobs = new Map();
  const specialMenuUpload = uploadSpecialMenuPdf && typeof uploadSpecialMenuPdf.array === 'function'
    ? uploadSpecialMenuPdf.array('pdf_files', 10)
    : (_req, _res, next) => next();
  const pdfJobIdPattern = /^[a-f0-9-]{36}$/i;
  const dbOfflineMessage = 'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.';
  const dbConnectionErrorCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENOTFOUND',
    'PROTOCOL_CONNECTION_LOST',
    'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
    'ER_SERVER_LOST',
    'ER_SERVER_SHUTDOWN'
  ]);

  function setPdfProgress(jobId, update) {
    if (!pdfJobIdPattern.test(String(jobId || ''))) return null;
    const current = pdfProgressJobs.get(jobId) || {};
    const job = Object.assign({}, current, update, { updatedAt: Date.now() });
    pdfProgressJobs.set(jobId, job);
    for (const [id, entry] of pdfProgressJobs) {
      if (Date.now() - entry.updatedAt > 10 * 60 * 1000) pdfProgressJobs.delete(id);
    }
    return job;
  }

  function isAjaxRequest(req) {
    return req.get('x-requested-with') === 'XMLHttpRequest';
  }

  function respondPdfJob(req, res, status, payload, target = 'pdf') {
    if (isAjaxRequest(req)) return res.status(status).json(payload);
    return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/${target}`, payload.message, status < 400 ? 'success' : 'danger');
  }

  function beginPdfJob(req, res, next) {
    const jobId = req.get('x-pdf-job-id');
    if (isAjaxRequest(req) && !pdfJobIdPattern.test(String(jobId || ''))) {
      return res.status(400).json({ ok: false, error: 'ID proses PDF tidak valid.' });
    }
    req.pdfJobId = pdfJobIdPattern.test(String(jobId || '')) ? jobId : '';
    if (req.pdfJobId) {
      setPdfProgress(req.pdfJobId, {
        status: 'running',
        stage: 'uploading',
        current: 0,
        total: 0,
        message: 'Menunggu upload dimulai.'
      });
    }
    return next();
  }

  function requireAdmin(req, res, next) {
    if (typeof ctx.onlyAdmin === 'function') {
      return ctx.onlyAdmin(req, res, next);
    }
    const role = String(req.session?.user?.role || '').toLowerCase();
    if (role === 'admin' || role === 'superadmin') return next();
    return res.status(403).send('Akses ditolak: Hanya role Admin yang diizinkan.');
  }

  function adminSession(req, res, next) {
    const operatorRoutes = new Set([
      `${BASE_PATH}/admin/chatbot/unanswered`,
      `${BASE_PATH}/admin/chatbot/unanswered/research`,
      `${BASE_PATH}/admin/chatbot/unanswered/reply`
    ]);
    if (operatorRoutes.has(req.path)) return adminOrOperator(req, res, next);
    return requireAdminSession(req, res, (err) => {
      if (err) return next(err);
      return requireAdmin(req, res, (adminErr) => {
        if (adminErr) return next(adminErr);
        return continueIfDbOnline(req, res, next);
      });
    });
  }

  function adminOrOperator(req, res, next) {
    return requireAdminSession(req, res, (err) => {
      if (err) return next(err);
      const role = String(req.session?.user?.role || '').toLowerCase();
      if (['admin', 'superadmin', 'operator', 'user'].includes(role)) {
        return continueIfDbOnline(req, res, next);
      }
      return res.status(403).send('Akses ditolak: hanya admin atau operator yang dapat menangani pertanyaan.');
    });
  }

  function continueIfDbOnline(req, res, next) {
    if (!isDbOnline()) return respondDbOffline(req, res);
    return next();
  }

  function setFlash(req, type, text) {
    if (req.session) req.session.flash = { type, text, msg: text };
  }

  function redirectWithFlash(req, res, targetUrl, text, type = 'success') {
    if (type === 'danger' && isDatabaseOfflineError(text)) {
      targetUrl = `${BASE_PATH}/admin/dashboard`;
      text = dbOfflineMessage;
      type = 'warning';
    }
    setFlash(req, type, text);
    return req.session ? req.session.save(() => res.redirect(targetUrl)) : res.redirect(targetUrl);
  }

  function isDatabaseConnectionError(err) {
    const code = String(err?.code || '').toUpperCase();
    if (dbConnectionErrorCodes.has(code)) return true;
    const message = String(err?.message || err || '');
    return /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|PROTOCOL_CONNECTION_LOST|PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR|ER_SERVER_LOST|ER_SERVER_SHUTDOWN)\b|server has gone away|connection is in closed state/i.test(message);
  }

  function isDatabaseOfflineError(err) {
    return !isDbOnline() || isDatabaseConnectionError(err);
  }

  function respondDbOffline(req, res) {
    const acceptHeader = String(req.get('accept') || '').toLowerCase();
    const requestsJson = /application\/json|application\/[^,;]+\+json/.test(acceptHeader) &&
      !/text\/html|application\/xhtml\+xml/.test(acceptHeader);
    if (isAjaxRequest(req) || requestsJson) {
      return res.status(503).json({ ok: false, error: dbOfflineMessage });
    }
    return redirectWithFlash(req, res, `${BASE_PATH}/admin/dashboard`, dbOfflineMessage, 'warning');
  }

  function respondWithDbOfflineIfNeeded(req, res, err) {
    if (!isDatabaseOfflineError(err)) return null;
    return respondDbOffline(req, res);
  }

  function handleMenuLoadError(req, res, err, message, targetUrl) {
    if (isDatabaseOfflineError(err)) return respondDbOffline(req, res);
    if (targetUrl) return redirectWithFlash(req, res, targetUrl, message, 'danger');
    return res.status(500).send(message);
  }

  function sanitizePdfFilename(raw) {
    const base = path.basename(String(raw || '').trim());
    if (!base || !base.toLowerCase().endsWith('.pdf')) return '';
    return base;
  }

  function isDbOnline() {
    return typeof ctx.getDbState === 'function' ? Boolean(ctx.getDbState().dbReady) : true;
  }

  function clampKbThresholds(rawAuto, rawReview) {
    const parsedAuto = Number(rawAuto);
    const autoApproveScore = Math.max(
      75,
      Math.min(98, Number.isFinite(parsedAuto) ? Math.round(parsedAuto) : 85)
    );
    const parsedReview = Number(rawReview);
    const reviewScore = Math.max(
      55,
      Math.min(autoApproveScore - 1, Number.isFinite(parsedReview) ? Math.round(parsedReview) : 70)
    );
    return { autoApproveScore, reviewScore };
  }

  function clampInteger(rawValue, fallback, min, max) {
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.round(parsed)));
  }

  function parsePositiveId(rawValue) {
    const parsed = Number(rawValue);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  async function getKbColumnSet(conn) {
    try {
      const [cols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chatbot_knowledge'`
      );
      return new Set(cols.map((c) => String(c.COLUMN_NAME || '').toLowerCase()));
    } catch (err) {
      console.warn('[AdminChatbot] Gagal membaca skema chatbot_knowledge:', err.message);
      return new Set();
    }
  }

  async function getKbSettingsMap(conn) {
    const defaults = {
      chatbot_enabled: '1',
      ai_enabled: '1',
      deterministic_fallback_enabled: '1',
      auto_learn_enabled: '1',
      idle_timeout_minutes: '5',
      rag_kb_require_review: '0',
      rag_kb_auto_approve_score: '85',
      rag_kb_review_score: '70',
      rag_verify_enabled: '1',
      rag_verify_all: '0',
      rag_embedding_enabled: '0',
      rag_embedding_model: '',
      rag_embedding_provider: 'gemini',
      ai_learned_target_mode: 'auto',
      ai_learned_default_topic: 'general'
    };
    try {
      const [rows] = await conn.query('SELECT setting_key, setting_value FROM chatbot_settings');
      for (const r of rows) {
        if (r && r.setting_key) {
          defaults[String(r.setting_key)] = String(r.setting_value ?? '');
        }
      }
    } catch (err) {
      console.warn('[AdminChatbot] Gagal membaca chatbot_settings:', err.message);
    }
    return defaults;
  }

  async function getTopicReferenceInfo(conn = db) {
    const [knowledgeRows] = await conn.query(
      'SELECT topic_code, COUNT(*) AS total FROM chatbot_knowledge GROUP BY topic_code'
    );
    const [settingRows] = await conn.query(
      `SELECT setting_key, setting_value FROM chatbot_settings
       WHERE setting_key IN ('pdf_topic_mapping', 'ai_learned_default_topic', 'ai_learned_allowed_topics')`
    );
    const settings = new Map(
      settingRows.map((row) => [String(row.setting_key), String(row.setting_value || '')])
    );

    let pdfMapping = {};
    const rawPdfMapping = settings.get('pdf_topic_mapping');
    if (rawPdfMapping) {
      try {
        pdfMapping = JSON.parse(rawPdfMapping);
      } catch {
        throw new Error('Mapping topik PDF tidak valid; periksa pengaturan pdf_topic_mapping.');
      }
      if (!pdfMapping || typeof pdfMapping !== 'object' || Array.isArray(pdfMapping)) {
        throw new Error('Mapping topik PDF harus berupa objek JSON.');
      }
    }

    const pdfsByTopic = new Map();
    const addPdfReference = (topicCode, filename) => {
      const code = String(topicCode || '').trim();
      if (!code) return;
      if (!pdfsByTopic.has(code)) pdfsByTopic.set(code, new Set());
      pdfsByTopic.get(code).add(String(filename || ''));
    };
    for (const [filename, topicCode] of Object.entries(pdfMapping)) {
      addPdfReference(topicCode, filename);
    }
    for (const file of getGeminiRag().listPdfFiles()) {
      addPdfReference(file.topicCode, file.filename);
    }

    const rawAllowedTopics = settings.get('ai_learned_allowed_topics') || '';
    let allowedTopics = [];
    if (rawAllowedTopics) {
      try {
        const parsed = JSON.parse(rawAllowedTopics);
        allowedTopics = Array.isArray(parsed) ? parsed : rawAllowedTopics.split(',');
      } catch {
        allowedTopics = rawAllowedTopics.split(',');
      }
    }

    const chatbot = getChatbot();
    const chatbotState = typeof chatbot.getState === 'function' ? chatbot.getState() : null;
    const activeSessions = Array.isArray(chatbotState?.activeSessions)
      ? chatbotState.activeSessions
      : [];
    const activeSessionsByTopic = new Map();
    for (const session of activeSessions) {
      const code = String(session.lastTopicCode || '').trim();
      if (!code || Number(session.remainingIdleSec) <= 0) continue;
      activeSessionsByTopic.set(code, (activeSessionsByTopic.get(code) || 0) + 1);
    }

    return {
      knowledgeByTopic: new Map(
        knowledgeRows.map((row) => [String(row.topic_code || 'general'), Number(row.total || 0)])
      ),
      pdfsByTopic,
      activeSessionsByTopic,
      defaultTopic: settings.get('ai_learned_default_topic') || '',
      allowedTopics: new Set(allowedTopics.map((code) => String(code || '').trim()).filter(Boolean))
    };
  }

  function getTopicDeleteBlockers(topic, referenceInfo) {
    const code = String(topic.topic_code || '');
    const blockers = [];
    if (code === 'general') blockers.push('topik sistem general tidak dapat dihapus');
    if (Number(topic.is_enabled) === 1) blockers.push('topik masih aktif; nonaktifkan terlebih dahulu');

    const pdfs = Array.from(referenceInfo.pdfsByTopic.get(code) || []).filter(Boolean);
    if (pdfs.length) {
      const examples = pdfs.slice(0, 3).join(', ');
      blockers.push(
        `${pdfs.length} PDF/peraturan masih terdaftar${examples ? ` (${examples})` : ''}`
      );
    }

    const knowledgeCount = referenceInfo.knowledgeByTopic.get(code) || 0;
    if (knowledgeCount > 0) blockers.push(`${knowledgeCount} data Knowledge Base masih memakai topik ini`);
    const activeSessionCount = referenceInfo.activeSessionsByTopic.get(code) || 0;
    if (activeSessionCount > 0) {
      blockers.push(`${activeSessionCount} sesi percakapan aktif masih memakai topik ini`);
    }
    if (referenceInfo.defaultTopic === code) {
      blockers.push('masih dipakai sebagai topik default AI');
    }
    if (referenceInfo.allowedTopics.has(code)) {
      blockers.push('masih tercantum dalam daftar topik AI yang diizinkan');
    }
    return blockers;
  }

  function buildKbBlockedExpr(cols) {
    const checks = ["COALESCE(category, '') LIKE 'ai_review_%'"];
    if (cols.has('intent')) checks.push("COALESCE(intent, '') LIKE 'ai_review_%'");
    if (cols.has('validation_status')) {
      checks.push("COALESCE(validation_status, '') IN ('pending_review', 'rejected')");
    }
    return `(${checks.join(' OR ')})`;
  }

  function resolveKbRedirect(rawStatus, rawQuery) {
    const allowed = new Set(['all', 'active', 'inactive', 'blocked', 'rejected']);
    const st = allowed.has(String(rawStatus || '')) ? String(rawStatus) : 'all';
    const q = String(rawQuery || '').trim().slice(0, 120);
    const params = new URLSearchParams();
    if (st !== 'all') params.set('status', st);
    if (q) params.set('q', q);
    const qs = params.toString();
    return `${BASE_PATH}/admin/chatbot/knowledge${qs ? '?' + qs : ''}`;
  }

  function hasVerifiedCitationRefs(rawCitationRefs) {
    if (!rawCitationRefs) return false;
    try {
      const parsed =
        typeof rawCitationRefs === 'string' ? JSON.parse(rawCitationRefs) : rawCitationRefs;
      if (!parsed || typeof parsed !== 'object') return false;
      const regs = Array.isArray(parsed.regs) ? parsed.regs : [];
      const pasals = Array.isArray(parsed.pasals) ? parsed.pasals : [];
      return regs.length > 0 || pasals.length > 0;
    } catch (err) {
      console.warn('[AdminChatbot] citation_refs tidak valid:', err.message);
      return false;
    }
  }

  function promoteAiCategoryLabel(rawVal, topicCode, forceAiLearnedIfEmpty = false) {
    const val = String(rawVal || '').trim();
    if (val.startsWith('ai_review_')) {
      return val.replace(/^ai_review_/, 'ai_learned_');
    }
    if (!val) {
      return forceAiLearnedIfEmpty ? `ai_learned_${topicCode || 'general'}` : 'manual';
    }
    return val;
  }

  async function autoPromoteValidAiKnowledge(conn, cols, options = {}) {
    if (!cols || !cols.has('confidence_score')) {
      return {
        supported: false,
        updated: 0,
        skippedDisabledTopic: 0,
        skippedNoCitation: 0,
        threshold: 85
      };
    }

    const { autoApproveScore: threshold } = clampKbThresholds(options.minScore ?? 85, 70);
    const includeCaseStudy = Boolean(options.includeCaseStudy);
    const verifiedBy = String(options.verifiedBy || 'ai_score_auto').slice(0, 64);

    let enabledTopicSet = new Set();
    try {
      const [topics] = await conn.query('SELECT topic_code, is_enabled FROM chatbot_topics');
      enabledTopicSet = new Set(
        topics.filter((t) => Number(t.is_enabled) === 1).map((t) => String(t.topic_code))
      );
    } catch (err) {
      console.warn('[AdminChatbot] Gagal membaca chatbot_topics:', err.message);
    }

    const aiScopeParts = [
      "COALESCE(category, '') LIKE 'ai_review_%'",
      "COALESCE(category, '') LIKE 'ai_learned_%'"
    ];
    if (cols.has('intent')) {
      aiScopeParts.push("COALESCE(intent, '') LIKE 'ai_review_%'");
      aiScopeParts.push("COALESCE(intent, '') LIKE 'ai_learned_%'");
    }

    const needsFixParts = [
      "COALESCE(category, '') LIKE 'ai_review_%'"
    ];
    if (cols.has('intent')) needsFixParts.push("COALESCE(intent, '') LIKE 'ai_review_%'");
    if (cols.has('validation_status')) {
      needsFixParts.push("COALESCE(validation_status, '') = 'pending_review'");
    }

    const whereParts = [
      'COALESCE(confidence_score, 0) >= ?',
      "(step_key IS NULL OR TRIM(step_key) = '')",
      `(${aiScopeParts.join(' OR ')})`,
      `(${needsFixParts.join(' OR ')})`
    ];
    const params = [threshold];

    if (cols.has('validation_status')) {
      whereParts.push("COALESCE(validation_status, '') NOT IN ('rejected', 'inactive')");
    }
    if (cols.has('is_case_study') && !includeCaseStudy) {
      whereParts.push('COALESCE(is_case_study, 0) = 0');
    }

    const [candidates] = await conn.query(
      `SELECT * FROM chatbot_knowledge WHERE ${whereParts.join(' AND ')}`,
      params
    ); // audit-ignore: predicates are fixed SQL fragments; request-independent values use placeholders

    let updated = 0;
    let skippedDisabledTopic = 0;
    let skippedNoCitation = 0;

    for (const row of candidates) {
      const tc = String(row.topic_code || 'general').trim() || 'general';
      if (tc !== 'general' && enabledTopicSet.size > 0 && !enabledTopicSet.has(tc)) {
        skippedDisabledTopic++;
        continue;
      }
      if (cols.has('citation_refs') && !hasVerifiedCitationRefs(row.citation_refs)) {
        skippedNoCitation++;
        continue;
      }

      const newCat = promoteAiCategoryLabel(row.category, tc, true);
      const setClauses = ['is_active = 1', 'category = ?'];
      const updateParams = [newCat];

      if (cols.has('intent')) {
        const oldIntent = String(row.intent || '').trim();
        const newIntent = oldIntent.startsWith('ai_review_')
          ? oldIntent.replace(/^ai_review_/, 'ai_learned_')
          : oldIntent || newCat;
        setClauses.push('intent = ?');
        updateParams.push(newIntent);
      }
      if (newCat.startsWith('ai_learned_')) {
        setClauses.push('priority = GREATEST(COALESCE(priority, 0), 4)');
      }
      if (cols.has('validation_status')) {
        setClauses.push('validation_status = ?');
        updateParams.push('auto_approved');
      }
      if (cols.has('verified_by')) {
        setClauses.push('verified_by = ?');
        updateParams.push(verifiedBy);
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = NOW()');
      }

      updateParams.push(Number(row.id));
      await conn.query(
        `UPDATE chatbot_knowledge SET ${setClauses.join(', ')} WHERE id = ?`,
        updateParams
      ); // audit-ignore: setClauses contains fixed assignments and values are parameterized
      updated++;
    }

    return { supported: true, updated, skippedDisabledTopic, skippedNoCitation, threshold };
  }

  // ==========================================================================
  // 1. PAJAKBOT MONITOR + SIMULATOR UJI JAWABAN PAJAKBOT (/admin/chatbot)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/chatbot`, adminSession, csrfProtection, async (req, res) => {
    try {
      const csrfToken = req.csrfToken();
      const chatbot = getChatbot();
      const loadedState = await chatbot.loadKnowledge(db);
      const botState = Object.assign(
        {
          enabled: true,
          aiEnabled: true,
          autoLearnEnabled: true,
          idleTimeoutMinutes: 5,
          customSystemPrompt: ''
        },
        loadedState || (typeof chatbot.getState === 'function' ? chatbot.getState() : {})
      );
      const geminiRag = getGeminiRag();
      const providers =
        geminiRag && typeof geminiRag.getProviders === 'function'
          ? await geminiRag.getProviders(db)
          : [];

      const settingsMap = await getKbSettingsMap(db);
      const { autoApproveScore, reviewScore } = clampKbThresholds(
        settingsMap.rag_kb_auto_approve_score,
        settingsMap.rag_kb_review_score
      );
      const ragRequireReview = settingsMap.rag_kb_require_review === '1';
      const ragVerifyEnabled = settingsMap.rag_verify_enabled !== '0';
      const deterministicFallbackEnabled = settingsMap.deterministic_fallback_enabled !== '0';
      const deterministicSummaryEnabled = settingsMap.deterministic_summary_enabled !== '0';
      const localSynthesisEnabled = settingsMap.local_synthesis_enabled === '1';
      const ragEmbeddingEnabled = settingsMap.rag_embedding_enabled === '1';
      const ragVerifyAll = settingsMap.rag_verify_all === '1';
      const fastAiSummaryStatus =
        geminiRag && typeof geminiRag.getFastAiSummaryStatus === 'function'
          ? geminiRag.getFastAiSummaryStatus()
          : { packageAvailable: false, packageName: 'fast-ai-text-summary' };
      const localSynthesisStatus =
        geminiRag && typeof geminiRag.getLocalSynthesisStatus === 'function'
          ? geminiRag.getLocalSynthesisStatus()
          : { modelName: 'Qwen GGUF', exists: false, loaded: false, progress: { stage: 'idle' } };
      const aiLearnedTargetMode = ['auto', 'fixed', 'selected_only'].includes(
        settingsMap.ai_learned_target_mode
      )
        ? settingsMap.ai_learned_target_mode
        : 'auto';
      const aiLearnedDefaultTopic = settingsMap.ai_learned_default_topic || 'general';

      const [allTopics] = await db.query(
        'SELECT * FROM chatbot_topics ORDER BY sort_order ASC, id ASC'
      );
      const kbCols = await getKbColumnSet(db);
      const blockedExpr = buildKbBlockedExpr(kbCols);
      const [[kbStat]] = await db.query(
        `SELECT
           SUM(CASE WHEN COALESCE(is_active, 0) = 1 AND NOT ${blockedExpr} THEN 1 ELSE 0 END) AS totalActive,
           SUM(CASE WHEN COALESCE(is_active, 0) = 1 AND ${blockedExpr} THEN 1 ELSE 0 END) AS totalBlocked,
           SUM(CASE WHEN COALESCE(is_active, 0) <> 1 THEN 1 ELSE 0 END) AS totalInactive
         FROM chatbot_knowledge`
      ); // audit-ignore: buildKbBlockedExpr() returns fixed SQL expressions
      const [[unansStat]] = await db.query(
        'SELECT COUNT(*) AS total FROM chatbot_unanswered WHERE is_resolved = 0'
      );

      const enabledTopics = allTopics.filter((t) => Number(t.is_enabled) === 1);
      const disabledTopics = allTopics.filter((t) => Number(t.is_enabled) !== 1);

      const enabledBadges = enabledTopics.length
        ? enabledTopics
            .map(
              (t) =>
                `<span class="badge badge-success mr-1 mb-1 p-2"><i class="fas fa-check-circle"></i> [${escapeHtml(t.category)}] ${escapeHtml(t.title)}</span>`
            )
            .join('')
        : '<span class="badge badge-danger">Tidak ada materi yang aktif!</span>';

      const disabledBadges = disabledTopics.length
        ? disabledTopics
            .map(
              (t) =>
                `<span class="badge badge-secondary mr-1 mb-1 p-1"><i class="fas fa-ban"></i> [${escapeHtml(t.category)}] ${escapeHtml(t.title)} (Nonaktif)</span>`
            )
            .join('')
        : '<span class="text-muted small">Semua materi dalam status aktif.</span>';

      const defaultTopicOpts = [
        `<option value="general" ${aiLearnedDefaultTopic === 'general' ? 'selected' : ''}>general (Lintas Materi)</option>`,
        ...allTopics.map(
          (t) =>
            `<option value="${escapeHtml(t.topic_code)}" ${aiLearnedDefaultTopic === t.topic_code ? 'selected' : ''}>${escapeHtml(t.topic_code)} - ${escapeHtml(t.title)}</option>`
        )
      ].join('');

      const activeKbCount = Number(kbStat?.totalActive || 0);
      const blockedKbCount = Number(kbStat?.totalBlocked || 0);
      const inactiveKbCount = Number(kbStat?.totalInactive || 0);

      const bodyHtml = `
        <div class="row">
          <div class="col-md-3 col-6">
            <div class="small-box bg-${botState.enabled ? 'success' : 'danger'}">
              <div class="inner">
                <h3>${botState.enabled ? 'AKTIF' : 'OFF'}</h3>
                <p>Status PajakBot WA</p>
              </div>
              <div class="icon"><i class="fas fa-robot"></i></div>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="small-box bg-info">
              <div class="inner">
                <h3>${enabledTopics.length} / ${allTopics.length}</h3>
                <p>Materi Aktif (Sumber Jawaban)</p>
              </div>
              <div class="icon"><i class="fas fa-book-open"></i></div>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="small-box bg-primary">
              <div class="inner">
                <h3>${activeKbCount}</h3>
                <p>KB Aktif Valid</p>
                <div class="small">
                  <a href="${BASE_PATH}/admin/chatbot/knowledge?status=inactive" class="text-white">Pending/Off: ${inactiveKbCount}</a>
                  •
                  <a href="${BASE_PATH}/admin/chatbot/knowledge?status=blocked" class="text-warning font-weight-bold">Sinkron: ${blockedKbCount}</a>
                </div>
              </div>
              <div class="icon"><i class="fas fa-database"></i></div>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="small-box bg-warning">
              <div class="inner">
                <h3>${Number(botState.idleTimeoutMinutes || 5)} Menit</h3>
                <p>Auto-Off Idle • Unanswered: ${Number(unansStat?.total || 0)}</p>
              </div>
              <div class="icon"><i class="fas fa-hourglass-half"></i></div>
            </div>
          </div>
        </div>

        <div class="row">
          <div class="col-lg-5">
            <div class="card card-outline card-primary">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-sliders-h mr-1"></i> Kontrol Utama &amp; Auto-Learn KB</h3>
                <div class="card-tools">
                  <form method="POST" action="${BASE_PATH}/admin/chatbot/reload" class="d-inline">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-xs btn-outline-secondary">
                      <i class="fas fa-sync"></i> Reload Engine
                    </button>
                  </form>
                </div>
              </div>
              <form method="POST" action="${BASE_PATH}/admin/chatbot/settings/save">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <div class="card-body">
                  <div class="form-group">
                    <label class="small font-weight-bold">Status Autobot WhatsApp</label>
                    <select name="chatbot_enabled" class="form-control form-control-sm">
                      <option value="1" ${botState.enabled ? 'selected' : ''}>AKTIF (Balas Otomatis)</option>
                      <option value="0" ${!botState.enabled ? 'selected' : ''}>NONAKTIF (Hanya Manual Admin)</option>
                    </select>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Mode AI RAG Multi-Materi</label>
                    <select name="ai_enabled" class="form-control form-control-sm">
                      <option value="1" ${botState.aiEnabled ? 'selected' : ''}>AKTIF (KB + PDF RAG + Multi-AI)</option>
                      <option value="0" ${!botState.aiEnabled ? 'selected' : ''}>NONAKTIF (Hanya Knowledge Base)</option>
                    </select>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Sistem Jawaban Cadangan Tanpa AI</label>
                    <select name="deterministic_fallback_enabled" class="form-control form-control-sm">
                      <option value="1" ${deterministicFallbackEnabled ? 'selected' : ''}>AKTIF (gunakan referensi saat AI nonaktif/gagal)</option>
                      <option value="0" ${!deterministicFallbackEnabled ? 'selected' : ''}>NONAKTIF</option>
                    </select>
                    <small class="form-text text-muted">Menelusuri PDF/KB aktif dengan BM25, bigram/trigram, dan graf relasi peraturan sampai 2-hop, lalu merangkai kutipan beserta sumbernya. Tidak memanggil model generatif.</small>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Ringkasan Jawaban Tanpa AI</label>
                    <select name="deterministic_summary_enabled" class="form-control form-control-sm">
                      <option value="1" ${deterministicSummaryEnabled ? 'selected' : ''}>AKTIF — pakai fast-ai-text-summary untuk merangkum kalimat relevan</option>
                      <option value="0" ${!deterministicSummaryEnabled ? 'selected' : ''}>NONAKTIF — hanya penyusun ekstraktif tanpa ringkasan NLP</option>
                    </select>
                    <small class="form-text text-muted">Fast-ai-text-summary hanya merangkum kalimat ekstraktif dari referensi yang dipilih. Ia tidak mengarang jawaban dan tidak mengunduh model AI besar.</small>
                    <div class="mt-1">
                      <span class="badge badge-${fastAiSummaryStatus.packageAvailable ? 'success' : 'danger'}">
                        Paket: ${fastAiSummaryStatus.packageAvailable ? 'Terpasang' : 'Tidak tersedia'}
                      </span>
                      <span class="badge badge-${deterministicSummaryEnabled ? 'success' : 'secondary'} ml-1">
                        Ringkasan: ${deterministicSummaryEnabled ? 'Aktif' : 'Nonaktif'}
                      </span>
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">AI Lokal untuk Menyusun Jawaban (Qwen 0.5B)</label>
                    <select name="local_synthesis_enabled" class="form-control form-control-sm">
                      <option value="0" ${!localSynthesisEnabled ? 'selected' : ''}>NONAKTIF — gunakan jawaban ekstraktif</option>
                      <option value="1" ${localSynthesisEnabled ? 'selected' : ''}>AKTIF — susun jawaban dari referensi dengan AI lokal</option>
                    </select>
                    <small class="form-text text-muted">Dipakai pada jalur jawaban cadangan saat AI provider tidak digunakan/gagal. Model Qwen Q4 sekitar 491 MB diunduh saat pertama diuji atau dipakai. Model berjalan lokal melalui Node.js dan membutuhkan RAM tambahan; simpan toggle ke NONAKTIF untuk melepas model dari RAM.</small>
                    <div class="alert alert-info py-2 px-3 mt-2 mb-2 small">
                      ${botState.aiEnabled
                        ? 'Mode AI RAG sedang aktif: jawaban dari provider AI yang berhasil tidak disusun ulang oleh Qwen. Qwen hanya dicoba pada jalur fallback. Untuk menguji Qwen pada jawaban, nonaktifkan Mode AI RAG, biarkan fallback dan Qwen aktif, lalu simpan pengaturan.'
                        : 'Mode AI RAG sedang nonaktif: Qwen dicoba untuk menyusun jawaban fallback yang lolos pemeriksaan referensi. Jika gagal atau hasilnya ditolak pemeriksaan, sistem memakai jawaban ekstraktif.'}
                    </div>
                    <div id="localSynthesisStatusBox" class="border rounded bg-light p-2 mt-2 small">
                      <div class="d-flex align-items-center justify-content-between" style="gap:8px;">
                        <div>
                          <span id="localSynthesisStatusBadge" class="badge badge-${localSynthesisStatus.loaded ? 'success' : localSynthesisStatus.exists ? 'info' : 'secondary'}">${localSynthesisStatus.loaded ? 'Sudah Dimuat' : localSynthesisStatus.exists ? 'Model Tersimpan' : 'Belum Diunduh'}</span>
                          <span id="localSynthesisStatusText" class="ml-1 text-muted">${escapeHtml(localSynthesisStatus.progress?.message || 'Model akan dimuat saat diuji atau dipakai pertama kali.')}</span>
                        </div>
                        <button type="button" id="btnTestLocalSynthesis" class="btn btn-sm btn-outline-primary text-nowrap" onclick="testLocalSynthesisModel()">
                          <i class="fas fa-vial mr-1"></i>Uji Inferensi Qwen
                        </button>
                      </div>
                      <div id="localSynthesisStatusDetails" class="mt-1 text-muted">Uji menjalankan inferensi contoh sungguhan melalui worker Qwen; model dapat diunduh dan memakai RAM jika belum dimuat.<br>${escapeHtml(localSynthesisStatus.modelName || 'Qwen GGUF')} | Cache: ${escapeHtml(localSynthesisStatus.modelDir || '-')}</div>
                      <div id="localSynthesisTestResult" class="alert alert-success py-2 px-3 mt-2 mb-0 small" style="display:none;white-space:pre-wrap;"></div>
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Embedding untuk Pencarian Semantik (Opsional)</label>
                    <select name="rag_embedding_enabled" class="form-control form-control-sm">
                      <option value="0" ${!ragEmbeddingEnabled ? 'selected' : ''}>NONAKTIF (BM25 + N-Gram + Graf Relasi)</option>
                      <option value="1" ${ragEmbeddingEnabled ? 'selected' : ''}>AKTIF (tambahkan pencarian vector)</option>
                    </select>
                    <div class="form-row mt-2">
                      <div class="form-group col-md-6 mb-1">
                        <label class="small">Provider ID</label>
                        <select name="rag_embedding_provider" class="form-control form-control-sm" onchange="(function(select){var opt=select.options[select.selectedIndex];var model=document.getElementById('rag_embedding_model');if(select.value==='${geminiRag.FASTEMBED_PROVIDER_ID}')model.value='${geminiRag.FASTEMBED_DEFAULT_MODEL}';else if(opt && opt.getAttribute('data-provider-type')==='huggingface_transformers')model.value='Xenova/all-MiniLM-L6-v2';})(this)">
                          ${providers.map((provider) => `<option value="${escapeHtml(provider.id)}" data-provider-type="${escapeHtml(provider.type || '')}" ${String(settingsMap.rag_embedding_provider || 'gemini') === provider.id ? 'selected' : ''}>${escapeHtml(provider.name)} (${escapeHtml(provider.id)})</option>`).join('')}
                          <option value="${geminiRag.FASTEMBED_PROVIDER_ID}" ${String(settingsMap.rag_embedding_provider || 'gemini') === geminiRag.FASTEMBED_PROVIDER_ID ? 'selected' : ''}>FastEmbed Lokal — multilingual Indonesia (ONNX)</option>
                        </select>
                      </div>
                      <div class="form-group col-md-6 mb-1">
                        <label class="small">Model embedding</label>
                        <input type="text" id="rag_embedding_model" name="rag_embedding_model" value="${escapeHtml(settingsMap.rag_embedding_model || (String(settingsMap.rag_embedding_provider || '') === geminiRag.FASTEMBED_PROVIDER_ID ? geminiRag.FASTEMBED_DEFAULT_MODEL : ''))}" placeholder="${escapeHtml(geminiRag.FASTEMBED_DEFAULT_MODEL)}" maxlength="160" class="form-control form-control-sm">
                      </div>
                    </div>
                    <small class="form-text text-muted">FastEmbed menjalankan model multilingual ONNX terkuantisasi lokal (unduhan sekitar 118 MB saat pertama dipakai); model ini hanya untuk embedding, bukan generasi jawaban. Provider Hugging Face Transformers juga berjalan lokal; provider API mengirim query dan teks dokumen ke layanan tersebut. Setelah mengaktifkan atau mengganti model, proses ulang PDF untuk membangun vector dokumen.</small>
                    <div id="fastEmbedStatusBox" class="border rounded bg-light p-2 mt-2 small">
                      <div class="d-flex align-items-center justify-content-between" style="gap:8px;">
                        <div>
                          <span id="fastEmbedStatusBadge" class="badge badge-secondary">Belum diuji</span>
                          <span id="fastEmbedStatusText" class="ml-1 text-muted">Aset/model dimuat secara lazy-load saat pertama dipakai atau diuji.</span>
                        </div>
                        <button type="button" id="btnTestFastEmbed" class="btn btn-sm btn-outline-primary text-nowrap" onclick="testFastEmbedLocal()">
                          <i class="fas fa-vial mr-1"></i>Uji FastEmbed Lokal
                        </button>
                      </div>
                      <div id="fastEmbedStatusDetails" class="mt-1 text-muted" style="display:none;"></div>
                    </div>
                    <div id="transformersStatusBox" class="border rounded bg-light p-2 mt-2 small">
                      <div class="d-flex align-items-center justify-content-between" style="gap:8px;">
                        <div>
                          <span id="transformersStatusBadge" class="badge badge-secondary">Belum diuji</span>
                          <span id="transformersStatusText" class="ml-1 text-muted">Model dimuat otomatis saat pertama dipakai atau diuji.</span>
                        </div>
                        <button type="button" id="btnTestTransformers" class="btn btn-sm btn-outline-primary text-nowrap" onclick="testHuggingFaceTransformers()">
                          <i class="fas fa-vial mr-1"></i>Uji Hugging Face Lokal
                        </button>
                      </div>
                      <div id="transformersStatusDetails" class="mt-1 text-muted" style="display:none;"></div>
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Auto-Off Chat Ketika User Idle (Menit)</label>
                    <input type="number" name="idle_timeout_minutes" min="1" max="60" value="${Number(botState.idleTimeoutMinutes || 5)}" class="form-control form-control-sm" required>
                    <small class="text-muted">Default: <strong>5 menit</strong>. Jika user tidak membalas selama 5 menit, sesi otomatis ditutup &amp; reset.</small>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Auto-Learn Jawaban AI ke KB</label>
                    <select name="auto_learn_enabled" class="form-control form-control-sm">
                      <option value="1" ${botState.autoLearnEnabled ? 'selected' : ''}>AKTIF (Simpan otomatis dari materi aktif)</option>
                      <option value="0" ${!botState.autoLearnEnabled ? 'selected' : ''}>NONAKTIF</option>
                    </select>
                  </div>

                  <hr class="my-2">
                  <div class="small font-weight-bold text-primary mb-2">
                    <i class="fas fa-award mr-1"></i> Aturan Otomatis AI-Learned &amp; Aktivasi Skor
                  </div>

                  <div class="form-group">
                    <label class="small font-weight-bold">Mode Persetujuan Jawaban AI</label>
                    <select name="rag_kb_require_review" class="form-control form-control-sm">
                      <option value="0" ${!ragRequireReview ? 'selected' : ''}>Otomatis ai_learned &amp; Aktif jika skor valid</option>
                      <option value="1" ${ragRequireReview ? 'selected' : ''}>Wajib review admin dulu (pending_review)</option>
                    </select>
                  </div>

                  <div class="form-row">
                    <div class="form-group col-6">
                      <label class="small font-weight-bold">Skor Auto-Aktif (75–98)</label>
                      <input type="number" name="rag_kb_auto_approve_score" min="75" max="98" value="${autoApproveScore}" class="form-control form-control-sm" required>
                    </div>
                    <div class="form-group col-6">
                      <label class="small font-weight-bold">Skor Min. Review (55–97)</label>
                      <input type="number" name="rag_kb_review_score" min="55" max="97" value="${reviewScore}" class="form-control form-control-sm" required>
                    </div>
                  </div>

                  <div class="form-group">
                    <label class="small font-weight-bold">Verifikasi AI Critic (Syarat Auto-Approve)</label>
                    <select name="rag_verify_enabled" class="form-control form-control-sm">
                      <option value="1" ${ragVerifyEnabled ? 'selected' : ''}>AKTIF (Mode risiko; kasus dan temuan berisiko diperiksa AI)</option>
                      <option value="0" ${!ragVerifyEnabled ? 'selected' : ''}>NONAKTIF (Semua jawaban AI masuk review/tidak auto-aktif)</option>
                    </select>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Cakupan AI Critic</label>
                    <select name="rag_verify_all" class="form-control form-control-sm">
                      <option value="0" ${!ragVerifyAll ? 'selected' : ''}>Hemat token (hanya kasus/temuan berisiko; lainnya audit deterministik)</option>
                      <option value="1" ${ragVerifyAll ? 'selected' : ''}>Verifikasi semua jawaban (pemakaian token lebih tinggi)</option>
                    </select>
                    <small class="form-text text-muted">Jawaban sederhana yang tidak melalui AI Critic tidak akan auto-approved ke Knowledge Base; jawaban tersebut tetap dapat masuk review admin.</small>
                  </div>

                  <div class="form-row">
                    <div class="form-group col-6 mb-1">
                      <label class="small font-weight-bold">Mode Topik Simpan AI</label>
                      <select name="ai_learned_target_mode" class="form-control form-control-sm">
                        <option value="auto" ${aiLearnedTargetMode === 'auto' ? 'selected' : ''}>auto (Sesuai topik deteksi)</option>
                        <option value="selected_only" ${aiLearnedTargetMode === 'selected_only' ? 'selected' : ''}>selected_only</option>
                        <option value="fixed" ${aiLearnedTargetMode === 'fixed' ? 'selected' : ''}>fixed (Topik default)</option>
                      </select>
                    </div>
                    <div class="form-group col-6 mb-1">
                      <label class="small font-weight-bold">Topik Default AI-Learned</label>
                      <select name="ai_learned_default_topic" class="form-control form-control-sm">${defaultTopicOpts}</select>
                    </div>
                  </div>
                  <small class="text-muted d-block">
                    Saat disimpan dengan mode <strong>Otomatis ai_learned &amp; Aktif</strong>, entri non-studi-kasus &amp; non-rejected dengan skor &ge; ${autoApproveScore} yang punya sitasi pasal/peraturan terverifikasi akan langsung diaktifkan.
                  </small>
                </div>
                <div class="card-footer d-flex justify-content-between align-items-center">
                  <button type="submit" class="btn btn-primary btn-sm font-weight-bold">
                    <i class="fas fa-save mr-1"></i> Simpan Pengaturan Bot
                  </button>
                  <a href="${BASE_PATH}/admin/chatbot/knowledge" class="btn btn-xs btn-outline-primary font-weight-bold">
                    Kelola KB
                  </a>
                </div>
              </form>
            </div>

            <div class="card card-outline card-success">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-check-double mr-1"></i> Dasar Sumber Jawaban Aktif</h3>
                <div class="card-tools">
                  <a href="${BASE_PATH}/admin/chatbot/topics" class="btn btn-xs btn-success">Atur Materi</a>
                </div>
              </div>
              <div class="card-body">
                <p class="small text-muted mb-2">
                  PajakBot &amp; Simulator <strong>hanya menggunakan materi yang berstatus Enabled</strong> sebagai sumber Knowledge Base &amp; PDF RAG:
                </p>
                <div class="mb-2">${enabledBadges}</div>
                <hr class="my-2">
                <div class="small font-weight-bold text-muted mb-1">Materi Nonaktif (Dikecualikan):</div>
                <div>${disabledBadges}</div>
              </div>
            </div>
          </div>

          <div class="col-lg-7">
            <div class="card card-outline card-info">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-vial mr-1"></i> Simulator Uji Jawaban PajakBot</h3>
                <div class="card-tools">
                  <button type="button" class="btn btn-xs btn-warning font-weight-bold" onclick="resetSimulatorChat()">
                    <i class="fas fa-redo"></i> Reset Sesi
                  </button>
                </div>
              </div>
              <div class="card-body">
                <div id="simChatBox" class="border rounded p-3 mb-3" style="height:360px;overflow-y:auto;background:#f4f6f9;">
                  <div class="text-center text-muted py-5">
                    Ketik pertanyaan perpajakan di bawah untuk menguji jawaban PajakBot berdasarkan <strong>${enabledTopics.length} materi yang aktif (Enabled)</strong>.
                  </div>
                </div>
                <form id="simChatForm" onsubmit="submitSimulatorForm(event)" class="input-group">
                  <input type="text" id="simChatInput" class="form-control" placeholder="Contoh: Bagaimana ketentuan pengurangan sanksi administratif KEP-239?" autocomplete="off" required>
                  <div class="input-group-append">
                    <button type="submit" id="simSendBtn" class="btn btn-info font-weight-bold">
                      <i class="fas fa-paper-plane mr-1"></i> Kirim Uji
                    </button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        </div>

        <script>
          const SIM_CSRF = ${JSON.stringify(csrfToken)};

          async function testFastEmbedLocal() {
            const button = document.getElementById('btnTestFastEmbed');
            const badge = document.getElementById('fastEmbedStatusBadge');
            const statusText = document.getElementById('fastEmbedStatusText');
            const details = document.getElementById('fastEmbedStatusDetails');
            if (!button || !badge || !statusText) return;
            button.disabled = true;
            button.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>Menguji...';
            badge.className = 'badge badge-warning';
            badge.textContent = 'Menguji';
            statusText.textContent = 'Memuat model dan membuat vektor uji lokal.';
            if (details) {
              details.style.display = 'none';
              details.textContent = '';
            }
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/fastembed/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': SIM_CSRF },
                body: JSON.stringify({ _csrf: SIM_CSRF })
              });
              const data = await resp.json();
              if (data.ok && data.result?.ok) {
                badge.className = 'badge badge-success';
                badge.textContent = 'Berfungsi';
                statusText.textContent = 'Model FastEmbed lokal berhasil membuat vektor.';
                if (details) {
                  details.style.display = 'block';
                  details.innerHTML =
                    '<div>Model: <b>' + escapeHtml(data.result.modelId || '-') + '</b></div>' +
                    '<div>Dimensi vektor: <b>' + Number(data.result.dimensions || 0) + '</b></div>' +
                    '<div>Waktu inferensi: <b>' + Number(data.result.inferenceMs || 0) + ' ms</b></div>' +
                    '<div>Model sudah dimuat: <b>' + (data.result.modelLoaded ? 'Ya' : 'Belum') + '</b></div>';
                }
              } else {
                badge.className = 'badge badge-danger';
                badge.textContent = 'Gagal';
                statusText.textContent = data.error || data.result?.error || 'FastEmbed lokal tidak berhasil diuji.';
                if (details) {
                  details.style.display = 'block';
                  details.textContent = data.result?.cacheDir ? 'Lokasi cache: ' + data.result.cacheDir : '';
                }
              }
            } catch (err) {
              badge.className = 'badge badge-danger';
              badge.textContent = 'Gagal';
              statusText.textContent = 'Tidak dapat menjalankan uji FastEmbed: ' + err.message;
            } finally {
              if (progressTimer) clearInterval(progressTimer);
              button.disabled = false;
              button.innerHTML = '<i class="fas fa-vial mr-1"></i>Uji FastEmbed Lokal';
            }
          }

          async function loadFastEmbedStatus() {
            const badge = document.getElementById('fastEmbedStatusBadge');
            const statusText = document.getElementById('fastEmbedStatusText');
            const details = document.getElementById('fastEmbedStatusDetails');
            if (!badge || !statusText) return;
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/fastembed/status', {
                headers: { 'x-csrf-token': SIM_CSRF }
              });
              const data = await resp.json();
              if (!data.ok || !data.result) return;
              const status = data.result;
              if (status.modelLoaded) {
                badge.className = 'badge badge-success';
                badge.textContent = 'Sudah Dimuat';
                statusText.textContent = 'Model FastEmbed lokal aktif dalam memori.';
              } else if (status.assetsComplete) {
                badge.className = 'badge badge-info';
                badge.textContent = 'Cache Siap';
                statusText.textContent =
                  'Aset model lengkap. Model FastEmbed baru dimuat saat tombol uji atau pencarian semantik pertama dipakai.';
              } else {
                badge.className = 'badge badge-warning';
                badge.textContent = 'Belum Lengkap';
                statusText.textContent = 'Aset model belum lengkap; uji sekali untuk mengunduhnya.';
              }
              if (details) {
                details.style.display = 'block';
                details.textContent = 'Model: ' + String(status.modelId || '-') +
                  ' | Cache: ' + String(status.cacheDir || '-') +
                  ' | Mode: lazy-load setelah server restart';
              }
            } catch (_) {
              badge.className = 'badge badge-secondary';
              badge.textContent = 'Status Tidak Tersedia';
            }
          }

          async function refreshLocalSynthesisStatus() {
            const badge = document.getElementById('localSynthesisStatusBadge');
            const statusText = document.getElementById('localSynthesisStatusText');
            const details = document.getElementById('localSynthesisStatusDetails');
            if (!badge || !statusText) return null;
            const resp = await fetch('${BASE_PATH}/admin/chatbot/local-synthesis/status', {
              headers: { 'x-csrf-token': SIM_CSRF }
            });
            const data = await resp.json();
            if (!resp.ok || !data.ok || !data.result) {
              throw new Error(data.error || 'Status model AI lokal tidak tersedia.');
            }
            const status = data.result;
            const state = status.progress || {};
            if (state.active) {
              badge.className = 'badge badge-warning';
              badge.textContent = 'Memproses';
              statusText.textContent =
                '[' + Number(state.progress || 0) + '%] ' + String(state.message || 'Memproses model lokal...');
            } else if (status.loaded) {
              badge.className = 'badge badge-success';
              badge.textContent = status.workerRunning ? 'Qwen Siap' : 'Model Dimuat';
              statusText.textContent = state.message || 'Model Qwen lokal siap digunakan.';
            } else if (state.stage === 'error') {
              badge.className = 'badge badge-danger';
              badge.textContent = 'Gagal';
              statusText.textContent = state.message || 'Gagal memuat model lokal.';
            } else if (status.exists) {
              badge.className = 'badge badge-info';
              badge.textContent = 'Model Tersimpan';
              statusText.textContent = 'File model tersedia; belum dimuat ke memori.';
            } else {
              badge.className = 'badge badge-secondary';
              badge.textContent = 'Belum Diunduh';
              statusText.textContent = 'Tekan tombol uji untuk mengunduh dan memuat model.';
            }
            if (details) {
              const sizeMb = Number(status.sizeBytes || 0) / (1024 * 1024);
              details.textContent =
                String(status.modelName || 'Qwen GGUF') +
                ' | Ukuran: ' + (sizeMb ? sizeMb.toFixed(1) + ' MB' : 'belum ada') +
                ' | Backend: ' + String(status.backend || 'cpu').toUpperCase() +
                ' | Worker: ' + (status.workerRunning ? 'berjalan' : 'berhenti') +
                ' | Cache: ' + String(status.modelDir || '-');
            }
            return status;
          }

          async function testLocalSynthesisModel() {
            const button = document.getElementById('btnTestLocalSynthesis');
            const badge = document.getElementById('localSynthesisStatusBadge');
            const statusText = document.getElementById('localSynthesisStatusText');
            const testResult = document.getElementById('localSynthesisTestResult');
            if (!button || !badge || !statusText) return;
            if (testResult) {
              testResult.style.display = 'none';
              testResult.textContent = '';
            }
            button.disabled = true;
            button.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>Menguji inferensi...';
            badge.className = 'badge badge-warning';
            badge.textContent = 'Memproses';
            let progressTimer = null;
            const pollStatus = async () => {
              try {
                await refreshLocalSynthesisStatus();
              } catch (err) {
                statusText.textContent = err.message;
              }
            };
            progressTimer = setInterval(pollStatus, 800);
            await pollStatus();
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/local-synthesis/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': SIM_CSRF },
                body: JSON.stringify({ _csrf: SIM_CSRF })
              });
              const data = await resp.json();
              if (!resp.ok || !data.ok) {
                throw new Error(data.error || 'Uji model AI lokal gagal.');
              }
              const answer = String(data.result?.answer || '').trim();
              if (!answer) throw new Error('Inferensi selesai tanpa menghasilkan jawaban uji.');
              await refreshLocalSynthesisStatus();
              badge.className = 'badge badge-success';
              badge.textContent = 'Inferensi Berhasil';
              statusText.textContent = 'Qwen berhasil menjalankan inferensi contoh.';
              if (testResult) {
                testResult.style.display = 'block';
                testResult.textContent = 'Hasil uji Qwen: ' + answer;
              }
            } catch (err) {
              try {
                await refreshLocalSynthesisStatus();
              } catch (_) {
                // Keep the inference error visible even if the status refresh also fails.
              }
              badge.className = 'badge badge-danger';
              badge.textContent = 'Gagal';
              statusText.textContent = err.message;
            } finally {
              if (progressTimer) clearInterval(progressTimer);
              button.disabled = false;
              button.innerHTML = '<i class="fas fa-vial mr-1"></i>Uji Inferensi Qwen';
            }
          }

          async function testHuggingFaceTransformers() {
            const button = document.getElementById('btnTestTransformers');
            const badge = document.getElementById('transformersStatusBadge');
            const statusText = document.getElementById('transformersStatusText');
            const details = document.getElementById('transformersStatusDetails');
            if (!button || !badge || !statusText) return;
            button.disabled = true;
            button.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>Menguji...';
            badge.className = 'badge badge-warning';
            badge.textContent = 'Menguji';
            statusText.textContent = 'Memuat model Hugging Face dan membuat vektor uji.';
            if (details) {
              details.style.display = 'none';
              details.textContent = '';
            }
            let progressTimer = null;
            let progressPollWarningLogged = false;
            const pollProgress = async () => {
              try {
                const pollResp = await fetch('${BASE_PATH}/admin/chatbot/transformers/status', {
                  headers: { 'x-csrf-token': SIM_CSRF }
                });
                const pollData = await pollResp.json();
                progressPollWarningLogged = false;
                const progress = pollData.result?.progress;
                if (progress) {
                  statusText.textContent =
                    '[' + Number(progress.progress || 0) + '%] ' + String(progress.message || 'Memproses...');
                  badge.textContent = progress.stage === 'error'
                    ? 'Gagal'
                    : progress.stage === 'complete'
                      ? 'Berfungsi'
                      : 'Menguji';
                  if (details && progress.progress >= 10) {
                    details.style.display = 'block';
                    details.textContent =
                      'Tahap: ' + String(progress.stage || '-') +
                      ' | Kemajuan: ' + Number(progress.progress || 0) + '%';
                  }
                }
              } catch (err) {
                if (!progressPollWarningLogged) {
                  console.warn('[AdminChatbot] Gagal memuat progress Transformers:', err);
                  progressPollWarningLogged = true;
                }
              }
            };
            progressTimer = setInterval(pollProgress, 600);
            await pollProgress();
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/transformers/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': SIM_CSRF },
                body: JSON.stringify({
                  _csrf: SIM_CSRF,
                  model: ''
                })
              });
              const data = await resp.json();
              if (data.ok && data.result?.ok) {
                badge.className = 'badge badge-success';
                badge.textContent = 'Berfungsi';
                statusText.textContent = 'Model Hugging Face Transformers berhasil membuat vektor.';
                if (details) {
                  details.style.display = 'block';
                  details.innerHTML =
                    '<div>Model: <b>' + escapeHtml(data.result.modelId || '-') + '</b></div>' +
                    '<div>Dimensi vektor: <b>' + Number(data.result.dimensions || 0) + '</b></div>' +
                    '<div>Waktu inferensi: <b>' + Number(data.result.inferenceMs || 0) + ' ms</b></div>' +
                    '<div>Pipeline sudah dimuat: <b>' + (data.result.modelLoaded ? 'Ya' : 'Belum') + '</b></div>';
                }
              } else {
                badge.className = 'badge badge-danger';
                badge.textContent = 'Gagal';
                statusText.textContent = data.error || data.result?.error || 'Hugging Face Transformers tidak berhasil diuji.';
                if (details) {
                  const progress = data.result?.progress;
                  details.style.display = 'block';
                  details.textContent = progress
                    ? 'Tahap: ' + String(progress.stage || '-') +
                      ' | Kemajuan: ' + Number(progress.progress || 0) + '%' +
                      (progress.originalMessage ? ' | Detail runtime tersedia di log server.' : '')
                    : '';
                }
              }
            } catch (err) {
              badge.className = 'badge badge-danger';
              badge.textContent = 'Gagal';
              statusText.textContent = 'Tidak dapat menjalankan uji Transformers: ' + err.message;
            } finally {
              button.disabled = false;
              button.innerHTML = '<i class="fas fa-vial mr-1"></i>Uji Hugging Face Lokal';
            }
          }

          async function loadTransformersStatus() {
            const badge = document.getElementById('transformersStatusBadge');
            const statusText = document.getElementById('transformersStatusText');
            const details = document.getElementById('transformersStatusDetails');
            if (!badge || !statusText) return;
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/transformers/status', {
                headers: { 'x-csrf-token': SIM_CSRF }
              });
              const data = await resp.json();
              if (!data.ok || !data.result) return;
              const status = data.result;
              if (status.pipelineLoadedCount > 0) {
                badge.className = 'badge badge-success';
                badge.textContent = 'Sudah Dimuat';
                statusText.textContent = 'Satu atau lebih pipeline Transformers aktif dalam memori.';
              } else if (status.packageLoaded) {
                badge.className = 'badge badge-info';
                badge.textContent = 'Paket Dimuat';
                statusText.textContent = 'Paket Transformers tersedia; pipeline belum dimuat.';
              } else {
                badge.className = 'badge badge-secondary';
                badge.textContent = 'Siap untuk Diuji';
                statusText.textContent =
                  'Paket/model belum dimuat. Status ini normal setelah restart karena Hugging Face dimuat saat pertama dipakai.';
              }
              if (details) {
                details.style.display = 'block';
                const freeMb = Math.round(Number(status.freeMemoryBytes || 0) / 1024 / 1024);
                details.textContent =
                  'Memori tersedia: ' + freeMb + ' MB | Pipeline: ' +
                  (status.pipelineLoadedCount > 0 ? 'dimuat' : 'belum dimuat') +
                  ' | Mode: lazy-load setelah server restart';
              }
            } catch (_) {
              badge.className = 'badge badge-secondary';
              badge.textContent = 'Status Tidak Tersedia';
            }
          }

          loadFastEmbedStatus();
          refreshLocalSynthesisStatus().catch((err) => {
            const badge = document.getElementById('localSynthesisStatusBadge');
            const statusText = document.getElementById('localSynthesisStatusText');
            if (badge) {
              badge.className = 'badge badge-danger';
              badge.textContent = 'Status Error';
            }
            if (statusText) statusText.textContent = err.message;
          });
          loadTransformersStatus();

          function appendSimMsg(role, text, metaHtml) {
            const box = document.getElementById('simChatBox');
            if (box.querySelector('.text-center')) box.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'd-flex mb-2 ' + (role === 'user' ? 'justify-content-end' : 'justify-content-start');
            const bubble = document.createElement('div');
            bubble.className = 'p-2 px-3 rounded shadow-sm ' + (role === 'user' ? 'bg-primary text-white' : 'bg-white border');
            bubble.style.maxWidth = '85%';
            bubble.style.whiteSpace = 'pre-line';
            bubble.textContent = text;
            if (metaHtml) {
              const metaDiv = document.createElement('div');
              metaDiv.className = 'mt-1 pt-1 border-top small text-muted';
              metaDiv.innerHTML = metaHtml;
              bubble.appendChild(metaDiv);
            }
            wrap.appendChild(bubble);
            box.appendChild(wrap);
            box.scrollTop = box.scrollHeight;
            return wrap;
          }

          async function submitSimulatorForm(e) {
            if (e) e.preventDefault();
            const inp = document.getElementById('simChatInput');
            const btn = document.getElementById('simSendBtn');
            const msg = String(inp.value || '').trim();
            if (!msg) return;

            appendSimMsg('user', msg, '');
            inp.value = '';
            btn.disabled = true;
            const typingRow = appendSimMsg('bot', '⏳ PajakBot sedang mengetik & memeriksa materi aktif...', '');

            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/test-chat', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-csrf-token': SIM_CSRF
                },
                body: JSON.stringify({ message: msg, reset: false })
              });
              const data = await resp.json();
              typingRow.remove();

              if (data.ok && data.result) {
                const r = data.result;
                const escMeta = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
                const trace = r.trace && typeof r.trace === 'object' ? r.trace : null;
                const answerTrace = trace && trace.answer ? trace.answer : {};
                const retrievalTrace = trace && trace.retrieval ? trace.retrieval : {};
                const embeddingTrace = retrievalTrace.embedding || {};
                const traceSummary = [
                  answerTrace.type || 'tanpa generator',
                  answerTrace.provider || '',
                  answerTrace.model ||
                    (answerTrace.summaryEnabled === false ? 'ekstraktif tanpa NLP' : ''),
                  answerTrace.localSynthesisEnabled === true
                    ? (
                        answerTrace.localSynthesisUsed === true
                          ? 'AI lokal: Qwen digunakan'
                          : answerTrace.localSynthesisAttempted === true
                            ? 'Qwen dicoba, tidak dipakai: ' + String(answerTrace.localSynthesisError || 'inferensi gagal').slice(0, 180)
                            : 'Qwen dilewati: ' + String(answerTrace.localSynthesisSkipReason || 'konteks tidak lolos').slice(0, 120)
                      )
                    : answerTrace.localSynthesisEnabled === false
                      ? 'Qwen nonaktif pada jawaban ini'
                      : '',
                  answerTrace.summaryEnabled === true
                    ? (
                        answerTrace.localSynthesisUsed === true
                          ? 'Ringkasan NLP tidak dipakai pada jawaban ini'
                          : answerTrace.summaryUsed === true
                          ? 'Ringkasan: fast-ai-text-summary dipanggil ' + Number(answerTrace.summaryCalls || 0) + ' kali'
                          : answerTrace.summaryPackageAvailable === false
                            ? 'Ringkasan: ON, tetapi package tidak tersedia'
                            : answerTrace.summaryActive === false
                              ? 'Ringkasan: ON, tetapi tidak aktif'
                              : 'Ringkasan: ON, package tidak menghasilkan ringkasan'
                      )
                    : answerTrace.summaryEnabled === false
                      ? 'Ringkasan: nonaktif'
                      : '',
                  embeddingTrace.enabled
                    ? 'Embedding: ' + (embeddingTrace.provider || embeddingTrace.providerId || 'aktif')
                    : 'Embedding: nonaktif'
                ].filter(Boolean).join(' · ');
                const traceDetails = trace
                  ? '<details class="small mt-1"><summary>Jejak: ' + escMeta(traceSummary) + '</summary><pre class="mt-1 p-2 rounded bg-light" style="white-space:pre-wrap;max-height:260px;overflow:auto;">' +
                    escMeta(JSON.stringify(trace, null, 2).slice(0, 12000)) + '</pre></details>'
                  : '';
                const meta =
                  '<span class="badge badge-info mr-1">Materi: ' + escMeta(r.topicCode || 'general') + '</span>' +
                  '<span class="badge badge-secondary mr-1">Sumber: ' + escMeta(r.source || '-') + '</span>' +
                  (r.chunksUsed ? '<span class="badge badge-success">PDF Chunks: ' + Number(r.chunksUsed) + '</span>' : '') +
                  traceDetails;
                appendSimMsg('bot', r.reply, meta);
              } else {
                appendSimMsg('bot', 'Gagal memproses: ' + (data.error || 'Unknown error'), '');
              }
            } catch (err) {
              typingRow.remove();
              appendSimMsg('bot', 'Error koneksi simulator: ' + err.message, '');
            } finally {
              btn.disabled = false;
              inp.focus();
            }
          }

          async function resetSimulatorChat() {
            const box = document.getElementById('simChatBox');
            box.innerHTML = '<div class="text-muted small">Mereset sesi simulator...</div>';
            try {
              const resp = await fetch('${BASE_PATH}/admin/chatbot/test-chat', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-csrf-token': SIM_CSRF
                },
                body: JSON.stringify({ message: 'halo', reset: true })
              });
              const data = await resp.json();
              box.innerHTML = '';
              if (data.ok && data.result) {
                appendSimMsg('bot', data.result.reply, '<span class="badge badge-success">Sesi Baru (Materi Aktif)</span>');
              }
            } catch (e) {
              box.innerHTML = '<div class="text-danger">Gagal reset: </div>';
              box.lastChild.appendChild(document.createTextNode(e.message));
            }
          }
        </script>
      `;

      return renderPage(req, res, {
        title: 'PajakBot Monitor & Simulator',
        activeMenu: 'chatbot',
        content: bodyHtml
      });
    } catch (err) {
      return handleMenuLoadError(req, res, err, 'Error: ' + escapeHtml(err.message));
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/fastembed/status`, adminSession, csrfProtection, async (_req, res) => {
    try {
      const status = typeof fastEmbedLocal.getModelStatus === 'function'
        ? fastEmbedLocal.getModelStatus()
        : { modelLoaded: false, assetsComplete: false };
      return res.json({ ok: true, result: status });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/fastembed/test`, adminSession, csrfProtection, async (_req, res) => {
    try {
      if (typeof fastEmbedLocal.testEmbedding !== 'function') {
        return res.status(500).json({ ok: false, error: 'FastEmbed lokal tidak mendukung pemeriksaan inferensi.' });
      }
      const result = await fastEmbedLocal.testEmbedding();
      return res.json({ ok: Boolean(result?.ok), result });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err.message,
        result: typeof fastEmbedLocal.getModelStatus === 'function'
          ? fastEmbedLocal.getModelStatus()
          : null
      });
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/local-synthesis/status`, adminSession, csrfProtection, async (_req, res) => {
    try {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      if (!rag || typeof rag.getLocalSynthesisStatus !== 'function') {
        return res.status(500).json({ ok: false, error: 'Status model AI lokal tidak tersedia.' });
      }
      return res.json({ ok: true, result: rag.getLocalSynthesisStatus() });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/local-synthesis/test`, adminSession, csrfProtection, async (_req, res) => {
    try {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      if (!rag || typeof rag.synthesizeAnswerLocally !== 'function') {
        return res.status(500).json({ ok: false, error: 'Model AI lokal tidak tersedia pada modul RAG.' });
      }
      const answer = await rag.synthesizeAnswerLocally(
        'Menurut referensi uji, apa status model?',
        'Referensi uji: Status model untuk pemeriksaan adalah SIAP.'
      );
      if (!String(answer || '').trim()) {
        throw new Error('Qwen tidak menghasilkan jawaban pada inferensi uji.');
      }
      return res.json({
        ok: true,
        result: { answer, status: rag.getLocalSynthesisStatus() }
      });
    } catch (err) {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      return res.status(500).json({
        ok: false,
        error: err.message,
        result: rag && typeof rag.getLocalSynthesisStatus === 'function'
          ? rag.getLocalSynthesisStatus()
          : null
      });
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/transformers/status`, adminSession, csrfProtection, async (_req, res) => {
    try {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      const status = rag && typeof rag.getTransformersStatus === 'function'
        ? rag.getTransformersStatus()
        : { packageLoaded: false, pipelineLoadedCount: 0, freeMemoryBytes: 0 };
      return res.json({ ok: true, result: status });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/transformers/test`, adminSession, csrfProtection, async (req, res) => {
    try {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      if (!rag || typeof rag.testTransformersEmbedding !== 'function') {
        return res.status(500).json({
          ok: false,
          error: 'Hugging Face Transformers tidak tersedia pada modul RAG.'
        });
      }
      let model = String(req.body.model || '').trim();
      if (
        model &&
        (
          model === 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2' ||
          model === fastEmbedLocal.MODEL_ID
        )
      ) {
        model = '';
      }
      if (!model && db) {
        const settings = await rag.getGeminiSettings(db);
        const providers = settings.providersList || [];
        const provider = providers.find(
          (item) =>
            item.id === settings.rag_embedding_provider ||
            item.type === 'huggingface_transformers'
        );
        const configuredEmbeddingModel =
          String(settings?.rag_embedding_model || '').trim();
        const providerModel = String(provider?.model || '').trim();
        const looksLikeEmbeddingModel = (candidate) =>
          Boolean(candidate) &&
          !/\b(?:qwen|llama|mistral|phi|gemma)\b/i.test(candidate) &&
          candidate !== fastEmbedLocal.MODEL_ID &&
          candidate !== 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2';
        if (looksLikeEmbeddingModel(configuredEmbeddingModel)) {
          model = configuredEmbeddingModel;
        }
        if (
          !model &&
          looksLikeEmbeddingModel(providerModel)
        ) {
          model = providerModel;
        }
      }
      const result = await rag.testTransformersEmbedding(model);
      return res.json({ ok: Boolean(result?.ok), result });
    } catch (err) {
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      return res.status(500).json({
        ok: false,
        error: err.message,
        result: rag && typeof rag.getTransformersStatus === 'function'
          ? rag.getTransformersStatus()
          : null
      });
    }
  });

  // Handler Simulator Uji Jawaban PajakBot
  app.post(`${BASE_PATH}/admin/chatbot/test-chat`, adminSession, csrfProtection, async (req, res) => {
    try {
      const chatbot = getChatbot();
      const message = String(req.body.message || '').trim();
      const reset = Boolean(req.body.reset);
      if (!message) {
        return res.status(400).json({ ok: false, error: 'Pesan uji coba tidak boleh kosong.' });
      }
      const result = await chatbot.simulateChat(db, 'admin_simulator', message, reset);
      return res.json({ ok: true, result });
    } catch (err) {
      const offlineResponse = respondWithDbOfflineIfNeeded(req, res, err);
      if (offlineResponse) return offlineResponse;
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/settings/save`, adminSession, csrfProtection, async (req, res) => {
    try {
      const { autoApproveScore, reviewScore } = clampKbThresholds(
        req.body.rag_kb_auto_approve_score,
        req.body.rag_kb_review_score
      );
      const autoLearnVal = req.body.auto_learn_enabled === '0' ? '0' : '1';
      const requireReviewVal = req.body.rag_kb_require_review === '1' ? '1' : '0';
      const targetMode = ['auto', 'fixed', 'selected_only'].includes(
        String(req.body.ai_learned_target_mode || '')
      )
        ? String(req.body.ai_learned_target_mode)
        : 'auto';
      const embeddingProviderId =
        String(req.body.rag_embedding_provider || 'gemini').trim().slice(0, 120) || 'gemini';
      const rag = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      let embeddingModel =
        String(req.body.rag_embedding_model || '').trim().slice(0, 160);
      if (
        embeddingProviderId === 'fastembed_local'
      ) {
        embeddingModel =
          rag && rag.FASTEMBED_DEFAULT_MODEL
            ? rag.FASTEMBED_DEFAULT_MODEL
            : 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2';
      } else if (db) {
        try {
          if (rag && typeof rag.getGeminiSettings === 'function') {
            const settings = await rag.getGeminiSettings(db);
            const provider = (settings.providersList || []).find(
              (item) => item.id === embeddingProviderId
            );
            if (provider?.type === 'huggingface_transformers') {
              if (
                !embeddingModel ||
                embeddingModel === 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2' ||
                /\b(?:qwen|llama|mistral|phi|gemma)\b/i.test(embeddingModel)
              ) {
                embeddingModel = 'Xenova/all-MiniLM-L6-v2';
              }
            }
          }
        } catch (_) {
          // Tetap simpan nilai yang diberikan admin jika pengaturan provider belum dapat dibaca.
        }
      }
      const defaultTopic = String(req.body.ai_learned_default_topic || 'general').trim() || 'general';

      const pairs = [
        ['chatbot_enabled', req.body.chatbot_enabled === '0' ? '0' : '1'],
        ['ai_enabled', req.body.ai_enabled === '0' ? '0' : '1'],
        [
          'deterministic_fallback_enabled',
          req.body.deterministic_fallback_enabled === '0' ? '0' : '1'
        ],
        ['auto_learn_enabled', autoLearnVal],
        ['idle_timeout_minutes', String(clampInteger(req.body.idle_timeout_minutes, 5, 1, 60))],
        ['rag_kb_require_review', requireReviewVal],
        ['rag_kb_auto_approve_score', String(autoApproveScore)],
        ['rag_kb_review_score', String(reviewScore)],
        ['rag_verify_enabled', req.body.rag_verify_enabled === '0' ? '0' : '1'],
        ['rag_verify_all', req.body.rag_verify_all === '1' ? '1' : '0'],
        ['rag_embedding_enabled', req.body.rag_embedding_enabled === '1' ? '1' : '0'],
        ['rag_embedding_provider', embeddingProviderId],
        ['rag_embedding_model', embeddingModel],
        ['deterministic_summary_enabled', req.body.deterministic_summary_enabled === '0' ? '0' : '1'],
        ['local_synthesis_enabled', req.body.local_synthesis_enabled === '1' ? '1' : '0'],
        ['ai_learned_target_mode', targetMode],
        ['ai_learned_default_topic', defaultTopic]
      ];
      for (const [k, v] of pairs) {
        await db.query(
          'INSERT INTO chatbot_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [k, v]
        );
      }

      const savedRagModule = typeof getGeminiRag === 'function' ? getGeminiRag() : null;
      if (savedRagModule && typeof savedRagModule.invalidateSettingsCache === 'function') {
        savedRagModule.invalidateSettingsCache();
      }
      if (
        req.body.local_synthesis_enabled !== '1' &&
        savedRagModule &&
        typeof savedRagModule.stopLocalSynthesis === 'function'
      ) {
        savedRagModule.stopLocalSynthesis();
      }

      let promoNote = '';
      if (autoLearnVal === '1' && requireReviewVal === '0') {
        const cols = await getKbColumnSet(db);
        const promo = await autoPromoteValidAiKnowledge(db, cols, {
          minScore: autoApproveScore,
          includeCaseStudy: false,
          verifiedBy: 'ai_score_auto'
        });
        if (promo.supported && promo.updated > 0) {
          promoNote = ` ${promo.updated} entri KB valid (skor ≥ ${autoApproveScore}) otomatis diaktifkan sebagai ai_learned.`;
        }
      }

      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot`,
        `Pengaturan PajakBot & aturan Auto-Learn berhasil disimpan.${promoNote}`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot`,
        'Gagal menyimpan pengaturan: ' + err.message,
        'danger'
      );
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/reload`, adminSession, csrfProtection, async (req, res) => {
    try {
      if (typeof reloadChatbotModule === 'function') await reloadChatbotModule();
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/chatbot`, 'Engine Chatbot & RAG berhasil di-reload.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/chatbot`, 'Gagal reload: ' + err.message, 'danger');
    }
  });

  // ==========================================================================
  // 2. MULTI-MATERI, SET AI (ADD/EDIT/TEST AI) & PDF CHUNKS (/admin/gemini-ai)
  // ==========================================================================
  const renderGeminiAiPage = async (req, res) => {
    try {
      const section = req.params.section;
      if (section !== 'providers' && section !== 'pdf' && section !== 'relations') {
        return res.redirect(`${BASE_PATH}/admin/gemini-ai/providers`);
      }
      const csrfToken = req.csrfToken();
      const geminiRag = getGeminiRag();
      const chatbot = getChatbot();
      const loadedState = await chatbot.loadKnowledge(db);
      const botState = Object.assign(
        {
          enabled: true,
          aiEnabled: true,
          autoLearnEnabled: true,
          idleTimeoutMinutes: 5,
          customSystemPrompt: ''
        },
        loadedState || (typeof chatbot.getState === 'function' ? chatbot.getState() : {})
      );
      const providers = await geminiRag.getProviders(db);
      const providerCatalogJson = escapeHtml(JSON.stringify(geminiRag.AI_PROVIDERS || {}));
      const pdfFiles = geminiRag.listPdfFiles();
      const relationshipSummary = geminiRag.getRegulationRelationshipSummary();
      const [topics] = await db.query('SELECT * FROM chatbot_topics ORDER BY sort_order ASC, id ASC');

      const topicOptions = [
        '<option value="general">[GENERAL] Umum</option>',
        ...topics.map(
          (t) =>
            `<option value="${escapeHtml(t.topic_code)}">[${escapeHtml(t.category)}] ${escapeHtml(t.title)} ${Number(t.is_enabled) === 1 ? '(Aktif)' : '(Nonaktif)'}</option>`
        )
      ].join('');
      const topicFilterOptions = [
        '<option value="">Semua topik materi</option>',
        '<option value="general">[GENERAL] Umum</option>',
        ...topics.map(
          (t) =>
            `<option value="${escapeHtml(t.topic_code)}">[${escapeHtml(t.category)}] ${escapeHtml(t.title)}${Number(t.is_enabled) === 1 ? '' : ' (Nonaktif)'}</option>`
        )
      ].join('');

      const providerRows = providers.length
        ? providers
            .map((p) => {
              const maskedKey = p.apiKey
                ? escapeHtml(`${p.apiKey.slice(0, 6)}...${p.apiKey.slice(-4)}`)
                : p.type === 'huggingface_transformers'
                ? '<span class="text-success">Tidak diperlukan</span>'
                : '<span class="text-danger">Belum diisi</span>';
              const safeJson = escapeHtml(
                JSON.stringify({
                  id: p.id,
                  name: p.name,
                  type: p.type,
                  model: p.model,
                  baseUrl: p.baseUrl || '',
                  priority: p.priority || 1,
                  enabled: Boolean(p.enabled)
                })
              );
              return `
                <tr>
                  <td><span class="badge badge-dark">#${Number(p.priority || 1)}</span></td>
                  <td>
                    <div class="font-weight-bold">${escapeHtml(p.name)}</div>
                    <small class="text-muted">${escapeHtml(String(p.type || '').toUpperCase())} • <code>${escapeHtml(p.model)}</code></small>
                  </td>
                  <td class="small"><code>${maskedKey}</code></td>
                  <td>
                    <span class="badge badge-${p.enabled ? 'success' : 'secondary'}">
                      ${p.enabled ? 'Aktif' : 'Nonaktif'}
                    </span>
                  </td>
                  <td class="text-right text-nowrap">
                    <button type="button" class="btn btn-xs btn-info font-weight-bold mr-1" data-id="${escapeHtml(p.id)}" onclick="testAiProvider(this.getAttribute('data-id'))">
                      <i class="fas fa-bolt"></i> Tes AI
                    </button>
                    <button type="button" class="btn btn-xs btn-warning font-weight-bold mr-1" data-provider="${safeJson}" onclick="openEditProviderModal(this)">
                      <i class="fas fa-edit"></i> Edit
                    </button>
                    <form method="POST" action="${BASE_PATH}/admin/gemini-ai/providers/toggle" class="d-inline">
                      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                      <input type="hidden" name="id" value="${escapeHtml(p.id)}">
                      <input type="hidden" name="enabled" value="${p.enabled ? '0' : '1'}">
                      <button type="submit" class="btn btn-xs btn-outline-${p.enabled ? 'secondary' : 'success'} mr-1">
                        ${p.enabled ? 'Off' : 'On'}
                      </button>
                    </form>
                    <form method="POST" action="${BASE_PATH}/admin/gemini-ai/providers/delete" class="d-inline" onsubmit="return confirm('Hapus provider AI ini?');">
                      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                      <input type="hidden" name="id" value="${escapeHtml(p.id)}">
                      <button type="submit" class="btn btn-xs btn-outline-danger"><i class="fas fa-trash"></i></button>
                    </form>
                  </td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada provider AI dikonfigurasi.</td></tr>';

      const pdfRows = pdfFiles.length
        ? pdfFiles
            .map((f) => {
              const topicObj = topics.find((t) => t.topic_code === f.topicCode);
              const isTopicEnabled = topicObj ? Number(topicObj.is_enabled) === 1 : true;
              const chunkingSuccess = f.chunkingStatus === 'success';
              const chunkingFailed = f.chunkingStatus === 'failed';
              const chunkingLabel = chunkingSuccess
                ? 'Sukses'
                : chunkingFailed
                  ? 'Gagal'
                  : 'Belum diproses';
              const chunkingColor = chunkingSuccess
                ? 'success'
                : chunkingFailed
                  ? 'danger'
                  : 'secondary';
              const chunkingPercent = Number(f.chunkingPercent || 0);
              const searchText = [f.filename, f.topicCode, topicObj?.category, topicObj?.title]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              const selectOpts = [
                `<option value="general" ${f.topicCode === 'general' ? 'selected' : ''}>[GENERAL] Umum</option>`,
                ...topics.map(
                  (t) =>
                    `<option value="${escapeHtml(t.topic_code)}" ${f.topicCode === t.topic_code ? 'selected' : ''}>[${escapeHtml(t.category)}] ${escapeHtml(t.title)}</option>`
                )
              ].join('');

              return `
                <tr class="pdf-row" data-topic-code="${escapeHtml(f.topicCode)}" data-search="${escapeHtml(searchText)}">
                  <td>
                    <div class="font-weight-bold"><i class="fas fa-file-pdf text-danger mr-1"></i> ${escapeHtml(f.filename)}</div>
                    <small class="text-muted">${f.sizeKb} KB • ${f.totalPages} Halaman • <strong>${f.chunkCount} Potongan Teks</strong></small>
                    <div class="mt-2">
                      <div class="d-flex justify-content-between align-items-center small mb-1">
                        <span class="text-${chunkingColor} font-weight-bold">Potongan teks: ${chunkingLabel}</span>
                        <strong>${chunkingPercent}%</strong>
                      </div>
                      <div class="progress" style="height:6px;">
                        <div class="progress-bar bg-${chunkingColor}" role="progressbar" style="width:${chunkingPercent}%"
                          aria-valuenow="${chunkingPercent}" aria-valuemin="0" aria-valuemax="100"></div>
                      </div>
                      <small class="text-muted d-block mt-1">Teks PDF terbaca: ${Number(f.readabilityPercent || 0)}%${f.warning ? ` • ${escapeHtml(f.warning)}` : ''}</small>
                    </div>
                  </td>
                  <td>
                    <form method="POST" action="${BASE_PATH}/admin/gemini-ai/pdf/assign-topic">
                      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                      <input type="hidden" name="filename" value="${escapeHtml(f.filename)}">
                      <select name="topic_code" class="form-control form-control-sm w-100" onchange="this.form.submit()">
                        ${selectOpts}
                      </select>
                    </form>
                    <small class="${isTopicEnabled ? 'text-success' : 'text-danger'}">
                      ${isTopicEnabled ? '● Aktif jadi sumber jawaban' : '● Materi nonaktif (tidak dipakai bot)'}
                    </small>
                  </td>
                  <td class="text-right">
                    <div class="d-flex flex-wrap justify-content-end" style="gap:4px;">
                    <button type="button" class="btn btn-xs btn-primary font-weight-bold" data-filename="${escapeHtml(f.filename)}" onclick="inspectPdfChunks(this.getAttribute('data-filename'))">
                      <i class="fas fa-search"></i> Lihat Potongan (${f.chunkCount})
                    </button>
                    <button type="button" class="btn btn-xs btn-outline-warning font-weight-bold" data-filename="${escapeHtml(f.filename)}" onclick="rebuildPdfFile(this.getAttribute('data-filename'))">
                      <i class="fas fa-sync-alt"></i> Proses Ulang
                    </button>
                    <form method="POST" action="${BASE_PATH}/admin/gemini-ai/pdf/delete" class="d-inline" onsubmit="return confirm('Hapus file PDF ini?');">
                      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                      <input type="hidden" name="filename" value="${escapeHtml(f.filename)}">
                      <button type="submit" class="btn btn-xs btn-outline-danger"><i class="fas fa-trash"></i></button>
                    </form>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')
        : '<tr id="pdfEmptyRow"><td colspan="3" class="text-center text-muted py-3">Belum ada file PDF di folder peraturan_pdf.</td></tr>';

      const relationshipRows = relationshipSummary.edges.length
        ? relationshipSummary.edges
            .map((edge) => {
              const targetFiles = edge.targetFiles.length
                ? edge.targetFiles.map(escapeHtml).join('<br>')
                : '<span class="text-muted">—</span>';
              const targetPasals = edge.targetPasals.length
                ? `<div class="small text-muted mt-1">Pasal: ${escapeHtml(edge.targetPasals.join(', '))}</div>`
                : '';
              const evidence = edge.evidence
                ? `<blockquote class="small mb-1">${escapeHtml(edge.evidence)}</blockquote>`
                : '<span class="small text-warning">Kutipan pendukung tidak ditemukan pada potongan teks.</span>';
              const reviewBadge = edge.reviewRecommended
                ? '<span class="badge badge-warning">Periksa kutipan</span>'
                : '<span class="badge badge-secondary">Rujukan umum</span>';
              return `
                <tr data-relation-category="${escapeHtml(edge.relation)}">
                  <td data-label="Peraturan terdampak / dirujuk"><strong>${escapeHtml(edge.targetCode)}</strong><div class="small text-muted">${targetFiles}</div></td>
                  <td data-label="Peraturan pengubah / sumber"><strong>${escapeHtml(edge.sourceCode)}</strong><div class="small text-muted">${escapeHtml(edge.sourceFile)}</div></td>
                  <td data-label="Jenis hubungan"><span class="badge badge-${edge.relation === 'references' ? 'secondary' : 'info'}">${escapeHtml(edge.relationLabel)}</span>${targetPasals}</td>
                  <td data-label="Bukti dari dokumen">${evidence}${edge.pageRange ? `<small class="text-muted">${escapeHtml(edge.pageRange)}</small>` : ''}</td>
                  <td data-label="Status">${reviewBadge}</td>
                </tr>`;
            })
            .join('')
        : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada keterkaitan peraturan yang terdeteksi.</td></tr>';
      const unlinkedDocumentRows = relationshipSummary.documentsWithoutDetectedRelationship.length
        ? relationshipSummary.documentsWithoutDetectedRelationship
            .map(
              (document) => `
                <tr>
                  <td data-label="Kode peraturan">${escapeHtml(document.regulationCode || 'Kode peraturan tidak dikenali')}</td>
                  <td data-label="File PDF">${escapeHtml(document.filename)}</td>
                  <td data-label="Teks terbaca">${document.readabilityPercent}%</td>
                  <td data-label="Catatan">${escapeHtml(document.warning || 'Belum ada pasangan PDF terkait yang terdeteksi.')}</td>
                </tr>`
            )
            .join('')
        : '<tr><td colspan="4" class="text-center text-muted py-3">Semua dokumen memiliki setidaknya satu keterkaitan terdeteksi.</td></tr>';
      const historyPanels = relationshipSummary.histories.length
        ? relationshipSummary.histories
            .map((history) => {
              const events = history.events
                .map((event, index) => {
                  const affectedPasals = event.targetPasals.length
                    ? `Pasal yang terpetakan: ${escapeHtml(event.targetPasals.join(', '))}`
                    : event.relation === 'revokes'
                      ? 'Peraturan dicabut seluruhnya; periksa kutipan dan ketentuan peralihan.'
                      : event.relation === 'partialRevokes'
                        ? 'Pencabutan sebagian terdeteksi; pasal belum terpetakan otomatis.'
                        : 'Pasal yang diubah belum terpetakan otomatis; periksa kutipan.';
                  const evidence = event.evidence
                    ? `<blockquote class="small mb-1">${escapeHtml(event.evidence)}</blockquote>`
                    : '';
                  const yearLabel = event.sourceYear ? `Tahun ${event.sourceYear}` : 'Tahun tidak diketahui';
                  return `
                    <li class="regulation-history-event">
                      <div class="d-flex flex-wrap align-items-center" style="gap:.35rem">
                        <strong>${index + 1}. ${escapeHtml(event.sourceCode)}</strong>
                        <span class="badge badge-info">${escapeHtml(event.relationLabel)}</span>
                        <small class="text-muted">${yearLabel}</small>
                      </div>
                      <div class="small mt-1">${affectedPasals}</div>
                      ${evidence}
                      <small class="text-muted">${escapeHtml(event.sourceFile)}${event.pageRange ? ` • ${escapeHtml(event.pageRange)}` : ''}</small>
                    </li>`;
                })
                .join('');
              const countLabel = history.events.length > 1
                ? `<span class="badge badge-primary ml-1">${history.events.length} update terdeteksi</span>`
                : '<span class="badge badge-secondary ml-1">1 update terdeteksi</span>';
              const sameYearNote = history.sameYearOrderUncertain
                ? '<div class="small text-warning mt-1">Ada beberapa update pada tahun yang sama; urutan pastinya perlu diperiksa dari tanggal berlaku.</div>'
                : '';
              return `
                <div class="card card-light regulation-history-card mb-2">
                  <div class="card-header py-2">
                    <strong>${escapeHtml(history.targetCode)}</strong>${countLabel}
                    <small class="text-muted ml-2">${history.targetFiles.map(escapeHtml).join(', ')}</small>
                  </div>
                  <div class="card-body py-2">
                    <ol class="regulation-history-list mb-0">${events}</ol>
                    ${sameYearNote}
                  </div>
                </div>`;
            })
            .join('')
        : '<div class="text-muted small">Belum ada histori perubahan atau pencabutan antara PDF yang sudah terunggah.</div>';

      const bodyHtml = `
        <style>
          .pdf-admin-page { width:100%; max-width:100%; min-width:0; overflow-x:hidden; }
          .pdf-admin-page .row { margin-left:0; margin-right:0; }
          .pdf-admin-page .card, .pdf-admin-page .card-body { min-width:0; }
          .pdf-admin-page .card-header { display:flex; flex-wrap:wrap; align-items:center; gap:.75rem; }
          .pdf-admin-page .card-tools { margin-left:auto; }
          .pdf-admin-page .table-responsive { width:100%; max-width:100%; overflow-x:auto; }
          .pdf-admin-page .pdf-list-table { width:100%; table-layout:fixed; }
          .pdf-admin-page .pdf-list-table th,
          .pdf-admin-page .pdf-list-table td { overflow-wrap:anywhere; vertical-align:middle; }
          .pdf-admin-page .pdf-list-table th:first-child { width:42%; }
          .pdf-admin-page .pdf-list-table th:nth-child(2) { width:30%; }
          .pdf-admin-page .pdf-list-table th:last-child { width:28%; }
          .pdf-admin-page .pdf-list-table .progress { min-width:0; }
          .pdf-admin-page .pdf-upload-form,
          .pdf-admin-page .pdf-upload-form .form-row,
          .pdf-admin-page .pdf-upload-form .form-group { min-width:0; max-width:100%; }
          .pdf-admin-page .pdf-upload-form input[type="file"],
          .pdf-admin-page .pdf-list-table select { width:100%; max-width:100%; min-width:0; }
          .regulation-relations-page { width:100%; max-width:100%; min-width:0; overflow-x:hidden; }
          .regulation-relations-page .table-responsive { width:100%; max-width:100%; overflow-x:hidden; }
          .regulation-relations-page .relation-table,
          .regulation-relations-page .unlinked-table { width:100%; table-layout:fixed; }
          .regulation-relations-page .relation-table th,
          .regulation-relations-page .relation-table td,
          .regulation-relations-page .unlinked-table th,
          .regulation-relations-page .unlinked-table td {
            white-space:normal;
            overflow-wrap:anywhere;
            word-break:break-word;
            vertical-align:top;
          }
          .regulation-relations-page .relation-table th:nth-child(1) { width:17%; }
          .regulation-relations-page .relation-table th:nth-child(2) { width:19%; }
          .regulation-relations-page .relation-table th:nth-child(3) { width:14%; }
          .regulation-relations-page .relation-table th:nth-child(4) { width:34%; }
          .regulation-relations-page .relation-table th:nth-child(5) { width:16%; }
          .regulation-relations-page blockquote { overflow-wrap:anywhere; }
          .regulation-relations-page .regulation-history-list { padding-left:1.35rem; }
          .regulation-relations-page .regulation-history-event { padding:.35rem 0 .65rem; }
          .regulation-relations-page .regulation-history-event + .regulation-history-event { border-top:1px solid #eee; }
          .regulation-relations-page .unlinked-table th:nth-child(1) { width:18%; }
          .regulation-relations-page .unlinked-table th:nth-child(2) { width:36%; }
          .regulation-relations-page .unlinked-table th:nth-child(3) { width:12%; }
          .regulation-relations-page .unlinked-table th:nth-child(4) { width:34%; }
          @media (max-width:767.98px) {
            .pdf-admin-page .pdf-list-table th:first-child { width:40%; }
            .pdf-admin-page .pdf-list-table th:nth-child(2) { width:32%; }
            .pdf-admin-page .pdf-list-table th:last-child { width:28%; }
            .pdf-admin-page .pdf-list-table .btn { white-space:normal; }
            .regulation-relations-page .relation-table,
            .regulation-relations-page .unlinked-table,
            .regulation-relations-page .relation-table thead,
            .regulation-relations-page .unlinked-table thead,
            .regulation-relations-page .relation-table tbody,
            .regulation-relations-page .unlinked-table tbody,
            .regulation-relations-page .relation-table tr,
            .regulation-relations-page .unlinked-table tr,
            .regulation-relations-page .relation-table td,
            .regulation-relations-page .unlinked-table td { display:block; width:100%; }
            .regulation-relations-page .relation-table thead,
            .regulation-relations-page .unlinked-table thead { display:none; }
            .regulation-relations-page .relation-table tr,
            .regulation-relations-page .unlinked-table tr {
              border:1px solid #dee2e6;
              border-radius:.25rem;
              margin-bottom:.75rem;
            }
            .regulation-relations-page .relation-table td,
            .regulation-relations-page .unlinked-table td {
              border:0;
              border-bottom:1px solid #eee;
              padding:.5rem .65rem;
            }
            .regulation-relations-page .relation-table td:last-child,
            .regulation-relations-page .unlinked-table td:last-child { border-bottom:0; }
            .regulation-relations-page .relation-table td::before,
            .regulation-relations-page .unlinked-table td::before {
              content:attr(data-label);
              display:block;
              margin-bottom:.2rem;
              color:#6c757d;
              font-size:.75rem;
              font-weight:700;
              text-transform:uppercase;
            }
            .regulation-relations-page .relation-table td[colspan]::before,
            .regulation-relations-page .unlinked-table td[colspan]::before { display:none; }
          }
        </style>
        <div class="container-fluid px-0 ${section === 'pdf' ? 'pdf-admin-page' : section === 'relations' ? 'regulation-relations-page' : ''}">
          <div class="d-flex flex-wrap align-items-center justify-content-between bg-white border rounded-lg shadow-sm p-3 mb-4">
            <div class="mb-2 mb-md-0">
              <div class="text-uppercase text-muted font-weight-bold small">Pengelolaan AI &amp; Materi</div>
              <div class="h5 mb-0 font-weight-bold">${section === 'pdf' ? 'Pustaka PDF & Potongan Teks' : section === 'relations' ? 'Rekap Keterkaitan Peraturan' : 'Provider & Persona AI'}</div>
            </div>
            <div class="btn-group bg-light p-1 rounded" role="group" aria-label="Menu Gemini AI">
              <a class="btn btn-sm ${section === 'providers' ? 'btn-primary' : 'btn-light'}" href="${BASE_PATH}/admin/gemini-ai/providers">
                <i class="fas fa-brain mr-1"></i> Provider AI
              </a>
              <a class="btn btn-sm ${section === 'pdf' ? 'btn-primary' : 'btn-light'}" href="${BASE_PATH}/admin/gemini-ai/pdf">
                <i class="fas fa-file-pdf mr-1"></i> PDF &amp; Potongan Teks
              </a>
              <a class="btn btn-sm ${section === 'relations' ? 'btn-primary' : 'btn-light'}" href="${BASE_PATH}/admin/gemini-ai/relations">
                <i class="fas fa-project-diagram mr-1"></i> Keterkaitan Peraturan
              </a>
              <a class="btn btn-sm btn-light" href="${BASE_PATH}/admin/gemini-ai/usage">
                <i class="fas fa-chart-bar mr-1"></i> Penggunaan AI
              </a>
            </div>
          </div>
        <div class="row mx-0">
          <!-- KOLOM KIRI: MULTI-AI PROVIDER (ADD, EDIT, TEST AI) & SYSTEM PROMPT -->
          <div class="col-12 ${section === 'providers' ? '' : 'd-none'}">
            <div class="card card-outline card-primary">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-brain mr-1"></i> Set Multi-AI Provider (Add, Edit &amp; Tes AI)</h3>
                <div class="card-tools">
                  <button type="button" class="btn btn-xs btn-success font-weight-bold" onclick="showAdminModal('addProviderModal')">
                    <i class="fas fa-plus"></i> Tambah AI
                  </button>
                  <form method="POST" action="${BASE_PATH}/admin/gemini-ai/providers/restore" class="d-inline ml-1" onsubmit="return confirm('Pulihkan daftar provider default?');">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-xs btn-outline-secondary">Reset Default</button>
                  </form>
                </div>
              </div>
              <div class="card-body p-0">
                <div id="providerTestAlert" class="p-2"></div>
                <div class="table-responsive">
                  <table class="table table-sm table-hover mb-0">
                    <thead class="thead-light">
                      <tr>
                        <th>Urutan</th>
                        <th>Provider &amp; Model</th>
                        <th>API Key</th>
                        <th>Status</th>
                        <th class="text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody>${providerRows}</tbody>
                  </table>
                </div>
              </div>
              <div class="card-footer bg-light">
                <label class="small font-weight-bold mb-1">Uji Coba Prompt AI Langsung:</label>
                <div class="input-group input-group-sm">
                  <select id="quickTestProviderId" class="form-control" style="max-width:190px;">
                    ${providers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}
                  </select>
                  <input type="text" id="quickTestPromptInput" class="form-control" value="Jelaskan singkat apa itu PPh Pasal 21." placeholder="Ketik prompt uji coba...">
                  <div class="input-group-append">
                    <button type="button" class="btn btn-info font-weight-bold" onclick="runQuickPromptTest()">
                      <i class="fas fa-play"></i> Tes Prompt
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div class="card card-outline card-secondary">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-comment-dots mr-1"></i> System Prompt &amp; Persona AI</h3>
              </div>
              <form method="POST" action="${BASE_PATH}/admin/gemini-ai/prompt/save">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <div class="card-body">
                  <textarea name="custom_system_prompt" rows="4" class="form-control form-control-sm" placeholder="Instruksi dasar persona PajakBot...">${escapeHtml(botState.customSystemPrompt || '')}</textarea>
                  <small class="text-muted">Sistem otomatis menambahkan daftar materi yang aktif (Enabled) dan potongan PDF relevan ke prompt ini.</small>
                </div>
                <div class="card-footer">
                  <button type="submit" class="btn btn-secondary btn-sm font-weight-bold">
                    <i class="fas fa-save mr-1"></i> Simpan System Prompt
                  </button>
                </div>
              </form>
            </div>
          </div>

          <!-- KOLOM KANAN: UPLOAD PDF MULTI-MATERI & INSPEKSI ISI CHUNK -->
          <div class="col-12 ${section === 'pdf' ? '' : 'd-none'}">
            <div class="card card-outline card-danger">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-file-pdf mr-1"></i> Dokumen PDF Peraturan &amp; Potongan Teks</h3>
                <div class="card-tools">
                  <a href="${BASE_PATH}/admin/chatbot/special-menus" class="btn btn-xs btn-outline-primary mr-1">
                    <i class="fas fa-layer-group"></i> Buat Menu Khusus
                  </a>
                  <form id="pdfRebuildForm" method="POST" action="${BASE_PATH}/admin/gemini-ai/pdf/rebuild" class="d-inline">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-xs btn-warning font-weight-bold">
                      <i class="fas fa-sync-alt"></i> Proses Ulang Semua PDF
                    </button>
                  </form>
                </div>
              </div>
              <div class="card-body">
                <form id="pdfUploadForm" method="POST" action="${BASE_PATH}/admin/gemini-ai/pdf/upload?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data" class="pdf-upload-form border rounded p-3 mb-3 bg-light">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="form-row align-items-end">
                    <div class="col-md-5 mb-2 mb-md-0">
                      <label class="small font-weight-bold mb-1">Materi Tujuan</label>
                      <select name="topic_code" class="form-control form-control-sm">${topicOptions}</select>
                    </div>
                    <div class="col-md-5 mb-2 mb-md-0">
                      <label class="small font-weight-bold mb-1">Pilih File PDF (tanpa batas jumlah)</label>
                      <input type="file" name="pdf_files" accept=".pdf" multiple class="form-control-file small" required>
                    </div>
                    <div class="col-md-2">
                      <button type="submit" class="btn btn-danger btn-sm btn-block font-weight-bold">Upload</button>
                    </div>
                  </div>
                </form>

                <div id="pdfProcessStatus" class="card border-0 shadow-sm mb-3 d-none" aria-live="polite">
                  <div class="card-body py-3">
                    <div class="d-flex align-items-center mb-2">
                      <span class="rounded-circle bg-primary text-white d-inline-flex align-items-center justify-content-center mr-2" style="width:32px;height:32px;">
                        <i id="pdfProcessIcon" class="fas fa-sync-alt"></i>
                      </span>
                      <div class="flex-grow-1">
                        <div id="pdfProcessLabel" class="font-weight-bold">Menyiapkan proses PDF...</div>
                        <small id="pdfProcessDetail" class="text-muted"></small>
                      </div>
                      <span id="pdfProcessPercent" class="badge badge-primary ml-2"></span>
                    </div>
                    <div class="progress" style="height:10px;">
                      <div id="pdfProcessBar" class="progress-bar progress-bar-striped progress-bar-animated bg-primary"
                        role="progressbar" style="width:0%" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
                    </div>
                  </div>
                </div>

                <form id="pdfSingleRebuildForm" method="POST" action="${BASE_PATH}/admin/gemini-ai/pdf/rebuild-one" class="d-none">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="filename">
                </form>

                <div class="border rounded p-3 mb-3 bg-white">
                  <div class="form-row align-items-end">
                    <div class="col-md-6 mb-2">
                      <label for="pdfSearchInput" class="small font-weight-bold">Cari PDF atau topik</label>
                      <input id="pdfSearchInput" type="search" class="form-control form-control-sm"
                        placeholder="Ketik nama file, kode, atau nama topik">
                    </div>
                    <div class="col-md-4 mb-2">
                      <label for="pdfTopicFilter" class="small font-weight-bold">Filter topik materi</label>
                      <select id="pdfTopicFilter" class="form-control form-control-sm">${topicFilterOptions}</select>
                    </div>
                    <div class="col-md-2 mb-2 d-flex">
                      <button type="button" class="btn btn-sm btn-primary flex-grow-1 mr-1" onclick="filterPdfRows()">
                        <i class="fas fa-search mr-1"></i> Cari
                      </button>
                      <button type="button" class="btn btn-sm btn-outline-secondary" onclick="resetPdfFilters()" title="Hapus filter">
                        <i class="fas fa-undo"></i>
                      </button>
                    </div>
                  </div>
                  <small id="pdfFilterSummary" class="text-muted" aria-live="polite"></small>
                </div>

                <div class="table-responsive">
                  <table class="table table-sm table-hover mb-0 pdf-list-table">
                    <thead class="thead-light">
                      <tr>
                        <th>File PDF &amp; Potongan Teks</th>
                        <th>Materi Peraturan</th>
                        <th class="text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${pdfRows}
                      <tr id="pdfNoResultsRow" class="d-none"><td colspan="3" class="text-center text-muted py-3">Tidak ditemukan PDF yang sesuai dengan pencarian/filter.</td></tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
          <div class="col-12 ${section === 'relations' ? '' : 'd-none'}">
            <div class="card card-outline card-info">
              <div class="card-header">
                <h3 class="card-title font-weight-bold"><i class="fas fa-project-diagram mr-1"></i> Peta Keterkaitan Peraturan</h3>
                <div class="card-tools">
                  <a class="btn btn-xs btn-outline-primary" href="${BASE_PATH}/admin/gemini-ai/pdf">
                    <i class="fas fa-file-pdf mr-1"></i> Kelola PDF
                  </a>
                </div>
              </div>
              <div class="card-body">
                <p class="text-muted">
                  Hanya hubungan antara PDF yang sudah diunggah dan terindeks yang ditampilkan. Hubungan dideteksi
                  otomatis dari teks tanpa panggilan AI; periksa kutipan dan halaman karena deteksi dapat keliru.
                  Dokumen tanpa pasangan terdeteksi belum tentu tidak memiliki hubungan.
                </p>
                <div class="row">
                  <div class="col-md-4"><div class="small-box bg-light"><div class="inner"><h3>${relationshipSummary.totalDocuments}</h3><p>Dokumen terindeks</p></div></div></div>
                  <div class="col-md-4"><div class="small-box bg-light"><div class="inner"><h3>${relationshipSummary.totalAmendments}</h3><p>Perubahan terdeteksi</p></div></div></div>
                  <div class="col-md-4"><div class="small-box bg-light"><div class="inner"><h3>${relationshipSummary.totalRevocations}</h3><p>Pencabutan terdeteksi</p></div></div></div>
                </div>
                <h5 class="font-weight-bold mt-3">Riwayat perubahan / pencabutan per peraturan</h5>
                <p class="small text-muted">Riwayat diurutkan berdasarkan tahun dan nomor peraturan. Pasal yang berhasil dipetakan serta kutipan bukti ditampilkan di tiap tahap.</p>
                ${historyPanels}
                <h5 class="font-weight-bold mt-4">Semua hubungan antarperaturan</h5>
                <div class="alert alert-light border small">
                  <strong>Mengubah/mencabut</strong> berarti teks peraturan menyatakan perubahan atau pencabutan.
                  <strong>Melaksanakan</strong> berarti aturan diterbitkan sebagai pelaksanaan aturan lain, bukan berarti mengubahnya.
                  <strong>Rujukan umum</strong> hanya menunjukkan peraturan disebut sebagai rujukan; itu bukan bukti perubahan atau pelaksanaan.
                </div>
                <div class="form-group row align-items-center mb-2">
                  <label for="relationCategoryFilter" class="col-sm-3 col-form-label font-weight-bold">Filter kategori hubungan</label>
                  <div class="col-sm-5">
                    <select id="relationCategoryFilter" class="form-control form-control-sm" onchange="filterRegulationRelationRows()">
                      <option value="">Semua kategori</option>
                      <option value="amends">Mengubah</option>
                      <option value="revokes">Mencabut</option>
                      <option value="partialRevokes">Mencabut sebagian</option>
                      <option value="implements">Melaksanakan</option>
                      <option value="references">Rujukan umum</option>
                    </select>
                  </div>
                  <div class="col-sm-4 small text-muted" id="relationFilterSummary" aria-live="polite"></div>
                </div>
                <div id="relationFilterNoResults" class="alert alert-secondary py-2 d-none" role="status">Tidak ada hubungan dalam kategori yang dipilih.</div>
                <div class="table-responsive">
                  <table id="regulationRelationTable" class="table table-sm table-bordered table-hover relation-table">
                    <thead class="thead-light">
                      <tr><th>Peraturan terdampak / dirujuk</th><th>Peraturan pengubah / sumber</th><th>Jenis hubungan</th><th>Bukti dari dokumen</th><th>Status</th></tr>
                    </thead>
                    <tbody>${relationshipRows}</tbody>
                  </table>
                </div>
                <script>
                  function filterRegulationRelationRows() {
                    var select = document.getElementById('relationCategoryFilter');
                    var table = document.getElementById('regulationRelationTable');
                    if (!select || !table) return;
                    var selected = select.value;
                    var rows = Array.from(table.querySelectorAll('tbody tr[data-relation-category]'));
                    var visible = 0;
                    rows.forEach(function (row) {
                      var show = !selected || row.getAttribute('data-relation-category') === selected;
                      row.classList.toggle('d-none', !show);
                      if (show) visible++;
                    });
                    var summary = document.getElementById('relationFilterSummary');
                    var noResults = document.getElementById('relationFilterNoResults');
                    if (summary) summary.textContent = rows.length ? 'Menampilkan ' + visible + ' dari ' + rows.length + ' hubungan.' : '';
                    if (noResults) noResults.classList.toggle('d-none', !rows.length || visible > 0);
                  }
                  filterRegulationRelationRows();
                </script>
                <h5 class="font-weight-bold mt-4">Dokumen terunggah tanpa pasangan PDF terdeteksi</h5>
                <div class="table-responsive">
                  <table class="table table-sm table-bordered unlinked-table">
                    <thead class="thead-light"><tr><th>Kode peraturan</th><th>File PDF</th><th>Teks terbaca</th><th>Catatan</th></tr></thead>
                    <tbody>${unlinkedDocumentRows}</tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
        </div>

        <!-- MODAL TAMBAH PROVIDER AI -->
        <div class="modal fade" id="addProviderModal" tabindex="-1" role="dialog">
          <div class="modal-dialog" role="document">
            <form method="POST" action="${BASE_PATH}/admin/gemini-ai/providers/add" class="modal-content">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="modal-header bg-success text-white">
                <h5 class="modal-title font-weight-bold">Tambah Provider AI Baru</h5>
                <button type="button" class="close text-white" data-dismiss="modal" data-bs-dismiss="modal">&times;</button>
              </div>
              <div class="modal-body">
                <div class="form-group">
                  <label class="small font-weight-bold">Tipe Provider</label>
                  <select name="type" id="add_ai_type" class="form-control form-control-sm" onchange="autofillProviderDefaults('add')">
                    <option value="gemini">Google Gemini</option>
                    <option value="groq">Groq (Llama / Mixtral)</option>
                    <option value="openai">OpenAI (GPT)</option>
                    <option value="openrouter">OpenRouter</option>
                    <option value="deepseek">DeepSeek</option>
                    <option value="huggingface_transformers">Hugging Face Transformers (Lokal, ONNX)</option>
                    <option value="custom">Custom OpenAI-Compatible</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="small font-weight-bold">Nama Label Provider</label>
                  <input type="text" name="name" id="add_ai_name" class="form-control form-control-sm" placeholder="Contoh: Gemini Key Cadangan 2" required>
                </div>
                <div class="form-group">
                  <label class="small font-weight-bold">API Key</label>
                  <input type="text" name="apiKey" id="add_ai_key" class="form-control form-control-sm" placeholder="AIza... atau sk-... (kosongkan jika Ollama lokal)">
                  <small class="form-text text-muted">API Key tidak diperlukan untuk Hugging Face Transformers lokal.</small>
                  <a id="add_ai_key_link" class="small" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">
                    <i class="fas fa-external-link-alt mr-1"></i>Buat/API Key Google Gemini
                  </a>
                </div>
                <div class="form-row">
                  <div class="form-group col-md-8">
                    <label class="small font-weight-bold">Nama Model</label>
                    <select id="add_ai_model_select" class="form-control form-control-sm" onchange="toggleCustomAiModel('add')">
                      <option value="gemini-2.5-flash">gemini-2.5-flash</option>
                    </select>
                    <input type="text" name="model" id="add_ai_model" class="form-control form-control-sm mt-1" value="gemini-2.5-flash" required>
                  </div>
                  <div class="form-group col-md-4">
                    <label class="small font-weight-bold">Prioritas</label>
                    <input type="number" name="priority" class="form-control form-control-sm" value="${providers.length + 1}" min="1">
                  </div>
                </div>
                <div class="form-group mb-0">
                  <label class="small font-weight-bold">Base URL Endpoint</label>
                  <input type="text" name="baseUrl" id="add_ai_baseurl" class="form-control form-control-sm" value="https://generativelanguage.googleapis.com/v1beta">
                  <small class="form-text text-muted">Untuk Hugging Face, model ONNX dijalankan lokal dan diunduh saat pertama digunakan; Base URL tidak diperlukan.</small>
                </div>
                <div id="addModalTestResult" class="mt-2"></div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-info mr-auto" onclick="testUnsavedProvider('add')">
                  <i class="fas fa-bolt"></i> Tes Koneksi Dulu
                </button>
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal" data-bs-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-success font-weight-bold">Simpan Provider</button>
              </div>
            </form>
          </div>
        </div>

        <!-- MODAL EDIT PROVIDER AI -->
        <div class="modal fade" id="editProviderModal" tabindex="-1" role="dialog">
          <div class="modal-dialog" role="document">
            <form method="POST" action="${BASE_PATH}/admin/gemini-ai/providers/update" class="modal-content">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <input type="hidden" name="id" id="edit_ai_id">
              <div class="modal-header bg-warning">
                <h5 class="modal-title font-weight-bold">Edit Konfigurasi Provider AI</h5>
                <button type="button" class="close" data-dismiss="modal" data-bs-dismiss="modal">&times;</button>
              </div>
              <div class="modal-body">
                <div class="form-group">
                  <label class="small font-weight-bold">Tipe Provider</label>
                  <select name="type" id="edit_ai_type" class="form-control form-control-sm" onchange="autofillProviderDefaults('edit')">
                    <option value="gemini">Google Gemini</option>
                    <option value="openai_compatible">OpenAI-Compatible (Groq / OpenAI / DeepSeek / OpenRouter)</option>
                    <option value="groq">Groq</option>
                    <option value="openai">OpenAI</option>
                    <option value="openrouter">OpenRouter</option>
                    <option value="deepseek">DeepSeek</option>
                    <option value="huggingface_transformers">Hugging Face Transformers (Lokal, ONNX)</option>
                    <option value="custom">Custom OpenAI-Compatible</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="small font-weight-bold">Nama Label Provider</label>
                  <input type="text" name="name" id="edit_ai_name" class="form-control form-control-sm" required>
                </div>
                <div class="form-group">
                  <label class="small font-weight-bold">API Key Baru (Kosongkan jika tidak diubah)</label>
                  <input type="text" name="apiKey" id="edit_ai_key" class="form-control form-control-sm" placeholder="Biarkan kosong untuk mempertahankan API Key lama">
                  <small class="form-text text-muted">API Key tidak diperlukan untuk Hugging Face Transformers lokal.</small>
                  <a id="edit_ai_key_link" class="small" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">
                    <i class="fas fa-external-link-alt mr-1"></i>Buat/API Key
                  </a>
                </div>
                <div class="form-row">
                  <div class="form-group col-md-8">
                    <label class="small font-weight-bold">Nama Model</label>
                    <select id="edit_ai_model_select" class="form-control form-control-sm" onchange="toggleCustomAiModel('edit')"></select>
                    <input type="text" name="model" id="edit_ai_model" class="form-control form-control-sm mt-1" required>
                  </div>
                  <div class="form-group col-md-4">
                    <label class="small font-weight-bold">Prioritas</label>
                    <input type="number" name="priority" id="edit_ai_priority" class="form-control form-control-sm" min="1">
                  </div>
                </div>
                <div class="form-group mb-0">
                  <label class="small font-weight-bold">Base URL Endpoint</label>
                  <input type="text" name="baseUrl" id="edit_ai_baseurl" class="form-control form-control-sm">
                  <small class="form-text text-muted">Untuk Hugging Face, model ONNX dijalankan lokal dan diunduh saat pertama digunakan; Base URL tidak diperlukan.</small>
                </div>
                <div id="editModalTestResult" class="mt-2"></div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-info mr-auto" onclick="testUnsavedProvider('edit')">
                  <i class="fas fa-bolt"></i> Tes Koneksi
                </button>
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal" data-bs-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-warning font-weight-bold">Update Provider</button>
              </div>
            </form>
          </div>
        </div>

        <!-- MODAL LIHAT ISI CHUNK PDF -->
        <div class="modal fade" id="pdfChunksModal" tabindex="-1" role="dialog">
          <div class="modal-dialog modal-xl" role="document">
            <div class="modal-content">
              <div class="modal-header bg-primary text-white">
                <div>
                  <h5 class="modal-title font-weight-bold" id="pdfChunksModalTitle">Lihat Potongan Teks PDF</h5>
                  <div class="small" id="pdfChunksModalSubtitle"></div>
                </div>
                <button type="button" class="close text-white" data-dismiss="modal" data-bs-dismiss="modal">&times;</button>
              </div>
              <div class="modal-body" id="pdfChunksModalBody" style="max-height:72vh;overflow-y:auto;"></div>
              <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal" data-bs-dismiss="modal">Tutup</button>
              </div>
            </div>
          </div>
        </div>

        <script>
          const AI_CSRF = ${JSON.stringify(csrfToken)};
          const AI_PROVIDER_CATALOG = ${JSON.stringify(geminiRag.AI_PROVIDERS || {})};
          const PDF_PROGRESS_URL = ${JSON.stringify(`${BASE_PATH}/admin/gemini-ai/pdf/progress/`)};
          let currentChunksData = { meta: null, chunks: [] };
          let pdfProgressPolling = false;

          function escapeChunkHtml(str) {
            return String(str || '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;');
          }
          const esc = escapeChunkHtml;

          async function parseJsonSafe(resp) {
            const raw = await resp.text();
            try {
              return JSON.parse(raw);
            } catch (_) {
              const clean = raw.replace(/<[^>]*>/g, ' ').trim();
              throw new Error(clean.slice(0, 180) || ('HTTP ' + resp.status));
            }
          }

          function showAdminModal(id) {
            const el = document.getElementById(id);
            if (!el) return;
            if (window.jQuery && typeof window.jQuery(el).modal === 'function') {
              window.jQuery(el).modal('show');
            } else if (window.bootstrap && window.bootstrap.Modal) {
              new window.bootstrap.Modal(el).show();
            }
          }

          function autofillProviderDefaults(prefix) {
            const type = document.getElementById(prefix + '_ai_type').value;
            const modelEl = document.getElementById(prefix + '_ai_model');
            const modelSelect = document.getElementById(prefix + '_ai_model_select');
            const urlEl = document.getElementById(prefix + '_ai_baseurl');
            const keyLink = document.getElementById(prefix + '_ai_key_link');
            const catalogType =
              type === 'openai_compatible' || type === 'custom'
                ? 'openai'
                : type;
            const preset = AI_PROVIDER_CATALOG[catalogType] || AI_PROVIDER_CATALOG.custom;
            const models = preset?.models || [];
            if (modelSelect) {
              modelSelect.innerHTML =
                models.map(function (m) {
                  return '<option value="' + escapeChunkHtml(m.id) + '">' + escapeChunkHtml(m.name) + '</option>';
                }).join('') +
                '<option value="__custom__">+ Tambah model manual / custom...</option>';
            }
            if (preset) {
              modelEl.value = preset.defaultModel || (models[0]?.id || '');
              urlEl.value =
                type === 'huggingface_transformers' ? '' : preset.baseUrl || urlEl.value;
            }
            if (keyLink) {
              keyLink.href = preset?.docsUrl || '#';
              keyLink.textContent = preset?.docsUrl
                ? '🔑 Buat/API Key ' + (preset.name || 'Provider')
                : 'Masukkan API Key atau gunakan endpoint lokal';
              keyLink.classList.toggle('d-none', !preset?.docsUrl);
            }
            if (modelSelect) modelSelect.value = modelEl.value;
          }

          function toggleCustomAiModel(prefix) {
            const select = document.getElementById(prefix + '_ai_model_select');
            const input = document.getElementById(prefix + '_ai_model');
            if (!select || !input) return;
            if (select.value === '__custom__') {
              input.value = '';
              input.placeholder = 'Ketik nama model, contoh: provider/model-v2';
              input.focus();
            } else {
              input.value = select.value;
            }
          }

          autofillProviderDefaults('add');

          function openEditProviderModal(btn) {
            const raw = btn.getAttribute('data-provider');
            if (!raw) return;
            let p;
            try {
              p = JSON.parse(raw);
            } catch (e) {
              alert('Data provider tidak valid: ' + e.message);
              return;
            }
            document.getElementById('edit_ai_id').value = p.id || '';
            const typeVal = String(p.type || 'gemini').toLowerCase();
            const typeEl = document.getElementById('edit_ai_type');
            typeEl.value = Array.from(typeEl.options).some((o) => o.value === typeVal) ? typeVal : 'gemini';
            autofillProviderDefaults('edit');
            document.getElementById('edit_ai_name').value = p.name || '';
            document.getElementById('edit_ai_key').value = '';
            document.getElementById('edit_ai_model').value = p.model || '';
            const editModelSelect = document.getElementById('edit_ai_model_select');
            if (editModelSelect) {
              const hasModel = Array.from(editModelSelect.options).some((o) => o.value === p.model);
              editModelSelect.value = hasModel ? p.model : '__custom__';
            }
            document.getElementById('edit_ai_priority').value = p.priority || 1;
            document.getElementById('edit_ai_baseurl').value = p.baseUrl || '';
            document.getElementById('editModalTestResult').innerHTML = '';
            showAdminModal('editProviderModal');
          }

          async function testAiProvider(id, customPrompt = '') {
            const box = document.getElementById('providerTestAlert');
            box.innerHTML = '<div class="alert alert-info py-1 px-2 mb-0 small">⏳ Menguji koneksi AI...</div>';
            try {
              const r = await fetch('${BASE_PATH}/admin/gemini-ai/providers/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': AI_CSRF },
                body: JSON.stringify({ id, prompt: customPrompt })
              });
              const d = await parseJsonSafe(r);
              if (d.ok && d.result && d.result.ok) {
                box.innerHTML = '<div class="alert alert-success py-1 px-2 mb-0 small">✅ <strong>' + esc(d.result.name) + '</strong> (' + esc(d.result.model) + ' • ' + Number(d.result.latencyMs || 0) + ' ms):<br>' + esc(d.result.reply) + '</div>';
              } else {
                box.innerHTML = '<div class="alert alert-danger py-1 px-2 mb-0 small">❌ Gagal: ' + esc(d.result?.error || d.error || 'Unknown error') + '</div>';
              }
            } catch (e) {
              box.innerHTML = '<div class="alert alert-danger py-1 px-2 mb-0 small">❌ Error: ' + esc(e.message) + '</div>';
            }
          }

          function runQuickPromptTest() {
            const id = document.getElementById('quickTestProviderId').value;
            const prompt = document.getElementById('quickTestPromptInput').value;
            testAiProvider(id, prompt);
          }

          async function testUnsavedProvider(prefix) {
            const targetBox = document.getElementById(prefix + 'ModalTestResult');
            const id = prefix === 'edit' ? document.getElementById('edit_ai_id').value : '__custom_preview__';
            const payload = {
              id,
              type: document.getElementById(prefix + '_ai_type').value,
              name: document.getElementById(prefix + '_ai_name').value,
              apiKey: document.getElementById(prefix + '_ai_key').value,
              model: document.getElementById(prefix + '_ai_model').value,
              baseUrl: document.getElementById(prefix + '_ai_baseurl').value
            };
            targetBox.innerHTML = '<div class="alert alert-info py-1 px-2 small mb-0">⏳ Menguji API Key &amp; Model...</div>';
            try {
              const r = await fetch('${BASE_PATH}/admin/gemini-ai/providers/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': AI_CSRF },
                body: JSON.stringify(payload)
              });
              const d = await parseJsonSafe(r);
              if (d.ok && d.result && d.result.ok) {
                targetBox.innerHTML = '<div class="alert alert-success py-1 px-2 small mb-0">✅ Sukses (' + Number(d.result.latencyMs || 0) + ' ms): ' + esc(d.result.reply) + '</div>';
              } else {
                targetBox.innerHTML = '<div class="alert alert-danger py-1 px-2 small mb-0">❌ Gagal: ' + esc(d.result?.error || d.error || 'Error') + '</div>';
              }
            } catch (e) {
              targetBox.innerHTML = '<div class="alert alert-danger py-1 px-2 small mb-0">❌ Error: ' + esc(e.message) + '</div>';
            }
          }

          function updatePdfProcessView(label, detail, percent, state = 'running') {
            const panel = document.getElementById('pdfProcessStatus');
            const bar = document.getElementById('pdfProcessBar');
            const icon = document.getElementById('pdfProcessIcon');
            const percentEl = document.getElementById('pdfProcessPercent');
            if (!panel || !bar) return;
            panel.classList.remove('d-none');
            document.getElementById('pdfProcessLabel').textContent = label;
            document.getElementById('pdfProcessDetail').textContent = detail || '';
            panel.classList.toggle('border-success', state === 'success');
            panel.classList.toggle('border-danger', state === 'error');
            panel.classList.toggle('border-warning', state === 'warning');
            bar.classList.toggle('bg-success', state === 'success');
            bar.classList.toggle('bg-danger', state === 'error');
            bar.classList.toggle('bg-warning', state === 'warning');
            bar.classList.toggle('bg-primary', state === 'running');
            bar.classList.toggle('progress-bar-animated', state === 'running');
            bar.style.width = percent === null ? '100%' : Math.max(0, Math.min(100, percent)) + '%';
            bar.setAttribute('aria-valuenow', percent === null ? '0' : String(Math.round(percent)));
            percentEl.textContent = percent === null ? '' : Math.round(percent) + '%';
            if (icon) {
              icon.className = state === 'success'
                ? 'fas fa-check'
                : state === 'error' || state === 'warning'
                  ? 'fas fa-exclamation'
                  : 'fas fa-sync-alt fa-spin';
            }
          }

          function createPdfJobId() {
            if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
            return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (char) {
              const random = Math.random() * 16 | 0;
              return (char === 'x' ? random : (random & 3 | 8)).toString(16);
            });
          }

          function showPdfIndexProgress(job) {
            const total = Number(job.total || 0);
            const current = Number(job.current || 0);
            let percent = total ? (Math.max(0, current - 1) / total) * 100 : null;
            let label = 'Menyiapkan indeks PDF...';
            let detail = total ? 'Dokumen ' + current + ' dari ' + total : 'Menyiapkan daftar dokumen.';

            if (job.stage === 'reading') {
              label = 'Membaca isi PDF...';
              detail = (job.filename || 'Dokumen') + ' • dokumen ' + current + ' dari ' + total;
            } else if (job.stage === 'chunking') {
              const chunkTotal = Number(job.chunkTotal || 0);
              const chunkCurrent = Number(job.chunkCurrent || 0);
              label = 'Menyusun potongan teks...';
              detail = (job.filename || 'Dokumen') + ' • potongan ' + chunkCurrent + ' dari ' + chunkTotal;
              if (total && chunkTotal) {
                percent = ((Math.max(0, current - 1) + chunkCurrent / chunkTotal) / total) * 100;
              } else {
                percent = null;
              }
            } else if (job.stage === 'indexing' && total) {
              percent = (current / total) * 100;
              label = 'Menyimpan indeks materi...';
              detail = 'Dokumen ' + current + ' dari ' + total + (job.filename ? ' • ' + job.filename : '');
            } else if (job.stage === 'file-failed') {
              percent = total ? (Math.max(0, current - 1) / total) * 100 : null;
              label = 'Satu PDF gagal diproses';
              detail = (job.filename || 'Dokumen') + ' • proses dilanjutkan untuk file berikutnya.';
              updatePdfProcessView(label, detail, total ? Math.min(99, percent || 0) : null, 'warning');
              return;
            }
            updatePdfProcessView(label, detail, total ? Math.min(99, percent || 0) : null);
          }

          async function pollPdfJob(jobId) {
            while (pdfProgressPolling) {
              await new Promise(function (resolve) { window.setTimeout(resolve, 650); });
              if (!pdfProgressPolling) return;
              try {
                const response = await fetch(PDF_PROGRESS_URL + encodeURIComponent(jobId), {
                  headers: { 'x-csrf-token': AI_CSRF }
                });
                if (response.status === 404) continue;
                const data = await parseJsonSafe(response);
                if (!response.ok || !data.ok) throw new Error(data.error || 'Gagal membaca progress PDF.');
                const job = data.job || {};
                if (job.status === 'failed') {
                  pdfProgressPolling = false;
                  updatePdfProcessView('Proses PDF gagal', job.message || 'Silakan coba lagi.', 100, 'error');
                  return;
                }
                if (job.status === 'completed') {
                  pdfProgressPolling = false;
                  updatePdfProcessView('Proses PDF selesai', job.message || 'Potongan teks berhasil diperbarui.', 100, 'success');
                  return;
                }
                if (job.status === 'completed_with_errors') {
                  pdfProgressPolling = false;
                  updatePdfProcessView('Proses selesai dengan file bermasalah', job.message, 100, 'warning');
                  return;
                }
                if (job.stage !== 'uploading') showPdfIndexProgress(job);
              } catch (error) {
                pdfProgressPolling = false;
                updatePdfProcessView('Progress tidak dapat dimuat', error.message, 100, 'error');
                return;
              }
            }
          }

          function filterPdfRows() {
            const search = String(document.getElementById('pdfSearchInput')?.value || '').trim().toLowerCase();
            const topicCode = String(document.getElementById('pdfTopicFilter')?.value || '');
            const rows = Array.from(document.querySelectorAll('.pdf-list-table .pdf-row'));
            let visible = 0;
            rows.forEach(function (row) {
              const matchesSearch = !search || String(row.getAttribute('data-search') || '').includes(search);
              const matchesTopic = !topicCode || row.getAttribute('data-topic-code') === topicCode;
              const show = matchesSearch && matchesTopic;
              row.classList.toggle('d-none', !show);
              if (show) visible += 1;
            });
            const hasFilter = Boolean(search || topicCode);
            const emptyRow = document.getElementById('pdfEmptyRow');
            const noResultsRow = document.getElementById('pdfNoResultsRow');
            if (emptyRow) emptyRow.classList.toggle('d-none', rows.length > 0 || hasFilter);
            if (noResultsRow) noResultsRow.classList.toggle('d-none', !hasFilter || visible > 0);
            const summary = document.getElementById('pdfFilterSummary');
            if (summary) {
              summary.textContent = rows.length
                ? 'Menampilkan ' + visible + ' dari ' + rows.length + ' file PDF.'
                : hasFilter
                  ? 'Tidak ditemukan PDF yang sesuai dengan pencarian/filter.'
                  : 'Belum ada file PDF untuk ditampilkan.';
            }
          }

          function resetPdfFilters() {
            const search = document.getElementById('pdfSearchInput');
            const topic = document.getElementById('pdfTopicFilter');
            if (search) search.value = '';
            if (topic) topic.value = '';
            filterPdfRows();
          }

          function rebuildPdfFile(filename) {
            if (!window.confirm('Proses ulang dan buat kembali potongan teks untuk file ini?')) return;
            const form = document.getElementById('pdfSingleRebuildForm');
            const filenameInput = form && form.querySelector('[name="filename"]');
            if (!form || !filenameInput) return;
            filenameInput.value = filename;
            submitPdfProcess(form, false, 'Menyiapkan proses ulang: ' + filename);
          }

          function submitPdfProcess(form, isUpload, taskLabel) {
            const jobId = createPdfJobId();
            const submitButton = form.querySelector('button[type="submit"]');
            if (submitButton) submitButton.disabled = true;
            updatePdfProcessView(
              isUpload ? 'Mengunggah file PDF...' : (taskLabel || 'Menyiapkan proses ulang semua PDF...'),
              isUpload ? 'Progress upload mengikuti data yang benar-benar terkirim.' : 'Proses penyusunan potongan teks berjalan di server.',
              isUpload ? 0 : null
            );
            pdfProgressPolling = true;
            pollPdfJob(jobId);

            const xhr = new XMLHttpRequest();
            xhr.open('POST', form.action);
            xhr.setRequestHeader('x-csrf-token', AI_CSRF);
            xhr.setRequestHeader('x-requested-with', 'XMLHttpRequest');
            xhr.setRequestHeader('x-pdf-job-id', jobId);
            if (isUpload) {
              xhr.upload.addEventListener('progress', function (event) {
                if (!event.lengthComputable) return;
                const percent = event.total ? (event.loaded / event.total) * 100 : 0;
                const sentMb = (event.loaded / 1048576).toFixed(1);
                const totalMb = (event.total / 1048576).toFixed(1);
                updatePdfProcessView('Mengunggah file PDF...', sentMb + ' dari ' + totalMb + ' MB terkirim.', percent);
              });
            }
            xhr.onload = function () {
              let data;
              try {
                data = JSON.parse(xhr.responseText);
              } catch (_) {
                data = { ok: false, error: 'Server mengembalikan respons yang tidak dapat dibaca.' };
              }
              if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
                pdfProgressPolling = false;
                updatePdfProcessView('Proses PDF gagal', data.error || 'Permintaan gagal (HTTP ' + xhr.status + ').', 100, 'error');
                if (submitButton) submitButton.disabled = false;
                return;
              }
              updatePdfProcessView(
                data.warning ? 'Proses selesai dengan file bermasalah' : 'Proses PDF selesai',
                data.message || 'Potongan teks berhasil diperbarui.',
                100,
                data.warning ? 'warning' : 'success'
              );
              window.setTimeout(function () { window.location.reload(); }, 1800);
            };
            xhr.onerror = function () {
              pdfProgressPolling = false;
              updatePdfProcessView('Koneksi terputus', 'Server tidak dapat dijangkau. Periksa log server sebelum mencoba ulang.', 100, 'error');
              if (submitButton) submitButton.disabled = false;
            };
            if (isUpload) {
              xhr.send(new FormData(form));
            } else {
              xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8');
              xhr.send(new URLSearchParams(new FormData(form)).toString());
            }
          }

          const pdfUploadForm = document.getElementById('pdfUploadForm');
          if (pdfUploadForm) {
            pdfUploadForm.addEventListener('submit', function (event) {
              event.preventDefault();
              if (!pdfUploadForm.reportValidity()) return;
              submitPdfProcess(pdfUploadForm, true);
            });
          }
          const pdfRebuildForm = document.getElementById('pdfRebuildForm');
          if (pdfRebuildForm) {
            pdfRebuildForm.addEventListener('submit', function (event) {
              event.preventDefault();
              submitPdfProcess(pdfRebuildForm, false);
            });
          }
          const pdfSearchInput = document.getElementById('pdfSearchInput');
          const pdfTopicFilter = document.getElementById('pdfTopicFilter');
          if (pdfSearchInput) {
            pdfSearchInput.addEventListener('input', filterPdfRows);
            pdfSearchInput.addEventListener('keydown', function (event) {
              if (event.key === 'Enter') {
                event.preventDefault();
                filterPdfRows();
              }
            });
          }
          if (pdfTopicFilter) pdfTopicFilter.addEventListener('change', filterPdfRows);
          filterPdfRows();

          function renderFilteredChunks() {
            const listEl = document.getElementById('chunkItemsList');
            const countEl = document.getElementById('chunkFilterCount');
            const kw = (document.getElementById('chunkSearchInput')?.value || '').toLowerCase().trim();
            if (!listEl) return;

            const filtered = kw
              ? currentChunksData.chunks.filter((c) => String(c.text || '').toLowerCase().includes(kw))
              : currentChunksData.chunks;

            if (countEl) {
              countEl.textContent = 'Menampilkan ' + filtered.length + ' dari ' + currentChunksData.chunks.length + ' potongan teks';
            }

            if (!filtered.length) {
              listEl.innerHTML = '<div class="alert alert-secondary mb-0">Tidak ada chunk yang cocok dengan kata kunci pencarian.</div>';
              return;
            }

            listEl.innerHTML = filtered
              .map(
                (c) =>
                  '<div class="border rounded p-2 mb-2 bg-light" id="chunk-card-' + Number(c.index || 0) + '">' +
                  '<div class="d-flex justify-content-between align-items-center mb-1">' +
                  '<span class="font-weight-bold text-primary">Potongan #' + Number(c.index || 0) + ' <span class="badge badge-secondary ml-1">' + escapeChunkHtml(c.pageRange || '-') + '</span></span>' +
                  '<span class="text-muted small">' + Number(c.charLength || String(c.text || '').length) + ' karakter</span>' +
                  '</div>' +
                  '<div style="white-space:pre-line;font-size:13px;">' + escapeChunkHtml(c.text) + '</div>' +
                  '</div>'
              )
              .join('');
          }

          function jumpToLastChunk() {
            if (!currentChunksData.chunks.length) return;
            const lastIdx = Number(currentChunksData.chunks[currentChunksData.chunks.length - 1].index || 0);
            const el = document.getElementById('chunk-card-' + lastIdx);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }

          async function inspectPdfChunks(filename) {
            const titleEl = document.getElementById('pdfChunksModalTitle');
            const subEl = document.getElementById('pdfChunksModalSubtitle');
            const bodyEl = document.getElementById('pdfChunksModalBody');
            titleEl.textContent = 'Potongan Teks PDF: ' + filename;
            subEl.textContent = 'Memuat potongan teks yang sudah diproses...';
            bodyEl.innerHTML = '<div class="text-center py-4"><i class="fas fa-spinner fa-spin"></i> Memuat data chunk...</div>';
            showAdminModal('pdfChunksModal');

            try {
              const r = await fetch('${BASE_PATH}/admin/gemini-ai/pdf/chunks?filename=' + encodeURIComponent(filename));
              const d = await parseJsonSafe(r);
              if (!d.ok || !d.chunks || !d.chunks.length) {
                bodyEl.innerHTML = '<div class="alert alert-warning">Belum ada potongan teks untuk file ini. PDF mungkin hasil scan gambar atau perlu diproses ulang.</div>';
                return;
              }
              currentChunksData = { meta: d.meta || {}, chunks: d.chunks || [] };
              const m = d.meta || {};
              subEl.innerHTML =
                'Total <strong>' + Number(m.totalPages || 0) + '</strong> halaman • ' +
                '<strong>' + d.chunks.length + '</strong> potongan teks • ' +
                '<strong>' + Number(m.totalChars || 0).toLocaleString('id-ID') + '</strong> karakter';

              bodyEl.innerHTML =
                '<div class="d-flex flex-wrap align-items-center mb-2">' +
                '<input type="text" id="chunkSearchInput" class="form-control form-control-sm mr-2" style="max-width:340px;" placeholder="Cari kata atau pasal di dalam potongan teks..." oninput="renderFilteredChunks()">' +
                '<button type="button" class="btn btn-sm btn-outline-primary mr-2" onclick="jumpToLastChunk()">Lompat ke Potongan Terakhir (#' + d.chunks.length + ')</button>' +
                '<span class="text-muted small ml-auto" id="chunkFilterCount"></span>' +
                '</div>' +
                '<div id="chunkItemsList"></div>';

              renderFilteredChunks();
            } catch (e) {
              bodyEl.innerHTML = '<div class="alert alert-danger">Gagal memuat chunks: ' + esc(e.message) + '</div>';
            }
          }
        </script>
      `;

      return renderPage(req, res, {
        title:
          section === 'pdf'
            ? 'PDF & Potongan Teks'
            : section === 'relations'
              ? 'Rekap Keterkaitan Peraturan'
              : 'Provider AI',
        activeMenu: `gemini-ai/${section}`,
        content: bodyHtml
      });
    } catch (err) {
      return handleMenuLoadError(req, res, err, 'Error: ' + escapeHtml(err.message));
    }
  };

  const renderAiUsagePage = async (req, res) => {
    try {
      const allowedPeriods = new Set(['daily', 'monthly', 'yearly']);
      const period = allowedPeriods.has(String(req.query.period || '').toLowerCase())
        ? String(req.query.period).toLowerCase()
        : 'daily';
      const summary = await getGeminiRag().getAiProviderUsageSummary(db, {
        period,
        year: req.query.year
      });
      const formatNumber = (value) => Number(value || 0).toLocaleString('id-ID');
      const periodLabels = {
        daily: 'Harian · 30 hari terakhir',
        monthly: `Bulanan · ${summary.year}`,
        yearly: 'Tahunan · seluruh catatan'
      };
      const usageRows = summary.rows.length
        ? summary.rows
            .map(
              (row) => `
                <tr>
                  <td class="text-nowrap">${escapeHtml(row.period)}</td>
                  <td>
                    <div class="font-weight-bold">${escapeHtml(row.providerName)}</div>
                    <small class="text-muted"><code>${escapeHtml(row.providerId)}</code> · Key ID <code>${escapeHtml(row.credentialTag.slice(0, 8))}</code></small>
                  </td>
                  <td><span class="badge badge-light">${escapeHtml(row.providerType)}</span></td>
                  <td><code>${escapeHtml(row.model)}</code></td>
                  <td>${escapeHtml(row.purpose)}</td>
                  <td class="text-right font-weight-bold">${formatNumber(row.requests)}</td>
                  <td class="text-right text-success">${formatNumber(row.successes)}</td>
                  <td class="text-right ${row.errors ? 'text-danger font-weight-bold' : ''}">${formatNumber(row.errors)}</td>
                  <td class="text-right">${formatNumber(row.inputTokens)}</td>
                  <td class="text-right">${formatNumber(row.outputTokens)}</td>
                </tr>`
            )
            .join('')
        : '<tr><td colspan="10" class="text-center text-muted py-4">Belum ada penggunaan AI pada rentang ini.</td></tr>';

      const content = `
        <div class="container-fluid px-0">
          <div class="d-flex flex-wrap align-items-center justify-content-between bg-white border rounded-lg shadow-sm p-3 mb-4">
            <div class="mb-2 mb-md-0">
              <div class="text-uppercase text-muted font-weight-bold small">Pengelolaan AI &amp; Materi</div>
              <div class="h5 mb-0 font-weight-bold">Rekap Penggunaan Provider AI</div>
            </div>
            <div class="btn-group bg-light p-1 rounded" role="group" aria-label="Menu Gemini AI">
              <a class="btn btn-sm btn-light" href="${BASE_PATH}/admin/gemini-ai/providers"><i class="fas fa-brain mr-1"></i> Provider AI</a>
              <a class="btn btn-sm btn-light" href="${BASE_PATH}/admin/gemini-ai/pdf"><i class="fas fa-file-pdf mr-1"></i> PDF &amp; Potongan Teks</a>
              <a class="btn btn-sm btn-primary" href="${BASE_PATH}/admin/gemini-ai/usage"><i class="fas fa-chart-bar mr-1"></i> Penggunaan AI</a>
            </div>
          </div>

          <div class="card card-outline card-primary">
            <div class="card-header d-flex flex-wrap align-items-center justify-content-between">
              <h3 class="card-title font-weight-bold"><i class="fas fa-chart-bar mr-1"></i> ${periodLabels[period]}</h3>
              <form method="GET" action="${BASE_PATH}/admin/gemini-ai/usage" class="form-inline">
                <label for="aiUsagePeriod" class="small font-weight-bold mr-2">Rekap</label>
                <select id="aiUsagePeriod" name="period" class="form-control form-control-sm mr-2" onchange="toggleAiUsageYear()">
                  <option value="daily" ${period === 'daily' ? 'selected' : ''}>Harian · 30 hari</option>
                  <option value="monthly" ${period === 'monthly' ? 'selected' : ''}>Bulanan · pilih tahun</option>
                  <option value="yearly" ${period === 'yearly' ? 'selected' : ''}>Tahunan · semua</option>
                </select>
                <span id="aiUsageYearWrap" class="mr-2" style="${period === 'monthly' ? '' : 'display:none;'}">
                  <input type="number" name="year" min="2000" max="${new Date().getFullYear() + 1}" value="${summary.year}" class="form-control form-control-sm" aria-label="Tahun rekap">
                </span>
                <button type="submit" class="btn btn-sm btn-primary"><i class="fas fa-filter mr-1"></i> Tampilkan</button>
              </form>
            </div>
            <div class="card-body">
              <div class="row">
                <div class="col-6 col-lg-3 mb-3"><div class="border rounded p-3 h-100"><small class="text-muted">Total request</small><div class="h4 mb-0">${formatNumber(summary.totals.requests)}</div></div></div>
                <div class="col-6 col-lg-3 mb-3"><div class="border rounded p-3 h-100"><small class="text-muted">Berhasil</small><div class="h4 mb-0 text-success">${formatNumber(summary.totals.successes)}</div></div></div>
                <div class="col-6 col-lg-3 mb-3"><div class="border rounded p-3 h-100"><small class="text-muted">Gagal</small><div class="h4 mb-0 text-danger">${formatNumber(summary.totals.errors)}</div></div></div>
                <div class="col-6 col-lg-3 mb-3"><div class="border rounded p-3 h-100"><small class="text-muted">Token tercatat (input + output)</small><div class="h4 mb-0">${formatNumber(summary.totals.inputTokens + summary.totals.outputTokens)}</div></div></div>
              </div>
              <p class="small text-muted mb-3">
                ${escapeHtml(summary.rangeLabel)}. Rekap per provider dan identitas key (Key ID adalah fingerprint SHA-256; API key asli tidak disimpan). Token hanya tersedia jika API provider mengirimkan metadata penggunaan. Tidak mencatat isi prompt.
              </p>
              <div class="table-responsive">
                <table class="table table-sm table-striped table-hover">
                  <thead class="thead-light">
                    <tr>
                      <th>Periode</th><th>Provider / Key</th><th>Tipe</th><th>Model</th><th>Tujuan</th>
                      <th class="text-right">Request</th><th class="text-right">Berhasil</th><th class="text-right">Gagal</th>
                      <th class="text-right">Token input</th><th class="text-right">Token output</th>
                    </tr>
                  </thead>
                  <tbody>${usageRows}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
        <script>
          function toggleAiUsageYear() {
            var select = document.getElementById('aiUsagePeriod');
            var wrap = document.getElementById('aiUsageYearWrap');
            wrap.style.display = select.value === 'monthly' ? '' : 'none';
          }
        </script>
      `;
      return renderPage(req, res, {
        pageTitle: 'Rekap Penggunaan AI',
        activeMenu: 'gemini-ai/usage',
        bodyHtml: content
      });
    } catch (err) {
      console.error('[AI PROVIDER USAGE REPORT]', err);
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal memuat rekap penggunaan provider AI.'
      );
    }
  };

  app.get(`${BASE_PATH}/admin/gemini-ai`, adminSession, (req, res) =>
    res.redirect(`${BASE_PATH}/admin/gemini-ai/providers`)
  );
  app.get(
    `${BASE_PATH}/admin/gemini-ai/usage`,
    adminSession,
    csrfProtection,
    renderAiUsagePage
  );
  app.get(`${BASE_PATH}/admin/gemini-ai/:section`, adminSession, csrfProtection, renderGeminiAiPage);

  // Endpoints Multi-AI CRUD & Test
  app.post(`${BASE_PATH}/admin/gemini-ai/providers/add`, adminSession, csrfProtection, async (req, res) => {
    try {
      await getGeminiRag().addCustomProvider(db, req.body);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Provider AI baru berhasil ditambahkan.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal menambah provider: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/providers/update`, adminSession, csrfProtection, async (req, res) => {
    try {
      await getGeminiRag().updateProviderConfig(db, req.body.id, req.body);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Konfigurasi provider AI berhasil diperbarui.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal update provider: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/providers/toggle`, adminSession, csrfProtection, async (req, res) => {
    try {
      await getGeminiRag().toggleProviderEnabled(db, req.body.id, req.body.enabled === '1');
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Status provider AI berhasil diubah.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal mengubah status: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/providers/delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      await getGeminiRag().deleteProvider(db, req.body.id);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Provider AI berhasil dihapus.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal menghapus provider: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/providers/restore`, adminSession, csrfProtection, async (req, res) => {
    try {
      await getGeminiRag().restoreDefaultProviders(db);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Daftar provider default dipulihkan.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal memulihkan: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/providers/test`, adminSession, csrfProtection, async (req, res) => {
    try {
      const result = await getGeminiRag().testSingleProvider(req.body.id, req.body, db);
      return res.json({ ok: true, result });
    } catch (err) {
      const offlineResponse = respondWithDbOfflineIfNeeded(req, res, err);
      if (offlineResponse) return offlineResponse;
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/prompt/save`, adminSession, csrfProtection, async (req, res) => {
    try {
      const prompt = String(req.body.custom_system_prompt || '').trim();
      await db.query(
        "INSERT INTO chatbot_settings (setting_key, setting_value) VALUES ('custom_system_prompt', ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)",
        [prompt]
      );
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'System Prompt AI berhasil disimpan.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/providers`, 'Gagal menyimpan prompt: ' + err.message, 'danger');
    }
  });

  // Endpoints PDF & Lihat Isi Chunk
  app.get(`${BASE_PATH}/admin/gemini-ai/pdf/chunks`, adminSession, (req, res) => {
    try {
      const filename = sanitizePdfFilename(req.query.filename);
      if (!filename) return res.status(400).json({ ok: false, error: 'Nama file PDF tidak valid.' });
      const data = getGeminiRag().getFileChunks(filename) || {};
      return res.json({
        ok: true,
        filename,
        meta: data.meta || {},
        chunks: Array.isArray(data.chunks) ? data.chunks : []
      });
    } catch (err) {
      const offlineResponse = respondWithDbOfflineIfNeeded(req, res, err);
      if (offlineResponse) return offlineResponse;
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get(`${BASE_PATH}/admin/gemini-ai/pdf/progress/:jobId`, adminSession, (req, res) => {
    const jobId = String(req.params.jobId || '');
    if (!pdfJobIdPattern.test(jobId)) {
      return res.status(400).json({ ok: false, error: 'ID proses PDF tidak valid.' });
    }
    const job = pdfProgressJobs.get(jobId);
    if (!job) return res.status(404).json({ ok: false, error: 'Status proses PDF tidak ditemukan.' });
    return res.json({ ok: true, job });
  });

  app.post(
    `${BASE_PATH}/admin/gemini-ai/pdf/upload`,
    adminSession,
    csrfProtection,
    beginPdfJob,
    (req, res, next) => {
      uploadPdf.array('pdf_files')(req, res, (err) => {
        if (err) {
          const alreadyChunked = err.code === 'PDF_ALREADY_CHUNKED';
          const repeatedInSelection = err.code === 'PDF_DUPLICATE_IN_UPLOAD';
          const filename = String(err.message || '').replace(/^PDF_(?:ALREADY_CHUNKED|DUPLICATE_IN_UPLOAD):/, '');
          const message = alreadyChunked
            ? `File "${filename}" sudah pernah diunggah dan berhasil dibuatkan chunk. Gunakan tombol Proses Ulang pada daftar PDF jika ingin membangun chunk kembali.`
            : repeatedInSelection
              ? `File "${filename}" dipilih lebih dari sekali. Pilih setiap PDF hanya satu kali.`
            : 'Gagal upload PDF: ' + err.message;
          if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
          return respondPdfJob(req, res, alreadyChunked ? 409 : 400, { ok: false, error: message });
        }
        return next();
      });
    },
    async (req, res) => {
      try {
        const files = req.files || [];
        if (!files.length) {
          const message = 'Pilih minimal 1 file PDF.';
          if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
          return respondPdfJob(req, res, 400, { ok: false, error: message });
        }
        const topicCode = String(req.body.topic_code || 'general').trim() || 'general';
        const geminiRag = getGeminiRag();
        for (const f of files) {
          await geminiRag.setPdfTopicMapping(db, f.filename, topicCode);
        }
        if (req.pdfJobId) {
          setPdfProgress(req.pdfJobId, {
            status: 'running',
            stage: 'indexing',
            message: 'Upload selesai. Menyiapkan proses pembacaan dan penyusunan potongan teks.'
          });
        }
        const indexResult = await geminiRag.indexAllPdfs(db, {
          force: false,
          logger: log,
          onProgress: (progress) => {
            if (req.pdfJobId) setPdfProgress(req.pdfJobId, Object.assign({ status: 'running' }, progress));
          }
        });
        await getChatbot().loadKnowledge(db);
        const failedCount = (indexResult.files || []).filter((file) => file.chunkingStatus === 'failed').length;
        const message = failedCount
          ? `${files.length} PDF diunggah ke materi "${topicCode}"; ${failedCount} PDF gagal dibuatkan potongan teks. Periksa status tiap file.`
          : `${files.length} file PDF berhasil diproses dan dibuatkan potongan teks untuk materi "${topicCode}".`;
        const status = failedCount ? 'completed_with_errors' : 'completed';
        if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status, stage: status, message });
        return respondPdfJob(req, res, 200, { ok: true, warning: failedCount > 0, message });
      } catch (e) {
        const message = 'Gagal memproses PDF: ' + e.message;
        if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
        return respondPdfJob(req, res, 500, { ok: false, error: message });
      }
    }
  );

  app.post(`${BASE_PATH}/admin/gemini-ai/pdf/assign-topic`, adminSession, csrfProtection, async (req, res) => {
    try {
      const filename = sanitizePdfFilename(req.body.filename);
      const topicCode = String(req.body.topic_code || 'general').trim() || 'general';
      if (!filename) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/pdf`, 'Nama file tidak valid.', 'danger');
      }
      const [specialMenuRefs] = await db.query(
        `SELECT m.menu_code
         FROM chatbot_special_menus m
         LEFT JOIN chatbot_special_menu_pdfs r ON r.menu_id = m.id
         WHERE m.source_pdf_filename = ? OR r.filename = ?
         LIMIT 1`,
        [filename, filename]
      );
      if (specialMenuRefs.length) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/gemini-ai/pdf`,
          'Topik PDF yang digunakan sebagai referensi menu khusus tidak dapat diubah dari halaman umum.',
          'danger'
        );
      }
      await getGeminiRag().setPdfTopicMapping(db, filename, topicCode);
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/gemini-ai/pdf`,
        `File "${filename}" dipindahkan ke materi "${topicCode}".`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/gemini-ai/pdf`,
        'Gagal memindahkan materi: ' + err.message,
        'danger'
      );
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/pdf/rebuild`, adminSession, csrfProtection, beginPdfJob, async (req, res) => {
    try {
      const indexResult = await getGeminiRag().indexAllPdfs(db, {
        force: true,
        logger: log,
        onProgress: (progress) => {
          if (req.pdfJobId) setPdfProgress(req.pdfJobId, Object.assign({ status: 'running' }, progress));
        }
      });
      await getChatbot().loadKnowledge(db);
      const failedCount = (indexResult.files || []).filter((file) => file.chunkingStatus === 'failed').length;
      const message = failedCount
        ? `Proses ulang selesai; ${failedCount} PDF gagal dibuatkan potongan teks. Periksa status tiap file.`
        : 'Potongan teks untuk semua PDF berhasil diperbarui.';
      const status = failedCount ? 'completed_with_errors' : 'completed';
      if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status, stage: status, message });
      return respondPdfJob(req, res, 200, { ok: true, warning: failedCount > 0, message });
    } catch (err) {
      const message = 'Gagal memproses ulang PDF: ' + err.message;
      if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
      return respondPdfJob(req, res, 500, { ok: false, error: message });
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/pdf/rebuild-one`, adminSession, csrfProtection, beginPdfJob, async (req, res) => {
    try {
      const filename = sanitizePdfFilename(req.body.filename);
      if (!filename) {
        const message = 'Nama file PDF tidak valid.';
        if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
        return respondPdfJob(req, res, 400, { ok: false, error: message });
      }

      const geminiRag = getGeminiRag();
      if (!geminiRag.listPdfFiles().some((file) => file.filename === filename)) {
        const message = 'File PDF tidak ditemukan.';
        if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
        return respondPdfJob(req, res, 404, { ok: false, error: message });
      }

      const indexResult = await geminiRag.indexAllPdfs(db, {
        force: true,
        targetFile: filename,
        logger: log,
        onProgress: (progress) => {
          if (req.pdfJobId) setPdfProgress(req.pdfJobId, Object.assign({ status: 'running' }, progress));
        }
      });
      await getChatbot().loadKnowledge(db);

      const fileResult = (indexResult.files || []).find((file) => file.filename === filename);
      const warning = !fileResult || fileResult.chunkingStatus !== 'success';
      const message = warning
        ? `File "${filename}" belum berhasil dibuat potongan teksnya. Periksa keterbacaan PDF atau coba unggah PDF yang dapat disalin teksnya.`
        : `File "${filename}" berhasil diproses menjadi ${fileResult.chunkCount} potongan teks. Teks terbaca ${fileResult.readabilityPercent}%.`;
      const status = warning ? 'completed_with_errors' : 'completed';
      if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status, stage: status, message });
      return respondPdfJob(req, res, 200, { ok: true, warning, message });
    } catch (err) {
      const message = 'Gagal memproses ulang PDF: ' + err.message;
      if (req.pdfJobId) setPdfProgress(req.pdfJobId, { status: 'failed', stage: 'failed', message });
      return respondPdfJob(req, res, 500, { ok: false, error: message });
    }
  });

  app.post(`${BASE_PATH}/admin/gemini-ai/pdf/delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      const filename = sanitizePdfFilename(req.body.filename);
      if (!filename) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/gemini-ai/pdf`, 'Nama file tidak valid.', 'danger');
      }
      const [specialMenuRefs] = await db.query(
        `SELECT m.menu_code
         FROM chatbot_special_menus m
         LEFT JOIN chatbot_special_menu_pdfs r ON r.menu_id = m.id
         WHERE m.source_pdf_filename = ? OR r.filename = ?
         LIMIT 1`,
        [filename, filename]
      );
      if (specialMenuRefs.length) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/gemini-ai/pdf`,
          'PDF masih digunakan sebagai referensi menu khusus. Lepaskan referensinya terlebih dahulu.',
          'danger'
        );
      }
      await getGeminiRag().deletePdfFile(db, filename);
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/gemini-ai/pdf`,
        `File "${filename}" berhasil dihapus.`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/gemini-ai/pdf`,
        'Gagal menghapus PDF: ' + err.message,
        'danger'
      );
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/special-menus`, adminSession, csrfProtection, async (req, res) => {
    try {
      const csrfToken = req.csrfToken();
      const [rows] = await db.query(
        `SELECT m.*, t.title AS topic_title, t.is_enabled AS topic_is_enabled
         FROM chatbot_special_menus m
         JOIN chatbot_topics t ON t.topic_code = m.topic_code
         ORDER BY m.sort_order ASC, m.id ASC`
      );
      const [referenceRows] = await db.query(
        'SELECT menu_id, filename FROM chatbot_special_menu_pdfs ORDER BY sort_order ASC, id ASC'
      );
      const referencesByMenu = new Map();
      for (const reference of referenceRows || []) {
        const menuId = Number(reference.menu_id);
        if (!referencesByMenu.has(menuId)) referencesByMenu.set(menuId, []);
        referencesByMenu.get(menuId).push(reference.filename);
      }
      const menus = specialMenuManager.loadMenuRows(rows);
      const menuByCode = new Map(menus.map((menu) => [menu.menuCode, menu]));
      const pdfFiles = getGeminiRag().listPdfFiles();
      const pdfByFilename = new Map(pdfFiles.map((pdf) => [pdf.filename, pdf]));
      const sourceOptions = (selectedFilename) => [
        '<option value="">Pilih PDF referensi</option>',
        ...pdfFiles.map(
          (pdf) =>
            `<option value="${escapeHtml(pdf.filename)}" ${pdf.filename === selectedFilename ? 'selected' : ''}>${escapeHtml(pdf.filename)} — ${escapeHtml(pdf.topicCode || 'general')}</option>`
        )
      ].join('');
      const menuRows = rows
        .map((row) => {
          const menu = menuByCode.get(row.menu_code);
          const enabled = Number(row.is_enabled) === 1 && Number(row.topic_is_enabled) === 1;
          const rawSourcePdfs = referencesByMenu.get(Number(row.id)) ||
            (row.source_pdf_filename || menu?.sourcePdf ? [row.source_pdf_filename || menu.sourcePdf] : []);
          const sourcePdfs = rawSourcePdfs.filter((filename) => /\.pdf$/i.test(filename));
          const sourceTexts = Array.isArray(menu?.sourceTexts) ? menu.sourceTexts : [];
          const referenceHtml = sourcePdfs.map((filename) => {
            const pdf = pdfByFilename.get(filename);
            const progress = Math.max(0, Math.min(100, Number(pdf?.chunkingPercent) || 0));
            const status = pdf?.chunkingStatus || 'belum diproses';
            return `<div class="mb-2"><div class="d-flex justify-content-between small"><span>${escapeHtml(filename)}</span><span>${escapeHtml(status)} · ${progress}%</span></div><div class="progress" style="height:6px"><div class="progress-bar ${progress === 100 ? 'bg-success' : 'bg-info'}" role="progressbar" style="width:${progress}%" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"></div></div></div>`;
          }).join('');
          const textReferenceHtml = sourceTexts.map((filename) =>
            `<div class="mb-1 small"><i class="far fa-file-alt mr-1"></i>${escapeHtml(filename)}</div>`
          ).join('');
          return `
            <tr>
              <td><code>${escapeHtml(row.menu_code)}</code></td>
              <td>
                <strong>${escapeHtml(row.title)}</strong>
                <div class="small text-muted">${escapeHtml(row.description || '')}</div>
                <div class="small text-info">Akses WhatsApp: ketik "${escapeHtml(String(row.trigger_keywords || '').split(',')[0].trim() || row.menu_code)}"</div>
              </td>
              <td><span class="badge badge-info">${escapeHtml(row.menu_type)}</span></td>
              <td><code>${escapeHtml(row.module_file)}</code></td>
              <td>
                <span class="badge badge-${enabled ? 'success' : 'secondary'}">${enabled ? 'Aktif' : 'Nonaktif'}</span>
                ${(sourcePdfs.length || sourceTexts.length) ? `<div class="mt-2">${referenceHtml}${textReferenceHtml}</div>` : ''}
              </td>
              <td class="text-right text-nowrap">
                ${row.menu_type === 'pdf_qa' || row.menu_type === 'wizard' ? `<button type="button" class="btn btn-sm btn-outline-primary mb-1" onclick="editSpecialMenu(${Number(row.id)})" data-menu="${escapeHtml(JSON.stringify({ menuCode: row.menu_code, title: row.title, description: row.description || '', triggerKeywords: row.trigger_keywords || '', sourcePdfs }))}"><i class="fas fa-edit mr-1"></i>Edit / Tambah Wizard</button><button type="button" class="btn btn-sm btn-outline-info mb-1 ml-1" onclick="window.openSpecialMenuPrompt(${Number(row.id)})"><i class="fas fa-magic mr-1"></i>Rekomendasi Prompt JS</button>` : ''}
                ${row.menu_code === 'kep239' ? `<form method="POST" action="${BASE_PATH}/admin/chatbot/special-menus/source-pdf" class="d-flex align-items-center mb-1"><input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}"><select class="form-control form-control-sm mr-1" name="filename" aria-label="PDF referensi KEP-239">${sourceOptions('')}</select><button class="btn btn-sm btn-outline-primary" type="submit">Tambah PDF</button></form>` : ''}
                <form method="POST" action="${BASE_PATH}/admin/chatbot/special-menus/toggle" class="d-inline">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="id" value="${Number(row.id)}">
                  <input type="hidden" name="is_enabled" value="${enabled ? '0' : '1'}">
                  <button type="submit" class="btn btn-sm btn-outline-${enabled ? 'warning' : 'success'}">
                    <i class="fas fa-power-off mr-1"></i>${enabled ? 'Nonaktifkan' : 'Aktifkan'}
                  </button>
                </form>
                ${row.menu_code !== 'kep239' ? `<form method="POST" action="${BASE_PATH}/admin/chatbot/special-menus/delete" class="d-inline" onsubmit="return confirm('Hapus menu khusus ini? File PDF tidak akan dihapus.');"><input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}"><input type="hidden" name="id" value="${Number(row.id)}"><button type="submit" class="btn btn-sm btn-outline-danger"><i class="fas fa-trash"></i></button></form>` : ''}
              </td>
            </tr>`;
        })
        .join('');
      const bodyHtml = `
        <div id="specialMenuProgress" class="card border-primary shadow d-none" role="status" aria-live="polite" style="position:fixed;left:50%;top:20%;transform:translateX(-50%);width:min(520px,92vw);z-index:2100;">
          <div class="card-body">
            <div class="d-flex align-items-center mb-2"><i class="fas fa-cog fa-spin text-primary fa-2x mr-3"></i><div><strong id="specialMenuProgressTitle">Memproses PDF...</strong><div id="specialMenuProgressDetail" class="small text-muted">Mohon jangan tutup halaman ini.</div></div></div>
            <div class="progress" style="height:8px"><div class="progress-bar progress-bar-striped progress-bar-animated" style="width:100%"></div></div>
          </div>
        </div>
        <div class="card card-outline card-primary">
          <div class="card-header">
            <h3 class="card-title font-weight-bold">Menu Khusus Chatbot</h3>
            <div class="small text-muted mt-1">Menu aktif akan ditampilkan pada menu utama bot. Pertanyaan di submenu PDF dibatasi ke dokumen referensi yang dipilih.</div>
          </div>
          <div class="card-body table-responsive">
            <table class="table table-hover table-sm">
              <thead><tr><th>Kode</th><th>Nama submenu</th><th>Jenis</th><th>Modul permanen</th><th>Status / Referensi</th><th></th></tr></thead>
              <tbody>${menuRows || '<tr><td colspan="6" class="text-center text-muted">Belum ada menu khusus.</td></tr>'}</tbody>
            </table>
          </div>
        </div>
        <div class="card card-outline card-success">
          <div class="card-header"><h3 class="card-title font-weight-bold">Buat Menu Khusus dari PDF/Teks dengan AI</h3></div>
          <div class="card-body">
            <p class="small text-muted">AI akan membaca seluruh materi referensi lalu membuat modul JavaScript permanen interaktif di <code>modules/special_menus/</code>. Kode dihasilkan hanya sebagai data alur menu dan divalidasi sebelum dipakai.</p>
            <form method="POST" action="${BASE_PATH}/admin/chatbot/special-menus/create?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data" class="special-menu-upload-form">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="form-row">
                <div class="form-group col-md-3">
                  <label for="special_menu_code">Kode menu</label>
                  <input id="special_menu_code" name="menu_code" class="form-control" maxlength="55" pattern="[a-z][a-z0-9_]{1,54}" required>
                  <small class="form-text text-muted">Huruf kecil, angka, garis bawah.</small>
                </div>
                <div class="form-group col-md-5">
                  <label for="special_menu_title">Nama submenu</label>
                  <input id="special_menu_title" name="title" class="form-control" maxlength="200" required>
                </div>
                <div class="form-group col-md-4">
                  <label for="special_menu_triggers">Kata pemicu menu (pisahkan koma)</label>
                  <input id="special_menu_triggers" name="trigger_keywords" class="form-control" maxlength="5000" placeholder="contoh: panduan aturan x" required>
                </div>
              </div>
              <div class="form-row align-items-end">
                <div class="form-group col-md-8">
                  <label for="special_menu_description">Keterangan</label>
                  <input id="special_menu_description" name="description" class="form-control" maxlength="5000">
                </div>
                <div class="form-group col-md-4">
                  <label for="special_menu_pdf">Sumber materi (PDF/Teks, bisa pilih beberapa)</label>
                  <input id="special_menu_pdf" name="pdf_files" type="file" accept=".pdf,.txt,.md,.csv,.json,application/pdf,text/plain,text/markdown,text/csv,application/json" class="form-control-file" multiple required>
                </div>
              </div>
              <div class="form-group">
                <div class="custom-control custom-checkbox">
                  <input type="checkbox" class="custom-control-input" id="special_menu_minimal" name="generation_mode" value="minimal" checked>
                  <label class="custom-control-label" for="special_menu_minimal">
                    Buat versi minimal dulu (hemat token). Menu/submenu tambahan dapat ditambahkan kemudian melalui tombol <strong>Tambah Sumber &amp; Wizard</strong>.
                  </label>
                </div>
              </div>
              <button type="submit" class="btn btn-success"><i class="fas fa-upload mr-1"></i>Upload &amp; Buat Submenu</button>
            </form>
          </div>
        </div>
        <div class="modal fade" id="specialMenuPromptModal" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-xl" role="document">
            <div class="modal-content">
              <div class="modal-header"><h5 class="modal-title font-weight-bold">Rekomendasi Prompt Pembuatan JS</h5><button type="button" class="close" data-dismiss="modal" aria-label="Tutup"><span aria-hidden="true">&times;</span></button></div>
              <div class="modal-body">
                <div id="specialMenuPromptLoading" class="text-primary small"><i class="fas fa-spinner fa-spin mr-1"></i> Menyiapkan prompt dari PDF, teks, dan chunk yang tersimpan...</div>
                <textarea id="specialMenuPromptText" class="form-control" rows="18" readonly style="font-family:monospace;font-size:12px"></textarea>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-outline-secondary" onclick="copySpecialMenuPrompt()"><i class="fas fa-copy mr-1"></i>Salin Prompt</button>
                <button type="button" class="btn btn-secondary" data-dismiss="modal">Tutup</button>
              </div>
            </div>
          </div>
        </div>
        <div class="modal fade" id="editSpecialMenuModal" tabindex="-1" role="dialog" aria-labelledby="editSpecialMenuTitle" aria-hidden="true">
          <div class="modal-dialog modal-lg" role="document">
            <form method="POST" action="${BASE_PATH}/admin/chatbot/special-menus/edit?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data" class="modal-content special-menu-upload-form">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <input type="hidden" name="id" id="edit_special_menu_id">
              <div class="modal-header"><h5 class="modal-title" id="editSpecialMenuTitle">Edit Menu Khusus</h5><button type="button" class="close" data-dismiss="modal" aria-label="Tutup"><span aria-hidden="true">&times;</span></button></div>
              <div class="modal-body">
                <div class="form-group"><label for="edit_special_menu_title">Nama submenu</label><input id="edit_special_menu_title" name="title" class="form-control" maxlength="200" required></div>
                <div class="form-group"><label for="edit_special_menu_description">Keterangan</label><textarea id="edit_special_menu_description" name="description" class="form-control" maxlength="5000" rows="2"></textarea></div>
                <div class="form-group"><label for="edit_special_menu_triggers">Kata pemicu (pisahkan koma)</label><textarea id="edit_special_menu_triggers" name="trigger_keywords" class="form-control" maxlength="5000" rows="2" required></textarea></div>
                <div class="form-group"><label for="edit_special_menu_pdfs">Tambah sumber &amp; submenu/wizard lain</label><input id="edit_special_menu_pdfs" name="pdf_files" type="file" accept=".pdf,.txt,.md,.csv,.json,application/pdf,text/plain,text/markdown,text/csv,application/json" class="form-control-file" multiple><small class="form-text text-muted">Tambahkan PDF/chunk teks baru; AI akan memperluas menu yang sudah ada tanpa menghapus prosedur lama.</small></div>
                <div class="form-group"><label for="edit_special_menu_js">Tautkan file JS dari aplikasi terpisah</label><input id="edit_special_menu_js" name="pdf_files" type="file" accept=".js,text/javascript,application/javascript" class="form-control-file"><small class="form-text text-muted">JS harus mengekspor <code>specialMenu</code>, <code>isWizardTrigger</code>, dan <code>handleWizardStep</code>. Setelah lolos validasi, file akan dipakai sebagai modul menu.</small></div>
                <div class="form-group mb-0"><label>PDF terpasang (centang untuk melepas)</label><div id="edit_special_menu_references" class="border rounded p-2"></div></div>
              </div>
              <div class="modal-footer"><button type="button" class="btn btn-secondary" data-dismiss="modal">Batal</button><button type="submit" class="btn btn-primary">Simpan Perubahan</button></div>
            </form>
          </div>
        </div>
        <script>
          const SPECIAL_MENU_CSRF = ${JSON.stringify(csrfToken)};
          window.openSpecialMenuPrompt = async function (id) {
            var loading = document.getElementById('specialMenuPromptLoading');
            var textarea = document.getElementById('specialMenuPromptText');
            if (!loading || !textarea) return;
            loading.classList.remove('d-none');
            loading.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Menyiapkan prompt dari PDF, teks, dan chunk yang tersimpan...';
            textarea.value = '';
            try {
              var promptModal = document.getElementById('specialMenuPromptModal');
              if (!promptModal) throw new Error('Dialog prompt tidak ditemukan. Muat ulang halaman.');
              if (window.bootstrap && window.bootstrap.Modal) {
                window.bootstrap.Modal.getOrCreateInstance(promptModal).show();
              } else if (window.jQuery && typeof window.jQuery(promptModal).modal === 'function') {
                window.jQuery(promptModal).modal('show');
              } else {
                promptModal.style.display = 'block';
                promptModal.classList.add('show');
                promptModal.setAttribute('aria-modal', 'true');
                document.body.classList.add('modal-open');
              }
              var r = await fetch('${BASE_PATH}/admin/chatbot/special-menus/prompt/' + encodeURIComponent(id), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': SPECIAL_MENU_CSRF },
                body: JSON.stringify({ _csrf: SPECIAL_MENU_CSRF })
              });
              var d = await r.json().catch(function () { return {}; });
              if (!r.ok || !d.ok || typeof d.prompt !== 'string' || !d.prompt.trim()) {
                throw new Error(d.error || 'Server tidak mengembalikan prompt.');
              }
              textarea.value = d.prompt;
              loading.classList.add('d-none');
            } catch (err) {
              loading.classList.remove('d-none');
              loading.textContent = 'Gagal: ' + err.message;
            }
          };
          async function copySpecialMenuPrompt() {
            var textarea = document.getElementById('specialMenuPromptText');
            if (!textarea.value) return;
            await navigator.clipboard.writeText(textarea.value);
            alert('Prompt berhasil disalin.');
          }
          function editSpecialMenu(id) {
            var button = document.querySelector('[onclick="editSpecialMenu(' + id + ')"]');
            var menu = JSON.parse(button.getAttribute('data-menu'));
            document.getElementById('edit_special_menu_id').value = id;
            document.getElementById('edit_special_menu_title').value = menu.title || '';
            document.getElementById('edit_special_menu_description').value = menu.description || '';
            document.getElementById('edit_special_menu_triggers').value = menu.triggerKeywords || '';
            var container = document.getElementById('edit_special_menu_references');
            container.textContent = '';
            (menu.sourcePdfs || []).forEach(function (filename) {
              var label = document.createElement('label');
              label.className = 'd-block mb-1';
              var checkbox = document.createElement('input');
              checkbox.type = 'checkbox';
              checkbox.name = 'remove_pdf_filenames';
              checkbox.value = filename;
              checkbox.className = 'mr-2';
              label.appendChild(checkbox);
              label.appendChild(document.createTextNode(filename));
              container.appendChild(label);
            });
            if (!menu.sourcePdfs || !menu.sourcePdfs.length) container.textContent = 'Belum ada PDF terpasang.';
            var modal = document.getElementById('editSpecialMenuModal');
            modal.style.display = 'block';
            modal.classList.add('show');
            modal.setAttribute('aria-modal', 'true');
            document.body.classList.add('modal-open');
          }
          document.querySelectorAll('#editSpecialMenuModal [data-dismiss="modal"]').forEach(function (button) {
            button.addEventListener('click', function () {
              var modal = document.getElementById('editSpecialMenuModal');
              modal.style.display = 'none';
              modal.classList.remove('show');
              modal.removeAttribute('aria-modal');
              document.body.classList.remove('modal-open');
            });
          });
          document.querySelectorAll('.special-menu-upload-form').forEach(function (form) {
            form.addEventListener('submit', function (event) {
              if (!form.reportValidity()) {
                event.preventDefault();
                return;
              }
              var progress = document.getElementById('specialMenuProgress');
              var title = document.getElementById('specialMenuProgressTitle');
              var detail = document.getElementById('specialMenuProgressDetail');
              if (!progress) return;
              progress.classList.remove('d-none');
              title.textContent = 'Mengunggah dan menyiapkan PDF...';
              detail.textContent = 'File sedang dikirim. Lama proses bergantung pada ukuran dan jumlah PDF.';
              form.querySelectorAll('button[type="submit"]').forEach(function (button) { button.disabled = true; });
              window.setTimeout(function () {
                title.textContent = 'Membaca PDF dan membuat potongan teks...';
                detail.textContent = 'Proses berjalan di server. Mohon tunggu sampai halaman selesai diperbarui.';
              }, 1800);
            });
          });
        </script>`;
      return renderPage(req, res, {
        title: 'Menu Khusus Chatbot',
        activeMenu: 'chatbot-special-menus',
        content: bodyHtml
      });
    } catch (err) {
      return handleMenuLoadError(req, res, err, 'Error: ' + escapeHtml(err.message));
    }
  });

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/create`,
    adminSession,
    csrfProtection,
    (req, res, next) => specialMenuUpload(req, res, (err) => {
      if (err) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/special-menus`,
          `Gagal upload PDF: ${err.message}`,
          'danger'
        );
      }
      return next();
    }),
    async (req, res) => {
      const target = `${BASE_PATH}/admin/chatbot/special-menus`;
      const uploadedFiles = req.files || [];
      let topicCreated = false;
      let moduleCreated = false;
      let menuInserted = false;
      let menuCode = '';
      let topicCode = '';
      try {
        menuCode = String(req.body.menu_code || '').trim();
        const title = String(req.body.title || '').trim();
        const description = String(req.body.description || '').trim();
        const triggerKeywords = String(req.body.trigger_keywords || '').trim();
        if (!uploadedFiles.length) throw new Error('Pilih minimal satu file PDF atau teks sebagai sumber materi.');
        specialMenuManager.getGeneratedModuleFile(menuCode);
        if (!title || title.length > 200 || description.length > 5000) {
          throw new Error('Nama submenu wajib diisi; keterangan maksimal 5.000 karakter.');
        }
        if (!triggerKeywords || triggerKeywords.length > 5000) {
          throw new Error('Kata pemicu wajib diisi dan maksimal 5.000 karakter.');
        }
        if (!triggerKeywords.split(',').map((item) => item.trim()).filter(Boolean).length) {
          throw new Error('Isi minimal satu kata pemicu menu.');
        }
        topicCode = `sm_${menuCode}`;
        const [duplicates] = await db.query(
          'SELECT menu_code FROM chatbot_special_menus WHERE menu_code = ? UNION SELECT topic_code FROM chatbot_topics WHERE topic_code = ? LIMIT 1',
          [menuCode, topicCode]
        );
        if (duplicates.length) throw new Error('Kode submenu atau topik sudah digunakan.');

        await db.query(
          `INSERT INTO chatbot_topics
           (topic_code, title, category, description, trigger_keywords, system_prompt_addon,
            has_wizard, is_ai_learned_target, sort_order, is_enabled)
           VALUES (?, ?, 'Khusus', ?, ?, ?, 0, 1, 100, 1)`,
          [
            topicCode,
            title,
            description,
            triggerKeywords,
            `Jawab pertanyaan menu khusus "${title}" hanya berdasarkan PDF referensi yang dipetakan pada topik ${topicCode}. Jika ketentuan tidak ditemukan di dokumen itu, jelaskan bahwa sumber referensi belum memuat jawabannya.`
          ]
        );
        topicCreated = true;
        const geminiRag = getGeminiRag();
        const sourcePdfs = uploadedFiles
          .filter((file) => path.extname(file.filename).toLowerCase() === '.pdf')
          .map((file) => file.filename);
        const sourceTexts = uploadedFiles
          .filter((file) => /\.(txt|md|csv|json)$/i.test(file.filename))
          .map((file) => path.basename(file.path));
        for (const filename of sourcePdfs) {
          await geminiRag.setPdfTopicMapping(db, filename, topicCode);
        }
        const indexedFiles = [];
        for (const filename of sourcePdfs) {
          const indexResult = await geminiRag.indexAllPdfs(db, {
            force: false,
            targetFile: filename,
            logger: log
          });
          indexedFiles.push(...(indexResult.files || []));
        }
        const currentFiles = new Map(geminiRag.listPdfFiles().map((file) => [file.filename, file]));
        for (const filename of sourcePdfs) {
          const indexedFile = indexedFiles.find((file) => file.filename === filename || file.name === filename);
          const currentFile = currentFiles.get(filename);
          if (
            !currentFile ||
            currentFile.chunkingStatus !== 'success' ||
            (indexedFile && indexedFile.chunkingStatus === 'failed')
          ) {
            throw new Error(`PDF "${filename}" berhasil diunggah tetapi gagal diindeks.`);
          }
        }

        const aiModule = await specialMenuManager.createAiWizardModule({
          menuCode,
          title,
          description,
          topicCode,
          sourcePdfs,
          sourceTexts,
          triggerKeywords,
          generationMode: req.body.generation_mode === 'minimal' ? 'minimal' : 'full'
        }, geminiRag, db);
        const moduleFile = aiModule.moduleFile;
        moduleCreated = true;
        await db.query(
          `INSERT INTO chatbot_special_menus
           (menu_code, module_file, menu_type, title, description, topic_code, source_pdf_filename,
            trigger_keywords, is_enabled, sort_order)
           VALUES (?, ?, 'wizard', ?, ?, ?, ?, ?, 1, 100)`,
          [menuCode, moduleFile, title, description, topicCode, sourcePdfs[0] || sourceTexts[0] || '', triggerKeywords]
        );
        menuInserted = true;
        const [createdMenus] = await db.query('SELECT id FROM chatbot_special_menus WHERE menu_code = ? LIMIT 1', [menuCode]);
        if (!createdMenus.length) throw new Error('Data menu khusus tidak ditemukan setelah dibuat.');
        for (let index = 0; index < sourcePdfs.length; index += 1) {
          await db.query(
            `INSERT INTO chatbot_special_menu_pdfs (menu_id, filename, previous_topic_code, sort_order)
             VALUES (?, ?, 'general', ?)`,
            [createdMenus[0].id, sourcePdfs[index], index]
          );
        }
        await getChatbot().loadKnowledge(db);
        const accessTrigger = triggerKeywords.split(',')[0].trim() || menuCode;
        return redirectWithFlash(
          req,
          res,
          target,
          `Menu khusus "${title}" berhasil dibuat. Akses di WhatsApp dengan mengetik "${accessTrigger}". Modul: modules/special_menus/${menuCode}.js`
        );
      } catch (err) {
        if (menuInserted) {
          try {
            await db.query('DELETE FROM chatbot_special_menus WHERE menu_code = ?', [menuCode]);
          } catch (cleanupErr) {
            console.warn('[AdminSpecialMenu] Gagal membersihkan data menu:', cleanupErr.message);
          }
        }
        if (moduleCreated) {
          try {
            specialMenuManager.deleteGeneratedModule(menuCode);
          } catch (cleanupErr) {
            console.warn('[AdminSpecialMenu] Gagal membersihkan modul:', cleanupErr.message);
          }
        }
        for (const uploadedFile of uploadedFiles) {
          try {
            await getGeminiRag().deletePdfFile(db, uploadedFile.filename);
          } catch (cleanupErr) {
            console.warn('[AdminSpecialMenu] Gagal membersihkan PDF:', cleanupErr.message);
            if (fs.existsSync(uploadedFile.path)) fs.unlinkSync(uploadedFile.path);
          }
        }
        if (topicCreated) {
          try {
            await db.query('DELETE FROM chatbot_topics WHERE topic_code = ?', [topicCode]);
          } catch (cleanupErr) {
            console.warn('[AdminSpecialMenu] Gagal membersihkan topik:', cleanupErr.message);
          }
        }
        return redirectWithFlash(req, res, target, `Gagal membuat menu khusus: ${err.message}`, 'danger');
      }
    }
  );

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/edit`,
    adminSession,
    csrfProtection,
    (req, res, next) => specialMenuUpload(req, res, (err) => {
      if (err) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/chatbot/special-menus`, `Gagal upload PDF: ${err.message}`, 'danger');
      }
      return next();
    }),
    async (req, res) => {
      const target = `${BASE_PATH}/admin/chatbot/special-menus`;
      const uploadedFiles = req.files || [];
      let persisted = false;
      try {
        const id = parsePositiveId(req.body.id);
        const title = String(req.body.title || '').trim();
        const description = String(req.body.description || '').trim();
        const triggerKeywords = String(req.body.trigger_keywords || '').trim();
        if (!id) throw new Error('ID menu khusus tidak valid.');
        if (!title || title.length > 200 || description.length > 5000) {
          throw new Error('Nama submenu wajib diisi; keterangan maksimal 5.000 karakter.');
        }
        if (!triggerKeywords || triggerKeywords.length > 5000 ||
            !triggerKeywords.split(',').map((item) => item.trim()).filter(Boolean).length) {
          throw new Error('Isi minimal satu kata pemicu menu dan maksimal 5.000 karakter.');
        }
        const [menus] = await db.query(
          "SELECT * FROM chatbot_special_menus WHERE id = ? AND menu_type IN ('pdf_qa','wizard') LIMIT 1",
          [id]
        );
        if (!menus.length) throw new Error('Menu PDF tidak ditemukan atau tidak dapat diedit.');
        const menu = menus[0];
        const [references] = await db.query(
          'SELECT filename, previous_topic_code FROM chatbot_special_menu_pdfs WHERE menu_id = ? ORDER BY sort_order ASC, id ASC',
          [id]
        );
        const currentFiles = references.length
          ? references.map((reference) => reference.filename)
          : menu.source_pdf_filename ? [menu.source_pdf_filename] : [];
        const removeFiles = (Array.isArray(req.body.remove_pdf_filenames)
          ? req.body.remove_pdf_filenames
          : req.body.remove_pdf_filenames ? [req.body.remove_pdf_filenames] : []
        ).map(sanitizePdfFilename).filter(Boolean);
        const removedFiles = Array.from(new Set(removeFiles)).filter((filename) => currentFiles.includes(filename));
        const retainedFiles = currentFiles.filter((filename) => !removedFiles.includes(filename));
        const addedFiles = uploadedFiles
          .filter((file) => path.extname(file.filename).toLowerCase() === '.pdf')
          .map((file) => file.filename);
        const addedTextFiles = uploadedFiles
          .filter((file) => /\.(txt|md|csv|json)$/i.test(file.filename))
          .map((file) => path.basename(file.path));
        const addedJsFile = uploadedFiles.find((file) => /\.js$/i.test(file.filename));
        if (!retainedFiles.length && !addedFiles.length && !addedTextFiles.length) {
          throw new Error('Menu harus memiliki minimal satu PDF atau file teks referensi.');
        }
        const currentMappings = await getGeminiRag().getDbPdfTopicMapping(db);
        for (const filename of addedFiles) {
          const [owners] = await db.query(
            `SELECT m.menu_code FROM chatbot_special_menus m
             LEFT JOIN chatbot_special_menu_pdfs r ON r.menu_id = m.id
             WHERE (m.source_pdf_filename = ? OR r.filename = ?) AND m.id <> ? LIMIT 1`,
            [filename, filename, id]
          );
          if (owners.length) throw new Error(`PDF "${filename}" sudah digunakan menu lain.`);
          await getGeminiRag().setPdfTopicMapping(db, filename, menu.topic_code);
        }
        if (addedFiles.length) {
          const indexedFiles = [];
          for (const filename of addedFiles) {
            const indexResult = await getGeminiRag().indexAllPdfs(db, {
              force: false,
              targetFile: filename,
              logger: log
            });
            indexedFiles.push(...(indexResult.files || []));
          }
          const currentIndexed = new Map(getGeminiRag().listPdfFiles().map((file) => [file.filename, file]));
          for (const filename of addedFiles) {
            const indexed = indexedFiles.find((file) => file.filename === filename || file.name === filename);
            const current = currentIndexed.get(filename);
            if (!current || current.chunkingStatus !== 'success' || (indexed && indexed.chunkingStatus === 'failed')) {
              throw new Error(`PDF "${filename}" gagal diproses menjadi chunk.`);
            }
          }
        }

        const sourcePdfs = retainedFiles.concat(addedFiles);
        let existingSourceTexts = [];
        try {
          const modulePath = specialMenuManager.resolveModulePath(menu.module_file);
          delete require.cache[require.resolve(modulePath)];
          const loadedModule = require(modulePath);
          existingSourceTexts = Array.isArray(loadedModule.sourceTexts) ? loadedModule.sourceTexts : [];
        } catch (moduleReadError) {
          console.warn('[AdminSpecialMenu] Gagal membaca modul sumber saat edit:', moduleReadError.message);
        }
        const sourceTexts = Array.from(new Set(existingSourceTexts.concat(addedTextFiles)));
        let existingSource = '';
        try {
          const modulePath = specialMenuManager.resolveModulePath(menu.module_file);
          existingSource = fs.readFileSync(modulePath, 'utf8');
        } catch (sourceReadError) {
          console.warn('[AdminSpecialMenu] Gagal membaca source JS lama:', sourceReadError.message);
        }
        let moduleFile = menu.module_file;
        if (addedJsFile) {
          const externalSource = fs.readFileSync(addedJsFile.path, 'utf8');
          specialMenuManager.validateExternalWizardSource(externalSource, menu.menu_code);
          moduleFile = specialMenuManager.getGeneratedModuleFile(menu.menu_code);
        } else {
          const aiModule = await specialMenuManager.updateAiWizardModule({
            menuCode: menu.menu_code,
            title,
            description,
            topicCode: menu.topic_code,
            sourcePdfs,
            sourceTexts,
            triggerKeywords,
            existingSource,
            generationMode: 'full'
          }, getGeminiRag(), db);
          moduleFile = aiModule.moduleFile;
        }
        await db.query(
          `UPDATE chatbot_special_menus
           SET module_file = ?, menu_type = 'wizard', title = ?, description = ?, trigger_keywords = ?, source_pdf_filename = ?
           WHERE id = ?`,
          [moduleFile, title, description, triggerKeywords, sourcePdfs[0] || sourceTexts[0] || '', id]
        );
        await db.query(
          `UPDATE chatbot_topics
           SET title = ?, description = ?, trigger_keywords = ?, system_prompt_addon = ?
           WHERE topic_code = ?`,
          [
            title,
            description,
            triggerKeywords,
            `Jawab pertanyaan menu khusus "${title}" hanya berdasarkan PDF referensi yang dipetakan pada topik ${menu.topic_code}. Jika ketentuan tidak ditemukan di dokumen itu, jelaskan bahwa sumber referensi belum memuat jawabannya.`,
            menu.topic_code
          ]
        );
        for (const filename of removedFiles) {
          const reference = references.find((item) => item.filename === filename);
          await db.query(
            'DELETE FROM chatbot_special_menu_pdfs WHERE menu_id = ? AND filename = ?',
            [id, filename]
          );
          await getGeminiRag().setPdfTopicMapping(
            db,
            filename,
            reference?.previous_topic_code || currentMappings[filename] || 'general'
          );
        }
        for (let index = 0; index < addedFiles.length; index += 1) {
          await db.query(
            `INSERT INTO chatbot_special_menu_pdfs (menu_id, filename, previous_topic_code, sort_order)
             VALUES (?, ?, ?, ?)`,
            [id, addedFiles[index], currentMappings[addedFiles[index]] || 'general', retainedFiles.length + index]
          );
        }
        persisted = true;
        await getChatbot().loadKnowledge(db);
        const accessTrigger = triggerKeywords.split(',')[0].trim() || menu.menu_code;
        return redirectWithFlash(
          req,
          res,
          target,
          `Menu khusus "${title}" berhasil diperbarui. Akses di WhatsApp dengan mengetik "${accessTrigger}". Modul: ${moduleFile}`
        );
      } catch (err) {
        if (!persisted) {
          for (const file of uploadedFiles) {
            try {
              await getGeminiRag().deletePdfFile(db, file.filename);
            } catch (cleanupErr) {
              console.warn('[AdminSpecialMenu] Gagal membersihkan PDF upload:', cleanupErr.message);
            }
          }
        }
        return redirectWithFlash(req, res, target, `Gagal mengubah menu khusus: ${err.message}`, 'danger');
      }
    }
  );

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/delete`,
    adminSession,
    csrfProtection,
    async (req, res) => {
      const target = `${BASE_PATH}/admin/chatbot/special-menus`;
      try {
        const id = parsePositiveId(req.body.id);
        if (!id) throw new Error('ID menu khusus tidak valid.');
        const [menus] = await db.query(
          "SELECT * FROM chatbot_special_menus WHERE id = ? AND menu_type = 'pdf_qa' LIMIT 1",
          [id]
        );
        if (!menus.length) throw new Error('Menu tidak ditemukan atau merupakan menu bawaan yang tidak dapat dihapus.');
        const menu = menus[0];
        const [references] = await db.query(
          'SELECT filename, previous_topic_code FROM chatbot_special_menu_pdfs WHERE menu_id = ?',
          [id]
        );
        for (const reference of references) {
          await getGeminiRag().setPdfTopicMapping(
            db,
            reference.filename,
            reference.previous_topic_code || 'general'
          );
        }
        await db.query('DELETE FROM chatbot_special_menus WHERE id = ?', [id]);
        await db.query('UPDATE chatbot_topics SET is_enabled = 0 WHERE topic_code = ?', [menu.topic_code]);
        specialMenuManager.deleteGeneratedModule(menu.menu_code);
        await getChatbot().loadKnowledge(db);
        return redirectWithFlash(req, res, target, `Menu "${menu.title}" berhasil dihapus. File PDF tetap tersimpan.`);
      } catch (err) {
        return redirectWithFlash(req, res, target, `Gagal menghapus menu khusus: ${err.message}`, 'danger');
      }
    }
  );

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/toggle`,
    adminSession,
    csrfProtection,
    async (req, res) => {
      const target = `${BASE_PATH}/admin/chatbot/special-menus`;
      try {
        const id = parsePositiveId(req.body.id);
        if (!id) return redirectWithFlash(req, res, target, 'ID menu khusus tidak valid.', 'danger');
        const isEnabled = req.body.is_enabled === '1' ? 1 : 0;
        const [menus] = await db.query(
          'SELECT menu_code, topic_code FROM chatbot_special_menus WHERE id = ? LIMIT 1',
          [id]
        );
        if (!menus.length) return redirectWithFlash(req, res, target, 'Menu khusus tidak ditemukan.', 'danger');
        await db.query('UPDATE chatbot_special_menus SET is_enabled = ? WHERE id = ?', [isEnabled, id]);
        await db.query('UPDATE chatbot_topics SET is_enabled = ? WHERE topic_code = ?', [isEnabled, menus[0].topic_code]);
        await getChatbot().loadKnowledge(db);
        return redirectWithFlash(req, res, target, `Menu khusus ${isEnabled ? 'diaktifkan' : 'dinonaktifkan'}.`);
      } catch (err) {
        return redirectWithFlash(req, res, target, `Gagal mengubah status menu khusus: ${err.message}`, 'danger');
      }
    }
  );

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/prompt/:id`,
    adminSession,
    csrfProtection,
    async (req, res) => {
      try {
        const id = parsePositiveId(req.params.id);
        if (!id) return res.status(400).json({ ok: false, error: 'ID menu tidak valid.' });
        const [rows] = await db.query(
          'SELECT * FROM chatbot_special_menus WHERE id = ? LIMIT 1',
          [id]
        );
        if (!rows.length) return res.status(404).json({ ok: false, error: 'Menu khusus tidak ditemukan.' });
        const menu = rows[0];
        const [references] = await db.query(
          'SELECT filename FROM chatbot_special_menu_pdfs WHERE menu_id = ? ORDER BY sort_order ASC, id ASC',
          [id]
        );
        const sourceFilename = path.basename(String(menu.source_pdf_filename || ''));
        const pdfNames = Array.from(new Set(
          references.map((row) => path.basename(String(row.filename || '')))
            .filter((name) => /\.pdf$/i.test(name))
            .concat(/\.pdf$/i.test(sourceFilename) ? [sourceFilename] : [])
        ));
        let sourceTexts = [];
        try {
          const modulePath = specialMenuManager.resolveModulePath(menu.module_file);
          delete require.cache[require.resolve(modulePath)];
          const loaded = require(modulePath);
          const definition = loaded?.specialMenu || loaded;
          if (Array.isArray(definition?.sourceTexts)) sourceTexts = definition.sourceTexts;
        } catch (moduleError) {
          console.warn('[AdminSpecialMenuPrompt] Gagal membaca metadata sumber menu:', moduleError.message);
        }
        if (/\.(txt|md|csv|json)$/i.test(sourceFilename)) sourceTexts.push(sourceFilename);
        sourceTexts = Array.from(new Set(
          sourceTexts.map((name) => path.basename(String(name || '')))
        ));
        const contextLimit = specialMenuManager.collectSourceContext(
          { sourcePdfs: pdfNames, sourceTexts },
          getGeminiRag(),
          3000
        );
        const prompt = [
          'Anda adalah pembuat modul JavaScript Node.js untuk chatbot WhatsApp.',
          'Tujuan: buat satu file JS CommonJS yang dapat dipasang/ditautkan ke aplikasi ini sebagai menu khusus.',
          'Jangan mengarang fakta. Gunakan hanya materi PDF, teks, dan chunk yang diberikan.',
          'Kontraksi wajib:',
          'const specialMenu={menuCode:"' + String(menu.menu_code).replace(/[^a-z0-9_]/gi, '') + '",type:"wizard",title:"...",description:"...",topicCode:"' + String(menu.topic_code) + '",triggerKeywords:["..."]};',
          'function isWizardTrigger(rawText){...}',
          'function handleWizardStep(session,rawText){...}',
          'module.exports={specialMenu,isWizardTrigger,handleWizardStep};',
          'Gunakan session.stepKey dan session.stepData untuk wizard bertahap.',
          'Buat menu bernomor dengan jawaban ringkas berdasarkan sumber.',
          'Tambahkan studi kasus/kalkulasi hanya bila rumus dan variabel tersedia pada sumber; jangan membuat alur panjang.',
          'Tambahkan validasi input, tanggal/angka, opsi batal/keluar/menu, dan jawaban pertanyaan bebas null agar RAG menjawab.',
          'Jangan menggunakan require, import, process, fs, child_process, eval, Function, fetch, XMLHttpRequest, atau global.',
          'Hasilkan HANYA source code JavaScript tanpa code fence atau penjelasan.',
          '',
          'METADATA MENU:',
          `- Kode: ${String(menu.menu_code || '').slice(0, 55)}`,
          `- Judul: ${String(menu.title || '').slice(0, 200)}`,
          `- Deskripsi: ${String(menu.description || '').slice(0, 500)}`,
          `- Kata pemicu: ${String(menu.trigger_keywords || '').slice(0, 500)}`,
          '',
          'SUMBER CHUNK YANG TERSEDIA:',
          contextLimit || '(Belum ada materi yang dapat dibaca. Periksa file sumber dan proses indeks PDF.)'
        ].join('\n');
        return res.json({
          ok: true,
          prompt,
          sources: pdfNames.concat(sourceTexts),
          contextChars: contextLimit.length
        });
      } catch (err) {
        const offlineResponse = respondWithDbOfflineIfNeeded(req, res, err);
        if (offlineResponse) return offlineResponse;
        return res.status(500).json({ ok: false, error: err.message });
      }
    }
  );

  app.post(
    `${BASE_PATH}/admin/chatbot/special-menus/source-pdf`,
    adminSession,
    csrfProtection,
    async (req, res) => {
      const target = `${BASE_PATH}/admin/chatbot/special-menus`;
      try {
        const filename = sanitizePdfFilename(req.body.filename);
        if (!filename || !getGeminiRag().listPdfFiles().some((file) => file.filename === filename)) {
          return redirectWithFlash(req, res, target, 'Pilih PDF referensi yang tersedia.', 'danger');
        }
        const [otherMenuRefs] = await db.query(
          `SELECT m.menu_code FROM chatbot_special_menus m
           LEFT JOIN chatbot_special_menu_pdfs r ON r.menu_id = m.id
           WHERE (m.source_pdf_filename = ? OR r.filename = ?) AND m.menu_code <> 'kep239' LIMIT 1`,
          [filename, filename]
        );
        if (otherMenuRefs.length) {
          return redirectWithFlash(
            req,
            res,
            target,
            'PDF tersebut sudah terikat pada menu khusus lain.',
            'danger'
          );
        }
        const [menus] = await db.query(
          "SELECT id, menu_code, source_pdf_filename FROM chatbot_special_menus WHERE menu_code = 'kep239' LIMIT 1"
        );
        if (!menus.length) return redirectWithFlash(req, res, target, 'Menu wizard KEP-239 tidak ditemukan.', 'danger');
        const [existingReference] = await db.query(
          'SELECT filename FROM chatbot_special_menu_pdfs WHERE menu_id = ? AND filename = ? LIMIT 1',
          [menus[0].id, filename]
        );
        if (existingReference.length) {
          return redirectWithFlash(req, res, target, `PDF "${filename}" sudah menjadi referensi KEP-239.`);
        }
        const currentMapping = await getGeminiRag().getDbPdfTopicMapping(db);
        await getGeminiRag().setPdfTopicMapping(db, filename, 'psa_kep239');
        await db.query(
          `INSERT INTO chatbot_special_menu_pdfs (menu_id, filename, previous_topic_code, sort_order)
           VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM chatbot_special_menu_pdfs refs))`,
          [menus[0].id, filename, currentMapping[filename] || 'general']
        );
        await db.query(
          "UPDATE chatbot_special_menus SET source_pdf_filename = COALESCE(source_pdf_filename, ?) WHERE menu_code = 'kep239'",
          [filename]
        );
        await getChatbot().loadKnowledge(db);
        return redirectWithFlash(req, res, target, `PDF "${filename}" dihubungkan sebagai referensi KEP-239.`);
      } catch (err) {
        return redirectWithFlash(req, res, target, `Gagal menghubungkan PDF: ${err.message}`, 'danger');
      }
    }
  );

  // ==========================================================================
  // 3. SUB-MENU CHATBOT MANAGEMENT (TOPICS, SESSIONS, KNOWLEDGE, UNANSWERED, GREETINGS, STATS)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/chatbot/topics`, adminSession, csrfProtection, async (req, res) => {
    try {
      const csrfToken = req.csrfToken();
      const [topics] = await db.query('SELECT * FROM chatbot_topics ORDER BY sort_order ASC, id ASC');
      const referenceInfo = await getTopicReferenceInfo(db);
      const rows = topics
        .map(
          (t) => {
            const blockers = getTopicDeleteBlockers(t, referenceInfo);
            const topicPayload = escapeHtml(
              JSON.stringify({
                id: Number(t.id),
                topic_code: t.topic_code,
                title: t.title || '',
                category: t.category || '',
                description: t.description || '',
                trigger_keywords: t.trigger_keywords || '',
                system_prompt_addon: t.system_prompt_addon || '',
                has_wizard: Number(t.has_wizard) === 1,
                is_ai_learned_target: Number(t.is_ai_learned_target) === 1,
                sort_order: Number(t.sort_order || 10),
                is_enabled: Number(t.is_enabled) === 1
              })
            );
            const pdfCount = (referenceInfo.pdfsByTopic.get(String(t.topic_code)) || new Set()).size;
            const knowledgeCount = referenceInfo.knowledgeByTopic.get(String(t.topic_code)) || 0;
            const activeSessionCount =
              referenceInfo.activeSessionsByTopic.get(String(t.topic_code)) || 0;
            const refs = [
              pdfCount ? `${pdfCount} PDF` : '',
              knowledgeCount ? `${knowledgeCount} Knowledge Base` : '',
              activeSessionCount ? `${activeSessionCount} sesi aktif` : ''
            ].filter(Boolean);
            const refBadges = refs.length
              ? refs
                  .map((ref) => `<span class="badge badge-light border mr-1 mb-1">${escapeHtml(ref)}</span>`)
                  .join('')
              : '<span class="small text-muted">Belum ada referensi</span>';

            return `
          <div class="col-12 col-md-6 col-xl-4 mb-3">
            <div class="card h-100 shadow-sm">
              <div class="card-header d-flex flex-wrap justify-content-between align-items-start">
                <div class="pr-2" style="min-width:0; overflow-wrap:anywhere;">
                  <code class="small">${escapeHtml(t.topic_code)}</code>
                  <div class="font-weight-bold text-break">${escapeHtml(t.title)}</div>
                </div>
                <span class="badge badge-info" style="white-space:normal; overflow-wrap:anywhere;">
                  ${escapeHtml(t.category)}
                </span>
              </div>
              <div class="card-body py-2">
                <p class="small text-muted mb-2" style="overflow-wrap:anywhere;">
                  ${escapeHtml(t.description || 'Belum ada deskripsi.')}
                </p>
                <div class="mb-2">${refBadges}</div>
                <div class="small text-muted text-break" style="overflow-wrap:anywhere;">
                  <strong>Pemicu:</strong> ${escapeHtml(t.trigger_keywords || '-')}
                </div>
                <div class="mt-2">
                  <span class="badge badge-${Number(t.is_enabled) === 1 ? 'success' : 'secondary'}">
                    ${Number(t.is_enabled) === 1 ? 'Aktif' : 'Nonaktif'}
                  </span>
                  <span class="badge badge-light border">Urutan ${Number(t.sort_order || 0)}</span>
                </div>
              </div>
              <div class="card-footer py-2">
                <div class="d-flex flex-wrap align-items-center" style="gap:0.35rem;">
                  <button type="button" class="btn btn-sm btn-outline-primary edit-topic-btn"
                    data-toggle="modal" data-target="#editTopicModal" data-topic="${topicPayload}">
                    <i class="fas fa-edit mr-1"></i>Edit
                  </button>
                  <form method="POST" action="${BASE_PATH}/admin/chatbot/topics/toggle" class="m-0">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <input type="hidden" name="id" value="${t.id}">
                    <input type="hidden" name="is_enabled" value="${Number(t.is_enabled) === 1 ? '0' : '1'}">
                    <button type="submit" class="btn btn-sm btn-outline-${Number(t.is_enabled) === 1 ? 'warning' : 'success'}">
                      <i class="fas fa-power-off mr-1"></i>${Number(t.is_enabled) === 1 ? 'Nonaktifkan' : 'Aktifkan'}
                    </button>
                  </form>
                  <form method="POST" action="${BASE_PATH}/admin/chatbot/topics/delete" class="m-0"
                    onsubmit="return confirm('Yakin ingin menghapus topik ini?')">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <input type="hidden" name="id" value="${t.id}">
                    <button type="submit" class="btn btn-sm ${blockers.length ? 'btn-outline-secondary' : 'btn-outline-danger'}"
                      ${blockers.length ? 'disabled aria-label="Topik masih dipakai" title="Topik masih dipakai"' : 'aria-label="Hapus topik" title="Hapus topik"'}>
                      <i class="fas ${blockers.length ? 'fa-lock' : 'fa-trash'}" aria-hidden="true"></i>
                      <span class="sr-only">${blockers.length ? 'Topik masih dipakai' : 'Hapus topik'}</span>
                    </button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        `;
          }
        )
        .join('');

      const bodyHtml = `
        <div class="card card-outline card-primary">
          <div class="card-header d-flex justify-content-between align-items-center flex-wrap">
            <div class="mb-2 mb-md-0">
              <h3 class="card-title font-weight-bold">Materi Peraturan</h3>
              <div class="small text-muted">Kelola topik sumber jawaban bot dan referensinya.</div>
            </div>
            <button type="button" class="btn btn-success" data-toggle="modal" data-target="#createTopicModal">
              <i class="fas fa-plus mr-1"></i>Tambah Topik
            </button>
          </div>
          <div class="card-body">
            <div class="row">
              ${rows || '<div class="col-12"><div class="alert alert-light border mb-0">Belum ada topik.</div></div>'}
            </div>
          </div>
        </div>

        <div class="modal fade" id="createTopicModal" tabindex="-1" role="dialog" aria-labelledby="createTopicModalTitle" aria-hidden="true">
          <div class="modal-dialog modal-lg" role="document">
            <div class="modal-content">
              <form method="POST" action="${BASE_PATH}/admin/chatbot/topics/save">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <div class="modal-header">
                  <h5 class="modal-title" id="createTopicModalTitle">Tambah Topik</h5>
                  <button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body">
                  <div class="form-row">
                    <div class="form-group col-md-5">
                      <label for="new_topic_code">Kode Topik</label>
                      <input id="new_topic_code" name="topic_code" class="form-control" maxlength="64"
                        pattern="[a-z][a-z0-9_]{1,63}" required>
                      <small class="form-text text-muted">Huruf kecil, angka, garis bawah. Kode tetap setelah dibuat.</small>
                    </div>
                    <div class="form-group col-md-5">
                      <label for="new_topic_title">Judul</label>
                      <input id="new_topic_title" name="title" class="form-control" maxlength="200" required>
                    </div>
                    <div class="form-group col-md-2">
                      <label for="new_topic_category">Kategori</label>
                      <input id="new_topic_category" name="category" class="form-control" maxlength="32" value="PMK" required>
                    </div>
                  </div>
                  <div class="form-row">
                    <div class="form-group col-md-12">
                      <label for="new_topic_description">Deskripsi</label>
                      <textarea id="new_topic_description" name="description" class="form-control" rows="2"></textarea>
                    </div>
                    <div class="form-group col-md-12">
                      <label for="new_topic_keywords">Kata Pemicu (pisahkan dengan koma)</label>
                      <textarea id="new_topic_keywords" name="trigger_keywords" class="form-control" rows="2"></textarea>
                    </div>
                    <div class="form-group col-md-12">
                      <label for="new_topic_prompt">Instruksi Khusus AI</label>
                      <textarea id="new_topic_prompt" name="system_prompt_addon" class="form-control" rows="2"></textarea>
                    </div>
                    <div class="form-group col-md-4">
                      <label for="new_topic_sort_order">Urutan</label>
                      <input id="new_topic_sort_order" name="sort_order" type="number" min="0" max="2147483647"
                        class="form-control" value="10">
                    </div>
                  </div>
                  <div class="d-flex flex-wrap" style="gap:0.75rem;">
                    <div class="form-check">
                      <input id="new_topic_enabled" name="is_enabled" value="1" type="checkbox" class="form-check-input" checked>
                      <label for="new_topic_enabled" class="form-check-label">Aktif</label>
                    </div>
                    <div class="form-check">
                      <input id="new_topic_ai_target" name="is_ai_learned_target" value="1" type="checkbox" class="form-check-input" checked>
                      <label for="new_topic_ai_target" class="form-check-label">Izinkan sebagai target AI</label>
                    </div>
                    <div class="form-check">
                      <input id="new_topic_wizard" name="has_wizard" value="1" type="checkbox" class="form-check-input">
                      <label for="new_topic_wizard" class="form-check-label">Memiliki wizard</label>
                    </div>
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn btn-secondary" data-dismiss="modal">Batal</button>
                  <button type="submit" class="btn btn-success">Tambah Topik</button>
                </div>
              </form>
            </div>
          </div>
        </div>

        <div class="modal fade" id="editTopicModal" tabindex="-1" role="dialog" aria-labelledby="editTopicModalTitle" aria-hidden="true">
          <div class="modal-dialog modal-lg" role="document">
            <div class="modal-content">
              <form method="POST" action="${BASE_PATH}/admin/chatbot/topics/save">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" id="edit_topic_id">
                <div class="modal-header">
                  <h5 class="modal-title" id="editTopicModalTitle">Edit Topik</h5>
                  <button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
                </div>
                <div class="modal-body">
                  <div class="form-row">
                    <div class="form-group col-md-6">
                      <label for="edit_topic_code">Kode Topik (tetap)</label>
                      <input id="edit_topic_code" class="form-control" readonly>
                    </div>
                    <div class="form-group col-md-6">
                      <label for="edit_topic_title">Judul</label>
                      <input id="edit_topic_title" name="title" class="form-control" maxlength="200" required>
                    </div>
                  </div>
                  <div class="form-row">
                    <div class="form-group col-md-6">
                      <label for="edit_topic_category">Kategori</label>
                      <input id="edit_topic_category" name="category" class="form-control" maxlength="32" required>
                    </div>
                    <div class="form-group col-md-3">
                      <label for="edit_topic_sort_order">Urutan</label>
                      <input id="edit_topic_sort_order" name="sort_order" type="number" min="0" max="2147483647" class="form-control">
                    </div>
                  </div>
                  <div class="form-group">
                    <label for="edit_topic_description">Deskripsi</label>
                    <textarea id="edit_topic_description" name="description" class="form-control" rows="2"></textarea>
                  </div>
                  <div class="form-group">
                    <label for="edit_topic_keywords">Kata Pemicu (pisahkan dengan koma)</label>
                    <textarea id="edit_topic_keywords" name="trigger_keywords" class="form-control" rows="2"></textarea>
                  </div>
                  <div class="form-group">
                    <label for="edit_topic_prompt">Instruksi Khusus AI</label>
                    <textarea id="edit_topic_prompt" name="system_prompt_addon" class="form-control" rows="2"></textarea>
                  </div>
                  <div class="form-check form-check-inline">
                    <input id="edit_topic_enabled" name="is_enabled" value="1" type="checkbox" class="form-check-input">
                    <label for="edit_topic_enabled" class="form-check-label">Aktif</label>
                  </div>
                  <div class="form-check form-check-inline">
                    <input id="edit_topic_ai_target" name="is_ai_learned_target" value="1" type="checkbox" class="form-check-input">
                    <label for="edit_topic_ai_target" class="form-check-label">Izinkan sebagai target AI</label>
                  </div>
                  <div class="form-check form-check-inline">
                    <input id="edit_topic_wizard" name="has_wizard" value="1" type="checkbox" class="form-check-input">
                    <label for="edit_topic_wizard" class="form-check-label">Memiliki wizard</label>
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn btn-secondary" data-dismiss="modal">Batal</button>
                  <button type="submit" class="btn btn-primary">Simpan Perubahan</button>
                </div>
              </form>
            </div>
          </div>
        </div>
        <script>
          document.querySelectorAll('.edit-topic-btn').forEach(function (button) {
            button.addEventListener('click', function () {
              const topic = JSON.parse(button.getAttribute('data-topic'));
              document.getElementById('edit_topic_id').value = topic.id;
              document.getElementById('edit_topic_code').value = topic.topic_code;
              document.getElementById('edit_topic_title').value = topic.title;
              document.getElementById('edit_topic_category').value = topic.category;
              document.getElementById('edit_topic_sort_order').value = topic.sort_order;
              document.getElementById('edit_topic_description').value = topic.description;
              document.getElementById('edit_topic_keywords').value = topic.trigger_keywords;
              document.getElementById('edit_topic_prompt').value = topic.system_prompt_addon;
              document.getElementById('edit_topic_enabled').checked = topic.is_enabled;
              document.getElementById('edit_topic_ai_target').checked = topic.is_ai_learned_target;
              document.getElementById('edit_topic_wizard').checked = topic.has_wizard;
            });
          });
        </script>
      `;

      return renderPage(req, res, {
        title: 'Materi Peraturan (Multi-Topik)',
        activeMenu: 'chatbot-topics',
        content: bodyHtml
      });
    } catch (err) {
      return handleMenuLoadError(req, res, err, 'Error: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/topics/save`, adminSession, csrfProtection, async (req, res) => {
    try {
      const id = parsePositiveId(req.body.id);
      const rawCode = typeof req.body.topic_code === 'string' ? req.body.topic_code.trim() : '';
      const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
      const category = typeof req.body.category === 'string' ? req.body.category.trim() : '';
      const description =
        typeof req.body.description === 'string' ? req.body.description.trim() : '';
      const triggerKeywords =
        typeof req.body.trigger_keywords === 'string' ? req.body.trigger_keywords.trim() : '';
      const systemPromptAddon =
        typeof req.body.system_prompt_addon === 'string'
          ? req.body.system_prompt_addon.trim()
          : '';

      if (!id && !/^[a-z][a-z0-9_]{1,63}$/.test(rawCode)) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          'Kode topik wajib 2-64 karakter: huruf kecil di awal, lalu huruf kecil, angka, atau garis bawah.',
          'danger'
        );
      }
      if (!title || title.length > 200 || !category || category.length > 32) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          'Judul wajib diisi (maksimal 200 karakter) dan kategori wajib diisi (maksimal 32 karakter).',
          'danger'
        );
      }
      if (
        description.length > 10000 ||
        triggerKeywords.length > 10000 ||
        systemPromptAddon.length > 10000
      ) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          'Deskripsi, kata pemicu, dan instruksi AI maksimal 10.000 karakter per kolom.',
          'danger'
        );
      }

      let topicCode = rawCode;
      if (id) {
        const [existing] = await db.query(
          'SELECT topic_code FROM chatbot_topics WHERE id = ? LIMIT 1',
          [id]
        );
        if (!existing.length) {
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/chatbot/topics`,
            'Topik tidak ditemukan.',
            'danger'
          );
        }
        topicCode = String(existing[0].topic_code);
      } else {
        const [duplicate] = await db.query(
          'SELECT id FROM chatbot_topics WHERE topic_code = ? LIMIT 1',
          [topicCode]
        );
        if (duplicate.length) {
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/chatbot/topics`,
            'Kode topik sudah digunakan.',
            'danger'
          );
        }
      }

      const values = [
        title,
        category,
        description,
        triggerKeywords,
        systemPromptAddon,
        req.body.has_wizard === '1' ? 1 : 0,
        req.body.is_ai_learned_target === '1' ? 1 : 0,
        clampInteger(req.body.sort_order, 10, 0, 2147483647),
        req.body.is_enabled === '1' ? 1 : 0
      ];

      if (id) {
        await db.query(
          `UPDATE chatbot_topics
           SET title = ?, category = ?, description = ?, trigger_keywords = ?,
               system_prompt_addon = ?, has_wizard = ?, is_ai_learned_target = ?,
               sort_order = ?, is_enabled = ?
           WHERE id = ?`,
          [...values, id]
        );
      } else {
        await db.query(
          `INSERT INTO chatbot_topics
           (topic_code, title, category, description, trigger_keywords, system_prompt_addon,
            has_wizard, is_ai_learned_target, sort_order, is_enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [topicCode, ...values]
        );
      }

      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/topics`,
        id ? 'Topik berhasil diperbarui.' : 'Topik berhasil ditambahkan.'
      );
    } catch (err) {
      const message =
        err.code === 'ER_DUP_ENTRY' ? 'Kode topik sudah digunakan.' : `Gagal menyimpan topik: ${err.message}`;
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/topics`,
        message,
        'danger'
      );
    }
  });

  app.post(
    `${BASE_PATH}/admin/chatbot/topics/delete`,
    adminSession,
    csrfProtection,
    async (req, res) => {
      let conn = null;
      let transactionStarted = false;
      try {
        const id = parsePositiveId(req.body.id);
        if (!id) {
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/chatbot/topics`,
            'ID topik tidak valid.',
            'danger'
          );
        }

        conn = await db.getConnection();
        await conn.beginTransaction();
        transactionStarted = true;

        const [topics] = await conn.query(
          'SELECT id, topic_code, is_enabled FROM chatbot_topics WHERE id = ? LIMIT 1 FOR UPDATE',
          [id]
        );
        if (!topics.length) {
          await conn.rollback();
          transactionStarted = false;
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/chatbot/topics`,
            'Topik tidak ditemukan.',
            'danger'
          );
        }

        const referenceInfo = await getTopicReferenceInfo(conn);
        const blockers = getTopicDeleteBlockers(topics[0], referenceInfo);
        if (blockers.length) {
          await conn.rollback();
          transactionStarted = false;
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/chatbot/topics`,
            `Topik tidak dapat dihapus: ${blockers.join('; ')}.`,
            'danger'
          );
        }

        const [result] = await conn.query(
          'DELETE FROM chatbot_topics WHERE id = ? AND is_enabled = 0',
          [id]
        );
        if (Number(result.affectedRows) !== 1) {
          throw new Error('Topik berubah atau sedang aktif; muat ulang halaman lalu coba kembali.');
        }
        await conn.commit();
        transactionStarted = false;
        conn.release();
        conn = null;

        await getChatbot().loadKnowledge(db);
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          'Topik berhasil dihapus.'
        );
      } catch (err) {
        if (conn && transactionStarted) {
          try {
            await conn.rollback();
          } catch (rollbackErr) {
            console.warn('[AdminChatbot] Gagal rollback penghapusan topik:', rollbackErr.message);
          }
        }
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          `Gagal menghapus topik: ${err.message}`,
          'danger'
        );
      } finally {
        if (conn) conn.release();
      }
    }
  );

  app.post(`${BASE_PATH}/admin/chatbot/topics/toggle`, adminSession, csrfProtection, async (req, res) => {
    try {
      const id = parsePositiveId(req.body.id);
      if (!id) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/topics`,
          'ID materi tidak valid.',
          'danger'
        );
      }
      const isEnabled = req.body.is_enabled === '1' ? 1 : 0;
      await db.query('UPDATE chatbot_topics SET is_enabled = ? WHERE id = ?', [isEnabled, id]);
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/topics`,
        `Status materi diperbarui (${isEnabled ? 'Enabled - aktif sebagai sumber jawaban' : 'Disabled - dikecualikan'}).`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/topics`,
        'Gagal mengubah status materi: ' + err.message,
        'danger'
      );
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/sessions`, adminSession, csrfProtection, async (req, res) => {
    try {
      const botState = getChatbot().getState();
      const sessions = botState.activeSessions || [];
      const rows = sessions.length
        ? sessions
            .map(
              (s) => `
          <tr>
            <td class="font-weight-bold">${escapeHtml(s.phone)}</td>
            <td><code>${escapeHtml(s.lastTopicCode || 'general')}</code></td>
            <td>${s.takeover ? `<span class="badge badge-danger">Admin Takeover (${s.takeoverRemainingMin} mnt)</span>` : '<span class="badge badge-success">Bot Otomatis</span>'}</td>
            <td><span class="badge badge-warning">${Math.floor((s.remainingIdleSec || 0) / 60)}m ${(s.remainingIdleSec || 0) % 60}s menuju Auto-Off</span></td>
          </tr>
        `
            )
            .join('')
        : '<tr><td colspan="4" class="text-center text-muted py-4">Tidak ada sesi aktif (semua sesi idle > 5 menit otomatis ditutup).</td></tr>';

      return renderPage(req, res, {
        title: `Rekap Session Aktif (Auto-Off Idle ${botState.idleTimeoutMinutes || 5} Menit)`,
        activeMenu: 'chatbot-sessions',
        content: `
          <div class="card card-outline card-info">
            <div class="card-header">
              <h3 class="card-title font-weight-bold">Sesi Percakapan Aktif Saat Ini</h3>
            </div>
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light">
                  <tr>
                    <th>Nomor / ID User</th>
                    <th>Materi Terakhir</th>
                    <th>Mode</th>
                    <th>Sisa Waktu Sebelum Auto-Off</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
          </div>
        `
      });
    } catch (err) {
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal akses session: ' + err.message,
        `${BASE_PATH}/admin/chatbot/sessions`
      );
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/knowledge`, adminSession, csrfProtection, async (req, res) => {
    try {
      if (!isDbOnline()) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/dashboard`,
          dbOfflineMessage,
          'warning'
        );
      }

      const csrfToken = req.csrfToken();
      const cols = await getKbColumnSet(db);
      const settingsMap = await getKbSettingsMap(db);
      const { autoApproveScore } = clampKbThresholds(
        settingsMap.rag_kb_auto_approve_score,
        settingsMap.rag_kb_review_score
      );
      const ragRequireReview = settingsMap.rag_kb_require_review === '1';

      const hasIntentCol = cols.has('intent');
      const hasValidationStatus = cols.has('validation_status');
      const hasConfidenceScore = cols.has('confidence_score');
      const hasCitationRefs = cols.has('citation_refs');
      const hasSourceFiles = cols.has('source_files');
      const hasCaseStudy = cols.has('is_case_study');
      const hasVerifiedBy = cols.has('verified_by');

      const allowedFilters = hasValidationStatus
        ? ['all', 'active', 'inactive', 'blocked', 'rejected']
        : ['all', 'active', 'inactive', 'blocked'];
      const filter = allowedFilters.includes(String(req.query.status || 'all'))
        ? String(req.query.status)
        : 'all';
      const searchQuery = String(req.query.q || '').trim().slice(0, 120);

      const [topics] = await db.query(
        'SELECT topic_code, title, category, is_enabled FROM chatbot_topics ORDER BY sort_order ASC'
      );
      const topicEnabledMap = new Map(
        topics.map((t) => [String(t.topic_code), Number(t.is_enabled) === 1])
      );

      const blockedExpr = buildKbBlockedExpr(cols);

      let filterClause = '';
      if (filter === 'active') {
        filterClause = `COALESCE(is_active, 0) = 1 AND NOT ${blockedExpr}`;
      } else if (filter === 'blocked') {
        filterClause = `COALESCE(is_active, 0) = 1 AND ${blockedExpr}`;
      } else if (filter === 'rejected' && hasValidationStatus) {
        filterClause = "COALESCE(is_active, 0) <> 1 AND COALESCE(validation_status, '') = 'rejected'";
      } else if (filter === 'inactive') {
        filterClause = hasValidationStatus
          ? "COALESCE(is_active, 0) <> 1 AND COALESCE(validation_status, '') <> 'rejected'"
          : 'COALESCE(is_active, 0) <> 1';
      }

      const searchLike = searchQuery ? `%${searchQuery.toLowerCase()}%` : '';
      const searchClause = searchQuery
        ? "(LOWER(COALESCE(question, '')) LIKE ? OR LOWER(COALESCE(keywords, '')) LIKE ? OR LOWER(COALESCE(answer, '')) LIKE ? OR LOWER(COALESCE(topic_code, '')) LIKE ?)"
        : '';
      const searchParams = searchQuery ? [searchLike, searchLike, searchLike, searchLike] : [];

      const whereParts = [filterClause, searchClause].filter(Boolean);
      const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

      const inactiveCountSql = hasValidationStatus
        ? `SUM(CASE WHEN COALESCE(is_active, 0) <> 1 AND COALESCE(validation_status, '') <> 'rejected' THEN 1 ELSE 0 END)`
        : 'SUM(CASE WHEN COALESCE(is_active, 0) <> 1 THEN 1 ELSE 0 END)';
      const rejectedCountSql = hasValidationStatus
        ? `SUM(CASE WHEN COALESCE(is_active, 0) <> 1 AND COALESCE(validation_status, '') = 'rejected' THEN 1 ELSE 0 END)`
        : '0';

      const [[counts]] = await db.query(`
        SELECT
          COUNT(*) AS totalAll,
          SUM(CASE WHEN COALESCE(is_active, 0) = 1 AND NOT ${blockedExpr} THEN 1 ELSE 0 END) AS totalActive,
          ${inactiveCountSql} AS totalInactive,
          SUM(CASE WHEN COALESCE(is_active, 0) = 1 AND ${blockedExpr} THEN 1 ELSE 0 END) AS totalBlocked,
          ${rejectedCountSql} AS totalRejected
        FROM chatbot_knowledge
      `); // audit-ignore: SQL fragments are fixed; search data is bound separately

      const [kbList] = await db.query(
        `SELECT * FROM chatbot_knowledge ${whereSql} ORDER BY id DESC LIMIT 200`,
        searchParams
      ); // audit-ignore: whereSql uses allowlisted filters; search values are parameterized

      const topicOpts = [
        '<option value="general">[Umum] General (Default)</option>',
        ...topics
          .filter((t) => String(t.topic_code) !== 'general')
          .map(
            (t) =>
              `<option value="${escapeHtml(t.topic_code)}">[${escapeHtml(t.category)}] ${escapeHtml(t.title)} ${Number(t.is_enabled) === 1 ? '' : '(Nonaktif)'}</option>`
          )
      ].join('');

      const rows = kbList.length
        ? kbList
            .map((k) => {
              const tc = String(k.topic_code || 'general');
              const isTopicActive =
                tc === 'general' || !topicEnabledMap.has(tc) || topicEnabledMap.get(tc);

              const rawCat = String(k.category || '');
              const rawIntent = hasIntentCol ? String(k.intent || '') : '';
              const rawValStatus = hasValidationStatus ? String(k.validation_status || '') : '';

              const isBlockedStatus =
                rawCat.startsWith('ai_review_') ||
                rawIntent.startsWith('ai_review_') ||
                rawValStatus === 'pending_review' ||
                rawValStatus === 'rejected';
              const isRowActive = Number(k.is_active) === 1;

              let statusBadge = '<span class="badge badge-secondary">NONAKTIF</span>';
              if (isRowActive && !isBlockedStatus) {
                statusBadge =
                  '<span class="badge badge-success"><i class="fas fa-check-circle mr-1"></i>AKTIF (Dipakai Bot)</span>';
              } else if (isRowActive && isBlockedStatus) {
                statusBadge =
                  '<span class="badge badge-warning"><i class="fas fa-exclamation-triangle mr-1"></i>PERLU SINKRON</span>';
              } else if (rawValStatus === 'pending_review' || rawCat.startsWith('ai_review_')) {
                statusBadge = '<span class="badge badge-info">PENDING REVIEW</span>';
              } else if (rawValStatus === 'rejected') {
                statusBadge = '<span class="badge badge-danger">DITOLAK</span>';
              } else if (rawValStatus === 'inactive') {
                statusBadge = '<span class="badge badge-secondary">NONAKTIF (Manual)</span>';
              }

              const metaParts = [];
              if (rawCat) {
                const catCls = rawCat.startsWith('ai_learned_')
                  ? 'badge-success'
                  : rawCat.startsWith('ai_review_')
                  ? 'badge-warning'
                  : 'badge-light border';
                metaParts.push(`<span class="badge ${catCls}">${escapeHtml(rawCat)}</span>`);
              }
              if (hasConfidenceScore && k.confidence_score !== null && k.confidence_score !== undefined) {
                const scoreNum = Number(k.confidence_score);
                const scoreCls =
                  scoreNum >= autoApproveScore ? 'badge-primary' : 'badge-secondary';
                metaParts.push(
                  `<span class="badge ${scoreCls}">Skor: ${escapeHtml(String(k.confidence_score))}</span>`
                );
              }
              if (hasCaseStudy && Number(k.is_case_study) === 1) {
                metaParts.push('<span class="badge badge-warning">Studi Kasus</span>');
              }
              if (hasVerifiedBy && k.verified_by) {
                metaParts.push(
                  `<span class="badge badge-light border">${escapeHtml(k.verified_by)}</span>`
                );
              }
              if (k.step_key) {
                metaParts.push(
                  `<span class="badge badge-dark">Step: ${escapeHtml(k.step_key)}</span>`
                );
              }

              let refsHtml = '';
              if (hasCitationRefs && k.citation_refs) {
                try {
                  const parsed =
                    typeof k.citation_refs === 'string'
                      ? JSON.parse(k.citation_refs)
                      : k.citation_refs;
                  const refs = [
                    ...(Array.isArray(parsed?.regs) ? parsed.regs : []),
                    ...(Array.isArray(parsed?.pasals) ? parsed.pasals : [])
                  ].slice(0, 6);
                  if (refs.length) {
                    refsHtml = `<div class="mt-1"><small class="text-muted"><i class="fas fa-balance-scale mr-1"></i>${escapeHtml(refs.join(', '))}</small></div>`;
                  }
                } catch (err) {
                  console.warn('[AdminChatbot] Gagal parse citation_refs:', err.message);
                }
              }
              if (!refsHtml && hasSourceFiles && k.source_files) {
                refsHtml = `<div class="mt-1"><small class="text-muted">${escapeHtml(String(k.source_files).slice(0, 120))}</small></div>`;
              }

              const topicWarnHtml = isTopicActive
                ? ''
                : `<div class="mt-1"><a href="${BASE_PATH}/admin/chatbot/topics" class="badge badge-danger">Topik Nonaktif</a></div>`;

              const editPayload = escapeHtml(
                JSON.stringify({
                  id: Number(k.id),
                  topic_code: tc,
                  question: String(k.question || ''),
                  keywords: String(k.keywords || ''),
                  answer: String(k.answer || ''),
                  is_active: isRowActive ? 1 : 0,
                  priority: Number(k.priority || 4)
                })
              );

              const approveBtn =
                !isRowActive || isBlockedStatus
                  ? `<form method="POST" action="${BASE_PATH}/admin/chatbot/kb/approve" class="d-inline mr-1">
                       <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                       <input type="hidden" name="id" value="${Number(k.id)}">
                       <input type="hidden" name="status" value="${escapeHtml(filter)}">
                       <input type="hidden" name="q" value="${escapeHtml(searchQuery)}">
                       <button type="submit" class="btn btn-xs btn-${isRowActive && isBlockedStatus ? 'warning' : 'success'} font-weight-bold mb-1">
                         <i class="fas fa-check mr-1"></i>${isRowActive && isBlockedStatus ? 'Sinkron &amp; Aktifkan' : 'Aktifkan'}
                       </button>
                     </form>`
                  : '';

              const deactivateBtn = isRowActive
                ? `<form method="POST" action="${BASE_PATH}/admin/chatbot/kb/deactivate" class="d-inline mr-1">
                     <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                     <input type="hidden" name="id" value="${Number(k.id)}">
                     <input type="hidden" name="status" value="${escapeHtml(filter)}">
                     <input type="hidden" name="q" value="${escapeHtml(searchQuery)}">
                     <button type="submit" class="btn btn-xs btn-outline-warning font-weight-bold mb-1">
                       <i class="fas fa-ban mr-1"></i>Nonaktifkan
                     </button>
                   </form>`
                : '';

              return `
                <tr>
                  <td>
                    <code>${escapeHtml(tc)}</code>
                    ${topicWarnHtml}
                    <div class="mt-1"><small class="text-muted">#${Number(k.id)} • P:${Number(k.priority || 0)}</small></div>
                  </td>
                  <td class="small" style="min-width:170px;">
                    <div class="mb-1">${statusBadge}</div>
                    <div class="d-flex flex-wrap" style="gap:4px;">${metaParts.join('')}</div>
                    ${refsHtml}
                  </td>
                  <td class="small font-weight-bold" style="min-width:160px;">${escapeHtml(k.question || '-')}</td>
                  <td class="small">${escapeHtml(k.keywords || '-')}</td>
                  <td class="small" style="max-width:340px;white-space:pre-line;">${escapeHtml(k.answer)}</td>
                  <td class="text-right text-nowrap">
                    ${approveBtn}
                    ${deactivateBtn}
                    <button type="button" class="btn btn-xs btn-outline-primary mb-1 mr-1" data-kb="${editPayload}" onclick="openEditKbModal(this)" title="Edit">
                      <i class="fas fa-edit"></i>
                    </button>
                    <form method="POST" action="${BASE_PATH}/admin/chatbot/kb/delete" class="d-inline" onsubmit="return confirm('Hapus entri KB ini?');">
                      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                      <input type="hidden" name="id" value="${Number(k.id)}">
                      <input type="hidden" name="status" value="${escapeHtml(filter)}">
                      <input type="hidden" name="q" value="${escapeHtml(searchQuery)}">
                      <button type="submit" class="btn btn-xs btn-outline-danger mb-1" title="Hapus"><i class="fas fa-trash"></i></button>
                    </form>
                  </td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="6" class="text-center text-muted py-3">Tidak ada entri Knowledge Base pada filter ini.</td></tr>';

      const tabLink = (key, label, count, badgeCls) => {
        const qs = [];
        if (key !== 'all') qs.push('status=' + encodeURIComponent(key));
        if (searchQuery) qs.push('q=' + encodeURIComponent(searchQuery));
        const href = `${BASE_PATH}/admin/chatbot/knowledge${qs.length ? '?' + qs.join('&') : ''}`;
        return `
          <a href="${escapeHtml(href)}"
             class="btn btn-sm ${filter === key ? 'btn-primary font-weight-bold' : 'btn-outline-secondary'} mr-1 mb-1">
            ${escapeHtml(label)} <span class="badge ${escapeHtml(badgeCls)} ml-1">${Number(count || 0)}</span>
          </a>
        `;
      };

      const schemaNoticeHtml = hasConfidenceScore
        ? `<div class="alert alert-light border small py-2 mb-3 d-flex flex-wrap align-items-center justify-content-between">
             <div>
               <i class="fas fa-info-circle text-primary mr-1"></i>
               Mode Auto-Approve AI saat ini: <strong>${ragRequireReview ? 'Wajib Review Admin' : 'Otomatis ai_learned & Aktif'}</strong>
               • Ambang skor: <strong>&ge; ${autoApproveScore}</strong>
               (<a href="${BASE_PATH}/admin/chatbot">ubah di Monitor PajakBot</a>)
             </div>
             <form method="POST" action="${BASE_PATH}/admin/chatbot/kb/auto-approve-valid" class="mb-0 mt-2 mt-md-0" onsubmit="return confirm('Aktifkan otomatis semua entri non-studi-kasus & non-rejected dengan skor >= ${autoApproveScore} sebagai ai_learned?');">
               <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
               <input type="hidden" name="status" value="${escapeHtml(filter)}">
               <input type="hidden" name="q" value="${escapeHtml(searchQuery)}">
               <button type="submit" class="btn btn-xs btn-success font-weight-bold">
                 <i class="fas fa-magic mr-1"></i> Auto-Aktifkan Skor &ge; ${autoApproveScore}
               </button>
             </form>
           </div>`
        : `<div class="alert alert-warning small py-2 mb-3">
             <i class="fas fa-exclamation-triangle mr-1"></i>
             Kolom audit (<code>confidence_score</code>, <code>validation_status</code>, <code>citation_refs</code>, <code>is_case_study</code>) belum terdeteksi di tabel <code>chatbot_knowledge</code>. Tombol <strong>Aktifkan / Nonaktifkan / Edit</strong> tetap berfungsi, tetapi aktivasi otomatis berbasis skor baru berjalan setelah kolom tersebut ditambahkan via <code>ALTER TABLE</code>.
           </div>`;

      return renderPage(req, res, {
        title: 'Knowledge Base Multi-Materi',
        activeMenu: 'chatbot-knowledge',
        csrfToken,
        content: `
          ${schemaNoticeHtml}

          <div class="card card-outline card-primary mb-3">
            <div class="card-header"><h3 class="card-title font-weight-bold">Tambah Jawaban Knowledge Base</h3></div>
            <form method="POST" action="${BASE_PATH}/admin/chatbot/kb/save">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="card-body">
                <div class="form-row">
                  <div class="form-group col-md-3">
                    <label class="small font-weight-bold">Materi Peraturan</label>
                    <select name="topic_code" class="form-control form-control-sm">${topicOpts}</select>
                  </div>
                  <div class="form-group col-md-2">
                    <label class="small font-weight-bold">Status Awal</label>
                    <select name="is_active" class="form-control form-control-sm">
                      <option value="1" selected>Aktif (Dipakai Bot)</option>
                      <option value="0">Nonaktif (Draft)</option>
                    </select>
                  </div>
                  <div class="form-group col-md-4">
                    <label class="small font-weight-bold">Contoh Pertanyaan</label>
                    <input type="text" name="question" class="form-control form-control-sm" required>
                  </div>
                  <div class="form-group col-md-3">
                    <label class="small font-weight-bold">Kata Kunci (Pisahkan Koma)</label>
                    <input type="text" name="keywords" class="form-control form-control-sm" placeholder="sanksi, stp, kep 239" required>
                  </div>
                </div>
                <div class="form-group mb-0">
                  <label class="small font-weight-bold">Jawaban Resmi</label>
                  <textarea name="answer" rows="3" class="form-control form-control-sm" required></textarea>
                </div>
              </div>
              <div class="card-footer">
                <button type="submit" class="btn btn-primary btn-sm font-weight-bold">Simpan ke Knowledge Base</button>
              </div>
            </form>
          </div>

          <div class="card">
            <div class="card-header d-flex flex-wrap align-items-center justify-content-between">
              <div class="mb-2 mb-md-0">
                ${tabLink('all', 'Semua', counts?.totalAll, 'badge-light')}
                ${tabLink('active', 'Aktif (Dipakai Bot)', counts?.totalActive, 'badge-success')}
                ${tabLink('inactive', 'Nonaktif / Pending', counts?.totalInactive, 'badge-secondary')}
                ${tabLink('blocked', 'Perlu Sinkron', counts?.totalBlocked, 'badge-warning')}
                ${hasValidationStatus ? tabLink('rejected', 'Ditolak', counts?.totalRejected, 'badge-danger') : ''}
              </div>
              <form method="GET" action="${BASE_PATH}/admin/chatbot/knowledge" class="form-inline">
                ${filter !== 'all' ? `<input type="hidden" name="status" value="${escapeHtml(filter)}">` : ''}
                <div class="input-group input-group-sm">
                  <input type="text" name="q" value="${escapeHtml(searchQuery)}" class="form-control" placeholder="Cari pertanyaan / kata kunci...">
                  <div class="input-group-append">
                    <button type="submit" class="btn btn-outline-primary"><i class="fas fa-search"></i></button>
                    ${searchQuery ? `<a href="${escapeHtml(resolveKbRedirect(filter, ''))}" class="btn btn-outline-secondary" title="Reset"><i class="fas fa-times"></i></a>` : ''}
                  </div>
                </div>
              </form>
            </div>
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light">
                  <tr>
                    <th>Materi</th>
                    <th>Status &amp; Sumber</th>
                    <th>Pertanyaan</th>
                    <th>Kata Kunci</th>
                    <th>Jawaban</th>
                    <th class="text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
            <div class="card-footer py-2 text-muted small">
              Menampilkan maks. 200 entri terbaru.
            </div>
          </div>

          <!-- MODAL EDIT KNOWLEDGE BASE -->
          <div class="modal fade" id="editKbModal" tabindex="-1" role="dialog">
            <div class="modal-dialog modal-lg" role="document">
              <form method="POST" action="${BASE_PATH}/admin/chatbot/kb/update" class="modal-content">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" id="edit_kb_id">
                <input type="hidden" name="status" value="${escapeHtml(filter)}">
                <input type="hidden" name="q" value="${escapeHtml(searchQuery)}">
                <div class="modal-header bg-primary text-white">
                  <h5 class="modal-title font-weight-bold">Edit Entri Knowledge Base</h5>
                  <button type="button" class="close text-white" data-dismiss="modal" data-bs-dismiss="modal">&times;</button>
                </div>
                <div class="modal-body">
                  <div class="form-row">
                    <div class="form-group col-md-5">
                      <label class="small font-weight-bold">Materi Peraturan</label>
                      <select name="topic_code" id="edit_kb_topic" class="form-control form-control-sm">${topicOpts}</select>
                    </div>
                    <div class="form-group col-md-4">
                      <label class="small font-weight-bold">Status Kamus Jawaban</label>
                      <select name="is_active" id="edit_kb_active" class="form-control form-control-sm">
                        <option value="1">Aktif (Dipakai Bot)</option>
                        <option value="0">Nonaktif</option>
                      </select>
                    </div>
                    <div class="form-group col-md-3">
                      <label class="small font-weight-bold">Prioritas (1–10)</label>
                      <input type="number" name="priority" id="edit_kb_priority" min="1" max="10" class="form-control form-control-sm" value="4">
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Pertanyaan</label>
                    <input type="text" name="question" id="edit_kb_question" class="form-control form-control-sm" required>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Kata Kunci (Pisahkan Koma)</label>
                    <input type="text" name="keywords" id="edit_kb_keywords" class="form-control form-control-sm" required>
                  </div>
                  <div class="form-group mb-0">
                    <label class="small font-weight-bold">Jawaban</label>
                    <textarea name="answer" id="edit_kb_answer" rows="6" class="form-control form-control-sm" required></textarea>
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal" data-bs-dismiss="modal">Batal</button>
                  <button type="submit" class="btn btn-sm btn-primary font-weight-bold">Simpan Perubahan</button>
                </div>
              </form>
            </div>
          </div>

          <script>
            function openEditKbModal(btn) {
              let data;
              try {
                data = JSON.parse(btn.getAttribute('data-kb') || '{}');
              } catch (e) {
                alert('Data entri KB tidak valid: ' + e.message);
                return;
              }
              document.getElementById('edit_kb_id').value = data.id || '';
              const topicEl = document.getElementById('edit_kb_topic');
              const tc = data.topic_code || 'general';
              if (topicEl && !Array.from(topicEl.options).some((o) => o.value === tc)) {
                const opt = document.createElement('option');
                opt.value = tc;
                opt.textContent = tc + ' (Topik tidak terdaftar)';
                topicEl.appendChild(opt);
              }
              if (topicEl) topicEl.value = tc;
              document.getElementById('edit_kb_question').value = data.question || '';
              document.getElementById('edit_kb_keywords').value = data.keywords || '';
              document.getElementById('edit_kb_answer').value = data.answer || '';
              document.getElementById('edit_kb_active').value = Number(data.is_active) === 1 ? '1' : '0';
              document.getElementById('edit_kb_priority').value = Math.max(1, Math.min(10, Number(data.priority || 4)));
              const el = document.getElementById('editKbModal');
              if (window.jQuery && typeof window.jQuery(el).modal === 'function') {
                window.jQuery(el).modal('show');
              } else if (window.bootstrap && window.bootstrap.Modal) {
                new window.bootstrap.Modal(el).show();
              }
            }
          </script>
        `
      });
    } catch (err) {
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal memuat Knowledge Base: ' + escapeHtml(err.message)
      );
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/save`, adminSession, csrfProtection, async (req, res) => {
    try {
      const topicCode = String(req.body.topic_code || 'general').trim() || 'general';
      const question = String(req.body.question || '').trim().slice(0, 500);
      const keywords = String(req.body.keywords || '').trim();
      const answer = String(req.body.answer || '').trim();
      const isActive = req.body.is_active === '0' ? 0 : 1;
      const unansweredId = Number(req.body.unanswered_id || 0);

      if (!question || !answer) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/chatbot/knowledge`,
          'Pertanyaan dan jawaban wajib diisi.',
          'danger'
        );
      }

      const cols = await getKbColumnSet(db);
      const insertCols = [];
      const insertPlaceholders = [];
      const insertVals = [];
      const pushCol = (col, placeholder, val) => {
        insertCols.push(col);
        insertPlaceholders.push(placeholder);
        if (placeholder === '?') insertVals.push(val);
      };

      pushCol('topic_code', '?', topicCode);
      pushCol('category', '?', 'manual');
      if (cols.has('intent')) pushCol('intent', '?', 'manual');
      pushCol('question', '?', question);
      pushCol('keywords', '?', keywords);
      if (cols.has('match_type')) pushCol('match_type', '?', 'contains');
      pushCol('answer', '?', answer);
      pushCol('priority', '?', 8);
      pushCol('is_active', '?', isActive);
      if (cols.has('validation_status')) {
        pushCol('validation_status', '?', isActive === 1 ? 'approved' : 'inactive');
      }
      if (cols.has('is_case_study')) pushCol('is_case_study', '?', 0);
      if (cols.has('verified_by')) {
        pushCol('verified_by', '?', isActive === 1 ? 'admin_manual' : null);
      }
      if (cols.has('created_at')) pushCol('created_at', 'NOW()');
      if (cols.has('updated_at')) pushCol('updated_at', 'NOW()');

      await db.query(
        `INSERT INTO chatbot_knowledge (${insertCols.join(', ')}) VALUES (${insertPlaceholders.join(', ')})`,
        insertVals
      ); // audit-ignore: columns and SQL expressions are selected from fixed lists; values are parameterized
      if (unansweredId > 0) {
        await db.query('UPDATE chatbot_unanswered SET is_resolved = 1 WHERE id = ?', [unansweredId]);
      }
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/knowledge`,
        `Jawaban berhasil disimpan ke Knowledge Base (${isActive === 1 ? 'Aktif' : 'Draft Nonaktif'}).`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/chatbot/knowledge`,
        'Gagal menyimpan KB: ' + err.message,
        'danger'
      );
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/update`, adminSession, csrfProtection, async (req, res) => {
    try {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      const id = Number(req.body.id || 0);
      if (!id) {
        return redirectWithFlash(req, res, targetUrl, 'ID entri Knowledge Base tidak valid.', 'danger');
      }

      const [existing] = await db.query(
        'SELECT * FROM chatbot_knowledge WHERE id = ? LIMIT 1',
        [id]
      );
      if (existing.length === 0) {
        return redirectWithFlash(req, res, targetUrl, 'Entri Knowledge Base tidak ditemukan.', 'warning');
      }

      const row = existing[0];
      const topicCode = String(req.body.topic_code || row.topic_code || 'general').trim() || 'general';
      const question = String(req.body.question || '').trim().slice(0, 500);
      const keywords = String(req.body.keywords || '').trim();
      const answer = String(req.body.answer || '').trim();
      const isActive = req.body.is_active === '1' ? 1 : 0;
      const priority = clampInteger(req.body.priority, clampInteger(row.priority, 4, 1, 10), 1, 10);

      if (!question || !answer) {
        return redirectWithFlash(req, res, targetUrl, 'Pertanyaan dan jawaban tidak boleh kosong.', 'danger');
      }

      const cols = await getKbColumnSet(db);
      const newCat =
        isActive === 1
          ? promoteAiCategoryLabel(row.category, topicCode, false)
          : String(row.category || 'manual');

      const setClauses = [
        'topic_code = ?',
        'category = ?',
        'question = ?',
        'keywords = ?',
        'answer = ?',
        'priority = ?',
        'is_active = ?'
      ];
      const params = [topicCode, newCat, question, keywords, answer, priority, isActive];

      if (cols.has('intent')) {
        const oldIntent = String(row.intent || '').trim();
        const newIntent =
          isActive === 1 && oldIntent.startsWith('ai_review_')
            ? oldIntent.replace(/^ai_review_/, 'ai_learned_')
            : oldIntent || newCat;
        setClauses.push('intent = ?');
        params.push(newIntent);
      }
      if (cols.has('validation_status')) {
        setClauses.push('validation_status = ?');
        params.push(isActive === 1 ? 'approved' : 'inactive');
      }
      if (cols.has('verified_by') && isActive === 1) {
        setClauses.push('verified_by = ?');
        params.push('admin_manual');
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = NOW()');
      }
      params.push(id);

      await db.query(
        `UPDATE chatbot_knowledge SET ${setClauses.join(', ')} WHERE id = ?`,
        params
      ); // audit-ignore: setClauses contains fixed assignments and values are parameterized
      await getChatbot().loadKnowledge(db);

      return redirectWithFlash(
        req,
        res,
        targetUrl,
        `Entri KB #${id} berhasil diperbarui (${isActive === 1 ? 'Aktif' : 'Nonaktif'}) & cache dimuat ulang.`
      );
    } catch (err) {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      return redirectWithFlash(req, res, targetUrl, 'Gagal memperbarui KB: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/approve`, adminSession, csrfProtection, async (req, res) => {
    try {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      const id = Number(req.body.id || 0);
      if (!id) {
        return redirectWithFlash(req, res, targetUrl, 'ID entri Knowledge Base tidak valid.', 'danger');
      }

      const [existing] = await db.query(
        'SELECT * FROM chatbot_knowledge WHERE id = ? LIMIT 1',
        [id]
      );
      if (existing.length === 0) {
        return redirectWithFlash(req, res, targetUrl, 'Entri Knowledge Base tidak ditemukan.', 'warning');
      }

      const row = existing[0];
      const tc = String(row.topic_code || 'general').trim() || 'general';
      const cols = await getKbColumnSet(db);
      const newCat = promoteAiCategoryLabel(row.category, tc, false);
      const targetPriority = newCat.startsWith('ai_learned_')
        ? Math.max(Number(row.priority || 0), 4)
        : Number(row.priority || 0) > 0
        ? Number(row.priority)
        : 8;

      const setClauses = ['is_active = 1', 'category = ?', 'priority = ?'];
      const params = [newCat, targetPriority];

      if (cols.has('intent')) {
        const oldIntent = String(row.intent || '').trim();
        const newIntent = oldIntent.startsWith('ai_review_')
          ? oldIntent.replace(/^ai_review_/, 'ai_learned_')
          : oldIntent || newCat;
        setClauses.push('intent = ?');
        params.push(newIntent);
      }
      if (cols.has('validation_status')) {
        setClauses.push('validation_status = ?');
        params.push('approved');
      }
      if (cols.has('verified_by')) {
        setClauses.push('verified_by = ?');
        params.push('admin_manual');
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = NOW()');
      }
      params.push(id);

      await db.query(
        `UPDATE chatbot_knowledge SET ${setClauses.join(', ')} WHERE id = ?`,
        params
      ); // audit-ignore: setClauses contains fixed assignments and values are parameterized
      await getChatbot().loadKnowledge(db);

      let topicDisabledWarn = '';
      let flashType = 'success';
      if (tc !== 'general') {
        const [tRows] = await db.query(
          'SELECT is_enabled FROM chatbot_topics WHERE topic_code = ? LIMIT 1',
          [tc]
        );
        if (tRows.length > 0 && Number(tRows[0].is_enabled) !== 1) {
          topicDisabledWarn = ` Namun topik "${tc}" masih NONAKTIF di menu Materi Peraturan, sehingga belum dipakai bot.`;
          flashType = 'warning';
        }
      }

      return redirectWithFlash(
        req,
        res,
        targetUrl,
        `Entri KB #${id} diaktifkan sebagai "${newCat}" & cache bot dimuat ulang.${topicDisabledWarn}`,
        flashType
      );
    } catch (err) {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      return redirectWithFlash(req, res, targetUrl, 'Gagal mengaktifkan KB: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/deactivate`, adminSession, csrfProtection, async (req, res) => {
    try {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      const id = Number(req.body.id || 0);
      if (!id) {
        return redirectWithFlash(req, res, targetUrl, 'ID entri Knowledge Base tidak valid.', 'danger');
      }

      const cols = await getKbColumnSet(db);
      const setClauses = ['is_active = 0'];
      const params = [];
      if (cols.has('validation_status')) {
        setClauses.push('validation_status = ?');
        params.push('inactive');
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = NOW()');
      }
      params.push(id);

      await db.query(
        `UPDATE chatbot_knowledge SET ${setClauses.join(', ')} WHERE id = ?`,
        params
      ); // audit-ignore: setClauses contains fixed assignments and values are parameterized
      await getChatbot().loadKnowledge(db);

      return redirectWithFlash(
        req,
        res,
        targetUrl,
        `Entri KB #${id} berhasil dinonaktifkan dan dikeluarkan dari kamus jawaban.`
      );
    } catch (err) {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      return redirectWithFlash(req, res, targetUrl, 'Gagal menonaktifkan KB: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/auto-approve-valid`, adminSession, csrfProtection, async (req, res) => {
    try {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      const cols = await getKbColumnSet(db);
      const settingsMap = await getKbSettingsMap(db);
      const { autoApproveScore } = clampKbThresholds(
        settingsMap.rag_kb_auto_approve_score,
        settingsMap.rag_kb_review_score
      );

      const promo = await autoPromoteValidAiKnowledge(db, cols, {
        minScore: autoApproveScore,
        includeCaseStudy: req.body.include_case_study === '1',
        verifiedBy: 'auto_score_admin'
      });

      if (!promo.supported) {
        return redirectWithFlash(
          req,
          res,
          targetUrl,
          'Kolom confidence_score belum tersedia di tabel chatbot_knowledge.',
          'warning'
        );
      }

      if (promo.updated > 0) {
        await getChatbot().loadKnowledge(db);
      }

      const extras = [];
      if (promo.skippedDisabledTopic > 0) {
        extras.push(`${promo.skippedDisabledTopic} dilewati karena topik nonaktif`);
      }
      if (promo.skippedNoCitation > 0) {
        extras.push(`${promo.skippedNoCitation} dilewati karena tanpa sitasi terverifikasi`);
      }
      const extraText = extras.length ? ` (${extras.join(', ')}).` : '.';

      return redirectWithFlash(
        req,
        res,
        targetUrl,
        promo.updated > 0
          ? `${promo.updated} entri KB valid (skor ≥ ${promo.threshold}) berhasil diubah ke ai_learned & diaktifkan${extraText}`
          : `Tidak ada entri baru yang memenuhi syarat auto-aktif (skor ≥ ${promo.threshold})${extraText}`,
        promo.updated > 0 ? 'success' : 'info'
      );
    } catch (err) {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      return redirectWithFlash(
        req,
        res,
        targetUrl,
        'Gagal menjalankan auto-aktif: ' + err.message,
        'danger'
      );
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/kb/delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      const id = parsePositiveId(req.body.id);
      if (!id) {
        return redirectWithFlash(req, res, targetUrl, 'ID entri Knowledge Base tidak valid.', 'danger');
      }
      await db.query('DELETE FROM chatbot_knowledge WHERE id = ?', [id]);
      await getChatbot().loadKnowledge(db);
      return redirectWithFlash(req, res, targetUrl, 'Entri Knowledge Base dihapus.');
    } catch (err) {
      const targetUrl = resolveKbRedirect(req.body.status, req.body.q);
      return redirectWithFlash(req, res, targetUrl, 'Gagal menghapus: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/unanswered/research`, adminSession, csrfProtection, async (req, res) => {
    try {
      const id = parsePositiveId(req.body.id);
      if (!id) return res.status(400).json({ ok: false, error: 'ID pertanyaan tidak valid.' });
      const [rows] = await db.query(
        'SELECT id, question FROM chatbot_unanswered WHERE id = ? AND is_resolved = 0 LIMIT 1',
        [id]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Pertanyaan tidak ditemukan atau sudah selesai.' });

      const chatbot = getChatbot();
      await chatbot.loadKnowledge(db);
      const activeTopics = chatbot.getEnabledTopics();
      const activeTopicCodes = new Set(['general', ...activeTopics.map((topic) => String(topic.topic_code))]);
      const [knowledgeRows] = await db.query('SELECT * FROM chatbot_knowledge WHERE is_active = 1');
      const permittedKnowledge = knowledgeRows.filter((row) =>
        activeTopicCodes.has(String(row.topic_code || 'general')) &&
        chatbot.isKbRowPermittedForAnswer(row)
      );
      const result = await getGeminiRag().askGeminiRegulation(rows[0].question, [], {
        db,
        activeTopics,
        knowledgeRows: permittedKnowledge
      });
      if (!result) {
        return res.status(503).json({ ok: false, error: 'Tidak ada provider AI aktif yang dapat digunakan.' });
      }

      const answer = result.isFallback ? '' : String(result.answer || '').trim();
      return res.json({
        ok: true,
        found: Boolean(answer),
        answer,
        topicCode: activeTopicCodes.has(String(result.matchedTopicCode || ''))
          ? String(result.matchedTopicCode)
          : 'general',
        provider: result.provider || '',
        model: result.model || '',
        sources: Array.isArray(result.sources) ? result.sources : [],
        message: answer
          ? 'Jawaban AI siap ditinjau. Periksa referensi dan edit jawaban sebelum mengirim.'
          : 'AI belum menemukan jawaban yang cukup didukung referensi. Anda tetap dapat menulis balasan manual.'
      });
    } catch (err) {
      console.error('[AdminUnanswered] Gagal mencari jawaban dengan AI:', err);
      const offlineResponse = respondWithDbOfflineIfNeeded(req, res, err);
      if (offlineResponse) return offlineResponse;
      return res.status(500).json({ ok: false, error: `Gagal mencari jawaban AI: ${err.message}` });
    }
  });

  app.post(`${BASE_PATH}/admin/chatbot/unanswered/reply`, adminSession, csrfProtection, async (req, res) => {
    const target = `${BASE_PATH}/admin/chatbot/unanswered`;
    let messageSent = false;
    try {
      const id = parsePositiveId(req.body.id);
      const answer = String(req.body.answer || '').trim().slice(0, 8000);
      const requestedTopic = String(req.body.topic_code || 'general').trim() || 'general';
      if (!id || !answer) {
        return redirectWithFlash(req, res, target, 'Pertanyaan dan jawaban wajib tersedia sebelum mengirim.', 'danger');
      }
      const [rows] = await db.query(
        'SELECT id, phone, question FROM chatbot_unanswered WHERE id = ? AND is_resolved = 0 LIMIT 1',
        [id]
      );
      if (!rows.length) return redirectWithFlash(req, res, target, 'Pertanyaan tidak ditemukan atau sudah selesai.', 'danger');

      const chatbot = getChatbot();
      await chatbot.loadKnowledge(db);
      const activeTopics = chatbot.getEnabledTopics();
      const activeTopicCodes = new Set(['general', ...activeTopics.map((topic) => String(topic.topic_code))]);
      const topicCode = activeTopicCodes.has(requestedTopic) ? requestedTopic : 'general';
      const username = String(req.session?.user?.username || 'Operator').trim();
      const role = String(req.session?.user?.role || '').toLowerCase();
      const roleLabel = role === 'admin' || role === 'superadmin' ? 'Admin' : 'Operator';
      const finalAnswer = answer.includes('Dijawab oleh ')
        ? answer
        : `${answer}\n\n─────────────────\n👤 _Dijawab oleh ${roleLabel}: *${username}*_`;
      const targetPhone = typeof normalizeIndoPhone === 'function'
        ? normalizeIndoPhone(rows[0].phone)
        : rows[0].phone;
      if (!targetPhone) throw new Error('Nomor WhatsApp pengirim tidak valid.');
      if (typeof singleSendDelay === 'function') await singleSendDelay();
      const sentTo = await sendWhatsAppText(targetPhone, finalAnswer, 'admin_unanswered');
      messageSent = true;

      const finalQuestion = String(rows[0].question || '').trim().slice(0, 500);
      const keywords = Array.from(new Set(
        finalQuestion.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((word) => word.length >= 3)
      )).slice(0, 10).join(', ');
      await db.query(
        `INSERT INTO chatbot_knowledge
         (topic_code, category, intent, question, keywords, match_type, answer, priority, is_active, created_at)
         VALUES (?, 'admin_resolved', 'admin_resolved', ?, ?, 'contains', ?, 7, 1, NOW())`,
        [topicCode, finalQuestion, keywords, answer]
      );
      await chatRealtime.insertChatRecord(db, {
        phone: sentTo,
        direction: 'out',
        message: finalAnswer,
        source: 'admin_unanswered',
        topic_code: topicCode,
        msg_type: 'text'
      });
      await db.query('UPDATE chatbot_unanswered SET is_resolved = 1, updated_at = NOW() WHERE id = ?', [id]);
      await chatbot.reloadKnowledge(db);
      return redirectWithFlash(req, res, target, 'Balasan berhasil dikirim dan pertanyaan ditandai selesai.');
    } catch (err) {
      const message = messageSent
        ? `Pesan WhatsApp sudah terkirim, tetapi gagal memperbarui status/Knowledge Base: ${err.message}`
        : `Gagal mengirim balasan: ${err.message}`;
      return redirectWithFlash(req, res, target, message, 'danger');
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/unanswered`, adminSession, csrfProtection, async (req, res) => {
    try {
      const csrfToken = req.csrfToken();
      const [list] = await db.query(
        'SELECT * FROM chatbot_unanswered WHERE is_resolved = 0 ORDER BY hit_count DESC, id DESC LIMIT 50'
      );
      const chatbot = getChatbot();
      await chatbot.loadKnowledge(db);
      const activeTopics = chatbot.getEnabledTopics();
      const topicOptions = [
        '<option value="general">Umum</option>',
        ...activeTopics.map((topic) =>
          `<option value="${escapeHtml(topic.topic_code)}">${escapeHtml(topic.title)}</option>`
        )
      ].join('');
      const rows = list.length
        ? list
            .map(
              (u) => {
                const id = Number(u.id);
                return `
          <tr>
            <td class="small font-weight-bold">${escapeHtml(u.phone)}</td>
            <td>${escapeHtml(u.question)}</td>
            <td><span class="badge badge-warning">${Number(u.hit_count || 1)}x</span></td>
            <td>
              <form method="POST" action="${BASE_PATH}/admin/chatbot/unanswered/reply" class="unanswered-reply-form" data-id="${id}">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" value="${id}">
                <div class="form-row align-items-center mb-2">
                  <div class="col-md-4 mb-1 mb-md-0"><select name="topic_code" class="form-control form-control-sm">${topicOptions}</select></div>
                  <div class="col-md-8"><button type="button" class="btn btn-sm btn-outline-primary" onclick="researchUnanswered(${id})"><i class="fas fa-search mr-1"></i>Cari Jawaban AI</button><span id="unansweredStatus${id}" class="small text-muted ml-2" aria-live="polite"></span></div>
                </div>
                <textarea name="answer" id="unansweredAnswer${id}" class="form-control form-control-sm mb-2" rows="4" maxlength="8000" placeholder="Cari dengan AI atau tulis jawaban manual. Tinjau sebelum dikirim."></textarea>
                <div id="unansweredSources${id}" class="small text-muted mb-2"></div>
                <button type="submit" class="btn btn-sm btn-success"><i class="fas fa-paper-plane mr-1"></i>Kirim Balasan &amp; Selesaikan</button>
              </form>
            </td>
            <td class="text-right text-nowrap">
              <form method="POST" action="${BASE_PATH}/admin/logs/unanswered/resolve" class="d-inline">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" value="${id}">
                <input type="hidden" name="redirect_to" value="${BASE_PATH}/admin/chatbot/unanswered">
                <button type="submit" class="btn btn-xs btn-outline-success">Tandai Selesai</button>
              </form>
            </td>
          </tr>
        `;
              }
            )
            .join('')
        : '<tr><td colspan="5" class="text-center text-muted py-3">Tidak ada pertanyaan belum terjawab.</td></tr>';

      return renderPage(req, res, {
        title: 'Pertanyaan Belum Terjawab',
        activeMenu: 'chatbot-unanswered',
        content: `
          <div class="alert alert-info py-2 small"><i class="fas fa-info-circle mr-1"></i>Cari Jawaban AI memakai provider AI yang terdaftar dan referensi PDF/Knowledge Base aktif. Tinjau atau edit jawaban sebelum mengirim ke WhatsApp.</div>
          <div class="card card-outline card-warning">
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light">
                  <tr><th>Pengirim</th><th>Pertanyaan</th><th>Frekuensi</th><th>Riset AI / Balasan</th><th class="text-right">Aksi</th></tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
          </div>
          <script>
            const unansweredCsrf = ${JSON.stringify(csrfToken)};
            async function researchUnanswered(id) {
              const status = document.getElementById('unansweredStatus' + id);
              const button = document.querySelector('.unanswered-reply-form[data-id="' + id + '"] button[type="button"]');
              const answer = document.getElementById('unansweredAnswer' + id);
              const sources = document.getElementById('unansweredSources' + id);
              if (!status || !button || !answer) return;
              button.disabled = true;
              status.textContent = '';
              const spinner = document.createElement('i');
              spinner.className = 'fas fa-spinner fa-spin mr-1';
              status.appendChild(spinner);
              status.appendChild(document.createTextNode('AI sedang mencari di referensi...'));
              sources.textContent = '';
              try {
                const response = await fetch('${BASE_PATH}/admin/chatbot/unanswered/research', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-csrf-token': unansweredCsrf },
                  body: JSON.stringify({ id: id })
                });
                const data = await response.json();
                if (!response.ok || !data.ok) throw new Error(data.error || 'Pencarian AI gagal.');
                if (data.found) {
                  answer.value = data.answer;
                  const form = document.querySelector('.unanswered-reply-form[data-id="' + id + '"]');
                  const topic = form && form.querySelector('[name="topic_code"]');
                  if (topic && Array.from(topic.options).some(function (option) { return option.value === data.topicCode; })) topic.value = data.topicCode;
                  status.textContent = data.message + (data.provider ? ' (' + data.provider + (data.model ? ' / ' + data.model : '') + ')' : '');
                } else {
                  status.textContent = data.message;
                }
                if (Array.isArray(data.sources) && data.sources.length) {
                  sources.textContent = 'Referensi: ' + data.sources.join('; ');
                }
              } catch (error) {
                status.textContent = 'Gagal: ' + error.message;
              } finally {
                button.disabled = false;
              }
            }
            document.querySelectorAll('.unanswered-reply-form').forEach(function (form) {
              form.addEventListener('submit', function (event) {
                const answer = form.querySelector('[name="answer"]');
                if (!answer || !answer.value.trim()) {
                  event.preventDefault();
                  alert('Isi jawaban terlebih dahulu.');
                  return;
                }
                const button = form.querySelector('button[type="submit"]');
                if (button) {
                  button.disabled = true;
                  button.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>Mengirim balasan...';
                }
              });
            });
          </script>
        `
      });
    } catch (err) {
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal akses menu unanswered: ' + err.message,
        `${BASE_PATH}/admin/chatbot/unanswered`
      );
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/greetings`, adminSession, csrfProtection, async (req, res) => {
    try {
      const [greetings] = await db.query('SELECT * FROM wa_greetings ORDER BY id ASC');
      const rows = greetings
        .map(
          (g) => `
        <tr>
          <td><span class="badge badge-primary">${escapeHtml(g.type)}</span></td>
          <td style="white-space:pre-line;">${escapeHtml(g.content)}</td>
          <td><span class="badge badge-${g.is_active ? 'success' : 'secondary'}">${g.is_active ? 'Aktif' : 'Nonaktif'}</span></td>
        </tr>
      `
        )
        .join('');

      return renderPage(req, res, {
        title: 'Template Greeting & Closing',
        activeMenu: 'chatbot-greetings',
        content: `
          <div class="card card-outline card-success">
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light"><tr><th>Tipe</th><th>Isi Pesan</th><th>Status</th></tr></thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
          </div>
        `
      });
    } catch (err) {
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal akses menu Greetings: ' + err.message,
        `${BASE_PATH}/admin/chatbot/greetings`
      );
    }
  });

  app.get(`${BASE_PATH}/admin/chatbot/stats`, adminSession, csrfProtection, async (req, res) => {
    try {
      const [stats] = await db.query(
        'SELECT topic_code, source, COUNT(*) AS total FROM chatbot_chat_logs WHERE direction = "out" GROUP BY topic_code, source ORDER BY total DESC LIMIT 30'
      );
      const rows = stats.length
        ? stats
            .map(
              (s) => `
          <tr>
            <td><code>${escapeHtml(s.topic_code || 'general')}</code></td>
            <td>${escapeHtml(s.source || 'bot')}</td>
            <td><span class="badge badge-primary">${Number(s.total || 0)}</span></td>
          </tr>
        `
            )
            .join('')
        : '<tr><td colspan="3" class="text-center text-muted py-3">Belum ada data statistik balasan.</td></tr>';

      return renderPage(req, res, {
        title: 'Statistik Materi & Sumber Jawaban',
        activeMenu: 'chatbot-stats',
        content: `
          <div class="card card-outline card-primary">
            <div class="card-body table-responsive p-0">
              <table class="table table-sm table-hover mb-0">
                <thead class="thead-light"><tr><th>Materi Peraturan</th><th>Sumber Jawaban</th><th>Total Balasan</th></tr></thead>
                <tbody>${rows}</tbody>
              </table>
            </div>
          </div>
        `
      });
    } catch (err) {
      return handleMenuLoadError(
        req,
        res,
        err,
        'Gagal akses menu Stats: ' + err.message,
        `${BASE_PATH}/admin/chatbot/stats`
      );
    }
  });
};