const { APP_ID, UA_DESKTOP, DM_DOMAINS } = require("../config/env");
const { logLine, surlOf, isFullPlaylist } = require("../utils/helpers");

const AUTH_ERRNOS = new Set([-6, 31045]);
const LINK_ERRNOS = new Set([-7, -8, -9, -12, 115, 400141]);
const COOLDOWN_ERRNOS = new Set([-1, 105, 112, 9000, 9013, 9019, 4000023]);

function classifyTeraboxFailure(httpStatus, errno) {
  const st = Number(httpStatus || 0);
  const en = errno !== undefined && errno !== null && errno !== "" ? Number(errno) : null;
  if (en !== null && !Number.isNaN(en)) {
    if (AUTH_ERRNOS.has(en)) return "auth";
    if (LINK_ERRNOS.has(en)) return null;
    if (COOLDOWN_ERRNOS.has(en)) return "cooldown";
  }
  if (st === 401) return "auth";
  if (st === 403 || st === 429 || st >= 500 || st === 0) return "cooldown";
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  // Timeout applies to both response headers and body
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function getJsonDetailed(url, cookie, referer = null, timeoutMs = 6000) {
  try {
    const headers = {
      "User-Agent": UA_DESKTOP,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*"
    };
    if (referer) headers.Referer = referer;
    const r = await fetchWithTimeout(url, { headers }, timeoutMs);
    if (r.status !== 200) return { ok: false, status: r.status, json: null, error: "http_" + r.status };
    const json = await r.json();
    return { ok: true, status: 200, json, error: "" };
  } catch (e) {
    return { ok: false, status: 0, json: null, error: (e && e.name === "TimeoutError") ? "timeout" : "network_error" };
  }
}

async function getJson(url, cookie, referer = null, timeoutMs = 6000) {
  const r = await getJsonDetailed(url, cookie, referer, timeoutMs);
  return r.ok ? r.json : null;
}

async function getTextWithFinalUrl(url, cookie, referer) {
  try {
    const r = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": UA_DESKTOP,
          Cookie: cookie,
          Referer: referer
        },
        redirect: "follow"
      },
      15000
    );
    if (r.status !== 200) return { text: null, finalUrl: null, status: r.status };
    return { text: await r.text(), finalUrl: r.url || url, status: 200 };
  } catch {
    return { text: null, finalUrl: null, status: 0 };
  }
}

function pickFile(items, nameFilter = null, fsId = null) {
  const files = (items || []).filter(
    (o) => o && typeof o === "object" && String(o.isdir || "0") !== "1"
  );
  if (fsId) {
    return files.find((o) => String(o.fs_id) === String(fsId)) || null;
  }
  let filtered = files;
  if (nameFilter) {
    const nf = nameFilter.toLowerCase();
    const matches = files.filter((o) =>
      String(o.server_filename || "").toLowerCase().includes(nf)
    );
    if (matches.length) filtered = matches;
  }

  let bestV = null;
  let bestVSize = -1;
  let best = null;
  let bestSize = -1;

  for (const o of filtered) {
    const size = Number(o.size || 0);
    if (size > bestSize) {
      bestSize = size;
      best = o;
    }
    if (String(o.category) === "1" && size > bestVSize) {
      bestVSize = size;
      bestV = o;
    }
  }
  return bestV || best;
}

async function listFolderFiles(domain, shareid, uk, surl, dirPath, cookie, depth = 0, maxDepth = 3) {
  const variants = [...new Set([surl.slice(1), surl].filter(Boolean))];
  for (const sv of variants) {
    const url =
      "https://" + domain + "/share/list?app_id=" + APP_ID + "&web=1&channel=dubox&clienttype=0" +
      "&shorturl=" + encodeURIComponent(sv) +
      "&shareid=" + encodeURIComponent(shareid) +
      "&uk=" + encodeURIComponent(uk) +
      "&dir=" + encodeURIComponent(dirPath) + "&origin=dlna";
    const lst = await getJson(url, cookie);
    const items = lst && lst.errno === 0 ? lst.list || [] : null;
    if (items && items.length) {
      const files = items.filter((o) => o && String(o.isdir || "0") !== "1");
      const folders = items.filter((o) => o && String(o.isdir) === "1");
      if (!files.length && folders.length && depth < maxDepth) {
        const inner = await listFolderFiles(
          domain,
          shareid,
          uk,
          surl,
          String(folders[0].path || ""),
          cookie,
          depth + 1,
          maxDepth
        );
        if (inner) return inner;
      }
      return items;
    }
  }
  return null;
}

