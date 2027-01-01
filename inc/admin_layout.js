'use strict';

const DEFAULT_BASE_PATH = (process.env.BASE_PATH || '/wa-api').replace(/\/$/, '');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function injectCsrfIntoForms(html, csrfToken) {
  const raw = String(html || '');
  if (!csrfToken) return raw;
  const safeToken = escapeHtml(csrfToken);

  return raw.replace(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi, (match, attrs, inner) => {
    if (!/\bmethod\s*=\s*["']?post["']?/i.test(attrs)) {
      return match;
    }
    if (/\bname\s*=\s*["']?_csrf["']?/i.test(inner)) {
      return match;
    }
    return `<form${attrs}><input type="hidden" name="_csrf" value="${safeToken}">${inner}</form>`;
  });
}

function renderAdminLayout(options = {}) {
  const {
    basePath = DEFAULT_BASE_PATH,
    activeMenu = 'dashboard',
    csrfToken = '',
    waState = null,
    dbState = null,
    flash = null,
    botState = null,
    dependencyReport = null
  } = options;
  const applicationName = String(options.applicationName || process.env.APP_NAME || 'PajakBot Multi-Materi').trim();

  const waReady = Boolean(waState ? waState.waReady : options.waReady);
  const waStatusLabel = (waState && waState.statusLabel) || (waReady ? 'Connected' : 'Disconnected');
  const connectedNumber = (waState ? waState.connectedNumber : options.connectedNumber) || '';
  const dbReady = Boolean(dbState ? dbState.dbReady : true);
  const dbLatency = dbState && dbState.latencyMs !== null ? `${dbState.latencyMs}ms` : '';

  const flashMsg = (flash && (flash.msg || flash.text)) || options.flashMsg || '';
  const flashType = (flash && flash.type) || options.flashType || 'success';

  const pageTitle = options.pageTitle || options.title || 'Admin Panel';
  const user = options.user || options.adminUser || null;
  const rawBody = options.bodyHtml ?? options.content ?? options.body ?? '';
  const extraScript = options.extraScript || options.scripts || '';
  const extraHead = options.extraHead || options.head || '';

  const bodyHtml = injectCsrfIntoForms(rawBody, csrfToken);

  const outdatedCount = Array.isArray(dependencyReport?.outdatedPackages)
    ? dependencyReport.outdatedPackages.length
    : 0;
  const updateBadge =
    outdatedCount > 0
      ? `<span class="badge rounded-pill bg-warning text-dark ms-1">${outdatedCount}</span>`
      : '';

  const activeTopicsCount = Array.isArray(botState?.activeTopics)
    ? botState.activeTopics.length
    : 0;
  const topicsBadge =
    activeTopicsCount > 0
      ? `<span class="badge rounded-pill bg-success ms-1">${activeTopicsCount}</span>`
      : '';

  // Satu sumber data menu untuk semua posisi: Atas, Kiri, Kanan, Dock Bawah & Mobile Drawer
  const navGroups = [
    {
      id: 'grp-wa',
      title: 'WhatsApp & Blast',
      shortTitle: 'WA & Blast',
      icon: 'fas fa-paper-plane',
      items: [
        { key: 'dashboard', icon: 'fas fa-chart-pie', label: 'Dashboard' },
        { key: 'manual', icon: 'fas fa-paper-plane', label: 'Kirim Manual' },
        { key: 'bulk', icon: 'fas fa-bolt', label: 'Blast / Bulk' },
        { key: 'progress', icon: 'fas fa-chart-line', label: 'Progress Blast' },
        { key: 'templates', icon: 'fas fa-file-alt', label: 'WA Template' },
        { key: 'contacts', icon: 'fas fa-address-book', label: 'Kontak WA' },
        { key: 'live-chat', icon: 'fas fa-comments', label: 'Live Chat WA' },
        { key: 'logs', icon: 'fas fa-file-alt', label: 'Log WA' }
      ]
    },
    {
      id: 'grp-ai',
      title: 'Chatbot & AI RAG',
      shortTitle: 'Chatbot & AI',
      icon: 'fas fa-robot',
      items: [
        { key: 'chatbot', icon: 'fas fa-robot', label: 'PajakBot Monitor' },
        { key: 'gemini-ai/providers', activeKey: 'gemini-ai/providers', icon: 'fas fa-brain', label: 'Provider AI', badge: topicsBadge },
        { key: 'gemini-ai/pdf', activeKey: 'gemini-ai/pdf', icon: 'fas fa-file-pdf', label: 'PDF & Potongan Teks' },
        { key: 'gemini-ai/relations', activeKey: 'gemini-ai/relations', icon: 'fas fa-project-diagram', label: 'Keterkaitan Peraturan' },
        { key: 'gemini-ai/usage', activeKey: 'gemini-ai/usage', icon: 'fas fa-chart-bar', label: 'Penggunaan AI' },
        { key: 'chatbot/topics', activeKey: 'chatbot-topics', icon: 'fas fa-book', label: 'Materi Peraturan' },
        { key: 'chatbot/special-menus', activeKey: 'chatbot-special-menus', icon: 'fas fa-layer-group', label: 'Menu Khusus' },
        { key: 'chatbot/sessions', activeKey: 'chatbot-sessions', icon: 'fas fa-history', label: 'Rekap Session' },
        { key: 'chatbot/knowledge', activeKey: 'chatbot-knowledge', icon: 'fas fa-database', label: 'Knowledge Base' },
        { key: 'chatbot/unanswered', activeKey: 'chatbot-unanswered', icon: 'fas fa-question-circle', label: 'Belum Terjawab' },
        { key: 'chatbot/greetings', activeKey: 'chatbot-greetings', icon: 'fas fa-handshake', label: 'Greeting & Closing' },
        { key: 'chatbot/stats', activeKey: 'chatbot-stats', icon: 'fas fa-chart-bar', label: 'Intent Stats' }
      ]
    },
    {
      id: 'grp-sys',
      title: 'Sistem & Perangkat',
      shortTitle: 'Sistem',
      icon: 'fas fa-sliders-h',
      items: [
        { key: 'faq', icon: 'fas fa-question-circle', label: 'Panduan & FAQ' },
        { key: 'qr', icon: 'fas fa-qrcode', label: 'Status & Scan QR' },
        { key: 'worker', icon: 'fas fa-cogs', label: 'Worker Control' },
        { key: 'users', icon: 'fas fa-users-cog', label: 'Administrasi User' },
        { key: 'system-alerts', icon: 'fas fa-bell', label: 'Notifikasi Sistem' },
        { key: 'system-update', icon: 'fas fa-sync-alt', label: 'System Update & DB', badge: updateBadge },
        { key: 'database-setup', icon: 'fas fa-database', label: 'Buat Database & Tabel' },
        { key: 'bug-scanner', icon: 'fas fa-shield-alt', label: 'Audit Bug JS & AI' }
      ]
    }
  ];

  const isItemActive = (item) => activeMenu === (item.activeKey || item.key);
  const isGroupActive = (group) => group.items.some((it) => isItemActive(it));
  const buildItemHref = (item) => `${escapeHtml(basePath)}/admin/${escapeHtml(item.key)}`;

  const renderDropdownItems = (group, itemClass = 'py-2 px-3', fontSizeStyle = '') =>
    group.items
      .map((item) => {
        const active = isItemActive(item);
        return `
            <li>
              <a class="dropdown-item d-flex align-items-center justify-content-between gap-2 rounded-2 ${itemClass} ${
                active ? 'active fw-semibold' : ''
              }" href="${escapeHtml(buildItemHref(item))}"${fontSizeStyle ? ` style="${fontSizeStyle}"` : ''}>
                <span><i class="${escapeHtml(item.icon)} fa-fw me-2 opacity-75"></i>${escapeHtml(item.label)}</span>
                ${item.badge || ''}
              </a>
            </li>`;
      })
      .join('');

  const topNavHtml = navGroups
    .map((group) => {
      const activeGrp = isGroupActive(group);
      return `
        <div class="dropdown">
          <button class="btn top-nav-pill dropdown-toggle d-flex align-items-center gap-2 ${
            activeGrp ? 'is-active' : ''
          }" type="button" data-bs-toggle="dropdown" aria-expanded="false">
            <i class="${escapeHtml(group.icon)}"></i>
            <span>${escapeHtml(group.shortTitle)}</span>
          </button>
          <ul class="dropdown-menu modern-dropdown shadow-lg p-2 border-0 mt-2" style="max-height:70vh;overflow-y:auto;">
            <li class="px-3 py-1 text-uppercase fw-bold text-muted" style="font-size:10px;letter-spacing:.6px;">
              ${escapeHtml(group.title)}
            </li>
            ${renderDropdownItems(group)}
          </ul>
        </div>`;
    })
    .join('');

  const sidebarNavHtml = navGroups
    .map((group) => {
      const links = group.items
        .map((item) => {
          const active = isItemActive(item);
          return `
            <a href="${escapeHtml(buildItemHref(item))}"
               class="side-nav-link d-flex align-items-center justify-content-between gap-2 ${
                 active ? 'is-active' : ''
               }">
              <span class="d-flex align-items-center gap-2 text-truncate">
                <i class="${escapeHtml(item.icon)} fa-fw"></i>
                <span class="text-truncate">${escapeHtml(item.label)}</span>
              </span>
              ${item.badge || ''}
            </a>`;
        })
        .join('');

      return `
        <div class="side-nav-group">
          <div class="side-nav-heading">${escapeHtml(group.title)}</div>
          ${links}
        </div>`;
    })
    .join('');

  const dockNavHtml = navGroups
    .map((group, idx) => {
      const activeGrp = isGroupActive(group);
      const alignEnd = idx === navGroups.length - 1 ? ' dropdown-menu-end' : '';
      return `
        <div class="dropup">
          <button class="dock-item ${activeGrp ? 'is-active' : ''}"
                  type="button"
                  data-bs-toggle="dropdown"
                  aria-expanded="false"
                  title="${escapeHtml(group.title)}">
            <i class="${escapeHtml(group.icon)}"></i>
            <span class="dock-label">${escapeHtml(group.shortTitle)}</span>
          </button>
          <ul class="dropdown-menu${alignEnd} modern-dropdown shadow-lg p-2 border-0 mb-2" style="max-height:70vh;overflow-y:auto;">
            <li class="px-3 py-1 text-uppercase fw-bold text-muted" style="font-size:10px;letter-spacing:.6px;">
              ${escapeHtml(group.title)}
            </li>
            ${renderDropdownItems(group)}
          </ul>
        </div>`;
    })
    .join('');

  const dockMoreMenuHtml = navGroups
    .map((group) => `
        <div class="col-12 col-md-4">
          <div class="fw-bold text-uppercase text-muted mb-1 px-2" style="font-size:10px;letter-spacing:.5px;">
            ${escapeHtml(group.title)}
          </div>
          <ul class="list-unstyled mb-0">
            ${renderDropdownItems(group, 'py-1 px-2', 'font-size:13px;')}
          </ul>
        </div>`)
    .join('');

  const dbStatusHtml = dbReady
    ? `<a href="${escapeHtml(basePath)}/admin/dashboard#mysqlMonitorCard" class="status-pill status-online text-decoration-none" title="MySQL Database Online">
         <span class="status-dot"></span>
         <span>DB Online${dbLatency ? ' &bull; ' + escapeHtml(dbLatency) : ''}</span>
       </a>`
    : `<a href="${escapeHtml(basePath)}/admin/dashboard#mysqlMonitorCard" class="status-pill status-offline text-decoration-none" title="MySQL Database Offline — Klik untuk koneksikan">
         <span class="status-dot"></span>
         <span>DB Offline</span>
       </a>`;

  const waStatusHtml = waReady
    ? `<a href="${escapeHtml(basePath)}/admin/qr" class="status-pill status-online text-decoration-none">
         <span class="status-dot"></span>
         <span>WA Connected${connectedNumber ? ' &bull; ' + escapeHtml(connectedNumber) : ''}</span>
       </a>`
    : `<a href="${escapeHtml(basePath)}/admin/qr" class="status-pill status-offline text-decoration-none">
         <span class="status-dot"></span>
         <span>WA ${escapeHtml(waStatusLabel)}</span>
       </a>`;

  const alertTone =
    flashType === 'danger' || flashType === 'error'
      ? 'danger'
      : flashType === 'warning'
      ? 'warning'
      : flashType === 'info'
      ? 'info'
      : 'success';

  const themeCustomizerHtml = `
    <div class="dropdown">
      <button class="btn btn-sm customizer-btn d-flex align-items-center gap-2"
              type="button"
              data-bs-toggle="dropdown"
              data-bs-auto-close="outside"
              aria-expanded="false"
              title="Ubah Tema & Posisi Menu">
        <i class="fas fa-palette"></i>
        <span class="d-none d-sm-inline">Tema</span>
      </button>
      <div class="dropdown-menu dropdown-menu-end modern-dropdown shadow-lg p-3 border-0 mt-2" style="width:320px;">
        <div class="d-flex align-items-center justify-content-between mb-2">
          <span class="fw-bold" style="font-size:13px;"><i class="fas fa-compass me-1 text-primary"></i> Posisi Navigasi Menu</span>
          <span class="badge bg-primary-subtle text-primary" style="font-size:10px;">4 Tata Letak</span>
        </div>
        <div class="row g-2 mb-3">
          <div class="col-6"><button type="button" class="layout-opt-btn w-100" data-set-nav="top"><i class="fas fa-window-maximize mb-1 d-block"></i><span>Menu Atas</span></button></div>
          <div class="col-6"><button type="button" class="layout-opt-btn w-100" data-set-nav="dock"><i class="fas fa-ellipsis-h mb-1 d-block"></i><span>Dock Bawah</span></button></div>
          <div class="col-6"><button type="button" class="layout-opt-btn w-100" data-set-nav="right"><i class="fas fa-indent fa-flip-horizontal mb-1 d-block"></i><span>Sidebar Kanan</span></button></div>
          <div class="col-6"><button type="button" class="layout-opt-btn w-100" data-set-nav="left"><i class="fas fa-indent mb-1 d-block"></i><span>Sidebar Kiri</span></button></div>
        </div>
        <hr class="my-2 opacity-25">
        <div class="d-flex align-items-center justify-content-between mb-2 mt-2">
          <span class="fw-bold" style="font-size:13px;"><i class="fas fa-swatchbook me-1 text-primary"></i> Pilihan Tema Modern</span>
          <span class="badge bg-primary-subtle text-primary" style="font-size:10px;">5 Tema</span>
        </div>
        <div class="d-flex flex-column gap-1">
          <button type="button" class="theme-opt-btn" data-set-theme="aurora"><span class="theme-swatch" style="background:linear-gradient(135deg,#4f46e5,#8b5cf6);"></span><span class="flex-grow-1 text-start"><strong class="d-block" style="font-size:12.5px;">1. Aurora Glass</strong><small class="text-muted" style="font-size:11px;">Frosted glass &amp; Indigo-Violet</small></span><i class="fas fa-check theme-check"></i></button>
          <button type="button" class="theme-opt-btn" data-set-theme="linear"><span class="theme-swatch" style="background:linear-gradient(135deg,#18181b,#2563eb);"></span><span class="flex-grow-1 text-start"><strong class="d-block" style="font-size:12.5px;">2. Linear Minimal</strong><small class="text-muted" style="font-size:11px;">Alabaster bersih &amp; Electric Blue</small></span><i class="fas fa-check theme-check"></i></button>
          <button type="button" class="theme-opt-btn" data-set-theme="bento"><span class="theme-swatch" style="background:linear-gradient(135deg,#059669,#14b8a6);"></span><span class="flex-grow-1 text-start"><strong class="d-block" style="font-size:12.5px;">3. Emerald Bento</strong><small class="text-muted" style="font-size:11px;">Nuansa sage modern &amp; Emerald</small></span><i class="fas fa-check theme-check"></i></button>
          <button type="button" class="theme-opt-btn" data-set-theme="sunset"><span class="theme-swatch" style="background:linear-gradient(135deg,#e11d48,#f97316);"></span><span class="flex-grow-1 text-start"><strong class="d-block" style="font-size:12.5px;">4. Sunset Coral</strong><small class="text-muted" style="font-size:11px;">Warm ivory &amp; Coral-Amber</small></span><i class="fas fa-check theme-check"></i></button>
          <button type="button" class="theme-opt-btn" data-set-theme="obsidian"><span class="theme-swatch" style="background:linear-gradient(135deg,#0f172a,#38bdf8);"></span><span class="flex-grow-1 text-start"><strong class="d-block" style="font-size:12.5px;">5. Obsidian Dark</strong><small class="text-muted" style="font-size:11px;">Mode gelap slate &amp; Cyan glow</small></span><i class="fas fa-check theme-check"></i></button>
        </div>
      </div>
    </div>`;

  return `<!doctype html>
<html lang="id" data-theme="aurora" data-nav="top">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${escapeHtml(csrfToken)}">
  <title>${escapeHtml(pageTitle)} — ${escapeHtml(applicationName)}</title>
  <script>
    (function () {
      try {
        var savedTheme = localStorage.getItem('wa_admin_theme') || 'aurora';
        var savedNav = localStorage.getItem('wa_admin_nav') || 'top';
        document.documentElement.setAttribute('data-theme', savedTheme);
        document.documentElement.setAttribute('data-nav', savedNav);
      } catch (e) { console.warn('Gagal memuat preferensi tema dari localStorage:', e); }
    })();
  </script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
  <link href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.5.2/css/all.min.css" rel="stylesheet">
  <style>
    :root, html[data-theme="aurora"] {
      --bg-canvas: radial-gradient(circle at 12% 8%, rgba(99, 102, 241, 0.10), transparent 36%), radial-gradient(circle at 88% 12%, rgba(168, 85, 247, 0.09), transparent 34%), #f3f5fc;
      --surface: rgba(255, 255, 255, 0.86);
      --surface-solid: #ffffff;
      --surface-subtle: #f8faff;
      --border-color: rgba(99, 102, 241, 0.14);
      --text-main: #0f172a;
      --text-muted: #64748b;
      --accent: #4f46e5;
      --accent-hover: #4338ca;
      --accent-gradient: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%);
      --accent-soft: rgba(79, 70, 229, 0.11);
      --shadow-card: 0 8px 28px -6px rgba(15, 23, 42, 0.06), 0 1px 3px rgba(15, 23, 42, 0.04);
      --radius-card: 16px;
    }
    html[data-theme="linear"] {
      --bg-canvas: #fafafa;
      --surface: rgba(255, 255, 255, 0.94);
      --surface-solid: #ffffff;
      --surface-subtle: #f4f4f5;
      --border-color: #e4e4e7;
      --text-main: #09090b;
      --text-muted: #71717a;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --accent-gradient: linear-gradient(135deg, #18181b 0%, #2563eb 100%);
      --accent-soft: rgba(37, 99, 235, 0.10);
      --shadow-card: 0 1px 3px rgba(0, 0, 0, 0.05), 0 6px 16px -4px rgba(0, 0, 0, 0.04);
      --radius-card: 12px;
    }
    html[data-theme="bento"] {
      --bg-canvas: radial-gradient(circle at 85% 5%, rgba(20, 184, 166, 0.09), transparent 38%), #f1f6f5;
      --surface: rgba(255, 255, 255, 0.90);
      --surface-solid: #ffffff;
      --surface-subtle: #f4fbf9;
      --border-color: rgba(13, 148, 136, 0.16);
      --text-main: #062825;
      --text-muted: #52716d;
      --accent: #059669;
      --accent-hover: #047857;
      --accent-gradient: linear-gradient(135deg, #059669 0%, #0d9488 100%);
      --accent-soft: rgba(5, 150, 105, 0.12);
      --shadow-card: 0 10px 26px -8px rgba(6, 40, 37, 0.07);
      --radius-card: 18px;
    }
    html[data-theme="sunset"] {
      --bg-canvas: radial-gradient(circle at 15% 10%, rgba(249, 115, 22, 0.08), transparent 36%), #faf7f4;
      --surface: rgba(255, 253, 251, 0.92);
      --surface-solid: #fffdfb;
      --surface-subtle: #fdf6f0;
      --border-color: #eadfd6;
      --text-main: #1c1917;
      --text-muted: #78716c;
      --accent: #e11d48;
      --accent-hover: #be123c;
      --accent-gradient: linear-gradient(135deg, #e11d48 0%, #ea580c 100%);
      --accent-soft: rgba(225, 29, 72, 0.10);
      --shadow-card: 0 8px 24px -6px rgba(28, 25, 23, 0.06);
      --radius-card: 16px;
    }
    html[data-theme="obsidian"] {
      --bg-canvas: radial-gradient(circle at 15% 10%, rgba(56, 189, 248, 0.09), transparent 35%), radial-gradient(circle at 85% 85%, rgba(129, 140, 248, 0.08), transparent 35%), #090d16;
      --surface: rgba(17, 24, 39, 0.86);
      --surface-solid: #111827;
      --surface-subtle: #1e293b;
      --border-color: rgba(148, 163, 184, 0.16);
      --text-main: #f1f5f9;
      --text-muted: #94a3b8;
      --accent: #38bdf8;
      --accent-hover: #0ea5e9;
      --accent-gradient: linear-gradient(135deg, #0284c7 0%, #6366f1 100%);
      --accent-soft: rgba(56, 189, 248, 0.15);
      --shadow-card: 0 12px 32px -8px rgba(0, 0, 0, 0.55);
      --radius-card: 16px;
    }
    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      background: var(--bg-canvas);
      background-attachment: fixed;
      color: var(--text-main);
      min-height: 100vh;
      overflow-x: hidden;
    }
    code, pre, .font-monospace { font-family: 'JetBrains Mono', monospace; }
    .app-topbar {
      background: var(--surface);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border-bottom: 1px solid var(--border-color);
      position: sticky;
      top: 0;
      z-index: 1030;
    }
    .brand-badge {
      width: 36px;
      height: 36px;
      border-radius: 11px;
      background: var(--accent-gradient);
      color: #fff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 16px;
      box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);
      flex-shrink: 0;
    }
    .top-nav-pill {
      color: var(--text-main);
      background: transparent;
      border: 1px solid transparent;
      border-radius: 10px;
      font-size: 13.5px;
      font-weight: 600;
      padding: 7px 13px;
      transition: all 0.18s ease;
    }
    .top-nav-pill:hover { background: var(--accent-soft); color: var(--accent); }
    .top-nav-pill.is-active, .top-nav-pill.is-active:hover { background: var(--accent-gradient); color: #fff !important; box-shadow: 0 4px 14px -2px rgba(79, 70, 229, 0.35); }
    .modern-dropdown { background: var(--surface-solid); border: 1px solid var(--border-color) !important; border-radius: 14px; min-width: 245px; }
    .modern-dropdown .dropdown-item { color: var(--text-main); font-size: 13.5px; }
    .modern-dropdown .dropdown-item:hover { background: var(--accent-soft); color: var(--accent); }
    .modern-dropdown .dropdown-item.active, .modern-dropdown .dropdown-item.active:hover { background: var(--accent-gradient); color: #fff; }
    .customizer-btn { background: var(--surface-subtle); color: var(--text-main); border: 1px solid var(--border-color); border-radius: 10px; font-weight: 600; font-size: 12.5px; padding: 6px 12px; }
    .customizer-btn:hover { border-color: var(--accent); color: var(--accent); }
    .layout-opt-btn { background: var(--surface-subtle); color: var(--text-main); border: 1px solid var(--border-color); border-radius: 10px; padding: 8px 6px; font-size: 11.5px; font-weight: 600; }
    .layout-opt-btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    .theme-opt-btn { display: flex; align-items: center; gap: 10px; width: 100%; background: transparent; color: var(--text-main); border: 1px solid transparent; border-radius: 10px; padding: 6px 8px; }
    .theme-opt-btn.active { background: var(--accent-soft); border-color: var(--accent); }
    .theme-swatch { width: 24px; height: 24px; border-radius: 8px; flex-shrink: 0; }
    .theme-check { opacity: 0; color: var(--accent); font-size: 12px; }
    .theme-opt-btn.active .theme-check { opacity: 1; }
    .status-pill { display: inline-flex; align-items: center; gap: 7px; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .status-online { background: rgba(16, 185, 129, 0.14); color: #059669; }
    html[data-theme="obsidian"] .status-online { color: #34d399; }
    .status-offline { background: rgba(239, 68, 68, 0.14); color: #dc2626; }
    html[data-theme="obsidian"] .status-offline { color: #f87171; }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
    .app-shell { display: flex; min-height: calc(100vh - 61px); }
    .app-sidebar { width: 264px; flex-shrink: 0; background: var(--surface); backdrop-filter: blur(16px); padding: 16px 12px; display: none; }
    .side-nav-group { margin-bottom: 16px; }
    .side-nav-heading { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: var(--text-muted); padding: 0 12px 6px; }
    .side-nav-link { padding: 9px 12px; border-radius: 10px; color: var(--text-main); text-decoration: none; font-size: 13.5px; font-weight: 500; margin-bottom: 2px; }
    .side-nav-link:hover { background: var(--accent-soft); color: var(--accent); }
    .side-nav-link.is-active, .side-nav-link.is-active:hover { background: var(--accent-gradient); color: #fff !important; font-weight: 600; }
    html[data-nav="top"] .top-nav-container { display: flex !important; }
    html[data-nav="top"] .app-sidebar, html[data-nav="top"] .floating-dock-wrap { display: none !important; }
    html[data-nav="right"] .top-nav-container, html[data-nav="right"] .floating-dock-wrap { display: none !important; }
    @media (min-width: 992px) {
      html[data-nav="right"] .app-sidebar { display: block; order: 2; border-left: 1px solid var(--border-color); }
      html[data-nav="right"] .app-main-wrap { order: 1; }
      html[data-nav="left"] .app-sidebar { display: block; order: 0; border-right: 1px solid var(--border-color); }
      html[data-nav="left"] .app-main-wrap { order: 1; }
    }
    html[data-nav="left"] .top-nav-container, html[data-nav="left"] .floating-dock-wrap { display: none !important; }
    html[data-nav="dock"] .top-nav-container, html[data-nav="dock"] .app-sidebar { display: none !important; }
    html[data-nav="dock"] .floating-dock-wrap { display: flex !important; }
    html[data-nav="dock"] .app-main-wrap { padding-bottom: 88px; }
    .floating-dock-wrap { position: fixed; bottom: 16px; left: 0; right: 0; justify-content: center; z-index: 1035; pointer-events: none; padding: 0 12px; }
    .floating-dock { pointer-events: auto; background: var(--surface); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px); border: 1px solid var(--border-color); box-shadow: 0 16px 40px -8px rgba(15, 23, 42, 0.22); border-radius: 20px; padding: 6px 10px; display: flex; align-items: center; gap: 4px; max-width: 100%; overflow: visible; }
    .dock-item { display: inline-flex; flex-direction: column; align-items: center; justify-content: center; text-decoration: none; color: var(--text-muted); padding: 6px 12px; border-radius: 13px; font-size: 15px; white-space: nowrap; border: none; background: transparent; flex-shrink: 0; transition: all 0.18s ease; }
    .dock-label { font-size: 10.5px; font-weight: 600; margin-top: 2px; }
    .dock-item:hover { background: var(--accent-soft); color: var(--accent); transform: translateY(-2px); }
    .dock-item.is-active, .dock-item.is-active:hover { background: var(--accent-gradient); color: #fff !important; }
    @media (max-width: 576px) {
      .floating-dock { padding: 5px 6px; gap: 2px; border-radius: 16px; }
      .dock-item { padding: 6px 9px; font-size: 14px; }
      .dock-label { font-size: 10px; }
    }
    .card { background: var(--surface); backdrop-filter: blur(12px); border: 1px solid var(--border-color); border-radius: var(--radius-card); box-shadow: var(--shadow-card); color: var(--text-main); }
    .card-header { background: transparent; border-bottom: 1px solid var(--border-color); padding: 14px 20px; font-weight: 700; }
    .card-footer { background: var(--surface-subtle); border-top: 1px solid var(--border-color); border-bottom-left-radius: var(--radius-card); border-bottom-right-radius: var(--radius-card); }
    .table { color: var(--text-main); --bs-table-bg: transparent; --bs-table-color: var(--text-main); --bs-table-border-color: var(--border-color); }
    .table thead th { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-muted); font-weight: 700; border-bottom-width: 1px; }
    html[data-theme="obsidian"] .bg-white, html[data-theme="obsidian"] .bg-light { background-color: var(--surface-solid) !important; color: var(--text-main) !important; }
    html[data-theme="obsidian"] .text-dark { color: var(--text-main) !important; }
    html[data-theme="obsidian"] .text-muted { color: var(--text-muted) !important; }
    html[data-theme="obsidian"] .form-control, html[data-theme="obsidian"] .form-select { background-color: #0f172a; border-color: var(--border-color); color: #f1f5f9; }
    .badge-success { background-color: #10b981 !important; color: #fff !important; }
    .badge-danger { background-color: #ef4444 !important; color: #fff !important; }
    .badge-warning { background-color: #f59e0b !important; color: #111827 !important; }
    .badge-info { background-color: #06b6d4 !important; color: #fff !important; }
    .badge-primary { background-color: var(--accent) !important; color: #fff !important; }
    .badge-secondary { background-color: #64748b !important; color: #fff !important; }
    .ml-auto { margin-left: auto !important; }
    .mr-auto { margin-right: auto !important; }
    .ml-1 { margin-left: .25rem !important; }
    .ml-2 { margin-left: .5rem !important; }
    .mr-1 { margin-right: .25rem !important; }
    .mr-2 { margin-right: .5rem !important; }
    .font-weight-bold { font-weight: 700 !important; }
    .text-right { text-align: right !important; }
    .form-group { margin-bottom: 1rem; }
    .small-box { border-radius: var(--radius-card); padding: 18px; position: relative; overflow: hidden; margin-bottom: 1rem; color: #fff; background: var(--accent-gradient); box-shadow: var(--shadow-card); }
    .small-box .inner h3 { font-weight: 800; font-size: 1.75rem; margin-bottom: 4px; }
    .small-box .icon { position: absolute; right: 16px; top: 14px; font-size: 42px; opacity: 0.22; }
    .small-box-footer { color: rgba(255,255,255,0.9); text-decoration: none; font-size: 12px; font-weight: 600; display: inline-block; margin-top: 6px; }
    .offcanvas.modern-drawer { background: var(--surface-solid); color: var(--text-main); border-color: var(--border-color); }
  </style>
  ${extraHead}
</head>
<body>
  <header class="app-topbar px-3 px-lg-4 py-2">
    <div class="d-flex align-items-center justify-content-between gap-2">
      <div class="d-flex align-items-center gap-2">
        <button class="btn btn-sm customizer-btn d-lg-none" type="button" data-bs-toggle="offcanvas" data-bs-target="#mobileNavDrawer" aria-controls="mobileNavDrawer">
          <i class="fas fa-bars"></i>
        </button>
        <a href="${escapeHtml(basePath)}/admin/dashboard" class="text-decoration-none d-flex align-items-center gap-2">
          <span class="brand-badge"><i class="fab fa-whatsapp"></i></span>
          <div>
            <div class="fw-bold lh-1" style="font-size:14.5px;color:var(--text-main);">${escapeHtml(applicationName)}</div>
            <div style="font-size:10.5px;color:var(--text-muted);">Dashboard Aplikasi</div>
          </div>
        </a>
      </div>

      <nav class="top-nav-container d-none d-lg-flex align-items-center gap-1">
        ${topNavHtml}
      </nav>

      <div class="d-flex align-items-center gap-2">
        <div class="d-none d-md-flex align-items-center gap-2">
          ${dbStatusHtml}
          ${waStatusHtml}
        </div>
        ${themeCustomizerHtml}
        ${
          user
            ? `<div class="d-none d-xl-flex align-items-center gap-1 px-2 py-1 rounded-3" style="background:var(--surface-subtle);border:1px solid var(--border-color);font-size:12px;">
                 <i class="fas fa-user-shield text-primary"></i>
                 <span class="fw-semibold">${escapeHtml(user.username)}</span>
               </div>`
            : ''
        }
        <a href="${escapeHtml(basePath)}/admin/logout" class="btn btn-sm btn-outline-danger rounded-3 fw-semibold" title="Keluar">
          <i class="fas fa-sign-out-alt"></i>
          <span class="d-none d-md-inline ms-1">Logout</span>
        </a>
      </div>
    </div>
  </header>

  <div class="app-shell">
    <aside class="app-sidebar">
      <div class="d-md-none mb-3 px-2 d-flex flex-column gap-2">${dbStatusHtml}${waStatusHtml}</div>
      ${sidebarNavHtml}
    </aside>

    <div class="app-main-wrap flex-grow-1 d-flex flex-column" style="min-width:0;">
      <main class="container-fluid px-3 px-lg-4 py-4 flex-grow-1">
        <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
          <div>
            <h4 class="fw-bold mb-0" style="letter-spacing:-0.3px;">${escapeHtml(pageTitle)}</h4>
          </div>
          <div class="d-md-none d-flex flex-wrap gap-1">${dbStatusHtml}${waStatusHtml}</div>
        </div>

        ${
          flashMsg
            ? `<div class="alert alert-${alertTone} alert-dismissible fade show shadow-sm rounded-3" role="alert">
                 <i class="fas ${
                   alertTone === 'danger' ? 'fa-exclamation-circle' : alertTone === 'warning' ? 'fa-exclamation-triangle' : 'fa-check-circle'
                 } me-2"></i>
                 ${escapeHtml(flashMsg)}
                 <button type="button" class="btn-close" data-bs-dismiss="alert" aria-label="Close"></button>
               </div>`
            : ''
        }

        ${bodyHtml}
      </main>

      <footer class="px-4 py-3 text-center text-md-end small" style="color:var(--text-muted);border-top:1px solid var(--border-color);">
        Developed by apriandi &bull; Copyright &copy; 2026
      </footer>
    </div>
  </div>

  <div class="floating-dock-wrap d-none">
    <nav class="floating-dock" aria-label="Floating Dock Navigation">
      ${dockNavHtml}
      <div class="vr mx-1 opacity-25"></div>
      <div class="dropup">
        <button class="dock-item" type="button" data-bs-toggle="dropdown" aria-expanded="false" title="Semua Menu">
          <i class="fas fa-th-large"></i>
          <span class="dock-label">Semua Menu</span>
        </button>
        <div class="dropdown-menu dropdown-menu-end modern-dropdown shadow-lg p-3 border-0 mb-2" style="width:min(92vw, 680px);max-height:70vh;overflow-y:auto;">
          <div class="row g-3">${dockMoreMenuHtml}</div>
        </div>
      </div>
    </nav>
  </div>

  <div class="offcanvas offcanvas-start modern-drawer" tabindex="-1" id="mobileNavDrawer" aria-labelledby="mobileNavDrawerLabel">
    <div class="offcanvas-header border-bottom" style="border-color:var(--border-color) !important;">
      <h6 class="offcanvas-title fw-bold d-flex align-items-center gap-2" id="mobileNavDrawerLabel">
        <span class="brand-badge" style="width:28px;height:28px;font-size:13px;"><i class="fab fa-whatsapp"></i></span>
        <span>Menu Navigasi</span>
      </h6>
      <button type="button" class="btn-close" data-bs-dismiss="offcanvas" aria-label="Close"></button>
    </div>
    <div class="offcanvas-body">
      <div class="mb-3 d-flex flex-column gap-2">${dbStatusHtml}${waStatusHtml}</div>
      ${sidebarNavHtml}
    </div>
  </div>

  <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js"></script>
  <script>
    (function () {
      var root = document.documentElement;
      var csrfMeta = document.querySelector('meta[name="csrf-token"]');
      var csrfVal = csrfMeta ? csrfMeta.getAttribute('content') : '';

      function applyPreferences(theme, nav) {
        if (theme) {
          root.setAttribute('data-theme', theme);
          try { localStorage.setItem('wa_admin_theme', theme); } catch (e) { console.warn('Gagal menyimpan tema ke localStorage:', e); }
        }
        if (nav) {
          root.setAttribute('data-nav', nav);
          try { localStorage.setItem('wa_admin_nav', nav); } catch (e) { console.warn('Gagal menyimpan navigasi ke localStorage:', e); }
        }
        var currentTheme = root.getAttribute('data-theme') || 'aurora';
        var currentNav = root.getAttribute('data-nav') || 'top';

        document.querySelectorAll('[data-set-theme]').forEach(function (btn) {
          btn.classList.toggle('active', btn.getAttribute('data-set-theme') === currentTheme);
        });
        document.querySelectorAll('[data-set-nav]').forEach(function (btn) {
          btn.classList.toggle('active', btn.getAttribute('data-set-nav') === currentNav);
        });
      }

      document.querySelectorAll('[data-set-theme]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          applyPreferences(btn.getAttribute('data-set-theme'), null);
        });
      });

      document.querySelectorAll('[data-set-nav]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          applyPreferences(null, btn.getAttribute('data-set-nav'));
        });
      });

      applyPreferences(root.getAttribute('data-theme') || 'aurora', root.getAttribute('data-nav') || 'top');

      if (csrfVal) {
        document.querySelectorAll('form').forEach(function (form) {
          var method = (form.getAttribute('method') || 'GET').toUpperCase();
          if (method === 'POST' && !form.querySelector('input[name="_csrf"]')) {
            var hidden = document.createElement('input');
            hidden.type = 'hidden';
            hidden.name = '_csrf';
            hidden.value = csrfVal;
            form.appendChild(hidden);
          }
        });

        var origFetch = window.fetch;
        if (typeof origFetch === 'function') {
          window.fetch = function (input, init) {
            init = init || {};
            var method = (init.method || 'GET').toUpperCase();
            if (method !== 'GET' && method !== 'HEAD') {
              init.headers = new Headers(init.headers || {});
              if (!init.headers.has('x-csrf-token') && !init.headers.has('csrf-token')) {
                init.headers.set('x-csrf-token', csrfVal);
              }
            }
            return origFetch.call(this, input, init);
          };
        }
      }

      document.querySelectorAll('[data-dismiss="modal"]').forEach(function (el) {
        el.setAttribute('data-bs-dismiss', 'modal');
      });
      document.querySelectorAll('[data-toggle="modal"]').forEach(function (el) {
        el.setAttribute('data-bs-toggle', 'modal');
        var target = el.getAttribute('data-target');
        if (target && !el.getAttribute('data-bs-target')) {
          el.setAttribute('data-bs-target', target);
        }
      });
    })();
  </script>
  ${extraScript}
</body>
</html>`;
}

renderAdminLayout.renderAdminLayout = renderAdminLayout;
renderAdminLayout.escapeHtml = escapeHtml;
renderAdminLayout.injectCsrfIntoForms = injectCsrfIntoForms;

module.exports = renderAdminLayout;