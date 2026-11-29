# stock-predict

東証プライム市場の銘柄を対象にしたスクリーニング／バックテスト研究用リポジトリに、
**J.A.R.V.I.S. 風デイトレーダー向けダッシュボード**（`backend/` + `frontend/`）を追加したもの。

See also: [`IMPROVEMENTS.md`](./IMPROVEMENTS.md) (code review, priority-ordered)
and [`ACCURACY.md`](./ACCURACY.md) (精度改善施策, Japanese).

## 1. 既存の研究パイプライン

```
data_j.xls  (JPXの上場銘柄一覧スナップショット)
     │
     ▼
screaning1.py   ── ROE/PER/営業利益率でプライム銘柄を一次スクリーニング
     │  → results/1st/1st_filtered_prime_<date>.csv
     ▼
sceaning2.py    ── RSI・移動平均トレンドで二次スクリーニング + 30/60/90日後リターン検証
     │  → results/2nd/...
     ▼
kabu.ipynb      ── スコアリング + 週次バックテスト（→ backtest_metrics.json）
AIStockPred.ipynb ── LSTM/PyTorch による価格予測の実験ノート（未完成, 要修正）
```

これらは単体の研究スクリプト／ノートブックであり、まだテストや共通モジュール化
されていない（詳細は `IMPROVEMENTS.md`）。このブランチでは `kabu.ipynb` の
中核ロジック（指標計算・スコアリング・バックテスト）を `backend/app/` に
**テスト付きの Python モジュールとして抽出**し、それをダッシュボードのバックエンド
エンジンとして再利用している。

## 2. J.A.R.V.I.S. トレーディングダッシュボード

```
backend/        FastAPI バックエンド（スクリーニング/スコアリング/バックテストAPI + WebSocket）
  app/
    indicators.py   SMA/EMA/RSI/MACD/ボリンジャーバンド（テスト済み）
    scoring.py       モメンタム・トレンド・出来高スコアリング（kabu.ipynbから抽出・修正）
    backtest.py      週次スイングトレードのバックテスト（取引コスト込み）
    universe.py      data_j.xls からプライム市場銘柄一覧を読み込み
    backtest_store.py backtest_metrics.json（実データ）の読み込みと市場サマリー
    market_sim.py    価格シミュレーター（下記「重要な制約」を参照）
    main.py          FastAPI アプリ本体（REST + WebSocket + 静的配信）
  tests/            pytest（17 tests, 指標・スコア・バックテストの数値検証）
frontend/       依存ライブラリなしの Vanilla JS/Canvas 製 HUD ダッシュボード
```

### 重要な制約: 価格は「シミュレーション」データ

このサンドボックス環境は outbound 通信が `github.com` / `pypi.org` /
`registry.npmjs.org` 等の許可リストに限定されており、Yahoo Finance
（`yfinance` が使う `query1/2.finance.yahoo.com`）には到達できない。
そのため `market_sim.py` は、**このリポジトリ内の実際のバックテスト結果
(`backtest_metrics.json`)** から各銘柄のドリフト・ボラティリティを取り出し、
それを元にした幾何ブラウン運動で疑似的な日足チャート・疑似ティックを
生成している（銘柄ごとに決定論的なシードを使うため、セッション内では
チャートが安定する）。

実運用でYahoo Finance等に接続できる環境にデプロイする場合は、
`backend/app/market_sim.py` の `synthetic_ohlcv` / `next_tick` を
`kabu.ipynb` の `DataProvider.fetch_history`（= 実際の `yfinance` 呼び出し）
に差し替えるだけでよい。`indicators.py` / `scoring.py` / `backtest.py` は
入力が `Open/High/Low/Close/Volume` の DataFrame である限り変更不要。

ダッシュボードの UI にも同様の注意書きをフッターに常時表示している。

### ダッシュボードの機能

- **MARKET PULSE ゲージ**: `backtest_metrics.json` 全銘柄（1,607銘柄）の
  平均シャープレシオ等から算出した「地合いスコア」と RISK-ON/NEUTRAL/RISK-OFF
  判定。
- **AI スクリーナー**: モメンタムスコア（テクニカル）とバックテストの
  シャープレシオを合成した「AIコンフィデンス」でプライム銘柄をランキング。
- **銘柄チャート**: ローソク足 + SMA20/50 + ボリンジャーバンド + RSI + MACD
  （すべて Canvas 手描画、外部チャートライブラリ非依存）。
- **検索**: 1,618銘柄（コード／銘柄名／セクター）をインクリメンタル検索。
- **ウォッチリスト + ライブティッカー**: WebSocket (`/ws/ticks`) で1秒ごとに
  疑似ティックを配信し、上部のマーキー表示と銘柄価格をリアルタイム更新。

### 起動方法

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000
# ブラウザで http://localhost:8000 を開く
```

### テスト

```bash
cd backend
source .venv/bin/activate
python -m pytest tests/ -v
```

## 3. 今後の拡張ポイント

- `ACCURACY.md` の施策（ウォークフォワード検証、取引コストモデルの精緻化、
  特徴量追加、Triple-Barrier ラベリング、MLアンサンブル等）を
  `backend/app/` のエンジンに順次実装する。
- `market_sim.py` を実データソース（`yfinance` や証券会社API）に差し替え、
  本番の取引時間中は WebSocket で真のティックを配信する。
- `IMPROVEMENTS.md` に挙げた既存スクリプトの不具合（出力ディレクトリ未作成、
  例外の握りつぶし、RSI計算の不整合など）を修正する。
