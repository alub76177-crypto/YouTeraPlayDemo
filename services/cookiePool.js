const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");
const { logLine, validShareUrl } = require("../utils/helpers");
const { probeCookieHealth } = require("./terabox");

const POOLS = {
  premium: "premium_cookies",
  normal: "normal_cookies"
};

const ROUTING_MODES = new Set([
  "premium_first",
  "normal_first",
  "premium_only",
  "normal_only"
]);

const COOLDOWN_MINUTES = 10;
const DEAD_AUTH_THRESHOLD = 2;

function tableFor(poolName) {
  return Object.hasOwn(POOLS, poolName) ? POOLS[poolName] : null;
}

function sanitizeCookie(raw) {
  let c = String(raw || "").replace(/[\r\n]+/g, " ").trim();
  if (/^TERABOX_COOKIE\s*=/i.test(c)) c = c.replace(/^TERABOX_COOKIE\s*=/i, "").trim();
  if (/^cookie\s*:/i.test(c)) c = c.replace(/^cookie\s*:/i, "").trim();
  c = c.replace(/^["']|["']$/g, "").trim();
  c = c.replace(/;+\s*$/, "").trim();
  if (!c) return { ok: false, value: "", error: "Cookie khali nahi ho sakti" };
  if (c.length > 8000) return { ok: false, value: "", error: "Cookie bahut lambi hai" };
  if (!/(?:^|;\s*)ndus=[^;\s]+/i.test(c)) {
    return { ok: false, value: "", error: "Valid TeraBox cookie me ndus=... hona zaroori hai" };
  }
  return { ok: true, value: c, error: "" };
}

function maskCookie(cookie) {
  const raw = String(cookie || "");
  if (!raw) return { preview: "", keys: [] };
  const parts = raw.split(";").map((s) => s.trim()).filter(Boolean);
  const keys = [];
  let ndusVal = "";
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq <= 0) continue;
    const k = p.slice(0, eq).trim();
    const v = p.slice(eq + 1).trim();
    keys.push(k);
    if (k.toLowerCase() === "ndus") ndusVal = v;
  }
  let preview = "";
  if (ndusVal) {
    preview = ndusVal.length > 10
      ? "ndus=" + ndusVal.slice(0, 4) + "..." + ndusVal.slice(-4)
      : "ndus=***";
  } else {
    preview = raw.slice(0, 8) + "..." + raw.slice(-4);
  }
  return { preview, keys };
}

function presentRow(poolName, r) {
  const masked = maskCookie(r.cookie_value);
  const now = Date.now();
  const cdUntil = r.cooldown_until ? new Date(r.cooldown_until) : null;
  const inCooldown = Boolean(cdUntil && cdUntil.getTime() > now);
  let effectiveStatus = r.status || "unknown";
  if (!r.enabled) effectiveStatus = "disabled";
  else if (effectiveStatus === "cooldown" && !inCooldown) effectiveStatus = "unknown";
  return {
    id: r.id,
    pool: poolName,
    label: r.label || ((poolName === "premium" ? "Premium #" : "Normal #") + r.id),
    preview: masked.preview,
    keys: masked.keys,
    enabled: Boolean(r.enabled),
    status: effectiveStatus,
    raw_status: r.status || "unknown",
    fail_count: Number(r.fail_count || 0),
    cooldown_until: inCooldown ? cdUntil.toISOString() : null,
    last_errno: r.last_errno || "",
    last_error: r.last_error || "",
    last_used_at: r.last_used_at || null,
    last_ok_at: r.last_ok_at || null,
    last_checked_at: r.last_checked_at || null,
    created_at: r.created_at || null,
    updated_at: r.updated_at || null
  };
}

async function getSettings() {
  try {
    const { rows } = await pool.query("SELECT routing_mode, test_share_url, updated_at FROM cookie_settings WHERE id = 1");
    const row = rows[0] || {};
    return {
      routing_mode: ROUTING_MODES.has(row.routing_mode) ? row.routing_mode : "premium_first",
      test_share_url: String(row.test_share_url || ""),
      updated_at: row.updated_at || null
    };
  } catch {
    return { routing_mode: "premium_first", test_share_url: "", updated_at: null };
  }
}

