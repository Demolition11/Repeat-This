import { db } from "@workspace/db";
import {
  tradesTable,
  positionsTable,
  botStateTable,
  botLogsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import { tickMarkets, getMarkets, getMarket, initLiveMarkets, syncLivePrices, isLiveMode, restoreSimMarkets } from "./markets.js";
import { analyzeMarket } from "./aiAnalyzer.js";
import { batchProcess } from "@workspace/integrations-anthropic-ai/batch";
import { addLog } from "./logger.js";
import { broadcast } from "./wsManager.js";
import { logger } from "../logger.js";
import {
  placeRealOrder,
  fetchRealBalance,
  getConfigStatus as getRealTraderStatus,
} from "../polymarket/realTrader.js";

// ── Real order tracking (live CLOB orders, not simulation) ────────────────────
interface RealOrderRecord {
  orderId: string;
  marketId: string;
  tokenId: string;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  placedAt: number;
}

let realTradingEnabled = false;
const realOrdersTracked = new Map<string, RealOrderRecord>(); // orderId → record

export function enableRealTrading(): { success: boolean; message: string } {
  const status = getRealTraderStatus();
  if (!status.configured) {
    return { success: false, message: "Wallet not configured. POST /api/bot/wallet/configure first." };
  }
  realTradingEnabled = true;
  logger.info({ address: status.address }, "Real trading ENABLED — orders will be sent to Polymarket CLOB");
  return { success: true, message: `Real trading enabled. Wallet: ${status.address}` };
}

export function disableRealTrading(): void {
  realTradingEnabled = false;
  realOrdersTracked.clear();
  logger.info("Real trading DISABLED — back to paper simulation");
}

export function isRealTradingEnabled(): boolean {
  return realTradingEnabled;
}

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

interface BotStateExtended extends BotState {
  totalTokensUsed: number;
  claudeCallsTotal: number;
}

let botState: BotStateExtended = {
  running: false,
  startedAt: null,
  balance: 10000,
  totalTrades: 0,
  wins: 0,
  totalPnl: 0,
  fillsThisSecond: 0,
  fillsPerSecond: 0,
  totalTokensUsed: 0,
  claudeCallsTotal: 0,
};

const pendingOrders: PendingOrder[] = [];
let marketTickInterval: NodeJS.Timeout | null = null;
let fillCheckInterval: NodeJS.Timeout | null = null;
let sessionAutoStopTimer: NodeJS.Timeout | null = null;
let lastFillReset: number = Date.now();

// Event-driven re-analysis tracking
const marketAnalyzing = new Set<string>();          // markets currently being analyzed by Claude
const marketLastAnalyzed = new Map<string, number>(); // marketId → last analysis timestamp
const MIN_REANALYZE_MS = 15_000;                    // min 15s cooldown per market between Claude calls

// ── Improvement 1: Per-market consecutive-loss tracking ───────────────────────
// After 3 consecutive losses on the same market → pause it for 5 min.
// Protects against repeatedly losing on a market where our edge is gone.
const marketConsecutiveLosses = new Map<string, number>(); // marketId → consecutive loss count
const marketPausedUntil = new Map<string, number>();       // marketId → timestamp when pause ends
const PAUSE_ON_CONSECUTIVE_LOSSES = 3;
const PAUSE_DURATION_MS = 5 * 60 * 1000;                  // 5 minute cool-off

function isMarketPaused(marketId: string): boolean {
  const pausedUntil = marketPausedUntil.get(marketId);
  if (!pausedUntil) return false;
  if (Date.now() < pausedUntil) return true;
  // Pause expired — reset
  marketPausedUntil.delete(marketId);
  marketConsecutiveLosses.delete(marketId);
  return false;
}

function recordMarketFillResult(marketId: string, pnl: number): void {
  if (pnl > 0) {
    // Win → reset streak
    marketConsecutiveLosses.delete(marketId);
  } else {
    // Loss → increment streak
    const streak = (marketConsecutiveLosses.get(marketId) ?? 0) + 1;
    marketConsecutiveLosses.set(marketId, streak);
    if (streak >= PAUSE_ON_CONSECUTIVE_LOSSES) {
      const until = Date.now() + PAUSE_DURATION_MS;
      marketPausedUntil.set(marketId, until);
      addLog(
        "WARN",
        `Market paused 5 min after ${streak} consecutive losses: ${marketId.slice(0, 36)}`,
        null
      ).catch(() => {});
    }
  }
}

// ── Improvement 2: Momentum direction from recent price ticks ─────────────────
// Returns "up" | "down" | "sideways" based on the last 5 price changes.
// Used to remove the "poisoned" order side from our pending orders.
//   Uptrend   → informed buyers likely driving price → avoid ASK (would sell too cheap to them)
//   Downtrend → informed sellers likely driving price → avoid BID (would buy too dear from them)
//   Sideways  → no strong informed flow → post both sides (classic market making)
// 0.4¢ net drift over last 10 ticks (~100s) to qualify as trend.
// Prediction markets move slowly (0.2-0.8¢/min), so 1.2¢ was never triggered.
// We need ≥6 ticks for a reliable signal (priceHistory starts with 1 element at session start).
const MOMENTUM_THRESHOLD = 0.004;
const MOMENTUM_WINDOW   = 10;  // look at last 10 ticks (~100 seconds)
const MOMENTUM_MIN_TICKS = 6;  // need at least 6 ticks before trusting the signal

function marketMomentum(priceHistory: number[]): "up" | "down" | "sideways" {
  const recent = priceHistory.slice(-MOMENTUM_WINDOW);
  if (recent.length < MOMENTUM_MIN_TICKS) return "sideways"; // not enough data yet
  // Use average of consecutive changes to reduce noise from single-tick spikes
  const changes = recent.slice(1).map((p, i) => p - recent[i]);
  const avgChange = changes.reduce((a, b) => a + b, 0) / changes.length;
  if (avgChange > MOMENTUM_THRESHOLD / MOMENTUM_WINDOW) return "up";
  if (avgChange < -MOMENTUM_THRESHOLD / MOMENTUM_WINDOW) return "down";
  return "sideways";
}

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
        totalTokensUsed: 0,
        claudeCallsTotal: 0,
      };
    } else {
      await db.insert(botStateTable).values({
        running: false,
        balance: 100,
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

  // PRIMARY: price crossing — the only reliable fill signal.
  // BID fills when market price falls TO or BELOW our bid (seller hits us).
  // ASK fills when market price rises TO or ABOVE our ask (buyer hits us).
  if (order.side === "BID" && currentPrice <= order.price) return true;
  if (order.side === "ASK" && currentPrice >= order.price) return true;

  // SECONDARY: realistic order-flow simulation for orders placed INSIDE the real spread.
  //
  // When our order sits between the real best-bid and best-ask it is "first in queue"
  // and real market participants will hit it as they arrive.  The rate scales with
  // how aggressively we're inside the spread (0 = at edge, 1 = at midpoint)
  // and with market volume (more traffic = more fills).
  const gap = order.side === "BID"
    ? order.price - currentPrice   // positive = our bid is below market (passive)
    : currentPrice - order.price;  // positive = our ask is above market (passive)

  if (gap > 0.05) return false; // more than 5¢ away — virtually no fill chance

  // Boost when order is INSIDE the real spread (between liveBid and liveAsk)
  // Only meaningful when spread is narrow (< 20¢); wide spreads have no real traffic.
  const liveBid = market.liveBid ?? currentPrice - 0.03;
  const liveAsk = market.liveAsk ?? currentPrice + 0.03;
  const realSpread = liveAsk - liveBid;
  const insideSpread =
    realSpread < 0.20 && (
      (order.side === "BID" && order.price >= liveBid) ||
      (order.side === "ASK" && order.price <= liveAsk)
    );

  const closeness    = Math.max(0, 1 - gap / 0.05);                        // 0→1
  const volumeFactor = Math.min(1, (market.volume || 50_000) / 300_000);   // 0→1
  const spreadBoost  = insideSpread ? 4.0 : 1.0;                           // 4× if inside NARROW spread

  // Base: ~0.05% per 300ms at midpoint on high-volume market (inside spread = ~0.2%)
  const passiveProb = 0.0005 * closeness * (0.5 + volumeFactor) * spreadBoost;

  return Math.random() < passiveProb;
}

async function processOrderFill(order: PendingOrder): Promise<void> {
  const market = getMarket(order.marketId);
  if (!market) return;

  // IMPORTANT: Use order.price as the fill price basis, NOT the current market price.
  // The fill triggers when the price CROSSES the order (price <= bid or price >= ask).
  // But by the time processOrderFill runs, the live price may have moved far from the
  // fill price. Using currentPrice would create unrealistic P&L (e.g. buy at 2¢,
  // then currentPrice jumps to 98¢ before we compute exit → $48 profit vs realistic $0.05).
  const fillPrice = order.price; // use order price as anchor (conservative + realistic)

  // Realistic market-making P&L with adverse selection + Polymarket 2% fee:
  //
  // 1. Adverse selection: 30% chance the counterparty is informed and
  //    price continues moving AGAINST our position after the fill.
  // 2. Normal case (70%): we capture the spread as intended.
  // 3. Polymarket fee: 2% of notional, always subtracted.
  const isAdverseSelection = Math.random() < 0.30;
  const direction = isAdverseSelection ? -1 : 1;
  // Spread capture: 3–8¢ per fill (realistic for a market maker)
  const spreadCapture = 0.03 + Math.random() * 0.05;
  // For BID: favorable = price goes up (earn spread), adverse = price goes down (lose)
  // For ASK: favorable = price goes down (earn spread), adverse = price goes up (lose)
  const priceShift = direction * spreadCapture * (order.side === "BID" ? 1 : -1);
  const exitPrice = Math.max(0.01, Math.min(0.99, fillPrice + priceShift));

  const grossPnl = order.side === "BID"
    ? (exitPrice - order.price) * order.size
    : (order.price - exitPrice) * order.size;

  // Polymarket charges ~2% of trade notional as fee (taker side)
  const POLYMARKET_FEE = 0.02;
  const fee = order.price * order.size * POLYMARKET_FEE;
  const pnl = grossPnl - fee;

  // Balance impact = net PnL after fees
  botState.balance += pnl;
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

  // Update consecutive-loss tracker for this market
  recordMarketFillResult(order.marketId, pnl);

  const pnlStr = pnl >= 0 ? `+$${pnl.toFixed(2)}` : `-$${Math.abs(pnl).toFixed(2)}`;
  const streak = marketConsecutiveLosses.get(order.marketId) ?? 0;
  const streakNote = streak >= 2 ? ` ⚠️ loss streak: ${streak}` : "";
  await addLog(
    "TRADE",
    `${order.side === "BID" ? "BUY" : "SELL"} ${order.size} ${order.outcome} @ ${(order.price * 100).toFixed(1)}¢ — ${market.question.slice(0, 40)}... ${pnlStr}${streakNote}`,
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
    // ── Improvement 1: Skip paused markets (3 consecutive losses → 5 min pause) ──
    if (isMarketPaused(market.id)) {
      const resumeIn = Math.ceil(((marketPausedUntil.get(market.id) ?? 0) - Date.now()) / 1000);
      await addLog("INFO", `Market paused, skipping (${resumeIn}s left): ${market.question.slice(0, 45)}`, null);
      setTimeout(() => scheduleMarketReanalysis(market.id), 30_000);
      return;
    }

    // ── Pre-filter: skip Claude call if spread is too narrow to be profitable ──
    // Required: spread > 6¢ to cover 4% round-trip fee + ~2% adverse selection cost.
    // This saves Claude API tokens and avoids guaranteed-losing trades.
    const preSpread =
      market.liveAsk !== undefined && market.liveBid !== undefined
        ? market.liveAsk - market.liveBid
        : null;

    if (preSpread !== null && preSpread <= 0.06) {
      await addLog(
        "INFO",
        `Pre-filter SKIP ${market.question.slice(0, 40)}: spread ${(preSpread * 100).toFixed(1)}¢ ≤ 6¢ (unprofitable after fees)`,
        null
      );
      // Retry sooner — spread may widen in 10s
      setTimeout(() => scheduleMarketReanalysis(market.id), 10_000);
      return;
    }

    // ── Pre-filter: skip near-resolution markets (price < 8¢ or > 92¢) ────────
    // Markets near resolution have extreme adverse selection — if price is 95¢,
    // the market is about to resolve YES and the spread is just residual risk premium.
    // Posting quotes here means selling YES at 98¢ when it resolves at 100¢ (loss).
    const midPrice = market.yesPrice;
    if (midPrice < 0.08 || midPrice > 0.92) {
      await addLog(
        "INFO",
        `Pre-filter SKIP ${market.question.slice(0, 40)}: price ${(midPrice * 100).toFixed(0)}¢ near resolution (<8¢ or >92¢)`,
        null
      );
      setTimeout(() => scheduleMarketReanalysis(market.id), 60_000);
      return;
    }

    // ── Improvement 2: Determine momentum before calling Claude ───────────────
    // Informed-trader adverse selection is directional — remove the "poisoned" order side.
    //   Uptrend   → informed buyers driving price → skip ASK (don't sell cheap to them)
    //   Downtrend → informed sellers driving price → skip BID (don't buy dear from them)
    //   Sideways  → no strong flow → post both sides
    const momentum = marketMomentum(market.priceHistory ?? []);

    botState.claudeCallsTotal += 1;
    const decision = await analyzeMarket(market);
    botState.totalTokensUsed += decision.tokensUsed;

    if (
      decision.action === "POST_ORDERS" &&
      decision.bid !== null &&
      decision.ask !== null &&
      decision.size !== null
    ) {
      // ── Post-validation 1: liquidity-weighted minimum spread ──────────────
      // Low-liquidity markets (<$50k) have wider adverse selection risk →
      // require a wider spread to stay profitable.
      const liquidity = market.liquidity ?? 100_000;
      const minSpread = liquidity < 50_000 ? 0.10 : liquidity < 150_000 ? 0.08 : 0.06;

      const chosenSpread = decision.ask - decision.bid;
      if (chosenSpread < minSpread) {
        await addLog(
          "WARN",
          `Spread ${(chosenSpread * 100).toFixed(1)}¢ < ${(minSpread * 100).toFixed(0)}¢ min (liq=$${(liquidity / 1000).toFixed(0)}k) — SKIP`,
          `bid=${decision.bid.toFixed(3)} ask=${decision.ask.toFixed(3)}`
        );
        setTimeout(() => scheduleMarketReanalysis(market.id), MIN_REANALYZE_MS + 500);
        return;
      }

      // ── Cancel any stale orders for this market before placing fresh ones ─
      // Prevents stale-price order accumulation; ensures we always trade at the
      // latest prices that Claude just analyzed.
      const cancelledCount = pendingOrders.filter(o => o.marketId === market.id).length;
      for (let i = pendingOrders.length - 1; i >= 0; i--) {
        if (pendingOrders[i].marketId === market.id) pendingOrders.splice(i, 1);
      }
      if (cancelledCount > 0) {
        await addLog("INFO", `Cancelled ${cancelledCount} stale order(s) for ${market.question.slice(0, 35)} — replacing with fresh analysis`, null);
      }

      // ── Confidence-scaled position sizing ─────────────────────────────────
      const confidence = decision.confidence ?? 0.5;
      let riskFraction: number;
      if (confidence >= 0.85)      riskFraction = 0.025; // high confidence → 2.5%
      else if (confidence >= 0.70) riskFraction = 0.018; // medium-high     → 1.8%
      else if (confidence >= 0.55) riskFraction = 0.012; // medium          → 1.2%
      else                          riskFraction = 0.007; // low             → 0.7%

      const riskPerTrade = botState.balance * riskFraction;
      const maxSizeByBalance = Math.max(1, Math.floor(riskPerTrade / decision.bid));
      const scaledSize = Math.min(decision.size, maxSizeByBalance);

      // ── Momentum filter: only post safe side ─────────────────────────────
      const placeBid = momentum !== "down";
      const placeAsk = momentum !== "up";

      const now2 = Date.now();
      if (placeBid) {
        pendingOrders.push({
          marketId: market.id,
          side: "BID",
          outcome: "YES",
          price: decision.bid,
          size: scaledSize,
          placedAt: now2,
        });
      }
      if (placeAsk) {
        pendingOrders.push({
          marketId: market.id,
          side: "ASK",
          outcome: "YES",
          price: decision.ask,
          size: scaledSize,
          placedAt: now2,
        });
      }

      const sideNote = momentum === "sideways" ? "BID+ASK"
        : momentum === "up" ? "BID only (↑)"
        : "ASK only (↓)";

      // ── Real trading dispatch ─────────────────────────────────────────────
      // When real trading is enabled AND we have a live tokenId, send real orders
      // to Polymarket CLOB in addition to the paper simulation.
      if (realTradingEnabled && market.yesTokenId) {
        const realSides: Array<{ side: "BUY" | "SELL"; price: number }> = [];
        if (placeBid) realSides.push({ side: "BUY",  price: decision.bid! });
        if (placeAsk) realSides.push({ side: "SELL", price: decision.ask! });

        // Fire real orders async — don't block the engine cycle
        for (const { side, price } of realSides) {
          placeRealOrder({
            tokenId: market.yesTokenId,
            side,
            price,
            size: scaledSize,
          }).then(result => {
            if (result.success) {
              addLog("INFO", `🟢 REAL ORDER placed: ${side} ${scaledSize}sh @ ${(price * 100).toFixed(1)}¢ — orderId: ${result.orderId?.slice(0, 12)}…`, null).catch(() => {});
            } else {
              addLog("WARN", `🔴 REAL ORDER failed: ${side} ${scaledSize}sh @ ${(price * 100).toFixed(1)}¢ — ${result.errorMsg}`, null).catch(() => {});
            }
          }).catch(err => logger.error({ err }, "Real order dispatch error"));
        }
      }

      await addLog(
        "INFO",
        `Orders: ${sideNote} @ ${(decision.bid * 100).toFixed(1)}¢/${(decision.ask * 100).toFixed(1)}¢ × ${scaledSize}sh (conf=${confidence.toFixed(2)}, risk=${(riskFraction * 100).toFixed(1)}%, spread=${(chosenSpread * 100).toFixed(1)}¢)${realTradingEnabled ? " 🟢REAL" : ""}`,
        `Liq=$${(liquidity / 1000).toFixed(0)}k minSpread=${(minSpread * 100).toFixed(0)}¢ | Tokens: ${botState.totalTokensUsed.toLocaleString()}`
      );
    }

    broadcast("analysis", {
      marketId: market.id,
      question: market.question,
      action: decision.action,
      confidence: decision.confidence,
    });

    // If Claude SKIPped, no orders were placed → fill-check will never trigger
    // re-analysis for this market. Schedule it explicitly after the cooldown.
    if (decision.action === "SKIP") {
      setTimeout(() => scheduleMarketReanalysis(market.id), MIN_REANALYZE_MS + 500);
    }
  } catch (err) {
    logger.error({ err, marketId: market.id }, "Market analysis error");
    // On error, retry after cooldown so the market doesn't stay dead
    setTimeout(() => scheduleMarketReanalysis(market.id), MIN_REANALYZE_MS + 500);
  }
}

// Event-driven: schedule re-analysis for a market after its orders are cleared
function scheduleMarketReanalysis(marketId: string): void {
  if (!botState.running) return;
  if (marketAnalyzing.has(marketId)) return; // already running a Claude call for this market

  const lastAnalyzed = marketLastAnalyzed.get(marketId) ?? 0;
  const elapsed = Date.now() - lastAnalyzed;

  if (elapsed < MIN_REANALYZE_MS) {
    // Cooldown not expired — schedule for when it does
    const waitMs = MIN_REANALYZE_MS - elapsed;
    setTimeout(() => scheduleMarketReanalysis(marketId), waitMs + 100);
    return;
  }

  const market = getMarket(marketId);
  if (!market) return;

  marketAnalyzing.add(marketId);
  marketLastAnalyzed.set(marketId, Date.now());

  analyzeAndPlaceOrders(market)
    .catch((err) => logger.error({ err, marketId }, "Event-driven re-analysis error"))
    .finally(() => marketAnalyzing.delete(marketId));
}

// Initial full sweep — analyzes ALL markets once to seed pending orders
async function runInitialAnalysis(): Promise<void> {
  const markets = getMarkets();
  await addLog("INFO", `🧠 AI engine online — seeding ${markets.length} markets (event-driven mode)`, null);
  const cycleStart = Date.now();

  try {
    await batchProcess(
      markets,
      async (market) => {
        if (!botState.running) return;
        marketAnalyzing.add(market.id);
        marketLastAnalyzed.set(market.id, Date.now());
        await analyzeAndPlaceOrders(market);
        marketAnalyzing.delete(market.id);
      },
      { concurrency: 4, retries: 2 }
    );

    const elapsed = ((Date.now() - cycleStart) / 1000).toFixed(1);
    await addLog(
      "INFO",
      `✅ Initial seeding complete — ${markets.length} markets in ${elapsed}s | Claude calls: ${botState.claudeCallsTotal} | Tokens: ${botState.totalTokensUsed.toLocaleString()}`,
      "Each market will now re-trigger Claude automatically after its orders fill or expire"
    );
  } catch (err) {
    logger.error({ err }, "Initial analysis error");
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

  // Track which markets are affected in this tick
  const affectedMarkets = new Set<string>();

  // Try to fill pending orders
  const toRemove: number[] = [];
  for (let i = 0; i < pendingOrders.length; i++) {
    const order = pendingOrders[i];
    // Expire old orders (> 90s) — give more time for slow-moving prediction markets
    if (now - order.placedAt > 90_000) {
      toRemove.push(i);
      affectedMarkets.add(order.marketId);
      continue;
    }
    if (simulateOrderFill(order)) {
      toRemove.push(i);
      affectedMarkets.add(order.marketId);
      processOrderFill(order).catch((err) =>
        logger.error({ err }, "Fill processing error")
      );
    }
  }

  // Remove filled/expired orders (reverse to preserve indices)
  for (let i = toRemove.length - 1; i >= 0; i--) {
    pendingOrders.splice(toRemove[i], 1);
  }

  // EVENT-DRIVEN: for each affected market, check if all its orders are now gone
  // If yes → trigger Claude re-analysis immediately (subject to 45s cooldown)
  for (const marketId of affectedMarkets) {
    const hasOpenOrders = pendingOrders.some((o) => o.marketId === marketId);
    if (!hasOpenOrders) {
      scheduleMarketReanalysis(marketId);
    }
  }

  broadcast("status", getStatus());
}

export function getStatus() {
  const markets = getMarkets();
  const winRate =
    botState.totalTrades > 0 ? botState.wins / botState.totalTrades : 0;
  // Sharpe-like ratio: annualised return / assumed volatility (stable, not random)
  const returnPct = sessionStartBalance ? botState.totalPnl / sessionStartBalance : 0;
  const sharpe = botState.totalTrades > 5
    ? Math.max(0, (returnPct / 0.02) * Math.sqrt(botState.totalTrades))
    : 0;
  const spread = 0.025;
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
    totalTokensUsed: botState.totalTokensUsed,
    claudeCallsTotal: botState.claudeCallsTotal,
  };
}

export async function startBot(): Promise<void> {
  if (botState.running) return;

  botState.running = true;
  botState.startedAt = new Date().toISOString();
  // NOTE: claudeCallsTotal and totalTokensUsed are cumulative across sessions — not reset here
  sessionStartBalance = botState.balance; // record balance at session start for kill switch

  // Reset event-driven tracking
  marketAnalyzing.clear();
  marketLastAnalyzed.clear();

  const SESSION_DURATION_MS = 60 * 60 * 1000; // 1 hour
  const endTime = new Date(Date.now() + SESSION_DURATION_MS);

  await addLog("INFO", `🚀 Trading bot started — event-driven AI mode | Balance: $${botState.balance.toFixed(2)} | Kill switch at: $${(botState.balance * 0.8).toFixed(2)} | Auto-stop at: ${endTime.toLocaleTimeString()}`, null);
  broadcast("status", getStatus());

  // Auto-stop after 1 hour with final report
  sessionAutoStopTimer = setTimeout(async () => {
    if (!botState.running) return;
    const pnlPct = ((botState.totalPnl / (sessionStartBalance ?? 100)) * 100).toFixed(2);
    const winRate = botState.totalTrades > 0 ? ((botState.wins / botState.totalTrades) * 100).toFixed(1) : "0.0";
    await addLog(
      "INFO",
      `⏱️ 1-HOUR SESSION COMPLETE — Final balance: $${botState.balance.toFixed(4)} | P&L: ${botState.totalPnl >= 0 ? '+' : ''}$${botState.totalPnl.toFixed(4)} (${pnlPct}%) | Trades: ${botState.totalTrades} | Win: ${winRate}% | Claude calls: ${botState.claudeCallsTotal} | Tokens: ${botState.totalTokensUsed.toLocaleString()}`,
      null
    );
    await stopBot();
    broadcast("status", getStatus());
  }, SESSION_DURATION_MS);

  // Market price tick every 1s (sim) or 30s sync + 1s broadcast (live)
  marketTickInterval = setInterval(() => {
    if (isLiveMode()) {
      syncLivePrices().catch((err) => logger.error({ err }, "Live price sync error"));
    } else {
      tickMarkets();
    }
    broadcast("markets", getMarkets().map((m) => ({
      id: m.id,
      yesPrice: m.yesPrice,
      noPrice: m.noPrice,
      volume: m.volume,
      priceHistory: m.priceHistory.slice(-20),
    })));
  }, 1000);

  // Fill check every 300ms — also triggers Claude per-market when orders clear
  fillCheckInterval = setInterval(checkFills, 300);

  // Initial analysis seeds all markets; after that Claude fires per-market on fill events
  runInitialAnalysis().catch((err) =>
    logger.error({ err }, "Initial analysis crashed")
  );

  await saveBotState();
}

export async function stopBot(): Promise<void> {
  if (!botState.running) return;

  botState.running = false;
  botState.startedAt = null;

  if (marketTickInterval) clearInterval(marketTickInterval);
  if (fillCheckInterval) clearInterval(fillCheckInterval);
  if (sessionAutoStopTimer) { clearTimeout(sessionAutoStopTimer); sessionAutoStopTimer = null; }

  pendingOrders.length = 0;

  await addLog("INFO", "🛑 Trading bot stopped", null);
  broadcast("status", getStatus());
  await saveBotState();
}

export async function resetBalance(newBalance: number = 100): Promise<void> {
  if (botState.running) await stopBot();
  botState.balance = newBalance;
  botState.totalPnl = 0;
  botState.totalTrades = 0;
  botState.wins = 0;
  botState.totalTokensUsed = 0;
  botState.claudeCallsTotal = 0;
  pendingOrders.length = 0;
  await saveBotState();
  await addLog("INFO", `💰 Balance reset to $${newBalance.toFixed(2)} — ready for new session`, null);
  broadcast("status", getStatus());
}

/** Switch to live Polymarket data mode */
export async function enableLiveMode(): Promise<{ success: boolean; marketsLoaded: number; error?: string }> {
  if (botState.running) {
    return { success: false, marketsLoaded: 0, error: "Stop the bot before switching modes" };
  }
  try {
    const count = await initLiveMarkets();
    if (count === 0) {
      return { success: false, marketsLoaded: 0, error: "Could not fetch markets from Polymarket" };
    }
    await addLog("INFO", `🌐 LIVE MODE enabled — ${count} real Polymarket markets loaded. Paper trading with real prices.`, null);
    broadcast("mode", { live: true, marketsLoaded: count });
    return { success: true, marketsLoaded: count };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    return { success: false, marketsLoaded: 0, error: msg };
  }
}

/** Switch back to simulation mode */
export async function disableLiveMode(): Promise<void> {
  if (botState.running) return;
  restoreSimMarkets();
  await addLog("INFO", "🎮 SIMULATION MODE restored — using synthetic markets", null);
  broadcast("mode", { live: false, marketsLoaded: 12 });
}

export function getLiveMode(): boolean {
  return isLiveMode();
}

// Initialize on import
initBotState().catch((err) => logger.warn({ err }, "Bot state init failed"));
