const specialMenu = {
  menuCode: "norma",
  type: "wizard",
  title: "Norma Penghitungan Penghasilan Neto (NPPN)",
  description: "Panduan syarat, pengelompokan wilayah, batas pemberitahuan, cek persentase KLU pilihan (Lampiran I No. 1-905), kalkulasi penghasilan neto, dan contoh kasus berdasarkan PER-17/PJ/2015.",
  topicCode: "sm_norma",
  triggerKeywords: [
    "norma",
    "nppn",
    "per-17/pj/2015",
    "per-17",
    "per 17",
    "norma penghitungan",
    "norma penghitungan penghasilan neto",
    "norma pajak"
  ]
};

// Sumber aturan: PER-17/PJ/2015 tanggal 10 April 2015, berlaku Tahun Pajak 2016
var BATAS_BRUTO_TAHUNAN = 4800000000;
var REGION_LABELS = [
  "10 Ibukota Provinsi",
  "Ibukota Provinsi Lainnya",
  "Daerah Lainnya"
];
var SEPULUH_IBUKOTA = "Medan, Palembang, Jakarta, Bandung, Semarang, Surabaya, Denpasar, Manado, Makassar, dan Pontianak";

// Data pilihan Lampiran I PER-17/PJ/2015 (WP OP Pasal 1 ayat (3)); kolom: [10 Ibukota Prov, Ibukota Prov Lain, Daerah Lain]
var KLU_DATA = [
  { code: "01111", name: "Pertanian Tanaman Jagung", rates: [15, 15, 15], kw: "jagung serealia" },
  { code: "01113", name: "Pertanian Tanaman Kedelai", rates: [15, 15, 15], kw: "kedelai kacang palawija" },
  { code: "01114", name: "Pertanian Tanaman Kacang Tanah", rates: [15, 15, 15], kw: "kacang tanah palawija" },
  { code: "01120", name: "Pertanian Padi", rates: [15, 15, 15], kw: "padi sawah ladang gabah" },
  { code: "01131", name: "Pertanian Tanaman Hortikultura Sayuran Daun", rates: [11.5, 11, 10], kw: "sawi bayam kangkung kol brokoli selada" },
  { code: "01132", name: "Pertanian Tanaman Hortikultura Buah", rates: [11.5, 11, 10], kw: "semangka belewah melon timun suri" },
  { code: "01134", name: "Pertanian Tanaman Hortikultura Sayuran Umbi", rates: [15, 15, 15], kw: "kentang wortel bawang merah putih" },
  { code: "01136", name: "Pertanian Tanaman Jamur", rates: [11.5, 11, 10], kw: "jamur merang tiram shitake kuping" },
  { code: "01140", name: "Perkebunan Tebu", rates: [11.5, 11, 10], kw: "tebu perkebunan" },
  { code: "01150", name: "Perkebunan Tembakau", rates: [11.5, 11, 10], kw: "tembakau perkebunan" },
  { code: "01220", name: "Pertanian Buah-buahan Tropis", rates: [11.5, 11, 10], kw: "buah tropis rambutan durian pisang mangga" },
  { code: "01261", name: "Perkebunan Buah Kelapa", rates: [11.5, 11, 10], kw: "kelapa perkebunan" },
  { code: "01262", name: "Perkebunan Buah Kelapa Sawit", rates: [11.5, 11, 10], kw: "kelapa sawit perkebunan" },
  { code: "01270", name: "Pertanian Tanaman untuk Bahan Minuman", rates: [11.5, 11, 10], kw: "kopi teh mate kakao minuman" },
  { code: "01283", name: "Perkebunan Cabe", rates: [11.5, 11, 10], kw: "cabe rawit paprika" },
  { code: "01291", name: "Perkebunan Karet dan Tanaman Penghasil Getah Lainnya", rates: [11.5, 11, 10], kw: "karet getah perca kemenyan" },
  { code: "01411", name: "Pembibitan dan Budidaya Sapi Potong", rates: [11, 10, 9], kw: "sapi potong ternak penggemukan" },
  { code: "01412", name: "Pembibitan dan Budidaya Sapi Perah", rates: [11, 10, 9], kw: "sapi perah ternak susu" },
  { code: "01442", name: "Pembibitan dan Budidaya Kambing Potong", rates: [11, 10, 9], kw: "kambing potong ternak" },
  { code: "01461", name: "Pembibitan dan Budidaya Ayam Ras Pedaging", rates: [11, 10, 9], kw: "ayam ras pedaging ternak unggas" },
  { code: "01462", name: "Pembibitan dan Budidaya Ayam Ras Petelur", rates: [11, 10, 9], kw: "ayam ras petelur telur unggas" },
  { code: "01464", name: "Pembibitan dan Budidaya Itik", rates: [11, 10, 9], kw: "itik ternak telur" },
  { code: "01611", name: "Jasa Pengolahan Lahan", rates: [25, 25, 24], kw: "jasa pengolahan lahan pertanian" },
  { code: "01613", name: "Jasa Pemanenan", rates: [25, 25, 24], kw: "jasa pemanenan panen" },
  { code: "01630", name: "Jasa Pasca Panen", rates: [25, 25, 24], kw: "jasa pasca panen sortasi pengeringan" },
  { code: "02111", name: "Pengusahaan Hutan Jati", rates: [16, 16, 16], kw: "hutan jati kehutanan" },
  { code: "02301", name: "Pemungutan Getah Karet", rates: [16, 16, 16], kw: "pemungutan getah karet hutan" },
  { code: "03111", name: "Penangkapan Pisces/Ikan Bersirip di Laut", rates: [25, 23, 22], kw: "penangkapan ikan laut tuna cakalang" },
  { code: "3221", name: "Pembesar Ikan Air Tawar di Kolam", rates: [25, 23, 22], kw: "ikan air tawar kolam udang budidaya" },
  { code: "5101", name: "Pertambangan Batu Bara", rates: [30, 30, 30], kw: "pertambangan batu bara" },
  { code: "6100", name: "Pertambangan Minyak Bumi", rates: [16, 15, 14], kw: "pertambangan minyak bumi mentah" },
  { code: "7291", name: "Pertambangan Bijih Timah", rates: [25, 25, 25], kw: "pertambangan bijih timah" },
  { code: "7301", name: "Pertambangan Emas dan Perak", rates: [16, 15, 14], kw: "pertambangan emas perak" },
  { code: "8104", name: "Penggalian Pasir", rates: [16, 15, 14], kw: "penggalian pasir beton kwarsa" },
  { code: "8930", name: "Ekstraksi Garam", rates: [11, 11, 11], kw: "ekstraksi garam petani tambak" },
  { code: "9100", name: "Jasa Pertambangan Minyak Bumi dan Gas Alam", rates: [35, 35, 35], kw: "jasa pertambangan minyak gas alam" },
  { code: "10391", name: "Industri Tempe Kedelai", rates: [15, 12.5, 10], kw: "industri tempe kedelai" },
  { code: "10392", name: "Industri Tahu Kedelai", rates: [15, 12.5, 10], kw: "industri tahu kedelai" },
  { code: "10631", name: "Industri Penggilingan Padi dan Penyosohan Beras", rates: [12.5, 10, 8.5], kw: "penggilingan padi penyosohan beras" },
  { code: "10710", name: "Industri Produk Roti dan Kue", rates: [15, 12.5, 10], kw: "roti kue tart biskuit cookies" },
  { code: "10740", name: "Industri Makaroni, Mie dan Produk Sejenisnya", rates: [15, 12.5, 10], kw: "makaroni mie bihun soun pasta" },
  { code: "10761", name: "Industri Pengolahan Kopi dan Teh", rates: [17, 16.5, 15], kw: "pengolahan kopi teh bubuk" },
  { code: "10792", name: "Industri Kue Basah", rates: [15, 12.5, 10], kw: "kue basah wajik lemper martabak tape dodol" },
  { code: "10794", name: "Industri Kerupuk, Keripik, Peyek dan Sejenisnya", rates: [15, 12.5, 10], kw: "kerupuk keripik peyek emping opak" },
  { code: "11050", name: "Industri Air Minum dan Air Mineral", rates: [15, 14.5, 14], kw: "air minum mineral isi ulang" },
  { code: "13134", name: "Industri Batik", rates: [13.5, 13, 12.5], kw: "batik tulis cap lilin" },
  { code: "14111", name: "Industri Pakaian Jadi (Konveksi) dari Tekstil", rates: [13.5, 13, 12.5], kw: "konveksi pakaian jadi tekstil kemeja celana" },
  { code: "14120", name: "Penjahitan dan Pembuatan Pakaian Sesuai Pesanan", rates: [34, 31, 28], kw: "penjahitan jahit pakaian pesanan" },
  { code: "15201", name: "Industri Alas Kaki untuk Keperluan Sehari-hari", rates: [17.5, 16.5, 16], kw: "alas kaki sepatu sandal selop" },
  { code: "18111", name: "Industri Pencetakan Umum", rates: [23, 23, 23], kw: "pencetakan percetakan fotokopi offset buku" },
  { code: "20232", name: "Industri Bahan Kosmetik dan Kosmetik, termasuk Pasta Gigi", rates: [17, 16, 15], kw: "kosmetik parfum shampo pasta gigi tata rias" },
  { code: "21022", name: "Industri Produk Obat Tradisional", rates: [20, 19, 18], kw: "obat tradisional jamu pil kapsul" },
  { code: "31001", name: "Industri Furnitur dari Kayu", rates: [15, 13.5, 12.5], kw: "furnitur kayu meja kursi lemari rak" },
  { code: "32112", name: "Industri Barang Perhiasan dari Logam Mulia untuk Keperluan Pribadi", rates: [12.5, 11.5, 10], kw: "perhiasan emas platina perak cincin kalung" },
  { code: "33141", name: "Jasa Reparasi Motor Listrik, Generator dan Transformator", rates: [50, 50, 50], kw: "reparasi motor listrik generator transformator" },
  { code: "35101", name: "Pembangkitan Tenaga Listrik", rates: [21, 21, 21], kw: "pembangkitan tenaga listrik" },
  { code: "35302", name: "Produksi Es", rates: [17, 16.5, 15], kw: "produksi es pendinginan" },
  { code: "36001", name: "Penampungan, Penjernihan dan Penyaluran Air Minum", rates: [20, 20, 20], kw: "penampungan penjernihan penyaluran air minum" },
  { code: "37000", name: "Pengelolaan Limbah", rates: [40, 37, 35], kw: "pengelolaan limbah tangki septik kebersihan" },
  { code: "38301", name: "Daur Ulang Barang Logam", rates: [40, 37, 35], kw: "daur ulang barang logam bekas" },
  { code: "41011", name: "Konstruksi Gedung Tempat Tinggal", rates: [20, 19, 18], kw: "konstruksi gedung rumah tempat tinggal renovasi" },
  { code: "41014", name: "Konstruksi Gedung Perbelanjaan", rates: [20, 19, 18], kw: "konstruksi gedung perbelanjaan ruko toko warung" },
  { code: "42111", name: "Konstruksi Jalan Raya", rates: [20, 19, 18], kw: "konstruksi jalan raya tol" },
  { code: "42218", name: "Pembuatan/Pengeboran Sumur Air Tanah", rates: [25, 22.5, 20], kw: "pembuatan pengeboran sumur air tanah" },
  { code: "43211", name: "Instalasi Listrik", rates: [20, 19, 18], kw: "instalasi listrik bangunan" },
  { code: "43304", name: "Dekorasi Interior", rates: [20, 19, 18], kw: "dekorasi interior kitchen set" },
  { code: "43905", name: "Penyewaan Alat Konstruksi dengan Operator", rates: [49, 49, 48], kw: "penyewaan sewa alat konstruksi operator" },
  { code: "45101", name: "Perdagangan Besar Mobil Baru", rates: [25, 20, 20], kw: "perdagangan besar mobil baru" },
  { code: "45104", name: "Perdagangan Eceran Mobil Bekas", rates: [30, 25, 20], kw: "perdagangan eceran mobil bekas" },
  { code: "45201", name: "Reparasi Mobil", rates: [20, 18.5, 17.5], kw: "reparasi perawatan mobil servis" },
  { code: "45202", name: "Pencucian dan Salon Mobil", rates: [20, 18.5, 17.5], kw: "pencucian salon mobil" },
  { code: "45403", name: "Perdagangan Eceran Sepeda Motor Baru", rates: [30, 25, 20], kw: "eceran sepeda motor baru" },
  { code: "45407", name: "Reparasi dan Perawatan Sepeda Motor", rates: [20, 18.5, 17.5], kw: "reparasi perawatan pencucian sepeda motor" },
  { code: "46100", name: "Perdagangan Besar Atas Dasar Balas Jasa (Fee) atau Kontrak", rates: [25, 20, 20], kw: "agen komisi makelar broker perdagangan besar" },
  { code: "46311", name: "Perdagangan Besar Beras", rates: [25, 20, 20], kw: "perdagangan besar beras" },
  { code: "46412", name: "Perdagangan Besar Pakaian", rates: [25, 20, 20], kw: "perdagangan besar pakaian" },
  { code: "46638", name: "Perdagangan Besar Berbagai Macam Material Bangunan", rates: [25, 20, 20], kw: "perdagangan besar material bangunan semen pasir paku cat" },
  { code: "46900", name: "Perdagangan Besar Berbagai Macam Barang", rates: [25, 20, 20], kw: "perdagangan besar berbagai barang" },
  { code: "47111", name: "Perdagangan Eceran di Supermarket/Minimarket", rates: [30, 25, 20], kw: "supermarket minimarket swalayan makanan minuman" },
  { code: "47112", name: "Perdagangan Eceran Bukan di Supermarket/Minimarket (Tradisional)", rates: [30, 25, 20], kw: "warung toko bahan kebutuhan pokok tradisional" },
  { code: "47211", name: "Perdagangan Eceran Padi dan Palawija", rates: [20, 15, 15], kw: "eceran padi palawija gabah jagung kacang" },
  { code: "47212", name: "Perdagangan Eceran Buah-buahan", rates: [20, 15, 15], kw: "eceran buah apel mangga pisang jeruk" },
  { code: "47213", name: "Perdagangan Eceran Sayuran", rates: [20, 15, 15], kw: "eceran sayuran bawang kentang wortel" },
  { code: "47214", name: "Perdagangan Eceran Hasil Peternakan", rates: [20, 15, 15], kw: "eceran peternakan susu telur daging" },
  { code: "47215", name: "Perdagangan Eceran Hasil Perikanan", rates: [20, 15, 15], kw: "eceran perikanan ikan segar udang cumi" },
  { code: "47222", name: "Perdagangan Eceran Minuman Tidak Beralkohol", rates: [25, 20, 20], kw: "eceran minuman tidak beralkohol air isi ulang" },
  { code: "47230", name: "Perdagangan Eceran Khusus Rokok dan Tembakau di Toko", rates: [25, 20, 20], kw: "eceran rokok tembakau toko" },
  { code: "47241", name: "Perdagangan Eceran Beras", rates: [25, 20, 20], kw: "eceran beras toko beras" },
  { code: "47242", name: "Perdagangan Eceran Roti, Kue Kering, serta Kue Basah dan Sejenisnya", rates: [25, 20, 20], kw: "eceran roti kue kering basah bolu" },
  { code: "47301", name: "Perdagangan Eceran Bahan Bakar Kendaraan di SPBU", rates: [30, 25, 20], kw: "spbu bensin solar lpg bahan bakar" },
  { code: "47411", name: "Perdagangan Eceran Komputer dan Perlengkapannya", rates: [30, 25, 20], kw: "eceran komputer perlengkapan" },
  { code: "47414", name: "Perdagangan Eceran Alat Telekomunikasi", rates: [30, 25, 20], kw: "eceran handphone telepon pulsa kartu perdana telekomunikasi" },
  { code: "47528", name: "Perdagangan Eceran Berbagai Macam Material Bangunan", rates: [30, 25, 20], kw: "eceran material bangunan semen pasir paku cat" },
  { code: "47591", name: "Perdagangan Eceran Furnitur", rates: [30, 25, 20], kw: "eceran furnitur meja kursi lemari kasur" },
  { code: "47611", name: "Perdagangan Eceran Alat Tulis Menulis dan Gambar", rates: [30, 25, 20], kw: "eceran alat tulis gambar pensil pulpen" },
  { code: "47711", name: "Perdagangan Eceran Pakaian", rates: [30, 25, 20], kw: "eceran pakaian kemeja celana kebaya blus" },
  { code: "47712", name: "Perdagangan Eceran Sepatu, Sandal dan Alas Kaki Lainnya", rates: [30, 25, 20], kw: "eceran sepatu sandal selop alas kaki" },
  { code: "47722", name: "Perdagangan Eceran Barang Farmasi di Apotik", rates: [30, 25, 20], kw: "apotik obat farmasi eceran" },
  { code: "47725", name: "Perdagangan Eceran Kosmetik", rates: [30, 25, 20], kw: "eceran kosmetik parfum sampo tata rias" },
  { code: "47735", name: "Perdagangan Eceran Barang Perhiasan", rates: [30, 25, 20], kw: "eceran perhiasan emas perak cincin kalung" },
  { code: "47751", name: "Perdagangan Eceran Hewan Piaraan (Pet Animals)", rates: [30, 25, 20], kw: "pet shop hewan piaraan kucing anjing" },
  { code: "47754", name: "Perdagangan Eceran Pakan Ternak/Unggas/Ikan dan Hewan Piaraan", rates: [30, 25, 20], kw: "pakan ternak unggas ikan hewan piaraan" },
  { code: "47761", name: "Perdagangan Eceran Bunga Potong/Florist", rates: [30, 25, 20], kw: "bunga potong florist eceran" },
  { code: "47771", name: "Perdagangan Eceran Minyak Tanah", rates: [30, 25, 20], kw: "eceran minyak tanah" }
];

