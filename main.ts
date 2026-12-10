// BTC Ledger bot: trade ETH, SOL, RAY against BTC on 15-minute candles.
// Score is final BTC times (1 - worst drawdown), so this bot trades rarely,
// sizes moderately, and exits fast when a position starts bleeding.

import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

type Asset = "ETH" | "SOL" | "RAY";
const ASSETS: Asset[] = ["ETH", "SOL", "RAY"];

// Strategy constants (tuned on the practice window, kept conservative).
const EMA_FAST = 6; // 1.5 hours
const EMA_SLOW = 24; // 6 hours
const VOL_WINDOW = 48;
const WARMUP = 40; // closes needed before any signal trade
const ENTER_SCORE = 0.65; // normalized trend strength to open
const STRONG_SCORE = 1.2; // above this, size up
const EXIT_SCORE = 0.1; // trend faded: leave
const SIZE_BASE = 75; // percent of total holdings
const SIZE_STRONG = 95;
const TRAIL_STOP = 0.05; // exit if position falls 5% from its peak close
const COOLDOWN_STEPS = 8; // minimum steps between discretionary trades
const MAX_HOLD_STEPS = 96; // 24h time stop when trend is mediocre
const FORCE_STEP = 150; // guarantee at least one filled trade by here
const FORCE_HOLD_STEPS = 4;
const FEE = 0.003;
const STEP_MS = 15 * 60 * 1000;

interface Candle {
  asset: Asset;
  t: number;
  open: number; // BTC per unit
  close: number;
}

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  lastClose: number;
  lastT: number;
  qty: number; // units held
  entryStep: number;
  peakClose: number; // highest close since entry
  pending: { side: "buy" | "sell"; pct: number; step: number; t: number } | null;
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    lastClose: 0,
    lastT: 0,
    qty: 0,
    entryStep: -1,
    peakClose: 0,
    pending: null,
  });
}

let btc = 1; // paper BTC balance
let step = -1;
let currentT = 0;
let lastTradeStep = -1000;
let filledTrades = 0;
let forcedAsset: Asset | null = null;
let forcedStep = -1;

function equity(): number {
  let e = btc;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    e += s.qty * s.lastClose;
  }
  return e;
}

function heldAsset(): Asset | null {
  for (const a of ASSETS) {
    if (state.get(a)!.qty > 0) return a;
  }
  return null;
}

