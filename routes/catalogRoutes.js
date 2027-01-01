const express = require("express");
const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");
const { logLine, validShareUrl, surlOf, baseUrlOf, listPlayInfo } = require("../utils/helpers");
const { resolveShare } = require("../services/terabox");
const { withCookieFailover } = require("../services/cookiePool");
const { getListAccess } = require("../services/quotaService");
const { getBearerUser } = require("../utils/auth");
const { beginLookup, sendBlocked } = require("../services/failLimiter");
const { getPublicPage } = require("../services/publicCache");

const router = express.Router();

const PUBLIC_ALLOWED_FILTERS = new Set(["popular", "newest", "today", "indian", "desi"]);
const escLike = (s) => s.replace(/[\\%_]/g, "\\$&");

function formatPublicRow(row, age, base, access) {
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
}

router.get("/api/public", async (req, res) => {
  try {
    const base = baseUrlOf(req);
    const access = await getListAccess(req);

    // Direct single-video lookup (shared /public?v=... links beyond page 1)
    const singleId = String(req.query.surl || "").trim();
    if (singleId) {
      if (singleId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(singleId)) {
        return res.json({ ok: true, count: 0, videos: [], hasMore: false });
      }
      const cachedSingle = await getPublicPage("surl:" + singleId, async () => {
        const r = await pool.query(`
          SELECT t.public_id AS surl, t.title, t.thumbnail_url, t.size_mb,
                 t.duration_s, t.views, t.created_at, t.last_viewed_at,
                 v.token AS active_token, v.default_quality,
                 v.url_1080, v.url_720, v.url_480, v.url_360,
                 EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
          FROM thumbnails t
          LEFT JOIN videos v ON t.surl = v.surl AND v.expires_at > NOW()
          WHERE t.is_public AND NOT t.is_blocked AND NOT t.is_hidden AND t.public_id = $1
          LIMIT 1
        `, [singleId]);
        return { rows: r.rows, hasMore: false };
      });
      const age = Math.floor((Date.now() - cachedSingle.at) / 1000);
      const videos = cachedSingle.rows.map((row) => formatPublicRow(row, age, base, access));
      return res.json({ ok: true, count: videos.length, videos, hasMore: false });
    }

    const rawLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 24;
    const rawOffset = Number.parseInt(req.query.offset, 10);
    const offset = Number.isFinite(rawOffset) ? Math.min(1000000, Math.max(0, rawOffset)) : 0;

    const rawFilter = String(req.query.filter || "").trim().toLowerCase();
    const filter = PUBLIC_ALLOWED_FILTERS.has(rawFilter) ? rawFilter : "";
    const q = String(req.query.q || "").trim().slice(0, 120);
    const isShuffled = !filter && !q;

    const rawSeed = String(req.query.seed || "").trim();
    const seed = isShuffled
      ? (/^[A-Za-z0-9_-]{1,32}$/.test(rawSeed) ? rawSeed : Math.random().toString(36).slice(2, 10))
      : "";

    const params = [];
    const addParam = (val) => { params.push(val); return "$" + params.length; };
    const whereParts = [];
    let todayKey = "";

    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean).slice(0, 8);
      for (const tok of tokens) {
        const p = addParam("%" + escLike(tok) + "%");
        whereParts.push("(title ILIKE " + p + " ESCAPE '\\' OR replace(replace(title, '_', ' '), '.', ' ') ILIKE " + p + " ESCAPE '\\')");
      }
    }

    if (filter === "indian" || filter === "desi") {
      const pWord = addParam("\\y" + filter + "\\y");
      whereParts.push("regexp_replace(title, '[_.]+', ' ', 'g') ~* " + pWord);
    } else if (filter === "today") {
      const ts = Date.parse(String(req.query.todayStart || ""));
      const te = Date.parse(String(req.query.todayEnd || ""));
      if (Number.isFinite(ts) && Number.isFinite(te) && te > ts && (te - ts) <= 48 * 3600 * 1000) {
        const isoStart = new Date(ts).toISOString();
        const isoEnd = new Date(te).toISOString();
        const pStart = addParam(isoStart);
        const pEnd = addParam(isoEnd);
        whereParts.push("last_viewed_at >= " + pStart + "::timestamptz AND last_viewed_at < " + pEnd + "::timestamptz");
        todayKey = isoStart + "|" + isoEnd;
      } else {
        whereParts.push("last_viewed_at >= (NOW() - INTERVAL '24 hours')");
        todayKey = "24h";
      }
    }

    let innerExtraSelect = "";
    let innerOrder = "views DESC, created_at DESC, id ASC";
    let outerOrder = "t.views DESC, t.created_at DESC, t.id ASC";

    if (isShuffled) {
      const pSeed = addParam(seed);
      innerExtraSelect = ", md5(COALESCE(public_id, '') || ':' || " + pSeed + ") AS _sk";
      innerOrder = "_sk ASC, id ASC";
      outerOrder = "t._sk ASC, t.id ASC";
    } else if (filter === "newest") {
      innerOrder = "created_at DESC, id ASC";
      outerOrder = "t.created_at DESC, t.id ASC";
    }

    const pLimit = addParam(limit + 1);
    const pOffset = addParam(offset);
    const extraWhere = whereParts.length ? " AND " + whereParts.join(" AND ") : "";
    const cacheKey = JSON.stringify([filter, q.toLowerCase(), seed, todayKey, limit, offset]);

    const cached = await getPublicPage(cacheKey, async () => {
      const qRes = await pool.query(`
        SELECT t.public_id AS surl, t.title, t.thumbnail_url, t.size_mb,
               t.duration_s, t.views, t.created_at, t.last_viewed_at,
               v.token AS active_token, v.default_quality,
               v.url_1080, v.url_720, v.url_480, v.url_360,
               EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
        FROM (
          SELECT id, surl, public_id, title, thumbnail_url, size_mb,
                 duration_s, views, created_at, last_viewed_at${innerExtraSelect}
          FROM thumbnails
          WHERE is_public AND NOT is_blocked AND NOT is_hidden${extraWhere}
          ORDER BY ${innerOrder}
          LIMIT ${pLimit} OFFSET ${pOffset}
        ) t
        LEFT JOIN videos v ON t.surl = v.surl AND v.expires_at > NOW()
        ORDER BY ${outerOrder}
      `, params);
      const hasMore = qRes.rows.length > limit;
      const rows = hasMore ? qRes.rows.slice(0, limit) : qRes.rows;
      return { rows, hasMore };
    });

    const age = Math.floor((Date.now() - cached.at) / 1000);
    const videos = cached.rows.map((row) => formatPublicRow(row, age, base, access));

    res.json({
      ok: true,
      count: videos.length,
      videos,
      hasMore: cached.hasMore,
      ...(isShuffled ? { seed } : {})
    });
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
    const out = await withCookieFailover(async (activeCookie) => {
      const r = await resolveShare(url, activeCookie);
      if (!r.data) {
        return {
          ok: false,
          data: null,
          err: r.err,
          code: r.code,
          cookieIssue: (r.meta && r.meta.cookieIssue) || null,
          meta: r.meta || null
        };
      }
      return { ok: true, data: r.data, err: null, code: null };
    });
    if (out.noCookie || (!out.ok && out.cookieIssue)) {
      logLine(`[ERROR] No healthy TeraBox cookie for /files surl=${surl || "-"}`);
      return res.status(503).json({ ok: false, code: "SERVICE_UNAVAILABLE", error: "Streaming is temporarily unavailable. Please try again later." });
    }
    data = out.ok ? out.data : null;
    err = out.err;
    code = out.code;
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