async function updateSettings({ routing_mode, test_share_url }) {
  const cur = await getSettings();
  const mode = routing_mode !== undefined ? String(routing_mode).trim() : cur.routing_mode;
  if (!ROUTING_MODES.has(mode)) throw new Error("Invalid routing mode");
  let testUrl = test_share_url !== undefined ? String(test_share_url || "").trim().slice(0, 500) : cur.test_share_url;
  if (testUrl && !validShareUrl(testUrl)) {
    throw new Error("Test URL valid TeraBox share link hona chahiye (ya khali chhod dein)");
  }
  await pool.query(
    "INSERT INTO cookie_settings (id, routing_mode, test_share_url, updated_at) VALUES (1, $1, $2, NOW()) " +
    "ON CONFLICT (id) DO UPDATE SET routing_mode = EXCLUDED.routing_mode, test_share_url = EXCLUDED.test_share_url, updated_at = NOW()",
    [mode, testUrl]
  );
  return getSettings();
}

async function listPool(poolName) {
  const tbl = tableFor(poolName);
  if (!tbl) throw new Error("Invalid cookie pool");
  const { rows } = await pool.query(
    "SELECT id, label, cookie_value, enabled, status, fail_count, cooldown_until, " +
    "last_errno, last_error, last_used_at, last_ok_at, last_checked_at, created_at, updated_at " +
    "FROM " + tbl + " ORDER BY enabled DESC, id ASC"
  );
  return rows.map((r) => presentRow(poolName, r));
}

function summarizePool(items) {
  const s = { total: items.length, alive: 0, cooldown: 0, dead: 0, unknown: 0, disabled: 0 };
  for (const it of items) {
    if (Object.hasOwn(s, it.status)) s[it.status] += 1;
  }
  return s;
}

async function getDashboardData() {
  const [settings, premium, normal] = await Promise.all([
    getSettings(),
    listPool("premium"),
    listPool("normal")
  ]);
  const envVal = cookieHeader();
  return {
    settings,
    envFallback: {
      configured: Boolean(envVal),
      preview: envVal ? maskCookie(envVal).preview : ""
    },
    premium,
    normal,
    summary: {
      premium: summarizePool(premium),
      normal: summarizePool(normal)
    }
  };
}

async function addCookie(poolName, { label, cookie, enabled = true }) {
  const tbl = tableFor(poolName);
  if (!tbl) throw new Error("Invalid cookie pool");
  const clean = sanitizeCookie(cookie);
  if (!clean.ok) throw new Error(clean.error);
  const lbl = String(label || "").trim().slice(0, 80);
  const { rows } = await pool.query(
    "INSERT INTO " + tbl + " (label, cookie_value, enabled, status, fail_count) VALUES ($1, $2, $3, 'unknown', 0) RETURNING *",
    [lbl, clean.value, Boolean(enabled)]
  );
  return presentRow(poolName, rows[0]);
}

async function updateCookie(poolName, id, { label, cookie, enabled }) {
  const tbl = tableFor(poolName);
  if (!tbl) throw new Error("Invalid cookie pool");
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId < 1) throw new Error("Invalid cookie ID");

  const sets = ["updated_at = NOW()"];
  const params = [];
  const push = (v) => { params.push(v); return "$" + params.length; };

  if (label !== undefined) {
    sets.push("label = " + push(String(label || "").trim().slice(0, 80)));
  }
  if (enabled !== undefined) {
    sets.push("enabled = " + push(Boolean(enabled)));
    if (enabled) {
      sets.push("cooldown_until = NULL");
    }
  }
  if (cookie !== undefined && String(cookie).trim() !== "") {
    const clean = sanitizeCookie(cookie);
    if (!clean.ok) throw new Error(clean.error);
    sets.push("cookie_value = " + push(clean.value));
    sets.push("status = 'unknown'");
    sets.push("fail_count = 0");
    sets.push("cooldown_until = NULL");
    sets.push("last_errno = ''");
    sets.push("last_error = ''");
  }

  const idParam = push(numId);
  const { rows } = await pool.query(
    "UPDATE " + tbl + " SET " + sets.join(", ") + " WHERE id = " + idParam + " RETURNING *"
    , params
  );
  if (!rows.length) throw new Error("Cookie nahi mili");
  return presentRow(poolName, rows[0]);
}

