const express = require("express");
const { pool } = require("../db/pool");
const { logLine, clientIp, surlOf, validShareUrl } = require("../utils/helpers");
const { rateLimit } = require("../middleware/security");
const { adminConfig, createAdminSession, requireAdmin } = require("../middleware/adminAuth");
const { lookupVideo } = require("../services/videoAccess");
const { clearPublicCache } = require("../services/publicCache");
const cookiePool = require("../services/cookiePool");

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  message: "Bahut zyada admin login attempts. Thodi der baad try karein."
});

router.post("/api/admin/login", loginLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!adminConfig()) return res.status(503).json({ ok: false, error: "Admin login configured nahi hai" });

  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const session =
    username && password && password.length <= 200 ? await createAdminSession(username, password) : null;

  if (!session) {
    logLine(`ADMIN LOGIN FAILED ip=${clientIp(req)}`);
    return res.status(401).json({ ok: false, error: "Invalid admin credentials" });
  }
  logLine(`ADMIN LOGIN ip=${clientIp(req)}`);
  res.json({ ok: true, ...session });
});

// ---- Is line ke NEECHE ke saare /api/admin routes login ke bina nahi chalte ----
router.use("/api/admin", requireAdmin);

router.get("/api/admin/me", (req, res) => {
  res.json({ ok: true, username: req.admin.username });
});

router.post("/api/admin/logout", async (req, res) => {
  await pool.query("DELETE FROM admin_sessions WHERE token_hash = $1", [req.admin.tokenHash]);
  res.json({ ok: true });
});

const STATUS_SQL = {
  all: "TRUE",
  active: "NOT is_hidden AND NOT is_blocked",
  normal: "is_hidden AND NOT is_blocked",
  full: "is_blocked"
};

