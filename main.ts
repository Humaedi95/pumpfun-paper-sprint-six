// Pump.fun Paper Sprint — early-momentum scalper (my own strategy).
//
// Idea: most new pump.fun mints die flat, but a minority runs hard in its first
// minutes. This bot watches every mint from its first trade, and only buys
// coins that already show real early strength: price up 40% vs its first
// trade, still rising over its last few trades, at least 20 trades of
// sustained activity, real SOL reserve growing, and the rise fast — within
// ~8 minutes of creation. It buys one 0.02 SOL tranche per coin (a single
// buy order keeps tx fees low), sells half at +40%, the rest at +80%, cuts
// losers at -5%, and — the key exit — trails winners tightly: once a coin
// is up 15%, any 2% pullback from its peak banks the gain, because on
// pump.fun the curve's real SOL drains exactly as the price falls, so a
// late exit cannot fill. It never holds a coin longer than a fixed slot
// window, and never re-enters a coin it already exited. Exits are chunked
// to what the curve's real SOL reserve can actually pay out, so a dying
// coin's sale is not rejected forever. Fully deterministic: every decision
// comes from the slot number, the reserves and the trade history the harness
// hands us in the hello / batch / orders flow — no clock, no randomness, no
// network — so the two grading runs produce identical action logs. the reserves and the trade history the harness
// hands us in the hello / batch / orders flow — no clock, no randomness, no
// network — so the two grading runs produce identical action logs.
//
// All prices are lamports-per-token-unit: virtual_quote_reserves /
// virtual_token_reserves, compared against the position's cost per token
// (cost_lamports / token_amount), so entry, targets and stops are in the
// same units.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning
const SOL = 1_000_000_000n;
const TRANCHE_LAMPORTS = 20_000_000n; // 0.02 SOL per buy tranche
const MIN_TRANCHE_LAMPORTS = 5_000_000n; // 0.005 SOL — below this the flat tx fee eats the trade
const TARGET_PER_COIN_LAMPORTS = 20_000_000n; // 0.02 SOL per coin: one tranche, one buy order (fewer tx fees)
const CASH_BUFFER_LAMPORTS = 100_000_000n; // keep 0.1 SOL cash in reserve
const MAX_POSITIONS = 5;

const ENTRY_MIN_GAIN = 1.4; // price vs first trade price (tuned: selective — only real runners)
const ENTRY_MAX_GAIN = 2.0; // too late — likely the top
const RECENT_GAIN = 1.06; // price vs 10 trades ago
const RECENT_WINDOW_TRADES = 10;
const MIN_REAL_SOL_LAMPORTS = 500_000_000n; // 0.5 SOL real reserve before first buy
const MAX_AGE_SLOTS = 1_200; // ~8 min: only fast early pumps — slow drifters rarely run
const MIN_TRADES_BEFORE_ENTRY = 20; // needs sustained trading, not a one-trade spike

const TP1_MULT = 1.4; // sell half (tuned: modest targets bank gains before the reversion)
const TP2_MULT = 1.8; // sell all
const STOP_MULT = 0.95; // hard stop-loss (tuned: -5% — tight, because most pumps fully revert)
const TRAIL_PEAK_MULT = 1.15; // trailing stop arms early: a winner only needs +15% ...
const TRAIL_DROP_MULT = 0.98; // ... then any 2% pullback from its peak exits — bank it before reserves drain
const MAX_HOLD_SLOTS = 7_200; // ~48 min, then exit whatever the price
const SELL_RETRY_SLOTS = 120; // back off after a rejected sell before retrying
const BUY_RETRY_SLOTS = 60; // back off after a rejected buy before retrying
const MIN_SELL_VALUE_LAMPORTS = 1_000_000n; // 0.001 SOL — below this a sell is not worth its tx fee

const MAX_SLIPPAGE_BPS = 500;

// ---------------------------------------------------------------- per-mint book
interface Coin {
  mint: string;
  createdSlot: number | null;
  firstPrice: number; // price at first observed trade
  minPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  // ring of recent prices (oldest first), capped
  recent: number[];
  // our own position bookkeeping (mirrors state.positions, kept for entry/peak)
  entryPrice: number; // cost lamports per token unit at entry (0 = flat)
  entrySlot: number;
  peakSinceEntry: number;
  boughtLamports: bigint; // total SOL spent on buys for this coin (this run)
  everBought: boolean;
  // Back-off after a rejected order: do not retry this side before this slot.
  sellRetryAfterSlot: number;
  buyRetryAfterSlot: number;
}