function normalizeText(rawText) {
  if (typeof rawText !== "string") return "";
  return rawText.toLowerCase().replace(/\s+/g, " ").trim();
}

function isCancelCommand(norm) {
  return (
    norm === "batal" ||
    norm === "keluar" ||
    norm === "stop" ||
    norm === "exit" ||
    norm === "cancel" ||
    norm === "tutup"
  );
}

function isMenuCommand(norm) {
  return norm === "menu" || norm === "kembali" || norm === "awal" || norm === "utama";
}

function isQuestionSentence(norm) {
  if (!norm) return false;
  if (norm.indexOf("?") !== -1) return true;
  return /^(?:apa|apakah|siapa|kapan|dimana|di mana|kemana|ke mana|mengapa|kenapa|bagaimana|gimana|berapa|bolehkah|bisakah|jelaskan|sebutkan|uraikan|bedanya|perbedaan|maksud|dasar hukum|sanksi)\b/.test(
    norm
  );
}

function stripLeadingZeros(code) {
  return String(code || "").replace(/^0+/, "") || "0";
}

function formatPercent(value) {
  var rounded = Math.round(value * 100) / 100;
  return String(rounded).replace(".", ",");
}

function formatRupiah(value) {
  var rounded = Math.round(value * 100) / 100;
  var fixed = rounded.toFixed(2);
  var parts = fixed.split(".");
  var intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  if (parts[1] === "00") {
    return "Rp" + intPart;
  }
  return "Rp" + intPart + "," + parts[1];
}

