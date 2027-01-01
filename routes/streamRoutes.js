const express = require("express");
const crypto = require("crypto");
const { pool } = require("../db/pool");
const { cookieHeader, PLAYLIST_TTL, CACHE_TTL, SIGN_SECRET } = require("../config/env");
const {
  logLine,
  surlOf,
  validShareUrl,
  normalizeToken,
  extractThumbnail,
  baseUrlOf,
  signWorkerUrl,
  buildStreamUrl,
  tokenFromFastStreamUrl,
  verifyStreamAccess
} = require("../utils/helpers");
const { decodeBearerUser, safeEqual } = require("../utils/auth");
const { resolveShare } = require("../services/terabox");
const { withCookieFailover } = require("../services/cookiePool");
const { reservePlay, releasePlay, getUserEntitlementsById } = require("../services/quotaService");
const ads = require("../services/adService");
const { fetchAllPlaylists } = require("../services/streamResolver");
const { lookupVideo, sharePassword, hashPwd, stripPassword, lock, viewIncrement } = require("../services/videoAccess");
const { beginLookup, sendBlocked } = require("../services/failLimiter");
const { clearPublicCache } = require("../services/publicCache");

const router = express.Router();

// Publish token: video browser me sach me chalne ke baad hi /api/played se public hota hai.
// Sirf /create hi ye token bana sakta hai, isliye koi bhi random surl public nahi kar sakta.
const publishSig = (surl, exp) =>
  crypto.createHmac("sha256", SIGN_SECRET).update(`publish|${surl}|${exp}`).digest("hex");

