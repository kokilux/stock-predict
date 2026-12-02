// Strategy signal + backtest engine, ported 1:1 from backend/app/strategies.py
// and backend/app/backtest.py.
//
// Runs once a day in vercel-api/api/cron-refresh.js, against real daily
// candles fetched from Yahoo Finance (see lib/yahoo.js) — not simulated
// data. The result (active_signal / entries / exits / backtest metrics) is
// cached in Supabase and read as-is by the frontend.

const Indicators = require("./indicators");

// --- extra indicator series the strategies' conditions need, beyond what
// Indicators.computeAll() already provides (rsi/macd/sma20/sma50/bb) ------
function rollingMax(arr, window) {
  const n = arr.length;
  const out = new Array(n).fill(null);
  for (let i = window - 1; i < n; i++) {
    let max = -Infinity;
    for (let k = i - window + 1; k <= i; k++) max = Math.max(max, arr[k]);
    out[i] = max;
  }
  return out;
}

// shift(1): out[i] = arr[i-1], out[0] = fillValue.
function shift1(arr, fillValue = null) {
  return arr.map((_, i) => (i === 0 ? fillValue : arr[i - 1]));
}

// Builds every indicator series backend/app/strategies.py's
// build_indicator_frame() computes, from raw OHLCV candles
// ({t,o,h,l,c,v} objects, oldest first).
function buildFrame(candles) {
  const close = candles.map((c) => c.c);
  const volume = candles.map((c) => c.v);
  const sma5 = Indicators.sma(close, 5);
  const sma20 = Indicators.sma(close, 20);
  const sma25 = Indicators.sma(close, 25);
  const sma50 = Indicators.sma(close, 50);
  const sma75 = Indicators.sma(close, 75);
  const sma200 = Indicators.sma(close, 200);
  const sma5Slope5 = sma5.map((v, i) => (i < 5 || v === null || sma5[i - 5] === null ? null : (v - sma5[i - 5]) / 5));
  const rsi14 = Indicators.rsi(close, 14);
  const { macd, signal: macdSignal } = Indicators.macd(close);
  const { upper: bbUpper, lower: bbLower } = Indicators.bollingerBands(close, 20, 2);
  const rollMax20 = rollingMax(close, 20);
  const volMa20 = Indicators.sma(volume, 20);
  return { close, volume, sma5, sma20, sma25, sma50, sma75, sma200, sma5Slope5, rsi14, macd, macdSignal, bbUpper, bbLower, rollMax20, volMa20 };
}

// Each fn: (frame) -> bool[] aligned 1:1 with candles, false wherever any
// input is null/undefined (mirrors pandas' .fillna(False) in the backend).
const SIGNAL_FNS = {
  trend_following(f) {
    return f.close.map((_, i) => {
      if (f.sma5[i] === null || f.sma25[i] === null || f.sma75[i] === null || f.sma5Slope5[i] === null || f.rsi14[i] === null) return false;
      const aligned = f.sma5[i] > f.sma25[i] && f.sma25[i] > f.sma75[i];
      const rising = f.sma5Slope5[i] > 0;
      const healthyRsi = f.rsi14[i] > 45 && f.rsi14[i] < 70;
      return aligned && rising && healthyRsi;
    });
  },
  rsi_dip_buy(f) {
    return f.close.map((_, i) => {
      if (f.rsi14[i] === null) return false;
      const longTermUp = f.sma200[i] !== null ? f.close[i] > f.sma200[i] : f.sma50[i] !== null ? f.close[i] > f.sma50[i] : false;
      const oversold = f.rsi14[i] < 30;
      return longTermUp && oversold;
    });
  },
  golden_cross(f) {
    return f.close.map((_, i) => {
      if (i === 0 || f.sma20[i] === null || f.sma50[i] === null || f.sma20[i - 1] === null || f.sma50[i - 1] === null) return false;
      return f.sma20[i] > f.sma50[i] && f.sma20[i - 1] <= f.sma50[i - 1];
    });
  },
  bollinger_reversion(f) {
    const touch = f.close.map((_, i) => (f.bbLower[i] === null ? false : f.close[i] < f.bbLower[i]));
    const touchPrev = shift1(touch, false);
    return touch.map((v, i) => v && !touchPrev[i]);
  },
  volume_breakout(f) {
    const rollMaxPrev = shift1(f.rollMax20, null);
    return f.close.map((_, i) => {
      if (rollMaxPrev[i] === null || f.volMa20[i] === null) return false;
      const newHigh = f.close[i] >= rollMaxPrev[i];
      const volSpike = f.volume[i] > 1.5 * f.volMa20[i];
      return newHigh && volSpike;
    });
  },
  macd_bullish_cross(f) {
    return f.close.map((_, i) => {
      if (i === 0 || f.macd[i] === null || f.macdSignal[i] === null || f.macd[i - 1] === null || f.macdSignal[i - 1] === null) return false;
      const crossUp = f.macd[i] > f.macdSignal[i] && f.macd[i - 1] <= f.macdSignal[i - 1];
      const early = f.macd[i] < 0;
      return crossUp && early;
    });
  },
};