function parseSimpleNumber(numStr) {
  var s = numStr.trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ""));
  if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(s)) {
    return Number(s.replace(/\./g, "").replace(",", "."));
  }
  if (/^\d+,\d{1,2}$/.test(s)) return Number(s.replace(",", "."));
  if (/^\d+\.\d{1,2}$/.test(s)) return Number(s);
  if (/^\d{1,3}(?:,\d{3})+$/.test(s)) return Number(s.replace(/,/g, ""));
  if (/^\d{1,3}(?:,\d{3})+\.\d{1,2}$/.test(s)) return Number(s.replace(/,/g, ""));
  return NaN;
}

function parseRupiahAmount(rawText) {
  var cleaned = normalizeText(rawText)
    .replace(/^rp\.?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (cleaned.charAt(0) === "-") return null;

  var multiplier = 1;
  var unitMatch = cleaned.match(/^([\d.,\s]+?)\s*(rb|ribu|jt|juta|m|miliar|milyar)$/i);
  var numPart = cleaned;
  if (unitMatch) {
    numPart = unitMatch[1].replace(/\s+/g, "");
    var unit = unitMatch[2].toLowerCase();
    if (unit === "rb" || unit === "ribu") multiplier = 1000;
    else if (unit === "jt" || unit === "juta") multiplier = 1000000;
    else if (unit === "m" || unit === "miliar" || unit === "milyar") multiplier = 1000000000;
  } else {
    numPart = cleaned.replace(/\s+/g, "");
  }

  var parsed = parseSimpleNumber(numPart);
  if (!isFinite(parsed)) return null;
  var total = parsed * multiplier;
  if (!isFinite(total) || total <= 0 || total > 1e15) return null;
  return total;
}

function parsePercent(rawText) {
  var cleaned = normalizeText(rawText).replace(/%/g, "").replace(/\s+/g, "");
  if (!cleaned) return null;
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(cleaned)) return null;
  var val = Number(cleaned.replace(",", "."));
  if (!isFinite(val) || val <= 0 || val > 100) return null;
  return val;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInMonth(year, month) {
  var days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1];
}

