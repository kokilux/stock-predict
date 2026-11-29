"""Momentum / trend scoring extracted from kabu.ipynb's ``score_stock``.

Bug fixes vs. the notebook version:
- ``vol20`` (20d return std) could be NaN for the first 20 bars; the
  original ``max(0, (1 - vol20) * 2)`` would raise/propagate NaN silently
  through the final score (NaN score sorted last, hiding otherwise valid
  rows). We now guard every component with ``np.nan_to_num`` style fallback.
- The momentum/trend/volume-spike sub-scores are broken out so they can be
  unit tested individually and surfaced in the dashboard UI (so a trader can
  see *why* a ticker scored well, not just the final number).
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from .indicators import rsi, sma

MIN_BARS = 60


@dataclass
class ScoreBreakdown:
    total: float
    momentum_5d: float
    momentum_20d: float
    trend: float
    volatility_penalty: float
    rsi_score: float
    volume_spike_score: float
    rsi_value: float
    trend_up: bool


def score_stock(df: pd.DataFrame) -> ScoreBreakdown:
    """Score the most recent bar of ``df`` (columns: Open/High/Low/Close/Volume).

    Higher is better. Mirrors the original notebook's weighting but returns a
    structured breakdown instead of a single float, and never raises/returns
    NaN for well-formed input with >= MIN_BARS rows.
    """
    if df.shape[0] < MIN_BARS:
        return ScoreBreakdown(-999.0, 0, 0, 0, 0, 0, 0, float("nan"), False)

    close = df["Close"]
    vol = df["Volume"]

    mom5 = _safe_last(close.pct_change(5))
    mom20 = _safe_last(close.pct_change(20))

    sma50 = sma(close, min(50, df.shape[0] - 1))
    sma200 = sma(close, min(200, df.shape[0] - 1))
    trend_up = bool(_safe_last(sma50) > _safe_last(sma200))

    vol20 = _safe_last(close.pct_change().rolling(20).std(), default=0.0)

    r = _safe_last(rsi(close, 14), default=50.0)
    rsi_score = 1.0 if 30 < r < 70 else (0.5 if r <= 30 else 0.0)

    vol20_mean = _safe_last(vol.rolling(20).mean(), default=0.0)
    if vol20_mean <= 0:
        vol_spike = 1.0
    else:
        vol_spike = float(vol.iloc[-1]) / vol20_mean

    momentum_5d = 3.0 * (mom5 > 0)
    momentum_20d = 2.0 * (mom20 > 0)
    trend = 2.0 * trend_up
    volatility_penalty = max(0.0, (1 - vol20) * 2)
    volume_spike_score = min(2.0, max(0.0, vol_spike - 1))

    total = momentum_5d + momentum_20d + trend + volatility_penalty + rsi_score + volume_spike_score

    return ScoreBreakdown(
        total=float(total),
        momentum_5d=momentum_5d,
        momentum_20d=momentum_20d,
        trend=trend,
        volatility_penalty=volatility_penalty,
        rsi_score=rsi_score,
        volume_spike_score=volume_spike_score,
        rsi_value=float(r),
        trend_up=trend_up,
    )


def _safe_last(series: pd.Series, default: float = 0.0) -> float:
    if series.empty:
        return default
    val = series.iloc[-1]
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return default
    return float(val)