// Metadata mirrored from backend/app/strategies.py::STRATEGIES (id ->
// name_ja/description_ja/stop_loss_pct/take_profit_pct/horizon_days).
const STRATEGY_META = {
  trend_following: {
    name_ja: "順張りトレンドフォロー",
    description_ja: "SMA5>SMA25>SMA75の並びで上昇トレンド継続中、RSIが45〜70の健全な押し目で追随買い。",
    stop_loss_pct: 0.05,
    take_profit_pct: 0.10,
    horizon_days: 5,
  },
  rsi_dip_buy: {
    name_ja: "押し目買い(RSI逆張り)",
    description_ja: "200日線(データ不足時は50日線)より上の長期上昇トレンドで、RSI<30の売られ過ぎから反発を狙う。",
    stop_loss_pct: 0.04,
    take_profit_pct: 0.08,
    horizon_days: 5,
  },
  golden_cross: {
    name_ja: "ゴールデンクロス",
    description_ja: "20日移動平均線が50日移動平均線を上抜けた日にエントリーする王道の順張り手法。",
    stop_loss_pct: 0.06,
    take_profit_pct: 0.12,
    horizon_days: 10,
  },
  bollinger_reversion: {
    name_ja: "ボリンジャーバンド逆張り",
    description_ja: "終値が-2σ(下限バンド)を初めて割り込んだ翌日の反発を狙う短期リバーサル手法。",
    stop_loss_pct: 0.04,
    take_profit_pct: 0.06,
    horizon_days: 4,
  },
  volume_breakout: {
    name_ja: "出来高ブレイクアウト",
    description_ja: "20日高値を出来高1.5倍以上で更新した初動を追いかけるモメンタム手法。",
    stop_loss_pct: 0.05,
    take_profit_pct: 0.10,
    horizon_days: 5,
  },
  macd_bullish_cross: {
    name_ja: "MACD早期反転",
    description_ja: "MACDがゼロライン未満でシグナル線を上抜けた、下落トレンド転換の初動を狙う逆張り手法。",
    stop_loss_pct: 0.05,
    take_profit_pct: 0.09,
    horizon_days: 6,
  },
};

// --- backtest engine, ported from backend/app/backtest.py -----------------
const TRADING_DAYS_PER_YEAR = 252;
const MIN_RELIABLE_ANN_VOL = 0.02;

