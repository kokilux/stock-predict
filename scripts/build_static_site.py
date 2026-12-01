"""Builds a fully static copy of the dashboard into docs/ for GitHub Pages.

GitHub Pages can only serve static files — there is no FastAPI process to
poll. This script pre-bakes every API response the dashboard needs into
docs/data/*.json (using the exact same engine as the live backend:
backend/app/{strategies,backtest,market_sim,scoring,universe}.py) and copies
the frontend, injecting a small `window.API_CONFIG = {static: true}` so
frontend/api.js reads those JSON files instead of calling /api/...,
and simulates "live" ticks client-side instead of opening a WebSocket.

Usage:
    cd backend && source .venv/bin/activate
    python ../scripts/build_static_site.py
"""
from __future__ import annotations

import json
import math
import shutil
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "backend"))

from app.backtest import BacktestConfig, buy_and_hold_return, run_signal_backtest  # noqa: E402
from app.backtest_store import get_metrics, load_backtest_metrics, market_pulse  # noqa: E402
from app.indicators import bollinger_bands, macd, rsi, sma  # noqa: E402
from app.market_sim import INTRADAY_PRESETS, synthetic_intraday_ohlcv, synthetic_ohlcv  # noqa: E402
from app.scoring import score_stock  # noqa: E402
from app.strategies import STRATEGIES, build_indicator_frame  # noqa: E402
from app.universe import load_prime_universe, ticker_lookup  # noqa: E402

FRONTEND_DIR = REPO_ROOT / "frontend"
DOCS_DIR = REPO_ROOT / "docs"
DATA_DIR = DOCS_DIR / "data"
VERCEL_API_DIR = REPO_ROOT / "vercel-api"
WEB_DIR = REPO_ROOT / "web"  # unified Vercel deployment: same static dashboard
# + the live-data API, served from one origin (see web/README.md). GitHub
# Pages (docs/) is kept as a secondary, API-less mirror that reaches the
# same Vercel API cross-origin.
LIVE_API_URL = "https://stock-predict-live-api.vercel.app"

N_DAYS = 500
STATIC_UNIVERSE_SIZE = 220  # matches backend's live sample size; keeps the
# static export small enough for a git-hosted GitHub Pages site while
# still giving full chart detail for every screener row.
DEFAULT_STRATEGY = "macd_bullish_cross"
MIN_TRADES_FOR_AGGREGATE = 3

_VERDICT_JA = {
    "recommended": "推奨: 十分なカバレッジとプラスのリスク調整後リターン",
    "conditional": "条件付き: リスク調整後リターンはプラスだが発火頻度が低い",
    "not_recommended": "非推奨: 現行パラメータでは平均シャープレシオがマイナス",
    "insufficient_signal": "判定不能: シグナル発生銘柄数が少なすぎる",
}


def _verdict_for(avg_sharpe: float, coverage_ratio: float) -> str:
    if coverage_ratio < 0.3 or avg_sharpe != avg_sharpe:
        return "insufficient_signal"
    if avg_sharpe > 0.2:
        return "recommended"
    if avg_sharpe > 0:
        return "conditional"
    return "not_recommended"


def _clean(d: dict) -> dict:
    return {k: (None if isinstance(v, float) and v != v else v) for k, v in d.items()}


def _series(s):
    return [None if v != v else round(float(v), 2) for v in s]


