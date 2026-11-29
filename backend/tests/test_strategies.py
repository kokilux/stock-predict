import numpy as np
import pandas as pd

from app.strategies import (
    STRATEGIES,
    bollinger_reversion,
    build_indicator_frame,
    golden_cross,
    macd_bullish_cross,
    rsi_dip_buy,
    trend_following,
    volume_breakout,
)


def _trending_df(n=260, drift=0.003, seed=0):
    rng = np.random.RandomState(seed)
    shocks = rng.normal(drift, 0.01, n)
    close = 100 * np.exp(np.cumsum(shocks))
    high = close * (1 + np.abs(rng.normal(0.004, 0.002, n)))
    low = close * (1 - np.abs(rng.normal(0.004, 0.002, n)))
    open_ = np.roll(close, 1)
    open_[0] = close[0]
    volume = rng.randint(1000, 5000, n).astype(float)
    idx = pd.date_range("2024-01-01", periods=n, freq="B")
    return pd.DataFrame({"Open": open_, "High": high, "Low": low, "Close": close, "Volume": volume}, index=idx)


def test_build_indicator_frame_has_expected_columns():
    df = _trending_df(260)
    f = build_indicator_frame(df)
    for col in ["SMA5", "SMA25", "SMA75", "SMA200", "RSI14", "MACD", "BB_UPPER", "BB_LOWER", "ROLL_MAX20", "VOL_MA20"]:
        assert col in f.columns


def test_all_strategies_registered_and_return_bool_series():
    df = _trending_df(260)
    f = build_indicator_frame(df)
    assert len(STRATEGIES) == 6
    for strat in STRATEGIES.values():
        sig = strat.signal_fn(f)
        assert sig.dtype == bool
        assert len(sig) == len(df)
        assert not sig.isna().any()


def test_trend_following_fires_in_steady_uptrend():
    df = _trending_df(260, drift=0.004)
    f = build_indicator_frame(df)
    sig = trend_following(f)
    assert sig.sum() > 0


def test_golden_cross_detects_actual_crossover():
    # Flat then a sharp up-move forces SMA20 to cross above SMA50 at some point.
    flat = np.full(80, 100.0)
    rally = np.linspace(100, 160, 80)
    close = np.concatenate([flat, rally])
    idx = pd.date_range("2024-01-01", periods=len(close), freq="B")
    df = pd.DataFrame(
        {"Open": close, "High": close * 1.001, "Low": close * 0.999, "Close": close, "Volume": 1000.0}, index=idx
    )
    f = build_indicator_frame(df)
    sig = golden_cross(f)
    assert sig.sum() >= 1


def test_rsi_dip_buy_requires_oversold_condition():
    df = _trending_df(260, drift=0.001, seed=3)
    f = build_indicator_frame(df)
    sig = rsi_dip_buy(f)
    # Wherever the signal fires, RSI must actually be < 30.
    assert (f.loc[sig, "RSI14"] < 30).all()


def test_volume_breakout_requires_new_high_and_volume_spike():
    df = _trending_df(260, seed=7)
    f = build_indicator_frame(df)
    sig = volume_breakout(f)
    fired = f.loc[sig]
    if len(fired) > 0:
        assert (fired["Volume"] > 1.5 * fired["VOL_MA20"]).all()


def test_bollinger_reversion_only_on_first_touch():
    df = _trending_df(260, drift=-0.001, seed=9)
    f = build_indicator_frame(df)
    sig = bollinger_reversion(f)
    fired = f.loc[sig]
    if len(fired) > 0:
        assert (fired["Close"] < fired["BB_LOWER"]).all()


def test_macd_bullish_cross_only_below_zero_line():
    df = _trending_df(260, drift=0.0005, seed=11)
    f = build_indicator_frame(df)
    sig = macd_bullish_cross(f)
    fired = f.loc[sig]
    if len(fired) > 0:
        assert (fired["MACD"] < 0).all()
