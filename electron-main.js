'use strict';

const { app, BrowserWindow, BrowserView, dialog, ipcMain, session, Menu, shell } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const net = require('net');
const mysql = require('mysql2/promise');

let serverProcess = null;
let cmdProcess = null;
let mainWindow = null;
let forceQuit = false;
let dashboardView = null;
let closeConfirmationVisible = false;
let mariadbProcess = null;
let desktopMenuHidden = false;

function getAppRoot() {
  return app.isPackaged ? path.join(process.resourcesPath, 'app') : __dirname;
}

function getDesktopShellTop() {
  return desktopMenuHidden ? 0 : 44;
}

function getRuntimeDir(appRoot) {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'runtime')
    : path.join(appRoot, 'build-runtime');
}

function readEnvFile(envFile) {
  if (!fs.existsSync(envFile)) return new Map();
  return new Map(
    fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
      .filter((line) => line && !line.trimStart().startsWith('#') && line.includes('='))
      .map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
      })
  );
}

function writeEnvEntries(envFile, entries) {
  const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).map((line) => {
    if (!line || line.trimStart().startsWith('#') || !line.includes('=')) return line;
    const separator = line.indexOf('=');
    const key = line.slice(0, separator).trim();
    return entries.has(key) ? `${key}=${entries.get(key)}` : line;
  });
  fs.writeFileSync(envFile, lines.join('\n'), 'utf8');
}

function ensureEnvFile(appRoot) {
  const envDir = app.isPackaged ? app.getPath('userData') : appRoot;
  const envFile = path.join(envDir, '.env');
  const defaultAdminMarker = path.join(envDir, '.desktop-default-admin-applied');
  if (!fs.existsSync(envFile)) {
    const template = path.join(appRoot, '.env.example');
    if (fs.existsSync(template)) {
      fs.mkdirSync(envDir, { recursive: true });
      fs.copyFileSync(template, envFile);
    }
  }
  if (fs.existsSync(envFile)) {
    const entries = readEnvFile(envFile);
    const replacements = new Map();
    for (const key of ['SESSION_SECRET', 'WA_ADMIN_KEY', 'WA_USER_KEY']) {
      const value = String(entries.get(key) || '').trim();
      if (!value || value.startsWith('ganti_dengan_')) {
        replacements.set(key, crypto.randomBytes(32).toString('hex'));
      }
    }
    const adminUsername = String(entries.get('ADMIN_USERNAME') || '').trim();
    if (!adminUsername || adminUsername.startsWith('ganti_dengan_')) {
      replacements.set('ADMIN_USERNAME', 'admin');
    }
    const adminPassword = String(entries.get('ADMIN_PASSWORD') || '').trim();
    const legacyDefaultPassword = app.isPackaged && fs.existsSync(defaultAdminMarker)
      ? fs.readFileSync(defaultAdminMarker, 'utf8').trim()
      : '';
    if (
      !adminPassword ||
      adminPassword.startsWith('ganti_dengan_') ||
      (legacyDefaultPassword && adminPassword === legacyDefaultPassword)
    ) {
      replacements.set('ADMIN_PASSWORD', crypto.randomBytes(24).toString('hex'));
    }
    replacements.set('DB_HOST', '127.0.0.1');
    replacements.set('DB_PORT', '3307');
    replacements.set('DB_USER', 'root');
    // DB_PASS dapat diatur oleh pengguna melalui menu Pengaturan .env.
    replacements.set('DB_NAME', 'wa_api_bulk');
    if (replacements.size) writeEnvEntries(envFile, replacements);
  }
  return envFile;
}

function getMigrationFingerprint(envFile) {
  const entries = readEnvFile(envFile);
  return crypto.createHash('sha256').update(JSON.stringify({
    DB_HOST: entries.get('DB_HOST') || '',
    DB_PORT: entries.get('DB_PORT') || '',
    DB_USER: entries.get('DB_USER') || '',
    DB_NAME: entries.get('DB_NAME') || '',
    ADMIN_USERNAME: entries.get('ADMIN_USERNAME') || '',
    ADMIN_PASSWORD: entries.get('ADMIN_PASSWORD') || ''
  })).digest('hex');
}

function appendStartupLog(message) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const safe = String(message).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  mainWindow.webContents.executeJavaScript(
    `window.appendDesktopLog && window.appendDesktopLog(${JSON.stringify(safe)});`
  ).catch(() => {});
}

function setStartupStatus(message) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(
    `window.setDesktopStatus && window.setDesktopStatus(${JSON.stringify(message)});`
  ).catch(() => {});
}

function waitForServer(url, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      fetch(url).then(resolve).catch(() => {
        if (Date.now() - started >= timeoutMs) return reject(new Error('Server aplikasi tidak berhasil menyala'));
        setTimeout(poll, 500);
      });
    };
    poll();
  });
}

function allowLocalDesktopFrame() {
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['http://127.0.0.1/*'] },
    (details, callback) => {
      const headers = { ...(details.responseHeaders || {}) };
      for (const name of Object.keys(headers)) {
        if (
          name.toLowerCase() === 'x-frame-options' ||
          name.toLowerCase() === 'content-security-policy'
        ) {
          delete headers[name];
        }
      }
      callback({ cancel: false, responseHeaders: headers });
    }
  );
}

