import { fetchTopMarkets, fetchPriceHistory, fetchOrderBook, type PolyMarket, type PricePoint } from "./client.js";
import { addLog } from "../trading/logger.js";

export interface BacktestMarketResult {
  question: string;
  category: string;
  pricePoints: number;
  trades: number;
  wins: number;
  pnl: number;
  startPrice: number;
  endPrice: number;
  priceHistory: number[];
}

export interface RealBacktestResult {
  markets: BacktestMarketResult[];
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  finalBalance: number;
  maxDrawdown: number;
  sharpe: number;
  bestTrade: number;
  worstTrade: number;
  durationMs: number;
  dataSource: string;
  marketsAnalyzed: number;
}

interface TradeRecord {
  pnl: number;
}

function calcSpread(price: number, liquidity: number): { bid: number; ask: number } {
  // Realistic spread: tighter for liquid markets, wider for illiquid
  const base = 0.02;
  const liquidityAdj = Math.max(0.5, Math.min(2.5, 500000 / Math.max(liquidity, 100)));
  const halfSpread = (base * liquidityAdj) / 2;

  // Avoid extremes
  if (price < 0.04 || price > 0.96) return { bid: 0, ask: 0 };

  return {
    bid: Math.max(0.01, price - halfSpread),
    ask: Math.min(0.99, price + halfSpread),
  };
}

function calcTradeSize(balance: number, price: number): number {
  // Risk 1% of balance per trade, minimum 1 share
  const riskAmount = balance * 0.01;
  return Math.max(1, Math.round(riskAmount / Math.max(price, 0.01)));
}

/** Run market-making backtest on a single market's price history */
function backtestMarket(
  market: PolyMarket,
  history: PricePoint[],
  balance: { value: number },
  allTrades: TradeRecord[],
  killFloor: number
): BacktestMarketResult {
  if (history.length < 3) {
    return {
      question: market.question,
      category: market.category,
      pricePoints: history.length,
      trades: 0,
      wins: 0,
      pnl: 0,
      startPrice: history[0]?.p ?? 0,
      endPrice: history[history.length - 1]?.p ?? 0,
      priceHistory: history.map((h) => h.p),
    };
  }

  let trades = 0;
  let wins = 0;
  let pnl = 0;

  // Replay price history: at each candle, attempt to post bid/ask
  // If next candle moves through our bid/ask → fill
  for (let i = 0; i < history.length - 2; i++) {
    if (balance.value <= killFloor) break;

    const price = history[i].p;
    const nextPrice = history[i + 1].p;
    const { bid, ask } = calcSpread(price, market.liquidity);
    if (bid === 0) continue;

    const size = calcTradeSize(balance.value, price);

    // BID fill: next candle's price ≤ our bid → someone sold to us
    if (nextPrice <= bid) {
      // We bought at `bid`, value is now `nextPrice`
      // We'll exit at the candle after next (or hold at nextPrice)
      const exitPrice = history[i + 2]?.p ?? nextPrice;
      const tradePnl = (exitPrice - bid) * size;
      balance.value += tradePnl;
      pnl += tradePnl;
      trades++;
      if (tradePnl > 0) wins++;
      allTrades.push({ pnl: tradePnl });
    }

    // ASK fill: next candle's price ≥ our ask → someone bought from us
    if (nextPrice >= ask) {
      // We sold at `ask`, we need to buy back at exitPrice
      const exitPrice = history[i + 2]?.p ?? nextPrice;
      const tradePnl = (ask - exitPrice) * size;
      balance.value += tradePnl;
      pnl += tradePnl;
      trades++;
      if (tradePnl > 0) wins++;
      allTrades.push({ pnl: tradePnl });
    }
  }

  return {
    question: market.question,
    category: market.category,
    pricePoints: history.length,
    trades,
    wins,
    pnl,
    startPrice: history[0].p,
    endPrice: history[history.length - 1].p,
    priceHistory: history.map((h) => h.p),
  };
}

export async function runRealBacktest(startBalance = 10000): Promise<RealBacktestResult> {
  const start = Date.now();

  await addLog("INFO", `🌐 Fetching real Polymarket data for backtesting...`, null);

  // 1. Fetch top markets
  const markets = await fetchTopMarkets(12);
  await addLog(
    "INFO",
    `📊 Loaded ${markets.length} real Polymarket markets — fetching price history...`,
    null
  );

  // 2. Fetch price history for all markets in parallel
  const histories = await Promise.allSettled(
    markets.map((m) => fetchPriceHistory(m.yesTokenId, "1w", 60))
  );

  const validPairs: { market: PolyMarket; history: PricePoint[] }[] = [];
  for (let i = 0; i < markets.length; i++) {
    const h = histories[i];
    if (h.status === "fulfilled" && h.value.length >= 3) {
      validPairs.push({ market: markets[i], history: h.value });
    }
  }

  await addLog(
    "INFO",
    `✅ Price history loaded for ${validPairs.length}/${markets.length} markets — running backtest...`,
    null
  );

  // 3. Run backtest across all markets
  const balance = { value: startBalance };
  const killFloor = startBalance * 0.80;
  const allTrades: TradeRecord[] = [];
  let maxBalance = startBalance;
  let minBalance = startBalance;

  const marketResults: BacktestMarketResult[] = [];

  for (const { market, history } of validPairs) {
    if (balance.value <= killFloor) {
      await addLog("WARN", `🛑 Kill switch: balance $${balance.value.toFixed(2)} — stopping`, null);
      break;
    }
    const result = backtestMarket(market, history, balance, allTrades, killFloor);
    marketResults.push(result);
    if (balance.value > maxBalance) maxBalance = balance.value;
    if (balance.value < minBalance) minBalance = balance.value;
  }

  // 4. Calculate aggregate stats
  const totalTrades = allTrades.length;
  const wins = allTrades.filter((t) => t.pnl > 0).length;
  const losses = totalTrades - wins;
  const totalPnl = balance.value - startBalance;

  const mean = totalTrades > 0 ? allTrades.reduce((s, t) => s + t.pnl, 0) / totalTrades : 0;
  const variance =
    totalTrades > 1
      ? allTrades.reduce((s, t) => s + Math.pow(t.pnl - mean, 2), 0) / totalTrades
      : 0;
  const sharpe = variance > 0 ? mean / Math.sqrt(variance) : 0;

  const bestTrade = totalTrades > 0 ? Math.max(...allTrades.map((t) => t.pnl)) : 0;
  const worstTrade = totalTrades > 0 ? Math.min(...allTrades.map((t) => t.pnl)) : 0;
  const maxDrawdown = maxBalance > 0 ? (maxBalance - minBalance) / maxBalance : 0;

  const pnlStr = totalPnl >= 0 ? `+$${totalPnl.toFixed(2)}` : `-$${Math.abs(totalPnl).toFixed(2)}`;
  await addLog(
    "INFO",
    `🏁 Real backtest complete — ${totalTrades} trades | ${validPairs.length} markets | P&L: ${pnlStr} | Win rate: ${totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : 0}%`,
    null
  );

  return {
    markets: marketResults,
    totalTrades,
    wins,
    losses,
    winRate: totalTrades > 0 ? wins / totalTrades : 0,
    totalPnl,
    finalBalance: balance.value,
    maxDrawdown,
    sharpe,
    bestTrade,
    worstTrade,
    durationMs: Date.now() - start,
    dataSource: "Polymarket CLOB API (real historical prices)",
    marketsAnalyzed: validPairs.length,
  };
}
