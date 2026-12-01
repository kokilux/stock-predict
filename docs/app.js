// J.A.R.V.I.S. stock-predict dashboard frontend.
// No external libraries: every chart/gauge below is hand-drawn on <canvas>
// so the dashboard has zero CDN dependencies.

const state = {
  ticker: null,
  watchlist: [],
  lastTickerDetail: null,
  strategy: null,
  strategies: [],
  lastPulseScore: null,
  chartPeriod: "all",
};

// ---------------------------------------------------------------------
// Live/simulated data-mode indicator (footer)
// ---------------------------------------------------------------------
// Reflects whether the currently selected ticker's price/chart came from
// the real Yahoo Finance feed (via vercel-api) or the simulated fallback —
// see API.getTickerDetail / withLiveDailyOverlay in api.js.
function updateDataModeFooter(dataMode) {
  const dot = document.getElementById("footer-dot");
  const label = document.getElementById("data-mode-label");
  if (!dot || !label) return;
  const isLive = dataMode === "live";
  dot.classList.toggle("live", isLive);
  label.textContent = isLive
    ? "LIVE MARKET DATA（Yahoo Finance経由・日足終値、シグナル/バックテストも同データで再計算）（投資助言ではありません）"
    : "SIMULATED MARKET DATA（投資助言ではありません）";
}

// ---------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------
function tickClock() {
  const el = document.getElementById("clock");
  const now = new Date();
  const jst = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  el.textContent = jst.toLocaleTimeString("ja-JP", { hour12: false }) + " JST";
}
setInterval(tickClock, 1000);
tickClock();

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function fmtPct(x, digits = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return "--";
  return (x > 0 ? "+" : "") + x.toFixed(digits) + "%";
}
function fmtNum(x, digits = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return "--";
  return x.toFixed(digits);
}
function setupHiDPICanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(10, rect.width * dpr);
  canvas.height = Math.max(10, rect.height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: rect.width, h: rect.height };
}

// ---------------------------------------------------------------------
// Gauge (market pulse)
// ---------------------------------------------------------------------
function drawGauge(score) {
  const canvas = document.getElementById("gauge");
  const { ctx, w, h } = setupHiDPICanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 14;
  const startAngle = Math.PI * 0.75, endAngle = Math.PI * 2.25;

  // background arc
  ctx.beginPath();
  ctx.arc(cx, cy, r, startAngle, endAngle);
  ctx.strokeStyle = "rgba(46,243,255,0.12)";
  ctx.lineWidth = 14;
  ctx.stroke();

  // ticks
  for (let i = 0; i <= 10; i++) {
    const a = startAngle + (endAngle - startAngle) * (i / 10);
    const x1 = cx + Math.cos(a) * (r + 10), y1 = cy + Math.sin(a) * (r + 10);
    const x2 = cx + Math.cos(a) * (r + 16), y2 = cy + Math.sin(a) * (r + 16);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = "rgba(46,243,255,0.35)";
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // value arc
  const pct = Math.max(0, Math.min(1, score / 100));
  const valueAngle = startAngle + (endAngle - startAngle) * pct;
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, "#0e8a9c");
  grad.addColorStop(1, "#2ef3ff");
  ctx.beginPath();
  ctx.arc(cx, cy, r, startAngle, valueAngle);
  ctx.strokeStyle = grad;
  ctx.lineWidth = 14;
  ctx.lineCap = "round";
  ctx.shadowColor = "#2ef3ff";
  ctx.shadowBlur = 16;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // needle dot
  const nx = cx + Math.cos(valueAngle) * r, ny = cy + Math.sin(valueAngle) * r;
  ctx.beginPath();
  ctx.arc(nx, ny, 5, 0, Math.PI * 2);
  ctx.fillStyle = "#fff";
  ctx.shadowColor = "#2ef3ff";
  ctx.shadowBlur = 10;
  ctx.fill();
  ctx.shadowBlur = 0;
}

