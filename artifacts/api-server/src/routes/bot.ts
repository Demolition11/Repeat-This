import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  tradesTable,
  positionsTable,
  botLogsTable,
  marketAnalysisTable,
} from "@workspace/db";
import { desc } from "drizzle-orm";
import { startBot, stopBot, getStatus, resetBalance, enableLiveMode, disableLiveMode, getLiveMode, enableRealTrading, disableRealTrading, isRealTradingEnabled } from "../lib/trading/engine.js";
import { getMarkets } from "../lib/trading/markets.js";
import { runFastSimulation } from "../lib/trading/simulator.js";
import { runRealBacktest } from "../lib/polymarket/backtester.js";
import {
  setConfig,
  getConfigStatus,
  fetchRealBalance,
  fetchRealPositions,
  loadConfigFromEnv,
} from "../lib/polymarket/realTrader.js";
import {
  GetBotStatusResponse,
  StartBotResponse,
  StopBotResponse,
  GetMarketsResponse,
  GetTradesResponse,
  GetPositionsResponse,
  GetBotLogsResponse,
  GetAnalysisResponse,
  RunSimulationBody,
  RunSimulationResponse,
  RunRealBacktestBody,
  RunRealBacktestResponse,
} from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/bot/status", async (_req, res) => {
  const status = getStatus();
  res.json(GetBotStatusResponse.parse(status));
});

router.post("/bot/start", async (_req, res) => {
  await startBot();
  res.json(StartBotResponse.parse({ success: true, message: "Bot started" }));
});

router.post("/bot/stop", async (_req, res) => {
  await stopBot();
  res.json(StopBotResponse.parse({ success: true, message: "Bot stopped" }));
});

router.post("/bot/reset", async (req, res) => {
  const balance = Number(req.body?.balance) || 100;
  await resetBalance(balance);
  res.json({ success: true, message: `Balance reset to $${balance}` });
});

router.get("/bot/markets", (_req, res) => {
  const markets = getMarkets().map((m) => ({
    id: m.id,
    question: m.question ?? "Unknown",
    category: m.category ?? "General",
    yesPrice: typeof m.yesPrice === "number" && isFinite(m.yesPrice) ? m.yesPrice : 0.5,
    noPrice: typeof m.noPrice === "number" && isFinite(m.noPrice) ? m.noPrice : 0.5,
    volume: typeof m.volume === "number" ? m.volume : 0,
    liquidity: typeof m.liquidity === "number" ? m.liquidity : 0,
    endDate: m.endDate ?? "",
    priceHistory: m.priceHistory.slice(-30),
  }));
  res.json(GetMarketsResponse.parse(markets));
});

router.get("/bot/trades", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const trades = await db
    .select()
    .from(tradesTable)
    .orderBy(desc(tradesTable.timestamp))
    .limit(limit);
  res.json(
    GetTradesResponse.parse(
      trades.map((t) => ({
        ...t,
        timestamp: t.timestamp.toISOString(),
      }))
    )
  );
});

router.get("/bot/positions", async (_req, res) => {
  const positions = await db.select().from(positionsTable);
  res.json(
    GetPositionsResponse.parse(
      positions.map((p) => ({
        marketId: p.marketId,
        marketQuestion: p.marketQuestion,
        outcome: p.outcome,
        shares: p.shares,
        avgPrice: p.avgPrice,
        currentPrice: p.currentPrice,
        unrealizedPnl: p.unrealizedPnl,
      }))
    )
  );
});

router.get("/bot/logs", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const logs = await db
    .select()
    .from(botLogsTable)
    .orderBy(desc(botLogsTable.timestamp))
    .limit(limit);
  res.json(
    GetBotLogsResponse.parse(
      logs.map((l) => ({
        ...l,
        timestamp: l.timestamp.toISOString(),
      }))
    )
  );
});

router.get("/bot/analysis", async (_req, res) => {
  const analysis = await db
    .select()
    .from(marketAnalysisTable)
    .orderBy(desc(marketAnalysisTable.timestamp))
    .limit(20);
  res.json(
    GetAnalysisResponse.parse(
      analysis.map((a) => ({
        ...a,
        timestamp: a.timestamp.toISOString(),
      }))
    )
  );
});

