'use strict';

const assert = require('assert');
const { createOfflineMessageBatcher } = require('../modules/offline_message_batch');

async function main() {
  const processed = [];
  const errors = [];
  const batcher = createOfflineMessageBatcher({
    delayMs: 20,
    onMessage: async (message) => processed.push(message),
    onError: (error) => errors.push(error)
  });

  batcher.enqueue('628123', 'pesan pertama');
  await new Promise((resolve) => setTimeout(resolve, 5));
  batcher.enqueue('628123', null);
  await new Promise((resolve) => setTimeout(resolve, 5));
  batcher.enqueue('628123', 'pesan terakhir');
  assert.strictEqual(batcher.has('628123'), true);

  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepStrictEqual(processed, ['pesan terakhir']);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(batcher.has('628123'), false);

  batcher.enqueue('628999', 'dibatalkan');
  batcher.clear();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepStrictEqual(processed, ['pesan terakhir']);

  const flushed = [];
  const flushBatcher = createOfflineMessageBatcher({
    delayMs: 1000,
    onMessage: async (message, force) => flushed.push({ message, force })
  });
  flushBatcher.enqueue('628111', 'pesan pertama');
  flushBatcher.enqueue('628111', 'pesan terakhir');
  flushBatcher.flushAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(flushed, [{ message: 'pesan terakhir', force: true }]);
  console.log('[OK] Pesan offline dibundel per nomor dan hanya pesan terakhir yang diproses.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