async function deleteCookie(poolName, id) {
  const tbl = tableFor(poolName);
  if (!tbl) throw new Error("Invalid cookie pool");
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId < 1) throw new Error("Invalid cookie ID");
  const { rowCount } = await pool.query("DELETE FROM " + tbl + " WHERE id = $1", [numId]);
  if (!rowCount) throw new Error("Cookie nahi mili");
  return true;
}

async function getCandidates() {
  const settings = await getSettings();
  const queryPool = async (poolName) => {
    const tbl = tableFor(poolName);
    const { rows } = await pool.query(
      "SELECT id, label, cookie_value FROM " + tbl +
      " WHERE enabled = TRUE AND status <> 'dead' AND (cooldown_until IS NULL OR cooldown_until <= NOW())" +
      " ORDER BY COALESCE(last_used_at, '1970-01-01'::timestamptz) ASC, id ASC"
    );
    return rows.map((r) => ({
      source: "db",
      pool: poolName,
      id: r.id,
      label: r.label || (poolName + "#" + r.id),
      cookie: r.cookie_value
    }));
  };

  let list = [];
  try {
    if (settings.routing_mode === "premium_only") {
      list = await queryPool("premium");
    } else if (settings.routing_mode === "normal_only") {
      list = await queryPool("normal");
    } else if (settings.routing_mode === "normal_first") {
      const [norm, prem] = await Promise.all([queryPool("normal"), queryPool("premium")]);
      list = [...norm, ...prem];
    } else {
      const [prem, norm] = await Promise.all([queryPool("premium"), queryPool("normal")]);
      list = [...prem, ...norm];
    }
  } catch (e) {
    logLine("[WARN] Cookie pool DB read failed, using .env fallback: " + e.message);
  }

  const envCookie = cookieHeader();
  if (envCookie) {
    const duplicate = list.some((c) => c.cookie === envCookie);
    if (!duplicate) {
      list.push({ source: "env", pool: "env", id: null, label: ".env fallback", cookie: envCookie });
    }
  }
  return list;
}

async function markSuccess(entry) {
  if (!entry || entry.source !== "db") return;
  const tbl = tableFor(entry.pool);
  if (!tbl) return;
  try {
    await pool.query(
      "UPDATE " + tbl + " SET status = 'alive', fail_count = 0, cooldown_until = NULL, " +
      "last_errno = '', last_error = '', last_used_at = NOW(), last_ok_at = NOW(), updated_at = NOW() " +
      "WHERE id = $1",
      [entry.id]
    );
  } catch {}
}

async function markUsed(entry) {
  if (!entry || entry.source !== "db") return;
  const tbl = tableFor(entry.pool);
  if (!tbl) return;
  try {
    await pool.query("UPDATE " + tbl + " SET last_used_at = NOW() WHERE id = $1", [entry.id]);
  } catch {}
}

async function markFailure(entry, issueType, meta = {}) {
  if (!entry || entry.source !== "db") return;
  const tbl = tableFor(entry.pool);
  if (!tbl) return;
  const errno = String(meta.errno || "").slice(0, 60);
  const reason = String(meta.reason || meta.error || issueType || "failed").slice(0, 240);
  const isAuth = issueType === "auth";
  try {
    await pool.query(
      "UPDATE " + tbl + " SET " +
      "fail_count = fail_count + 1, " +
      "status = CASE WHEN $2 AND (fail_count + 1) >= $3 THEN 'dead' ELSE 'cooldown' END, " +
      "cooldown_until = CASE WHEN $2 AND (fail_count + 1) >= $3 THEN NULL ELSE NOW() + ($4 || ' minutes')::INTERVAL END, " +
      "last_errno = $5, last_error = $6, last_used_at = NOW(), updated_at = NOW() " +
      "WHERE id = $1",
      [entry.id, isAuth, DEAD_AUTH_THRESHOLD, String(COOLDOWN_MINUTES), errno, reason]
    );
  } catch {}
}