function parseDateInput(rawText) {
  var s = String(rawText || "").trim();
  var year;
  var month;
  var day;
  var m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/);
  if (m) {
    day = parseInt(m[1], 10);
    month = parseInt(m[2], 10);
    year = parseInt(m[3], 10);
  } else {
    m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
    if (!m) return null;
    year = parseInt(m[1], 10);
    month = parseInt(m[2], 10);
    day = parseInt(m[3], 10);
  }
  if (year < 1900 || year > 2200) return { valid: false };
  if (month < 1 || month > 12) return { valid: false };
  if (day < 1 || day > getDaysInMonth(year, month)) return { valid: false };
  return { valid: true, year: year, month: month, day: day };
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function findKluByCode(rawText) {
  var code = String(rawText || "").trim();
  if (!/^\d{4,5}$/.test(code)) return null;
  var target = stripLeadingZeros(code);
  for (var i = 0; i < KLU_DATA.length; i++) {
    if (stripLeadingZeros(KLU_DATA[i].code) === target) {
      return KLU_DATA[i];
    }
  }
  return null;
}

function searchKlu(rawText) {
  var norm = normalizeText(rawText);
  if (!norm) return [];

  var exact = findKluByCode(norm);
  if (exact) return [exact];

  if (/^\d{3,5}$/.test(norm)) {
    var digitsMatches = [];
    for (var d = 0; d < KLU_DATA.length; d++) {
      if (
        KLU_DATA[d].code.indexOf(norm) === 0 ||
        stripLeadingZeros(KLU_DATA[d].code).indexOf(stripLeadingZeros(norm)) === 0
      ) {
        digitsMatches.push(KLU_DATA[d]);
      }
    }
    return digitsMatches.slice(0, 6);
  }

  var tokens = norm.split(" ").filter(function (t) {
    return t.length >= 2;
  });
  if (tokens.length === 0) return [];

  var scored = [];
  for (var i = 0; i < KLU_DATA.length; i++) {
    var item = KLU_DATA[i];
    var hay = (item.code + " " + item.name + " " + item.kw).toLowerCase();
    var hits = 0;
    for (var j = 0; j < tokens.length; j++) {
      if (hay.indexOf(tokens[j]) !== -1) hits++;
    }
    if (hits > 0) {
      scored.push({ item: item, hits: hits });
    }
  }

  scored.sort(function (a, b) {
    return b.hits - a.hits;
  });

  var results = [];
  for (var k = 0; k < scored.length && k < 6; k++) {
    results.push(scored[k].item);
  }
  return results;
}

