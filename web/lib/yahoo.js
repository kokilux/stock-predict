// Fetches REAL daily OHLCV history for one ticker from Yahoo Finance's
// public (unofficial, no API key required) chart endpoint. Used by both
// api/history.js (manual single-ticker lookup) and api/cron-refresh.js
// (the daily batch refresh that populates the Supabase cache everything
// else reads from).

function round1(x) {
  return Math.round(x * 10) / 10;
}

async function fetchYahooDaily(ticker, { range = "2y" } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?range=${encodeURIComponent(range)}&interval=1d`;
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

module.exports = { fetchYahooDaily };
