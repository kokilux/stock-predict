"""FastAPI backend for the J.A.R.V.I.S.-style day-trading dashboard.

Endpoints are intentionally small and typed so the frontend HUD can poll /
stream them cheaply. See module docstrings in market_sim.py for why prices
are simulated rather than fetched live from Yahoo Finance in this sandbox,
and STRATEGIES.md for how the per-strategy backtest comparison below was
used to decide which strategies get a "recommended" badge.
"""
from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from typing import Dict, List

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .backtest import BacktestConfig, buy_and_hold_return, run_signal_backtest
from .backtest_store import get_metrics, market_pulse
from .indicators import bollinger_bands, macd, rsi, sma
from .market_sim import INTRADAY_PRESETS, next_tick, synthetic_intraday_ohlcv, synthetic_ohlcv
from .scoring import score_stock
from .strategies import STRATEGIES, build_indicator_frame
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

N_DAYS = 500  # ~2 trading years; long enough for a meaningful per-strategy backtest
DEFAULT_STRATEGY = "macd_bullish_cross"  # see STRATEGIES.md

# ---------------------------------------------------------------------------
# In-memory, periodically refreshed multi-strategy screener cache.
# ---------------------------------------------------------------------------
_CACHE: Dict[str, dict] = {"updated_at": 0, "strategies": {}}
_SCREENER_SAMPLE_SIZE = 220  # keep the demo snappy; full-universe numbers live in STRATEGIES.md
_REFRESH_INTERVAL_SEC = 60
_MIN_TRADES_FOR_AGGREGATE = 3


def _verdict_for(avg_sharpe: float, coverage_ratio: float) -> str:
    if coverage_ratio < 0.3:
        return "insufficient_signal"
    if avg_sharpe != avg_sharpe:  # NaN
        return "insufficient_signal"
    if avg_sharpe > 0.2:
        return "recommended"
    if avg_sharpe > 0:
        return "conditional"
    return "not_recommended"


_VERDICT_JA = {
    "recommended": "推奨: 十分なカバレッジとプラスのリスク調整後リターン",
    "conditional": "条件付き: リスク調整後リターンはプラスだが発火頻度が低い",
    "not_recommended": "非推奨: 現行パラメータでは平均シャープレシオがマイナス",
    "insufficient_signal": "判定不能: シグナル発生銘柄数が少なすぎる",
}


