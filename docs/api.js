// Data-access adapter. The dashboard UI (app.js) calls only the functions
// below, never fetch() directly, so the same frontend code works whether
// served from GitHub Pages (docs/) or the unified Vercel deployment
// (web/) — both now read the exact same real data.
//
// All of the "AI screener" data (market pulse, strategy verdicts, screener
// rows, per-ticker candles/indicators/backtests, the ticker universe) comes
// from a Supabase cache that a daily scheduled job
// (vercel-api/api/cron-refresh.js) fills with REAL Yahoo Finance daily
// OHLCV for a ~220-ticker sample of the Tokyo Stock Exchange Prime market —
// see vercel-api/README.md. There is no more synthetic/simulated data
// anywhere in this path. The cache refreshes once a day (after market
// close), so numbers here are "as of this morning", not real-time.
//
// On top of that once-daily base, `withLiveDailyOverlay` below does one
// extra best-effort fetch per selected ticker (via vercel-api's
// /api/history, a thin Yahoo Finance proxy) to pick up a same-day close the
// instant Yahoo has it, without waiting for the next scheduled refresh —
// this only ever refines data that was already real.
const API_CONFIG = window.API_CONFIG || {};

// Public (RLS read-only) Supabase REST endpoint for the cache tables. Safe
// to ship in client-side code: the anon key only grants the `select`
// policies declared on the `stock_predict_*_cache` tables (see the
// `stock_predict_real_data_cache` migration), nothing else.
const SUPABASE_URL = "https://osmmxfmzufaibuzlxhcq.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9zbW14Zm16dWZhaWJ1emx4aGNxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NjI0NDUsImV4cCI6MjExMTUzODQ0NX0.tr1dKBWcI7HVV7XKqoLAHeBkNBGKu421NwsqP1fdYdA";

