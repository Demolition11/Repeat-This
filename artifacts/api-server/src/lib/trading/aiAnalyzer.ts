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
  tokensUsed: number;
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
Volatility: ${volatility.toFixed(5)}

Decide whether to post market-making bid+ask orders.

POST_ORDERS when:
- Price is between 0.10 and 0.90 (not near resolution)
- There is meaningful liquidity
- Volatility is moderate

SKIP when:
- Price is near 0 or 1 (near resolution, risky)
- Very low volume/liquidity

Respond ONLY with valid JSON (no markdown, no code blocks):
{
  "action": "POST_ORDERS" or "SKIP",
  "reasoning": "brief 1-2 sentence explanation",
  "bid": <decimal 0.01-0.99 e.g. 0.47, or null if SKIP>,
  "ask": <decimal 0.01-0.99 e.g. 0.53, or null if SKIP>,
  "size": <integer shares 10-150 or null if SKIP>,
  "confidence": <float 0.0-1.0>
}`;

  try {
    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 512,
      messages: [{ role: "user", content: prompt }],
    });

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
