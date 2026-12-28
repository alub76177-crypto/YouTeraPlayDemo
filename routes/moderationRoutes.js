const express = require("express");
const { pool } = require("../db/pool");
const { logLine, clientIp } = require("../utils/helpers");
const { lookupVideo } = require("../services/videoAccess");
const { getBearerUser } = require("../utils/auth");

const router = express.Router();

const getReportEmail = () => (process.env.REPORT_EMAIL || "").trim();

const COOLDOWN_SECONDS = 5 * 60;

// Login + video + duplicate + 5 minute limit, sab ek jagah check
async function checkReport(req, surl) {
  const auth = getBearerUser(req);
  if (!auth) return { status: 401, error: "Report karne ke liye pehle login karein." };
  const video = await lookupVideo(surl);
  if (!video) return { status: 404, error: "Video not found" };
  const { rows } = await pool.query(
    `SELECT id, email,
            CEIL(EXTRACT(EPOCH FROM last_report_at + INTERVAL '${COOLDOWN_SECONDS} seconds' - NOW()))::INT AS wait,
            EXISTS (SELECT 1 FROM reports WHERE surl = $2 AND user_id = $1) AS already
     FROM users WHERE id = $1`,
    [auth.id, video.surl]
  );
  const user = rows[0];
  if (!user) return { status: 401, error: "Dobara login karein." };
  if (user.already) return { status: 409, error: "Aap is video ko pehle hi report kar chuke hain." };
  if (user.wait > 0) return cooldown(user.wait);
  return { user, video };
}

const cooldown = (wait) => ({
  status: 429,
  error: `5 minute me sirf 1 report. ${Math.ceil(wait / 60)} minute baad try karein.`
});

const fail = (res, r) => res.status(r.status).json({ ok: false, error: r.error });

// Email kholne se PEHLE ka check. Yahan kuch save nahi hota.
router.get("/api/report/check", async (req, res) => {
  try {
    const r = await checkReport(req, req.query.surl);
    if (r.error) return fail(res, r);
    res.json({ ok: true, email: getReportEmail(), user_id: r.user.id, user_email: r.user.email });
  } catch (e) {
    logLine(`REPORT check error: ${e.message}`);
    fail(res, { status: 500, error: "Server error" });
  }
});

// User ke "Maine email bhej diya" confirm karne ke BAAD hi report admin tak jaati hai
router.post("/api/report", async (req, res) => {
  try {
    const r = await checkReport(req, req.body?.surl);
    if (r.error) return fail(res, r);

    // Atomic claim: ek saath do request aayein to bhi sirf 1 pass hogi
    const claim = await pool.query(
      `UPDATE users SET last_report_at = NOW() WHERE id = $1
         AND (last_report_at IS NULL OR last_report_at <= NOW() - INTERVAL '${COOLDOWN_SECONDS} seconds')`,
      [r.user.id]
    );
    if (!claim.rowCount) return fail(res, cooldown(COOLDOWN_SECONDS));

    await pool.query(
      `INSERT INTO reports (surl, reason, ip, user_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (surl, user_id) DO NOTHING`,
      [r.video.surl, String(req.body?.reason || "").trim().slice(0, 500),
       String(clientIp(req)).slice(0, 60), r.user.id]
    );
    res.json({ ok: true });
  } catch (e) {
    logLine(`REPORT error: ${e.message}`);
    fail(res, { status: 500, error: "Unable to save report" });
  }
});

module.exports = router;
