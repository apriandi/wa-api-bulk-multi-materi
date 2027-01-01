# Paket Lengkap Chatbot WhatsApp Perpajakan Multi-Materi (Enable / Disable)

Paket ini memperbarui chatbot layanan informasi perpajakan dari fokus tunggal (**KEP-239/PJ/2026 & PMK 71/2026**) menjadi **Chatbot Peraturan Perpajakan Multi-Materi** (KEP, PMK, PER Dirjen, PP, UU, SE, dll.) dengan sakelar **Enable / Disable** per materi melalui Web Admin, tanpa menghapus fungsi lama (*greeting* adaptif, *closing* ucapan terima kasih, wizard studi kasus KEP-239, pencarian hybrid BM25 + fuzzy + stemmer, Multi-AI RAG PDF, auto-learn `ai_learned_*`, debouncer, dan Admin Takeover).

## Struktur Paket
```text
wa-api-bulk-multi-materi/
├── install.js                 # Installer & Database Migrator Node.js otomatis
├── database_update.sql        # Migrasi tambahan untuk upgrade lama; bukan installer skema lengkap
├── package.json               # Daftar dependensi & skrip npm
├── .env.example               # Template konfigurasi server & database
├── server.js                  # Server Express + Baileys WA + Web Admin Multi-Materi
├── inc/
│   └── db.js                  # Koneksi pool MySQL/MariaDB
├── modules/
│   ├── chatbot.js             # Engine Smart Hybrid + Filter Materi Aktif/Nonaktif
│   ├── gemini_rag.js          # Engine Multi-AI RAG PDF + Mapping Materi per Dokumen
│   └── kep239_wizard.js       # Wizard Klaster & Studi Kasus KEP-239/PJ/2026
└── peraturan_pdf/             # Folder penyimpanan file PDF peraturan
```

## Cara Instalasi / Upgrade Cepat (Menggunakan Installer Node.js)

### Opsi A: Instalasi Baru (Folder Kosong)
1. Ekstrak file ZIP ini ke folder server Anda.
2. Masuk ke folder hasil ekstrak melalui terminal/CMD:
   ```bash
   cd wa-api-bulk-multi-materi
   node install.js
   ```