// ---------------------------------------------------------------------
// Market pulse polling
// ---------------------------------------------------------------------
async function loadMarketPulse() {
  try {
    const data = await API.getMarketPulse();
    const score = Math.max(0, Math.min(100, (data.avg_sharpe || 0) * 100 + 40));
    state.lastPulseScore = score;
    drawGauge(score);
    document.getElementById("gauge-value").textContent = Math.round(score);
    const badge = document.getElementById("regime-badge");
    badge.textContent = data.regime;
    badge.className = "regime-badge " + (data.regime === "RISK-ON" ? "risk-on" : data.regime === "RISK-OFF" ? "risk-off" : "");
    document.getElementById("stat-n").textContent = data.n_tickers ?? "--";
    document.getElementById("stat-sharpe").textContent = fmtNum(data.avg_sharpe, 3);
    document.getElementById("stat-cagr").textContent = fmtPct((data.avg_cagr || 0) * 100);
    document.getElementById("stat-pos").textContent = fmtPct(data.pct_positive_cagr, 1);
  } catch (e) {
    console.error("market pulse failed", e);
  }
}

// ---------------------------------------------------------------------
// Strategy selector
// ---------------------------------------------------------------------
const VERDICT_LABEL = {
  recommended: "RECOMMENDED",
  conditional: "CONDITIONAL",
  not_recommended: "NOT REC.",
  insufficient_signal: "LOW DATA",
};

async function loadStrategies() {
  try {
    const data = await API.getStrategies();
    state.strategies = data.strategies;
    if (!state.strategy) {
      const rec = data.strategies.find((s) => s.recommended);
      state.strategy = rec ? rec.id : data.default_strategy;
    }
    renderStrategyBar();
  } catch (e) {
    console.error("strategy list failed", e);
  }
}

function renderStrategyBar() {
  const bar = document.getElementById("strategy-bar");
  bar.innerHTML = "";
  state.strategies.forEach((s) => {
    const div = document.createElement("div");
    div.className = "strategy-card" + (s.id === state.strategy ? " active" : "");
    const sharpe = s.aggregate.avg_sharpe;
    const sharpeClass = sharpe === null ? "" : sharpe >= 0 ? "pos" : "neg";
    div.innerHTML = `
      <span class="sv-badge ${s.verdict}">${VERDICT_LABEL[s.verdict] || s.verdict}</span>
      <span class="sc-name">${s.recommended ? '<span class="star">★</span>' : ""}${s.name_ja}</span>
      <span class="sc-desc">${s.description_ja}</span>
      <div class="sc-stats">
        <div>Sharpe<b class="${sharpeClass}">${fmtNum(sharpe, 3)}</b></div>
        <div>CAGR<b>${fmtPct(s.aggregate.avg_cagr_pct, 1)}</b></div>
        <div>勝率<b>${fmtNum(s.aggregate.avg_win_rate_pct, 1)}%</b></div>
      </div>
      <details class="sc-toggle info-disclosure">
        <summary>根拠・条件を見る</summary>
        <div class="info-disclosure-body sc-evidence">
          ${s.verdict_ja || ""}<br/>
          検証: <b>${s.aggregate.coverage}/${s.aggregate.sample_size}銘柄</b>で取引発生　
          想定保有: <b>${s.horizon_days}営業日</b>　損切<b class="neg">-${Math.round(s.stop_loss_pct * 100)}%</b>／利確<b class="pos">+${Math.round(s.take_profit_pct * 100)}%</b>目安
        </div>
      </details>`;
    div.addEventListener("click", (e) => {
      // Let the per-card "根拠・条件を見る" disclosure toggle open/close
      // without also switching the selected strategy underneath it.
      if (e.target.closest(".sc-toggle")) return;
      selectStrategy(s.id);
    });
    bar.appendChild(div);
  });
}

function selectStrategy(id) {
  if (state.strategy === id) return;
  state.strategy = id;
  renderStrategyBar();
  loadScreener();
  if (state.ticker) selectTicker(state.ticker);
}

