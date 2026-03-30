# Workspace

## Overview

pnpm workspace monorepo using TypeScript — Polymarket paper trading bot with Claude AI.

### Trading Bot Features
- **Live mode**: Fetches real Polymarket markets (CLOB + Gamma APIs), volatility-ranked
- **Sim mode**: 12 simulated markets with random drift
- **AI**: Claude claude-sonnet-4-6 analyzes each market, returns BID/ASK/SKIP decisions
- **Kill switch**: stops at 80% of session start balance
- **Position sizing**: 0.7–2.5% of balance based on Claude confidence
- **Dashboard**: Cyberpunk terminal UI at `/trading-dashboard`
- **Live/SIM toggle**: POST /api/bot/mode/live and /api/bot/mode/sim
- **Market filter**: Fetches top-10 volatility-ranked markets; pre-filters price <8¢ or >92¢ (near resolution)
- **Spread filters**: Requires spread > 6¢; min spread by liquidity tier: <$50k→10¢, <$150k→8¢, else→6¢
- **Momentum filter**: 10-tick window, threshold 0.04%/tick avg drift; skips poisoned side on trend
- **Stale order cancellation**: Cancels previous orders before re-posting fresh quotes
- **Order lifetime**: 90 seconds (was 30s); price-crossing fill model + passive probability fill
- **P&L model**: Fill price is order.price anchor; 3-8¢ spread capture with 30% adverse selection rate

### Real Polymarket Wallet Integration
- **realTrader.ts**: EIP-712 order signing (ethers.js), HMAC-SHA256 L2 auth headers
- **Order placement**: POST /order to Polymarket CLOB API (chain ID 137 = Polygon)
- **Balance fetch**: Real USDC balance from Polymarket API
- **Position fetch**: Real open positions from Polymarket API
- **Env secrets**: POLY_PRIVATE_KEY, POLY_API_KEY, POLY_API_SECRET, POLY_API_PASSPHRASE, POLY_FUNDER_ADDRESS
- **Routes**:
  - POST /api/bot/wallet/configure — configure credentials at runtime
  - GET  /api/bot/wallet/status — check if wallet connected
  - POST /api/bot/wallet/reload-env — reload from env vars
  - GET  /api/bot/wallet/balance — fetch real USDC balance
  - GET  /api/bot/wallet/positions — fetch real open positions
  - POST /api/bot/real/enable — enable real order execution
  - POST /api/bot/real/disable — switch back to paper simulation
  - GET  /api/bot/real/status — real trading mode status
- **Dashboard panel**: WalletSettings.tsx collapsible panel in right sidebar
  - Shows connection status, real USDC balance, real trading toggle
  - Form for entering API credentials; "ENV" button to load from env vars

### Bot Iteration History
| Version | Changes | PnL (15min) | WR |
|---------|---------|-------------|-----|
| v1 | Baseline | +$8.02 | 67.9% |
| v2 | Momentum filter | +$5.24 | 68.4% |
| v3 | Fixed threshold (0.04%/tick) | +$6.39 | 77.8% |
| v4 | Liquidity spread, 90s lifetime, stale cancel | N/A (sim bug) | — |
| v5 | P&L model fixed, near-resolution filter | +$28.48 | 75.5% |

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Structure

```text
artifacts-monorepo/
├── artifacts/              # Deployable applications
│   └── api-server/         # Express API server
├── lib/                    # Shared libraries
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   └── db/                 # Drizzle ORM schema + DB connection
├── scripts/                # Utility scripts (single workspace package)
│   └── src/                # Individual .ts scripts, run via `pnpm --filter @workspace/scripts run <script>`
├── pnpm-workspace.yaml     # pnpm workspace (artifacts/*, lib/*, lib/integrations/*, scripts)
├── tsconfig.base.json      # Shared TS options (composite, bundler resolution, es2022)
├── tsconfig.json           # Root TS project references
└── package.json            # Root package with hoisted devDeps
```

## TypeScript & Composite Projects

Every package extends `tsconfig.base.json` which sets `composite: true`. The root `tsconfig.json` lists all packages as project references. This means:

- **Always typecheck from the root** — run `pnpm run typecheck` (which runs `tsc --build --emitDeclarationOnly`). This builds the full dependency graph so that cross-package imports resolve correctly. Running `tsc` inside a single package will fail if its dependencies haven't been built yet.
- **`emitDeclarationOnly`** — we only emit `.d.ts` files during typecheck; actual JS bundling is handled by esbuild/tsx/vite...etc, not `tsc`.
- **Project references** — when package A depends on package B, A's `tsconfig.json` must list B in its `references` array. `tsc --build` uses this to determine build order and skip up-to-date packages.

## Root Scripts

- `pnpm run build` — runs `typecheck` first, then recursively runs `build` in all packages that define it
- `pnpm run typecheck` — runs `tsc --build --emitDeclarationOnly` using project references

## Packages

### `artifacts/api-server` (`@workspace/api-server`)

Express 5 API server. Routes live in `src/routes/` and use `@workspace/api-zod` for request and response validation and `@workspace/db` for persistence.

- Entry: `src/index.ts` — reads `PORT`, starts Express
- App setup: `src/app.ts` — mounts CORS, JSON/urlencoded parsing, routes at `/api`
- Routes: `src/routes/index.ts` mounts sub-routers; `src/routes/health.ts` exposes `GET /health` (full path: `/api/health`)
- Depends on: `@workspace/db`, `@workspace/api-zod`
- `pnpm --filter @workspace/api-server run dev` — run the dev server
- `pnpm --filter @workspace/api-server run build` — production esbuild bundle (`dist/index.cjs`)
- Build bundles an allowlist of deps (express, cors, pg, drizzle-orm, zod, etc.) and externalizes the rest

### `lib/db` (`@workspace/db`)

Database layer using Drizzle ORM with PostgreSQL. Exports a Drizzle client instance and schema models.

- `src/index.ts` — creates a `Pool` + Drizzle instance, exports schema
- `src/schema/index.ts` — barrel re-export of all models
- `src/schema/<modelname>.ts` — table definitions with `drizzle-zod` insert schemas (no models definitions exist right now)
- `drizzle.config.ts` — Drizzle Kit config (requires `DATABASE_URL`, automatically provided by Replit)
- Exports: `.` (pool, db, schema), `./schema` (schema only)

Production migrations are handled by Replit when publishing. In development, we just use `pnpm --filter @workspace/db run push`, and we fallback to `pnpm --filter @workspace/db run push-force`.

### `lib/api-spec` (`@workspace/api-spec`)

Owns the OpenAPI 3.1 spec (`openapi.yaml`) and the Orval config (`orval.config.ts`). Running codegen produces output into two sibling packages:

1. `lib/api-client-react/src/generated/` — React Query hooks + fetch client
2. `lib/api-zod/src/generated/` — Zod schemas

Run codegen: `pnpm --filter @workspace/api-spec run codegen`

### `lib/api-zod` (`@workspace/api-zod`)

Generated Zod schemas from the OpenAPI spec (e.g. `HealthCheckResponse`). Used by `api-server` for response validation.

### `lib/api-client-react` (`@workspace/api-client-react`)

Generated React Query hooks and fetch client from the OpenAPI spec (e.g. `useHealthCheck`, `healthCheck`).

### `scripts` (`@workspace/scripts`)

Utility scripts package. Each script is a `.ts` file in `src/` with a corresponding npm script in `package.json`. Run scripts via `pnpm --filter @workspace/scripts run <script>`. Scripts can import any workspace package (e.g., `@workspace/db`) by adding it as a dependency in `scripts/package.json`.
