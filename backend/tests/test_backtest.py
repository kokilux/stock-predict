import numpy as np
import pandas as pd
import pytest

from app.backtest import (
    BacktestConfig,
    compute_performance_metrics,
    run_weekly_backtest,
    simulate_weekly_trade_series,
)


def _flat_df(n=30, price=100.0):
    idx = pd.date_range("2024-01-01", periods=n, freq="B")
    return pd.DataFrame(
        {"Open": price, "High": price, "Low": price, "Close": price, "Volume": 1000.0}, index=idx
    )


def test_simulate_trade_take_profit_hits():
    df = _flat_df(20)
    df.loc[df.index[5], "High"] = 115  # +15% spike within the holding window
    cfg = BacktestConfig(weekly_horizon_days=5, take_profit_pct=0.10, stop_loss_pct=0.05, cost_bps=0)
    ret, win = simulate_weekly_trade_series(df, entry_index=0, cfg=cfg)
    assert win is True
    assert ret == pytest.approx(0.10)


def test_simulate_trade_stop_loss_hits():
    df = _flat_df(20)
    df.loc[df.index[5], "Low"] = 90  # -10% drop
    cfg = BacktestConfig(weekly_horizon_days=5, take_profit_pct=0.10, stop_loss_pct=0.05, cost_bps=0)
    ret, win = simulate_weekly_trade_series(df, entry_index=0, cfg=cfg)
    assert win is False
    assert ret == pytest.approx(-0.05)


def test_simulate_trade_conflicting_signals_prefers_stop_loss():
    df = _flat_df(20)
    df.loc[df.index[5], "High"] = 115
    df.loc[df.index[5], "Low"] = 90
    cfg = BacktestConfig(weekly_horizon_days=5, take_profit_pct=0.10, stop_loss_pct=0.05, cost_bps=0)
    ret, win = simulate_weekly_trade_series(df, entry_index=0, cfg=cfg)
    assert win is False
    assert ret == pytest.approx(-0.05)


def test_transaction_cost_reduces_return():
    df = _flat_df(20)
    df.loc[df.index[5], "High"] = 115
    cfg_free = BacktestConfig(weekly_horizon_days=5, cost_bps=0)
    cfg_cost = BacktestConfig(weekly_horizon_days=5, cost_bps=50)  # 50bps round trip
    ret_free, _ = simulate_weekly_trade_series(df, entry_index=0, cfg=cfg_free)
    ret_cost, _ = simulate_weekly_trade_series(df, entry_index=0, cfg=cfg_cost)
    assert ret_cost < ret_free
    assert ret_free - ret_cost == pytest.approx(0.005)


def test_compute_performance_metrics_empty_returns_nan_dict():
    metrics = compute_performance_metrics([], days_per_trade=5)
    assert all(np.isnan(v) for v in metrics.values())


def test_compute_performance_metrics_zero_volatility_is_nan_not_inf():
    metrics = compute_performance_metrics([0.01, 0.01, 0.01, 0.01], days_per_trade=5)
    assert metrics["ann_vol"] == 0.0
    assert np.isnan(metrics["sharpe"])  # must not be +inf


def test_compute_performance_metrics_known_values():
    metrics = compute_performance_metrics([0.1, -0.05, 0.1, -0.05], days_per_trade=5)
    assert metrics["win_rate"] == 0.5
    assert metrics["avg_return"] == pytest.approx(0.025)


def test_run_weekly_backtest_short_history_returns_empty():
    df = _flat_df(3)
    cfg = BacktestConfig(weekly_horizon_days=5)
    assert run_weekly_backtest(df, cfg) == {}