function buildMainMenu() {
  return [
    "*Menu Norma Penghitungan Penghasilan Neto (NPPN)*",
    "Sumber: PER-17/PJ/2015 (berlaku sejak Tahun Pajak 2016)",
    "",
    "Pilih nomor menu:",
    "1. Syarat & Ketentuan NPPN (Pasal 1-3)",
    "2. Kelompok Wilayah Tarif (Pasal 4)",
    "3. Cek Batas Waktu Pemberitahuan (Pasal 2)",
    "4. Cek Tarif NPPN per KLU (Lampiran I pilihan)",
    "5. Kalkulator Penghasilan Neto (Pasal 5-6)",
    "6. Contoh Kasus Singkat",
    "",
    "Balas angka *1-6*, tulis pertanyaan bebas, atau ketik *batal*/*keluar*."
  ].join("\n");
}

function getSyaratInfo() {
  return [
    "*Syarat & Ketentuan NPPN (PER-17/PJ/2015)*",
    "- *Peredaran bruto >= Rp4.800.000.000,00/tahun*: WP OP wajib pembukuan (Pasal 1 ayat (1)).",
    "- *Peredaran bruto < Rp4.800.000.000,00/tahun*: WP OP wajib pencatatan kecuali memilih pembukuan (Pasal 1 ayat (2)).",
    "- Penghasilan yang *tidak dikenai PPh bersifat final* dihitung penghasilan netonya memakai NPPN (Pasal 1 ayat (3)).",
    "- *Pemberitahuan*: wajib disampaikan ke Dirjen Pajak paling lama *3 bulan sejak awal Tahun Pajak* (Pasal 2 ayat (1)). Dianggap disetujui kecuali hasil pemeriksaan menyatakan tidak memenuhi syarat (Pasal 2 ayat (2)). Tidak memberitahukan dianggap memilih pembukuan (Pasal 2 ayat (3)).",
    "- *Pemeriksaan (Pasal 3)*: WP badan/OP yang tidak atau tidak sepenuhnya menyelenggarakan pembukuan atau tidak memperlihatkan bukti pendukung dikenai penghitungan NPPN (non-final) dan sanksi UU KUP.",
    "- Mencabut KEP-536/PJ./2000; mulai berlaku *Tahun Pajak 2016* (Pasal 8-9).",
    "",
    "Balas *1-6* untuk menu lain, tulis pertanyaan bebas, atau ketik *batal*."
  ].join("\n");
}

function getWilayahInfo() {
  return [
    "*Kelompok Wilayah NPPN (Pasal 4 PER-17/PJ/2015)*",
    "1. *10 Ibukota Provinsi*: " + SEPULUH_IBUKOTA + ".",
    "2. *Ibukota Provinsi Lainnya*: ibukota provinsi selain 10 kota tersebut.",
    "3. *Daerah Lainnya*: daerah di luar kelompok 1 dan 2.",
    "",
    "Cakupan Lampiran:",
    "- *Lampiran I*: WP OP Pasal 1 ayat (3) (data yang dilampirkan s.d. No. 905 / KLU 47771).",
    "- *Lampiran II*: WP OP pemeriksaan Pasal 3 ayat (1) (tidak dilampirkan di sumber ini).",
    "- *Lampiran III*: WP Badan pemeriksaan Pasal 3 ayat (1) (tidak dilampirkan di sumber ini).",
    "- *Lampiran IV*: petunjuk penggunaan NPPN (tidak dilampirkan di sumber ini).",
    "",
    "Balas *1-6* untuk menu lain, tulis pertanyaan bebas, atau ketik *batal*."
  ].join("\n");
}

function getCaseStudyInfo() {
  return [
    "*Contoh Kasus Singkat (PER-17/PJ/2015)*",
    "",
    "*Kasus 1 - Satu Jenis Usaha (KLU 47112)*",
    "Usaha: Perdagangan Eceran Bukan di Supermarket/Minimarket (Tradisional).",
    "Tarif Lampiran I: 30% (10 Ibukota Prov), 25% (Ibukota Prov Lain), 20% (Daerah Lain).",
    "Asumsi: WP OP memenuhi syarat Pasal 1-2, bruto 1 tahun *Rp600.000.000* (< Rp4,8 miliar).",
    "- Jakarta (30%): Rp600.000.000 x 30% = *Rp180.000.000*",
    "- Ibukota Prov Lain (25%): *Rp150.000.000*",
    "- Daerah Lain (20%): *Rp120.000.000*",
    "",
    "*Kasus 2 - Dua Jenis Usaha di Daerah Lainnya (Pasal 5)*",
    "- Industri Roti & Kue (10710, 10%): bruto Rp400.000.000 -> Neto *Rp40.000.000*",
    "- Toko Tradisional (47112, 20%): bruto Rp300.000.000 -> Neto *Rp60.000.000*",
    "- Total Bruto: Rp700.000.000 (< Rp4,8 miliar)",
    "- Total Penghasilan Neto (Pasal 5 ayat (2)): *Rp100.000.000*",
    "",
    "Catatan Pasal 6 ayat (2): Penghasilan Kena Pajak = Penghasilan Neto dikurangi PTKP (nominal PTKP dan tarif umum PPh tidak tercantum dalam sumber ini).",
    "",
    "Balas *1-6* untuk menu lain, tulis pertanyaan bebas, atau ketik *batal*."
  ].join("\n");
}

