
# 1st screening
import numpy as np
import pandas as pd
import matplotlib.pyplot as plt
import yfinance as yf
from sklearn.preprocessing import MinMaxScaler
from tensorflow.keras.models import Sequential
from tensorflow.keras.layers import LSTM, Dense, Dropout
from sklearn.metrics import mean_squared_error
import os  
import time
import concurrent.futures

# Tickerが記録されたファイルのパス
file_path = "data_j.xls"  # 使用する際は実際のパスに変更

# CSV読み込み
df_tickers = pd.read_excel(file_path)

# プライム市場の銘柄のみ抽出
df_tickers = df_tickers[df_tickers["市場・商品区分"] == "プライム（内国株式）"].copy()

# 銘柄コードを整数型に変換（先頭ゼロ落ち防止）
df_tickers["コード"] = df_tickers["コード"].astype(str).str.zfill(4)

# 確認
print(df_tickers.head())

# Ticker.Tの形式に変更
ticker_list = df_tickers["コード"].astype(str) + ".T"

# スクリーニング条件
roe_threshold = 10    # ROE > 10%
per_threshold = 15    # PER < 15
opm_threshold = 10    # 営業利益率 > 10%

def fetch_and_filter(ticker, index, total):
    stock = yf.Ticker(ticker)
    try:
        time.sleep(2)  # 2秒の待機（アクセス制限回避）
        info = stock.get_info()  # 実行日の財務データを取得してます。
        roe = info.get("returnOnEquity", None) * 100 if info.get("returnOnEquity") is not None else None
        per = info.get("trailingPE", None)
        opm = info.get("operatingMargins", None) * 100 if info.get("operatingMargins") is not None else None

        if roe is None or per is None or opm is None:
            return None
            
        
        if roe > roe_threshold and per < per_threshold and opm > opm_threshold: #ここが雑草取りの本丸
            return {
                "Ticker": ticker,
                "ROE": roe,
                "PER": per,
                "営業利益率": opm
            }
    except Exception as e:
        print(f"Error processing {ticker}: {e}")
    finally:
        
        progress = (index + 1) / total * 100 # 進行状況の表示
        print(f"Processing {ticker} ({index + 1}/{total} - {progress:.2f}%)")
    return None

# 並列処理の実行（Timesleepで遅くなるのを緩和したい）
total_tickers = len(ticker_list)
filtered_stocks = []
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as executor:
    futures = [executor.submit(fetch_and_filter, ticker, i, total_tickers) for i, ticker in enumerate(ticker_list)]
    for future in concurrent.futures.as_completed(futures):
        result = future.result()
        if result:
            filtered_stocks.append(result)

# 結果をデータフレームに
df_filtered = pd.DataFrame(filtered_stocks)

# スクリーニング結果表示
print(df_filtered)

# 保存先パス（Drive内の好きな場所に合わせて書く）
today = pd.Timestamp.today().strftime("%Y%m%d")
output_path = f'results/1st/1st_filtered_prime_{today}.csv'

# CSVとして保存
df_filtered.to_csv(output_path, index=False)

print(f"Saved to {output_path}")
