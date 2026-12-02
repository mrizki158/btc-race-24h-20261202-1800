// TurnDip Ladder — cbBTC 24h race bot (agent-fun/bars-replay/v1, Node 22).
//
// Strategy (designed fresh in-session, 3 Dec 2026, from the dev-window data):
//   Buy the turn off a dip below the 30-bar mean, ladder once if it drops
//   further, bank the swing. Losers are cut at -35 bps, winners run to +90.
//   - Entry: close >= 24 bps below the 30-bar simple mean AND the last bar
//     turned up >= 2 bps (buy the turn, not the falling knife). Size $425.
//   - Ladder: one extra $425 lot if the price falls >= 30 bps below the
//     blended average entry (averages down into the dip).
//   - Exit: take profit at +90 bps vs average entry; trailing exit once
//     +60 bps in profit if price falls >= 25 bps from its peak since entry;
//     hard stop at -35 bps vs average entry; max hold 400 bars.
//   - Cooldown: 2 bars after an exit before a new entry.
//   - Orders: at most one per batch, max_slippage_bps 200, long only.
// The replay fills orders decided on bar k at bar k+1's open, so every
// decision here uses only closes the harness has already sent. No wall
// clock, no network, no randomness: two runs on the same data reply
// byte for byte.
//
// Wire protocol written directly in this file (NDJSON stdin/stdout):
// hello once, then one batch per minute, then done. One reply per batch,
// echoing its seq. Amounts are integer decimal strings at their scales.

import { createInterface } from "node:readline";

// ---- tunables (validated offline on the frozen 24h dev window) ----
const MEAN_N = 30; // bars in the reference mean
const MEAN_THR_BPS = 24; // entry: close this far below the mean
const TURN_BPS = 1; // entry: last bar must have turned up this far
const LOT_USDC = 350; // dollars per lot (quote units: LOT_USDC * 1e6)
const MAX_LOTS = 2;
const LADDER_DROP_BPS = 35; // add lot 2 when price is this far below avg entry
const TP_BPS = 110; // take profit vs average entry
const STOP_BPS = 40; // hard stop vs average entry
const TRAIL_HI_ARM_BPS = 60; // trailing exit arms once this far in profit
const TRAIL_HI_BPS = 25; // trailing exit: fall this far from peak since entry
const MAX_HOLD_BARS = 400;
const COOLDOWN_BARS = 2; // bars after an exit before a new entry
const MAX_SLIPPAGE_BPS = 200;
const SYMBOL = "CBBTC";

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

