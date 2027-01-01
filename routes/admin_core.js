'use strict';

const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { renderAdminFaq } = require('../inc/admin_faq');

let runFullSystemDiagnostics = null;
let runNpmSecurityAudit = null;
let auditPackageUpgradeWithAi = null;
let generateAdaptedScriptWithAi = null;
let applyDirectSnippetReplacements = null;
let applyAdaptedScriptWithBackup = null;

try {
  const sysDiag = require('../modules/system_diagnostics');
  runFullSystemDiagnostics = sysDiag.runFullSystemDiagnostics || null;
  runNpmSecurityAudit = sysDiag.runNpmSecurityAudit || null;
  auditPackageUpgradeWithAi = sysDiag.auditPackageUpgradeWithAi || null;
  generateAdaptedScriptWithAi = sysDiag.generateAdaptedScriptWithAi || null;
  applyDirectSnippetReplacements = sysDiag.applyDirectSnippetReplacements || null;
  applyAdaptedScriptWithBackup = sysDiag.applyAdaptedScriptWithBackup || null;
} catch (err) {
  console.warn('[AdminCore] Optional module system_diagnostics could not be loaded:', err.message);
}

module.exports = function registerAdminCoreRoutes(app, ctx) {
  const {
    db,
    BASE_PATH = '/wa-api',
    SERVER_START_TIME = Date.now(),
    csrfProtection,
    adminSession,
    onlyAdmin,
    loginLimiter,
    escapeHtml: extEscapeHtml,
    logAdminAction,
    renderPage,
    normalizeIndoPhone,
    getDbState,
    connectDatabaseManual,
    disconnectDatabaseManual,
    setDbAutoReconnect,
    getWaState,
    startWAManual,
    stopWAManual,
    restartWA,
    logoutWA,
    getWorkerState,
    startWorkerManual,
    stopWorkerManual,
    isDbReady,
    getSystemAlertSettings,
    saveSystemAlertSettings,
    sendSystemAlertTest,
    getDependencyReport,
    checkDependenciesBeforeStart,
    updateBaileysPackage,
    getChatbot,
	hotReloadAllJs
  } = ctx;

  const escapeHtml =
    extEscapeHtml ||
    function (str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

  async function getApplicationName() {
    const fallback = 'PajakBot Multi-Materi';
    try {
      if (typeof db?.execute === 'function' || typeof db?.query === 'function') {
        const [rows] = await db.query(
          'SELECT setting_value FROM chatbot_settings WHERE setting_key = ? LIMIT 1',
          ['app_name']
        );
        const value = String(rows?.[0]?.setting_value || '').trim();
        if (value) {
          process.env.APP_NAME = value;
          return value;
        }
      }
    } catch (err) {
      console.warn('[AdminCore] Gagal memuat nama aplikasi dari database:', err.message);
    }
    return String(process.env.APP_NAME || fallback).trim() || fallback;
  }

  function formatUptime(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return `${d}h ${h}j ${m}m`;
  }

  function setFlash(req, msg, type = 'success') {
    if (req.session) req.session.flash = { msg, type };
  }

  function consumeFlash(req) {
    const f = req.session?.flash || null;
    if (req.session) delete req.session.flash;
    if (!f && req.query?.msg) {
      return { msg: String(req.query.msg), type: String(req.query.type || 'info') };
    }
    return f;
  }

  function redirectWithFlash(req, res, targetUrl, msg, type = 'success') {
    setFlash(req, msg, type);
    if (req.session && typeof req.session.save === 'function') {
      return req.session.save(() => res.redirect(targetUrl));
    }
    return res.redirect(targetUrl);
  }

  function safeDbInfo() {
    return typeof getDbState === 'function'
      ? getDbState()
      : { dbReady: false, status: 'OFFLINE', host: '', port: 0, database: '', user: '', pool: {} };
  }

  // ==========================================================================
  // 1. REDIRECT & LOGIN / LOGOUT ADMIN (MENDUKUNG MODE DB OFFLINE)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin`, (_, res) => res.redirect(`${BASE_PATH}/admin/dashboard`));

  app.get(`${BASE_PATH}/admin/database-setup`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    const dbName = String(process.env.DB_NAME || '').trim();
    const requiredTableCount = require('../inc/db_init').requiredTables.length;
    const bodyHtml = `
      <div class="row">
        <div class="col-lg-8">
          <div class="card">
            <div class="card-header"><h5 class="mb-0"><i class="fas fa-database me-2"></i>Penyiapan Database &amp; Tabel</h5></div>
            <div class="card-body">
              <p>Gunakan menu ini untuk membuat database <code>${escapeHtml(dbName || '(DB_NAME belum diatur)')}</code> dan menyiapkan tabel serta kolom aplikasi yang belum tersedia berdasarkan konfigurasi server.</p>
              <p class="text-muted">Data yang sudah ada tidak dihapus dan password admin yang sudah tersimpan tidak diubah. Akun database pada konfigurasi harus memiliki izin membuat database dan tabel.</p>
              <p class="text-muted">Aksi ini hanya berjalan saat database belum terhubung, agar tidak menjalankan pemulihan skema pada database aktif.</p>
              <p>Skema aplikasi mencakup ${requiredTableCount} tabel wajib.</p>
              <form method="POST" action="${BASE_PATH}/admin/database-setup" onsubmit="return confirm('Buat database dan tabel aplikasi yang diperlukan sekarang? Data yang ada tidak akan dihapus.');">
                <input type="hidden" name="_csrf" value="${escapeHtml(req.csrfToken())}">
                <button class="btn btn-primary" type="submit">
                  <i class="fas fa-tools me-1"></i>Buat / Perbaiki Database dan Tabel
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>`;
    return renderPage(req, res, {
      pageTitle: 'Buat Database & Tabel',
      activeMenu: 'database-setup',
      bodyHtml
    });
  });

  app.post(`${BASE_PATH}/admin/database-setup`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    let adminConnection;
    let schemaConnection;
    try {
      if (typeof isDbReady === 'function' ? isDbReady() : safeDbInfo().dbReady) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/database-setup`,
          'Database sudah terhubung. Pemulihan skema tidak dijalankan pada database aktif.',
          'info'
        );
      }

      const mysql = require('mysql2/promise');
      const { quoteMysqlIdentifier, parseDatabasePort } = require('../install');
      const ensureDatabaseReady = require('../inc/db_init');
      const dbName = String(process.env.DB_NAME || '').trim();
      const dbConfig = {
        host: String(process.env.DB_HOST || '').trim(),
        port: parseDatabasePort(process.env.DB_PORT),
        user: String(process.env.DB_USER || '').trim(),
        password: process.env.DB_PASS || '',
        charset: 'utf8mb4'
      };
      if (!dbConfig.host || !dbConfig.user || !dbName) {
        throw new Error('DB_HOST, DB_USER, dan DB_NAME wajib diatur di konfigurasi server.');
      }

      adminConnection = await mysql.createConnection(dbConfig);
      adminConnection.on('error', (error) => {
        console.warn('[AdminCore] Admin database connection error:', error.message);
      });
      try {
        await adminConnection.query(
          `CREATE DATABASE IF NOT EXISTS ${quoteMysqlIdentifier(dbName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        );
      } finally {
        await adminConnection.end().catch((error) => {
          console.warn('[AdminCore] Gagal menutup koneksi admin database:', error.message);
        });
      }
      adminConnection = null;

      schemaConnection = await mysql.createConnection({ ...dbConfig, database: dbName });
      schemaConnection.on('error', (error) => {
        console.warn('[AdminCore] Schema database connection error:', error.message);
      });
      try {
        await ensureDatabaseReady(schemaConnection, (message) => console.info(`[DB SETUP] ${message}`), {
          adminUsername: process.env.ADMIN_USERNAME || 'admin',
          adminPassword: process.env.ADMIN_PASSWORD || '',
          syncAdminCredentials: false
        });
        await ensureDatabaseReady.verifyDatabaseSchema(schemaConnection);
      } finally {
        await schemaConnection.end().catch((error) => {
          console.warn('[AdminCore] Gagal menutup koneksi skema database:', error.message);
        });
      }
      schemaConnection = null;

      const state = typeof connectDatabaseManual === 'function'
        ? await connectDatabaseManual()
        : safeDbInfo();
      if (!state.dbReady) {
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/database-setup`,
          `Skema database berhasil disiapkan, tetapi aplikasi belum tersambung: ${state.lastError || 'koneksi belum tersedia'}`,
          'warning'
        );
      }
      if (typeof logAdminAction === 'function') {
        await logAdminAction(req, 'DB_SCHEMA_SETUP', `Database ${dbName} dan skema aplikasi disiapkan dari Web Admin`);
      }
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/database-setup`,
        `Database ${dbName} dan seluruh tabel aplikasi berhasil disiapkan.`
      );
    } catch (error) {
      console.error('[AdminCore] Gagal menyiapkan database dari Web Admin:', error);
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/database-setup`,
        `Penyiapan database/tabel gagal: ${error.message}. Jika proses sempat membuat sebagian skema, Anda dapat menjalankan menu ini kembali.`,
        'danger'
      );
    } finally {
      if (adminConnection) {
        await adminConnection.end().catch((error) => {
          console.warn('[AdminCore] Gagal menutup koneksi admin database:', error.message);
        });
      }
      if (schemaConnection) {
        await schemaConnection.end().catch((error) => {
          console.warn('[AdminCore] Gagal menutup koneksi skema database:', error.message);
        });
      }
    }
  });

  app.get(`${BASE_PATH}/admin/login`, csrfProtection, async (req, res) => {
    try {
      if (req.session && req.session.user) {
        return res.redirect(`${BASE_PATH}/admin/dashboard`);
      }
      const flash = consumeFlash(req);
      const csrfToken = req.csrfToken();
      const dbSt = safeDbInfo();
      const applicationName = await getApplicationName();

      return res.send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Login Admin — ${escapeHtml(applicationName)}</title>
  <link href="https://cdn.jsdelivr.net/npm/admin-lte@3.2/dist/css/adminlte.min.css" rel="stylesheet">
  <link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" rel="stylesheet">
</head>
<body class="hold-transition login-page">
  <div class="login-box">
    <div class="login-logo">
      <b>${escapeHtml(applicationName)}</b>
    </div>
    <div class="card card-outline card-primary shadow">
      <div class="card-body login-card-body">
        <p class="login-box-msg">Masuk untuk mengelola WA Gateway &amp; Smart RAG</p>
        ${
          !dbSt.dbReady
            ? `<div class="alert alert-warning py-2 small">
                 <i class="fas fa-database mr-1"></i> <b>Mode DB Offline:</b> MySQL sedang tidak aktif. Gunakan akun default <code>ADMIN_USERNAME</code> / <code>ADMIN_PASSWORD</code> dari <code>.env</code> untuk masuk dan menghubungkan MySQL.
               </div>`
            : ''
        }
        ${
          flash && flash.msg
            ? `<div class="alert alert-${escapeHtml(flash.type || 'danger')} py-2 small">${escapeHtml(flash.msg)}</div>`
            : ''
        }
        <form method="POST" action="${BASE_PATH}/admin/login">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          <div class="input-group mb-3">
            <input type="text" name="username" class="form-control" placeholder="Username" required autofocus>
            <div class="input-group-append">
              <div class="input-group-text"><span class="fas fa-user"></span></div>
            </div>
          </div>
          <div class="input-group mb-3">
            <input type="password" name="password" class="form-control" placeholder="Password" required>
            <div class="input-group-append">
              <div class="input-group-text"><span class="fas fa-lock"></span></div>
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-block font-weight-bold">
            <i class="fas fa-sign-in-alt mr-1"></i> Masuk
          </button>
        </form>
      </div>
    </div>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('[AdminCore] Gagal memuat halaman login:', err);
      return res.status(500).send('Gagal memuat halaman login. Silakan muat ulang halaman.');
    }
  });

  app.get(`${BASE_PATH}/admin/database-manager`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' ? !isDbReady() : !safeDbInfo().dbReady) {
        return res.status(503).send('MariaDB belum tersedia.');
      }
      const csrfToken = req.csrfToken();
      const [tables] = await db.query(
        `SELECT TABLE_NAME AS tableName
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE()
         ORDER BY TABLE_NAME`
      );
      const tableLinks = tables.map((row) => {
        const tableName = String(row.tableName || '');
        return `<a class="db-table" href="?table=${encodeURIComponent(tableName)}">${escapeHtml(tableName)}</a>`;
      }).join('');
      const requestedTable = String(req.query.table || '').trim();
      const knownTables = new Set(tables.map((row) => String(row.tableName || '')));
      let dataCard = '<div class="db-card"><b>Pilih tabel untuk melihat dan mengedit data.</b></div>';
      if (requestedTable && knownTables.has(requestedTable)) {
        const quotedTable = `\`${requestedTable.replace(/`/g, '``')}\``;
        const [columns] = await db.query(`SHOW COLUMNS FROM ${quotedTable}`);
        const [indexes] = await db.query(`SHOW INDEX FROM ${quotedTable}`);
        const pkNames = [...new Set(
          indexes
            .filter((row) => String(row.Key_name || '') === 'PRIMARY')
            .sort((a, b) => Number(a.Seq_in_index || 0) - Number(b.Seq_in_index || 0))
            .map((row) => String(row.Column_name || ''))
            .filter(Boolean)
        )];
        const selectSql = ['SELECT', '*', 'FROM', quotedTable, 'LIMIT', '500'].join(' ');
        const [rows] = await db.query(selectSql);
        const columnNames = columns.map((column) => String(column.Field || '')).filter(Boolean);
        const columnTypes = Object.fromEntries(columns.map((column) => [
          String(column.Field || ''),
          String(column.Type || '').toLowerCase()
        ]));
        const formatManagerValue = (value, type) => {
          if (value === null || value === undefined) return '';
          if (value instanceof Date) {
            const pad = (number) => String(number).padStart(2, '0');
            const datePart = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
            const timePart = `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
            if (type.startsWith('date') && !type.startsWith('datetime') && !type.startsWith('timestamp')) {
              return datePart;
            }
            if (type.startsWith('time')) return timePart;
            return `${datePart} ${timePart}`;
          }
          const text = String(value);
          if (/^(datetime|timestamp)/.test(type) || type.startsWith('datetime') || type.startsWith('timestamp')) {
            const isoMatch = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d{3})?(?:Z|[+-]\d{2}:?\d{2})?$/);
            if (isoMatch) return `${isoMatch[1]} ${isoMatch[2]}`;
          }
          if (type.startsWith('date') && text.length >= 10) return text.slice(0, 10);
          if (type.startsWith('time') && text.length >= 8) return text.slice(0, 8);
          return text;
        };
        const tableRows = rows.map((row) => Object.fromEntries(
          columnNames.map((column) => [column, formatManagerValue(row[column], columnTypes[column] || '')])
        ));
        dataCard = `
          <div class="db-card">
            <div class="d-flex justify-content-between align-items-center mb-2">
              <h3 class="m-0">Data: ${escapeHtml(requestedTable)}</h3>
              <button type="button" class="db-btn secondary" id="reload-table">Refresh</button>
            </div>
            <div id="db-data-output"></div>
          </div>
          <script>
            const dbTable=${JSON.stringify(requestedTable)};
            const pkNames=${JSON.stringify(pkNames)};
            const columnNames=${JSON.stringify(columnNames)};
            const columnTypes=${JSON.stringify(columnTypes)};
            const tableRows=${JSON.stringify(tableRows)};
            const csrf=${JSON.stringify(req.csrfToken())};
            function escapeValue(value){return String(value??'').replace(/[&<>\"']/g,(ch)=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":\"&#39;\"}[ch]));}
            function renderRows(){
              const output=document.getElementById('db-data-output');
              if(!tableRows.length){output.innerHTML='<b>Tabel kosong.</b>';return;}
              let html='<div style=\"overflow:auto\"><table><thead><tr>'+columnNames.map((c)=>'<th>'+escapeValue(c)+'</th>').join('')+'<th>Aksi</th></tr></thead><tbody>';
              tableRows.forEach((row,rowIndex)=>{
                html+='<tr>';
                columnNames.forEach((column)=>{
                  const readonly=pkNames.includes(column)?' readonly':'';
                  const dbType=(columnTypes[column]||'').toLowerCase();
                  let inputType='';
                  let inputValue=row[column]??'';
                  if(dbType.startsWith('datetime')||dbType.startsWith('timestamp')){inputType='datetime-local';inputValue=inputValue.replace(' ','T').slice(0,19);}
                  else if(dbType.startsWith('date')){inputType='date';inputValue=String(inputValue).slice(0,10);}
                  else if(dbType.startsWith('time')){inputType='time';inputValue=String(inputValue).slice(0,8);}
                  const typeAttr=inputType?' type=\"'+inputType+'\"':'';
                  html+='<td><input'+typeAttr+readonly+' data-row=\"'+rowIndex+'\" data-column=\"'+escapeValue(column)+'\" value=\"'+escapeValue(inputValue)+'\" style=\"min-width:120px;padding:5px;border:1px solid #cbd5e1;border-radius:4px\"></td>';
                });
                html+='<td><button type=\"button\" class=\"db-btn db-save\" data-row=\"'+rowIndex+'\">Simpan</button> ';
                html+='<button type=\"button\" class=\"db-btn db-delete\" data-row=\"'+rowIndex+'\" style=\"background:#dc2626\">Hapus</button></td></tr>';
              });
              html+='</tbody></table></div>';
              output.innerHTML=html;
              output.querySelectorAll('.db-save').forEach((button)=>button.addEventListener('click',()=>saveRow(Number(button.dataset.row))));
              output.querySelectorAll('.db-delete').forEach((button)=>button.addEventListener('click',()=>deleteRow(Number(button.dataset.row))));
            }
            async function postManager(action,payload){
              const response=await fetch(location.pathname.replace(/\\?.*$/,'')+'/'+action,{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify(payload)});
              const data=await response.json();
              if(!data.ok) throw new Error(data.error||'Perintah database gagal');
            }
            async function saveRow(rowIndex){
              if(!pkNames.length){alert('Tabel tidak memiliki PRIMARY KEY. Edit data dinonaktifkan.');return;}
              const row=tableRows[rowIndex];
              const values={};
              document.querySelectorAll('input[data-row=\"'+rowIndex+'\"]').forEach((input)=>values[input.dataset.column]=input.value);
              try{await postManager('row-update',{table:dbTable,pkNames,pkValues:pkNames.map((column)=>row[column]),values});location.reload();}
              catch(error){alert(error.message);}
            }
            async function deleteRow(rowIndex){
              if(!pkNames.length){alert('Tabel tidak memiliki PRIMARY KEY. Hapus data dinonaktifkan.');return;}
              if(!confirm('Hapus satu baris data dari tabel '+dbTable+'?'))return;
              const row=tableRows[rowIndex];
              try{await postManager('row-delete',{table:dbTable,pkNames,pkValues:pkNames.map((column)=>row[column])});location.reload();}
              catch(error){alert(error.message);}
            }
            document.getElementById('reload-table').addEventListener('click',()=>location.reload());
            renderRows();
          </script>`;
      }
      const applicationName = await getApplicationName();
      return res.send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MariaDB Manager — ${escapeHtml(applicationName)}</title>
  <style>
    *{box-sizing:border-box} body{margin:0;font-family:"Segoe UI",Arial,sans-serif;background:#f4f7fb;color:#1f2937}
    .db-shell{display:grid;grid-template-columns:220px 1fr;height:100vh}.db-side{background:#17212b;color:#dbe7ef;padding:16px;overflow:auto}
    .db-side h2{font-size:16px;margin:0 0 12px}.db-table{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #294150;background:transparent;color:#dbe7ef;padding:8px 6px;cursor:pointer}
    .db-main{padding:18px;overflow:auto}.db-card{background:#fff;border:1px solid #dce3ea;border-radius:8px;margin-bottom:14px;padding:12px}
    textarea{width:100%;height:140px;border:1px solid #b9c6d2;border-radius:6px;padding:10px;font:13px Consolas,monospace}
    .db-actions{display:flex;gap:8px;margin-top:8px}.db-btn{border:0;border-radius:5px;padding:8px 12px;background:#2563eb;color:#fff;font-weight:700;cursor:pointer}
    .db-btn.secondary{background:#64748b}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #dde4ea;padding6px;text-align:left;white-space:nowrap}th{background:#edf2f7}
    #db-output{overflow:auto}.db-error{color:#b91c1c;font-weight:700}
  </style>
</head>
<body>
  <div class="db-shell">
    <aside class="db-side"><h2>Database &amp; Tabel</h2>${tableLinks}</aside>
    <main class="db-main">
      ${dataCard}
      <div class="db-card">
        <h3 style="margin-top:0">SQL Console</h3>
        <textarea id="sql" spellcheck="false">SELECT * FROM users LIMIT 20;</textarea>
        <div class="db-actions">
          <button id="run" class="db-btn">Jalankan SQL</button>
          <button id="clear" class="db-btn secondary">Bersihkan</button>
        </div>
      </div>
      <div class="db-card"><div id="db-output">Siap.</div></div>
    </main>
  </div>
  <script>
    const csrf=${JSON.stringify(csrfToken)};
    async function runSql(sql) {
      const response=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify({sql})});
      const data=await response.json();
      if(!data.ok) throw new Error(data.error||'SQL gagal dijalankan');
      return data;
    }
    document.querySelectorAll('.db-table').forEach((button)=>button.addEventListener('click',()=>{
      document.getElementById('sql').value='SHOW TABLES;';
    }));
    document.getElementById('run').addEventListener('click',async()=>{
      const output=document.getElementById('db-output');
      try { output.innerHTML='<b>Menjalankan...</b>'; const data=await runSql(document.getElementById('sql').value); output.innerHTML=data.html; }
      catch(error){ output.innerHTML='<div class="db-error">'+String(error.message).replace(/[<>&]/g,'')+'</div>'; }
    });
    document.getElementById('clear').addEventListener('click',()=>{document.getElementById('sql').value='';document.getElementById('db-output').innerHTML='Siap.'});
  </script>
</body>
</html>`);
    } catch (err) {
      console.error('[AdminCore] Gagal memuat MariaDB manager:', err);
      return res.status(500).send('Gagal memuat MariaDB manager.');
    }
  });

  async function getManagerTableContext(tableName) {
    if (typeof tableName !== 'string' || !/^[A-Za-z0-9_.]+$/.test(tableName)) {
      throw new Error('Nama tabel tidak valid.');
    }
    const [tables] = await db.query(
      'SELECT TABLE_NAME AS tableName FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [tableName]
    );
    if (!tables.length) throw new Error('Tabel tidak ditemukan.');
    const quotedTable = `\`${tableName.replace(/`/g, '``')}\``;
    const [columns] = await db.query(`SHOW COLUMNS FROM ${quotedTable}`);
    const [indexes] = await db.query(`SHOW INDEX FROM ${quotedTable}`);
    const pkNames = [...new Set(
      indexes
        .filter((row) => String(row.Key_name || '') === 'PRIMARY')
        .sort((a, b) => Number(a.Seq_in_index || 0) - Number(b.Seq_in_index || 0))
        .map((row) => String(row.Column_name || ''))
        .filter(Boolean)
    )];
    if (!pkNames.length) throw new Error('Tabel tidak memiliki PRIMARY KEY.');
    const columnNames = new Set(columns.map((column) => String(column.Field || '')));
    const columnTypes = new Map(columns.map((column) => [
      String(column.Field || ''),
      String(column.Type || '').toLowerCase()
    ]));
    return { tableName, quotedTable, pkNames, columnNames, columnTypes };
  }

  app.post(`${BASE_PATH}/admin/database-manager/row-update`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' ? !isDbReady() : !safeDbInfo().dbReady) {
        return res.status(503).json({ ok: false, error: 'MariaDB belum tersedia.' });
      }
      const context = await getManagerTableContext(String(req.body.table || '').trim());
      const pkNames = Array.isArray(req.body.pkNames) ? req.body.pkNames : [];
      const pkValues = Array.isArray(req.body.pkValues) ? req.body.pkValues : [];
      const values = req.body.values && typeof req.body.values === 'object' ? req.body.values : {};
      if (!pkNames.length || pkNames.length !== pkValues.length) {
        throw new Error('Primary key baris tidak lengkap.');
      }
      if (pkNames.some((name) => !context.pkNames.includes(String(name)))) {
        throw new Error('Primary key tidak sesuai dengan tabel.');
      }
      const setEntries = Object.entries(values).filter(([name]) => context.columnNames.has(String(name)));
      if (!setEntries.length) throw new Error('Tidak ada kolom yang dapat diperbarui.');
      const normalizedEntries = setEntries.map(([name, value]) => {
        const type = context.columnTypes.get(String(name)) || '';
        if (value === '' && (/^(date|datetime|timestamp|time)/.test(type))) {
          return [name, null];
        }
        if (/^(datetime|timestamp)/.test(type)) {
          const text = String(value);
          const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d{3})?(?:Z|[+-]\d{2}:?\d{2})?$/);
          if (match) return [name, `${match[1]} ${match[2]}${match[3] || ':00'}`];
          if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return [name, text];
        }
        if (/^date/.test(type) && /^\d{4}-\d{2}-\d{2}/.test(String(value))) {
          return [name, String(value).slice(0, 10)];
        }
        if (/^time/.test(type) && /^\d{2}:\d{2}/.test(String(value))) {
          return [name, String(value).slice(0, 8)];
        }
        return [name, value];
      });
      const setSql = normalizedEntries.map(([name]) => `\`${String(name).replace(/`/g, '``')}\` = ?`).join(', ');
      const whereSql = pkNames.map((name) => `\`${String(name).replace(/`/g, '``')}\` = ?`).join(' AND ');
      const normalizedPkValues = pkNames.map((name, index) => {
        const type = context.columnTypes.get(String(name)) || '';
        const value = pkValues[index];
        if (/^(datetime|timestamp)/.test(type) && value instanceof Date) {
          const pad = (number) => String(number).padStart(2, '0');
          return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
        }
        if (/^(datetime|timestamp)/.test(type)) {
          const text = String(value);
          const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
          if (match) return `${match[1]} ${match[2]}`;
        }
        return value;
      });
      const params = [
        ...normalizedEntries.map(([, value]) => value),
        ...normalizedPkValues
      ];
      const updateSql = ['UPDATE', context.quotedTable, 'SET', setSql, 'WHERE', whereSql, 'LIMIT', '1'].join(' ');
      await db.query(updateSql, params);
      return res.json({ ok: true });
    } catch (err) {
      console.error('[AdminCore] Update MariaDB manager:', err);
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/database-manager/row-delete`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' ? !isDbReady() : !safeDbInfo().dbReady) {
        return res.status(503).json({ ok: false, error: 'MariaDB belum tersedia.' });
      }
      const context = await getManagerTableContext(String(req.body.table || '').trim());
      const pkNames = Array.isArray(req.body.pkNames) ? req.body.pkNames : [];
      const pkValues = Array.isArray(req.body.pkValues) ? req.body.pkValues : [];
      if (!pkNames.length || pkNames.length !== pkValues.length) {
        throw new Error('Primary key baris tidak lengkap.');
      }
      if (pkNames.some((name) => !context.pkNames.includes(String(name)))) {
        throw new Error('Primary key tidak sesuai dengan tabel.');
      }
      const whereSql = pkNames.map((name) => `\`${String(name).replace(/`/g, '``')}\` = ?`).join(' AND ');
      const deleteSql = ['DELETE', 'FROM', context.quotedTable, 'WHERE', whereSql, 'LIMIT', '1'].join(' ');
      const normalizedPkValues = pkNames.map((name, index) => {
        const type = context.columnTypes.get(String(name)) || '';
        const value = pkValues[index];
        if (/^(datetime|timestamp)/.test(type) && value instanceof Date) {
          const pad = (number) => String(number).padStart(2, '0');
          return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
        }
        if (/^(datetime|timestamp)/.test(type)) {
          const text = String(value);
          const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
          if (match) return `${match[1]} ${match[2]}`;
        }
        return value;
      });
      await db.query(deleteSql, normalizedPkValues);
      return res.json({ ok: true });
    } catch (err) {
      console.error('[AdminCore] Delete MariaDB manager:', err);
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/database-manager`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' ? !isDbReady() : !safeDbInfo().dbReady) {
        return res.status(503).json({ ok: false, error: 'MariaDB belum tersedia.' });
      }
      const sql = String(req.body.sql || '').trim();
      if (!sql) return res.status(400).json({ ok: false, error: 'SQL tidak boleh kosong.' });
      if (sql.length > 20000) return res.status(400).json({ ok: false, error: 'SQL maksimal 20.000 karakter.' });
      const [rows, fields] = await db.query(sql);
      if (!Array.isArray(rows)) {
        return res.json({ ok: true, html: `<b>Perintah berhasil.</b><br>Statement: ${escapeHtml(sql)}` });
      }
      if (rows.length === 0) return res.json({ ok: true, html: '<b>Tidak ada data.</b>' });
      const columns = fields?.map((field) => String(field.name || '')).filter(Boolean)
        || Object.keys(rows[0] || {});
      const header = columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('');
      const body = rows.slice(0, 500).map((row) => `<tr>${columns.map((column) =>
        `<td>${escapeHtml(row[column] ?? '')}</td>`
      ).join('')}</tr>`).join('');
      return res.json({
        ok: true,
        html: `<div>Maksimal 500 baris ditampilkan. Jumlah hasil: ${rows.length}</div><table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`
      });
    } catch (err) {
      console.error('[AdminCore] SQL manager error:', err);
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  const loginMiddlewares = loginLimiter ? [loginLimiter, csrfProtection] : [csrfProtection];
  app.post(`${BASE_PATH}/admin/login`, csrfProtection, ...loginMiddlewares, async (req, res) => {
    try {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '');

      if (!username || !password) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Username dan password wajib diisi.', 'warning');
      }

      const dbSt = safeDbInfo();

      if (!dbSt.dbReady) {
        const envUser = String(process.env.ADMIN_USERNAME || '').trim();
        const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
        if (!envUser || !envPass) {
          return redirectWithFlash(
            req,
            res,
            `${BASE_PATH}/admin/login`,
            'Login offline dinonaktifkan karena ADMIN_USERNAME dan ADMIN_PASSWORD belum dikonfigurasi.',
            'danger'
          );
        }
        if (username === envUser && password === envPass) {
          req.session.user = {
            id: 0,
            username: envUser,
            role: 'admin',
            offlineMode: true
          };
          setFlash(
            req,
            'Login berhasil dalam Mode DB Offline. Silakan klik "Start / Konek MySQL" pada panel monitoring database.',
            'warning'
          );
          return req.session.save(() => res.redirect(`${BASE_PATH}/admin/dashboard`));
        }
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/login`,
          'MySQL sedang offline. Gunakan kredensial ADMIN_USERNAME / ADMIN_PASSWORD dari file .env.',
          'danger'
        );
      }

      const envUser = String(process.env.ADMIN_USERNAME || '').trim();
      const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
      if (envUser && envPass && username === envUser && password === envPass) {
        req.session.user = {
          id: 0,
          username: envUser,
          role: 'admin',
          offlineMode: false
        };
        setFlash(req, 'Login admin berhasil.', 'success');
        return req.session.save(() => res.redirect(`${BASE_PATH}/admin/dashboard`));
      }

      const [rows] = await db.query('SELECT * FROM users WHERE username = ? LIMIT 1', [username]);
      const user = rows[0];
      if (!user) {
        const [adminRows] = await db.query(
          'SELECT id, username, password_hash AS password FROM admin_users WHERE username = ? LIMIT 1',
          [username]
        );
        if (!adminRows[0]) {
          return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Username atau password salah.', 'danger');
        }
        const adminValid = bcrypt.compareSync(password, adminRows[0].password);
        if (!adminValid) {
          return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Username atau password salah.', 'danger');
        }
        req.session.user = {
          id: adminRows[0].id,
          username: adminRows[0].username,
          role: 'admin',
          offlineMode: false
        };
        setFlash(req, 'Login admin berhasil.', 'success');
        return req.session.save(() => res.redirect(`${BASE_PATH}/admin/dashboard`));
      }
      if (Number(user.is_active) === 0) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Akun Anda dinonaktifkan oleh administrator.', 'danger');
      }

      const valid = bcrypt.compareSync(password, user.password);
      if (!valid) {
        const [adminRows] = await db.query(
          'SELECT id, username, password_hash AS password FROM admin_users WHERE username = ? LIMIT 1',
          [username]
        );
        if (adminRows[0]) {
          const adminValid = bcrypt.compareSync(password, adminRows[0].password);
          if (adminValid) {
            req.session.user = {
              id: adminRows[0].id,
              username: adminRows[0].username,
              role: 'admin',
              offlineMode: false
            };
            setFlash(req, 'Login admin berhasil.', 'success');
            return req.session.save(() => res.redirect(`${BASE_PATH}/admin/dashboard`));
          }
        }
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Username atau password salah.', 'danger');
      }

      req.session.user = {
        id: user.id,
        username: user.username,
        role: user.role || 'admin'
      };

      if (typeof logAdminAction === 'function') {
        await logAdminAction(req, 'LOGIN', `User ${user.username} (${user.role}) login ke admin panel`);
      }

      return req.session.save(() => res.redirect(`${BASE_PATH}/admin/dashboard`));
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/login`, 'Gagal login: ' + err.message, 'danger');
    }
  });

  app.all(`${BASE_PATH}/admin/logout`, (req, res) => {
    req.session?.destroy(() => {
      res.clearCookie('wa-admin');
      res.redirect(`${BASE_PATH}/admin/login`);
    });
  });

  // ==========================================================================
  // 2. ENDPOINT MONITORING REAL-TIME & KONTROL MANUAL MYSQL DATABASE
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/api/system-status`, adminSession, (req, res) => {
    const dbSt = safeDbInfo();
    const wa = typeof getWaState === 'function' ? getWaState() : {};
    const wk = typeof getWorkerState === 'function' ? getWorkerState() : {};
    return res.json({
      ok: true,
      uptime: formatUptime(Date.now() - SERVER_START_TIME),
      db: dbSt,
      wa,
      worker: wk
    });
  });

  app.post(`${BASE_PATH}/admin/db/connect`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      const st = typeof connectDatabaseManual === 'function' ? await connectDatabaseManual() : safeDbInfo();
      if (st.dbReady) {
        if (typeof logAdminAction === 'function') {
          await logAdminAction(req, 'DB_CONNECT', 'Koneksi database MySQL dijalankan manual oleh admin');
        }
        return redirectWithFlash(
          req,
          res,
          `${BASE_PATH}/admin/dashboard`,
          `Database MySQL berhasil terhubung (${st.serverVersion || 'MySQL'} • latency ${st.latencyMs ?? 0} ms).`
        );
      }
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        `Gagal menghubungkan MySQL: ${st.lastError || 'Service MySQL masih offline'}`,
        'danger'
      );
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/dashboard`, 'Error konek MySQL: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/db/disconnect`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    if (typeof disconnectDatabaseManual === 'function') disconnectDatabaseManual();
    return redirectWithFlash(
      req,
      res,
      `${BASE_PATH}/admin/dashboard`,
      'Koneksi MySQL dijeda secara manual (Mode DB Offline).',
      'warning'
    );
  });

  app.post(`${BASE_PATH}/admin/db/auto-reconnect`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    const nextVal = req.body.enabled === '1';
    if (typeof setDbAutoReconnect === 'function') setDbAutoReconnect(nextVal);
    return redirectWithFlash(
      req,
      res,
      `${BASE_PATH}/admin/dashboard`,
      `Auto-Reconnect Monitor MySQL diubah ke: ${nextVal ? 'AKTIF (cek tiap 10 detik)' : 'MANUAL'}.`
    );
  });

  app.get(`${BASE_PATH}/admin/faq`, adminSession, csrfProtection, (req, res) =>
    renderPage(req, res, {
      pageTitle: 'Panduan & FAQ Penggunaan Aplikasi',
      activeMenu: 'faq',
      bodyHtml: renderAdminFaq(BASE_PATH)
    })
  );

  app.get(`${BASE_PATH}/admin/system-alerts`, adminSession, csrfProtection, async (req, res) => {
    try {
      const config = typeof getSystemAlertSettings === 'function' ? getSystemAlertSettings() : {};
      const flash = consumeFlash(req);
      const applicationName = await getApplicationName();
      const content = `
      <div class="row">
        <div class="col-xl-8">
          <div class="card">
            <div class="card-header"><h5 class="mb-0 fw-bold"><i class="fas fa-cog text-primary me-2"></i>Pengaturan Identitas &amp; Notifikasi</h5></div>
            <div class="card-body">
              <form method="POST" action="${BASE_PATH}/admin/system-alerts/app-name">
                <div class="form-group mb-3">
                  <label for="appName">Nama Aplikasi</label>
                  <input id="appName" name="appName" type="text" class="form-control" value="${escapeHtml(applicationName)}" maxlength="80" required>
                  <small class="form-text text-muted">Nama ini ditampilkan pada halaman login dan dashboard Web Admin.</small>
                </div>
                <button type="submit" class="btn btn-outline-primary mb-3"><i class="fas fa-save mr-1"></i> Simpan Nama Aplikasi</button>
              </form>
              <hr>
              <div class="alert alert-info small">
                <b>Aturan notifikasi:</b> Jika database gagal pulih setelah 20 percobaan otomatis, aplikasi mengirim email admin dan juga WhatsApp bila WA masih terhubung. Jika hanya WA yang terputus, notifikasi dikirim melalui email. Retry otomatis dihentikan setelah 20 kegagalan.
              </div>
              <form method="POST" action="${BASE_PATH}/admin/system-alerts">
                <div class="form-group mb-3">
                  <label for="adminWa">Nomor WhatsApp admin</label>
                  <input id="adminWa" name="adminWa" type="tel" class="form-control" value="${escapeHtml(config.adminWa || '')}" placeholder="62812xxxxxxxx" autocomplete="tel">
                  <small class="form-text text-muted">Gunakan kode negara, misalnya 62812xxxxxxx.</small>
                </div>
                <hr>
                <h6 class="fw-bold">Email SMTP</h6>
                <div class="form-group mb-3">
                  <label for="adminEmail">Email tujuan notifikasi</label>
                  <input id="adminEmail" name="adminEmail" type="email" class="form-control" value="${escapeHtml(config.adminEmail || '')}" autocomplete="email">
                </div>
                <div class="form-row">
                  <div class="form-group col-md-8 mb-3">
                    <label for="smtpHost">Host SMTP</label>
                    <input id="smtpHost" name="smtpHost" class="form-control" value="${escapeHtml(config.smtpHost || '')}" placeholder="smtp.gmail.com" autocomplete="off">
                  </div>
                  <div class="form-group col-md-4 mb-3">
                    <label for="smtpPort">Port</label>
                    <input id="smtpPort" name="smtpPort" type="number" min="1" max="65535" class="form-control" value="${escapeHtml(config.smtpPort || 587)}" required>
                  </div>
                </div>
                <div class="form-group mb-3">
                  <label for="smtpUser">Username SMTP</label>
                  <input id="smtpUser" name="smtpUser" type="text" class="form-control" value="${escapeHtml(config.smtpUser || '')}" autocomplete="username">
                </div>
                <div class="form-group mb-3">
                  <label for="smtpPassword">Password / App Password SMTP</label>
                  <input id="smtpPassword" name="smtpPassword" type="password" class="form-control" value="" placeholder="${config.smtpPasswordConfigured ? 'Tersimpan — kosongkan untuk tetap memakai password saat ini' : 'Masukkan password SMTP'}" autocomplete="new-password">
                  <small class="form-text text-muted">Password disimpan terenkripsi dan tidak ditampilkan kembali.</small>
                </div>
                <div class="form-group mb-3">
                  <label for="smtpFrom">Alamat pengirim (opsional)</label>
                  <input id="smtpFrom" name="smtpFrom" type="email" class="form-control" value="${escapeHtml(config.smtpFrom || '')}" placeholder="${escapeHtml(config.smtpUser || 'noreply@example.com')}">
                </div>
                <div class="custom-control custom-checkbox mb-3">
                  <input type="checkbox" class="custom-control-input" id="smtpSecure" name="smtpSecure" value="1" ${config.smtpSecure ? 'checked' : ''}>
                  <label class="custom-control-label" for="smtpSecure">Gunakan koneksi TLS langsung (umumnya port 465)</label>
                </div>
                <button type="submit" class="btn btn-primary"><i class="fas fa-save mr-1"></i> Simpan Pengaturan</button>
              </form>
              <form method="POST" action="${BASE_PATH}/admin/system-alerts/test-email" class="mt-2">
                <button type="submit" class="btn btn-outline-success"><i class="fas fa-paper-plane mr-1"></i> Kirim Email Uji</button>
              </form>
            </div>
          </div>
        </div>
      </div>`;
    return renderPage(req, res, {
      pageTitle: 'Pengaturan Notifikasi Sistem',
      activeMenu: 'system-alerts',
      flash,
      bodyHtml: content
    });
    } catch (err) {
      console.error('[AdminCore] Gagal memuat pengaturan sistem:', err);
      return res.status(500).send('Gagal memuat pengaturan sistem. Silakan muat ulang halaman.');
    }
  });

  app.post(`${BASE_PATH}/admin/system-alerts`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' && !isDbReady()) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Database offline; pengaturan tidak dapat disimpan. Coba kembali setelah koneksi DB pulih.', 'warning');
      }
      if (typeof saveSystemAlertSettings !== 'function') {
        throw new Error('Penyimpanan pengaturan notifikasi belum tersedia.');
      }

      const rawWa = String(req.body.adminWa || '').trim();
      const adminWa = rawWa && typeof normalizeIndoPhone === 'function' ? normalizeIndoPhone(rawWa) : rawWa;
      if (adminWa && !/^62\d{8,13}$/.test(adminWa)) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Nomor WhatsApp tidak valid. Gunakan format internasional, misalnya 62812xxxxxxx.', 'warning');
      }
      const adminEmail = String(req.body.adminEmail || '').trim();
      const smtpUser = String(req.body.smtpUser || '').trim();
      const smtpFrom = String(req.body.smtpFrom || '').trim();
      const smtpHost = String(req.body.smtpHost || '').trim();
      const smtpPort = Number(req.body.smtpPort || 587);
      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if ((adminEmail && !emailPattern.test(adminEmail)) || (smtpFrom && !emailPattern.test(smtpFrom))) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Format alamat email tidak valid.', 'warning');
      }
      if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Port SMTP harus berupa angka antara 1 dan 65535.', 'warning');
      }
      if (
        smtpHost.length > 255 ||
        smtpUser.length > 254 ||
        adminEmail.length > 254 ||
        smtpFrom.length > 254 ||
        String(req.body.smtpPassword || '').length > 512
      ) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Salah satu nilai pengaturan melebihi panjang maksimum.', 'warning');
      }

      await saveSystemAlertSettings({
        adminWa,
        adminEmail,
        smtpHost,
        smtpPort,
        smtpSecure: req.body.smtpSecure === '1',
        smtpUser,
        smtpPassword: String(req.body.smtpPassword || ''),
        smtpFrom
      });
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Pengaturan notifikasi berhasil disimpan.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, `Gagal menyimpan pengaturan: ${err.message}`, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/system-alerts/app-name`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof isDbReady === 'function' && !isDbReady()) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Database offline; nama aplikasi tidak dapat disimpan.', 'warning');
      }
      const appName = String(req.body.appName || '').trim();
      if (!appName) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Nama aplikasi tidak boleh kosong.', 'warning');
      }
      if (appName.length > 80) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Nama aplikasi maksimal 80 karakter.', 'warning');
      }
      await db.query(
        'INSERT INTO chatbot_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
        ['app_name', appName]
      );
      process.env.APP_NAME = appName;
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Nama aplikasi berhasil disimpan dan akan ditampilkan di login/dashboard.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, `Gagal menyimpan nama aplikasi: ${err.message}`, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/system-alerts/test-email`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof sendSystemAlertTest !== 'function') {
        throw new Error('Pengiriman email belum tersedia.');
      }
      await sendSystemAlertTest();
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, 'Email uji berhasil dikirim. Periksa inbox atau folder spam.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-alerts`, `Email uji gagal: ${err.message}`, 'danger');
    }
  });

  // ==========================================================================
  // 3. DASHBOARD UTAMA + MONITORING DB MYSQL + KONTROL WA (/admin/dashboard)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/dashboard`, adminSession, csrfProtection, async (req, res) => {
    try {
      const flash = consumeFlash(req);
	  const csrfToken = req.csrfToken();
      const dbSt = safeDbInfo();
      const wa = typeof getWaState === 'function' ? getWaState() : {};
      const wk = typeof getWorkerState === 'function' ? getWorkerState() : {};
      const bot = typeof getChatbot === 'function' ? getChatbot() : null;
      const botState = bot && typeof bot.getState === 'function' ? bot.getState() : {};

      let chatStats = { in7d: 0, out7d: 0, users7d: 0 };
      let outboxStats = { sentCnt: 0, failedCnt: 0 };
      let queueStats = { pendingCnt: 0, bulkSentCnt: 0 };
      let contactCount = { cnt: 0 };
      let unansCount = { cnt: 0 };
      let dailyRows = [];
      let topicRows = [];

      if (dbSt.dbReady) {
        [[chatStats]] = await db.query(`
          SELECT
            SUM(direction = 'in' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS in7d,
            SUM(direction = 'out' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS out7d,
            COUNT(DISTINCT CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN phone END) AS users7d
          FROM chatbot_chat_logs
        `);

        [[outboxStats]] = await db.query(`
          SELECT
            SUM(status = 'SENT') AS sentCnt,
            SUM(status = 'FAILED') AS failedCnt
          FROM wa_outbox_logs
        `);

        [[queueStats]] = await db.query(`
          SELECT
            SUM(status = 'pending') AS pendingCnt,
            SUM(status = 'sent') AS bulkSentCnt
          FROM wa_bulk_queue
        `);

        [[contactCount]] = await db.query('SELECT COUNT(*) AS cnt FROM wa_contacts');
        [[unansCount]] = await db.query('SELECT COUNT(*) AS cnt FROM chatbot_unanswered WHERE is_resolved = 0');

        [dailyRows] = await db.query(`
          SELECT
            DATE(created_at) AS d,
            SUM(direction = 'in') AS cntIn,
            SUM(direction = 'out') AS cntOut
          FROM chatbot_chat_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
          GROUP BY DATE(created_at)
          ORDER BY d ASC
        `);

        [topicRows] = await db.query(`
          SELECT COALESCE(NULLIF(topic_code, ''), 'general') AS topic, COUNT(*) AS cnt
          FROM chatbot_chat_logs
          WHERE direction = 'out' AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
          GROUP BY topic
          ORDER BY cnt DESC
          LIMIT 6
        `);
      }

      const chartLabels = JSON.stringify(
        dailyRows.map((r) => new Date(r.d).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' }))
      );
      const chartIn = JSON.stringify(dailyRows.map((r) => Number(r.cntIn || 0)));
      const chartOut = JSON.stringify(dailyRows.map((r) => Number(r.cntOut || 0)));
      const topicLabels = JSON.stringify(topicRows.map((r) => r.topic));
      const topicData = JSON.stringify(topicRows.map((r) => Number(r.cnt || 0)));

      const baseUrl = `${req.protocol}://${req.get('host')}${BASE_PATH}`;
      const userKey = process.env.WA_USER_KEY || 'user_secret_key_2026';

      const content = `
        <div class="row">
          <div class="col-lg-3 col-6">
            <div class="small-box">
              <div class="inner">
                <h3>${wa.waReady ? 'ONLINE' : 'STANDBY'}</h3>
                <p>WA: ${escapeHtml(wa.connectedNumber || 'Belum Terhubung')}</p>
              </div>
              <div class="icon"><i class="fab fa-whatsapp"></i></div>
              <a href="${BASE_PATH}/admin/qr" class="small-box-footer">Status &amp; Scan QR <i class="fas fa-arrow-circle-right"></i></a>
            </div>
          </div>

          <div class="col-lg-3 col-6">
            <div class="small-box">
              <div class="inner">
                <h3>${Number(chatStats?.in7d || 0)}</h3>
                <p>Pesan Masuk (7 Hari) &bull; ${Number(chatStats?.users7d || 0)} User</p>
              </div>
              <div class="icon"><i class="fas fa-comments"></i></div>
              <a href="${BASE_PATH}/admin/live-chat" class="small-box-footer">Buka Live Chat <i class="fas fa-arrow-circle-right"></i></a>
            </div>
          </div>

          <div class="col-lg-3 col-6">
            <div class="small-box">
              <div class="inner">
                <h3>${Number(outboxStats?.sentCnt || 0)}</h3>
                <p>Terkirim &bull; Antrean Pending: ${Number(queueStats?.pendingCnt || 0)}</p>
              </div>
              <div class="icon"><i class="fas fa-paper-plane"></i></div>
              <a href="${BASE_PATH}/admin/progress" class="small-box-footer">Progress Blast <i class="fas fa-arrow-circle-right"></i></a>
            </div>
          </div>

          <div class="col-lg-3 col-6">
            <div class="small-box">
              <div class="inner">
                <h3>${Number(contactCount?.cnt || 0)}</h3>
                <p>Kontak WA &bull; Unanswered: ${Number(unansCount?.cnt || 0)}</p>
              </div>
              <div class="icon"><i class="fas fa-robot"></i></div>
              <a href="${BASE_PATH}/admin/chatbot" class="small-box-footer">Monitor Chatbot <i class="fas fa-arrow-circle-right"></i></a>
            </div>
          </div>
        </div>

        <div class="row mb-3">
          <div class="col-lg-8 mb-3 mb-lg-0">
            <div class="card h-100">
              <div class="card-header"><h6 class="mb-0 fw-bold"><i class="fas fa-chart-area me-1"></i> Trafik Percakapan 7 Hari Terakhir</h6></div>
              <div class="card-body"><canvas id="dashboardTrafficChart" height="110"></canvas></div>
            </div>
          </div>

          <div class="col-lg-4">
            <div class="card h-100">
              <div class="card-header"><h6 class="mb-0 fw-bold"><i class="fas fa-chart-pie me-1"></i> Distribusi Materi (30 Hari)</h6></div>
              <div class="card-body"><canvas id="dashboardTopicChart" height="215"></canvas></div>
            </div>
          </div>
        </div>

        <div class="row">
          <div class="col-lg-5 mb-3 mb-lg-0">
            <div class="card h-100">
              <div class="card-header"><h6 class="mb-0 fw-bold"><i class="fas fa-server me-1"></i> Informasi Runtime &amp; Worker</h6></div>
              <div class="card-body p-0">
                <table class="table table-sm table-striped mb-0">
                  <tr><th class="ps-3">Uptime Server</th><td id="dashRuntimeUptime">${formatUptime(Date.now() - SERVER_START_TIME)}</td></tr>
                  <tr><th class="ps-3">Status Bulk Worker</th><td><span class="badge bg-${wk.status === 'RUNNING' ? 'success' : 'secondary'}">${escapeHtml(wk.status || 'IDLE')}</span></td></tr>
                  <tr><th class="ps-3">Materi Peraturan Aktif</th><td><b>${(botState.activeTopics || []).length}</b> topik aktif</td></tr>
                  <tr><th class="ps-3">Knowledge Base</th><td><b>${Number(botState.knowledgeCount || 0)}</b> entri</td></tr>
                  <tr><th class="ps-3">Total Gagal Outbox</th><td class="text-danger fw-bold">${Number(outboxStats?.failedCnt || 0)}</td></tr>
                </table>
              </div>
            </div>
          </div>

          <div class="col-lg-7">
            <div class="card h-100">
              <div class="card-header"><h6 class="mb-0 fw-bold"><i class="fas fa-code me-1"></i> Tutorial Integrasi REST API</h6></div>
              <div class="card-body">
                <p class="small text-muted mb-2">
                  Gunakan header <code>x-api-key</code> untuk mengirim pesan tunggal atau massal dari aplikasi eksternal:
                </p>
                <pre class="bg-dark text-light p-2 rounded small mb-2">curl -X POST "${escapeHtml(baseUrl)}/api/send" \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${escapeHtml(userKey)}" \\
  -d '{"phone":"081234567890","message":"Notifikasi otomatis sistem"}'</pre>
                <div class="small text-muted">
                  Endpoint Bulk: <code>POST ${escapeHtml(baseUrl)}/api/send-bulk</code> &bull; Status: <code>GET ${escapeHtml(baseUrl)}/api/status</code>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- PANEL MONITORING & KONTROL DATABASE MYSQL + WHATSAPP STARTUP -->
        <div class="row mb-3">
          <div class="col-lg-7 mb-3 mb-lg-0">
            <div class="card h-100" id="mysqlMonitorCard">
              <div class="card-header d-flex justify-content-between align-items-center flex-wrap gap-2">
                <h6 class="mb-0 fw-bold">
                  <i class="fas fa-database me-1 text-primary"></i> Monitoring &amp; Kontrol Database MySQL
                </h6>
                <span id="dbMonitorBadge" class="badge bg-${dbSt.dbReady ? 'success' : 'danger'}">
                  ${escapeHtml(dbSt.status)}
                </span>
              </div>
              <div class="card-body">
                <div class="row g-2 small mb-3">
                  <div class="col-sm-6">
                    <div class="p-2 rounded border">
                      <div class="text-muted">Target Host &amp; Database</div>
                      <div class="fw-bold font-monospace">${escapeHtml(dbSt.host)}:${Number(dbSt.port)} / ${escapeHtml(dbSt.database)}</div>
                    </div>
                  </div>
                  <div class="col-sm-6">
                    <div class="p-2 rounded border">
                      <div class="text-muted">Versi Server &amp; Ping Latency</div>
                      <div class="fw-bold" id="dbMonitorVersion">
                        ${escapeHtml(dbSt.serverVersion || '-')} &bull; ${dbSt.latencyMs !== null ? `${dbSt.latencyMs} ms` : 'Offline'}
                      </div>
                    </div>
                  </div>
                  <div class="col-sm-6">
                    <div class="p-2 rounded border">
                      <div class="text-muted">Pool Koneksi (Active / Free / Queue)</div>
                      <div class="fw-bold font-monospace" id="dbMonitorPool">
                        ${Number(dbSt.pool?.active || 0)} / ${Number(dbSt.pool?.free || 0)} / ${Number(dbSt.pool?.queued || 0)}
                      </div>
                    </div>
                  </div>
                  <div class="col-sm-6">
                    <div class="p-2 rounded border">
                      <div class="text-muted">Skema Tabel &amp; Cek Terakhir</div>
                      <div class="fw-bold" id="dbMonitorMeta">
                        ${dbSt.dbInitialized ? 'Tabel Siap' : 'Belum Diinisialisasi'} &bull; ${escapeHtml(dbSt.lastCheckedAt ? new Date(dbSt.lastCheckedAt).toLocaleTimeString('id-ID') : '-')}
                      </div>
                    </div>
                  </div>
                </div>

                <div id="dbMonitorErrorBox" class="${dbSt.lastError ? '' : 'd-none'} alert alert-danger py-2 px-3 small mb-3">
                  <i class="fas fa-exclamation-triangle me-1"></i>
                  <span id="dbMonitorErrorText">${escapeHtml(dbSt.lastError || '')}</span>
                </div>

                <div class="d-flex flex-wrap align-items-center gap-2">
                  <form method="POST" action="${BASE_PATH}/admin/db/connect" class="d-inline">
				  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-success btn-sm fw-bold">
                      <i class="fas fa-plug me-1"></i> ${dbSt.dbReady ? 'Test & Reconnect MySQL' : 'Start / Konek MySQL'}
                    </button>
                  </form>

                  <form method="POST" action="${BASE_PATH}/admin/db/disconnect" class="d-inline">
				  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-outline-danger btn-sm fw-bold" ${!dbSt.dbReady ? 'disabled' : ''}>
                      <i class="fas fa-power-off me-1"></i> Putus / Pause DB
                    </button>
                  </form>

                  <form method="POST" action="${BASE_PATH}/admin/db/auto-reconnect" class="d-inline">
				  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <input type="hidden" name="enabled" value="${dbSt.autoReconnect ? '0' : '1'}">
                    <button type="submit" class="btn btn-outline-${dbSt.autoReconnect ? 'primary' : 'secondary'} btn-sm">
                      <i class="fas fa-sync-alt me-1"></i> Auto-Reconnect: <b>${dbSt.autoReconnect ? 'ON' : 'OFF'}</b>
                    </button>
                  </form>
                </div>
              </div>
            </div>
          </div>

          <div class="col-lg-5">
            <div class="card h-100">
              <div class="card-header d-flex justify-content-between align-items-center">
                <h6 class="mb-0 fw-bold">
                  <i class="fab fa-whatsapp me-1 text-success"></i> Kontrol Koneksi WhatsApp
                </h6>
                <span class="badge bg-${wa.waReady ? 'success' : 'warning text-dark'}">${escapeHtml(wa.statusLabel || 'STANDBY')}</span>
              </div>
              <div class="card-body d-flex flex-column justify-content-between">
                <div class="small mb-3">
                  <div class="mb-1">
                    <b>Mode Startup WA:</b>
                    <span class="badge bg-${wa.waAutoStart ? 'info' : 'secondary'}">${wa.waAutoStart ? 'Auto-Start' : 'Manual Start (WA_AUTO_START=false)'}</span>
                  </div>
                  <div class="mb-1">
                    <b>Sesi Folder Auth:</b>
                    ${
                      wa.hasSavedAuth
                        ? '<span class="text-success fw-bold"><i class="fas fa-check-circle"></i> Tersedia (Siap konek tanpa scan QR)</span>'
                        : '<span class="text-muted">Belum ada creds.json (Perlu scan QR)</span>'
                    }
                  </div>
                  <div>
                    <b>Nomor Aktif:</b> <span class="font-monospace">${escapeHtml(wa.connectedNumber || 'Belum terhubung')}</span>
                  </div>
                </div>

                <div class="d-flex flex-wrap gap-2">
                  ${
                    !wa.waReady
                      ? `<form method="POST" action="${BASE_PATH}/admin/wa/start" class="d-inline">
					  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                           <button type="submit" class="btn btn-success btn-sm fw-bold">
                             <i class="fas fa-play me-1"></i> Start / Konek WhatsApp
                           </button>
                         </form>`
                      : `<form method="POST" action="${BASE_PATH}/admin/wa/stop" class="d-inline">
					  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                           <button type="submit" class="btn btn-warning btn-sm fw-bold">
                             <i class="fas fa-stop me-1"></i> Putus Koneksi WA
                           </button>
                         </form>`
                  }
                  <a href="${BASE_PATH}/admin/qr" class="btn btn-outline-primary btn-sm fw-bold">
                    <i class="fas fa-qrcode me-1"></i> Halaman QR &amp; Sesi
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
		
        <script src="https://cdn.jsdelivr.net/npm/chart.js"><\/script>
        <script>
          if (window.Chart) {
            new Chart(document.getElementById('dashboardTrafficChart'), {
              type: 'line',
              data: {
                labels: ${chartLabels},
                datasets: [
                  { label: 'Pesan Masuk', data: ${chartIn}, borderColor: '#4f46e5', backgroundColor: 'rgba(79,70,229,0.1)', tension: 0.3, fill: true },
                  { label: 'Balasan Keluar', data: ${chartOut}, borderColor: '#10b981', backgroundColor: 'rgba(16,185,129,0.1)', tension: 0.3, fill: true }
                ]
              },
              options: { responsive: true, plugins: { legend: { position: 'bottom' } } }
            });

            new Chart(document.getElementById('dashboardTopicChart'), {
              type: 'doughnut',
              data: {
                labels: ${topicLabels},
                datasets: [{ data: ${topicData}, backgroundColor: ['#4f46e5', '#10b981', '#f59e0b', '#06b6d4', '#8b5cf6', '#f97316'] }]
              },
              options: { responsive: true, plugins: { legend: { position: 'bottom' } } }
            });
          }

          setInterval(async function () {
            try {
              const r = await fetch('${BASE_PATH}/admin/api/system-status');
              const d = await r.json();
              if (!d.ok || !d.db) return;
              const db = d.db;
              const badge = document.getElementById('dbMonitorBadge');
              if (badge) {
                badge.className = 'badge bg-' + (db.dbReady ? 'success' : 'danger');
                badge.textContent = db.status;
              }
              const verEl = document.getElementById('dbMonitorVersion');
              if (verEl) {
                verEl.textContent = (db.serverVersion || '-') + ' • ' + (db.latencyMs !== null ? db.latencyMs + ' ms' : 'Offline');
              }
              const poolEl = document.getElementById('dbMonitorPool');
              if (poolEl && db.pool) {
                poolEl.textContent = db.pool.active + ' / ' + db.pool.free + ' / ' + db.pool.queued;
              }
              const metaEl = document.getElementById('dbMonitorMeta');
              if (metaEl) {
                const tStr = db.lastCheckedAt ? new Date(db.lastCheckedAt).toLocaleTimeString('id-ID') : '-';
                metaEl.textContent = (db.dbInitialized ? 'Tabel Siap' : 'Belum Diinisialisasi') + ' • ' + tStr;
              }
              const errBox = document.getElementById('dbMonitorErrorBox');
              const errTxt = document.getElementById('dbMonitorErrorText');
              if (errBox && errTxt) {
                if (db.lastError) {
                  errBox.classList.remove('d-none');
                  errTxt.textContent = db.lastError;
                } else {
                  errBox.classList.add('d-none');
                }
              }
              const upEl = document.getElementById('dashRuntimeUptime');
              if (upEl && d.uptime) upEl.textContent = d.uptime;
            } catch (err) {
              console.warn('[Admin Dashboard] Polling interval error:', err.message);
            }
          }, 4000);
        <\/script>
      `;

      return renderPage(req, res, {
        pageTitle: 'Dashboard & Ringkasan Layanan',
        activeMenu: 'dashboard',
        flash,
        bodyHtml: content
      });
    } catch (err) {
      return res.status(500).send('Internal Server Error: ' + escapeHtml(err.message));
    }
  });

  // ==========================================================================
  // 4. STATUS KONEKSI, MANUAL START/STOP & SCAN QR WHATSAPP (/admin/qr)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/status`, adminSession, (_, res) => res.redirect(`${BASE_PATH}/admin/qr`));

  app.get(`${BASE_PATH}/admin/api/wa-status`, adminSession, (req, res) => {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0'
    });
    const wa = typeof getWaState === 'function' ? getWaState() : {};
    return res.json({
      ok: true,
      waReady: Boolean(wa.waReady),
      waConnecting: Boolean(wa.waConnecting),
      waLoggedOut: Boolean(wa.waLoggedOut),
      waManuallyStopped: Boolean(wa.waManuallyStopped),
      hasSavedAuth: Boolean(wa.hasSavedAuth),
      qrCode: wa.qrCode || null,
      connectedNumber: wa.connectedNumber || null,
      connectedName: wa.connectedName || null,
      statusLabel: wa.statusLabel || (wa.waReady ? 'CONNECTED' : 'DISCONNECTED'),
      uptime: formatUptime(Date.now() - SERVER_START_TIME)
    });
  });

  app.get(`${BASE_PATH}/admin/qr`, adminSession, csrfProtection, (req, res) => {
    const flash = consumeFlash(req);
    const csrfToken = req.csrfToken();
    const wa = typeof getWaState === 'function' ? getWaState() : {};

    const initialQrBox = wa.waReady
      ? `<div class="alert alert-success mb-0">
          <h4><i class="fas fa-check-circle"></i> Terhubung!</h4>
          Nomor: <b>${escapeHtml(wa.connectedNumber || '-')}</b><br>
          Nama: <b>${escapeHtml(wa.connectedName || '-')}</b>
        </div>`
      : wa.qrCode
      ? `<div id="qrCanvasWrap" class="d-inline-block border p-2 rounded bg-white mb-2"></div>
         <p class="small text-muted mb-0">Buka WhatsApp di HP &rarr; Perangkat Tertaut &rarr; Tautkan Perangkat</p>`
      : wa.waManuallyStopped
      ? `<div class="alert alert-secondary mb-0">
          <h5 class="fw-bold"><i class="fas fa-pause-circle"></i> WhatsApp dalam Mode Standby Manual</h5>
          <p class="small mb-2">
            ${
              wa.hasSavedAuth
                ? 'Folder sesi <code>auth/</code> yang valid sudah tersedia. Klik <b>Start / Konek WhatsApp</b> untuk langsung terhubung tanpa scan QR ulang.'
                : 'Belum ada sesi <code>auth/</code>. Klik <b>Start / Konek WhatsApp</b> untuk memunculkan QR Code.'
            }
          </p>
        </div>`
      : `<p class="text-muted py-4 mb-0">Menunggu QR Code / Autentikasi dari Baileys...</p>`;

    const content = `
      <div class="row">
        <div class="col-md-5 mb-3 mb-md-0">
          <div class="card text-center h-100">
            <div class="card-header"><h6 class="mb-0 fw-bold">Status &amp; Scan QR Code WhatsApp</h6></div>
            <div class="card-body d-flex flex-column justify-content-center align-items-center" id="qrBoxContainer">
              ${initialQrBox}
            </div>
          </div>
        </div>

        <div class="col-md-7">
          <div class="card h-100">
            <div class="card-header"><h6 class="mb-0 fw-bold">Kontrol Perangkat &amp; Sesi Auth</h6></div>
            <div class="card-body">
              <table class="table table-bordered table-sm mb-3">
                <tr><th style="width:190px;">Status Koneksi</th><td id="qrStatusLabel" class="fw-bold">${escapeHtml(wa.statusLabel || 'DISCONNECTED')}</td></tr>
                <tr><th>Opsi Startup Server</th><td><span class="badge bg-${wa.waAutoStart ? 'info' : 'secondary'}">${wa.waAutoStart ? 'Auto-Start Aktif' : 'Manual Start (WA_AUTO_START=false)'}</span></td></tr>
                <tr><th>Status Folder Auth</th><td>${wa.hasSavedAuth ? '<span class="badge bg-success">Valid (creds.json tersedia)</span>' : '<span class="badge bg-warning text-dark">Kosong / Belum Login</span>'}</td></tr>
                <tr><th>Nomor Terhubung</th><td id="qrNumberLabel">${escapeHtml(wa.connectedNumber || '-')}</td></tr>
                <tr><th>Uptime Server</th><td id="qrUptimeLabel">${formatUptime(Date.now() - SERVER_START_TIME)}</td></tr>
              </table>

              <div class="d-flex flex-wrap gap-2">
                <form method="POST" action="${BASE_PATH}/admin/wa/start" class="d-inline">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button type="submit" class="btn btn-success btn-sm fw-bold">
                    <i class="fas fa-play me-1"></i> Start / Konek WhatsApp
                  </button>
                </form>

                <form method="POST" action="${BASE_PATH}/admin/wa/stop" class="d-inline">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button type="submit" class="btn btn-warning btn-sm fw-bold">
                    <i class="fas fa-stop me-1"></i> Putus Koneksi WA (Simpan Auth)
                  </button>
                </form>

                <form method="POST" action="${BASE_PATH}/admin/wa/restart" class="d-inline">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button type="submit" class="btn btn-primary btn-sm fw-bold">
                    <i class="fas fa-redo me-1"></i> Restart Socket WA
                  </button>
                </form>

                <form method="POST" action="${BASE_PATH}/admin/wa/logout" class="d-inline" onsubmit="return confirm('Logout perangkat WhatsApp dan hapus folder auth/? Anda harus scan QR ulang.');">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button type="submit" class="btn btn-danger btn-sm fw-bold">
                    <i class="fas fa-sign-out-alt me-1"></i> Logout &amp; Hapus Auth
                  </button>
                </form>
              </div>
            </div>
          </div>
        </div>
      </div>

      <script src="https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js"><\/script>
      <script>
        (function () {
          const BASE = ${JSON.stringify(BASE_PATH)};
          const initialWaReady = ${wa.waReady ? 'true' : 'false'};
          const initialQr = ${JSON.stringify(wa.qrCode || '')};
          let isPolling = false;
          let reloadScheduled = false;
          let sessionStorageRemoveWarningLogged = false;
          let lastStateKey = initialWaReady ? 'connected' : '';
          let pollTimer = null;

          function esc(str) {
            return String(str ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#039;');
          }

          function setText(id, val) {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
          }

          function renderQrIntoBox(box, qrStr) {
            if (!box || !qrStr) return;
            const qrKey = 'qr:' + qrStr;
            if (lastStateKey === qrKey) return;

            if (String(qrStr).startsWith('data:image/')) {
              box.innerHTML =
                '<img src="' + esc(qrStr) + '" alt="QR WhatsApp" class="img-fluid border p-2 rounded bg-white mb-2" style="max-width:240px;">' +
                '<p class="small text-muted mb-0">Buka WhatsApp di HP &rarr; Perangkat Tertaut &rarr; Tautkan Perangkat</p>';
              lastStateKey = qrKey;
              return;
            }

            if (window.QRCode) {
              box.innerHTML =
                '<div id="qrCanvasWrap" class="d-inline-block border p-2 rounded bg-white mb-2"></div>' +
                '<p class="small text-muted mb-0">Buka WhatsApp di HP &rarr; Perangkat Tertaut &rarr; Tautkan Perangkat</p>';
              const wrap = document.getElementById('qrCanvasWrap');
              if (wrap) {
                new window.QRCode(wrap, { text: qrStr, width: 240, height: 240 });
                lastStateKey = qrKey;
              }
            } else {
              // Jangan kunci lastStateKey agar dicoba render ulang saat qrcodejs selesai dimuat
              box.innerHTML =
                '<p class="text-muted py-4 mb-0">QR tersedia, menunggu library qrcodejs selesai dimuat...</p>';
            }
          }

          if (initialQr && !initialWaReady) {
            renderQrIntoBox(document.getElementById('qrBoxContainer'), initialQr);
          }

          async function pollWaStatus() {
            if (isPolling || reloadScheduled) return;
            isPolling = true;
            try {
              const res = await fetch(BASE + '/admin/api/wa-status?_t=' + Date.now(), {
                cache: 'no-store',
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
              });
              if (!res.ok) {
                console.warn('[AdminCore] WA status HTTP', res.status);
                return;
              }
              const d = await res.json();
              if (!d || !d.ok) return;

              const isConnected = Boolean(d.waReady || d.statusLabel === 'CONNECTED');
              setText('qrStatusLabel', d.statusLabel || (isConnected ? 'CONNECTED' : 'DISCONNECTED'));
              setText('qrNumberLabel', d.connectedNumber || '-');
              if (d.uptime) setText('qrUptimeLabel', d.uptime);

              const box = document.getElementById('qrBoxContainer');
              if (!box) return;

              if (isConnected) {
                const connKey = 'connected:' + (d.connectedNumber || '') + ':' + (d.connectedName || '');
                if (lastStateKey !== connKey) {
                  lastStateKey = connKey;
                  box.innerHTML =
                    '<div class="alert alert-success mb-0">' +
                      '<h4><i class="fas fa-check-circle"></i> Terhubung!</h4>' +
                      'Nomor: <b>' + esc(d.connectedNumber || '-') + '</b><br>' +
                      'Nama: <b>' + esc(d.connectedName || '-') + '</b>' +
                    '</div>';
                }

                // Sinkronkan badge sidebar/header 1x otomatis saat baru konek
                if (!initialWaReady) {
                  let canReload = true;
                  try {
                    const now = Date.now();
                    const lastReload = Number(sessionStorage.getItem('wa_qr_auto_reload_at') || 0);
                    if (now - lastReload <= 5000) canReload = false;
                    else sessionStorage.setItem('wa_qr_auto_reload_at', String(now));
                  } catch (storageErr) {
                    console.warn('[AdminCore] sessionStorage unavailable; QR auto-reload throttling is disabled:', storageErr);
                  }

                  if (canReload) {
                    reloadScheduled = true;
                    if (pollTimer) clearInterval(pollTimer);
                    setTimeout(function () {
                      window.location.reload();
                    }, 600);
                  }
                }
                return;
              }

              try {
                sessionStorage.removeItem('wa_qr_auto_reload_at');
              } catch (storageErr) {
                if (!sessionStorageRemoveWarningLogged) {
                  sessionStorageRemoveWarningLogged = true;
                  console.warn('[AdminCore] Could not clear QR auto-reload state from sessionStorage:', storageErr);
                }
              }

              if (d.qrCode) {
                renderQrIntoBox(box, d.qrCode);
              } else if (d.waManuallyStopped) {
                if (lastStateKey !== 'stopped') {
                  lastStateKey = 'stopped';
                  box.innerHTML =
                    '<div class="alert alert-secondary mb-0">' +
                      '<h5 class="fw-bold"><i class="fas fa-pause-circle"></i> WhatsApp Standby Manual</h5>' +
                      '<p class="small mb-0">Klik <b>Start / Konek WhatsApp</b> untuk menghubungkan perangkat.</p>' +
                    '</div>';
                }
              } else {
                const waitMsg = d.waLoggedOut
                  ? 'WhatsApp Logged Out. Klik Logout & Hapus Auth lalu scan ulang QR.'
                  : d.statusLabel === 'CONNECTING'
                  ? 'Menghubungkan ke WhatsApp / autentikasi Baileys...'
                  : 'Menunggu QR Code / Autentikasi dari Baileys...';
                const waitKey = 'wait:' + waitMsg;
                if (lastStateKey !== waitKey) {
                  lastStateKey = waitKey;
                  box.innerHTML = '<p class="text-muted py-4 mb-0">' + esc(waitMsg) + '</p>';
                }
              }
            } catch (err) {
              console.warn('[AdminCore] Failed to poll WA status:', err);
            } finally {
              isPolling = false;
            }
          }

          pollWaStatus();
          pollTimer = setInterval(pollWaStatus, 2000);
        })();
      <\/script>
    `;

    return renderPage(req, res, {
      pageTitle: 'Status Koneksi & Scan QR WhatsApp',
      activeMenu: 'qr',
      flash,
      bodyHtml: content
    });
  });

  app.post(`${BASE_PATH}/admin/wa/start`, adminSession, csrfProtection, async (req, res) => {
    try {
      const wa = typeof getWaState === 'function' ? getWaState() : {};
      if (wa.waReady) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'WhatsApp sudah dalam kondisi terhubung.', 'info');
      }
      if (wa.waConnecting) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Koneksi WhatsApp sedang berlangsung, mohon tunggu...', 'info');
      }
      if (typeof startWAManual === 'function') startWAManual();
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'WA_START', 'Menghubungkan socket WhatsApp secara manual');
      const startMsg = wa.hasSavedAuth
        ? 'Menghubungkan ke WhatsApp menggunakan sesi auth yang ada...'
        : 'Memulai koneksi WhatsApp untuk membuat QR Code baru...';
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, startMsg);
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Gagal start WA: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/wa/stop`, adminSession, csrfProtection, async (req, res) => {
    try {
      if (typeof stopWAManual === 'function') stopWAManual();
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'WA_STOP', 'Memutus koneksi WhatsApp secara manual (auth dipertahankan)');
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Koneksi WhatsApp diputus. Folder auth tetap tersimpan untuk koneksi ulang kapan saja.', 'warning');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Gagal memutus WA: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/wa/restart`, adminSession, csrfProtection, async (req, res) => {
    try {
      if (typeof restartWA === 'function') restartWA();
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'WA_RESTART', 'Restart socket WhatsApp');
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Socket WhatsApp sedang dimulai ulang...');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Gagal restart WA: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/wa/logout`, adminSession, csrfProtection, async (req, res) => {
    try {
      if (typeof logoutWA === 'function') await logoutWA();
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'WA_LOGOUT', 'Logout sesi perangkat WhatsApp');
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Sesi WhatsApp dihapus. Silakan scan QR Code baru.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/qr`, 'Gagal logout WA: ' + err.message, 'danger');
    }
  });

  // ==========================================================================
  // 5. ADMINISTRASI USER & RBAC (/admin/users)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/users`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    const dbSt = safeDbInfo();
    if (!dbSt.dbReady) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/dashboard`, 'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu untuk mengelola user.', 'warning');
    }
    try {
      const flash = consumeFlash(req);
	  const csrfToken = req.csrfToken();
      const [users] = await db.query('SELECT id, username, role, is_active, created_at FROM users ORDER BY id ASC');
      const [audits] = await db.query('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 20');
      const currentId = Number(req.session?.user?.id || 0);

      const userRows = users
        .map((u) => {
          const isSelf = Number(u.id) === currentId;
          const isAdminRole = u.role === 'admin' || u.role === 'superadmin';
          return `
            <tr>
              <td>${u.id}</td>
              <td class="fw-bold">${escapeHtml(u.username)} ${isSelf ? '<span class="badge bg-primary">Anda</span>' : ''}</td>
              <td><span class="badge bg-${isAdminRole ? 'danger' : 'info'}">${escapeHtml(u.role)}</span></td>
              <td><span class="badge bg-${Number(u.is_active) === 1 ? 'success' : 'secondary'}">${Number(u.is_active) === 1 ? 'Aktif' : 'Nonaktif'}</span></td>
              <td class="text-end">
                ${
                  !isSelf
                    ? `<form method="POST" action="${BASE_PATH}/admin/users/toggle" class="d-inline">
					<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                        <input type="hidden" name="id" value="${u.id}">
                        <button class="btn btn-sm btn-outline-secondary">Toggle</button>
                      </form>
                      <form method="POST" action="${BASE_PATH}/admin/users/delete" class="d-inline" onsubmit="return confirm('Hapus user ${escapeHtml(u.username)}?');">
					  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                        <input type="hidden" name="id" value="${u.id}">
                        <button class="btn btn-sm btn-outline-danger">Hapus</button>
                      </form>`
                    : '<span class="text-muted small">Akun Aktif</span>'
                }
              </td>
            </tr>`;
        })
        .join('');

      const auditRows = audits.length
        ? audits
            .map(
              (a) => `
              <tr>
                <td class="small text-nowrap">${escapeHtml(new Date(a.created_at).toLocaleString('id-ID'))}</td>
                <td><b>${escapeHtml(a.username || '-')}</b></td>
                <td><span class="badge bg-light text-dark border">${escapeHtml(a.action)}</span></td>
                <td class="small">${escapeHtml(a.description || '-')}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="4" class="text-center text-muted py-3">Belum ada log aktivitas admin.</td></tr>';

      const content = `
        <div class="row">
          <div class="col-md-4 mb-3">
            <div class="card">
              <div class="card-header"><h6 class="mb-0 fw-bold">Tambah / Ubah Password User</h6></div>
              <div class="card-body">
                <form method="POST" action="${BASE_PATH}/admin/users/save">
				<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="form-group">
                    <label class="small fw-bold">Username</label>
                    <input type="text" name="username" class="form-control form-control-sm" placeholder="operator_layanan" required>
                  </div>
                  <div class="form-group">
                    <label class="small fw-bold">Password Baru (min. 6 karakter)</label>
                    <input type="password" name="password" class="form-control form-control-sm" minlength="6" required>
                  </div>
                  <div class="form-group">
                    <label class="small fw-bold">Role Hak Akses</label>
                    <select name="role" class="form-select form-select-sm">
                      <option value="user">User / Operator</option>
                      <option value="admin">Administrator</option>
                    </select>
                  </div>
                  <button type="submit" class="btn btn-primary btn-sm w-100 fw-bold">Simpan User</button>
                </form>
              </div>
            </div>
          </div>

          <div class="col-md-8">
            <div class="card mb-3">
              <div class="card-header"><h6 class="mb-0 fw-bold">Daftar Pengguna Terdaftar</h6></div>
              <div class="table-responsive">
                <table class="table table-hover table-sm mb-0">
                  <thead><tr><th>ID</th><th>Username</th><th>Role</th><th>Status</th><th class="text-end">Aksi</th></tr></thead>
                  <tbody>${userRows}</tbody>
                </table>
              </div>
            </div>

            <div class="card">
              <div class="card-header"><h6 class="mb-0 fw-bold">Audit Log Aktivitas Admin (20 Terakhir)</h6></div>
              <div class="table-responsive">
                <table class="table table-sm table-striped mb-0">
                  <thead><tr><th>Waktu</th><th>User</th><th>Aksi</th><th>Keterangan</th></tr></thead>
                  <tbody>${auditRows}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      `;

      return renderPage(req, res, {
        pageTitle: 'Administrasi User & Hak Akses',
        activeMenu: 'users',
        flash,
        bodyHtml: content
      });
    } catch (err) {
      return res.status(500).send('Internal Server Error: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/users/save`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      const username = String(req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
      const password = String(req.body.password || '');
      const role = req.body.role === 'admin' ? 'admin' : 'user';

      if (!username || password.length < 6) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Username dan password minimal 6 karakter wajib diisi.', 'warning');
      }

      const hash = bcrypt.hashSync(password, 10);
      const [exists] = await db.query('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);
	if (Array.isArray(exists) && exists.length > 0) {
        const targetId = Number(exists[0].id || 0);
        if (!targetId) {
          return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Data user tidak valid.', 'warning');
        }

        await db.query('UPDATE users SET password = ?, role = ? WHERE id = ?', [hash, role, targetId]);

        if (typeof logAdminAction === 'function') {
          try {
            const logDesc = `Perbarui kredensial user ${username} (role: ${role})`;
            await logAdminAction(req, 'USER_UPDATE', logDesc); // audit-ignore: false positive, bukan query SQL
          } catch (logErr) {
            console.warn('[USERS UPDATE LOG ERROR]', logErr.message);
          }
        }
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, `User "${username}" berhasil diperbarui.`);
      }

      await db.query('INSERT INTO users (username, password, role, is_active) VALUES (?, ?, ?, 1)', [username, hash, role]);
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'USER_CREATE', `Tambah user baru ${username} (${role})`);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, `User "${username}" berhasil ditambahkan.`);
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Gagal menyimpan user: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/users/toggle`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    if (!safeDbInfo().dbReady) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      const id = Number(req.body.id || 0);
      if (!id || id === Number(req.session?.user?.id || 0)) {
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Tidak dapat mengubah status akun Anda sendiri.', 'warning');
      }
      await db.query('UPDATE users SET is_active = IF(is_active = 1, 0, 1) WHERE id = ?', [id]);
      if (typeof logAdminAction === 'function') await logAdminAction(req, 'USER_TOGGLE', `Toggle status user ID #${id}`);
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Status aktif user diperbarui.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Gagal mengubah status: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/users/delete`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    if (!safeDbInfo().dbReady) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      const id = Number(req.body.id || 0);
      if (id && id !== Number(req.session?.user?.id || 0)) {
        await db.query('DELETE FROM users WHERE id = ?', [id]);
        if (typeof logAdminAction === 'function') await logAdminAction(req, 'USER_DELETE', `Hapus user ID #${id}`);
      }
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'User berhasil dihapus.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/users`, 'Gagal menghapus user: ' + err.message, 'danger');
    }
  });

