import { fetchTopMarkets, fetchOrderBook, fetchVolatility, searchMarkets } from "../polymarket/client.js";
import { logger } from "../logger.js";

export interface Market {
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
  // Live Polymarket fields
  yesTokenId?: string;
  noTokenId?: string;
  conditionId?: string;
  liveBid?: number;
  liveAsk?: number;
  /** Mean absolute hourly price change over last 7 days (0.00–1.00) */
  volatility?: number;
}

const INITIAL_MARKETS: Omit<Market, "priceHistory">[] = [
  { id: "fed-rate-june-2026", question: "Will the Fed cut rates in June 2026?", category: "MACRO", yesPrice: 0.38, noPrice: 0.62, volume: 824500, liquidity: 120000, endDate: "2026-06-15", drift: 0.001 },
  { id: "btc-100k-2026", question: "Will Bitcoin exceed $100k by end of 2026?", category: "CRYPTO", yesPrice: 0.65, noPrice: 0.35, volume: 2100000, liquidity: 350000, endDate: "2026-12-31", drift: -0.0005 },
  { id: "ukraine-nato-2027", question: "Will Ukraine join NATO before 2027?", category: "GEO", yesPrice: 0.22, noPrice: 0.78, volume: 450000, liquidity: 80000, endDate: "2026-12-31", drift: 0.0002 },
  { id: "spacex-mars-2028", question: "Will SpaceX land on Mars before 2028?", category: "TECH", yesPrice: 0.15, noPrice: 0.85, volume: 310000, liquidity: 55000, endDate: "2027-12-31", drift: 0.0001 },
  { id: "ai-bar-exam-2027", question: "Will AI pass the bar exam with 90%+ score by 2027?", category: "AI", yesPrice: 0.72, noPrice: 0.28, volume: 980000, liquidity: 200000, endDate: "2027-06-01", drift: 0.001 },
  { id: "us-recession-2026", question: "Will the US avoid recession in 2026?", category: "MACRO", yesPrice: 0.55, noPrice: 0.45, volume: 1500000, liquidity: 280000, endDate: "2026-12-31", drift: -0.0003 },
  { id: "apple-ar-glasses-2026", question: "Will Apple release AR glasses in 2026?", category: "TECH", yesPrice: 0.48, noPrice: 0.52, volume: 720000, liquidity: 130000, endDate: "2026-12-31", drift: 0.0005 },
  { id: "tiktok-ban-us-2027", question: "Will TikTok be banned in the US by 2027?", category: "POLICY", yesPrice: 0.35, noPrice: 0.65, volume: 560000, liquidity: 95000, endDate: "2026-12-31", drift: -0.0002 },
  { id: "eth-etf-1b-2026", question: "Will Ethereum ETF see $1B inflows in 2026?", category: "CRYPTO", yesPrice: 0.60, noPrice: 0.40, volume: 880000, liquidity: 165000, endDate: "2026-12-31", drift: 0.0004 },
  { id: "trump-2028", question: "Will Trump run for president in 2028?", category: "POLITICS", yesPrice: 0.42, noPrice: 0.58, volume: 1800000, liquidity: 320000, endDate: "2027-12-31", drift: 0.0001 },
  { id: "gpt5-2026", question: "Will OpenAI release GPT-5 in 2026?", category: "AI", yesPrice: 0.81, noPrice: 0.19, volume: 1200000, liquidity: 240000, endDate: "2026-12-31", drift: 0.0008 },
  { id: "iran-nuclear-2026", question: "Will Iran agree to a nuclear deal by end of 2026?", category: "GEO", yesPrice: 0.28, noPrice: 0.72, volume: 390000, liquidity: 70000, endDate: "2026-12-31", drift: -0.0002 },
];

const markets = new Map<string, Market>(
  INITIAL_MARKETS.map((m) => [m.id, { ...m, priceHistory: [m.yesPrice] }])
);

let liveMode = false;
let lastLiveSyncAt = 0;
const LIVE_SYNC_INTERVAL_MS = 10_000;

export function isLiveMode(): boolean {
  return liveMode;
}

export function getMarkets(): Market[] {
  return Array.from(markets.values());
}

export function getMarket(id: string): Market | undefined {
  return markets.get(id);
}

export function updateMarketPrice(id: string, newPrice: number): void {
  const market = markets.get(id);
  if (!market) return;
  const clamped = Math.max(0.02, Math.min(0.98, newPrice));
  market.yesPrice = clamped;
  market.noPrice = 1 - clamped;
  market.priceHistory = [...market.priceHistory.slice(-60), clamped];
  market.volume += Math.random() * 2000;
  markets.set(id, market);
}

export function tickMarkets(): void {
  for (const [id, market] of markets.entries()) {
    const noise = (Math.random() - 0.5) * 0.008;
    const meanReversion = (0.5 - market.yesPrice) * 0.005;
    const newPrice = market.yesPrice + noise + meanReversion + market.drift;
    updateMarketPrice(id, newPrice);
  }
}

/** Load real Polymarket markets sorted by realized volatility (most volatile first).
 *
 * Phase 1 — parallel midpoint check: filter candidates to price range 0.08–0.92.
 * Phase 2 — parallel volatility + order book: compute 7-day realized vol for each.
 * Phase 3 — sort by volatility descending, take top TARGET_MARKETS.
 *
 * More volatile markets = more price crossings = more fills in the realistic simulator.
 */