// ---------------------------------------------------------------------
// Screener panel
// ---------------------------------------------------------------------
async function loadScreener() {
  try {
    const strategy = state.strategy || "macd_bullish_cross";
    const data = await API.getScreener(strategy, 25);
    const strat = state.strategies.find((s) => s.id === strategy);
    document.getElementById("screener-strategy-hint").textContent = `// ${strat ? strat.name_ja : strategy}`;
    const list = document.getElementById("screener-list");
    list.innerHTML = "";
    // Put today's active-signal (= "buy now" candidates under this strategy)
    // ahead of everything else, so the actionable picks aren't buried in a
    // confidence-only ranking the user has to scan through.
    const sortedRows = [...data.rows].sort((a, b) => {
      if (a.active_signal !== b.active_signal) return a.active_signal ? -1 : 1;
      return b.ai_confidence - a.ai_confidence;
    });
    // Show only the top picks by default — a full 25-row list makes this
    // column far taller than the rest of the page for little benefit, and
    // most users only care about the top few candidates. The rest stays
    // one click away instead of forcing everyone to scroll past it.
    const COLLAPSED_COUNT = 8;
    const makeRow = (row) => {
      const div = document.createElement("div");
      div.className = "sc-row" + (row.active_signal ? " buy-signal" : "");
      div.innerHTML = `
        <div class="sc-top">
          <div><span class="sc-ticker">${row.ticker}</span><span class="sc-name">${row.name}${row.active_signal ? '<span class="sc-buy-tag">本日 買い候補</span>' : ""}</span></div>
          <div class="sc-conf">${row.ai_confidence}%</div>
        </div>
        <div class="sc-bar-track"><div class="sc-bar-fill" style="width:${row.ai_confidence}%"></div></div>
        <div class="sc-meta">
          <span>Sharpe <b>${fmtNum(row.backtest.sharpe)}</b></span>
          <span>CAGR <b>${fmtPct(row.backtest.cagr, 1)}</b></span>
          <span>勝率 <b>${fmtNum(row.backtest.win_rate, 1)}%</b></span>
          <span>取引 <b>${row.backtest.n_trades ?? "--"}回</b></span>
        </div>`;
      div.addEventListener("click", () => selectTicker(row.ticker));
      return div;
    };
    sortedRows.slice(0, COLLAPSED_COUNT).forEach((row) => list.appendChild(makeRow(row)));
    if (sortedRows.length > COLLAPSED_COUNT) {
      const rest = sortedRows.slice(COLLAPSED_COUNT);
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "sc-more-btn";
      moreBtn.textContent = `もっと見る（+${rest.length}件）`;
      moreBtn.addEventListener("click", () => {
        rest.forEach((row) => list.insertBefore(makeRow(row), moreBtn));
        moreBtn.remove();
      });
      list.appendChild(moreBtn);
    }
    const updated = new Date(data.updated_at * 1000);
    document.getElementById("screener-updated").textContent =
      "updated " + updated.toLocaleTimeString("ja-JP", { hour12: false });

    if (!state.ticker && sortedRows.length) {
      // seed the watchlist with the top AI picks on first load (buy
      // candidates first, same order as the screener list above)
      state.watchlist = sortedRows.slice(0, 6).map((r) => r.ticker);
      renderWatchlistShell();
      refreshWatchlistQuotes();
      selectTicker(sortedRows[0].ticker);
    }
  } catch (e) {
    console.error("screener load failed", e);
  }
}

function renderWatchlistShell() {
  const wl = document.getElementById("watchlist");
  wl.innerHTML = "";
  state.watchlist.forEach((t) => {
    const div = document.createElement("div");
    div.className = "wl-item";
    div.id = "wl-" + t.replace(".", "_");
    div.innerHTML = `<span class="wl-ticker">${t}</span><span><span class="wl-price">--</span> <span class="wl-change">--</span></span>`;
    div.addEventListener("click", () => selectTicker(t));
    wl.appendChild(div);
  });
}

// ---------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------
let searchTimer = null;
const searchInput = document.getElementById("search");
const searchResults = document.getElementById("search-results");
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  searchTimer = setTimeout(async () => {
    if (!q) { searchResults.classList.remove("show"); return; }
    const data = await API.searchUniverse(q, 15);
    searchResults.innerHTML = "";
    data.results.forEach((t) => {
      const div = document.createElement("div");
      div.className = "search-item";
      div.textContent = `${t.ticker} — ${t.name} (${t.sector_33})`;
      div.addEventListener("click", () => {
        selectTicker(t.ticker);
        searchResults.classList.remove("show");
        searchInput.value = "";
      });
      searchResults.appendChild(div);
    });
    searchResults.classList.toggle("show", data.results.length > 0);
  }, 220);
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-wrap")) searchResults.classList.remove("show");
});

// ---------------------------------------------------------------------
// Chart time-range switch
// ---------------------------------------------------------------------
// Trading-day counts, not calendar days (the data is a daily OHLCV series
// with no non-trading-day gaps) — "1ヶ月" ≈ 21 trading days, etc.
const CHART_PERIOD_DAYS = { "1m": 21, "3m": 63, "6m": 126, "1y": 252, all: Infinity };

// Day-trading periods aren't a slice of the daily history at all — they map
// to a separate, finer-grained (minute/hour) dataset fetched on demand from
// API.getTickerIntraday(). See market_sim.py's synthetic_intraday_ohlcv.
const INTRADAY_PERIODS = { intraday_5m: "5m", intraday_1h: "1h" };

