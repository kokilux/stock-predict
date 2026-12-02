"""Builds the static dashboard sites into docs/ (GitHub Pages) and web/
(unified Vercel deployment).

There is no per-ticker/per-strategy data pre-baking here any more: the
dashboard (frontend/api.js) now reads market pulse, strategy verdicts,
screener rows, per-ticker candles/indicators/backtests, and the ticker
universe directly from Supabase at runtime (a daily scheduled job,
vercel-api/api/cron-refresh.js, keeps that cache filled with REAL Yahoo
Finance data for a ~220-ticker sample of the Tokyo Stock Exchange Prime
market — see vercel-api/README.md). That means docs/ and web/ only differ
in two small ways:

- docs/ (GitHub Pages) has no API of its own, so it points liveApiBase at
  the standalone Vercel deployment explicitly for the on-demand same-day
  overlay fetch (api.js's withLiveDailyOverlay).
- web/ (the unified Vercel deployment) also ships vercel-api's serverless
  functions (api/history.js, api/cron-refresh.js) + vercel.json (which
  declares the daily cron schedule), since that's where they actually run.

Usage:
    python scripts/build_static_site.py
"""
from __future__ import annotations

import shutil
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = REPO_ROOT / "frontend"
DOCS_DIR = REPO_ROOT / "docs"
VERCEL_API_DIR = REPO_ROOT / "vercel-api"
WEB_DIR = REPO_ROOT / "web"
LIVE_API_URL = "https://stock-predict-live-api.vercel.app"

FRONTEND_FILES = ["index.html", "styles.css", "app.js", "api.js", "indicators.js", "strategies.js"]


def _copy_frontend(dest_dir: Path, *, live_api_base: str | None) -> str:
    dest_dir.mkdir(parents=True, exist_ok=True)
    for name in FRONTEND_FILES:
        shutil.copy(FRONTEND_DIR / name, dest_dir / name)

    build_time = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime())
    config = '{ static: true }' if not live_api_base else f'{{ static: true, liveApiBase: "{live_api_base}" }}'
    config_script = (
        f"<script>window.API_CONFIG = {config};"
        f' window.STATIC_BUILD_TIME = "{build_time}";</script>\n'
    )
    index_path = dest_dir / "index.html"
    html = index_path.read_text(encoding="utf-8")
    html = html.replace('<script src="api.js"></script>', config_script + '<script src="api.js"></script>')
    index_path.write_text(html, encoding="utf-8")
    return build_time


def build():
    t0 = time.time()

    # --- docs/ = GitHub Pages mirror (frontend only, no API) --------------
    # docs/data/ used to hold ~230 pre-baked simulated JSON files (one per
    # ticker + one per strategy screener); the dashboard now reads
    # everything live from Supabase instead, so that directory is obsolete.
    stale_data_dir = DOCS_DIR / "data"
    if stale_data_dir.exists():
        shutil.rmtree(stale_data_dir)
    build_time = _copy_frontend(DOCS_DIR, live_api_base=LIVE_API_URL)
    (DOCS_DIR / ".nojekyll").write_text("")
    n_files = sum(1 for _ in DOCS_DIR.rglob("*") if _.is_file())
    print(f"done in {time.time() - t0:.1f}s -> {DOCS_DIR} ({n_files} files)")

    # --- web/ = unified Vercel deployment (dashboard + serverless API) ---
    if WEB_DIR.exists():
        shutil.rmtree(WEB_DIR)
    WEB_DIR.mkdir(parents=True)
    _copy_frontend(WEB_DIR, live_api_base=None)
    # A real copy, not a symlink: Vercel's static-file upload step does not
    # follow symlinks that point outside the deployment's rootDirectory.
    shutil.copytree(VERCEL_API_DIR / "api", WEB_DIR / "api")
    shutil.copytree(VERCEL_API_DIR / "lib", WEB_DIR / "lib")
    shutil.copy(VERCEL_API_DIR / "universe.json", WEB_DIR / "universe.json")
    shutil.copy(VERCEL_API_DIR / "vercel.json", WEB_DIR / "vercel.json")
    shutil.copy(VERCEL_API_DIR / "package.json", WEB_DIR / "package.json")

    web_n_files = sum(1 for _ in WEB_DIR.rglob("*") if _.is_file())
    print(f"done            -> {WEB_DIR} ({web_n_files} files)")
    print(f"build time stamp: {build_time}")


if __name__ == "__main__":
    build()
