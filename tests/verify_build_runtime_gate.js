'use strict';

const assert = require('assert');
const { getBuildRuntimeError } = require('../scripts/check-build-runtime');

function verifyBuildRuntimeGate() {
  assert.strictEqual(getBuildRuntimeError({ require_module: true }), null);
  assert.match(getBuildRuntimeError({ require_module: false }).message, /Build Windows memerlukan Node\.js/);
  assert.match(getBuildRuntimeError({}).message, /Node\.js 18 tetap didukung/);
  console.log('[OK] Pemeriksaan runtime build mengizinkan require(ESM) dan memberi error jelas sebaliknya.');
}

if (require.main === module) verifyBuildRuntimeGate();

module.exports = { verifyBuildRuntimeGate };
