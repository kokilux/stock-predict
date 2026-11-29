"""Synthetic market data generator.

IMPORTANT: this sandbox's outbound network access is restricted to a small
allow-list of hosts (github/npm/pypi) and does **not** include Yahoo
Finance, so the dashboard cannot call ``yfinance`` live from here. To still
demonstrate a working end-to-end day-trader dashboard, price series are
generated with a seeded geometric Brownian motion whose drift/volatility are
taken from this ticker's *real* pre-computed backtest stats in
``backtest_metrics.json`` (shipped in this repo). The seed is derived from
the ticker so charts are stable across reloads within a session.

To go live in a real deployment: replace ``synthetic_ohlcv`` with a call to
``DataProvider.fetch_history`` (see IMPROVEMENTS.md) behind the same
interface used below — none of the scoring/backtest/indicator code needs to
change.
"""
from __future__ import annotations

import hashlib
import math
from datetime import datetime, timedelta, timezone
from typing import Dict

import numpy as np
import pandas as pd

from .backtest_store import get_metrics

TRADING_DAYS_PER_YEAR = 252


def _seed_for(ticker: str) -> int:
    return int(hashlib.sha256(ticker.encode()).hexdigest()[:8], 16)


def synthetic_ohlcv(ticker: str, n_days: int = 260, base_price: float = 2000.0) -> pd.DataFrame:
    """Deterministic, ticker-specific synthetic daily OHLCV history.

    Drift/vol are pulled from this ticker's real backtest metrics when
    available so tickers that historically trended up keep trending up in
    the simulated chart (clearly labelled as SIMULATED in the UI).
    """
    metrics = get_metrics(ticker) or {}
    # NOTE: an earlier version of this function used `avg_return` (the mean
    # return of a ~5-trading-day round trip in backtest_metrics.json) as a
    # *daily* drift. That silently inflated annualised growth ~5x and, once
    # compounded over a few hundred days, produced absurd buy-and-hold
    # returns (several hundred percent) and degenerate near-zero-volatility
    # Sharpe blow-ups when comparing strategies — see STRATEGIES.md. Deriving
    # the daily log-drift from this ticker's real backtested CAGR instead
    # keeps the simulated series in a plausible range. CAGR is clipped
    # because a handful of tickers in backtest_metrics.json have extreme
    # values (n_trades was small / regime-specific) that are not
    # representative of a "typical" year.
    cagr = metrics.get("cagr", 0.03)
    cagr = 0.03 if cagr is None or cagr != cagr else cagr
    cagr = max(-0.6, min(0.6, cagr))
    daily_drift = math.log(1 + cagr) / TRADING_DAYS_PER_YEAR

    ann_vol = metrics.get("ann_vol", 0.30) or 0.30
    daily_vol = max(ann_vol, 0.05) / math.sqrt(TRADING_DAYS_PER_YEAR)

    rng = np.random.RandomState(_seed_for(ticker) % (2**32 - 1))
    shocks = rng.normal(loc=daily_drift, scale=daily_vol, size=n_days)
    log_prices = np.cumsum(shocks)
    close = base_price * np.exp(log_prices - log_prices[0])

    intraday_noise = rng.uniform(0.003, 0.018, n_days)
    high = close * (1 + intraday_noise)
    low = close * (1 - intraday_noise * rng.uniform(0.5, 1.0, n_days))
    open_ = np.roll(close, 1)
    open_[0] = close[0]
    volume = rng.randint(200_000, 3_000_000, n_days).astype(float)

    end = datetime.now(timezone.utc).date()
    dates = pd.bdate_range(end=end, periods=n_days)

    df = pd.DataFrame(
        {"Open": open_, "High": high, "Low": low, "Close": close, "Volume": volume},
        index=dates,
    )
    return df


def next_tick(ticker: str, last_price: float, state_seed: int) -> Dict[str, float]:
    """One simulated live tick (sub-second jitter) for the websocket feed."""
    metrics = get_metrics(ticker) or {}
    ann_vol = metrics.get("ann_vol", 0.30) or 0.30
    tick_vol = max(ann_vol, 0.05) / math.sqrt(TRADING_DAYS_PER_YEAR) / 12.0

    rng = np.random.RandomState((state_seed + int(datetime.now().timestamp() * 1000)) % (2**32 - 1))
    change_pct = float(rng.normal(0, tick_vol))
    new_price = max(1.0, last_price * (1 + change_pct))
    return {"price": new_price, "change_pct": change_pct}
