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
backend/        FastAPI バックエンド（実データキャッシュの読み取り専用プロキシAPI）
  app/
    indicators.py   SMA/EMA/RSI/MACD/ボリンジャーバンド（テスト済み）
    scoring.py       モメンタム・トレンド・出来高スコアリング（kabu.ipynbから抽出・修正）
    backtest.py      シグナル駆動バックテストエンジン（取引コスト込み、ノンオーバーラップ）
    strategies.py    6つの具体的な売買戦略の定義（詳細は STRATEGIES.md）
    universe.py      data_j.xls からプライム市場銘柄一覧を読み込み
    main.py          FastAPI アプリ本体（REST + 静的配信、Supabaseキャッシュへの読み取り専用プロキシ）
  tests/            pytest（29 tests, 指標・スコア・戦略シグナル・バックテストの数値検証）
frontend/       依存ライブラリなしの Vanilla JS/Canvas 製 HUD ダッシュボード
  api.js          データアクセス層。market pulse / 戦略 / スクリーナー / 銘柄詳細 / 銘柄検索は
                  すべてブラウザから直接 Supabase の実データキャッシュを読む（GitHub Pages・
                  Vercel・ローカルで共通）
vercel-api/     Node製サーバーレス関数（Vercelにデプロイ、実データ取得を担当）
  api/history.js      選択中銘柄/ウォッチリストの当日終値をオンデマンドで取得
  api/cron-refresh.js 毎営業日17時(JST)にYahoo Financeから約220銘柄分の実データを取得し、
                      指標・6戦略のバックテスト・AIスクリーナー順位・市況指数を再計算して
                      Supabaseに書き込む（vercel.json の Cron Jobs で起動）
scripts/
  build_static_site.py  frontend/ + vercel-api/ から docs/ と web/ を書き出す
docs/           GitHub Pages 公開用の静的ビルド（コミット対象、フロントエンドのみ）
web/            Vercel 統合デプロイ用ビルド（フロントエンド + vercel-api のAPI、コミット対象）
```

### データソース: すべて実データ(Yahoo Finance経由)、疑似/シミュレーションデータなし

このリポジトリのサンドボックス環境は outbound 通信が `github.com` /
`pypi.org` / `registry.npmjs.org` 等の許可リストに限定されており、Yahoo
Finance には到達できない。そのため以前はダッシュボードの価格データ
（チャート・AIスクリーナー・戦略バックテストすべて）を `market_sim.py` の
幾何ブラウン運動で生成した疑似データでまかなっていたが、現在はすべて廃止し、
Vercel上で動く `vercel-api/api/cron-refresh.js` が実際にYahoo Financeへ
アクセスして実データを取得・計算する構成に置き換えた:

1. `vercel-api/api/cron-refresh.js` が毎営業日17時(JST)頃、JPXプライム市場の
   実サンプル約220銘柄（`vercel-api/universe.json`）それぞれについて
   Yahoo Financeの日足OHLCV（過去2年分）を取得。
2. 取得した実データから指標（RSI/MACD/ボリンジャーバンド/SMA）・AIスコア・
   6戦略すべてのバックテスト・AIコンフィデンス・推奨戦略判定・市況指数
   （MARKET PULSE）を計算。
3. 結果をSupabaseの `stock_predict_*_cache` テーブルに書き込む。
4. ダッシュボード（`frontend/api.js`）はブラウザから直接これらのテーブルを
   読み取り専用キー(anon key, RLSで read-only)で読む。GitHub Pages・Vercel・
   ローカルdevサーバーのどこから見ても同じ実データが表示される。
5. 選択中銘柄だけは追加で `vercel-api/api/history.js` を叩き、スケジュール
   更新後に確定した当日終値があればその場で上書き表示する
   (`data_mode: "live"`)。

バックエンド(`backend/app/main.py`)もこの同じSupabaseキャッシュを読む
REST APIになっている(`httpx` 経由)。ただしフロントエンドは直接Supabaseを
読むため、`main.py` を経由するのはこのAPIを直接叩く他のクライアント向け。
このサンドボックス自体はSupabaseにも到達できないため、ここで
`uvicorn` を起動してもこれらのエンドポイントは失敗する — それは想定通りで、
実際にインターネットに到達できる環境で動かすためのバックエンドである。

ダッシュボードの UI にも同様の説明をフッターに常時表示している。

### ダッシュボードの機能

- **MARKET PULSE ゲージ**: 実データキャッシュの約220銘柄について、固定
  サイクルのベースラインバックテスト（戦略非依存）から算出した平均
  シャープレシオ等を使った「地合いスコア」と RISK-ON/NEUTRAL/RISK-OFF 判定。
- **戦略バー**: 上部に6つの戦略カード（MACDゴールデンクロス、移動平均
  ゴールデンクロス、ボリンジャーバンド逆張り、トレンドフォロー、出来高
  ブレイクアウト、RSI押し目買い）を表示し、各カードに実データでの集計
  シャープレシオ・CAGR・勝率・判定バッジ（推奨/条件付き/非推奨/判定不能）を
  表示。クリックで戦略を切り替えると、スクリーナーとチャートが選択した
  戦略のシグナル・バックテスト結果で再描画される。
- **AI スクリーナー**: 選択中の戦略のシグナル点灯状況と実データでのバック
  テスト成績（シャープレシオ等）を合成した「AIコンフィデンス」で実サンプル
  銘柄をランキング。
- **銘柄チャート**: 実際の日足ローソク足 + SMA20/50 + ボリンジャーバンド +
  RSI + MACD に加え、選択中の戦略のエントリー/エグジット点をマーカー表示
  （すべて Canvas 手描画、外部チャートライブラリ非依存）。チャート下の
  「戦略結果バー」に、その銘柄でのバックテスト成績と Buy&Hold との比較を表示。
- **検索**: 実サンプル銘柄（コード／銘柄名／セクター）をインクリメンタル検索。
- **ウォッチリスト**: 実際に取得できた最新の日足終値を数分おきに再取得して
  表示(`frontend/app.js::refreshWatchlistQuotes`)。市場が閉まっている時間
  帯に価格が動いているように見せる擬似ティックは廃止済み。

### 起動方法

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000
# ブラウザで http://localhost:8000 を開く
# （frontend/api.js が直接Supabaseの実データキャッシュを読むため、
#   このマシンにインターネット接続があればそのまま実データで動作する）
```

