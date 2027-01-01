'use strict';

/**
 * Modul Menu KEP-239/PJ/2026, Wizard Studi Kasus 1 (4 Klaster),
 * dan Wizard Studi Kasus 2 (Cek Kelayakan Pengajuan PSA & Potensi Pengurangan)
 * Referensi: KEP-239/PJ/2026 & PMK 118 Tahun 2024 s.t.d.d. PMK 71 Tahun 2026
 */

const BATAS_8_OKT_2026 = Date.UTC(2026, 9, 8);
const BATAS_31_DES_2026 = Date.UTC(2026, 11, 31, 23, 59, 59);
const BATAS_31_MAR_2027 = Date.UTC(2027, 2, 31, 23, 59, 59);
const BATAS_30_JUN_2027 = Date.UTC(2027, 5, 30, 23, 59, 59);
const BATAS_31_DES_2027 = Date.UTC(2027, 11, 31, 23, 59, 59);

/**
 * Menghitung batas waktu +N bulan kalender dari tanggal terbit (sesuai contoh Lampiran E KEP-239/PJ/2026)
 * Contoh: terbit 12 Okt 2026 -> +1 bulan = 12 Nov 2026; terbit 31 Jan 2027 -> +1 bulan = 28 Feb 2027
 */
function addCalendarMonthsUtc(dateObj, monthsToAdd) {
  const year = dateObj.getUTCFullYear();
  const month = dateObj.getUTCMonth();
  const day = dateObj.getUTCDate();

  const targetMonthTotal = month + monthsToAdd;
  const targetYear = year + Math.floor(targetMonthTotal / 12);
  const targetMonth = ((targetMonthTotal % 12) + 12) % 12;

  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);

  return new Date(Date.UTC(targetYear, targetMonth, clampedDay, 23, 59, 59));
}

/* =====================================================
   MENU UTAMA & SUB-MENU KEP-239/PJ/2026 (1 - 7)
===================================================== */

function getKep239MainMenuText() {
  return (
    'Selamat datang di Panduan Klaster *KEP-239/PJ/2026* (Pengurangan/Penghapusan Sanksi Administratif).\n\n' +
    'Silakan balas dengan *ANGKA* sesuai kebutuhan Anda, atau langsung ketik pertanyaan bebas:\n\n' +
    '*1.* Klaster 1 – *Pengawasan Kepatuhan WP* (Telat Lapor/Pembetulan/Telat Setor SPT, STP Ps. 14(3) PPh 25, & STP Ps. 14(4) Faktur Pajak)\n' +
    '*2.* Klaster 2 – *Pemeriksaan Pajak* (SKPKB, SKPKBT, SKP PBB, & STP Pemeriksaan terbit 8 Okt 2026 – 30 Jun 2027)\n' +
    '*3.* Klaster 3 – *Penagihan Pajak* (SKP/STP terbit sebelum 8 Okt 2026 & Bunga Penagihan Ps. 19)\n' +
    '*4.* Klaster 4 – *Basis Data Perpajakan* (WP/PKP Baru Terdaftar & Program Pengungkapan Sukarela / PPS)\n' +
    '*5.* *Sub-Menu Studi Kasus 1* (Simulasi Kalkulasi Pengurangan Sanksi per Klaster)\n' +
    '*6.* *Sub-Menu Studi Kasus 2* (Cek Kelayakan PSA Terkait SKP / Non-SKP & Potensi Pengurangan)\n' +
    '*7.* *Syarat Formal, Batas Waktu, & Format Surat Pernyataan*\n\n' +
    '_(Balas angka *1 s.d. 7*, ketik *batal* untuk keluar menu, atau ketik pertanyaan Anda secara bebas)_'
  );
}

function getKep239SubMenuContent(choice) {
  if (choice === '1') {
    return (
      '*Klaster 1: Pengawasan Kepatuhan Wajib Pajak (Lampiran A KEP-239/PJ/2026)*\n\n' +
      '*A. Kepatuhan SPT (Ps. 7(1) Telat Lapor, Ps. 8(2)/(2a) Pembetulan, Ps. 9(2a)/(2b) Telat Setor)*\n' +
      'Berlaku untuk SPT Tahunan PPh s.d. *Tahun Pajak 2025* & SPT Masa s.d. *Masa Pajak September 2026* berstatus *Kurang Bayar*:\n' +
      '• *SPT / Pembetulan disampaikan & dibayar 8 Okt 2026 – 30 Jun 2027:*\n' +
      '  - *8 Okt – 31 Des 2026:* Penghapusan *100%*\n' +
      '  - *1 Jan – 31 Mar 2027:* Pengurangan *50%*\n' +
      '  - *1 Apr – 30 Jun 2027:* Pengurangan *25%*\n' +
      '  - *Mulai 1 Jul 2027:* *0%*\n' +
      '• *SPT / Pembetulan SUDAH disampaikan SEBELUM 8 Okt 2026* (STP terbit 8 Okt 2026 – 30 Jun 2027):\n' +
      '  - Bayar *10%* sanksi s.d. *31 Des 2026* atau *≤ 1 bulan* sejak STP terbit (maks 30 Jun 2027) → Pengurangan *90%*\n' +
      '  - Bayar *25%* sanksi *> 1 bulan* sejak STP terbit s.d. *30 Jun 2027* → Pengurangan *75%*\n\n' +
      '*B. STP Pasal 14 ayat (3) UU KUP (Terbit 8 Okt 2026 – 30 Jun 2027)*\n' +
      '_(Bunga kurang bayar angsuran PPh 25 / salah hitung)_:\n' +
      '• Lunas pokok *≤ 1 bulan* setelah STP terbit (maks 30 Jun 2027) → *100%*\n' +
      '• Lunas pokok *> 1 s.d. 2 bulan* setelah STP terbit (maks 30 Jun 2027) → *50%*\n' +
      '• Lunas pokok *> 2 bulan* setelah STP terbit s.d. *30 Jun 2027* → *25%*\n\n' +
      '*C. STP Pasal 14 ayat (4) UU KUP (Terbit 8 Okt 2026 – 30 Jun 2027)*\n' +
      '_(Denda keterlambatan/tidak membuat Faktur Pajak)_:\n' +
      '• Bayar *10%* sanksi s.d. *31 Des 2026* atau *≤ 1 bulan* setelah STP terbit (maks 30 Jun 2027) → Pengurangan *90%*\n' +
      '• Bayar *25%* sanksi *> 1 bulan* setelah STP terbit s.d. *30 Jun 2027* → Pengurangan *75%*\n\n' +
      '*D. STP Pasal 19 ayat (2) & (3) UU KUP (Terbit 8 Okt 2026 – 30 Jun 2027)*\n' +
      '• Pokok PPh terutang dilunasi *8 Okt – 31 Des 2026* → Pengurangan *100%*.\n\n' +
      '_Balas angka *2-7* untuk sub-menu lain, ketik *studi kasus* / *studi kasus 2* untuk simulasi, atau ketik *kep 239* untuk menu utama._'
    );
  }

  if (choice === '2') {
    return (
      '*Klaster 2: Pemeriksaan Pajak (Lampiran B KEP-239/PJ/2026)*\n' +
      'Berlaku untuk SKP, SKP PBB, dan STP Hasil Pemeriksaan yang diterbitkan pada *8 Oktober 2026 s.d. 30 Juni 2027*:\n\n' +
      '*1. SKPKB / SKPKBT / SKP PBB*\n' +
      '_(Sanksi Ps. 13(2), 13(3), 15(2), 17C(5), 17D(5) UU KUP & Ps. 10(3)/(4) UU PBB)_:\n' +
      '• Lunas pokok pajak paling lambat *31 Des 2026* (untuk SKP terbit 8 Okt–31 Des 2026) *ATAU ≤ 1 bulan* setelah tanggal SKP terbit (maks 30 Jun 2027) → Penghapusan *100%*\n' +
      '• Lunas pokok pajak *> 1 s.d. 2 bulan* setelah tanggal SKP terbit (maks 30 Jun 2027) → Pengurangan *50%*\n' +
      '• Lunas pokok pajak *> 2 bulan* setelah tanggal SKP terbit s.d. *30 Jun 2027* → Pengurangan *25%*\n' +
      '• Lunas pokok *≥ 1 Jul 2027* → *0%*\n\n' +
      '*2. STP Hasil Pemeriksaan*\n' +
      '_(Sanksi Ps. 7(1), 8(2)/(2a), 9(2a)/(2b), dan 14(4) UU KUP)_:\n' +
      '• Bayar *10%* sanksi paling lambat *31 Des 2026* (STP terbit 8 Okt–31 Des 2026) *ATAU ≤ 1 bulan* setelah STP terbit (maks 30 Jun 2027) → Pengurangan *90%*\n' +
      '• Bayar *25%* sanksi *> 1 bulan* setelah STP terbit s.d. *30 Jun 2027* → Pengurangan *75%*\n\n' +
      '_Balas angka *1-7* untuk sub-menu lain, ketik *studi kasus* / *studi kasus 2* untuk simulasi, atau ketik *kep 239* untuk menu utama._'
    );
  }

  if (choice === '3') {
    return (
      '*Klaster 3: Penagihan Pajak (Lampiran C KEP-239/PJ/2026)*\n\n' +
      '*A. SKP / STP / SKP PBB / STP PBB Terbit SEBELUM 8 Oktober 2026:*\n' +
      '*1) Tidak Diajukan Keberatan:*\n' +
      '• *Pokok belum lunas sebelum 8 Okt 2026* (SKPKB/SKPKBT/SKP PBB Ps. 13(2)/(3), 15(2), 17C(5), 17D(5), Ps. 10(3)/(4) PBB, & STP Ps. 19(1) KUP / Ps. 11(3) PBB):\n' +
      '  - Lunas pokok *8 Okt – 31 Des 2026* → *100%*\n' +
      '  - Lunas pokok *1 Jan – 31 Mar 2027* → *50%*\n' +
      '  - Lunas pokok *1 Apr – 30 Jun 2027* → *25%*\n' +
      '• *Pokok SUDAH lunas sebelum 8 Okt 2026* (termasuk STP Ps. 19(1)/(2)/(3) & Ps. 11(3) PBB):\n' +
      '  - Bayar *10%* sisa sanksi (*8 Okt – 31 Des 2026*) → *90%*\n' +
      '  - Bayar *25%* sisa sanksi (*1 Jan – 30 Jun 2027*) → *75%*\n' +
      '• *STP Ps. 7(1), 8(2)/(2a), 9(2a)/(2b), & Ps. 14(4) terbit sebelum 8 Okt 2026:*\n' +
      '  - Bayar *10%* sanksi (*8 Okt – 31 Des 2026*) → *90%*; bayar *25%* sanksi (*1 Jan – 30 Jun 2027*) → *75%*.\n\n' +
      '*2) Diajukan Keberatan (terhadap SKP/SKPKBT):*\n' +
      '• Sanksi pada SKP yang ditolak keberatannya tidak mendapat pengurangan, namun *STP Bunga Penagihan Ps. 19(1), 19(2), 19(3) UU KUP* tetap mendapat fasilitas:\n' +
      '  - Lunas *utang pajak* *8 Okt – 31 Des 2026* → *100%*; *1 Jan – 31 Mar 2027* → *50%*; *1 Apr – 30 Jun 2027* → *25%*.\n' +
      '  - Jika utang pajak sudah lunas sebelum 8 Okt 2026: bayar *10%* sanksi s.d. 31 Des 2026 = *90%*; bayar *25%* sanksi 1 Jan–30 Jun 2027 = *75%*.\n\n' +
      '*B. STP / STP PBB Terbit 8 Oktober 2026 s.d. 30 Juni 2027 (Ps. 19(1)/(2)/(3) KUP & Ps. 11(3) PBB):*\n' +
      '• Jika pokok/utang pajak belum lunas sebelum 8 Okt 2026: lunas *8 Okt – 31 Des 2026* = *100%*; *1 Jan – 31 Mar 2027* = *50%*; *1 Apr – 30 Jun 2027* = *25%*.\n' +
      '• Jika pokok/utang pajak sudah lunas sebelum 8 Okt 2026: bayar *10%* sanksi s.d. 31 Des 2026 atau ≤ 1 bulan sejak STP terbit = *90%*; bayar *25%* sanksi > 1 bulan s.d. 30 Jun 2027 = *75%*.\n\n' +
      '_Balas angka *1-7* untuk sub-menu lain, ketik *studi kasus* / *studi kasus 2* untuk simulasi, atau ketik *kep 239* untuk menu utama._'
    );
  }

  if (choice === '4') {
    return (
      '*Klaster 4: Basis Data Perpajakan (Lampiran D KEP-239/PJ/2026)*\n\n' +
      '*1. Wajib Pajak Baru Terdaftar / PKP Baru Dikukuhkan Secara Sukarela*\n' +
      '_(Sanksi Ps. 7(1) & Ps. 9(2a)/(2b) UU KUP untuk SPT Tahunan s.d. Tahun Pajak 2025 & SPT Masa s.d. Masa Pajak September 2026 status Kurang Bayar)_:\n' +
      '• Daftar NPWP / Kukuh PKP & lapor SPT pada *8 Okt – 31 Des 2026* → Penghapusan *100%*\n' +
      '• Daftar NPWP / Kukuh PKP & lapor SPT pada *1 Jan – 31 Mar 2027* → Pengurangan *50%*\n' +
      '• Daftar NPWP / Kukuh PKP & lapor SPT pada *1 Apr – 30 Jun 2027* → Pengurangan *25%*\n' +
      '• Mulai *1 Jul 2027* → *0%*\n\n' +
      '*2. Program Pengungkapan Sukarela / PPS (PMK 196/PMK.03/2021)*\n' +
      '_(SKPKB / SKPKBT hasil pemeriksaan atas harta yang belum/kurang diungkapkan, terbit 8 Okt 2026 s.d. 31 Des 2027 — Sanksi Ps. 13(2) & Ps. 15(2) UU KUP)_:\n' +
      '• Lunas pokok pajak *≤ 1 bulan* sejak tanggal SKP terbit (maks 31 Des 2027) → Penghapusan *100%*\n' +
      '• Lunas pokok pajak *> 1 s.d. 2 bulan* sejak tanggal SKP terbit (maks 31 Des 2027) → Pengurangan *50%*\n' +
      '• Lunas pokok pajak *> 2 bulan* sejak tanggal SKP terbit s.d. *31 Des 2027* → Pengurangan *25%*\n' +
      '• Lunas pokok mulai *1 Jan 2028* → *0%*\n\n' +
      '_Balas angka *1-7* untuk sub-menu lain, ketik *studi kasus* / *studi kasus 2* untuk simulasi, atau ketik *kep 239* untuk menu utama._'
    );
  }

  if (choice === '7') {
    return (
      '*Syarat Formal & Batas Waktu Permohonan KEP-239/PJ/2026:*\n\n' +
      '1. *Batas Akhir Pengajuan:* Paling lambat tanggal *1 Oktober 2028* kepada Direktur Jenderal Pajak melalui Portal Wajib Pajak (Coretax) atau KPP terdaftar.\n' +
      '2. *Pelunasan Pokok / Utang Pajak:* Seluruh pokok pajak atau utang pajak yang menjadi dasar sanksi wajib sudah dilunasi terlebih dahulu.\n' +
      '3. *Sanksi yang Belum Dibayar:* Pengurangan hanya diberikan atas sanksi administratif yang *belum dilunasi*.\n' +
      '4. *Tidak Mengajukan Upaya Hukum:* Tidak sedang mengajukan keberatan, gugatan, pembatalan SKP/STP, atau pengurangan PBB (jika pernah diajukan, wajib telah dicabut dan pencabutan disetujui DJP).\n' +
      '5. *Kelengkapan Dokumen:*\n' +
      '   • Surat Permohonan tertulis dalam Bahasa Indonesia (*1 permohonan untuk 1 SKP/STP/SKP PBB/STP PBB*), sebelum permohonan lelang/pemindahbukuan barang sitaan.\n' +
      '   • *Surat Pernyataan Tidak Mengajukan Gugatan dan/atau Upaya Hukum Lainnya* bermeterai (Lampiran F).\n' +
      '   • *Surat Pernyataan Sanksi Administratif Timbul Karena Kekhilafan atau Bukan Karena Kesalahan* bermeterai (Lampiran G).\n' +
      '6. *Batas Frekuensi Pengajuan:* Maksimal *2 kali* untuk sanksi UU KUP (permohonan ke-2 maksimal *3 bulan* sejak tanggal SK pertama dikirim), dan maksimal *1 kali* untuk denda administratif PBB.\n\n' +
      '_Balas angka *1-7* untuk sub-menu lain, ketik *studi kasus* / *studi kasus 2* untuk simulasi, atau ketik *kep 239* untuk menu utama._'
    );
  }

  return null;
}

