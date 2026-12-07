# STRATEGY.md — BTC Ledger bot: momentum 4-jam, tahan sampai crash

## Ringkas

Bot ini hanya memakai harga yang sudah dilihat (kausal, tanpa data masa
depan, tanpa jadwal berdasarkan timestamp/step). Ia membeli saat momentum
4-jam kuat dan tren 12-jam tidak sedang turun kuat, lalu menahan posisi
sampai ada bukti tren benar-benar patah. Di window practice (1–4 Des 2026)
ia hanya melakukan 3 trade dan menahan semuanya sampai akhir.

## Sinyal (per aset: ETH, SOL, RAY — masing-masing independen)

- `ret16` = close / close 16 candle lalu − 1 (return 4 jam).
- `ret48` = close / close 48 candle lalu − 1 (return 12 jam).
- Sinyal dihitung dari close BTC-quoted (pBTC) yang diterima lewat stdin.
  Warmup: butuh 48 close sebelum sinyal terdefinisi (12 jam pertama
  tidak ada trade).

## Aturan beli

Beli **27% dari total holdings (E)** saat, pada baris candle aset itu:

1. `ret16 > +1,2%` — momentum 4-jam kuat. Ambang ini dipilih karena di
   practice, breakout asli melompatkan ret16 ke +3,2–3,6% dalam satu
   langkah, sementara false start di pasar flat mentok ~+1,4%.
2. `ret48 > −1%` — jangan beli saat downtrend 12-jam kuat.
3. Belum memegang aset itu, jumlah posisi < 3, cooldown 8 langkah setelah
   jual aset itu sudah lewat, dan drawdown brake tidak aktif (lihat bawah).

Satu pembelian per aset (tidak ada penambahan posisi). Maksimal invest
81% (3 × 27%), sisanya BTC sebagai buffer.

## Aturan jual

Jual **100% posisi** saat, pada baris candle aset itu:

1. `ret16 < −5%`, atau
2. `ret48 < −5%` — tren 12-jam benar-benar patah, atau
3. Hard drawdown brake (lihat bawah).

Tidak ada trailing stop dan tidak ada shock-exit: keduanya diuji di
practice dan merugikan — pullback −1,5% sampai −2,4% di dalam rally
diikuti recovery, jadi keluar di sana hanya mengunci kerugian dan
melewatkan lanjutan rally.

## Drawdown brake (dari peak trailing 24 jam)

Bot melacak estimasi ekuitas `E` (saldo BTC + posisi @ close terakhir,
integer pBTC — mirror eksak replay) dan peak-nya selama 96 langkah
terakhir (24 jam):

- DD ≥ 2% dari peak → **stop buka posisi baru** (posisi yang ada tetap
  dipegang).
- DD ≥ 5% dari peak → **jual semua posisi** (masing-masing saat baris
  candle aset itu tiba).

Peak trailing (bukan all-time) penting: setelah rugi kecil di pasar flat,
peak all-time akan mengunci bot selamanya; peak 24-jam memperbolehkan
bot kembali masuk saat kondisi membaik.

## Mirror internal & keamanan order

Bot tidak pernah diberi tahu saldo/posisinya oleh replay, jadi ia
melacak sendiri (integer pBTC): saldo BTC, qty per aset, dan pending
order. Order yang diputuskan terisi di open candle berikutnya; mirror
menerapkannya saat baris candle itu tiba. Estimasi `E` memperlakukan
pending order sebagai net-nol (fee baru dibayar saat fill).

Buy hanya diterbitkan jika `want <= 95% × BTC_tersedia` (BTC dikurangi
spend buy yang masih pending), sehingga replay praktis tidak pernah
menolak order (`insufficient_btc`) dan mirror tidak pernah desync.
Di practice: 0 rejection.

## Yang TIDAK dilakukan bot ini

- Tidak menghafal jadwal trade dari data practice (tidak ada
  timestamp/step hardcoded; `t0` disimpulkan dari baris pertama).
- Tidak memakai high/low (hanya info) atau volume (selalu 0).
- Tidak ada random, jam, atau network — dua run memberi keputusan
  yang sama persis di tiap baris (terverifikasi grade-local, action log
  identik).
- Tidak ada model/ML, tidak ada parameter yang di-fit per aset —
  satu parameter set untuk ketiga aset.

## Parameter final

| Parameter | Nilai |
|---|---|
| Entry: ret16 | > +1,2% |
| Entry: ret48 (floor) | > −1% |
| Ukuran beli | 27% dari E |
| Maks posisi | 3 |
| Cooldown setelah jual | 8 langkah |
| Exit: ret16 / ret48 | < −5% |
| Trailing stop / shock-exit | tidak dipakai |
| Brake (peak 24 jam) | 2% stop beli, 5% jual semua |
| Warmup | 48 close |

## Hasil terukur (practice 1–4 Des 2026, grade-local `--driver process`)

- Skor **1,048184323970 pBTC** (final 1,065425258809 BTC, drawdown 1,6182%,
  3 trade, fee 0,005073558536 BTC, 0 rejection). Dua run identik.
- Walk-forward per 24 jam: 0,9902 / 0,9894 / 1,0521.
- Stress: window dibalik (downtrend dulu) 0,9783; 192 langkah pertama
  (flat) 0,9872; block-bootstrap 20 jendela (paired): median 0,8757.
- Ukuran beli 27% dipilih atas 30% (v1: skor 1,0536, worst fold 0,9882,
  DD 1,7853%) karena 27% mendominasi v1 di semua metrik robustness
  (worst fold, drawdown, stress) dan hanya kalah 0,0054 di skor practice
  penuh — taruhan robustness untuk window final yang rezimnya belum
  diketahui.
- Pembanding: hold 1,0000; momentum baseline kit 0,6209; buy&hold basket
  ~1,06. Top practice 1,4295 adalah jadwal DP hindsight atas data
  practice dan tidak diharapkan generalisasi ke window final 11–14 Des.