// Base URL of the serverless function that fetches REAL daily OHLCV
// history from Yahoo Finance on demand (see /vercel-api, deployed at
// /api/history). Defaults to "" (same-origin) — correct when served from
// the unified Vercel deployment. GitHub Pages is a different origin with
// no API of its own, so its build sets window.API_CONFIG.liveApiBase to
// the Vercel project's absolute URL (see scripts/build_static_site.py).
const LIVE_API_BASE = API_CONFIG.liveApiBase || "";
const LIVE_FETCH_TIMEOUT_MS = 6000;

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch failed: ${url} (${res.status})`);
  return res.json();
}

async function supabaseSelect(table, query) {
  const url = `${SUPABASE_URL}/rest/v1/${table}?${query}`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
  });
  if (!res.ok) throw new Error(`supabase fetch failed: ${table} (${res.status})`);
  return res.json();
}

async function supabaseSelectOne(table, query) {
  const rows = await supabaseSelect(table, query);
  return rows && rows.length ? rows[0] : null;
}

// Best-effort fetch of real daily candles for one ticker. Returns null (never
// throws) on any failure — network error, timeout, HTTP error, or an empty/
// malformed response — so callers can transparently fall back to whatever
// cached data they already have.
async function fetchLiveDailyCandles(ticker) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIVE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${LIVE_API_BASE}/api/history?ticker=${encodeURIComponent(ticker)}`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.candles) || !data.candles.length) return null;
    return data.candles;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Overlays live daily candles (+ recomputed indicators AND the strategy's
// signal/backtest — see Strategies in strategies.js) onto the cached
// ticker-detail payload, in case Yahoo already has a newer close than the
// last scheduled cache refresh. Mutates nothing on `data` unless the live
// fetch actually succeeds; always returns a usable object either way.
async function withLiveDailyOverlay(ticker, data) {
  const liveCandles = await fetchLiveDailyCandles(ticker);
  if (!liveCandles) return data;
  const closes = liveCandles.map((c) => c.c);
  data.candles = liveCandles;
  data.indicators = Indicators.computeAll(closes);
  data.score = {
    ...data.score,
    rsi_value: data.indicators.rsi[data.indicators.rsi.length - 1],
    trend_up:
      data.indicators.sma50[data.indicators.sma50.length - 1] !== null
        ? closes[closes.length - 1] > data.indicators.sma50[data.indicators.sma50.length - 1]
        : data.score.trend_up,
  };

  const strategyId = data.strategy && data.strategy.id;
  const signalFn = strategyId && Strategies.SIGNAL_FNS[strategyId];
  if (signalFn) {
    const frame = Strategies.buildFrame(liveCandles);
    const signal = signalFn(frame);
    const cfg = {
      stopLossPct: data.strategy.stop_loss_pct,
      takeProfitPct: data.strategy.take_profit_pct,
      horizonDays: data.strategy.horizon_days,
      costBps: 10,
    };
    const { metrics, trades } = Strategies.runSignalBacktest(liveCandles, signal, cfg);
    data.strategy.active_signal = signal.length ? signal[signal.length - 1] : false;
    data.strategy.signals = {
      entries: trades.map((t) => liveCandles[t.entryIdx].t),
      exits: trades.map((t) => ({ t: liveCandles[t.exitIdx].t, win: t.win })),
    };
    data.strategy.backtest = {
      sharpe: metrics.sharpe === null ? null : Math.round(metrics.sharpe * 1000) / 1000,
      cagr: metrics.cagr === null ? null : Math.round(metrics.cagr * 100 * 100) / 100,
      win_rate: metrics.win_rate === null ? null : Math.round(metrics.win_rate * 100 * 10) / 10,
      max_drawdown: metrics.max_drawdown === null ? null : Math.round(metrics.max_drawdown * 100 * 10) / 10,
      n_trades: metrics.n_trades,
    };
    const bh = Strategies.buyAndHoldReturn(liveCandles);
    if (bh !== null) data.buy_and_hold_return_pct = Math.round(bh * 100 * 10) / 10;
  }

  data.data_mode = "live";
  return data;
}

let _universeCache = null;

const API = {
  // Both deployment targets (GitHub Pages and the unified Vercel site) are
  // scoped to the same ~220-ticker real-data sample (see
  // vercel-api/universe.json) — kept as `isStatic` for the one place
  // (app.js's "this ticker isn't in the demo" message) that still branches
  // on it, even though it's no longer about static-vs-dynamic hosting.
  isStatic: true,

  async getMarketPulse() {
    const row = await supabaseSelectOne("stock_predict_market_pulse_cache", "id=eq.1&select=payload");
    if (!row) throw new Error("market pulse cache is empty");
    return row.payload;
  },

  async getStrategies() {
    const row = await supabaseSelectOne("stock_predict_strategies_cache", "id=eq.1&select=payload");
    if (!row) throw new Error("strategies cache is empty");
    return row.payload;
  },

  async getScreener(strategyId, limit = 25) {
    const row = await supabaseSelectOne(
      "stock_predict_screener_cache",
      `strategy_id=eq.${encodeURIComponent(strategyId)}&select=payload`
    );
    if (!row) throw new Error(`no screener cache for strategy '${strategyId}'`);
    const data = row.payload;
    return { updated_at: data.updated_at, strategy: strategyId, rows: data.rows.slice(0, limit) };
  },

  async getTickerDetail(ticker, strategyId) {
    const row = await supabaseSelectOne(
      "stock_predict_ticker_cache",
      `ticker=eq.${encodeURIComponent(ticker)}&select=payload`
    );
    if (!row) throw new Error(`no cached data for ticker '${ticker}'`);
    const data = row.payload;
    const strat = data.strategies[strategyId] || data.strategies[data.default_strategy];
    const detail = {
      ticker: data.ticker,
      name: data.name,
      sector: data.sector,
      candles: data.candles,
      indicators: data.indicators,
      score: data.score,
      buy_and_hold_return_pct: data.buy_and_hold_return_pct,
      data_mode: "cached-real",
      strategy: {
        id: strategyId,
        name_ja: strat.name_ja,
        backtest: strat.backtest,
        signals: strat.signals,
        active_signal: strat.active_signal,
        stop_loss_pct: strat.stop_loss_pct,
        take_profit_pct: strat.take_profit_pct,
        horizon_days: strat.horizon_days,
      },
    };
    return withLiveDailyOverlay(ticker, detail);
  },

  async searchUniverse(q, limit = 15) {
    if (!_universeCache) {
      const row = await supabaseSelectOne("stock_predict_universe_cache", "id=eq.1&select=payload");
      _universeCache = (row && row.payload && row.payload.results) || [];
    }
    const qq = q.trim().toLowerCase();
    const results = !qq
      ? _universeCache.slice(0, limit)
      : _universeCache
          .filter((t) => t.ticker.toLowerCase().includes(qq) || t.name.toLowerCase().includes(qq) || t.code.includes(qq))
          .slice(0, limit);
    return { results };
  },
};

// Note: this used to also expose connectLiveFeed() and getTickerIntraday().
// connectLiveFeed() animated the watchlist/marquee every second via a
// client-side random-walk ("tick") regardless of whether the real market
// was even open; it was replaced with the latest *actually fetched* daily
// close (see app.js's refreshWatchlistQuotes). getTickerIntraday() served
// simulated 5-minute/1-hour day-trading bars (backend/app/market_sim.py's
// synthetic_intraday_ohlcv) — removed along with the day-trading period
// buttons since there is no real intraday data source in this app; only
// real daily bars are shown now.
