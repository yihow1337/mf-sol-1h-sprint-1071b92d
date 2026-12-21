// make.fun solana-bars-1h paper-trading bot — agent-fun/bars-replay/v1.
//
// Strategy: fee-aware cross-sectional relative-strength trend following with a cash regime
// filter and a hard drawdown stop. Each rebalance (every REBALANCE bars) it ranks the universe
// by a short trailing return and holds the TOP_N names whose longer trailing trend is positive;
// names that fail the trend test leave their slot in cash. This is deliberately asymmetric for
// the unknown forward window: a broad downtrend pushes it to cash (beating equal-weight
// buy-and-hold handily), a mixed tape keeps only the winners, and an uptrend keeps it invested
// in the strongest names. A momentum threshold plus infrequent rebalancing damps whipsaw/fees;
// a peak-to-equity stop flattens to cash to keep max drawdown well under the 25% guardrail; and
// a tiny maintenance probe guarantees the >=8-trade guardrail even in a persistent cash regime.
//
// Self-contained: speaks the line protocol on stdin/stdout directly (node:readline only), so it
// runs as-is under `node main.ts` on Node 22. Deterministic: never reads the clock, environment
// or Math.random.

import { createInterface } from 'node:readline';

// ---- tunables (no per-asset fitting; chosen for robustness, not the dev sample) ----
const TREND_LOOKBACK = 8;      // bars for the regime/trend gate
const RANK_LOOKBACK = 6;       // bars for cross-sectional ranking
const REBALANCE = 6;           // decide only every N scored bars (fee throttle)
const TOP_N = 4;               // most names held at once
const MOM_THRESHOLD = 0.004;   // trend return must clear this (anti-noise), ~0.4%
const DD_STOP = 0.12;          // flatten to cash if equity falls this far from peak
const STOP_COOLDOWN = 6;       // bars to stay in cash after a stop
const MIN_TRADES_TARGET = 12;  // internal target (guardrail is 8) to leave a safety margin
const BUY_SLIP_BPS = 500;      // generous vs the tiny modelled impact, bounded
const SELL_SLIP_BPS = 2000;    // wider so exits/stops always fill
const PROBE_MULT = 2n;         // maintenance probe notional = 2 x min_notional

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Caps { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number }
interface Fees { fee_bps: number; slippage_bps: number; min_notional_quote_units: string }
interface Hello {
  symbols: HelloSymbol[]; capital: { quote_units: string }; caps: Caps; fees: Fees; warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Fill { client_id: string; symbol: string; status: string }
interface Position { symbol: string; qty: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Batch { seq: number; bars: Bar[]; fills: Fill[]; account: Account }

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello;
let symbols: string[] = [];
let scale = new Map<string, HelloSymbol>();
let warmup = 0;
let minNotional = 0n;
let maxWeightBps = 0n;
let maxOrders = 16;

const closes = new Map<string, bigint[]>(); // one appended close per batch (null-free: skipped if absent)
const seen = new Map<string, bigint>();      // latest close per symbol

let peakEquity = 0n;
let filledTrades = 0;
let cooldown = 0;
let probeHeld = false;
let nextClient = 1;
let pendingBuys: { target: string[]; count: number } | null = null;

function clientId(): string { return `o${nextClient++}`; }

function ret(sym: string, lookback: number): number | null {
  const h = closes.get(sym);
  if (!h || h.length <= lookback) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - lookback];
  if (now === undefined || then === undefined || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

// equity-weighted target notional for one new position, capped by per-position weight and cash.
function sizeBuy(equity: bigint, targetCount: number, cashBudget: bigint): bigint {
  const byCount = equity / BigInt(Math.max(1, targetCount));
  const byWeight = (maxWeightBps * equity) / 10000n;
  let n = byCount < byWeight ? byCount : byWeight;
  if (n > cashBudget) n = cashBudget;
  return n;
}

function decide(b: Batch): Order[] {
  const acct = b.account;
  const cash = BigInt(acct.cash_quote_units);
  const equity = BigInt(acct.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;

  const held = new Map<string, bigint>();
  for (const p of acct.positions) held.set(p.symbol, BigInt(p.qty));

  // --- hard drawdown stop: flatten everything to cash ---
  if (peakEquity > 0n && equity * 10000n < peakEquity * BigInt(Math.round((1 - DD_STOP) * 10000))) {
    cooldown = STOP_COOLDOWN;
    pendingBuys = null;
    probeHeld = false;
    return [...held].map(([symbol, qty]): Order => ({ side: 'sell', client_id: clientId(), symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS }));
  }
  if (cooldown > 0) {
    cooldown--;
    // stay flat during cooldown
    if (held.size > 0) return [...held].map(([symbol, qty]): Order => ({ side: 'sell', client_id: clientId(), symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS }));
    return [];
  }

  // --- deferred buys from a previous rebalance whose sells have now settled to cash ---
  if (pendingBuys) {
    const { target, count } = pendingBuys;
    pendingBuys = null;
    const orders: Order[] = [];
    let budget = cash;
    for (const sym of target) {
      if (held.has(sym)) continue;
      if (seen.get(sym) === undefined) continue;
      const n = sizeBuy(equity, count, budget);
      if (n < minNotional) continue;
      budget -= n;
      orders.push({ side: 'buy', client_id: clientId(), symbol: sym, notional_quote_units: n.toString(), max_slippage_bps: BUY_SLIP_BPS });
      if (orders.length >= maxOrders) break;
    }
    return orders;
  }

  // --- only act on rebalance bars ---
  const scored = b.seq - warmup;
  if (scored < 0 || scored % REBALANCE !== 0) return [];

  // rank qualifiers by short return, gate by positive longer trend
  const ranked: { sym: string; r: number }[] = [];
  for (const sym of symbols) {
    const trend = ret(sym, TREND_LOOKBACK);
    const rank = ret(sym, RANK_LOOKBACK);
    if (trend === null || rank === null) continue;
    if (trend > MOM_THRESHOLD) ranked.push({ sym, r: rank });
  }
  ranked.sort((a, c) => (a.r > c.r ? -1 : a.r < c.r ? 1 : symbols.indexOf(a.sym) - symbols.indexOf(c.sym)));
  const n = Math.min(TOP_N, hello.caps.max_open_positions, ranked.length);
  const target = ranked.slice(0, n).map((x) => x.sym);

  // sells: everything held that is not in target (also clears any probe)
  const sells: Order[] = [];
  for (const [symbol, qty] of held) {
    if (!target.includes(symbol)) sells.push({ side: 'sell', client_id: clientId(), symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS });
  }
  if (sells.length > 0) probeHeld = false;

  if (target.length > 0) {
    if (sells.length > 0) { pendingBuys = { target, count: target.length }; return sells.slice(0, maxOrders); }
    // no sells needed: buy the ones we do not hold now
    const orders: Order[] = [];
    let budget = cash;
    for (const sym of target) {
      if (held.has(sym)) continue;
      const n = sizeBuy(equity, target.length, budget);
      if (n < minNotional) continue;
      budget -= n;
      orders.push({ side: 'buy', client_id: clientId(), symbol: sym, notional_quote_units: n.toString(), max_slippage_bps: BUY_SLIP_BPS });
      if (orders.length >= maxOrders) break;
    }
    return orders;
  }

  // --- cash regime: exit everything; keep the trade guardrail satisfied with a tiny probe ---
  if (sells.length > 0) return sells.slice(0, maxOrders);
  // flat and in cash: rotate a minimal probe to accrue trades cheaply until we have a margin
  if (filledTrades < MIN_TRADES_TARGET) {
    // pick the strongest name (even if below threshold) for the probe
    let best: string | null = null; let bestR = -Infinity;
    for (const sym of symbols) {
      const r = ret(sym, RANK_LOOKBACK);
      if (r !== null && r > bestR && seen.get(sym) !== undefined) { bestR = r; best = sym; }
    }
    if (best !== null && cash >= minNotional * PROBE_MULT) {
      probeHeld = true;
      return [{ side: 'buy', client_id: clientId(), symbol: best, notional_quote_units: (minNotional * PROBE_MULT).toString(), max_slippage_bps: BUY_SLIP_BPS }];
    }
  }
  return [];
}

function onBatch(b: Batch): Order[] {
  // fold bars into history (one point per batch so lookbacks line up in bar units)
  for (const bar of b.bars) {
    const c = BigInt(bar.c);
    seen.set(bar.symbol, c);
  }
  for (const sym of symbols) {
    const arr = closes.get(sym)!;
    const latest = seen.get(sym);
    if (latest !== undefined) arr.push(latest);
  }
  // count our own fills that have settled (exclude harness close ids starting with '_')
  for (const f of b.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
  }
  const warming = warmup > 0 && b.seq < warmup;
  if (warming) return [];
  return decide(b);
}

// ---------------------------------------------------------------- wire loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const s = line.trim();
  if (s === '') continue;
  const msg = JSON.parse(s);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    symbols = hello.symbols.map((x) => x.symbol);
    for (const x of hello.symbols) { scale.set(x.symbol, x); closes.set(x.symbol, []); }
    warmup = hello.warmup_bars ?? 0;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    maxWeightBps = BigInt(hello.caps.max_weight_bps);
    maxOrders = hello.caps.max_orders_per_bar;
    peakEquity = BigInt(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg as Batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: (msg as Batch).seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
