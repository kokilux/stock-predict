// Client-side technical indicators, ported 1:1 from backend/app/indicators.py
// (same formulas/parameters: Wilder-style RSI with the flat-series epsilon
// guard, EMA-based MACD, population-stddev Bollinger Bands).
//
// Why this exists: the live-data path (see fetchLiveDailyCandles in api.js)
// fetches raw OHLCV candles from the Vercel endpoint, which intentionally
// does NOT compute indicators server-side (see vercel-api/README.md) to
// avoid maintaining a second, possibly-drifting copy of the indicator math.
// So whenever live candles are used, this module recomputes RSI/MACD/SMA/
// Bollinger from those candles' closes, client-side, matching the Python
// implementation closely enough for display purposes.
//
// All functions take/return plain arrays aligned 1:1 with the input closes
// array (same length), using `null` wherever the Python/pandas original
// would have produced NaN (e.g. the first `window-1` points of an SMA).

const Indicators = {
  sma(closes, window) {
    const n = closes.length;
    const out = new Array(n).fill(null);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += closes[i];
      if (i >= window) sum -= closes[i - window];
      if (i >= window - 1) out[i] = sum / window;
    }
    return out;
  },

  // Rolling population standard deviation (ddof=0), matching
  // pandas .rolling(window).std(ddof=0).
  rollingStd(closes, window) {
    const n = closes.length;
    const out = new Array(n).fill(null);
    for (let i = window - 1; i < n; i++) {
      let sum = 0;
      for (let k = i - window + 1; k <= i; k++) sum += closes[k];
      const mean = sum / window;
      let sq = 0;
      for (let k = i - window + 1; k <= i; k++) sq += (closes[k] - mean) ** 2;
      out[i] = Math.sqrt(sq / window);
    }
    return out;
  },

  // EMA with adjust=False semantics: y[0] = x[0], y[i] = alpha*x[i] + (1-alpha)*y[i-1].
  ema(closes, span) {
    const n = closes.length;
    const out = new Array(n).fill(null);
    if (n === 0) return out;
    const alpha = 2 / (span + 1);
    out[0] = closes[0];
    for (let i = 1; i < n; i++) out[i] = alpha * closes[i] + (1 - alpha) * out[i - 1];
    return out;
  },

  // Wilder-style RSI (0-100), window=14 by default. Mirrors
  // backend/app/indicators.py::rsi, including the epsilon guard that maps a
  // perfectly flat run to 50 (neutral) instead of 0/NaN, and the fillna(50)
  // applied to the (undefined) very first point.
  rsi(closes, window = 14) {
    const n = closes.length;
    const out = new Array(n).fill(50);
    const alpha = 1 / window; // pandas ewm(com=window-1) -> alpha = 1/(com+1) = 1/window
    const EPS = 1e-10;
    let maUp = null, maDown = null;
    for (let i = 1; i < n; i++) {
      const delta = closes[i] - closes[i - 1];
      const up = Math.max(delta, 0);
      const down = Math.max(-delta, 0);
      if (maUp === null) {
        maUp = up;
        maDown = down;
      } else {
        maUp = alpha * up + (1 - alpha) * maUp;
        maDown = alpha * down + (1 - alpha) * maDown;
      }
      const flat = Math.abs(maUp) < EPS && Math.abs(maDown) < EPS;
      if (flat) {
        out[i] = 50;
      } else {
        const rs = maUp / (maDown + EPS);
        out[i] = 100 - 100 / (1 + rs);
      }
    }
    return out;
  },

  // Returns { macd, signal, hist } arrays, fast=12/slow=26/signal=9 by default.
  macd(closes, fast = 12, slow = 26, signal = 9) {
    const emaFast = Indicators.ema(closes, fast);
    const emaSlow = Indicators.ema(closes, slow);
    const macdLine = closes.map((_, i) => emaFast[i] - emaSlow[i]);
    const signalLine = Indicators.ema(macdLine, signal);
    const hist = macdLine.map((v, i) => v - signalLine[i]);
    return { macd: macdLine, signal: signalLine, hist };
  },

  // Returns { mid, upper, lower } arrays, window=20 / n_std=2 by default.
  bollingerBands(closes, window = 20, nStd = 2) {
    const mid = Indicators.sma(closes, window);
    const std = Indicators.rollingStd(closes, window);
    const upper = mid.map((m, i) => (m === null ? null : m + nStd * std[i]));
    const lower = mid.map((m, i) => (m === null ? null : m - nStd * std[i]));
    return { mid, upper, lower };
  },

  // Convenience: computes the full indicator bundle used throughout the
  // dashboard (same shape as the backend/static JSON `indicators` object),
  // rounded to 2dp to match _series()'s rounding in scripts/build_static_site.py.
  computeAll(closes) {
    const round2 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 100) / 100);
    const rsi = Indicators.rsi(closes).map(round2);
    const { macd, signal, hist } = Indicators.macd(closes);
    const { upper, lower } = Indicators.bollingerBands(closes);
    const sma20 = Indicators.sma(closes, 20).map(round2);
    const sma50 = Indicators.sma(closes, 50).map(round2);
    return {
      rsi,
      macd: macd.map(round2),
      macd_signal: signal.map(round2),
      macd_hist: hist.map(round2),
      sma20,
      sma50,
      bb_upper: upper.map(round2),
      bb_lower: lower.map(round2),
    };
  },
};
