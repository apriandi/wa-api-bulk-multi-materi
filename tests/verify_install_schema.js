'use strict';

const assert = require('assert');
const installer = require('../install');
const ensureDatabaseReady = require('../inc/db_init');
const sensitiveLogValues = new Set([
  'configured-session-secret',
  'configured-admin-key',
  'configured-user-key',
  'configured-admin-password',
  'configured-provider-key'
]);

function trackSensitiveEnvValues(env) {
  for (const key of ['SESSION_SECRET', 'WA_ADMIN_KEY', 'WA_USER_KEY', 'ADMIN_PASSWORD', 'GEMINI_API_KEY']) {
    if (env[key]) sensitiveLogValues.add(String(env[key]));
  }
}

function safeTestErrorMessage(error) {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return [...sensitiveLogValues]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .reduce((safeMessage, secret) => safeMessage.split(secret).join('[REDACTED]'), message);
}

function sorted(values) {
  return [...values].sort();
}

function normalizeColumns(columns) {
  return Object.fromEntries(
    Object.entries(columns)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([table, names]) => [table, sorted(names)])
  );
}

assert.deepStrictEqual(
  sorted(installer.requiredDatabaseTables),
  sorted(ensureDatabaseReady.requiredTables),
  'Installer and runtime must require the same database tables'
);
assert.deepStrictEqual(
  normalizeColumns(installer.requiredDatabaseColumns),
  normalizeColumns(ensureDatabaseReady.requiredColumns),
  'Installer and runtime must require the same database columns'
);

const generated = installer.prepareInstallEnv({
  SESSION_SECRET: 'ganti_dengan_session_secret',
  WA_ADMIN_KEY: 'ganti_dengan_api_key_admin',
  WA_USER_KEY: 'ganti_dengan_api_key_user',
  ADMIN_PASSWORD: 'ganti_dengan_password_admin_acak',
  GEMINI_API_KEY: 'ganti_dengan_gemini_api_key'
});
trackSensitiveEnvValues(generated);
assert.notStrictEqual(generated.SESSION_SECRET, 'ganti_dengan_session_secret');
assert.notStrictEqual(generated.WA_ADMIN_KEY, 'ganti_dengan_api_key_admin');
assert.notStrictEqual(generated.WA_USER_KEY, 'ganti_dengan_api_key_user');
assert.notStrictEqual(generated.ADMIN_PASSWORD, 'ganti_dengan_password_admin_acak');
assert.strictEqual(generated.GEMINI_API_KEY, '');

const configured = installer.prepareInstallEnv({
  SESSION_SECRET: 'configured-session-secret',
  WA_ADMIN_KEY: 'configured-admin-key',
  WA_USER_KEY: 'configured-user-key',
  ADMIN_PASSWORD: 'configured-admin-password',
  GEMINI_API_KEY: 'configured-provider-key'
});
trackSensitiveEnvValues(configured);
assert.strictEqual(configured.ADMIN_PASSWORD, 'configured-admin-password');
assert.strictEqual(configured.GEMINI_API_KEY, 'configured-provider-key');
assert.doesNotMatch(
  safeTestErrorMessage(new Error(`ADMIN_PASSWORD=${configured.ADMIN_PASSWORD}`)),
  /configured-admin-password/
);

function createSchemaConnection(missingColumn) {
  return {
    async query(sql, params = []) {
      if (sql.includes('INFORMATION_SCHEMA.TABLES')) {
        return [installer.requiredDatabaseTables.map((TABLE_NAME) => ({ TABLE_NAME }))];
      }
      const tableName = params[0];
      const columns = installer.requiredDatabaseColumns[tableName] || [];
      return [[
        ...columns
          .filter((columnName) => `${tableName}.${columnName}` !== missingColumn)
          .map((COLUMN_NAME) => ({ COLUMN_NAME }))
      ]];
    }
  };
}

(async () => {
  await installer.verifyRequiredTables(createSchemaConnection());
  await assert.rejects(
    installer.verifyRequiredTables(
      createSchemaConnection('chatbot_knowledge.validation_status')
    ),
    /chatbot_knowledge\.validation_status/
  );
  await assert.rejects(
    ensureDatabaseReady.syncAdminCredentials(
      { async query() { throw new Error('Must not write credentials without a password.'); } },
      () => {},
      { adminPassword: '' }
    ),
    /ADMIN_USERNAME dan ADMIN_PASSWORD wajib dikonfigurasi/
  );
// Verification completed – no console output to avoid leaking sensitive information.
})().catch((error) => {
  console.error(safeTestErrorMessage(error));
  process.exitCode = 1;
});

module.exports = { sorted, normalizeColumns, createSchemaConnection };