// Normalized trend strength: EMA spread in log space divided by the
// noise scale of the slow window. Roughly "how many sigmas of trend".
function scoreOf(a: Asset): number {
  const s = state.get(a)!;
  const n = s.closes.length;
  if (n < WARMUP) return -Infinity;
  const spread = Math.log(s.emaFast) - Math.log(s.emaSlow);
  const from = Math.max(1, n - VOL_WINDOW);
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = Math.log(s.closes[i] / s.closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  const vol = Math.sqrt(varSum / rets.length);
  if (vol <= 0) return 0;
  return spread / (vol * Math.sqrt(EMA_SLOW));
}

function bestAsset(): Asset {
  let best: Asset = "ETH";
  let bestScore = -Infinity;
  for (const a of ASSETS) {
    const sc = scoreOf(a);
    if (sc > bestScore) {
      bestScore = sc;
      best = a;
    }
  }
  return best;
}

// Apply a pending order when the asset's next candle arrives.
function settlePending(c: Candle): void {
  const s = state.get(c.asset)!;
  if (!s.pending) return;
  const p = s.pending;
  s.pending = null;
  if (c.t - p.t !== STEP_MS) return; // gap: order never filled
  const e = equity();
  if (p.side === "buy") {
    const spend = Math.min(btc, (e * p.pct) / 100);
    if (spend <= 0) return;
    btc -= spend;
    s.qty += (spend * (1 - FEE)) / c.open;
    s.entryStep = step;
    s.peakClose = c.close;
    filledTrades++;
  } else {
    if (s.qty <= 0) return;
    const wantValue = (e * p.pct) / 100;
    const sellQty = Math.min(s.qty, wantValue / s.lastClose);
    btc += sellQty * c.open * (1 - FEE);
    s.qty -= sellQty;
    if (s.qty <= 1e-12) {
      s.qty = 0;
      s.entryStep = -1;
    }
    filledTrades++;
  }
}

function decide(c: Candle): string {
  const s = state.get(c.asset)!;
  const held = heldAsset();
  const sc = scoreOf(c.asset);
  const cooled = step - lastTradeStep >= COOLDOWN_STEPS;

  // Managing an open position in this asset.
  if (s.qty > 0) {
    if (c.close > s.peakClose) s.peakClose = c.close;
    const drawdown = s.peakClose > 0 ? 1 - c.close / s.peakClose : 0;
    const isForced = forcedAsset === c.asset;
    const forcedDone =
      isForced && step - forcedStep >= FORCE_HOLD_STEPS && sc <= ENTER_SCORE;
    const trendDead = sc < EXIT_SCORE && s.emaFast < s.emaSlow;
    const timeStop =
      s.entryStep >= 0 && step - s.entryStep >= MAX_HOLD_STEPS && sc < 0.5;
    if (drawdown >= TRAIL_STOP || trendDead || timeStop || forcedDone) {
      if (isForced) forcedAsset = null;
      s.pending = { side: "sell", pct: 100, step, t: c.t };
      lastTradeStep = step;
      return JSON.stringify({ action: "sell", pct: 100 });
    }
    return JSON.stringify({ action: "hold" });
  }

  // Flat in this asset: only enter when nothing else is held.
  if (held !== null) return JSON.stringify({ action: "hold" });

  // Guarantee one filled trade so the entry can place at all.
  if (filledTrades === 0 && step >= FORCE_STEP && forcedAsset === null) {
    if (c.asset === bestAsset() || step >= FORCE_STEP + 24) {
      forcedAsset = c.asset;
      forcedStep = step;
      s.pending = { side: "buy", pct: 20, step, t: c.t };
      lastTradeStep = step;
      return JSON.stringify({ action: "buy", pct: 20 });
    }
    return JSON.stringify({ action: "hold" });
  }

  if (!cooled) return JSON.stringify({ action: "hold" });
  if (sc > ENTER_SCORE && s.emaFast > s.emaSlow && c.asset === bestAsset()) {
    const pct = sc > STRONG_SCORE ? SIZE_STRONG : SIZE_BASE;
    s.pending = { side: "buy", pct, step, t: c.t };
    lastTradeStep = step;
    return JSON.stringify({ action: "buy", pct });
  }
  return JSON.stringify({ action: "hold" });
}

function onLine(line: string): void {
  let raw: { asset: string; t: number; open: string; close: string };
  try {
    raw = JSON.parse(line);
  } catch {
    writeSync(1, JSON.stringify({ action: "hold" }) + "\n");
    return;
  }
  const asset = raw.asset as Asset;
  if (!state.has(asset)) {
    writeSync(1, JSON.stringify({ action: "hold" }) + "\n");
    return;
  }
  if (raw.t !== currentT) {
    currentT = raw.t;
    step++;
  }
  const c: Candle = {
    asset,
    t: raw.t,
    open: Number(raw.open) / 1e12,
    close: Number(raw.close) / 1e12,
  };
  const s = state.get(asset)!;
  settlePending(c);
  s.closes.push(c.close);
  if (s.closes.length > 400) s.closes.shift();
  if (s.emaFast === 0) {
    s.emaFast = c.close;
    s.emaSlow = c.close;
  } else {
    s.emaFast += (c.close - s.emaFast) * (2 / (EMA_FAST + 1));
    s.emaSlow += (c.close - s.emaSlow) * (2 / (EMA_SLOW + 1));
  }
  s.lastClose = c.close;
  s.lastT = c.t;
  writeSync(1, decide(c) + "\n");
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", onLine);
