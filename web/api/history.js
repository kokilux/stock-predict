// GET /api/history?ticker=2440.T
//
// Fetches REAL daily OHLCV history for one ticker from Yahoo Finance's
// public (unofficial, no API key required) chart endpoint, caches it in
// Supabase for CACHE_TTL_MS, and returns it with permissive CORS so the
// dashboard (GitHub Pages or the dev sandbox) can call this cross-origin.
//
// See ../README.md for scope/rationale/limitations.
// Talks to Supabase directly over its PostgREST HTTP API via the built-in
// `fetch` (no @supabase/supabase-js dependency, no npm install step needed —
// Vercel's build container choked on installing that package, see git history).
const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes — polite to the unofficial API
// but fresh enough to feel "live" for a demo dashboard.
const TABLE = "stock_predict_quote_cache";

function getSupabaseConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null; // cache is optional — fall through to a direct fetch
  return { url: url.replace(/\/+$/, ""), key };
}

async function cacheGet(ticker) {
  const cfg = getSupabaseConfig();
  if (!cfg) return null;
  const resp = await fetch(
    `${cfg.url}/rest/v1/${TABLE}?ticker=eq.${encodeURIComponent(ticker)}&select=payload,fetched_at`,
    {
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        Accept: "application/json",
      },
    }
  );
  if (!resp.ok) return null;
  const rows = await resp.json();
  return (rows && rows[0]) || null;
}

async function cacheSet(ticker, candles) {
  const cfg = getSupabaseConfig();
  if (!cfg) return;
  try {
    await fetch(`${cfg.url}/rest/v1/${TABLE}?on_conflict=ticker`, {
      method: "POST",
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify([
        { ticker, payload: candles, fetched_at: new Date().toISOString() },
      ]),
    });
  } catch (e) {
    console.error("supabase cache upsert failed", e);
  }
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

async function fetchYahooDaily(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?range=2y&interval=1d`;
  const resp = await fetch(url, {
    headers: {
      // Yahoo's unofficial endpoint is more likely to reject requests with
      // no User-Agent at all; this is a generic browser UA, nothing fancy.
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
      Accept: "application/json",
    },
  });
  if (!resp.ok) {
    throw new Error(`yahoo finance request failed: HTTP ${resp.status}`);
  }
  const json = await resp.json();
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  const err = json && json.chart && json.chart.error;
  if (err) throw new Error(`yahoo finance error: ${err.description || err.code}`);
  if (!result) throw new Error("no data returned (unknown/invalid ticker?)");

  const ts = result.timestamp || [];
  const quote = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
  const { open = [], high = [], low = [], close = [], volume = [] } = quote;

  const candles = [];
  for (let i = 0; i < ts.length; i++) {
    if (open[i] == null || high[i] == null || low[i] == null || close[i] == null) continue;
    const d = new Date(ts[i] * 1000);
    candles.push({
      t: d.toISOString().slice(0, 10),
      o: round1(open[i]),
      h: round1(high[i]),
      l: round1(low[i]),
      c: round1(close[i]),
      v: volume[i] || 0,
    });
  }
  if (!candles.length) throw new Error("ticker returned no usable candles");
  return candles;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  const ticker = String((req.query && req.query.ticker) || "").trim();
  if (!ticker) {
    res.status(400).json({ error: "query param 'ticker' is required, e.g. ?ticker=2440.T" });
    return;
  }

  try {
    const cached = await cacheGet(ticker);
    const isFresh =
      cached && Date.now() - new Date(cached.fetched_at).getTime() < CACHE_TTL_MS;
    if (isFresh) {
      res.status(200).json({ ticker, candles: cached.payload, source: "yahoo_finance_live", cached: true });
      return;
    }

    const candles = await fetchYahooDaily(ticker);

    // Best-effort cache write — a failure here shouldn't fail the request,
    // the user still gets fresh data this time.
    await cacheSet(ticker, candles);

    res.status(200).json({ ticker, candles, source: "yahoo_finance_live", cached: false });
  } catch (e) {
    res.status(502).json({ error: String((e && e.message) || e) });
  }
};