async function queryShortUrlInfo(domain, surl, cookie) {
  const variants = [...new Set([surl, surl.replace(/^1/, "")].filter(Boolean))];
  let lastErr = "no_response";
  let lastStatus = 0;
  let lastErrno = null;
  for (const sv of variants) {
    const infoUrl =
      "https://" + domain + "/api/shorturlinfo?app_id=" + APP_ID + "&web=1&channel=dubox&clienttype=0" +
      "&shorturl=" + encodeURIComponent(sv) + "&root=1&dlink=1&jsToken=";
    const res = await getJsonDetailed(infoUrl, cookie);
    lastStatus = res.status;
    const info = res.json;
    if (info && info.errno === 0 && info.shareid && info.uk) {
      return { domain, info };
    }
    if (info && info.errno !== undefined) {
      lastErrno = info.errno;
      lastErr = "errno=" + info.errno;
    } else if (res.error) {
      lastErr = res.error;
    }
  }
  const e = new Error(lastErr);
  e.httpStatus = lastStatus;
  e.errno = lastErrno;
  throw e;
}

function summarizeAggregateFailure(aggErr) {
  const errs = Array.isArray(aggErr && aggErr.errors) ? aggErr.errors : [];
  const firstMsg = (errs[0] && errs[0].message) || "shorturlinfo fail";
  let hasAuth = false;
  let hasLink = false;
  let hasCooldown = false;
  let sampleErrno = "";
  let sampleStatus = 0;
  for (const e of errs) {
    const st = Number((e && e.httpStatus) || 0);
    const en = e && e.errno !== undefined && e.errno !== null ? Number(e.errno) : null;
    if (!sampleStatus && st) sampleStatus = st;
    if (!sampleErrno && en !== null && !Number.isNaN(en)) sampleErrno = String(en);
    if (en !== null && LINK_ERRNOS.has(en)) hasLink = true;
    const cls = classifyTeraboxFailure(st, en);
    if (cls === "auth") hasAuth = true;
    else if (cls === "cooldown") hasCooldown = true;
  }
  let cookieIssue = null;
  if (hasAuth && !hasLink) cookieIssue = "auth";
  else if (hasCooldown && !hasLink) cookieIssue = "cooldown";
  return { cookieIssue, errno: sampleErrno, httpStatus: sampleStatus, reason: firstMsg };
}

