// Diagnostic: sleeps for `?ms=` (default 5000) before responding, to find
// the practical timeout ceiling of whatever HTTP client is used to trigger
// this endpoint (fetch_page has shown signs of timing out well before this
// function's own 60s maxDuration on long real-data cron-refresh runs).
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ms = Math.min(55000, Number((req.query && req.query.ms) || 5000));
  await new Promise((r) => setTimeout(r, ms));
  res.status(200).json({ ok: true, slept_ms: ms, time: new Date().toISOString() });
};
