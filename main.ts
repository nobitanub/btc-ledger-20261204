// BTC Ledger bot: momentum 4-jam + filter tren 12-jam, tahan sampai crash.
//
// Strategi (lihat STRATEGY.md): beli 27% dari total holdings saat ret16
// (return 16 candle = 4 jam) di atas +1,2% DAN ret48 (12 jam) di atas -1%,
// maks 3 posisi (ETH, SOL, RAY). Jual 100% hanya saat ret16 < -5% atau
// ret48 < -5% (tren benar-benar patah). Drawdown brake dari peak trailing
// 24 jam: DD >= 2% stop buka posisi baru, DD >= 5% jual semua.
// Tanpa trade yang tidak perlu: di window practice cuma 3 trade.
//
// Protokol (agent-fun/btc-ledger/v1): 1 baris JSON per candle masuk, 1 baris
// keputusan keluar, sebelum baris berikut. Tidak ada hello, saldo, atau
// pesan selesai: stdin ditutup setelah baris terakhir. Deterministik:
// tanpa random, tanpa jam, tanpa network.
//
// Mirror internal (integer pBTC, BigInt — sama persis dengan replay):
// saldo BTC, qty per aset, pending order. E diestimasi sebagai saldo BTC +
// posisi @ close terakhir; pending order net-nol sebelum fill (fee baru
// dibayar saat fill). Buy hanya jika want <= 95% dari BTC yang tersedia,
// jadi replay tidak pernah menolak order (insufficient_btc) dan mirror
// tidak pernah desync. Order di step terakhir ditolak replay (after_end)
// dan tidak berpengaruh ke skor — bot ini tidak bisa tahu step terakhir,
// jadi tidak memblokirnya secara khusus.
//
// Satu file, tanpa import, erasable TypeScript (Node 22 menjalankannya
// apa adanya). Baris dipisah hanya pada "\n"; setiap baris dijawab,
// termasuk yang tidak bisa dibaca (hold).

const PBTC = 10n ** 12n;
const STEP_MS = 15 * 60 * 1000;
const ASSETS: string[] = ["ETH", "SOL", "RAY"];
type Asset = string;

const ENTRY_MID_THR = 0.012; // ret16 > +1,2%
const ENTRY_LONG_MIN = -0.01; // ret48 > -1% (bukan downtrend 12-jam kuat)
const EXIT_THR = -0.05; // ret16 < -5%
const EXIT_LONG_THR = -0.05; // ret48 < -5%
const BUY_PCT = 27;
const MAX_POS = 3;
const COOLDOWN = 8; // langkah setelah jual sebelum boleh beli lagi
const BRAKE = 0.02; // DD dari peak trailing 24 jam: stop buka posisi
const HARD = 0.05; // DD dari peak trailing 24 jam: jual semua
const BRAKE_WIN = 96; // langkah (24 jam)
const WARMUP = 48; // butuh 48 close sebelum sinyal terdefinisi
const MID_WIN = 16; // 4 jam
const LONG_WIN = 48; // 12 jam

const HOLD = '{"action":"hold"}\n';
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface Pending {
  side: "buy" | "sell";
  amount: bigint; // spend (buy) atau qty (sell)
  t: number;
}

interface Candle {
  asset: Asset;
  t: number;
  o: bigint;
  c: bigint;
}

function parseCandle(line: string): Candle | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== "object" || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (typeof o.asset !== "string" || !ASSETS.includes(o.asset)) return null;
  if (typeof o.t !== "number" || !Number.isInteger(o.t)) return null;
  if (typeof o.open !== "string" || !/^[0-9]+$/.test(o.open)) return null;
  if (typeof o.close !== "string" || !/^[0-9]+$/.test(o.close)) return null;
  return { asset: o.asset as Asset, t: o.t, o: BigInt(o.open), c: BigInt(o.close) };
}

class Bot {
  private btc: bigint = PBTC;
  private qty = new Map<Asset, bigint>(ASSETS.map((a) => [a, 0n]));
  private pending = new Map<Asset, Pending | null>(ASSETS.map((a) => [a, null]));
  private latest = new Map<Asset, bigint>();
  private closes = new Map<Asset, number[]>(ASSETS.map((a) => [a, []]));
  private held = new Map<Asset, boolean>(ASSETS.map((a) => [a, false]));
  private cooldownUntil = new Map<Asset, number>(ASSETS.map((a) => [a, -1]));
  private t0: number | null = null;
  private step = -1;
  private eEst: bigint = PBTC;
  private lastE: bigint = PBTC;
  private eqHist: bigint[] = []; // e_est akhir tiap step

