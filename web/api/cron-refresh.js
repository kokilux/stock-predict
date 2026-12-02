// Daily scheduled refresh: fetches REAL daily OHLCV for the dashboard's
// ~220-ticker universe (vercel-api/universe.json) from Yahoo Finance,
// recomputes indicators/scores/strategy backtests from that real data, and
// writes the results into Supabase (stock_predict_*_cache tables) for the
// dashboard to read. This is the only place in the whole app that still
// does bulk, scheduled fetching — the dashboard itself only ever reads the
// cache (see README.md "Scope" section).
//
// Triggered by Vercel Cron (see vercel.json) once a day, after the Tokyo
// Stock Exchange closes. Can also be invoked manually (e.g. to seed the
// cache right after a deploy) via:
//   GET /api/cron-refresh?secret=<CRON_SECRET>
// Vercel's own cron invocation instead sends `Authorization: Bearer
// <CRON_SECRET>`, which is checked first.
const { fetchYahooDaily } = require("../lib/yahoo.js");
const { upsert, insert } = require("../lib/supabaseRest.js");
const Indicators = require("../lib/indicators.js");
const Strategies = require("../lib/strategies.js");
const { scoreStock, MIN_BARS } = require("../lib/scoring.js");
const universe = require("../universe.json");

const DEFAULT_STRATEGY = "macd_bullish_cross";
const MIN_TRADES_FOR_AGGREGATE = 3;
const CONCURRENCY = 16;
const RETRY_ATTEMPTS = 2;
// Vercel's maxDuration for this function is 60s (vercel.json, the Hobby-
// plan ceiling). A full real-network pass over ~220 tickers can occasionally
// run long (Yahoo Finance latency/throttling varies), and if the function
// gets killed mid-run NOTHING gets written — not even the tickers that had
// already finished — because all the Supabase writes happen in one batch
// at the very end. To make a slow run degrade gracefully instead of losing
// a whole day's refresh, mapPool stops *starting* new ticker fetches once
// this soft budget elapses, leaving the remaining time for the mapPool
// calls already in flight to settle plus the final aggregate/write step.
// Any tickers not reached in time simply get retried on tomorrow's run.
const TIME_BUDGET_MS = 45000;

const VERDICT_JA = {
  recommended: "推奨: 十分なカバレッジとプラスのリスク調整後リターン",
  conditional: "条件付き: リスク調整後リターンはプラスだが発火頻度が低い",
  not_recommended: "非推奨: 現行パラメータでは平均シャープレシオがマイナス",
  insufficient_signal: "判定不能: シグナル発生銘柄数が少なすぎる",
};

function verdictFor(avgSharpe, coverageRatio) {
  if (coverageRatio < 0.3 || avgSharpe == null || Number.isNaN(avgSharpe)) return "insufficient_signal";
  if (avgSharpe > 0.2) return "recommended";
  if (avgSharpe > 0) return "conditional";
  return "not_recommended";
}

function round(x, d) {
  if (x === null || x === undefined || Number.isNaN(x)) return null;
  const m = Math.pow(10, d);
  return Math.round(x * m) / m;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withRetry(fn, attempts) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      await sleep(300 + Math.random() * 400);
    }
  }
  throw lastErr;
}