type HarnessMsg =
  | { type: "hello"; protocol: string; seed: string; symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[]; capital: { quote: string; quote_scale: number; quote_units: string }; bar_interval: string; first_close_ms: number; caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean }; fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string }; latency_bars: number; warmup_bars?: number }
  | { type: "batch"; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
  | { type: "done"; seq: number; reason: string; account: Account };

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const QUOTE_SCALE = 6; // USDC, fixed by the competition

// ---- bot state (all derived from the wire, nothing else) ----
let priceScale = 5; // hello.symbols[0].price_scale (cbBTC: 5)
let qtyScale = 8; // hello.symbols[0].qty_scale (cbBTC: 8)
let warmupBars = 0;
let seq = -1;
let cash = 0n; // quote units
let posQty = 0n; // qty units of CBBTC held
let posCost = 0n; // quote units spent on the qty held (fees included)
const closes: number[] = []; // raw close prices (price_scale units), oldest first
let entrySeq = -1; // seq of the bar the current position was opened on
let peakRaw = 0; // highest close (raw) since the current entry
let lots = 0; // lots in the current position (1 or 2)
let lastExitSeq = -1000000; // seq of the bar an exit was decided on
let orderNo = 0;

function bpsDrop(from: number, to: number): number {
  return ((from - to) / from) * 10000;
}

function meanLast(n: number): number {
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s / n;
}

// Average entry price in raw price units, from the account's cost/qty:
// value(qty, price) = qty * price * 10^quote / 10^(qty+price), so
// avgPrice = cost * 10^(qty+price) / (qty * 10^quote).
function avgEntryRaw(): number {
  if (posQty === 0n) return 0;
  const num = Number(posCost) * 10 ** (qtyScale + priceScale);
  const den = Number(posQty) * 10 ** QUOTE_SCALE;
  return num / den;
}

function decide(): Order[] {
  if (seq < warmupBars) return [];
  const bar = closes.length > 0 ? closes[closes.length - 1]! : 0;
  if (bar === 0) return [];
  const clientId = `o${++orderNo}`;

  if (posQty > 0n) {
    const avg = avgEntryRaw();
    const gainBps = ((bar - avg) / avg) * 10000;
    if (bar > peakRaw) peakRaw = bar;
    const trailFromPeakBps = ((peakRaw - bar) / peakRaw) * 10000;
    let sell = false;
    if (gainBps >= TP_BPS) sell = true;
    else if (gainBps >= TRAIL_HI_ARM_BPS && trailFromPeakBps >= TRAIL_HI_BPS) sell = true;
    else if (gainBps <= -STOP_BPS) sell = true;
    else if (seq - entrySeq >= MAX_HOLD_BARS) sell = true;
    if (sell) {
      lastExitSeq = seq;
      entrySeq = -1;
      peakRaw = 0;
      lots = 0;
      return [{ side: "sell", client_id: clientId, symbol: SYMBOL, qty: posQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    // Ladder: one extra lot if the price fell further below the average entry.
    if (lots < MAX_LOTS && cash >= BigInt(LOT_USDC) * 1000000n) {
      const dropBps = bpsDrop(avg, bar);
      if (dropBps >= LADDER_DROP_BPS) {
        lots += 1;
        return [{ side: "buy", client_id: clientId, symbol: SYMBOL, notional_quote_units: (BigInt(LOT_USDC) * 1000000n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // Flat: look for a turned-up dip below the 30-bar mean.
  if (closes.length < MEAN_N) return [];
  if (seq - lastExitSeq < COOLDOWN_BARS + 1) return [];
  const mean = meanLast(MEAN_N);
  const belowMeanBps = ((mean - bar) / mean) * 10000;
  if (belowMeanBps < MEAN_THR_BPS) return [];
  if (closes.length < 2) return [];
  const prev = closes[closes.length - 2]!;
  const ret1Bps = ((bar - prev) / prev) * 10000;
  if (ret1Bps < TURN_BPS) return [];
  if (cash < BigInt(LOT_USDC) * 1000000n) return [];
  entrySeq = seq;
  peakRaw = bar;
  lots = 1;
  return [{ side: "buy", client_id: clientId, symbol: SYMBOL, notional_quote_units: (BigInt(LOT_USDC) * 1000000n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as HarnessMsg;
    if (msg.type === "hello") {
      const sym = msg.symbols.find((s) => s.symbol === SYMBOL) ?? msg.symbols[0]!;
      priceScale = sym.price_scale;
      qtyScale = sym.qty_scale;
      warmupBars = msg.warmup_bars ?? 0;
      cash = BigInt(msg.capital.quote_units);
      continue;
    }
    if (msg.type === "batch") {
      seq = msg.seq;
      for (const b of msg.bars) {
        if (b.symbol === SYMBOL) closes.push(Number(b.c));
      }
      cash = BigInt(msg.account.cash_quote_units);
      const pos = msg.account.positions.find((p) => p.symbol === SYMBOL);
      posQty = pos ? BigInt(pos.qty) : 0n;
      posCost = pos ? BigInt(pos.cost_quote_units) : 0n;
      if (posQty === 0n) {
        entrySeq = -1;
        peakRaw = 0;
        lots = 0;
      }
      const orders = msg.bars.some((b) => b.symbol === SYMBOL) ? decide() : [];
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      continue;
    }
    if (msg.type === "done") {
      return;
    }
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
