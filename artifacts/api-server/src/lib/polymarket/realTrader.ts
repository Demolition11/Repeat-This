/**
 * Polymarket Real Order Placement
 * ================================
 * Handles real CLOB API authentication and order submission.
 *
 * Auth flow:
 *   1. Derive an L1 session key by signing a nonce with your Ethereum private key.
 *   2. Use the session (apiKey + secret + passphrase) to place orders.
 *   3. Each order is signed with EIP-712 using the same private key.
 *
 * Required environment variables (set via Secrets panel):
 *   POLY_PRIVATE_KEY     — Ethereum private key (0x…), Polygon mainnet wallet
 *   POLY_API_KEY         — Polymarket CLOB API key   (from app.polymarket.com → Settings)
 *   POLY_API_SECRET      — Polymarket CLOB API secret
 *   POLY_API_PASSPHRASE  — Polymarket CLOB API passphrase
 *   POLY_FUNDER_ADDRESS  — Wallet address that holds USDC (usually same as private key wallet)
 */

import { ethers } from "ethers";
import crypto from "node:crypto";
import { logger } from "../logger.js";

const CLOB = "https://clob.polymarket.com";
const CHAIN_ID = 137; // Polygon mainnet
const EXCHANGE_ADDRESS = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";
const USDC_DECIMALS = 6;   // USDC has 6 decimals on Polygon
const SHARES_DECIMALS = 6; // Polymarket share amounts also use 6 decimal places

// ── EIP-712 type definitions for Polymarket CTF Exchange orders ──────────────
const ORDER_TYPE_HASH =
  "Order(address maker,address signer,address taker,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint256 nonce,uint256 feeRateBps,uint8 side,uint8 signatureType)";

const EIP712_DOMAIN = {
  name: "ClobAuthDomain",
  version: "1",
  chainId: CHAIN_ID,
};

const EIP712_ORDER_DOMAIN = {
  name: "CTFExchange",
  version: "1",
  chainId: CHAIN_ID,
  verifyingContract: EXCHANGE_ADDRESS,
};

const ORDER_TYPES = {
  Order: [
    { name: "maker",         type: "address" },
    { name: "signer",        type: "address" },
    { name: "taker",         type: "address" },
    { name: "tokenId",       type: "uint256" },
    { name: "makerAmount",   type: "uint256" },
    { name: "takerAmount",   type: "uint256" },
    { name: "expiration",    type: "uint256" },
    { name: "nonce",         type: "uint256" },
    { name: "feeRateBps",    type: "uint256" },
    { name: "side",          type: "uint8"   },
    { name: "signatureType", type: "uint8"   },
  ],
};

// ── Config state (in-memory; loaded from env vars or set via API) ─────────────
export interface RealTraderConfig {
  privateKey: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
  funderAddress: string;
}

let config: RealTraderConfig | null = null;
let wallet: ethers.Wallet | null = null;

/** Load credentials from environment variables (if set) */
export function loadConfigFromEnv(): boolean {
  const pk  = process.env.POLY_PRIVATE_KEY;
  const ak  = process.env.POLY_API_KEY;
  const as  = process.env.POLY_API_SECRET;
  const app = process.env.POLY_API_PASSPHRASE;
  const fa  = process.env.POLY_FUNDER_ADDRESS;

  if (pk && ak && as && app && fa) {
    return setConfig({ privateKey: pk, apiKey: ak, apiSecret: as, apiPassphrase: app, funderAddress: fa });
  }
  return false;
}

/** Configure the real trader with credentials */
export function setConfig(cfg: RealTraderConfig): boolean {
  try {
    wallet = new ethers.Wallet(cfg.privateKey);
    config = cfg;
    logger.info({ address: wallet.address }, "RealTrader: wallet loaded");
    return true;
  } catch (err) {
    logger.error({ err }, "RealTrader: invalid private key");
    return false;
  }
}

/** Returns current config status (without secrets) */
export function getConfigStatus(): { configured: boolean; address?: string; funder?: string } {
  if (!config || !wallet) return { configured: false };
  return { configured: true, address: wallet.address, funder: config.funderAddress };
}

// ── HMAC-SHA256 signature for L2 API auth header ─────────────────────────────
function makeL2Signature(method: string, path: string, body: string, timestamp: string, secret: string): string {
  const message = timestamp + method.toUpperCase() + path + body;
  return crypto.createHmac("sha256", secret).update(message).digest("base64");
}

function l2Headers(method: string, path: string, body = ""): Record<string, string> {
  if (!config) throw new Error("RealTrader not configured");
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = makeL2Signature(method, path, body, ts, config.apiSecret);
  return {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "POLY-API-KEY": config.apiKey,
    "POLY-SIGNATURE": sig,
    "POLY-TIMESTAMP": ts,
    "POLY-PASSPHRASE": config.apiPassphrase,
  };
}