function getDeadlinePrompt() {
  return [
    "*Cek Batas Waktu Pemberitahuan NPPN (Pasal 2 ayat (1))*",
    "Masukkan *tanggal penyampaian* (format DD-MM-YYYY, contoh: *31-03-2026*) atau *Tahun Pajak* 4 digit (contoh: *2026*).",
    "(Asumsi Tahun Pajak kalender mulai 1 Januari.)",
    "Ketik *menu* untuk kembali atau *batal* untuk keluar."
  ].join("\n");
}

function getKluPrompt() {
  return [
    "*Cek Tarif NPPN per KLU (Lampiran I pilihan)*",
    "Masukkan *kode KLU* (contoh: *01120*, *10710*, *47112*) atau *kata kunci usaha* (contoh: *jagung*, *roti*, *apotik*, *bangunan*).",
    "Catatan: Daftar cepat memuat pilihan dari Lampiran I No. 1-905 (KLU 01111 s.d. 47771). Untuk KLU lain, ketik langsung kode/pertanyaan Anda.",
    "Ketik *menu* untuk kembali atau *batal* untuk keluar."
  ].join("\n");
}

function getBrutoPrompt(index) {
  return [
    "*Kalkulator Penghasilan Neto - Usaha ke-" + index + "*",
    "Masukkan *peredaran bruto / penghasilan bruto 1 tahun* (Rp).",
    "Contoh: *600000000*, *600.000.000*, atau *600 juta*.",
    "Ketik *menu* untuk kembali atau *batal* untuk keluar."
  ].join("\n");
}

function handleDeadlineStep(session, input, norm) {
  if (isQuestionSentence(norm)) return null;

  if (/^\d{4}$/.test(input)) {
    var yr = parseInt(input, 10);
    if (yr < 1900 || yr > 2200) {
      return "Tahun tidak valid. Masukkan Tahun Pajak antara 1900-2200 (contoh: *2026*) atau tanggal *DD-MM-YYYY*.";
    }
    session.stepKey = "menu";
    if (yr < 2016) {
      return "PER-17/PJ/2015 mulai berlaku sejak *Tahun Pajak 2016* (Pasal 9), sehingga tidak berlaku untuk Tahun Pajak " + yr + ".\n\nBalas *1-6* untuk menu lain atau *batal*.";
    }
    return [
      "*Batas Waktu Pemberitahuan Tahun Pajak " + yr + "*",
      "Paling lama 3 bulan sejak awal Tahun Pajak (Pasal 2 ayat (1)).",
      "Asumsi awal Tahun Pajak 1 Januari " + yr + ", maka batas penyampaian adalah *31-03-" + yr + "*.",
      "Jika tidak memberitahukan tepat waktu, WP OP dianggap memilih pembukuan (Pasal 2 ayat (3)).",
      "",
      "Balas *1-6* untuk menu lain, tulis pertanyaan bebas, atau ketik *batal*."
    ].join("\n");
  }

  var parsed = parseDateInput(input);
  if (!parsed) {
    return "Format tanggal tidak valid. Gunakan *DD-MM-YYYY* (contoh: *25-03-2026*) atau *Tahun Pajak* 4 digit (contoh: *2026*).";
  }
  if (!parsed.valid) {
    return "Tanggal kalender tidak valid (periksa hari/bulan/tahun kabisat). Contoh format benar: *28-02-2026*.";
  }

  session.stepKey = "menu";
  if (parsed.year < 2016) {
    return "PER-17/PJ/2015 mulai berlaku sejak *Tahun Pajak 2016* (Pasal 9), bukan Tahun Pajak " + parsed.year + ".\n\nBalas *1-6* untuk menu lain atau *batal*.";
  }

  var inputMs = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
  var deadlineMs = Date.UTC(parsed.year, 2, 31);
  var diffDays = Math.round((deadlineMs - inputMs) / 86400000);
  var formattedInput = pad2(parsed.day) + "-" + pad2(parsed.month) + "-" + parsed.year;
  var deadlineText = "31-03-" + parsed.year;

  var statusLine;
  if (diffDays > 0) {
    statusLine = "Status: *Tepat waktu* (" + diffDays + " hari sebelum batas). Dianggap disetujui kecuali hasil pemeriksaan menyatakan tidak memenuhi syarat (Pasal 2 ayat (2)).";
  } else if (diffDays === 0) {
    statusLine = "Status: *Tepat waktu* (tepat pada hari terakhir batas). Dianggap disetujui kecuali hasil pemeriksaan menyatakan tidak memenuhi syarat (Pasal 2 ayat (2)).";
  } else {
    statusLine = "Status: *Melewati batas* (" + Math.abs(diffDays) + " hari terlambat). WP OP dianggap memilih menyelenggarakan *pembukuan* (Pasal 2 ayat (3)).";
  }

  return [
    "*Hasil Cek Batas Waktu Pemberitahuan*",
    "Tanggal penyampaian: *" + formattedInput + "*",
    "Batas waktu (asumsi awal Tahun Pajak 1 Januari " + parsed.year + "): *" + deadlineText + "*",
    statusLine,
    "(Jika awal Tahun Pajak berbeda, hitung 3 bulan sejak awal Tahun Pajak tersebut.)",
    "",
    "Balas *1-6* untuk menu lain, tulis pertanyaan bebas, atau ketik *batal*."
  ].join("\n");
}

