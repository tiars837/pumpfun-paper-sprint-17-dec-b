// Pump.fun 6H Paper Sprint bot.
//
// The hello message fixes the terms: 10 SOL paper capital, at most 5 open
// positions, one order capped at 1% of a curve's real SOL reserve, fills two
// slots after the batch that decided them. Every batch carries that slot's
// events; orders go out in the reply. Guardrails: round trips of at least
// 0.01 SOL on at least 20 coins, max drawdown at most 50%, and only a net
// PnL above zero takes a paid place.
//
// Strategy: snipe fresh coins that already show broad early demand, ride
// them with a trailing exit, cut losers fast, and loosen entry only enough
// to stay on pace for the 20-coin guardrail. Deterministic: decisions read
// only hello/batch state, never the clock or Math.random.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Entry (strict book)
const STRICT_MAX_AGE_SLOTS = 100; // buy only very young coins
const STRICT_MAX_RISE = 1.08; // price at most +8% over creation price
const STRICT_MIN_BUYERS = 5; // distinct wallets that already bought
const MAX_SIZE = 30_000_000n; // 0.03 SOL ceiling per buy
const MIN_SIZE = 10_500_000n; // skip buys under 0.0105 SOL (guardrail floor)

// Filler book: minimum-size trades that only exist to keep the round-trip
// pace for the guardrail when the strict book is too quiet.
const FILLER_MAX_AGE_SLOTS = 400;
const FILLER_MAX_RISE = 1.2;
const FILLER_MIN_BUYERS = 2;
const FILLER_SIZE = 10_100_000n; // just over the 0.01 SOL round-trip floor
const PACE_SLOTS_PER_TRIP = 4200; // target one round trip per this many slots
const PACE_TARGET_CAP = 30; // stop chasing pace past this many round trips

// Exits, judged on estimated sell proceeds versus cost (fees included).
const STOP_LOSS = 0.96; // sell when proceeds fall to 96% of cost
const TRAIL_ARM = 1.2; // trailing exit arms once proceeds peak at +20%
const TRAIL_KEEP = 0.85; // then sell when proceeds fall to 85% of the peak
const FLAT_EXIT_SLOTS = 2000; // give up on a coin that never armed
const MAX_HOLD_SLOTS = 9000; // hard cap on holding time
const FEE_HAIRCUT = 0.9875; // protocol+creator fees on the way out, approx

interface Coin {
  createdSlot: number;
  creationPrice: number; // virtual quote per virtual token at creation
  creator: string;
  buyers: Set<string>;
  creatorSold: boolean;
  lastWasBuy: boolean;
  trades: number;
}

