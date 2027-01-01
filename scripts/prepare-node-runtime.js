'use strict';

const fs = require('fs');
const path = require('path');

function prepareNodeRuntime(rootDir = path.resolve(__dirname, '..')) {
  const runtimeDir = path.join(rootDir, 'build-runtime');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  const nodeDir = path.dirname(process.execPath);
  const names = ['node.exe', 'npm.cmd', 'npx.cmd', 'npm', 'npx'];
  for (const name of names) {
    const source = path.join(nodeDir, name);
    if (fs.existsSync(source)) {
      fs.cpSync(source, path.join(runtimeDir, name), { recursive: true });
    }
  }

  const nodeModulesSource = path.join(nodeDir, 'node_modules');
  if (fs.existsSync(nodeModulesSource)) {
    fs.cpSync(nodeModulesSource, path.join(runtimeDir, 'node_modules'), { recursive: true });
  }

  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'npm'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'nodejs', 'node_modules', 'npm')
  ];
  const npmSource = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'bin', 'npm-cli.js')));
  if (npmSource) {
    const npmTarget = path.join(runtimeDir, 'node_modules', 'npm');
    fs.rmSync(npmTarget, { recursive: true, force: true });
    fs.cpSync(npmSource, npmTarget, { recursive: true });
  } else {
    throw new Error('Paket npm lengkap tidak ditemukan pada runtime Node.js.');
  }

  if (!fs.existsSync(path.join(runtimeDir, 'node.exe'))) {
    throw new Error(`node.exe tidak ditemukan pada runtime Node: ${nodeDir}`);
  }
  console.log(`Runtime Node.js disiapkan di ${runtimeDir}`);
  return runtimeDir;
}

if (require.main === module) prepareNodeRuntime();

module.exports = { prepareNodeRuntime };
