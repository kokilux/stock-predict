"""Loads the JPX Prime-market ticker universe shipped in the repo.

``data_j.xls`` is JPX's monthly "listed issues" snapshot. It is a point-in-
time file (see IMPROVEMENTS.md / ACCURACY.md survivorship-bias note) — it is
*not* refreshed automatically. ``refresh_instructions`` below documents how
to regenerate it.
"""
from __future__ import annotations

import functools
from pathlib import Path
from typing import List, TypedDict

import pandas as pd

REPO_ROOT = Path(__file__).resolve().parents[2]
DATA_J_XLS = REPO_ROOT / "data_j.xls"

refresh_instructions = (
    "Download the latest 'listed issues' file from "
    "https://www.jpx.co.jp/markets/statistics-equities/misc/01.html and "
    "overwrite data_j.xls (keep the same column names)."
)


class TickerInfo(TypedDict):
    ticker: str
    code: str
    name: str
    market: str
    sector_33: str
    sector_17: str
    size_class: str


@functools.lru_cache(maxsize=1)
def load_prime_universe() -> List[TickerInfo]:
    df = pd.read_excel(DATA_J_XLS)
    df = df[df["市場・商品区分"] == "プライム（内国株式）"].copy()
    df["コード"] = df["コード"].astype(str).str.zfill(4)

    out: List[TickerInfo] = []
    for _, row in df.iterrows():
        out.append(
            TickerInfo(
                ticker=f"{row['コード']}.T",
                code=str(row["コード"]),
                name=str(row["銘柄名"]),
                market=str(row["市場・商品区分"]),
                sector_33=str(row.get("33業種区分", "")),
                sector_17=str(row.get("17業種区分", "")),
                size_class=str(row.get("規模区分", "")),
            )
        )
    return out


@functools.lru_cache(maxsize=1)
def ticker_lookup() -> dict:
    return {t["ticker"]: t for t in load_prime_universe()}