async function resolveShare(shareUrl, cookie, nameFilter = null, fsId = null, pwd = null) {
  const surl = surlOf(shareUrl);
  if (!surl) return { data: null, code: "INVALID_URL", err: "Invalid TeraBox share URL." };

  const parsed = new URL(shareUrl);
  let pass = pwd || parsed.searchParams.get("pwd");
  if (!pass && parsed.hash) {
    const m = parsed.hash.match(/pwd=([^&\s]+)/);
    if (m) pass = m[1];
  }

  const domains = Array.isArray(DM_DOMAINS) && DM_DOMAINS.length
    ? DM_DOMAINS
    : ["dm.terabox.app", "dm.1024tera.com", "www.terabox.com", "www.1024terabox.com"];

  if (pass) {
    const vUrl =
      "https://" + domains[0] + "/share/verify?app_id=" + APP_ID + "&web=1&channel=dubox&clienttype=web" +
      "&surl=" + encodeURIComponent(surl) + "&pwd=" + encodeURIComponent(pass);
    let vr = await getJsonDetailed(vUrl, cookie);
    let v = vr.json;
    if ((!v || v.errno !== 0) && surl.startsWith("1")) {
      vr = await getJsonDetailed(
        vUrl.replace("&surl=" + encodeURIComponent(surl), "&surl=" + encodeURIComponent(surl.slice(1))),
        cookie
      );
      v = vr.json;
    }
    if (!v || v.errno !== 0 || !v.randsk) {
      const ci = classifyTeraboxFailure(vr.status, v && v.errno);
      return {
        data: null,
        code: ci ? "RESOLVE_FAILED" : "INVALID_PASSWORD",
        err: ci ? "Unable to verify link right now." : "Wrong password for this link.",
        meta: ci ? { cookieIssue: ci, errno: v && v.errno !== undefined ? String(v.errno) : "", httpStatus: vr.status, reason: vr.error || ("errno=" + (v && v.errno)) } : null
      };
    }
    cookie = (cookie ? cookie + "; " : "") + "BDCLND=" + v.randsk;
  }

  let winner;
  try {
    winner = await Promise.any(domains.map((dom) => queryShortUrlInfo(dom, surl, cookie)));
  } catch (aggErr) {
    const meta = summarizeAggregateFailure(aggErr);
    logLine("[ERROR] TeraBox shorturlinfo failed | surl=" + surl + " | reason=" + meta.reason);
    return {
      data: null,
      code: "RESOLVE_FAILED",
      err: "This link is invalid or expired, or the video has been removed.",
      meta
    };
  }

  const { domain, info } = winner;
  const shareid = String(info.shareid);
  const uk = String(info.uk);

  if (info.randsk && !cookie.includes("BDCLND=")) {
    cookie = cookie.replace(/;+\s*$/, "") + "; BDCLND=" + String(info.randsk);
  }

  let picked = pickFile(info.list, nameFilter, fsId);
  let srcList = info.list;

  if (!picked) {
    const folders = (info.list || []).filter((o) => o && String(o.isdir) === "1");
    if (folders.length) {
      const inner = await listFolderFiles(
        domain,
        shareid,
        uk,
        surl,
        String(folders[0].path || ""),
        cookie
      );
      if (inner) {
        picked = pickFile(inner, nameFilter, fsId);
        if (picked) srcList = inner;
      }
    }
  }

  if (!picked) {
    return { data: null, code: "NO_FILE", err: "No video was found in this link." };
  }

  logLine("resolved @" + domain + " | file=" + String(picked.server_filename || "").slice(0, 35));

  return {
    data: {
      domain,
      shareid,
      uk,
      sign: info.sign,
      timestamp: info.timestamp,
      cookie,
      picked,
      list: srcList || []
    },
    err: null
  };
}

