# stock-predict

東証プライム市場の銘柄を対象にしたスクリーニング／バックテスト研究用リポジトリに、
**J.A.R.V.I.S. 風デイトレーダー向けダッシュボード**（`backend/` + `frontend/`）を追加したもの。

See also: [`IMPROVEMENTS.md`](./IMPROVEMENTS.md) (code review, priority-ordered),
[`ACCURACY.md`](./ACCURACY.md) (精度改善施策), and
[`STRATEGIES.md`](./STRATEGIES.md) (複数戦略のバックテスト比較と採用判断).

**🔗 公開デモ (GitHub Pages, 静的ビルド):** `https://<owner>.github.io/<repo>/`
（`master` マージ後に有効化。ビルド方法は本README末尾を参照）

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
    backtest.py      シグナル駆動バックテストエンジン（取引コスト込み、ノンオーバーラップ）
    strategies.py    6つの具体的な売買戦略の定義（詳細は STRATEGIES.md）
    universe.py      data_j.xls からプライム市場銘柄一覧を読み込み
    backtest_store.py backtest_metrics.json（実データ）の読み込みと市場サマリー
    market_sim.py    価格シミュレーター（下記「重要な制約」を参照）
    main.py          FastAPI アプリ本体（REST + WebSocket + 静的配信）
  scripts/
    strategy_report.py    全銘柄×全戦略のバックテスト比較レポート（STRATEGIES.md の再現用）
  tests/            pytest（29 tests, 指標・スコア・戦略シグナル・バックテストの数値検証）
frontend/       依存ライブラリなしの Vanilla JS/Canvas 製 HUD ダッシュボード
  api.js          データアクセス層（動的=FastAPI / 静的=GitHub Pages JSON を同じ関数で抽象化）
scripts/
  build_static_site.py  frontend/ + backend/app/ のロジックから docs/ に静的サイトを書き出す
docs/           `build_static_site.py` が生成する GitHub Pages 公開用の静的ビルド（コミット対象）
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
- **戦略バー（新機能）**: 上部に6つの戦略カード（MACDゴールデンクロス、
  移動平均ゴールデンクロス、ボリンジャーバンド逆張り、トレンドフォロー、
  出来高ブレイクアウト、RSI押し目買い）を表示し、各カードに集計シャープ
  レシオ・CAGR・勝率・判定バッジ（推奨/条件付き/非推奨/判定不能）を表示。
  クリックで戦略を切り替えると、スクリーナーとチャートが選択した戦略の
  シグナル・バックテスト結果で再描画される。デフォルトは検証の結果
  最も安定していた `macd_bullish_cross`（詳細は `STRATEGIES.md`）。
- **AI スクリーナー**: 選択中の戦略のシグナル点灯状況とバックテスト成績
  （シャープレシオ等）を合成した「AIコンフィデンス」でプライム銘柄を
  ランキング。
- **銘柄チャート**: ローソク足 + SMA20/50 + ボリンジャーバンド + RSI + MACD
  に加え、選択中の戦略のエントリー/エグジット点をマーカー表示
  （すべて Canvas 手描画、外部チャートライブラリ非依存）。チャート下の
  「戦略結果バー」に、その銘柄でのバックテスト成績と Buy&Hold との比較を表示。
- **検索**: 銘柄（コード／銘柄名／セクター）をインクリメンタル検索。
- **ウォッチリスト + ライブティッカー**: 動的モードでは WebSocket
  (`/ws/ticks`) で1秒ごとに疑似ティックを配信し、静的（GitHub Pages）モード
  ではブラウザ内で同じ統計（年率ボラティリティ）を使ったランダムウォークを
  クライアント側シミュレーションして同等の体験を提供する（`frontend/api.js`）。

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

### 戦略のバックテスト比較（再現方法）

```bash
cd backend
source .venv/bin/activate
python scripts/strategy_report.py
```

6戦略すべてを全銘柄・500日分の疑似データでバックテストし、戦略ごとの
平均シャープレシオ・CAGR・勝率・カバレッジ（十分な取引回数があった銘柄数）
を一覧表示する。結果と採用判断は `STRATEGIES.md` にまとめてある。

## 3. GitHub Pages 版（静的ビルド）

FastAPI バックエンドは GitHub Pages では動かせないため、`docs/` に
全戦略・全銘柄（サンプル220銘柄）分のスクリーナー/チャート/バックテスト結果を
JSON として書き出した**静的ビルド**を用意している。`frontend/api.js` が
`window.API_CONFIG.static` フラグを見て、同じ `app.js` のコードから
「FastAPIを叩く」か「`docs/data/*.json` を読む」かを切り替える。
ライブティッカーも、静的版では各銘柄の年率ボラティリティを使った
擬似ランダムウォークをブラウザ内で生成することで、WebSocketなしで
同等の体験を再現している。

### ビルド方法

```bash
cd backend
source .venv/bin/activate
python ../scripts/build_static_site.py
# → docs/ 以下に index.html, api.js, app.js, styles.css, data/*.json が生成される
```

### 公開手順

1. 上記ビルドを実行し、`docs/` の変更をコミット・プッシュする。
2. GitHub リポジトリの Settings → Pages で、Source を
   "Deploy from a branch"、Branch を対象ブランチ（マージ後は `master`）の
   `/docs` フォルダに設定する。
3. 数分後に `https://<owner>.github.io/<repo>/` でダッシュボードが閲覧できる。

静的版は定点スナップショットであり、裏側でデータが自動更新されるわけでは
ない（動的版はキャッシュを60秒ごとに再計算する）。最新の戦略評価を反映した
い場合は `build_static_site.py` を再実行して `docs/` を更新・再コミットする。

## 4. 今後の拡張ポイント

- `ACCURACY.md` の施策（ウォークフォワード検証、取引コストモデルの精緻化、
  特徴量追加、Triple-Barrier ラベリング、MLアンサンブル等）を
  `backend/app/` のエンジンに順次実装する。
- `market_sim.py` を実データソース（`yfinance` や証券会社API）に差し替え、
  本番の取引時間中は WebSocket で真のティックを配信する。
- `IMPROVEMENTS.md` に挙げた既存スクリプトの不具合（出力ディレクトリ未作成、
  例外の握りつぶし、RSI計算の不整合など）を修正する。