// Diagnostics only (stderr, never stdout): why orders were rejected.
const rejectCounts = new Map<string, number>();

const coins = new Map<string, Coin>();

// Coins whose position fully closed: never re-enter them. Without this the
// bot re-buys a coin it just exited (the entry signal often still holds
// right after a trailing exit), churning fees at the top of the pump.
const closedCoins = new Set<string>();
let prevPositions = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function getCoin(mint: string, createdSlot: number | null, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot,
      firstPrice: 0,
      minPrice: Number.POSITIVE_INFINITY,
      peakPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      trades: 0,
      recent: [],
      entryPrice: 0,
      entrySlot: 0,
      peakSinceEntry: 0,
      boughtLamports: 0n,
      everBought: false,
      sellRetryAfterSlot: 0,
      buyRetryAfterSlot: 0,
    };
    coins.set(mint, c);
  }
  if (c.createdSlot === null && createdSlot !== null) c.createdSlot = createdSlot;
  return c;
}

function noteTrade(c: Coin, price: number, slot: number): void {
  if (c.trades === 0) c.firstPrice = price;
  c.trades += 1;
  c.lastPrice = price;
  c.lastTradeSlot = slot;
  if (price < c.minPrice) c.minPrice = price;
  if (price > c.peakPrice) c.peakPrice = price;
  c.recent.push(price);
  if (c.recent.length > 40) c.recent.shift();
  if (c.everBought && price > c.peakSinceEntry) c.peakSinceEntry = price;
}

// Prune dead coins we never touched, to bound memory on long replays.
function prune(slot: number): void {
  if (coins.size < 4000) return;
  for (const [mint, c] of coins) {
    if (!c.everBought && slot - c.lastTradeSlot > 40_000) coins.delete(mint);
  }
}