### テスト

```bash
cd backend
source .venv/bin/activate
python -m pytest tests/ -v
```

## 3. 静的ビルド (GitHub Pages / Vercel)

```bash
python scripts/build_static_site.py
# → docs/  (GitHub Pages用、フロントエンドのみ)
# → web/   (Vercel統合デプロイ用、フロントエンド + vercel-api/api + vercel.json)
```

どちらのビルドも `frontend/api.js` がSupabaseの実データキャッシュを直接
読むので、データの再生成は不要(もう `docs/data/*.json` のような事前計算
JSONは生成しない)。このスクリプトが毎回やるのは、フロントエンドのファイル
コピーと、`window.API_CONFIG`(GitHub Pagesは `liveApiBase` を明示的に
Vercelの本番URLに向ける)の注入だけ。

実データ自体の更新は `vercel-api/api/cron-refresh.js` が
Vercel Cron Jobs(`vercel.json`)経由で毎営業日自動実行する。手動で即時更新
したい場合は `GET https://stock-predict-live-api.vercel.app/api/cron-refresh?secret=<CRON_SECRET>`
を叩く(`CRON_SECRET` はVercelプロジェクトの環境変数)。

### 公開手順 (GitHub Pages)

1. `docs/` の変更をコミット・プッシュする。
2. GitHub リポジトリの Settings → Pages で、Source を
   "Deploy from a branch"、Branch を対象ブランチ（マージ後は `master`）の
   `/docs` フォルダに設定する。
3. 数分後に `https://<owner>.github.io/<repo>/` でダッシュボードが閲覧できる。

### 公開手順 (Vercel)

`stock-predict-live-api` プロジェクト(rootDirectory: `web/`)が本リポジトリに
Git連携済みで、`master` へのマージで自動デプロイされる
(`https://stock-predict-live-api.vercel.app/`)。

## 4. 今後の拡張ポイント

- `ACCURACY.md` の施策（ウォークフォワード検証、取引コストモデルの精緻化、
  特徴量追加、Triple-Barrier ラベリング、MLアンサンブル等）を
  `backend/app/` のエンジンに順次実装する。
- 実データのユニバースを約220銘柄からJPXプライム全銘柄に拡大する
  （Vercel Cron Jobsの実行時間制限・Yahoo Financeの非公式APIへの負荷が
  ボトルネック）。
- `IMPROVEMENTS.md` に挙げた既存スクリプトの不具合（出力ディレクトリ未作成、
  例外の握りつぶし、RSI計算の不整合など）を修正する。