function publishToken(surl) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${surl}.${exp}.${publishSig(surl, exp)}`;
}

async function handleCreateInner(req, res, ctx) {
  const p = req.method === "POST" ? req.body || {} : req.query || {};
  let url = String(p.url || "").trim();
  const pwdParam = (p.pwd || "").trim();
  const nameFilter = (p.file || "").trim() || null;
  const fsId = (p.fs_id || "").trim() || null;
  const qPref = (p.q || "").trim() || null;
  const adPass = String(p.ad_pass || "").trim();

  if (!url || !validShareUrl(url)) {
    logLine(`[ERROR] Invalid URL rejected: ${url || "(empty)"}`);
    return res.status(400).json({ ok: false, error: "Invalid TeraBox share URL" });
  }
  let surl = surlOf(url);
  if (!surl || !/^[A-Za-z0-9_-]{4,120}$/.test(surl)) {
    return res.status(400).json({ ok: false, error: "Invalid share URL" });
  }
  if (qPref && !["1080", "720", "480", "360"].includes(qPref)) {
    return res.status(400).json({ ok: false, error: "Supported quality: 1080, 720, 480, 360" });
  }

  // public_id wala link -> asli share link; blocked video band
  // Full block: har tarah se band. Normal block: sirf public_id (public/history/bookmark) wala play band.
  const known = await lookupVideo(surl);
  if (known && (known.is_blocked || (known.is_hidden && surl.startsWith("yt_")))) {
    return res.status(451).json({ ok: false, code: "BLOCKED", error: "This video has been removed." });
  }
  if (surl.startsWith("yt_")) {
    if (!known || !known.share_url) return res.status(404).json({ ok: false, error: "Video not found" });
    surl = known.surl;
    url = known.share_url;
  }
  ctx.surl = surl;

  const pwd = sharePassword(url, String(pwdParam || "").trim());
  const pwdHash = hashPwd(pwd);
  const isDefaultFile = !nameFilter && !fsId;
  const cacheKey = isDefaultFile ? surl : `${surl}#${hashPwd(`${fsId || ""}|${nameFilter || ""}`).slice(0, 16)}`;

  // ---- ATOMIC quota reserve (resolve se pehle) ----
  // Race-proof: parallel /create calls ab quota check pass karke unlimited
  // plays nahi le sakte — increment ek hi guarded statement mein hota hai.
  const rsv = await reservePlay(req, cacheKey); // folder ki har file alag play
  if (!rsv.ok) {
    const quota = rsv.state;
    if (ads.config.enabled) {
      // Limit ke baad har video se pehle ek ad zaroori (ad_pass = 1 play)
      const passNonce = await ads.consumePass(req, adPass);
      if (!passNonce) {
        return res.status(402).json({
          ok: false,
          code: "AD_REQUIRED",
          role: quota.role,
          used: quota.used,
          limit: quota.limit,
          ad_min_seconds: ads.config.minSeconds,
          error: "Play limit reached. Please watch a short ad to play this video."
        });
      }
      ctx.passId = passNonce;
    } else {
      return res.status(429).json({
        ok: false,
        code: "QUOTA_EXCEEDED",
        role: quota.role,
        used: quota.used,
        limit: quota.limit,
        reset_in_seconds: quota.reset_in_seconds,
        error: quota.role === "guest"
          ? "Guest limit reached. Please login for more plays."
          : "Play limit reached. Please try again after the 6-hour reset."
      });
    }
  } else if (rsv.state.charged) {
    ctx.reserved = true; // resolve fail hua to wrapper releasePlay() karega
    ctx.playKey = cacheKey;
  }

  // Block hua video "1" hata kar/laga kar dusre link se bhi na chale
  const blockedAlias = await pool.query(
    "SELECT 1 FROM thumbnails WHERE is_blocked AND regexp_replace(surl, '^1', '') = $1 LIMIT 1",
    [surl.replace(/^1/, "")]
  );
  if (blockedAlias.rowCount) {
    return res.status(451).json({ ok: false, code: "BLOCKED", error: "This video has been removed." });
  }

  const base = baseUrlOf(req);

  try {
    ctx.unlock = await lock(cacheKey);
    // 1. Check active cache in `videos` table (CACHE_TTL window)
    const existingRes = await pool.query(
      `
      SELECT v.*, COALESCE(v.file_name, t.title) AS title, COALESCE(v.size_mb, t.size_mb) AS size_mb,
             COALESCE(v.duration_s, t.duration_s) AS duration_s,
             COALESCE(v.thumb, t.thumbnail_url) AS thumbnail_url, t.public_id,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM videos v
      LEFT JOIN thumbnails t ON t.surl = split_part(v.surl, '#', 1)
      WHERE v.surl = $1 AND v.expires_at > NOW()
      `,
      [cacheKey]
    );

    const cached = existingRes.rows[0];
    if (cached && cached.pwd_hash && !pwdHash) {
      return res.status(403).json({ ok: false, code: "PASSWORD_REQUIRED", error: "This link is password protected. Add ?pwd=PASSWORD to the end of the link." });
    }
    // Password alag ho to cache nahi, TeraBox se dobara verify hoga
    if (cached && (!cached.pwd_hash || cached.pwd_hash === pwdHash)) {
      const existing = cached;
      await pool.query(
        `UPDATE thumbnails SET views = views + $2, last_viewed_at = NOW() WHERE surl = $1`,
        [surl, viewIncrement(req, surl)]
      );

      const rem = Math.max(0, existing.rem_seconds || 0);
      const downloadExpTs = Math.floor(Date.now() / 1000) + Math.max(60, rem);

      const _uCached = decodeBearerUser(req);
      const _entCached = await getUserEntitlementsById(_uCached && _uCached.id);
      const allowHd = Boolean(_entCached.hdUnlocked);

      // Har quality ka RAW token DB-stored URL se nikaalo, phir FRESH signed
      // URL banao (tunnel base badalne par bhi URLs hamesha current hote hain).
      const qTok = {};
      for (const n of ["1080", "720", "480", "360"]) qTok[n] = tokenFromFastStreamUrl(existing[`url_${n}`]);

      const signedQualities = {
        "1080": allowHd && qTok["1080"] ? buildStreamUrl(base, qTok["1080"]) : "",
        "720": allowHd && qTok["720"] ? buildStreamUrl(base, qTok["720"]) : "",
        "480": qTok["480"] ? buildStreamUrl(base, qTok["480"]) : "",
        "360": qTok["360"] ? buildStreamUrl(base, qTok["360"]) : ""
      };

      // Play token: qPref (agar allowed hai) -> default -> SD fallback
      let playTok = "";
      let outQuality = "";
      const prefOk = qPref && (allowHd || qPref === "480" || qPref === "360") && qTok[qPref];
      if (prefOk) {
        playTok = qTok[qPref];
        outQuality = `M3U8_AUTO_${qPref}`;
      } else if (!allowHd && (existing.default_quality === "M3U8_AUTO_1080" || existing.default_quality === "M3U8_AUTO_720")) {
        playTok = qTok["480"] || qTok["360"] || "";
        outQuality = qTok["480"] ? "M3U8_AUTO_480" : "M3U8_AUTO_360";
      } else {
        playTok = existing.token || "";
        outQuality = existing.default_quality || "";
      }
      if (!playTok) {
        return res.status(403).json({ ok: false, code: "HD_ONLY", error: "This video is only available in HD (premium)." });
      }

      logLine(`[CACHED URL] surl=${surl} | file="${existing.title || surl}" | rem=${rem}s`);

      return res.json({
        ok: true,
        reused: true,
        publish_token: isDefaultFile && !existing.pwd_hash ? publishToken(surl) : "",
        tier: _entCached.tier,
        hd_unlocked: allowHd,
        downloads_unlocked: Boolean(_entCached.downloadsUnlocked),
        surl: existing.public_id || surl,
        play_url: buildStreamUrl(base, playTok),
        // NOTE: raw `token` field response se hata diya — purane version mein
        // HD token yahan leak ho raha tha aur /fast_stream bina auth ke tha.
        file: existing.title || surl,
        size_mb: Number(existing.size_mb || 0),
        quality: outQuality,
        qualities: signedQualities,
        duration_s: existing.duration_s || 0,
        thumbnail_url: existing.thumbnail_url || "",
        expires_in_seconds: rem,
        resolve_seconds: 0.0
      });
    }

    // 2. Resolve fresh from TeraBox (All qualities, with multi-cookie failover)
    // Bahut saare fail links bhejne walon ko TeraBox tak jaane se pehle rokein
    const attempt = beginLookup(req);
    if (!attempt.ok) return sendBlocked(res, attempt.retryAfter);
    ctx.lookup = attempt;

    const t0 = Date.now();
    // Segment URLs worker par PLAYLIST_TTL tak valid rahenge (cache se lambe —
    // already-loaded playlist ka playback cache expire hone ke baad bhi na toote).
    const expTs = Math.floor(t0 / 1000) + PLAYLIST_TTL;

    const outcome = await withCookieFailover(async (activeCookie) => {
      const resShare = await resolveShare(url, activeCookie, nameFilter, fsId, pwd);
      if (!resShare.data) {
        return {
          ok: false,
          stage: "resolve",
          err: resShare.err,
          code: resShare.code,
          cookieIssue: (resShare.meta && resShare.meta.cookieIssue) || null,
          meta: resShare.meta || null
        };
      }
      const doms = [
        ...new Set([resShare.data.domain, "dm.terabox.app", "dm.1024tera.com"].filter(Boolean))
      ].sort((a, b) => (a.startsWith("dm.") ? 0 : 1) - (b.startsWith("dm.") ? 0 : 1));
      const plRes = await fetchAllPlaylists(resShare.data, surl, activeCookie, expTs, null, doms);
      if (!plRes.ok) {
        return {
          ok: false,
          stage: "playlist",
          data: resShare.data,
          err: plRes.err,
          code: plRes.code,
          cookieIssue: (plRes.meta && plRes.meta.cookieIssue) || null,
          meta: plRes.meta || null
        };
      }
      return { ok: true, data: resShare.data, pl: plRes };
    });

    if (outcome.noCookie) {
      logLine(`[ERROR] No active TeraBox cookie available for surl=${surl}`);
      return res.status(503).json({ ok: false, code: "SERVICE_UNAVAILABLE", error: "Streaming is temporarily unavailable. Please try again later." });
    }

    if (!outcome.ok) {
      if (!outcome.cookieIssue) ctx.lookupFailed = true;
      if (outcome.stage === "playlist") {
        logLine(`[ERROR] Playlist failed | surl=${surl} | file="${outcome.data?.picked?.server_filename || ""}" | code=${outcome.code || "UNKNOWN"} | reason=${outcome.err}`);
      } else {
        logLine(`[ERROR] Resolve failed | surl=${surl} | code=${outcome.code || "UNKNOWN"} | reason=${outcome.err}`);
      }
      return res.status(outcome.cookieIssue ? 503 : 400).json({ ok: false, ...(outcome.code ? { code: outcome.code } : {}), error: outcome.err });
    }

    const { data, pl } = outcome;

    const fileName = String(data.picked.server_filename || "video");
    const sizeMb = Math.round((Number(data.picked.size || 0) / 1048576) * 100) / 100;
    const rawThumb = extractThumbnail(data.picked);

    const qTok = { "1080": "", "720": "", "480": "", "360": "" };
    const playlistsMap = {};

    for (const qNum of ["1080", "720", "480", "360"]) {
      if (pl.validMap[qNum]) {
        const item = pl.validMap[qNum];
        qTok[qNum] = item.token;
        playlistsMap[item.token] = item.text;
      }
    }

    // Save to `thumbnails` table (sirf default file). Naya video pehle private rehta hai,
    // playback chalne par /api/played use public karta hai. Password wala link kabhi public nahi aur password DB me save nahi hota.
    let publicId = known ? known.public_id : "";
    if (isDefaultFile) {
      const saved = await pool.query(
        `
        INSERT INTO thumbnails (surl, share_url, title, thumbnail_url, size_mb, duration_s, views, is_public, is_hidden)
        VALUES ($1, $2, $3, $4, $5, $6, 1, FALSE,
          EXISTS (SELECT 1 FROM thumbnails WHERE is_hidden AND regexp_replace(surl, '^1', '') = $9))
        ON CONFLICT (surl) DO UPDATE SET
          views = thumbnails.views + $7,
          share_url = EXCLUDED.share_url,
          title = EXCLUDED.title,
          size_mb = EXCLUDED.size_mb,
          duration_s = EXCLUDED.duration_s,
          is_public = CASE WHEN $8 THEN FALSE ELSE thumbnails.is_public END,
          thumbnail_url = CASE
            WHEN EXCLUDED.thumbnail_url <> '' THEN EXCLUDED.thumbnail_url
            ELSE thumbnails.thumbnail_url
          END
        RETURNING public_id
        `,
        [surl, stripPassword(url), fileName, rawThumb, sizeMb, pl.duration,
         viewIncrement(req, surl), Boolean(pwd), surl.replace(/^1/, "")]
      );
      publicId = saved.rows[0].public_id;
      if (pwd) clearPublicCache(); // password wala link public list se turant hate
    }

    // Save to `videos` table (raw tokens + dlink + CACHE_TTL expiry)
    await pool.query(
      `
      INSERT INTO videos (
        surl, token, url_1080, url_720, url_480, url_360, dlink,
        default_quality, playlist_text, playlists_map, created_at, expires_at,
        pwd_hash, file_name, size_mb, duration_s, thumb
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW(), NOW() + ($11 || ' seconds')::INTERVAL,
        $12, $13, $14, $15, $16)
      ON CONFLICT (surl) DO UPDATE SET
        token = EXCLUDED.token,
        url_1080 = EXCLUDED.url_1080,
        url_720 = EXCLUDED.url_720,
        url_480 = EXCLUDED.url_480,
        url_360 = EXCLUDED.url_360,
        dlink = EXCLUDED.dlink,
        default_quality = EXCLUDED.default_quality,
        playlist_text = EXCLUDED.playlist_text,
        -- purane users ke chal rahe links na tootein
        playlists_map = CASE WHEN videos.expires_at > NOW() - INTERVAL '1 day'
          THEN videos.playlists_map || EXCLUDED.playlists_map ELSE EXCLUDED.playlists_map END,
        pwd_hash = EXCLUDED.pwd_hash,
        file_name = EXCLUDED.file_name,
        size_mb = EXCLUDED.size_mb,
        duration_s = EXCLUDED.duration_s,
        thumb = EXCLUDED.thumb,
        created_at = NOW(),
        expires_at = EXCLUDED.expires_at
      `,
      [
        cacheKey,
        pl.defaultToken,
        qTok["1080"] ? `${base}/fast_stream?token=${qTok["1080"]}.m3u8` : "",
        qTok["720"] ? `${base}/fast_stream?token=${qTok["720"]}.m3u8` : "",
        qTok["480"] ? `${base}/fast_stream?token=${qTok["480"]}.m3u8` : "",
        qTok["360"] ? `${base}/fast_stream?token=${qTok["360"]}.m3u8` : "",
        "",
        pl.defaultQuality,
        pl.defaultText,
        JSON.stringify(playlistsMap),
        String(CACHE_TTL),
        pwdHash,
        fileName,
        sizeMb,
        pl.duration,
        rawThumb
      ]
    );

    const elapsed = Math.round(((Date.now() - t0) / 1000) * 10) / 10;
    const foundQs = Object.keys(pl.validMap).join(",");
    logLine(`[NEW URL] surl=${surl} | file="${fileName}" | qualities=[${foundQs}] | time=${elapsed}s`);

    const _uFresh = decodeBearerUser(req);
    const _entFresh = await getUserEntitlementsById(_uFresh && _uFresh.id);
    const allowHd = Boolean(_entFresh.hdUnlocked);

    const signedQualities = {
      "1080": allowHd && qTok["1080"] ? buildStreamUrl(base, qTok["1080"]) : "",
      "720": allowHd && qTok["720"] ? buildStreamUrl(base, qTok["720"]) : "",
      "480": qTok["480"] ? buildStreamUrl(base, qTok["480"]) : "",
      "360": qTok["360"] ? buildStreamUrl(base, qTok["360"]) : ""
    };

    // Play token: qPref (allowed) -> default -> SD fallback for free users
    let playTok = "";
    let outQuality = "";
    const prefOkFresh = qPref && (allowHd || qPref === "480" || qPref === "360") && qTok[qPref];
    if (prefOkFresh) {
      playTok = qTok[qPref];
      outQuality = `M3U8_AUTO_${qPref}`;
    } else if (!allowHd && (pl.defaultQuality === "M3U8_AUTO_1080" || pl.defaultQuality === "M3U8_AUTO_720")) {
      playTok = qTok["480"] || qTok["360"] || "";
      outQuality = qTok["480"] ? "M3U8_AUTO_480" : "M3U8_AUTO_360";
    } else {
      playTok = pl.defaultToken || "";
      outQuality = pl.defaultQuality || "";
    }
    if (!playTok) {
      return res.status(403).json({ ok: false, code: "HD_ONLY", error: "This video is only available in HD (premium)." });
    }

    return res.json({
      ok: true,
      reused: false,
      publish_token: isDefaultFile && !pwd ? publishToken(surl) : "",
      tier: _entFresh.tier,
      hd_unlocked: allowHd,
      downloads_unlocked: Boolean(_entFresh.downloadsUnlocked),
      surl: publicId || surl,
      play_url: buildStreamUrl(base, playTok),
      // NOTE: raw `token` field response se hata diya (HD bypass fix)
      file: fileName,
      size_mb: sizeMb,
      quality: outQuality,
      qualities: signedQualities,
      segments: pl.segments,
      duration_s: pl.duration,
      thumbnail_url: rawThumb,
      expires_in_seconds: CACHE_TTL,
      resolve_seconds: elapsed
    });
  } catch (e) {
    logLine(`[ERROR] CREATE exception | surl=${surl} | ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  }
}

// Wrapper: ad_pass refund + quota release (agar resolve fail ho gaya)
async function handleCreate(req, res) {
  const ctx = { passId: null, reserved: false, playKey: "", surl: "", unlock: null, lookup: null, lookupFailed: false };
  try {
    await handleCreateInner(req, res, ctx);
  } catch (e) {
    logLine(`[ERROR] CREATE wrapper | ${e.message}`);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  } finally {
    if (ctx.unlock) ctx.unlock();
    if (ctx.lookup) ctx.lookup.done(ctx.lookupFailed);
    if (res.statusCode >= 400) {
      if (ctx.reserved && ctx.playKey) {
        await releasePlay(req, ctx.playKey).catch(() => {});
      }
      if (ctx.passId) {
        await ads.refundPass(ctx.passId).catch(() => {});
      }
    }
  }
}

router.get("/create", handleCreate);
router.post("/create", handleCreate);

// Player ne video sach me chalaya -> ab Public page par dikhao
router.post("/api/played", async (req, res) => {
  const [surl, exp, sig] = String(req.body?.token || "").split(".");
  if (!surl || !(Number(exp) > Date.now() / 1000) || !safeEqual(sig, publishSig(surl, Number(exp)))) {
    return res.status(403).json({ ok: false, error: "Invalid token" });
  }
  try {
    await pool.query(
      "UPDATE thumbnails SET is_public = TRUE WHERE surl = $1 AND NOT is_blocked AND share_url <> ''",
      [surl]
    );
    res.json({ ok: true });
  } catch (e) {
    logLine(`[ERROR] PLAYED | surl=${surl} | ${e.message}`);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

// Download quality info (/api/download/info) — HLS client-side download, zero video load on server
// Locked users (guest, free, starter) NEVER receive signed stream URLs.
router.post("/api/download/info", async (req, res) => {
  let surl = String(req.body?.surl || "").trim();
  if (!surl) return res.status(400).json({ ok: false, error: "Missing surl" });
  const pwd = String(req.body?.pwd || "").trim();

  const _dlUser = decodeBearerUser(req);
  const _dlEnt = await getUserEntitlementsById(_dlUser && _dlUser.id);
  const unlocked = Boolean(_dlEnt.downloadsUnlocked);

  try {
    const video = await lookupVideo(surl);
    if (video && (video.is_blocked || (video.is_hidden && surl.startsWith("yt_")))) {
      return res.status(451).json({ ok: false, code: "BLOCKED", error: "This video has been removed." });
    }
    if (video) surl = video.surl;

    const { rows } = await pool.query(
      `SELECT v.url_1080, v.url_720, v.url_480, v.url_360,
              v.pwd_hash, v.file_name, v.size_mb, v.duration_s,
              t.title, t.size_mb AS thumb_size_mb, t.duration_s AS thumb_dur_s
       FROM videos v
       LEFT JOIN thumbnails t ON t.surl = v.surl
       WHERE v.surl = $1 AND v.expires_at > NOW()`,
      [surl]
    );
    if (!rows.length) {
      return res.status(404).json({
        ok: false,
        code: "NOT_CACHED",
        error: "Please play this video first to prepare download qualities."
      });
    }
    const row = rows[0];
    if (row.pwd_hash && row.pwd_hash !== hashPwd(pwd)) {
      return res.status(403).json({
        ok: false,
        code: "PASSWORD_REQUIRED",
        error: "This link is password protected. Open it with ?pwd=PASSWORD first."
      });
    }

    const base = baseUrlOf(req);
    const title = String(row.file_name || row.title || (video && video.title) || surl);
    const durationS = Number(row.duration_s || row.thumb_dur_s || 0);
    const sourceSizeMb = Number(row.size_mb || row.thumb_size_mb || 0);

    const qualities = ["360", "480", "720", "1080"].map((q) => {
      const rawTok = tokenFromFastStreamUrl(row[`url_${q}`]);
      const available = Boolean(rawTok);
      return {
        q,
        available,
        stream_url: unlocked && available ? buildStreamUrl(base, rawTok) : ""
      };
    });

    return res.json({
      ok: true,
      unlocked,
      tier: _dlEnt.tier,
      surl: (video && video.public_id) || surl,
      title,
      duration_s: durationS,
      size_mb: sourceSizeMb,
      qualities
    });
  } catch (e) {
    logLine(`[ERROR] download/info failed | surl=${surl} | ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to load download options." });
  }
});

