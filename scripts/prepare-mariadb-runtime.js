'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const runtimeDir = path.join(rootDir, 'build-runtime');
const mariadbDir = path.join(runtimeDir, 'mariadb');
const archivePath = path.join(rootDir, 'mariadb-11.8.10-winx64.zip');
const archiveTempPath = `${archivePath}.part`;
const downloadUrl = 'https://dlm.mariadb.com/MariaDB/mariadb-11.8.10/winx64-packages/mariadb-11.8.10-winx64.zip';
const expectedSha256 = '05d04b46763ea3dc9111bfc82dc061e0a158c682a73d31ba34b13f2653c88d17';

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function downloadArchive() {
  fs.mkdirSync(runtimeDir, { recursive: true });
  execFileSync('curl.exe', [
    '--fail',
    '--location',
    '--retry', '5',
    '--continue-at', '-',
    '--http1.1',
    '--output', archiveTempPath,
    downloadUrl
  ], {
    stdio: 'inherit',
    windowsHide: true
  });
  if (!fs.existsSync(archiveTempPath)) throw new Error('Unduhan MariaDB tidak menghasilkan file ZIP.');
  const actual = sha256(archiveTempPath);
  if (actual !== expectedSha256) throw new Error(`Checksum MariaDB tidak cocok: ${actual}`);
  fs.rmSync(archivePath, { force: true });
  fs.renameSync(archiveTempPath, archivePath);
}

function extractArchive() {
  fs.rmSync(mariadbDir, { recursive: true, force: true });
  fs.mkdirSync(mariadbDir, { recursive: true });
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Expand-Archive -LiteralPath '${archivePath}' -DestinationPath '${mariadbDir}' -Force`
  ], { stdio: 'inherit', windowsHide: true });

  const entries = fs.readdirSync(mariadbDir, { withFileTypes: true });
  const topLevel = entries.find((entry) =>
    entry.isDirectory() && entry.name.toLowerCase().startsWith('mariadb-11.8.10-winx64')
  );
  if (!topLevel) throw new Error(`Struktur folder ZIP MariaDB 11.8.10 tidak dikenali di ${mariadbDir}.`);
  const extracted = path.join(mariadbDir, topLevel.name);
  for (const entry of fs.readdirSync(extracted)) {
    fs.renameSync(path.join(extracted, entry), path.join(mariadbDir, entry));
  }
  fs.rmSync(extracted, { recursive: true, force: true });
  // Keep archivePath as a build cache: the next build can extract locally
  // instead of downloading the ~90 MB MariaDB package again.
}

function prepareMariaDBRuntime() {
  if (!fs.existsSync(archivePath)) downloadArchive();
  else if (sha256(archivePath) !== expectedSha256) {
    downloadArchive();
  }
  const mariadbExe = path.join(mariadbDir, 'bin', 'mysqld.exe');
  if (!fs.existsSync(mariadbExe)) extractArchive();
  if (!fs.existsSync(path.join(mariadbDir, 'bin', 'mysqld.exe'))) {
    throw new Error('MariaDB tidak lengkap: bin/mysqld.exe tidak ditemukan.');
  }
  return mariadbDir;
}

if (require.main === module) prepareMariaDBRuntime();

module.exports = { prepareMariaDBRuntime };
