import { anthropic } from "@workspace/integrations-anthropic-ai";
import { db } from "@workspace/db";
import { marketAnalysisTable, tradesTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import type { Market } from "./markets.js";
import { logger } from "../logger.js";
import { addLog } from "./logger.js";

export interface AIDecision {
  action: "POST_ORDERS" | "SKIP";
  reasoning: string;
  bid: number | null;
  ask: number | null;
  size: number | null;
  confidence: number;
  tokensUsed: number;
}

async function getMarketHistory(marketId: string): Promise<string> {
  try {
    const stats = await db
      .select({
        totalTrades: sql<number>`count(*)`,
        wins: sql<number>`sum(case when pnl > 0 then 1 else 0 end)`,
        totalPnl: sql<number>`round(sum(pnl)::numeric, 4)`,
        avgPnl: sql<number>`round(avg(pnl)::numeric, 4)`,
        lastPnl: sql<number>`round(sum(case when timestamp > now() - interval '10 minutes' then pnl else 0 end)::numeric, 4)`,
      })
      .from(tradesTable)
      .where(eq(tradesTable.marketId, marketId));

    const row = stats[0];
    const total = Number(row.totalTrades ?? 0);

    if (total === 0) return "No trading history on this market yet.";

    const wins = Number(row.wins ?? 0);
    const winRate = total > 0 ? ((wins / total) * 100).toFixed(0) : "0";
    const avgPnl = Number(row.avgPnl ?? 0).toFixed(4);
    const totalPnl = Number(row.totalPnl ?? 0).toFixed(4);
    const recentPnl = Number(row.lastPnl ?? 0).toFixed(4);
    const trend = Number(recentPnl) > 0 ? "📈 profitable recently" : Number(recentPnl) < 0 ? "📉 losing recently" : "➡️ flat recently";

    return `My trading history on THIS market:
- Total trades: ${total}
- Win rate: ${winRate}% (${wins}/${total})
- Total PnL: $${totalPnl}
- Avg PnL per trade: $${avgPnl}
- Last 10 min PnL: $${recentPnl} (${trend})`;
  } catch {
    return "Trading history unavailable.";
  }
}

export async function analyzeMarket(market: Market): Promise<AIDecision> {
  const recentPrices = market.priceHistory.slice(-10);
  const priceChange =
    recentPrices.length > 1
      ? recentPrices[recentPrices.length - 1] - recentPrices[0]
      : 0;
  const volatility =
    recentPrices.length > 1
      ? Math.sqrt(
          recentPrices
            .slice(1)
            .map((p, i) => Math.pow(p - recentPrices[i], 2))
            .reduce((a, b) => a + b, 0) / (recentPrices.length - 1)
        )
      : 0;

  const marketHistory = await getMarketHistory(market.id);

  const hasLiveData = market.liveBid !== undefined && market.liveAsk !== undefined;
  const realSpread = hasLiveData ? market.liveAsk! - market.liveBid! : null;
  const liveDataSection = hasLiveData
    ? `\nREAL ORDER BOOK (live from Polymarket CLOB):
Best bid: ${market.liveBid!.toFixed(3)} | Best ask: ${market.liveAsk!.toFixed(3)} | Spread: ${(realSpread! * 100).toFixed(1)}¢

FILL & PROFITABILITY RULES:
- Orders only fill when market price CROSSES your order price.
- Your bid must be ≥ ${market.liveBid!.toFixed(3)}  (inside real spread)
- Your ask must be ≤ ${market.liveAsk!.toFixed(3)}  (inside real spread)
- PROFIT MATH (must understand this):
    → Fee = 2% per fill on BOTH sides = 4% round-trip cost minimum
    → Adverse selection (30% chance informed trader hits us) = ~2% expected loss
    → Total break-even spread: ≥ 6¢
    → Target PROFITABLE spread: ≥ 8–10¢ (wider = fewer fills but each one earns)
- SKIP if real spread ≤ 6¢ (${(realSpread! * 100).toFixed(1)}¢) — guaranteed loss after fees.
- SKIP if real spread ≤ 6¢: real spread is only ${(realSpread! * 100).toFixed(1)}¢${realSpread! <= 0.06 ? " → SKIP THIS MARKET" : " → OK to trade"}`
    : `\nNO LIVE ORDER BOOK: Use midpoint ±5¢ as bid/ask. Skip if simulated spread < 6¢.`;

  // All prices as proportions 0.00-1.00 (NOT cents) for clarity
  const prompt = `You are an automated market maker on a prediction market (like Polymarket).
Your goal is to earn profit by posting bid and ask orders and capturing the spread.

IMPORTANT: All prices are expressed as DECIMAL PROPORTIONS between 0.00 and 1.00.
Example: 0.50 = 50% probability = 50¢. Do NOT use cents in your response.

MARKET: "${market.question}"
Category: ${market.category}
Current YES price: ${market.yesPrice.toFixed(3)} (e.g. 0.500 = 50%)
Current NO price: ${market.noPrice.toFixed(3)}
24h Volume: $${(market.volume / 1000).toFixed(0)}k
Liquidity: $${(market.liquidity / 1000).toFixed(0)}k
Price trend (last 10 ticks): ${recentPrices.map(p => p.toFixed(3)).join(" → ")}
Price change: ${priceChange > 0 ? "+" : ""}${priceChange.toFixed(4)}
Intraday volatility (bot session): ${volatility.toFixed(5)}
7-day realized volatility: ${market.volatility !== undefined ? (market.volatility * 100).toFixed(3) + "¢/hr avg move" : "N/A"}${liveDataSection}

${marketHistory}

Decide whether to post market-making bid+ask orders.

POST_ORDERS when ALL are true:
- Price is between 0.10 and 0.90 (not near resolution)
- Real spread > 6¢ (≥ 6¢ minimum to cover fees + adverse selection)
- You can fit a ≥ 8¢ wide bid/ask inside the real CLOB spread
- Your bid is ≥ real best bid, your ask is ≤ real best ask

SKIP when ANY is true:
- Price < 0.10 or > 0.90 (near resolution — directional risk too high)
- Real spread ≤ 6¢ — guaranteed loss after 4% round-trip fees + adverse selection
- Cannot fit 8¢ spread inside the real spread
- Trading history on this market is consistently losing

SPREAD SIZING GUIDE:
- Bad (≤6¢): Guaranteed loss after fees. ALWAYS SKIP.
- OK (6–8¢): Breakeven. Only trade if trend is clear.
- Good (8–12¢): Target zone. Post orders here.
- Excellent (>12¢): Wide market — post aggressively, size up.

CRITICAL — HOW TO MAXIMIZE FILL PROBABILITY:
Orders only fill when market price CROSSES them. To get filled:
- Place BID at (real best bid + 1¢) — slightly above the best bid so you're "first in queue"
- Place ASK at (real best ask - 1¢) — slightly below the best ask for same reason
- Example: real spread 45¢ bid / 55¢ ask → set bid=0.46, ask=0.54 (8¢ spread, inside real)
- DO NOT place orders at the midpoint — they never fill. Stay close to each edge.
- The closer your order is to current price (within 3¢), the higher the passive fill rate.

AVOID: markets where price has been stagnant for many ticks (no volatility → no fills).

Respond ONLY with valid JSON (no markdown, no code blocks):
{
  "action": "POST_ORDERS" or "SKIP",
  "reasoning": "brief 1-2 sentence explanation",
  "bid": <decimal 0.01-0.99 e.g. 0.47, or null if SKIP>,
  "ask": <decimal 0.01-0.99 e.g. 0.53, or null if SKIP>,
  "size": <integer shares 10-150 or null if SKIP>,
  "confidence": <float 0.0-1.0>
}`;

  const SKIP_RESULT: AIDecision = {
    action: "SKIP",
    reasoning: "AI analysis error",
    bid: null,
    ask: null,
    size: null,
    confidence: 0,
    tokensUsed: 0,
  };

  try {
    // Retry up to 3 times with backoff for transient errors (404, 529, etc.)
    let lastError: unknown;
    let message: Awaited<ReturnType<typeof anthropic.messages.create>> | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        message = await anthropic.messages.create({
          model: "claude-sonnet-4-6",
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        });
        break;
      } catch (err: unknown) {
        lastError = err;
        const status = (err as { status?: number })?.status;
        if (attempt < 3 && (status === 404 || status === 429 || status === 529)) {
          await new Promise(r => setTimeout(r, attempt * 2000));
        } else {
          throw err;
        }
      }
    }
    if (!message) throw lastError;

    const tokensUsed = (message.usage?.input_tokens ?? 0) + (message.usage?.output_tokens ?? 0);

    const text =
      message.content[0].type === "text" ? message.content[0].text : "{}";

    let decision: AIDecision;
    try {
      // Strip markdown code blocks if Claude wraps in ```json ... ```
      const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      decision = JSON.parse(cleaned) as AIDecision;

      // Validate & clamp bid/ask to 0.01-0.99 range
      // Claude sometimes returns cents (e.g. 47) instead of proportions (0.47)
      if (decision.bid !== null && decision.bid !== undefined) {
        if (decision.bid > 1) decision.bid = decision.bid / 100;
        decision.bid = Math.max(0.01, Math.min(0.99, decision.bid));
      }
      if (decision.ask !== null && decision.ask !== undefined) {
        if (decision.ask > 1) decision.ask = decision.ask / 100;
        decision.ask = Math.max(0.01, Math.min(0.99, decision.ask));
      }
      // Ensure ask > bid (avoid inverted spreads)
      if (decision.bid !== null && decision.ask !== null && decision.ask <= decision.bid) {
        decision.ask = Math.min(0.99, decision.bid + 0.03);
      }
      // Clamp size
      if (decision.size !== null && decision.size !== undefined) {
        decision.size = Math.max(5, Math.min(150, Math.round(decision.size)));
      }
    } catch {
      logger.warn({ text }, "Failed to parse AI response, defaulting to SKIP");
      decision = {
        action: "SKIP",
        reasoning: "Failed to parse AI response",
        bid: null,
        ask: null,
        size: null,
        confidence: 0,
        tokensUsed,
      };
    }

    decision.tokensUsed = tokensUsed;

    // Save analysis to DB
    await db.insert(marketAnalysisTable).values({
      marketId: market.id,
      marketQuestion: market.question,
      action: decision.action,
      reasoning: decision.reasoning,
      bid: decision.bid,
      ask: decision.ask,
      size: decision.size,
      confidence: decision.confidence,
    });

    await addLog(
      "AI",
      `[Claude] ${market.question.slice(0, 50)}... → ${decision.action} (confidence: ${(decision.confidence * 100).toFixed(0)}%) [${tokensUsed}tk]`,
      decision.reasoning
    );

    return decision;
  } catch (error) {
    logger.error({ error, marketId: market.id }, "AI analysis failed");
    return {
      action: "SKIP",
      reasoning: "AI analysis error",
      bid: null,
      ask: null,
      size: null,
      confidence: 0,
      tokensUsed: 0,
    };
  }
}