async function probeCookieHealth(cookie, testShareUrl = "") {
  if (!/(?:^|;\s*)ndus=[^;\s]+/i.test(String(cookie || ""))) {
    return { status: "dead", errno: "MISSING_NDUS", error: "Cookie is missing ndus" };
  }

  if (testShareUrl) {
    const surl = surlOf(testShareUrl);
    if (!surl) return { status: "bad_test_url", errno: "", error: "Invalid test share URL" };
    const resolved = await resolveShare(testShareUrl, cookie);
    if (!resolved.data) {
      const ci = resolved.meta && resolved.meta.cookieIssue;
      if (ci === "auth") {
        return { status: "dead", errno: resolved.meta.errno || String(resolved.meta.httpStatus || ""), error: resolved.meta.reason || "Session expired" };
      }
      if (ci === "cooldown") {
        return { status: "cooldown", errno: resolved.meta.errno || String(resolved.meta.httpStatus || ""), error: resolved.meta.reason || "Temporary block / timeout" };
      }
      return { status: "bad_test_url", errno: (resolved.meta && resolved.meta.errno) || "", error: resolved.err || "Test URL invalid" };
    }

    const r = resolved.data;
    const activeCookie = r.cookie || cookie;
    const referer = "https://" + r.domain + "/wap/share/filelist?surl=" + surl;
    const probeQualities = ["M3U8_AUTO_480", "M3U8_AUTO_360", "M3U8_AUTO_720"];
    let sawAuth = false;
    let sawCooldown = false;
    let lastErrno = "";
    let lastError = "";

    for (const q of probeQualities) {
      const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
      let u =
        "https://" + r.domain + "/share/streaming?app_id=" + APP_ID + "&web=1&channel=dubox&clienttype=0" +
        "&uk=" + encodeURIComponent(r.uk) + "&shareid=" + encodeURIComponent(r.shareid) +
        "&fid=" + encodeURIComponent(r.picked.fs_id) + "&type=" + q +
        "&esl=1&isplayer=1&ehps=1&jsToken=&dp-logid=" + dp;
      if (r.sign) u += "&sign=" + encodeURIComponent(r.sign);
      if (r.timestamp) u += "&timestamp=" + encodeURIComponent(r.timestamp);

      const res = await getTextWithFinalUrl(u, activeCookie, referer);
      if (res.text && isFullPlaylist(res.text)) {
        return { status: "alive", errno: "", error: "" };
      }
      let parsedErrno = null;
      if (res.text && res.text.trim().startsWith("{")) {
        try {
          const j = JSON.parse(res.text);
          if (j && j.errno !== undefined) parsedErrno = j.errno;
        } catch {}
      }
      const ci = classifyTeraboxFailure(res.status, parsedErrno);
      if (ci === "auth") {
        sawAuth = true;
        lastErrno = parsedErrno !== null ? String(parsedErrno) : "http_" + res.status;
        lastError = "Stream auth failed (" + lastErrno + ")";
      } else if (ci === "cooldown") {
        sawCooldown = true;
        lastErrno = parsedErrno !== null ? String(parsedErrno) : "http_" + res.status;
        lastError = "Stream temporarily blocked (" + lastErrno + ")";
      } else if (!lastError) {
        lastErrno = parsedErrno !== null ? String(parsedErrno) : "NO_FULL_STREAM";
        lastError = res.text ? "Preview/non-playlist response" : "No stream response";
      }
    }

    if (sawAuth) return { status: "dead", errno: lastErrno, error: lastError };
    if (sawCooldown) return { status: "cooldown", errno: lastErrno, error: lastError };
    return { status: "dead", errno: lastErrno || "NO_FULL_STREAM", error: lastError || "Cookie failed to fetch a playable stream" };
  }

  // Fallback when no public video or test URL is configured
  const domains = Array.isArray(DM_DOMAINS) && DM_DOMAINS.length
    ? DM_DOMAINS
    : ["dm.terabox.app", "www.terabox.com"];
  let lastErr = "Unable to verify without test URL";
  let lastErrno = "";
  for (const dom of domains.slice(0, 2)) {
    const r = await getJsonDetailed(
      "https://" + dom + "/api/check/login?app_id=" + APP_ID + "&web=1&channel=dubox&clienttype=0",
      cookie,
      "https://" + dom + "/"
    );
    if (r.status === 401 || (r.json && AUTH_ERRNOS.has(Number(r.json.errno)))) {
      return { status: "dead", errno: String((r.json && r.json.errno) || 401), error: "Login expired" };
    }
    if (r.ok && r.json && r.json.errno === 0) {
      const loggedIn = r.json.login === true || r.json.is_login === 1 || (r.json.data && (r.json.data.login === true || r.json.data.is_login === 1));
      if (loggedIn) return { status: "alive", errno: "", error: "" };
      if (r.json.login === false || (r.json.data && r.json.data.login === false)) {
        return { status: "dead", errno: "NOT_LOGGED_IN", error: "Session logged out" };
      }
    }
    if (r.error) lastErr = r.error;
    if (r.json && r.json.errno !== undefined) lastErrno = String(r.json.errno);
  }
  return { status: "unknown", errno: lastErrno, error: lastErr + " (Set a Test URL in Settings)" };
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  classifyTeraboxFailure,
  probeCookieHealth
};