router.get("/bot/mode", (_req, res) => {
  res.json({ live: getLiveMode() });
});

router.post("/bot/mode/live", async (_req, res) => {
  const result = await enableLiveMode();
  res.json(result);
});

router.post("/bot/mode/sim", async (_req, res) => {
  await disableLiveMode();
  res.json({ success: true, message: "Switched to simulation mode" });
});

router.post("/bot/simulate", async (req, res) => {
  const { trades, startBalance } = RunSimulationBody.parse(req.body);
  const result = await runFastSimulation(trades, startBalance ?? undefined);
  res.json(RunSimulationResponse.parse(result));
});

router.post("/bot/backtest-real", async (req, res) => {
  const { startBalance, historyDays } = RunRealBacktestBody.parse(req.body);
  const result = await runRealBacktest(startBalance ?? 10000, (historyDays ?? 30) as 7 | 30);
  res.json(RunRealBacktestResponse.parse(result));
});

// ── Real Wallet / Polymarket CLOB routes ─────────────────────────────────────

/** Configure real Polymarket wallet credentials */
router.post("/bot/wallet/configure", async (req, res) => {
  const { privateKey, apiKey, apiSecret, apiPassphrase, funderAddress } = req.body as {
    privateKey?: string;
    apiKey?: string;
    apiSecret?: string;
    apiPassphrase?: string;
    funderAddress?: string;
  };

  if (!privateKey || !apiKey || !apiSecret || !apiPassphrase || !funderAddress) {
    return res.status(400).json({ success: false, message: "Missing required fields: privateKey, apiKey, apiSecret, apiPassphrase, funderAddress" });
  }

  const ok = setConfig({ privateKey, apiKey, apiSecret, apiPassphrase, funderAddress });
  if (!ok) {
    return res.status(400).json({ success: false, message: "Invalid private key — check format (0x…)" });
  }

  return res.json({ success: true, message: "Wallet configured", ...getConfigStatus() });
});

/** Get wallet configuration status (no secrets returned) */
router.get("/bot/wallet/status", (_req, res) => {
  const status = getConfigStatus();
  res.json(status);
});

/** Reload credentials from environment variables */
router.post("/bot/wallet/reload-env", (_req, res) => {
  const ok = loadConfigFromEnv();
  if (!ok) {
    return res.status(400).json({ success: false, message: "Environment variables not set. Required: POLY_PRIVATE_KEY, POLY_API_KEY, POLY_API_SECRET, POLY_API_PASSPHRASE, POLY_FUNDER_ADDRESS" });
  }
  return res.json({ success: true, message: "Credentials loaded from environment", ...getConfigStatus() });
});

/** Fetch real USDC balance from Polymarket */
router.get("/bot/wallet/balance", async (_req, res) => {
  const status = getConfigStatus();
  if (!status.configured) {
    return res.status(400).json({ success: false, message: "Wallet not configured" });
  }
  try {
    const balance = await fetchRealBalance();
    return res.json({ success: true, balance, currency: "USDC" });
  } catch (err) {
    return res.status(500).json({ success: false, message: String(err) });
  }
});

/** Fetch real open positions from Polymarket */
router.get("/bot/wallet/positions", async (_req, res) => {
  const status = getConfigStatus();
  if (!status.configured) {
    return res.status(400).json({ success: false, message: "Wallet not configured" });
  }
  try {
    const positions = await fetchRealPositions();
    return res.json({ success: true, positions });
  } catch (err) {
    return res.status(500).json({ success: false, message: String(err) });
  }
});

/** Enable real order execution on Polymarket CLOB */
router.post("/bot/real/enable", (_req, res) => {
  const result = enableRealTrading();
  if (!result.success) {
    return res.status(400).json(result);
  }
  return res.json(result);
});

/** Disable real order execution (back to paper simulation) */
router.post("/bot/real/disable", (_req, res) => {
  disableRealTrading();
  return res.json({ success: true, message: "Switched to paper simulation" });
});

/** Get real trading mode status */
router.get("/bot/real/status", (_req, res) => {
  const walletStatus = getConfigStatus();
  return res.json({
    realTradingEnabled: isRealTradingEnabled(),
    walletConfigured: walletStatus.configured,
    walletAddress: walletStatus.address,
  });
});

export default router;
