import { pgTable, serial, text, real, integer, boolean, timestamp, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const tradesTable = pgTable("trades", {
  id: serial("id").primaryKey(),
  marketId: text("market_id").notNull(),
  marketQuestion: text("market_question").notNull(),
  side: text("side").notNull(), // "BUY" | "SELL"
  outcome: text("outcome").notNull(), // "YES" | "NO"
  price: real("price").notNull(),
  size: real("size").notNull(),
  pnl: real("pnl").notNull().default(0),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
});

export const positionsTable = pgTable("positions", {
  id: serial("id").primaryKey(),
  marketId: text("market_id").notNull(),
  marketQuestion: text("market_question").notNull(),
  outcome: text("outcome").notNull(), // "YES" | "NO"
  shares: real("shares").notNull().default(0),
  avgPrice: real("avg_price").notNull().default(0),
  currentPrice: real("current_price").notNull().default(0),
  unrealizedPnl: real("unrealized_pnl").notNull().default(0),
});

export const botLogsTable = pgTable("bot_logs", {
  id: serial("id").primaryKey(),
  level: text("level").notNull(), // "INFO" | "WARN" | "ERROR" | "TRADE" | "AI"
  message: text("message").notNull(),
  data: text("data"),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
});

export const marketAnalysisTable = pgTable("market_analysis", {
  id: serial("id").primaryKey(),
  marketId: text("market_id").notNull(),
  marketQuestion: text("market_question").notNull(),
  action: text("action").notNull(), // "POST_ORDERS" | "SKIP"
  reasoning: text("reasoning").notNull(),
  bid: real("bid"),
  ask: real("ask"),
  size: real("size"),
  confidence: real("confidence").notNull().default(0),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
});

export const botStateTable = pgTable("bot_state", {
  id: serial("id").primaryKey(),
  running: boolean("running").notNull().default(false),
  startedAt: timestamp("started_at"),
  balance: real("balance").notNull().default(10000),
  totalTrades: integer("total_trades").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  totalPnl: real("total_pnl").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertTradeSchema = createInsertSchema(tradesTable).omit({ id: true, timestamp: true });
export const insertLogSchema = createInsertSchema(botLogsTable).omit({ id: true, timestamp: true });
export const insertAnalysisSchema = createInsertSchema(marketAnalysisTable).omit({ id: true, timestamp: true });

export type Trade = typeof tradesTable.$inferSelect;
export type Position = typeof positionsTable.$inferSelect;
export type BotLog = typeof botLogsTable.$inferSelect;
export type MarketAnalysis = typeof marketAnalysisTable.$inferSelect;
export type BotState = typeof botStateTable.$inferSelect;
