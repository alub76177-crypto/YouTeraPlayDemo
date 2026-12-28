const express = require("express");
const { pool } = require("../db/pool");
const { logLine, clientIp } = require("../utils/helpers");
const { lookupVideo } = require("../services/videoAccess");

const router = express.Router();

const getReportEmail = () => (process.env.REPORT_EMAIL || "").trim();

// Frontend popup ke liye .env se report email fetch karne ka endpoint
router.get("/api/report/config", (_req, res) => {
  res.json({ ok: true, email: getReportEmail() });
});

router.post("/api/report", async (req, res) => {
  try {
    const video = await lookupVideo(req.body?.surl);
    if (!video) return res.status(404).json({ ok: false, error: "Video not found" });

    const reasonText = String(req.body?.reason || "").trim().slice(0, 500);
    await pool.query(
      `INSERT INTO reports (surl, reason, ip) VALUES ($1, $2, $3)
       ON CONFLICT (surl, ip) DO NOTHING`,
      [video.surl, reasonText, String(clientIp(req)).slice(0, 60)]
    );

    res.json({ ok: true, report_email: getReportEmail() });
  } catch (e) {
    logLine(`REPORT error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to save report" });
  }
});

module.exports = router;
