'use strict';

function getBuildRuntimeError(features = process.features) {
  if (features && features.require_module) return null;
  return new Error(
    'Build Windows memerlukan Node.js 20.19+ atau 22.12+ yang mendukung require() untuk modul ESM. Node.js 18 tetap didukung untuk menjalankan server.'
  );
}

if (require.main === module) {
  const error = getBuildRuntimeError();
  if (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { getBuildRuntimeError };