def _build_strategy_cache() -> dict:
    universe = load_prime_universe()
    sample = [t for t in universe[:_SCREENER_SAMPLE_SIZE]]

    per_strategy_rows: Dict[str, list] = {sid: [] for sid in STRATEGIES}
    per_strategy_agg: Dict[str, dict] = {sid: {"sharpe": [], "cagr": [], "win_rate": []} for sid in STRATEGIES}

    for info in sample:
        ticker = info["ticker"]
        bt = get_metrics(ticker)
        if bt is None:
            continue
        df = synthetic_ohlcv(ticker, n_days=N_DAYS)
        frame = build_indicator_frame(df)
        score = score_stock(df)
        last_close = float(df["Close"].iloc[-1])
        prev_close = float(df["Close"].iloc[-2])
        change_pct = (last_close - prev_close) / prev_close * 100
        momentum_norm = max(0.0, min(1.0, score.total / 10.0))

        for sid, strat in STRATEGIES.items():
            signal = strat.signal_fn(frame)
            cfg = BacktestConfig(
                weekly_horizon_days=strat.horizon_days,
                stop_loss_pct=strat.stop_loss_pct,
                take_profit_pct=strat.take_profit_pct,
            )
            res = run_signal_backtest(df, signal, cfg)
            n_trades = res.get("n_trades", 0)

            sharpe = res.get("sharpe", float("nan"))
            win_rate = res.get("win_rate", float("nan"))
            sharpe_norm = 0.5 if sharpe != sharpe else max(0.0, min(1.0, (sharpe + 1) / 3))
            winrate_norm = 0.5 if win_rate != win_rate else win_rate
            trade_confidence = min(1.0, n_trades / 8.0)
            ai_confidence = round(100 * trade_confidence * (0.4 * sharpe_norm + 0.3 * winrate_norm + 0.3 * momentum_norm), 1)

            if n_trades >= _MIN_TRADES_FOR_AGGREGATE:
                per_strategy_agg[sid]["sharpe"].append(sharpe)
                per_strategy_agg[sid]["cagr"].append(res.get("cagr", float("nan")))
                per_strategy_agg[sid]["win_rate"].append(win_rate)

            per_strategy_rows[sid].append(
                {
                    "ticker": ticker,
                    "name": info["name"],
                    "sector": info["sector_33"],
                    "price": round(last_close, 1),
                    "change_pct": round(change_pct, 2),
                    "ai_confidence": ai_confidence,
                    "active_signal": bool(signal.iloc[-1]) if len(signal) else False,
                    "backtest": {
                        "sharpe": None if sharpe != sharpe else round(sharpe, 3),
                        "cagr": None if res.get("cagr") != res.get("cagr") else round(res["cagr"] * 100, 2),
                        "win_rate": None if win_rate != win_rate else round(win_rate * 100, 1),
                        "max_drawdown": None
                        if res.get("max_drawdown") != res.get("max_drawdown")
                        else round(res["max_drawdown"] * 100, 1),
                        "n_trades": n_trades,
                    },
                }
            )

    strategies_out = {}
    best_sid, best_sharpe = None, float("-inf")
    for sid, agg in per_strategy_agg.items():
        sh = [x for x in agg["sharpe"] if x == x]
        cg = [x for x in agg["cagr"] if x == x]
        wr = [x for x in agg["win_rate"] if x == x]
        coverage = len(sh)
        coverage_ratio = coverage / len(sample) if sample else 0.0
        avg_sharpe = sum(sh) / len(sh) if sh else float("nan")
        avg_cagr = sum(cg) / len(cg) if cg else float("nan")
        avg_win_rate = sum(wr) / len(wr) if wr else float("nan")
        verdict = _verdict_for(avg_sharpe, coverage_ratio)

        strat = STRATEGIES[sid]
        strategies_out[sid] = {
            "id": sid,
            "name_ja": strat.name_ja,
            "description_ja": strat.description_ja,
            "stop_loss_pct": strat.stop_loss_pct,
            "take_profit_pct": strat.take_profit_pct,
            "horizon_days": strat.horizon_days,
            "aggregate": {
                "coverage": coverage,
                "sample_size": len(sample),
                "avg_sharpe": None if avg_sharpe != avg_sharpe else round(avg_sharpe, 3),
                "avg_cagr_pct": None if avg_cagr != avg_cagr else round(avg_cagr * 100, 1),
                "avg_win_rate_pct": None if avg_win_rate != avg_win_rate else round(avg_win_rate * 100, 1),
            },
            "verdict": verdict,
            "verdict_ja": _VERDICT_JA[verdict],
            "recommended": False,
            "rows": sorted(per_strategy_rows[sid], key=lambda r: r["ai_confidence"], reverse=True),
        }
        if verdict == "recommended" and avg_sharpe > best_sharpe:
            best_sid, best_sharpe = sid, avg_sharpe

    if best_sid:
        strategies_out[best_sid]["recommended"] = True

    return {"updated_at": time.time(), "strategies": strategies_out}


async def _refresh_loop():
    while True:
        await asyncio.sleep(_REFRESH_INTERVAL_SEC)
        try:
            _CACHE.update(await asyncio.to_thread(_build_strategy_cache))
            logger.info("strategy cache refreshed")
        except Exception:
            logger.exception("strategy cache refresh failed")


@app.on_event("startup")
async def _on_startup():
    _CACHE.update(await asyncio.to_thread(_build_strategy_cache))
    asyncio.create_task(_refresh_loop())


def _get_strategy_or_404(strategy_id: str) -> dict:
    strat = _CACHE["strategies"].get(strategy_id)
    if strat is None:
        raise HTTPException(status_code=404, detail=f"unknown strategy '{strategy_id}'")
    return strat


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
    return {**pulse, "regime": regime, "updated_at": _CACHE["updated_at"]}


@app.get("/api/strategies")
def api_strategies():
    out = []
    for sid, strat in _CACHE["strategies"].items():
        out.append({k: v for k, v in strat.items() if k != "rows"})
    out.sort(key=lambda s: (not s["recommended"], -(s["aggregate"]["avg_sharpe"] or -999)))
    return {"updated_at": _CACHE["updated_at"], "strategies": out, "default_strategy": DEFAULT_STRATEGY}


