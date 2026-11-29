import numpy as np
import pandas as pd

from app.indicators import bollinger_bands, ema, macd, rsi, sma


def test_sma_basic():
    s = pd.Series([1, 2, 3, 4, 5])
    out = sma(s, 2)
    assert np.isnan(out.iloc[0])
    assert out.iloc[1] == 1.5
    assert out.iloc[-1] == 4.5


def test_rsi_all_gains_is_100():
    s = pd.Series(range(1, 50))  # strictly increasing -> no losses
    out = rsi(s, 14)
    assert out.iloc[-1] > 99


def test_rsi_all_losses_is_near_zero():
    s = pd.Series(range(50, 1, -1))  # strictly decreasing -> no gains
    out = rsi(s, 14)
    assert out.iloc[-1] < 1


def test_rsi_flat_series_is_neutral_not_nan():
    s = pd.Series([100.0] * 30)
    out = rsi(s, 14)
    assert out.iloc[-1] == 50.0
    assert not out.isna().iloc[-1]


def test_macd_line_matches_manual_ema_diff():
    s = pd.Series(np.linspace(100, 150, 60))
    macd_line, signal_line, hist = macd(s, fast=12, slow=26, signal=9)
    expected = ema(s, 12) - ema(s, 26)
    pd.testing.assert_series_equal(macd_line, expected, check_names=False)
    pd.testing.assert_series_equal(hist, macd_line - signal_line, check_names=False)


def test_bollinger_bands_ordering():
    s = pd.Series(np.random.RandomState(0).normal(100, 5, 100))
    mid, upper, lower = bollinger_bands(s, window=20)
    valid = mid.notna()
    assert (upper[valid] >= mid[valid]).all()
    assert (mid[valid] >= lower[valid]).all()
