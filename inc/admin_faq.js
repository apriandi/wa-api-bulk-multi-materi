'use strict';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderAdminFaq(basePath = (process.env.BASE_PATH || '/wa-api').replace(/\/$/, '')) {
  const candidateRoot = String(basePath || '/wa-api').trim().replace(/\/+$/, '');
  const root =
    /^\/[a-z0-9/_-]+$/i.test(candidateRoot) && !candidateRoot.includes('//')
      ? candidateRoot
      : '/wa-api';
  const href = (route) => {
    const safeRoute = String(route || '');
    if (!/^[a-z0-9]+(?:[/-][a-z0-9]+)*$/i.test(safeRoute) || safeRoute.includes('//')) {
      throw new Error('Rute FAQ tidak valid.');
    }
    const url = `${root}/admin/${safeRoute}`;
    if (!/^https?:\/\//i.test(url) && !(url.startsWith('/') && !url.startsWith('//'))) {
      throw new Error('URL FAQ tidak menggunakan protokol yang diizinkan.');
    }
    return url;
  };
  const sections = [
    {
      id: 'start',
      title: 'Mulai menggunakan aplikasi',
      items: [
        {
          question: 'Apa urutan konfigurasi yang disarankan setelah instalasi?',
          answer: `Ikuti urutan ini agar fitur tidak dijalankan sebelum dependensinya siap:
            <ol>
              <li>Pastikan <a href="${escapeHtml(href('dashboard'))}">Dashboard</a> menunjukkan database MySQL <b>CONNECTED</b>.</li>
              <li>Buka <a href="${escapeHtml(href('qr'))}">Status &amp; Scan QR</a>, mulai koneksi WhatsApp, lalu tautkan perangkat jika QR muncul.</li>
              <li>Periksa <a href="${escapeHtml(href('chatbot'))}">PajakBot Monitor</a> dan pastikan bot aktif serta materi yang diperlukan sudah aktif.</li>
              <li>Atur provider AI pada <a href="${escapeHtml(href('gemini-ai/providers'))}">Provider AI</a>; lakukan tes koneksi untuk setiap provider.</li>
              <li>Tambahkan sumber informasi yang dibutuhkan melalui <a href="${escapeHtml(href('gemini-ai/pdf'))}">PDF &amp; Potongan Teks</a> dan/atau <a href="${escapeHtml(href('chatbot/knowledge'))}">Knowledge Base</a>.</li>
              <li>Uji percakapan dari WhatsApp atau simulator sebelum layanan digunakan.</li>
            </ol>
            Database menyimpan konfigurasi, materi, kontak, dan riwayat. WhatsApp menyediakan koneksi untuk menerima dan mengirim pesan.`
        },
        {
          question: 'Apa perbedaan status database dan status WhatsApp?',
          answer: `Keduanya merupakan koneksi terpisah. Database <b>CONNECTED</b> berarti data dan pengaturan aplikasi dapat dibaca/ditulis. WhatsApp <b>CONNECTED</b> berarti perangkat tertaut dan pesan dapat diterima/dikirim. Chatbot membutuhkan keduanya untuk bekerja lengkap; kirim pesan manual juga memerlukan WhatsApp terhubung.`
        },
        {
          question: 'Bagaimana jika database MySQL offline?',
          answer: `Periksa host, port, nama database, user, dan password pada konfigurasi server serta pastikan service MySQL berjalan. Jika database atau tabel aplikasi belum dibuat/lengkap, buka <a href="${escapeHtml(href('database-setup'))}">Buat Database &amp; Tabel</a> dan jalankan pemulihan saat database belum terhubung. Akun database harus memiliki izin membuat database, tabel, dan kolom. Pemulihan tidak menghapus data yang ada; setelah selesai aplikasi mencoba tersambung kembali. Jika database terputus saat aplikasi sedang berjalan, aplikasi mencoba tersambung kembali maksimal 20 kali. Jika database tetap offline saat server baru dinyalakan, percobaan otomatis awal mengikuti opsi <code>DB_AUTO_RECONNECT</code>. Setelah 20 kegagalan, retry otomatis dihentikan.`
        },
        {
          question: 'Bagaimana menghubungkan atau menautkan ulang WhatsApp?',
          answer: `Buka <a href="${escapeHtml(href('qr'))}">Status &amp; Scan QR</a> lalu pilih <b>Start / Konek WhatsApp</b>. Jika QR tampil, buka WhatsApp di ponsel → <b>Perangkat tertaut</b> → <b>Tautkan perangkat</b>, lalu scan QR. Jangan bagikan QR kepada orang lain. Jika status <b>LOGGED_OUT</b>, tautkan ulang dengan scan QR. Putuskan perangkat hanya dari halaman ini jika memang diperlukan.`
        },
        {
          question: 'Apa arti batas 20 percobaan koneksi?',
          answer: `Retry koneksi WhatsApp atau database yang gagal dibatasi maksimal 20 kali per gangguan agar log tidak terus bertambah. Jika koneksi database gagal pulih, aplikasi mengirim email admin dan—bila WhatsApp masih aktif—juga pesan WhatsApp. Jika WhatsApp gagal pulih, notifikasinya melalui email. Setelah batas tercapai, gunakan kontrol koneksi di Dashboard atau halaman QR untuk mencoba kembali secara manual.`
        }
      ]
    },
    {
      id: 'messaging',
      title: 'WhatsApp, pesan, kontak, dan blast',
      items: [
        {
          question: 'Bagaimana mengirim pesan ke satu nomor?',
          answer: `Buka <a href="${escapeHtml(href('manual'))}">Kirim Manual</a>. Isi nomor tujuan (misalnya <code>08123456789</code> atau <code>628123456789</code>), ketik pesan atau pilih template, lalu tambahkan lampiran bila perlu. Halaman ini menerima hingga lima file lampiran. Klik <b>Kirim Sekarang</b>; periksa status dan riwayat outbox bila pesan tidak terkirim.`
        },
        {
          question: 'Bagaimana mengirim pesan massal?',
          answer: `Buka <a href="${escapeHtml(href('bulk'))}">Blast / Bulk</a>, pilih target dari kontak/grup atau masukkan daftar penerima sesuai kontrol di halaman, isi pesan atau gunakan template, lalu tinjau jumlah target sebelum memasukkan pekerjaan ke antrean. Pastikan persetujuan penerima, isi pesan, dan jadwal pengiriman sesuai kebijakan Anda. Worker harus berjalan agar antrean diproses. Pantau hasil di <a href="${escapeHtml(href('progress'))}">Progress Blast</a>.`
        },
        {
          question: 'Apa yang harus dilakukan jika blast tertunda atau gagal?',
          answer: `Periksa status WhatsApp, status <a href="${escapeHtml(href('worker'))}">Worker Control</a>, dan rincian pekerjaan di <a href="${escapeHtml(href('progress'))}">Progress Blast</a>. Pastikan nomor tujuan valid dan server tidak sedang dibatasi oleh WhatsApp. Gunakan aksi retry hanya untuk target yang gagal setelah penyebabnya diperiksa; aksi cancel menghentikan pekerjaan yang belum selesai sesuai statusnya. Jangan mengirim ulang seluruh daftar tanpa memeriksa duplikasi.`
        },
        {
          question: 'Bagaimana mengelola template pesan?',
          answer: `Di <a href="${escapeHtml(href('templates'))}">WA Template</a>, buat template untuk teks yang sering digunakan, simpan, lalu pilih template tersebut dari halaman Kirim Manual atau Blast. Template hanya mengisi teks pesan; tetap tinjau kembali isi, variabel, dan penerima sebelum mengirim.`
        },
        {
          question: 'Bagaimana mengelola kontak dan grup?',
          answer: `Gunakan <a href="${escapeHtml(href('contacts'))}">Kontak WA</a> untuk menambah, mengubah, mengelompokkan, mengimpor, atau menghapus kontak. Gunakan contoh format impor yang disediakan di halaman tersebut sebelum mengunggah file. Bersihkan nomor duplikat/tidak valid dan periksa grup sebelum menggunakannya sebagai target blast.`
        },
        {
          question: 'Apa fungsi Live Chat dan takeover?',
          answer: `Buka <a href="${escapeHtml(href('live-chat'))}">Live Chat WA</a> untuk membaca dan menanggapi percakapan pengguna. Saat operator mengambil alih (takeover), chatbot tidak membalas otomatis selama status takeover aktif. Selesaikan takeover dari kontrol percakapan agar bot dapat melayani pesan berikutnya.`
        },
        {
          question: 'Di mana melihat log pengiriman?',
          answer: `Buka <a href="${escapeHtml(href('logs'))}">Log WA</a> untuk meninjau catatan pesan dan status. Gunakan <a href="${escapeHtml(href('progress'))}">Progress Blast</a> khusus untuk status pekerjaan massal. Log dapat berisi data percakapan; batasi akses dan jangan membagikannya ke publik.`
        }
      ]
    },
    {
      id: 'chatbot',
      title: 'Chatbot, materi, AI, dan sumber jawaban',
      items: [
        {
          question: 'Bagaimana chatbot menjawab pertanyaan?',
          answer: `Bot menerima pesan WhatsApp, memeriksa materi dan Knowledge Base yang aktif, mencari konteks dari dokumen/PDF jika diperlukan, lalu menggunakan provider AI yang tersedia untuk menyusun jawaban. Hasil dikirim kembali ke WhatsApp dan dicatat. Diagram berikut adalah gambaran alur umum—tidak setiap pesan selalu memanggil AI.`
        },
        {
          question: 'Mengapa materi peraturan harus diaktifkan?',
          answer: `Buka <a href="${escapeHtml(href('chatbot/topics'))}">Materi Peraturan</a> untuk melihat, menambah, mengubah, mengurutkan, atau mengaktifkan topik. Topik nonaktif tidak digunakan sebagai sumber jawaban bot. Setelah membuat topik, lengkapi deskripsi/pemicu dan kaitkan sumber PDF atau Knowledge Base yang sesuai. Periksa tampilan <a href="${escapeHtml(href('chatbot'))}">PajakBot Monitor</a> untuk ringkasan materi yang aktif.`
        },
        {
          question: 'Bagaimana menambah PDF agar dapat dipakai bot?',
          answer: `Buka <a href="${escapeHtml(href('gemini-ai/pdf'))}">PDF &amp; Potongan Teks</a>, unggah dokumen peraturan, tetapkan materi/topiknya, lalu jalankan proses rebuild/pemotongan teks yang tersedia. Tunggu status pemrosesan selesai dan periksa potongan teks. Dokumen yang belum selesai diproses, salah topik, atau terkait topik nonaktif mungkin tidak masuk ke pencarian. Jangan mengunggah dokumen yang tidak berhak Anda gunakan.`
        },
        {
          question: 'Bagaimana bot menangani peraturan yang diubah atau dicabut?',
          answer: `Saat menjawab pertanyaan tentang aturan saat ini, bot membandingkan relasi perubahan/pencabutan yang terdeteksi di antara PDF terindeks. Pasal lama yang terpetakan sebagai berubah atau dicabut tidak dipakai; perubahan yang lebih baru diprioritaskan, sementara pasal yang tidak terdampak tetap dapat digunakan. Jika sasaran perubahan tidak dapat dipetakan, bot memilih tidak memakai versi lama tersebut. Unggah dan proses ulang semua naskah perubahan terbaru (serta naskah konsolidasi jika tersedia). Deteksi ini hanya berdasarkan PDF yang ada di aplikasi, bukan verifikasi ke basis data hukum resmi. Untuk pertanyaan periode lama, sebutkan tahun atau minta versi sebelum perubahan.`
        },
        {
          question: 'Apa perbedaan PDF dan Knowledge Base?',
          answer: `PDF menjadi sumber dokumen yang dipecah menjadi potongan teks untuk pencarian konteks. <a href="${escapeHtml(href('chatbot/knowledge'))}">Knowledge Base</a> berisi pasangan informasi tanya-jawab terstruktur yang ditinjau untuk dipakai sebagai jawaban langsung. Gunakan sumber yang sesuai, pastikan topik dan statusnya benar, serta tinjau jawaban sebelum mengaktifkannya.`
        },
        {
          question: 'Apa fungsi provider AI dan bagaimana memilihnya?',
          answer: `Di <a href="${escapeHtml(href('gemini-ai/providers'))}">Provider AI</a>, daftarkan endpoint/model dan API key, aktifkan provider yang valid, lalu gunakan tes koneksi. Beberapa provider aktif dapat dibagi bebannya; provider bermasalah dapat masuk cooldown dan sistem mencoba provider lain jika tersedia. Prioritas, model, kuota, dan batas layanan tetap mengikuti penyedia masing-masing. Jangan menaruh API key di pesan, log, atau repositori GitHub.`
        },
        {
          question: 'Bagaimana memantau pemakaian dan token AI?',
          answer: `Halaman <a href="${escapeHtml(href('gemini-ai/usage'))}">Penggunaan AI</a> menampilkan rekap request harian, bulanan, dan tahunan per provider/key fingerprint. Token hanya muncul jika provider mengirim metadata penggunaan. Fingerprint bukan API key asli. Jika token tinggi, periksa provider dan tujuan request, ukuran PDF/konteks, serta setelan verifikasi di PajakBot.`
        },
        {
          question: 'Apakah semua jawaban diperiksa AI Critic?',
          answer: `Mode default mengutamakan pemeriksaan tambahan pada pertanyaan berisiko—misalnya studi kasus, lintas peraturan, cakupan retrieval rendah, atau temuan sitasi/angka. Pengaturan verifikasi semua jawaban dapat meningkatkan penggunaan token. Jawaban yang tidak melewati pemeriksaan AI Critic tidak otomatis disetujui ke Knowledge Base dan tetap dapat memerlukan review admin.`
        },
        {
          question: 'Bagaimana mengelola submenu khusus?',
          answer: `Buka <a href="${escapeHtml(href('chatbot/special-menus'))}">Menu Khusus</a>. Daftar dan pemicu submenu ditampilkan dari konfigurasi yang terdaftar, sehingga petunjuk di menu bot mengikuti menu aktif. Pastikan pemicu tidak tumpang tindih, materi terkait aktif, dan berkas pendukung sudah diproses. Uji kata pemicu persis seperti yang tertera di halaman tersebut.`
        },
        {
          question: 'Apa yang dilakukan dengan pertanyaan yang belum terjawab?',
          answer: `Buka <a href="${escapeHtml(href('chatbot/unanswered'))}">Belum Terjawab</a> untuk meninjau pertanyaan pengguna. Teliti sumber resmi dan konteks sebelum menambahkan jawaban; gunakan fitur riset/reply yang tersedia, kemudian masukkan informasi tervalidasi ke Knowledge Base bila sesuai. Jangan menganggap teks dari AI sebagai sumber hukum tanpa verifikasi.`
        },
        {
          question: 'Bagaimana mengatur sapaan, penutupan, dan sesi idle?',
          answer: `Atur pesan sapaan dan penutupan melalui <a href="${escapeHtml(href('chatbot/greetings'))}">Greeting &amp; Closing</a>. Pengaturan waktu idle berada di PajakBot Monitor. Ketika sesi ditutup otomatis, pengguna diberi tahu untuk mengetik <code>menu</code> agar memulai sesi baru. Sesi takeover operator tidak ditutup oleh pembersih idle otomatis.`
        },
        {
          question: 'Untuk apa Rekap Session dan Intent Stats?',
          answer: `<a href="${escapeHtml(href('chatbot/sessions'))}">Rekap Session</a> membantu meninjau ringkasan sesi chat. <a href="${escapeHtml(href('chatbot/stats'))}">Intent Stats</a> merangkum pola intent/topik yang terdeteksi. Gunakan keduanya untuk menemukan pertanyaan yang perlu perbaikan materi, bukan sebagai pengganti pemeriksaan isi percakapan.`
        }
      ]
    },
    {
      id: 'operations',
      title: 'Pengaturan sistem dan keamanan',
      items: [
        {
          question: 'Bagaimana mengatur notifikasi gangguan koneksi?',
          answer: `Buka <a href="${escapeHtml(href('system-alerts'))}">Notifikasi Sistem</a>. Masukkan nomor WA admin dan email tujuan, lalu isi host/port/username SMTP dan password atau App Password. Port 465 umumnya memakai TLS langsung; port 587 umumnya memakai STARTTLS. Simpan pengaturan dan klik <b>Kirim Email Uji</b>. Password SMTP tidak ditampilkan kembali dan disimpan terenkripsi.`
        },
        {
          question: 'Apa fungsi Worker Control?',
          answer: `<a href="${escapeHtml(href('worker'))}">Worker Control</a> mengendalikan pemrosesan antrean pekerjaan background, termasuk pekerjaan blast. Jalankan worker saat antrean perlu diproses dan hentikan hanya saat pemeliharaan atau troubleshooting. Status worker yang berhenti dapat membuat pekerjaan menunggu meskipun WhatsApp masih terhubung.`
        },
        {
          question: 'Bagaimana mengelola akun admin?',
          answer: `Gunakan <a href="${escapeHtml(href('users'))}">Administrasi User</a> untuk mengelola akun dan status akses. Berikan akses sesuai kebutuhan, gunakan kata sandi kuat dan unik, dan nonaktifkan akun yang tidak lagi dipakai. Jangan membagikan akun admin bersama jika operator dapat memakai akun masing-masing.`
        },
        {
          question: 'Bagaimana password admin dibuat dan disimpan?',
          answer: `Installer atau launcher desktop membuat password acak jika nilainya belum diatur atau masih berupa placeholder. Password tersimpan pada <code>ADMIN_PASSWORD</code> di file <code>.env</code>; pada aplikasi desktop, lihat melalui tab <b>Pengaturan .env</b>. Launcher desktop mengganti password bawaan lama dengan nilai acak. Jika <code>ADMIN_PASSWORD</code> tidak tersedia, server tidak menyinkronkan atau menimpa password admin yang sudah tersimpan. Jangan menyalin password ke log, chat, atau laporan dukungan.`
        },
        {
          question: 'Apa yang sebaiknya dilakukan sebelum System Update?',
          answer: `Buka <a href="${escapeHtml(href('system-update'))}">System Update &amp; DB</a> untuk memeriksa dependensi, audit, atau menjalankan pembaruan yang tersedia. Baca hasil pemeriksaan, buat backup kode dan database terlebih dahulu, lakukan pembaruan pada waktu pemeliharaan, lalu periksa koneksi DB, WhatsApp, worker, serta tes chatbot. Jangan menerapkan perubahan AI atau snippet yang belum ditinjau.`
        },
        {
          question: 'Bagaimana menggunakan Audit Bug JS & AI?',
          answer: `<a href="${escapeHtml(href('bug-scanner'))}">Audit Bug JS &amp; AI</a> memindai temuan dan memberi status/rekomendasi. Prioritaskan temuan berlevel HIGH, baca konteks kode, dan validasi perbaikan dengan tes. Rekomendasi AI bukan bukti bug atau solusi yang pasti; tinjau diff dan backup sebelum menerapkan perubahan.`
        },
        {
          question: 'Apa yang tidak boleh dibagikan atau dimasukkan ke GitHub?',
          answer: `Jangan unggah file <code>.env</code>, API key, password SMTP/database, kredensial sesi WhatsApp, file backup, log percakapan, data kontak, atau dokumen privat. Gunakan <code>.env.example</code> dengan nilai placeholder dan pertahankan file runtime di luar repositori. Jika secret terlanjur terunggah, hapus dari riwayat Git dan segera rotasi/ganti secret tersebut.`
        }
      ]
    },
    {
      id: 'troubleshooting',
      title: 'Pemecahan masalah cepat',
      items: [
        {
          question: 'Bot tidak membalas pesan WhatsApp. Apa yang perlu diperiksa?',
          answer: `<ol>
            <li>Pastikan status WhatsApp <b>CONNECTED</b> di <a href="${escapeHtml(href('qr'))}">Status &amp; Scan QR</a>.</li>
            <li>Pastikan database <b>CONNECTED</b> di <a href="${escapeHtml(href('dashboard'))}">Dashboard</a>.</li>
            <li>Pastikan PajakBot aktif dan topik yang relevan aktif.</li>
            <li>Jika pertanyaan perlu AI, cek provider aktif, tes koneksi, dan log penggunaan.</li>
            <li>Periksa percakapan di <a href="${escapeHtml(href('live-chat'))}">Live Chat WA</a> dan kesalahan di <a href="${escapeHtml(href('logs'))}">Log WA</a>.</li>
          </ol>
          Jika sesi operator takeover aktif, bot memang menahan balasan otomatis sampai takeover diselesaikan.`
        },
        {
          question: 'PDF sudah diunggah tetapi jawaban tidak memakai isinya.',
          answer: `Periksa status pemrosesan/rebuild PDF, topik yang dipilih, dan apakah topik tersebut aktif. Buka potongan teks untuk memastikan ekstraksi berhasil. Pastikan pertanyaan sesuai isi dokumen dan tidak ada batasan scope pencarian yang mengecualikan topik tersebut. Jika perlu, jalankan rebuild untuk PDF terkait lalu uji dengan pertanyaan yang spesifik.`
        },
        {
          question: 'Provider AI memberikan error, 401, atau kuota habis.',
          answer: `Periksa API key, model, endpoint, izin, dan kuota di halaman Provider AI. Error 401 biasanya berkaitan dengan kredensial/izin; error 429 biasanya batas laju atau kuota. Sistem dapat beralih ke provider lain yang aktif. Jika semua provider gagal, bot memberi tahu pengguna untuk mencoba kembali beberapa saat lagi. Jangan mengirim API key ke log/chat untuk troubleshooting.`
        },
        {
          question: 'Email notifikasi tidak tiba.',
          answer: `Klik <b>Kirim Email Uji</b> di Notifikasi Sistem. Periksa host, port, mode TLS, username, App Password, alamat tujuan/pengirim, folder spam, dan pembatasan SMTP penyedia. Pastikan server dapat mengakses host SMTP. Jika pengiriman gagal, periksa log server; jangan menyalin password SMTP ke laporan.`
        },
        {
          question: 'Sesi chat tertutup karena idle; bagaimana melanjutkan?',
          answer: `Ketik <code>menu</code> di WhatsApp untuk menampilkan menu dan memulai sesi baru, lalu kirim pertanyaan kembali. Jika sesi ditutup tetapi notifikasinya tidak terkirim, periksa koneksi WhatsApp dan log aplikasi.`
        }
      ]
    }
  ];

  const itemCount = sections.reduce((total, section) => total + section.items.length, 0);
  const sectionHtml = sections
    .map(
      (section) => `
        <section class="faq-section mb-4" id="faq-${section.id}">
          <div class="d-flex align-items-center gap-2 mb-2">
            <h4 class="h5 mb-0 font-weight-bold">${escapeHtml(section.title)}</h4>
            <span class="badge badge-light border">${section.items.length} topik</span>
          </div>
          ${section.items
            .map(
              (item) => `
                <details class="faq-entry card mb-2">
                  <summary class="card-header d-flex align-items-center justify-content-between">
                    <span>${item.question}</span>
                    <i class="fas fa-chevron-down small text-muted ml-2" aria-hidden="true"></i>
                  </summary>
                  <div class="card-body">${item.answer}</div>
                </details>`
            )
            .join('')}
        </section>`
    )
    .join('');

  return `
    <div class="container-fluid px-0">
      <div class="card mb-4 border-0" style="background:linear-gradient(125deg,#ecfdf5,#eff6ff);">
        <div class="card-body p-3 p-md-4">
          <div class="d-flex flex-wrap justify-content-between align-items-start">
            <div>
              <span class="badge badge-success mb-2"><i class="fas fa-book-open mr-1"></i>Panduan Admin</span>
              <h2 class="h3 font-weight-bold mb-2">Panduan &amp; FAQ Penggunaan Aplikasi</h2>
              <p class="mb-2">Panduan langkah awal, pengelolaan pesan, chatbot, AI, koneksi, dan pemecahan masalah.</p>
              <span class="small text-muted">${itemCount} topik · Gunakan pencarian atau buka kategori.</span>
            </div>
            <a class="btn btn-success mt-2 mt-md-0" href="${escapeHtml(href('dashboard'))}"><i class="fas fa-chart-pie mr-1"></i>Ke Dashboard</a>
          </div>
        </div>
      </div>

      <div class="card mb-4">
        <div class="card-header"><h3 class="h5 mb-0 font-weight-bold"><i class="fas fa-project-diagram text-primary mr-2"></i>Gambaran Alur Chatbot</h3></div>
        <div class="card-body">
          <p class="small text-muted">Ilustrasi berikut menunjukkan alur umum. Provider AI dipanggil bila diperlukan dan tersedia.</p>
          <div class="w-100" style="overflow-x:auto;">
            <svg viewBox="0 0 920 220" role="img" aria-labelledby="faq-flow-title faq-flow-description" style="min-width:720px;width:100%;height:auto;">
              <title id="faq-flow-title">Alur pesan chatbot WhatsApp</title>
              <desc id="faq-flow-description">Pesan pengguna diterima gateway WhatsApp, diproses chatbot dengan materi dan sumber pengetahuan, lalu dijawab melalui WhatsApp.</desc>
              <defs>
                <marker id="faq-arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth">
                  <path d="M0,0 L0,6 L9,3 z" fill="#64748b"></path>
                </marker>
              </defs>
              <rect x="18" y="52" width="184" height="112" rx="18" fill="#ecfdf5" stroke="#10b981" stroke-width="2"></rect>
              <text x="110" y="92" text-anchor="middle" font-size="19" font-weight="700" fill="#064e3b">Pengguna</text>
              <text x="110" y="122" text-anchor="middle" font-size="14" fill="#334155">Kirim pertanyaan</text>
              <text x="110" y="144" text-anchor="middle" font-size="14" fill="#334155">melalui WhatsApp</text>
              <path d="M207 108 H242" stroke="#64748b" stroke-width="3" marker-end="url(#faq-arrow)"></path>
              <rect x="252" y="52" width="184" height="112" rx="18" fill="#eff6ff" stroke="#3b82f6" stroke-width="2"></rect>
              <text x="344" y="92" text-anchor="middle" font-size="19" font-weight="700" fill="#1e3a8a">Gateway WA</text>
              <text x="344" y="122" text-anchor="middle" font-size="14" fill="#334155">Menerima pesan</text>
              <text x="344" y="144" text-anchor="middle" font-size="14" fill="#334155">dan mengirim balasan</text>
              <path d="M441 108 H476" stroke="#64748b" stroke-width="3" marker-end="url(#faq-arrow)"></path>
              <rect x="486" y="52" width="198" height="112" rx="18" fill="#f5f3ff" stroke="#8b5cf6" stroke-width="2"></rect>
              <text x="585" y="92" text-anchor="middle" font-size="19" font-weight="700" fill="#4c1d95">PajakBot</text>
              <text x="585" y="122" text-anchor="middle" font-size="14" fill="#334155">Materi aktif, Knowledge</text>
              <text x="585" y="144" text-anchor="middle" font-size="14" fill="#334155">Base, PDF, aturan bot</text>
              <path d="M689 108 H724" stroke="#64748b" stroke-width="3" marker-end="url(#faq-arrow)"></path>
              <rect x="734" y="52" width="168" height="112" rx="18" fill="#fff7ed" stroke="#f97316" stroke-width="2"></rect>
              <text x="818" y="92" text-anchor="middle" font-size="19" font-weight="700" fill="#9a3412">Provider AI</text>
              <text x="818" y="122" text-anchor="middle" font-size="14" fill="#334155">Dipakai bila perlu</text>
              <text x="818" y="144" text-anchor="middle" font-size="14" fill="#334155">dan tersedia</text>
              <text x="460" y="198" text-anchor="middle" font-size="13" fill="#64748b">Jawaban dikirim kembali ke pengguna dan dicatat sesuai status koneksi.</text>
            </svg>
          </div>
        </div>
      </div>

      <div class="card mb-4">
        <div class="card-body">
          <label for="faqSearch" class="font-weight-bold">Cari panduan</label>
          <div class="input-group">
            <div class="input-group-prepend"><span class="input-group-text"><i class="fas fa-search"></i></span></div>
            <input id="faqSearch" type="search" class="form-control" placeholder="Contoh: scan QR, PDF, token, blast, email SMTP" autocomplete="off">
          </div>
          <div class="d-flex flex-wrap align-items-center mt-3" style="gap:8px;">
            ${sections
              .map(
                (section) =>
                  `<a class="btn btn-sm btn-outline-secondary" href="#faq-${section.id}">${escapeHtml(section.title)}</a>`
              )
              .join('')}
            <button type="button" class="btn btn-sm btn-outline-primary ml-auto" id="faqOpenAll">Buka semua</button>
            <button type="button" class="btn btn-sm btn-outline-secondary" id="faqCloseAll">Tutup semua</button>
          </div>
        </div>
      </div>

      <div id="faqNoResults" class="alert alert-warning" hidden>Tidak ada topik yang cocok. Coba kata pencarian yang lebih singkat.</div>
      ${sectionHtml}
      <div class="alert alert-light border small">
        <i class="fas fa-info-circle text-primary mr-1"></i>
        Tampilan menu dapat berbeda sedikit sesuai versi aplikasi dan hak akses akun. Untuk informasi hukum perpajakan, pastikan sumber resmi dan tanggal berlakunya diperiksa.
      </div>
    </div>
    <script>
      (function () {
        var search = document.getElementById('faqSearch');
        var entries = Array.prototype.slice.call(document.querySelectorAll('.faq-entry'));
        var sections = Array.prototype.slice.call(document.querySelectorAll('.faq-section'));
        var noResults = document.getElementById('faqNoResults');
        function filterFaq() {
          var query = String(search.value || '').trim().toLocaleLowerCase('id');
          var visibleCount = 0;
          entries.forEach(function (entry) {
            var matches = !query || entry.textContent.toLocaleLowerCase('id').indexOf(query) !== -1;
            entry.hidden = !matches;
            if (matches) visibleCount += 1;
          });
          sections.forEach(function (section) {
            section.hidden = !section.querySelector('.faq-entry:not([hidden])');
          });
          noResults.hidden = visibleCount > 0;
        }
        search.addEventListener('input', filterFaq);
        document.getElementById('faqOpenAll').addEventListener('click', function () {
          entries.forEach(function (entry) {
            if (!entry.hidden) entry.open = true;
          });
        });
        document.getElementById('faqCloseAll').addEventListener('click', function () {
          entries.forEach(function (entry) {
            entry.open = false;
          });
        });
      })();
    </script>`;
}

module.exports = { renderAdminFaq };