function simulateTrade(candles, entryIndex, cfg) {
  if (entryIndex >= candles.length - 1) return { ret: 0, win: false, exitIndex: entryIndex };
  const entryPrice = candles[entryIndex + 1].o;
  const exitIndex = Math.min(candles.length - 1, entryIndex + 1 + cfg.horizonDays);
  const window = candles.slice(entryIndex + 1, exitIndex + 1);
  const cost = cfg.costBps / 10000;
  const hitTake = window.some((c) => c.h >= entryPrice * (1 + cfg.takeProfitPct));
  const hitStop = window.some((c) => c.l <= entryPrice * (1 - cfg.stopLossPct));
  if (hitTake && !hitStop) {
    const ret = cfg.takeProfitPct - cost;
    return { ret, win: ret > 0, exitIndex };
  }
  if (hitStop && !hitTake) return { ret: -cfg.stopLossPct - cost, win: false, exitIndex };
  if (hitTake && hitStop) return { ret: -cfg.stopLossPct - cost, win: false, exitIndex };
  const exitPrice = candles[exitIndex].c;
  const ret = (exitPrice - entryPrice) / entryPrice - cost;
  return { ret, win: ret > 0, exitIndex };
}

function computePerformanceMetrics(returns, daysPerTrade) {
  if (!returns.length) {
    return { cagr: null, ann_vol: null, sharpe: null, win_rate: null, avg_return: null, max_drawdown: null };
  }
  const cumulative = returns.reduce((acc, r) => acc * (1 + r), 1) - 1;
  const totalDays = daysPerTrade * returns.length;
  const years = totalDays / TRADING_DAYS_PER_YEAR;
  const cagr = years > 0 ? (1 + cumulative) ** (1 / years) - 1 : null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  let annVol = 0;
  if (returns.length > 1) {
    const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
    annVol = Math.sqrt(variance) * Math.sqrt(TRADING_DAYS_PER_YEAR / daysPerTrade);
  }
  const sharpe = annVol > MIN_RELIABLE_ANN_VOL ? (mean * (TRADING_DAYS_PER_YEAR / daysPerTrade)) / annVol : null;
  const winRate = returns.filter((r) => r > 0).length / returns.length;
  let equity = 1, peak = -Infinity, maxDd = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, (equity - peak) / peak);
  }
  return { cagr, ann_vol: annVol, sharpe, win_rate: winRate, avg_return: mean, max_drawdown: maxDd };
}

// Returns { metrics, trades } — trades: [{entryIdx, exitIdx, ret, win}].
function runSignalBacktest(candles, signal, cfg) {
  const n = candles.length;
  const returns = [];
  const trades = [];
  let i = 0;
  while (i < n - 1) {
    if (signal[i]) {
      const { ret, win, exitIndex } = simulateTrade(candles, i, cfg);
      returns.push(ret);
      trades.push({ entryIdx: i + 1, exitIdx: exitIndex, ret, win });
      i = exitIndex + 1;
    } else {
      i++;
    }
  }
  const metrics = computePerformanceMetrics(returns, cfg.horizonDays);
  metrics.n_trades = returns.length;
  return { metrics, trades };
}

function buyAndHoldReturn(candles) {
  if (candles.length < 2) return null;
  return candles[candles.length - 1].c / candles[0].c - 1;
}

// Strategy-agnostic baseline, ported from backend/app/backtest.py's
// run_weekly_backtest: enters on a fixed calendar grid every `horizonDays`
// bars regardless of any signal. Used to drive the dashboard's overall
// "market pulse" gauge — "what does trading this ticker on a fixed weekly
// cadence look like right now", independent of which of the 6 strategies
// above is selected.
function runWeeklyBacktest(candles, cfg) {
  const step = cfg.horizonDays;
  const n = candles.length;
  if (n < step + 2) return null;
  const returns = [];
  let wins = 0;
  for (let entryIdx = 0; entryIdx < n - step - 1; entryIdx += step) {
    const { ret, win } = simulateTrade(candles, entryIdx, cfg);
    returns.push(ret);
    wins += win ? 1 : 0;
  }
  if (!returns.length) return null;
  const metrics = computePerformanceMetrics(returns, step);
  metrics.n_trades = returns.length;
  metrics.wins = wins;
  return metrics;
}

module.exports = {
  buildFrame,
  SIGNAL_FNS,
  STRATEGY_META,
  simulateTrade,
  computePerformanceMetrics,
  runSignalBacktest,
  runWeeklyBacktest,
  buyAndHoldReturn,
  TRADING_DAYS_PER_YEAR,
  MIN_RELIABLE_ANN_VOL,
};
