"""FastAPI backend for the J.A.R.V.I.S.-style day-trading dashboard.

Endpoints are intentionally small and typed so the frontend HUD can poll /
stream them cheaply. See module docstrings in market_sim.py for why prices
are simulated rather than fetched live from Yahoo Finance in this sandbox.
"""
from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from typing import Dict, List

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .backtest_store import get_metrics, market_pulse
from .indicators import bollinger_bands, macd, rsi, sma
from .market_sim import next_tick, synthetic_ohlcv
from .scoring import score_stock
from .universe import load_prime_universe, ticker_lookup

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("jarvis-dashboard")

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend"

app = FastAPI(title="Stock-Predict JARVIS Dashboard")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# In-memory, periodically refreshed "AI screener" ranking cache.
# ---------------------------------------------------------------------------
_SCREENER_CACHE: Dict[str, dict] = {"updated_at": 0, "rows": []}
_SCREENER_SAMPLE_SIZE = 250  # keep the demo snappy; see IMPROVEMENTS.md
_REFRESH_INTERVAL_SEC = 45


def _build_screener_rows() -> List[dict]:
    universe = load_prime_universe()
    # Bias the sample towards names that already have real backtest history
    # so the dashboard's "top picks" correspond to real repo data.
    sample = universe[:_SCREENER_SAMPLE_SIZE]
    rows = []
    for info in sample:
        ticker = info["ticker"]
        bt = get_metrics(ticker)
        if bt is None:
            continue
        df = synthetic_ohlcv(ticker)
        score = score_stock(df)
        last_close = float(df["Close"].iloc[-1])
        prev_close = float(df["Close"].iloc[-2])
        change_pct = (last_close - prev_close) / prev_close * 100

        sharpe = bt.get("sharpe") or 0.0
        sharpe_norm = max(0.0, min(1.0, (sharpe + 1) / 3))  # roughly map [-1,2] -> [0,1]
        momentum_norm = max(0.0, min(1.0, score.total / 10.0))
        ai_confidence = round(100 * (0.55 * momentum_norm + 0.45 * sharpe_norm), 1)

        rows.append(
            {
                "ticker": ticker,
                "name": info["name"],
                "sector": info["sector_33"],
                "price": round(last_close, 1),
                "change_pct": round(change_pct, 2),
                "score": round(score.total, 2),
                "rsi": round(score.rsi_value, 1),
                "trend_up": score.trend_up,
                "ai_confidence": ai_confidence,
                "backtest": {
                    "sharpe": round(bt.get("sharpe", 0.0), 3),
                    "cagr": round(bt.get("cagr", 0.0) * 100, 2),
                    "win_rate": round(bt.get("win_rate", 0.0) * 100, 1),
                    "max_drawdown": round(bt.get("max_drawdown", 0.0) * 100, 1),
                    "n_trades": bt.get("n_trades", 0),
                },
            }
        )
    rows.sort(key=lambda r: r["ai_confidence"], reverse=True)
    return rows


async def _refresh_loop():
    while True:
        try:
            rows = await asyncio.to_thread(_build_screener_rows)
            _SCREENER_CACHE["rows"] = rows
            _SCREENER_CACHE["updated_at"] = time.time()
            logger.info("screener cache refreshed: %d rows", len(rows))
        except Exception:
            logger.exception("screener refresh failed")
        await asyncio.sleep(_REFRESH_INTERVAL_SEC)


@app.on_event("startup")
async def _on_startup():
    rows = await asyncio.to_thread(_build_screener_rows)
    _SCREENER_CACHE["rows"] = rows
    _SCREENER_CACHE["updated_at"] = time.time()
    asyncio.create_task(_refresh_loop())


# ---------------------------------------------------------------------------
# REST API
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health():
    return {"status": "ok", "data_mode": "simulated", "time": time.time()}


@app.get("/api/market/pulse")
def api_market_pulse():
    pulse = market_pulse()
    avg_sharpe = pulse["avg_sharpe"]
    if avg_sharpe != avg_sharpe:  # NaN check
        regime = "UNKNOWN"
    elif avg_sharpe > 0.35:
        regime = "RISK-ON"
    elif avg_sharpe < 0.1:
        regime = "RISK-OFF"
    else:
        regime = "NEUTRAL"
    return {**pulse, "regime": regime, "updated_at": _SCREENER_CACHE["updated_at"]}


