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

# Below this annualised-volatility floor, Sharpe is treated as unreliable
# (NaN) rather than reported as a finite-but-enormous number. With a small
# number of trades, sample variance can be *very* small by chance even
# though it's not exactly zero, which otherwise produces Sharpe ratios in
# the thousands/millions — technically "correct" arithmetic but not a
# meaningful statistic. See STRATEGIES.md for the backtest run that
# surfaced this.
MIN_RELIABLE_ANN_VOL = 0.02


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
    if ann_vol > MIN_RELIABLE_ANN_VOL:
        sharpe = float((arr.mean() * (TRADING_DAYS_PER_YEAR / days_per_trade)) / ann_vol)
    else:
        sharpe = float("nan")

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
    """Run the rolling, non-overlapping weekly backtest for a single ticker.

    This is the original kabu.ipynb benchmark: it enters on a fixed calendar
    grid regardless of any signal, and is kept as a "what does this ticker's
    volatility/drift look like if you traded it every N days" reference.
    Use ``run_signal_backtest`` to evaluate an actual strategy.
    """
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


def run_signal_backtest(df: pd.DataFrame, signal: pd.Series, cfg: BacktestConfig) -> Dict:
    """Backtest a strategy whose entries are gated by ``signal`` (bool Series).

    Non-overlapping: once a trade is opened on bar ``i`` (next bar's open),
    we skip scanning for new signals until that trade has exited. This
    mirrors how a single-position day/swing trader would actually use the
    signal, and keeps the comparison between strategies about *signal
    quality* rather than capital allocation across concurrent positions.

    Returns a metrics dict (same shape as ``run_weekly_backtest``) plus a
    ``trades`` list of ``{entry_idx, exit_idx, ret, win}`` so callers can
    plot entry/exit markers on a chart.
    """
    df = df.reset_index(drop=True)
    # Align by position (not by label) since both come from the same source
    # frame in the same order; a label-based reindex would silently turn
    # into all-False once df's index has been reset above.
    signal = pd.Series(signal).reset_index(drop=True).fillna(False).astype(bool)
    n = len(df)

    returns: List[float] = []
    wins = 0
    trades: List[dict] = []

    i = 0
    while i < n - 1:
        if bool(signal.iloc[i]):
            ret, win = simulate_weekly_trade_series(df, i, cfg)
            exit_index = min(n - 1, i + 1 + cfg.weekly_horizon_days)
            returns.append(ret)
            wins += int(win)
            trades.append({"entry_idx": i + 1, "exit_idx": exit_index, "ret": ret, "win": win})
            i = exit_index + 1
        else:
            i += 1

    if not returns:
        return {"cumulative_return": float("nan"), "cagr": float("nan"), "ann_vol": float("nan"),
                "sharpe": float("nan"), "win_rate": float("nan"), "avg_return": float("nan"),
                "max_drawdown": float("nan"), "n_trades": 0, "wins": 0, "trades": []}

    perf = compute_performance_metrics(returns, cfg.weekly_horizon_days)
    perf["n_trades"] = len(returns)
    perf["wins"] = wins
    perf["trades"] = trades
    return perf


def buy_and_hold_return(df: pd.DataFrame) -> float:
    """Simple benchmark: total return of holding the whole series, for
    comparison against the active strategies in the dashboard."""
    df = df.dropna()
    if len(df) < 2:
        return float("nan")
    return float(df["Close"].iloc[-1] / df["Close"].iloc[0] - 1)