@app.get("/api/screener")
def api_screener(strategy: str = DEFAULT_STRATEGY, limit: int = 30):
    strat = _get_strategy_or_404(strategy)
    return {"updated_at": _CACHE["updated_at"], "strategy": strategy, "rows": strat["rows"][:limit]}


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
def api_ticker_detail(ticker: str, strategy: str = DEFAULT_STRATEGY):
    strat_def = STRATEGIES.get(strategy)
    if strat_def is None:
        raise HTTPException(status_code=404, detail=f"unknown strategy '{strategy}'")

    info = ticker_lookup().get(ticker)
    df = synthetic_ohlcv(ticker, n_days=N_DAYS)
    frame = build_indicator_frame(df)
    score = score_stock(df)
    benchmark_bt = get_metrics(ticker)

    cfg = BacktestConfig(
        weekly_horizon_days=strat_def.horizon_days,
        stop_loss_pct=strat_def.stop_loss_pct,
        take_profit_pct=strat_def.take_profit_pct,
    )
    signal = strat_def.signal_fn(frame)
    strat_result = run_signal_backtest(df, signal, cfg)
    trades = strat_result.pop("trades", [])
    entries = [df.index[t["entry_idx"]].strftime("%Y-%m-%d") for t in trades]
    exits = [
        {"t": df.index[t["exit_idx"]].strftime("%Y-%m-%d"), "win": t["win"]} for t in trades
    ]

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

    def clean(d):
        return {k: (None if isinstance(v, float) and v != v else v) for k, v in d.items()}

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
        "strategy": {
            "id": strategy,
            "name_ja": strat_def.name_ja,
            "backtest": clean(strat_result),
            "signals": {"entries": entries, "exits": exits},
            "active_signal": bool(signal.iloc[-1]) if len(signal) else False,
            "stop_loss_pct": strat_def.stop_loss_pct,
            "take_profit_pct": strat_def.take_profit_pct,
            "horizon_days": strat_def.horizon_days,
        },
        "benchmark_backtest": benchmark_bt,
        "buy_and_hold_return_pct": round(buy_and_hold_return(df) * 100, 1),
        "data_mode": "simulated",
    }


@app.get("/api/ticker/{ticker}/intraday")
def api_ticker_intraday(ticker: str, interval: str = "5m"):
    """Finer-grained (minute/hour) bars for day-trading use — see
    synthetic_intraday_ohlcv's docstring for why daily-only periods aren't
    enough and how this is anchored to the daily close for continuity."""
    preset = INTRADAY_PRESETS.get(interval)
    if preset is None:
        raise HTTPException(status_code=404, detail=f"unknown intraday interval '{interval}'")

    info = ticker_lookup().get(ticker)
    daily_df = synthetic_ohlcv(ticker, n_days=N_DAYS)
    anchor_price = float(daily_df["Close"].iloc[-1])
    df = synthetic_intraday_ohlcv(
        ticker,
        days=preset["days"],
        interval_minutes=preset["interval_minutes"],
        anchor_price=anchor_price,
    )

    rsi_series = rsi(df["Close"]).fillna(50)
    macd_line, signal_line, hist = macd(df["Close"])
    _, upper, lower = bollinger_bands(df["Close"])
    sma20 = sma(df["Close"], 20)
    sma50 = sma(df["Close"], 50)

    candles = [
        {
            "t": idx.strftime("%Y-%m-%d %H:%M"),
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
        "interval": interval,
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
        "data_mode": "simulated",
    }


# ---------------------------------------------------------------------------
# WebSocket: simulated per-second tick feed for a watchlist.
#
# NOTE: as of frontend/app.js's refreshWatchlistQuotes(), the dashboard no
# longer calls this endpoint. It animated prices every second regardless of
# whether the real market was open, which was misleading (prices appeared
# to move live even on weekends/holidays with the Tokyo Stock Exchange
# closed). The frontend now shows only actually-fetched daily closes,
# refreshed occasionally — see api.js/app.js. Left in place only in case a
# future real-time-quote integration wants a WS transport to build on; it
# is not wired up to anything in the UI anymore.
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
