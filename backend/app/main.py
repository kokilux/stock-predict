"""FastAPI backend for the J.A.R.V.I.S.-style day-trading dashboard.

This used to generate its own synthetic OHLCV (see the now-removed
market_sim.py) because this sandbox's outbound network is restricted and
cannot reach Yahoo Finance. It is now a thin read-only proxy onto the same
Supabase cache that the deployed dashboard (docs/, web/) reads directly
from the browser: a daily scheduled job (vercel-api/api/cron-refresh.js,
which *does* run somewhere with real internet access — Vercel) fills that
cache with REAL Yahoo Finance daily OHLCV for a ~220-ticker sample of the
Tokyo Stock Exchange Prime market, computes indicators/scores/strategy
backtests from it, and this backend just serves it back out over the same
REST shape the frontend already expects.

Practical consequence: these endpoints need outbound access to Supabase to
return anything. In this sandbox (allow-listed to github/npm/pypi only)
they will fail the same way the old synthetic data never did — that's
expected, not a bug; this backend is for local/CI development against a
real network, not for running inside this sandbox.

Note: frontend/api.js fetches the Supabase cache directly from the browser
now (same code path on GitHub Pages, the unified Vercel deployment, and
here), so when this backend serves frontend/ at "/", the UI does not
actually call the /api/... routes below — they're kept as a real (not
synthetic) HTTP API for any other consumer that wants one.
"""
from __future__ import annotations

import os
import time
from typing import Optional

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend"

app = FastAPI(title="Stock-Predict JARVIS Dashboard")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

DEFAULT_STRATEGY = "macd_bullish_cross"

# Public (RLS read-only) Supabase project backing this app's real-data cache
# — see vercel-api/README.md and the stock_predict_real_data_cache
# migration. The anon key only grants the `select` policies declared on
# the stock_predict_*_cache tables, so it's fine as a baked-in default;
# override via env vars if pointing at a different project.
SUPABASE_URL = os.environ.get("SUPABASE_URL", "https://osmmxfmzufaibuzlxhcq.supabase.co").rstrip("/")
SUPABASE_ANON_KEY = os.environ.get(
    "SUPABASE_ANON_KEY",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9zbW14Zm16dWZhaWJ1emx4aGNxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NjI0NDUsImV4cCI6MjExMTUzODQ0NX0.tr1dKBWcI7HVV7XKqoLAHeBkNBGKu421NwsqP1fdYdA",
)


async def _supabase_select_one(table: str, query: str) -> Optional[dict]:
    url = f"{SUPABASE_URL}/rest/v1/{table}?{query}"
    headers = {"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {SUPABASE_ANON_KEY}"}
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(url, headers=headers)
    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail=f"supabase fetch failed for {table}: HTTP {resp.status_code}")
    rows = resp.json()
    return rows[0] if rows else None


# ---------------------------------------------------------------------------
# REST API — all real data, read-only, proxied from the Supabase cache.
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health():
    return {"status": "ok", "data_mode": "real-cached", "time": time.time()}


@app.get("/api/market/pulse")
async def api_market_pulse():
    row = await _supabase_select_one("stock_predict_market_pulse_cache", "id=eq.1&select=payload")
    if row is None:
        raise HTTPException(status_code=503, detail="market pulse cache is empty (has the daily refresh run yet?)")
    return row["payload"]


@app.get("/api/strategies")
async def api_strategies():
    row = await _supabase_select_one("stock_predict_strategies_cache", "id=eq.1&select=payload")
    if row is None:
        raise HTTPException(status_code=503, detail="strategies cache is empty (has the daily refresh run yet?)")
    return row["payload"]


@app.get("/api/screener")
async def api_screener(strategy: str = DEFAULT_STRATEGY, limit: int = 30):
    row = await _supabase_select_one(
        "stock_predict_screener_cache", f"strategy_id=eq.{strategy}&select=payload"
    )
    if row is None:
        raise HTTPException(status_code=404, detail=f"unknown strategy or empty cache: '{strategy}'")
    payload = row["payload"]
    return {"updated_at": payload["updated_at"], "strategy": strategy, "rows": payload["rows"][:limit]}


@app.get("/api/universe/search")
async def api_universe_search(q: str = "", limit: int = 15):
    row = await _supabase_select_one("stock_predict_universe_cache", "id=eq.1&select=payload")
    results = (row["payload"]["results"] if row else [])
    qq = q.strip().lower()
    if qq:
        results = [t for t in results if qq in t["ticker"].lower() or qq in t["name"].lower() or qq in t["code"]]
    return {"results": results[:limit]}


@app.get("/api/ticker/{ticker}")
async def api_ticker_detail(ticker: str, strategy: str = DEFAULT_STRATEGY):
    row = await _supabase_select_one(
        "stock_predict_ticker_cache", f"ticker=eq.{ticker}&select=payload"
    )
    if row is None:
        raise HTTPException(status_code=404, detail=f"no cached data for ticker '{ticker}'")
    data = row["payload"]
    strat = data["strategies"].get(strategy) or data["strategies"][data["default_strategy"]]
    return {
        "ticker": data["ticker"],
        "name": data["name"],
        "sector": data["sector"],
        "candles": data["candles"],
        "indicators": data["indicators"],
        "score": data["score"],
        "buy_and_hold_return_pct": data["buy_and_hold_return_pct"],
        "data_mode": "cached-real",
        "strategy": {
            "id": strategy,
            "name_ja": strat["name_ja"],
            "backtest": strat["backtest"],
            "signals": strat["signals"],
            "active_signal": strat["active_signal"],
            "stop_loss_pct": strat["stop_loss_pct"],
            "take_profit_pct": strat["take_profit_pct"],
            "horizon_days": strat["horizon_days"],
        },
    }


# ---------------------------------------------------------------------------
# Static frontend (mounted last so it never shadows the /api routes)
# ---------------------------------------------------------------------------
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
