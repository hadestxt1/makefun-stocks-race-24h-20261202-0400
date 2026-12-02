// Pullback rider for the tokenized-stock bars race (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: minute bars of these pools move in jumps and the
// round-trip cost of a trade is roughly 33 bps, so the bot only trades moves
// that plausibly pay that toll. It buys short pullbacks (and occasional
// strong up-jumps) in NVDAX and TSLAX while their slow trend is intact --
// price above the 180-bar EMA, the 30-bar EMA above it too, the 2h and 4h
// returns non-negative, and price within 80 bps of its 480-bar high. QQQX
// trades slower and shallower, so it gets its own gentler dip rule and a
// slower exit. Positions are built in tranches (an initial slice, a
// confirmation slice when the bounce reclaims the 20-bar EMA, then adds on
// fresh 45-bar highs), trimmed in two take-profit steps, and closed by a
// hard stop, a trailing stop, a mid-trend EMA break after a grace period,
// or a 12-hour time cap. A drawdown breaker shrinks new risk after the
// equity peak slips, late-window entries are tapered, and a small-size
// top-up mode late in the window keeps the filled-trade count healthy on
// quiet days. Everything is deterministic: bar times and closes are the
// only inputs, sizes come from account state, and no clock, environment or
// randomness is read.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

const TRADE_ORDER = ['NVDAX', 'QQQX', 'TSLAX'] as const;
const SLOW_SPAN = 180;
const FAST_SPAN = 30;
const EXIT_SPAN = 70;
const CONFIRM_SPAN = 20;
const QQQ_EXIT_SPAN = 180;

const FIRST_TRADE_BAR = 180; // bars of history before the first entry
const LAST_ENTRY_BAR = 1425; // of the 1,440-bar window: no fresh entries after this
const TAPER_BAR = 1000;
const TAPER_FRAC = 0.55;

const DIP_LOOKBACK = 15;
const DIP_BPS = 24;
const JUMP_BPS = 18;
const RET60_MIN_BPS = -50;
const RET120_MIN_BPS = 10;
const RET240_MIN_BPS = 0;
const NEAR_HIGH_BPS = 80;
const NEAR_HIGH_BARS = 480;

const STOP_BPS = 90;
const TRAIL_BPS = 120;
const TRAIL_ARM_BPS = 40;
const EXIT_GRACE_BARS = 30;
const MAX_HOLD_BARS = 720;
const TP1_BPS = 130;
const TP1_FRAC = 35n; // percent of the position sold at TP1
const TP2_BPS = 190;
const TP2_FRAC = 30n;
const ADD_THRESHOLDS_BPS = [65, 140, 230];
const ADD_HIGH_BARS = 45;
const CONFIRM_WINDOW_BARS = 45;

const RISK_FRAC = 0.003; // equity fraction risked to the stop on a full-size entry
const WEIGHT_MAX = 0.32;
const WEIGHT_MIN = 0.08;
const INIT_FRAC = 0.62; // share of the target size sent as the first tranche
const CONFIRM_FRAC = 0.45; // confirmation tranche, as a share of target size
const ADD_FRAC = 0.4; // each continuation add, as a share of target size
const TOTAL_WEIGHT_CAP = 0.42;

const DD_HALF_BPS = 50; // equity drawdown that halves new risk
const DD_STOP_BPS = 110; // equity drawdown that stops new risk (small probes aside)
const DD_MIN_TRADES = 22;
const TOPUP_BAR = 1000;
const TOPUP_TRADE_FLOOR = 18;
const TOPUP_DIP_BPS = 14;
const TOPUP_NOTIONAL_USD = 50;

const QQQ_WEIGHT = 0.25;
const QQQ_STOP_BPS = 40;
const QQQ_TRAIL_BPS = 55;
const QQQ_TP_BPS = 55;
const QQQ_EXIT_GRACE_BARS = 60;
const QQQ_DIP_LOOKBACK = 30;
const QQQ_RET240_MIN_BPS = 12;
const QQQ_NEAR_HIGH_BPS = 70;

const COOLDOWN_BARS = 20;
const MAX_SLIPPAGE_BPS = 300;
const MIN_BUY_USD = 5;

// ---------------------------------------------------------------- per-symbol state

type OrderKind = 'entry' | 'confirm' | 'add' | 'exit' | 'trim';

interface SymState {
  closes: number[];
  emaSlow: number;
  emaFast: number;
  emaExit: number;
  emaConfirm: number;
  emaQqqExit: number;
  entryPrice: number;
  entryBar: number;
  entryClose: number;
  peak: number;
  initNotionalUsd: number;
  tp1Done: boolean;
  tp2Done: boolean;
  adds: number;
  confirmed: boolean;
  cooldownUntil: number;
  pendingEntry: boolean;
  pendingExit: boolean;
}

