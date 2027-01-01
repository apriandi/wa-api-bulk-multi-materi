'use strict';

const assert = require('assert');
const ConnectionRetry = require('../modules/connection_retry');

const retry = new ConnectionRetry(20);
for (let attempt = 1; attempt <= 19; attempt += 1) {
  const state = retry.recordFailure();
  assert.strictEqual(state.attempts, attempt);
  assert.strictEqual(state.shouldRetry, true);
  assert.strictEqual(state.exhausted, false);
}

const exhausted = retry.recordFailure();
assert.deepStrictEqual(exhausted, { attempts: 20, shouldRetry: false, exhausted: true });
assert.deepStrictEqual(retry.recordFailure(), exhausted);
retry.reset();
assert.deepStrictEqual(retry.getState(), { attempts: 0, maxAttempts: 20, exhausted: false });
console.log('[OK] Retry koneksi berhenti tepat setelah 20 kegagalan dan dapat direset.');

module.exports = { ConnectionRetry };