/* =====================================================
   WIZARD 1: STUDI KASUS PER KLASTER (KEP-239/PJ/2026)
===================================================== */

function getWizardMenuText() {
  return (
    '*SIMULATOR STUDI KASUS 1 — KEP-239/PJ/2026 (4 KLASTER)* 🧮\n' +
    'Silakan pilih klaster kasus sanksi Anda dengan mengetik angka *1 - 4*:\n\n' +
    '1️⃣ *Klaster 1 — Pengawasan Kepatuhan Wajib Pajak*\n' +
    '_(Telat Lapor/Pembetulan/Telat Setor SPT, STP Ps. 14(3) PPh 25, STP Ps. 14(4) Faktur Pajak, STP Ps. 19(2)/(3))_\n\n' +
    '2️⃣ *Klaster 2 — Pemeriksaan Pajak*\n' +
    '_(SKPKB, SKPKBT, SKP PBB, atau STP hasil Pemeriksaan terbit 8 Okt 2026 – 30 Jun 2027)_\n\n' +
    '3️⃣ *Klaster 3 — Penagihan Pajak*\n' +
    '_(SKP/STP/PBB terbit sebelum 8 Okt 2026 atau STP Bunga Penagihan Ps. 19 / Denda PBB Ps. 11(3))_\n\n' +
    '4️⃣ *Klaster 4 — Basis Data Perpajakan*\n' +
    '_(WP/PKP Baru Terdaftar Sukarela atau SKPKB/SKPKBT Program Pengungkapan Sukarela / PPS)_\n\n' +
    'Ketik *1*, *2*, *3*, atau *4* (atau ketik *batal* untuk keluar dari simulator).'
  );
}

/* =====================================================
   WIZARD 2: STUDI KASUS 2 (CEK KELAYAKAN PSA & POTENSI PENGURANGAN)
===================================================== */

function getWizard2StartText() {
  return (
    '*SIMULATOR STUDI KASUS 2 — CEK KELAYAKAN PSA & POTENSI PENGURANGAN* 🔍\n' +
    '_(Berdasarkan PMK 118/2024 s.t.d.d. PMK 71/2026 & KEP-239/PJ/2026)_\n\n' +
    '*Langkah 1 dari 5:*\n' +
    'Apakah sanksi administratif tersebut *terkait SKP* (Surat Ketetapan Pajak: SKPKB / SKPKBT / SKP PBB, atau STP yang terbit terkait SKP/pemeriksaan/penagihan SKP) atau *tidak terkait SKP* (STP mandiri)?\n\n' +
    '1️⃣ *Ya, terkait SKP*\n' +
    '2️⃣ *Tidak terkait SKP*\n\n' +
    'Ketik *1* (Terkait SKP) atau *2* (Tidak terkait SKP), atau ketik *batal* untuk keluar.'
  );
}

/**
 * Parser Pasal Sanksi Administratif untuk Wizard Studi Kasus 2
 * skpRelation:
 * - 'skp'     : Khusus sanksi yang terkait SKP (SKPKB / SKPKBT / SKP PBB / STP terkait SKP)
 * - 'non_skp' : Khusus sanksi STP mandiri (tidak terkait SKP)
 * - 'both'    : Dapat terkait SKP (misal STP hasil pemeriksaan/penagihan) maupun tidak terkait SKP (STP mandiri)
 */