// Slices the full ticker-detail payload down to the tail window for the
// currently selected period, without any extra network request — the API
// already returns the full ~2-year history in one shot, so switching the
// displayed range is purely a client-side re-slice + redraw.
function sliceForPeriod(data, period) {
  const days = CHART_PERIOD_DAYS[period] ?? Infinity;
  const candles = data.candles;
  const n = candles.length;
  const start = Number.isFinite(days) ? Math.max(0, n - days) : 0;
  const slice = (arr) => arr.slice(start);
  return {
    candles: candles.slice(start),
    indicators: {
      rsi: slice(data.indicators.rsi),
      macd: slice(data.indicators.macd),
      macd_signal: slice(data.indicators.macd_signal),
      macd_hist: slice(data.indicators.macd_hist),
      sma20: slice(data.indicators.sma20),
      sma50: slice(data.indicators.sma50),
      bb_upper: slice(data.indicators.bb_upper),
      bb_lower: slice(data.indicators.bb_lower),
    },
  };
}

// Small per-session cache so repeatedly toggling between intraday periods
// (or resizing the window while one is active) doesn't refire a network
// request every time — the data is deterministic/seeded anyway.
const _intradayCache = {};

// Draws all 3 charts for `state.lastTickerDetail` at the currently selected
// `state.chartPeriod`. Entry/exit markers are matched to visible candles by
// date inside drawCandles, so passing the strategy's full (unsliced) signal
// list here is fine — any signal outside the visible window just won't
// find a matching candle index and is skipped automatically.
//
// Day-trading periods (intraday_5m / intraday_1h) are NOT a slice of this
// daily data — they fetch a separate minute/hour-resolution dataset. The
// daily strategy's entry/exit signals and stop/target guide lines aren't
// meaningful at that resolution, so they're omitted on intraday charts.
async function renderChartsForCurrentPeriod() {
  const data = state.lastTickerDetail;
  if (!data) return;
  const period = state.chartPeriod;

  const intradayInterval = INTRADAY_PERIODS[period];
  if (intradayInterval) {
    const cacheKey = `${data.ticker}:${intradayInterval}`;
    let idata = _intradayCache[cacheKey];
    if (!idata) {
      try {
        idata = await API.getTickerIntraday(data.ticker, intradayInterval);
        _intradayCache[cacheKey] = idata;
      } catch (e) {
        console.error("intraday fetch failed", e);
        return;
      }
    }
    // Guard against a race: the user may have switched ticker/period again
    // while this fetch was in flight.
    if (state.chartPeriod !== period || state.lastTickerDetail !== data) return;
    drawCandles(idata.candles, idata.indicators, null, null);
    drawRSI(idata.indicators.rsi);
    drawMACD(idata.indicators.macd, idata.indicators.macd_signal, idata.indicators.macd_hist);
    return;
  }

  const { candles, indicators } = sliceForPeriod(data, period);
  drawCandles(candles, indicators, data.strategy.signals, data.strategy);
  drawRSI(indicators.rsi);
  drawMACD(indicators.macd, indicators.macd_signal, indicators.macd_hist);
}

document.getElementById("chart-period-switch").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-period]");
  if (!btn) return;
  state.chartPeriod = btn.dataset.period;
  document
    .querySelectorAll("#chart-period-switch button")
    .forEach((b) => b.classList.toggle("active", b === btn));
  await renderChartsForCurrentPeriod();
});