// Dashboard list: ?status=all|active|normal|full&q=&offset=
router.get("/api/admin/videos", async (req, res) => {
  const status = String(req.query.status || "all");
  const filter = Object.hasOwn(STATUS_SQL, status) ? STATUS_SQL[status] : STATUS_SQL.all;
  let q = String(req.query.q || "").trim().slice(0, 300);
  if (/^https?:\/\//i.test(q)) q = surlOf(q) || q;
  const offset = Math.min(Math.max(parseInt(req.query.offset, 10) || 0, 0), 100000);

  const { rows } = await pool.query(
    `SELECT surl, title, thumbnail_url, size_mb, views,
            CASE WHEN is_blocked THEN 'full' WHEN is_hidden THEN 'normal' ELSE 'active' END AS status
     FROM thumbnails
     WHERE ${filter} AND ($1 = '' OR title ILIKE $2 OR surl ILIKE $2 OR public_id = $1
           OR regexp_replace(surl, '^1', '') = $3)
     ORDER BY created_at DESC, id DESC LIMIT 31 OFFSET $4`,
    [q, `%${q.replace(/[\\%_]/g, "\\$&")}%`, q.replace(/^1/, ""), offset]
  );
  const counts = await pool.query(
    `SELECT COUNT(*)::INT AS "all",
            COUNT(*) FILTER (WHERE ${STATUS_SQL.active})::INT AS active,
            COUNT(*) FILTER (WHERE ${STATUS_SQL.normal})::INT AS normal,
            COUNT(*) FILTER (WHERE ${STATUS_SQL.full})::INT AS "full",
            (SELECT COUNT(*)::INT FROM users) AS users,
            (SELECT COUNT(DISTINCT surl)::INT FROM reports) AS reports
     FROM thumbnails`
  );
  res.json({ ok: true, videos: rows.slice(0, 30), has_more: rows.length > 30, counts: counts.rows[0] });
});

router.get("/api/admin/reports", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.surl, t.title, t.thumbnail_url, t.is_hidden, t.is_blocked, COUNT(*)::INT AS reports,
            json_agg(json_build_object('id', u.id, 'username', u.username, 'email', u.email,
                     'reason', r.reason, 'at', r.created_at) ORDER BY r.created_at DESC) AS reporters
     FROM reports r
     LEFT JOIN thumbnails t ON t.surl = r.surl
     LEFT JOIN users u ON u.id = r.user_id
     GROUP BY r.surl, t.title, t.thumbnail_url, t.is_hidden, t.is_blocked
     ORDER BY reports DESC, MAX(r.created_at) DESC LIMIT 200`
  );
  res.json({ ok: true, reports: rows });
});

// body: { surl } : is video ki saari reports delete (video par koi asar nahi)
router.post("/api/admin/reports/dismiss", async (req, res) => {
  const surl = String(req.body?.surl || "");
  const { rowCount } = await pool.query("DELETE FROM reports WHERE surl = $1", [surl]);
  if (!rowCount) return res.status(404).json({ ok: false, error: "Report nahi mili" });
  logLine(`ADMIN ${req.admin.username} dismiss reports surl=${surl}`);
  res.json({ ok: true });
});

// "1abc" aur "abc" ek hi video hai, isliye dono par ek saath action
const aliasKey = (surl) => surl.replace(/^1/, "");

// Input: surl, public_id (yt_...) ya poora TeraBox share link
async function resolveSurl(input) {
  let id = String(input || "").trim();
  if (/^https?:\/\//i.test(id)) id = (validShareUrl(id) && surlOf(id)) || "";
  if (!/^[A-Za-z0-9_-]{4,120}$/.test(id)) {
    return { status: 400, error: "Valid surl, public_id ya TeraBox link chahiye" };
  }
  const video = await lookupVideo(id);
  if (video) return { surl: video.surl };
  if (id.startsWith("yt_")) return { status: 404, error: "Video not found" };
  return { surl: id };
}

async function setFlags(surl, hidden, blocked) {
  const { rowCount } = await pool.query(
    "UPDATE thumbnails SET is_hidden = $2, is_blocked = $3 WHERE regexp_replace(surl, '^1', '') = $1",
    [aliasKey(surl), hidden, blocked]
  );
  return rowCount;
}

// body: { "surl": "...", "type": "normal" | "full" }
router.post("/api/admin/block", async (req, res) => {
  const type = req.body?.type;
  if (type !== "normal" && type !== "full") {
    return res.status(400).json({ ok: false, error: 'type "normal" ya "full" hona chahiye' });
  }
  const target = await resolveSurl(req.body?.surl);
  if (target.error) return res.status(target.status).json({ ok: false, error: target.error });

  const hidden = type === "normal";
  const blocked = type === "full";
  if (!(await setFlags(target.surl, hidden, blocked))) {
    // Jo video abhi site par aaya hi nahi, use pehle se block kar sakte hain
    await pool.query(
      `INSERT INTO thumbnails (surl, share_url, title, is_hidden, is_blocked, is_public)
       VALUES ($1, '', 'blocked', $2, $3, FALSE)
       ON CONFLICT (surl) DO UPDATE SET is_hidden = $2, is_blocked = $3`,
      [target.surl, hidden, blocked]
    );
  }
  clearPublicCache(); // public list turant update
  // Full block: cached stream + download link turant hatao
  if (blocked) {
    await pool.query(
      "DELETE FROM videos WHERE regexp_replace(split_part(surl, '#', 1), '^1', '') = $1",
      [aliasKey(target.surl)]
    );
  }
  logLine(`ADMIN ${req.admin.username} block=${type} surl=${target.surl}`);
  res.json({ ok: true, surl: target.surl, status: type });
});

// body: { "surl": "..." }  閳ワ拷 normal ya full, dono block hat jaate hain
router.post("/api/admin/unblock", async (req, res) => {
  const target = await resolveSurl(req.body?.surl);
  if (target.error) return res.status(target.status).json({ ok: false, error: target.error });

  if (!(await setFlags(target.surl, false, false))) {
    return res.status(404).json({ ok: false, error: "Video not found" });
  }
  clearPublicCache();
  logLine(`ADMIN ${req.admin.username} unblock surl=${target.surl}`);
  res.json({ ok: true, surl: target.surl, status: "active" });
});

// ---- Users ----
const USER_SQL = {
  all: "TRUE",
  permanent: "banned_permanent",
  temporary: "NOT banned_permanent AND banned_until > NOW()"
};

router.get("/api/admin/users", async (req, res) => {
  const f = String(req.query.filter || "all");
  const filter = Object.hasOwn(USER_SQL, f) ? USER_SQL[f] : USER_SQL.all;
  const q = String(req.query.q || "").trim().slice(0, 254);
  const offset = Math.min(Math.max(parseInt(req.query.offset, 10) || 0, 0), 1000000);
  const { rows } = await pool.query(
    `SELECT id, username, email, banned_permanent AS permanent,
            CASE WHEN banned_until > NOW() THEN banned_until END AS until,
            CASE WHEN banned_permanent OR banned_until > NOW() THEN ban_reason END AS reason
     FROM users WHERE ${filter} AND ($1 = '' OR username ILIKE $2 OR email ILIKE $2)
     ORDER BY id DESC LIMIT 31 OFFSET $3`,
    [q, `%${q.replace(/[\\%_]/g, "\\$&")}%`, offset]
  );
  const counts = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE ${USER_SQL.permanent})::INT AS permanent,
            COUNT(*) FILTER (WHERE ${USER_SQL.temporary})::INT AS temporary FROM users`
  );
  res.json({ ok: true, users: rows.slice(0, 30), has_more: rows.length > 30, counts: counts.rows[0] });
});