function parsePasalStudiKasus2(input, terkaitSkp = null) {
  const s = String(input || '')
    .toLowerCase()
    .replace(/[^\w\s()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return null;

  const isPbb = /\bpbb\b/.test(s);
  const m = s.match(/(?:pasal\s*)?(\d+[a-z]?)(?:\s*(?:ayat|\()\s*(\d+[a-z]?)\)?)?/i);

  // Dukungan deteksi jika user mengetik nama jenis sanksi/ketetapan tanpa nomor pasal
  if (!m) {
    if (/faktur\s*pajak/.test(s)) {
      return {
        code: '14_4',
        label: 'Pasal 14 ayat (4) UU KUP',
        desc: 'Sanksi denda STP terkait Faktur Pajak',
        category: 'stp_14_4',
        skpRelation: 'both'
      };
    }
    if (/telat\s*lapor|terlambat\s*lapor|tidak\s*lapor/.test(s)) {
      return {
        code: '7_1',
        label: 'Pasal 7 ayat (1) UU KUP',
        desc: 'Denda administratif keterlambatan penyampaian SPT (status Kurang Bayar)',
        category: 'spt_kepatuhan',
        skpRelation: 'both'
      };
    }
    if (/pembetulan/.test(s)) {
      return {
        code: '8_2',
        label: 'Pasal 8 ayat (2) / (2a) UU KUP',
        desc: 'Sanksi bunga pembetulan SPT dengan kemauan sendiri (status Kurang Bayar)',
        category: 'spt_kepatuhan',
        skpRelation: 'both'
      };
    }
    if (/telat\s*(?:bayar|setor)|terlambat\s*(?:bayar|setor)/.test(s)) {
      return {
        code: '9_2',
        label: 'Pasal 9 ayat (2a) / (2b) UU KUP',
        desc: 'Sanksi bunga keterlambatan pembayaran/penyetoran pajak SPT',
        category: 'spt_kepatuhan',
        skpRelation: 'both'
      };
    }
    if (/\bskpkbt\b/.test(s)) {
      return {
        code: '15_2',
        label: 'Pasal 15 ayat (2) UU KUP',
        desc: 'Sanksi kenaikan 100% dalam SKPKBT',
        category: 'skp_ketetapan',
        skpRelation: 'skp'
      };
    }
    if (/\bskpkb\b/.test(s)) {
      return {
        code: '13_2',
        label: 'Pasal 13 ayat (2) UU KUP',
        desc: 'Sanksi bunga dalam SKPKB',
        category: 'skp_ketetapan',
        skpRelation: 'skp'
      };
    }
    return null;
  }

  const pasal = m[1].toLowerCase();
  const ayat = m[2] ? m[2].toLowerCase() : '';

  // 1. Sanksi yang DIKECUALIKAN / TIDAK DAPAT DIAJUKAN PSA
  if (pasal === '25' && (!ayat || ayat === '9')) {
    return {
      code: '25_9',
      label: 'Pasal 25 ayat (9) UU KUP',
      desc: 'Sanksi denda 30% atas keputusan keberatan yang menolak atau menambah jumlah pajak',
      excluded: true,
      skpRelation: 'skp',
      excludeReason:
        'Berdasarkan *PMK 118 Tahun 2024 s.t.d.d. PMK 71 Tahun 2026*, sanksi administratif *Pasal 25 ayat (9) UU KUP* secara tegas *dikecualikan* dan *tidak dapat* diajukan permohonan pengurangan atau penghapusan sanksi administratif (PSA).'
    };
  }

  if (pasal === '27' && (!ayat || ayat === '5d' || ayat === '5f')) {
    const ayatLabel = ayat || '5d/5f';
    return {
      code: `27_${ayatLabel}`,
      label: `Pasal 27 ayat (${ayatLabel}) UU KUP`,
      desc: 'Sanksi denda 60% atas putusan banding / peninjauan kembali',
      excluded: true,
      skpRelation: 'skp',
      excludeReason:
        `Berdasarkan *PMK 118 Tahun 2024 s.t.d.d. PMK 71 Tahun 2026*, sanksi administratif *Pasal 27 ayat (${ayatLabel}) UU KUP* secara tegas *dikecualikan* dan *tidak dapat* diajukan permohonan pengurangan atau penghapusan sanksi administratif (PSA).`
    };
  }

  if (pasal === '8' && ayat === '3') {
    return {
      code: '8_3',
      label: 'Pasal 8 ayat (3) UU KUP',
      desc: 'Sanksi pengungkapan ketidakbenaran perbuatan dalam pemeriksaan bukti permulaan',
      excluded: true,
      skpRelation: 'non_skp',
      excludeReason:
        'Sanksi administratif *Pasal 8 ayat (3) UU KUP* terkait pengungkapan ketidakbenaran perbuatan pada tahap bukti permulaan tidak dapat diajukan pengurangan/penghapusan sanksi administratif dalam skema KEP-239/PJ/2026.'
    };
  }

  if (pasal === '13a') {
    return {
      code: '13a',
      label: 'Pasal 13A UU KUP',
      desc: 'Sanksi kenaikan karena kealpaan pertama kali',
      excluded: true,
      skpRelation: 'skp',
      excludeReason:
        'Sanksi kenaikan *Pasal 13A UU KUP* tidak termasuk dalam ruang lingkup pengurangan/penghapusan sanksi administratif KEP-239/PJ/2026.'
    };
  }

  // 2. Pasal-pasal UU PBB dalam Lampiran B & C KEP-239/PJ/2026
  if (isPbb && pasal === '10' && (ayat === '3' || ayat === '4' || !ayat)) {
    const ay = ayat || '3/4';
    return {
      code: 'pbb_10',
      label: `Pasal 10 ayat (${ay}) UU PBB`,
      desc: 'Denda administratif SKP PBB',
      category: 'skp_ketetapan',
      isPbb: true,
      skpRelation: 'skp'
    };
  }

  if (isPbb && pasal === '11' && (ayat === '3' || !ayat)) {
    return {
      code: 'pbb_11_3',
      label: 'Pasal 11 ayat (3) UU PBB',
      desc: 'Denda administratif STP PBB atas keterlambatan pembayaran PBB',
      category: 'penagihan_19',
      isPbb: true,
      skpRelation: 'both'
    };
  }

  // 3. Pasal-pasal UU KUP dalam Lampiran A, B, C, D KEP-239/PJ/2026
  if (pasal === '7' && (ayat === '1' || !ayat)) {
    return {
      code: '7_1',
      label: 'Pasal 7 ayat (1) UU KUP',
      desc: 'Denda administratif keterlambatan penyampaian SPT (status Kurang Bayar)',
      category: 'spt_kepatuhan',
      skpRelation: 'both'
    };
  }

  if (pasal === '8' && (ayat === '2' || ayat === '2a' || !ayat)) {
    const ay = ayat || '2 / 2a';
    return {
      code: '8_2',
      label: `Pasal 8 ayat (${ay}) UU KUP`,
      desc: 'Sanksi bunga pembetulan SPT dengan kemauan sendiri (status Kurang Bayar)',
      category: 'spt_kepatuhan',
      skpRelation: 'both'
    };
  }

  if (pasal === '9' && (ayat === '2a' || ayat === '2b' || !ayat)) {
    const ay = ayat || '2a / 2b';
    return {
      code: '9_2',
      label: `Pasal 9 ayat (${ay}) UU KUP`,
      desc: 'Sanksi bunga keterlambatan pembayaran/penyetoran pajak SPT',
      category: 'spt_kepatuhan',
      skpRelation: 'both'
    };
  }

  if (pasal === '13' && (ayat === '2' || ayat === '3' || !ayat)) {
    const ay = ayat || '2';
    return {
      code: `13_${ay}`,
      label: `Pasal 13 ayat (${ay}) UU KUP`,
      desc: ay === '3' ? 'Sanksi kenaikan dalam SKPKB' : 'Sanksi bunga dalam SKPKB',
      category: 'skp_ketetapan',
      skpRelation: 'skp'
    };
  }

  if (pasal === '14' && ayat === '3') {
    return {
      code: '14_3',
      label: 'Pasal 14 ayat (3) UU KUP',
      desc: 'Sanksi bunga STP (kurang bayar angsuran PPh Pasal 25 / salah tulis atau hitung)',
      category: 'stp_14_3',
      skpRelation: 'non_skp'
    };
  }

  if (pasal === '14' && (ayat === '4' || !ayat)) {
    return {
      code: '14_4',
      label: 'Pasal 14 ayat (4) UU KUP',
      desc: 'Sanksi denda STP terkait Faktur Pajak',
      category: 'stp_14_4',
      skpRelation: 'both'
    };
  }

  if (pasal === '15' && (ayat === '2' || !ayat)) {
    return {
      code: '15_2',
      label: 'Pasal 15 ayat (2) UU KUP',
      desc: 'Sanksi kenaikan 100% dalam SKPKBT',
      category: 'skp_ketetapan',
      skpRelation: 'skp'
    };
  }

  if ((pasal === '17c' || pasal === '17d') && (ayat === '5' || !ayat)) {
    return {
      code: `${pasal}_5`,
      label: `Pasal ${pasal.toUpperCase()} ayat (5) UU KUP`,
      desc: 'Sanksi kenaikan 100% dalam SKPKB setelah pengembalian pendahuluan',
      category: 'skp_ketetapan',
      skpRelation: 'skp'
    };
  }

  if (pasal === '19' && (ayat === '1' || ayat === '2' || ayat === '3' || !ayat)) {
    const ay = ayat || (terkaitSkp === false ? '2' : '1');
    const relation = ay === '1' ? 'skp' : ay === '3' ? 'non_skp' : 'both';
    return {
      code: `19_${ay}`,
      label: `Pasal 19 ayat (${ay}) UU KUP`,
      desc:
        ay === '1'
          ? 'Sanksi bunga penagihan atas SKPKB/SKPKBT/SK Pembetulan/Keberatan/Banding'
          : ay === '2'
          ? 'Sanksi bunga angsuran atau penundaan pembayaran pajak'
          : 'Sanksi bunga kekurangan pembayaran karena penundaan penyampaian SPT Tahunan',
      category: 'penagihan_19',
      ayat: ay,
      skpRelation: relation
    };
  }

  // 4. Pasal lain di luar tabel khusus Lampiran A-D KEP-239/PJ/2026
  const labelPasal = ayat
    ? `Pasal ${pasal.toUpperCase()} ayat (${ayat}) ${isPbb ? 'UU PBB' : 'UU KUP'}`
    : `Pasal ${pasal.toUpperCase()} ${isPbb ? 'UU PBB' : 'UU KUP'}`;

  let outsideSkpRelation = 'both';
  if (['13', '15', '17c', '17d', '25', '27'].includes(pasal) || (isPbb && pasal === '10')) {
    outsideSkpRelation = 'skp';
  } else if (['7', '8', '9', '14'].includes(pasal)) {
    outsideSkpRelation = 'non_skp';
  }

  return {
    code: 'outside',
    label: labelPasal,
    desc: 'Sanksi administratif di luar tabel khusus Lampiran A–D KEP-239/PJ/2026',
    category: 'outside_kep239_table',
    skpRelation: outsideSkpRelation
  };
}

/**
 * Filter validasi kesesuaian pilihan Terkait SKP / Tidak Terkait SKP dengan Pasal sanksi
 */
function validatePasalSkpRelation(terkaitSkp, pasalInfo) {
  if (!pasalInfo || pasalInfo.skpRelation === 'both') {
    return { valid: true };
  }

  if (terkaitSkp && pasalInfo.skpRelation === 'non_skp') {
    return {
      valid: false,
      reason:
        `⚠️ *Ketidaksesuaian Kategori Sanksi:*\n` +
        `Pada Langkah 1 Anda memilih *Terkait SKP*, namun *${pasalInfo.label}* (${pasalInfo.desc}) merupakan sanksi pada *STP mandiri (Tidak Terkait SKP)*.\n\n` +
        `Silakan pilih salah satu:\n` +
        `• Ketik ulang *Pasal sanksi yang terkait SKP* _(contoh: Pasal 13 ayat 2, Pasal 13 ayat 3, Pasal 15 ayat 2, atau Pasal 19 ayat 1)_, atau\n` +
        `• Ketik *ubah* jika sanksi Anda memang *Tidak Terkait SKP* dan ingin melanjutkan dengan *${pasalInfo.label}*.`
    };
  }

  if (!terkaitSkp && pasalInfo.skpRelation === 'skp') {
    return {
      valid: false,
      reason:
        `⚠️ *Ketidaksesuaian Kategori Sanksi:*\n` +
        `Pada Langkah 1 Anda memilih *Tidak Terkait SKP*, namun *${pasalInfo.label}* (${pasalInfo.desc}) merupakan sanksi yang *Terkait SKP*.\n\n` +
        `Silakan pilih salah satu:\n` +
        `• Ketik ulang *Pasal sanksi yang tidak terkait SKP* _(contoh: Pasal 7 ayat 1, Pasal 8 ayat 2, Pasal 9 ayat 2a, Pasal 14 ayat 3, atau Pasal 14 ayat 4)_, atau\n` +
        `• Ketik *ubah* jika sanksi Anda memang *Terkait SKP* dan ingin melanjutkan dengan *${pasalInfo.label}*.`
    };
  }

  return { valid: true };
}

/**
 * Membangun Hasil Akhir Studi Kasus 2:
 * Menentukan Klaster, Kelayakan Pengajuan PSA, dan Potensi Pengurangan
 */
function buildStudiKasus2Result(data, helpers) {
  const { formatIndoDate, formatRupiah } = helpers;
  const { terkaitSkp, pasalInfo, tglTerbit, nominalSanksi, pokokStatus } = data;
  const tsTerbit = tglTerbit.getTime();

  const pokokLabelMap = {
    '1': 'Sudah dibayar / lunas sebelum 8 Oktober 2026',
    '2': 'Sudah dibayar / lunas pada 8 Oktober 2026 – 31 Desember 2026',
    '3': 'Sudah dibayar / lunas pada 1 Januari 2027 – 30 Juni 2027',
    '4': 'Belum dibayar / belum lunas'
  };

  const summaryLines = [
    '📋 *HASIL ANALISIS STUDI KASUS 2 (KELAYAKAN PSA & POTENSI PENGURANGAN)*',
    '',
    '*1. Ringkasan Data Kasus:*',
    `• Status Dokumen: *${terkaitSkp ? 'Terkait SKP' : 'Tidak Terkait SKP (STP Mandiri)'}*`,
    `• Dasar Sanksi: *${pasalInfo.label}* _(${pasalInfo.desc})_`,
    `• Tanggal Terbit: *${formatIndoDate(tglTerbit)}*`,
    `• Nominal Sanksi: *${formatRupiah(nominalSanksi)}*`
  ];

  if (terkaitSkp) {
    summaryLines.push(`• Status Pembayaran Pokok Pajak: *${pokokLabelMap[pokokStatus] || '-'}*`);
  }

  // A. Jika Pasal Dikecualikan oleh PMK 118/2024 stdd PMK 71/2026
  if (pasalInfo.excluded) {
    summaryLines.push(
      '',
      '*2. Hasil Analisis Kelayakan & Klaster:*',
      '• Masuk Klaster: *Di Luar Ruang Lingkup KEP-239/PJ/2026*',
      '• Status Pengajuan PSA: ❌ *TIDAK DAPAT DIAJUKAN PSA*',
      '',
      '*3. Potensi Pengurangan:*',
      '• Potensi Pengurangan: *0% (Rp0)*',
      `• Sanksi Tetap Harus Dibayar: *${formatRupiah(nominalSanksi)}*`,
      '',
      '📌 *Penjelasan Ketentuan:*',
      pasalInfo.excludeReason,
      '',
      'Ketik *1* untuk simulasi ulang *studi kasus 2*, ketik *2* untuk simulator *studi kasus 1* per klaster, atau ketik *kep 239* untuk menu utama.'
    );
    return summaryLines.join('\n');
  }

  // B. Jika Pasal di luar tabel khusus Lampiran A-D KEP-239/PJ/2026
  if (pasalInfo.category === 'outside_kep239_table') {
    const belumLunasPokok = terkaitSkp && pokokStatus === '4';
    summaryLines.push(
      '',
      '*2. Hasil Analisis Kelayakan & Klaster:*',
      '• Masuk Klaster: *Di Luar Tabel Khusus KEP-239/PJ/2026*',
      belumLunasPokok
        ? '• Status Pengajuan PSA: ⚠️ *BELUM DAPAT DIAJUKAN PSA* _(Wajib melunasi pokok pajak terlebih dahulu sesuai Pasal 23 ayat (5) huruf a PMK 118/2024 s.t.d.d. PMK 71/2026)_'
        : '• Status Pengajuan PSA: ⚠️ *TIDAK MASUK KEP-239/PJ/2026* _(Dapat diajukan melalui mekanisme PSA Reguler Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026 apabila memenuhi syarat formal)_',
      '',
      '*3. Potensi Pengurangan:*',
      '• Potensi Pengurangan KEP-239/PJ/2026: *0% (Rp0)* — Besaran pada PSA reguler ditentukan berdasarkan hasil penelitian DJP.',
      '',
      'Ketik *1* untuk simulasi ulang *studi kasus 2*, ketik *2* untuk simulator *studi kasus 1* per klaster, atau ketik *kep 239* untuk menu utama.'
    );
    return summaryLines.join('\n');
  }

  let klasterName = '';
  let statusPsa = '';
  let penguranganHeadline = '';
  const detailCatatan = [];

  // C. Evaluasi Berdasarkan Tanggal Terbit, Terkait SKP/Tidak, Pasal, & Status Pokok
  if (tsTerbit < BATAS_8_OKT_2026) {
    // =========================================================================
    // TERBIT SEBELUM 8 OKTOBER 2026 -> KLASTER 3 (PENAGIHAN PAJAK - Lampiran C)
    // =========================================================================
    klasterName = 'Klaster 3 — Penagihan Pajak (Diktum KESATU huruf e / Lampiran C KEP-239/PJ/2026)';

    if (pasalInfo.category === 'stp_14_3') {
      klasterName = 'Di Luar Tabel Khusus Lampiran C KEP-239/PJ/2026 (STP Ps. 14(3) Terbit Sebelum 8 Okt 2026)';
      statusPsa =
        '⚠️ *TIDAK MASUK KEP-239/PJ/2026* _(Dapat diajukan melalui PSA Reguler Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026 setelah pokok dilunasi)_';
      penguranganHeadline =
        '• Potensi Pengurangan KEP-239/PJ/2026: *0% (Rp0)* — Besaran pada PSA reguler mengikuti hasil penelitian DJP.';
    } else if (pasalInfo.category === 'spt_kepatuhan' || pasalInfo.category === 'stp_14_4') {
      // STP Ps. 7(1), 8(2)/(2a), 9(2a)/(2b), 14(4) terbit sebelum 8 Okt 2026 -> 90% atau 75%
      statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
      penguranganHeadline =
        `• Bayar *10%* sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) pada *8 Okt – 31 Des 2026* → Potensi Pengurangan *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
        `• Bayar *25%* sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) pada *1 Jan – 30 Jun 2027* → Potensi Pengurangan *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
      detailCatatan.push(
        'Syarat khusus Lampiran C: SKP/STP terkait tidak diajukan keberatan (atau telah dicabut & disetujui DJP).'
      );
    } else {
      // SKPKB/SKPKBT/SKP PBB atau STP Ps. 19(1)/(2)/(3) / Ps. 11(3) PBB terbit sebelum 8 Okt 2026
      if (terkaitSkp && pokokStatus === '4') {
        statusPsa =
          '⚠️ *BELUM DAPAT DIAJUKAN PSA (Wajib Melunasi Pokok/Utang Pajak Terlebih Dahulu s.d. 30 Juni 2027)*';
        penguranganHeadline =
          `• Jika pokok/utang pajak dilunasi pada *8 Okt – 31 Des 2026* → Potensi Pengurangan *100%* (*${formatRupiah(nominalSanksi)}* | Sisa Sanksi: *Rp0*)\n` +
          `• Jika pokok/utang pajak dilunasi pada *1 Jan – 31 Mar 2027* → Potensi Pengurangan *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Jika pokok/utang pajak dilunasi pada *1 Apr – 30 Jun 2027* → Potensi Pengurangan *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else if (terkaitSkp && pokokStatus === '1') {
        // Pokok sudah dilunasi SEBELUM 8 Oktober 2026 -> 90% atau 75%
        statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
        penguranganHeadline =
          `• Bayar *10%* sisa sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) pada *8 Okt – 31 Des 2026* → Potensi Pengurangan *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
          `• Bayar *25%* sisa sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) pada *1 Jan – 30 Jun 2027* → Potensi Pengurangan *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else if (terkaitSkp && pokokStatus === '2') {
        // Pokok dilunasi 8 Okt – 31 Des 2026 -> 100%
        statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
        penguranganHeadline =
          `• Potensi Pengurangan: *100%* (*${formatRupiah(nominalSanksi)}* | Sisa Sanksi Dibayar: *Rp0*)`;
      } else if (terkaitSkp && pokokStatus === '3') {
        // Pokok dilunasi 1 Jan – 30 Jun 2027 -> 50% (Q1) atau 25% (Q2)
        statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
        penguranganHeadline =
          `• Jika pelunasan pokok pada *1 Jan – 31 Mar 2027* → Potensi Pengurangan *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Jika pelunasan pokok pada *1 Apr – 30 Jun 2027* → Potensi Pengurangan *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else {
        // Non-SKP STP Ps. 19 terbit sebelum 8 Okt 2026
        statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026 — Setelah Pokok/Utang Pajak Lunas)*';
        penguranganHeadline =
          `• Jika pokok/utang pajak lunas *8 Okt – 31 Des 2026* → *100%* (*${formatRupiah(nominalSanksi)}*)\n` +
          `• Jika pokok/utang pajak lunas *1 Jan – 31 Mar 2027* → *50%* (*${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Jika pokok/utang pajak lunas *1 Apr – 30 Jun 2027* → *25%* (*${formatRupiah(nominalSanksi * 0.25)}*)\n` +
          `• Jika pokok/utang pajak sudah lunas sebelum 8 Okt 2026 → *90%* (bayar 10% s.d. 31 Des 2026) atau *75%* (bayar 25% pada 1 Jan–30 Jun 2027).`;
      }
      detailCatatan.push(
        'Catatan Keberatan: Untuk SKP yang diajukan keberatan dan telah terbit SK Keberatan, sanksi pada SKP (Ps. 13(2)) tidak dapat diajukan PSA, namun STP Bunga Penagihan Ps. 19 tetap dapat diajukan setelah utang pajak dilunasi.'
      );
    }
  } else if (tsTerbit <= BATAS_30_JUN_2027) {
    // =========================================================================
    // TERBIT 8 OKTOBER 2026 S.D. 30 JUNI 2027
    // =========================================================================
    if (terkaitSkp) {
      // TERKAIT SKP -> KLASTER 2 (PEMERIKSAAN) atau KLASTER 3 (STP PENAGIHAN PS. 19 / PBB 11(3))
      if (pasalInfo.category === 'penagihan_19') {
        klasterName = 'Klaster 3 — Penagihan Pajak (Diktum KESATU huruf f / Lampiran C KEP-239/PJ/2026)';
        if (pokokStatus === '4') {
          statusPsa =
            '⚠️ *BELUM DAPAT DIAJUKAN PSA (Wajib Melunasi Pokok/Utang Pajak Terlebih Dahulu s.d. 30 Juni 2027)*';
          penguranganHeadline =
            `• Pokok/utang pajak lunas *8 Okt – 31 Des 2026* → *100%* (*${formatRupiah(nominalSanksi)}*)\n` +
            `• Pokok/utang pajak lunas *1 Jan – 31 Mar 2027* → *50%* (*${formatRupiah(nominalSanksi * 0.5)}*)\n` +
            `• Pokok/utang pajak lunas *1 Apr – 30 Jun 2027* → *25%* (*${formatRupiah(nominalSanksi * 0.25)}*)`;
        } else if (pokokStatus === '1') {
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
          penguranganHeadline =
            `• Bayar *10%* sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) s.d. *31 Des 2026* (jika STP terbit 8 Okt–31 Des 2026) atau *≤ 1 bulan* sejak STP terbit (maks 30 Jun 2027) → Potensi *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
            `• Bayar *25%* sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) *> 1 bulan* sejak STP terbit s.d. *30 Jun 2027* → Potensi *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
        } else if (pokokStatus === '2') {
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
          penguranganHeadline =
            `• Potensi Pengurangan: *100%* (*${formatRupiah(nominalSanksi)}* | Sisa Sanksi Dibayar: *Rp0*)`;
        } else {
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
          penguranganHeadline =
            `• Jika pokok/utang pajak lunas *1 Jan – 31 Mar 2027* → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
            `• Jika pokok/utang pajak lunas *1 Apr – 30 Jun 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
        }
      } else if (pasalInfo.category === 'spt_kepatuhan' || pasalInfo.category === 'stp_14_4') {
        // STP Hasil Pemeriksaan (Ps. 7(1), 8(2)/(2a), 9(2a)/(2b), 14(4)) -> Klaster 2 Pemeriksaan
        klasterName = 'Klaster 2 — Pemeriksaan Pajak (Diktum KESATU huruf d / Lampiran B KEP-239/PJ/2026)';
        if (pokokStatus === '4') {
          statusPsa =
            '⚠️ *BELUM DAPAT DIAJUKAN PSA (Wajib Melunasi Pokok Pajak Terkait Terlebih Dahulu s.d. 30 Juni 2027)*';
        } else {
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
        }
        penguranganHeadline =
          `• Bayar *10%* sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) s.d. *31 Des 2026* (jika terbit 8 Okt–31 Des 2026) atau *≤ 1 bulan* sejak STP terbit (maks 30 Jun 2027) → Potensi *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
          `• Bayar *25%* sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) *> 1 bulan* sejak STP terbit s.d. *30 Jun 2027* → Potensi *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else {
        // SKPKB / SKPKBT / SKP PBB Hasil Pemeriksaan (Klaster 2)
        klasterName = 'Klaster 2 — Pemeriksaan Pajak (Diktum KESATU huruf d / Lampiran B KEP-239/PJ/2026)';
        if (pokokStatus === '4') {
          statusPsa =
            '⚠️ *BELUM DAPAT DIAJUKAN PSA (Wajib Melunasi Pokok Pajak SKP Terlebih Dahulu s.d. 30 Juni 2027)*';
          penguranganHeadline =
            `• Pokok lunas s.d. *31 Des 2026* (SKP terbit 8 Okt–31 Des 2026) atau *≤ 1 bulan* sejak SKP terbit (maks 30 Jun 2027) → Potensi *100%* (*${formatRupiah(nominalSanksi)}*)\n` +
            `• Pokok lunas *> 1 s.d. 2 bulan* sejak SKP terbit (maks 30 Jun 2027) → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}*)\n` +
            `• Pokok lunas *> 2 bulan* sejak SKP terbit s.d. *30 Jun 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}*)`;
        } else if (pokokStatus === '1') {
          statusPsa =
            '⚠️ *TIDAK MASUK TARIF KHUSUS KLASTER 2 KEP-239/PJ/2026* _(Pokok dilunasi sebelum 8 Okt 2026, sedangkan SKP terbit ≥ 8 Okt 2026; dapat diajukan melalui PSA Reguler Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026)_';
          penguranganHeadline =
            '• Mengikuti hasil penelitian kewenangan umum Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026.';
        } else if (pokokStatus === '2') {
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
          penguranganHeadline =
            `• Potensi Pengurangan: *100%* (*${formatRupiah(nominalSanksi)}* | Sisa Sanksi Dibayar: *Rp0*)`;
          detailCatatan.push(
            'Pelunasan pokok pajak pada periode 8 Oktober – 31 Desember 2026 atas SKP yang terbit dalam periode tersebut memperoleh penghapusan sanksi 100%.'
          );
        } else {
          // pokokStatus === '3' (1 Jan – 30 Jun 2027)
          statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';
          penguranganHeadline =
            `• Jika pelunasan pokok *≤ 1 bulan* setelah tanggal SKP terbit (s.d. 30 Jun 2027) → Potensi *100%* (*${formatRupiah(nominalSanksi)}* | Sisa: *Rp0*)\n` +
            `• Jika pelunasan pokok *> 1 s.d. 2 bulan* setelah tanggal SKP terbit (s.d. 30 Jun 2027) → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
            `• Jika pelunasan pokok *> 2 bulan* setelah tanggal SKP terbit s.d. *30 Jun 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
          detailCatatan.push(
            'Catatan PPS: Jika SKPKB/SKPKBT diterbitkan terkait Program Pengungkapan Sukarela (PPS), juga masuk Klaster 4 (Basis Data Perpajakan) dengan batas pelunasan pokok s.d. 31 Desember 2027.'
          );
        }
      }
    } else {
      // TIDAK TERKAIT SKP, TERBIT 8 OKT 2026 S.D. 30 JUN 2027 -> KLASTER 1 (PENGAWASAN KEPATUHAN - Lampiran A)
      klasterName = 'Klaster 1 — Pengawasan Kepatuhan Wajib Pajak (Diktum KESATU huruf a, b, c, f / Lampiran A KEP-239/PJ/2026)';
      statusPsa = '✅ *MASUK / DAPAT DIAJUKAN PSA (KEP-239/PJ/2026)*';

      if (pasalInfo.category === 'spt_kepatuhan') {
        penguranganHeadline =
          `*Opsi A — Jika SPT / Pembetulan & Setor Pokok Dilakukan pada 8 Okt 2026 – 30 Jun 2027:*\n` +
          `• Periode *8 Okt – 31 Des 2026* → Potensi *100%* (*${formatRupiah(nominalSanksi)}* | Sisa: *Rp0*)\n` +
          `• Periode *1 Jan – 31 Mar 2027* → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Periode *1 Apr – 30 Jun 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)\n\n` +
          `*Opsi B — Jika SPT / Pembetulan Sudah Disampaikan SEBELUM 8 Okt 2026:*\n` +
          `• Bayar *10%* sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) s.d. *31 Des 2026* atau *≤ 1 bulan* sejak STP terbit → Potensi *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
          `• Bayar *25%* sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) *> 1 bulan* sejak STP terbit s.d. *30 Jun 2027* → Potensi *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
        detailCatatan.push(
          'Berlaku untuk SPT Tahunan PPh s.d. Tahun Pajak 2025 dan/atau SPT Masa s.d. Masa Pajak September 2026 berstatus Kurang Bayar (termasuk Klaster 4 Basis Data jika WP/PKP baru terdaftar/dikukuhkan sukarela).'
        );
      } else if (pasalInfo.category === 'stp_14_3') {
        penguranganHeadline =
          `• Pokok pajak lunas *≤ 1 bulan* setelah tanggal STP terbit (maks 30 Jun 2027) → Potensi *100%* (*${formatRupiah(nominalSanksi)}* | Sisa: *Rp0*)\n` +
          `• Pokok pajak lunas *> 1 s.d. 2 bulan* setelah tanggal STP terbit (maks 30 Jun 2027) → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Pokok pajak lunas *> 2 bulan* setelah tanggal STP terbit s.d. *30 Jun 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else if (pasalInfo.category === 'stp_14_4') {
        penguranganHeadline =
          `• Bayar *10%* sanksi (*${formatRupiah(nominalSanksi * 0.1)}*) s.d. *31 Des 2026* (jika dibayar 8 Okt–31 Des 2026) atau *≤ 1 bulan* sejak STP terbit (maks 30 Jun 2027) → Potensi *90%* (*${formatRupiah(nominalSanksi * 0.9)}*)\n` +
          `• Bayar *25%* sanksi (*${formatRupiah(nominalSanksi * 0.25)}*) *> 1 bulan* sejak STP terbit s.d. *30 Jun 2027* → Potensi *75%* (*${formatRupiah(nominalSanksi * 0.75)}*)`;
      } else {
        // STP Pasal 19(2) & (3)
        penguranganHeadline =
          `• Jika pokok pajak PPh terutang dilunasi pada *8 Okt – 31 Des 2026* (Lampiran A) → Potensi *100%* (*${formatRupiah(nominalSanksi)}* | Sisa: *Rp0*)\n` +
          `• Jika pelunasan pokok/utang pajak pada *1 Jan – 31 Mar 2027* (Lampiran C) → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}*)\n` +
          `• Jika pelunasan pokok/utang pajak pada *1 Apr – 30 Jun 2027* (Lampiran C) → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}*)`;
      }
    }
  } else if (tsTerbit <= BATAS_31_DES_2027) {
    // =========================================================================
    // TERBIT 1 JULI 2027 S.D. 31 DESEMBER 2027 -> KHUSUS PPS (KLASTER 4 HURUF g)
    // =========================================================================
    if (terkaitSkp && (pasalInfo.code === '13_2' || pasalInfo.code === '15_2')) {
      klasterName = 'Klaster 4 — Basis Data Perpajakan (Khusus SKPKB/SKPKBT PPS — Diktum KESATU huruf g / Lampiran D)';
      if (pokokStatus === '4') {
        statusPsa =
          '⚠️ *BELUM DAPAT DIAJUKAN PSA (Wajib Melunasi Pokok Pajak PPS s.d. 31 Desember 2027)*';
      } else {
        statusPsa =
          '✅ *MASUK / DAPAT DIAJUKAN PSA KEP-239/PJ/2026 (Khusus SKPKB/SKPKBT PPS PMK 196/2021)*';
      }
      penguranganHeadline =
        `• Pelunasan pokok *≤ 1 bulan* sejak tanggal SKPKB/SKPKBT terbit (maks 31 Des 2027) → Potensi *100%* (*${formatRupiah(nominalSanksi)}* | Sisa: *Rp0*)\n` +
        `• Pelunasan pokok *> 1 s.d. 2 bulan* sejak tanggal SKPKB/SKPKBT terbit (maks 31 Des 2027) → Potensi *50%* (*${formatRupiah(nominalSanksi * 0.5)}* | Sisa: *${formatRupiah(nominalSanksi * 0.5)}*)\n` +
        `• Pelunasan pokok *> 2 bulan* sejak tanggal SKPKB/SKPKBT terbit s.d. *31 Des 2027* → Potensi *25%* (*${formatRupiah(nominalSanksi * 0.25)}* | Sisa: *${formatRupiah(nominalSanksi * 0.75)}*)`;
      detailCatatan.push(
        'Periode penerbitan 1 Juli – 31 Desember 2027 pada KEP-239/PJ/2026 khusus berlaku untuk SKPKB/SKPKBT Program Pengungkapan Sukarela (PPS). Jika non-PPS, permohonan diproses melalui PSA reguler PMK 118/2024 s.t.d.d. PMK 71/2026.'
      );
    } else {
      klasterName = 'Di Luar Periode Kebijakan Khusus KEP-239/PJ/2026 (Berakhir 30 Juni 2027 untuk Non-PPS)';
      statusPsa =
        'ℹ️ *TIDAK MASUK KEP-239/PJ/2026* _(Dapat diajukan melalui PSA Reguler Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026 setelah pokok dilunasi)_';
      penguranganHeadline =
        '• Mengikuti hasil penelitian permohonan PSA reguler berdasarkan Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026.';
    }
  } else {
    // =========================================================================
    // TERBIT SETELAH 31 DESEMBER 2027
    // =========================================================================
    klasterName = 'Di Luar Periode Kebijakan Khusus KEP-239/PJ/2026';
    statusPsa =
      'ℹ️ *TIDAK MASUK KEP-239/PJ/2026* _(Dapat diajukan melalui PSA Reguler Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026 setelah pokok dilunasi)_';
    penguranganHeadline =
      '• Mengikuti hasil penelitian permohonan PSA reguler berdasarkan Pasal 23 & 24 PMK 118/2024 s.t.d.d. PMK 71/2026.';
  }

  summaryLines.push(
    '',
    '*2. Hasil Analisis Kelayakan & Klaster:*',
    `• Masuk Klaster: *${klasterName}*`,
    `• Status Pengajuan PSA: ${statusPsa}`,
    '',
    '*3. Potensi Besaran Pengurangan:*',
    penguranganHeadline,
    '',
    '📌 *Syarat & Catatan Penting:*',
    '• Batas waktu penyampaian permohonan PSA KEP-239/PJ/2026 paling lambat *1 Oktober 2028* melalui Portal Wajib Pajak (Coretax) atau KPP terdaftar.',
    '• Pengurangan hanya diberikan atas sanksi administratif yang *belum dibayar/dilunasi*.',
    '• Tidak sedang diajukan upaya hukum (keberatan/gugatan/pembatalan) atau telah dicabut, serta melampirkan 2 surat pernyataan bermeterai (Diktum KEEMPAT).'
  );

  for (const note of detailCatatan) {
    summaryLines.push(`• ${note}`);
  }

  summaryLines.push(
    '',
    'Ketik *1* untuk simulasi ulang *studi kasus 2*, ketik *2* untuk simulator *studi kasus 1* per klaster, atau ketik *kep 239* untuk menu utama.'
  );

  return summaryLines.join('\n');
}

function parseIndoDateLocal(input) {
  const text = String(input || '').trim();
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    const date = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
    return date.getUTCFullYear() === Number(iso[1]) &&
      date.getUTCMonth() === Number(iso[2]) - 1 &&
      date.getUTCDate() === Number(iso[3]) ? date : null;
  }
  const indo = text.match(/^(\d{1,2})(?:[-/\s]+)([A-Za-z]+|\d{1,2})(?:[-/\s]+)(\d{4})$/);
  if (!indo) {
    const numeric = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!numeric) return null;
    const date = new Date(Date.UTC(Number(numeric[3]), Number(numeric[2]) - 1, Number(numeric[1])));
    return date.getUTCFullYear() === Number(numeric[3]) &&
      date.getUTCMonth() === Number(numeric[2]) - 1 &&
      date.getUTCDate() === Number(numeric[1]) ? date : null;
  }
  const months = {
    januari: 0, feb: 1, februari: 1, mar: 2, maret: 2, apr: 3, april: 3,
    mei: 4, jun: 5, juni: 5, jul: 6, juli: 6, agu: 7, agustus: 7,
    sep: 8, sept: 8, september: 8, okt: 9, oktober: 9, nov: 10, november: 10,
    des: 11, desember: 11
  };
  const month = /^\d+$/.test(indo[2]) ? Number(indo[2]) - 1 : months[indo[2].toLowerCase()];
  if (month == null) return null;
  const date = new Date(Date.UTC(Number(indo[3]), month, Number(indo[1])));
  return date.getUTCFullYear() === Number(indo[3]) &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === Number(indo[1]) ? date : null;
}

function formatIndoDateLocal(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Ags', 'Sep', 'Okt', 'Nov', 'Des'];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function parseAmountLocal(input) {
  let text = String(input || '').toLowerCase().trim();
  if (!text) return 0;
  text = text.replace(/rp\.?/g, '').replace(/id?r\s*/g, '').replace(/[.,\s]/g, '');
  if (/(juta|miliar|milyar|ribu)/i.test(text)) {
    const match = text.match(/^(\d+(?:[,.]\d+)?)\s*(juta|miliar|milyar|ribu)/i);
    if (!match) return 0;
    const base = Number(match[1].replace(',', '.'));
    const multiplier = /juta/i.test(match[2]) ? 1000000 : /ribu/i.test(match[2]) ? 1000 : 1000000000;
    return Number.isFinite(base) ? Math.round(base * multiplier) : 0;
  }
  const number = Number(text);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function formatRupiahLocal(amount) {
  const number = Number(amount || 0);
  if (!Number.isFinite(number)) return 'Rp0';
  return `Rp${Math.round(number).toLocaleString('id-ID')}`;
}

function handleKep239AndWizard(session, rawText, helpers) {
  const defaultHelpers = {
    parseIndoDate: parseIndoDateLocal,
    formatIndoDate: formatIndoDateLocal,
    parseAmount: parseAmountLocal,
    formatRupiah: formatRupiahLocal
  };
  const safeHelpers = Object.assign({}, defaultHelpers, helpers || {});
  const { parseIndoDate, formatIndoDate, parseAmount, formatRupiah } = safeHelpers;
  const input = String(rawText || '').trim();
  const lower = input.toLowerCase();
  const cleanTrigger = lower.replace(/[?!.,]+$/g, '').replace(/\s+/g, ' ').trim();

  // 1. Perintah keluar dari menu/wizard aktif kapan saja
  if (['0', 'batal', 'keluar', 'menu', 'selesai', 'stop'].includes(cleanTrigger)) {
    if (session.stepKey) {
      session.stepKey = null;
      session.wizardData = {};
      return (
        'Baik Kak, sesi menu/simulator telah ditutup ✅\n\n' +
        'Silakan ketik pertanyaan Anda langsung, atau pilih menu pintas:\n' +
        '• Ketik *kep 239* untuk panduan kebijakan per klaster\n' +
        '• Ketik *studi kasus* untuk simulasi perhitungan per klaster\n' +
        '• Ketik *studi kasus 2* untuk cek kelayakan PSA (terkait SKP / non-SKP) & potensi pengurangannya'
      );
    }
    return null;
  }

  // 2. Trigger langsung ke Menu Utama KEP-239
  if (
    cleanTrigger === 'kep 239' ||
    cleanTrigger === 'kep-239' ||
    cleanTrigger === 'kep239' ||
    cleanTrigger === 'menu kep 239' ||
    cleanTrigger === 'menu utama' ||
    cleanTrigger === 'klaster kep 239'
  ) {
    session.stepKey = 'KEP239_MENU';
    session.wizardData = {};
    return getKep239MainMenuText();
  }

  // 3. Trigger langsung ke "studi kasus 2" (bisa diakses dari mana saja)
  if (
    cleanTrigger === 'studi kasus 2' ||
    cleanTrigger === 'studikasus 2' ||
    cleanTrigger === 'studi kasus dua' ||
    cleanTrigger === 'simulasi 2' ||
    cleanTrigger === 'simulasi psa' ||
    cleanTrigger === 'cek psa'
  ) {
    session.stepKey = 'WIZARD2_IS_SKP';
    session.wizardData = {};
    return getWizard2StartText();
  }

  // 4. Trigger langsung ke "studi kasus" / "studi kasus 1" (bisa diakses dari mana saja)
  if (
    cleanTrigger === 'studi kasus' ||
    cleanTrigger === 'studi kasus 1' ||
    cleanTrigger === 'studikasus' ||
    cleanTrigger === 'studikasus 1' ||
    cleanTrigger === 'simulasi' ||
    cleanTrigger === 'simulasi sanksi' ||
    cleanTrigger === 'hitung sanksi' ||
    cleanTrigger === 'kalkulator sanksi'
  ) {
    session.stepKey = 'WIZARD_CLUSTER';
    session.wizardData = {};
    return getWizardMenuText();
  }

  // 5. Penanganan Sub-Menu saat user berada di dalam KEP239_MENU
  if (session.stepKey === 'KEP239_MENU') {
    if (cleanTrigger === '1' || cleanTrigger === 'satu' || cleanTrigger === 'klaster 1' || cleanTrigger === 'klaster pengawasan') {
      return getKep239SubMenuContent('1');
    }
    if (cleanTrigger === '2' || cleanTrigger === 'dua' || cleanTrigger === 'klaster 2' || cleanTrigger === 'klaster pemeriksaan') {
      return getKep239SubMenuContent('2');
    }
    if (cleanTrigger === '3' || cleanTrigger === 'tiga' || cleanTrigger === 'klaster 3' || cleanTrigger === 'klaster penagihan') {
      return getKep239SubMenuContent('3');
    }
    if (cleanTrigger === '4' || cleanTrigger === 'empat' || cleanTrigger === 'klaster 4' || cleanTrigger === 'klaster basis data') {
      return getKep239SubMenuContent('4');
    }
    if (cleanTrigger === '5' || cleanTrigger === 'lima') {
      session.stepKey = 'WIZARD_CLUSTER';
      session.wizardData = {};
      return getWizardMenuText();
    }
    if (cleanTrigger === '6' || cleanTrigger === 'enam') {
      session.stepKey = 'WIZARD2_IS_SKP';
      session.wizardData = {};
      return getWizard2StartText();
    }
    if (
      cleanTrigger === '7' ||
      cleanTrigger === 'tujuh' ||
      cleanTrigger === 'syarat formal' ||
      cleanTrigger === 'batas waktu' ||
      cleanTrigger === 'surat pernyataan'
    ) {
      return getKep239SubMenuContent('7');
    }

    // Jika user mengetik pertanyaan bebas saat berada di KEP239_MENU,
    // keluar dari menu agar langsung dijawab oleh KB / Multi-AI RAG tanpa eror!
    session.stepKey = null;
    session.wizardData = {};
    return null;
  }

  // Kompatibilitas jika DB masih menyimpan step_key lama 'STUDI_KASUS_INPUT' atau 'WIZARD_STEP_1'
  if (session.stepKey === 'STUDI_KASUS_INPUT' || session.stepKey === 'WIZARD_STEP_1') {
    session.stepKey = 'WIZARD_CLUSTER';
    session.wizardData = {};
  }

  if (!session.stepKey || !session.stepKey.startsWith('WIZARD')) {
    return null;
  }

  const data = session.wizardData || (session.wizardData = {});

  /* =====================================================
     FLOW WIZARD 2: STUDI KASUS 2 (SKP / NON-SKP -> PSA)
  ===================================================== */
  if (session.stepKey === 'WIZARD2_DONE') {
    if (cleanTrigger === '1') {
      session.stepKey = 'WIZARD2_IS_SKP';
      session.wizardData = {};
      return getWizard2StartText();
    }
    if (cleanTrigger === '2') {
      session.stepKey = 'WIZARD_CLUSTER';
      session.wizardData = {};
      return getWizardMenuText();
    }
    session.stepKey = null;
    session.wizardData = {};
    return null;
  }

  if (session.stepKey === 'WIZARD2_IS_SKP') {
    const isYes =
      cleanTrigger === '1' ||
      /^(?:ya|iya|terkait\s+skp|skp|skpkb|skpkbt|skp\s+pbb)$/.test(cleanTrigger);
    const isNo =
      cleanTrigger === '2' ||
      /^(?:tidak|bukan|non\s*skp|tidak\s+terkait|tidak\s+terkait\s+skp|stp|stp\s+mandiri)$/.test(cleanTrigger);

    if (!isYes && !isNo) {
      return 'Pilihan belum terbaca. Mohon ketik *1* (Ya, terkait SKP) atau *2* (Tidak terkait SKP), atau ketik *batal* untuk keluar.';
    }

    data.terkaitSkp = isYes;
    session.stepKey = 'WIZARD2_PASAL';
    return (
      `Tercatat: *${isYes ? 'Terkait SKP' : 'Tidak Terkait SKP'}* ✅\n\n` +
      '*Langkah 2 dari 5:*\n' +
      'Sanksi administratif tersebut dikenakan berdasarkan *Pasal berapa*?\n' +
      (isYes
        ? '_(Contoh: Pasal 13 ayat 2, Pasal 13 ayat 3, Pasal 15 ayat 2, Pasal 19 ayat 1, Pasal 10 ayat 3 PBB, atau Pasal 25 ayat 9)_'
        : '_(Contoh: Pasal 7 ayat 1, Pasal 8 ayat 2, Pasal 9 ayat 2a, Pasal 14 ayat 3, atau Pasal 14 ayat 4)_')
    );
  }

  if (session.stepKey === 'WIZARD2_PASAL') {
    // Jika user memilih "ubah" setelah mendapat peringatan ketidaksesuaian SKP vs Non-SKP
    if (
      data.pendingPasalInfo &&
      ['ubah', 'ganti', 'lanjut', 'ya ubah'].includes(cleanTrigger)
    ) {
      data.terkaitSkp = !data.terkaitSkp;
      data.pasalInfo = data.pendingPasalInfo;
      delete data.pendingPasalInfo;
      session.stepKey = 'WIZARD2_ISSUE_DATE';
      return (
        `Kategori diubah menjadi *${data.terkaitSkp ? 'Terkait SKP' : 'Tidak Terkait SKP'}* & dasar sanksi tercatat: *${data.pasalInfo.label}* ✅\n\n` +
        '*Langkah 3 dari 5:*\n' +
        'Kapan *tanggal terbit* SKP atau STP tersebut?\n' +
        '_(Contoh: 15 November 2026 atau 15-11-2026)_'
      );
    }

    delete data.pendingPasalInfo;

    const pasalInfo = parsePasalStudiKasus2(input, data.terkaitSkp);
    if (!pasalInfo) {
      return (
        'Nomor pasal belum terbaca. Mohon masukkan nomor pasal sanksi administratif, contoh:\n' +
        (data.terkaitSkp
          ? '• *Pasal 13 ayat 2* atau *Pasal 15 ayat 2*\n• *Pasal 19 ayat 1* atau *Pasal 25 ayat 9*'
          : '• *Pasal 7 ayat 1* atau *Pasal 8 ayat 2*\n• *Pasal 9 ayat 2a*, *Pasal 14 ayat 3*, atau *Pasal 14 ayat 4*')
      );
    }

    // Filter validasi kesesuaian Terkait SKP vs Tidak Terkait SKP
    const skpCheck = validatePasalSkpRelation(data.terkaitSkp, pasalInfo);
    if (!skpCheck.valid) {
      data.pendingPasalInfo = pasalInfo;
      return skpCheck.reason;
    }

    data.pasalInfo = pasalInfo;
    session.stepKey = 'WIZARD2_ISSUE_DATE';
    return (
      `Dasar sanksi tercatat: *${pasalInfo.label}* ✅\n\n` +
      '*Langkah 3 dari 5:*\n' +
      'Kapan *tanggal terbit* SKP atau STP tersebut?\n' +
      '_(Contoh: 15 November 2026 atau 15-11-2026)_'
    );
  }

  if (session.stepKey === 'WIZARD2_ISSUE_DATE') {
    const dt = parseIndoDate(input);
    if (!dt) {
      return 'Format tanggal belum terbaca. Mohon masukkan tanggal terbit dengan format seperti *15 November 2026* atau *15-11-2026*.';
    }

    data.tglTerbit = dt;
    session.stepKey = 'WIZARD2_AMOUNT';
    return (
      `Tanggal terbit tercatat: *${formatIndoDate(dt)}* ✅\n\n` +
      '*Langkah 4 dari 5:*\n' +
      'Berapa *nominal sanksi administratif* yang tercantum (yang belum dibayar)?\n' +
      '_(Contoh: 20.000.000 atau 20 juta)_'
    );
  }

  if (session.stepKey === 'WIZARD2_AMOUNT') {
    const amount = parseAmount(input);
    if (!amount) {
      return 'Nominal sanksi belum terbaca. Mohon masukkan angka nominal sanksi, contoh: *20.000.000* atau *20 juta*.';
    }

    data.nominalSanksi = amount;

    // Apabila terkait SKP -> lanjut tanya apakah pokok sudah dibayar
    if (data.terkaitSkp) {
      session.stepKey = 'WIZARD2_POKOK_PAID';
      return (
        `Nominal sanksi tercatat: *${formatRupiah(amount)}* ✅\n\n` +
        '*Langkah 5 dari 5:*\n' +
        'Karena sanksi ini *terkait SKP*, apakah *pokok pajak* sudah dibayar/dilunasi? Pilih angka *1 - 4*:\n\n' +
        '1️⃣ *Sudah dibayar/lunas sebelum 8 Oktober 2026*\n' +
        '2️⃣ *Sudah dibayar/lunas pada 8 Oktober 2026 – 31 Desember 2026*\n' +
        '3️⃣ *Sudah dibayar/lunas pada 1 Januari 2027 – 30 Juni 2027*\n' +
        '4️⃣ *Belum dibayar / belum lunas*\n\n' +
        'Ketik angka *1*, *2*, *3*, atau *4*.'
      );
    }

    // Jika tidak terkait SKP -> langsung tampilkan hasil akhir
    session.stepKey = 'WIZARD2_DONE';
    return buildStudiKasus2Result(data, helpers);
  }

  if (session.stepKey === 'WIZARD2_POKOK_PAID') {
    let statusCode = null;
    if (cleanTrigger === '1' || cleanTrigger.includes('sebelum 8')) {
      statusCode = '1';
    } else if (cleanTrigger === '2' || cleanTrigger.includes('2026')) {
      statusCode = '2';
    } else if (cleanTrigger === '3' || cleanTrigger.includes('2027')) {
      statusCode = '3';
    } else if (cleanTrigger === '4' || ['tidak', 'belum', 'nggak', 'gak'].includes(cleanTrigger)) {
      statusCode = '4';
    } else if (['ya', 'iya', 'sudah', 'lunas', 'sudah dibayar', 'sudah lunas'].includes(cleanTrigger)) {
      return (
        'Baik, pokok pajak sudah dibayar ✅. Mohon pilih periode tanggal pelunasan pokok pajak tersebut agar persentase pengurangannya akurat:\n\n' +
        '1️⃣ *Sebelum 8 Oktober 2026*\n' +
        '2️⃣ *Pada 8 Oktober 2026 – 31 Desember 2026*\n' +
        '3️⃣ *Pada 1 Januari 2027 – 30 Juni 2027*\n\n' +
        'Ketik angka *1*, *2*, atau *3*.'
      );
    }

    if (!statusCode) {
      return 'Pilihan belum terbaca. Mohon ketik angka *1*, *2*, *3*, atau *4* sesuai status pembayaran pokok pajak SKP.';
    }

    data.pokokStatus = statusCode;
    session.stepKey = 'WIZARD2_DONE';
    return buildStudiKasus2Result(data, helpers);
  }

  /* =====================================================
     FLOW WIZARD 1: STUDI KASUS PER KLASTER (1 - 4)
  ===================================================== */
  if (session.stepKey === 'WIZARD_DONE') {
    if (cleanTrigger === '1') {
      session.stepKey = 'WIZARD_CLUSTER';
      session.wizardData = {};
      return getWizardMenuText();
    }
    if (cleanTrigger === '2') {
      session.stepKey = 'WIZARD2_IS_SKP';
      session.wizardData = {};
      return getWizard2StartText();
    }
    session.stepKey = null;
    session.wizardData = {};
    return null;
  }

  if (session.stepKey === 'WIZARD_CLUSTER') {
    if (cleanTrigger === '1' || lower.includes('pengawasan')) {
      data.klaster = 1;
      session.stepKey = 'WIZARD_K1_DATE';
      return (
        '*[Klaster 1 — Pengawasan Kepatuhan Wajib Pajak]*\n' +
        'Kapan tanggal pelunasan pokok pajak atau penyampaian/pembetulan SPT dilakukan?\n' +
        '_(Contoh: 15 November 2026 atau 15-11-2026)_'
      );
    }
    if (cleanTrigger === '2' || lower.includes('pemeriksaan')) {
      data.klaster = 2;
      session.stepKey = 'WIZARD_K2_PAID';
      return (
        '*[Klaster 2 — Pemeriksaan Pajak]*\n' +
        'Apakah pokok pajak terutang dalam SKPKB/SKPKBT/SKP PBB telah dilunasi paling lambat *30 Juni 2027* (atau pokok terkait STP hasil pemeriksaan sudah lunas)?\n' +
        'Ketik *Ya* atau *Tidak*.'
      );
    }
    if (cleanTrigger === '3' || lower.includes('penagihan')) {
      data.klaster = 3;
      session.stepKey = 'WIZARD_K3_ISSUE_DATE';
      return (
        '*[Klaster 3 — Penagihan Pajak]*\n' +
        'Kapan tanggal terbit surat ketetapan pajak/STP tersebut?\n' +
        '_(Contoh: 15 September 2026 atau 15-09-2026)_'
      );
    }
    if (cleanTrigger === '4' || lower.includes('basis data') || lower.includes('pps') || lower.includes('baru')) {
      data.klaster = 4;
      session.stepKey = 'WIZARD_K4_SUBTYPE';
      return (
        '*[Klaster 4 — Basis Data Perpajakan]*\n' +
        'Pilih jenis kasus Klaster 4 Anda:\n\n' +
        '1️⃣ *WP Baru Terdaftar / PKP Baru Dikukuhkan secara sukarela* (SPT s.d. Th 2025 / Masa Sept 2026 Kurang Bayar)\n' +
        '2️⃣ *SKPKB / SKPKBT Program Pengungkapan Sukarela (PPS — PMK 196/2021)*\n\n' +
        'Ketik *1* atau *2*.'
      );
    }
    return 'Pilihan tidak dikenali. Silakan ketik angka *1*, *2*, *3*, atau *4* (atau ketik *batal*).';
  }

  /* ================= KLASTER 1 ================= */
  if (session.stepKey === 'WIZARD_K1_DATE') {
    const dt = parseIndoDate(input);
    if (!dt) {
      return 'Format tanggal belum terbaca. Mohon masukkan tanggal dengan format seperti *15 November 2026* atau *15-11-2026*.';
    }
    data.tglPelunasan = dt;
    if (dt.getTime() > BATAS_30_JUN_2027) {
      session.stepKey = 'WIZARD_DONE';
      return (
        '⚠️ *Hasil Analisis Klaster 1 (Pengawasan):*\n' +
        `Tanggal pelunasan/penyampaian SPT Anda (*${formatIndoDate(dt)}*) melewati batas waktu kebijakan khusus KEP-239/PJ/2026 (*30 Juni 2027*).\n\n` +
        'Permohonan pengurangan sanksi untuk transaksi tersebut *tidak memenuhi kriteria* tarif khusus KEP-239/PJ/2026 dan diproses sesuai ketentuan umum PMK 118/2024 s.t.d.d. PMK 71/2026.\n\n' +
        'Ketik *1* untuk simulasi ulang, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
      );
    }

    session.stepKey = 'WIZARD_K1_TYPE';
    return (
      `Tanggal tercatat: *${formatIndoDate(dt)}* (Memenuhi periode 8 Okt 2026 – 30 Jun 2027 ✅).\n\n` +
      'Sekarang pilih jenis sanksi pada STP Anda:\n' +
      '1️⃣ Sanksi SPT (Telat Lapor Ps. 7(1), Pembetulan Ps. 8(2)/(2a), atau Telat Bayar Ps. 9(2a)/(2b)) — SPT disampaikan/dibayar pada 8 Okt 2026 – 30 Jun 2027\n' +
      '2️⃣ Sanksi SPT Ps. 7(1) / 8(2)/(2a) / 9(2a)/(2b) — SPT sudah disampaikan *sebelum 8 Okt 2026* (bayar 10% atau 25% sanksi)\n' +
      '3️⃣ Sanksi Bunga STP Pasal 14 ayat (3) UU KUP (Angsuran PPh 25 / salah hitung)\n' +
      '4️⃣ Denda Faktur Pajak Pasal 14 ayat (4) UU KUP\n' +
      '5️⃣ Sanksi Bunga Pasal 19 ayat (2) / (3) UU KUP\n\n' +
      'Ketik angka *1*, *2*, *3*, *4*, atau *5*.'
    );
  }

  if (session.stepKey === 'WIZARD_K1_TYPE') {
    if (!['1', '2', '3', '4', '5'].includes(cleanTrigger)) {
      return 'Mohon ketik angka *1*, *2*, *3*, *4*, atau *5* sesuai jenis sanksi pada STP Anda.';
    }
    data.k1Type = cleanTrigger;
    if (['2', '3', '4'].includes(cleanTrigger)) {
      session.stepKey = 'WIZARD_K1_STP_DATE';
      return (
        'Kapan *tanggal terbit STP* tersebut?\n' +
        '_(Contoh: 12 Oktober 2026 atau 12-10-2026)_'
      );
    }
    session.stepKey = 'WIZARD_K1_AMOUNT';
    return 'Berapa nominal *Sanksi Administratif* yang tertera (belum dibayar) pada STP Anda?\n_(Contoh: 10.000.000 atau 10 juta)_';
  }

  if (session.stepKey === 'WIZARD_K1_STP_DATE') {
    const dtStp = parseIndoDate(input);
    if (!dtStp) {
      return 'Format tanggal belum terbaca. Mohon masukkan tanggal terbit STP, contoh: *12 Oktober 2026* atau *12-10-2026*.';
    }
    data.tglTerbitStp = dtStp;
    session.stepKey = 'WIZARD_K1_AMOUNT';
    return (
      `Tanggal terbit STP tercatat: *${formatIndoDate(dtStp)}* ✅\n\n` +
      'Berapa nominal *Sanksi Administratif* yang tertera (belum dibayar) pada STP Anda?\n' +
      '_(Contoh: 10.000.000 atau 10 juta)_'
    );
  }

  if (session.stepKey === 'WIZARD_K1_AMOUNT') {
    const amount = parseAmount(input);
    if (!amount) {
      return 'Nominal belum terbaca. Masukkan angka nominal sanksi, contoh: *10.000.000* atau *10 juta*.';
    }

    const tsAction = data.tglPelunasan.getTime();
    let rate = 0;
    let desc = '';

    if (data.k1Type === '1') {
      if (tsAction <= BATAS_31_DES_2026) {
        rate = 1.0;
        desc = 'Sanksi SPT (Ps. 7(1)/8(2)/(2a)/9(2a)/(2b)) — Lapor/Setor 8 Okt – 31 Des 2026 (Pengurangan *100%*)';
      } else if (tsAction <= BATAS_31_MAR_2027) {
        rate = 0.5;
        desc = 'Sanksi SPT (Ps. 7(1)/8(2)/(2a)/9(2a)/(2b)) — Lapor/Setor 1 Jan – 31 Mar 2027 (Pengurangan *50%*)';
      } else {
        rate = 0.25;
        desc = 'Sanksi SPT (Ps. 7(1)/8(2)/(2a)/9(2a)/(2b)) — Lapor/Setor 1 Apr – 30 Jun 2027 (Pengurangan *25%*)';
      }
    } else if (data.k1Type === '2' || data.k1Type === '4') {
      const plus1Bulan = addCalendarMonthsUtc(data.tglTerbitStp, 1).getTime();
      const labelPasal = data.k1Type === '4' ? 'Denda Faktur Pajak Pasal 14 ayat (4) UU KUP' : 'Sanksi SPT (SPT Disampaikan Sebelum 8 Okt 2026)';
      if (tsAction <= BATAS_31_DES_2026 || tsAction <= plus1Bulan) {
        rate = 0.9;
        desc = `${labelPasal} — Bayar porsi 10% s.d. 31 Des 2026 / ≤ 1 bulan sejak STP terbit (Pengurangan *90%*)`;
      } else {
        rate = 0.75;
        desc = `${labelPasal} — Bayar porsi 25% > 1 bulan sejak STP terbit s.d. 30 Jun 2027 (Pengurangan *75%*)`;
      }
    } else if (data.k1Type === '3') {
      const plus1Bulan = addCalendarMonthsUtc(data.tglTerbitStp, 1).getTime();
      const plus2Bulan = addCalendarMonthsUtc(data.tglTerbitStp, 2).getTime();
      if (tsAction <= plus1Bulan) {
        rate = 1.0;
        desc = 'STP Bunga Pasal 14 ayat (3) UU KUP — Pelunasan pokok ≤ 1 bulan sejak STP terbit (Pengurangan *100%*)';
      } else if (tsAction <= plus2Bulan) {
        rate = 0.5;
        desc = 'STP Bunga Pasal 14 ayat (3) UU KUP — Pelunasan pokok > 1 s.d. 2 bulan sejak STP terbit (Pengurangan *50%*)';
      } else {
        rate = 0.25;
        desc = 'STP Bunga Pasal 14 ayat (3) UU KUP — Pelunasan pokok > 2 bulan sejak STP terbit s.d. 30 Jun 2027 (Pengurangan *25%*)';
      }
    } else if (data.k1Type === '5') {
      if (tsAction <= BATAS_31_DES_2026) {
        rate = 1.0;
        desc = 'STP Bunga Pasal 19 ayat (2)/(3) UU KUP — Pokok PPh dilunasi 8 Okt – 31 Des 2026 (Pengurangan *100%*)';
      } else if (tsAction <= BATAS_31_MAR_2027) {
        rate = 0.5;
        desc = 'STP Bunga Pasal 19 ayat (2)/(3) UU KUP — Pelunasan pokok 1 Jan – 31 Mar 2027 (Pengurangan *50%*)';
      } else {
        rate = 0.25;
        desc = 'STP Bunga Pasal 19 ayat (2)/(3) UU KUP — Pelunasan pokok 1 Apr – 30 Jun 2027 (Pengurangan *25%*)';
      }
    }

    const potongan = amount * rate;
    const sisaBayar = amount - potongan;
    session.stepKey = 'WIZARD_DONE';

    return (
      '✅ *HASIL SIMULASI KLASTER 1 (PENGAWASAN KEPATUHAN)*\n' +
      `• Kategori: ${desc}\n` +
      `• Tanggal Tindakan / Pelunasan: *${formatIndoDate(data.tglPelunasan)}*\n` +
      `• Sanksi Awal (Belum Dibayar): *${formatRupiah(amount)}*\n` +
      `• Estimasi Pengurangan (${Math.round(rate * 100)}%): *${formatRupiah(potongan)}*\n` +
      `• Estimasi Sanksi yang Wajib Dibayar: *${formatRupiah(sisaBayar)}*\n\n` +
      '📌 *Catatan Penting:*\n' +
      '• Permohonan diajukan paling lambat *1 Oktober 2028* melalui Portal Wajib Pajak (Coretax).\n' +
      '• Tidak sedang diajukan upaya hukum dan melampirkan 2 surat pernyataan bermeterai (Diktum KEEMPAT).\n\n' +
      'Ketik *1* untuk simulasi kasus lain, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
    );
  }

  /* ================= KLASTER 2 ================= */
  if (session.stepKey === 'WIZARD_K2_PAID') {
    if (['ya', 'iya', 'sudah', 'y'].includes(cleanTrigger)) {
      session.stepKey = 'WIZARD_K2_TIMING';
      return (
        'Baik, pokok pajak sudah dilunasi ✅.\n' +
        'Kapan pelunasan pokok pajak dilakukan (atau pilih skema STP Pemeriksaan)?\n\n' +
        '1️⃣ *Lunas s.d. 31 Des 2026* (SKP terbit 8 Okt–31 Des 2026) *ATAU ≤ 1 bulan* setelah SKP terbit (maks 30 Jun 2027) → *100%*\n' +
        '2️⃣ *Lunas > 1 s.d. 2 bulan* setelah tanggal SKP terbit (maks 30 Jun 2027) → *50%*\n' +
        '3️⃣ *Lunas > 2 bulan* setelah tanggal SKP terbit s.d. 30 Jun 2027 → *25%*\n' +
        '4️⃣ *STP Hasil Pemeriksaan* (bayar 10% sanksi s.d. 31 Des 2026 / ≤ 1 bulan = *90%*, atau 25% > 1 bulan = *75%*)\n\n' +
        'Ketik angka *1*, *2*, *3*, atau *4*.'
      );
    }
    if (['tidak', 'belum', 'nggak', 'gak', 'n'].includes(cleanTrigger)) {
      session.stepKey = 'WIZARD_DONE';
      return (
        '⚠️ *Hasil Analisis Klaster 2 (Pemeriksaan):*\n' +
        'Syarat mutlak pengajuan pengurangan sanksi Klaster 2 adalah **pokok pajak terutang wajib dilunasi terlebih dahulu** paling lambat *30 Juni 2027* sebelum permohonan diajukan.\n\n' +
        'Ketik *1* untuk simulasi ulang, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
      );
    }
    return 'Mohon jawab dengan mengetik *Ya* atau *Tidak*.';
  }

  if (session.stepKey === 'WIZARD_K2_TIMING') {
    if (!['1', '2', '3', '4'].includes(cleanTrigger)) {
      return 'Mohon ketik angka *1*, *2*, *3*, atau *4* sesuai waktu pelunasan pokok / jenis STP Pemeriksaan.';
    }
    data.k2Timing = cleanTrigger;
    session.stepKey = 'WIZARD_K2_AMOUNT';
    return 'Berapa nominal *Sanksi Administratif* yang tercantum (belum dibayar) pada SKPKB/SKPKBT/SKP PBB/STP hasil pemeriksaan?\n_(Contoh: 25.000.000 atau 25 juta)_';
  }

  if (session.stepKey === 'WIZARD_K2_AMOUNT') {
    const amount = parseAmount(input);
    if (!amount) {
      return 'Nominal belum terbaca. Masukkan angka nominal sanksi, contoh: *25.000.000* atau *25 juta*.';
    }
    const rateMap = { '1': 1.0, '2': 0.5, '3': 0.25, '4': 0.9 };
    const descMap = {
      '1': 'SKPKB/SKPKBT/SKP PBB Pemeriksaan — Pokok lunas s.d. 31 Des 2026 atau ≤ 1 bulan sejak SKP terbit (*100%*)',
      '2': 'SKPKB/SKPKBT/SKP PBB Pemeriksaan — Pokok lunas > 1 s.d. 2 bulan sejak SKP terbit (*50%*)',
      '3': 'SKPKB/SKPKBT/SKP PBB Pemeriksaan — Pokok lunas > 2 bulan sejak SKP terbit s.d. 30 Jun 2027 (*25%*)',
      '4': 'STP Hasil Pemeriksaan — Estimasi tarif maksimal 90% (bayar 10% s.d. 31 Des 2026 / ≤ 1 bln) atau 75% (bayar 25% > 1 bln)'
    };
    const rate = rateMap[data.k2Timing] || 1.0;
    const potongan = amount * rate;
    const sisaBayar = amount - potongan;
    session.stepKey = 'WIZARD_DONE';

    return (
      '✅ *HASIL SIMULASI KLASTER 2 (PEMERIKSAAN)*\n' +
      `• Kategori: ${descMap[data.k2Timing]}\n` +
      `• Sanksi Awal (Belum Dibayar): *${formatRupiah(amount)}*\n` +
      `• Estimasi Pengurangan (${Math.round(rate * 100)}%): *${formatRupiah(potongan)}*\n` +
      `• Estimasi Sanksi yang Wajib Dibayar: *${formatRupiah(sisaBayar)}*\n\n` +
      '📌 *Catatan Penting:*\n' +
      '• Permohonan diajukan paling lambat *1 Oktober 2028* melalui Portal Wajib Pajak (Coretax).\n' +
      '• Tidak sedang diajukan upaya hukum (keberatan, gugatan, pembatalan ketetapan).\n\n' +
      'Ketik *1* untuk simulasi kasus lain, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
    );
  }

  /* ================= KLASTER 3 ================= */
  if (session.stepKey === 'WIZARD_K3_ISSUE_DATE') {
    const dt = parseIndoDate(input);
    if (!dt) {
      return 'Format tanggal belum terbaca. Masukkan tanggal terbit ketetapan, contoh: *15 September 2026* atau *15-09-2026*.';
    }
    data.issueDate = dt;
    if (dt.getTime() >= BATAS_8_OKT_2026) {
      session.stepKey = 'WIZARD_DONE';
      return (
        'ℹ️ *Hasil Analisis Klaster 3 (Penagihan):*\n' +
        `Tanggal terbit ketetapan Anda (*${formatIndoDate(dt)}*) adalah pada atau setelah *8 Oktober 2026*.\n\n` +
        'Untuk ketetapan yang terbit mulai *8 Oktober 2026 s.d. 30 Juni 2027* (selain STP Bunga Penagihan Pasal 19 / Denda PBB Pasal 11(3)), silakan pilih simulasi *Klaster 1 (Pengawasan)* atau *Klaster 2 (Pemeriksaan)*.\n\n' +
        'Ketik *1* untuk simulasi ulang, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
      );
    }

    session.stepKey = 'WIZARD_K3_PAID_STATUS';
    return (
      `Tanggal terbit ketetapan: *${formatIndoDate(dt)}* (Terbit sebelum 8 Oktober 2026 ✅).\n\n` +
      'Pilih kondisi pelunasan pokok / utang pajak Anda:\n' +
      '1️⃣ *Pokok/utang pajak SUDAH lunas sebelum 8 Okt 2026* (atau STP Ps. 7/8/9/14(4)) — bayar 10% sanksi s.d. 31 Des 2026 (*90%*)\n' +
      '2️⃣ *Pokok/utang pajak SUDAH lunas sebelum 8 Okt 2026* (atau STP Ps. 7/8/9/14(4)) — bayar 25% sanksi 1 Jan – 30 Jun 2027 (*75%*)\n' +
      '3️⃣ *Pokok/utang pajak dilunasi pada 8 Okt – 31 Des 2026* (*100%*)\n' +
      '4️⃣ *Pokok/utang pajak dilunasi pada 1 Jan – 31 Mar 2027* (*50%*)\n' +
      '5️⃣ *Pokok/utang pajak dilunasi pada 1 Apr – 30 Jun 2027* (*25%*)\n\n' +
      'Ketik angka *1*, *2*, *3*, *4*, atau *5*.'
    );
  }

  if (session.stepKey === 'WIZARD_K3_PAID_STATUS') {
    if (!['1', '2', '3', '4', '5'].includes(cleanTrigger)) {
      return 'Mohon ketik angka *1*, *2*, *3*, *4*, atau *5* sesuai kondisi pelunasan pokok/sanksi Anda.';
    }
    data.k3Status = cleanTrigger;
    session.stepKey = 'WIZARD_K3_AMOUNT';
    return 'Berapa nominal *Sanksi Administratif* yang masih terutang (belum dibayar) pada ketetapan tersebut?\n_(Contoh: 12.000.000 atau 12 juta)_';
  }

  if (session.stepKey === 'WIZARD_K3_AMOUNT') {
    const amount = parseAmount(input);
    if (!amount) {
      return 'Nominal belum terbaca. Masukkan angka nominal sanksi, contoh: *12.000.000* atau *12 juta*.';
    }
    const rateMap = { '1': 0.9, '2': 0.75, '3': 1.0, '4': 0.5, '5': 0.25 };
    const labelMap = {
      '1': 'Pokok sudah lunas < 8 Okt 2026 / STP Ps. 7,8,9,14(4) — Bayar 10% sanksi s.d. 31 Des 2026 (*90%*)',
      '2': 'Pokok sudah lunas < 8 Okt 2026 / STP Ps. 7,8,9,14(4) — Bayar 25% sanksi 1 Jan – 30 Jun 2027 (*75%*)',
      '3': 'Pelunasan pokok/utang pajak pada 8 Okt – 31 Des 2026 (*100%*)',
      '4': 'Pelunasan pokok/utang pajak pada 1 Jan – 31 Mar 2027 (*50%*)',
      '5': 'Pelunasan pokok/utang pajak pada 1 Apr – 30 Jun 2027 (*25%*)'
    };
    const rate = rateMap[data.k3Status];
    const potongan = amount * rate;
    const sisaBayar = amount - potongan;
    session.stepKey = 'WIZARD_DONE';

    return (
      '✅ *HASIL SIMULASI KLASTER 3 (PENAGIHAN PAJAK)*\n' +
      `• Tanggal Terbit Ketetapan: *${formatIndoDate(data.issueDate)}* (Sebelum 8 Okt 2026)\n` +
      `• Skema: ${labelMap[data.k3Status]}\n` +
      `• Sanksi Awal (Belum Dibayar): *${formatRupiah(amount)}*\n` +
      `• Estimasi Pengurangan (${Math.round(rate * 100)}%): *${formatRupiah(potongan)}*\n` +
      `• Estimasi Sanksi yang Wajib Dibayar: *${formatRupiah(sisaBayar)}*\n\n` +
      '📌 *Catatan Penting:*\n' +
      '• Permohonan diajukan paling lambat *1 Oktober 2028* melalui Portal Wajib Pajak (Coretax).\n\n' +
      'Ketik *1* untuk simulasi kasus lain, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
    );
  }

  /* ================= KLASTER 4 ================= */
  if (session.stepKey === 'WIZARD_K4_SUBTYPE') {
    if (cleanTrigger === '1') {
      data.k4Subtype = 'wp_baru';
      session.stepKey = 'WIZARD_K4_PERIOD';
      return (
        '*[Klaster 4 — WP Baru Terdaftar / PKP Baru Dikukuhkan]*\n' +
        'Pada periode kapan pendaftaran NPWP / pengukuhan PKP dan penyampaian SPT dilakukan?\n\n' +
        '1️⃣ *8 Oktober 2026 – 31 Desember 2026* (*100%*)\n' +
        '2️⃣ *1 Januari 2027 – 31 Maret 2027* (*50%*)\n' +
        '3️⃣ *1 April 2027 – 30 Juni 2027* (*25%*)\n\n' +
        'Ketik angka *1*, *2*, atau *3*.'
      );
    }
    if (cleanTrigger === '2') {
      data.k4Subtype = 'pps';
      session.stepKey = 'WIZARD_K4_PERIOD';
      return (
        '*[Klaster 4 — SKPKB / SKPKBT Program Pengungkapan Sukarela (PPS)]*\n' +
        'Kapan pelunasan pokok pajak pada SKPKB/SKPKBT PPS dilakukan (maksimal 31 Desember 2027)?\n\n' +
        '1️⃣ *≤ 1 bulan* sejak tanggal SKP terbit (s.d. 31 Des 2027) → *100%*\n' +
        '2️⃣ *> 1 s.d. 2 bulan* sejak tanggal SKP terbit (s.d. 31 Des 2027) → *50%*\n' +
        '3️⃣ *> 2 bulan* sejak tanggal SKP terbit s.d. 31 Des 2027 → *25%*\n\n' +
        'Ketik angka *1*, *2*, atau *3*.'
      );
    }
    return 'Mohon ketik angka *1* (WP/PKP Baru) atau *2* (SKPKB/SKPKBT PPS).';
  }

  if (session.stepKey === 'WIZARD_K4_PERIOD') {
    if (!['1', '2', '3'].includes(cleanTrigger)) {
      return 'Mohon ketik angka *1*, *2*, atau *3*.';
    }
    data.k4Period = cleanTrigger;
    session.stepKey = 'WIZARD_K4_AMOUNT';
    return 'Berapa nominal *Sanksi Administratif* yang tercantum (belum dibayar)?\n_(Contoh: 5.000.000 atau 5 juta)_';
  }

  if (session.stepKey === 'WIZARD_K4_AMOUNT') {
    const amount = parseAmount(input);
    if (!amount) {
      return 'Nominal belum terbaca. Masukkan angka nominal sanksi, contoh: *5.000.000* atau *5 juta*.';
    }
    const rateMap = { '1': 1.0, '2': 0.5, '3': 0.25 };
    const rate = rateMap[data.k4Period];
    const potongan = amount * rate;
    const sisaBayar = amount - potongan;
    const kategori =
      data.k4Subtype === 'pps'
        ? 'SKPKB / SKPKBT Program Pengungkapan Sukarela (PPS — PMK 196/2021)'
        : 'WP Baru Terdaftar / PKP Baru Dikukuhkan secara sukarela (SPT s.d. Th 2025 / Masa Sept 2026 KB)';
    session.stepKey = 'WIZARD_DONE';

    return (
      '✅ *HASIL SIMULASI KLASTER 4 (BASIS DATA PERPAJAKAN)*\n' +
      `• Kategori: ${kategori}\n` +
      `• Sanksi Awal (Belum Dibayar): *${formatRupiah(amount)}*\n` +
      `• Estimasi Pengurangan (${Math.round(rate * 100)}%): *${formatRupiah(potongan)}*\n` +
      `• Estimasi Sanksi yang Wajib Dibayar: *${formatRupiah(sisaBayar)}*\n\n` +
      '📌 *Catatan Penting:*\n' +
      '• Permohonan diajukan paling lambat *1 Oktober 2028* melalui Portal Wajib Pajak (Coretax).\n\n' +
      'Ketik *1* untuk simulasi kasus lain, ketik *2* untuk *studi kasus 2*, atau ketik *kep 239* untuk menu utama.'
    );
  }

  return null;
}

function isWizardTrigger(rawText) {
  const text = String(rawText || '').toLowerCase().trim().replace(/\s+/g, ' ');
  return [
    'kep 239',
    'kep-239',
    'kep239',
    'menu kep 239',
    'menu utama',
    'klaster kep 239',
    'studi kasus',
    'studi kasus 1',
    'studi kasus 2',
    'studi kasus dua',
    'simulasi',
    'simulasi 2',
    'simulasi psa',
    'cek psa',
    'hitung sanksi',
    'kalkulator sanksi'
  ].includes(text);
}

function handleWizardStep(session, rawText) {
  return handleKep239AndWizard(session, rawText, {
    parseIndoDate: parseIndoDateLocal,
    formatIndoDate: formatIndoDateLocal,
    parseAmount: parseAmountLocal,
    formatRupiah: formatRupiahLocal
  });
}

const specialMenu = Object.freeze({
  menuCode: 'kep239',
  type: 'wizard',
  title: 'KEP-239/PJ/2026',
  description: 'Panduan klaster dan studi kasus pengurangan/penghapusan sanksi.',
  topicCode: 'psa_kep239',
  triggerKeywords: ['kep 239', 'kep239', 'studi kasus', 'studi kasus 2']
});

module.exports = {
  specialMenu,
  isWizardTrigger,
  handleWizardStep,
  getKep239MainMenuText,
  getKep239SubMenuContent,
  getWizardMenuText,
  getWizard2StartText,
  parsePasalStudiKasus2,
  buildStudiKasus2Result,
  handleKep239AndWizard
};