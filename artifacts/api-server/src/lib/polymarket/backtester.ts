/**
 * High-fidelity backtest engine using real Polymarket CLOB price history.
 *
 * Fill model mirrors the live bot exactly:
 *   - BID fills only when next price ≤ bid  (price must CROSS)
 *   - ASK fills only when next price ≥ ask
 *   - 2% Polymarket fee per fill
 *   - 30% adverse-selection model (price moves against us after fill)
 *   - 1.5% of balance risk per trade (same as live engine)
 *   - Kill switch at 80% of start balance
 *
 * Uses the currently loaded live markets (volatility-ranked) for the best
 * candidate pool.  Falls back to fetching fresh markets if none are loaded.
 */

import {
  fetchTopMarkets,
  fetchPriceHistory,
  fetchOrderBook,
  searchMarkets,
  fetchVolatility,
  type PolyMarket,
  type PricePoint,
} from "./client.js";
import { getMarkets } from "../trading/markets.js";
import { addLog } from "../trading/logger.js";
import { logger } from "../logger.js";

// ─────────────────────────────────────────────────────────
//  Public types
// ─────────────────────────────────────────────────────────

export interface BacktestMarketResult {
  question: string;
  category: string;
  pricePoints: number;
  trades: number;
  wins: number;
  pnl: number;
  fees: number;
  startPrice: number;
  endPrice: number;
  priceHistory: number[];
  volatility: number;
}

export interface RealBacktestResult {
  markets: BacktestMarketResult[];
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  totalFees: number;
  finalBalance: number;
  maxDrawdown: number;
  sharpe: number;
  bestTrade: number;
  worstTrade: number;
  durationMs: number;
  dataSource: string;
  marketsAnalyzed: number;
  historyDays: number;
  adverseSelectionEvents: number;
}

// ─────────────────────────────────────────────────────────
//  Constants (must match live engine)
// ─────────────────────────────────────────────────────────

const FEE_RATE = 0.02;               // 2% Polymarket fee
const ADVERSE_SELECTION_PROB = 0.30; // 30% chance price moves against us
const ADVERSE_SHIFT_MIN = 0.03;      // 3–7% adverse price shift
const ADVERSE_SHIFT_MAX = 0.07;
const RISK_PCT = 0.015;              // 1.5% of balance per trade
const KILL_SWITCH = 0.80;            // stop if balance < 80% of start
const MIN_SPREAD_CENTS = 0.04;       // skip if spread ≤ 4¢ (unprofitable after 2×2% fee)
const MIN_PRICE = 0.08;              // skip extremes (same as live filter)
const MAX_PRICE = 0.92;

// ─────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────

function calcMmSpread(
  midprice: number,
  liquidity: number
): { bid: number; ask: number } | null {
  if (midprice < MIN_PRICE || midprice > MAX_PRICE) return null;

  // Tighter spread for liquid markets, wider for illiquid — mirrors aiAnalyzer logic
  const liquidityFactor = Math.max(0.6, Math.min(2.5, 400_000 / Math.max(liquidity, 100)));
  const halfSpread = Math.max(0.025, 0.025 * liquidityFactor);

  const bid = Math.max(0.01, midprice - halfSpread);
  const ask = Math.min(0.99, midprice + halfSpread);

  if (ask - bid <= MIN_SPREAD_CENTS) return null; // not profitable

  return { bid, ask };
}

function calcSize(balance: number, price: number): number {
  const riskDollars = balance * RISK_PCT;
  return Math.max(1, Math.floor(riskDollars / Math.max(price, 0.01)));
}

// ─────────────────────────────────────────────────────────
//  Single-market backtest replay
// ─────────────────────────────────────────────────────────

interface TradeRecord {
  pnl: number;
  gross: number;
  fee: number;
  adverseSelection: boolean;
}