// Processes `items` with up to `limit` in flight at once. If `deadline`
// (a Date.now()-based ms timestamp) is passed and reached, stops picking up
// *new* items — items already in flight still run to completion — and
// simply never invokes `worker` on the rest; the caller can tell skipped
// items apart from attempted ones by their absence from its own
// success/failure bookkeeping.
async function mapPool(items, limit, worker, deadline) {
  const results = new Array(items.length);
  let next = 0;
  async function runOne() {
    while (next < items.length) {
      if (deadline && Date.now() >= deadline) return;
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const runners = Array.from({ length: Math.min(limit, items.length) }, runOne);
  await Promise.all(runners);
  return results;
}

async function processTicker(info) {
  const ticker = info.ticker;
  const candles = await withRetry(() => fetchYahooDaily(ticker, { range: "2y" }), RETRY_ATTEMPTS);
  if (candles.length < MIN_BARS) {
    throw new Error(`only ${candles.length} bars returned (need >= ${MIN_BARS})`);
  }
  const closes = candles.map((c) => c.c);
  const indicators = Indicators.computeAll(closes);
  const score = scoreStock(candles);
  const frame = Strategies.buildFrame(candles);

  const lastClose = candles[candles.length - 1].c;
  const prevClose = candles.length > 1 ? candles[candles.length - 2].c : lastClose;
  const changePct = prevClose ? ((lastClose - prevClose) / prevClose) * 100 : 0;
  const momentumNorm = Math.max(0, Math.min(1, score.total / 10));

  const strategiesForTicker = {};
  const rowsPerStrategy = {};

  for (const sid of Object.keys(Strategies.SIGNAL_FNS)) {
    const meta = Strategies.STRATEGY_META[sid];
    const signal = Strategies.SIGNAL_FNS[sid](frame);
    const cfg = {
      stopLossPct: meta.stop_loss_pct,
      takeProfitPct: meta.take_profit_pct,
      horizonDays: meta.horizon_days,
      costBps: 10,
    };
    const { metrics, trades } = Strategies.runSignalBacktest(candles, signal, cfg);
    const nTrades = metrics.n_trades || 0;
    const sharpe = metrics.sharpe;
    const winRate = metrics.win_rate;
    const sharpeNorm = sharpe === null || Number.isNaN(sharpe) ? 0.5 : Math.max(0, Math.min(1, (sharpe + 1) / 3));
    const winrateNorm = winRate === null || Number.isNaN(winRate) ? 0.5 : winRate;
    const tradeConfidence = Math.min(1, nTrades / 8);
    const aiConfidence = round(100 * tradeConfidence * (0.4 * sharpeNorm + 0.3 * winrateNorm + 0.3 * momentumNorm), 1);
    const activeSignal = signal.length ? !!signal[signal.length - 1] : false;

    const backtestOut = {
      sharpe: round(sharpe, 3),
      cagr: round(metrics.cagr === null ? null : metrics.cagr * 100, 2),
      win_rate: round(winRate === null ? null : winRate * 100, 1),
      max_drawdown: round(metrics.max_drawdown === null ? null : metrics.max_drawdown * 100, 1),
      n_trades: nTrades,
    };

    strategiesForTicker[sid] = {
      name_ja: meta.name_ja,
      backtest: backtestOut,
      signals: {
        entries: trades.map((t) => candles[t.entryIdx].t),
        exits: trades.map((t) => ({ t: candles[t.exitIdx].t, win: t.win })),
      },
      active_signal: activeSignal,
      stop_loss_pct: meta.stop_loss_pct,
      take_profit_pct: meta.take_profit_pct,
      horizon_days: meta.horizon_days,
    };

    rowsPerStrategy[sid] = {
      ticker,
      name: info.name,
      sector: info.sector_33,
      price: round(lastClose, 1),
      change_pct: round(changePct, 2),
      ai_confidence: aiConfidence,
      active_signal: activeSignal,
      backtest: backtestOut,
      _agg: nTrades >= MIN_TRADES_FOR_AGGREGATE ? { sharpe, cagr: metrics.cagr, win_rate: winRate } : null,
    };
  }

  const bh = Strategies.buyAndHoldReturn(candles);

  // Strategy-agnostic weekly baseline (fixed cadence, not signal-driven) —
  // used only to feed the aggregate "market pulse" gauge, mirroring what
  // backend/app/backtest_store.py::market_pulse() used to compute from the
  // frozen backtest_metrics.json notebook snapshot, now computed fresh from
  // this ticker's real, current candles instead.
  const weeklyCfg = { stopLossPct: 0.05, takeProfitPct: 0.10, horizonDays: 5, costBps: 10 };
  const weeklyMetrics = Strategies.runWeeklyBacktest(candles, weeklyCfg);

  const tickerDoc = {
    ticker,
    name: info.name,
    sector: info.sector_33,
    candles,
    indicators,
    score: {
      total: round(score.total, 2),
      momentum_5d: score.momentum_5d,
      momentum_20d: score.momentum_20d,
      trend: score.trend,
      volatility_penalty: round(score.volatility_penalty, 2),
      rsi_score: score.rsi_score,
      volume_spike_score: round(score.volume_spike_score, 2),
      rsi_value: round(score.rsi_value, 1),
      trend_up: score.trend_up,
    },
    buy_and_hold_return_pct: round(bh === null ? null : bh * 100, 1),
    default_strategy: DEFAULT_STRATEGY,
    strategies: strategiesForTicker,
    source: "yahoo_finance_live",
    fetched_at: new Date().toISOString(),
  };

  return { ticker, tickerDoc, rowsPerStrategy, weeklyMetrics };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers["authorization"];
    const querySecret = req.query && req.query.secret;
    const ok = authHeader === `Bearer ${cronSecret}` || querySecret === cronSecret;
    if (!ok) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
  }

  const startedAt = new Date().toISOString();
  const deadline = Date.now() + TIME_BUDGET_MS;
  let logId = null;
  try {
    const logRow = await insert("stock_predict_refresh_log", { started_at: startedAt });
    logId = logRow && logRow.id;
  } catch (e) {
    // non-fatal — the refresh can still run without a log row
  }

  const perStrategyRows = {};
  for (const sid of Object.keys(Strategies.SIGNAL_FNS)) perStrategyRows[sid] = [];
  const perStrategyAgg = {};
  for (const sid of Object.keys(Strategies.SIGNAL_FNS)) perStrategyAgg[sid] = { sharpe: [], cagr: [], win_rate: [] };

  const tickerUpserts = [];
  const failed = [];
  let lastError = "";
  const weeklySharpes = [];
  const weeklyCagrs = [];
  const weeklyWinRates = [];

  await mapPool(universe, CONCURRENCY, async (info) => {
    try {
      const { ticker, tickerDoc, rowsPerStrategy, weeklyMetrics } = await processTicker(info);
      tickerUpserts.push({ ticker, payload: tickerDoc });
      for (const sid of Object.keys(rowsPerStrategy)) {
        const row = rowsPerStrategy[sid];
        const agg = row._agg;
        delete row._agg;
        perStrategyRows[sid].push(row);
        if (agg) {
          if (agg.sharpe !== null && !Number.isNaN(agg.sharpe)) perStrategyAgg[sid].sharpe.push(agg.sharpe);
          if (agg.cagr !== null && !Number.isNaN(agg.cagr)) perStrategyAgg[sid].cagr.push(agg.cagr);
          if (agg.win_rate !== null && !Number.isNaN(agg.win_rate)) perStrategyAgg[sid].win_rate.push(agg.win_rate);
        }
      }
      if (weeklyMetrics) {
        if (weeklyMetrics.sharpe !== null && !Number.isNaN(weeklyMetrics.sharpe)) weeklySharpes.push(weeklyMetrics.sharpe);
        if (weeklyMetrics.cagr !== null && !Number.isNaN(weeklyMetrics.cagr)) weeklyCagrs.push(weeklyMetrics.cagr);
        if (weeklyMetrics.win_rate !== null && !Number.isNaN(weeklyMetrics.win_rate)) weeklyWinRates.push(weeklyMetrics.win_rate);
      }
    } catch (e) {
      failed.push(info.ticker);
      lastError = String((e && e.message) || e);
    }
  }, deadline);

  // --- strategies.json-equivalent --------------------------------------
  const sampleSize = universe.length;
  const strategiesOut = [];
  let bestSid = null;
  let bestSharpe = -Infinity;
  const tmp = {};
  for (const sid of Object.keys(Strategies.SIGNAL_FNS)) {
    const agg = perStrategyAgg[sid];
    const coverage = agg.sharpe.length;
    const coverageRatio = sampleSize ? coverage / sampleSize : 0;
    const avgSharpe = agg.sharpe.length ? agg.sharpe.reduce((a, b) => a + b, 0) / agg.sharpe.length : NaN;
    const avgCagr = agg.cagr.length ? agg.cagr.reduce((a, b) => a + b, 0) / agg.cagr.length : NaN;
    const avgWinRate = agg.win_rate.length ? agg.win_rate.reduce((a, b) => a + b, 0) / agg.win_rate.length : NaN;
    const verdict = verdictFor(avgSharpe, coverageRatio);
    const meta = Strategies.STRATEGY_META[sid];
    const entry = {
      id: sid,
      name_ja: meta.name_ja,
      description_ja: meta.description_ja,
      stop_loss_pct: meta.stop_loss_pct,
      take_profit_pct: meta.take_profit_pct,
      horizon_days: meta.horizon_days,
      aggregate: {
        coverage,
        sample_size: sampleSize,
        avg_sharpe: round(avgSharpe, 3),
        avg_cagr_pct: round(Number.isNaN(avgCagr) ? null : avgCagr * 100, 1),
        avg_win_rate_pct: round(Number.isNaN(avgWinRate) ? null : avgWinRate * 100, 1),
      },
      verdict,
      verdict_ja: VERDICT_JA[verdict],
      recommended: false,
    };
    tmp[sid] = entry;
    if (verdict === "recommended" && avgSharpe > bestSharpe) {
      bestSid = sid;
      bestSharpe = avgSharpe;
    }
  }
  if (bestSid) tmp[bestSid].recommended = true;
  for (const sid of Object.keys(tmp)) strategiesOut.push(tmp[sid]);
  strategiesOut.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return (b.aggregate.avg_sharpe ?? -999) - (a.aggregate.avg_sharpe ?? -999);
  });

  const now = Date.now() / 1000;

  // --- market pulse ---------------------------------------------------
  // Aggregated from each ticker's strategy-agnostic weekly baseline (not
  // the 6 selectable strategies, which would conflate strategy choice with
  // overall market mood) — see processTicker's weeklyMetrics.
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const avgSharpeAll = mean(weeklySharpes);
  const avgCagrAll = mean(weeklyCagrs);
  const avgWinRateAll = mean(weeklyWinRates);
  const positiveCagr = weeklyCagrs.filter((c) => c > 0).length;
  const pctPositiveCagr = weeklyCagrs.length ? (100 * positiveCagr) / weeklyCagrs.length : NaN;
  let regime = "UNKNOWN";
  if (!Number.isNaN(avgSharpeAll)) {
    if (avgSharpeAll > 0.35) regime = "RISK-ON";
    else if (avgSharpeAll < 0.1) regime = "RISK-OFF";
    else regime = "NEUTRAL";
  }
  const marketPulsePayload = {
    n_tickers: tickerUpserts.length,
    avg_sharpe: Number.isNaN(avgSharpeAll) ? null : avgSharpeAll,
    avg_cagr: Number.isNaN(avgCagrAll) ? null : avgCagrAll,
    avg_win_rate: Number.isNaN(avgWinRateAll) ? null : avgWinRateAll,
    pct_positive_cagr: Number.isNaN(pctPositiveCagr) ? null : pctPositiveCagr,
    regime,
    updated_at: now,
  };

  // --- write everything to Supabase ---------------------------------------
  try {
    await upsert(
      "stock_predict_ticker_cache",
      tickerUpserts.map((t) => ({ ticker: t.ticker, payload: t.payload })),
      "ticker"
    );

    const screenerUpserts = Object.keys(perStrategyRows).map((sid) => ({
      strategy_id: sid,
      payload: {
        updated_at: now,
        strategy: sid,
        rows: perStrategyRows[sid].sort((a, b) => b.ai_confidence - a.ai_confidence),
      },
    }));
    await upsert("stock_predict_screener_cache", screenerUpserts, "strategy_id");

    await upsert(
      "stock_predict_strategies_cache",
      [{ id: 1, payload: { updated_at: now, strategies: strategiesOut, default_strategy: DEFAULT_STRATEGY } }],
      "id"
    );

    await upsert("stock_predict_market_pulse_cache", [{ id: 1, payload: marketPulsePayload }], "id");

    await upsert(
      "stock_predict_universe_cache",
      [{ id: 1, payload: { results: universe, updated_at: now } }],
      "id"
    );
  } catch (e) {
    lastError = String((e && e.message) || e);
    if (logId) {
      try {
        await upsertRefreshLogFinish(logId, tickerUpserts.length, failed, lastError);
      } catch (_) {}
    }
    res.status(500).json({ error: "write to supabase failed", detail: lastError, n_ok: tickerUpserts.length, n_failed: failed.length });
    return;
  }

  if (logId) {
    try {
      await upsertRefreshLogFinish(logId, tickerUpserts.length, failed, lastError);
    } catch (_) {}
  }

  res.status(200).json({
    ok: true,
    n_tickers_ok: tickerUpserts.length,
    n_tickers_failed: failed.length,
    failed_tickers: failed,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
  });
};

async function upsertRefreshLogFinish(id, nOk, failedTickers, errorSample) {
  await upsert(
    "stock_predict_refresh_log",
    [
      {
        id,
        finished_at: new Date().toISOString(),
        n_tickers_ok: nOk,
        n_tickers_failed: failedTickers.length,
        failed_tickers: failedTickers,
        error_sample: errorSample ? errorSample.slice(0, 500) : null,
      },
    ],
    "id"
  );
}
