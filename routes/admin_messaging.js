'use strict';

const fs = require('fs');
const path = require('path');

module.exports = function registerAdminMessagingRoutes(app, ctx) {
  const {
    BASE_PATH = '/wa-api',
    UPLOADS_DIR,
    LOG_DIR = path.join(__dirname, '..', 'logs'),
    db,
    getChatbot,
    upload,
    csrfProtection,
    adminSession,
    escapeHtml,
    normalizeIndoPhone,
    sleep,
    renderPage,
    sendWAMessage,
    sendWhatsAppText,
    sendTyping,
    singleSendDelay,
    logChatMessage,
    tryStartWorker
  } = ctx;

  const chatRealtime = require('../modules/chat_realtime');
  const geminiRagFallback = require('../modules/gemini_rag');
  const takeoverIntroductions = new Map();

  function getCsrf(req) {
    return typeof req.csrfToken === 'function' ? req.csrfToken() : '';
  }

  function redirectFlash(req, res, target, msg, type = 'success') {
    if (req.session) {
      req.session.flash = { msg, type };
      return req.session.save(() => res.redirect(target));
    }

    return res.redirect(target);
  }
  
  // ⬇️ TARUH DI SINI (sebelum blok app.get / app.post pertama)
  function isDbOnline() {
    return typeof ctx.getDbState === 'function' ? Boolean(ctx.getDbState().dbReady) : true;
  }

  function shouldIntroduceTakeoverOperator(phone) {
    const now = Date.now();
    for (const [key, expiresAt] of takeoverIntroductions) {
      if (expiresAt <= now) takeoverIntroductions.delete(key);
    }
    return !takeoverIntroductions.has(phone);
  }

  function markTakeoverOperatorIntroduced(phone) {
    takeoverIntroductions.set(phone, Date.now() + 30 * 60 * 1000);
  }

  function resolveSafeRedirect(req, fallbackPath) {
    const rawTarget = String(req.body?.redirect_to || req.get('referer') || '').trim();
    if (!rawTarget) return fallbackPath;
    try {
      const parsed = new URL(rawTarget, 'http://localhost');
      if (parsed.pathname.startsWith(BASE_PATH)) {
        return parsed.pathname + parsed.search;
      }
    } catch (err) {
      console.warn('[resolveSafeRedirect] Gagal memparsing URL target:', err.message);
    }
    return fallbackPath;
}

  function readLogTail(filePath, maxLines, searchTerm = '') {
    const fd = fs.openSync(filePath, 'r');
    try {
      const fileSize = fs.fstatSync(fd).size;
      const maxScanBytes = 8 * 1024 * 1024;
      const chunkSize = 256 * 1024;
      let position = fileSize;
      let scannedBytes = 0;
      let text = '';
      const search = String(searchTerm || '').toLowerCase();
      while (position > 0 && scannedBytes < maxScanBytes) {
        const length = Math.min(chunkSize, position, maxScanBytes - scannedBytes);
        position -= length;
        const chunk = Buffer.allocUnsafe(length);
        fs.readSync(fd, chunk, 0, length, position);
        text = chunk.toString('utf8') + text;
        scannedBytes += length;
        const lines = text.split(/\r?\n/);
        const matchingCount = search
          ? lines.reduce((count, line) => count + (line.toLowerCase().includes(search) ? 1 : 0), 0)
          : lines.length;
        if (matchingCount > maxLines) break;
      }

      let lines = text.split(/\r?\n/);
      if (position > 0) lines.shift();
      if (search) lines = lines.filter((line) => line.toLowerCase().includes(search));
      const truncated = position > 0;
      const tail = lines.slice(-maxLines);
      if (truncated && tail.length < maxLines) {
        tail.unshift('(Pencarian dibatasi ke 8 MB log terbaru)');
      }
      return tail.join('\n') || '(Tidak ada baris log yang cocok)';
    } finally {
      fs.closeSync(fd);
    }
  }

  function handleUpload(fieldName, maxCount = 5, fallbackRoute = '/admin/manual') {
    return (req, res, next) => {
      upload.array(fieldName, maxCount)(req, res, (err) => {
        if (err) {
          return redirectFlash(
            req,
            res,
            `${BASE_PATH}${fallbackRoute}`,
            'Gagal upload file: ' + err.message,
            'danger'
          );
        }
        next();
      });
    };
  }

  function moveUploadedFiles(files) {
    if (!Array.isArray(files) || files.length === 0) return [];
    return files.map((f) => {
      const safeName = `${Date.now()}_${path.basename(f.originalname).replace(/\s+/g, '_')}`;
      const dest = path.join(UPLOADS_DIR, safeName);
      fs.renameSync(f.path, dest);
      return dest;
    });
  }

  // ==========================================================================
  // 1. KIRIM PESAN MANUAL (/admin/manual)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/manual`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	try {
      const csrfToken = getCsrf(req);
      const [templates] = await db.query('SELECT id, name, content FROM wa_templates ORDER BY name ASC');
      const [outbox] = await db.query('SELECT * FROM wa_outbox_logs ORDER BY id DESC LIMIT 25');

      const tplOptions = templates
        .map((t) => `<option value="${escapeHtml(t.content)}">${escapeHtml(t.name)}</option>`)
        .join('');

      const outboxRows = outbox
        .map(
          (o) => `
          <tr>
            <td class="small">${escapeHtml(new Date(o.created_at).toLocaleString('id-ID'))}</td>
            <td><code>${escapeHtml(o.phone)}</code></td>
            <td class="small">${escapeHtml(String(o.message || '').slice(0, 90))}</td>
            <td><span class="badge ${o.status === 'SENT' ? 'badge-success' : 'badge-danger'}">${escapeHtml(o.status)}</span></td>
          </tr>`
        )
        .join('');

      const bodyHtml = `
        <div class="row">
          <div class="col-md-6">
            <div class="card card-primary card-outline">
              <div class="card-header"><h3 class="card-title"><i class="fas fa-paper-plane mr-1"></i> Kirim Pesan &amp; Lampiran Media</h3></div>
              <div class="card-body">
                <form method="POST" action="${BASE_PATH}/admin/manual/send?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="form-group">
                    <label>Nomor WhatsApp Tujuan</label>
                    <input type="text" name="phone" class="form-control" placeholder="08123456789 atau 628123456789" required>
                  </div>
                  <div class="form-group">
                    <label>Pilih Template Cepat (Opsional)</label>
                    <select class="form-control" onchange="if(this.value) document.getElementById('manualMsgBox').value = this.value;">
                      <option value="">-- Ketik Manual / Pilih Template --</option>
                      ${tplOptions}
                    </select>
                  </div>
                  <div class="form-group">
                    <label>Isi Pesan</label>
                    <textarea id="manualMsgBox" name="message" rows="5" class="form-control" required></textarea>
                  </div>
                  <div class="form-group">
                    <label>Lampiran Gambar / PDF / Dokumen (Opsional, Maks 5 file)</label>
                    <input type="file" name="files" class="form-control-file" multiple>
                  </div>
                  <button type="submit" class="btn btn-primary btn-block font-weight-bold">
                    <i class="fas fa-paper-plane"></i> Kirim Sekarang
                  </button>
                </form>
              </div>
            </div>
          </div>

          <div class="col-md-6">
            <div class="card card-outline card-secondary">
              <div class="card-header"><h3 class="card-title">Riwayat Outbox Terbaru</h3></div>
              <div class="card-body table-responsive p-0" style="max-height:430px;">
                <table class="table table-striped table-sm">
                  <thead><tr><th>Waktu</th><th>Tujuan</th><th>Pesan</th><th>Status</th></tr></thead>
                  <tbody>${outboxRows || '<tr><td colspan="4" class="text-center text-muted">Belum ada pengiriman.</td></tr>'}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      `;

      return renderPage(req, res, {
        activeMenu: 'manual',
        pageTitle: 'Kirim Pesan Manual',
        csrfToken,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat halaman kirim manual: ' + escapeHtml(err.message));
    }
  });

  // Perbaikan urutan: handleUpload SEBELUM csrfProtection agar multipart form terbaca
  app.post(
    `${BASE_PATH}/admin/manual/send`, adminSession, csrfProtection, handleUpload('files', 5, '/admin/manual'), async (req, res) => {
      let savedPaths = [];
      try {
        const phone = String(req.body.phone || '').trim();
        const message = String(req.body.message || '').trim();
        if (!phone || !message) {
          return redirectFlash(req, res, `${BASE_PATH}/admin/manual`, 'Nomor dan pesan wajib diisi.', 'warning');
        }

        const senderName = String(req.session?.user?.username || 'Admin').trim();
        const replyToWaMsgId = String(req.body.replyToWaMsgId || '').trim();
        const replyToText = String(req.body.replyToText || '').trim();
        const roleLabel =
          req.session?.user?.role === 'admin' || req.session?.user?.role === 'superadmin'
            ? 'Admin'
            : 'Operator';
        const operatorFooter = `\n\n─────────────────\n👤 _Dijawab oleh ${roleLabel}: *${senderName}*_`;
        const finalMessage = message.includes('Dijawab oleh ') ? message : `${message}${operatorFooter}`;

        await singleSendDelay();
        savedPaths = moveUploadedFiles(req.files);
        const sentTo = await sendWhatsAppText(
          phone,
          finalMessage,
          'web_manual',
          savedPaths.length > 0 ? savedPaths : null
        );

        await chatRealtime.insertChatRecord(db, {
          phone: sentTo,
          direction: 'out',
          message: finalMessage,
          source: 'admin_manual',
          topic_code: 'general',
          msg_type: 'text'
        });

        if (savedPaths.length > 0) {
          setTimeout(() => {
            for (const p of savedPaths) {
              try {
                if (fs.existsSync(p)) fs.unlinkSync(p);
              } catch (err) {
                console.warn('[Admin Messaging] Gagal menghapus file sementara:', err.message);
              }
            }
          }, 60000);
        }

        return redirectFlash(req, res, `${BASE_PATH}/admin/manual`, `Pesan berhasil dikirim ke ${sentTo}.`);
      } catch (err) {
        for (const p of savedPaths) {
          try {
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch (err) {
            console.warn('[Admin Messaging] Gagal menghapus file sementara pada blok catch utama:', err.message);
          }
}
        return redirectFlash(req, res, `${BASE_PATH}/admin/manual`, 'Gagal mengirim pesan: ' + err.message, 'danger');
      }
    }
  );

  // ==========================================================================
  // 2. BLAST / BULK WHATSAPP (/admin/bulk)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/bulk`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	try {
      const csrfToken = getCsrf(req);
      const [templates] = await db.query('SELECT id, name, content FROM wa_templates ORDER BY name ASC');
      const [contacts] = await db.query(
        'SELECT id, phone, name, push_name, group_tag FROM wa_contacts ORDER BY name ASC'
      );

      let masterGroups = [];
      try {
        const [gRows] = await db.query('SELECT name FROM wa_contact_groups ORDER BY name ASC');
        masterGroups = gRows.map((g) => String(g.name || '').trim()).filter(Boolean);
      } catch (err) {
        console.warn('Gagal mengambil wa_contact_groups:', err.message);
      }

      const tplOptions = templates
        .map((t) => `<option value="${escapeHtml(t.content)}">${escapeHtml(t.name)}</option>`)
        .join('');

      const groupSet = new Set(masterGroups);
      const groupCounts = new Map();
      let nonGroupCount = 0;

      const contactList = contacts.map((c) => {
        const rawTag = String(c.group_tag || '').trim();
        const isNonGroup = !rawTag || rawTag.toLowerCase() === 'non-group';
        const groupName = isNonGroup ? '' : rawTag;

        if (isNonGroup) {
          nonGroupCount++;
        } else {
          groupSet.add(groupName);
          const key = groupName.toLowerCase();
          groupCounts.set(key, (groupCounts.get(key) || 0) + 1);
        }

        return {
          phone: c.phone,
          name: c.name || c.push_name || '-',
          push_name: c.push_name || '',
          group: groupName
        };
      });

      const sortedGroups = Array.from(groupSet).sort((a, b) => a.localeCompare(b, 'id'));

      const groupOptionsHtml = [
        `<option value="__ALL__">Semua Kontak Tersimpan (${contactList.length} nomor)</option>`,
        `<option value="__NONGROUP__">Non-Group / Tanpa Group (${nonGroupCount} nomor)</option>`,
        ...sortedGroups.map((gName) => {
          const cnt = groupCounts.get(gName.toLowerCase()) || 0;
          return `<option value="${escapeHtml(gName)}">Group: ${escapeHtml(gName)} (${cnt} nomor)</option>`;
        })
      ].join('');

      const modalGroupFilterHtml = [
        `<option value="__ALL__">Semua Group (${contactList.length})</option>`,
        `<option value="__NONGROUP__">Non-Group (${nonGroupCount})</option>`,
        ...sortedGroups.map((gName) => {
          const cnt = groupCounts.get(gName.toLowerCase()) || 0;
          return `<option value="${escapeHtml(gName)}">${escapeHtml(gName)} (${cnt})</option>`;
        })
      ].join('');

      const modalRowsHtml = contactList.length
        ? contactList
            .map((c) => {
              const groupKey = c.group ? c.group.toLowerCase() : '__nongroup__';
              const searchKey = `${c.phone} ${c.name} ${c.push_name} ${c.group}`.toLowerCase();
              const badgeHtml = c.group
                ? `<span class="badge badge-info">${escapeHtml(c.group)}</span>`
                : `<span class="badge badge-secondary">Non-Group</span>`;

              return `
                <tr class="bulk-contact-row" data-group="${escapeHtml(groupKey)}" data-search="${escapeHtml(searchKey)}">
                  <td class="text-center" style="width:34px;">
                    <input type="checkbox" class="chk-bulk-individual" value="${escapeHtml(c.phone)}" onchange="updateModalCheckedCount()">
                  </td>
                  <td><code>${escapeHtml(c.phone)}</code></td>
                  <td>
                    <b>${escapeHtml(c.name)}</b>
                    ${c.push_name && c.push_name !== c.name ? `<span class="small text-muted ml-1">(${escapeHtml(c.push_name)})</span>` : ''}
                  </td>
                  <td>${badgeHtml}</td>
                </tr>`;
            })
            .join('')
        : '<tr><td colspan="4" class="text-center text-muted py-3">Belum ada kontak tersimpan.</td></tr>';

      const contactsJson = JSON.stringify(
        contactList.map((c) => ({ phone: c.phone, group: c.group }))
      ).replace(/</g, '\\u003c');

      const bodyHtml = `
        <div class="card card-primary card-outline">
          <div class="card-header"><h3 class="card-title"><i class="fas fa-bolt mr-1"></i> Buat Antrean Blast / Broadcast Massal</h3></div>
          <div class="card-body">
            <form method="POST" action="${BASE_PATH}/admin/bulk/enqueue?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="row">
                <div class="col-md-6">
                  <div class="form-group">
                    <label>Nama Campaign / Referensi Job</label>
                    <input type="text" name="client_ref" class="form-control" value="BLAST_${new Date().toISOString().slice(0, 10)}" required>
                  </div>

                  <div class="form-group mb-2">
                    <label class="small font-weight-bold mb-1">Muat Kontak Tersimpan (Group / Individu)</label>
                    <div class="input-group input-group-sm mb-2">
                      <select id="bulkGroupSelect" class="form-control">
                        ${groupOptionsHtml}
                      </select>
                      <div class="input-group-append">
                        <button type="button" class="btn btn-info font-weight-bold" onclick="loadBulkGroup('replace')" title="Ganti isi daftar nomor dengan group terpilih">
                          Muat Group
                        </button>
                        <button type="button" class="btn btn-outline-info font-weight-bold" onclick="loadBulkGroup('append')" title="Gabungkan group terpilih ke daftar nomor yang sudah ada">
                          + Tambah
                        </button>
                      </div>
                    </div>
                    <div class="d-flex flex-wrap justify-content-between align-items-center" style="gap:4px;">
                      <button type="button" class="btn btn-xs btn-primary font-weight-bold" data-toggle="modal" data-target="#modalBulkPickContacts">
                        <i class="fas fa-user-check mr-1"></i> Pilih Kontak Individu (${contactList.length})
                      </button>
                      <div>
                        <button type="button" class="btn btn-xs btn-outline-secondary" onclick="dedupBulkPhones()">Hapus Duplikat</button>
                        <button type="button" class="btn btn-xs btn-outline-danger" onclick="clearBulkPhones()">Kosongkan</button>
                      </div>
                    </div>
                  </div>

                  <div class="form-group">
                    <div class="d-flex justify-content-between align-items-center mb-1">
                      <label class="mb-0">Daftar Nomor Tujuan (Pisahkan dengan baris baru / koma)</label>
                      <span class="badge badge-primary" id="bulkPhoneCounter">0 nomor unik</span>
                    </div>
                    <textarea id="bulkPhonesBox" name="phones" rows="7" class="form-control" placeholder="628123456789&#10;628987654321" oninput="updateBulkPhoneCounter()" required></textarea>
                  </div>
                </div>

                <div class="col-md-6">
                  <div class="form-group">
                    <label>Pilih Template Pesan (Opsional)</label>
                    <select class="form-control" onchange="if(this.value) document.getElementById('bulkMsgBox').value = this.value;">
                      <option value="">-- Pilih Template --</option>
                      ${tplOptions}
                    </select>
                  </div>
                  <div class="form-group">
                    <label>Isi Pesan Broadcast (Gunakan <code>{nama}</code> untuk personalisasi nama kontak)</label>
                    <textarea id="bulkMsgBox" name="message" rows="6" class="form-control" required></textarea>
                  </div>
                  <div class="form-group">
                    <label>Lampiran Media (Opsional)</label>
                    <input type="file" name="files" class="form-control-file" multiple>
                  </div>
                </div>
              </div>
              <button type="submit" class="btn btn-success btn-lg font-weight-bold">
                <i class="fas fa-rocket"></i> Masukkan ke Antrean Worker
              </button>
            </form>
          </div>
        </div>

        <!-- MODAL PILIH KONTAK INDIVIDU -->
        <div class="modal fade" id="modalBulkPickContacts" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-lg" role="document">
            <div class="modal-content">
              <div class="modal-header py-2">
                <h5 class="modal-title font-weight-bold"><i class="fas fa-users text-primary mr-1"></i> Pilih Kontak Individu</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
              </div>
              <div class="modal-body p-3">
                <div class="form-row mb-2">
                  <div class="col-md-5 mb-2 mb-md-0">
                    <select id="bulkModalGroupFilter" class="form-control form-control-sm" onchange="filterBulkContactModal()">
                      ${modalGroupFilterHtml}
                    </select>
                  </div>
                  <div class="col-md-7">
                    <input type="text" id="bulkModalSearch" class="form-control form-control-sm" placeholder="Cari nama atau nomor WhatsApp..." oninput="filterBulkContactModal()">
                  </div>
                </div>
                <div class="d-flex justify-content-between align-items-center mb-2 small">
                  <span class="text-muted">Centang kontak individu yang akan dimasukkan ke daftar tujuan:</span>
                  <span class="badge badge-info" id="bulkModalCheckedBadge">0 dipilih</span>
                </div>
                <div class="table-responsive border rounded" style="max-height:350px;">
                  <table class="table table-sm table-hover mb-0">
                    <thead class="thead-light">
                      <tr>
                        <th class="text-center" style="width:34px;">
                          <input type="checkbox" id="chkModalSelectAll" onclick="toggleAllModalContacts(this.checked)" title="Pilih semua yang tampil">
                        </th>
                        <th>Nomor WA</th>
                        <th>Nama</th>
                        <th>Group</th>
                      </tr>
                    </thead>
                    <tbody>${modalRowsHtml}</tbody>
                  </table>
                </div>
              </div>
              <div class="modal-footer py-2 d-flex justify-content-between">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Tutup</button>
                <div>
                  <button type="button" class="btn btn-sm btn-outline-primary font-weight-bold mr-1" onclick="applyModalContacts('append')">+ Tambahkan ke Daftar</button>
                  <button type="button" class="btn btn-sm btn-primary font-weight-bold" onclick="applyModalContacts('replace')">Ganti Daftar Nomor</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <script>
          const BULK_CONTACTS = ${contactsJson};

          function parsePhoneTokens(raw) {
            return String(raw || '')
              .split(/[\\r\\n,;]+/)
              .map(function (s) { return s.trim(); })
              .filter(Boolean);
          }

          function updateBulkPhoneCounter() {
            const box = document.getElementById('bulkPhonesBox');
            const badge = document.getElementById('bulkPhoneCounter');
            if (!box || !badge) return;
            const uniqueCount = new Set(parsePhoneTokens(box.value)).size;
            badge.textContent = uniqueCount + ' nomor unik';
          }

          function writeBulkPhones(phones, mode) {
            const box = document.getElementById('bulkPhonesBox');
            if (!box) return;
            const current = mode === 'append' ? parsePhoneTokens(box.value) : [];
            const merged = Array.from(new Set(current.concat(phones)));
            box.value = merged.join('\\n');
            updateBulkPhoneCounter();
          }

          function loadBulkGroup(mode) {
            const sel = document.getElementById('bulkGroupSelect');
            if (!sel) return;
            const target = sel.value;
            const matched = BULK_CONTACTS.filter(function (c) {
              if (target === '__ALL__') return true;
              if (target === '__NONGROUP__') return !c.group;
              return String(c.group || '').toLowerCase() === target.toLowerCase();
            }).map(function (c) { return c.phone; });

            if (!matched.length) {
              alert('Tidak ada kontak pada group yang dipilih.');
              return;
            }
            writeBulkPhones(matched, mode);
          }

          function dedupBulkPhones() {
            const box = document.getElementById('bulkPhonesBox');
            if (!box) return;
            box.value = Array.from(new Set(parsePhoneTokens(box.value))).join('\\n');
            updateBulkPhoneCounter();
          }

          function clearBulkPhones() {
            const box = document.getElementById('bulkPhonesBox');
            if (!box) return;
            box.value = '';
            updateBulkPhoneCounter();
          }

          function filterBulkContactModal() {
            const grp = String(document.getElementById('bulkModalGroupFilter').value || '__ALL__').toLowerCase();
            const q = String(document.getElementById('bulkModalSearch').value || '').toLowerCase().trim();
            const chkAll = document.getElementById('chkModalSelectAll');
            if (chkAll) chkAll.checked = false;

            document.querySelectorAll('.bulk-contact-row').forEach(function (tr) {
              const trGrp = tr.getAttribute('data-group') || '';
              const trSearch = tr.getAttribute('data-search') || '';
              const okGroup = grp === '__all__' || trGrp === grp;
              const okSearch = !q || trSearch.includes(q);
              tr.classList.toggle('d-none', !(okGroup && okSearch));
            });
          }

          function toggleAllModalContacts(checked) {
            document.querySelectorAll('.bulk-contact-row').forEach(function (tr) {
              if (!tr.classList.contains('d-none')) {
                const cb = tr.querySelector('.chk-bulk-individual');
                if (cb) cb.checked = checked;
              }
            });
            updateModalCheckedCount();
          }

          function updateModalCheckedCount() {
            const count = document.querySelectorAll('.chk-bulk-individual:checked').length;
            const badge = document.getElementById('bulkModalCheckedBadge');
            if (badge) badge.textContent = count + ' dipilih';
          }

          function applyModalContacts(mode) {
            const picked = Array.from(document.querySelectorAll('.chk-bulk-individual:checked')).map(function (cb) {
              return cb.value;
            });
            if (!picked.length) {
              alert('Centang minimal satu kontak terlebih dahulu.');
              return;
            }
            writeBulkPhones(picked, mode);
            if (window.jQuery && window.jQuery('#modalBulkPickContacts').modal) {
              window.jQuery('#modalBulkPickContacts').modal('hide');
            }
          }

          updateBulkPhoneCounter();
        <\/script>
      `;

      return renderPage(req, res, {
        activeMenu: 'bulk',
        pageTitle: 'Blast / Bulk WhatsApp',
        csrfToken,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat halaman bulk: ' + escapeHtml(err.message));
    }
  });

  // Perbaikan urutan: handleUpload SEBELUM csrfProtection
  app.post(`${BASE_PATH}/admin/bulk/enqueue`, adminSession, csrfProtection, handleUpload('files', 5, '/admin/bulk'), async (req, res) => {
      let savedPaths = [];
      try {
        const clientRef = String(req.body.client_ref || `WEB_${Date.now()}`).trim().slice(0, 100);
        const rawList = String(req.body.phones || '')
          .split(/[\r\n,;]+/)
          .map((s) => normalizeIndoPhone(s))
          .filter(Boolean);

        const uniquePhones = [...new Set(rawList)];
        const baseMessage = String(req.body.message || '').trim();

        if (!uniquePhones.length || !baseMessage) {
          return redirectFlash(req, res, `${BASE_PATH}/admin/bulk`, 'Nomor tujuan dan isi pesan wajib diisi.', 'warning');
        }

        //const savedPaths = moveUploadedFiles(req.files);
		savedPaths = moveUploadedFiles(req.files);
        const imagePathJson = savedPaths.length > 0 ? JSON.stringify(savedPaths) : null;

        const [contactRows] = await db.query('SELECT phone, name, push_name FROM wa_contacts');
        const nameMap = new Map();
        for (const c of contactRows) {
          nameMap.set(c.phone, c.name || c.push_name || 'Bapak/Ibu');
        }

        const [job] = await db.query(
          'INSERT INTO wa_bulk_jobs (client_ref, payload, total_target, status) VALUES (?, ?, ?, ?)',
          [clientRef, JSON.stringify({ by: req.session?.user?.username || 'admin' }), uniquePhones.length, 'running']
        );

        const queueValues = uniquePhones.map((p) => {
          const contactName = nameMap.get(p) || 'Bapak/Ibu';
          const personalized = baseMessage.replace(/\{nama\}|\{name\}/gi, contactName);
          return [job.insertId, p, personalized, imagePathJson];
        });

        await db.query(
          'INSERT INTO wa_bulk_queue (job_id, phone, message, image_path) VALUES ?',
          [queueValues]
        );

        if (typeof tryStartWorker === 'function') tryStartWorker();
        return redirectFlash(
          req,
          res,
          `${BASE_PATH}/admin/progress`,
          `Job "${clientRef}" berhasil dibuat (${uniquePhones.length} target masuk antrean).`
        );
      } catch (err) {
        for (const p of savedPaths) {
          try {
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch (fileErr) {
            console.warn('[AdminMessaging] Gagal menghapus file temporary:', fileErr.message);
          }
        }
        return redirectFlash(req, res, `${BASE_PATH}/admin/bulk`, 'Gagal membuat antrean blast: ' + err.message, 'danger');
      }
    }
  );

  // ==========================================================================
  // 3. PROGRESS BLAST (/admin/progress)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/api/progress`, adminSession, async (req, res) => {
    if (!isDbOnline()) {
      return res.status(503).json({
        ok: false,
        error: 'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.'
      });
    }
	try {
      const [jobs] = await db.query(`
        SELECT j.id, j.total_target,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status = 'sent') AS sent_cnt,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status = 'failed') AS failed_cnt,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status IN ('pending','processing')) AS pending_cnt
        FROM wa_bulk_jobs j
        ORDER BY j.id DESC LIMIT 25
      `);

      const list = jobs.map((j) => {
        const total = Math.max(1, Number(j.total_target || 1));
        const sent = Number(j.sent_cnt || 0);
        const failed = Number(j.failed_cnt || 0);
        const pending = Number(j.pending_cnt || 0);
        const pct = Math.min(100, Math.round(((sent + failed) / total) * 100));
        return { id: j.id, sent, failed, pending, pct };
      });

      return res.json({ ok: true, jobs: list });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get(`${BASE_PATH}/admin/progress`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	try {
      const csrfToken = getCsrf(req);
      const [jobs] = await db.query(`
        SELECT j.*,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status = 'sent') AS sent_cnt,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status = 'failed') AS failed_cnt,
          (SELECT COUNT(*) FROM wa_bulk_queue q WHERE q.job_id = j.id AND q.status IN ('pending','processing')) AS pending_cnt
        FROM wa_bulk_jobs j
        ORDER BY j.id DESC LIMIT 25
      `);

      const jobRows = jobs
        .map((j) => {
          const total = Math.max(1, Number(j.total_target || 1));
          const sent = Number(j.sent_cnt || 0);
          const failed = Number(j.failed_cnt || 0);
          const pending = Number(j.pending_cnt || 0);
          const pct = Math.min(100, Math.round(((sent + failed) / total) * 100));
          const isRunning = pending > 0 && pct < 100;
          const barClass = isRunning
            ? 'progress-bar progress-bar-striped progress-bar-animated bg-success'
            : failed > 0 && sent === 0
            ? 'progress-bar bg-danger'
            : 'progress-bar bg-success';

          return `
            <tr>
              <td>#${j.id}</td>
              <td><b>${escapeHtml(j.client_ref)}</b><br><span class="small text-muted">${escapeHtml(new Date(j.created_at).toLocaleString('id-ID'))}</span></td>
              <td style="min-width:230px;">
                <div class="progress mb-1" style="height:12px;">
                  <div id="jobBar-${j.id}" class="${barClass}" style="width:${pct}%;transition:width 0.5s ease;"></div>
                </div>
                <small id="jobText-${j.id}">
                  ${isRunning ? '<i class="fas fa-spinner fa-spin text-success me-1"></i>' : ''}
                  ${pct}% (${sent} terkirim, ${failed} gagal, ${pending} sisa)
                </small>
              </td>
              <td>
                <form method="POST" action="${BASE_PATH}/admin/progress/retry" class="d-inline">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="job_id" value="${j.id}">
                  <button class="btn btn-xs btn-warning" type="submit">Retry Gagal</button>
                </form>
                <form method="POST" action="${BASE_PATH}/admin/progress/cancel" class="d-inline" onsubmit="return confirm('Batalkan sisa antrean job ini?')">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="job_id" value="${j.id}">
                  <button class="btn btn-xs btn-danger" type="submit">Stop Sisa</button>
                </form>
              </td>
            </tr>`;
        })
        .join('');

      const bodyHtml = `
        <div class="card card-primary card-outline">
          <div class="card-header d-flex justify-content-between align-items-center">
            <h3 class="card-title mb-0">
              <i class="fas fa-chart-line mr-1"></i> Monitoring Progress Blast
              <span id="progressLiveBadge" class="badge bg-success ms-2">LIVE</span>
            </h3>
            <a href="${BASE_PATH}/admin/progress" class="btn btn-xs btn-outline-primary"><i class="fas fa-sync"></i> Refresh</a>
          </div>
          <div class="card-body table-responsive p-0">
            <table class="table table-hover">
              <thead><tr><th>ID</th><th>Campaign</th><th>Progress</th><th>Aksi</th></tr></thead>
              <tbody>${jobRows || '<tr><td colspan="4" class="text-center text-muted py-4">Belum ada riwayat job blast.</td></tr>'}</tbody>
            </table>
          </div>
        </div>

        <script>
        (function () {
          const API_URL = ${JSON.stringify(BASE_PATH + '/admin/api/progress')};
          const badge = document.getElementById('progressLiveBadge');

          async function pollProgress() {
            let nextDelay = 3000;
            try {
              const r = await fetch(API_URL);
              const d = await r.json();
              if (d.ok && Array.isArray(d.jobs)) {
                let anyRunning = false;
                d.jobs.forEach(function (j) {
                  const bar = document.getElementById('jobBar-' + j.id);
                  const txt = document.getElementById('jobText-' + j.id);
                  if (!bar || !txt) return;

                  const isRunning = j.pending > 0 && j.pct < 100;
                  if (isRunning) anyRunning = true;

                  bar.style.width = j.pct + '%';
                    if (isRunning) {
                      bar.className = 'progress-bar progress-bar-striped progress-bar-animated bg-success';
                      txt.innerHTML = '<i class="fas fa-spinner fa-spin text-success me-1"></i>';
                      txt.appendChild(document.createTextNode(j.pct + '% (' + j.sent + ' terkirim, ' + j.failed + ' gagal, ' + j.pending + ' sisa)'));
                    } else {
                    bar.className = (j.failed > 0 && j.sent === 0) ? 'progress-bar bg-danger' : 'progress-bar bg-success';
                    txt.textContent = j.pct + '% (' + j.sent + ' terkirim, ' + j.failed + ' gagal, ' + j.pending + ' sisa)';
                  }
                });

                if (badge) {
                  badge.className = anyRunning ? 'badge bg-success ms-2' : 'badge bg-secondary ms-2';
                  badge.textContent = anyRunning ? 'LIVE MENGIRIM...' : 'STANDBY';
                }
                nextDelay = anyRunning ? 1500 : 4000;
              }
            } catch (err) { console.warn('Polling progress error:', err); }
            setTimeout(pollProgress, nextDelay);
          }

          setTimeout(pollProgress, 1500);
        })();
        <\/script>
      `;

      return renderPage(req, res, {
        activeMenu: 'progress',
        pageTitle: 'Progress Blast',
        csrfToken,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat progress blast: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/progress/retry`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      const jobId = Number(req.body.job_id || 0);
      await db.query("UPDATE wa_bulk_queue SET status = 'pending', error = NULL WHERE job_id = ? AND status = 'failed'", [jobId]);
      if (typeof tryStartWorker === 'function') tryStartWorker();
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, `Item gagal pada Job #${jobId} dijadwalkan ulang.`);
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, 'Gagal menjadwalkan ulang: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/progress/cancel`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      const jobId = Number(req.body.job_id || 0);
      await db.query("UPDATE wa_bulk_queue SET status = 'cancelled' WHERE job_id = ? AND status = 'pending'", [jobId]);
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, `Sisa antrean Job #${jobId} dibatalkan.`, 'warning');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/progress`, 'Gagal membatalkan antrean: ' + err.message, 'danger');
    }
  });

  // ==========================================================================
  // 4. WA TEMPLATE (/admin/templates)
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/templates`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	try {
      const csrfToken = getCsrf(req);
      const [templates] = await db.query('SELECT * FROM wa_templates ORDER BY id DESC');
      const rowsHtml = templates
        .map(
          (t) => `
          <tr>
            <td><b>${escapeHtml(t.name)}</b></td>
            <td style="white-space:pre-line;" class="small">${escapeHtml(t.content)}</td>
            <td>
              <form method="POST" action="${BASE_PATH}/admin/templates/delete" onsubmit="return confirm('Hapus template ini?')">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" value="${t.id}">
                <button type="submit" class="btn btn-xs btn-danger">Hapus</button>
              </form>
            </td>
          </tr>`
        )
        .join('');

      const bodyHtml = `
        <div class="row">
          <div class="col-md-5">
            <div class="card card-primary card-outline">
              <div class="card-header"><h3 class="card-title">Tambah Template Pesan</h3></div>
              <div class="card-body">
                <form method="POST" action="${BASE_PATH}/admin/templates/save">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="form-group">
                    <label>Nama Template</label>
                    <input type="text" name="name" class="form-control" placeholder="Contoh: Pengingat SPT Tahunan" required>
                  </div>
                  <div class="form-group">
                    <label>Isi Template (Mendukung variabel <code>{nama}</code>)</label>
                    <textarea name="content" rows="6" class="form-control" required></textarea>
                  </div>
                  <button type="submit" class="btn btn-primary btn-block font-weight-bold">Simpan Template</button>
                </form>
              </div>
            </div>
          </div>
          <div class="col-md-7">
            <div class="card card-outline card-info">
              <div class="card-header"><h3 class="card-title">Daftar Template Tersimpan</h3></div>
              <div class="card-body table-responsive p-0">
                <table class="table table-hover table-sm">
                  <thead><tr><th>Nama</th><th>Isi Pesan</th><th>Aksi</th></tr></thead>
                  <tbody>${rowsHtml || '<tr><td colspan="3" class="text-center text-muted">Belum ada template.</td></tr>'}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      `;

      return renderPage(req, res, {
        activeMenu: 'templates',
        pageTitle: 'Manajemen Template WhatsApp',
        csrfToken,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat templates: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/templates/save`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      const name = String(req.body.name || '').trim();
      const content = String(req.body.content || '').trim();
      if (!name || !content) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Nama dan isi template wajib diisi.', 'warning');
      }
      await db.query('INSERT INTO wa_templates (name, content) VALUES (?, ?)', [name, content]);
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Template berhasil disimpan.');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Gagal menyimpan template: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/templates/delete`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      await db.query('DELETE FROM wa_templates WHERE id = ?', [Number(req.body.id || 0)]);
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Template dihapus.');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/templates`, 'Gagal menghapus template: ' + err.message, 'danger');
    }
  });

  // ==========================================================================
  // 5. KONTAK WHATSAPP, GROUP, SET MASSAL & IMPOR (/admin/contacts)
  // ==========================================================================
  let contactGroupReady = false;

  async function ensureContactGroupTable() {
    if (contactGroupReady) return;
    try {
      await db.query('SELECT id, name, description, created_at FROM wa_contact_groups LIMIT 0');
      await db.query('SELECT group_tag FROM wa_contacts LIMIT 0');
    } catch (err) {
      throw new Error(
        `Skema grup kontak belum dimigrasikan. Jalankan "node install.js --migrate-only". Detail: ${err.message}`
      );
    }
    // Sinkronkan label group_tag lama di wa_contacts agar muncul di daftar group
    try {
      const [existingTags] = await db.query(`
        SELECT DISTINCT TRIM(group_tag) AS gname
        FROM wa_contacts
        WHERE group_tag IS NOT NULL
          AND TRIM(group_tag) <> ''
          AND LOWER(TRIM(group_tag)) <> 'non-group'
      `);
      for (const r of existingTags) {
        await db.query('INSERT IGNORE INTO wa_contact_groups (name) VALUES (?)', [r.gname]);
      }
    } catch (err) {
      console.warn('ensureContactGroupTable sync tags warning:', err.message);
    }
    contactGroupReady = true;
  }

  function handleImportFileUpload(req, res, next) {
    if (!upload || typeof upload.single !== 'function') return next();
    upload.single('import_file')(req, res, (err) => {
      if (err) {
        return redirectFlash(
          req,
          res,
          `${BASE_PATH}/admin/contacts`,
          'Gagal upload file impor: ' + err.message,
          'danger'
        );
      }
      next();
    });
  }

  function parseContactImportContent(rawContent, ext = '.csv') {
    const text = String(rawContent || '').replace(/^\uFEFF/, '').trim();
    if (!text) return [];
    const items = [];

    // Dukungan format vCard (.vcf)
    if (ext === '.vcf' || /BEGIN:VCARD/i.test(text)) {
      const cards = text.split(/END:VCARD/i);
      for (const card of cards) {
        const fnMatch = card.match(/^FN[^:]*:(.*)$/im);
        const telMatches = card.match(/^TEL[^:]*:(.*)$/gim) || [];
        const contactName = fnMatch ? fnMatch[1].trim() : '';
        for (const telLine of telMatches) {
          const rawNum = telLine.split(':').slice(1).join(':').trim();
          const phone = normalizeIndoPhone(rawNum);
          if (phone) {
            items.push({ phone, name: contactName || 'WhatsApp User', group: '' });
          }
        }
      }
      return items;
    }

    // Dukungan format CSV / TXT / Paste baris (nomor,nama,group)
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === 0 && /^(nomor|phone|no_wa|hp|telepon)\b/i.test(line)) continue;

      const sep = line.includes(';') ? ';' : line.includes('\t') ? '\t' : ',';
      const cols = line.split(sep).map((c) => c.replace(/^["']|["']$/g, '').trim());
      const phone = normalizeIndoPhone(cols[0] || '');
      if (!phone) continue;

      const name = (cols[1] || '').trim() || 'WhatsApp User';
      const group = (cols[2] || '').trim();
      items.push({ phone, name, group });
    }
    return items;
  }

  app.get(`${BASE_PATH}/admin/contacts`, adminSession, csrfProtection, async (req, res) => {
	if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }  
    try {
      await ensureContactGroupTable();
      const csrfToken = getCsrf(req);
      const q = String(req.query.q || '').trim();
      const groupFilter = String(req.query.group || 'all').trim();

      const [groups] = await db.query(`
        SELECT g.id, g.name, g.description, COUNT(c.id) AS total_kontak
        FROM wa_contact_groups g
        LEFT JOIN wa_contacts c
          ON LOWER(TRIM(c.group_tag)) COLLATE utf8mb4_unicode_ci = LOWER(TRIM(g.name)) COLLATE utf8mb4_unicode_ci
        GROUP BY g.id, g.name, g.description
        ORDER BY g.name ASC
      `);

      const [[stats]] = await db.query(`
        SELECT
          COUNT(*) AS totalAll,
          SUM(CASE WHEN group_tag IS NULL OR TRIM(group_tag) = '' OR LOWER(TRIM(group_tag)) = 'non-group' THEN 1 ELSE 0 END) AS totalNonGroup
        FROM wa_contacts
      `);

      const conditions = [];
      const params = [];

      if (q) {
        conditions.push('(phone LIKE ? OR name LIKE ? OR push_name LIKE ?)');
        params.push(`%${q}%`, `%${q}%`, `%${q}%`);
      }

      if (groupFilter === 'nongroup') {
        conditions.push("(group_tag IS NULL OR TRIM(group_tag) = '' OR LOWER(TRIM(group_tag)) = 'non-group')");
      } else if (groupFilter && groupFilter !== 'all') {
        conditions.push('LOWER(TRIM(group_tag)) = LOWER(?)');
        params.push(groupFilter);
      }

      const whereSql = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
      const [contacts] = await db.query(
        `SELECT * FROM wa_contacts ` + whereSql + ` ORDER BY id DESC LIMIT 300`,
        params
      );

      const groupSelectOptions = groups
        .map(
          (g) =>
            `<option value="${escapeHtml(g.name)}">${escapeHtml(g.name)} (${Number(g.total_kontak || 0)})</option>`
        )
        .join('');

      const filterButtonsHtml = [
        `<a href="${BASE_PATH}/admin/contacts?group=all${q ? '&q=' + encodeURIComponent(q) : ''}"
            class="btn btn-xs ${groupFilter === 'all' ? 'btn-primary' : 'btn-outline-secondary'} mr-1 mb-1">
           Semua (${Number(stats?.totalAll || 0)})
         </a>`,
        `<a href="${BASE_PATH}/admin/contacts?group=nongroup${q ? '&q=' + encodeURIComponent(q) : ''}"
            class="btn btn-xs ${groupFilter === 'nongroup' ? 'btn-dark' : 'btn-outline-secondary'} mr-1 mb-1">
           Non-Group (${Number(stats?.totalNonGroup || 0)})
         </a>`,
        ...groups.map((g) => {
          const active = groupFilter.toLowerCase() === String(g.name).toLowerCase();
          return `
            <a href="${BASE_PATH}/admin/contacts?group=${encodeURIComponent(g.name)}${q ? '&q=' + encodeURIComponent(q) : ''}"
               class="btn btn-xs ${active ? 'btn-info' : 'btn-outline-info'} mr-1 mb-1">
              <i class="fas fa-folder mr-1"></i>${escapeHtml(g.name)} (${Number(g.total_kontak || 0)})
            </a>`;
        })
      ].join('');

      const groupSidebarRows = groups.length
        ? groups
            .map(
              (g) => `
              <tr>
                <td>
                  <a href="${BASE_PATH}/admin/contacts?group=${encodeURIComponent(g.name)}" class="font-weight-bold">
                    <i class="fas fa-folder text-info mr-1"></i>${escapeHtml(g.name)}
                  </a>
                  ${g.description ? `<div class="small text-muted">${escapeHtml(g.description)}</div>` : ''}
                </td>
                <td class="text-center"><span class="badge badge-info">${Number(g.total_kontak || 0)}</span></td>
                <td class="text-right">
                  <form method="POST" action="${BASE_PATH}/admin/contacts/groups/delete" class="d-inline"
                        onsubmit="return confirm('Hapus group &quot;${escapeHtml(g.name)}&quot;? Kontak yang terdaftar TIDAK ikut dihapus dan otomatis dikembalikan ke Non-Group.')">
                    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                    <input type="hidden" name="group_id" value="${g.id}">
                    <button type="submit" class="btn btn-xs btn-outline-danger" title="Hapus Group (Kontak kembali ke Non-Group)">
                      <i class="fas fa-trash"></i>
                    </button>
                  </form>
                </td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="3" class="text-center text-muted small py-3">Belum ada group. Klik <b>Add Group</b>.</td></tr>';

      const rowsHtml = contacts
        .map((c) => {
          const rawTag = String(c.group_tag || '').trim();
          const isNonGroup = !rawTag || rawTag.toLowerCase() === 'non-group';
          const badgeHtml = isNonGroup
            ? '<span class="badge badge-secondary">Non-Group</span>'
            : `<span class="badge badge-info">${escapeHtml(rawTag)}</span>`;

          return `
          <tr>
            <td class="text-center" style="width:34px;">
              <input type="checkbox" class="chk-contact-item" value="${c.id}" onchange="refreshBulkCount()">
            </td>
            <td><code>${escapeHtml(c.phone)}</code></td>
            <td><b>${escapeHtml(c.name || '-')}</b></td>
            <td class="small text-muted">${escapeHtml(c.push_name || '-')}</td>
            <td>${badgeHtml}</td>
            <td class="text-nowrap">
              <button type="button" class="btn btn-xs btn-outline-primary"
                      onclick="editContactRow(${escapeHtml(JSON.stringify({
                        phone: c.phone,
                        name: c.name || '',
                        group_tag: isNonGroup ? '' : rawTag
                      }))})">Edit</button>
              <a href="${BASE_PATH}/admin/live-chat?phone=${encodeURIComponent(c.phone)}" class="btn btn-xs btn-success">Chat</a>
              <form method="POST" action="${BASE_PATH}/admin/contacts/delete" class="d-inline" onsubmit="return confirm('Hapus kontak ini secara permanen?')">
                <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                <input type="hidden" name="id" value="${c.id}">
                <button type="submit" class="btn btn-xs btn-outline-danger">Hapus</button>
              </form>
            </td>
          </tr>`;
        })
        .join('');

      const bodyHtml = `
        <div class="card mb-3">
          <div class="card-body py-2">
            <div class="d-flex flex-wrap justify-content-between align-items-center mb-2">
              <div class="my-1">
                <button type="button" class="btn btn-sm btn-info font-weight-bold mr-1" data-toggle="modal" data-target="#modalAddGroup">
                  <i class="fas fa-folder-plus mr-1"></i> Add Group
                </button>
                <button type="button" class="btn btn-sm btn-success font-weight-bold" data-toggle="modal" data-target="#modalImportContacts">
                  <i class="fas fa-file-import mr-1"></i> Impor Kontak
                </button>
              </div>
              <form method="GET" action="${BASE_PATH}/admin/contacts" class="form-inline my-1">
                <input type="hidden" name="group" value="${escapeHtml(groupFilter)}">
                <input type="text" name="q" value="${escapeHtml(q)}" class="form-control form-control-sm mr-1" placeholder="Cari nomor / nama...">
                <button type="submit" class="btn btn-sm btn-primary mr-1">Cari</button>
                ${q ? `<a href="${BASE_PATH}/admin/contacts?group=${encodeURIComponent(groupFilter)}" class="btn btn-sm btn-outline-secondary">Reset</a>` : ''}
              </form>
            </div>
            <div class="pt-1 border-top">
              <small class="text-muted font-weight-bold mr-2">Filter Group:</small>
              ${filterButtonsHtml}
            </div>
          </div>
        </div>

        <div class="row">
          <div class="col-md-4">
            <div class="card card-primary card-outline">
              <div class="card-header d-flex justify-content-between align-items-center">
                <h3 class="card-title" id="contactFormHeading">Tambah / Update Kontak</h3>
                <button type="button" id="btnCancelEditContact" class="btn btn-xs btn-outline-secondary d-none" onclick="resetContactForm()">Batal</button>
              </div>
              <div class="card-body">
                <form method="POST" action="${BASE_PATH}/admin/contacts/save">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <div class="form-group">
                    <label>Nomor WhatsApp</label>
                    <input type="text" id="fieldContactPhone" name="phone" class="form-control" placeholder="08123456789" required>
                  </div>
                  <div class="form-group">
                    <label>Nama Wajib Pajak / Kontak</label>
                    <input type="text" id="fieldContactName" name="name" class="form-control" required>
                  </div>
                  <div class="form-group">
                    <label>Set Group Kontak</label>
                    <select id="fieldContactGroup" name="group_tag" class="form-control">
                      <option value="">-- Non-Group (Tanpa Group) --</option>
                      ${groupSelectOptions}
                    </select>
                  </div>
                  <button type="submit" class="btn btn-primary btn-block font-weight-bold">Simpan Kontak</button>
                </form>
              </div>
            </div>

            <div class="card card-outline card-info">
              <div class="card-header d-flex justify-content-between align-items-center">
                <h3 class="card-title"><i class="fas fa-layer-group mr-1"></i> Daftar Group (${groups.length})</h3>
                <button type="button" class="btn btn-xs btn-info" data-toggle="modal" data-target="#modalAddGroup">+ Add Group</button>
              </div>
              <div class="card-body table-responsive p-0" style="max-height:240px;">
                <table class="table table-sm table-hover mb-0">
                  <thead><tr><th>Group</th><th class="text-center">Kontak</th><th class="text-right">Hapus</th></tr></thead>
                  <tbody>${groupSidebarRows}</tbody>
                </table>
              </div>
              <div class="card-footer small text-muted py-2">
                Hapus group <b>tidak menghapus kontak</b>; kontak otomatis kembali ke <b>Non-Group</b>.
              </div>
            </div>
          </div>

          <div class="col-md-8">
            <div class="card card-outline card-info">
              <div class="card-header d-flex justify-content-between align-items-center flex-wrap">
                <h3 class="card-title">Buku Kontak WhatsApp (${contacts.length})</h3>
                <span class="badge badge-light border" id="bulkSelectedBadge">0 kontak dipilih</span>
              </div>

              <!-- BAR SET GROUP SEKALIGUS -->
              <div class="p-2 bg-light border-bottom d-flex flex-wrap justify-content-between align-items-center">
                <form method="POST" action="${BASE_PATH}/admin/contacts/bulk-group" class="form-inline my-1" onsubmit="return submitBulkIds('bulkSetGroupIds', false)">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="contact_ids" id="bulkSetGroupIds">
                  <small class="font-weight-bold mr-2">Set Group Sekaligus:</small>
                  <select name="target_group" class="form-control form-control-sm mr-1">
                    <option value="">-- Non-Group (Kembalikan Tanpa Group) --</option>
                    ${groupSelectOptions}
                  </select>
                  <button type="submit" class="btn btn-sm btn-primary font-weight-bold">Terapkan</button>
                </form>

                <form method="POST" action="${BASE_PATH}/admin/contacts/bulk-delete" class="form-inline my-1" onsubmit="return submitBulkIds('bulkDeleteContactIds', true)">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <input type="hidden" name="contact_ids" id="bulkDeleteContactIds">
                  <button type="submit" class="btn btn-sm btn-outline-danger">Hapus Terpilih</button>
                </form>
              </div>

              <div class="card-body table-responsive p-0" style="max-height:500px;">
                <table class="table table-hover table-sm mb-0">
                  <thead>
                    <tr>
                      <th class="text-center" style="width:34px;">
                        <input type="checkbox" id="chkSelectAllContacts" onclick="toggleSelectAllContacts(this.checked)" title="Pilih Semua">
                      </th>
                      <th>Nomor WA</th>
                      <th>Nama</th>
                      <th>Push Name</th>
                      <th>Grup</th>
                      <th>Aksi</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml || '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada kontak.</td></tr>'}</tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        <!-- MODAL ADD GROUP -->
        <div class="modal fade" id="modalAddGroup" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog" role="document">
            <form method="POST" action="${BASE_PATH}/admin/contacts/groups/add" class="modal-content">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="modal-header">
                <h5 class="modal-title font-weight-bold"><i class="fas fa-folder-plus mr-1 text-info"></i> Tambah Group Kontak</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
              </div>
              <div class="modal-body">
                <div class="form-group">
                  <label>Nama Group</label>
                  <input type="text" name="group_name" class="form-control" placeholder="Contoh: Wajib Pajak Badan, VIP, Bendahara" required>
                </div>
                <div class="form-group mb-0">
                  <label>Keterangan (Opsional)</label>
                  <input type="text" name="description" class="form-control" placeholder="Catatan singkat group">
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary btn-sm" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-info btn-sm font-weight-bold">Simpan Group</button>
              </div>
            </form>
          </div>
        </div>

        <!-- MODAL IMPOR KONTAK -->
        <div class="modal fade" id="modalImportContacts" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-lg" role="document">
            <form method="POST" action="${BASE_PATH}/admin/contacts/import?_csrf=${encodeURIComponent(csrfToken)}" enctype="multipart/form-data" class="modal-content">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="modal-header">
                <h5 class="modal-title font-weight-bold"><i class="fas fa-file-import mr-1 text-success"></i> Impor Kontak WhatsApp</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
              </div>
              <div class="modal-body">
                <div class="alert alert-light border small d-flex justify-content-between align-items-center flex-wrap">
                  <span>Format baris: <code>nomor,nama,group</code> (kolom group opsional). Mendukung file <b>.csv</b>, <b>.txt</b>, <b>.vcf</b>, atau paste teks.</span>
                  <a href="${BASE_PATH}/admin/contacts/import-sample" class="btn btn-xs btn-outline-primary mt-1 mt-sm-0">
                    <i class="fas fa-download mr-1"></i> Contoh CSV
                  </a>
                </div>

                <div class="row">
                  <div class="col-md-6">
                    <div class="form-group">
                      <label>Pilih File (.csv / .txt / .vcf)</label>
                      <input type="file" name="import_file" class="form-control form-control-sm" accept=".csv,.txt,.vcf,text/csv,text/plain,text/vcard">
                    </div>
                  </div>
                  <div class="col-md-6">
                    <div class="form-group">
                      <label>Group Tujuan Default</label>
                      <select name="default_group" class="form-control form-control-sm">
                        <option value="">-- Non-Group (Tanpa Group) --</option>
                        ${groupSelectOptions}
                      </select>
                      <small class="text-muted">Dipakai jika baris/file tidak menyertakan nama group.</small>
                    </div>
                  </div>
                </div>

                <div class="form-group">
                  <label>Atau Tempel (Paste) Daftar Kontak</label>
                  <textarea name="paste_data" rows="5" class="form-control small"
                            placeholder="081234567890, Budi Santoso, Wajib Pajak Badan&#10;082198765432, Siti Aminah&#10;6285711223344"></textarea>
                </div>

                <div class="form-check">
                  <input type="checkbox" class="form-check-input" id="chkOverwriteContacts" name="overwrite_existing" value="1" checked>
                  <label class="form-check-label small" for="chkOverwriteContacts">Update nama &amp; group jika nomor WA sudah ada</label>
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary btn-sm" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-success btn-sm font-weight-bold">Proses Impor</button>
              </div>
            </form>
          </div>
        </div>

        <script>
          function getCheckedContactIds() {
            return Array.from(document.querySelectorAll('.chk-contact-item:checked')).map(function (cb) {
              return cb.value;
            });
          }

          function refreshBulkCount() {
            var total = getCheckedContactIds().length;
            var el = document.getElementById('bulkSelectedBadge');
            if (el) el.textContent = total + ' kontak dipilih';
          }

          function toggleSelectAllContacts(state) {
            document.querySelectorAll('.chk-contact-item').forEach(function (cb) {
              cb.checked = state;
            });
            refreshBulkCount();
          }

          function submitBulkIds(targetInputId, askConfirm) {
            var ids = getCheckedContactIds();
            if (!ids.length) {
              alert('Centang minimal satu kontak terlebih dahulu.');
              return false;
            }
            if (askConfirm && !confirm('Hapus ' + ids.length + ' kontak terpilih secara permanen?')) {
              return false;
            }
            document.getElementById(targetInputId).value = ids.join(',');
            return true;
          }

          function editContactRow(item) {
            document.getElementById('fieldContactPhone').value = item.phone || '';
            document.getElementById('fieldContactName').value = item.name || '';
            document.getElementById('fieldContactGroup').value = item.group_tag || '';
            document.getElementById('contactFormHeading').textContent = 'Edit Kontak & Set Group';
            document.getElementById('btnCancelEditContact').classList.remove('d-none');
            document.getElementById('fieldContactName').focus();
          }

          function resetContactForm() {
            document.getElementById('fieldContactPhone').value = '';
            document.getElementById('fieldContactName').value = '';
            document.getElementById('fieldContactGroup').value = '';
            document.getElementById('contactFormHeading').textContent = 'Tambah / Update Kontak';
            document.getElementById('btnCancelEditContact').classList.add('d-none');
          }
        <\/script>
      `;

      return renderPage(req, res, {
        activeMenu: 'contacts',
        pageTitle: 'Kontak WhatsApp',
        csrfToken,
        bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat kontak: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/contacts/groups/add`, adminSession, csrfProtection, async (req, res) => {
    try {
      await ensureContactGroupTable();
      const groupName = String(req.body.group_name || '').trim().slice(0, 100);
      const description = String(req.body.description || '').trim().slice(0, 255) || null;

      if (!groupName || groupName.toLowerCase() === 'non-group') {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Nama group tidak valid.', 'warning');
      }

      await db.query(
        'INSERT INTO wa_contact_groups (name, description) VALUES (?, ?) ON DUPLICATE KEY UPDATE description = COALESCE(VALUES(description), description)',
        [groupName, description]
      );
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, `Group "${groupName}" berhasil ditambahkan.`);
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal menambah group: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/contacts/groups/delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      await ensureContactGroupTable();
      const groupId = Number(req.body.group_id || 0);
      const [rows] = await db.query('SELECT id, name FROM wa_contact_groups WHERE id = ? LIMIT 1', [groupId]);
      if (!rows.length) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Group tidak ditemukan.', 'warning');
      }

      const groupName = rows[0].name;
      // Kontak TIDAK dihapus, melainkan dikembalikan ke Non-Group (group_tag = NULL)
      const [upd] = await db.query(
        'UPDATE wa_contacts SET group_tag = NULL WHERE LOWER(TRIM(group_tag)) = LOWER(?)',
        [groupName]
      );
      await db.query('DELETE FROM wa_contact_groups WHERE id = ?', [groupId]);

      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/contacts`,
        `Group "${groupName}" dihapus. ${Number(upd.affectedRows || 0)} kontak dikembalikan ke Non-Group.`
      );
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal menghapus group: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/contacts/bulk-group`, adminSession, csrfProtection, async (req, res) => {
    try {
      await ensureContactGroupTable();
      const ids = String(req.body.contact_ids || '')
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);

      if (!ids.length) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Pilih minimal satu kontak.', 'warning');
      }

      const targetGroup = String(req.body.target_group || '').trim();
      const groupVal = targetGroup && targetGroup.toLowerCase() !== 'non-group' ? targetGroup : null;

      if (groupVal) {
        await db.query('INSERT IGNORE INTO wa_contact_groups (name) VALUES (?)', [groupVal]);
      }

      const cleanIds = (Array.isArray(ids) ? ids : [])
  .map((id) => Number.parseInt(id, 10))
  .filter((id) => Number.isInteger(id) && id > 0);

if (cleanIds.length > 0) {
  await db.query(
    'UPDATE wa_contacts SET group_tag = ? WHERE id IN (?)',
    [groupVal, cleanIds]
  );
}

      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/contacts`,
        `${ids.length} kontak berhasil diatur ke ${groupVal ? `group "${groupVal}"` : 'Non-Group'}.`
      );
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal set group massal: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/contacts/bulk-delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      const ids = String(req.body.contact_ids || '')
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);

      if (!ids.length) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Pilih minimal satu kontak.', 'warning');
      }

      const cleanIds = (Array.isArray(ids) ? ids : [])
        .map((id) => Number.parseInt(id, 10))
        .filter((id) => Number.isInteger(id) && id > 0);

      if (cleanIds.length > 0) {
        await db.query('DELETE FROM wa_contacts WHERE id IN (?)', [cleanIds]);
      }
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, `${cleanIds.length} kontak terpilih dihapus.`);
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal hapus massal: ' + err.message, 'danger');
    }
  });

  app.get(`${BASE_PATH}/admin/contacts/import-sample`, adminSession, (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	const csv = [
      'nomor,nama,group',
      '081234567890,Budi Santoso,Wajib Pajak Badan',
      '082198765432,Siti Aminah,VIP',
      '6285711223344,Andi Wijaya,'
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contoh_impor_kontak.csv"');
    return res.send(csv);
  });

  app.post(`${BASE_PATH}/admin/contacts/import`,adminSession,handleImportFileUpload,csrfProtection, async (req, res) => {
      const uploadedFile = req.file?.path || '';
      try {
        await ensureContactGroupTable();
        const defaultGroup = String(req.body.default_group || '').trim();
        const overwrite = req.body.overwrite_existing === '1';
        const pasteData = String(req.body.paste_data || '');

        let parsed = [];
        if (uploadedFile && fs.existsSync(uploadedFile)) {
          const ext = path.extname(req.file.originalname || '').toLowerCase();
          parsed.push(...parseContactImportContent(fs.readFileSync(uploadedFile, 'utf8'), ext));
        }
        if (pasteData.trim()) {
          parsed.push(...parseContactImportContent(pasteData, '.csv'));
        }

        if (!parsed.length) {
          return redirectFlash(
            req,
            res,
            `${BASE_PATH}/admin/contacts`,
            'Tidak ada nomor WhatsApp valid yang ditemukan pada file atau teks impor.',
            'warning'
          );
        }

        const uniqueMap = new Map();
        for (const item of parsed) uniqueMap.set(item.phone, item);

        let added = 0;
        let updated = 0;
        let skipped = 0;

        for (const item of uniqueMap.values()) {
          const rawGroup = (item.group || defaultGroup || '').trim();
          const finalGroup = rawGroup && rawGroup.toLowerCase() !== 'non-group' ? rawGroup : null;

          if (finalGroup) {
            await db.query('INSERT IGNORE INTO wa_contact_groups (name) VALUES (?)', [finalGroup]);
          }

          const [existing] = await db.query('SELECT id FROM wa_contacts WHERE phone = ? LIMIT 1', [item.phone]);
          if (existing.length) {
            if (overwrite) {
              await db.query('UPDATE wa_contacts SET name = ?, group_tag = ? WHERE id = ?', [
                item.name,
                finalGroup,
                existing[0].id
              ]);
              updated++;
            } else {
              skipped++;
            }
          } else {
            await db.query('INSERT INTO wa_contacts (phone, name, group_tag, is_whatsapp) VALUES (?, ?, ?, 1)', [
              item.phone,
              item.name,
              finalGroup
            ]);
            added++;
          }
        }

        return redirectFlash(
          req,
          res,
          `${BASE_PATH}/admin/contacts`,
          `Impor selesai: ${added} baru, ${updated} diperbarui, ${skipped} dilewati.`
        );
      } catch (err) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal impor kontak: ' + err.message, 'danger');
      } finally {
        if (uploadedFile) {
          try {
            if (fs.existsSync(uploadedFile)) fs.unlinkSync(uploadedFile);
          } catch (err) {
            console.warn('[Admin Messaging] Gagal menghapus file upload sementara:', err.message);
          }
        }
}
    }
  );

  app.post(`${BASE_PATH}/admin/contacts/save`, adminSession, csrfProtection, async (req, res) => {
    try {
      await ensureContactGroupTable();
      const phone = normalizeIndoPhone(req.body.phone);
      const name = String(req.body.name || '').trim();
      const rawGroup = String(req.body.group_tag || '').trim();
      const groupTag = rawGroup && rawGroup.toLowerCase() !== 'non-group' ? rawGroup : null;

      if (!phone || !name) {
        return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Nomor dan nama wajib diisi.', 'warning');
      }

      if (groupTag) {
        await db.query('INSERT IGNORE INTO wa_contact_groups (name) VALUES (?)', [groupTag]);
      }

      const [existing] = await db.query('SELECT id FROM wa_contacts WHERE phone = ? LIMIT 1', [phone]);
      if (existing.length) {
        await db.query('UPDATE wa_contacts SET name = ?, group_tag = ? WHERE id = ?', [name, groupTag, existing[0].id]);
      } else {
        await db.query('INSERT INTO wa_contacts (phone, name, group_tag, is_whatsapp) VALUES (?, ?, ?, 1)', [
          phone,
          name,
          groupTag
        ]);
      }
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Kontak berhasil disimpan.');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal menyimpan kontak: ' + err.message, 'danger');
    }
  });

  app.post(`${BASE_PATH}/admin/contacts/delete`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      await db.query('DELETE FROM wa_contacts WHERE id = ?', [Number(req.body.id || 0)]);
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Kontak dihapus.');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/contacts`, 'Gagal menghapus kontak: ' + err.message, 'danger');
    }
  });

  // ==========================================================================
  // 6. MENU LIVE CHAT WA (/admin/live-chat) — HIDE SIDEBAR, CASE SELESAI, TAB MANDIRI
  // ==========================================================================
  app.get([`${BASE_PATH}/admin/api/live-chat/stream`, `${BASE_PATH}/admin/api/logs/stream`], adminSession, (req, res) => {
    return chatRealtime.addSseClient(req, res);
  });

  app.get([`${BASE_PATH}/admin/api/live-chat/threads`, `${BASE_PATH}/admin/api/logs/threads`], adminSession, async (req, res) => {
    try {
      const tab = String(req.query.tab || 'live').trim();
      const search = String(req.query.q || '').trim();
      const data = await chatRealtime.getThreadsByTab(db, { tab, search, limit: 100 });
      const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
      if (Array.isArray(data?.threads) && typeof chatbot.getAdminTakeoverInfo === 'function') {
        for (const thread of data.threads) {
          const cleanPhone = String(thread.phone || '').replace(/@lid$/, '').split(':')[0];
          const takeoverInfo = chatbot.getAdminTakeoverInfo(cleanPhone);
          thread.takeover = Boolean(takeoverInfo.active);
          thread.takeoverAdminName = takeoverInfo.adminName || '';
        }
      }
      return res.json({ ok: true, ...data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post([`${BASE_PATH}/admin/api/live-chat/move-tab`, `${BASE_PATH}/admin/api/logs/archive-thread`], adminSession, csrfProtection, async (req, res) => {
    try {
      const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
      const targetTab = String(req.body.tabKey || 'done').trim();
      const reason = String(req.body.reason || (targetTab === 'done' ? 'case_solved' : 'manual_move')).trim();
      if (!phone) return res.status(400).json({ ok: false, error: 'Nomor WA wajib diisi' });
      await chatRealtime.moveThreadToTab(db, phone, targetTab, reason);
      return res.json({ ok: true, phone, tabKey: targetTab });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/live-chat/tabs/create`, adminSession, csrfProtection, async (req, res) => {
    try {
      const created = await chatRealtime.createCustomTab(db, {
        label: req.body.label,
        icon: req.body.icon,
        badgeColor: req.body.badgeColor
      });
      const tabs = await chatRealtime.getTabsWithCounts(db);
      return res.json({ ok: true, tab: created, tabs });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/live-chat/tabs/update`, adminSession, csrfProtection, async (req, res) => {
    try {
      await chatRealtime.updateCustomTab(db, {
        tabKey: req.body.tabKey,
        label: req.body.label,
        icon: req.body.icon,
        badgeColor: req.body.badgeColor,
        sortOrder: req.body.sortOrder
      });
      const tabs = await chatRealtime.getTabsWithCounts(db);
      return res.json({ ok: true, tabs });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/live-chat/tabs/delete`, adminSession, csrfProtection, async (req, res) => {
    try {
      await chatRealtime.deleteCustomTab(db, req.body.tabKey);
      const tabs = await chatRealtime.getTabsWithCounts(db);
      return res.json({ ok: true, tabs });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get(`${BASE_PATH}/admin/live-chat`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
	try {
      await chatRealtime.ensureChatMediaSchema(db);
      const requestedTab = String(req.query.tab || 'live').trim();
      const filterPhone = chatRealtime.normalizeThreadPhone(req.query.phone || '');
      const csrfToken = getCsrf(req);

      const { tabs, activeTab, threads } = await chatRealtime.getThreadsByTab(db, {
        tab: requestedTab,
        search: '',
        limit: 100
      });
      const activeThread = threads.find(
        (thread) => chatRealtime.normalizeThreadPhone(thread.phone) === filterPhone
      );
      const activeTargetLabel = activeThread?.contact_name
        ? `${activeThread.contact_name} (${filterPhone})`
        : (filterPhone || 'Pilih Kontak');

      const tabsNavHtml = tabs
        .map((t) => {
          const isAct = t.tab_key === activeTab;
          const countVal = t.tab_key === 'live' ? (t.unread_count || t.thread_count) : t.thread_count;
          return `
            <li class="nav-item">
              <a href="javascript:void(0)"
                 data-tab-key="${escapeHtml(t.tab_key)}"
                 class="nav-link py-1 px-2 chat-dynamic-tab ${isAct ? 'active font-weight-bold' : ''}"
                 onclick="switchChatTab('${escapeHtml(t.tab_key)}')">
                <i class="${escapeHtml(t.icon)} mr-1"></i> ${escapeHtml(t.label)}
                <span class="badge badge-${escapeHtml(t.badge_color || 'primary')} ml-1 tab-count-badge">${countVal}</span>
              </a>
            </li>`;
        })
        .join('');

      const moveTabOptionsHtml = tabs
        .map((t) => `<option value="${escapeHtml(t.tab_key)}">${escapeHtml(t.label)}</option>`)
        .join('');

      const threadButtonsHtml = threads.length
        ? threads
            .map((t) => {
              const displayName = t.contact_name ? `${t.contact_name} (${t.phone})` : t.phone;
              const preview = String(t.last_message || '').replace(/\s+/g, ' ').slice(0, 46);
              const unread = Number(t.unread_count || 0);
              const reasonBadge =
                t.archive_reason === 'idle_timeout'
                  ? '<span class="badge badge-secondary ml-1">Idle &gt; 5m</span>'
                  : t.archive_reason === 'case_solved'
                  ? '<span class="badge badge-success ml-1">Selesai</span>'
                  : '';
              return `
                <button type="button"
                        data-thread-phone="${escapeHtml(t.phone)}"
                        data-thread-contact-name="${escapeHtml(t.contact_name || '')}"
                        class="list-group-item list-group-item-action py-2 px-3 chat-thread-item ${filterPhone === t.phone ? 'active' : ''}"
                        onclick="openInteractiveChat('${escapeHtml(t.phone)}', true)">
                  <div class="d-flex justify-content-between align-items-center">
                    <span class="font-weight-bold text-truncate" style="max-width:72%;">
                      <i class="fab fa-whatsapp text-success mr-1"></i> ${escapeHtml(displayName)}
                    </span>
                    <div>
                      ${unread > 0 ? `<span class="badge badge-danger badge-pill">${unread} Baru</span>` : ''}
                      ${reasonBadge}
                    </div>
                  </div>
                  <div class="small text-muted text-truncate thread-preview-text mt-1">
                    ${t.last_direction === 'out' ? '↩ ' : ''}${escapeHtml(preview)}
                  </div>
                </button>`;
            })
            .join('')
        : `<div class="p-4 text-muted small text-center" id="emptyThreadsNotice">
             <i class="fas fa-inbox text-secondary fa-2x mb-2 d-block"></i>
             Belum ada percakapan pada tab ini.
           </div>`;

      const bodyHtml = `
        <style>
          #liveChatWrapper.chat-fullscreen {
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            z-index: 1060 !important;
            background: #f0f2f5 !important;
            margin: 0 !important;
            padding: 10px !important;
            display: flex !important;
          }
          #liveChatWrapper.chat-fullscreen > div { height: 100% !important; }
          #liveChatWrapper.chat-fullscreen .card {
            height: 100% !important;
            margin-bottom: 0 !important;
            display: flex;
            flex-direction: column;
          }
          #liveChatWrapper.chat-fullscreen #liveChatThreadList {
            max-height: none !important;
            flex: 1 1 auto;
            overflow-y: auto;
          }
          #liveChatWrapper.chat-fullscreen #liveChatMessages {
            height: auto !important;
            flex: 1 1 auto;
          }
          .wa-bubble {
            position: relative;
            max-width: 78%;
            border-radius: 10px;
            padding: 8px 11px;
            box-shadow: 0 1px 2px rgba(0,0,0,0.12);
            word-break: break-word;
          }
          .wa-bubble-in { background: #ffffff; border-top-left-radius: 2px; }
          .wa-bubble-out { background: #d9fdd3; border-top-right-radius: 2px; }
          .wa-bubble-sticker { background: transparent !important; box-shadow: none !important; padding: 2px !important; }
          .wa-old-msg-row { opacity: 0.78; }
          .wa-session-divider {
            display: flex;
            align-items: center;
            text-align: center;
            margin: 14px 0;
            color: #b91c1c;
            font-size: 11.5px;
            font-weight: 700;
          }
          .wa-session-divider::before,
          .wa-session-divider::after {
            content: '';
            flex: 1;
            border-bottom: 1.5px dashed #ef4444;
          }
          .wa-session-divider span {
            background: #fee2e2;
            border: 1px solid #fca5a5;
            padding: 2px 12px;
            border-radius: 999px;
            margin: 0 10px;
          }
          .wa-quoted-box {
            border-left: 4px solid #00a884;
            background: rgba(0,0,0,0.05);
            border-radius: 6px;
            padding: 4px 8px;
            margin-bottom: 6px;
            font-size: 12px;
            color: #4a5568;
          }
          .wa-reaction-pill {
            display: inline-flex;
            align-items: center;
            gap: 3px;
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            padding: 1px 6px;
            font-size: 12px;
            margin-top: 4px;
            box-shadow: 0 1px 2px rgba(0,0,0,0.08);
          }
          .wa-react-trigger {
            opacity: 0;
            transition: opacity 0.15s;
            cursor: pointer;
            font-size: 13px;
            padding: 2px 5px;
          }
          .wa-msg-row:hover .wa-react-trigger { opacity: 1; }
          .wa-emoji-popover {
            position: absolute;
            bottom: 58px;
            left: 12px;
            z-index: 1080;
            background: #fff;
            border: 1px solid #dee2e6;
            border-radius: 10px;
            padding: 8px;
            width: 290px;
            box-shadow: 0 6px 20px rgba(0,0,0,0.16);
          }
          .wa-emoji-btn {
            border: none;
            background: transparent;
            font-size: 19px;
            padding: 3px 5px;
            border-radius: 6px;
            cursor: pointer;
          }
          .wa-emoji-btn:hover { background: #f1f5f9; }
        </style>

        <div class="row mb-3" id="liveChatWrapper">
          <!-- SIDEBAR KIRI: DAFTAR USER PERCAKAPAN (BISA DI-HIDE) -->
          <div class="col-lg-4 mb-3 mb-lg-0" id="liveChatSidebarCol">
            <div class="card card-outline card-success h-100">
              <div class="card-header py-2 d-flex justify-content-between align-items-center flex-wrap" style="gap:4px;">
                <h3 class="card-title font-weight-bold mb-0">
                  <i class="fab fa-whatsapp text-success mr-1"></i> Kotak Masuk WA
                  <span id="sseLiveDot" class="badge badge-success ml-1">LIVE</span>
                </h3>
                <div class="d-flex align-items-center" style="gap:4px;">
                  <button type="button" class="btn btn-xs btn-outline-primary font-weight-bold" onclick="openManageTabsModal()" title="Buat, Ubah, atau Hapus Tab Mandiri">
                    <i class="fas fa-sliders-h mr-1"></i> Tab Mandiri
                  </button>
                  <button type="button" class="btn btn-xs btn-outline-secondary font-weight-bold" onclick="toggleSidebarList(true)" title="Sembunyikan Daftar User agar Chatbox Full Screen">
                    <i class="fas fa-chevron-left mr-1"></i> Hide
                  </button>
                </div>
              </div>

              <!-- TAB DINAMIS (PESAN MASUK, SELESAI, + TAB MANDIRI) -->
              <div class="px-2 pt-2 bg-light border-bottom" style="overflow-x:auto;">
                <ul class="nav nav-tabs card-header-tabs mb-0 flex-nowrap" id="liveChatTabsUl">
                  ${tabsNavHtml}
                </ul>
              </div>

              <div class="p-2 border-bottom bg-light">
                <input type="text" id="chatThreadSearchInput" class="form-control form-control-sm"
                       placeholder="🔍 Cari nomor, nama, atau isi pesan..." oninput="reloadThreadSidebar()">
              </div>
              <div class="list-group list-group-flush" id="liveChatThreadList" style="max-height:470px;overflow-y:auto;">
                ${threadButtonsHtml}
              </div>
            </div>
          </div>

          <!-- AREA PERCAKAPAN KANAN (MELEBAR PENUH SAAT SIDEBAR DI-HIDE) -->
          <div class="col-lg-8" id="liveChatMainCol">
            <div class="card card-outline card-primary h-100 position-relative" id="liveChatboxCard">
              <div class="card-header py-2 d-flex justify-content-between align-items-center flex-wrap" style="gap:6px;">
                <div class="d-flex align-items-center flex-wrap" style="gap:6px;">
                  <button type="button" id="btnShowSidebarList" class="btn btn-xs btn-outline-secondary font-weight-bold d-none" onclick="toggleSidebarList(false)" title="Tampilkan Kembali Daftar User">
                    <i class="fas fa-bars mr-1"></i> Daftar User
                  </button>
                  <h3 class="card-title font-weight-bold mb-0">
                    <i class="fas fa-comments mr-1"></i>
                    <span id="liveChatTargetBadge">${escapeHtml(activeTargetLabel)}</span>
                  </h3>
                  <span id="liveChatPresenceBadge" class="badge badge-info d-none">sedang mengetik...</span>
                  <span id="liveChatModeBadge" class="badge badge-success">🟢 Bot Otomatis</span>
                </div>

                <div class="d-flex align-items-center flex-wrap" style="gap:5px;">
                  <button type="button" id="btnToggleOldMessages" class="btn btn-xs btn-outline-secondary d-none" onclick="toggleHideOldMessages()">
                    Sembunyikan Chat Lama
                  </button>

                  <div class="input-group input-group-xs" style="width:auto;">
                    <select id="moveChatTabSelect" class="form-control form-control-sm" style="height:26px;font-size:12px;padding:1px 6px;" title="Pindahkan percakapan ke tab lain">
                      ${moveTabOptionsHtml}
                    </select>
                    <div class="input-group-append">
                      <button type="button" class="btn btn-xs btn-outline-primary" onclick="moveActiveChatToSelectedTab()">Pindah</button>
                    </div>
                  </div>

                  <button type="button" id="btnMarkCaseDone" class="btn btn-xs btn-success font-weight-bold" onclick="markCaseDone()" title="Tandai kasus selesai dan pindahkan ke tab Selesai">
                    <i class="fas fa-check-circle mr-1"></i> Tandai Selesai Case
                  </button>

                  <button type="button" id="btnToggleTakeoverChat" class="btn btn-xs btn-warning font-weight-bold" onclick="toggleChatTakeover()">
                    Ambil Alih (30 Mnt)
                  </button>
                  <button type="button" id="btnToggleFullscreenChat" class="btn btn-xs btn-outline-dark font-weight-bold" onclick="toggleChatFullscreen()">
                    <i class="fas fa-expand mr-1"></i> Fullscreen
                  </button>
                </div>
              </div>

              <div class="px-3 py-2 bg-light border-bottom">
                <div class="input-group input-group-sm">
                  <div class="input-group-prepend">
                    <span class="input-group-text font-weight-bold">Nomor WA</span>
                  </div>
                  <input type="text" id="liveChatPhoneInput" class="form-control" value="${escapeHtml(filterPhone)}" placeholder="Contoh: 6281234567890">
                  <div class="input-group-append">
                    <button type="button" class="btn btn-primary font-weight-bold" onclick="openInteractiveChat(document.getElementById('liveChatPhoneInput').value, true)">
                      Buka Chat
                    </button>
                  </div>
                </div>
              </div>

              <div class="card-body p-3" id="liveChatMessages" style="height:390px;overflow-y:auto;background:#efeae2;">
                <div class="text-center text-muted py-5">
                  <i class="fab fa-whatsapp fa-3x text-success mb-2"></i>
                  <div>Pilih kontak di sebelah kiri untuk memulai percakapan real-time.</div>
                  <div class="small mt-1">Gunakan tombol <b>Hide</b> di daftar kiri untuk memperluas ruang chat, atau <b>Tandai Selesai Case</b> jika penanganan selesai.</div>
                </div>
              </div>

              <div id="chatAttachmentPreviewBar" class="px-3 py-2 border-top d-none" style="background:#fff8e1;">
                <div class="d-flex justify-content-between align-items-center small">
                  <span><i class="fas fa-paperclip mr-1"></i> Lampiran siap kirim: <b id="chatAttachmentName">-</b></span>
                  <button type="button" class="btn btn-xs btn-outline-danger" onclick="clearChatAttachment()">Batal</button>
                </div>
              </div>

              <div id="takeoverRecommendationBox" class="d-none border-top border-bottom bg-white px-3 py-2">
                <div class="d-flex justify-content-between align-items-center mb-1">
                  <div class="small font-weight-bold text-info"><i class="fas fa-lightbulb mr-1"></i>Rekomendasi Jawaban dari Materi Aktif</div>
                  <button type="button" class="btn btn-xs btn-light" onclick="closeTakeoverRecommendation()" title="Tutup">&times;</button>
                </div>
                <div id="takeoverRecommendationQuestion" class="small text-muted mb-1"></div>
                <textarea id="takeoverRecommendationText" class="form-control form-control-sm" rows="5" readonly></textarea>
                <div class="mt-2 d-flex gap-1">
                  <button type="button" class="btn btn-xs btn-primary mr-1" onclick="useTakeoverRecommendation()"><i class="fas fa-edit mr-1"></i>Gunakan untuk Balasan</button>
                  <button type="button" class="btn btn-xs btn-outline-secondary" onclick="copyTakeoverRecommendation()"><i class="fas fa-copy mr-1"></i>Salin</button>
                </div>
              </div>

              <div id="waEmojiPickerBox" class="wa-emoji-popover d-none">
                <div class="d-flex justify-content-between align-items-center mb-1 pb-1 border-bottom">
                  <span class="small font-weight-bold text-muted">Pilih Emoji WhatsApp</span>
                  <button type="button" class="btn btn-xs btn-light" onclick="toggleEmojiPicker(false)">&times;</button>
                </div>
                <div id="waEmojiGrid" class="d-flex flex-wrap"></div>
              </div>

              <div class="card-footer p-2 bg-light">
                <div id="liveChatReplyPreview" class="d-none mb-2 px-2 py-1 border-left border-primary bg-white rounded">
                  <div class="d-flex justify-content-between align-items-start">
                    <div class="small text-primary font-weight-bold">Membalas pertanyaan user</div>
                    <button type="button" class="close" style="font-size:18px;" onclick="clearLiveChatReply()" aria-label="Batalkan reply">&times;</button>
                  </div>
                  <div id="liveChatReplyText" class="small text-muted text-truncate"></div>
                </div>
                <form onsubmit="sendInteractiveChatMessage(event)" class="input-group input-group-sm">
                  <div class="input-group-prepend">
                    <button type="button" class="btn btn-outline-secondary" onclick="toggleEmojiPicker()" title="Sisipkan Emoji">😊</button>
                    <button type="button" class="btn btn-outline-secondary" onclick="document.getElementById('liveChatFileInput').click()" title="Kirim Media">
                      <i class="fas fa-paperclip"></i>
                    </button>
                  </div>
                  <input type="file" id="liveChatFileInput" class="d-none"
                         accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.zip,.txt"
                         onchange="onChatAttachmentSelected(this)">
                  <textarea id="liveChatTextInput" class="form-control"
                            rows="2" style="resize:vertical;min-height:38px;max-height:180px;"
                            placeholder="Ketik balasan petugas (Enter kirim, Alt+Enter baris baru)..."
                            autocomplete="off"
                            onkeydown="handleLiveChatTextKeydown(event)"></textarea>
                  <div class="input-group-append">
                    <button type="submit" id="btnSendLiveChat" class="btn btn-success font-weight-bold px-3">
                      <i class="fas fa-paper-plane mr-1"></i> Kirim
                    </button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        </div>

        <!-- MODAL KELOLA TAB MANDIRI -->
        <div class="modal fade" id="manageTabsModal" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-lg modal-dialog-centered" role="document">
            <div class="modal-content">
              <div class="modal-header py-2 bg-light">
                <h5 class="modal-title font-weight-bold"><i class="fas fa-folder-plus mr-1 text-primary"></i> Kelola Tab Percakapan Mandiri</h5>
                <button type="button" class="close btn-close" onclick="hideModalById('manageTabsModal')"><span>&times;</span></button>
              </div>
              <div class="modal-body">
                <form onsubmit="submitCreateCustomTab(event)" class="form-row align-items-end mb-3 pb-3 border-bottom">
                  <div class="col-md-5 mb-2 mb-md-0">
                    <label class="small font-weight-bold mb-1">Nama Tab Baru</label>
                    <input type="text" id="newTabLabelInput" class="form-control form-control-sm" placeholder="Contoh: Follow Up, VIP, Menunggu Berkas" required>
                  </div>
                  <div class="col-md-3 mb-2 mb-md-0">
                    <label class="small font-weight-bold mb-1">Ikon</label>
                    <select id="newTabIconInput" class="form-control form-control-sm">
                      <option value="fas fa-folder">📁 Folder</option>
                      <option value="fas fa-clock">⏳ Menunggu</option>
                      <option value="fas fa-star">⭐ Prioritas / VIP</option>
                      <option value="fas fa-user-check">👤 Follow Up</option>
                      <option value="fas fa-exclamation-circle">⚠️ Eskalasi</option>
                      <option value="fas fa-file-invoice">🧾 Berkas Pajak</option>
                    </select>
                  </div>
                  <div class="col-md-2 mb-2 mb-md-0">
                    <label class="small font-weight-bold mb-1">Warna Badge</label>
                    <select id="newTabColorInput" class="form-control form-control-sm">
                      <option value="primary">Biru</option>
                      <option value="warning">Kuning</option>
                      <option value="info">Cyan</option>
                      <option value="danger">Merah</option>
                      <option value="success">Hijau</option>
                      <option value="dark">Gelap</option>
                    </select>
                  </div>
                  <div class="col-md-2">
                    <button type="submit" class="btn btn-sm btn-primary btn-block font-weight-bold">+ Buat Tab</button>
                  </div>
                </form>

                <div class="table-responsive">
                  <table class="table table-sm table-bordered mb-0">
                    <thead class="thead-light">
                      <tr>
                        <th>Urutan</th>
                        <th>Nama Tab</th>
                        <th>Ikon</th>
                        <th>Warna</th>
                        <th class="text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody id="manageTabsTableBody"></tbody>
                  </table>
                </div>
              </div>
              <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" onclick="hideModalById('manageTabsModal')">Tutup</button>
              </div>
            </div>
          </div>
        </div>

        <!-- LIGHTBOX PREVIEW GAMBAR -->
        <div class="modal fade" id="chatImageLightboxModal" tabindex="-1" role="dialog" aria-hidden="true">
          <div class="modal-dialog modal-lg modal-dialog-centered" role="document">
            <div class="modal-content bg-dark text-white">
              <div class="modal-header py-2 border-secondary">
                <h6 class="modal-title" id="chatLightboxCaption">Pratinjau Gambar WhatsApp</h6>
                <button type="button" class="close text-white" onclick="hideModalById('chatImageLightboxModal')"><span>&times;</span></button>
              </div>
              <div class="modal-body text-center p-2">
                <img id="chatLightboxImg" src="" alt="Preview" class="img-fluid rounded" style="max-height:78vh;">
              </div>
              <div class="modal-footer py-2 border-secondary">
                <a id="chatLightboxDownload" href="#" download class="btn btn-sm btn-success"><i class="fas fa-download mr-1"></i> Unduh</a>
                <button type="button" class="btn btn-sm btn-secondary" onclick="hideModalById('chatImageLightboxModal')">Tutup</button>
              </div>
            </div>
          </div>
        </div>

        <script>
          const LOGS_CSRF_TOKEN = ${JSON.stringify(csrfToken)};
          const CHAT_BASE_PATH = ${JSON.stringify(BASE_PATH)};
          let currentThreadTab = ${JSON.stringify(activeTab)};
          let cachedTabsList = ${JSON.stringify(tabs)};
          let activeChatPhone = ${JSON.stringify(filterPhone)};
          let activeChatTakeover = false;
          let liveChatPendingReply = null;
          let currentMessagesList = [];
          let currentBoundaryMsgId = 0;
          let hideOldMessagesMode = false;
          let lastSyncedMaxId = 0;
          let presenceHideTimer = null;

          const QUICK_EMOJIS = [
            '🙏','👍','❤️','😊','😁','😂','🤝','✅','📌','📄',
            '📎','⏳','🔍','💡','⚠️','❌','🎉','👏','🙌','👌',
            '🏢','💼','📊','🧾','💳','📞','🕒','📍','🤖','👤'
          ];

          (function initEmojiGrid() {
            const grid = document.getElementById('waEmojiGrid');
            if (grid) {
              grid.innerHTML = QUICK_EMOJIS.map(em =>
                '<button type="button" class="wa-emoji-btn" onclick="insertChatEmoji(\\'' + em + '\\')">' + em + '</button>'
              ).join('');
            }
          })();

          function showModalById(id) {
            const el = document.getElementById(id);
            if (!el) return;
            if (window.bootstrap && window.bootstrap.Modal) {
              window.bootstrap.Modal.getOrCreateInstance(el).show();
            } else if (window.jQuery && window.jQuery(el).modal) {
              window.jQuery(el).modal('show');
            } else {
              el.classList.add('show');
              el.style.display = 'block';
            }
          }

          function hideModalById(id) {
            const el = document.getElementById(id);
            if (!el) return;
            if (window.bootstrap && window.bootstrap.Modal) {
              const inst = window.bootstrap.Modal.getInstance(el);
              if (inst) inst.hide();
            } else if (window.jQuery && window.jQuery(el).modal) {
              window.jQuery(el).modal('hide');
            }
            el.classList.remove('show');
            el.style.display = 'none';
          }

          function escChatHtml(str) {
            return String(str ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#039;');
          }

          function normalizeMatchPhone(p) {
            const raw = String(p || '').trim();
            const base = raw.split('@')[0].split(':')[0].replace(/\\D/g, '');
            if (!base) return '';
            return !raw.endsWith('@lid') && base.startsWith('0') ? '62' + base.slice(1) : base;
          }

          function sameChatPhone(a, b) {
            const na = normalizeMatchPhone(a);
            const nb = normalizeMatchPhone(b);
            return Boolean(na && nb && (na === nb || na.endsWith(nb) || nb.endsWith(na)));
          }

          function getLiveChatContactName(phone) {
            const thread = Array.from(document.querySelectorAll('#liveChatThreadList .chat-thread-item'))
              .find(el => sameChatPhone(el.getAttribute('data-thread-phone'), phone));
            return thread?.getAttribute('data-thread-contact-name') || '';
          }

          function updateLiveChatTargetLabel() {
            const badge = document.getElementById('liveChatTargetBadge');
            if (!badge || !activeChatPhone) return;
            const contactName = getLiveChatContactName(activeChatPhone);
            badge.textContent = contactName ? contactName + ' (' + activeChatPhone + ')' : activeChatPhone;
          }

          function formatWhatsAppText(raw) {
            let safe = escChatHtml(raw || '');
            safe = safe.replace(new RegExp('(https?://[^\\\\s<]+)', 'g'), '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
            safe = safe.replace(new RegExp('\\\\*([^\\\\s*][^*]*?)\\\\*', 'g'), '<strong>$1</strong>');
            safe = safe.replace(new RegExp('_([^\\\\s_][^_]*?)_', 'g'), '<em>$1</em>');
            return safe;
          }

          // HIDE / SHOW DAFTAR USER KIRI AGAR CHATBOX MELEBAR FULL SCREEN
          function toggleSidebarList(forceHide) {
            const sideCol = document.getElementById('liveChatSidebarCol');
            const mainCol = document.getElementById('liveChatMainCol');
            const showBtn = document.getElementById('btnShowSidebarList');
            if (!sideCol || !mainCol) return;

            const shouldHide = typeof forceHide === 'boolean' ? forceHide : !sideCol.classList.contains('d-none');
            sideCol.classList.toggle('d-none', shouldHide);
            mainCol.className = shouldHide ? 'col-12' : 'col-lg-8';
            if (showBtn) showBtn.classList.toggle('d-none', !shouldHide);
          }

          function renderDynamicTabsUi(tabs) {
            if (!Array.isArray(tabs)) return;
            cachedTabsList = tabs;

            const ul = document.getElementById('liveChatTabsUl');
            if (ul) {
              ul.innerHTML = tabs.map(t => {
                const isAct = t.tab_key === currentThreadTab;
                const countVal = t.tab_key === 'live' ? (t.unread_count || t.thread_count) : t.thread_count;
                return (
                  '<li class="nav-item">' +
                    '<a href="javascript:void(0)" data-tab-key="' + escChatHtml(t.tab_key) + '"' +
                    ' class="nav-link py-1 px-2 chat-dynamic-tab ' + (isAct ? 'active font-weight-bold' : '') + '"' +
                    ' onclick=\\'switchChatTab(' + JSON.stringify(t.tab_key) + ')\\'>' +
                      '<i class="' + escChatHtml(t.icon) + ' mr-1"></i> ' + escChatHtml(t.label) +
                      '<span class="badge badge-' + escChatHtml(t.badge_color || 'primary') + ' ml-1 tab-count-badge">' + countVal + '</span>' +
                    '</a>' +
                  '</li>'
                );
              }).join('');
            }

            const sel = document.getElementById('moveChatTabSelect');
            if (sel) {
              const prevVal = sel.value;
              sel.innerHTML = tabs.map(t =>
                '<option value="' + escChatHtml(t.tab_key) + '">' + escChatHtml(t.label) + '</option>'
              ).join('');
              if (prevVal && tabs.some(t => t.tab_key === prevVal)) sel.value = prevVal;
            }
          }

          async function switchChatTab(tabKey) {
            currentThreadTab = String(tabKey || 'live');
            await reloadThreadSidebar();
          }

          async function reloadThreadSidebar() {
            try {
              const q = document.getElementById('chatThreadSearchInput')?.value || '';
              const r = await fetch(
                CHAT_BASE_PATH + '/admin/api/live-chat/threads?tab=' + encodeURIComponent(currentThreadTab) +
                (q ? '&q=' + encodeURIComponent(q) : '')
              );
              const d = await r.json();
              if (!d.ok) return;

              if (Array.isArray(d.tabs)) {
                renderDynamicTabsUi(d.tabs);
              }

              const list = document.getElementById('liveChatThreadList');
              if (!list) return;

              if (!Array.isArray(d.threads) || !d.threads.length) {
                list.innerHTML =
                  '<div class="p-4 text-muted small text-center" id="emptyThreadsNotice">' +
                  '<i class="fas fa-inbox text-secondary fa-2x mb-2 d-block"></i>' +
                  'Belum ada percakapan pada tab ini.' +
                  '</div>';
                updateLiveChatTargetLabel();
                return;
              }

              list.innerHTML = d.threads.map(t => {
                const displayName = t.contact_name ? (t.contact_name + ' (' + t.phone + ')') : t.phone;
                const preview = String(t.last_message || '').replace(/\\s+/g, ' ').slice(0, 46);
                const unread = Number(t.unread_count || 0);
                const isActive = sameChatPhone(t.phone, activeChatPhone);
                const takeoverBadge = t.takeover
                  ? '<span class="badge badge-danger ml-1"><i class="fas fa-user-shield mr-1"></i>Ditangani ' + escChatHtml(t.takeoverAdminName || 'Admin') + '</span>'
                  : '';
                const reasonBadge = t.archive_reason === 'idle_timeout'
                  ? '<span class="badge badge-secondary ml-1">Idle &gt; 5m</span>'
                  : (t.archive_reason === 'case_solved' ? '<span class="badge badge-success ml-1">Selesai</span>' : '');
                return (
                  '<button type="button" data-thread-phone="' + escChatHtml(t.phone) + '"' +
                  ' data-thread-contact-name="' + escChatHtml(t.contact_name || '') + '"' +
                  ' class="list-group-item list-group-item-action py-2 px-3 chat-thread-item ' + (isActive ? 'active' : '') + '"' +
                  ' onclick=\\'openInteractiveChat(' + JSON.stringify(t.phone) + ', true)\\'>' +
                    '<div class="d-flex justify-content-between align-items-center">' +
                      '<span class="font-weight-bold text-truncate" style="max-width:72%;"><i class="fab fa-whatsapp text-success mr-1"></i> ' + escChatHtml(displayName) + '</span>' +
                      '<div>' +
                        (unread > 0 ? '<span class="badge badge-danger badge-pill">' + unread + ' Baru</span>' : '') +
                        takeoverBadge +
                        reasonBadge +
                      '</div>' +
                    '</div>' +
                    '<div class="small text-muted text-truncate thread-preview-text mt-1">' +
                      (t.last_direction === 'out' ? '↩ ' : '') + escChatHtml(preview) +
                    '</div>' +
                  '</button>'
                );
              }).join('');
              updateLiveChatTargetLabel();
            } catch (err) {
              console.warn('Gagal memperbarui thread sidebar:', err);
            }
          }

          async function moveChatToTab(phone, tabKey, reason) {
            if (!phone) return;
            await fetch(CHAT_BASE_PATH + '/admin/api/live-chat/move-tab', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
              body: JSON.stringify({ phone, tabKey, reason })
            });
            await reloadThreadSidebar();
          }

          async function markCaseDone() {
            if (!activeChatPhone) return alert('Pilih kontak terlebih dahulu.');
            await moveChatToTab(activeChatPhone, 'done', 'case_solved');
            const sel = document.getElementById('moveChatTabSelect');
            if (sel) sel.value = 'done';
          }

          async function moveActiveChatToSelectedTab() {
            if (!activeChatPhone) return alert('Pilih kontak terlebih dahulu.');
            const sel = document.getElementById('moveChatTabSelect');
            const targetTab = sel ? sel.value : 'done';
            await moveChatToTab(activeChatPhone, targetTab, targetTab === 'done' ? 'case_solved' : 'manual_move');
          }

          // KELOLA TAB MANDIRI (BUAT, UBAH, HAPUS)
          function openManageTabsModal() {
            renderManageTabsTable();
            showModalById('manageTabsModal');
          }

          function renderManageTabsTable() {
            const tbody = document.getElementById('manageTabsTableBody');
            if (!tbody) return;
            tbody.innerHTML = cachedTabsList.map(t => {
              const isSys = Number(t.is_system) === 1;
              return (
                '<tr>' +
                  '<td style="width:75px;"><input type="number" id="tabOrd_' + escChatHtml(t.tab_key) + '" class="form-control form-control-sm" value="' + Number(t.sort_order || 10) + '" min="1" max="999"></td>' +
                  '<td><input type="text" id="tabLbl_' + escChatHtml(t.tab_key) + '" class="form-control form-control-sm" value="' + escChatHtml(t.label) + '"></td>' +
                  '<td><input type="text" id="tabIco_' + escChatHtml(t.tab_key) + '" class="form-control form-control-sm" value="' + escChatHtml(t.icon) + '"></td>' +
                  '<td>' +
                    '<select id="tabCol_' + escChatHtml(t.tab_key) + '" class="form-control form-control-sm">' +
                      ['primary','secondary','success','danger','warning','info','dark'].map(c =>
                        '<option value="' + c + '" ' + (t.badge_color === c ? 'selected' : '') + '>' + c + '</option>'
                      ).join('') +
                    '</select>' +
                  '</td>' +
                  '<td class="text-right text-nowrap">' +
                    '<button type="button" class="btn btn-xs btn-success mr-1" onclick=\\'saveCustomTabRow(' + JSON.stringify(t.tab_key) + ')\\'>Simpan</button>' +
                    (isSys
                      ? '<span class="badge badge-light border">Bawaan</span>'
                      : '<button type="button" class="btn btn-xs btn-outline-danger" onclick=\\'removeCustomTabRow(' + JSON.stringify(t.tab_key) + ')\\'>Hapus</button>') +
                  '</td>' +
                '</tr>'
              );
            }).join('');
          }

          async function submitCreateCustomTab(ev) {
            ev.preventDefault();
            const label = document.getElementById('newTabLabelInput').value.trim();
            const icon = document.getElementById('newTabIconInput').value;
            const badgeColor = document.getElementById('newTabColorInput').value;
            if (!label) return;

            const r = await fetch(CHAT_BASE_PATH + '/admin/api/live-chat/tabs/create', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
              body: JSON.stringify({ label, icon, badgeColor })
            });
            const d = await r.json();
            if (!d.ok) return alert(d.error || 'Gagal membuat tab');

            document.getElementById('newTabLabelInput').value = '';
            renderDynamicTabsUi(d.tabs);
            renderManageTabsTable();
          }

          async function saveCustomTabRow(tabKey) {
            const label = document.getElementById('tabLbl_' + tabKey)?.value || '';
            const icon = document.getElementById('tabIco_' + tabKey)?.value || 'fas fa-folder';
            const badgeColor = document.getElementById('tabCol_' + tabKey)?.value || 'primary';
            const sortOrder = document.getElementById('tabOrd_' + tabKey)?.value || 10;

            const r = await fetch(CHAT_BASE_PATH + '/admin/api/live-chat/tabs/update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
              body: JSON.stringify({ tabKey, label, icon, badgeColor, sortOrder })
            });
            const d = await r.json();
            if (!d.ok) return alert(d.error || 'Gagal mengubah tab');

            renderDynamicTabsUi(d.tabs);
            renderManageTabsTable();
          }

          async function removeCustomTabRow(tabKey) {
            if (!confirm('Hapus tab ini? Percakapan di dalamnya akan dikembalikan ke tab Pesan Masuk.')) return;
            const r = await fetch(CHAT_BASE_PATH + '/admin/api/live-chat/tabs/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
              body: JSON.stringify({ tabKey })
            });
            const d = await r.json();
            if (!d.ok) return alert(d.error || 'Gagal menghapus tab');

            if (currentThreadTab === tabKey) currentThreadTab = 'live';
            renderDynamicTabsUi(d.tabs);
            renderManageTabsTable();
            await reloadThreadSidebar();
          }

          function toggleHideOldMessages() {
            hideOldMessagesMode = !hideOldMessagesMode;
            const btn = document.getElementById('btnToggleOldMessages');
            if (btn) {
              btn.textContent = hideOldMessagesMode ? 'Tampilkan Chat Lama' : 'Sembunyikan Chat Lama';
            }
            renderAllChatMessages(true);
          }

          function toggleChatFullscreen(forceState) {
            const wrap = document.getElementById('liveChatWrapper');
            const btn = document.getElementById('btnToggleFullscreenChat');
            if (!wrap) return;
            const willFull = typeof forceState === 'boolean' ? forceState : !wrap.classList.contains('chat-fullscreen');
            wrap.classList.toggle('chat-fullscreen', willFull);
            document.body.style.overflow = willFull ? 'hidden' : '';
            if (btn) {
              btn.innerHTML = willFull
                ? '<i class="fas fa-compress mr-1"></i> Keluar Fullscreen'
                : '<i class="fas fa-expand mr-1"></i> Fullscreen';
            }
          }

          document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
              const wrap = document.getElementById('liveChatWrapper');
              if (wrap && wrap.classList.contains('chat-fullscreen')) toggleChatFullscreen(false);
              toggleEmojiPicker(false);
            }
          });

          function toggleEmojiPicker(forceShow) {
            const box = document.getElementById('waEmojiPickerBox');
            if (!box) return;
            const show = typeof forceShow === 'boolean' ? forceShow : box.classList.contains('d-none');
            box.classList.toggle('d-none', !show);
          }

          function insertChatEmoji(emoji) {
            const inp = document.getElementById('liveChatTextInput');
            if (!inp) return;
            const start = inp.selectionStart || inp.value.length;
            const end = inp.selectionEnd || inp.value.length;
            inp.value = inp.value.slice(0, start) + emoji + inp.value.slice(end);
            inp.focus();
            inp.selectionStart = inp.selectionEnd = start + emoji.length;
          }

          function handleLiveChatTextKeydown(event) {
            if (event.key === 'Enter' && event.altKey) {
              event.preventDefault();
              const input = event.currentTarget;
              const start = input.selectionStart || input.value.length;
              const end = input.selectionEnd || input.value.length;
              input.value = input.value.slice(0, start) + '\\n' + input.value.slice(end);
              input.selectionStart = input.selectionEnd = start + 1;
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey) {
              event.preventDefault();
              const form = event.currentTarget.closest('form');
              if (form) form.requestSubmit();
            }
          }

          function setLiveChatReply(message) {
            if (!message) return;
            liveChatPendingReply = {
              waMsgId: String(message.wa_msg_id || '').trim(),
              text: String(message.message || '').trim()
            };
            if (!liveChatPendingReply.waMsgId) {
              liveChatPendingReply = null;
              return;
            }
            const preview = document.getElementById('liveChatReplyPreview');
            const previewText = document.getElementById('liveChatReplyText');
            if (preview) preview.classList.remove('d-none');
            if (previewText) previewText.textContent = liveChatPendingReply.text;
          }

          function clearLiveChatReply() {
            liveChatPendingReply = null;
            document.getElementById('liveChatReplyPreview')?.classList.add('d-none');
          }

          function onChatAttachmentSelected(input) {
            const bar = document.getElementById('chatAttachmentPreviewBar');
            const nameEl = document.getElementById('chatAttachmentName');
            if (!input.files || !input.files.length) {
              bar.classList.add('d-none');
              return;
            }
            const f = input.files[0];
            nameEl.textContent = f.name + ' (' + Math.max(1, Math.round(f.size / 1024)) + ' KB)';
            bar.classList.remove('d-none');
          }

          function clearChatAttachment() {
            const inp = document.getElementById('liveChatFileInput');
            const bar = document.getElementById('chatAttachmentPreviewBar');
            if (inp) inp.value = '';
            if (bar) bar.classList.add('d-none');
          }

          function openChatLightbox(url, caption) {
            const img = document.getElementById('chatLightboxImg');
            const cap = document.getElementById('chatLightboxCaption');
            const dl = document.getElementById('chatLightboxDownload');
            if (img) img.src = url;
            if (cap) cap.textContent = caption || 'Pratinjau Gambar WhatsApp';
            if (dl) dl.href = url;
            showModalById('chatImageLightboxModal');
          }

          function renderSingleBubbleHtml(m, isOldMessage = false) {
            const isOut = m.direction === 'out';
            const align = isOut ? 'justify-content-end' : 'justify-content-start';
            const type = m.msg_type || 'text';
            const isSticker = type === 'sticker';
            const bubbleCls = isSticker ? 'wa-bubble wa-bubble-sticker' : ('wa-bubble ' + (isOut ? 'wa-bubble-out' : 'wa-bubble-in'));
            const timeStr = m.created_at
              ? new Date(m.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
              : '';

            let meta = m.meta || {};
            if (typeof m.meta_json === 'string' && m.meta_json) {
              try { meta = JSON.parse(m.meta_json); } catch (err) { console.warn('Gagal mem-parsing meta_json:', err.message); }
            }

            const senderLabel = isOut
              ? (String(m.source || '').includes('admin') ? '👤 Petugas (' + escChatHtml(m.source) + ')' : '🤖 Bot (' + escChatHtml(m.source || 'bot') + ')')
              : '📱 Wajib Pajak';

            const quotedHtml = m.quoted_text
              ? '<div class="wa-quoted-box"><i class="fas fa-reply mr-1"></i>' + escChatHtml(m.quoted_text) + '</div>'
              : '';

            let mediaHtml = '';
            const rawCaption = String(m.message || '');
            const isPlaceholderCaption = ['📷', '💟', '🎬', '🎤', '🎵', '📄', '📍', '👤'].some(ic => rawCaption.startsWith(ic));

            if (type === 'image' && m.media_url) {
              const capArg = JSON.stringify(isPlaceholderCaption ? 'Gambar WhatsApp' : rawCaption);
              mediaHtml =
                '<div class="mb-1">' +
                  '<img src="' + escChatHtml(m.media_url) + '" alt="Image" class="img-fluid rounded" style="max-height:240px;cursor:pointer;" onclick=\\'openChatLightbox(' + escChatHtml(JSON.stringify(m.media_url)) + ', ' + escChatHtml(capArg) + ')\\'>' +
                '</div>';
            } else if (type === 'sticker' && m.media_url) {
              mediaHtml = '<img src="' + escChatHtml(m.media_url) + '" alt="Sticker" style="width:145px;height:145px;object-fit:contain;">';
            } else if (type === 'video' && m.media_url) {
              mediaHtml =
                '<div class="mb-1"><video controls preload="metadata" class="rounded w-100" style="max-height:250px;background:#000;">' +
                '<source src="' + escChatHtml(m.media_url) + '" type="' + escChatHtml(m.media_mime || 'video/mp4') + '"></video></div>';
            } else if ((type === 'ptt' || type === 'audio') && m.media_url) {
              mediaHtml =
                '<div class="mb-1 p-1 rounded" style="background:rgba(0,0,0,0.04);min-width:240px;">' +
                  '<div class="small font-weight-bold text-success mb-1">' + (type === 'ptt' ? '🎤 Voice Note' : '🎵 Audio') + '</div>' +
                  '<audio controls preload="metadata" style="width:100%;height:34px;"><source src="' + escChatHtml(m.media_url) + '" type="' + escChatHtml(m.media_mime || 'audio/ogg') + '"></audio>' +
                '</div>';
            } else if (type === 'document' && m.media_url) {
              const docName = m.media_name || 'Dokumen';
              mediaHtml =
                '<div class="p-2 mb-1 rounded border bg-light d-flex align-items-center justify-content-between" style="gap:8px;">' +
                  '<div class="text-truncate"><i class="fas fa-file-alt text-primary mr-1"></i> <b>' + escChatHtml(docName) + '</b></div>' +
                  '<a href="' + escChatHtml(m.media_url) + '" download="' + escChatHtml(docName) + '" class="btn btn-xs btn-primary text-nowrap"><i class="fas fa-download"></i> Unduh</a>' +
                '</div>';
            } else if (type === 'location') {
              const lat = Number(meta.lat || 0);
              const lng = Number(meta.lng || 0);
              mediaHtml =
                '<div class="p-2 mb-1 rounded border bg-light">' +
                  '<div class="font-weight-bold text-danger"><i class="fas fa-map-marker-alt mr-1"></i> ' + escChatHtml(meta.name || 'Lokasi WhatsApp') + '</div>' +
                  '<a href="https://www.google.com/maps?q=' + lat + ',' + lng + '" target="_blank" class="btn btn-xs btn-outline-danger mt-1">Buka Google Maps</a>' +
                '</div>';
            } else if (type === 'contact') {
              const contacts = Array.isArray(meta.contacts) ? meta.contacts : [];
              mediaHtml = contacts.map(c =>
                '<div class="p-2 mb-1 rounded border bg-light"><div class="font-weight-bold"><i class="fas fa-user-circle text-info mr-1"></i> ' + escChatHtml(c.displayName || 'Kontak') + '</div><div class="small text-muted">' + escChatHtml(c.phone || '-') + '</div></div>'
              ).join('');
            }

            const showTextBody = !isSticker && rawCaption && !(mediaHtml && isPlaceholderCaption);
            const textHtml = showTextBody
              ? '<div style="white-space:pre-line;font-size:13.5px;line-height:1.42;">' + formatWhatsAppText(rawCaption) + '</div>'
              : '';

            const answerTrace = isOut && meta.trace && typeof meta.trace === 'object' ? meta.trace : null;
            const answerTraceInfo = answerTrace && answerTrace.answer ? answerTrace.answer : {};
            const answerTraceLabel = [
              answerTraceInfo.type || 'chatbot',
              answerTraceInfo.provider || '',
              answerTraceInfo.model || '',
              answerTraceInfo.localSynthesisEnabled === true
                ? (
                    answerTraceInfo.localSynthesisUsed === true
                      ? 'AI lokal: Qwen digunakan'
                      : answerTraceInfo.localSynthesisAttempted === true
                        ? 'Qwen dicoba, tidak dipakai: ' + String(answerTraceInfo.localSynthesisError || 'inferensi gagal').slice(0, 180)
                        : 'Qwen dilewati: ' + String(answerTraceInfo.localSynthesisSkipReason || 'konteks tidak lolos').slice(0, 120)
                  )
                : answerTraceInfo.localSynthesisEnabled === false
                  ? 'Qwen nonaktif pada jawaban ini'
                  : '',
              answerTraceInfo.summaryEnabled === true
                ? (
                    answerTraceInfo.localSynthesisUsed === true
                      ? 'Ringkasan NLP tidak dipakai pada jawaban ini'
                      : answerTraceInfo.summaryUsed === true
                      ? 'Ringkasan: fast-ai-text-summary dipanggil ' + Number(answerTraceInfo.summaryCalls || 0) + ' kali'
                      : answerTraceInfo.summaryPackageAvailable === false
                        ? 'Ringkasan: ON, tetapi package tidak tersedia'
                        : answerTraceInfo.summaryActive === false
                          ? 'Ringkasan: ON, tetapi tidak aktif'
                          : 'Ringkasan: ON, package tidak menghasilkan ringkasan'
                  )
                : answerTraceInfo.summaryEnabled === false
                  ? 'Ringkasan: nonaktif'
                  : ''
            ].filter(Boolean).join(' · ');
            const answerTraceHtml = answerTrace
              ? '<details class="small mt-1"><summary>Jejak jawaban: ' + escChatHtml(answerTraceLabel) + '</summary>' +
                '<pre class="mt-1 p-2 rounded bg-light" style="white-space:pre-wrap;max-height:260px;overflow:auto;">' +
                escChatHtml(JSON.stringify(answerTrace, null, 2).slice(0, 12000)) + '</pre></details>'
              : '';

            const reactions = Array.isArray(meta.reactions) ? meta.reactions : [];
            const reactionsHtml = reactions.length
              ? '<div class="wa-reaction-pill">' + reactions.map(r => escChatHtml(r.emoji)).join(' ') + '</div>'
              : '';

            const reactBtnHtml = m.wa_msg_id
              ? '<span class="wa-react-trigger text-muted" title="Beri Reaction ❤️" onclick=\\'sendQuickReaction(' + JSON.stringify(m.wa_msg_id) + ', "❤️")\\'>❤️</span>'
              : '';
            const recommendBtnHtml = !isOut && activeChatTakeover && String(rawCaption || '').trim()
              ? '<button type="button" class="btn btn-xs btn-outline-info mt-1" ' +
                'onclick=\\'requestTakeoverRecommendationForMessage(' + JSON.stringify(String(m.id || 0)) + ')\\' ' +
                'title="Cari rekomendasi jawaban untuk pertanyaan ini">' +
                '<i class="fas fa-lightbulb mr-1"></i>Rekomendasi Jawaban</button>'
              : '';

            return (
              '<div class="d-flex ' + align + ' align-items-center mb-2 wa-msg-row ' + (isOldMessage ? 'wa-old-msg-row' : '') + '">' +
                (isOut ? reactBtnHtml : '') +
                '<div class="' + bubbleCls + '">' +
                  (!isSticker ? '<div class="small font-weight-bold text-muted mb-1" style="font-size:11px;">' + senderLabel + '</div>' : '') +
                  quotedHtml +
                  mediaHtml +
                  textHtml +
                  answerTraceHtml +
                  recommendBtnHtml +
                  '<div class="d-flex justify-content-between align-items-center mt-1" style="gap:8px;">' +
                    reactionsHtml +
                    '<span class="text-muted ml-auto" style="font-size:10.5px;">' + timeStr + '</span>' +
                  '</div>' +
                '</div>' +
                (!isOut ? reactBtnHtml : '') +
              '</div>'
            );
          }

          function renderAllChatMessages(scrollToBottom = true) {
            const box = document.getElementById('liveChatMessages');
            const toggleOldBtn = document.getElementById('btnToggleOldMessages');
            if (!box) return;

            if (!currentMessagesList.length) {
              if (toggleOldBtn) toggleOldBtn.classList.add('d-none');
              box.replaceChildren();
              const emptyDiv = document.createElement('div');
              emptyDiv.className = 'text-center text-muted py-5';
              const phoneBold = document.createElement('b');
              phoneBold.textContent = String(activeChatPhone || '');
              emptyDiv.append(
                document.createTextNode('Belum ada percakapan dengan nomor '),
                phoneBold,
                document.createTextNode('.')
              );
              box.appendChild(emptyDiv);
              return;
            }

            const hasOldMessages = currentBoundaryMsgId > 0 && currentMessagesList.some(m => Number(m.id || 0) <= currentBoundaryMsgId);
            const hasNewMessages = currentBoundaryMsgId > 0 && currentMessagesList.some(m => Number(m.id || 0) > currentBoundaryMsgId);

            if (toggleOldBtn) {
              toggleOldBtn.classList.toggle('d-none', !(hasOldMessages && hasNewMessages));
            }

            let htmlParts = [];
            let dividerInserted = false;

            for (const m of currentMessagesList) {
              const idNum = Number(m.id || 0);
              const isOld = currentBoundaryMsgId > 0 && idNum <= currentBoundaryMsgId;

              if (!isOld && hasOldMessages && !dividerInserted) {
                dividerInserted = true;
                htmlParts.push('<div class="wa-session-divider"><span>🆕 PESAN BARU (Sesi Aktif)</span></div>');
              }

              if (isOld && hideOldMessagesMode && hasNewMessages) {
                continue;
              }

              htmlParts.push(renderSingleBubbleHtml(m, isOld && hasNewMessages));
            }

            box.innerHTML = htmlParts.join('');
            if (scrollToBottom) {
              box.scrollTop = box.scrollHeight;
            }
          }

          function openInteractiveChat(phone, focus = false) {
            const clean = String(phone || '').trim();
            if (!clean) return;
            activeChatPhone = clean;
            clearLiveChatReply();
            lastSyncedMaxId = 0;
            hideOldMessagesMode = false;
            document.getElementById('liveChatPhoneInput').value = clean;
            updateLiveChatTargetLabel();
            document.getElementById('liveChatPresenceBadge').classList.add('d-none');

            document.querySelectorAll('#liveChatThreadList .chat-thread-item').forEach(el => {
              el.classList.toggle('active', sameChatPhone(el.getAttribute('data-thread-phone'), clean));
            });

            refreshLiveChatbox(true, true).then(() => {
              reloadThreadSidebar();
              if (focus) document.getElementById('liveChatTextInput')?.focus();
            });
          }

          async function refreshLiveChatbox(forceScroll = false, isInitialOpen = false) {
            if (!activeChatPhone) return;
            try {
              const r = await fetch(CHAT_BASE_PATH + '/admin/api/logs/conversation?phone=' + encodeURIComponent(activeChatPhone));
              const d = await r.json();
              if (!d.ok) return;

              activeChatTakeover = Boolean(d.takeover);
              const modeBadge = document.getElementById('liveChatModeBadge');
              const toggleBtn = document.getElementById('btnToggleTakeoverChat');

              if (activeChatTakeover) {
                modeBadge.className = 'badge badge-danger';
                modeBadge.textContent = '🔴 Ditangani Admin: ' + (d.takeoverAdminName || 'Admin');
                toggleBtn.className = 'btn btn-xs btn-outline-secondary';
                toggleBtn.textContent = 'Kembalikan ke Bot';
              } else {
                modeBadge.className = 'badge badge-success';
                modeBadge.textContent = '🟢 Bot Otomatis';
                toggleBtn.className = 'btn btn-xs btn-warning font-weight-bold';
                toggleBtn.textContent = 'Ambil Alih (30 Mnt)';
                closeTakeoverRecommendation();
              }

              if (d.tabKey) {
                const sel = document.getElementById('moveChatTabSelect');
                if (sel && Array.from(sel.options).some(o => o.value === d.tabKey)) {
                  sel.value = d.tabKey;
                }
              }

              if (isInitialOpen && typeof d.boundaryMsgId === 'number') {
                currentBoundaryMsgId = d.boundaryMsgId;
              }

              const incomingList = Array.isArray(d.messages) ? d.messages : [];
              const newestId = incomingList.length ? Number(incomingList[incomingList.length - 1].id || 0) : 0;

              if (forceScroll || newestId !== lastSyncedMaxId || incomingList.length !== currentMessagesList.length) {
                lastSyncedMaxId = newestId;
                currentMessagesList = incomingList;
                renderAllChatMessages(true);
              }
            } catch (err) { console.warn('Gagal memproses pembaruan chat real-time:', err); }
          }

          function closeTakeoverRecommendation() {
            const box = document.getElementById('takeoverRecommendationBox');
            if (box) box.classList.add('d-none');
          }

          function requestTakeoverRecommendationForMessage(messageId) {
            if (!activeChatTakeover) return alert('Aktifkan takeover terlebih dahulu.');
            const message = currentMessagesList.find((item) =>
              String(item.id || '') === String(messageId || '')
            );
            if (!message) return alert('Pertanyaan tidak ditemukan. Muat ulang Live Chat lalu coba lagi.');
            setLiveChatReply(message);
            return requestTakeoverRecommendation(String(message.message || '').trim());
          }

          async function requestTakeoverRecommendation(questionOverride) {
            if (!activeChatPhone) return alert('Pilih atau masukkan nomor WA terlebih dahulu.');
            if (!activeChatTakeover) return alert('Aktifkan takeover terlebih dahulu.');
            const box = document.getElementById('takeoverRecommendationBox');
            const textEl = document.getElementById('takeoverRecommendationText');
            const questionEl = document.getElementById('takeoverRecommendationQuestion');
            box?.classList.remove('d-none');
            if (textEl) textEl.value = 'Menganalisis pertanyaan dan seluruh materi aktif...';
            try {
              const r = await fetch(CHAT_BASE_PATH + '/admin/api/logs/takeover-recommendation', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
                body: JSON.stringify({
                  phone: activeChatPhone,
                  question: String(questionOverride || '').trim()
                })
              });
              const d = await r.json().catch(() => ({}));
              if (!r.ok || d.ok === false) throw new Error(d.error || ('HTTP ' + r.status));
              if (questionEl) questionEl.textContent = 'Pertanyaan: ' + String(d.question || '').replace(/\\s+/g, ' ').slice(0, 500);
              if (textEl) textEl.value = d.recommendation || '';
            } catch (err) {
              if (textEl) textEl.value = 'Gagal mendapatkan rekomendasi: ' + err.message;
            }
          }

          function useTakeoverRecommendation() {
            const textEl = document.getElementById('takeoverRecommendationText');
            const inputEl = document.getElementById('liveChatTextInput');
            if (!textEl?.value || textEl.value.startsWith('Menganalisis') || textEl.value.startsWith('Gagal')) return;
            if (inputEl) {
              inputEl.value = textEl.value;
              inputEl.focus();
            }
          }

          async function copyTakeoverRecommendation() {
            const text = document.getElementById('takeoverRecommendationText')?.value || '';
            if (!text) return;
            if (navigator.clipboard) await navigator.clipboard.writeText(text);
          }

          async function toggleChatTakeover() {
            if (!activeChatPhone) return alert('Pilih atau masukkan nomor WA terlebih dahulu.');
            const nextMinutes = activeChatTakeover ? 0 : 30;
            try {
              const r = await fetch(CHAT_BASE_PATH + '/admin/api/logs/takeover-toggle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
                body: JSON.stringify({ phone: activeChatPhone, minutes: nextMinutes })
              });
              const d = await r.json().catch(() => ({}));
              if (!r.ok || d.ok === false) {
                throw new Error(d.error || ('HTTP ' + r.status));
              }
              await refreshLiveChatbox(false);
              await reloadThreadSidebar();
            } catch (err) {
              alert('Gagal mengubah status takeover: ' + err.message);
            }
          }

          async function sendQuickReaction(waMsgId, emoji) {
            if (!activeChatPhone || !waMsgId) return;
            await fetch(CHAT_BASE_PATH + '/admin/api/logs/react-chat', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
              body: JSON.stringify({ phone: activeChatPhone, waMsgId, emoji })
            });
          }

          async function sendInteractiveChatMessage(ev) {
            if (ev) ev.preventDefault();
            const phone = String(document.getElementById('liveChatPhoneInput').value || activeChatPhone).trim();
            const inputEl = document.getElementById('liveChatTextInput');
            const fileEl = document.getElementById('liveChatFileInput');
            const btnEl = document.getElementById('btnSendLiveChat');
            const msg = String(inputEl.value || '').trim();
            const hasFile = fileEl && fileEl.files && fileEl.files.length > 0;

            if (!phone || (!msg && !hasFile)) return;

            activeChatPhone = phone;
            toggleEmojiPicker(false);
            btnEl.disabled = true;
            btnEl.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';

            try {
              let resp;
              if (hasFile) {
                const fd = new FormData();
                fd.append('phone', phone);
                fd.append('message', msg);
                if (liveChatPendingReply?.waMsgId) fd.append('replyToWaMsgId', liveChatPendingReply.waMsgId);
                if (liveChatPendingReply?.text) fd.append('replyToText', liveChatPendingReply.text);
                fd.append('file', fileEl.files[0]);
                resp = await fetch(CHAT_BASE_PATH + '/admin/api/logs/send-chat-media?_csrf=' + encodeURIComponent(LOGS_CSRF_TOKEN), {
                  method: 'POST',
                  headers: { 'x-csrf-token': LOGS_CSRF_TOKEN },
                  body: fd
                });
              } else {
                resp = await fetch(CHAT_BASE_PATH + '/admin/api/logs/send-chat', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-csrf-token': LOGS_CSRF_TOKEN },
                body: JSON.stringify({
                  phone,
                  message: msg,
                  replyToWaMsgId: liveChatPendingReply?.waMsgId || '',
                  replyToText: liveChatPendingReply?.text || ''
                })
                });
              }

              const d = await resp.json();
              if (!d.ok) {
                alert('Gagal mengirim: ' + (d.error || 'Unknown error'));
              } else {
                inputEl.value = '';
                clearChatAttachment();
                clearLiveChatReply();
                await refreshLiveChatbox(true);
                await reloadThreadSidebar();
              }
            } catch (e) {
              alert('Error koneksi: ' + e.message);
            } finally {
              btnEl.disabled = false;
              btnEl.innerHTML = '<i class="fas fa-paper-plane mr-1"></i> Kirim';
              inputEl.focus();
            }
          }

          (function connectChatSse() {
            const dot = document.getElementById('sseLiveDot');
            if (!window.EventSource) return;

            const es = new EventSource(CHAT_BASE_PATH + '/admin/api/live-chat/stream');
            es.addEventListener('connected', function () {
              window.__sseConnected = true;
              if (dot) {
                dot.className = 'badge badge-success ml-1';
                dot.textContent = 'LIVE';
              }
            });

            es.addEventListener('message', function (ev) {
              try {
                const item = JSON.parse(ev.data);
                if (!item || !item.phone) return;
                reloadThreadSidebar();
                if (activeChatPhone && sameChatPhone(item.phone, activeChatPhone)) {
                  refreshLiveChatbox(true);
                }
              } catch (err) {
                console.warn('Error parsing live chat SSE message:', err);
              }
            });

            ['thread_updated', 'thread_archived', 'thread_moved', 'tabs_updated'].forEach(evtName => {
              es.addEventListener(evtName, function () {
                reloadThreadSidebar();
              });
            });

            es.addEventListener('reaction', function (ev) {
              try {
                const data = JSON.parse(ev.data);
                if (!activeChatPhone || !sameChatPhone(data.phone, activeChatPhone)) return;
                const target = currentMessagesList.find(m => m.wa_msg_id === data.targetMsgId || String(m.id) === String(data.targetLogId));
                if (target) {
                  target.meta = Object.assign({}, target.meta, { reactions: data.reactions || [] });
                  renderAllChatMessages(false);
                }
              } catch (err) {
                console.warn('Error parsing live chat reaction SSE message:', err);
              }
            });

            es.addEventListener('presence', function (ev) {
              try {
                const data = JSON.parse(ev.data);
                if (!activeChatPhone || !sameChatPhone(data.phone, activeChatPhone)) return;
                const badge = document.getElementById('liveChatPresenceBadge');
                if (!badge) return;
                if (data.state === 'composing' || data.state === 'recording') {
                  badge.textContent = data.state === 'recording' ? '🎤 merekam suara...' : '✍️ sedang mengetik...';
                  badge.classList.remove('d-none');
                  clearTimeout(presenceHideTimer);
                  presenceHideTimer = setTimeout(() => badge.classList.add('d-none'), 6000);
                } else {
                  badge.classList.add('d-none');
                }
             } catch (err) {
                console.warn('Error parsing live chat presence SSE message:', err);
              }
            });

            es.onerror = function () {
              window.__sseConnected = false;
              if (dot) {
                dot.className = 'badge badge-warning ml-1';
                dot.textContent = 'RECONNECTING';
              }
            };
          })();

          if (activeChatPhone) openInteractiveChat(activeChatPhone, false);
          setInterval(() => {
            if (!window.__sseConnected) {
              reloadThreadSidebar();
              if (activeChatPhone) refreshLiveChatbox(false);
            }
          }, 4000);
        </script>
      `;

      return renderPage(req, res, {
        title: 'Live Chat WA',
        activeMenu: 'live-chat',
        csrfToken,
        content: bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat Live Chat WA: ' + escapeHtml(err.message));
    }
  });

  // ==========================================================================
  // 7. MENU LOG WA (/admin/logs) — LOG FILE SISTEM & RIWAYAT DB
  // ==========================================================================
  app.get(`${BASE_PATH}/admin/logs/view`, adminSession, (req, res) => {
    try {
      const filename = path.basename(String(req.query.file || '').trim());
      if (!filename || !filename.endsWith('.log') || !LOG_DIR) {
        return res.status(400).json({ ok: false, error: 'File log tidak valid.' });
      }
      const fullPath = path.join(LOG_DIR, filename);
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ ok: false, error: 'File log tidak ditemukan.' });
      }
      const requestedLines = Number(req.query.lines || 200);
      const lines = Number.isFinite(requestedLines) ? Math.max(50, Math.min(2000, requestedLines)) : 200;
      const search = String(req.query.q || '').trim().toLowerCase().slice(0, 200);
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, content: readLogTail(fullPath, lines, search) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: `Gagal membaca log: ${err.message}` });
    }
  });

  app.get(`${BASE_PATH}/admin/logs`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(
        req,
        res,
        `${BASE_PATH}/admin/dashboard`,
        'Database MySQL sedang offline. Koneksikan MySQL terlebih dahulu.',
        'warning'
      );
    }
    try {
      await chatRealtime.ensureChatMediaSchema(db);
      const filterPhone = chatRealtime.normalizeThreadPhone(req.query.phone || '');
      const selectedFile = path.basename(String(req.query.file || '').trim());
      const requestedLines = Number(req.query.lines || 200);
      const tailLines = Number.isFinite(requestedLines) ? Math.max(50, Math.min(2000, requestedLines)) : 200;
      const logSearch = String(req.query.q || '').trim().toLowerCase().slice(0, 200);
      const requestedBeforeId = Number(req.query.history_before || 0);
      const requestedAfterId = Number(req.query.history_after || 0);
      const historyBeforeId =
        Number.isSafeInteger(requestedBeforeId) && requestedBeforeId > 0 ? requestedBeforeId : 0;
      const historyAfterId =
        !historyBeforeId && Number.isSafeInteger(requestedAfterId) && requestedAfterId > 0
          ? requestedAfterId
          : 0;
      const historyPageSize = 50;
      const csrfToken = getCsrf(req);

      let logFiles = [];
      if (LOG_DIR && fs.existsSync(LOG_DIR)) {
        logFiles = fs
          .readdirSync(LOG_DIR)
          .filter((f) => f.endsWith('.log'))
          .sort()
          .reverse();
      }

      const activeLogFile = selectedFile && logFiles.includes(selectedFile) ? selectedFile : logFiles[0] || '';
      let logFileContent = 'Belum ada file log di folder logs/.';

      if (activeLogFile) {
        const fullLogPath = path.join(LOG_DIR, activeLogFile);
        if (fs.existsSync(fullLogPath)) {
          logFileContent = readLogTail(fullLogPath, tailLines, logSearch);
        }
      }

      const fileOptionsHtml = logFiles.length
        ? logFiles
            .map(
              (f) =>
                `<option value="${escapeHtml(f)}" ${f === activeLogFile ? 'selected' : ''}>${escapeHtml(f)}</option>`
            )
            .join('')
        : '<option value="">(Tidak ada file .log)</option>';

      const historyWhere = [];
      const historyParams = [];
      if (filterPhone) {
        const digits = filterPhone.split('@')[0].split(':')[0];
        historyWhere.push('phone IN (?, ?, ?, ?)');
        historyParams.push(filterPhone, digits, `${digits}@lid`, `${digits}@s.whatsapp.net`);
      }
      if (historyBeforeId) {
        historyWhere.push('id < ?');
        historyParams.push(historyBeforeId);
      } else if (historyAfterId) {
        historyWhere.push('id > ?');
        historyParams.push(historyAfterId);
      }
      const historyOrder = historyAfterId ? 'ASC' : 'DESC';
      const [historyQueryRows] = await db.query(
        `SELECT id, created_at, phone, direction, source, message
         FROM chatbot_chat_logs
         ${historyWhere.length ? `WHERE ${historyWhere.join(' AND ')}` : ''}
         ORDER BY id ${historyOrder}
         LIMIT ?`,
        [...historyParams, historyPageSize + 1]
      );
      const hasExtraHistory = historyQueryRows.length > historyPageSize;
      const chatLogs = historyAfterId
        ? historyQueryRows.slice(0, historyPageSize).reverse()
        : historyQueryRows.slice(0, historyPageSize);
      const hasOlderHistory = historyAfterId || (!historyAfterId && hasExtraHistory);
      const hasNewerHistory = historyBeforeId || (historyAfterId && hasExtraHistory);
      const queryPreserve = new URLSearchParams();
      if (activeLogFile) queryPreserve.set('file', activeLogFile);
      queryPreserve.set('lines', String(tailLines));
      if (logSearch) queryPreserve.set('q', logSearch);
      if (filterPhone) queryPreserve.set('phone', filterPhone);
      const historyPageUrl = (cursorKey, cursorId) => {
        const params = new URLSearchParams(queryPreserve);
        params.delete('history_before');
        params.delete('history_after');
        params.set(cursorKey, String(cursorId));
        return `${BASE_PATH}/admin/logs?${params.toString()}#chat-history`;
      };

      const chatRowsHtml = chatLogs.length
        ? chatLogs
            .map(
              (c) => `
              <tr>
                <td class="small text-nowrap">${escapeHtml(new Date(c.created_at).toLocaleString('id-ID'))}</td>
                <td class="font-weight-bold">${escapeHtml(c.phone)}</td>
                <td>
                  <span class="badge badge-${c.direction === 'in' ? 'primary' : 'success'}">${c.direction === 'in' ? 'MASUK' : 'KELUAR'}</span>
                  <div class="small text-muted">${escapeHtml(c.source || '')}</div>
                </td>
                <td class="small" style="white-space:pre-line;max-width:460px;">${escapeHtml(c.message)}</td>
                <td class="text-right text-nowrap">
                  <a href="${BASE_PATH}/admin/live-chat?phone=${encodeURIComponent(c.phone)}" class="btn btn-xs btn-outline-success">
                    <i class="fab fa-whatsapp mr-1"></i> Buka Live Chat
                  </a>
                </td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada riwayat percakapan.</td></tr>';

      const bodyHtml = `
        <details class="card card-outline card-primary mb-3">
          <summary class="card-header font-weight-bold" style="cursor:pointer;">
            <i class="fas fa-filter mr-1"></i> Filter Log &amp; Riwayat
            <span class="small text-muted font-weight-normal ml-1">(buka untuk mengubah filter)</span>
          </summary>
          <div class="card-body">
            <form method="GET" action="${BASE_PATH}/admin/logs" class="form-row align-items-end mb-0">
              <div class="col-md-3 mb-2">
                <label class="small font-weight-bold mb-1">Pilih File Log</label>
                <select name="file" class="form-control form-control-sm">${fileOptionsHtml}</select>
              </div>
              <div class="col-md-2 mb-2">
                <label class="small font-weight-bold mb-1">Baris Log</label>
                <select name="lines" class="form-control form-control-sm">
                  <option value="100" ${tailLines === 100 ? 'selected' : ''}>100 baris</option>
                  <option value="200" ${tailLines === 200 ? 'selected' : ''}>200 baris</option>
                  <option value="500" ${tailLines === 500 ? 'selected' : ''}>500 baris</option>
                  <option value="1000" ${tailLines === 1000 ? 'selected' : ''}>1000 baris</option>
                  <option value="2000" ${tailLines === 2000 ? 'selected' : ''}>2000 baris</option>
                </select>
              </div>
              <div class="col-md-3 mb-2">
                <label class="small font-weight-bold mb-1">Kata Kunci Log</label>
                <input type="text" name="q" value="${escapeHtml(logSearch)}" class="form-control form-control-sm" placeholder="Contoh: [ERROR WA]">
              </div>
              <div class="col-md-3 mb-2">
                <label class="small font-weight-bold mb-1">Nomor untuk Riwayat</label>
                <input type="text" name="phone" value="${escapeHtml(filterPhone)}" class="form-control form-control-sm" placeholder="Contoh: 6281234567890">
              </div>
              <div class="col-md-1 mb-2">
                <button type="submit" class="btn btn-sm btn-primary btn-block">Terapkan</button>
              </div>
            </form>
          </div>
        </details>

        <div class="card card-outline card-dark mb-4">
          <div class="card-header d-flex justify-content-between align-items-center flex-wrap" style="gap:8px;">
            <h3 class="card-title font-weight-bold"><i class="fas fa-terminal mr-1"></i> Log Sistem &amp; WhatsApp (${escapeHtml(activeLogFile || 'logs/')})</h3>
            <div class="d-flex align-items-center" style="gap:8px;">
              <span id="logAutoRefreshStatus" class="small text-light"><i class="fas fa-circle text-success mr-1"></i>Auto-refresh aktif</span>
              ${activeLogFile ? `<a href="${BASE_PATH}/admin/logs/file/download?file=${encodeURIComponent(activeLogFile)}" class="btn btn-xs btn-outline-light"><i class="fas fa-download mr-1"></i>Download .log</a>` : ''}
            </div>
          </div>
          <div class="card-body">
            <pre id="waRawLogPre" class="bg-dark text-light p-3 rounded mb-0" style="height:360px;overflow-y:auto;font-size:12px;">${escapeHtml(logFileContent)}</pre>
          </div>
        </div>

        <div class="card card-outline card-secondary" id="chat-history">
          <div class="card-header d-flex justify-content-between align-items-center flex-wrap" style="gap:6px;">
            <h3 class="card-title font-weight-bold"><i class="fas fa-database mr-1"></i> Riwayat Percakapan WhatsApp (50 per halaman)</h3>
            <div>
              <button type="button" class="btn btn-xs btn-outline-danger" onclick="openClearHistoryModal()"><i class="fas fa-trash mr-1"></i>Bersihkan Riwayat</button>
            </div>
          </div>
          <div class="card-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead class="thead-light">
                <tr><th>Waktu</th><th>Nomor</th><th>Arah / Sumber</th><th>Isi Pesan</th><th class="text-right">Aksi</th></tr>
              </thead>
              <tbody>${chatRowsHtml}</tbody>
            </table>
          </div>
          <div class="card-footer d-flex justify-content-between align-items-center">
            <span class="small text-muted">${chatLogs.length ? `Menampilkan ${chatLogs.length} pesan` : 'Tidak ada pesan pada halaman ini'}${filterPhone ? ` untuk ${escapeHtml(filterPhone)}` : ''}</span>
            <div>
              ${hasNewerHistory && chatLogs.length ? `<a class="btn btn-sm btn-outline-secondary mr-1" href="${escapeHtml(historyPageUrl('history_after', chatLogs[0].id))}"><i class="fas fa-chevron-left mr-1"></i>Lebih Baru</a>` : ''}
              ${hasOlderHistory && chatLogs.length ? `<a class="btn btn-sm btn-outline-primary" href="${escapeHtml(historyPageUrl('history_before', chatLogs[chatLogs.length - 1].id))}">Lebih Lama<i class="fas fa-chevron-right ml-1"></i></a>` : ''}
            </div>
          </div>
        </div>

        <div class="modal fade" id="clearHistoryModal" tabindex="-1" role="dialog" aria-labelledby="clearHistoryTitle" aria-hidden="true">
          <div class="modal-dialog" role="document">
            <form method="POST" action="${BASE_PATH}/admin/logs/clear" class="modal-content">
              <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
              <div class="modal-header bg-danger text-white">
                <h5 class="modal-title font-weight-bold" id="clearHistoryTitle"><i class="fas fa-exclamation-triangle mr-1"></i>Hapus Riwayat Permanen?</h5>
                <button type="button" class="close text-white" data-close-clear-history aria-label="Tutup"><span aria-hidden="true">&times;</span></button>
              </div>
              <div class="modal-body">
                <div class="alert alert-danger mb-0"><strong>Perhatian:</strong> seluruh riwayat percakapan pada database akan dihapus permanen dan tidak dapat dipulihkan. Log file sistem tidak ikut dihapus.</div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" data-close-clear-history>Batal</button>
                <button type="submit" class="btn btn-danger"><i class="fas fa-trash mr-1"></i>Ya, Hapus Permanen</button>
              </div>
            </form>
          </div>
        </div>

        <script>
          const LOGS_BASE_PATH = ${JSON.stringify(BASE_PATH)};
          const LOGS_FILE = ${JSON.stringify(activeLogFile)};
          const LOGS_LINES = ${JSON.stringify(tailLines)};
          const LOGS_QUERY = ${JSON.stringify(logSearch)};
          let logRefreshInFlight = false;
          async function refreshLogViewer() {
            if (document.hidden || !LOGS_FILE || logRefreshInFlight) return;
            logRefreshInFlight = true;
            const status = document.getElementById('logAutoRefreshStatus');
            try {
              const params = new URLSearchParams({ file: LOGS_FILE, lines: String(LOGS_LINES), q: LOGS_QUERY });
              const response = await fetch(LOGS_BASE_PATH + '/admin/logs/view?' + params.toString(), {
                headers: { 'x-requested-with': 'XMLHttpRequest' }
              });
              const data = await response.json();
              if (!response.ok || !data.ok) throw new Error(data.error || 'Gagal memperbarui log.');
              const pre = document.getElementById('waRawLogPre');
              if (pre) {
                const wasAtBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
                pre.textContent = data.content;
                if (wasAtBottom) pre.scrollTop = pre.scrollHeight;
              }
              if (status) status.textContent = 'Auto-refresh aktif · diperbarui ' + new Date().toLocaleTimeString('id-ID');
            } catch (error) {
              if (status) status.textContent = 'Refresh gagal: ' + error.message;
            } finally {
              logRefreshInFlight = false;
            }
          }
          function openClearHistoryModal() {
            const modal = document.getElementById('clearHistoryModal');
            if (!modal) return;
            modal.style.display = 'block';
            modal.classList.add('show');
            modal.setAttribute('aria-modal', 'true');
            document.body.classList.add('modal-open');
          }
          document.querySelectorAll('[data-close-clear-history]').forEach(function (button) {
            button.addEventListener('click', function () {
              const modal = document.getElementById('clearHistoryModal');
              modal.style.display = 'none';
              modal.classList.remove('show');
              modal.removeAttribute('aria-modal');
              document.body.classList.remove('modal-open');
            });
          });
          (function () {
            const pre = document.getElementById('waRawLogPre');
            if (pre) pre.scrollTop = pre.scrollHeight;
            window.setInterval(refreshLogViewer, 5000);
          })();
        </script>
      `;

      return renderPage(req, res, {
        title: 'Log WA & Sistem',
        activeMenu: 'logs',
        csrfToken,
        content: bodyHtml
      });
    } catch (err) {
      return res.status(500).send('Gagal memuat log WA: ' + escapeHtml(err.message));
    }
  });

  app.post(`${BASE_PATH}/admin/logs/unanswered/resolve`, adminSession, csrfProtection, async (req, res) => {
    let redirectTarget = `${BASE_PATH}/admin/logs`;
    try {
      const id = Number(req.body.id || req.body.unanswered_id || 0);
      const answer = String(req.body.answer || '').trim();
      const customQuestion = String(req.body.question || '').trim();
      const topicCode = String(req.body.topic_code || 'general').trim() || 'general';
      const rawKeywords = String(req.body.keywords || '').trim();
      redirectTarget = resolveSafeRedirect(req, redirectTarget);

      if (!id) {
        return redirectFlash(req, res, redirectTarget, 'ID pertanyaan tidak valid.', 'danger');
      }

      const [rows] = await db.query(
        'SELECT id, question FROM chatbot_unanswered WHERE id = ? LIMIT 1',
        [id]
      );
      if (rows.length === 0) {
        return redirectFlash(req, res, redirectTarget, 'Data pertanyaan tidak ditemukan.', 'warning');
      }

      const finalQuestion = (customQuestion || rows[0].question || '').trim().slice(0, 500);

      if (answer && finalQuestion) {
        const generatedKeywords =
          rawKeywords ||
          Array.from(
            new Set(
              finalQuestion
                .toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter((w) => w.length >= 3)
            )
          )
            .slice(0, 10)
            .join(', ');

        await db.query(
          `INSERT INTO chatbot_knowledge
           (topic_code, category, intent, question, keywords, match_type, answer, priority, is_active, created_at)
           VALUES (?, 'admin_resolved', 'admin_resolved', ?, ?, 'contains', ?, 7, 1, NOW())`,
          [topicCode, finalQuestion, generatedKeywords, answer]
        );

        const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
        if (typeof chatbot.reloadKnowledge === 'function') {
          await chatbot.reloadKnowledge(db);
        }
      }

      await db.query('UPDATE chatbot_unanswered SET is_resolved = 1, updated_at = NOW() WHERE id = ?', [id]);

      return redirectFlash(
        req,
        res,
        redirectTarget,
        answer
          ? 'Pertanyaan diselesaikan dan jawaban berhasil disimpan ke Knowledge Base.'
          : 'Pertanyaan berhasil ditandai selesai (Resolved).'
      );
    } catch (err) {
      return redirectFlash(req, res, redirectTarget, 'Gagal memproses data: ' + err.message, 'danger');
    }
  });

  app.get(`${BASE_PATH}/admin/logs/file/download`, adminSession, (req, res) => {
    const file = path.basename(String(req.query.file || '').trim());
    if (!file || !file.endsWith('.log')) return res.status(400).send('File tidak valid');
    const fullPath = path.join(LOG_DIR, file);
    if (!fs.existsSync(fullPath)) return res.status(404).send('File log tidak ditemukan');
    return res.download(fullPath, file);
  });

  app.get(`${BASE_PATH}/admin/api/logs/conversation`, adminSession, async (req, res) => {
    try {
      await chatRealtime.ensureChatMediaSchema(db);
      const phone = chatRealtime.normalizeThreadPhone(req.query.phone || '');
      if (!phone) return res.status(400).json({ ok: false, error: 'Nomor WA tidak valid' });

      const adminUsername = req.session?.user?.username || 'admin';
      const { boundaryMsgId, unreadBeforeOpen, tabKey } = await chatRealtime.getConversationBoundaryAndMarkRead(
        db,
        phone,
        adminUsername
      );

      const cleanDigits = phone.replace(/@lid$/, '');
      const [rows] = await db.query(
        'SELECT * FROM chatbot_chat_logs WHERE phone = ? OR phone = ? OR phone = ? ORDER BY id DESC LIMIT 120',
        [phone, cleanDigits, `${cleanDigits}@lid`]
      );

      const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
      let isTakeover = false;
      let takeoverAdminName = '';
      if (typeof chatbot.isAdminTakeoverActive === 'function') {
        isTakeover = Boolean(chatbot.isAdminTakeoverActive(cleanDigits));
      } else if (typeof chatbot.getTakeoverList === 'function') {
        const list = chatbot.getTakeoverList() || {};
        isTakeover = Boolean(list[cleanDigits] && (typeof list[cleanDigits] !== 'number' || list[cleanDigits] > Date.now()));
      }
      if (typeof chatbot.getAdminTakeoverInfo === 'function') {
        const takeoverInfo = chatbot.getAdminTakeoverInfo(cleanDigits);
        isTakeover = Boolean(takeoverInfo.active);
        takeoverAdminName = takeoverInfo.adminName || '';
      }

      return res.json({
        ok: true,
        phone,
        tabKey,
        takeover: isTakeover,
        takeoverAdminName,
        boundaryMsgId,
        unreadBeforeOpen,
        messages: rows.reverse()
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/logs/takeover-recommendation`, adminSession, csrfProtection, async (req, res) => {
    try {
      const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
      const cleanDigits = phone.replace(/@lid$/, '');
      if (!phone) return res.status(400).json({ ok: false, error: 'Nomor WA wajib dipilih.' });

      const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
      if (typeof chatbot.isAdminTakeoverActive === 'function' &&
          !chatbot.isAdminTakeoverActive(cleanDigits)) {
        return res.status(409).json({ ok: false, error: 'Aktifkan takeover terlebih dahulu.' });
      }

      const [rows] = await db.query(
        `SELECT direction, message FROM chatbot_chat_logs
         WHERE phone = ? OR phone = ? OR phone = ?
         ORDER BY id DESC LIMIT 12`,
        [phone, cleanDigits, `${cleanDigits}@lid`]
      );
      const selectedQuestion = String(req.body.question || '').trim();
      let question = selectedQuestion;
      if (!question) {
        const clientMessages = rows
          .filter((row) => row.direction === 'in')
          .map((row) => String(row.message || '').trim())
          .filter(Boolean)
          .reverse();
        question = clientMessages.slice(-6).join('\n');
      }
      if (!question) {
        return res.status(404).json({ ok: false, error: 'Belum ada pertanyaan dari user.' });
      }

      const geminiRag = typeof ctx.getGeminiRag === 'function'
        ? ctx.getGeminiRag()
        : geminiRagFallback;
      if (!geminiRag || typeof geminiRag.askGeminiRegulation !== 'function') {
        return res.status(503).json({ ok: false, error: 'Provider AI belum tersedia.' });
      }
      const activeTopics = typeof chatbot.getEnabledTopics === 'function'
        ? chatbot.getEnabledTopics()
        : [];
      const aiResult = await geminiRag.askGeminiRegulation(question, [], {
        db,
        activeTopics,
        boostedTopicCode: null,
        knowledgeRows: [],
        customSystemPrompt:
          'Anda membantu admin/operator Live Chat dengan rekomendasi jawaban. ' +
          'Gunakan seluruh materi, PDF, dan Knowledge Base aktif yang terdaftar. ' +
          'Berikan jawaban lengkap dan siap dikirim, sertakan dasar referensi singkat bila tersedia. ' +
          'Jangan menyebut bahwa jawaban dibuat otomatis, jangan mengirim sendiri ke user, dan jangan mengarang informasi.',
        forceTopicScope: false,
        forcePdfOnly: false
      });
      const recommendation = String(aiResult?.answer || aiResult?.reply || '').trim();
      if (!recommendation) {
        return res.status(404).json({ ok: false, error: 'Rekomendasi jawaban belum ditemukan dari materi aktif.' });
      }
      return res.json({
        ok: true,
        question,
        recommendation,
        provider: aiResult.provider || '',
        model: aiResult.model || ''
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/logs/takeover-toggle`, adminSession, csrfProtection, async (req, res) => {
    try {
      const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
      const cleanDigits = phone.replace(/@lid$/, '');
      const minutes = Number(req.body.minutes || 0);
      if (!cleanDigits) return res.status(400).json({ ok: false, error: 'Nomor WA wajib diisi' });

      const senderName = String(req.session?.user?.username || req.session?.user?.name || 'Admin').trim();
      const roleLabel =
        req.session?.user?.role === 'admin' || req.session?.user?.role === 'superadmin'
          ? 'Admin'
          : 'Operator';
      const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
      const enabled = minutes > 0;
      if (typeof chatbot.setAdminTakeover === 'function') {
        chatbot.setAdminTakeover(cleanDigits, enabled ? minutes : false, 60, senderName);
      }

      if (enabled) {
        const introMessage =
          `Bapak/Ibu, percakapan ini sekarang ditangani oleh ${roleLabel} *${senderName}*.\n` +
          'Mohon tunggu, kami akan membantu melanjutkan layanan secara langsung.';
        await sendTyping(phone, 'composing');
        await sleep(350);
        await sendTyping(phone, 'paused');
        const sentRes = await sendWAMessage(phone, introMessage);
        markTakeoverOperatorIntroduced(cleanDigits);
        await chatRealtime.insertChatRecord(db, {
          phone,
          direction: 'out',
          message: introMessage,
          source: 'admin_takeover',
          topic_code: 'general',
          msg_type: 'text',
          wa_msg_id: sentRes?.key?.id || null
        });
      } else {
        takeoverIntroductions.delete(cleanDigits);
      }
      return res.json({ ok: true, phone: cleanDigits, takeover: enabled, adminName: senderName });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/logs/send-chat`, adminSession, csrfProtection, async (req, res) => {
    try {
      const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
      const rawMessage = String(req.body.message || '').trim();
      if (!phone || !rawMessage) {
        return res.status(400).json({ ok: false, error: 'Nomor dan pesan wajib diisi' });
      }

      const targetJid = phone;
      const cleanDigits = phone.split('@')[0].split(':')[0];
      const replyToWaMsgId = String(req.body.replyToWaMsgId || '').trim();
      const replyToText = String(req.body.replyToText || '').trim();

      const senderName = String(req.session?.user?.username || 'Admin').trim();
      const roleLabel =
        req.session?.user?.role === 'admin' || req.session?.user?.role === 'superadmin'
          ? 'Admin'
          : 'Operator';
      const operatorFooter = `\n\n─────────────────\n👤 _Dijawab oleh ${roleLabel}: *${senderName}*_`;
      const shouldIntroduce = shouldIntroduceTakeoverOperator(cleanDigits);
      const operatorIntro = `Perkenalkan, saya ${roleLabel} *${senderName}*, Petugas Layanan Informasi.\n\n`;
      const finalMessage = rawMessage.includes('Dijawab oleh ')
        ? rawMessage
        : `${shouldIntroduce ? operatorIntro : ''}${rawMessage}${operatorFooter}`;

      await sendTyping(targetJid, 'composing');
      await sleep(450);
      await sendTyping(targetJid, 'paused');
      const sentRes = await sendWAMessage(
        targetJid,
        finalMessage,
        null,
        replyToWaMsgId ? { waMsgId: replyToWaMsgId, text: replyToText } : null
      );
      if (shouldIntroduce) markTakeoverOperatorIntroduced(cleanDigits);

      await chatRealtime.insertChatRecord(db, {
        phone,
        direction: 'out',
        message: finalMessage,
        source: 'admin_takeover',
        topic_code: 'general',
        msg_type: 'text',
        wa_msg_id: sentRes?.key?.id || null,
        quoted_text: replyToText || null
      });

      const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
      if (typeof chatbot.setAdminTakeover === 'function') {
        chatbot.setAdminTakeover(cleanDigits, 30, 60, senderName);
      }
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/api/logs/send-chat-media`, adminSession, csrfProtection, (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ ok: false, error: 'Gagal upload media: ' + err.message });
      return next();
    });
  },
  async (req, res) => {
      let tempPath = req.file?.path || '';
      let destPath = '';
      try {
        const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
        const rawCaption = String(req.body.message || '').trim();
        if (!phone || !req.file) {
          if (tempPath && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
          return res.status(400).json({ ok: false, error: 'Nomor WA dan file media wajib diisi.' });
        }

        const chatMediaDir = path.join(UPLOADS_DIR, 'chat_media');
        if (!fs.existsSync(chatMediaDir)) fs.mkdirSync(chatMediaDir, { recursive: true });

        const safeName = `out_${Date.now()}_${path.basename(req.file.originalname).replace(/\s+/g, '_')}`;
        destPath = path.join(chatMediaDir, safeName);
        fs.renameSync(tempPath, destPath);
        tempPath = '';

        const mime = req.file.mimetype || 'application/octet-stream';
        let msgType = 'document';
        if (mime.startsWith('image/')) msgType = mime === 'image/webp' ? 'sticker' : 'image';
        else if (mime.startsWith('video/')) msgType = 'video';
        else if (mime.startsWith('audio/')) msgType = 'audio';

        const senderName = String(req.session?.user?.username || 'Admin').trim();
        const roleLabel =
          req.session?.user?.role === 'admin' || req.session?.user?.role === 'superadmin'
            ? 'Admin'
            : 'Operator';
        const finalCaption = rawCaption
          ? `${rawCaption}\n\n─────────────────\n👤 _Dijawab oleh ${roleLabel}: *${senderName}*_`
          : '';

        const cleanDigits = phone.split('@')[0].split(':')[0];
        const sentRes = await sendWAMessage(
          phone,
          finalCaption,
          [destPath],
          replyToWaMsgId ? { waMsgId: replyToWaMsgId, text: replyToText } : null
        );
        const mediaUrl = `${BASE_PATH}/admin/chat-media/${encodeURIComponent(safeName)}`;

        await chatRealtime.insertChatRecord(db, {
          phone,
          direction: 'out',
          message: finalCaption || `📎 ${req.file.originalname}`,
          source: 'admin_takeover',
          topic_code: 'general',
          msg_type: msgType,
          media_url: mediaUrl,
          media_mime: mime,
          media_name: req.file.originalname,
          wa_msg_id: sentRes?.key?.id || null,
          quoted_text: replyToText || null
        });

        const chatbot = typeof getChatbot === 'function' ? getChatbot() : {};
        if (typeof chatbot.setAdminTakeover === 'function') {
          chatbot.setAdminTakeover(cleanDigits, 30, 60, senderName);
        }
        return res.json({ ok: true });
      } catch (err) {
        for (const p of [tempPath, destPath]) {
          try {
            if (p && fs.existsSync(p)) fs.unlinkSync(p);
          } catch (_) { console.warn('Gagal menghapus file temp/dest:', _?.message); }
        }
        return res.status(500).json({ ok: false, error: err.message });
      }
    }
  );

  app.post(`${BASE_PATH}/admin/api/logs/react-chat`, adminSession, csrfProtection, async (req, res) => {
    try {
      const phone = chatRealtime.normalizeThreadPhone(req.body.phone || '');
      const waMsgId = String(req.body.waMsgId || '').trim();
      const emoji = String(req.body.emoji || '❤️').trim();
      if (!phone || !waMsgId) {
        return res.status(400).json({ ok: false, error: 'Parameter reaction tidak lengkap' });
      }

      const [rows] = await db.query(
        'SELECT id, direction, meta_json FROM chatbot_chat_logs WHERE wa_msg_id = ? ORDER BY id DESC LIMIT 1',
        [waMsgId]
      );
      const isFromMe = rows.length > 0 ? rows[0].direction === 'out' : false;

      if (typeof ctx.sendReaction === 'function') {
        await ctx.sendReaction(phone, waMsgId, emoji, isFromMe);
      }

      if (rows.length > 0) {
        let meta = {};
        try {
          meta = rows[0].meta_json ? JSON.parse(rows[0].meta_json) : {};
        } catch (err) {
          console.warn('[Admin Messaging] Gagal parse meta_json:', err.message);
        }
        if (!Array.isArray(meta.reactions)) meta.reactions = [];
        meta.reactions = meta.reactions.filter((r) => r.from !== 'operator');
        if (emoji) meta.reactions.push({ from: 'operator', emoji });
        await db.query('UPDATE chatbot_chat_logs SET meta_json = ? WHERE id = ?', [
          JSON.stringify(meta),
          rows[0].id
        ]);
        chatRealtime.broadcastChatEvent('reaction', {
          phone,
          targetMsgId: waMsgId,
          targetLogId: rows[0].id,
          reactions: meta.reactions
        });
      }

      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post(`${BASE_PATH}/admin/logs/clear`, adminSession, csrfProtection, async (req, res) => {
    if (!isDbOnline()) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/logs`, 'Database MySQL sedang offline.', 'warning');
    }
    try {
      await db.query('TRUNCATE TABLE chatbot_chat_logs');
      try {
        await db.query('TRUNCATE TABLE chatbot_chat_threads');
      } catch (err) {
        console.warn('Gagal mengosongkan tabel chatbot_chat_threads (mungkin tidak ada/sudah bersih):', err.message);
      }
      return redirectFlash(req, res, `${BASE_PATH}/admin/logs`, 'Seluruh log percakapan berhasil dibersihkan.');
    } catch (err) {
      return redirectFlash(req, res, `${BASE_PATH}/admin/logs`, 'Gagal membersihkan log: ' + err.message, 'danger');
    }
  });
};