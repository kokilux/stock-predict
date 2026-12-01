# stock-predict live API (Vercel)

A tiny, single-endpoint serverless function that fetches **real** daily
OHLCV history for a stock ticker from Yahoo Finance's public (unofficial,
no API key) chart endpoint, caches it briefly in Supabase, and serves it
with permissive CORS.

This exists because the rest of this repo's backend (`backend/app/`) runs
inside a sandboxed environment whose outbound network access is restricted
to a small host allow-list (github/npm/pypi) and cannot reach Yahoo Finance
— so the FastAPI backend and the GitHub Pages static build both use
synthetic/simulated price data (see `backend/app/market_sim.py`). Vercel
has no such restriction, so this is where real-market-data fetching lives.

## Scope (intentionally small)

By design this only serves **on-demand daily history for a single ticker
per request** — meant to back a "live mode" toggle for the dashboard's
watchlist and currently-selected ticker, *not* the 220-ticker AI screener
or the per-strategy backtests, which remain synthetic. Fetching real data
for the whole screener universe through an unofficial, unauthenticated API
would be both slow and likely to get rate-limited/blocked.

## Endpoint

`GET /api/history?ticker=2440.T`

```json
{
  "ticker": "2440.T",
  "candles": [{"t": "2024-11-29", "o": 1680.0, "h": 1695.0, "l": 1675.0, "c": 1691.0, "v": 1234500}, ...],
  "source": "yahoo_finance_live",
  "cached": false
}
```

- `candles` covers roughly the last 2 years of daily bars (whatever Yahoo's
  `range=2y&interval=1d` returns for that ticker).
- Technical indicators (RSI/MACD/SMA/Bollinger) are **not** computed here —
  the frontend computes them client-side from `candles` using
  `frontend/indicators.js`, so this function stays a thin, cacheable data
  fetch with no duplicated indicator-math to keep in sync with the Python
  version in `backend/app/indicators.py`.

## Caching

Responses are cached in the Supabase table `public.stock_predict_quote_cache`
(`ticker text primary key, payload jsonb, fetched_at timestamptz`) for
`CACHE_TTL_MS` (2 minutes) to avoid hammering Yahoo's unofficial endpoint on
every dashboard poll/reload. The service-role key is used server-side only
(never exposed to the browser) so it bypasses RLS to upsert the cache.

Caching talks to Supabase's PostgREST HTTP API directly via the Node
built-in `fetch` — there is **no `@supabase/supabase-js` dependency and no
`package.json`/`npm install` step at all**. This is deliberate: Vercel's
build container hit a reproducible npm bug
(`npm error Cannot use 'in' operator to search for 'bundleDependencies' in {...}`,
`BUILD_UTILS_SPAWN_1`) whenever this project's build tried to run
`npm install` for any `package.json`, even a trivial one with zero
dependencies. Dropping the dependency and the `package.json` entirely sidesteps
the bug and also means the deployed function has a zero-length cold start
install step.

## Environment variables (set in the Vercel project)

- `SUPABASE_URL` — e.g. `https://osmmxfmzufaibuzlxhcq.supabase.co`
- `SUPABASE_SERVICE_ROLE_KEY` — service role key for the same project
  (server-side secret; never sent to the client)

## Deployment status (as of this writing)

- Project: `stock-predict-live-api` on Vercel (team
  `kokiota2000-gmailcoms-projects`), **not** git-linked (the Vercel GitHub
  App isn't installed/authorized for this account/repo yet), deployed via
  direct file upload instead.
- The function itself deploys and builds successfully
  (`https://stock-predict-live-api.vercel.app/api/history?ticker=...`).
- **Blocked on "Vercel Authentication" (Deployment Protection):** this
  project has `ssoProtection: all_except_custom_domains`, which puts a
  Vercel-login wall in front of *every* `*.vercel.app` URL for this
  project — including the production one — so the public dashboard
  frontend cannot call it yet. This setting isn't exposed through the
  Vercel API/MCP connector used to build this, so it needs a one-time
  manual fix in the Vercel dashboard:
  Project → **Settings → Deployment Protection → Vercel Authentication**
  → set to **Disabled** (or add a custom domain to the project, which is
  exempt from this protection by design).

## Known limitations / caveats

- Yahoo Finance's `query1.finance.yahoo.com/v8/finance/chart/...` endpoint
  is **unofficial and undocumented**. It can change shape or start
  rate-limiting/blocking without notice. There is no SLA. Treat this as a
  demo-quality data source, not a production-grade market data feed.
- Quotes from this endpoint are typically delayed (~15-20 min), not true
  real-time ticks.
- Only daily bars are implemented in this first pass (see the dashboard's
  existing synthetic intraday 5m/1h periods, which remain simulated for
  now — real intraday is a possible future extension since Yahoo's chart
  endpoint also supports `interval=5m`/`1h` with shorter `range`).
