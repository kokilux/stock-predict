// Minimal Supabase PostgREST client built on the Node built-in `fetch` —
// deliberately no @supabase/supabase-js dependency (see vercel-api/README.md
// for why: Vercel's build container hit a reproducible npm bug installing
// any package.json for this project). The service-role key is used
// server-side only (never exposed to the browser) so writes bypass RLS.

function getConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured");
  }
  return { url: url.replace(/\/+$/, ""), key };
}

// Bulk upsert rows into `table`, keyed on `onConflict` (comma-separated
// column list, e.g. "ticker" or "id").
async function upsert(table, rows, onConflict) {
  if (!rows.length) return;
  const cfg = getConfig();
  const resp = await fetch(`${cfg.url}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
    method: "POST",
    headers: {
      apikey: cfg.key,
      Authorization: `Bearer ${cfg.key}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates",
    },
    body: JSON.stringify(rows),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`supabase upsert into ${table} failed: HTTP ${resp.status} ${text.slice(0, 300)}`);
  }
}

// Delete rows from `table` whose `column` is NOT IN `keepValues` — used to
// prune tickers that drop out of the universe sample (rare, but keeps the
// cache from accumulating stale rows forever).
async function deleteNotIn(table, column, keepValues) {
  if (!keepValues.length) return;
  const cfg = getConfig();
  const inList = keepValues.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(",");
  const resp = await fetch(`${cfg.url}/rest/v1/${table}?${encodeURIComponent(column)}=not.in.(${inList})`, {
    method: "DELETE",
    headers: {
      apikey: cfg.key,
      Authorization: `Bearer ${cfg.key}`,
      Prefer: "return=minimal",
    },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`supabase delete from ${table} failed: HTTP ${resp.status} ${text.slice(0, 300)}`);
  }
}

async function insert(table, row) {
  const cfg = getConfig();
  const resp = await fetch(`${cfg.url}/rest/v1/${table}`, {
    method: "POST",
    headers: {
      apikey: cfg.key,
      Authorization: `Bearer ${cfg.key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify([row]),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`supabase insert into ${table} failed: HTTP ${resp.status} ${text.slice(0, 300)}`);
  }
  const rows = await resp.json();
  return rows && rows[0];
}

// Reads every row of `table` (optionally a narrowed `columns` select list).
// Used by cron-refresh's finalize mode to rebuild the aggregate cache
// tables (screener/strategies/market-pulse) purely from whatever is
// already sitting in stock_predict_ticker_cache, with no Yahoo calls --
// fast enough to run inside tools with a short request timeout.
async function selectAll(table, columns) {
  const cfg = getConfig();
  const cols = encodeURIComponent(columns || "*");
  const resp = await fetch(`${cfg.url}/rest/v1/${table}?select=${cols}`, {
    headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`supabase select from ${table} failed: HTTP ${resp.status} ${text.slice(0, 300)}`);
  }
  return resp.json();
}

module.exports = { upsert, deleteNotIn, insert, selectAll };
