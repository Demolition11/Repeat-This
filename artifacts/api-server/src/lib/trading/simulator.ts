import { db } from "@workspace/db";
import {
  tradesTable,
  positionsTable,
  botStateTable,
  botLogsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import { getMarkets } from "./markets.js";
import { addLog } from "./logger.js";
import { broadcast } from "./wsManager.js";
import { logger } from "../logger.js";

export interface SimulationResult {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  finalBalance: number;
  maxDrawdown: number;
  sharpe: number;
  avgTradeSize: number;
  bestTrade: number;
  worstTrade: number;
  durationMs: number;
}

function mmSpread(yesPrice: number, liquidity: number, balance: number): { bid: number; ask: number; size: number } {
  // Tighter spread in liquid markets, wider in illiquid
  const base = 0.025;
  const liquidityFactor = Math.max(0.5, Math.min(2.0, 200000 / liquidity));
  const spread = base * liquidityFactor;

  // Avoid trading near resolution (< 5¢ or > 95¢)
  if (yesPrice < 0.05 || yesPrice > 0.95) {
    return { bid: 0, ask: 0, size: 0 };
  }

  const bid = Math.max(0.01, yesPrice - spread / 2);
  const ask = Math.min(0.99, yesPrice + spread / 2);

  // Scale size to 1-2% of current balance (Kelly-like, risk-adjusted)
  const distance = Math.abs(yesPrice - 0.5);
  const pctRisk = 0.015 - distance * 0.01; // 0.5-1.5% of balance per trade
  const rawSize = balance * pctRisk / yesPrice;
  const size = Math.round(Math.max(1, Math.min(rawSize, balance * 0.05 / yesPrice)));

  return { bid, ask, size };
}

function simulateFill(orderPrice: number, currentPrice: number): boolean {
  const diff = Math.abs(currentPrice - orderPrice);
  return Math.random() < Math.max(0, 0.75 - diff * 15);
}

export async function runFastSimulation(targetTrades: number, customStartBalance?: number): Promise<SimulationResult> {
  const start = Date.now();
  const markets = getMarkets();

  // Use custom start balance if provided, otherwise read from bot state
  const stateRows = await db.select().from(botStateTable).limit(1);
  const startBalance = customStartBalance ?? (stateRows.length > 0 ? stateRows[0].balance : 10000);
  let balance = startBalance;

  let wins = 0;
  let losses = 0;
  let totalPnl = 0;
  let completedTrades = 0;
  let maxBalance = balance;
  let minBalance = balance;
  let pnlSum = 0;
  let pnlSumSq = 0;
  let bestTrade = -Infinity;
  let worstTrade = Infinity;

  // KILL SWITCH: stop if balance drops below 80% of start (20% max drawdown)
  const killSwitchFloor = startBalance * 0.80;
  // For very small deposits ($100), floor = $80

  await addLog("INFO", `⚡ Fast simulation started — target: ${targetTrades} trades`, null);

  const tradeInserts = [];

  for (let i = 0; i < targetTrades; i++) {
    // Kill switch
    if (balance <= killSwitchFloor) {
      await addLog(
        "WARN",
        `🛑 Kill switch triggered at trade #${completedTrades} — balance $${balance.toFixed(2)} fell below 20% drawdown floor ($${killSwitchFloor.toFixed(2)})`,
        null
      );
      break;
    }

    // Pick random market and simulate price movement
    const market = markets[Math.floor(Math.random() * markets.length)];
    const priceNoise = (Math.random() - 0.5) * 0.02;
    const simulatedPrice = Math.max(0.02, Math.min(0.98, market.yesPrice + priceNoise));

    const { bid, ask, size } = mmSpread(simulatedPrice, market.liquidity, balance);
    if (size === 0) continue;

    // Simulate BID fill
    if (simulateFill(bid, simulatedPrice)) {
      const fillPrice = simulatedPrice;
      const exitPrice = Math.max(0.01, fillPrice + (Math.random() - 0.45) * 0.04);
      const pnl = (exitPrice - bid) * size;

      balance += pnl;
      totalPnl += pnl;
      pnlSum += pnl;
      pnlSumSq += pnl * pnl;
      completedTrades++;

      if (pnl > 0) wins++; else losses++;
      if (pnl > bestTrade) bestTrade = pnl;
      if (pnl < worstTrade) worstTrade = pnl;
      if (balance > maxBalance) maxBalance = balance;
      if (balance < minBalance) minBalance = balance;

      tradeInserts.push({
        marketId: market.id,
        marketQuestion: market.question,
        side: "BUY" as const,
        outcome: "YES" as const,
        price: bid,
        size,
        pnl,
      });
    }

    // Simulate ASK fill
    if (simulateFill(ask, simulatedPrice)) {
      const pnl = (ask - simulatedPrice) * size;

      balance += pnl;
      totalPnl += pnl;
      pnlSum += pnl;
      pnlSumSq += pnl * pnl;
      completedTrades++;

      if (pnl > 0) wins++; else losses++;
      if (pnl > bestTrade) bestTrade = pnl;
      if (pnl < worstTrade) worstTrade = pnl;
      if (balance > maxBalance) maxBalance = balance;
      if (balance < minBalance) minBalance = balance;

      tradeInserts.push({
        marketId: market.id,
        marketQuestion: market.question,
        side: "SELL" as const,
        outcome: "YES" as const,
        price: ask,
        size,
        pnl,
      });
    }
  }

  // Batch insert all trades (chunks of 100 for DB performance)
  const CHUNK = 100;
  for (let i = 0; i < tradeInserts.length; i += CHUNK) {
    await db.insert(tradesTable).values(tradeInserts.slice(i, i + CHUNK));
  }

  // Update bot state balance
  if (stateRows.length > 0) {
    await db
      .update(botStateTable)
      .set({
        balance,
        totalPnl: (stateRows[0].totalPnl ?? 0) + totalPnl,
        totalTrades: (stateRows[0].totalTrades ?? 0) + completedTrades,
        wins: (stateRows[0].wins ?? 0) + wins,
        updatedAt: new Date(),
      })
      .where(eq(botStateTable.id, stateRows[0].id));
  }

  const maxDrawdown = maxBalance > 0 ? (maxBalance - minBalance) / maxBalance : 0;
  const mean = completedTrades > 0 ? pnlSum / completedTrades : 0;
  const variance = completedTrades > 1 ? pnlSumSq / completedTrades - mean * mean : 0;
  const sharpe = variance > 0 ? mean / Math.sqrt(variance) : 0;

  const result: SimulationResult = {
    totalTrades: completedTrades,
    wins,
    losses,
    winRate: completedTrades > 0 ? wins / completedTrades : 0,
    totalPnl,
    finalBalance: balance,
    maxDrawdown,
    sharpe,
    avgTradeSize: tradeInserts.length > 0 ? tradeInserts.reduce((s, t) => s + t.size, 0) / tradeInserts.length : 0,
    bestTrade: bestTrade === -Infinity ? 0 : bestTrade,
    worstTrade: worstTrade === Infinity ? 0 : worstTrade,
    durationMs: Date.now() - start,
  };

  const pnlStr = totalPnl >= 0 ? `+$${totalPnl.toFixed(2)}` : `-$${Math.abs(totalPnl).toFixed(2)}`;
  await addLog(
    "INFO",
    `✅ Simulation complete — ${completedTrades} trades | P&L: ${pnlStr} | Win rate: ${(result.winRate * 100).toFixed(1)}% | Sharpe: ${sharpe.toFixed(2)} | Time: ${result.durationMs}ms`,
    JSON.stringify({ balance, maxDrawdown: (maxDrawdown * 100).toFixed(1) + "%" })
  );

  broadcast("status", {
    running: false,
    startedAt: null,
    balance,
    pnl: totalPnl,
    pnlPercent: ((balance - startBalance) / startBalance) * 100,
    totalTrades: completedTrades,
    winRate: result.winRate,
    sharpe,
    fillsPerSecond: 0,
    spread: 0.025,
    inventory: 0,
    totalTokensUsed: 0,
    claudeCallsTotal: 0,
  });

  return result;
}
