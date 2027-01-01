# Revisi Lengkap Aplikasi Server WA Multi-Materi

Paket revisi ini telah menyelaraskan seluruh modul agar bebas dari HTTP 500 (`TypeError`), duplikasi route, dan ketidaksinkronan parameter antar-modul:

1. **`routes/admin_chatbot.js` & `modules/chatbot.js`**:
   - `chatbot.loadKnowledge(db)` kini mengembalikan objek state lengkap dan memuat `idle_timeout_minutes` dari `chatbot_settings`.
   - Route `/admin/chatbot/ai-providers/test` meneruskan argumen `db` ke `geminiRag.testSingleProvider(id, req.body, db)`.
   - Nama `setting_key` prompt diselaraskan menjadi `system_prompt` (dan `gemini_system_prompt`).
2. **`modules/gemini_rag.js`**:
   - Menambahkan & mengekspor fungsi `getProviders(db)` yang dibutuhkan `/admin/gemini-ai`.
   - Mendukung penyimpanan tipe provider (`gemini`, `groq`, `deepseek`, `openai`, `openrouter`, `custom`) dan pengurutan failover berdasarkan `priority`.
3. **`server.js` & `inc/admin_layout.js`**:
   - `renderPage` mengirimkan properti datar (`waReady`, `connectedNumber`, `flashMsg`, `flashType`) sesuai ekspektasi `renderAdminLayout`.
   - Menambahkan menu **Kontak WA** (`/admin/contacts`) di sidebar navigasi `WHATSAPP & BLAST`.
   - Meneruskan `LOG_DIR` melalui `sharedCtx`.
4. **`routes/admin_messaging.js`**:
   - Menghapus duplikasi handler `GET /admin/logs` sehingga fitur Live Chatbox, Takeover Admin, dan Viewer File Log Server (`*.log`) berjalan bersamaan dalam satu halaman.

## Cara Pemasangan
1. Ekstrak seluruh isi folder `revisi_wa_api/` ke direktori utama aplikasi Anda (timpa file lama).
2. Verifikasi sintaks seluruh file:
   ```bash
   node --check server.js && node --check inc/db_init.js && node --check inc/admin_layout.js && node --check modules/chatbot.js && node --check modules/gemini_rag.js && node --check routes/admin_core.js && node --check routes/admin_messaging.js && node --check routes/admin_chatbot.js
   ```
3. Jalankan ulang server (`node server.js` atau `pm2 restart all`).