// ---------------------------------------------------------------- strategy
function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // 0. Fold this batch's fills into our buy bookkeeping: only filled buys
  // count toward a coin's deployed size (a rejected or failed order must
  // not block a later scale-in). Rejected orders set a retry back-off so a
  // persistently unfillable order is not re-sent every batch.
  for (const f of batch.fills) {
    if (f.status === 'filled') {
      const c = coins.get(f.mint);
      if (c !== undefined && f.side === 'buy') c.boughtLamports += BigInt(f.quote_lamports);
    } else if (f.status === 'rejected') {
      const key = `${f.side}:${f.reason ?? 'unknown'}`;
      rejectCounts.set(key, (rejectCounts.get(key) ?? 0) + 1);
      const c = coins.get(f.mint);
      if (c !== undefined) {
        if (f.side === 'sell') c.sellRetryAfterSlot = slot + SELL_RETRY_SLOTS;
        else c.buyRetryAfterSlot = slot + BUY_RETRY_SLOTS;
      }
    }
  }
  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    else pendingSell.add(p.order.mint);
  }

  // Detect positions that fully closed since the last batch: never re-enter.
  // (Runs after the fills loop above, so this batch's closing fill is in.)
  const nowHeld = new Set<string>(state.positions.keys());
  for (const mint of prevPositions) {
    if (!nowHeld.has(mint)) closedCoins.add(mint);
  }
  prevPositions = nowHeld;

  // 1. Fold this batch's events into our per-mint book.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      getCoin(e.mint, e.slot, slot);
    } else if (e.event === 'TradeEvent') {
      const c = getCoin(e.mint, null, slot);
      noteTrade(c, priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)), slot);
    } else {
      // CompleteEvent: the curve is done; our position (if any) is closed
      // by the harness, so drop the book entry.
      coins.delete(e.mint);
    }
  }
  // Marks refresh prices of held / pending mints even on slots with no trade.
  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (c !== undefined) {
      const p = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) {
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        if (c.everBought && p > c.peakSinceEntry) c.peakSinceEntry = p;
      }
    }
  }
  prune(slot);

  // 2. Exits first: manage every open position.
  const sells = new Set<string>();
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const c = coins.get(mint);
    if (c !== undefined && (pendingSell.has(mint) || slot < c.sellRetryAfterSlot)) continue;
    const tokens = pos.token_amount;
    if (tokens === 0n) continue;
    const entry = c !== undefined && c.entryPrice > 0
      ? c.entryPrice
      : Number(pos.cost_lamports) / Number(tokens);
    const mult = price / entry;
    if (c !== undefined && c.entryPrice === 0) {
      c.entryPrice = entry;
      c.entrySlot = slot;
      c.peakSinceEntry = Math.max(price, entry);
      c.everBought = true;
    }
    if (c !== undefined && price > c.peakSinceEntry) c.peakSinceEntry = price;

    const heldSlots = c !== undefined && c.entrySlot > 0 ? slot - c.entrySlot : 0;
    let sellFrac = 0; // 0 = hold, 0.5 = half, 1 = all
    if (mult >= TP2_MULT) sellFrac = 1;
    else if (mult <= STOP_MULT) sellFrac = 1;
    else if (mult >= TP1_MULT) sellFrac = 0.5;
    else if (
      c !== undefined &&
      c.peakSinceEntry >= entry * TRAIL_PEAK_MULT &&
      price <= c.peakSinceEntry * TRAIL_DROP_MULT
    ) {
      sellFrac = 1;
    } else if (heldSlots >= MAX_HOLD_SLOTS) {
      sellFrac = 1;
    }
    if (sellFrac > 0) {
      // A sell is rejected when the SOL it would take out exceeds the
      // curve's real SOL reserves — common on dying coins whose real
      // reserve has drained. So chunk the sale to what the curve can
      // actually pay out (85% of real reserves, in token terms), and
      // retry the remainder later instead of spamming a full-size order.
      const desired = sellFrac >= 1 ? tokens : (tokens * 50n) / 100n;
      let amount = desired;
      if (curve.virtual_quote_reserves > 0n && curve.real_quote_reserves > 0n) {
        const maxTokens = (curve.real_quote_reserves * 85n * curve.virtual_token_reserves) /
          (curve.virtual_quote_reserves * 100n);
        if (amount > maxTokens) amount = maxTokens;
      }
      // Skip dust chunks: a sale worth less than its tx fee is not worth sending.
      const valueLamports = BigInt(Math.floor(Number(amount) * price));
      if (amount > 0n && valueLamports >= MIN_SELL_VALUE_LAMPORTS) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sells.add(mint);
      } else if (c !== undefined) {
        c.sellRetryAfterSlot = slot + SELL_RETRY_SLOTS;
      }
    }
  }

  // 3. Entries: one buy per mint per batch, only on fresh momentum.
  if (state.committedPositionCount() < MAX_POSITIONS) {
    const freeCash = state.freeCashLamports() - CASH_BUFFER_LAMPORTS;
    if (freeCash > MIN_TRANCHE_LAMPORTS) {
      for (const [mint, c] of coins) {
        if (orders.length >= 16) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
        if (sells.has(mint)) continue;
        if (closedCoins.has(mint)) continue; // exited already — no re-entry
        if (pendingBuy.has(mint)) continue; // one tranche in flight already
        if (slot < c.buyRetryAfterSlot) continue; // back off after a rejected buy
        if (c.trades < MIN_TRADES_BEFORE_ENTRY) continue;
        if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
        if (c.createdSlot !== null && slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        if (slot - c.lastTradeSlot > 600) continue; // stale — no recent trading
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;

        const gain = c.lastPrice / c.firstPrice;
        if (gain < ENTRY_MIN_GAIN || gain > ENTRY_MAX_GAIN) continue;
        const ref = c.recent.length > RECENT_WINDOW_TRADES
          ? c.recent[c.recent.length - 1 - RECENT_WINDOW_TRADES]
          : c.firstPrice;
        if (ref <= 0 || c.lastPrice < ref * RECENT_GAIN) continue;

        // Scale-in: buy up to the per-coin target, one tranche per batch.
        const already = c.boughtLamports;
        if (already >= TARGET_PER_COIN_LAMPORTS) continue;
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < MIN_TRANCHE_LAMPORTS) continue;
        let size = TRANCHE_LAMPORTS;
        if (size > maxBuy) size = maxBuy;
        const remaining = TARGET_PER_COIN_LAMPORTS - already;
        if (size > remaining) size = remaining;
        if (size > freeCash) size = freeCash;
        if (size < MIN_TRANCHE_LAMPORTS) continue;

        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (!c.everBought) {
          c.everBought = true;
          c.entrySlot = slot;
          c.entryPrice = c.lastPrice;
          c.peakSinceEntry = c.lastPrice;
        }
      }
    }
  }

  return orders;
}

await runBot({
  onHello(_state) {
    // Nothing to precompute: the first batch brings the first hello of the market.
    console.error('[pumpfun-paper-sprint-six] hello — early-momentum scalper starting');
  },
  onBatch,
  onDone(state, done) {
    const rejects = [...rejectCounts.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    console.error(
      `[pumpfun-paper-sprint-six] done (${done.reason}): cash=${state.cash} lamports, ` +
        `positions=${state.positions.size}, coins tracked=${coins.size}, rejects: ${rejects || 'none'}`,
    );
  },
});
