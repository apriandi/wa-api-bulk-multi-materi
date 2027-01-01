# WA API Bulk Multi Materi

Aplikasi WhatsApp API dan chatbot informasi perpajakan multi-materi. Admin dapat mengelola materi, menghubungkan WhatsApp, mengunggah PDF peraturan, dan mengatur provider AI melalui Web Admin.

## Persyaratan

- Node.js 20.19+ direkomendasikan.
- Windows x64 untuk menjalankan aplikasi desktop dengan MariaDB portabel.
- Koneksi internet saat instalasi dependency dan saat pertama kali menyiapkan MariaDB desktop.
- Untuk mode server: MySQL atau MariaDB yang aktif dan dapat diakses.

## Instalasi dari GitHub

```powershell
git clone https://github.com/apriandi/wa-api-bulk-multi-materi.git
cd wa-api-bulk-multi-materi
npm install
```

Jangan membuat atau mengunggah `.env` berisi rahasia ke GitHub. File `.env.example` hanya template konfigurasi; data login, API key, dan password harus diisi secara lokal.

## Pilih Cara Menjalankan

### A. Aplikasi desktop Windows

Jalankan:

```powershell
npm run desktop
```

Perintah ini menyiapkan runtime Node.js dan MariaDB portabel secara otomatis, lalu membuka aplikasi desktop. Pada penggunaan pertama, MariaDB diunduh dan disiapkan ke folder lokal `build-runtime`; proses ini memerlukan internet. **Tidak perlu menjalankan build installer** hanya untuk mencoba aplikasi dari source.

Desktop menggunakan MariaDB lokal di `127.0.0.1:3307`. File `.env` desktop dibuat di folder data aplikasi pengguna. Untuk login Web Admin, gunakan nilai `ADMIN_USERNAME` dan `ADMIN_PASSWORD` di file tersebut.

### B. Mode server/API

Mode ini menggunakan server MySQL/MariaDB yang Anda sediakan sendiri; `npm start` tidak menyalakan MariaDB portabel.

1. Salin template konfigurasi:

   ```powershell
   Copy-Item .env.example .env
   ```

2. Edit `.env`. Isi setidaknya koneksi database (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME`) dan kredensial admin. Gunakan nilai rahasia yang kuat.
3. Pastikan MySQL/MariaDB aktif, lalu siapkan tabel aplikasi:

   ```powershell
   npm run setup
   ```

4. Jalankan server:

   ```powershell
   npm start
   ```

5. Buka `http://localhost:3000/wa-api/admin/chatbot` (sesuaikan `PORT` dan `BASE_PATH` di `.env` bila diubah) dan login memakai kredensial admin dari `.env`.

## Penggunaan Awal

1. Dari Web Admin, buka halaman WhatsApp dan hubungkan perangkat dengan memindai QR menggunakan WhatsApp.
2. Di bagian **Manajemen Materi & Peraturan**, aktifkan materi yang diperlukan atau tambahkan materi baru.
3. Di bagian **Dokumen PDF Peraturan**, unggah PDF dan pilih materi tujuan. Tunggu proses indeksasi selesai sebelum menguji jawaban chatbot.
4. Jika ingin menggunakan AI eksternal, atur provider dan API key melalui konfigurasi/admin. Provider lokal juga tersedia; model dapat diunduh saat pertama digunakan.
5. Uji chatbot dengan pertanyaan yang jawabannya terdapat dalam materi aktif. Tinjau sumber dan hasil sebelum digunakan oleh pengguna akhir.

## PDF dan Data Lokal

Repository ini sengaja **tidak menyertakan PDF peraturan atau PDF percobaan developer**. Unggah hanya dokumen yang Anda berhak gunakan melalui Web Admin. File PDF, `.env`, sesi WhatsApp, upload, log, dan data runtime lokal diabaikan oleh Git; jangan menghapus aturan tersebut atau memasukkan data pribadi/rahasia ke commit.

## Build Installer Windows

Untuk membuat installer distribusi Windows x64, bukan sekadar menjalankan aplikasi dari source:

```powershell
npm run build:win
```

Installer berada di folder `dist/`.

## Bantuan

Lihat [panduan instalasi dan konfigurasi lengkap](README_INSTALASI.md) untuk upgrade, migrasi database, fitur multi-materi, dan pengaturan AI. Untuk masalah koneksi, pastikan database aktif dan konfigurasi `.env` sesuai; mode desktop menggunakan MariaDB lokal, sedangkan `npm start` memerlukan database eksternal.
