const CLOB = "https://clob.polymarket.com";
const GAMMA = "https://gamma-api.polymarket.com";

export interface PolyMarket {
  conditionId: string;
  question: string;
  category: string;
  volume: number;
  liquidity: number;
  yesTokenId: string;
  noTokenId: string;
  endDate: string;
}

export interface PricePoint {
  t: number;   // unix timestamp (seconds)
  p: number;   // price 0-1
}

export interface OrderBook {
  bids: { price: number; size: number }[];
  asks: { price: number; size: number }[];
  midpoint: number;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json() as Promise<T>;
}

/** Fetch top N active Polymarket markets sorted by volume */
export async function fetchTopMarkets(limit = 12): Promise<PolyMarket[]> {
  type GammaMarket = {
    conditionId: string;
    question: string;
    groupItemTitle?: string;
    category?: string;
    volume?: number;
    liquidity?: number;
    endDate?: string;
    clobTokenIds?: string;
    active?: boolean;
    closed?: boolean;
  };

  const data = await fetchJson<GammaMarket[]>(
    `${GAMMA}/markets?limit=${limit * 4}&active=true&closed=false&order=volume&ascending=false`
  );

  const markets: PolyMarket[] = [];

  for (const m of data) {
    if (!m.clobTokenIds) continue;

    let tokenIds: string[];
    try {
      tokenIds = JSON.parse(m.clobTokenIds);
    } catch {
      continue;
    }

    if (tokenIds.length < 2) continue;
    if (!m.liquidity || m.liquidity < 100) continue;

    markets.push({
      conditionId: m.conditionId,
      question: m.question ?? "Unknown",
      category: m.category ?? "General",
      volume: m.volume ?? 0,
      liquidity: m.liquidity ?? 0,
      yesTokenId: tokenIds[0],
      noTokenId: tokenIds[1],
      endDate: m.endDate ?? "",
    });

    if (markets.length >= limit) break;
  }

  return markets;
}

/** Fetch price history for a token (1w by default, 60-min fidelity) */
export async function fetchPriceHistory(
  tokenId: string,
  interval: "1d" | "1w" | "1m" = "1w",
  fidelity: 60 | 480 | 1440 = 60
): Promise<PricePoint[]> {
  type HistResp = { history: { t: number; p: number }[] };
  const data = await fetchJson<HistResp>(
    `${CLOB}/prices-history?market=${tokenId}&interval=${interval}&fidelity=${fidelity}`
  );
  return (data.history ?? []).map((h) => ({ t: h.t, p: h.p }));
}

/**
 * Compute realized volatility for a token from its 1-week hourly price history.
 * Returns mean absolute hourly price change (0.00–1.00 scale).
 * Higher = more frequent/larger price swings = better for order crossing.
 *
 * Fallback: if history is too short (new market), use bid-ask spread as proxy —
 * wider real spread → more uncertainty → treat as more volatile.
 */
export async function fetchVolatility(
  tokenId: string,
  fallbackSpread?: number   // real bid-ask spread to use when history is missing
): Promise<number> {
  try {
    const history = await fetchPriceHistory(tokenId, "1w", 60);

    if (history.length >= 10) {
      let totalAbsChange = 0;
      let count = 0;
      for (let i = 1; i < history.length; i++) {
        totalAbsChange += Math.abs(history[i].p - history[i - 1].p);
        count++;
      }
      return totalAbsChange / count; // mean absolute hourly change
    }

    // Short history (new market) — use spread as volatility proxy.
    // A 10¢ spread → vol ≈ 0.05 (comparable to a mid-tier historical market).
    if (fallbackSpread !== undefined && fallbackSpread > 0) {
      return fallbackSpread * 0.5;
    }
    return 0;
  } catch {
    return fallbackSpread !== undefined ? fallbackSpread * 0.5 : 0;
  }
}

/**
 * Search Polymarket for markets matching a keyword (e.g. "bitcoin", "ethereum").
 * Used to ensure high-interest crypto markets are always in the candidate pool.
 */
export async function searchMarkets(keyword: string, limit = 30): Promise<PolyMarket[]> {
  type GammaMarket = {
    conditionId: string;
    question: string;
    category?: string;
    volume?: number;
    liquidity?: number;
    endDate?: string;
    clobTokenIds?: string;
  };

  const data = await fetchJson<GammaMarket[]>(
    `${GAMMA}/markets?limit=${limit}&active=true&closed=false&order=volume&ascending=false&search=${encodeURIComponent(keyword)}`
  ).catch(() => [] as GammaMarket[]);

  const markets: PolyMarket[] = [];
  for (const m of data) {
    if (!m.clobTokenIds) continue;
    let tokenIds: string[];
    try { tokenIds = JSON.parse(m.clobTokenIds); } catch { continue; }
    if (tokenIds.length < 2) continue;
    if (!m.liquidity || m.liquidity < 100) continue;

    markets.push({
      conditionId: m.conditionId,
      question: m.question ?? "Unknown",
      category: m.category ?? "Crypto",
      volume: m.volume ?? 0,
      liquidity: m.liquidity ?? 0,
      yesTokenId: tokenIds[0],
      noTokenId: tokenIds[1],
      endDate: m.endDate ?? "",
    });
  }
  return markets;
}

/** Fetch live order book for a token */
export async function fetchOrderBook(tokenId: string): Promise<OrderBook> {
  type BookResp = {
    bids: { price: string; size: string }[];
    asks: { price: string; size: string }[];
  };
  const [book, mid] = await Promise.all([
    fetchJson<BookResp>(`${CLOB}/book?token_id=${tokenId}`),
    fetchJson<{ mid: string }>(`${CLOB}/midpoint?token_id=${tokenId}`),
  ]);

  return {
    bids: (book.bids ?? []).slice(0, 10).map((b) => ({
      price: parseFloat(b.price),
      size: parseFloat(b.size),
    })),
    asks: (book.asks ?? []).slice(0, 10).map((a) => ({
      price: parseFloat(a.price),
      size: parseFloat(a.size),
    })),
    midpoint: parseFloat(mid.mid ?? "0.5"),
  };
}