export async function initLiveMarkets(): Promise<number> {
  // 10 markets = concentrated focus on the best opportunities only.
  // Fewer markets → less adverse selection dilution, better Claude focus per market.
  const TARGET_MARKETS = 10;

  try {
    logger.info("Fetching real Polymarket markets (volatility-ranked, crypto-boosted)...");

    // ── Candidate pool: top-by-volume + targeted crypto search in parallel ─────
    const [topMarkets, btcMarkets, ethMarkets] = await Promise.all([
      fetchTopMarkets(100),
      searchMarkets("bitcoin", 30),
      searchMarkets("ethereum", 20),
    ]);

    // Deduplicate by conditionId — crypto search results take precedence
    const seenIds = new Set<string>();
    const candidates = [...btcMarkets, ...ethMarkets, ...topMarkets].filter((m) => {
      if (seenIds.has(m.conditionId)) return false;
      seenIds.add(m.conditionId);
      return true;
    });

    logger.info({ total: candidates.length, btc: btcMarkets.length, eth: ethMarkets.length }, "Candidate pool built");

    if (candidates.length === 0) {
      logger.warn("No Polymarket markets returned — staying in simulation mode");
      return 0;
    }

    // ── Phase 1: parallel midpoint check ──────────────────────────────────────
    const midpointResults = await Promise.allSettled(
      candidates.map(async (pm) => {
        const book = await fetchOrderBook(pm.yesTokenId);
        return { pm, book, mid: book.midpoint };
      })
    );

    const inRange = midpointResults
      .filter((r): r is PromiseFulfilledResult<{ pm: typeof candidates[0]; book: Awaited<ReturnType<typeof fetchOrderBook>>; mid: number }> =>
        r.status === "fulfilled" && r.value.mid >= 0.08 && r.value.mid <= 0.92
      )
      .map((r) => r.value);

    if (inRange.length === 0) {
      logger.warn("No tradeable markets found in 0.08-0.92 range");
      return 0;
    }

    logger.info({ inRange: inRange.length }, "Phase 1 complete — fetching volatility");

    // ── Phase 2: parallel volatility fetch ────────────────────────────────────
    // Pass the real bid-ask spread as fallback for new markets with no price history
    const withVol = await Promise.all(
      inRange.map(async ({ pm, book, mid }) => {
        const spread = (book.asks[0]?.price ?? mid) - (book.bids[0]?.price ?? mid);
        const vol = await fetchVolatility(pm.yesTokenId, Math.max(0, spread));
        return { pm, book, mid, vol };
      })
    );

    // ── Phase 3: sort by volatility desc, take top TARGET_MARKETS ─────────────
    const sorted = withVol.sort((a, b) => b.vol - a.vol).slice(0, TARGET_MARKETS);

    logger.info(
      sorted.map((m) => ({ q: m.pm.question.slice(0, 40), vol: m.vol.toFixed(5) })),
      "Volatility-ranked markets selected"
    );

    markets.clear();

    for (const { pm, book, mid, vol } of sorted) {
      const id = pm.conditionId;
      const liveBid = book.bids[0]?.price;
      const liveAsk = book.asks[0]?.price;
      const clampedMid = Math.max(0.02, Math.min(0.98, mid));

      markets.set(id, {
        id,
        question: pm.question,
        category: pm.category ?? "General",
        yesPrice: clampedMid,
        noPrice: 1 - clampedMid,
        volume: pm.volume,
        liquidity: pm.liquidity,
        endDate: pm.endDate,
        priceHistory: [clampedMid],
        drift: 0,
        yesTokenId: pm.yesTokenId,
        noTokenId: pm.noTokenId,
        conditionId: pm.conditionId,
        liveBid,
        liveAsk,
        volatility: vol,
      });
    }

    liveMode = true;
    lastLiveSyncAt = Date.now();
    logger.info({ count: markets.size }, "Live markets loaded and ranked by volatility");

    return markets.size;
  } catch (err) {
    logger.error({ err }, "Failed to init live markets — falling back to simulation");
    return 0;
  }
}

/** Refresh prices from Polymarket CLOB order book (every 10s, parallel) */
export async function syncLivePrices(): Promise<void> {
  const now = Date.now();
  if (now - lastLiveSyncAt < LIVE_SYNC_INTERVAL_MS) return;
  lastLiveSyncAt = now;

  const allMarkets = Array.from(markets.values());
  const liveMarkets = allMarkets.filter((m) => m.yesTokenId);
  if (liveMarkets.length === 0) return;

  // Fetch all order books in parallel — ~200ms total instead of 12 × 200ms
  const results = await Promise.allSettled(
    liveMarkets.map(async (market) => {
      const book = await fetchOrderBook(market.yesTokenId!);
      return { market, book };
    })
  );

  let synced = 0;
  for (const result of results) {
    if (result.status === "rejected") continue;
    const { market, book } = result.value;
    if (book.midpoint <= 0) continue;

    const mid = Math.max(0.02, Math.min(0.98, book.midpoint));
    const bestBid = book.bids[0]?.price ?? mid - 0.01;
    const bestAsk = book.asks[0]?.price ?? mid + 0.01;

    market.yesPrice = mid;
    market.noPrice = 1 - mid;
    market.liveBid = bestBid;
    market.liveAsk = bestAsk;
    market.priceHistory = [...market.priceHistory.slice(-60), mid];
    markets.set(market.id, market);
    synced++;
  }

  if (synced > 0) {
    logger.info({ synced, total: liveMarkets.length }, "Live prices synced from Polymarket CLOB");
  }
}

/** Restore simulation markets (called when switching back from live mode) */
export function restoreSimMarkets(): void {
  markets.clear();
  for (const m of INITIAL_MARKETS) {
    markets.set(m.id, { ...m, priceHistory: [m.yesPrice] });
  }
  liveMode = false;
  lastLiveSyncAt = 0;
  logger.info("Restored simulated markets");
}