function handleLookupKluStep(input, norm) {
  if (isQuestionSentence(norm)) return null;
  if (norm.length < 3 && !/^\d+$/.test(norm)) {
    return "Input terlalu pendek. Masukkan minimal 3 huruf kata kunci (contoh: *roti*, *padi*) atau kode KLU (contoh: *47112*).";
  }

  var matches = searchKlu(input);
  if (matches.length === 0) {
    return null;
  }

  var lines = ["*Hasil Pencarian KLU Pilihan (Lampiran I PER-17/PJ/2015)*"];
  for (var i = 0; i < matches.length; i++) {
    var m = matches[i];
    lines.push(
      (i + 1) + ". *" + m.code + "* - " + m.name + "\n" +
      "   10 Ibukota: *" + formatPercent(m.rates[0]) + "%* | Prov Lain: *" + formatPercent(m.rates[1]) + "%* | Daerah Lain: *" + formatPercent(m.rates[2]) + "%*"
    );
  }
  lines.push("");
  lines.push("Ketik kode/kata kunci lain, *menu* untuk kembali, atau *batal* untuk keluar.");
  return lines.join("\n");
}

function handleCalcBrutoStep(session, input, norm) {
  if (isQuestionSentence(norm)) return null;
  var bruto = parseRupiahAmount(input);
  if (bruto === null) {
    return "Nominal tidak valid. Masukkan angka positif dalam rupiah (contoh: *600000000*, *600.000.000*, atau *600 juta*).";
  }

  var items = Array.isArray(session.stepData.items) ? session.stepData.items : [];
  var prevTotal = 0;
  for (var i = 0; i < items.length; i++) {
    prevTotal += items[i].bruto;
  }

  session.stepData.currentBruto = bruto;
  session.stepKey = "calc_region";

  var lines = [
    "Peredaran bruto tercatat: *" + formatRupiah(bruto) + "*"
  ];
  if (prevTotal + bruto >= BATAS_BRUTO_TAHUNAN) {
    lines.push(
      "Catatan: Total bruto 1 tahun >= *Rp4.800.000.000,00* wajib menyelenggarakan *pembukuan* (Pasal 1 ayat (1)). Hitungan dilanjutkan sebagai simulasi NPPN (mis. pemeriksaan Pasal 3 ayat (1))."
    );
  }
  lines.push("");
  lines.push("Pilih *kelompok wilayah* (Pasal 4 ayat (1)):");
  lines.push("1. 10 Ibukota Provinsi (" + SEPULUH_IBUKOTA + ")");
  lines.push("2. Ibukota Provinsi Lainnya");
  lines.push("3. Daerah Lainnya");
  lines.push("");
  lines.push("Balas angka *1*, *2*, atau *3* (ketik *menu* atau *batal* untuk kembali).");
  return lines.join("\n");
}

function handleCalcRegionStep(session, norm) {
  if (isQuestionSentence(norm)) return null;
  if (norm !== "1" && norm !== "2" && norm !== "3") {
    return "Pilihan wilayah tidak valid. Balas *1* (10 Ibukota Provinsi), *2* (Ibukota Provinsi Lainnya), atau *3* (Daerah Lainnya).";
  }
  session.stepData.currentRegion = parseInt(norm, 10) - 1;
  session.stepKey = "calc_rate";
  return [
    "Wilayah dipilih: *" + REGION_LABELS[session.stepData.currentRegion] + "*",
    "Masukkan *kode KLU* dari daftar pilihan (contoh: *47112*, *10710*, *01120*) atau *angka persentase NPPN* langsung (contoh: *20* atau *12,5*).",
    "Ketik *menu* untuk kembali atau *batal* untuk keluar."
  ].join("\n");
}

function handleCalcRateStep(session, input, norm) {
  if (isQuestionSentence(norm)) return null;

  var regionIdx = session.stepData.currentRegion;
  var bruto = session.stepData.currentBruto;
  if (typeof regionIdx !== "number" || typeof bruto !== "number") {
    session.stepKey = "calc_bruto";
    return getBrutoPrompt(1);
  }

  var rate = null;
  var label = "";
  var klu = findKluByCode(input);
  if (klu) {
    rate = klu.rates[regionIdx];
    label = "KLU " + klu.code + " (" + klu.name + ")";
  } else if (/^\d{4,5}$/.test(input.trim()) && Number(input.trim()) > 100) {
    return "Kode KLU *" + input.trim() + "* belum ada di tabel ringkas kalkulator. Masukkan *angka persentase NPPN* langsung (contoh: *20* atau *12,5*), atau tanyakan misalnya *berapa norma KLU " + input.trim() + "?*.";
  } else {
    var pct = parsePercent(input);
    if (pct === null) {
      return "Tarif tidak valid. Masukkan angka persentase lebih dari 0 s.d. 100 (contoh: *15* atau *12,5*) atau kode KLU tersedia (contoh: *47112*).";
    }
    rate = pct;
    label = "Tarif input pengguna";
  }

  var neto = Math.round(bruto * rate * 100) / 10000;
  if (!Array.isArray(session.stepData.items)) {
    session.stepData.items = [];
  }
  session.stepData.items.push({
    bruto: bruto,
    regionIdx: regionIdx,
    rate: rate,
    label: label,
    neto: neto
  });
  delete session.stepData.currentBruto;
  delete session.stepData.currentRegion;
  session.stepKey = "calc_more";

  var items = session.stepData.items;
  var totalBruto = 0;
  var totalNeto = 0;
  for (var i = 0; i < items.length; i++) {
    totalBruto += items[i].bruto;
    totalNeto += items[i].neto;
  }

  var lines = [
    "*Hasil Perhitungan NPPN (Pasal 6 ayat (1))*",
    "Jenis usaha: " + label,
    "Wilayah: " + REGION_LABELS[regionIdx],
    "Rumus: " + formatRupiah(bruto) + " x " + formatPercent(rate) + "% = *" + formatRupiah(neto) + "*"
  ];

  if (items.length > 1) {
    lines.push("");
    lines.push("*Rekapitulasi " + items.length + " Jenis Usaha (Pasal 5 ayat (2)):*");
    for (var j = 0; j < items.length; j++) {
      lines.push(
        (j + 1) + ". " + items[j].label + ": " + formatRupiah(items[j].bruto) +
        " x " + formatPercent(items[j].rate) + "% = " + formatRupiah(items[j].neto)
      );
    }
    lines.push("Total Peredaran Bruto: *" + formatRupiah(totalBruto) + "*");
    lines.push("Total Penghasilan Neto: *" + formatRupiah(totalNeto) + "*");
  }

  if (totalBruto >= BATAS_BRUTO_TAHUNAN) {
    lines.push("");
    lines.push("Peringatan: Total peredaran bruto >= Rp4.800.000.000,00 wajib *pembukuan* (Pasal 1 ayat (1)); angka di atas hanya simulasi NPPN (Pasal 3 ayat (1)).");
  }

  lines.push("");
  lines.push("Catatan Pasal 6 ayat (2): Penghasilan Kena Pajak = Penghasilan Neto - PTKP (nominal PTKP dan tarif umum PPh tidak tercantum dalam PER-17/PJ/2015 pada sumber ini).");
  lines.push("");
  lines.push("Langkah lanjut:");
  lines.push("1. Tambah jenis usaha lain (Pasal 5)");
  lines.push("2. Kembali ke menu utama");
  lines.push("3. Selesai & keluar");
  return lines.join("\n");
}

