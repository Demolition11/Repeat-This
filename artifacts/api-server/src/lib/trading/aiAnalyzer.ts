import { anthropic } from "@workspace/integrations-anthropic-ai";
import { db } from "@workspace/db";
import { marketAnalysisTable } from "@workspace/db";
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

  const prompt = `You are an automated market maker on a prediction market (like Polymarket). 
Your goal is to earn profit by posting bid and ask orders and capturing the spread.

MARKET: "${market.question}"
Category: ${market.category}
Current YES price: ${(market.yesPrice * 100).toFixed(1)}¢ (out of 100¢)
Current NO price: ${(market.noPrice * 100).toFixed(1)}¢
24h Volume: $${(market.volume / 1000).toFixed(0)}k
Liquidity: $${(market.liquidity / 1000).toFixed(0)}k
Price trend (last 10 ticks): ${recentPrices.map(p => (p * 100).toFixed(1)).join(" → ")}
Price change: ${priceChange > 0 ? "+" : ""}${(priceChange * 100).toFixed(2)}¢
Volatility: ${(volatility * 100).toFixed(3)}¢

Analyze this market and decide whether to post market-making orders (bid + ask).

Rules for a GOOD market making opportunity:
- Price is between 15¢ and 85¢ (not near resolution)
- Liquidity is reasonable (>$50k)
- Volatility is moderate (not too low or too high)
- Spread should be 3-6¢ minimum to be profitable after fees

Respond ONLY with valid JSON (no markdown, no extra text):
{
  "action": "POST_ORDERS" or "SKIP",
  "reasoning": "brief 1-2 sentence explanation",
  "bid": <number between 0.01-0.99 or null if SKIP>,
  "ask": <number between 0.01-0.99 or null if SKIP>,
  "size": <integer shares 25-200 or null if SKIP>,
  "confidence": <float 0.0-1.0>
}`;

  try {
    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 8192,
      messages: [{ role: "user", content: prompt }],
    });

    const text =
      message.content[0].type === "text" ? message.content[0].text : "{}";

    let decision: AIDecision;
    try {
      decision = JSON.parse(text.trim()) as AIDecision;
    } catch {
      logger.warn({ text }, "Failed to parse AI response, defaulting to SKIP");
      decision = {
        action: "SKIP",
        reasoning: "Failed to parse AI response",
        bid: null,
        ask: null,
        size: null,
        confidence: 0,
      };
    }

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
      `[Claude] ${market.question.slice(0, 50)}... → ${decision.action} (confidence: ${(decision.confidence * 100).toFixed(0)}%)`,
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
    };
  }
}
