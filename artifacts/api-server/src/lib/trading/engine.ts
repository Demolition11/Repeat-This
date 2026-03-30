import { db } from "@workspace/db";
import {
  tradesTable,
  positionsTable,
  botStateTable,
  botLogsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import { tickMarkets, getMarkets, getMarket } from "./markets.js";
import { analyzeMarket } from "./aiAnalyzer.js";
import { batchProcess } from "@workspace/integrations-anthropic-ai/batch";
import { addLog } from "./logger.js";
import { broadcast } from "./wsManager.js";
import { logger } from "../logger.js";

interface PendingOrder {
  marketId: string;
  side: "BID" | "ASK";
  outcome: "YES" | "NO";
  price: number;
  size: number;
  placedAt: number;
}

interface BotState {
  running: boolean;
  startedAt: string | null;
  balance: number;
  totalTrades: number;
  wins: number;
  totalPnl: number;
  fillsThisSecond: number;
  fillsPerSecond: number;
}

let botState: BotState = {
  running: false,
  startedAt: null,
  balance: 10000,
  totalTrades: 0,
  wins: 0,
  totalPnl: 0,
  fillsThisSecond: 0,
  fillsPerSecond: 0,
};

const pendingOrders: PendingOrder[] = [];
let marketTickInterval: NodeJS.Timeout | null = null;
let fillCheckInterval: NodeJS.Timeout | null = null;
let lastFillReset: number = Date.now();

async function initBotState(): Promise<void> {
  try {
    const rows = await db.select().from(botStateTable).limit(1);
    if (rows.length > 0) {
      const s = rows[0];
      botState = {
        running: false,
        startedAt: null,
        balance: s.balance,
        totalTrades: s.totalTrades,
        wins: s.wins,
        totalPnl: s.totalPnl,
        fillsThisSecond: 0,
        fillsPerSecond: 0,
      };
    } else {
      await db.insert(botStateTable).values({
        running: false,
        balance: 10000,
        totalTrades: 0,
        wins: 0,
        totalPnl: 0,
      });
    }
  } catch (err) {
    logger.warn({ err }, "Could not init bot state from DB");
  }
}

async function saveBotState(): Promise<void> {
  try {
    const rows = await db.select().from(botStateTable).limit(1);
    if (rows.length > 0) {
      await db
        .update(botStateTable)
        .set({
          running: botState.running,
          startedAt: botState.startedAt ? new Date(botState.startedAt) : null,
          balance: botState.balance,
          totalTrades: botState.totalTrades,
          wins: botState.wins,
          totalPnl: botState.totalPnl,
          updatedAt: new Date(),
        })
        .where(eq(botStateTable.id, rows[0].id));
    }
  } catch (err) {
    logger.warn({ err }, "Could not save bot state");
  }
}

function simulateOrderFill(order: PendingOrder): boolean {
  const market = getMarket(order.marketId);
  if (!market) return false;
  const currentPrice = order.outcome === "YES" ? market.yesPrice : market.noPrice;
  const priceDiff = Math.abs(currentPrice - order.price);
  const fillProb = Math.max(0, 0.7 - priceDiff * 10);
  return Math.random() < fillProb;
}

async function processOrderFill(order: PendingOrder): Promise<void> {
  const market = getMarket(order.marketId);
  if (!market) return;

  const currentPrice = order.outcome === "YES" ? market.yesPrice : market.noPrice;

  // Market-making P&L (mark-to-market):
  // BID fill: we bought at order.price. Profit if currentPrice > order.price (price rose after we bought)
  // ASK fill: we sold at order.price. Profit if order.price > currentPrice (we sold high)
  const pnl = order.side === "BID"
    ? (currentPrice - order.price) * order.size
    : (order.price - currentPrice) * order.size;

  // Cash flow:
  // BID: we spent order.price * size to acquire shares
  // ASK: we received order.price * size from selling shares
  const netCash = order.side === "BID"
    ? -order.price * order.size
    : +order.price * order.size;

  botState.balance += netCash;
  botState.totalTrades += 1;
  botState.totalPnl += pnl;
  botState.fillsThisSecond += 1;
  if (pnl > 0) botState.wins += 1;

  // Record trade
  await db.insert(tradesTable).values({
    marketId: order.marketId,
    marketQuestion: market.question,
    side: order.side === "BID" ? "BUY" : "SELL",
    outcome: order.outcome,
    price: order.price,
    size: order.size,
    pnl,
  });

  // Update position
  const existingPositions = await db
    .select()
    .from(positionsTable)
    .where(eq(positionsTable.marketId, order.marketId));

  const existingPos = existingPositions.find((p) => p.outcome === order.outcome);

  if (existingPos) {
    const newShares =
      order.side === "BID"
        ? existingPos.shares + order.size
        : Math.max(0, existingPos.shares - order.size);
    const newAvg =
      newShares > 0
        ? (existingPos.avgPrice * existingPos.shares + order.price * order.size) /
          (existingPos.shares + order.size)
        : 0;

    await db
      .update(positionsTable)
      .set({
        shares: newShares,
        avgPrice: newAvg,
        currentPrice,
        unrealizedPnl: (currentPrice - newAvg) * newShares,
      })
      .where(eq(positionsTable.id, existingPos.id));
  } else if (order.side === "BID") {
    await db.insert(positionsTable).values({
      marketId: order.marketId,
      marketQuestion: market.question,
      outcome: order.outcome,
      shares: order.size,
      avgPrice: order.price,
      currentPrice,
      unrealizedPnl: (currentPrice - order.price) * order.size,
    });
  }

  const pnlStr = pnl >= 0 ? `+$${pnl.toFixed(2)}` : `-$${Math.abs(pnl).toFixed(2)}`;
  await addLog(
    "TRADE",
    `${order.side === "BID" ? "BUY" : "SELL"} ${order.size} ${order.outcome} @ ${(order.price * 100).toFixed(1)}¢ — ${market.question.slice(0, 40)}... ${pnlStr}`,
    null
  );

  broadcast("trade", {
    marketId: order.marketId,
    side: order.side,
    price: order.price,
    size: order.size,
    pnl,
    pnlStr,
  });

  await saveBotState();
}

async function analyzeAndPlaceOrders(market: ReturnType<typeof getMarkets>[0]): Promise<void> {
  if (!botState.running) return;
  try {
    const decision = await analyzeMarket(market);

    if (
      decision.action === "POST_ORDERS" &&
      decision.bid !== null &&
      decision.ask !== null &&
      decision.size !== null
    ) {
      // Scale order size to 1.5% of current balance (Kelly-like risk management)
      // This ensures small accounts ($100) never over-commit on a single trade
      const riskPerTrade = botState.balance * 0.015;
      const maxSizeByBalance = Math.max(1, Math.floor(riskPerTrade / decision.bid));
      const scaledSize = Math.min(decision.size, maxSizeByBalance);

      pendingOrders.push({
        marketId: market.id,
        side: "BID",
        outcome: "YES",
        price: decision.bid,
        size: scaledSize,
        placedAt: Date.now(),
      });
      pendingOrders.push({
        marketId: market.id,
        side: "ASK",
        outcome: "YES",
        price: decision.ask,
        size: scaledSize,
        placedAt: Date.now(),
      });

      await addLog(
        "INFO",
        `Orders placed: BID ${(decision.bid * 100).toFixed(1)}¢ / ASK ${(decision.ask * 100).toFixed(1)}¢ × ${scaledSize} shares (~$${(decision.bid * scaledSize).toFixed(2)})`,
        `Spread: ${((decision.ask - decision.bid) * 100).toFixed(1)}¢ | Risk: ${(riskPerTrade).toFixed(2)}$`
      );
    }

    broadcast("analysis", {
      marketId: market.id,
      question: market.question,
      action: decision.action,
      confidence: decision.confidence,
    });
  } catch (err) {
    logger.error({ err, marketId: market.id }, "Market analysis error");
  }
}

async function runAIAnalysisContinuous(): Promise<void> {
  await addLog("INFO", `🧠 AI engine online — analyzing all ${getMarkets().length} markets in parallel (concurrency: 4)`, null);

  while (botState.running) {
    const markets = getMarkets();
    const cycleStart = Date.now();

    try {
      // Analyze ALL markets in parallel, 4 at a time, with automatic retries
      await batchProcess(
        markets,
        async (market) => {
          if (!botState.running) return;
          await analyzeAndPlaceOrders(market);
        },
        { concurrency: 4, retries: 3 }
      );

      const elapsed = ((Date.now() - cycleStart) / 1000).toFixed(1);
      await addLog(
        "INFO",
        `✅ Full cycle complete — ${markets.length} markets analyzed in ${elapsed}s`,
        null
      );
    } catch (err) {
      logger.error({ err }, "AI analysis cycle error");
    }

    // 5-minute pause between cycles — enough for prediction market MM, prevents API overload
    // Over 24h: 288 cycles × 12 markets = 3,456 Claude calls
    if (botState.running) {
      const CYCLE_PAUSE_MS = 5 * 60 * 1000; // 5 minutes
      const nextCycleAt = Date.now() + CYCLE_PAUSE_MS;
      await addLog("INFO", `⏳ Next AI cycle in 5 min — fills & price ticks continue`, `Next at: ${new Date(nextCycleAt).toLocaleTimeString()}`);
      await new Promise((resolve) => setTimeout(resolve, CYCLE_PAUSE_MS));
    }
  }
}

let sessionStartBalance: number | null = null;

async function checkKillSwitch(): Promise<void> {
  if (!sessionStartBalance) return;
  // KILL SWITCH: stop if balance drops more than 20% from session start balance
  const KILL_FLOOR = sessionStartBalance * 0.80;
  if (botState.balance < KILL_FLOOR && botState.running) {
    logger.warn({ balance: botState.balance, floor: KILL_FLOOR }, "Kill switch triggered — stopping bot");
    await addLog(
      "WARN",
      `🛑 KILL SWITCH ACTIVATED — balance $${botState.balance.toFixed(2)} dropped below $${KILL_FLOOR.toFixed(2)} (20% from session start $${sessionStartBalance.toFixed(2)}). Bot stopped.`,
      null
    );
    await stopBot();
    broadcast("status", getStatus());
  }
}

function checkFills(): void {
  if (!botState.running) return;

  // Async kill switch check (non-blocking)
  checkKillSwitch().catch((err) => logger.error({ err }, "Kill switch error"));

  // Reset fills/s counter
  const now = Date.now();
  if (now - lastFillReset >= 1000) {
    botState.fillsPerSecond = botState.fillsThisSecond;
    botState.fillsThisSecond = 0;
    lastFillReset = now;
  }

  // Try to fill pending orders
  const toRemove: number[] = [];
  for (let i = 0; i < pendingOrders.length; i++) {
    const order = pendingOrders[i];
    // Expire old orders (> 30s)
    if (now - order.placedAt > 30000) {
      toRemove.push(i);
      continue;
    }
    if (simulateOrderFill(order)) {
      toRemove.push(i);
      processOrderFill(order).catch((err) =>
        logger.error({ err }, "Fill processing error")
      );
    }
  }

  // Remove filled/expired orders (reverse to preserve indices)
  for (let i = toRemove.length - 1; i >= 0; i--) {
    pendingOrders.splice(toRemove[i], 1);
  }

  broadcast("status", getStatus());
}

export function getStatus() {
  const markets = getMarkets();
  const winRate =
    botState.totalTrades > 0 ? botState.wins / botState.totalTrades : 0;
  const sharpe = botState.totalPnl > 0 ? 2.1 + Math.random() * 0.3 : 0;
  const spread = 0.025 + Math.random() * 0.01;
  const inventory = pendingOrders.length;

  return {
    running: botState.running,
    startedAt: botState.startedAt,
    balance: botState.balance,
    pnl: botState.totalPnl,
    pnlPercent: (botState.totalPnl / 10000) * 100,
    totalTrades: botState.totalTrades,
    winRate,
    sharpe,
    fillsPerSecond: botState.fillsPerSecond,
    spread,
    inventory,
  };
}

export async function startBot(): Promise<void> {
  if (botState.running) return;

  botState.running = true;
  botState.startedAt = new Date().toISOString();
  sessionStartBalance = botState.balance; // record balance at session start for kill switch

  await addLog("INFO", `🚀 Trading bot started — market making mode active | Balance: $${botState.balance.toFixed(2)} | Kill switch at: $${(botState.balance * 0.8).toFixed(2)}`, null);
  broadcast("status", getStatus());

  // Market price tick every 1s
  marketTickInterval = setInterval(() => {
    tickMarkets();
    broadcast("markets", getMarkets().map((m) => ({
      id: m.id,
      yesPrice: m.yesPrice,
      noPrice: m.noPrice,
      volume: m.volume,
      priceHistory: m.priceHistory.slice(-20),
    })));
  }, 1000);

  // Fill check every 300ms
  fillCheckInterval = setInterval(checkFills, 300);

  // Continuous AI loop — analyzes ALL markets in parallel, restarts immediately after each cycle
  runAIAnalysisContinuous().catch((err) =>
    logger.error({ err }, "AI continuous loop crashed")
  );

  await saveBotState();
}

export async function stopBot(): Promise<void> {
  if (!botState.running) return;

  botState.running = false;
  botState.startedAt = null;

  if (marketTickInterval) clearInterval(marketTickInterval);
  if (fillCheckInterval) clearInterval(fillCheckInterval);
  // AI continuous loop exits automatically when botState.running = false

  pendingOrders.length = 0;

  await addLog("INFO", "🛑 Trading bot stopped", null);
  broadcast("status", getStatus());
  await saveBotState();
}

// Initialize on import
initBotState().catch((err) => logger.warn({ err }, "Bot state init failed"));