// Serve M3U8 Playlist — SIRF signed access link par (/fast_stream)
// Ab yahan bina valid `exp` + `k` signature ke kuch nahi milta. Raw token
// yaad karke ya DB leak se token utha kar koi stream nahi khol sakta.
router.all("/fast_stream", async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).end();
  }
  const rawToken = normalizeToken(req.query.token);
  if (!rawToken) {
    return res.status(403).json({ ok: false, error: "Missing token" });
  }
  if (!verifyStreamAccess(rawToken, req.query.exp, req.query.k)) {
    logLine(`[SECURITY] fast_stream denied (bad signature) | token=${rawToken.slice(0, 14)}... | ip=${req.ip || ""}`);
    return res.status(403).json({
      ok: false,
      error: "Invalid or expired stream link. Create a new link."
    });
  }

  try {
    const { rows } = await pool.query(
      `SELECT v.surl, v.token, v.url_1080, v.url_720, v.url_480, v.url_360,
              v.playlist_text, v.playlists_map, t.title
       FROM videos v
       LEFT JOIN thumbnails t ON t.surl = split_part(v.surl, '#', 1)
       WHERE v.expires_at > NOW() - INTERVAL '1 day' AND (v.token = $1 OR v.playlists_map ? $1)
         AND t.is_blocked IS NOT TRUE`,
      [rawToken]
    );

    if (!rows.length) {
      logLine(`[ERROR] Stream token invalid/expired | token=${rawToken.slice(0, 14)}...`);
      return res.status(403).json({
        ok: false,
        error: "Invalid or expired stream link. Create a new link."
      });
    }

    const row = rows[0];
    const text =
      (row.playlists_map && row.playlists_map[rawToken]) || row.playlist_text;

    let qLabel = "auto";
    for (const q of ["1080", "720", "480", "360"]) {
      if (row[`url_${q}`] && row[`url_${q}`].includes(rawToken)) {
        qLabel = `${q}p`;
        break;
      }
    }

    // Signed playlist kabhi cache nahi honi chahiye (proxy/CDN par bhi)
    res.set("Content-Type", "application/vnd.apple.mpegurl");
    res.set("Content-Length", String(Buffer.byteLength(text, "utf8")));
    res.set("Cache-Control", "no-store, private");
    if (req.method === "HEAD") return res.status(200).end();

    logLine(`[SERVED] surl=${row.surl} | q=${qLabel} | size=${Math.floor(text.length / 1024)}KB | file="${row.title || row.surl}"`);
    return res.send(text);
  } catch (e) {
    logLine(`[ERROR] fast_stream exception | ${e.message}`);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

module.exports = router;