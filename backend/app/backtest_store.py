"""Loads the pre-computed weekly-swing backtest results shipped in the repo
(``backtest_metrics.json``, produced by kabu.ipynb) and exposes aggregate
"market pulse" statistics for the dashboard.
"""
from __future__ import annotations

import functools
import json
import math
from pathlib import Path
from typing import Dict

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKTEST_JSON = REPO_ROOT / "backtest_metrics.json"


@functools.lru_cache(maxsize=1)
def load_backtest_metrics() -> Dict[str, dict]:
    with open(BACKTEST_JSON, "r", encoding="utf-8") as f:
        return json.load(f)


def get_metrics(ticker: str) -> dict | None:
    return load_backtest_metrics().get(ticker)


@functools.lru_cache(maxsize=1)
def market_pulse() -> dict:
    """Aggregate stats across the whole backtested universe.

    Used to drive the dashboard's "SYSTEM STATUS" / market-mood gauge since
    this sandbox has no live network access to a real breadth index.
    """
    metrics = load_backtest_metrics()
    sharpes = [m["sharpe"] for m in metrics.values() if _finite(m.get("sharpe"))]
    cagrs = [m["cagr"] for m in metrics.values() if _finite(m.get("cagr"))]
    win_rates = [m["win_rate"] for m in metrics.values() if _finite(m.get("win_rate"))]
    positive = sum(1 for c in cagrs if c > 0)

    return {
        "n_tickers": len(metrics),
        "avg_sharpe": _mean(sharpes),
        "avg_cagr": _mean(cagrs),
        "avg_win_rate": _mean(win_rates),
        "pct_positive_cagr": 100.0 * positive / len(cagrs) if cagrs else float("nan"),
    }


def _finite(x) -> bool:
    return x is not None and isinstance(x, (int, float)) and math.isfinite(x)


def _mean(xs):
    return sum(xs) / len(xs) if xs else float("nan")
