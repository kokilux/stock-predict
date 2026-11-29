// J.A.R.V.I.S. stock-predict dashboard frontend.
// No external libraries: every chart/gauge below is hand-drawn on <canvas>
// so the dashboard has zero CDN dependencies.

const state = {
  ticker: null,
  watchlist: [],
  ws: null,
  lastTickerDetail: null,
};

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
    const res = await fetch("/api/market/pulse");
    const data = await res.json();
    const score = Math.max(0, Math.min(100, (data.avg_sharpe || 0) * 100 + 40));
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
// Screener panel
// ---------------------------------------------------------------------
async function loadScreener() {
  try {
    const res = await fetch("/api/screener?limit=25");
    const data = await res.json();
    const list = document.getElementById("screener-list");
    list.innerHTML = "";
    data.rows.forEach((row) => {
      const div = document.createElement("div");
      div.className = "sc-row";
      div.innerHTML = `
        <div class="sc-top">
          <div><span class="sc-ticker">${row.ticker}</span><span class="sc-name">${row.name}</span></div>
          <div class="sc-conf">${row.ai_confidence}%</div>
        </div>
        <div class="sc-bar-track"><div class="sc-bar-fill" style="width:${row.ai_confidence}%"></div></div>
        <div class="sc-meta">
          <span>Sharpe <b>${fmtNum(row.backtest.sharpe)}</b></span>
          <span>CAGR <b>${fmtPct(row.backtest.cagr, 1)}</b></span>
          <span>勝率 <b>${fmtNum(row.backtest.win_rate, 1)}%</b></span>
        </div>`;
      div.addEventListener("click", () => selectTicker(row.ticker));
      list.appendChild(div);
    });
    const updated = new Date(data.updated_at * 1000);
    document.getElementById("screener-updated").textContent =
      "updated " + updated.toLocaleTimeString("ja-JP", { hour12: false });

    if (!state.ticker && data.rows.length) {
      // seed the watchlist with the top AI picks on first load
      state.watchlist = data.rows.slice(0, 6).map((r) => r.ticker);
      renderWatchlistShell();
      connectWS();
      selectTicker(data.rows[0].ticker);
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
    const res = await fetch("/api/universe/search?q=" + encodeURIComponent(q));
    const data = await res.json();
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
// Ticker detail + charts
// ---------------------------------------------------------------------
async function selectTicker(ticker) {
  state.ticker = ticker;
  document.getElementById("ticker-name").textContent = ticker;
  try {
    const res = await fetch("/api/ticker/" + encodeURIComponent(ticker));
    const data = await res.json();
    state.lastTickerDetail = data;
    document.getElementById("ticker-name").textContent = `${data.ticker}  ${data.name}`;
    document.getElementById("ticker-meta").textContent =
      `${data.sector || ""}  |  AIスコア ${data.score.total}  |  RSI ${data.score.rsi_value}  |  ${data.score.trend_up ? "上昇トレンド" : "下降/横ばい"}`;
    const last = data.candles[data.candles.length - 1];
    document.getElementById("ticker-price").textContent = last.c.toLocaleString();

    if (!state.watchlist.includes(ticker)) {
      state.watchlist.unshift(ticker);
      state.watchlist = state.watchlist.slice(0, 8);
      renderWatchlistShell();
      sendWatchlist();
    }

    drawCandles(data.candles, data.indicators);
    drawRSI(data.indicators.rsi);
    drawMACD(data.indicators.macd, data.indicators.macd_signal, data.indicators.macd_hist);
  } catch (e) {
    console.error("ticker load failed", e);
  }
}

function drawCandles(candles, indicators) {
  const canvas = document.getElementById("candles");
  const { ctx, w, h } = setupHiDPICanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const n = candles.length;
  const padL = 44, padR = 10, padT = 10, padB = 16;
  const plotW = w - padL - padR, plotH = h - padT - padB;

  let lo = Infinity, hi = -Infinity;
  candles.forEach((c) => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });
  [indicators.bb_upper, indicators.bb_lower, indicators.sma20, indicators.sma50].forEach((arr) => {
    arr.forEach((v) => { if (v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
  });
  const pad = (hi - lo) * 0.05;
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
// WebSocket live tick feed (simulated)
// ---------------------------------------------------------------------
function connectWS() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/ticks`);
  state.ws = ws;
  const pill = document.getElementById("conn-status");

  ws.addEventListener("open", () => {
    pill.textContent = "LIVE SIM FEED";
    pill.classList.add("ok");
    sendWatchlist();
  });
  ws.addEventListener("close", () => {
    pill.textContent = "RECONNECTING";
    pill.classList.remove("ok");
    setTimeout(connectWS, 2000);
  });
  ws.addEventListener("message", (ev) => {
    const data = JSON.parse(ev.data);
    updateTicks(data.ticks);
  });
}

function sendWatchlist() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ tickers: state.watchlist }));
  }
}

const marqueeState = {};
function updateTicks(ticks) {
  ticks.forEach((tick) => {
    marqueeState[tick.ticker] = tick;
    const row = document.getElementById("wl-" + tick.ticker.replace(".", "_"));
    if (row) {
      const up = tick.change_pct >= 0;
      row.querySelector(".wl-price").textContent = tick.price.toLocaleString();
      const chg = row.querySelector(".wl-change");
      chg.textContent = fmtPct(tick.change_pct);
      chg.className = "wl-change " + (up ? "up" : "down");
    }
    if (state.ticker === tick.ticker) {
      const priceEl = document.getElementById("ticker-price");
      priceEl.textContent = tick.price.toLocaleString();
      priceEl.className = "ticker-price " + (tick.change_pct >= 0 ? "up" : "down");
    }
  });
  renderMarquee();
}

function renderMarquee() {
  const el = document.getElementById("marquee");
  const parts = Object.entries(marqueeState).map(([t, tick]) => {
    const up = tick.change_pct >= 0;
    return `<span>${t} <b>${tick.price.toLocaleString()}</b> <span class="${up ? "up" : "down"}">${fmtPct(tick.change_pct)}</span></span>`;
  });
  el.innerHTML = parts.join("") || parts.join("");
}

// ---------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------
window.addEventListener("resize", () => {
  if (state.lastTickerDetail) {
    drawCandles(state.lastTickerDetail.candles, state.lastTickerDetail.indicators);
    drawRSI(state.lastTickerDetail.indicators.rsi);
    drawMACD(state.lastTickerDetail.indicators.macd, state.lastTickerDetail.indicators.macd_signal, state.lastTickerDetail.indicators.macd_hist);
  }
  loadMarketPulse();
});

loadMarketPulse();
loadScreener();
setInterval(loadMarketPulse, 30000);
setInterval(loadScreener, 45000);