function freshState(): SymState {
  return {
    closes: [],
    emaSlow: 0,
    emaFast: 0,
    emaExit: 0,
    emaConfirm: 0,
    emaQqqExit: 0,
    entryPrice: 0,
    entryBar: -1,
    entryClose: 0,
    peak: 0,
    initNotionalUsd: 0,
    tp1Done: false,
    tp2Done: false,
    adds: 0,
    confirmed: false,
    cooldownUntil: -1,
    pendingEntry: false,
    pendingExit: false,
  };
}

const states = new Map<string, SymState>();
const orderKinds = new Map<string, { symbol: string; kind: OrderKind }>();
let orderCounter = 0;
let filledTrades = 0;
let equityPeakUsd = 0;

function emaStep(prev: number, value: number, span: number): number {
  return prev + (2 / (span + 1)) * (value - prev);
}

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  const scale = meta === undefined ? 0 : meta.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function retBps(closes: number[], lookback: number): number | null {
  if (closes.length <= lookback) return null;
  return (closes[closes.length - 1] / closes[closes.length - 1 - lookback] - 1) * 10000;
}

function highestClose(closes: number[], bars: number, includeCurrent: boolean): number {
  const end = includeCurrent ? closes.length : closes.length - 1;
  const start = Math.max(0, end - bars);
  let hi = 0;
  for (let j = start; j < end; j++) if (closes[j] > hi) hi = closes[j];
  return hi;
}

function recentVolBps(closes: number[]): number {
  const n = closes.length;
  const from = Math.max(1, n - 60);
  const rets: number[] = [];
  for (let j = from; j < n; j++) rets.push(Math.log(closes[j] / closes[j - 1]) * 10000);
  if (rets.length === 0) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function nextClientId(symbol: string, kind: OrderKind): string {
  orderCounter += 1;
  const id = `o${orderCounter}`;
  orderKinds.set(id, { symbol, kind });
  return id;
}

// ---------------------------------------------------------------- fills bookkeeping

function absorbFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const known = orderKinds.get(fill.client_id);
    if (known === undefined) continue;
    const st = states.get(known.symbol);
    if (st === undefined) continue;
    if (fill.status === 'filled') {
      filledTrades += 1;
      if (fill.side === 'buy' && known.kind === 'entry') {
        st.entryPrice = priceOf(state, known.symbol, fill.price);
        st.entryBar = batch.seq;
        st.peak = st.closes.length > 0 ? st.closes[st.closes.length - 1] : st.entryPrice;
        st.pendingEntry = false;
      } else if (fill.side === 'sell' && known.kind === 'exit') {
        st.pendingExit = false;
        st.entryPrice = 0;
        st.entryBar = -1;
        st.tp1Done = false;
        st.tp2Done = false;
        st.adds = 0;
        st.confirmed = false;
        st.cooldownUntil = batch.seq + COOLDOWN_BARS;
      }
    } else {
      // Rejected: undo the pending flag so the decision can be retried.
      if (known.kind === 'entry') {
        st.pendingEntry = false;
        st.cooldownUntil = batch.seq + 3;
      } else if (known.kind === 'exit') {
        st.pendingExit = false;
      } else if (known.kind === 'confirm') {
        st.confirmed = false;
      } else if (known.kind === 'add') {
        st.adds = Math.max(0, st.adds - 1);
      } else if (known.kind === 'trim') {
        st.tp1Done = false;
        st.tp2Done = false;
      }
    }
  }
}

// ---------------------------------------------------------------- strategy

function trendIntact(st: SymState, close: number): boolean {
  if (close <= st.emaSlow) return false;
  if (st.emaFast <= st.emaSlow) return false;
  const r60 = retBps(st.closes, 60);
  if (r60 !== null && r60 < RET60_MIN_BPS) return false;
  const r120 = retBps(st.closes, 120);
  if (r120 !== null && r120 < RET120_MIN_BPS) return false;
  const r240 = retBps(st.closes, 240);
  if (r240 !== null && r240 < RET240_MIN_BPS) return false;
  const hi = highestClose(st.closes, NEAR_HIGH_BARS + 1, true);
  if (hi > 0 && close < hi * (1 - NEAR_HIGH_BPS / 10000)) return false;
  return true;
}

