"""Concrete, backtestable day/swing-trading strategies.

Each strategy is a pure function ``(frame) -> pd.Series[bool]`` that takes a
DataFrame already enriched with indicator columns (see
``build_indicator_frame``) and returns ``True`` on bars where the strategy
would open a new long position. The shared backtest runner
(``backtest.run_signal_backtest``) turns those signals into simulated trades
using the same entry/exit mechanics (next-bar open entry, take-profit /
stop-loss / horizon exit, transaction costs) for every strategy, so
comparisons between strategies isolate the *signal logic* rather than the
trade-execution assumptions.

See STRATEGIES.md for the backtest results used to pick which of these are
"good enough" to surface as recommended in the dashboard.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict

import numpy as np
import pandas as pd

from .indicators import bollinger_bands, macd, rsi, sma

SignalFn = Callable[[pd.DataFrame], pd.Series]


def build_indicator_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Adds every indicator column the strategies below depend on."""
    out = df.copy()
    close = out["Close"]

    out["SMA5"] = sma(close, 5)
    out["SMA20"] = sma(close, 20)
    out["SMA25"] = sma(close, 25)
    out["SMA50"] = sma(close, 50)
    out["SMA75"] = sma(close, 75)
    out["SMA200"] = sma(close, 200)
    out["SMA5_SLOPE5"] = out["SMA5"].diff(5) / 5
    out["RSI14"] = rsi(close, 14)
    macd_line, signal_line, hist = macd(close)
    out["MACD"] = macd_line
    out["MACD_SIGNAL"] = signal_line
    out["MACD_HIST"] = hist
    _, bb_upper, bb_lower = bollinger_bands(close, 20, 2.0)
    out["BB_UPPER"] = bb_upper
    out["BB_LOWER"] = bb_lower
    out["ROLL_MAX20"] = close.rolling(20).max()
    out["VOL_MA20"] = out["Volume"].rolling(20).mean()
    return out


def trend_following(f: pd.DataFrame) -> pd.Series:
    """順張り・トレンドフォロー: 短期>中期>長期の並びで押し目後に再上昇中。"""
    aligned = (f["SMA5"] > f["SMA25"]) & (f["SMA25"] > f["SMA75"])
    rising = f["SMA5_SLOPE5"] > 0
    healthy_rsi = (f["RSI14"] > 45) & (f["RSI14"] < 70)
    return (aligned & rising & healthy_rsi).fillna(False).astype(bool)


def rsi_dip_buy(f: pd.DataFrame) -> pd.Series:
    """逆張り・押し目買い: 長期トレンドは上向きのまま、短期的に売られ過ぎ。"""
    long_term_up = f["Close"] > f["SMA200"]
    # SMA200 needs 200 bars; fall back to SMA50 when there isn't enough
    # history yet so the strategy is still testable on shorter series.
    long_term_up = long_term_up.where(f["SMA200"].notna(), f["Close"] > f["SMA50"])
    oversold = f["RSI14"] < 30
    return (long_term_up & oversold).fillna(False).astype(bool)


def golden_cross(f: pd.DataFrame) -> pd.Series:
    """ゴールデンクロス: 20日線が50日線を上抜け。"""
    cross_up = (f["SMA20"] > f["SMA50"]) & (f["SMA20"].shift(1) <= f["SMA50"].shift(1))
    return cross_up.fillna(False).astype(bool)


def bollinger_reversion(f: pd.DataFrame) -> pd.Series:
    """ボリンジャーバンド・リバーサル: 下限バンドへのタッチからの反発狙い。"""
    touch = f["Close"] < f["BB_LOWER"]
    first_touch = touch & ~touch.shift(1, fill_value=False)
    return first_touch.fillna(False).astype(bool)


def volume_breakout(f: pd.DataFrame) -> pd.Series:
    """出来高急増ブレイクアウト: 20日高値更新 + 出来高1.5倍以上。"""
    new_high = f["Close"] >= f["ROLL_MAX20"].shift(1)
    vol_spike = f["Volume"] > 1.5 * f["VOL_MA20"]
    return (new_high & vol_spike).fillna(False).astype(bool)


def macd_bullish_cross(f: pd.DataFrame) -> pd.Series:
    """MACDゴールデンクロス: ゼロライン未満での早期反転シグナル。"""
    cross_up = (f["MACD"] > f["MACD_SIGNAL"]) & (f["MACD"].shift(1) <= f["MACD_SIGNAL"].shift(1))
    early = f["MACD"] < 0
    return (cross_up & early).fillna(False).astype(bool)


@dataclass(frozen=True)
class Strategy:
    id: str
    name_ja: str
    description_ja: str
    signal_fn: SignalFn
    stop_loss_pct: float
    take_profit_pct: float
    horizon_days: int


STRATEGIES: Dict[str, Strategy] = {
    "trend_following": Strategy(
        id="trend_following",
        name_ja="順張りトレンドフォロー",
        description_ja="SMA5>SMA25>SMA75の並びで上昇トレンド継続中、RSIが45〜70の健全な押し目で追随買い。",
        signal_fn=trend_following,
        stop_loss_pct=0.05,
        take_profit_pct=0.10,
        horizon_days=5,
    ),
    "rsi_dip_buy": Strategy(
        id="rsi_dip_buy",
        name_ja="押し目買い(RSI逆張り)",
        description_ja="200日線(データ不足時は50日線)より上の長期上昇トレンドで、RSI<30の売られ過ぎから反発を狙う。",
        signal_fn=rsi_dip_buy,
        stop_loss_pct=0.04,
        take_profit_pct=0.08,
        horizon_days=5,
    ),
    "golden_cross": Strategy(
        id="golden_cross",
        name_ja="ゴールデンクロス",
        description_ja="20日移動平均線が50日移動平均線を上抜けた日にエントリーする王道の順張り手法。",
        signal_fn=golden_cross,
        stop_loss_pct=0.06,
        take_profit_pct=0.12,
        horizon_days=10,
    ),
    "bollinger_reversion": Strategy(
        id="bollinger_reversion",
        name_ja="ボリンジャーバンド逆張り",
        description_ja="終値が-2σ(下限バンド)を初めて割り込んだ翌日の反発を狙う短期リバーサル手法。",
        signal_fn=bollinger_reversion,
        stop_loss_pct=0.04,
        take_profit_pct=0.06,
        horizon_days=4,
    ),
    "volume_breakout": Strategy(
        id="volume_breakout",
        name_ja="出来高ブレイクアウト",
        description_ja="20日高値を出来高1.5倍以上で更新した初動を追いかけるモメンタム手法。",
        signal_fn=volume_breakout,
        stop_loss_pct=0.05,
        take_profit_pct=0.10,
        horizon_days=5,
    ),
    "macd_bullish_cross": Strategy(
        id="macd_bullish_cross",
        name_ja="MACD早期反転",
        description_ja="MACDがゼロライン未満でシグナル線を上抜けた、下落トレンド転換の初動を狙う逆張り手法。",
        signal_fn=macd_bullish_cross,
        stop_loss_pct=0.05,
        take_profit_pct=0.09,
        horizon_days=6,
    ),
}


def list_strategies() -> list:
    return list(STRATEGIES.values())