def build():
    t0 = time.time()
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    universe = load_prime_universe()
    bt_metrics = load_backtest_metrics()
    sample = [t for t in universe if t["ticker"] in bt_metrics][:STATIC_UNIVERSE_SIZE]
    print(f"building static site for {len(sample)} tickers...")

    per_strategy_rows = {sid: [] for sid in STRATEGIES}
    per_strategy_agg = {sid: {"sharpe": [], "cagr": [], "win_rate": []} for sid in STRATEGIES}

    for n, info in enumerate(sample):
        ticker = info["ticker"]
        bt = get_metrics(ticker)
        df = synthetic_ohlcv(ticker, n_days=N_DAYS)
        frame = build_indicator_frame(df)
        score = score_stock(df)
        last_close = float(df["Close"].iloc[-1])
        prev_close = float(df["Close"].iloc[-2])
        change_pct = (last_close - prev_close) / prev_close * 100
        momentum_norm = max(0.0, min(1.0, score.total / 10.0))
        ann_vol = bt.get("ann_vol", 0.3) if bt else 0.3

        rsi_series = rsi(df["Close"]).fillna(50)
        macd_line, signal_line, hist = macd(df["Close"])
        _, bb_upper, bb_lower = bollinger_bands(df["Close"])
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

        strategies_for_ticker = {}
        for sid, strat in STRATEGIES.items():
            signal = strat.signal_fn(frame)
            cfg = BacktestConfig(
                weekly_horizon_days=strat.horizon_days,
                stop_loss_pct=strat.stop_loss_pct,
                take_profit_pct=strat.take_profit_pct,
            )
            res = run_signal_backtest(df, signal, cfg)
            trades = res.pop("trades", [])
            entries = [df.index[t["entry_idx"]].strftime("%Y-%m-%d") for t in trades]
            exits = [{"t": df.index[t["exit_idx"]].strftime("%Y-%m-%d"), "win": t["win"]} for t in trades]

            n_trades = res.get("n_trades", 0)
            sharpe = res.get("sharpe", float("nan"))
            win_rate = res.get("win_rate", float("nan"))
            sharpe_norm = 0.5 if sharpe != sharpe else max(0.0, min(1.0, (sharpe + 1) / 3))
            winrate_norm = 0.5 if win_rate != win_rate else win_rate
            trade_confidence = min(1.0, n_trades / 8.0)
            ai_confidence = round(100 * trade_confidence * (0.4 * sharpe_norm + 0.3 * winrate_norm + 0.3 * momentum_norm), 1)

            if n_trades >= MIN_TRADES_FOR_AGGREGATE:
                per_strategy_agg[sid]["sharpe"].append(sharpe)
                per_strategy_agg[sid]["cagr"].append(res.get("cagr", float("nan")))
                per_strategy_agg[sid]["win_rate"].append(win_rate)

            backtest_out = {
                "sharpe": None if sharpe != sharpe else round(sharpe, 3),
                "cagr": None if res.get("cagr") != res.get("cagr") else round(res["cagr"] * 100, 2),
                "win_rate": None if win_rate != win_rate else round(win_rate * 100, 1),
                "max_drawdown": None
                if res.get("max_drawdown") != res.get("max_drawdown")
                else round(res["max_drawdown"] * 100, 1),
                "n_trades": n_trades,
            }
            active_signal = bool(signal.iloc[-1]) if len(signal) else False

            strategies_for_ticker[sid] = {
                "name_ja": strat.name_ja,
                "backtest": _clean(res) if res else {},
                "signals": {"entries": entries, "exits": exits},
                "active_signal": active_signal,
                "stop_loss_pct": strat.stop_loss_pct,
                "take_profit_pct": strat.take_profit_pct,
                "horizon_days": strat.horizon_days,
            }

            per_strategy_rows[sid].append(
                {
                    "ticker": ticker,
                    "name": info["name"],
                    "sector": info["sector_33"],
                    "price": round(last_close, 1),
                    "change_pct": round(change_pct, 2),
                    "ai_confidence": ai_confidence,
                    "active_signal": active_signal,
                    "backtest": backtest_out,
                }
            )

        intraday_out = {}
        for interval_key, preset in INTRADAY_PRESETS.items():
            idf = synthetic_intraday_ohlcv(
                ticker,
                days=preset["days"],
                interval_minutes=preset["interval_minutes"],
                anchor_price=last_close,
            )
            irsi = rsi(idf["Close"]).fillna(50)
            imacd_line, isignal_line, ihist = macd(idf["Close"])
            _, ibb_upper, ibb_lower = bollinger_bands(idf["Close"])
            isma20 = sma(idf["Close"], 20)
            isma50 = sma(idf["Close"], 50)
            icandles = [
                {
                    "t": idx.strftime("%Y-%m-%d %H:%M"),
                    "o": round(float(row.Open), 1),
                    "h": round(float(row.High), 1),
                    "l": round(float(row.Low), 1),
                    "c": round(float(row.Close), 1),
                    "v": int(row.Volume),
                }
                for idx, row in idf.iterrows()
            ]
            intraday_out[interval_key] = {
                "candles": icandles,
                "indicators": {
                    "rsi": _series(irsi),
                    "macd": _series(imacd_line),
                    "macd_signal": _series(isignal_line),
                    "macd_hist": _series(ihist),
                    "sma20": _series(isma20),
                    "sma50": _series(isma50),
                    "bb_upper": _series(ibb_upper),
                    "bb_lower": _series(ibb_lower),
                },
            }

        ticker_doc = {
            "ticker": ticker,
            "name": info["name"],
            "sector": info["sector_33"],
            "candles": candles,
            "ann_vol": ann_vol,
            "indicators": {
                "rsi": _series(rsi_series),
                "macd": _series(macd_line),
                "macd_signal": _series(signal_line),
                "macd_hist": _series(hist),
                "sma20": _series(sma20),
                "sma50": _series(sma50),
                "bb_upper": _series(bb_upper),
                "bb_lower": _series(bb_lower),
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
            "benchmark_backtest": bt,
            "buy_and_hold_return_pct": round(buy_and_hold_return(df) * 100, 1),
            "default_strategy": DEFAULT_STRATEGY,
            "strategies": strategies_for_ticker,
            "intraday": intraday_out,
        }
        with open(DATA_DIR / f"ticker_{ticker}.json", "w", encoding="utf-8") as f:
            json.dump(ticker_doc, f, ensure_ascii=False)

        if (n + 1) % 50 == 0:
            print(f"  ... {n + 1}/{len(sample)}")

    # --- strategies.json -----------------------------------------------
    strategies_out = []
    best_sid, best_sharpe = None, float("-inf")
    tmp = {}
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
        entry = {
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
        }
        tmp[sid] = entry
        if verdict == "recommended" and avg_sharpe > best_sharpe:
            best_sid, best_sharpe = sid, avg_sharpe
    if best_sid:
        tmp[best_sid]["recommended"] = True
    strategies_out = sorted(tmp.values(), key=lambda s: (not s["recommended"], -(s["aggregate"]["avg_sharpe"] or -999)))

    now = time.time()
    with open(DATA_DIR / "strategies.json", "w", encoding="utf-8") as f:
        json.dump({"updated_at": now, "strategies": strategies_out, "default_strategy": DEFAULT_STRATEGY}, f, ensure_ascii=False)

    # --- screener_<id>.json --------------------------------------------
    for sid, rows in per_strategy_rows.items():
        rows_sorted = sorted(rows, key=lambda r: r["ai_confidence"], reverse=True)
        with open(DATA_DIR / f"screener_{sid}.json", "w", encoding="utf-8") as f:
            json.dump({"updated_at": now, "strategy": sid, "rows": rows_sorted}, f, ensure_ascii=False)

    # --- market_pulse.json -----------------------------------------------
    pulse = market_pulse()
    avg_sharpe = pulse["avg_sharpe"]
    if avg_sharpe != avg_sharpe:
        regime = "UNKNOWN"
    elif avg_sharpe > 0.35:
        regime = "RISK-ON"
    elif avg_sharpe < 0.1:
        regime = "RISK-OFF"
    else:
        regime = "NEUTRAL"
    with open(DATA_DIR / "market_pulse.json", "w", encoding="utf-8") as f:
        json.dump({**pulse, "regime": regime, "updated_at": now}, f, ensure_ascii=False)

    # --- universe.json ----------------------------------------------------
    # Deliberately scoped to the curated `sample` (not the full 1,618-ticker
    # universe): every entry here has a matching ticker_<T>.json detail file,
    # so search results in the static build never dead-end on a 404. The
    # live FastAPI dashboard searches the full universe instead.
    with open(DATA_DIR / "universe.json", "w", encoding="utf-8") as f:
        json.dump({"results": sample}, f, ensure_ascii=False)

    # --- copy + patch frontend (docs/ = GitHub Pages mirror) -------------
    for name in ["index.html", "styles.css", "app.js", "api.js", "indicators.js", "strategies.js"]:
        shutil.copy(FRONTEND_DIR / name, DOCS_DIR / name)

    build_time = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(now))

    index_path = DOCS_DIR / "index.html"
    html = index_path.read_text(encoding="utf-8")
    # docs/ (GitHub Pages) has no API of its own, so it must point
    # liveApiBase at the standalone Vercel project explicitly — api.js's
    # own default is same-origin relative, which only resolves correctly
    # when the dashboard is served from the unified Vercel deployment (web/).
    config_script = (
        '<script>window.API_CONFIG = { static: true, dataBase: "./data",'
        f' liveApiBase: "{LIVE_API_URL}" }};'
        f' window.STATIC_BUILD_TIME = "{build_time}";</script>\n'
    )
    html = html.replace('<script src="api.js"></script>', config_script + '<script src="api.js"></script>')
    # NOTE: this static build no longer force-labels itself "no live API" —
    # api.js's live-data overlay (vercel-api/history.js, Yahoo Finance) is a
    # plain cross-origin fetch from the browser, so it works identically on
    # GitHub Pages and in dynamic/dev mode. The footer's LIVE/SIMULATED
    # wording is set dynamically per-ticker by app.js::updateDataModeFooter.
    index_path.write_text(html, encoding="utf-8")

    # .nojekyll so GitHub Pages serves the data/ dir and files starting with _ as-is
    (DOCS_DIR / ".nojekyll").write_text("")

    elapsed = time.time() - t0
    size_mb = sum(f.stat().st_size for f in DOCS_DIR.rglob("*") if f.is_file()) / 1_000_000
    n_files = sum(1 for _ in DOCS_DIR.rglob("*") if _.is_file())
    print(f"done in {elapsed:.1f}s -> {DOCS_DIR} ({n_files} files, {size_mb:.1f} MB)")

    # --- web/ = unified Vercel deployment (dashboard + /api/history) -----
    # Same generated data + frontend as docs/, plus the serverless function,
    # so the whole dashboard is served from one origin with no CORS needed.
    if WEB_DIR.exists():
        shutil.rmtree(WEB_DIR)
    WEB_DIR.mkdir(parents=True)
    # A real copy, not a symlink: Vercel's static-file upload step does not
    # follow symlinks that point outside the deployment's rootDirectory, so
    # a symlinked web/data/ silently 404s in production (confirmed by
    # deploying and testing both ways) even though it works locally.
    shutil.copytree(DATA_DIR, WEB_DIR / "data")
    for name in ["styles.css", "app.js", "api.js", "indicators.js", "strategies.js"]:
        shutil.copy(FRONTEND_DIR / name, WEB_DIR / name)
    # index.html: same static-mode config, but liveApiBase is left unset so
    # api.js's default (same-origin, relative "/api/history") applies.
    web_html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    web_config_script = (
        '<script>window.API_CONFIG = { static: true, dataBase: "./data" };'
        f' window.STATIC_BUILD_TIME = "{build_time}";</script>\n'
    )
    web_html = web_html.replace('<script src="api.js"></script>', web_config_script + '<script src="api.js"></script>')
    (WEB_DIR / "index.html").write_text(web_html, encoding="utf-8")
    shutil.copytree(VERCEL_API_DIR / "api", WEB_DIR / "api")
    shutil.copy(VERCEL_API_DIR / "package.json", WEB_DIR / "package.json")

    web_size_mb = sum(f.stat().st_size for f in WEB_DIR.rglob("*") if f.is_file()) / 1_000_000
    web_n_files = sum(1 for _ in WEB_DIR.rglob("*") if _.is_file())
    print(f"done            -> {WEB_DIR} ({web_n_files} files, {web_size_mb:.1f} MB)")


if __name__ == "__main__":
    build()
