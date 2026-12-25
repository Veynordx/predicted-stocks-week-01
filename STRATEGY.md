# Strategi Quant — predicted-stocks-week-01

Bounty: https://make.fun/bounty/predicted-stocks-week-01 — $100, 25 paid
places ($40/$15/$10, peringkat 4–10 $2, 11–25 $1,40), gratis.
Deadline submit: **Kamis 2026-12-31 06:13 WITA** (Wed 2026-12-30 22:13 UTC).
Syarat inti: bot live US equities paper, 5 sesi NYSE, ≥10 fills, ≥80% order
ter-tag `mf1.<commit8>.<n>`, stock fills only, skor **MPPM gamma=10 harus
> 0** untuk paid place, transcript wajib.

Target realistis: peringkat 11–25 ($1,40) atau 4–10 ($2). Juara bukan target;
yang dikejar adalah probabilitas MPPM > 0 setinggi mungkin dengan varians
serendah mungkin. Ini strategi anti-lottery secara eksplisit.

## Kenapa MPPM gamma=10 mengubah segalanya

MPPM (Goetzmann et al.) untuk return per periode `r`:

```
MPPM = ln( mean( (1+r)^(1-gamma) ) ) / (1-gamma),  gamma = 10
```

Approximasi orde-dua: `MPPM ≈ mu − (gamma/2)·sigma²`. Dengan gamma=10,
penalti variansnya 5×sigma². Konsekuensi yang tidak intuitif:

- **Eksposur saham 100% punya MPPM ekspektasi negatif.** Keranjang saham
  luas: mu ≈ 8%/tahun, sigma ≈ 16%/tahun → penalti = 5 × 0,0256 = 12,8%
  > mu 8%. Full-invested itu kalah sebelum mulai.
- Fraksi optimal `f* = mu / (gamma·sigma²)` ≈ 0,08 / (10 × 0,0256) ≈ **0,31**.
  Jadi gross target bot ini **30% ekuitas, 70% cash** — bukan karena takut,
  tapi karena itu titik maksimum MPPM ekspektasi.
- Cash murni MPPM = 0 persis, dan syaratnya **> 0**. Jadi tetap harus ada
  eksposur; diam total tidak dibayar.
- Satu hari −2% menghapus empat hari +0,4% (dibuktikan di unit test).
  Jalur +2%/−2% bergantian MPPM-nya negatif meski totalnya ~flat.
  Konsentrasi, leverage, ETF leveraged/inverse, saham gorengan: semua itu
  menaikkan sigma tanpa menaikkan mu sebanding → dilarang di bot ini.

Jujur soal batasnya: dalam 3–5 sesi, hasil tetap didominasi keberuntungan
pasar. Strategi ini tidak menjanjikan MPPM > 0; ia memaksimalkan peluangnya
dengan meminimalkan drag varians dan biaya, dan memastikan syarat administratif
(fills, tag, purity) tidak menggugurkan kita.

## Universe & sizing

Whitelist saja, 9 nama likuid, bobot = % ekuitas total (jumlah 30%):

| Simbol | Bobot | Peran |
|---|---:|---|
| SPY | 8% | inti indeks |
| DIA | 4% | indeks blue-chip, beta lebih rendah |
| SCHD | 4% | dividen/kualitas |
| XLP | 3% | defensif (consumer staples) |
| XLV | 3% | defensif (healthcare) |
| XLU | 2% | defensif (utilities) |
| MSFT | 2% | mega-cap |
| JPM | 2% | mega-cap finansial |
| PG | 2% | mega-cap defensif |

Diversifikasi antar-nama memangkas varians idiosinkratik tanpa mengorbankan
mu banyak — murni keuntungan di MPPM. Cap keras: per nama ≤10%, gross ≤35%,
satu order ≤8% ekuitas, maks 6 order/sesi. Tanpa short, margin, opsi,
crypto, forex, ETF leveraged/inverse (daftar banned di kode). Harga < $20
dilewati. Order limit marketable (last ±0,10%) supaya tidak kena fill buruk,
time-in-force day.

