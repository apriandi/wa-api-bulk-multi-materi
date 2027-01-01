'use strict';

const fs = require('fs');
const path = require('path');

function cleanBuild(rootDir = path.resolve(__dirname, '..')) {
  const targets = [
    path.join(rootDir, 'dist'),
    path.join(rootDir, 'dist-electron'),
    path.join(rootDir, 'out'),
    path.join(rootDir, 'build-runtime'),
    path.join(rootDir, '.electron-builder-cache')
  ];
  for (const target of targets) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  console.log('Build output dibersihkan. Proyek siap untuk build ulang.');
}

if (require.main === module) cleanBuild();

module.exports = { cleanBuild };
