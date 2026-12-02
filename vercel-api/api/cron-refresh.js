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
//
// For manual seeding through an HTTP client with a short request timeout
// (the full ~220-ticker pass can legitimately take close to the function's
// own 60s maxDuration), the universe can instead be seeded in small
// batches, each a separate fast request:
//   GET /api/cron-refresh?secret=...&offset=0&limit=20
//   GET /api/cron-refresh?secret=...&offset=20&limit=20
//   ...through offset=200
//   GET /api/cron-refresh?secret=...&finalize=1   (rebuilds the aggregate
//     caches -- screener/strategies/market-pulse -- purely from whatever
//     is now in stock_predict_ticker_cache, with no further Yahoo calls)
// A plain call with neither offset/limit nor finalize behaves exactly as
// before: one pass over the whole universe plus a full aggregate rebuild,
// which is what Vercel Cron itself always uses.
const { fetchYahooDaily } = require("../lib/yahoo.js");
const { upsert, insert, selectAll } = require("../lib/supabaseRest.js");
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
    // Strategy-agnostic weekly baseline (raw, unrounded fractions) kept on
    // the per-ticker doc so a later finalize-only pass (see handler below)
    // can rebuild the market-pulse aggregate purely from what is already
    // in stock_predict_ticker_cache, without re-fetching Yahoo data.
    weekly: weeklyMetrics
      ? { sharpe: weeklyMetrics.sharpe, cagr: weeklyMetrics.cagr, win_rate: weeklyMetrics.win_rate }
      : null,
    source: "yahoo_finance_live",
    fetched_at: new Date().toISOString(),
  };

  return { ticker, tickerDoc, rowsPerStrategy, weeklyMetrics };
}

// Rebuilds the derived per-strategy screener row + aggregate-eligible
// {sharpe, cagr, win_rate} for one ticker purely from an already-cached
// stock_predict_ticker_cache payload (no Yahoo call). Mirrors the live
// per-strategy math in processTicker() above, reading from the rounded
// values already stored on the doc instead of raw backtest output — the
// extra rounding is negligible for a 1-decimal confidence score. Used by
// finalize mode (see handler below) to rebuild the aggregate caches
// (screener/strategies/market-pulse) from whatever is already cached,
// without re-fetching anything.
function rowAndAggFromCachedDoc(ticker, tickerDoc) {
  const candles = tickerDoc.candles || [];
  const lastClose = candles.length ? candles[candles.length - 1].c : null;
  const prevClose = candles.length > 1 ? candles[candles.length - 2].c : lastClose;
  const changePct = prevClose ? ((lastClose - prevClose) / prevClose) * 100 : 0;
  const momentumNorm = Math.max(0, Math.min(1, ((tickerDoc.score && tickerDoc.score.total) || 0) / 10));

  const rows = {};
  const aggs = {};
  const strategies = tickerDoc.strategies || {};
  for (const sid of Object.keys(strategies)) {
    const s = strategies[sid];
    const bt = s.backtest || {};
    const nTrades = bt.n_trades || 0;
    const sharpe = bt.sharpe === undefined ? null : bt.sharpe;
    const winRateFrac = bt.win_rate === undefined || bt.win_rate === null ? null : bt.win_rate / 100;
    const cagrFrac = bt.cagr === undefined || bt.cagr === null ? null : bt.cagr / 100;
    const sharpeNorm = sharpe === null || Number.isNaN(sharpe) ? 0.5 : Math.max(0, Math.min(1, (sharpe + 1) / 3));
    const winrateNorm = winRateFrac === null || Number.isNaN(winRateFrac) ? 0.5 : winRateFrac;
    const tradeConfidence = Math.min(1, nTrades / 8);
    const aiConfidence = round(100 * tradeConfidence * (0.4 * sharpeNorm + 0.3 * winrateNorm + 0.3 * momentumNorm), 1);

    rows[sid] = {
      ticker,
      name: tickerDoc.name,
      sector: tickerDoc.sector,
      price: lastClose === null ? null : round(lastClose, 1),
      change_pct: round(changePct, 2),
      ai_confidence: aiConfidence,
      active_signal: !!s.active_signal,
      backtest: bt,
    };

    aggs[sid] = nTrades >= MIN_TRADES_FOR_AGGREGATE ? { sharpe, cagr: cagrFrac, win_rate: winRateFrac } : null;
  }

  return { rows, aggs, weekly: tickerDoc.weekly || null };
}

