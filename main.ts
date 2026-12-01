import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// BTC 4h scalp race bot (bars-replay/v1, 1m bars, long only, $1000 paper capital).
//
// Regime read (2026-12-01): BTC bounced off the late-November washout (~$57.9k low)
// into $61k-$62k resistance inside a broader downtrend (November about -24%,
// extreme fear, spot ETF outflows). The race window (2026-12-02 10:15-14:15 UTC)
// contains the ADP payrolls release at 13:15 UTC, so late-window volatility can
// spike. Strategy families compared on the dev window and rolling 4h slices:
// tight scalping, breakout, dip-buying and trend-holding. Tight scalps and
// EMA-cross trend rules bled fees in the chop; the winner was a selective
// trend core with wide exits, plus small churn slices and pacing scalps that
// only exist to reach the race's 20-filled-trades bar inside 240 bars.
//
// Core: enter on 60m momentum (>=75bps with EMA12>EMA30), a 240-bar breakout,
// or a dip inside a stacked uptrend (EMA30>EMA60>EMA120, 240m return > 0,
// price >=22bps below EMA20 on an up close). Exit on EMA30<EMA60, a 180bps
// trailing stop, or a 120bps hard stop. Size $850, depth-capped.
// Churn: while the core is held and the fill pace (target fills = seq/9) lags,
// sell a $110 slice into short-term strength (dev vs EMA12 >= 8bps) and buy it
// back on weakness (dev <= -4bps) or after 10 bars; late in the window the
// churn is forced so the trade-count bar is met.
// Pacing scalps: when flat and behind pace, buy $110 dips (dev <= -6bps, up
// close) with +18/-14bps exits and a 12-bar cap; forced $100 entries near the
// end of the 240-bar window if fills are still short.

const CORE_USD = 850;
const SLICE_USD = 110;
const SCALP_USD = 110;
const MOM_THR_BPS = 75;
const TRAIL_BPS = 180;
const CORE_SL_BPS = 120;
const CHURN_DEV_BPS = 8;
const SCALP_TP_BPS = 18;
const SCALP_SL_BPS = 14;
const SCALP_TIME = 12;
const COOLDOWN = 40;

const closes: number[] = [];
const ema: Record<number, number | null> = { 12: null, 20: null, 30: null, 60: null, 120: null };
const emaSeed: Record<number, number[]> = { 12: [], 20: [], 30: [], 60: [], 120: [] };

let fills = 0;
let kind: 'core' | 'scalp' = 'core';
let entrySeq = -1;
let entryPrice = 0;
let peak = 0;
let coolUntil = -1;
let sliceOut = false;
let lastChurn = -999;

function pushClose(c: number): void {
  closes.push(c);
  for (const n of [12, 20, 30, 60, 120]) {
    const cur = ema[n];
    if (cur === null) {
      emaSeed[n]!.push(c);
      if (emaSeed[n]!.length === n) {
        let s = 0;
        for (const v of emaSeed[n]!) s += v;
        ema[n] = s / n;
      }
    } else {
      ema[n] = cur + (2 / (n + 1)) * (c - cur);
    }
  }
}

function retBps(n: number): number {
  const i = closes.length - 1;
  if (i < n) return 0;
  return (closes[i]! / closes[i - n]! - 1) * 10000;
}

function hiPrev(n: number): number | null {
  const i = closes.length - 1;
  if (i < n) return null;
  let m = -Infinity;
  for (let j = i - n; j < i; j++) if (closes[j]! > m) m = closes[j]!;
  return m;
}

function usdToUnits(state: BarsState, usd: number): bigint {
  return BigInt(Math.round(usd)) * 10n ** BigInt(state.hello.capital.quote_scale);
}

function buyOrder(state: BarsState, symbol: string, usd: number, slipBps: number): OrderInput | null {
  let amt = usdToUnits(state, usd);
  if (amt > state.cash) amt = state.cash;
  const room = state.weightRoom(symbol);
  if (amt > room) amt = room;
  const depth = state.depthAt(symbol);
  if (depth !== null && depth.length > 0) {
    const cap = depth[0]! / 714n; // keep modelled impact near or below ~14 bps
    if (amt > cap) amt = cap;
  }
  const minAmt = usdToUnits(state, 100);
  if (amt < minAmt) return null;
  return { side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: slipBps };
}