function handleCalcMoreStep(session, norm) {
  if (isQuestionSentence(norm)) return null;
  if (norm === "1") {
    session.stepKey = "calc_bruto";
    var nextIdx = Array.isArray(session.stepData.items) ? session.stepData.items.length + 1 : 1;
    return getBrutoPrompt(nextIdx);
  }
  if (norm === "2") {
    session.stepKey = "menu";
    session.stepData = {};
    return buildMainMenu();
  }
  if (norm === "3" || norm === "selesai") {
    session.stepKey = null;
    session.stepData = {};
    return "Perhitungan NPPN selesai. Ketik *norma* kapan saja untuk membuka menu kembali.";
  }
  return "Pilihan tidak valid. Balas *1* (tambah jenis usaha), *2* (menu utama), atau *3* (keluar/batal).";
}

function isWizardTrigger(rawText) {
  var text = normalizeText(rawText);
  if (!text) return false;
  if (isQuestionSentence(text)) return false;
  for (var i = 0; i < specialMenu.triggerKeywords.length; i++) {
    if (text === specialMenu.triggerKeywords[i]) return true;
  }
  return /^(?:menu|mulai|buka|info|cek|hitung|kalkulator|tarif|panduan|wizard)\s+(?:norma|nppn|per[\s-]?17(?:\/pj\/2015)?)\b/.test(
    text
  );
}

function handleWizardStep(session, rawText) {
  if (!session || typeof session !== "object") {
    return null;
  }
  if (!session.stepData || typeof session.stepData !== "object") {
    session.stepData = {};
  }

  var input = typeof rawText === "string" ? rawText.trim() : "";
  var norm = normalizeText(input);

  if (!session.stepKey || session.stepKey === "start" || session.stepKey === "init") {
    session.stepKey = "menu";
    session.stepData = {};
    return buildMainMenu();
  }

  if (!norm) {
    return "Input kosong. Balas sesuai petunjuk, ketik *menu* untuk kembali, atau *batal* untuk keluar.";
  }

  if (isCancelCommand(norm)) {
    session.stepKey = null;
    session.stepData = {};
    return "Sesi menu *Norma Penghitungan Penghasilan Neto (NPPN)* diakhiri. Ketik *norma* kapan saja untuk memulai kembali.";
  }

  if (isMenuCommand(norm) || (norm === "0" && session.stepKey !== "calc_bruto" && session.stepKey !== "calc_rate")) {
    session.stepKey = "menu";
    session.stepData = {};
    return buildMainMenu();
  }

  switch (session.stepKey) {
    case "menu":
      if (isWizardTrigger(input)) return buildMainMenu();
      if (norm === "1") return getSyaratInfo();
      if (norm === "2") return getWilayahInfo();
      if (norm === "3") {
        session.stepKey = "check_deadline";
        return getDeadlinePrompt();
      }
      if (norm === "4") {
        session.stepKey = "lookup_klu";
        return getKluPrompt();
      }
      if (norm === "5") {
        session.stepKey = "calc_bruto";
        session.stepData = { items: [] };
        return getBrutoPrompt(1);
      }
      if (norm === "6") return getCaseStudyInfo();
      if (/^-?\d+(?:[.,]\d+)?$/.test(norm) || norm.length < 3) {
        return "Pilihan tidak valid. Balas angka *1-6*, tulis pertanyaan bebas, atau ketik *batal*/*keluar*.";
      }
      return null;

    case "check_deadline":
      return handleDeadlineStep(session, input, norm);

    case "lookup_klu":
      return handleLookupKluStep(input, norm);

    case "calc_bruto":
      return handleCalcBrutoStep(session, input, norm);

    case "calc_region":
      return handleCalcRegionStep(session, norm);

    case "calc_rate":
      return handleCalcRateStep(session, input, norm);

    case "calc_more":
      return handleCalcMoreStep(session, norm);

    default:
      session.stepKey = "menu";
      session.stepData = {};
      return buildMainMenu();
  }
}

module.exports = { specialMenu, isWizardTrigger, handleWizardStep };