function getMariaDBRoot(appRoot) {
  return path.join(getRuntimeDir(appRoot), 'mariadb');
}

function waitForTcpPort(host, port, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const socket = net.connect({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) {
          reject(new Error(`MariaDB tidak siap pada ${host}:${port}`));
          return;
        }
        setTimeout(probe, 500);
      });
    };
    probe();
  });
}

async function configureMariaDBRootPassword(mariadbRoot, envFile) {
  const entries = readEnvFile(envFile);
  const password = String(entries.get('DB_PASS') || '');
  if (!password) return true;

  let connection = null;
  const onMariaDbConnectionError = (error) => {
      appendStartupLog(`[ERROR] Koneksi MariaDB terputus: ${error.message}`);
  };
  try {
    try {
      const initialConnection = await mysql.createConnection({
        host: '127.0.0.1',
        port: 3307,
        user: 'root',
        password: '',
        multipleStatements: false
      });
      initialConnection.on('error', onMariaDbConnectionError);
      connection = initialConnection;
    } catch {
      const configuredConnection = await mysql.createConnection({
        host: '127.0.0.1',
        port: 3307,
        user: 'root',
        password,
        multipleStatements: false
      });
      configuredConnection.on('error', onMariaDbConnectionError);
      connection = configuredConnection;
    }

    await connection.execute("SET PASSWORD FOR 'root'@'localhost' = PASSWORD(?)", [password]);
    await connection.execute("CREATE USER IF NOT EXISTS 'root'@'127.0.0.1'", []);
    await connection.execute("SET PASSWORD FOR 'root'@'127.0.0.1' = PASSWORD(?)", [password]);
    await connection.execute("GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION", []);
    await connection.execute('FLUSH PRIVILEGES', []);
  } catch (error) {
    appendStartupLog('[ERROR] Password MariaDB root tidak dapat diterapkan. Periksa DB_PASS pada file .env.');
    return false;
  } finally {
    if (connection) await connection.end();
  }
  appendStartupLog('[OK] Password MariaDB root diterapkan dari DB_PASS.');
  return true;
}

async function shutdownDesktopServices() {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }

  const appRoot = getAppRoot();
  const mariadbRoot = getMariaDBRoot(appRoot);
  const admin = path.join(mariadbRoot, 'bin', 'mariadb-admin.exe');
  const mysqlAdmin = path.join(mariadbRoot, 'bin', 'mysqladmin.exe');
  const shutdownTool = fs.existsSync(admin) ? admin : mysqlAdmin;
  if (mariadbProcess && !mariadbProcess.killed && fs.existsSync(shutdownTool)) {
    const envFile = app.isPackaged
      ? path.join(app.getPath('userData'), '.env')
      : path.join(appRoot, '.env');
    const password = String(readEnvFile(envFile).get('DB_PASS') || '');
    const args = [
      '-h', '127.0.0.1',
      '-P', '3307',
      '-u', 'root',
      '--protocol=TCP',
      'shutdown'
    ];
    if (password) args.splice(6, 0, `--password=${password}`);
    await new Promise((resolve) => {
      const shutdownProcess = spawn(shutdownTool, args, {
        cwd: mariadbRoot,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore']
      });
      shutdownProcess.on('error', () => resolve(false));
      shutdownProcess.on('exit', () => resolve(true));
      setTimeout(() => resolve(false), 5000);
    });
  }

  await new Promise((resolve) => setTimeout(resolve, 750));
  if (mariadbProcess && !mariadbProcess.killed) mariadbProcess.kill();
  if (cmdProcess && !cmdProcess.killed) cmdProcess.kill();
}

