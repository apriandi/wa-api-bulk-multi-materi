'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSystemAlerts } = require('../modules/system_alerts');

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pajakbot-alert-test-'));
  const cachePath = path.join(tempDir, 'settings.json');
  const keyPath = path.join(tempDir, 'settings.key');
  let savedRows = [];
  const sentMail = [];
  const db = {
    async query(sql, params) {
      if (sql.startsWith('INSERT INTO chatbot_settings')) {
        savedRows = params[0].map(([setting_key, setting_value]) => ({ setting_key, setting_value }));
        return [{ affectedRows: savedRows.length }];
      }
      if (sql.startsWith('SELECT setting_key, setting_value')) return [savedRows];
      throw new Error(`Query tidak diharapkan: ${sql}`);
    }
  };
  const mailer = {
    createTransport(options) {
      return {
        async sendMail(mail) {
          sentMail.push({ options, mail });
          return { messageId: 'test-message-id' };
        }
      };
    }
  };

  try {
    const alerts = createSystemAlerts({ cachePath, keyPath, mailer });
    await alerts.saveSettings(db, {
      adminWa: '628123456789',
      adminEmail: 'admin@example.com',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: 'sender@example.com',
      smtpPassword: 'smtp-app-secret',
      smtpFrom: 'sender@example.com'
    });

    const passwordRow = savedRows.find((row) => row.setting_key === 'system_alert_smtp_password');
    assert(passwordRow);
    assert.notStrictEqual(passwordRow.setting_value, 'smtp-app-secret');
    assert.match(passwordRow.setting_value, /^enc:v1:/);
    assert.strictEqual(JSON.stringify(alerts.getSettings()).includes('smtp-app-secret'), false);

    const reloaded = createSystemAlerts({ cachePath, keyPath, mailer });
    assert.strictEqual(reloaded.getSettings().smtpPasswordConfigured, true);
    await reloaded.sendTestEmail();
    assert.strictEqual(sentMail.length, 1);
    assert.strictEqual(sentMail[0].options.auth.pass, 'smtp-app-secret');
    assert.strictEqual(sentMail[0].mail.to, 'admin@example.com');
    console.log('[OK] Setting email tersimpan terenkripsi, aman ditampilkan, dan dapat mengirim email uji.');
  } finally {
    for (const file of [cachePath, keyPath, `${cachePath}.${process.pid}.tmp`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(tempDir);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
