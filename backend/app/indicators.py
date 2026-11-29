"""Technical indicators used by the screener / scoring engine.

Extracted from kabu.ipynb. The original notebook computed RSI twice with two
*different* formulas (a simple rolling mean in screaning1.py / sceaning2.py
vs. an EWM/Wilder-style smoothing in kabu.ipynb). That inconsistency meant
the same ticker could get a different RSI depending on which script screened
it. This module provides a single, tested implementation that the rest of
the codebase (and the dashboard) should depend on.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

_EPS = 1e-10


def sma(series: pd.Series, window: int) -> pd.Series:
    """Simple moving average."""
    return series.rolling(window).mean()


def ema(series: pd.Series, span: int) -> pd.Series:
    """Exponential moving average."""
    return series.ewm(span=span, adjust=False).mean()


def rsi(series: pd.Series, window: int = 14) -> pd.Series:
    """Wilder-style RSI (0-100).

    Uses an epsilon guard so that a perfectly flat price series (avg_up ==
    avg_down == 0) returns 50 (neutral) instead of NaN/inf, which the
    original notebook implementation did not handle.
    """
    delta = series.diff()
    up = delta.clip(lower=0)
    down = -1 * delta.clip(upper=0)
    ma_up = up.ewm(com=(window - 1), adjust=False).mean()
    ma_down = down.ewm(com=(window - 1), adjust=False).mean()

    rs = ma_up / (ma_down + _EPS)
    result = 100 - (100 / (1 + rs))
    # Flat series -> both ma_up and ma_down are ~0 -> rs ~0 -> result ~0,
    # which is misleading (should read as neutral, not "oversold").
    flat = (ma_up.abs() < _EPS) & (ma_down.abs() < _EPS)
    result = result.where(~flat, 50.0)
    return result


def macd(series: pd.Series, fast: int = 12, slow: int = 26, signal: int = 9):
    """Returns (macd_line, signal_line, histogram)."""
    ema_fast = ema(series, fast)
    ema_slow = ema(series, slow)
    macd_line = ema_fast - ema_slow
    signal_line = ema(macd_line, signal)
    hist = macd_line - signal_line
    return macd_line, signal_line, hist


def bollinger_bands(series: pd.Series, window: int = 20, n_std: float = 2.0):
    """Returns (mid, upper, lower)."""
    mid = sma(series, window)
    std = series.rolling(window).std(ddof=0)
    upper = mid + n_std * std
    lower = mid - n_std * std
    return mid, upper, lower


def rolling_volatility(series: pd.Series, window: int = 20) -> pd.Series:
    """Annualised rolling volatility of simple returns."""
    return series.pct_change().rolling(window).std() * np.sqrt(252)
