import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  tradesTable,
  positionsTable,
  botLogsTable,
  marketAnalysisTable,
} from "@workspace/db";
import { desc } from "drizzle-orm";
import { startBot, stopBot, getStatus, resetBalance } from "../lib/trading/engine.js";
import { getMarkets } from "../lib/trading/markets.js";
import { runFastSimulation } from "../lib/trading/simulator.js";
import { runRealBacktest } from "../lib/polymarket/backtester.js";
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
    question: m.question,
    category: m.category,
    yesPrice: m.yesPrice,
    noPrice: m.noPrice,
    volume: m.volume,
    liquidity: m.liquidity,
    endDate: m.endDate,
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

router.post("/bot/simulate", async (req, res) => {
  const { trades, startBalance } = RunSimulationBody.parse(req.body);
  const result = await runFastSimulation(trades, startBalance ?? undefined);
  res.json(RunSimulationResponse.parse(result));
});

router.post("/bot/backtest-real", async (req, res) => {
  const { startBalance } = RunRealBacktestBody.parse(req.body);
  const result = await runRealBacktest(startBalance ?? 10000);
  res.json(RunRealBacktestResponse.parse(result));
});

export default router;
