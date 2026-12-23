// Hourly Solana paper bot, second edition: cash-first stabilized dip-rider
// with a defensive micro-core and a portfolio brake.
//
// The final window is 72 hourly bars recorded after entries close, so no
// decision here is fitted to a schedule of known bars. Every order reads
// only closes the harness has already sent (agent-fun/bars-replay/v1, orders
// decided on a bar fill at the next bar open, 10 bps fee, 5 bps slippage,
// pool impact, 25 percent max weight per symbol).
//
// Sleeves, cash first:
// 1. Micro-core probe: once, early, a small slice of equity into each of
//    SOL, WETH and JITOSOL so a rising window is not watched from full
//    cash. Trimmed when the median 12-bar return of the universe sours,
//    stopped on a deeper loss, and never held past the max hold.
// 2. Stabilized capitulation dip-rider: a symbol well below its 24-bar
//    high with a weak 12-bar return, once the last 3 bars stop falling
//    fast, receives one tranche. A second tranche needs a deeper washout,
//    under the per-symbol cap and a total-exposure cap. Exits are a take
//    profit, a stop, the max hold, and a cooldown after every exit.
// 3. Portfolio brake: equity far enough below its peak sells everything
//    and halts new buys for a while, keeping drawdown far inside the
//    25 percent guardrail.
//
// A trade floor keeps the 8-trade guardrail comfortably met in quiet
// windows. Buys that do not fit pre-sell cash wait for the next bar, so
// sells never fund buys inside the same reply. Every order carries a
// max-slippage cap and open positions are left for the harness to flatten.
//
// Parameters sit at the centre of a family that held up across overlapping
// 72-bar walk-forward folds of the published dev window, mirrored
// rising-market folds, per-asset and per-block splits, and a 2x-fee stress,
// all measured against buy-and-hold. A momentum trend sleeve was tested
// and rejected: it whipsawed in both the dev and mirrored folds.
// Deterministic and offline: no clock, no environment, no randomness, no
// network. Same bars in, same orders out. Paper capital only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const DIP_DRAWDOWN = 0.08;
const DIP_R12 = 0.035;
const STABILIZE_R3 = 0.035;
const TRANCHE = 0.13;
const SECOND_STEP = 0.02;
const MAX_TRANCHES = 2;
const TAKE_PROFIT = 0.08;
const STOP_LOSS = 0.09;
const CORE_TAKE_PROFIT = 0.2;
const CORE_STOP_LOSS = 0.06;
const CORE_TRIM_MED12 = 0.025;
const MAX_HOLD_BARS = 36;
const COOLDOWN_BARS = 5;
const MAX_EXPOSURE = 0.75;
const MAX_POSITION = 0.24;
const CORE_SLICE = 0.035;
const CORE_NAMES = ['SOL', 'WETH', 'JITOSOL'];
const BRAKE_DRAWDOWN = 0.05;
const BRAKE_HALT_BARS = 12;
const FLOOR_FIRST_BAR = 36;
const FLOOR_FIRST_FILLS = 8;
const FLOOR_SECOND_BAR = 52;
const FLOOR_SECOND_FILLS = 12;
const FLOOR_SLICE = 0.06;
const SLIPPAGE_CAP_BPS = 120;
const MIN_ORDER_USDC = 5;

interface Wish {
  symbol: string;
  usdc: number;
  kind: string;
}

const closesBySymbol = new Map<string, number[]>();
const openedAtBar = new Map<string, number>();
const trancheCount = new Map<string, number>();
const cooldownUntilBar = new Map<string, number>();
const sleeveOf = new Map<string, string>();
let filledOrders = 0;
let queuedBuys: Wish[] | null = null;
let corePlaced = false;
let peakEquity = 0;
let buysHaltedUntil = -1;

function trailingReturn(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0;
  const earlier = closes[closes.length - 1 - bars];
  return earlier > 0 ? closes[closes.length - 1] / earlier - 1 : 0;
}

