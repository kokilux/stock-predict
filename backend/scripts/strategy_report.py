"""Reproducible strategy-comparison report used to write STRATEGIES.md.

Runs every registered strategy (backend/app/strategies.py) against every
ticker in the Prime universe that has real backtest history in
backtest_metrics.json, using the same signal-driven backtest engine the
dashboard uses (backend/app/backtest.py::run_signal_backtest).

Usage:
    cd backend && source .venv/bin/activate
    python scripts/strategy_report.py [--n-days 500] [--min-trades 3] [--out report.json]
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.backtest import BacktestConfig, buy_and_hold_return, run_signal_backtest  # noqa: E402
from app.backtest_store import load_backtest_metrics  # noqa: E402
from app.market_sim import synthetic_ohlcv  # noqa: E402
from app.strategies import STRATEGIES, build_indicator_frame  # noqa: E402
from app.universe import load_prime_universe  # noqa: E402


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--n-days", type=int, default=500)
    parser.add_argument("--min-trades", type=int, default=3)
    parser.add_argument("--out", type=str, default=None)
    args = parser.parse_args()

    uni = load_prime_universe()
    bt = load_backtest_metrics()
    tickers = [t["ticker"] for t in uni if t["ticker"] in bt]

    agg = {sid: {"sharpe": [], "cagr": [], "win_rate": [], "n_trades": [], "max_dd": []} for sid in STRATEGIES}
    bh = []

    t0 = time.time()
    for ticker in tickers:
        df = synthetic_ohlcv(ticker, n_days=args.n_days)
        frame = build_indicator_frame(df)
        bh.append(buy_and_hold_return(df))
        for sid, strat in STRATEGIES.items():
            signal = strat.signal_fn(frame)
            cfg = BacktestConfig(
                weekly_horizon_days=strat.horizon_days,
                stop_loss_pct=strat.stop_loss_pct,
                take_profit_pct=strat.take_profit_pct,
            )
            res = run_signal_backtest(df, signal, cfg)
            if res["n_trades"] >= args.min_trades:
                agg[sid]["sharpe"].append(res["sharpe"])
                agg[sid]["cagr"].append(res["cagr"])
                agg[sid]["win_rate"].append(res["win_rate"])
                agg[sid]["n_trades"].append(res["n_trades"])
                agg[sid]["max_dd"].append(res["max_drawdown"])
    elapsed = time.time() - t0

    rows = []
    for sid, d in agg.items():
        sh = [x for x in d["sharpe"] if x == x]
        cg = [x for x in d["cagr"] if x == x]
        wr = [x for x in d["win_rate"] if x == x]
        dd = [x for x in d["max_dd"] if x == x]
        nt = d["n_trades"]
        pos_cagr_pct = 100 * sum(1 for x in cg if x > 0) / len(cg) if cg else float("nan")
        rows.append(
            {
                "strategy": sid,
                "name_ja": STRATEGIES[sid].name_ja,
                "coverage": len(sh),
                "universe_size": len(tickers),
                "avg_sharpe": statistics.mean(sh) if sh else float("nan"),
                "median_sharpe": statistics.median(sh) if sh else float("nan"),
                "avg_cagr_pct": statistics.mean(cg) * 100 if cg else float("nan"),
                "avg_win_rate_pct": statistics.mean(wr) * 100 if wr else float("nan"),
                "avg_max_dd_pct": statistics.mean(dd) * 100 if dd else float("nan"),
                "avg_trades": statistics.mean(nt) if nt else float("nan"),
                "pct_positive_cagr": pos_cagr_pct,
            }
        )
    rows.sort(key=lambda r: -(r["avg_sharpe"] if r["avg_sharpe"] == r["avg_sharpe"] else -999))

    report = {
        "universe_size": len(tickers),
        "elapsed_sec": elapsed,
        "buy_and_hold_avg_pct": statistics.mean(bh) * 100,
        "buy_and_hold_median_pct": statistics.median(bh) * 100,
        "rows": rows,
    }

    print(f"universe with backtest history: {len(tickers)}  (computed in {elapsed:.1f}s)")
    print(f"Buy&Hold avg return: {report['buy_and_hold_avg_pct']:.1f}%  median {report['buy_and_hold_median_pct']:.1f}%\n")
    header = f"{'strategy':22s} {'cov':>10s} {'avgSharpe':>10s} {'medSharpe':>10s} {'avgCAGR%':>9s} {'avgWin%':>8s} {'avgMaxDD%':>10s} {'avgTrades':>10s} {'%PosCAGR':>9s}"
    print(header)
    for r in rows:
        print(
            f"{r['strategy']:22s} {r['coverage']:4d}/{r['universe_size']:<5d} "
            f"{r['avg_sharpe']:+10.3f} {r['median_sharpe']:+10.3f} {r['avg_cagr_pct']:+9.1f} "
            f"{r['avg_win_rate_pct']:8.1f} {r['avg_max_dd_pct']:10.1f} {r['avg_trades']:10.1f} {r['pct_positive_cagr']:9.1f}"
        )

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\nSaved to {args.out}")


if __name__ == "__main__":
    main()