// Computes strategies.json-equivalent verdicts + the market-pulse gauge
// from already-populated perStrategyRows/perStrategyAgg/weekly* arrays,
// and writes the four aggregate cache tables (everything except
// stock_predict_ticker_cache itself, which callers upsert separately).
// Shared by the full/default run (built from a live Yahoo pass) and by
// finalize mode (rebuilt from the existing ticker cache).
async function computeAndWriteAggregates({ perStrategyRows, perStrategyAgg, weeklySharpes, weeklyCagrs, weeklyWinRates, nTickersOk }) {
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
    n_tickers: nTickersOk,
    avg_sharpe: Number.isNaN(avgSharpeAll) ? null : avgSharpeAll,
    avg_cagr: Number.isNaN(avgCagrAll) ? null : avgCagrAll,
    avg_win_rate: Number.isNaN(avgWinRateAll) ? null : avgWinRateAll,
    pct_positive_cagr: Number.isNaN(pctPositiveCagr) ? null : pctPositiveCagr,
    regime,
    updated_at: now,
  };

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

  const q = req.query || {};
  const finalizeOnly = q.finalize === "1" || q.finalize === "true";
  const hasBatchParams = q.offset !== undefined || q.limit !== undefined;
  const offset = hasBatchParams ? Math.max(0, parseInt(q.offset, 10) || 0) : 0;
  const limit = hasBatchParams && q.limit !== undefined ? Math.max(1, parseInt(q.limit, 10) || universe.length) : universe.length;

  const startedAt = new Date().toISOString();
  const deadline = Date.now() + TIME_BUDGET_MS;
  let logId = null;
  try {
    const logRow = await insert("stock_predict_refresh_log", { started_at: startedAt });
    logId = logRow && logRow.id;
  } catch (e) {
    // non-fatal -- the refresh can still run without a log row
  }

  // --- finalize mode: no Yahoo calls, just rebuilds the aggregate caches
  // (screener/strategies/market-pulse) from whatever is already sitting in
  // stock_predict_ticker_cache. Intended to be called once after one or
  // more batched (?offset=&limit=) runs have filled the ticker cache --
  // this is the only mode a slow network client (short request timeout)
  // can reliably use to get a fully up to date dashboard, since it does no
  // per-ticker network fetching at all and should finish in well under a
  // second of real work. See vercel-api/README.md for the full recipe.
  if (finalizeOnly) {
    try {
      const cachedRows = await selectAll("stock_predict_ticker_cache", "ticker,payload");
      const perStrategyRows = {};
      for (const sid of Object.keys(Strategies.SIGNAL_FNS)) perStrategyRows[sid] = [];
      const perStrategyAgg = {};
      for (const sid of Object.keys(Strategies.SIGNAL_FNS)) perStrategyAgg[sid] = { sharpe: [], cagr: [], win_rate: [] };
      const weeklySharpes = [];
      const weeklyCagrs = [];
      const weeklyWinRates = [];

      for (const row of cachedRows) {
        const { rows, aggs, weekly } = rowAndAggFromCachedDoc(row.ticker, row.payload || {});
        for (const sid of Object.keys(rows)) {
          if (!perStrategyRows[sid]) continue;
          perStrategyRows[sid].push(rows[sid]);
          const agg = aggs[sid];
          if (agg) {
            if (agg.sharpe !== null && !Number.isNaN(agg.sharpe)) perStrategyAgg[sid].sharpe.push(agg.sharpe);
            if (agg.cagr !== null && !Number.isNaN(agg.cagr)) perStrategyAgg[sid].cagr.push(agg.cagr);
            if (agg.win_rate !== null && !Number.isNaN(agg.win_rate)) perStrategyAgg[sid].win_rate.push(agg.win_rate);
          }
        }
        if (weekly) {
          if (weekly.sharpe !== null && weekly.sharpe !== undefined && !Number.isNaN(weekly.sharpe)) weeklySharpes.push(weekly.sharpe);
          if (weekly.cagr !== null && weekly.cagr !== undefined && !Number.isNaN(weekly.cagr)) weeklyCagrs.push(weekly.cagr);
          if (weekly.win_rate !== null && weekly.win_rate !== undefined && !Number.isNaN(weekly.win_rate)) weeklyWinRates.push(weekly.win_rate);
        }
      }

      await computeAndWriteAggregates({
        perStrategyRows,
        perStrategyAgg,
        weeklySharpes,
        weeklyCagrs,
        weeklyWinRates,
        nTickersOk: cachedRows.length,
      });

      if (logId) {
        try {
          await upsertRefreshLogFinish(logId, cachedRows.length, [], null);
        } catch (_) {}
      }

      res.status(200).json({ ok: true, mode: "finalize", n_tickers_cached: cachedRows.length, finished_at: new Date().toISOString() });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (logId) {
        try {
          await upsertRefreshLogFinish(logId, 0, [], msg);
        } catch (_) {}
      }
      res.status(500).json({ error: "finalize failed", detail: msg });
    }
    return;
  }

  // --- normal / batch mode: fetches real Yahoo data for a slice of the
  // universe (the whole thing by default, or universe[offset:offset+limit]
  // when ?offset=/&limit= are given) and upserts it into
  // stock_predict_ticker_cache. When batch params are given, the aggregate
  // caches (screener/strategies/market-pulse) are intentionally left alone
  // -- they would be wrong if built from a partial slice -- call this
  // endpoint with ?finalize=1 once every batch has run to rebuild them.
  const batchUniverse = hasBatchParams ? universe.slice(offset, offset + limit) : universe;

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

  await mapPool(batchUniverse, CONCURRENCY, async (info) => {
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

  try {
    await upsert(
      "stock_predict_ticker_cache",
      tickerUpserts.map((t) => ({ ticker: t.ticker, payload: t.payload })),
      "ticker"
    );

    if (!hasBatchParams) {
      await computeAndWriteAggregates({
        perStrategyRows,
        perStrategyAgg,
        weeklySharpes,
        weeklyCagrs,
        weeklyWinRates,
        nTickersOk: tickerUpserts.length,
      });
    }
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
    mode: hasBatchParams ? "batch" : "full",
    offset: hasBatchParams ? offset : undefined,
    limit: hasBatchParams ? limit : undefined,
    universe_size: universe.length,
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