function backtestMarket(
  market: { question: string; category: string; liquidity: number; volatility?: number },
  history: PricePoint[],
  balance: { value: number },
  allTrades: TradeRecord[],
  killFloor: number,
  adverseEventsRef: { count: number }
): BacktestMarketResult {
  if (history.length < 3) {
    return {
      question: market.question,
      category: market.category,
      pricePoints: history.length,
      trades: 0,
      wins: 0,
      pnl: 0,
      fees: 0,
      startPrice: history[0]?.p ?? 0,
      endPrice: history[history.length - 1]?.p ?? 0,
      priceHistory: history.slice(-120).map((h) => h.p), // last 5 days for chart
      volatility: market.volatility ?? 0,
    };
  }

  let trades = 0;
  let wins = 0;
  let pnl = 0;
  let fees = 0;

  for (let i = 0; i < history.length - 2; i++) {
    if (balance.value <= killFloor) break;

    const currentMid = history[i].p;
    const nextPrice = history[i + 1].p;

    const spread = calcMmSpread(currentMid, market.liquidity);
    if (!spread) continue;

    const { bid, ask } = spread;
    const size = calcSize(balance.value, currentMid);
    if (size <= 0) continue;

    // ── BID FILL: next price ≤ bid (someone sold into our bid) ──────────────
    if (nextPrice <= bid) {
      // We bought at bid.  Exit at candle i+2 (hold one period).
      let exitPrice = history[i + 2]?.p ?? nextPrice;

      // Adverse selection: 30% chance the fill was informed — price drops further
      const wasAdverse = Math.random() < ADVERSE_SELECTION_PROB;
      if (wasAdverse) {
        const shift = ADVERSE_SHIFT_MIN + Math.random() * (ADVERSE_SHIFT_MAX - ADVERSE_SHIFT_MIN);
        exitPrice = Math.max(0.01, exitPrice * (1 - shift));
        adverseEventsRef.count++;
      }

      const grossPnl = (exitPrice - bid) * size;
      const fee = bid * size * FEE_RATE;
      const netPnl = grossPnl - fee;

      balance.value += netPnl;
      pnl += netPnl;
      fees += fee;
      trades++;
      if (netPnl > 0) wins++;

      allTrades.push({ pnl: netPnl, gross: grossPnl, fee, adverseSelection: wasAdverse });
    }

    if (balance.value <= killFloor) break;

    // ── ASK FILL: next price ≥ ask (someone bought our ask) ─────────────────
    if (nextPrice >= ask) {
      // We sold (short) at ask.  Buy back at candle i+2.
      let exitPrice = history[i + 2]?.p ?? nextPrice;

      const wasAdverse = Math.random() < ADVERSE_SELECTION_PROB;
      if (wasAdverse) {
        const shift = ADVERSE_SHIFT_MIN + Math.random() * (ADVERSE_SHIFT_MAX - ADVERSE_SHIFT_MIN);
        exitPrice = Math.min(0.99, exitPrice * (1 + shift));
        adverseEventsRef.count++;
      }

      const grossPnl = (ask - exitPrice) * size;
      const fee = ask * size * FEE_RATE;
      const netPnl = grossPnl - fee;

      balance.value += netPnl;
      pnl += netPnl;
      fees += fee;
      trades++;
      if (netPnl > 0) wins++;

      allTrades.push({ pnl: netPnl, gross: grossPnl, fee, adverseSelection: wasAdverse });
    }
  }

  return {
    question: market.question,
    category: market.category,
    pricePoints: history.length,
    trades,
    wins,
    pnl,
    fees,
    startPrice: history[0].p,
    endPrice: history[history.length - 1].p,
    priceHistory: history.slice(-120).map((h) => h.p),
    volatility: market.volatility ?? 0,
  };
}

// ─────────────────────────────────────────────────────────
//  Main export
// ─────────────────────────────────────────────────────────

