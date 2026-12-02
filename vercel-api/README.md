# stock-predict live API (Vercel)

Node serverless functions that fetch **real** daily OHLCV data for Tokyo
Stock Exchange tickers from Yahoo Finance's public (unofficial, no API key)
chart endpoint, and cache it in Supabase for the dashboard to read.

This exists because the rest of this repo's backend (`backend/app/`) and
this sandbox's Python tooling run inside an environment whose outbound
network access is restricted to a small host allow-list (github/npm/pypi)
and cannot reach Yahoo Finance. Vercel has no such restriction, so this is
where all real-market-data fetching lives — for both the once-daily full
screener refresh and the on-demand single-ticker lookup.

## Two endpoints

### `GET /api/cron-refresh` — the daily bulk refresh

Fetches real daily OHLCV (last ~2 years) for every ticker in
`universe.json` (a ~220-ticker sample of the JPX Prime market), computes
indicators (RSI/MACD/Bollinger/SMA), the AI momentum score
(`lib/scoring.js`), and all 6 strategies' backtests (`lib/strategies.js`) —
1:1 ports of `backend/app/{indicators,scoring,strategies,backtest}.py` — and
writes the results into Supabase:

- `stock_predict_ticker_cache` — one row per ticker: candles, indicators,
  score, all 6 strategies' backtest/signals.
- `stock_predict_screener_cache` — one row per strategy: AI-confidence-
  ranked rows for the screener.
- `stock_predict_strategies_cache` — the 6 strategy cards (aggregate
  Sharpe/CAGR/win-rate, verdict, which one is "recommended").
- `stock_predict_market_pulse_cache` — the aggregate RISK-ON/NEUTRAL/
  RISK-OFF gauge, from each ticker's strategy-agnostic weekly baseline.
- `stock_predict_universe_cache` — the ticker list itself (for search).
- `stock_predict_refresh_log` — start/finish time and success/failure
  counts for each run.

This is the **only** place in the whole app that still does bulk,
scheduled computation — `frontend/api.js` only ever reads these tables
directly from the browser (anon key, RLS-restricted to `select`). There is
no more synthetic/simulated data anywhere in the pipeline.

Triggered automatically once a day on weekdays by Vercel Cron Jobs (see
`vercel.json`: `0 8 * * 1-5`, i.e. 08:00 UTC / 17:00 JST, ~2h after the
Tokyo Stock Exchange closes). Vercel signs that request with
`Authorization: Bearer $CRON_SECRET`. It can also be triggered manually
(e.g. right after a deploy, to seed the cache) via:

```
GET /api/cron-refresh?secret=<CRON_SECRET>
```

Runs up to `CONCURRENCY` (16) Yahoo Finance fetches in parallel. A plain
call like the one above processes the whole universe and rebuilds every
aggregate cache table in one request — this is what Vercel Cron itself
always does, and it fits comfortably inside the function's `maxDuration`
(60s, see `vercel.json`) thanks to a soft internal time budget
(`TIME_BUDGET_MS`) that stops picking up new tickers (without losing
whatever was already written) if a run is ever abnormally slow.

If you're triggering this manually from a client with a short request
timeout (e.g. an automation tool that gives up after ~20s — a full real
network pass over 220 tickers routinely takes longer than that even though
it's well inside the function's own 60s budget), seed the cache in small
batches instead, each a separate fast request:

```
GET /api/cron-refresh?secret=<CRON_SECRET>&offset=0&limit=20
GET /api/cron-refresh?secret=<CRON_SECRET>&offset=20&limit=20
...
GET /api/cron-refresh?secret=<CRON_SECRET>&offset=200&limit=20
GET /api/cron-refresh?secret=<CRON_SECRET>&finalize=1
```

`offset`/`limit` fetch and cache only that slice of `universe.json` into
`stock_predict_ticker_cache` (skipping the aggregate tables, since those
would be wrong built from a partial universe). Once every ticker has been
covered by some batch, `finalize=1` does a separate, Yahoo-free pass that
rebuilds `stock_predict_screener_cache`, `stock_predict_strategies_cache`,
and `stock_predict_market_pulse_cache` purely by reading back what's
already in `stock_predict_ticker_cache` — fast enough for any client.

### `GET /api/history?ticker=2440.T` — on-demand single-ticker lookup

```json
{
  "ticker": "2440.T",
  "candles": [{"t": "2024-11-29", "o": 1680.0, "h": 1695.0, "l": 1675.0, "c": 1691.0, "v": 1234500}, ...],
  "source": "yahoo_finance_live",
  "cached": false
}
```

Used by `frontend/api.js`'s `withLiveDailyOverlay` to refine the currently
selected ticker (and watchlist rows) with a same-day close the moment
Yahoo has it, without waiting for the next scheduled `cron-refresh` run.
Cached in `stock_predict_quote_cache` for 2 minutes to stay polite to the
unofficial endpoint.

Only daily bars are implemented — there is no intraday (5m/1h) data
anywhere in this app; the day-trading period buttons that used to show
simulated minute/hour bars were removed along with `market_sim.py`.

## Caching

Both endpoints talk to Supabase's PostgREST HTTP API directly via the Node
built-in `fetch` (see `lib/supabaseRest.js`) — there is **no
`@supabase/supabase-js` dependency and no `package.json`/`npm install` step
at all**. This is deliberate: Vercel's build container hit a reproducible
npm bug (`npm error Cannot use 'in' operator to search for
'bundleDependencies' in {...}`, `BUILD_UTILS_SPAWN_1`) whenever this
project's build tried to run `npm install` for any `package.json`, even a
trivial one with zero dependencies. Dropping the dependency and the
`package.json` entirely sidesteps the bug.

## Environment variables (set in the Vercel project)

- `SUPABASE_URL` — `https://osmmxfmzufaibuzlxhcq.supabase.co`
- `SUPABASE_SERVICE_ROLE_KEY` — service role key for the same project
  (server-side secret; never sent to the client; bypasses RLS for writes)
- `CRON_SECRET` — random secret Vercel Cron sends as a bearer token; also
  accepted as `?secret=` for manual invocation

## Deployment

Project `stock-predict-live-api` on Vercel (team
`kokiota2000-gmailcoms-projects`), **Git-linked** to this repo
(`rootDirectory: web`) — pushing to `master` auto-deploys. `web/` is
generated by `scripts/build_static_site.py` from `frontend/` + this
directory (`api/`, `lib/`, `universe.json`, `vercel.json`, `package.json`)
and is committed so the Vercel build step (which is a no-op, `"true"`) has
something to serve.

Live at `https://stock-predict-live-api.vercel.app/`.

## Known limitations / caveats

- Yahoo Finance's `query1.finance.yahoo.com/v8/finance/chart/...` endpoint
  is **unofficial and undocumented**. It can change shape or start
  rate-limiting/blocking without notice. There is no SLA. Treat this as a
  demo-quality data source, not a production-grade market data feed.
- Quotes from this endpoint are typically delayed (~15-20 min), not true
  real-time ticks.
- The universe is intentionally capped at ~220 tickers (not the full 1,618
  in `data_j.xls`) to keep the daily cron run fast and polite to the
  unofficial API — see `universe.json`.