// ---------------------------------------------------------------------
// Ticker detail + charts
// ---------------------------------------------------------------------
async function selectTicker(ticker) {
  state.ticker = ticker;
  document.getElementById("ticker-name").textContent = ticker;
  try {
    const strategy = state.strategy || "macd_bullish_cross";
    const data = await API.getTickerDetail(ticker, strategy);
    state.lastTickerDetail = data;
    document.getElementById("ticker-name").textContent = `${data.ticker}  ${data.name}`;
    document.getElementById("ticker-meta").textContent =
      `${data.sector || ""}  |  AIスコア ${data.score.total}  |  RSI ${data.score.rsi_value}  |  ${data.score.trend_up ? "上昇トレンド" : "下降/横ばい"}`;
    const last = data.candles[data.candles.length - 1];
    const prevForHeader = data.candles.length > 1 ? data.candles[data.candles.length - 2].c : last.c;
    const headerChangePct = prevForHeader ? ((last.c - prevForHeader) / prevForHeader) * 100 : 0;
    const priceEl = document.getElementById("ticker-price");
    priceEl.textContent = last.c.toLocaleString();
    priceEl.className = "ticker-price " + (headerChangePct >= 0 ? "up" : "down");
    renderStrategyResultBar(data);
    renderActionCallout(data, last.c);
    updateDataModeFooter(data.data_mode);

    if (!state.watchlist.includes(ticker)) {
      state.watchlist.unshift(ticker);
      state.watchlist = state.watchlist.slice(0, 8);
      renderWatchlistShell();
      refreshWatchlistQuotes();
    } else {
      // Already-fetched detail for a watchlist ticker is the freshest data
      // we have for it — reflect it immediately instead of waiting for the
      // next periodic refresh.
      const prevClose = data.candles.length > 1 ? data.candles[data.candles.length - 2].c : last.c;
      const changePct = prevClose ? ((last.c - prevClose) / prevClose) * 100 : 0;
      quoteState[ticker] = { price: last.c, change_pct: changePct, live: data.data_mode === "live" };
      updateQuoteDOM(ticker);
      renderMarquee();
    }

    await renderChartsForCurrentPeriod();
  } catch (e) {
    console.error("ticker load failed", e);
    document.getElementById("ticker-name").textContent = ticker;
    document.getElementById("ticker-meta").textContent = API.isStatic
      ? "この銘柄は静的デモ版の収録対象外です（AIスクリーナー / ウォッチリストの銘柄をお試しください）"
      : "銘柄データの取得に失敗しました";
  }
}

function renderStrategyResultBar(data) {
  const bar = document.getElementById("strategy-result-bar");
  const bt = data.strategy.backtest || {};
  const sharpeClass = bt.sharpe === null || bt.sharpe === undefined ? "" : bt.sharpe >= 0 ? "pos" : "neg";
  const activeBadge = data.strategy.active_signal
    ? '<span class="pos">● 本日シグナル点灯</span>'
    : '<span>シグナル待機中</span>';
  bar.innerHTML = `
    <span><b>${data.strategy.name_ja}</b> での検証結果 (この銘柄):</span>
    <span>取引回数 <b>${bt.n_trades ?? "--"}</b></span>
    <span>Sharpe <b class="${sharpeClass}">${fmtNum(bt.sharpe)}</b></span>
    <span>CAGR <b>${fmtPct(bt.cagr, 1)}</b></span>
    <span>勝率 <b>${fmtNum(bt.win_rate, 1)}%</b></span>
    <span>最大DD <b class="neg">${fmtNum(bt.max_drawdown, 1)}%</b></span>
    <span>Buy&amp;Hold比較 <b>${fmtPct(data.buy_and_hold_return_pct, 1)}</b></span>
    ${activeBadge}
  `;
}

// Beginner-facing "what do I do right now" banner: translates the raw
// active_signal flag + the strategy's stop-loss/take-profit/horizon_days
// config into a concrete price target and holding-period guideline.
function renderActionCallout(data, lastClose) {
  const el = document.getElementById("action-callout");
  const strat = data.strategy;
  if (strat.active_signal) {
    const sl = strat.stop_loss_pct, tp = strat.take_profit_pct, horizon = strat.horizon_days;
    const stopPrice = lastClose * (1 - sl);
    const targetPrice = lastClose * (1 + tp);
    el.className = "action-callout buy";
    el.innerHTML = `
      <span class="ac-title">🟢 本日「${strat.name_ja}」の買いシグナルが点灯中</span>
      <span>現在値 <b>¥${lastClose.toLocaleString()}</b></span>
      <span>利益確定の目安 <b class="pos">¥${Math.round(targetPrice).toLocaleString()}（+${Math.round(tp * 100)}%）</b></span>
      <span>損切りの目安 <b class="neg">¥${Math.round(stopPrice).toLocaleString()}（-${Math.round(sl * 100)}%）</b></span>
      <span>想定保有期間 <b>約${horizon}営業日</b>（短期スイングトレード想定、長期保有向けではありません）</span>`;
    el.style.display = "flex";
  } else {
    el.className = "action-callout wait";
    el.innerHTML = `<span class="ac-title">⏸ 現在シグナル待機中</span><span>「${strat.name_ja}」のエントリー条件をまだ満たしていません。チャート上の水色▲が過去のエントリーポイントです。</span>`;
    el.style.display = "flex";
  }
}