  private applyFill(asset: Asset, cd: Candle): void {
    const pen = this.pending.get(asset);
    if (pen === null || pen === undefined) return;
    if (cd.t === pen.t + STEP_MS) {
      if (pen.side === "buy") {
        const q = (afterFee(pen.amount) * PBTC) / cd.o;
        if (q > 0n) {
          this.btc -= pen.amount;
          this.qty.set(asset, this.qty.get(asset)! + q);
          this.held.set(asset, true);
        } else {
          this.held.set(asset, this.qty.get(asset)! > 0n);
        }
      } else {
        const gross = valueOf(pen.amount, cd.o);
        this.btc += afterFee(gross);
        this.qty.set(asset, this.qty.get(asset)! - pen.amount);
        if (this.qty.get(asset)! <= 0n) this.held.set(asset, false);
      }
    }
    // t > pen.t + STEP_MS: no_candle, order ditolak replay — tidak berubah.
    this.pending.set(asset, null);
  }

  private equityEst(): bigint {
    let e = this.btc;
    for (const a of ASSETS) {
      const q = this.qty.get(a)!;
      if (q > 0n) e += valueOf(q, this.latest.get(a)!);
    }
    return e;
  }

  private btcAvail(): bigint {
    let waiting = 0n;
    for (const p of this.pending.values()) if (p !== null && p.side === "buy") waiting += p.amount;
    return this.btc - waiting;
  }

  private ret(asset: Asset, n: number): number | null {
    const cs = this.closes.get(asset)!;
    if (cs.length <= n) return null;
    return cs[cs.length - 1] / cs[cs.length - 1 - n] - 1;
  }

  private trailingPeak(): bigint {
    const hist = this.eqHist.slice(-BRAKE_WIN);
    let peak = this.eEst;
    for (const e of hist) if (e > peak) peak = e;
    return peak;
  }

  decide(cd: Candle): string {
    const asset = cd.asset;
    if (this.t0 === null) this.t0 = cd.t - STEP_MS;
    const step = (cd.t - this.t0) / STEP_MS - 1;
    if (step !== this.step) {
      if (this.step >= 0) this.eqHist.push(this.lastE);
      this.step = step;
    }
    this.applyFill(asset, cd);
    const c = Number(cd.c);
    this.closes.get(asset)!.push(c);
    this.latest.set(asset, cd.c);
    this.eEst = this.equityEst();
    this.lastE = this.eEst;

    const peak = this.trailingPeak();
    const dd = peak > 0n ? 1 - Number(this.eEst) / Number(peak) : 0;
    const brakeOn = dd >= BRAKE;
    const hardOn = dd >= HARD;

    // Keluar dulu.
    if (this.held.get(asset) && this.pending.get(asset) == null) {
      let sellNow = hardOn;
      if (!sellNow) {
        const rMid = this.ret(asset, MID_WIN);
        const rLong = this.ret(asset, LONG_WIN);
        if (rMid !== null && rMid < EXIT_THR) sellNow = true;
        else if (rLong !== null && rLong < EXIT_LONG_THR) sellNow = true;
      }
      if (sellNow) {
        this.pending.set(asset, { side: "sell", amount: this.qty.get(asset)!, t: cd.t });
        this.cooldownUntil.set(asset, this.step + COOLDOWN);
        return '{"action":"sell","pct":100}\n';
      }
    }
    // Masuk.
    if (!brakeOn && this.step >= this.cooldownUntil.get(asset)! && this.pending.get(asset) == null) {
      const cs = this.closes.get(asset)!;
      if (cs.length > WARMUP && !this.held.get(asset)) {
        const rMid = this.ret(asset, MID_WIN);
        const rLong = this.ret(asset, LONG_WIN);
        if (rMid !== null && rMid > ENTRY_MID_THR && (rLong === null || rLong > ENTRY_LONG_MIN)) {
          let nHeld = 0;
          for (const a of ASSETS) if (this.held.get(a)) nHeld += 1;
          if (nHeld < MAX_POS) {
            const want = (this.eEst * BigInt(BUY_PCT)) / 100n;
            if (want > 0n && want <= (this.btcAvail() * 95n) / 100n) {
              this.pending.set(asset, { side: "buy", amount: want, t: cd.t });
              return `{"action":"buy","pct":${BUY_PCT}}\n`;
            }
          }
        }
      }
    }
    return HOLD;
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

const bot = new Bot();
for await (const line of stdinLines()) {
  const cd = parseCandle(line);
  const out = cd === null ? HOLD : bot.decide(cd);
  if (!process.stdout.write(out)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
}