interface Held {
  boughtSlot: number;
  peakRatio: number; // best proceeds/cost seen so far
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const roundTripMints = new Set<string>();
const countedBuys = new Set<string>();
let startSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// What selling the whole position right now would roughly return, in lamports:
// constant-product proceeds against the virtual reserves, less exit fees.
function proceedsOf(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  return ((vq * t) / (vt + t)) * FEE_HAIRCUT;
}

function trackEvents(state: BotState, batch: { events: readonly unknown[] }): void {
  for (const raw of batch.events) {
    const e = raw as {
      event: string;
      mint: string;
      slot: number;
      user?: string;
      creator?: string;
      is_buy?: boolean;
      virtual_quote_reserves?: string;
      virtual_token_reserves?: string;
    };
    if (e.event === 'CreateEvent') {
      const vq = Number(BigInt(e.virtual_quote_reserves ?? '0'));
      const vt = Number(BigInt(e.virtual_token_reserves ?? '0'));
      coins.set(e.mint, {
        createdSlot: e.slot,
        creationPrice: vt > 0 ? vq / vt : 0,
        creator: e.creator ?? '',
        buyers: new Set(),
        creatorSold: false,
        lastWasBuy: false,
        trades: 0,
      });
    } else if (e.event === 'TradeEvent') {
      const coin = coins.get(e.mint);
      if (!coin) continue;
      coin.trades += 1;
      coin.lastWasBuy = e.is_buy === true;
      if (e.is_buy && e.user) coin.buyers.add(e.user);
      if (!e.is_buy && e.user !== undefined && e.user === coin.creator) coin.creatorSold = true;
    }
  }
}

function trackFills(batch: { fills: readonly unknown[] }): void {
  for (const raw of batch.fills) {
    const f = raw as {
      mint: string;
      side: string;
      status: string;
      quote_lamports: string;
      slot: number;
    };
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      everBought.add(f.mint);
      if (BigInt(f.quote_lamports) >= 10_000_000n) countedBuys.add(f.mint);
      if (!held.has(f.mint)) held.set(f.mint, { boughtSlot: f.slot, peakRatio: 1 });
    } else if (f.side === 'sell') {
      if (countedBuys.has(f.mint)) roundTripMints.add(f.mint);
      held.delete(f.mint);
    }
  }
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const track = held.get(mint) ?? { boughtSlot: state.slot, peakRatio: 1 };
    held.set(mint, track);
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = proceedsOf(state, mint, pos.token_amount) / cost;
    if (ratio > track.peakRatio) track.peakRatio = ratio;
    const age = state.slot - track.boughtSlot;
    const stopHit = ratio <= STOP_LOSS;
    const trailHit = track.peakRatio >= TRAIL_ARM && ratio <= track.peakRatio * TRAIL_KEEP;
    const flatHit = age >= FLAT_EXIT_SLOTS && track.peakRatio < TRAIL_ARM;
    const staleHit = age >= MAX_HOLD_SLOTS;
    if (stopHit || trailHit || flatHit || staleHit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 5000,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  buyers: number;
  age: number;
  size: bigint;
}

function findCandidate(
  state: BotState,
  maxAge: number,
  maxRise: number,
  minBuyers: number,
  wantSize: bigint,
  minSize: bigint,
): Candidate | null {
  let best: Candidate | null = null;
  for (const [mint, coin] of coins) {
    if (everBought.has(mint) || state.positions.has(mint)) continue;
    const age = state.slot - coin.createdSlot;
    if (age < 0 || age > maxAge) continue;
    if (coin.creatorSold || !coin.lastWasBuy) continue;
    if (coin.buyers.size < minBuyers) continue;
    if (coin.creationPrice <= 0) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price > coin.creationPrice * maxRise) continue;
    const cap = (state.maxBuyLamports(mint) * 9n) / 10n; // headroom: reserves move before the fill
    if (cap < minSize) continue;
    const size = cap < wantSize ? cap : wantSize;
    const cand: Candidate = { mint, buyers: coin.buyers.size, age, size };
    if (
      best === null ||
      cand.buyers > best.buyers ||
      (cand.buyers === best.buyers && cand.age < best.age) ||
      (cand.buyers === best.buyers && cand.age === best.age && cand.mint < best.mint)
    ) {
      best = cand;
    }
  }
  return best;
}

function behindPace(state: BotState): boolean {
  if (startSlot < 0) return false;
  const elapsed = state.slot - startSlot;
  const target = Math.min(PACE_TARGET_CAP, Math.floor(elapsed / PACE_SLOTS_PER_TRIP));
  const inFlight = state.committedPositionCount();
  return roundTripMints.size + inFlight < target;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    trackFills(batch);
    trackEvents(state, batch);

    const orders = exitOrders(state);
    const maxPositions = state.hello.caps.max_open_positions;
    const selling = new Set(orders.map((o) => o.mint));
    const committed =
      state.committedPositionCount() - [...selling].filter((m) => state.positions.has(m)).length;

    if (committed < maxPositions && orders.length < state.hello.caps.max_orders_per_batch) {
      const strict = findCandidate(
        state,
        STRICT_MAX_AGE_SLOTS,
        STRICT_MAX_RISE,
        STRICT_MIN_BUYERS,
        MAX_SIZE,
        MIN_SIZE,
      );
      if (strict) {
        orders.push({
          side: 'buy',
          mint: strict.mint,
          quote_lamports: strict.size,
          max_slippage_bps: 1000,
        });
        everBought.add(strict.mint);
      } else if (behindPace(state)) {
        const filler = findCandidate(
          state,
          FILLER_MAX_AGE_SLOTS,
          FILLER_MAX_RISE,
          FILLER_MIN_BUYERS,
          FILLER_SIZE,
          FILLER_SIZE,
        );
        if (filler) {
          orders.push({
            side: 'buy',
            mint: filler.mint,
            quote_lamports: filler.size,
            max_slippage_bps: 1000,
          });
          everBought.add(filler.mint);
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
