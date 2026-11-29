import numpy as np
import pandas as pd

from app.scoring import MIN_BARS, score_stock


def _make_df(n, trend="up", seed=0):
    rng = np.random.RandomState(seed)
    if trend == "up":
        base = np.linspace(100, 160, n)
    elif trend == "down":
        base = np.linspace(160, 100, n)
    else:
        base = np.full(n, 100.0)
    noise = rng.normal(0, 0.5, n)
    close = base + noise
    high = close + np.abs(rng.normal(0.5, 0.2, n))
    low = close - np.abs(rng.normal(0.5, 0.2, n))
    open_ = close + rng.normal(0, 0.2, n)
    volume = rng.randint(1000, 5000, n).astype(float)
    idx = pd.date_range("2024-01-01", periods=n, freq="B")
    return pd.DataFrame(
        {"Open": open_, "High": high, "Low": low, "Close": close, "Volume": volume}, index=idx
    )


def test_insufficient_data_returns_sentinel():
    df = _make_df(MIN_BARS - 1)
    result = score_stock(df)
    assert result.total == -999.0


def test_uptrend_scores_higher_than_downtrend():
    up_df = _make_df(250, trend="up")
    down_df = _make_df(250, trend="down", seed=1)
    up_score = score_stock(up_df)
    down_score = score_stock(down_df)
    assert up_score.total > down_score.total
    assert up_score.trend_up is True
    assert down_score.trend_up is False


def test_score_never_nan_for_valid_input():
    df = _make_df(MIN_BARS)
    result = score_stock(df)
    assert not np.isnan(result.total)
    assert not np.isnan(result.rsi_value)
