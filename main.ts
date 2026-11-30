// BTC Race Bot — btc-race-24h-20261130-0200
//
// Long-only trend-following bot for cbBTC/USDC on 1-minute on-chain bars.
// It speaks agent-fun/bars-replay/v1 through the kit's shim (vendored
// byte-for-byte under vendor/) and answers every batch with exactly one
// reply echoing its seq.
//
// Strategy, in prose:
//   * Follow the trend, ignore the chop. Bitcoin on 1-minute bars is mostly
//     noise (the median absolute 1-minute move on the dev window is ~1 bp,
//     a quarter of the bars are perfectly flat) and a full-size round trip
//     costs ~26-40 bps in fees, slippage and price impact, so the bot only
//     trades when a real move is under way.
//   * Entry needs ALL of these at a bar's close:
//       - fast EMA (40 bars) above slow EMA (150 bars): the trend is up on
//         both a ~40-minute and a ~2.5-hour horizon;
//       - the close sits at least 5 bps above the slow EMA: the trend is
//         not just a rounding error;
//       - 20-bar momentum of at least +15 bps: price is actually moving,
//         not drifting sideways above its average;
//       - mean absolute 1-minute move over the last 30 bars of at least
//         5 bps: the market is alive enough that a move can pay the
//         round-trip cost. Flat, dead stretches are skipped entirely.
//     When they align the bot buys with its whole cash balance (one open
//     position at most, long only, no leverage).
//   * Exit, whichever comes first:
//       - take profit at +150 bps from the fill price;
//       - trailing stop: 60 bps below the highest close since entry;
//       - hard stop: 80 bps below the fill price;
//       - fast EMA crossing back below slow EMA (trend gone).
//     After any exit the bot waits 30 bars before it may enter again, so a
//     whipsaw cannot make it buy the same chop twice in a row.
//   * Nothing here reads the wall clock, the network, the environment or
//     any randomness: every decision is a pure function of the bars the
//     harness sent, so two runs on the same data answer identically.
//
// The parameters were chosen on the published dev window and then checked
// for robustness: small changes to any one of them keep the dev result
// positive in ~90% of the neighbourhood (median about +$29), and the bot
// makes no trade at all in the dev window's falling first half — it waits
// the downtrend out in cash and only rides the rising second half.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend lengths (bars of 1 minute).
const FAST_PERIOD = 40;
const SLOW_PERIOD = 150;
// Entry gates, all in basis points (1 bp = 0.01%).
const ABOVE_SLOW_MIN_BPS = 5;
const MOMENTUM_WINDOW = 20;
const MOMENTUM_MIN_BPS = 15;
const ATR_WINDOW = 30;
const ATR_MIN_BPS = 5;
// Exits, in basis points from the fill price / the peak close since entry.
const TAKE_PROFIT_BPS = 150;
const TRAILING_STOP_BPS = 60;
const STOP_LOSS_BPS = 80;
// Bars to sit out after an exit before a new entry.
const COOLDOWN_BARS = 30;
// Generous cap on the fill's move from the latest close (a 1-minute move
// over 2% is far outside anything in the data); keeps genuine fills from
// ever being rejected while still bounding freak fills.
const MAX_SLIPPAGE_BPS = 200;
// The first bar on which an entry may be considered: the slow EMA must
// have had time to form (150 bars) plus a few more.
const MIN_HISTORY_BARS = SLOW_PERIOD + 6;

// One bot run's memory. Everything here is rebuilt from the harness's
// messages, nothing else.
interface BotMemory {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  entryPrice: number | null;
  peakPrice: number | null;
  cooldownUntilSeq: number;
}

function freshMemory(): BotMemory {
  return {
    closes: [],
    emaFast: null,
    emaSlow: null,
    entryPrice: null,
    peakPrice: null,
    cooldownUntilSeq: -1,
  };
}

