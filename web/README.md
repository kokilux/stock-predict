# web/ — unified Vercel deployment

This directory is the single source Vercel deploys: the same static
dashboard as `docs/` (GitHub Pages) **plus** the live-data API
(`api/history.js`), served from one origin so the frontend can call
`/api/history` as a same-origin relative path — no CORS, no hardcoded
cross-origin URL, no second deployment pipeline.

It is **generated**, not hand-edited:

```
cd backend && source .venv/bin/activate
python ../scripts/build_static_site.py
```

The script (`scripts/build_static_site.py`) regenerates `docs/data/*.json`
from the backend engine, then produces two outputs from the same data and
`frontend/` source:

- `docs/` — GitHub Pages mirror. No server of its own, so
  `window.API_CONFIG.liveApiBase` is pinned to the standalone
  `stock-predict-live-api.vercel.app` project and `api.js` calls it
  cross-origin (CORS is permissive on that endpoint).
- `web/` (this directory) — unified Vercel deployment. `liveApiBase` is left
  unset, so `api.js`'s default (same-origin, relative `/api/history`)
  applies, and `web/api/history.js` (copied from `vercel-api/`) answers it
  directly, no cross-origin hop needed.

`web/data` is a relative symlink to `../docs/data` (not a copy) so the
~20MB generated dataset isn't duplicated in git. Vercel's git-based deploy
clones the whole repo, so the symlink resolves fine as long as the
project's Root Directory is set to `web`.

See `vercel-api/README.md` for the API's scope/rationale/limitations —
`web/api/history.js` and `web/package.json` are plain copies of that
project, kept in sync by the build script.

GitHub Pages (`docs/`) is kept running as a secondary, API-less mirror —
nothing here removes it, it just stops being required for the dashboard to
show live data.
