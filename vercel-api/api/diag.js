// Diagnostic: requires the exact same modules cron-refresh.js does, and
// times each stage (module load, one Yahoo fetch, one Supabase insert, one
// Supabase upsert) explicitly, to find which stage is unexpectedly slow in
// production. Returns timings even on partial failure. Temporary -- remove
// once cron-refresh's invocation issue is diagnosed.
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const timings = {};
  const t0 = Date.now();
  try {
    const { fetchYahooDaily } = require("../lib/yahoo.js");
    const { upsert, insert } = require("../lib/supabaseRest.js");
    const Indicators = require("../lib/indicators.js");
    const Strategies = require("../lib/strategies.js");
    const { scoreStock } = require("../lib/scoring.js");
    const universe = require("../universe.json");
    timings.require_ms = Date.now() - t0;
    timings.universe_len = universe.length;

    const t1 = Date.now();
    const candles = await fetchYahooDaily("7203.T", { range: "2y" });
    timings.yahoo_fetch_ms = Date.now() - t1;
    timings.candles_len = candles.length;

    const t2 = Date.now();
    const closes = candles.map((c) => c.c);
    Indicators.computeAll(closes);
    scoreStock(candles);
    const frame = Strategies.buildFrame(candles);
    for (const sid of Object.keys(Strategies.SIGNAL_FNS)) {
      const meta = Strategies.STRATEGY_META[sid];
      const signal = Strategies.SIGNAL_FNS[sid](frame);
      Strategies.runSignalBacktest(candles, signal, {
        stopLossPct: meta.stop_loss_pct,
        takeProfitPct: meta.take_profit_pct,
        horizonDays: meta.horizon_days,
        costBps: 10,
      });
    }
    timings.compute_ms = Date.now() - t2;

    const t3 = Date.now();
    const logRow = await insert("stock_predict_refresh_log", { started_at: new Date().toISOString() });
    timings.supabase_insert_ms = Date.now() - t3;
    timings.log_id = logRow && logRow.id;

    const t4 = Date.now();
    await upsert("stock_predict_ticker_cache", [{ ticker: "7203.T", payload: { diag: true, t: Date.now() } }], "ticker");
    timings.supabase_upsert_ms = Date.now() - t4;

    timings.total_ms = Date.now() - t0;
    res.status(200).json({ ok: true, timings });
  } catch (e) {
    timings.total_ms = Date.now() - t0;
    res.status(200).json({ ok: false, error: String((e && e.message) || e), timings });
  }
};
