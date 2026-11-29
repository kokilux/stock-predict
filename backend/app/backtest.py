"""Weekly swing-trade backtest extracted from kabu.ipynb.

Fixes vs. the notebook version:
- Added optional ``cost_bps`` (round-trip transaction cost + slippage, in
  basis points) to every simulated trade. The original notebook reported
  Sharpe/CAGR on *gross* returns only, which materially overstates
  performance for a strategy that trades ~1,000+ times per ticker (see
  ACCURACY.md, item 2).
- ``compute_performance_metrics`` no longer divides by zero when every trade
  has an identical return (``ann_vol == 0``); it now reports ``sharpe = nan``
  for that degenerate case instead of letting a ``ZeroDivisionError``/``inf``
  slip through.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Tuple

import numpy as np
import pandas as pd

TRADING_DAYS_PER_YEAR = 252


@dataclass
class BacktestConfig:
    weekly_horizon_days: int = 5
    stop_loss_pct: float = 0.05
    take_profit_pct: float = 0.10
    cost_bps: float = 10.0  # round-trip cost + slippage assumption, in bps


def simulate_weekly_trade_series(
    df: pd.DataFrame, entry_index: int, cfg: BacktestConfig
) -> Tuple[float, bool]:
    """Simulate one trade entered the bar *after* ``entry_index``.

    Entry uses next bar's Open (avoids same-bar lookahead). Exit is the
    first of: take-profit hit, stop-loss hit, or horizon's close. When both
    take-profit and stop-loss trigger intrabar on the same day we
    conservatively assume the stop-loss executed first.
    """
    if entry_index >= len(df) - 1:
        return (0.0, False)

    entry_price = float(df["Open"].iloc[entry_index + 1])
    exit_index = min(len(df) - 1, entry_index + 1 + cfg.weekly_horizon_days)
    window = df.iloc[entry_index + 1 : exit_index + 1]

    hit_take = bool((window["High"] >= entry_price * (1 + cfg.take_profit_pct)).any())
    hit_stop = bool((window["Low"] <= entry_price * (1 - cfg.stop_loss_pct)).any())

    cost = cfg.cost_bps / 10_000.0

    if hit_take and not hit_stop:
        ret = cfg.take_profit_pct - cost
        return (ret, ret > 0)
    if hit_stop and not hit_take:
        ret = -cfg.stop_loss_pct - cost
        return (ret, False)
    if hit_take and hit_stop:
        ret = -cfg.stop_loss_pct - cost
        return (ret, False)

    exit_price = float(df["Close"].iloc[exit_index])
    ret = (exit_price - entry_price) / entry_price - cost
    return (ret, ret > 0)


def compute_performance_metrics(returns: List[float], days_per_trade: int) -> Dict[str, float]:
    arr = np.array(returns, dtype=float)
    keys = ["cumulative_return", "cagr", "ann_vol", "sharpe", "win_rate", "avg_return", "max_drawdown"]
    if arr.size == 0:
        return {k: float("nan") for k in keys}

    cumulative = float(np.prod(1 + arr) - 1)

    total_days = days_per_trade * len(arr)
    years = total_days / TRADING_DAYS_PER_YEAR
    cagr = float((1 + cumulative) ** (1 / years) - 1) if years > 0 else float("nan")

    ann_vol = float(arr.std(ddof=1) * math.sqrt(TRADING_DAYS_PER_YEAR / days_per_trade)) if len(arr) > 1 else 0.0
    sharpe = float((arr.mean() * (TRADING_DAYS_PER_YEAR / days_per_trade)) / ann_vol) if ann_vol > 0 else float("nan")

    win_rate = float((arr > 0).sum() / len(arr))
    avg_ret = float(arr.mean())

    equity_curve = np.cumprod(1 + arr)
    peak = np.maximum.accumulate(equity_curve)
    drawdowns = (equity_curve - peak) / peak
    max_dd = float(drawdowns.min())

    return {
        "cumulative_return": cumulative,
        "cagr": cagr,
        "ann_vol": ann_vol,
        "sharpe": sharpe,
        "win_rate": win_rate,
        "avg_return": avg_ret,
        "max_drawdown": max_dd,
    }


def run_weekly_backtest(df: pd.DataFrame, cfg: BacktestConfig) -> Dict[str, float]:
    """Run the rolling, non-overlapping weekly backtest for a single ticker."""
    df = df.dropna().reset_index(drop=True)
    step = cfg.weekly_horizon_days
    if len(df) < step + 2:
        return {}

    returns: List[float] = []
    wins = 0
    for entry_idx in range(0, len(df) - step - 1, step):
        ret, win = simulate_weekly_trade_series(df, entry_idx, cfg)
        returns.append(ret)
        wins += int(win)

    if not returns:
        return {}

    perf = compute_performance_metrics(returns, step)
    perf["n_trades"] = len(returns)
    perf["wins"] = wins
    return perf
