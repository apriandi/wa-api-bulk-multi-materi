'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const projectRoot = path.resolve(__dirname, '..');
const envFile = path.join(projectRoot, '.env');
let installer = null;
const {
  shouldUsePortableMariaDB,
  startPortableMariaDB,
  stopPortableMariaDB
} = require('./portable-mariadb');

let activeChild = null;
let mariaProcess = null;
let mariaInstance = null;
let receivedSignal = null;

function getInstaller() {
  if (installer) return installer;
  const previousEnvFile = process.env.ENV_FILE;
  process.env.ENV_FILE = envFile;
  try {
    installer = require('../install');
    return installer;
  } finally {
    if (previousEnvFile === undefined) delete process.env.ENV_FILE;
    else process.env.ENV_FILE = previousEnvFile;
  }
}

function ensureEnvFile() {
  if (fs.existsSync(envFile)) return;
  const exampleFile = path.join(projectRoot, '.env.example');
  if (!fs.existsSync(exampleFile)) {
    throw new Error('File .env tidak ada dan .env.example tidak ditemukan.');
  }
  const install = getInstaller();
  install.writeEnvFile(install.parseEnvFile(exampleFile));
  console.log('File .env dibuat dengan secret acak. Periksa kredensial admin di file tersebut.');
}

function readStartupConfig() {
  const config = getInstaller().parseEnvFile(envFile);
  for (const key of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASS', 'DB_NAME', 'DB_USE_BUNDLED']) {
    if (process.env[key] !== undefined) config[key] = process.env[key];
  }
  for (const key of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASS', 'DB_NAME', 'DB_USE_BUNDLED']) {
    if (config[key] !== undefined) process.env[key] = config[key];
  }
  return config;
}

function runNodeScript(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      env: { ...process.env, ENV_FILE: envFile },
      windowsHide: true,
      stdio: 'inherit'
    });
    activeChild = child;
    child.once('error', (error) => {
      if (activeChild === child) activeChild = null;
      reject(error);
    });
    child.once('exit', (code, signal) => {
      if (activeChild === child) activeChild = null;
      resolve({ code, signal });
    });
  });
}

function handleSignal(signal) {
  receivedSignal = signal;
  if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
    activeChild.kill(signal);
  } else if (mariaProcess && mariaProcess.exitCode === null && !mariaProcess.killed) {
    mariaProcess.kill(signal);
  }
}

async function main() {
  try {
    process.env.ENV_FILE = envFile;
    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    ensureEnvFile();
    const config = readStartupConfig();
    if (shouldUsePortableMariaDB(config)) {
      mariaInstance = await startPortableMariaDB({
        projectRoot,
        dataDir: path.join(projectRoot, '.mariadb-data'),
        host: '127.0.0.1',
        port: Number(config.DB_PORT),
        password: config.DB_PASS || '',
        log: (message) => console.log(`[MariaDB] ${message}`),
        onProcess: (child) => { mariaProcess = child; }
      });
      if (receivedSignal) return;

      console.log('Membuat atau memutakhirkan database dan tabel aplikasi...');
      const migration = await runNodeScript(['install.js', '--migrate-only', '--skip-npm']);
      if (receivedSignal) return;
      if (migration.code !== 0) {
        throw new Error(`Persiapan database gagal dengan kode ${migration.code}.`);
      }
    } else {
      console.log('Menggunakan database eksternal sesuai konfigurasi .env.');
    }

    console.log('Menjalankan server aplikasi...');
    const server = await runNodeScript(['server.js']);
    if (receivedSignal) return;
    if (server.code !== 0) {
      throw new Error(`Server berhenti dengan kode ${server.code}.`);
    }
  } finally {
    if (mariaInstance) await stopPortableMariaDB(mariaInstance, (message) => console.warn(`[MariaDB] ${message}`));
    else if (mariaProcess && mariaProcess.exitCode === null && !mariaProcess.killed) mariaProcess.kill();
    if (receivedSignal === 'SIGINT') process.exitCode = 130;
    else if (receivedSignal === 'SIGTERM') process.exitCode = 143;
  }
}

module.exports = {
  ensureEnvFile,
  handleSignal,
  main,
  readStartupConfig,
  runNodeScript
};

if (require.main === module) {
  main().catch((error) => {
    if (!receivedSignal) {
      console.error(`[ERROR] ${error.message}`);
      process.exitCode = 1;
    }
  });
}