// ==========================================================================
  // 6. WORKER CONTROL & DELAY ANTI-BAN (/admin/worker)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/worker`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    const dbSt = safeDbInfo();
    if (!dbSt.dbReady) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu untuk mengelola worker.',
        'warning'
      );
    }
    try {
      const flash = consumeFlash(req);
      const csrfToken = req.csrfToken();
      const wk = typeof getWorkerState === 'function' ? getWorkerState() : {};
      const [[cfg]] = await db.query('SELECT * FROM wa_bulk_config WHERE id = 1 LIMIT 1');
      const [[qStat]] = await db.query(`
        SELECT
          SUM(status = 'pending') AS pendingCnt,
          SUM(status = 'processing') AS procCnt,
          SUM(status = 'sent') AS sentCnt,
          SUM(status = 'failed') AS failCnt
        FROM wa_bulk_queue
      `);

      const minDelayVal = Number(cfg?.min_delay || 3000);
      const maxDelayVal = Number(cfg?.max_delay || 7000);
      const hourlyLimitVal = Number(cfg?.hourly_limit || wk.hourlyLimit || 120);
      const minSec = (minDelayVal / 1000).toFixed(1);
      const maxSec = (maxDelayVal / 1000).toFixed(1);

      const content = `
        <div class="row">
          <div class="col-md-7 mb-3">
            <div class="card">
              <div class="card-header"><h6 class="mb-0 fw-bold">Status &amp; Kontrol Bulk Worker</h6></div>
              <div class="card-body">
                <p class="mb-1">
                  Status Mesin Worker:
                  <span class="badge bg-${wk.status === 'RUNNING' ? 'success' : wk.status === 'STOPPED' ? 'danger' : 'info'}">
                    ${escapeHtml(wk.status || 'IDLE')}
                  </span>
                </p>
                <p class="small text-muted mb-3">
                  Counter Pengiriman Jam Ini: <b>${Number(wk.hourlyCounter || 0)} / ${hourlyLimitVal}</b>
                </p>

                <div class="mb-3 d-flex flex-wrap gap-2">
                  <form method="POST" action="${BASE_PATH}/admin/worker/start" class="d-inline">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-success btn-sm fw-bold">
                      <i class="fas fa-play me-1"></i> Start Worker
                    </button>
                  </form>
                  <form method="POST" action="${BASE_PATH}/admin/worker/stop" class="d-inline">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <button type="submit" class="btn btn-danger btn-sm fw-bold">
                      <i class="fas fa-stop me-1"></i> Stop Worker
                    </button>
                  </form>
                </div>

                <hr>
                <form method="POST" action="${BASE_PATH}/admin/worker/config">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="row g-2 mb-3">
                    <div class="col-sm-4">
                      <label class="small fw-bold">Min Delay (ms)</label>
                      <input type="number" name="min_delay" min="1000" max="300000" step="500"
                             class="form-control form-control-sm" value="${minDelayVal}" required
                             oninput="document.getElementById('lblMinSec').textContent = (Math.max(1000, Number(this.value||0))/1000).toFixed(1) + ' detik';">
                      <small class="text-muted">Setara: <b id="lblMinSec">${minSec} detik</b></small>
                    </div>
                    <div class="col-sm-4">
                      <label class="small fw-bold">Max Delay (ms)</label>
                      <input type="number" name="max_delay" min="1000" max="600000" step="500"
                             class="form-control form-control-sm" value="${maxDelayVal}" required
                             oninput="document.getElementById('lblMaxSec').textContent = (Math.max(1000, Number(this.value||0))/1000).toFixed(1) + ' detik';">
                      <small class="text-muted">Setara: <b id="lblMaxSec">${maxSec} detik</b></small>
                    </div>
                    <div class="col-sm-4">
                      <label class="small fw-bold">Limit / Jam</label>
                      <input type="number" name="hourly_limit" min="10" max="5000"
                             class="form-control form-control-sm" value="${hourlyLimitVal}" required>
                      <small class="text-muted">Maks pesan per jam</small>
                    </div>
                  </div>
                  <div class="form-check mb-3">
                    <input type="checkbox" name="is_active" value="1" class="form-check-input" id="wkActiveChk"
                           ${Number(cfg?.is_active) === 1 ? 'checked' : ''}>
                    <label class="form-check-label small" for="wkActiveChk">
                      Aktifkan Worker Otomatis di Database
                    </label>
                  </div>
                  <button type="submit" class="btn btn-primary btn-sm fw-bold">
                    Simpan Pengaturan Delay
                  </button>
                </form>
              </div>
            </div>
          </div>

          <div class="col-md-5">
            <div class="card">
              <div class="card-header"><h6 class="mb-0 fw-bold">Ringkasan Antrean Blast</h6></div>
              <div class="card-body p-0">
                <table class="table table-sm mb-0">
                  <tr><td class="ps-3">Menunggu (Pending)</td><td class="text-end pe-3"><span class="badge bg-secondary">${Number(qStat?.pendingCnt || 0)}</span></td></tr>
                  <tr><td class="ps-3">Sedang Diproses</td><td class="text-end pe-3"><span class="badge bg-primary">${Number(qStat?.procCnt || 0)}</span></td></tr>
                  <tr><td class="ps-3">Berhasil Terkirim</td><td class="text-end pe-3"><span class="badge bg-success">${Number(qStat?.sentCnt || 0)}</span></td></tr>
                  <tr><td class="ps-3">Gagal</td><td class="text-end pe-3"><span class="badge bg-danger">${Number(qStat?.failCnt || 0)}</span></td></tr>
                </table>
              </div>
            </div>
          </div>
        </div>
      `;

      return renderPage(req, res, {
        pageTitle: 'Worker Control & Pengaturan Anti-Ban',
        activeMenu: 'worker',
        csrfToken,
        flash,
        bodyHtml: content
      });
    } catch (err) {
      return res.status(500).send('Internal Server Error: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/worker/start`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    if (typeof startWorkerManual === 'function') startWorkerManual();
    return redirectWithFlash(req, res, `${BASE_PATH}/admin/worker`, 'Bulk Worker berhasil dijalankan.');
  });

  app.post(`${BASE_PATH}/admin/worker/stop`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    if (typeof stopWorkerManual === 'function') stopWorkerManual();
    return redirectWithFlash(req, res, `${BASE_PATH}/admin/worker`, 'Bulk Worker dihentikan sementara.', 'warning');
  });
  app.post(`${BASE_PATH}/admin/worker/config`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
	
    try {
      let minDelay = Math.max(1000, parseInt(req.body.min_delay, 10) || 3000);
      let maxDelay = Math.max(1000, parseInt(req.body.max_delay, 10) || 7000);
      if (minDelay > maxDelay) {
        const tmp = minDelay;
        minDelay = maxDelay;
        maxDelay = tmp;
      }
      const hourlyLimit = Math.max(10, parseInt(req.body.hourly_limit, 10) || 120);
      const isActive = req.body.is_active ? 1 : 0;

      const [existing] = await db.query('SELECT id FROM wa_bulk_config WHERE id = 1 LIMIT 1');
      if (existing.length > 0) {
        try {
          await db.query(
            'UPDATE wa_bulk_config SET min_delay = ?, max_delay = ?, hourly_limit = ?, is_active = ? WHERE id = 1',
            [minDelay, maxDelay, hourlyLimit, isActive]
          );
        } catch (colErr) {
          if (colErr.code === 'ER_BAD_FIELD_ERROR') {
            await db.query(
              'UPDATE wa_bulk_config SET min_delay = ?, max_delay = ?, is_active = ? WHERE id = 1',
              [minDelay, maxDelay, isActive]
            );
          } else {
            throw colErr;
          }
        }
      } else {
        try {
          await db.query(
            'INSERT INTO wa_bulk_config (id, min_delay, max_delay, hourly_limit, is_active) VALUES (1, ?, ?, ?, ?)',
            [minDelay, maxDelay, hourlyLimit, isActive]
          );
        } catch (colErr) {
          if (colErr.code === 'ER_BAD_FIELD_ERROR') {
            await db.query(
              'INSERT INTO wa_bulk_config (id, min_delay, max_delay, is_active) VALUES (1, ?, ?, ?)',
              [minDelay, maxDelay, isActive]
            );
          } else {
            throw colErr;
          }
        }
      }

      if (isActive === 1 && typeof startWorkerManual === 'function') {
        startWorkerManual();
      } else if (isActive === 0 && typeof stopWorkerManual === 'function') {
        stopWorkerManual();
      }

      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/worker`,
        `Pengaturan delay disimpan (${(minDelay / 1000).toFixed(1)} – ${(maxDelay / 1000).toFixed(1)} detik).`
      );
    } catch (err) {
      return redirectWithFlash(
        req,
        res,
        `${BASE_PATH}/admin/worker`,
        'Gagal menyimpan pengaturan worker: ' + err.message,
        'danger'
      );
    }
  });


// ==========================================================================
  // 7. SYSTEM UPDATE & AUDIT SELURUH NODE APLIKASI (/admin/system-update)
  // ==========================================================================
  function formatOverrideRule(rule) {
    if (!rule) return '';
    if (typeof rule === 'string') return rule;
    if (typeof rule === 'object' && !Array.isArray(rule)) {
      return Object.entries(rule)
        .map(([k, v]) => (typeof v === 'string' ? `${k}@${v}` : `${k}: ${JSON.stringify(v)}`))
        .join(', ');
    }
    return JSON.stringify(rule);
  }

  function findNestedOverrideRefs(pkgName, overridesObj) {
    const refs = [];
    if (!overridesObj || typeof overridesObj !== 'object' || Array.isArray(overridesObj)) return refs;
    for (const [parentPkg, rule] of Object.entries(overridesObj)) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
      if (Object.prototype.hasOwnProperty.call(rule, pkgName)) {
        const target = typeof rule[pkgName] === 'string' ? rule[pkgName] : JSON.stringify(rule[pkgName]);
        refs.push(`${parentPkg} (${target})`);
      }
    }
    return refs;
  }

  function renderOverridesSummaryHtml(overridesObj) {
    if (!overridesObj || typeof overridesObj !== 'object' || Array.isArray(overridesObj)) return '';
    const entries = Object.entries(overridesObj);
    if (entries.length === 0) return '';
    const chips = entries
      .map(([pkg, rule]) => `<code class="me-1">${escapeHtml(pkg)} &rarr; ${escapeHtml(formatOverrideRule(rule))}</code>`)
      .join(' &bull; ');
    return `<i class="fas fa-thumbtack text-secondary me-1"></i> <b>Overrides Aktif (<code>package.json</code>):</b> ${chips}`;
  }
  
  app.get(`${BASE_PATH}/admin/system-update`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      const flash = consumeFlash(req);
      const csrfToken = typeof req.csrfToken === 'function' ? req.csrfToken() : '';
      // Saat dibuka dengan ?check_npm=1, halaman tampil dulu lalu JS memicu animasi cek NPM.
      // Tambahkan &sync=1 jika suatu saat ingin pengecekan sinkron di server.
      const autoCheckNpm = req.query.check_npm === '1';
      const syncCheck = req.query.sync === '1';
      const dbSt = safeDbInfo();
      const waSt = typeof getWaState === 'function' ? getWaState() : {};

      let diag;
      if (typeof runFullSystemDiagnostics === 'function') {
        diag = await runFullSystemDiagnostics({
          db: dbSt.dbReady ? db : null,
          waState: waSt,
          getChatbot: ctx.getChatbot,
          getGeminiRag: ctx.getGeminiRag,
          checkRegistry: syncCheck,
          checkNpm: syncCheck,
          dirs: {
            UPLOADS_DIR: ctx.UPLOADS_DIR,
            LOG_DIR: ctx.LOG_DIR,
            PDF_DIR: ctx.PDF_DIR
          }
        });
      } else {
        let deps = {};
        let rawOverrides = {};
        try {
          const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
          deps = pkgJson.dependencies || {};
          if (pkgJson.overrides && typeof pkgJson.overrides === 'object' && !Array.isArray(pkgJson.overrides)) {
            rawOverrides = pkgJson.overrides;
          }
        } catch (err) {
          console.warn('[AdminCore] Gagal membaca package.json:', err.message);
        }
        diag = {
          checkedAt: new Date().toLocaleString('id-ID'),
          app: { nodeVersion: process.version, memoryRssMb: Math.round(process.memoryUsage().rss / 1048576) },
          wa: { ready: Boolean(waSt.waReady), statusLabel: waSt.statusLabel || 'DISCONNECTED', number: waSt.connectedNumber || '-' },
          database: { connected: dbSt.dbReady, version: dbSt.serverVersion || 'Offline', tables: [], missingCount: 0 },
          aiAndRag: { activeProvidersCount: 0, activeProviderNames: [], pdfFiles: 0, pdfChunks: 0, hasPdfParse: true },
          folders: [],
          overrides: rawOverrides,
          packages: Object.entries(deps).map(([name, range]) => ({
            name,
            declaredRange: range,
            installed: true,
            installedVersion: String(range).replace(/^[^0-9]*/, ''),
            latestVersion: null,
            hasUpdate: false,
            isBaileys: name.includes('baileys'),
            overrideRule: Object.prototype.hasOwnProperty.call(rawOverrides, name) ? rawOverrides[name] : null
          }))
        };
      }

      const makeSafeId = (name) => String(name || '').replace(/[^a-z0-9]/gi, '_');
      const diagOverrides =
        diag.overrides && typeof diag.overrides === 'object' && !Array.isArray(diag.overrides)
          ? diag.overrides
          : {};
      const overridesBarHtml = renderOverridesSummaryHtml(diagOverrides);

      const pkgRowsHtml = (diag.packages || []).length
        ? diag.packages
            .map((pkg) => {
              const declared = pkg.declaredRange || pkg.targetVersion || '-';
              const rowId = `pkg_row_${makeSafeId(pkg.name)}`;
              const isInstalled = pkg.installed !== undefined ? Boolean(pkg.installed) : Boolean(pkg.installedVersion);
              const overrideText = formatOverrideRule(pkg.overrideRule);
              const nestedRefs = findNestedOverrideRefs(pkg.name, diagOverrides);
              const hasOverrideLink = Boolean(overrideText || nestedRefs.length > 0);

              const overrideBadge = overrideText
                ? `<div class="mt-1"><span class="badge bg-secondary" title="Aturan overrides pada package.json">override: ${escapeHtml(overrideText)}</span></div>`
                : '';
              const nestedRefBadge = nestedRefs.length
                ? `<div class="mt-1"><span class="badge bg-light text-dark border" title="Versi paket ini dirujuk di overrides nested dependency">dirujuk overrides: ${escapeHtml(nestedRefs.join(', '))}</span></div>`
                : '';

              const statusBadge = !isInstalled
                ? '<span class="badge bg-danger">Belum Terpasang</span>'
                : pkg.hasUpdate
                ? `<span class="badge bg-warning text-dark">Update (${escapeHtml(pkg.latestVersion)})</span>`
                : syncCheck && pkg.latestVersion
                ? '<span class="badge bg-success">Versi Terbaru</span>'
                : '<span class="badge bg-info">Terpasang</span>';

              const baileysTag = pkg.isBaileys ? ' <span class="badge bg-primary ms-1">WA Core</span>' : '';

              const aiAuditBtn = pkg.hasUpdate
                ? `<button type="button" class="btn btn-sm btn-warning text-dark fw-bold py-0 px-2 me-1 btn-ai-audit"
                      data-pkg="${escapeHtml(pkg.name)}"
                      data-cur="${escapeHtml(pkg.installedVersion || '')}"
                      data-lat="${escapeHtml(pkg.latestVersion || '')}">
                      <i class="fas fa-robot"></i> Cek AI
                   </button>`
                : '';

              return `
                <tr id="${rowId}" data-pkg="${escapeHtml(pkg.name)}">
                  <td class="pkg-name-cell">
                    <code>${escapeHtml(pkg.name)}</code>${baileysTag}
                    <span class="pkg-ai-mini-status"></span>
                  </td>
                  <td><code>${escapeHtml(declared)}</code>${overrideBadge}${nestedRefBadge}</td>
                  <td><b>${escapeHtml(pkg.installedVersion || '-')}</b></td>
                  <td class="pkg-latest-cell">${escapeHtml(pkg.latestVersion || (syncCheck ? 'Tidak terjangkau' : 'Klik Cek Versi NPM'))}</td>
                  <td class="pkg-status-cell">${statusBadge}</td>
                  <td class="text-end text-nowrap pkg-action-cell">
                    ${aiAuditBtn}
                    <button type="button"
                      class="btn btn-sm btn-outline-primary py-0 px-2 btn-pkg-update"
                      data-pkg="${escapeHtml(pkg.name)}"
                      data-has-override="${hasOverrideLink ? '1' : '0'}">
                      <i class="fas fa-sync-alt"></i> Update
                    </button>
                  </td>
                </tr>`;
            })
            .join('')
        : '<tr><td colspan="6" class="text-center text-muted py-3">Tidak ada dependencies ditemukan di package.json.</td></tr>';

      const outdatedPkgsJson = JSON.stringify(
        (diag.packages || [])
          .filter((p) => p.hasUpdate)
          .map((p) => ({ name: p.name, cur: p.installedVersion || '', lat: p.latestVersion || '' }))
      ).replace(/</g, '\\u003c');
      const overridesJson = JSON.stringify(diagOverrides).replace(/</g, '\\u003c');

      const aiPanelHtml = `
        <style>
          @keyframes sysShimmer {
            0% { background-position: -220% 0; }
            100% { background-position: 220% 0; }
          }
          @keyframes sysStripeMove {
            0% { background-position: 0 0; }
            100% { background-position: 40px 0; }
          }
          @keyframes sysFadeUp {
            0% { opacity: 0; transform: translateY(10px); }
            100% { opacity: 1; transform: translateY(0); }
          }
          @keyframes sysPulseGlow {
            0%, 100% { box-shadow: 0 0 0 0 rgba(255, 193, 7, 0.4); }
            50% { box-shadow: 0 0 0 8px rgba(255, 193, 7, 0); }
          }
          @keyframes sysOrbPulse {
            0%, 100% { transform: scale(1); box-shadow: 0 0 0 0 rgba(13, 110, 253, 0.45); }
            50% { transform: scale(1.06); box-shadow: 0 0 0 10px rgba(13, 110, 253, 0); }
          }
          @keyframes sysBounceDot {
            0%, 80%, 100% { opacity: .25; transform: translateY(0); }
            40% { opacity: 1; transform: translateY(-4px); }
          }

          .sys-scan-banner {
            border: 1px solid #9ec5fe;
            background: linear-gradient(135deg, #f0f7ff 0%, #e7f1ff 100%);
            border-radius: 10px;
            padding: 14px 18px;
            margin: 12px 16px;
            animation: sysFadeUp .25s ease-out;
          }
          .sys-scan-banner.is-ai {
            border-color: #ffe08a;
            background: linear-gradient(135deg, #fffdf2 0%, #fff7d6 100%);
          }
          .sys-scan-banner.is-done {
            border-color: #a3cfbb;
            background: linear-gradient(135deg, #f2fbf6 0%, #e6f7ee 100%);
          }
          .sys-scan-banner.is-error {
            border-color: #f1aeb5;
            background: linear-gradient(135deg, #fff5f5 0%, #fdecec 100%);
          }

          .sys-orb {
            width: 40px; height: 40px; border-radius: 50%;
            display: inline-flex; align-items: center; justify-content: center;
            color: #fff; font-size: 17px; flex-shrink: 0;
            background: linear-gradient(135deg, #0d6efd, #0dcaf0);
            animation: sysOrbPulse 1.6s infinite;
          }
          .sys-orb.is-ai {
            background: linear-gradient(135deg, #fd7e14, #ffc107);
            color: #212529;
            animation: sysPulseGlow 1.4s infinite;
          }
          .sys-orb.is-done { background: #198754; color: #fff; animation: none; }
          .sys-orb.is-error { background: #dc3545; color: #fff; animation: none; }

          .sys-progress {
            width: 100%; height: 10px; border-radius: 999px;
            background: rgba(0, 0, 0, 0.08); overflow: hidden; margin-top: 10px;
          }
          .sys-progress-bar {
            height: 100%; border-radius: 999px; width: 0%;
            background: linear-gradient(90deg, #0d6efd, #0dcaf0, #0d6efd);
            background-size: 200% 100%;
            transition: width .35s ease;
            animation: sysShimmer 1.6s linear infinite;
          }
          .sys-progress-bar.is-ai {
            background-image: repeating-linear-gradient(
              -45deg, #ffc107, #ffc107 10px, #ffca2c 10px, #ffca2c 20px
            );
            background-size: 40px 40px;
            animation: sysStripeMove 1s linear infinite;
          }
          .sys-progress-bar.is-done { background: #198754; animation: none; }

          .sys-steps { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
          .sys-step-chip {
            font-size: 11px; padding: 3px 9px; border-radius: 999px;
            background: rgba(255,255,255,.8); border: 1px solid #dee2e6; color: #6c757d;
            transition: all .25s ease;
          }
          .sys-step-chip.is-active { border-color: #0d6efd; background: #0d6efd; color: #fff; font-weight: 600; }
          .sys-step-chip.is-ai.is-active { border-color: #e0a800; background: #ffc107; color: #212529; }
          .sys-step-chip.is-done { border-color: #198754; background: #d1e7dd; color: #0f5132; }
          .sys-step-chip.is-error { border-color: #dc3545; background: #f8d7da; color: #842029; }

          .sys-shimmer-bar {
            display: inline-block; height: 14px; border-radius: 6px; width: 92px;
            background: linear-gradient(90deg, #e9ecef 25%, #f8f9fa 50%, #e9ecef 75%);
            background-size: 200% 100%;
            animation: sysShimmer 1.2s ease-in-out infinite;
            vertical-align: middle;
          }
          .sys-row-scanning { background: #fff9db !important; transition: background .25s ease; }
          .sys-row-reveal, .sys-fade-card { animation: sysFadeUp .35s ease-out; }
          .sys-dots span {
            display: inline-block; width: 5px; height: 5px; border-radius: 50%;
            background: currentColor; margin-left: 2px;
            animation: sysBounceDot 1.2s infinite;
          }
          .sys-dots span:nth-child(2) { animation-delay: .15s; }
          .sys-dots span:nth-child(3) { animation-delay: .3s; }
          .sys-timer {
            font-variant-numeric: tabular-nums;
            font-size: 11px; font-weight: 700;
            padding: 2px 8px; border-radius: 999px;
            background: rgba(0,0,0,0.06); color: #495057;
          }
        </style>

        <!-- HASIL AUDIT AI + PERBANDINGAN SCRIPT SEBELUM VS SESUDAH -->
        <div id="aiUpgradePanel" class="card border-warning mt-4 d-none">
          <div class="card-header bg-warning text-dark d-flex justify-content-between align-items-center">
            <h6 class="mb-0 fw-bold"><i class="fas fa-robot me-1"></i> Hasil Audit Keamanan Upgrade &amp; Perbandingan Script (AI Aplikasi)</h6>
            <button type="button" class="btn btn-sm btn-outline-dark py-0 px-2" onclick="document.getElementById('aiUpgradePanel').classList.add('d-none')">Tutup</button>
          </div>
          <div id="aiBatchProgressBox" class="d-none"></div>
          <div class="card-body" id="aiUpgradePanelBody"></div>
        </div>

        <!-- EDITOR PENYESUAIAN SCRIPT LENGKAP: 2 TAMPILAN SEBELUM VS SESUDAH -->
        <div id="aiScriptModalBox" class="card border-success mt-3 d-none">
          <div class="card-header bg-success text-white d-flex justify-content-between align-items-center">
            <h6 class="mb-0 fw-bold" id="aiScriptModalTitle"><i class="fas fa-columns me-1"></i> Penyesuaian Script File Lengkap (Sebelum vs Sesudah)</h6>
            <button type="button" class="btn btn-sm btn-outline-light py-0 px-2" onclick="document.getElementById('aiScriptModalBox').classList.add('d-none')">Tutup</button>
          </div>
          <div class="card-body">
            <div class="alert alert-info py-2 small mb-3">
              <i class="fas fa-shield-alt me-1"></i> Sintaks JavaScript otomatis divalidasi sebelum disimpan, dan <b>file asli selalu dicadangkan otomatis</b> ke folder <code>backups/</code> terlebih dahulu.
            </div>
            <input type="hidden" id="aiAdaptTargetFile" value="">
            <div class="row g-3 mb-2">
              <div class="col-lg-6">
                <label class="small fw-bold text-danger mb-1">
                  <i class="fas fa-minus-circle me-1"></i> SEBELUM (Script Asli Saat Ini — Read Only)
                </label>
                <textarea id="aiOriginalCodeArea" class="form-control font-monospace small" rows="18" readonly
                  style="font-size:12px;background:#2b1d1e;color:#f8d7da;border-color:#dc3545;"></textarea>
              </div>
              <div class="col-lg-6">
                <label class="small fw-bold text-success mb-1">
                  <i class="fas fa-check-circle me-1"></i> SESUDAH (Script Hasil Penyesuaian — Dapat Diedit)
                </label>
                <textarea id="aiAdaptedCodeArea" class="form-control font-monospace small" rows="18"
                  style="font-size:12px;background:#16261d;color:#d4edda;border-color:#198754;"></textarea>
              </div>
            </div>
            <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-2">
              <span id="aiAdaptMeta" class="small text-muted"></span>
              <button type="button" id="btnApplyAdaptedScript" class="btn btn-success btn-sm fw-bold">
                <i class="fas fa-save me-1"></i> Backup File Lama &amp; Terapkan Script Baru
              </button>
            </div>
          </div>
        </div>

        <script>
        (function() {
          const BASE = ${JSON.stringify(BASE_PATH)};
          const CSRF = ${JSON.stringify(csrfToken)};
          const AUTO_CHECK_NPM = ${autoCheckNpm ? 'true' : 'false'};
          let OUTDATED = ${outdatedPkgsJson};
          let OVERRIDES = ${overridesJson};
          const auditCacheByPkg = {};
          const activeTimers = {};

          const tbody = document.getElementById('pkgTableBody');
          const npmBox = document.getElementById('npmScanProgressBox');
          const auditBox = document.getElementById('npmAuditResultBox');
          const overridesBar = document.getElementById('pkgOverridesBar');
          const btnNpmAudit = document.getElementById('btnRunNpmAudit');
          const btnCheckNpm = document.getElementById('btnCheckNpm');
          const btnAuditAll = document.getElementById('btnAuditAllAi');
          const btnHotReload = document.getElementById('btnHotReloadJs');
          const checkedAtEl = document.getElementById('pkgCheckedAt');

          const panel = document.getElementById('aiUpgradePanel');
          const panelBody = document.getElementById('aiUpgradePanelBody');
          const batchBox = document.getElementById('aiBatchProgressBox');
          const scriptBox = document.getElementById('aiScriptModalBox');

          let npmChecking = false;

          function esc(s) {
            return String(s ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;');
          }

          function safeId(name) {
            return String(name || '').replace(/[^a-z0-9]/gi, '_');
          }

          function formatTimer(sec) {
            const m = String(Math.floor(sec / 60)).padStart(2, '0');
            const s = String(sec % 60).padStart(2, '0');
            return m + ':' + s;
          }

          function clearTimerKey(key) {
            if (activeTimers[key]) {
              clearInterval(activeTimers[key]);
              delete activeTimers[key];
            }
          }

          async function postJsonSafe(url, payload) {
            const resp = await fetch(url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-CSRF-Token': CSRF
              },
              body: JSON.stringify(payload || {})
            });
            const rawText = await resp.text();
            let data;
            try {
              data = JSON.parse(rawText);
            } catch (_) {
              throw new Error(rawText.replace(/<[^>]*>/g, '').trim().slice(0, 200) || 'Respons server tidak valid');
            }
            if (!resp.ok || !data.ok) {
              throw new Error(data.error || 'Permintaan gagal diproses');
            }
            return data;
          }

          // =================================================================
          // 1. ANIMASI PROSES CEK VERSI NPM (AJAX + SHIMMER + STAGGER REVEAL)
          // =================================================================
          const NPM_STEPS = [
            'Membaca package.json',
            'Menghubungi NPM Registry',
            'Membandingkan versi terpasang',
            'Memperbarui tabel modul'
          ];

          function renderNpmBanner(state, pct, title, subtitle, activeStepIdx, elapsedSec) {
            if (!npmBox) return;
            const cls = state === 'done' ? ' is-done' : (state === 'error' ? ' is-error' : '');
            const icon = state === 'done'
              ? '<i class="fas fa-check"></i>'
              : (state === 'error' ? '<i class="fas fa-times"></i>' : '<i class="fas fa-satellite-dish"></i>');
            const stepsHtml = NPM_STEPS.map(function(label, idx) {
              let sc = 'sys-step-chip';
              if (state === 'done' || idx < activeStepIdx) sc += ' is-done';
              else if (state === 'error' && idx === activeStepIdx) sc += ' is-error';
              else if (idx === activeStepIdx) sc += ' is-active';
              return '<span class="' + sc + '">' + (idx + 1) + '. ' + esc(label) + '</span>';
            }).join('');

            npmBox.classList.remove('d-none');
            npmBox.innerHTML =
              '<div class="sys-scan-banner' + cls + '">' +
                '<div class="d-flex align-items-center justify-content-between flex-wrap gap-2">' +
                  '<div class="d-flex align-items-center gap-3">' +
                    '<div class="sys-orb' + cls + '">' + icon + '</div>' +
                    '<div>' +
                      '<div class="fw-bold" style="font-size:14px;">' +
                        esc(title) +
                        (state === 'loading' ? ' <span class="sys-dots"><span></span><span></span><span></span></span>' : '') +
                      '</div>' +
                      '<div class="small text-muted">' + esc(subtitle) + '</div>' +
                    '</div>' +
                  '</div>' +
                  '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsedSec) + '</span>' +
                '</div>' +
                '<div class="sys-progress">' +
                  '<div class="sys-progress-bar' + (state === 'done' ? ' is-done' : '') + '" style="width:' + Math.max(0, Math.min(100, pct)) + '%;"></div>' +
                '</div>' +
                '<div class="sys-steps">' + stepsHtml + '</div>' +
              '</div>';
          }

          function formatOverrideRuleJs(rule) {
            if (!rule) return '';
            if (typeof rule === 'string') return rule;
            if (typeof rule === 'object' && !Array.isArray(rule)) {
              return Object.entries(rule)
                .map(function(entry) {
                  return typeof entry[1] === 'string'
                    ? entry[0] + '@' + entry[1]
                    : entry[0] + ': ' + JSON.stringify(entry[1]);
                })
                .join(', ');
            }
            return JSON.stringify(rule);
          }

          function findNestedOverrideRefsJs(pkgName, overridesObj) {
            const refs = [];
            if (!overridesObj || typeof overridesObj !== 'object' || Array.isArray(overridesObj)) return refs;
            Object.keys(overridesObj).forEach(function(parentPkg) {
              const rule = overridesObj[parentPkg];
              if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return;
              if (Object.prototype.hasOwnProperty.call(rule, pkgName)) {
                const target = typeof rule[pkgName] === 'string' ? rule[pkgName] : JSON.stringify(rule[pkgName]);
                refs.push(parentPkg + ' (' + target + ')');
              }
            });
            return refs;
          }

          function renderOverridesBarJs(overridesObj) {
            if (!overridesBar) return;
            const keys = overridesObj && typeof overridesObj === 'object' && !Array.isArray(overridesObj)
              ? Object.keys(overridesObj)
              : [];
            if (!keys.length) {
              overridesBar.classList.add('d-none');
              overridesBar.innerHTML = '';
              return;
            }
            const chips = keys.map(function(pkg) {
              return '<code class="me-1">' + esc(pkg) + ' &rarr; ' + esc(formatOverrideRuleJs(overridesObj[pkg])) + '</code>';
            }).join(' &bull; ');
            overridesBar.classList.remove('d-none');
            overridesBar.innerHTML = '<i class="fas fa-thumbtack text-secondary me-1"></i> <b>Overrides Aktif (<code>package.json</code>):</b> ' + chips;
          }

          function buildPkgRowHtml(pkg) {
            const declared = pkg.declaredRange || pkg.targetVersion || '-';
            const isInstalled = pkg.installed !== undefined ? Boolean(pkg.installed) : Boolean(pkg.installedVersion);
            const rowId = 'pkg_row_' + safeId(pkg.name);
            const overrideText = formatOverrideRuleJs(pkg.overrideRule);
            const nestedRefs = findNestedOverrideRefsJs(pkg.name, OVERRIDES);
            const hasOverrideLink = Boolean(overrideText || nestedRefs.length > 0);

            const overrideBadge = overrideText
              ? '<div class="mt-1"><span class="badge bg-secondary" title="Aturan overrides pada package.json">override: ' + esc(overrideText) + '</span></div>'
              : '';
            const nestedRefBadge = nestedRefs.length
              ? '<div class="mt-1"><span class="badge bg-light text-dark border" title="Versi paket ini dirujuk di overrides nested dependency">dirujuk overrides: ' + esc(nestedRefs.join(', ')) + '</span></div>'
              : '';

            const statusBadge = !isInstalled
              ? '<span class="badge bg-danger">Belum Terpasang</span>'
              : pkg.hasUpdate
              ? '<span class="badge bg-warning text-dark">Update (' + esc(pkg.latestVersion) + ')</span>'
              : pkg.latestVersion
              ? '<span class="badge bg-success">Versi Terbaru</span>'
              : '<span class="badge bg-info">Terpasang</span>';

            const baileysTag = pkg.isBaileys
              ? ' <span class="badge bg-primary ms-1">WA Core</span>'
              : '';

            const aiBtn = pkg.hasUpdate
              ? '<button type="button" class="btn btn-sm btn-warning text-dark fw-bold py-0 px-2 me-1 btn-ai-audit" ' +
                  'data-pkg="' + esc(pkg.name) + '" ' +
                  'data-cur="' + esc(pkg.installedVersion || '') + '" ' +
                  'data-lat="' + esc(pkg.latestVersion || '') + '">' +
                  '<i class="fas fa-robot"></i> Cek AI' +
                '</button>'
              : '';

            return (
              '<tr id="' + rowId + '" data-pkg="' + esc(pkg.name) + '" class="sys-row-reveal">' +
                '<td class="pkg-name-cell"><code>' + esc(pkg.name) + '</code>' + baileysTag + ' <span class="pkg-ai-mini-status"></span></td>' +
                '<td><code>' + esc(declared) + '</code>' + overrideBadge + nestedRefBadge + '</td>' +
                '<td><b>' + esc(pkg.installedVersion || '-') + '</b></td>' +
                '<td class="pkg-latest-cell">' + esc(pkg.latestVersion || 'Tidak terjangkau') + '</td>' +
                '<td class="pkg-status-cell">' + statusBadge + '</td>' +
                '<td class="text-end text-nowrap pkg-action-cell">' +
                  aiBtn +
                  '<button type="button" class="btn btn-sm btn-outline-primary py-0 px-2 btn-pkg-update" data-pkg="' + esc(pkg.name) + '" data-has-override="' + (hasOverrideLink ? '1' : '0') + '">' +
                    '<i class="fas fa-sync-alt"></i> Update' +
                  '</button>' +
                '</td>' +
              '</tr>'
            );
          }

          async function runNpmCheckAnimation() {
            if (npmChecking) return;
            npmChecking = true;
            const timerKey = '__npm_check__';
            clearTimerKey(timerKey);

            const origBtnHtml = btnCheckNpm ? btnCheckNpm.innerHTML : '';
            if (btnCheckNpm) {
              btnCheckNpm.classList.add('disabled');
              btnCheckNpm.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i> Mengecek NPM...';
            }

            if (tbody) {
              tbody.querySelectorAll('tr[data-pkg]').forEach(function(tr) {
                const latestCell = tr.querySelector('.pkg-latest-cell');
                const statusCell = tr.querySelector('.pkg-status-cell');
                if (latestCell) latestCell.innerHTML = '<span class="sys-shimmer-bar" style="width:74px;"></span>';
                if (statusCell) statusCell.innerHTML = '<span class="sys-shimmer-bar" style="width:110px;"></span>';
              });
            }

            let elapsed = 0;
            let fakePct = 12;
            let stepIdx = 0;
            renderNpmBanner('loading', fakePct, 'Memeriksa versi terbaru di NPM Registry', 'Sedang memindai seluruh paket di package.json...', stepIdx, elapsed);

            activeTimers[timerKey] = setInterval(function() {
              elapsed++;
              fakePct = Math.min(88, fakePct + (fakePct < 60 ? 9 : 3));
              stepIdx = fakePct < 30 ? 0 : (fakePct < 65 ? 1 : 2);
              const sub = stepIdx === 0
                ? 'Membaca daftar dependensi proyek...'
                : stepIdx === 1
                ? 'Mengambil metadata rilis terbaru dari registry.npmjs.org...'
                : 'Membandingkan versi lokal dengan rilis terbaru...';
              renderNpmBanner('loading', fakePct, 'Memeriksa versi terbaru di NPM Registry', sub, stepIdx, elapsed);
            }, 750);

            try {
              const data = await postJsonSafe(BASE + '/admin/system-update/check-npm?_csrf=' + encodeURIComponent(CSRF), {});
              clearTimerKey(timerKey);
              const pkgs = Array.isArray(data.packages) ? data.packages : [];
              if (data.overrides && typeof data.overrides === 'object') {
                OVERRIDES = data.overrides;
                renderOverridesBarJs(OVERRIDES);
              }

              renderNpmBanner('loading', 94, 'Menampilkan hasil perbandingan', 'Memperbarui status ' + pkgs.length + ' paket...', 3, elapsed);

              await new Promise(function(resolve) {
                if (!tbody || pkgs.length === 0) return resolve();
                let idx = 0;
                const revealTimer = setInterval(function() {
                  const pkg = pkgs[idx];
                  if (pkg) {
                    const existingRow = document.getElementById('pkg_row_' + safeId(pkg.name));
                    const newHtml = buildPkgRowHtml(pkg);
                    if (existingRow) existingRow.outerHTML = newHtml;
                    else tbody.insertAdjacentHTML('beforeend', newHtml);
                  }
                  idx++;
                  if (idx >= pkgs.length) {
                    clearInterval(revealTimer);
                    resolve();
                  }
                }, 40);
              });

              OUTDATED = pkgs
                .filter(function(p) { return p.hasUpdate; })
                .map(function(p) {
                  return { name: p.name, cur: p.installedVersion || '', lat: p.latestVersion || '' };
                });

              if (btnAuditAll) btnAuditAll.disabled = OUTDATED.length === 0;
              if (checkedAtEl && data.checkedAt) {
                checkedAtEl.textContent = 'Terakhir diperiksa: ' + data.checkedAt + ' WIB';
              }
              if (window.history && window.history.replaceState) {
                window.history.replaceState({}, '', BASE + '/admin/system-update?check_npm=1');
              }

              const summaryText = OUTDATED.length > 0
                ? 'Ditemukan ' + OUTDATED.length + ' paket memiliki update tersedia dari ' + pkgs.length + ' paket total.'
                : 'Seluruh ' + pkgs.length + ' paket sudah berada pada versi terbaru atau tidak terjangkau.';
              renderNpmBanner('done', 100, 'Pengecekan versi NPM selesai!', summaryText, 4, elapsed);
            } catch (err) {
              clearTimerKey(timerKey);
              renderNpmBanner('error', 100, 'Gagal mengecek versi NPM', err.message, stepIdx, elapsed);
            } finally {
              npmChecking = false;
              if (btnCheckNpm) {
                btnCheckNpm.classList.remove('disabled');
                btnCheckNpm.innerHTML = origBtnHtml;
              }
            }
          }

          if (btnCheckNpm) {
            btnCheckNpm.addEventListener('click', function(e) {
              e.preventDefault();
              runNpmCheckAnimation();
            });
          }
          if (AUTO_CHECK_NPM) {
            setTimeout(runNpmCheckAnimation, 150);
          }

          // =================================================================
          // 2. ANIMASI PROSES CEK AI (STEPPER 4 TAHAP + TIMER + BATCH BAR)
          // =================================================================
          const AI_STEPS = [
            'Pindai file proyek',
            'Analisis breaking changes',
            'Evaluasi AI aplikasi',
            'Susun diff Sebelum/Sesudah'
          ];

          function renderAiLoadingCard(cardId, pkgName, curVer, latVer, activeStepIdx, elapsedSec) {
            const pct = Math.min(92, (activeStepIdx + 1) * 22 + Math.min(12, elapsedSec));
            const stepsHtml = AI_STEPS.map(function(label, idx) {
              let sc = 'sys-step-chip is-ai';
              if (idx < activeStepIdx) sc += ' is-done';
              else if (idx === activeStepIdx) sc += ' is-active';
              return '<span class="' + sc + '">' + (idx + 1) + '. ' + esc(label) + '</span>';
            }).join('');

            const el = document.getElementById(cardId);
            const html =
              '<div id="' + cardId + '" class="sys-scan-banner is-ai mx-0 mb-3">' +
                '<div class="d-flex align-items-center justify-content-between flex-wrap gap-2">' +
                  '<div class="d-flex align-items-center gap-3">' +
                    '<div class="sys-orb is-ai"><i class="fas fa-robot"></i></div>' +
                    '<div>' +
                      '<div class="fw-bold" style="font-size:14px;">' +
                        'AI sedang mengaudit <code>' + esc(pkgName) + '</code> (' + esc(curVer) + ' &rarr; ' + esc(latVer) + ')' +
                        ' <span class="sys-dots"><span></span><span></span><span></span></span>' +
                      '</div>' +
                      '<div class="small text-muted">Tahap aktif: ' + esc(AI_STEPS[activeStepIdx] || AI_STEPS[0]) + '</div>' +
                    '</div>' +
                  '</div>' +
                  '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsedSec) + '</span>' +
                '</div>' +
                '<div class="sys-progress">' +
                  '<div class="sys-progress-bar is-ai" style="width:' + pct + '%;"></div>' +
                '</div>' +
                '<div class="sys-steps">' + stepsHtml + '</div>' +
              '</div>';

            if (el) el.outerHTML = html;
            return html;
          }

          function renderBatchProgress(batchState, doneCount, totalCount, currentPkg, elapsedSec) {
            if (!batchBox) return;
            const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
            const chipsHtml = batchState.map(function(item) {
              let sc = 'sys-step-chip is-ai';
              let icon = '';
              if (item.state === 'running') {
                sc += ' is-active';
                icon = '<i class="fas fa-spinner fa-spin me-1"></i>';
              } else if (item.state === 'AMAN') {
                sc += ' is-done';
                icon = '<i class="fas fa-check me-1"></i>';
              } else if (item.state === 'ERROR' || item.state === 'BERISIKO_TINGGI') {
                sc += ' is-error';
                icon = '<i class="fas fa-exclamation-triangle me-1"></i>';
              } else if (item.state === 'DONE') {
                sc += ' is-active';
                icon = '<i class="fas fa-wrench me-1"></i>';
              }
              return '<span class="' + sc + '">' + icon + esc(item.name) + '</span>';
            }).join('');

            const isFinished = doneCount >= totalCount && totalCount > 0;
            batchBox.classList.remove('d-none');
            batchBox.innerHTML =
              '<div class="sys-scan-banner ' + (isFinished ? 'is-done' : 'is-ai') + ' mb-0">' +
                '<div class="d-flex justify-content-between align-items-center flex-wrap gap-2">' +
                  '<div class="fw-bold small">' +
                    (isFinished
                      ? '<i class="fas fa-check-circle text-success me-1"></i> Audit Massal Selesai: ' + doneCount + '/' + totalCount + ' paket'
                      : '<i class="fas fa-robot text-warning me-1"></i> Audit Massal AI: ' + doneCount + '/' + totalCount + ' paket — sedang mengecek <code>' + esc(currentPkg) + '</code> (' + pct + '%)') +
                  '</div>' +
                  '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsedSec) + '</span>' +
                '</div>' +
                '<div class="sys-progress">' +
                  '<div class="sys-progress-bar ' + (isFinished ? 'is-done' : 'is-ai') + '" style="width:' + (isFinished ? 100 : Math.max(8, pct)) + '%;"></div>' +
                '</div>' +
                '<div class="sys-steps">' + chipsHtml + '</div>' +
              '</div>';
          }

          function renderCodeDiffsHtml(pkgName, curVer, latVer, comparisons) {
            if (!Array.isArray(comparisons) || comparisons.length === 0) return '';
            return (
              '<div class="mt-3">' +
                '<div class="fw-bold small mb-2 text-primary">' +
                  '<i class="fas fa-columns me-1"></i> Bagian Script yang Perlu Disesuaikan (Tampilan Sebelum vs Sesudah):' +
                '</div>' +
                comparisons.map(function(c, idx) {
                  return (
                    '<div class="border rounded mb-3 bg-white shadow-sm">' +
                      '<div class="px-3 py-2 bg-light border-bottom d-flex justify-content-between align-items-center flex-wrap gap-2">' +
                        '<div>' +
                          '<span class="badge bg-dark me-1">#' + (idx + 1) + '</span> ' +
                          '<code>' + esc(c.file) + '</code> ' +
                          '<span class="small text-muted">(' + esc(c.lines || 'baris terdampak') + ')</span> — ' +
                          '<span class="small fw-bold">' + esc(c.reason || '') + '</span>' +
                        '</div>' +
                        '<button type="button" class="btn btn-sm btn-success fw-bold py-0 px-2 btn-run-adapt" ' +
                          'data-pkg="' + esc(pkgName) + '" data-cur="' + esc(curVer) + '" data-lat="' + esc(latVer) + '" ' +
                          'data-file="' + esc(c.file) + '" data-detail="' + esc(c.reason || '') + '">' +
                          '<i class="fas fa-magic me-1"></i> Buka Editor File Lengkap &amp; Terapkan (Auto-Backup)' +
                        '</button>' +
                      '</div>' +
                      '<div class="row g-0">' +
                        '<div class="col-md-6 border-end p-2" style="background:#fff5f5;">' +
                          '<div class="small fw-bold text-danger mb-1"><i class="fas fa-minus-circle me-1"></i> SEBELUM (Script Lama)</div>' +
                          '<pre class="mb-0 p-2 rounded" style="font-size:11.5px;background:#2b1d1e;color:#f8d7da;max-height:260px;overflow:auto;"><code>' + esc(c.beforeCode || '(tidak ada potongan kode)') + '</code></pre>' +
                        '</div>' +
                        '<div class="col-md-6 p-2" style="background:#f3fff6;">' +
                          '<div class="small fw-bold text-success mb-1"><i class="fas fa-plus-circle me-1"></i> SESUDAH (Script Penyesuaian)</div>' +
                          '<pre class="mb-0 p-2 rounded" style="font-size:11.5px;background:#16261d;color:#d4edda;max-height:260px;overflow:auto;"><code>' + esc(c.afterCode || '(tidak ada potongan kode)') + '</code></pre>' +
                        '</div>' +
                      '</div>' +
                    '</div>'
                  );
                }).join('') +
              '</div>'
            );
          }

          async function runSingleAudit(pkgName, curVer, latVer, appendMode) {
            panel.classList.remove('d-none');
            const key = safeId(pkgName);
            const cardId = 'audit_' + key;
            const rowEl = document.getElementById('pkg_row_' + key);
            const rowBtn = rowEl ? rowEl.querySelector('.btn-ai-audit') : null;
            const miniStatus = rowEl ? rowEl.querySelector('.pkg-ai-mini-status') : null;

            if (!appendMode && batchBox) batchBox.classList.add('d-none');
            if (rowEl) rowEl.classList.add('sys-row-scanning');
            if (rowBtn) {
              rowBtn.disabled = true;
              rowBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Audit...';
            }

            const initialHtml = renderAiLoadingCard(cardId, pkgName, curVer, latVer, 0, 0);
            if (appendMode) {
              if (!document.getElementById(cardId)) panelBody.insertAdjacentHTML('beforeend', initialHtml);
            } else {
              panelBody.innerHTML = initialHtml;
              panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }

            let elapsed = 0;
            let stepIdx = 0;
            clearTimerKey(cardId);
            activeTimers[cardId] = setInterval(function() {
              elapsed++;
              stepIdx = elapsed < 2 ? 0 : (elapsed < 5 ? 1 : (elapsed < 10 ? 2 : 3));
              renderAiLoadingCard(cardId, pkgName, curVer, latVer, stepIdx, elapsed);
            }, 1000);

            try {
              const data = await postJsonSafe(BASE + '/admin/system-update/ai-audit?_csrf=' + encodeURIComponent(CSRF), {
                pkgName,
                currentVersion: curVer,
                latestVersion: latVer
              });
              const r = data.result;
              auditCacheByPkg[pkgName] = r;

              const badgeCls = r.safetyStatus === 'AMAN'
                ? 'success'
                : (r.safetyStatus === 'BERISIKO_TINGGI' ? 'danger' : 'warning text-dark');

              const bcHtml = (r.breakingChanges || []).length
                ? '<ul class="small mb-2">' + r.breakingChanges.map(function(b) { return '<li>' + esc(b) + '</li>'; }).join('') + '</ul>'
                : '<p class="small text-muted mb-2">Tidak ada breaking change signifikan yang terdeteksi.</p>';

              const filesHtml = (r.impactedFiles || []).length
                ? '<table class="table table-sm table-bordered mb-0 bg-white"><thead><tr><th>File Terdampak</th><th>Baris</th><th>Info Bagian Terdampak</th><th class="text-end">Penyesuaian Script</th></tr></thead><tbody>' +
                  r.impactedFiles.map(function(f) {
                    const btnAdapt = f.needsCodeChange
                      ? '<button type="button" class="btn btn-sm btn-success py-0 px-2 btn-run-adapt" data-pkg="' + esc(pkgName) + '" data-cur="' + esc(curVer) + '" data-lat="' + esc(latVer) + '" data-file="' + esc(f.file) + '" data-detail="' + esc(f.impactDetail) + '"><i class="fas fa-columns"></i> Sesuaikan Script</button>'
                      : '<span class="badge bg-secondary">Tidak perlu ubah kode</span>';
                    return '<tr><td><code>' + esc(f.file) + '</code></td><td class="small">' + esc(f.lines || '-') + '</td><td class="small">' + esc(f.impactDetail) + '</td><td class="text-end text-nowrap">' + btnAdapt + '</td></tr>';
                  }).join('') + '</tbody></table>'
                : '<div class="small text-success"><i class="fas fa-check-circle me-1"></i> Tidak ada file aplikasi yang perlu diubah.</div>';

              const diffSectionsHtml = renderCodeDiffsHtml(pkgName, curVer, latVer, r.codeComparisons);

              clearTimerKey(cardId);
              const targetEl = document.getElementById(cardId);
              if (targetEl) {
                targetEl.outerHTML =
                  '<div id="' + cardId + '" class="border rounded p-3 mb-3 bg-white shadow-sm sys-fade-card">' +
                    '<div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">' +
                      '<h6 class="mb-0 fw-bold"><code>' + esc(r.pkgName) + '</code> (' + esc(r.currentVersion) + ' &rarr; ' + esc(r.latestVersion) + ') <span class="badge bg-' + badgeCls + ' ms-1">' + esc(r.safetyStatus) + '</span></h6>' +
                      '<small class="text-muted">AI: ' + esc(r.aiProvider) + ' &bull; ' + formatTimer(elapsed) + '</small>' +
                    '</div>' +
                    '<p class="mb-2 small">' + esc(r.summary) + '</p>' +
                    '<div class="fw-bold small">Perubahan / Breaking Changes:</div>' + bcHtml +
                    '<div class="fw-bold small mb-1">File Aplikasi yang Terdampak (' + esc(r.detectedFilesCount ?? (r.impactedFiles || []).length) + ' file terdeteksi):</div>' + filesHtml +
                    diffSectionsHtml +
                  '</div>';
              }

              if (miniStatus) {
                miniStatus.innerHTML = ' <span class="badge bg-' + badgeCls + ' ms-1">AI: ' + esc(r.safetyStatus) + '</span>';
              }
              return r.safetyStatus || 'DONE';
            } catch (err) {
              clearTimerKey(cardId);
              const targetEl = document.getElementById(cardId);
              if (targetEl) {
                targetEl.outerHTML =
                  '<div id="' + cardId + '" class="sys-scan-banner is-error mx-0 mb-3">' +
                    '<i class="fas fa-exclamation-triangle text-danger me-1"></i> Gagal audit <b>' + esc(pkgName) + '</b>: ' + esc(err.message) +
                  '</div>';
              }
              if (miniStatus) {
                miniStatus.innerHTML = ' <span class="badge bg-danger ms-1">AI: Gagal</span>';
              }
              return 'ERROR';
            } finally {
              clearTimerKey(cardId);
              if (rowEl) rowEl.classList.remove('sys-row-scanning');
              if (rowBtn) {
                rowBtn.disabled = false;
                rowBtn.innerHTML = '<i class="fas fa-robot"></i> Cek AI';
              }
            }
          }

          // Event delegation di tbody agar tombol hasil refresh NPM tetap berfungsi
          if (tbody) {
            tbody.addEventListener('click', async function(e) {
              const aiBtn = e.target.closest('.btn-ai-audit');
              if (aiBtn) {
                runSingleAudit(aiBtn.dataset.pkg, aiBtn.dataset.cur, aiBtn.dataset.lat, false);
                return;
              }

              const updBtn = e.target.closest('.btn-pkg-update');
              if (updBtn) {
                const pkgName = updBtn.dataset.pkg;
                const hasOverride = updBtn.dataset.hasOverride === '1';
                const confirmMsg =
                  'Jalankan npm install ' + pkgName + '@latest?' +
                  (hasOverride
                    ? '\\n\\nCatatan: Paket ini memiliki atau dirujuk oleh aturan "overrides" di package.json. Pastikan cek ulang overrides dan npm audit setelah update.'
                    : '') +
                  '\\nServer perlu di-restart setelah selesai.';
                if (!confirm(confirmMsg)) return;
                const origHtml = updBtn.innerHTML;
                updBtn.disabled = true;
                updBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Mengupdate...';
                try {
                  const data = await postJsonSafe(BASE + '/admin/system-update/package?_csrf=' + encodeURIComponent(CSRF), {
                    package_name: pkgName
                  });
                  alert(data.message);
                  window.location.href = BASE + '/admin/system-update?check_npm=1';
                } catch (err) {
                  alert('Error: ' + err.message);
                  updBtn.disabled = false;
                  updBtn.innerHTML = origHtml;
                }
              }
            });
          }

          // Audit Massal Semua Paket dengan Animasi Batch Progress
          if (btnAuditAll) {
            btnAuditAll.addEventListener('click', async function() {
              if (!OUTDATED.length) {
                alert('Tidak ada paket dengan update tersedia. Klik Cek Versi Terbaru di NPM terlebih dahulu.');
                return;
              }
              const origAllHtml = btnAuditAll.innerHTML;
              btnAuditAll.disabled = true;
              btnAuditAll.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i> Mengaudit ' + OUTDATED.length + ' Paket...';

              panelBody.innerHTML = '';
              panel.classList.remove('d-none');
              panel.scrollIntoView({ behavior: 'smooth', block: 'start' });

              const batchState = OUTDATED.map(function(item) {
                return { name: item.name, state: 'pending' };
              });
              let totalElapsed = 0;
              let doneCount = 0;
              let currentName = OUTDATED[0].name;

              clearTimerKey('__ai_batch__');
              renderBatchProgress(batchState, doneCount, OUTDATED.length, currentName, totalElapsed);
              activeTimers['__ai_batch__'] = setInterval(function() {
                totalElapsed++;
                renderBatchProgress(batchState, doneCount, OUTDATED.length, currentName, totalElapsed);
              }, 1000);

              try {
                for (let i = 0; i < OUTDATED.length; i++) {
                  const item = OUTDATED[i];
                  currentName = item.name;
                  batchState[i].state = 'running';
                  renderBatchProgress(batchState, doneCount, OUTDATED.length, currentName, totalElapsed);

                  const statusResult = await runSingleAudit(item.name, item.cur, item.lat, true);
                  batchState[i].state = statusResult === 'AMAN'
                    ? 'AMAN'
                    : (statusResult === 'ERROR' || statusResult === 'BERISIKO_TINGGI' ? statusResult : 'DONE');
                  doneCount++;
                  renderBatchProgress(batchState, doneCount, OUTDATED.length, currentName, totalElapsed);
                }
              } finally {
                clearTimerKey('__ai_batch__');
                renderBatchProgress(batchState, doneCount, OUTDATED.length, '', totalElapsed);
                btnAuditAll.disabled = OUTDATED.length === 0;
                btnAuditAll.innerHTML = origAllHtml;
              }
            });
          }

          if (btnHotReload) {
            btnHotReload.addEventListener('click', async function() {
              if (!confirm('Muat ulang seluruh file JS (inc/, modules/, routes/) sekarang tanpa memutus WhatsApp?')) return;
              const origHtml = btnHotReload.innerHTML;
              btnHotReload.disabled = true;
              btnHotReload.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i> Reloading...';
              try {
                const data = await postJsonSafe(BASE + '/admin/system-update/hot-reload?_csrf=' + encodeURIComponent(CSRF), {});
                alert(data.message);
                window.location.reload();
              } catch (err) {
                alert('Error: ' + err.message);
                btnHotReload.disabled = false;
                btnHotReload.innerHTML = origHtml;
              }
            });
          }

          panelBody.addEventListener('click', async function(e) {
            const btn = e.target.closest('.btn-run-adapt');
            if (!btn) return;
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Menyiapkan Editor...';

            try {
              const pkgName = btn.dataset.pkg;
              const targetFile = btn.dataset.file;
              const cachedAudit = auditCacheByPkg[pkgName] || {};

              const rawDiffList =
                (Array.isArray(cachedAudit.codeComparisons) && cachedAudit.codeComparisons.length
                  ? cachedAudit.codeComparisons
                  : null) ||
                cachedAudit.codeChanges ||
                cachedAudit.diffs ||
                cachedAudit.snippets ||
                cachedAudit.patches ||
                [];

              const replacements = rawDiffList
                .filter(function(item) { return !item.file || item.file === targetFile; })
                .map(function(item) {
                  return {
                    before: item.beforeCode || item.before || item.oldCode || item.search || '',
                    after: item.afterCode || item.after || item.newCode || item.replace || ''
                  };
                })
                .filter(function(item) { return item.before.trim() && item.after.trim(); });

              const data = await postJsonSafe(BASE + '/admin/system-update/ai-adapt?_csrf=' + encodeURIComponent(CSRF), {
                pkgName,
                currentVersion: btn.dataset.cur,
                latestVersion: btn.dataset.lat,
                targetFile,
                impactDetail: btn.dataset.detail,
                replacements
              });

              document.getElementById('aiAdaptTargetFile').value = data.result.targetFile;
              document.getElementById('aiScriptModalTitle').innerHTML =
                '<i class="fas fa-columns me-1"></i> Penyesuaian Script: <code>' + esc(data.result.targetFile) + '</code>';
              const origArea = document.getElementById('aiOriginalCodeArea');
              if (origArea) origArea.value = data.result.originalCode || '';
              document.getElementById('aiAdaptedCodeArea').value = data.result.adaptedCode || '';
              document.getElementById('aiAdaptMeta').textContent =
                data.result.aiProvider + ' | Baris: ' + data.result.originalLines + ' -> ' + data.result.adaptedLines + ' (Sintaks Valid)';
              scriptBox.classList.remove('d-none');
              scriptBox.scrollIntoView({ behavior: 'smooth' });
            } catch (err) {
              alert('Gagal generate penyesuaian script: ' + err.message);
            } finally {
              btn.disabled = false;
              btn.innerHTML = origHtml;
            }
          });

// =================================================================
          // 3. CEK KEAMANAN DEPENDENSI (NPM AUDIT --JSON)
          // =================================================================
          let npmAuditing = false;
          if (btnNpmAudit && auditBox) {
            btnNpmAudit.addEventListener('click', async function() {
              if (npmAuditing) return;
              npmAuditing = true;
              const timerKey = '__npm_audit__';
              clearTimerKey(timerKey);
              const origHtml = btnNpmAudit.innerHTML;
              btnNpmAudit.disabled = true;
              btnNpmAudit.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i> Mengaudit...';

              let elapsed = 0;
              function renderLoadingAudit() {
                auditBox.classList.remove('d-none');
                auditBox.innerHTML =
                  '<div class="sys-scan-banner">' +
                    '<div class="d-flex align-items-center justify-content-between flex-wrap gap-2">' +
                      '<div class="d-flex align-items-center gap-3">' +
                        '<div class="sys-orb"><i class="fas fa-shield-alt"></i></div>' +
                        '<div>' +
                          '<div class="fw-bold" style="font-size:14px;">Menjalankan <code>npm audit --json</code> <span class="sys-dots"><span></span><span></span><span></span></span></div>' +
                          '<div class="small text-muted">Memindai kerentanan paket langsung dan nested dependency...</div>' +
                        '</div>' +
                      '</div>' +
                      '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsed) + '</span>' +
                    '</div>' +
                    '<div class="sys-progress"><div class="sys-progress-bar" style="width:' + Math.min(90, 20 + elapsed * 12) + '%;"></div></div>' +
                  '</div>';
              }
              renderLoadingAudit();
              activeTimers[timerKey] = setInterval(function() {
                elapsed++;
                renderLoadingAudit();
              }, 1000);

              try {
                const data = await postJsonSafe(BASE + '/admin/system-update/npm-audit?_csrf=' + encodeURIComponent(CSRF), {});
                clearTimerKey(timerKey);
                const a = data.audit || {};
                const c = a.counts || {};
                const total = Number(c.total || 0);

                if (total === 0) {
                  auditBox.innerHTML =
                    '<div class="sys-scan-banner is-done">' +
                      '<div class="d-flex align-items-center justify-content-between flex-wrap gap-2">' +
                        '<div class="d-flex align-items-center gap-3">' +
                          '<div class="sys-orb is-done"><i class="fas fa-check"></i></div>' +
                          '<div>' +
                            '<div class="fw-bold text-success" style="font-size:14px;">NPM Audit Aman — 0 vulnerabilities</div>' +
                            '<div class="small text-muted">Seluruh dependensi (termasuk nested dependency &amp; overrides) bersih. Diperiksa: ' + esc(a.checkedAt || '-') + ' WIB</div>' +
                          '</div>' +
                        '</div>' +
                        '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsed) + '</span>' +
                      '</div>' +
                    '</div>';
                  return;
                }

                const sevBadge = function(sev) {
                  if (sev === 'critical') return 'bg-dark text-white';
                  if (sev === 'high') return 'bg-danger';
                  if (sev === 'moderate') return 'bg-warning text-dark';
                  if (sev === 'low') return 'bg-info text-dark';
                  return 'bg-secondary';
                };

                const rowsHtml = (a.vulnerabilities || []).map(function(item) {
                  const advHtml = Array.isArray(item.advisories) && item.advisories.length
                    ? item.advisories.map(function(adv) {
                        const safeUrl = /^https?:\\/\\//i.test(String(adv.url || '')) ? adv.url : '';
                        const label = esc(adv.title || adv.url || 'Advisory');
                        return safeUrl
                          ? '<div><a href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + label + '</a></div>'
                          : '<div>' + label + '</div>';
                      }).join('')
                    : '<span class="text-muted">Via dependency lain</span>';

                  const fixBadge = item.isBreakingFix
                    ? '<span class="badge bg-danger me-1">Breaking</span>'
                    : '';

                  return '<tr>' +
                    '<td><code>' + esc(item.name) + '</code></td>' +
                    '<td><span class="badge ' + sevBadge(item.severity) + '">' + esc(item.severity) + '</span></td>' +
                    '<td class="small"><code>' + esc(item.range) + '</code></td>' +
                    '<td class="small">' + (item.isDirect ? '<span class="badge bg-primary">Langsung</span>' : '<span class="badge bg-secondary">Nested</span>') + '</td>' +
                    '<td class="small">' + advHtml + '</td>' +
                    '<td class="small">' + fixBadge + esc(item.fixInfo) + '</td>' +
                  '</tr>';
                }).join('');

                const hasBreaking = (a.vulnerabilities || []).some(function(item) { return item.isBreakingFix; });

                auditBox.innerHTML =
                  '<div class="sys-scan-banner is-error">' +
                    '<div class="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-2">' +
                      '<div>' +
                        '<div class="fw-bold text-danger" style="font-size:14px;">' +
                          '<i class="fas fa-exclamation-triangle me-1"></i> Ditemukan ' + esc(total) + ' kerentanan npm audit' +
                        '</div>' +
                        '<div class="small text-muted">' +
                          'Critical: <b>' + esc(c.critical || 0) + '</b> &bull; ' +
                          'High: <b>' + esc(c.high || 0) + '</b> &bull; ' +
                          'Moderate: <b>' + esc(c.moderate || 0) + '</b> &bull; ' +
                          'Low: <b>' + esc(c.low || 0) + '</b> &bull; ' +
                          'Diperiksa: ' + esc(a.checkedAt || '-') + ' WIB' +
                        '</div>' +
                      '</div>' +
                      '<span class="sys-timer"><i class="far fa-clock me-1"></i>' + formatTimer(elapsed) + '</span>' +
                    '</div>' +
                    (hasBreaking
                      ? '<div class="alert alert-warning py-1 px-2 small mb-2"><i class="fas fa-ban me-1"></i> <b>Jangan jalankan <code>npm audit fix --force</code></b> karena terdapat perbaikan berlabel <b>Breaking</b>. Gunakan blok <code>overrides</code> di <code>package.json</code> untuk menaikkan nested dependency secara aman.</div>'
                      : '') +
                    '<div class="table-responsive">' +
                      '<table class="table table-sm table-bordered bg-white mb-0">' +
                        '<thead><tr><th>Paket</th><th>Severity</th><th>Rentang</th><th>Tipe</th><th>Advisory</th><th>Rekomendasi Fix</th></tr></thead>' +
                        '<tbody>' + rowsHtml + '</tbody>' +
                      '</table>' +
                    '</div>' +
                  '</div>';
              } catch (err) {
                clearTimerKey(timerKey);
                auditBox.innerHTML =
                  '<div class="sys-scan-banner is-error">' +
                    '<i class="fas fa-exclamation-triangle text-danger me-1"></i> Gagal menjalankan <code>npm audit</code>: ' + esc(err.message) +
                  '</div>';
              } finally {
                clearTimerKey(timerKey);
                npmAuditing = false;
                btnNpmAudit.disabled = false;
                btnNpmAudit.innerHTML = origHtml;
              }
            });
          }
		  
          document.getElementById('btnApplyAdaptedScript').addEventListener('click', async function() {
            const targetFile = document.getElementById('aiAdaptTargetFile').value;
            const adaptedCode = document.getElementById('aiAdaptedCodeArea').value;
            if (!targetFile || !adaptedCode.trim()) return;
            if (!confirm('Backup file ' + targetFile + ' lama ke folder backups/ terlebih dahulu lalu terapkan script baru sekarang?')) return;

            const btn = this;
            const origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i> Menyimpan...';
            try {
              const data = await postJsonSafe(BASE + '/admin/system-update/ai-apply?_csrf=' + encodeURIComponent(CSRF), {
                targetFile,
                adaptedCode
              });
              alert('Berhasil! File lama dicadangkan ke: ' + data.result.backupRelativePath + (data.result.requiresRestart ? '\\nCatatan: Restart server.js agar perubahan aktif.' : ''));
              scriptBox.classList.add('d-none');
            } catch (err) {
              alert('Gagal menerapkan script: ' + err.message);
            } finally {
              btn.disabled = false;
              btn.innerHTML = origHtml;
            }
          });
        })();
        <\/script>
      `;

      const content = `
        <div class="row g-3 mb-4">
          <div class="col-md-3 col-6">
            <div class="card p-3">
              <div class="small text-muted">Runtime Node.js</div>
              <div class="h5 fw-bold mb-0">${escapeHtml(diag.app.nodeVersion)}</div>
              <small class="text-muted">RAM: ${diag.app.memoryRssMb} MB</small>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="card p-3">
              <div class="small text-muted">WhatsApp Baileys</div>
              <div class="h5 fw-bold mb-0">${escapeHtml(diag.wa.statusLabel)}</div>
              <small class="text-muted">${escapeHtml(diag.wa.number)}</small>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="card p-3">
              <div class="small text-muted">Database MySQL</div>
              <div class="h5 fw-bold mb-1 ${dbSt.dbReady ? 'text-success' : 'text-danger'}">${dbSt.dbReady ? 'Terhubung' : 'Offline'}</div>
              <form method="POST" action="${BASE_PATH}/admin/db/connect">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <button type="submit" class="btn btn-sm btn-outline-primary py-0 px-2">Konek / Ping DB</button>
              </form>
            </div>
          </div>
          <div class="col-md-3 col-6">
            <div class="card p-3">
              <div class="small text-muted">AI &amp; PDF RAG</div>
              <div class="h5 fw-bold mb-0">${diag.aiAndRag.activeProvidersCount} Provider AI</div>
              <small class="text-muted">${diag.aiAndRag.pdfFiles} PDF (${diag.aiAndRag.pdfChunks} chunks)</small>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header d-flex justify-content-between align-items-center flex-wrap gap-2">
            <h6 class="mb-0 fw-bold"><i class="fas fa-cubes me-1"></i> Seluruh Modul Node.js Aplikasi (${(diag.packages || []).length} Paket)</h6>
            <div class="d-flex flex-wrap gap-2">
              <button type="button" id="btnHotReloadJs" class="btn btn-sm btn-success fw-bold">
                <i class="fas fa-bolt me-1"></i> Hot-Reload Semua JS
              </button>
              <button type="button" id="btnAuditAllAi" class="btn btn-sm btn-warning text-dark fw-bold" ${(diag.packages || []).some((p) => p.hasUpdate) ? '' : 'disabled'}>
                <i class="fas fa-robot me-1"></i> Cek Keamanan Semua Update (AI)
              </button>
              <button type="button" id="btnRunNpmAudit" class="btn btn-sm btn-outline-danger fw-bold">
                <i class="fas fa-shield-alt me-1"></i> Cek NPM Audit
              </button>
              <a href="${BASE_PATH}/admin/system-update?check_npm=1" id="btnCheckNpm" class="btn btn-sm btn-info fw-bold">
                <i class="fas fa-cloud-download-alt me-1"></i> Cek Versi Terbaru di NPM
              </a>
            </div>
          </div>
          <div id="npmScanProgressBox" class="d-none"></div>
          <div id="npmAuditResultBox" class="d-none"></div>
          <div id="pkgOverridesBar" class="${overridesBarHtml ? '' : 'd-none'} px-3 py-2 bg-light border-bottom small">${overridesBarHtml}</div>
          <div class="card-body table-responsive p-0">
            <table class="table table-hover table-sm mb-0">
              <thead>
                <tr>
                  <th>Nama Paket Node</th>
                  <th>Target package.json</th>
                  <th>Versi Terpasang</th>
                  <th>Versi Terbaru (NPM)</th>
                  <th>Status</th>
                  <th class="text-end">Aksi</th>
                </tr>
              </thead>
              <tbody id="pkgTableBody">${pkgRowsHtml}</tbody>
            </table>
          </div>
          <div class="card-footer small text-muted" id="pkgCheckedAt">
            Terakhir diperiksa: ${escapeHtml(diag.checkedAt)} WIB
          </div>
        </div>

        ${aiPanelHtml}
      `;

      return renderPage(req, res, {
        pageTitle: 'System Update & Audit Modul Aplikasi',
        activeMenu: 'system-update',
        csrfToken,
        flash,
        bodyHtml: content
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat System Update: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/check-npm`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof runFullSystemDiagnostics !== 'function') {
        throw new Error('Modul modules/system_diagnostics.js belum dimuat dengan benar.');
      }
      const dbSt = safeDbInfo();
      const waSt = typeof getWaState === 'function' ? getWaState() : {};
      const diag = await runFullSystemDiagnostics({
        db: dbSt.dbReady ? db : null,
        waState: waSt,
        getChatbot: ctx.getChatbot,
        getGeminiRag: ctx.getGeminiRag,
        checkRegistry: true,
        checkNpm: true,
        dirs: {
          UPLOADS_DIR: ctx.UPLOADS_DIR,
          LOG_DIR: ctx.LOG_DIR,
          PDF_DIR: ctx.PDF_DIR
        }
      });
      return res.json({
        ok: true,
        checkedAt: diag.checkedAt || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
        overrides:
          diag.overrides && typeof diag.overrides === 'object' && !Array.isArray(diag.overrides)
            ? diag.overrides
            : {},
        packages: Array.isArray(diag.packages) ? diag.packages : []
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/npm-audit`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof runNpmSecurityAudit !== 'function') {
        throw new Error('Fungsi runNpmSecurityAudit di modules/system_diagnostics.js belum tersedia.');
      }
      const audit = await runNpmSecurityAudit();
      if (!audit.ok) {
        return res.status(500).json({ ok: false, error: audit.error, audit });
      }
      if (typeof logAdminAction === 'function') {
        await logAdminAction(
          req,
          'NPM_AUDIT',
          `Cek npm audit selesai (${audit.counts.total} kerentanan: C=${audit.counts.critical}, H=${audit.counts.high}, M=${audit.counts.moderate}, L=${audit.counts.low})`
        );
      }
      return res.json({ ok: true, audit });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/ai-audit`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof auditPackageUpgradeWithAi !== 'function') {
        throw new Error('Fungsi auditPackageUpgradeWithAi di modules/system_diagnostics.js belum ditambahkan.');
      }
      const { pkgName, currentVersion, latestVersion, providerId } = req.body || {};
      if (!pkgName) return res.status(400).json({ ok: false, error: 'Nama paket wajib diisi.' });

      const result = await auditPackageUpgradeWithAi({
        db,
        getGeminiRag: ctx.getGeminiRag,
        pkgName: String(pkgName).trim(),
        currentVersion: String(currentVersion || '').trim(),
        latestVersion: String(latestVersion || '').trim(),
        providerId
      });
      return res.json({ ok: true, result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

   app.post(`${BASE_PATH}/admin/system-update/hot-reload`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));
    const redirectTarget = `${BASE_PATH}/admin/system-update`;
    try {
      if (typeof hotReloadAllJs !== 'function') {
        throw new Error('Fungsi hotReloadAllJs belum aktif di server.js. Silakan restart server sekali.');
      }
      const result = await hotReloadAllJs();
      const msg = `Hot-Reload selesai: ${result?.clearedCount || 0} file JS dimuat ulang tanpa memutus WhatsApp.`;
      if (typeof logAdminAction === 'function') {
        await logAdminAction(req, 'HOT_RELOAD_JS', msg);
      }
      if (wantsJson) return res.json({ ok: true, message: msg, clearedCount: result?.clearedCount || 0 });
      return redirectWithFlash(req, res, redirectTarget, msg, 'success');
    } catch (err) {
      const errMsg = 'Gagal Hot-Reload JS: ' + err.message;
      if (wantsJson) return res.status(500).json({ ok: false, error: errMsg });
      return redirectWithFlash(req, res, redirectTarget, errMsg, 'danger');
    }
  });
  
app.post(`${BASE_PATH}/admin/system-update/ai-adapt`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      const {
        pkgName,
        currentVersion,
        latestVersion,
        targetFile,
        impactDetail,
        providerId,
        replacements
      } = req.body || {};

      if (!targetFile) {
        return res.status(400).json({ ok: false, error: 'File target wajib diisi.' });
      }

      // 1. Prioritas utama: langsung replace potongan Sebelum -> Sesudah (cepat & bebas error sintaks AI)
      if (Array.isArray(replacements) && replacements.length > 0) {
        if (typeof applyDirectSnippetReplacements !== 'function') {
          throw new Error('Fungsi applyDirectSnippetReplacements di modules/system_diagnostics.js belum ditambahkan.');
        }
        const result = applyDirectSnippetReplacements(String(targetFile).trim(), replacements);
        return res.json({ ok: true, result });
      }

      // 2. Fallback: generate lewat AI jika tidak ada potongan Sebelum -> Sesudah
      if (typeof generateAdaptedScriptWithAi !== 'function') {
        throw new Error('Fungsi generateAdaptedScriptWithAi di modules/system_diagnostics.js belum ditambahkan.');
      }
      if (!pkgName) {
        return res.status(400).json({ ok: false, error: 'Nama paket wajib diisi.' });
      }

      const result = await generateAdaptedScriptWithAi({
        db,
        getGeminiRag: ctx.getGeminiRag,
        pkgName: String(pkgName).trim(),
        currentVersion: String(currentVersion || '').trim(),
        latestVersion: String(latestVersion || '').trim(),
        targetFile: String(targetFile).trim(),
        impactDetail: String(impactDetail || '').trim(),
        providerId
      });
      return res.json({ ok: true, result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/ai-apply`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof applyAdaptedScriptWithBackup !== 'function') {
        throw new Error('Fungsi applyAdaptedScriptWithBackup di modules/system_diagnostics.js belum ditambahkan.');
      }
      const { targetFile, adaptedCode } = req.body || {};
      const result = applyAdaptedScriptWithBackup({ targetFile, adaptedCode });
      if (typeof logAdminAction === 'function') {
        await logAdminAction(req, 'AI_SCRIPT_ADAPT', `Menyesuaikan file ${result.targetFile} (backup: ${result.backupRelativePath})`);
      }
      return res.json({ ok: true, result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/package`, adminSession, onlyAdmin, csrfProtection, (req, res) => {
    const pkgName = String(req.body.package_name || '').trim();
    const redirectTarget = `${BASE_PATH}/admin/system-update`;
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));

    let allowedDeps = {};
    let allowedOverrides = {};
    try {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
      allowedDeps = pkgJson.dependencies || {};
      if (pkgJson.overrides && typeof pkgJson.overrides === 'object' && !Array.isArray(pkgJson.overrides)) {
        allowedOverrides = pkgJson.overrides;
      }
    } catch (err) {
      console.warn('[AdminCore] Gagal membaca package.json:', err.message);
    }
    if (
      !pkgName ||
      !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(pkgName) ||
      !Object.prototype.hasOwnProperty.call(allowedDeps, pkgName)
    ) {
      const errMsg = 'Nama paket tidak valid atau tidak terdaftar di package.json.';
      if (wantsJson) return res.status(400).json({ ok: false, error: errMsg });
      return redirectWithFlash(req, res, redirectTarget, errMsg, 'danger');
    }

    const isWin = process.platform === 'win32';
    const binCmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npm';
    const binArgs = isWin
      ? ['/d', '/s', '/c', 'npm.cmd', 'install', `${pkgName}@latest`, '--no-audit', '--no-fund']
      : ['install', `${pkgName}@latest`, '--no-audit', '--no-fund'];
    const execOpts = {
      cwd: path.join(__dirname, '..'),
      timeout: 120000
    };

    try {
      execFile(
        binCmd,
        binArgs,
        execOpts,
        async (err, stdout, stderr) => {
          try {
            const detail = String(stderr || err?.message || '').trim();
            if (err) {
              const errMsg = `Gagal memperbarui ${pkgName}: ${detail}`;
              if (wantsJson) return res.status(500).json({ ok: false, error: errMsg });
              return redirectWithFlash(req, res, redirectTarget, errMsg, 'danger');
            }

            let msg = `Paket ${pkgName} berhasil diperbarui ke versi terbaru. Silakan restart proses server agar modul baru aktif.`;
            const nestedRefs = findNestedOverrideRefs(pkgName, allowedOverrides);
            if (Object.prototype.hasOwnProperty.call(allowedOverrides, pkgName) || nestedRefs.length > 0) {
              msg += `\nCatatan overrides: Periksa ulang blok "overrides" di package.json${
                nestedRefs.length ? ` (dirujuk oleh: ${nestedRefs.join(', ')})` : ''
              }.`;
            }

            let audit = null;
            if (typeof runNpmSecurityAudit === 'function') {
              audit = await runNpmSecurityAudit(20000);
              if (audit.ok) {
                const c = audit.counts || {};
                msg +=
                  c.total > 0
                    ? `\nPeringatan NPM Audit: Ditemukan ${c.total} kerentanan (Critical: ${c.critical}, High: ${c.high}, Moderate: ${c.moderate}, Low: ${c.low}). Klik "Cek NPM Audit" untuk detail dan jangan langsung jalankan --force.`
                    : '\nNPM Audit: Aman (0 vulnerabilities).';
              }
            }

            if (typeof logAdminAction === 'function') {
              await logAdminAction(req, 'PKG_UPDATE', msg.replace(/\n/g, ' | '));
            }

            const flashType = audit?.ok && audit.counts?.total > 0 ? 'warning' : 'success';
            if (wantsJson) return res.json({ ok: true, message: msg, audit });
            return redirectWithFlash(req, res, redirectTarget, msg, flashType);
          } catch (cbErr) {
            const fallbackMsg = `Paket ${pkgName} selesai diinstal, namun pasca-pemeriksaan gagal: ${cbErr.message}`;
            if (wantsJson) return res.json({ ok: true, message: fallbackMsg });
            return redirectWithFlash(req, res, redirectTarget, fallbackMsg, 'warning');
          }
        }
      );
    } catch (syncErr) {
      const msg = `Gagal menjalankan proses npm (${binCmd}): ${syncErr.message}`;
      if (wantsJson) return res.status(500).json({ ok: false, error: msg });
      return redirectWithFlash(req, res, redirectTarget, msg, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/check`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof checkDependenciesBeforeStart === 'function') await checkDependenciesBeforeStart();
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-update`, 'Pengecekan versi dependensi selesai.');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-update`, 'Gagal cek versi: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/system-update/run`, adminSession, onlyAdmin, csrfProtection, async (req, res) => {
    try {
      if (typeof updateBaileysPackage === 'function') {
        const result = await updateBaileysPackage();
        if (typeof logAdminAction === 'function') await logAdminAction(req, 'SYSTEM_UPDATE', 'Update Baileys dijalankan');
        const msg = typeof result === 'string' ? result : result?.message || 'Pembaruan Baileys selesai dijalankan.';
        return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-update`, msg);
      }
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-update`, 'Fungsi update tidak tersedia.', 'warning');
    } catch (err) {
      return redirectWithFlash(req, res, `${BASE_PATH}/admin/system-update`, 'Gagal update Baileys: ' + err.message, 'danger');
    }
  });
};