async function withCookieFailover(taskFn, opts = {}) {
  const maxAttempts = Math.max(1, Math.min(8, Number(opts.maxAttempts || 4)));
  const candidates = await getCandidates();
  if (!candidates.length) return { ok: false, noCookie: true };

  const limit = Math.min(candidates.length, maxAttempts);
  let lastResult = null;

  for (let i = 0; i < limit; i++) {
    const cand = candidates[i];
    const res = await taskFn(cand.cookie, cand);
    lastResult = res;

    if (res && res.ok) {
      await markSuccess(cand);
      return { ...res, usedCookie: cand };
    }

    const issue = res && res.cookieIssue;
    if (issue === "auth" || issue === "cooldown") {
      await markFailure(cand, issue, (res && res.meta) || {});
      logLine("[COOKIE] " + cand.pool + "#" + (cand.id || "env") + " (" + cand.label + ") failed [" + issue + "]" + (i + 1 < limit ? " -> trying next cookie" : ""));
      continue;
    }

    // User ke link/password ka error hai, cookie ki galti nahi
    await markUsed(cand);
    return res;
  }

  return lastResult || { ok: false, noCookie: true };
}

async function getTestUrls() {
  const urls = [];
  const settings = await getSettings();
  if (settings.test_share_url && validShareUrl(settings.test_share_url)) {
    urls.push(settings.test_share_url);
  }
  try {
    const { rows } = await pool.query(
      "SELECT share_url FROM thumbnails WHERE is_public AND NOT is_blocked AND NOT is_hidden AND share_url <> '' ORDER BY views DESC, created_at DESC LIMIT 3"
    );
    for (const r of rows) {
      if (r.share_url && validShareUrl(r.share_url) && !urls.includes(r.share_url)) {
        urls.push(r.share_url);
      }
    }
  } catch {}
  return urls;
}

async function checkSingleRow(poolName, row, testUrls) {
  const tbl = tableFor(poolName);
  let verdict = null;
  if (testUrls.length) {
    for (const u of testUrls) {
      const r = await probeCookieHealth(row.cookie_value, u);
      if (r.status === "bad_test_url") continue;
      verdict = r;
      break;
    }
  }
  if (!verdict) {
    verdict = await probeCookieHealth(row.cookie_value, "");
  }

  const st = ["alive", "cooldown", "dead", "unknown"].includes(verdict.status) ? verdict.status : "unknown";
  const errno = String(verdict.errno || "").slice(0, 60);
  const errMsg = String(verdict.error || "").slice(0, 240);

  const { rows } = await pool.query(
    "UPDATE " + tbl + " SET " +
    "status = $2, " +
    "fail_count = CASE WHEN $2 = 'alive' THEN 0 WHEN $2 IN ('dead', 'cooldown') THEN GREATEST(fail_count + 1, 1) ELSE fail_count END, " +
    "cooldown_until = CASE WHEN $2 = 'cooldown' THEN NOW() + ($3 || ' minutes')::INTERVAL ELSE NULL END, " +
    "last_errno = $4, last_error = $5, last_checked_at = NOW(), " +
    "last_ok_at = CASE WHEN $2 = 'alive' THEN NOW() ELSE last_ok_at END, " +
    "updated_at = NOW() " +
    "WHERE id = $1 RETURNING *"
    , [row.id, st, String(COOLDOWN_MINUTES), errno, errMsg]
  );
  return presentRow(poolName, rows[0]);
}

async function checkCookies(poolName = "all", id = null) {
  const testUrls = await getTestUrls();
  const targets = [];
  if (id !== null && id !== undefined) {
    const tbl = tableFor(poolName);
    if (!tbl) throw new Error("Invalid cookie pool");
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId < 1) throw new Error("Invalid cookie ID");
    const { rows } = await pool.query("SELECT * FROM " + tbl + " WHERE id = $1", [numId]);
    if (!rows.length) throw new Error("Cookie nahi mili");
    targets.push({ poolName, row: rows[0] });
  } else {
    const list = poolName === "all" ? ["premium", "normal"] : [poolName];
    for (const p of list) {
      const tbl = tableFor(p);
      if (!tbl) throw new Error("Invalid cookie pool");
      const { rows } = await pool.query("SELECT * FROM " + tbl + " ORDER BY id ASC");
      for (const r of rows) targets.push({ poolName: p, row: r });
    }
  }

  const checked = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const res = await checkSingleRow(t.poolName, t.row, testUrls);
    checked.push(res);
    if (i + 1 < targets.length) {
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  return { checked, usedTestUrl: testUrls[0] || "" };
}

module.exports = {
  sanitizeCookie,
  maskCookie,
  getSettings,
  updateSettings,
  getDashboardData,
  addCookie,
  updateCookie,
  deleteCookie,
  withCookieFailover,
  checkCookies
};