function decideSymbol(
  state: BarsState,
  batch: Batch,
  symbol: string,
  st: SymState,
  equityUsd: number,
  sizeMult: number,
  cash: { remainingUsd: number },
  orders: OrderInput[],
): void {
  const seq = batch.seq;
  const close = st.closes[st.closes.length - 1];
  const held = state.positions.get(symbol);
  const qty = held === undefined ? 0n : held.qty;
  const isQqq = symbol === 'QQQX';

  if (qty > 0n) {
    if (st.entryPrice <= 0 && !st.pendingEntry) {
      // Safety net: a held position always gets an entry reference and exits.
      st.entryPrice = close;
      st.entryBar = seq;
      st.peak = close;
    }
    if (st.entryPrice <= 0) return;
    if (close > st.peak) st.peak = close;
    const pnlBps = (close / st.entryPrice - 1) * 10000;
    const heldBars = seq - st.entryBar;
    const stopBps = isQqq ? QQQ_STOP_BPS : STOP_BPS;
    const trailBps = isQqq ? QQQ_TRAIL_BPS : TRAIL_BPS;

    let leave = false;
    if (pnlBps <= -stopBps) leave = true;
    if (heldBars >= MAX_HOLD_BARS) leave = true;
    if (isQqq) {
      if (heldBars >= QQQ_EXIT_GRACE_BARS && close < st.emaQqqExit) leave = true;
    } else if (heldBars >= EXIT_GRACE_BARS && close < st.emaExit) {
      leave = true;
    }
    if (pnlBps >= TRAIL_ARM_BPS && close <= st.peak * (1 - trailBps / 10000)) leave = true;

    if (leave) {
      if (!st.pendingExit) {
        orders.push({
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId(symbol, 'exit'),
        });
        st.pendingExit = true;
      }
      return;
    }

    const tp1Bps = isQqq ? QQQ_TP_BPS : TP1_BPS;
    if (!st.tp1Done && pnlBps >= tp1Bps) {
      const sellQty = (qty * TP1_FRAC) / 100n;
      if (sellQty > 0n && Number(state.value(symbol, sellQty)) / 1e6 >= 1) {
        orders.push({
          side: 'sell',
          symbol,
          qty: sellQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId(symbol, 'trim'),
        });
        st.tp1Done = true;
        return;
      }
    }
    if (st.tp1Done && !st.tp2Done && pnlBps >= TP2_BPS) {
      const sellQty = (qty * TP2_FRAC) / 100n;
      if (sellQty > 0n && Number(state.value(symbol, sellQty)) / 1e6 >= 1) {
        orders.push({
          side: 'sell',
          symbol,
          qty: sellQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId(symbol, 'trim'),
        });
        st.tp2Done = true;
        return;
      }
    }

    const posValueUsd = Number(state.value(symbol, qty)) / 1e6;
    const roomUsd = TOTAL_WEIGHT_CAP * equityUsd - posValueUsd;

    if (
      !st.confirmed &&
      heldBars <= CONFIRM_WINDOW_BARS &&
      seq < LAST_ENTRY_BAR &&
      close >= st.emaConfirm &&
      close > st.entryClose
    ) {
      const want = (st.initNotionalUsd * CONFIRM_FRAC) / INIT_FRAC;
      const notional = Math.min(want, roomUsd, cash.remainingUsd * 0.98);
      if (notional >= MIN_BUY_USD) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(notional * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId(symbol, 'confirm'),
        });
        cash.remainingUsd -= notional;
        st.confirmed = true;
        return;
      }
    }

    if (st.adds < ADD_THRESHOLDS_BPS.length && seq < LAST_ENTRY_BAR) {
      const threshold = ADD_THRESHOLDS_BPS[st.adds];
      const priorHigh = highestClose(st.closes, ADD_HIGH_BARS, false);
      if (pnlBps >= threshold && priorHigh > 0 && close >= priorHigh) {
        const want = (st.initNotionalUsd * ADD_FRAC) / INIT_FRAC;
        const notional = Math.min(want, roomUsd, cash.remainingUsd * 0.98);
        if (notional >= MIN_BUY_USD) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(notional * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: nextClientId(symbol, 'add'),
          });
          cash.remainingUsd -= notional;
          st.adds += 1;
          return;
        }
      }
    }
    return;
  }

  // Flat: look for an entry.
  if (st.pendingEntry || seq < st.cooldownUntil || seq >= LAST_ENTRY_BAR) return;
  if (st.closes.length < 2) return;

  const topupActive = seq >= TOPUP_BAR && filledTrades < TOPUP_TRADE_FLOOR;
  let intact = trendIntact(st, close);
  if (topupActive && !isQqq && close > st.emaSlow * (1 - 30 / 10000)) intact = true;
  if (!intact) return;

  const prevClose = st.closes[st.closes.length - 2];
  let enter = false;
  let notionalUsd = 0;

  if (isQqq) {
    const r30 = retBps(st.closes, QQQ_DIP_LOOKBACK);
    const r240 = retBps(st.closes, 240);
    const dipThreshold = Math.max(5, 0.75 * recentVolBps(st.closes) * Math.sqrt(QQQ_DIP_LOOKBACK));
    const hi = highestClose(st.closes, NEAR_HIGH_BARS + 1, true);
    if (
      r30 !== null &&
      r30 <= -dipThreshold &&
      r240 !== null &&
      r240 >= QQQ_RET240_MIN_BPS &&
      hi > 0 &&
      close >= hi * (1 - QQQ_NEAR_HIGH_BPS / 10000)
    ) {
      enter = true;
      notionalUsd = Math.min(QQQ_WEIGHT * equityUsd * INIT_FRAC, cash.remainingUsd * 0.98);
    }
  } else {
    const dipThreshold = topupActive ? TOPUP_DIP_BPS : DIP_BPS;
    const rDip = retBps(st.closes, DIP_LOOKBACK);
    if (rDip !== null && rDip <= -dipThreshold && close >= prevClose) enter = true;
    if (!enter) {
      const r1 = retBps(st.closes, 1);
      const bar = state.latest.get(symbol);
      if (r1 !== null && r1 >= JUMP_BPS && bar !== undefined) {
        const high = priceOf(state, symbol, bar.h);
        const low = priceOf(state, symbol, bar.l);
        const range = high - low;
        if (range <= 0 || close >= high - 0.35 * range) enter = true;
      }
    }
    if (enter && topupActive) {
      notionalUsd = Math.min(TOPUP_NOTIONAL_USD, cash.remainingUsd * 0.98);
    } else if (enter) {
      let weight = RISK_FRAC / (STOP_BPS / 10000);
      weight = Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, weight));
      if (seq >= TAPER_BAR) weight *= TAPER_FRAC;
      weight *= sizeMult;
      notionalUsd = Math.min(weight * equityUsd * INIT_FRAC, cash.remainingUsd * 0.98);
    }
  }

  if (!enter || notionalUsd < MIN_BUY_USD) return;
  orders.push({
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(Math.floor(notionalUsd * 1e6)),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: nextClientId(symbol, 'entry'),
  });
  cash.remainingUsd -= notionalUsd;
  st.pendingEntry = true;
  st.initNotionalUsd = notionalUsd;
  st.entryClose = close;
  st.tp1Done = false;
  st.tp2Done = false;
  st.adds = 0;
  st.confirmed = topupActive && !isQqq;
}