@app.get("/api/screener")
def api_screener(limit: int = 30):
    rows = _SCREENER_CACHE["rows"][:limit]
    return {"updated_at": _SCREENER_CACHE["updated_at"], "rows": rows}


@app.get("/api/universe/search")
def api_universe_search(q: str = "", limit: int = 15):
    q = q.strip().lower()
    universe = load_prime_universe()
    if not q:
        results = universe[:limit]
    else:
        results = [
            t
            for t in universe
            if q in t["ticker"].lower() or q in t["name"].lower() or q in t["code"]
        ][:limit]
    return {"results": results}


@app.get("/api/ticker/{ticker}")
def api_ticker_detail(ticker: str):
    info = ticker_lookup().get(ticker)
    df = synthetic_ohlcv(ticker)
    score = score_stock(df)
    bt = get_metrics(ticker)

    rsi_series = rsi(df["Close"]).fillna(50)
    macd_line, signal_line, hist = macd(df["Close"])
    mid, upper, lower = bollinger_bands(df["Close"])
    sma20 = sma(df["Close"], 20)
    sma50 = sma(df["Close"], 50)

    candles = [
        {
            "t": idx.strftime("%Y-%m-%d"),
            "o": round(float(row.Open), 1),
            "h": round(float(row.High), 1),
            "l": round(float(row.Low), 1),
            "c": round(float(row.Close), 1),
            "v": int(row.Volume),
        }
        for idx, row in df.iterrows()
    ]

    def series(s):
        return [None if v != v else round(float(v), 2) for v in s]

    return {
        "ticker": ticker,
        "name": info["name"] if info else ticker,
        "sector": info["sector_33"] if info else "",
        "candles": candles,
        "indicators": {
            "rsi": series(rsi_series),
            "macd": series(macd_line),
            "macd_signal": series(signal_line),
            "macd_hist": series(hist),
            "sma20": series(sma20),
            "sma50": series(sma50),
            "bb_upper": series(upper),
            "bb_lower": series(lower),
        },
        "score": {
            "total": round(score.total, 2),
            "momentum_5d": score.momentum_5d,
            "momentum_20d": score.momentum_20d,
            "trend": score.trend,
            "volatility_penalty": round(score.volatility_penalty, 2),
            "rsi_score": score.rsi_score,
            "volume_spike_score": round(score.volume_spike_score, 2),
            "rsi_value": round(score.rsi_value, 1),
            "trend_up": score.trend_up,
        },
        "backtest": bt,
        "data_mode": "simulated",
    }


# ---------------------------------------------------------------------------
# WebSocket: live (simulated) tick feed for a watchlist
# ---------------------------------------------------------------------------
class _Sub(BaseModel):
    tickers: List[str]


@app.websocket("/ws/ticks")
async def ws_ticks(websocket: WebSocket):
    await websocket.accept()
    last_prices: Dict[str, float] = {}
    watch: List[str] = []
    try:
        while True:
            try:
                msg = await asyncio.wait_for(websocket.receive_json(), timeout=0.01)
                watch = msg.get("tickers", [])[:12]
                for t in watch:
                    if t not in last_prices:
                        df = synthetic_ohlcv(t)
                        last_prices[t] = float(df["Close"].iloc[-1])
            except asyncio.TimeoutError:
                pass

            payload = []
            for t in watch:
                base = last_prices.get(t, 1000.0)
                tick = next_tick(t, base, hash(t) % 100000)
                last_prices[t] = tick["price"]
                payload.append(
                    {"ticker": t, "price": round(tick["price"], 1), "change_pct": round(tick["change_pct"] * 100, 3)}
                )
            if payload:
                await websocket.send_json({"ticks": payload, "ts": time.time()})
            await asyncio.sleep(1.0)
    except WebSocketDisconnect:
        logger.info("ws client disconnected")


# ---------------------------------------------------------------------------
# Static frontend (mounted last so it never shadows the /api or /ws routes)
# ---------------------------------------------------------------------------
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