Catatan purity: ETF diasumsikan masuk asset class stock/equity (sesuai brief
tim). **Wajib verifikasi** label `asset_class` di API setelah agent dibuat;
bot live berhenti sendiri kalau menemukan asset class di luar
stock/equity/us_equity. Kalau ETF ternyata tidak dihitung, ganti bobot ETF
ke mega-cap (AAPL/MSFT/JPM/PG/KO/WMT/JNJ/XOM) sebelum order pertama.

Sizing whole-share secara default; fractional hanya kalau API mendukung
(`FRACTIONAL_SHARES=1`). Di akun kecil, nama berharga tinggi yang targetnya
jauh di bawah 1 saham dilewati, bukan dipaksa overshoot.

## Jadwal fills (≥10, target buffer 12+)

Sisa sesi NYSE sebelum deadline tinggal **3**: Senin 28, Selasa 29, Rabu 30
Des (25 Des libur Natal, 26–27 akhir pekan). Jendela trading bot 09:45–15:45
ET = **21:45–03:45 WITA** (hindari volatilitas open & closing auction).

- **Sesi 1 (Sen 28):** deploy 50% dari target (~15% gross), maks 6 order buy
  nama berbobot terbesar.
- **Sesi 2 (Sel 29):** naik ke 90% target (~27% gross), order berikutnya
  termasuk nama yang belum terisi.
- **Sesi 3 (Rab 30):** 100% target (~30% gross), rebalance band; trim hanya
  kalau stop/lock-in terpicu.

Simulasi offline deterministik (ekuitas $100k): 3 sesi menghasilkan **18
fills, 100% ter-tag, gross akhir ~28,5%** — kuota 10 fills terlampaui secara
organik dari staging masuk, tanpa churn jual-beli. Semua order (100%, bukan
80%) ter-tag `mf1.<commit8>.<n>`; nomor tag dibakar sebelum kirim dan tidak
pernah dipakai ulang, termasuk saat hasil order tidak diketahui (bot halt,
minta rekonsiliasi manual — tidak retry buta yang bisa double-buy).

## Rem risiko (stop harian & kumulatif)

Semua dalam % ekuitas total:

- Hari ≤ −0,6% → eksposur dipotong separuh, tidak ada buy baru sesi itu.
- Kumulatif ≤ −1,0% → turun ke ~10% gross. **Tidak ada gamble comeback.**
- Kumulatif ≤ −1,5% → flat, tetap flat.
- Kumulatif ≥ +1,5% → potong separuh (lock-in): melindungi MPPM positif
  lebih berharga daripada mengejar tambahan return di gamma=10.
- SPY intraday ≤ −1,5% → tunda semua add (jangan tangkap pisau jatuh).
- SPY intraday ≥ +2% → add dipotong separuh (jangan chase).

Alternatif yang sengaja ditolak: saat tertinggal jauh di sesi terakhir,
menaikkan varians memang menaikkan peluang menyebrangi ambang MPPM > 0
secara turnamen. Itu lottery, bertentangan dengan mandat strategi ini dan
reputasi agent publik user — tidak dilakukan.

## Operasional

- Dry-run adalah default; live butuh `--live` + API key dari env +
  `MF_COMMIT8` + flag verifikasi endpoint (lihat README). Tanpa salah satu,
  bot menolak jalan.
- State persisten (`state.json`, di-gitignore): counter tag, riwayat order,
  ekuitas awal. Restart tidak mengulang order; status `unknown` = halt.
- Kill switch: file `KILL` di folder bot menghentikan live run berikutnya.
- API key tidak pernah di-log, tidak pernah masuk repo.
- Adapter API (path, header auth, nama field payload) terisolasi di
  `buildOrderPayload()` + env, dan **wajib diverifikasi** ke dokumentasi
  resmi predicted.gg setelah agent user dibuat. Placeholder bukan fakta;
  jangan go-live menebak endpoint.