3. Ikuti panduan pengisian koneksi database (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME`) dan akun login admin. Pada Windows, koneksi default `127.0.0.1:3307` otomatis memakai MariaDB portabel: installer menyiapkan server lokal dan membuat database/tabel. Untuk MySQL/MariaDB eksternal, isi host dan port server tersebut. Installer menginstal dependensi dan membuat materi bawaan; nilai rahasia contoh diganti dengan nilai acak dan password admin tersimpan di `.env`.
4. Jalankan server:
   ```bash
   npm start
   ```
   Untuk konfigurasi lokal `127.0.0.1:3307`, `npm start` otomatis menyalakan MariaDB portabel dan memeriksa/memutakhirkan database sebelum server berjalan. Atur `DB_USE_BUNDLED=false` bila menggunakan database eksternal pada port tersebut.
   Di Windows x64, mode server otomatis menyiapkan MariaDB portabel untuk konfigurasi lokal `127.0.0.1:3307`. Pada sistem operasi lain, atur koneksi database eksternal dan `DB_USE_BUNDLED=false`.
5. Buka dashboard Web Admin di `http://localhost:3000/wa-api/admin/chatbot` dan scan QR WhatsApp.

## Build Aplikasi Desktop Windows 64-bit

Untuk server aplikasi, Node.js 18 atau lebih baru didukung. Build installer Windows
memerlukan Node.js 20.19+ atau 22.12+ agar `electron-builder` dapat memuat dependency ESM.
Siapkan konfigurasi database pada `.env` sebelum menjalankan aplikasi.

```bash
npm install
npm run build:win
```

Hasil installer NSIS 64-bit berada di folder `dist/`. Nama file mengikuti format `WA API Bulk Multi Materi-<versi>-Setup-x64.exe`.

Untuk menjalankan desktop langsung dari source:

```bash
npm run desktop
```

Perintah ini menyiapkan runtime Node.js dan mengunduh/mengekstrak MariaDB portabel jika belum tersedia. Tidak perlu build installer penuh untuk menjalankan desktop dari source.

Pada instalasi desktop, `.env` pertama kali dibuat dari `.env.example` di folder data aplikasi pengguna. Koneksi MySQL tetap dibaca hanya dari file `.env` tersebut.

Saat `.exe` dijalankan, aplikasi terlebih dahulu membuka layar startup yang menampilkan proses:

- lokasi file `.env` yang dibaca;
- pemeriksaan/migrasi database MySQL;
- pembuatan atau pembaruan tabel aplikasi;
- proses menjalankan server;
- alamat dashboard yang dibuka.

Jika MySQL sedang tidak aktif, server desktop tetap menyala dalam mode DB Offline. Gunakan nilai `ADMIN_USERNAME` dan `ADMIN_PASSWORD` pada file `.env` untuk login offline dan mengaktifkan kembali MySQL melalui Dashboard.

Untuk membersihkan seluruh output build agar dapat rebuild dari kondisi bersih:

```bash
npm run clean
npm run build:win
```

## Paket Desktop dengan MariaDB Portabel

Installer Windows x64 menyertakan MariaDB Server 11.8.10 portabel. `npm run build:win` menyiapkan runtime MariaDB sebelum membuat installer. Pada instalasi atau startup pertama:

- Data MariaDB dibuat di folder data aplikasi pengguna.
- Server database lokal dijalankan pada `127.0.0.1:3307`.
- Database `wa_api_bulk` dan seluruh tabel aplikasi dibuat otomatis.
- File `.env` desktop diset ke konfigurasi `DB_HOST=127.0.0.1`, `DB_PORT=3307`, `DB_USER=root`, dan `DB_NAME=wa_api_bulk`.
- MariaDB dihentikan ketika aplikasi desktop ditutup.
- PDF lokal/percobaan di folder `peraturan_pdf` tidak dimasukkan ke installer; tambahkan dokumen yang diperlukan setelah instalasi melalui aplikasi.

Setiap deployment atau pembaruan aplikasi yang mengubah skema database, jalankan migrasi sebelum server dinyalakan:
```bash
node install.js --migrate-only
```
Server hanya memverifikasi skema saat berjalan dan akan menolak koneksi database jika migrasi belum diterapkan.

`install.js` bersama `inc/db_init.js` adalah sumber skema lengkap untuk instalasi baru maupun upgrade. Installer membuat atau menambahkan kolom yang dibutuhkan, termasuk kolom validasi Knowledge Base dan tabel log penggunaan AI. `database_update.sql` hanya migrasi tambahan dari versi lama dan tidak boleh digunakan sendirian untuk instalasi baru.

### Opsi B: Upgrade dari Proyek `wa-api-bulk` Lama
1. Cadangkan (*backup*) folder proyek lama Anda terlebih dahulu.
2. Salin/timpa file aplikasi terbaru, khususnya `install.js`, `package.json`, `server.js`, folder `inc/`, `routes/`, `modules/`, dan `migrations/` ke dalam folder proyek `wa-api-bulk` Anda (folder `auth_info_baileys/` dan `peraturan_pdf/` tetap aman). Pertahankan `.env` lama dan backup database terlebih dahulu.
3. Jalankan installer dalam mode otomatis (menggunakan file `.env` yang sudah ada):
   ```bash
   node install.js --auto
   ```
   Installer akan:
   - Menambahkan tabel `chatbot_topics` beserta 6 materi default (`psa_kep239`, `pmk_umum`, `per_dirjen`, `pp_pajak`, `uu_kup_hpp`, `se_dirjen`).
   - Menambahkan kolom `topic_code` ke tabel `chatbot_knowledge` tanpa menghapus data lama.
   - Memigrasikan data KEP-239/PMK 71 lama ke `psa_kep239` dan menautkan file PDF lama di `peraturan_pdf/`.
4. Sebelum restart, jalankan migrasi installer:
   ```bash
   node install.js --migrate-only
   ```
5. Jalankan ulang aplikasi dengan `npm start` (atau `pm2 restart wa-api` jika PM2 sudah dikonfigurasi untuk menjalankan `npm start`).

## Cara Menggunakan Fitur Multi-Materi di Web Admin
1. **Enable / Disable Materi:** Pada bagian **1. Manajemen Materi & Peraturan**, klik tombol **AKTIF / NONAKTIF** pada baris materi mana pun. Begitu dinonaktifkan, seluruh PDF, Knowledge Base, entri `ai_learned_*`, dan menu salam untuk materi tersebut langsung berhenti dipakai bot secara *real-time*.
2. **Menambah Materi Baru (PMK / PER Dirjen / PP / dll.):** Isi formulir di bagian atas tabel materi, lalu klik **Simpan Materi Peraturan**.
3. **Upload PDF per Materi:** Pada bagian **2. Dokumen PDF Peraturan**, pilih file PDF dan pilih materi tujuannya sebelum klik **Upload**. Anda juga dapat memindahkan materi sebuah PDF kapan saja melalui dropdown di tabel PDF.
4. **Memantau Keterkaitan Peraturan:** Buka menu **Chatbot & AI RAG → Keterkaitan Peraturan** untuk melihat hubungan yang terdeteksi antara PDF yang sudah diunggah dan terindeks. Riwayat perubahan/pencabutan disusun per peraturan lama dari update terlama ke terbaru, beserta pasal dan kutipan bukti bila terpetakan. Gunakan filter kategori untuk membedakan perubahan, pencabutan, aturan pelaksana, dan rujukan umum. Rujukan umum hanya berarti peraturan disebut, bukan bukti bahwa ia mengubah atau melaksanakan aturan tersebut. Deteksi berjalan dari teks PDF tanpa panggilan AI; hubungan tetap perlu diperiksa admin. Dokumen tanpa pasangan terdeteksi belum tentu tidak memiliki hubungan. Periksa status keterbacaan PDF jika hubungan yang diharapkan belum muncul.
5. **Pencarian dan Jawaban dengan Hugging Face Transformers:** Di menu **Chatbot & AI RAG → Provider AI**, aktifkan provider **Hugging Face Transformers (Lokal, ONNX)** atau tambahkan provider baru dengan tipe tersebut. Model jawaban bawaan `onnx-community/Qwen2.5-0.5B-Instruct` berjalan lokal tanpa API key; file model diunduh dari Hugging Face saat pertama digunakan. Untuk pencarian semantik, pilih provider **FastEmbed Lokal** di pengaturan embedding agar model multilingual ONNX terkuantisasi berjalan tanpa Hugging Face Transformers. Setelah mengganti model embedding, proses ulang PDF agar vector dokumen dibuat. Pencarian leksikal BM25, bigram/trigram, dan graf relasi tetap tersedia; jawaban tetap dibatasi pada konteks PDF/KB aktif dan melalui gerbang verifikasi RAG.

6. **Jawaban Cadangan Tanpa AI:** Buka dashboard **Chatbot & AI** (`/wa-api/admin/chatbot`), lalu di panel **Kontrol Utama & Auto-Learn KB** atur **Sistem Jawaban Cadangan Tanpa AI** dan klik **Simpan Pengaturan Bot**. Aktifkan **Embedding untuk Pencarian Semantik** dan pilih **FastEmbed Lokal** untuk mencari referensi secara semantik tanpa layanan AI generatif. Model `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` (mendukung Bahasa Indonesia) diunduh satu kali saat pertama digunakan; varian ONNX terkuantisasi berukuran sekitar 118 MB. Setelah memilih provider/model, proses ulang PDF agar vector dokumen dibuat. Jawaban tanpa AI tetap berupa kutipan bersumber dari PDF/KB aktif, bukan parafrasa generatif. Embedding provider API juga dapat dipilih, tetapi query dan teks dokumen akan dikirim ke provider tersebut. Pencarian leksikal BM25, bigram/trigram, dan graf relasi tetap aktif sebagai pelengkap. Jika definisi yang cocok tidak ditemukan atau gerbang RAG tidak lolos, bot menyampaikan jawaban standar daripada mengarang.

## Log Penggunaan Provider AI
Halaman **Penggunaan AI** di menu admin mencatat request ke setiap provider, termasuk tes koneksi, rewrite kueri, pembuatan jawaban, verifikasi, dan koreksi. Rekap tersedia untuk **30 hari terakhir**, **bulanan per tahun**, dan **tahunan seluruh data**. Jika provider mengembalikan metadata token, jumlah token input/output juga ditampilkan.

Log menyimpan nama/ID provider, model, tujuan request, status, waktu respons, serta fingerprint SHA-256 API key untuk membedakan key yang digunakan. **API key asli dan isi prompt tidak disimpan.** Catatan mulai terisi setelah fitur ini dipasang; penggunaan sebelum pemasangan tidak dapat direkonstruksi. Jalankan `node install.js --migrate-only` saat upgrade agar tabel log disiapkan.

Untuk menghemat kuota, AI Critic secara default hanya memeriksa studi kasus/lintas peraturan, cakupan retrieval rendah, atau temuan sitasi/angka yang berisiko; pertanyaan rutin tetap melewati audit deterministik. Mode **Verifikasi semua jawaban** dapat diaktifkan di pengaturan PajakBot, dengan konsekuensi token input lebih tinggi. Jawaban definisi/prosedur yang terambil dari PDF resmi dan lolos gerbang retrieval tidak memerlukan AI Critic tambahan, tetapi hanya disimpan sebagai **pending review**; jawaban tanpa sumber yang lolos atau dengan sitasi tidak terverifikasi tetap ditolak. Jawaban yang tidak melewati AI Critic tidak auto-approved ke Knowledge Base dan tetap dapat masuk review admin.

## Notifikasi Gangguan Koneksi
Atur nomor WhatsApp admin dan email SMTP dari menu admin **Sistem → Notifikasi Sistem**. Gunakan host, port, username, dan App Password dari penyedia email; port 465 biasanya memakai TLS langsung, sedangkan port 587 umumnya memakai STARTTLS. Tombol **Kirim Email Uji** dapat dipakai untuk memeriksa konfigurasi.

Jika MySQL terputus, setelah 20 percobaan pemulihan otomatis gagal aplikasi selalu mengirim notifikasi email admin, dan juga mengirim WhatsApp bila WA masih terhubung. Jika hanya WhatsApp yang terputus dan tidak pulih setelah 20 percobaan, notifikasi dikirim melalui email. Setelah batas tersebut retry otomatis dihentikan untuk mencegah log berulang. Admin dapat memulai ulang koneksi dari dashboard/halaman WhatsApp.

Password SMTP disimpan terenkripsi. Simpan folder `auth/` saat memindahkan atau memulihkan instalasi karena folder tersebut berisi cache konfigurasi notifikasi terenkripsi beserta kunci lokalnya.