// ---------------------------------------------------------------- main loop

await runBars({
  onHello(state) {
    equityPeakUsd = Number(state.equity) / 1e6;
    for (const symbol of TRADE_ORDER) {
      if (state.symbols.has(symbol)) states.set(symbol, freshState());
    }
  },

  onBatch(state, batch) {
    // Fold this batch's bars into the indicator state.
    for (const bar of batch.bars) {
      const st = states.get(bar.symbol);
      if (st === undefined) continue;
      const close = priceOf(state, bar.symbol, bar.c);
      if (st.closes.length === 0) {
        st.emaSlow = close;
        st.emaFast = close;
        st.emaExit = close;
        st.emaConfirm = close;
        st.emaQqqExit = close;
      } else {
        st.emaSlow = emaStep(st.emaSlow, close, SLOW_SPAN);
        st.emaFast = emaStep(st.emaFast, close, FAST_SPAN);
        st.emaExit = emaStep(st.emaExit, close, EXIT_SPAN);
        st.emaConfirm = emaStep(st.emaConfirm, close, CONFIRM_SPAN);
        st.emaQqqExit = emaStep(st.emaQqqExit, close, QQQ_EXIT_SPAN);
      }
      st.closes.push(close);
      if (st.closes.length > 1600) st.closes.splice(0, st.closes.length - 1600);
    }

    absorbFills(state, batch);
    if (state.warmingUp || batch.seq < FIRST_TRADE_BAR) return [];

    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd > equityPeakUsd) equityPeakUsd = equityUsd;
    const drawdownBps = equityPeakUsd > 0 ? ((equityPeakUsd - equityUsd) / equityPeakUsd) * 10000 : 0;
    let sizeMult = 1;
    if (drawdownBps >= DD_HALF_BPS) sizeMult = 0.55;
    if (drawdownBps >= DD_STOP_BPS) sizeMult = filledTrades < DD_MIN_TRADES ? 0.3 : 0;

    const cash = { remainingUsd: Number(state.cash) / 1e6 };
    const orders: OrderInput[] = [];
    for (const symbol of TRADE_ORDER) {
      const st = states.get(symbol);
      if (st === undefined || st.closes.length === 0) continue;
      decideSymbol(state, batch, symbol, st, equityUsd, sizeMult, cash, orders);
      if (orders.length >= 16) break;
    }
    return orders.slice(0, 16);
  },
});
