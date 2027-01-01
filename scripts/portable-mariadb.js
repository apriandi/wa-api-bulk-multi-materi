'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');
const { prepareMariaDBRuntime } = require('./prepare-mariadb-runtime');

const LOOPBACK_HOSTS = new Set(['127.0.0.1']);

function shouldUsePortableMariaDB(env = process.env) {
  const explicitlyDisabled = String(env.DB_USE_BUNDLED || '').trim().toLowerCase();
  if (explicitlyDisabled === 'false' || explicitlyDisabled === '0' || explicitlyDisabled === 'no') {
    return false;
  }
  const host = String(env.DB_HOST || '').trim().toLowerCase();
  const port = Number(env.DB_PORT);
  if (!LOOPBACK_HOSTS.has(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  return explicitlyDisabled === 'true' || explicitlyDisabled === '1' || port === 3307;
}

function isPortOpen(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (isOpen) => {
      socket.destroy();
      resolve(isOpen);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function waitForPort(child, host, port, timeoutMs, log) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onError = (error) => finish(error);
    const onExit = (code) => finish(new Error(`MariaDB berhenti saat startup dengan kode ${code}.`));
    const poll = async () => {
      if (settled) return;
      if (child.exitCode !== null) {
        finish(new Error(`MariaDB berhenti saat startup dengan kode ${child.exitCode}.`));
        return;
      }
      if (await isPortOpen(host, port, 750)) {
        finish();
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        finish(new Error(`MariaDB tidak siap pada ${host}:${port} dalam ${timeoutMs / 1000} detik.`));
        return;
      }
      timer = setTimeout(poll, 500);
    };

    child.once('error', onError);
    child.once('exit', onExit);
    child.stdout.on('data', (chunk) => log(chunk.toString().trimEnd()));
    child.stderr.on('data', (chunk) => log(chunk.toString().trimEnd()));
    poll().catch(finish);
  });
}

function runInitializer(executable, dataDir, mariadbRoot, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [`--datadir=${dataDir}`, '--silent'], {
      cwd: mariadbRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => log(chunk.toString().trimEnd()));
    child.stderr.on('data', (chunk) => log(chunk.toString().trimEnd()));
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Inisialisasi MariaDB gagal dengan kode ${code}.`));
    });
  });
}

async function setRootPassword(port, password) {
  if (!password) return;
  let connection = null;
  try {
    try {
      connection = await connectRoot(port, '');
    } catch {
      connection = await connectRoot(port, password);
    }

    await connection.execute("SET PASSWORD FOR 'root'@'localhost' = PASSWORD(?)", [password]);
    await connection.execute("CREATE USER IF NOT EXISTS 'root'@'127.0.0.1'");
    await connection.execute("SET PASSWORD FOR 'root'@'127.0.0.1' = PASSWORD(?)", [password]);
    await connection.execute("GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION");
    await connection.execute('FLUSH PRIVILEGES');
  } catch {
    throw new Error('Password root MariaDB tidak dapat diterapkan. Periksa DB_PASS pada file .env.');
  } finally {
    if (connection) await connection.end();
  }
}

async function connectRoot(port, password) {
  const connection = await mysql.createConnection({
    host: '127.0.0.1',
    port,
    user: 'root',
    password,
    multipleStatements: false
  });
  connection.on('error', (error) => {
    console.warn('[MariaDB] Koneksi root mengalami error:', error.message);
  });
  return connection;
}

async function startPortableMariaDB({
  projectRoot = path.resolve(__dirname, '..'),
  mariadbRoot,
  dataDir = path.join(projectRoot, '.mariadb-data'),
  host = '127.0.0.1',
  port = 3307,
  password = '',
  log = console.log,
  onProcess = () => {}
} = {}) {
  if (process.platform !== 'win32') {
    throw new Error('MariaDB portabel hanya tersedia untuk Windows x64. Gunakan MySQL/MariaDB eksternal.');
  }

  if (await isPortOpen(host, port)) {
    log(`Database lokal sudah berjalan pada ${host}:${port}; memakai service yang tersedia.`);
    return { process: null, owned: false, reused: true };
  }

  const root = mariadbRoot || prepareMariaDBRuntime();
  const mysqld = path.join(root, 'bin', 'mysqld.exe');
  if (!fs.existsSync(mysqld)) {
    throw new Error(`MariaDB portabel tidak ditemukan di ${mysqld}.`);
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const marker = path.join(dataDir, 'initialized.marker');
  if (!fs.existsSync(marker)) {
    const installer = path.join(root, 'bin', 'mariadb-install-db.exe');
    const legacyInstaller = path.join(root, 'bin', 'mysql_install_db.exe');
    const initializer = fs.existsSync(installer) ? installer : legacyInstaller;
    if (!fs.existsSync(initializer)) {
      throw new Error(`Tool inisialisasi MariaDB tidak ditemukan di ${root}\\bin.`);
    }
    log('Menginisialisasi data MariaDB portabel pertama kali...');
    await runInitializer(initializer, dataDir, root, log);
    fs.writeFileSync(marker, JSON.stringify({ initializedAt: new Date().toISOString() }), 'utf8');
  }

  log(`Menjalankan MariaDB portabel pada ${host}:${port}...`);
  const child = spawn(mysqld, [
    '--console',
    `--datadir=${dataDir}`,
    `--bind-address=${host}`,
    `--port=${port}`,
    '--character-set-server=utf8mb4',
    '--collation-server=utf8mb4_unicode_ci',
    '--skip-name-resolve'
  ], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  onProcess(child);

  try {
    await waitForPort(child, host, port, 30000, log);
    child.on('error', (error) => log(`MariaDB gagal dijalankan: ${error.message}`));
    child.on('exit', (code) => log(`MariaDB berhenti dengan kode ${code || 0}.`));
    await setRootPassword(port, password);
    log(`MariaDB portabel siap pada ${host}:${port}.`);
    return { process: child, owned: true, mariadbRoot: root, host, port, password };
  } catch (error) {
    if (child.exitCode === null && !child.killed) child.kill();
    throw error;
  }
}

function runShutdownTool(executable, args, mariadbRoot) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd: mariadbRoot,
      windowsHide: true,
      stdio: 'ignore'
    });
    const timer = setTimeout(() => {
      if (child.exitCode === null && !child.killed) child.kill();
      resolve(false);
    }, 5000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);
  });
}

async function stopPortableMariaDB(instance, log = console.log) {
  if (!instance || !instance.owned || !instance.process) return;
  const { process: child, mariadbRoot, host, port, password } = instance;
  const adminTool = path.join(mariadbRoot, 'bin', 'mariadb-admin.exe');
  const legacyAdminTool = path.join(mariadbRoot, 'bin', 'mysqladmin.exe');
  const executable = fs.existsSync(adminTool) ? adminTool : legacyAdminTool;
  if (fs.existsSync(executable) && child.exitCode === null) {
    const args = ['-h', host, '-P', String(port), '-u', 'root', '--protocol=TCP'];
    if (password) args.push(`--password=${password}`);
    args.push('shutdown');
    const stopped = await runShutdownTool(executable, args, mariadbRoot);
    if (!stopped) log('MariaDB tidak berhenti melalui mariadb-admin; proses akan dihentikan langsung.');
    else if (await waitForExit(child, 5000)) return;
  }

  if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
}

module.exports = {
  shouldUsePortableMariaDB,
  setRootPassword,
  startPortableMariaDB,
  stopPortableMariaDB
};