// ── Real USDC balance (from Polymarket positions API) ────────────────────────
export async function fetchRealBalance(): Promise<number> {
  if (!config || !wallet) throw new Error("RealTrader not configured");
  const path = `/balance`;
  const res = await fetch(`${CLOB}${path}`, {
    headers: l2Headers("GET", path),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Balance fetch failed: HTTP ${res.status}`);
  const data = await res.json() as { balance: string };
  return parseFloat(data.balance ?? "0");
}

// ── Real open positions ───────────────────────────────────────────────────────
export interface RealPosition {
  tokenId: string;
  size: number;
  avgPrice: number;
}

export async function fetchRealPositions(): Promise<RealPosition[]> {
  if (!config || !wallet) throw new Error("RealTrader not configured");
  const path = `/positions`;
  const res = await fetch(`${CLOB}${path}`, {
    headers: l2Headers("GET", path),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Positions fetch failed: HTTP ${res.status}`);
  const data = await res.json() as { positions?: { asset_id: string; size: string; avg_price: string }[] };
  return (data.positions ?? []).map(p => ({
    tokenId: p.asset_id,
    size: parseFloat(p.size),
    avgPrice: parseFloat(p.avg_price),
  }));
}

// ── Order creation and EIP-712 signing ───────────────────────────────────────
export interface OrderParams {
  tokenId: string;  // YES token ID from Polymarket
  side: "BUY" | "SELL";
  price: number;    // 0.01 – 0.99 (e.g. 0.47 = 47¢)
  size: number;     // number of shares (e.g. 10)
}

export interface SignedOrder {
  order: {
    salt: string;
    maker: string;
    signer: string;
    taker: string;
    tokenId: string;
    makerAmount: string;
    takerAmount: string;
    expiration: string;
    nonce: string;
    feeRateBps: string;
    side: number;
    signatureType: number;
  };
  signature: string;
  owner: string;
  orderType: string;
}

export async function createSignedOrder(params: OrderParams): Promise<SignedOrder> {
  if (!config || !wallet) throw new Error("RealTrader not configured");

  const { tokenId, side, price, size } = params;
  const isBuy = side === "BUY";

  // Convert to base units (6 decimals)
  // BUY:  makerAmount = USDC spent = price * size * 1e6
  //       takerAmount = shares received = size * 1e6
  // SELL: makerAmount = shares sold = size * 1e6
  //       takerAmount = USDC received = price * size * 1e6
  const usdcAmount  = Math.round(price * size * Math.pow(10, USDC_DECIMALS));
  const shareAmount = Math.round(size * Math.pow(10, SHARES_DECIMALS));

  const makerAmount = isBuy ? usdcAmount  : shareAmount;
  const takerAmount = isBuy ? shareAmount : usdcAmount;

  // Random 32-byte salt prevents replay attacks
  const salt = BigInt("0x" + crypto.randomBytes(32).toString("hex")).toString();

  const orderStruct = {
    maker:         wallet.address,
    signer:        wallet.address,
    taker:         ethers.ZeroAddress,
    tokenId:       BigInt(tokenId),
    makerAmount:   BigInt(makerAmount),
    takerAmount:   BigInt(takerAmount),
    expiration:    BigInt(0),   // 0 = no expiration (GTC)
    nonce:         BigInt(0),
    feeRateBps:    BigInt(0),
    side:          isBuy ? 0 : 1,
    signatureType: 0,           // EOA signature
  };

  // EIP-712 sign
  const signature = await wallet.signTypedData(EIP712_ORDER_DOMAIN, ORDER_TYPES, orderStruct);

  return {
    order: {
      salt,
      maker:         orderStruct.maker,
      signer:        orderStruct.signer,
      taker:         orderStruct.taker,
      tokenId:       tokenId,
      makerAmount:   makerAmount.toString(),
      takerAmount:   takerAmount.toString(),
      expiration:    "0",
      nonce:         "0",
      feeRateBps:    "0",
      side:          isBuy ? 0 : 1,
      signatureType: 0,
    },
    signature,
    owner:     config.funderAddress,
    orderType: "GTC",
  };
}

// ── Submit order to Polymarket CLOB ──────────────────────────────────────────
export interface OrderResult {
  success: boolean;
  orderId?: string;
  status?: string;
  errorMsg?: string;
}

export async function placeRealOrder(params: OrderParams): Promise<OrderResult> {
  if (!config || !wallet) return { success: false, errorMsg: "RealTrader not configured" };

  try {
    const signed = await createSignedOrder(params);
    const body = JSON.stringify(signed);
    const path = "/order";

    const res = await fetch(`${CLOB}${path}`, {
      method: "POST",
      headers: l2Headers("POST", path, body),
      body,
      signal: AbortSignal.timeout(15000),
    });

    const data = await res.json() as { orderId?: string; status?: string; errorMsg?: string };

    if (!res.ok) {
      logger.warn({ status: res.status, data, params }, "RealTrader: order rejected by CLOB");
      return { success: false, errorMsg: data.errorMsg ?? `HTTP ${res.status}` };
    }

    logger.info({ orderId: data.orderId, status: data.status, params }, "RealTrader: order placed");
    return { success: true, orderId: data.orderId, status: data.status };
  } catch (err) {
    logger.error({ err, params }, "RealTrader: order placement error");
    return { success: false, errorMsg: String(err) };
  }
}

// ── Cancel an order ───────────────────────────────────────────────────────────
export async function cancelRealOrder(orderId: string): Promise<boolean> {
  if (!config || !wallet) return false;
  try {
    const body = JSON.stringify({ orderId });
    const path = `/order/${orderId}`;
    const res = await fetch(`${CLOB}${path}`, {
      method: "DELETE",
      headers: l2Headers("DELETE", path, body),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Load from env on module startup
loadConfigFromEnv();
