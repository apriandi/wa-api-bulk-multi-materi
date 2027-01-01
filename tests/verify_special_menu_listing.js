'use strict';

const assert = require('assert');
const specialMenuManager = require('../modules/special_menu_manager');

function main() {
  const warnings = [];
  const menus = specialMenuManager.loadMenuRows(
    [
      {
        id: 1,
        menu_code: 'kep239',
        module_file: 'kep239_wizard.js',
        menu_type: 'wizard',
        title: 'Panduan & Simulasi KEP-239',
        description: 'Panduan klaster dan simulasi.',
        topic_code: 'psa_kep239',
        trigger_keywords: 'kep 239,klaster,studi kasus',
        is_enabled: 1,
        topic_is_enabled: 1
      },
      {
        id: 2,
        menu_code: 'gmt',
        module_file: 'special_menus/gmt.js',
        menu_type: 'pdf_qa',
        title: 'Global Minimum Tax',
        description: 'Informasi GMT.',
        topic_code: 'sm_gmt',
        trigger_keywords: 'gmt,minimum,tax',
        is_enabled: 1,
        topic_is_enabled: 1,
        source_pdf_filenames: ['gmt.pdf']
      },
      {
        id: 3,
        menu_code: 'gmt',
        module_file: 'special_menus/gmt.js',
        menu_type: 'pdf_qa',
        title: 'Global Minimum Tax',
        topic_code: 'sm_gmt',
        trigger_keywords: 'gmt',
        is_enabled: 1,
        topic_is_enabled: 0
      }
    ],
    (message) => warnings.push(message)
  );

  assert.deepStrictEqual(
    menus.filter((menu) => menu.isEnabled).map((menu) => menu.menuCode),
    ['kep239', 'gmt']
  );
  assert.strictEqual(menus[0].isEnabled, true);
  assert.strictEqual(menus[0].triggerKeywords, 'kep 239,klaster,studi kasus');
  assert.strictEqual(menus[1].isEnabled, true);
  assert.deepStrictEqual(menus[1].sourcePdfs, ['gmt.pdf']);
  assert.strictEqual(menus[2].isEnabled, false);
  assert.strictEqual(warnings.length, 0);
  console.log('[OK] Menu wizard dan submenu khusus terdaftar tampil dari data DB aktif.');
}

if (require.main === module) main();

module.exports = { main };