async function startBundledMariaDB(appRoot, envFile) {
  const mariadbRoot = getMariaDBRoot(appRoot);
  const mysqld = path.join(mariadbRoot, 'bin', 'mysqld.exe');
  if (!fs.existsSync(mysqld)) {
    appendStartupLog('[WARN] MariaDB portabel tidak ditemukan pada paket desktop.');
    return false;
  }

  const runtimeData = app.isPackaged
    ? path.join(app.getPath('userData'), 'mariadb-data')
    : path.join(appRoot, '.mariadb-data');
  fs.mkdirSync(runtimeData, { recursive: true });

  const installMarker = path.join(runtimeData, 'initialized.marker');
  if (!fs.existsSync(installMarker)) {
    setStartupStatus('Menginisialisasi MariaDB portabel...');
    appendStartupLog('[START] Inisialisasi data MariaDB portabel pertama kali.');
    const initTool = path.join(mariadbRoot, 'bin', 'mariadb-install-db.exe');
    const initializer = fs.existsSync(initTool)
      ? initTool
      : path.join(mariadbRoot, 'bin', 'mysql_install_db.exe');
    if (!fs.existsSync(initializer)) {
      appendStartupLog('[ERROR] Tool inisialisasi MariaDB tidak ditemukan.');
      return false;
    }
    const initialized = await new Promise((resolve) => {
      const initProcess = spawn(initializer, [
        `--datadir=${runtimeData}`,
        '--silent'
      ], {
        cwd: mariadbRoot,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      initProcess.stdout.on('data', (chunk) => appendStartupLog(chunk.toString()));
      initProcess.stderr.on('data', (chunk) => appendStartupLog(chunk.toString()));
      initProcess.on('error', (error) => {
        appendStartupLog(`[ERROR] MariaDB gagal diinisialisasi: ${error.message}`);
        resolve(false);
      });
      initProcess.on('exit', (code) => resolve(code === 0));
    });
    if (!initialized) return false;
    fs.writeFileSync(installMarker, JSON.stringify({ initializedAt: new Date().toISOString() }), 'utf8');
  }

  setStartupStatus('Menyalakan MariaDB portabel...');
  appendStartupLog('[START] Menjalankan MariaDB pada 127.0.0.1:3307');
  mariadbProcess = spawn(mysqld, [
    '--console',
    `--datadir=${runtimeData}`,
    '--bind-address=127.0.0.1',
    '--port=3307',
    '--character-set-server=utf8mb4',
    '--collation-server=utf8mb4_unicode_ci',
    '--skip-name-resolve'
  ], {
    cwd: mariadbRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mariadbProcess.stdout.on('data', (chunk) => appendStartupLog(chunk.toString()));
  mariadbProcess.stderr.on('data', (chunk) => appendStartupLog(chunk.toString()));
  mariadbProcess.on('error', (error) => appendStartupLog(`[ERROR] MariaDB gagal dijalankan: ${error.message}`));
  mariadbProcess.on('exit', (code) => appendStartupLog(`[MARIADB] MariaDB berhenti dengan kode ${code || 0}.`));

  try {
    await waitForTcpPort('127.0.0.1', 3307, 30000);
    await configureMariaDBRootPassword(mariadbRoot, envFile);
    appendStartupLog('[OK] MariaDB portabel siap pada 127.0.0.1:3307');
    return true;
  } catch (error) {
    appendStartupLog(`[WARN] ${error.message}`);
    return false;
  }
}

async function runInstallerMigration(appRoot, envFile) {
  const markerFile = app.isPackaged
    ? path.join(app.getPath('userData'), 'db-migration-success.json')
    : path.join(appRoot, '.db-migration-success.json');
  const fingerprint = getMigrationFingerprint(envFile);
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  } catch (err) {
    // Marker belum ada atau rusak pada instalasi pertama; migrasi akan dijalankan ulang.
    if (err.code !== 'ENOENT') console.warn('[Desktop] Marker migrasi tidak dapat dibaca:', err.message);
  }
  if (marker?.fingerprint === fingerprint) {
    appendStartupLog('[OK] Migrasi database dilewati: database/tabel sudah berhasil dibuat sebelumnya.');
    setStartupStatus('Database sudah siap. Memulai server...');
    return true;
  }

  setStartupStatus('Memeriksa dan membuat database/tabel MySQL...');
  appendStartupLog(`[START] Migrasi database menggunakan file env: ${envFile}`);
  return new Promise((resolve) => {
    const runtimeDir = getRuntimeDir(appRoot);
    const nodeExe = path.join(runtimeDir, 'node.exe');
    const childEnv = {
      ...process.env,
      ENV_FILE: envFile,
      WA_DESKTOP_USER_DATA: app.getPath('userData'),
      PATH: `${runtimeDir};${process.env.PATH || ''}`
    };
    const migration = spawn(nodeExe, ['install.js', '--migrate-only', '--skip-npm'], {
      cwd: appRoot,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    migration.stdout.on('data', (chunk) => appendStartupLog(chunk.toString()));
    migration.stderr.on('data', (chunk) => appendStartupLog(chunk.toString()));
    migration.on('error', (error) => {
      appendStartupLog(`[ERROR] Migrasi gagal dijalankan: ${error.message}`);
      resolve(false);
    });
    migration.on('exit', (code) => {
      if (code === 0) {
        fs.mkdirSync(path.dirname(markerFile), { recursive: true });
        fs.writeFileSync(markerFile, JSON.stringify({ fingerprint, completedAt: new Date().toISOString() }), 'utf8');
        appendStartupLog('[OK] Database dan tabel aplikasi berhasil dibuat dan ditandai selesai.');
        resolve(true);
      } else {
        appendStartupLog(`[WARN] Migrasi gagal dengan kode ${code}. Server tetap dijalankan dalam mode DB Offline bila memungkinkan.`);
        resolve(false);
      }
    });
  });
}

async function startServer() {
  const appRoot = getAppRoot();
  const envFile = ensureEnvFile(appRoot);
  await startBundledMariaDB(appRoot, envFile);
  await runInstallerMigration(appRoot, envFile);
  setStartupStatus('Memulai server Node.js...');
  appendStartupLog('[START] Menjalankan server.js');

  const runtimeDir = getRuntimeDir(appRoot);
  const nodeExe = path.join(runtimeDir, 'node.exe');
  const childEnv = {
    ...process.env,
    ENV_FILE: envFile,
    WA_DESKTOP_USER_DATA: app.getPath('userData'),
    PATH: `${runtimeDir};${process.env.PATH || ''}`
  };
  serverProcess = spawn(nodeExe, ['server.js'], {
    cwd: appRoot,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stdout.on('data', (chunk) => appendStartupLog(chunk.toString()));
  serverProcess.stderr.on('data', (chunk) => appendStartupLog(chunk.toString()));
  serverProcess.on('error', (error) => appendStartupLog(`[ERROR] Server gagal dijalankan: ${error.message}`));
  serverProcess.on('exit', (code) => appendStartupLog(`[SERVER] Server berhenti dengan kode ${code || 0}.`));
}

function createDesktopShell() {
  const shellHtml = path.join(app.getPath('userData'), 'desktop-shell.html');
  const html = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <style>
    * { box-sizing: border-box; }
    body { margin:0; font-family:Segoe UI,Arial,sans-serif; background:#0b1117; color:#dbe7ef; overflow:hidden; }
    .tabs { height:44px; display:flex; align-items:center; gap:6px; padding:6px 8px; background:#111a22; border-bottom:1px solid #294150; overflow:hidden; transition:height .18s ease,padding .18s ease,border-width .18s ease; }
    .tab { height:32px; border:1px solid #294150; border-radius:6px; background:#17232d; color:#b9c8d3; padding:0 14px; cursor:pointer; font-weight:600; }
    .tab.active { background:#1f75cc; color:white; border-color:#1f75cc; }
    .views { height:calc(100vh - 44px); position:relative; }
    body.menu-hidden .views { height:100vh; }
    .view { display:none; width:100%; height:100%; }
    .view.active { display:block; }
    #dashboard-loading { position:absolute; inset:0; z-index:5; display:flex; flex-direction:column; align-items:center; justify-content:center;
      background:linear-gradient(135deg,#09131e,#102a43); color:#f8fbff; transition:opacity .35s ease; }
    #dashboard-loading.hidden { opacity:0; pointer-events:none; }
    .bot-loader { width:112px; height:112px; position:relative; filter:drop-shadow(0 14px 24px rgba(0,0,0,.35)); animation:botFloat 1.8s ease-in-out infinite; }
    .bot-loader svg { width:100%; height:100%; }
    .bot-loader-ring { position:absolute; inset:-12px; border:3px solid rgba(78,194,255,.18); border-top-color:#4ec2ff; border-radius:50%; animation:spin 1.1s linear infinite; }
    .loading-title { margin-top:18px; font-size:20px; font-weight:700; letter-spacing:.2px; }
    .loading-subtitle { margin-top:6px; font-size:13px; color:#b9d7ee; }
    .loading-dots { display:flex; gap:6px; margin-top:16px; }
    .loading-dots span { width:8px; height:8px; border-radius:50%; background:#4ec2ff; animation:dots 1s infinite ease-in-out; }
    .loading-dots span:nth-child(2) { animation-delay:.15s; }
    .loading-dots span:nth-child(3) { animation-delay:.30s; }
    @keyframes spin { to { transform:rotate(360deg); } }
    @keyframes botFloat { 50% { transform:translateY(-7px); } }
    @keyframes dots { 0%,80%,100% { opacity:.25; transform:scale(.75); } 40% { opacity:1; transform:scale(1); } }
    .log-panel { height:100%; background:#0b1117; padding:16px; }
    #status { height:28px; color:#ffc107; font-weight:600; }
    #log { height:calc(100% - 28px); overflow:auto; white-space:pre-wrap; background:#070b0f; border:1px solid #294150;
      border-radius:6px; padding:12px; font:12px Consolas,monospace; }
    .cmd-panel { height:100%; display:flex; flex-direction:column; background:#050505; }
    #cmd-output { flex:1; overflow:auto; white-space:pre-wrap; padding:12px; font:13px Consolas,monospace; color:#ddd; }
    .cmd-input { display:flex; border-top:1px solid #333; }
    #prompt { width:38px; text-align:right; padding:9px 4px; color:#7ee787; font:13px Consolas,monospace; }
    #cmd-text { flex:1; border:0; outline:0; background:#050505; color:white; padding:9px 8px; font:13px Consolas,monospace; }
    .env-panel { height:100%; padding:18px; background:#f5f7fa; color:#17212b; }
    .env-toolbar { display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; }
    .env-toolbar h2 { margin:0; font-size:18px; }
    #env-editor { width:100%; height:calc(100% - 58px); resize:none; border:1px solid #bcc9d4; border-radius:8px;
      padding:14px; font:13px Consolas,monospace; background:#fff; color:#17212b; }
    .env-save { border:0; border-radius:6px; background:#2563eb; color:#fff; padding:8px 14px; font-weight:700; cursor:pointer; }
    .tab-control { height:32px; border:1px solid #3e5a70; border-radius:6px; background:#203244; color:#dbe7ef; padding:0 10px; cursor:pointer; }
    .tab-controls { margin-left:auto; display:flex; gap:6px; }
    .tabs.autohide.hidden .tab,
    .tabs.autohide.hidden .tab-controls { opacity:0; pointer-events:none; transition:opacity .18s ease; }
    .tabs.autohide .tab,
    .tabs.autohide .tab-controls { transition:opacity .18s ease; }
    .tabs.autohide.hidden { height:0; min-height:0; padding:0 8px; border-bottom-width:0; }
    #tab-show { display:none; position:fixed; z-index:1000; top:8px; right:8px; width:34px; height:34px; border:1px solid #294150; border-radius:7px; background:#17232d; color:#e7f1f8; font-size:22px; line-height:28px; text-align:center; cursor:pointer; box-shadow:0 4px 12px rgba(0,0,0,.35); }
    #tab-show.visible { display:block; }
  </style>
</head>
<body>
  <button id="tab-show" type="button" title="Tampilkan menu" aria-label="Tampilkan menu">⋯</button>
  <div class="tabs">
    <button class="tab active" data-view="dashboard">Dashboard</button>
    <button class="tab" data-view="startup">Log Startup Server</button>
    <button class="tab" data-view="database">MariaDB Manager</button>
    <button class="tab" data-view="env">Pengaturan .env</button>
    <button class="tab" data-view="cmd">CMD / Node.js</button>
    <div class="tab-controls">
      <button id="tab-autohide" class="tab-control" type="button">Auto Hide: Mati</button>
      <button id="restart-server" class="tab-control" type="button">Restart Server</button>
      <button id="shutdown-server" class="tab-control" type="button" style="border-color:#6b2930;background:#4a2025;color:#ffd7d7;">Shutdown Server</button>
    </div>
  </div>
  <div class="views">
    <div id="dashboard" class="view active">
      <div id="dashboard-loading">
        <div class="bot-loader">
          <div class="bot-loader-ring"></div>
          <svg viewBox="0 0 112 112" aria-label="BOT">
            <defs>
              <linearGradient id="botBg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stop-color="#22c55e"/>
                <stop offset="1" stop-color="#0ea5e9"/>
              </linearGradient>
            </defs>
            <circle cx="56" cy="56" r="48" fill="url(#botBg)" opacity=".98"/>
            <rect x="31" y="36" rx="15" width="50" height="42" fill="#fff"/>
            <circle cx="45" cy="55" r="4" fill="#0f172a"/>
            <circle cx="67" cy="55" r="4" fill="#0f172a"/>
            <path d="M43 67c7 7 19 7 26 0" fill="none" stroke="#0f172a" stroke-width="3" stroke-linecap="round"/>
            <path d="M56 36v-8" stroke="#fff" stroke-width="5" stroke-linecap="round"/>
            <circle cx="56" cy="24" r="5" fill="#fff"/>
            <path d="M27 48h-7M92 48h-7" stroke="#fff" stroke-width="5" stroke-linecap="round"/>
          </svg>
        </div>
        <div class="loading-title">Menyiapkan BOT</div>
        <div class="loading-subtitle">Memuat database, server, dan dashboard</div>
        <div class="loading-dots"><span></span><span></span><span></span></div>
      </div>
    </div>
    <div id="startup" class="view">
      <div class="log-panel"><div id="status">Memulai aplikasi desktop...</div><div id="log"></div></div>
    </div>
    <div id="database" class="view">
      <div class="env-panel" style="background:#101820;color:#dbe7ef;">
        <div class="env-toolbar"><h2>MariaDB Manager</h2></div>
        <div style="padding:12px;">Panel MariaDB akan dibuka dalam Chromium setelah login admin.</div>
      </div>
    </div>
    <div id="env" class="view">
      <div class="env-panel">
        <div class="env-toolbar">
          <h2>Pengaturan File .env</h2>
          <div style="display:flex;align-items:center;gap:8px;">
            <label for="mariadb-password" style="font-weight:700;">Password MariaDB</label>
            <input id="mariadb-password" type="password" autocomplete="new-password" style="height:34px;border:1px solid #bcc9d4;border-radius:6px;padding:0 8px;">
            <button id="env-save" class="env-save">Simpan .env</button>
          </div>
        </div>
        <textarea id="env-editor" spellcheck="false"></textarea>
      </div>
    </div>
    <div id="cmd" class="view">
      <div class="cmd-panel">
        <div id="cmd-output">CMD / Node.js siap.\nWorking directory: runtime/mariadb/bin\nGunakan perintah Windows, MariaDB atau node, misalnya: node --version\n</div>
        <div class="cmd-input"><div id="prompt">&gt;</div><input id="cmd-text" autocomplete="off"></div>
      </div>
    </div>
  </div>
  <script>
    window.appendDesktopLog = (text) => { const log=document.getElementById('log'); log.textContent += text.endsWith('\\n') ? text : text+'\\n'; log.scrollTop=log.scrollHeight; };
    window.setDesktopStatus = (text) => { document.getElementById('status').textContent=text; };
    document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((item) => item.classList.remove('active'));
      document.querySelectorAll('.view').forEach((item) => item.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(tab.dataset.view).classList.add('active');
      if (window.desktop && window.desktop.setTab) window.desktop.setTab(tab.dataset.view);
    }));
    const tabsBar=document.querySelector('.tabs');
    const tabAutohide=document.getElementById('tab-autohide');
    let hideTimer=null;
    let autoHide=localStorage.getItem('desktop_tab_autohide')==='1';
    function applyAutohide(){
      tabsBar.classList.toggle('autohide',autoHide);
      tabAutohide.textContent='Auto Hide: '+(autoHide?'Aktif':'Mati');
      if(!autoHide) tabsBar.classList.remove('hidden');
    }
    applyAutohide();
    const tabShow=document.getElementById('tab-show');
    function syncMenuState(){
      const hidden=autoHide && tabsBar.classList.contains('hidden');
      document.body.classList.toggle('menu-hidden',hidden);
      tabShow.classList.toggle('visible',hidden);
      if(window.desktop && window.desktop.setMenuHidden) window.desktop.setMenuHidden(hidden);
    }
    syncMenuState();
    tabAutohide.addEventListener('click',()=>{
      autoHide=!autoHide;
      localStorage.setItem('desktop_tab_autohide',autoHide?'1':'0');
      applyAutohide();
      syncMenuState();
      if(autoHide){
        hideTimer=setTimeout(()=>{tabsBar.classList.add('hidden');syncMenuState();},300);
      }
    });
    tabsBar.addEventListener('mouseenter',()=>{
      if(hideTimer) clearTimeout(hideTimer);
      tabsBar.classList.remove('hidden');
      syncMenuState();
    });
    tabsBar.addEventListener('mouseleave',()=>{
      if(!autoHide) return;
      hideTimer=setTimeout(()=>{tabsBar.classList.add('hidden');syncMenuState();},900);
    });
    tabShow.addEventListener('click',()=>{
      hideTimer && clearTimeout(hideTimer);
      tabsBar.classList.remove('hidden');
      syncMenuState();
    });
    document.getElementById('restart-server').addEventListener('click',async()=>{
      const button=document.getElementById('restart-server');
      button.disabled=true;
      button.textContent='Restarting...';
      try { await window.desktop.restartServer(); window.location.reload(); }
      catch(error){ alert('Gagal restart server: '+error.message); }
      finally { button.disabled=false; button.textContent='Restart Server'; }
    });
    document.getElementById('shutdown-server').addEventListener('click',async()=>{
      if(!confirm('Shutdown Server akan menutup Node.js, MariaDB, dan aplikasi desktop. Lanjutkan?')) return;
      const button=document.getElementById('shutdown-server');
      button.disabled=true;
      button.textContent='Shutting down...';
      try { await window.desktop.shutdownServer(); }
      catch(error){ alert('Gagal shutdown server: '+error.message); button.disabled=false; button.textContent='Shutdown Server'; }
    });
    const dashboardLoading=document.getElementById('dashboard-loading');
    const envEditor=document.getElementById('env-editor');
    const envSave=document.getElementById('env-save');
    const mariadbPassword=document.getElementById('mariadb-password');
    if (window.desktop) {
      window.desktop.getEnvText().then((text) => {
        envEditor.value=text;
        const match=text.match(/^DB_PASS=(.*)$/m);
        if(match) mariadbPassword.value=match[1].replace(/^['"]|['"]$/g,'');
      }).catch(() => {});
    }
    envSave.addEventListener('click', async () => {
      envSave.disabled=true;
      try {
        let text=envEditor.value;
        if(/^DB_PASS=/m.test(text)){
          text=text.replace(/^DB_PASS=.*$/m,'DB_PASS='+mariadbPassword.value);
        } else {
          text=text.replace(/\s*$/,'')+'\\nDB_PASS='+mariadbPassword.value+'\\n';
        }
        envEditor.value=text;
        const result=await window.desktop.saveEnvText(text);
        alert('File .env berhasil disimpan. Restart aplikasi agar seluruh perubahan berlaku.\\n' + result.envFile);
      } catch (error) {
        alert('Gagal menyimpan .env: ' + error.message);
      } finally {
        envSave.disabled=false;
      }
    });
    const input=document.getElementById('cmd-text');
    const output=document.getElementById('cmd-output');
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const command=input.value;
      input.value='';
      if (window.desktop && command) window.desktop.runCommand(command);
    });
    window.desktopOutput = (text) => { output.textContent += text; output.scrollTop=output.scrollHeight; };
  </script>
</body>
</html>`;
  fs.mkdirSync(path.dirname(shellHtml), { recursive: true });
  fs.writeFileSync(shellHtml, html, 'utf8');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    title: 'WA API Bulk Multi Materi',
    icon: path.join(__dirname, 'assets', 'bot-icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(shellHtml);
  mainWindow.on('resize', () => {
    if (!dashboardView) return;
    const bounds = mainWindow.getBounds();
    const shellTop = getDesktopShellTop();
    dashboardView.setBounds({ x: 0, y: shellTop, width: bounds.width, height: bounds.height - shellTop });
  });
  return shellHtml;
}

function startCmdProcess(appRoot) {
  if (cmdProcess && !cmdProcess.killed) return;
  const runtimeDir = getRuntimeDir(appRoot);
  const mariadbBin = path.join(runtimeDir, 'mariadb', 'bin');
  const cmdCwd = fs.existsSync(mariadbBin) ? mariadbBin : runtimeDir;
  const env = { ...process.env, PATH: `${runtimeDir};${mariadbBin};${process.env.PATH || ''}` };
  cmdProcess = spawn('cmd.exe', ['/d', '/k', `cd /d "${cmdCwd}" && set "PATH=${runtimeDir};${mariadbBin};%PATH%"`], {
    cwd: cmdCwd,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const forward = (chunk) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(
        `window.desktopOutput && window.desktopOutput(${JSON.stringify(chunk.toString())});`
      ).catch(() => {});
    }
  };
  cmdProcess.stdout.on('data', forward);
  cmdProcess.stderr.on('data', forward);
  cmdProcess.on('exit', () => { cmdProcess = null; });
}

async function showDashboard(appRoot) {
  const envFile = app.isPackaged ? path.join(app.getPath('userData'), '.env') : path.join(appRoot, '.env');
  const entries = readEnvFile(envFile);
  const port = Number(entries.get('PORT') || 3000);
  const basePath = String(entries.get('BASE_PATH') || '/wa-api').replace(/\/$/, '');
  const loginUrl = `http://127.0.0.1:${port}${basePath}/admin/login`;
  const dashboardUrl = `http://127.0.0.1:${port}${basePath}/admin/dashboard`;
  try {
    setStartupStatus('Menunggu server HTTP siap...');
    await waitForServer(dashboardUrl);
    setStartupStatus('Server siap. Membuka halaman login/dashboard pada tab Chromium.');
    appendStartupLog(`[OK] Dashboard tersedia: ${dashboardUrl}`);
    appendStartupLog(`[OK] Tab Dashboard menggunakan Chromium (Electron WebEngine).`);
    if (!dashboardView) {
      dashboardView = new BrowserView({
        webPreferences: {
          partition: 'persist:wa-api-desktop',
          contextIsolation: true,
          nodeIntegration: false,
          preload: path.join(__dirname, 'electron-preload.js')
        }
      });
      dashboardView.webContents.setWindowOpenHandler(({ url }) => {
        let externalUrl;
        try {
          externalUrl = new URL(url);
        } catch (error) {
          appendStartupLog(`[WARN] Tautan eksternal ditolak karena URL tidak valid: ${error.message}`);
          return { action: 'deny' };
        }

        if (externalUrl.protocol !== 'http:' && externalUrl.protocol !== 'https:') {
          appendStartupLog(`[WARN] Tautan eksternal ditolak karena protokol tidak didukung: ${externalUrl.protocol}`);
          return { action: 'deny' };
        }

        shell.openExternal(externalUrl.href).catch((error) => {
          appendStartupLog(`[ERROR] Gagal membuka tautan di browser default: ${error.message}`);
        });
        return { action: 'deny' };
      });
      dashboardView.webContents.on('did-finish-load', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.setBrowserView(dashboardView);
        const bounds = mainWindow.getBounds();
        const shellTop = getDesktopShellTop();
        dashboardView.setBounds({ x: 0, y: shellTop, width: bounds.width, height: bounds.height - shellTop });
        dashboardView.setAutoResize({ width: true, height: true });
        dashboardView.webContents.executeJavaScript(`
          (() => {
            if (!document.getElementById('electron-menu-show')) {
              const style=document.createElement('style');
              style.textContent='#electron-menu-show{position:fixed;z-index:2147483647;top:8px;right:8px;width:34px;height:34px;border:1px solid #294150;border-radius:7px;background:#17232d;color:#e7f1f8;font-size:22px;line-height:28px;text-align:center;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.35)}';
              document.head.appendChild(style);
              const button=document.createElement('button');
              button.id='electron-menu-show';
              button.type='button';
              button.title='Tampilkan menu';
              button.setAttribute('aria-label','Tampilkan menu');
              button.textContent='⋯';
              button.addEventListener('click',()=>window.desktop?.showMenu?.());
              document.body.appendChild(button);
            }
            document.getElementById('electron-menu-show').style.display=${desktopMenuHidden?'\"block\"':'\"none\"'};
          })();
        `).catch(() => {});
        mainWindow.webContents.executeJavaScript(
          `document.getElementById('dashboard-loading')?.classList.add('hidden');`
        ).catch(() => {});
        setStartupStatus('Halaman login/dashboard siap.');
      });
    }
    await dashboardView.webContents.loadURL(loginUrl);
  } catch (error) {
    setStartupStatus('Server tidak berhasil dimuat.');
    appendStartupLog(`[ERROR] ${error.message}`);
  }
}

app.whenReady().then(async () => {
  const appRoot = getAppRoot();
  app.setAppUserModelId('id.projectandi.wa-api-bulk');
  Menu.setApplicationMenu(null);
  allowLocalDesktopFrame();
  createDesktopShell();
  startCmdProcess(appRoot);
  await startServer();
  await showDashboard(appRoot);
});

ipcMain.handle('cmd:run', async (_event, command) => {
  if (!cmdProcess || cmdProcess.killed) startCmdProcess(getAppRoot());
  if (cmdProcess?.stdin) cmdProcess.stdin.write(`${String(command || '')}\r\n`);
  return true;
});

ipcMain.handle('env:get', async () => {
  const envFile = app.isPackaged
    ? path.join(app.getPath('userData'), '.env')
    : path.join(getAppRoot(), '.env');
  if (!fs.existsSync(envFile)) ensureEnvFile(getAppRoot());
  return fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
});

ipcMain.handle('env:set', async (_event, text) => {
  if (typeof text !== 'string') throw new Error('Isi .env tidak valid.');
  const envFile = app.isPackaged
    ? path.join(app.getPath('userData'), '.env')
    : path.join(getAppRoot(), '.env');
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.writeFileSync(envFile, text.replace(/\r\n/g, '\n'), 'utf8');
  if (mariadbProcess && !mariadbProcess.killed) {
    await configureMariaDBRootPassword(getMariaDBRoot(getAppRoot()), envFile);
  }
  appendStartupLog(`[ENV] File konfigurasi diperbarui: ${envFile}`);
  return { ok: true, envFile };
});

ipcMain.handle('server:restart', async () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
  await new Promise((resolve) => setTimeout(resolve, 750));
  const appRoot = getAppRoot();
  const envFile = app.isPackaged
    ? path.join(app.getPath('userData'), '.env')
    : path.join(appRoot, '.env');
  const runtimeDir = getRuntimeDir(appRoot);
  const nodeExe = path.join(runtimeDir, 'node.exe');
  serverProcess = spawn(nodeExe, ['server.js'], {
    cwd: appRoot,
    env: {
      ...process.env,
      ENV_FILE: envFile,
      WA_DESKTOP_USER_DATA: app.getPath('userData'),
      PATH: `${runtimeDir};${process.env.PATH || ''}`
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stdout.on('data', (chunk) => appendStartupLog(chunk.toString()));
  serverProcess.stderr.on('data', (chunk) => appendStartupLog(chunk.toString()));
  return { ok: true };
});

ipcMain.handle('server:shutdown', async () => {
  forceQuit = true;
  await shutdownDesktopServices();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  app.quit();
  return { ok: true };
});

ipcMain.on('desktop:tab-changed', (_event, tab) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if ((tab === 'dashboard' || tab === 'database') && dashboardView) {
    mainWindow.setBrowserView(dashboardView);
    const bounds = mainWindow.getBounds();
    const shellTop = getDesktopShellTop();
    dashboardView.setBounds({ x: 0, y: shellTop, width: bounds.width, height: bounds.height - shellTop });
    const appRoot = getAppRoot();
    const envFile = app.isPackaged
      ? path.join(app.getPath('userData'), '.env')
      : path.join(appRoot, '.env');
    const entries = readEnvFile(envFile);
    const port = Number(entries.get('PORT') || 3000);
    const basePath = String(entries.get('BASE_PATH') || '/wa-api').replace(/\/$/, '');
    if (tab === 'database') {
      dashboardView.webContents.loadURL(`http://127.0.0.1:${port}${basePath}/admin/database-manager`);
    } else if (tab === 'dashboard') {
      dashboardView.webContents.loadURL(`http://127.0.0.1:${port}${basePath}/admin/dashboard`);
    }
  } else if (dashboardView) {
    mainWindow.removeBrowserView(dashboardView);
  }
});

ipcMain.on('desktop:menu-hidden', (_event, hidden) => {
  desktopMenuHidden = Boolean(hidden);
  if (!mainWindow || mainWindow.isDestroyed() || !dashboardView) return;
  const bounds = mainWindow.getBounds();
  const shellTop = getDesktopShellTop();
  dashboardView.setBounds({ x: 0, y: shellTop, width: bounds.width, height: bounds.height - shellTop });
  dashboardView.webContents.executeJavaScript(
    `document.getElementById('electron-menu-show')?.style.setProperty('display', ${hidden ? '"block"' : '"none"'}, 'important');`
  ).catch(() => {});
});

ipcMain.on('desktop:show-menu', () => {
  desktopMenuHidden = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(`
    (() => {
      const tabs=document.querySelector('.tabs');
      tabs?.classList.remove('hidden');
      document.body.classList.remove('menu-hidden');
      document.getElementById('tab-show')?.classList.remove('visible');
    })();
  `).catch(() => {});
  if (dashboardView) {
    const bounds = mainWindow.getBounds();
    dashboardView.setBounds({ x: 0, y: 44, width: bounds.width, height: bounds.height - 44 });
    dashboardView.webContents.executeJavaScript(
      `document.getElementById('electron-menu-show')?.style.setProperty('display','none','important');`
    ).catch(() => {});
  }
});

mainWindow?.on('close', (event) => {
  if (forceQuit) return;
  event.preventDefault();
  if (closeConfirmationVisible) return;
  closeConfirmationVisible = true;
  dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Tutup & hentikan aplikasi', 'Batal'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Tutup aplikasi',
    message: 'Menutup aplikasi akan menghentikan server dan BOT WhatsApp.',
    detail: 'Sesi WhatsApp tetap tersimpan. Pilih Batal untuk tetap menggunakan aplikasi.'
  }).then((result) => {
    closeConfirmationVisible = false;
    if (result.response === 0) {
      forceQuit = true;
      mainWindow.close();
    }
  });
});

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (event) => {
  if (forceQuit) {
    if (mariadbProcess && !mariadbProcess.killed) mariadbProcess.kill();
    if (serverProcess && !serverProcess.killed) serverProcess.kill();
    if (cmdProcess && !cmdProcess.killed) cmdProcess.kill();
    return;
  }
  event.preventDefault();
  if (!closeConfirmationVisible) {
    closeConfirmationVisible = true;
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Tutup & hentikan aplikasi', 'Batal'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Tutup aplikasi',
      message: 'Menutup aplikasi akan menghentikan server dan BOT WhatsApp.',
      detail: 'Sesi WhatsApp tetap tersimpan. Pilih Batal untuk tetap menggunakan aplikasi.'
    }).then((result) => {
      closeConfirmationVisible = false;
      if (result.response === 0) {
        forceQuit = true;
        app.quit();
      }
    });
  }
});

module.exports = {
  ensureEnvFile,
  runInstallerMigration,
  startServer,
  createDesktopShell
};