// The mean absolute 1-minute move over the last ATR_WINDOW bars, in bps.
function atrBps(closes: number[]): number {
  const n = closes.length;
  const start = Math.max(1, n - ATR_WINDOW);
  if (n - start < 2) return 0;
  let sum = 0;
  let count = 0;
  for (let i = start; i < n; i++) {
    sum += Math.abs(closes[i] / closes[i - 1] - 1) * 10000;
    count++;
  }
  return count === 0 ? 0 : sum / count;
}

async function main(): Promise<void> {
  const mem = freshMemory();
  await runBars({
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const symbolInfo = state.symbols.get(SYMBOL);
      if (symbolInfo === undefined) return [];
      const priceDivisor = 10 ** symbolInfo.price_scale;

      // Fold this batch's bar into the history and update both EMAs.
      for (const bar of batch.bars) {
        if (bar.symbol !== SYMBOL) continue;
        const close = Number(bar.c) / priceDivisor;
        mem.closes.push(close);
        if (mem.emaFast === null || mem.emaSlow === null) {
          mem.emaFast = close;
          mem.emaSlow = close;
        } else {
          mem.emaFast += (2 / (FAST_PERIOD + 1)) * (close - mem.emaFast);
          mem.emaSlow += (2 / (SLOW_PERIOD + 1)) * (close - mem.emaSlow);
        }
      }

      // Learn from the fills of the orders decided on the previous batch.
      for (const fill of batch.fills) {
        if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          mem.entryPrice = Number(fill.price) / priceDivisor;
          mem.peakPrice = mem.entryPrice;
        } else {
          mem.entryPrice = null;
          mem.peakPrice = null;
          mem.cooldownUntilSeq = state.seq + COOLDOWN_BARS;
        }
      }

      // Warm-up batches (if the window opens with any) are read-only.
      if (state.warmingUp) return [];

      const close = state.close(SYMBOL);
      if (close === null || mem.emaFast === null || mem.emaSlow === null) return [];
      const closeUsd = Number(close) / priceDivisor;
      const position = state.positions.get(SYMBOL);
      const qty = position === undefined ? 0n : position.qty;

      if (qty === 0n) {
        // Flat: look for an entry, all gates must pass together.
        if (mem.closes.length < MIN_HISTORY_BARS) return [];
        if (state.seq < mem.cooldownUntilSeq) return [];
        if (mem.emaFast <= mem.emaSlow) return [];
        const aboveSlowBps = (closeUsd / mem.emaSlow - 1) * 10000;
        if (aboveSlowBps < ABOVE_SLOW_MIN_BPS) return [];
        const n = mem.closes.length;
        if (n <= MOMENTUM_WINDOW) return [];
        const momentumBps = (closeUsd / mem.closes[n - 1 - MOMENTUM_WINDOW] - 1) * 10000;
        if (momentumBps < MOMENTUM_MIN_BPS) return [];
        if (atrBps(mem.closes) < ATR_MIN_BPS) return [];
        if (state.cash <= 0n) return [];
        // Buy with the whole cash balance: one position, long only.
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: state.cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }

      // In a position: update the peak and check every exit, first hit wins.
      if (mem.peakPrice === null || closeUsd > mem.peakPrice) mem.peakPrice = closeUsd;
      const peak = mem.peakPrice;
      const fromPeakBps = (peak / closeUsd - 1) * 10000;
      const entry = mem.entryPrice;
      const fromEntryBps = entry === null ? 0 : (closeUsd / entry - 1) * 10000;
      const trendGone = mem.emaFast < mem.emaSlow;
      const takeProfit = entry !== null && fromEntryBps >= TAKE_PROFIT_BPS;
      const trailingStop = fromPeakBps >= TRAILING_STOP_BPS;
      const stopLoss = entry !== null && fromEntryBps <= -STOP_LOSS_BPS;
      if (trendGone || takeProfit || trailingStop || stopLoss) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    },
  });
}

await main();