// body: { id, type: "permanent" | "temporary", hours: 12|24|36|48, reason? }
router.post("/api/admin/users/ban", async (req, res) => {
  const id = Number(req.body?.id);
  const type = req.body?.type;
  const hours = Number(req.body?.hours);
  const permanent = type === "permanent";
  const reason = String(req.body?.reason || "").trim().slice(0, 300);
  if (!Number.isInteger(id) || id < 1 || (!permanent && !(type === "temporary" && [12, 24, 36, 48].includes(hours)))) {
    return res.status(400).json({ ok: false, error: "Galat input" });
  }
  // Permanent ban ko temporary ban se overwrite nahi kar sakte
  const { rowCount } = await pool.query(
    `UPDATE users SET banned_permanent = $2, ban_reason = NULLIF($4, ''),
       banned_until = CASE WHEN $2 THEN NULL ELSE NOW() + ($3 || ' hours')::INTERVAL END
     WHERE id = $1 AND ($2 OR NOT banned_permanent)`,
    [id, permanent, String(permanent ? 0 : hours), reason]
  );
  if (!rowCount) return res.status(404).json({ ok: false, error: "User nahi mila ya pehle se permanent ban hai" });
  await pool.query("DELETE FROM user_sessions WHERE user_id = $1", [id]);
  logLine(`ADMIN ${req.admin.username} ban=${type} hours=${permanent ? "-" : hours} user_id=${id}`);
  res.json({ ok: true });
});

router.post("/api/admin/users/unban", async (req, res) => {
  const id = Number(req.body?.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ ok: false, error: "Galat input" });
  const { rowCount } = await pool.query(
    "UPDATE users SET banned_permanent = FALSE, banned_until = NULL, ban_reason = NULL WHERE id = $1", [id]
  );
  if (!rowCount) return res.status(404).json({ ok: false, error: "User nahi mila" });
  logLine(`ADMIN ${req.admin.username} unban user_id=${id}`);
  res.json({ ok: true });
});

// ---- TeraBox Cookie Pools (Premium & Normal) ----
router.get("/api/admin/cookies", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const data = await cookiePool.getDashboardData();
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || "Cookies load nahi ho saki" });
  }
});

router.post("/api/admin/cookies/add", async (req, res) => {
  try {
    const poolName = String(req.body?.pool || "").trim();
    const item = await cookiePool.addCookie(poolName, {
      label: req.body?.label,
      cookie: req.body?.cookie,
      enabled: req.body?.enabled !== false
    });
    logLine(`ADMIN ${req.admin.username} cookie_add pool=${poolName} id=${item.id}`);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || "Cookie save nahi ho saki" });
  }
});

router.post("/api/admin/cookies/update", async (req, res) => {
  try {
    const poolName = String(req.body?.pool || "").trim();
    const id = Number(req.body?.id);
    const item = await cookiePool.updateCookie(poolName, id, {
      label: req.body?.label,
      cookie: req.body?.cookie,
      enabled: req.body?.enabled
    });
    logLine(`ADMIN ${req.admin.username} cookie_update pool=${poolName} id=${id}`);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || "Cookie update nahi ho saki" });
  }
});

router.post("/api/admin/cookies/delete", async (req, res) => {
  try {
    const poolName = String(req.body?.pool || "").trim();
    const id = Number(req.body?.id);
    await cookiePool.deleteCookie(poolName, id);
    logLine(`ADMIN ${req.admin.username} cookie_delete pool=${poolName} id=${id}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || "Cookie delete nahi ho saki" });
  }
});

router.post("/api/admin/cookies/check", async (req, res) => {
  try {
    const poolName = String(req.body?.pool || "all").trim();
    const id = req.body?.id !== undefined && req.body?.id !== null ? Number(req.body.id) : null;
    const result = await cookiePool.checkCookies(poolName, id);
    const data = await cookiePool.getDashboardData();
    logLine(`ADMIN ${req.admin.username} cookie_check pool=${poolName} id=${id || "all"} checked=${result.checked.length}`);
    res.json({ ok: true, checked: result.checked, usedTestUrl: result.usedTestUrl, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || "Health check fail ho gaya" });
  }
});

router.post("/api/admin/cookies/settings", async (req, res) => {
  try {
    const settings = await cookiePool.updateSettings({
      routing_mode: req.body?.routing_mode,
      test_share_url: req.body?.test_share_url
    });
    logLine(`ADMIN ${req.admin.username} cookie_settings mode=${settings.routing_mode}`);
    res.json({ ok: true, settings });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || "Settings save nahi ho sakin" });
  }
});

module.exports = router;