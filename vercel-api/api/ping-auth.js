// Diagnostic: exercises the exact same auth-check code path as
// cron-refresh.js, without any of the heavy Yahoo/Supabase work, to
// isolate whether cron-refresh.js's failures are due to the auth check
// itself or something in the bulk-processing logic below it.
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers["authorization"];
    const querySecret = req.query && req.query.secret;
    const ok = authHeader === `Bearer ${cronSecret}` || querySecret === cronSecret;
    if (!ok) {
      res.status(401).json({ error: "unauthorized", hasSecret: !!cronSecret });
      return;
    }
  }

  res.status(200).json({ ok: true, authed: true, time: new Date().toISOString() });
};