export async function runRealBacktest(
  startBalance = 10000,
  historyDays: 7 | 30 = 30
): Promise<RealBacktestResult> {
  const start = Date.now();
  const interval = historyDays >= 30 ? "1m" : "1w";

  await addLog(
    "INFO",
    `📡 Real backtest starting — ${historyDays}d history, $${startBalance} balance, live fill model`,
    null
  );

  // ── 1. Build candidate pool optimized for PRICE HISTORY DEPTH ───────────────
  //
  // Strategy for backtesting is different from live trading:
  //   Live trading: prefer SHORT-TERM volatile markets (best for crossing)
  //   Backtesting: prefer LONG-LIVED markets with many price candles
  //
  // Long-lived markets (political, macro, sports seasons) have been open for
  // months → hundreds/thousands of hourly candles → thousands of backtest fills.
  //
  // We fetch a large general pool sorted by volume (established/liquid markets
  // tend to be long-lived), filter to tradeable range, then PRIORITIZE markets
  // whose actual price history has the most data points.

  await addLog("INFO", "Fetching long-history market pool for backtest...", null);

  // Fetch broad pool by volume — established markets have more history
  const rawCandidates = await fetchTopMarkets(150);

  // Quick parallel midpoint filter
  const midpointResults = await Promise.allSettled(
    rawCandidates.map(async (pm) => {
      const book = await fetchOrderBook(pm.yesTokenId);
      return { pm, book, mid: book.midpoint };
    })
  );

  const inRange = midpointResults
    .filter(
      (r): r is PromiseFulfilledResult<{ pm: PolyMarket; book: Awaited<ReturnType<typeof fetchOrderBook>>; mid: number }> =>
        r.status === "fulfilled" && r.value.mid >= MIN_PRICE && r.value.mid <= MAX_PRICE
    )
    .map((r) => r.value);

  logger.info({ found: inRange.length }, "Backtest candidate pool in range");

  // Fetch price history for ALL in-range candidates in parallel to find which
  // have the most data points (= most backtest opportunities)
  const histories = await Promise.allSettled(
    inRange.map(async ({ pm }) => {
      const hist = await fetchPriceHistory(pm.yesTokenId, interval, 60);
      return { pm, hist };
    })
  );

  type CandidateWithHistory = {
    pm: PolyMarket;
    book: Awaited<ReturnType<typeof fetchOrderBook>>;
    mid: number;
    hist: PricePoint[];
  };

  const withHistory: CandidateWithHistory[] = [];
  for (let i = 0; i < inRange.length; i++) {
    const h = histories[i];
    if (h.status === "fulfilled" && h.value.hist.length >= 10) {
      withHistory.push({ ...inRange[i], hist: h.value.hist });
    }
  }

  // Sort by price history depth (most data points first) then take top 30
  withHistory.sort((a, b) => b.hist.length - a.hist.length);
  const selected = withHistory.slice(0, 30);

  const totalPts = selected.reduce((s, c) => s + c.hist.length, 0);
  await addLog(
    "INFO",
    `📊 Selected ${selected.length} markets with ${totalPts.toLocaleString()} total price points — running backtest...`,
    null
  );

  // Build liveCandidates from selected (already have history)
  type CandidateMarket = {
    id: string;
    question: string;
    category: string;
    yesPrice: number;
    noPrice: number;
    volume: number;
    liquidity: number;
    endDate: string;
    priceHistory: number[];
    drift: number;
    yesTokenId?: string;
    noTokenId?: string;
    conditionId?: string;
    volatility?: number;
  };

  const liveCandidates: CandidateMarket[] = selected.map(({ pm, mid }) => ({
    id: pm.conditionId,
    question: pm.question,
    category: pm.category ?? "General",
    yesPrice: mid,
    noPrice: 1 - mid,
    volume: pm.volume,
    liquidity: pm.liquidity,
    endDate: pm.endDate,
    priceHistory: [mid],
    drift: 0,
    yesTokenId: pm.yesTokenId,
    noTokenId: pm.noTokenId,
    conditionId: pm.conditionId,
    volatility: 0,
  }));

  // Store pre-fetched histories for replay (skip second fetch below)
  const preloadedHistories = new Map<string, PricePoint[]>(
    selected.map(({ pm, hist }) => [pm.conditionId, hist])
  );

  // ── 2. Pair candidates with their pre-fetched price histories ──────────────
  type MarketWithHistory = {
    market: typeof liveCandidates[0];
    history: PricePoint[];
  };

  const validPairs: MarketWithHistory[] = liveCandidates
    .map((m) => {
      const hist = preloadedHistories.get(m.id);
      return hist && hist.length >= 3 ? { market: m, history: hist } : null;
    })
    .filter((p): p is MarketWithHistory => p !== null);

  // ── 3. Replay price history market by market ────────────────────────────────
  const balance = { value: startBalance };
  const killFloor = startBalance * KILL_SWITCH;
  const allTrades: TradeRecord[] = [];
  const adverseEventsRef = { count: 0 };
  let maxBalance = startBalance;
  let minBalance = startBalance;

  const marketResults: BacktestMarketResult[] = [];

  for (const { market, history } of validPairs) {
    if (balance.value <= killFloor) {
      await addLog("WARN", `🛑 Kill switch: balance $${balance.value.toFixed(2)} — stopping`, null);
      break;
    }

    const result = backtestMarket(
      {
        question: market.question,
        category: market.category,
        liquidity: market.liquidity,
        volatility: market.volatility,
      },
      history,
      balance,
      allTrades,
      killFloor,
      adverseEventsRef
    );

    marketResults.push(result);
    if (balance.value > maxBalance) maxBalance = balance.value;
    if (balance.value < minBalance) minBalance = balance.value;

    logger.debug({ market: market.question.slice(0, 40), trades: result.trades, pnl: result.pnl.toFixed(2) }, "Market backtest done");
  }

  // ── 4. Aggregate statistics ─────────────────────────────────────────────────
  const totalTrades = allTrades.length;
  const wins = allTrades.filter((t) => t.pnl > 0).length;
  const losses = totalTrades - wins;
  const totalPnl = balance.value - startBalance;
  const totalFees = allTrades.reduce((s, t) => s + t.fee, 0);

  const mean = totalTrades > 0 ? allTrades.reduce((s, t) => s + t.pnl, 0) / totalTrades : 0;
  const variance =
    totalTrades > 1
      ? allTrades.reduce((s, t) => s + Math.pow(t.pnl - mean, 2), 0) / (totalTrades - 1)
      : 0;
  const sharpe = variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(totalTrades) : 0;

  const bestTrade = totalTrades > 0 ? Math.max(...allTrades.map((t) => t.pnl)) : 0;
  const worstTrade = totalTrades > 0 ? Math.min(...allTrades.map((t) => t.pnl)) : 0;
  const maxDrawdown = maxBalance > 0 ? (maxBalance - minBalance) / maxBalance : 0;

  const pnlStr = totalPnl >= 0 ? `+$${totalPnl.toFixed(2)}` : `-$${Math.abs(totalPnl).toFixed(2)}`;
  const adversePct = totalTrades > 0 ? ((adverseEventsRef.count / totalTrades) * 100).toFixed(1) : "0";

  await addLog(
    "INFO",
    `🏁 Backtest complete — ${totalTrades.toLocaleString()} trades | ${validPairs.length} markets | P&L: ${pnlStr} | Win rate: ${totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : 0}% | Fees: $${totalFees.toFixed(2)} | Adverse sel: ${adversePct}% | Sharpe: ${sharpe.toFixed(2)}`,
    null
  );

  return {
    markets: marketResults.sort((a, b) => b.trades - a.trades),
    totalTrades,
    wins,
    losses,
    winRate: totalTrades > 0 ? wins / totalTrades : 0,
    totalPnl,
    totalFees,
    finalBalance: balance.value,
    maxDrawdown,
    sharpe,
    bestTrade,
    worstTrade,
    durationMs: Date.now() - start,
    dataSource: `Polymarket CLOB API — ${historyDays}d real price history`,
    marketsAnalyzed: validPairs.length,
    historyDays,
    adverseSelectionEvents: adverseEventsRef.count,
  };
}
