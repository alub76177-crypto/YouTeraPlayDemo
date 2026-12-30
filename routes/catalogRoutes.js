const express = require("express");
const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");
const { logLine, validShareUrl, surlOf, baseUrlOf, listPlayInfo } = require("../utils/helpers");
const { resolveShare } = require("../services/terabox");
const { getListAccess } = require("../services/quotaService");
const { getBearerUser } = require("../utils/auth");
const { beginLookup, sendBlocked } = require("../services/failLimiter");
const { getPublicRows } = require("../services/publicCache");

const router = express.Router();

router.get("/api/public", async (req, res) => {
  try {
    const base = baseUrlOf(req);
    const access = await getListAccess(req);
    const cached = await getPublicRows(async () => (await pool.query(`
      SELECT t.public_id AS surl, t.title, t.thumbnail_url, t.size_mb,
             t.duration_s, t.views, t.created_at, t.last_viewed_at,
             v.token AS active_token, v.default_quality,
             v.url_1080, v.url_720, v.url_480, v.url_360,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM thumbnails t
      LEFT JOIN videos v ON t.surl = v.surl AND v.expires_at > NOW()
      WHERE t.is_public AND NOT t.is_blocked AND NOT t.is_hidden AND t.surl IN (
        (SELECT surl FROM thumbnails WHERE is_public AND NOT is_blocked AND NOT is_hidden ORDER BY views DESC LIMIT 300)
        UNION
        (SELECT surl FROM thumbnails WHERE is_public AND NOT is_blocked AND NOT is_hidden ORDER BY created_at DESC LIMIT 200)
      )
      ORDER BY t.views DESC, t.created_at DESC
    `)).rows);
    const age = Math.floor((Date.now() - cached.at) / 1000);

    const videos = cached.rows.map((row) => {
      // cache me rakhe waqt ko expiry se ghatao
      const rem = Math.max(0, (row.rem_seconds || 0) - age);
      const r = rem > 0 ? row : { ...row, active_token: null };
      return {
        surl: r.surl,
        title: r.title,
        thumbnail_url: r.thumbnail_url || "",
        size_mb: Number(r.size_mb || 0),
        duration_s: r.duration_s || 0,
        views: r.views || 1,
        created_at: r.created_at || null,
        last_viewed_at: r.last_viewed_at || r.created_at || null,
        ...listPlayInfo(r, base, access),
        expires_in_seconds: rem
      };
    });

    res.json({ ok: true, count: videos.length, videos });
  } catch (e) {
    logLine(`PUBLIC error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to load public videos" });
  }
});

router.get("/files", async (req, res) => {
  if (!getBearerUser(req)) return res.status(401).json({ ok: false, code: "LOGIN_REQUIRED", error: "Login required" });
  const url = String(req.query.url || "").trim();
  if (!url || !validShareUrl(url)) {
    return res.status(400).json({ ok: false, error: "Invalid TeraBox URL" });
  }
  let data, err, code, attempt;
  try {
    // Sirf FULL block wale link ki file list band (normal block me direct link chalta rehta hai)
    const surl = surlOf(url);
    if (surl) {
      const blocked = await pool.query(
        "SELECT 1 FROM thumbnails WHERE is_blocked AND regexp_replace(surl, '^1', '') = $1 LIMIT 1",
        [surl.replace(/^1/, "")]
      );
      if (blocked.rowCount) {
        return res.status(451).json({ ok: false, code: "BLOCKED", error: "This video has been removed." });
      }
    }
    attempt = beginLookup(req);
    if (!attempt.ok) return sendBlocked(res, attempt.retryAfter);
    ({ data, err, code } = await resolveShare(url, cookieHeader()));
  } catch (e) {
    logLine(`FILES error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to read this link" });
  } finally {
    // data undefined = exception (server ki galti), use fail nahi ginte
    if (attempt && attempt.ok) attempt.done(data === null);
  }
  if (!data) return res.status(400).json({ ok: false, ...(code ? { code } : {}), error: err });

  const files = (data.list || [])
    .filter((o) => o && typeof o === "object" && String(o.isdir || "0") !== "1")
    .map((o) => ({
      name: String(o.server_filename || ""),
      fs_id: String(o.fs_id || ""),
      size_mb: Math.round((Number(o.size || 0) / 1048576) * 10) / 10,
      video: String(o.category) === "1"
    }))
    .sort((a, b) => b.size_mb - a.size_mb);

  res.json({
    ok: true,
    domain: data.domain,
    count: files.length,
    default_pick: String(data.picked.server_filename || ""),
    files
  });
});

module.exports = router;