function drawCandles(candles, indicators, signals, strategy) {
  const canvas = document.getElementById("candles");
  const { ctx, w, h } = setupHiDPICanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const n = candles.length;
  const padL = 44, padR = 10, padT = 10, padB = 16;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const lastClose = candles.length ? candles[candles.length - 1].c : null;

  // If today's signal is active, compute the beginner-facing take-profit /
  // stop-loss guide prices now so the y-axis range below includes them
  // (otherwise a tight stop/target could land outside the visible chart).
  let targetPrice = null, stopPrice = null;
  if (strategy && strategy.active_signal && lastClose !== null) {
    targetPrice = lastClose * (1 + (strategy.take_profit_pct || 0));
    stopPrice = lastClose * (1 - (strategy.stop_loss_pct || 0));
  }

  let lo = Infinity, hi = -Infinity;
  candles.forEach((c) => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });
  [indicators.bb_upper, indicators.bb_lower, indicators.sma20, indicators.sma50].forEach((arr) => {
    arr.forEach((v) => { if (v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
  });
  if (targetPrice !== null) { hi = Math.max(hi, targetPrice); lo = Math.min(lo, stopPrice); }
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;

  const x = (i) => padL + (plotW * i) / Math.max(1, n - 1);
  const y = (v) => padT + plotH - ((v - lo) / (hi - lo)) * plotH;

  // grid
  ctx.strokeStyle = "rgba(46,243,255,0.08)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const gy = padT + (plotH * i) / 4;
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(w - padR, gy); ctx.stroke();
    const val = hi - ((hi - lo) * i) / 4;
    ctx.fillStyle = "rgba(92,147,160,0.8)";
    ctx.font = "10px sans-serif";
    ctx.fillText(Math.round(val).toLocaleString(), 2, gy + 3);
  }

  // bollinger band fill
  ctx.beginPath();
  indicators.bb_upper.forEach((v, i) => { if (v !== null) { const px = x(i), py = y(v); i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py); } });
  for (let i = n - 1; i >= 0; i--) {
    const v = indicators.bb_lower[i];
    if (v !== null) ctx.lineTo(x(i), y(v));
  }
  ctx.closePath();
  ctx.fillStyle = "rgba(46,243,255,0.05)";
  ctx.fill();

  // candles
  const cw = Math.max(1.5, (plotW / n) * 0.6);
  candles.forEach((c, i) => {
    const px = x(i);
    const up = c.c >= c.o;
    ctx.strokeStyle = up ? "#35ffb0" : "#ff4d5e";
    ctx.fillStyle = up ? "#35ffb0" : "#ff4d5e";
    ctx.beginPath();
    ctx.moveTo(px, y(c.h));
    ctx.lineTo(px, y(c.l));
    ctx.stroke();
    const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
    ctx.fillRect(px - cw / 2, top, cw, Math.max(1, bot - top));
  });

  // overlays: sma20, sma50
  drawLine(ctx, indicators.sma20, x, y, "#ffb224", 1.4);
  drawLine(ctx, indicators.sma50, x, y, "#9d7bff", 1.4);

  // strategy entry/exit markers, labeled in plain Japanese for beginners
  // ("買い" / "利確" / "損切") as long as there aren't so many that labels
  // would just overlap into noise.
  if (signals) {
    const dateIndex = {};
    candles.forEach((c, i) => { dateIndex[c.t] = i; });
    const entries = signals.entries || [];
    const exits = signals.exits || [];
    const labelEntries = entries.length <= 25;
    const labelExits = exits.length <= 25;

    entries.forEach((t) => {
      const i = dateIndex[t];
      if (i === undefined) return;
      const px = x(i), py = y(candles[i].l);
      ctx.beginPath();
      ctx.moveTo(px, py + 14);
      ctx.lineTo(px - 5, py + 22);
      ctx.lineTo(px + 5, py + 22);
      ctx.closePath();
      ctx.fillStyle = "#2ef3ff";
      ctx.shadowColor = "#2ef3ff";
      ctx.shadowBlur = 6;
      ctx.fill();
      ctx.shadowBlur = 0;
      if (labelEntries) {
        ctx.font = "9px sans-serif";
        ctx.fillStyle = "#2ef3ff";
        ctx.textAlign = "center";
        ctx.fillText("買い", px, py + 33);
        ctx.textAlign = "left";
      }
    });

    exits.forEach((ex) => {
      const i = dateIndex[ex.t];
      if (i === undefined) return;
      const px = x(i), py = y(candles[i].h);
      ctx.beginPath();
      ctx.arc(px, py - 10, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = ex.win ? "#35ffb0" : "#ff4d5e";
      ctx.fill();
      if (labelExits) {
        ctx.font = "9px sans-serif";
        ctx.fillStyle = ex.win ? "#35ffb0" : "#ff4d5e";
        ctx.textAlign = "center";
        ctx.fillText(ex.win ? "利確" : "損切", px, py - 18);
        ctx.textAlign = "left";
      }
    });
  }

  // "what to do right now" guide lines: current price always; take-profit /
  // stop-loss targets only when a signal is actively live today.
  function guideLine(price, color, label, dash) {
    const py = y(price);
    ctx.save();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(w - padR, py);
    ctx.stroke();
    ctx.restore();
    ctx.font = "10px sans-serif";
    ctx.fillStyle = color;
    ctx.textAlign = "right";
    ctx.fillText(label, w - padR - 2, py - 3);
    ctx.textAlign = "left";
  }
  if (targetPrice !== null) {
    guideLine(targetPrice, "#35ffb0", `利確目安 ¥${Math.round(targetPrice).toLocaleString()}`, [5, 3]);
    guideLine(stopPrice, "#ff4d5e", `損切目安 ¥${Math.round(stopPrice).toLocaleString()}`, [5, 3]);
  }
  if (lastClose !== null) {
    guideLine(lastClose, "rgba(214,246,255,0.55)", `現在値 ¥${lastClose.toLocaleString()}`, [2, 3]);
  }

  // legend
  ctx.font = "11px sans-serif";
  ctx.fillStyle = "#ffb224"; ctx.fillText("SMA20", padL, 12);
  ctx.fillStyle = "#9d7bff"; ctx.fillText("SMA50", padL + 56, 12);
  ctx.fillStyle = "#2ef3ff"; ctx.fillText("Bollinger", padL + 112, 12);
}

function drawLine(ctx, arr, x, y, color, width) {
  ctx.beginPath();
  let started = false;
  arr.forEach((v, i) => {
    if (v === null) return;
    const px = x(i), py = y(v);
    if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function drawRSI(rsiArr) {
  const canvas = document.getElementById("rsi-chart");
  const { ctx, w, h } = setupHiDPICanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const padL = 44, padR = 10, padT = 10, padB = 6;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const n = rsiArr.length;
  const x = (i) => padL + (plotW * i) / Math.max(1, n - 1);
  const y = (v) => padT + plotH - (v / 100) * plotH;

  [30, 50, 70].forEach((lvl) => {
    ctx.beginPath();
    ctx.moveTo(padL, y(lvl));
    ctx.lineTo(w - padR, y(lvl));
    ctx.strokeStyle = lvl === 50 ? "rgba(255,255,255,0.1)" : "rgba(255,178,36,0.25)";
    ctx.stroke();
  });
  drawLine(ctx, rsiArr, x, y, "#2ef3ff", 1.5);
  ctx.fillStyle = "#5c93a0"; ctx.font = "10px sans-serif";
  ctx.fillText("RSI(14)", 2, 12);
}

function drawMACD(macdArr, signalArr, histArr) {
  const canvas = document.getElementById("macd-chart");
  const { ctx, w, h } = setupHiDPICanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const padL = 44, padR = 10, padT = 10, padB = 6;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const n = macdArr.length;

  let lo = 0, hi = 0;
  [macdArr, signalArr, histArr].forEach((arr) => arr.forEach((v) => { if (v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }));
  const range = Math.max(Math.abs(lo), Math.abs(hi)) || 1;
  lo = -range; hi = range;

  const x = (i) => padL + (plotW * i) / Math.max(1, n - 1);
  const y = (v) => padT + plotH - ((v - lo) / (hi - lo)) * plotH;
  const zero = y(0);

  ctx.strokeStyle = "rgba(255,255,255,0.1)";
  ctx.beginPath(); ctx.moveTo(padL, zero); ctx.lineTo(w - padR, zero); ctx.stroke();

  const bw = Math.max(1, (plotW / n) * 0.6);
  histArr.forEach((v, i) => {
    if (v === null) return;
    const px = x(i);
    ctx.fillStyle = v >= 0 ? "rgba(53,255,176,0.6)" : "rgba(255,77,94,0.6)";
    const top = Math.min(zero, y(v)), hgt = Math.abs(zero - y(v));
    ctx.fillRect(px - bw / 2, top, bw, Math.max(1, hgt));
  });
  drawLine(ctx, macdArr, x, y, "#2ef3ff", 1.3);
  drawLine(ctx, signalArr, x, y, "#ffb224", 1.3);
  ctx.fillStyle = "#5c93a0"; ctx.font = "10px sans-serif";
  ctx.fillText("MACD(12,26,9)", 2, 12);
}

// ---------------------------------------------------------------------
// Watchlist / marquee prices — real data only, refreshed occasionally.
// ---------------------------------------------------------------------
// This used to be a per-second simulated "tick" feed (random-walk jitter,
// identical in spirit whether backed by a fake WebSocket or a client-side
// timer) that kept the watchlist animating continuously, with no regard
// for whether the real market was even open — on a weekend with the Tokyo
// Stock Exchange closed, prices still looked like they were moving live.
// That was misleading: it is now replaced with the latest *actually
// fetched* daily close (real Yahoo Finance data when reachable, the
// static build's simulated close otherwise — see data_mode on the
// ticker-detail payload), refreshed every few minutes rather than
// animated every second.
const quoteState = {};

async function refreshWatchlistQuotes() {
  const pill = document.getElementById("conn-status");
  if (!state.watchlist.length) return;
  pill.textContent = "更新中…";
  const strategy = state.strategy || "macd_bullish_cross";
  await Promise.all(
    state.watchlist.map(async (ticker) => {
      try {
        // Reuse the currently-selected ticker's already-fetched detail
        // instead of fetching it again.
        const data =
          ticker === state.ticker && state.lastTickerDetail
            ? state.lastTickerDetail
            : await API.getTickerDetail(ticker, strategy);
        const candles = data.candles;
        if (!candles || !candles.length) return;
        const last = candles[candles.length - 1];
        const prev = candles.length > 1 ? candles[candles.length - 2] : last;
        const changePct = prev.c ? ((last.c - prev.c) / prev.c) * 100 : 0;
        quoteState[ticker] = { price: last.c, change_pct: changePct, live: data.data_mode === "live" };
        updateQuoteDOM(ticker);
      } catch (e) {
        // leave whatever was last shown for this ticker
      }
    })
  );
  const anyLive = Object.values(quoteState).some((q) => q.live);
  const stamp = new Date().toLocaleTimeString("ja-JP", { hour12: false });
  pill.textContent = (anyLive ? "LIVE DAILY CLOSE" : "SIMULATED DAILY CLOSE") + " · " + stamp;
  pill.classList.add("ok");
  renderMarquee();
}

function updateQuoteDOM(ticker) {
  const q = quoteState[ticker];
  if (!q) return;
  const row = document.getElementById("wl-" + ticker.replace(".", "_"));
  if (row) {
    const up = q.change_pct >= 0;
    row.querySelector(".wl-price").textContent = q.price.toLocaleString();
    const chg = row.querySelector(".wl-change");
    chg.textContent = fmtPct(q.change_pct);
    chg.className = "wl-change " + (up ? "up" : "down");
  }
}

function renderMarquee() {
  const el = document.getElementById("marquee");
  const parts = state.watchlist
    .filter((t) => quoteState[t])
    .map((t) => {
      const q = quoteState[t];
      const up = q.change_pct >= 0;
      return `<span>${t} <b>${q.price.toLocaleString()}</b> <span class="${up ? "up" : "down"}">${fmtPct(q.change_pct)}</span></span>`;
    });
  el.innerHTML = parts.join("");
}

// Refresh every few minutes rather than per-second: the underlying data is
// a daily close, so there is nothing new most of the time anyway — this
// just picks up a real quote if an earlier attempt failed, or the next
// trading day's close once one exists.
setInterval(refreshWatchlistQuotes, 180000);

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------
// Redraw every canvas from already-fetched data (never re-fetch from the
// network on resize — that both wastes requests while the user is actively
// dragging the window edge, and previously amplified a canvas-sizing bug
// into runaway layout breakage on every resize tick). Debounced so a drag
// resize triggers one redraw after it settles rather than dozens mid-drag.
let resizeTimer = null;
function redrawAll() {
  if (state.lastPulseScore !== null) drawGauge(state.lastPulseScore);
  renderChartsForCurrentPeriod();
}
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawAll, 120);
});

async function boot() {
  loadMarketPulse();
  await loadStrategies();
  await loadScreener();
  setInterval(loadMarketPulse, 30000);
  setInterval(loadStrategies, 60000);
  setInterval(loadScreener, 60000);
}
boot();
