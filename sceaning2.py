# -----------------------------
# 環境準備
# -----------------------------
import yfinance as yf
import pandas as pd
import numpy as np
import matplotlib.pyplot as plt
import os
import time

# -----------------------------
# 日付リスト
# -----------------------------
date_list = [
    "2025-09-24"
]

# -----------------------------
# スクリーニング条件定義（複数パターン）
# -----------------------------
screening_conditions = [
    {"name": "pattern1", "rsi_range": (25, 50), "ma_eps": 0.02, "slope_period": 5, "slope_thresh": 0.02},
    {"name": "pattern2", "rsi_range": (25, 50), "ma_eps": 0.02, "slope_period": 5, "slope_thresh": 0.04},
    # （以下 必要に応じて続く）
]

# -----------------------------
# 日付ごとの処理
# -----------------------------
for today in date_list:
    print(f"▶ 処理開始: {today}")

    # その日付に対応する1stスクリーニング結果を読み込み
    input_csv_path = f'results/1st/1st_filtered_prime_{today}.csv'
    df_list = pd.read_csv(input_csv_path)

    # 出力先ディレクトリ作成
    output_dir = f'results/2nd/2nd_32pts_slope5_{today}'
    os.makedirs(output_dir, exist_ok=True)


    # -----------------------------
    # TOPIX連動ETF（1306.T）から地合いスコアを算出
    # -----------------------------
    df_score = yf.download("1306.T", start="2020-01-01", end=today)
    if isinstance(df_score.columns, pd.MultiIndex):
        df_score.columns = df_score.columns.get_level_values(0)
    df_score = df_score.rename(columns={"Open": "Open", "High": "High", "Low": "Low", "Close": "Close", "Volume": "Volume"})
    
    df_score["MA25"] = df_score["Close"].rolling(25).mean()
    df_score["MA75"] = df_score["Close"].rolling(75).mean()
    df_score["MA25_diff"] = (df_score["Close"] - df_score["MA25"]) / df_score["MA25"]
    df_score["5d_return"] = df_score["Close"].pct_change(5)
    
    delta = df_score['Close'].diff()
    gain = np.where(delta > 0, delta, 0)
    loss = np.where(delta < 0, -delta, 0)
    avg_gain = pd.Series(gain, index=df_score.index).rolling(14).mean()
    avg_loss = pd.Series(loss, index=df_score.index).rolling(14).mean()
    rs = avg_gain / (avg_loss + 1e-10)
    df_score['RSI'] = 100 - (100 / (1 + rs))
    
    df_score['score'] = 0
    df_score['score'] += (df_score['5d_return'] > 0.01).astype(int)
    df_score['score'] += (df_score['MA25_diff'] > 0).astype(int)
    df_score['score'] += (df_score['RSI'] > 55).astype(int)
    df_score['score'] -= (df_score['RSI'] < 45).astype(int)
    df_score['score'] -= (df_score['5d_return'] < -0.01).astype(int)
    df_score['score'] -= (df_score['MA25_diff'] < 0).astype(int)

    # -----------------------------
    # スクリーニング条件別ループ
    # -----------------------------
    summary = []
    
    for cond in screening_conditions:
        result = []
        chart_dir = f"{output_dir}/charts_{cond['name']}"
        os.makedirs(chart_dir, exist_ok=True)
    
        for _, row in df_list.iterrows():
            ticker = row["Ticker"]
            df = yf.download(ticker, start="2020-12-01", end=today)
            time.sleep(0.7)
            print(ticker)
    
            if isinstance(df.columns, pd.MultiIndex):
                df.columns = df.columns.get_level_values(0)
            if df.empty or len(df) < 75:
                continue
    
            df["MA_5"] = df["Close"].rolling(5).mean()
            df["MA_25"] = df["Close"].rolling(25).mean()
            df["MA_75"] = df["Close"].rolling(75).mean()
    
            delta = df["Close"].diff().values.flatten()
            gain = np.where(delta > 0, delta, 0)
            loss = np.where(delta < 0, -delta, 0)
            avg_gain = pd.Series(gain, index=df.index).rolling(14).mean()
            avg_loss = pd.Series(loss, index=df.index).rolling(14).mean()
            rs = avg_gain / (avg_loss + 1e-10)
            df["RSI"] = 100 - (100 / (1 + rs))
            df["MA_5_slope"] = df["MA_5"].diff(cond["slope_period"]) / cond["slope_period"]
    
            # 判定
            try:
                screening_date = pd.Timestamp(today)
                if screening_date not in df.index:
                    screening_date = df.index[df.index.get_indexer([screening_date], method="nearest")[0]]
    
                last_row = df.loc[screening_date]
                close_last = float(last_row["Close"])
                ma5_last = float(last_row["MA_5"])
                ma25_last = float(last_row["MA_25"])
                ma75_last = float(last_row["MA_75"])
                slope_last = float(df["MA_5_slope"].loc[screening_date])
                rsi_last = float(last_row["RSI"])
            except:
                continue
    
            epsilon = close_last * cond["ma_eps"]
            trend_flag = (abs(ma5_last - ma25_last) < epsilon and abs(ma25_last - ma75_last) < epsilon and slope_last > cond["slope_thresh"])
            rsi_flag = (cond["rsi_range"][0] < rsi_last < cond["rsi_range"][1])
    
            if trend_flag and rsi_flag:
                screening_idx = df.index.get_loc(screening_date)
    
                returns = {}
                for days in [30, 60, 90]:
                    if screening_idx + days < len(df):
                        future_price = df["Close"].iloc[screening_idx + days]
                        past_price = df["Close"].iloc[screening_idx]
                        returns[f"Return({days}d)%"] = (future_price - past_price) / past_price * 100
                    else:
                        returns[f"Return({days}d)%"] = np.nan
    
                result.append({
                    "Ticker": ticker,
                    "Return(30d)%": returns["Return(30d)%"],
                    "Return(60d)%": returns["Return(60d)%"],
                    "Return(90d)%": returns["Return(90d)%"]
                })

                # グラフの作成
                fig, axs = plt.subplots(2, 1, figsize=(10, 6))
                axs[0].plot(df.index, df["Close"], label="Close")
                axs[0].plot(df.index, df["MA_5"], label="MA_5")
                axs[0].plot(df.index, df["MA_25"], label="MA_25")
                axs[0].plot(df.index, df["MA_75"], label="MA_75")
                axs[0].legend()
                axs[1].plot(df.index, df["RSI"], label="RSI")
                axs[1].axhline(70, color='r', linestyle='--')
                axs[1].axhline(30, color='g', linestyle='--')
                axs[1].legend()
                plt.tight_layout()
                plt.savefig(f"{chart_dir}/{ticker}.png")
                plt.close()
                
        # 条件ごとのリスト保存
        df_result = pd.DataFrame(result)
        df_result.to_csv(f"{output_dir}/result_{cond['name']}_{today}.csv", index=False)
        
        mean_return30 = df_result["Return(30d)%"].mean() if not df_result.empty else np.nan
        win_rate30 = (df_result["Return(30d)%"] > 0).mean() * 100 if not df_result.empty else np.nan
        
        summary.append({
        "Pattern": cond["name"],
        "銘柄数": len(df_result),
        "平均リターン(30日)%": round(mean_return30, 2),
        "勝率(30日後にプラス)%": round(win_rate30, 2),
        })
        
        # summaryを保存
        pd.DataFrame(summary).to_csv(f"{output_dir}/summary_32pts_slope5_{today}.csv", index=False)
        
        print(f"✅ {today} 完了")
        
        print("全日付 完了")