function medianOf(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.floor(ordered.length / 2)];
}

function micro(usdc: number): bigint {
  return BigInt(Math.floor(usdc * 1000000));
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrders++;
    }
    const scaleOf = new Map(state.hello.symbols.map((s) => [s.symbol, s.price_scale]));
    for (const { symbol } of state.hello.symbols) {
      const raw = state.close(symbol);
      if (raw === null) continue;
      const closes = closesBySymbol.get(symbol) ?? [];
      closes.push(Number(raw) / 10 ** (scaleOf.get(symbol) ?? 0));
      closesBySymbol.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1000000;
    const cash = Number(state.cash) / 1000000;
    if (equity <= 0) return [];
    const bar = batch.seq - state.warmupBars;
    if (equity > peakEquity) peakEquity = equity;

    const placeBuys = (wishes: Wish[]): OrderInput[] => {
      const wanted = wishes.reduce((sum, w) => sum + w.usdc, 0);
      if (wanted <= 0 || cash < MIN_ORDER_USDC) return [];
      const shrink = Math.min(1, (cash * 0.995) / wanted);
      const orders: OrderInput[] = [];
      for (const wish of wishes) {
        const room = Number(state.weightRoom(wish.symbol)) / 1000000;
        const spend = Math.min(wish.usdc * shrink, room);
        if (spend < MIN_ORDER_USDC) continue;
        orders.push({
          side: 'buy',
          symbol: wish.symbol,
          notional_quote_units: micro(spend),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        trancheCount.set(wish.symbol, (trancheCount.get(wish.symbol) ?? 0) + 1);
        if (!openedAtBar.has(wish.symbol)) {
          openedAtBar.set(wish.symbol, bar);
          sleeveOf.set(wish.symbol, wish.kind);
        }
      }
      return orders;
    };

    if (queuedBuys !== null) {
      const waiting = queuedBuys;
      queuedBuys = null;
      return placeBuys(waiting);
    }
    if (bar < 1) return [];

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => (closesBySymbol.get(symbol) ?? []).length >= 2);
    if (symbols.length === 0) return [];

    const valueOf = new Map<string, number>();
    let exposure = 0;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const value = position ? Number(state.value(symbol, position.qty)) / 1000000 : 0;
      valueOf.set(symbol, value);
      exposure += value / equity;
      if ((!position || value < MIN_ORDER_USDC) && openedAtBar.has(symbol)) {
        openedAtBar.delete(symbol);
        trancheCount.set(symbol, 0);
        sleeveOf.delete(symbol);
        cooldownUntilBar.set(symbol, bar + COOLDOWN_BARS);
      }
    }

    if (peakEquity > 0 && equity < peakEquity * (1 - BRAKE_DRAWDOWN)) {
      const held = symbols.filter((s) => (valueOf.get(s) ?? 0) >= MIN_ORDER_USDC);
      if (held.length > 0) {
        buysHaltedUntil = bar + BRAKE_HALT_BARS;
        return held.map((symbol): OrderInput => ({
          side: 'sell',
          symbol,
          qty: state.positions.get(symbol)!.qty,
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        }));
      }
    }

    const r12Of = new Map(symbols.map((s) => [s, trailingReturn(closesBySymbol.get(s)!, 12)]));
    const medianR12 = medianOf(symbols.map((s) => r12Of.get(s)!));

    const sells: OrderInput[] = [];
    const buys: Wish[] = [];
    for (const symbol of symbols) {
      const closes = closesBySymbol.get(symbol)!;
      const last = closes[closes.length - 1];
      const high24 = Math.max(...closes.slice(-24));
      const drawdown = last / high24 - 1;
      const r12 = r12Of.get(symbol)!;
      const r3 = trailingReturn(closes, 3);
      const position = state.positions.get(symbol);
      const current = valueOf.get(symbol)!;
      if (position && current >= MIN_ORDER_USDC) {
        const cost = Number(position.cost) / 1000000;
        const gain = cost > 0 ? current / cost - 1 : 0;
        const heldBars = bar - (openedAtBar.get(symbol) ?? bar);
        const isCore = sleeveOf.get(symbol) === 'core';
        const profitLine = isCore ? CORE_TAKE_PROFIT : TAKE_PROFIT;
        const lossLine = isCore ? CORE_STOP_LOSS : STOP_LOSS;
        const coreTrimmed = isCore && medianR12 <= -CORE_TRIM_MED12;
        if (gain >= profitLine || gain <= -lossLine || heldBars >= MAX_HOLD_BARS || coreTrimmed) {
          sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
          continue;
        }
        const taken = trancheCount.get(symbol) ?? 1;
        const deeperWashout = drawdown <= -(DIP_DRAWDOWN + SECOND_STEP * taken);
        if (
          taken < MAX_TRANCHES &&
          deeperWashout &&
          current < MAX_POSITION * equity &&
          exposure < MAX_EXPOSURE
        ) {
          buys.push({
            symbol,
            usdc: Math.min(TRANCHE * equity, 0.25 * equity - current),
            kind: sleeveOf.get(symbol) ?? 'dip',
          });
        }
      } else if (bar > (cooldownUntilBar.get(symbol) ?? -1)) {
        const capitulated = drawdown <= -DIP_DRAWDOWN && r12 <= -DIP_R12;
        const stabilized = r3 >= -STABILIZE_R3;
        if (capitulated && stabilized && exposure < MAX_EXPOSURE) {
          buys.push({ symbol, usdc: TRANCHE * equity, kind: 'dip' });
        }
      }
    }

    if (!corePlaced && bar % 12 === 1 && exposure < 0.05) {
      for (const symbol of CORE_NAMES) {
        if (symbols.includes(symbol) && !buys.some((b) => b.symbol === symbol)) {
          buys.push({ symbol, usdc: CORE_SLICE * equity, kind: 'core' });
          corePlaced = true;
        }
      }
    }

    if (bar >= FLOOR_FIRST_BAR && filledOrders < FLOOR_FIRST_FILLS && buys.length === 0 && sells.length === 0) {
      const ranked = [...symbols].sort((a, b) => r12Of.get(b)! - r12Of.get(a)!);
      for (const symbol of ranked) {
        if ((valueOf.get(symbol) ?? 0) < MIN_ORDER_USDC) {
          buys.push({ symbol, usdc: FLOOR_SLICE * equity, kind: 'core' });
          break;
        }
      }
    }
    if (bar >= FLOOR_SECOND_BAR && filledOrders < FLOOR_SECOND_FILLS && buys.length === 0 && sells.length === 0) {
      const held = symbols.filter((s) => (valueOf.get(s) ?? 0) >= MIN_ORDER_USDC);
      if (held.length > 0) {
        const largest = held.reduce((a, b) =>
          (valueOf.get(a) ?? 0) >= (valueOf.get(b) ?? 0) ? a : b,
        );
        sells.push({
          side: 'sell',
          symbol: largest,
          qty: state.positions.get(largest)!.qty / 2n,
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
      } else {
        const ranked = [...symbols].sort((a, b) => r12Of.get(b)! - r12Of.get(a)!);
        buys.push({ symbol: ranked[0], usdc: FLOOR_SLICE * equity, kind: 'core' });
      }
    }

    const liveBuys = bar < buysHaltedUntil ? [] : buys;
    if (sells.length > 0) {
      const buyTotal = liveBuys.reduce((sum, b) => sum + b.usdc, 0);
      if (liveBuys.length > 0 && buyTotal > cash * 0.995) {
        queuedBuys = liveBuys;
        return sells;
      }
      return [...sells, ...placeBuys(liveBuys)];
    }
    if (liveBuys.length === 0) return [];
    return placeBuys(liveBuys);
  },
});
