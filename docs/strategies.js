// Client-side strategy signal + backtest engine, ported 1:1 from
// backend/app/strategies.py and backend/app/backtest.py.
//
// Why this exists: before this file, the live-data overlay (see
// withLiveDailyOverlay in api.js) replaced a ticker's candles/price with
// real Yahoo Finance data but left `strategy.active_signal`,
// `strategy.signals` (chart markers) and `strategy.backtest` (Sharpe/CAGR/
// win rate) untouched — those came straight from the pre-baked, simulated
// static build. The result: the displayed price could move while the
// "本日買いシグナル" badge stayed frozen, because nothing was actually
// re-evaluating the strategy's entry condition against the new price.
// This module lets api.js recompute all of that from the live candles, so
// what's shown is consistent with the price actually on screen.

const Strategies = {
  // --- extra indicator series the strategies' conditions need, beyond
  // what Indicators.computeAll() already provides (rsi/macd/sma20/sma50/bb) --
  rollingMax(arr, window) {
    const n = arr.length;
    const out = new Array(n).fill(null);
    for (let i = window - 1; i < n; i++) {
      let max = -Infinity;
      for (let k = i - window + 1; k <= i; k++) max = Math.max(max, arr[k]);
      out[i] = max;
    }
    return out;
  },

  // shift(1): out[i] = arr[i-1], out[0] = fillValue.
  shift1(arr, fillValue = null) {
    return arr.map((_, i) => (i === 0 ? fillValue : arr[i - 1]));
  },

  // Builds every indicator series backend/app/strategies.py's
  // build_indicator_frame() computes, from raw OHLCV candles
  // ({t,o,h,l,c,v} objects, oldest first).
  buildFrame(candles) {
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
    const rollMax20 = Strategies.rollingMax(close, 20);
    const volMa20 = Indicators.sma(volume, 20);
    return { close, volume, sma5, sma20, sma25, sma50, sma75, sma200, sma5Slope5, rsi14, macd, macdSignal, bbUpper, bbLower, rollMax20, volMa20 };
  },

  // Each fn: (frame) -> bool[] aligned 1:1 with candles, false wherever any
  // input is null/undefined (mirrors pandas' .fillna(False) in the backend).
  SIGNAL_FNS: {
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
      const touchPrev = Strategies.shift1(touch, false);
      return touch.map((v, i) => v && !touchPrev[i]);
    },
    volume_breakout(f) {
      const rollMaxPrev = Strategies.shift1(f.rollMax20, null);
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
  },

  // --- backtest engine, ported from backend/app/backtest.py ---
  TRADING_DAYS_PER_YEAR: 252,
  MIN_RELIABLE_ANN_VOL: 0.02,

  simulateTrade(candles, entryIndex, cfg) {
    if (entryIndex >= candles.length - 1) return { ret: 0, win: false };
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
  },

  computePerformanceMetrics(returns, daysPerTrade) {
    if (!returns.length) {
      return { cagr: null, ann_vol: null, sharpe: null, win_rate: null, avg_return: null, max_drawdown: null };
    }
    const cumulative = returns.reduce((acc, r) => acc * (1 + r), 1) - 1;
    const totalDays = daysPerTrade * returns.length;
    const years = totalDays / Strategies.TRADING_DAYS_PER_YEAR;
    const cagr = years > 0 ? (1 + cumulative) ** (1 / years) - 1 : null;
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    let annVol = 0;
    if (returns.length > 1) {
      const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
      annVol = Math.sqrt(variance) * Math.sqrt(Strategies.TRADING_DAYS_PER_YEAR / daysPerTrade);
    }
    const sharpe = annVol > Strategies.MIN_RELIABLE_ANN_VOL ? (mean * (Strategies.TRADING_DAYS_PER_YEAR / daysPerTrade)) / annVol : null;
    const winRate = returns.filter((r) => r > 0).length / returns.length;
    let equity = 1, peak = -Infinity, maxDd = 0;
    for (const r of returns) {
      equity *= 1 + r;
      peak = Math.max(peak, equity);
      maxDd = Math.min(maxDd, (equity - peak) / peak);
    }
    return { cagr, ann_vol: annVol, sharpe, win_rate: winRate, avg_return: mean, max_drawdown: maxDd };
  },

  // Returns { metrics, trades } — trades: [{entryIdx, exitIdx, ret, win}].
  runSignalBacktest(candles, signal, cfg) {
    const n = candles.length;
    const returns = [];
    const trades = [];
    let i = 0;
    while (i < n - 1) {
      if (signal[i]) {
        const { ret, win, exitIndex } = Strategies.simulateTrade(candles, i, cfg);
        returns.push(ret);
        trades.push({ entryIdx: i + 1, exitIdx: exitIndex, ret, win });
        i = exitIndex + 1;
      } else {
        i++;
      }
    }
    const metrics = Strategies.computePerformanceMetrics(returns, cfg.horizonDays);
    metrics.n_trades = returns.length;
    return { metrics, trades };
  },

  buyAndHoldReturn(candles) {
    if (candles.length < 2) return null;
    return candles[candles.length - 1].c / candles[0].c - 1;
  },
};