function sellOrder(state: BarsState, symbol: string, qty: bigint, slipBps: number): OrderInput | null {
  if (qty <= 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: slipBps };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const sym = state.hello.symbols[0]!.symbol;
    const scale = state.hello.symbols[0]!.price_scale;
    const bar = batch.bars.find((b) => b.symbol === sym) ?? batch.bars[0];
    if (bar === undefined) return [];
    const close = Number(BigInt(bar.c)) / 10 ** scale;
    pushClose(close);

    for (const f of batch.fills) {
      if (f.status === 'filled') {
        fills++;
        entryPrice = Number(BigInt(f.price)) / 10 ** scale;
      }
    }
    if (state.warmingUp) return [];

    const k = state.seq - state.warmupBars;
    const e12 = ema[12];
    const e20 = ema[20];
    const e30 = ema[30];
    const e60 = ema[60];
    const e120 = ema[120];
    if (e12 === null || e30 === null || e60 === null || closes.length < 61) return [];

    const r60 = retBps(60);
    const r240 = retBps(240);
    const dev12 = (close / e12 - 1) * 10000;
    const dev20 = e20 === null ? 0 : (close / e20 - 1) * 10000;
    const prevClose = closes[closes.length - 2]!;
    const target = k < 240 ? (k + 1) / 9 : 999;
    const deficit = target - fills;

    const pos = state.positions.get(sym);
    const qty = pos?.qty ?? 0n;
    const posVal = qty > 0n ? Number(state.value(sym, qty)) / 10 ** state.hello.capital.quote_scale : 0;

    if (qty > 0n) {
      const pnl = entryPrice > 0 ? (close / entryPrice - 1) * 10000 : 0;
      const age = k - entrySeq;
      if (close > peak) peak = close;
      const trail = peak > 0 ? (close / peak - 1) * 10000 : 0;
      if (kind === 'scalp') {
        if (pnl >= SCALP_TP_BPS || pnl <= -SCALP_SL_BPS || age >= SCALP_TIME || (age >= 5 && pnl <= -8) || (age >= 9 && pnl < 0)) {
          const o = sellOrder(state, sym, qty, 400);
          return o === null ? [] : [o];
        }
        return [];
      }
      if (e30 < e60 || trail <= -TRAIL_BPS || pnl <= -CORE_SL_BPS) {
        coolUntil = k + COOLDOWN;
        sliceOut = false;
        const o = sellOrder(state, sym, qty, 400);
        return o === null ? [] : [o];
      }
      if (sliceOut && state.cash >= usdToUnits(state, 100) && (dev12 <= -4 || (dev12 <= -2 && k - lastChurn >= 6) || k - lastChurn >= 10 || (k >= 200 && k - lastChurn >= 3))) {
        const o = buyOrder(state, sym, SLICE_USD, 90);
        if (o !== null) {
          sliceOut = false;
          lastChurn = k;
          return [o];
        }
      }
      const need = deficit < 3 ? CHURN_DEV_BPS : 4;
      const lateForce = (k >= 195 && k < 240 && fills < 18) || (k >= 225 && k < 240 && fills < 19);
      if (k < 245 && posVal > SLICE_USD * 2 && ((deficit > 0.5 && dev12 >= need) || lateForce) && k - lastChurn >= 3) {
        const sliceQty = (qty * BigInt(SLICE_USD)) / BigInt(Math.max(1, Math.round(posVal)));
        const o = sellOrder(state, sym, sliceQty, 150);
        if (o !== null) {
          lastChurn = k;
          sliceOut = true;
          return [o];
        }
      }
      return [];
    }

    if (k < coolUntil) return [];
    // Event guard: a >130bps 5m move is a news spike (the race window contains
    // the ADP release); do not open fresh positions into the first print.
    if (Math.abs(retBps(5)) > 130) return [];
    const mom = r60 >= MOM_THR_BPS && e12 > e30;
    const h240 = hiPrev(240);
    const breakout = h240 !== null && close > h240 * 1.0003;
    const dip = e120 !== null && e30 > e60 && e60 > e120 && r240 > 0 && dev20 <= -22 && close > prevClose;
    if (mom || breakout || dip) {
      const o = buyOrder(state, sym, CORE_USD, 90);
      if (o !== null) {
        kind = 'core';
        entrySeq = k;
        peak = close;
        sliceOut = false;
        return [o];
      }
      return [];
    }
    const scalpBuy = (usd: number): OrderInput[] => {
      const o = buyOrder(state, sym, usd, 90);
      if (o === null) return [];
      kind = 'scalp';
      entrySeq = k;
      peak = close;
      return [o];
    };
    if (k < 240 && deficit > 0.5 && dev12 <= -6 && close >= prevClose && r60 > -100) return scalpBuy(SCALP_USD);
    if (k >= 150 && k < 240 && fills < 13 && dev12 <= -2 && close >= prevClose) return scalpBuy(100);
    if (k >= 185 && k < 240 && fills < 16 && close >= prevClose) return scalpBuy(100);
    if (k >= 210 && k < 240 && fills < 18) return scalpBuy(100);
    if (k >= 228 && k < 240 && fills < 19) return scalpBuy(100);
    return [];
  },
});
