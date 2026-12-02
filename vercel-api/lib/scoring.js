// Momentum / trend scoring, ported 1:1 from backend/app/scoring.py's
// score_stock(). Runs against real daily candles in the cron refresh job
// (see api/cron-refresh.js) — same formula, just a JS port so it can run in
// the Vercel Node function instead of the sandboxed Python backend (which
// cannot reach Yahoo Finance).

const Indicators = require("./indicators");

const MIN_BARS = 60;

function pctChange(arr, periods) {
  return arr.map((v, i) => (i < periods || arr[i - periods] === 0 || arr[i - periods] == null ? null : v / arr[i - periods] - 1));
}

function rollingStdOfReturns(closes, window) {
  // close.pct_change().rolling(window).std() — sample stddev (ddof=1), as
  // pandas' default .std() uses, unlike Indicators.rollingStd (ddof=0) used
  // for Bollinger Bands.
  const n = closes.length;
  const rets = closes.map((v, i) => (i === 0 ? null : v / closes[i - 1] - 1));
  const out = new Array(n).fill(null);
  for (let i = window; i < n; i++) {
    const windowVals = rets.slice(i - window + 1, i + 1);
    if (windowVals.some((v) => v === null)) continue;
    const mean = windowVals.reduce((a, b) => a + b, 0) / window;
    const variance = windowVals.reduce((a, v) => a + (v - mean) ** 2, 0) / (window - 1);
    out[i] = Math.sqrt(variance);
  }
  return out;
}

function lastOr(arr, fallback) {
  if (!arr.length) return fallback;
  const v = arr[arr.length - 1];
  return v === null || v === undefined || Number.isNaN(v) ? fallback : v;
}

// candles: [{t,o,h,l,c,v}, ...] oldest-first, same shape used everywhere
// else in this codebase.
function scoreStock(candles) {
  if (candles.length < MIN_BARS) {
    return {
      total: -999,
      momentum_5d: 0,
      momentum_20d: 0,
      trend: 0,
      volatility_penalty: 0,
      rsi_score: 0,
      volume_spike_score: 0,
      rsi_value: null,
      trend_up: false,
    };
  }

  const close = candles.map((c) => c.c);
  const volume = candles.map((c) => c.v);

  const mom5Arr = pctChange(close, 5);
  const mom20Arr = pctChange(close, 20);
  const mom5 = lastOr(mom5Arr, 0);
  const mom20 = lastOr(mom20Arr, 0);

  const sma50 = Indicators.sma(close, Math.min(50, close.length - 1));
  const sma200 = Indicators.sma(close, Math.min(200, close.length - 1));
  const trendUp = lastOr(sma50, 0) > lastOr(sma200, 0);

  const vol20Arr = rollingStdOfReturns(close, 20);
  const vol20 = lastOr(vol20Arr, 0);

  const rsiArr = Indicators.rsi(close, 14);
  const r = lastOr(rsiArr, 50);
  const rsiScore = r > 30 && r < 70 ? 1.0 : r <= 30 ? 0.5 : 0.0;

  const volMa20 = Indicators.sma(volume, 20);
  const vol20Mean = lastOr(volMa20, 0);
  const volSpike = vol20Mean <= 0 ? 1.0 : volume[volume.length - 1] / vol20Mean;

  const momentum5d = 3.0 * (mom5 > 0 ? 1 : 0);
  const momentum20d = 2.0 * (mom20 > 0 ? 1 : 0);
  const trend = 2.0 * (trendUp ? 1 : 0);
  const volatilityPenalty = Math.max(0.0, (1 - vol20) * 2);
  const volumeSpikeScore = Math.min(2.0, Math.max(0.0, volSpike - 1));

  const total = momentum5d + momentum20d + trend + volatilityPenalty + rsiScore + volumeSpikeScore;

  return {
    total,
    momentum_5d: momentum5d,
    momentum_20d: momentum20d,
    trend,
    volatility_penalty: volatilityPenalty,
    rsi_score: rsiScore,
    volume_spike_score: volumeSpikeScore,
    rsi_value: r,
    trend_up: trendUp,
  };
}

module.exports = { scoreStock, MIN_BARS };
