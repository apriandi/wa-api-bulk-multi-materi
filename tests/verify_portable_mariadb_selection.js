'use strict';

const assert = require('assert');
const { shouldUsePortableMariaDB } = require('../scripts/portable-mariadb');

function verifyPortableMariaDBSelection() {
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: '127.0.0.1', DB_PORT: '3307' }),
    true
  );
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: '127.0.0.1', DB_PORT: '3308', DB_USE_BUNDLED: 'true' }),
    true
  );
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: 'localhost', DB_PORT: 3307 }),
    false
  );
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: '127.0.0.1', DB_PORT: '3307', DB_USE_BUNDLED: 'false' }),
    false
  );
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: 'db.example.com', DB_PORT: '3307' }),
    false
  );
  assert.strictEqual(
    shouldUsePortableMariaDB({ DB_HOST: '127.0.0.1', DB_PORT: '3306' }),
    false
  );
  assert.strictEqual(typeof require('../scripts/start-server').main, 'function');

  console.log('Portable MariaDB selection checks passed.');
}

module.exports = { verifyPortableMariaDBSelection };

if (require.main === module) verifyPortableMariaDBSelection();
