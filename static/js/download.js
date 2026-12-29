(function () {
  "use strict";

  const QUALITIES = ["360", "480", "720", "1080"];
  const WORKERS = 4;
  const SEG_RETRIES = 3;
  const CACHE_TTL_MS = 5 * 60 * 1000;
  const LARGE_BLOB_WARN_BYTES = 700 * 1024 * 1024;
  const FALLBACK_KBPS = { "360": 450, "480": 750, "720": 1350, "1080": 2400 };
  const LOCK_SVG = '<svg class="ytp-dl-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

  const MAX_DOWNLOADS = 2;
  const LIMIT_MSG = "Two video is already in progress, wait to complete atleast one.";
  const SW_URL = "/static/js/dl-sw.js";

  const jobs = new Map(); // active downloads: id -> job
  let localSlots = 0;
  let swPromise = null;
  const infoCache = new Map();
  let state = {
    target: null,
    info: null,
    selectedQ: "",
    items: {},
    loading: false,
    starting: false,
    runId: 0
  };

  function getTok() {
    try { return localStorage.getItem("ytp_auth_token") || ""; } catch (_) { return ""; }
  }

  function authHeaders(extra) {
    const h = Object.assign({}, extra || {});
    const t = getTok();
    if (t) h.Authorization = "Bearer " + t;
    return h;
  }

  function fmtMB(bytes) {
    if (!isFinite(bytes) || bytes <= 0) return "";
    const mb = bytes / (1024 * 1024);
    if (mb >= 1024) return (mb / 1024).toFixed(2) + " GB";
    if (mb >= 100) return Math.round(mb) + " MB";
    if (mb >= 10) return mb.toFixed(1) + " MB";
    return Math.max(0.1, mb).toFixed(1) + " MB";
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const p = (n) => String(n).padStart(2, "0");
    return h ? h + ":" + p(m) + ":" + p(s) : m + ":" + p(s);
  }

  function safeFilename(title, q, ext) {
    let base = String(title || "video")
      .replace(/[\\/:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    if (!base) base = "video";
    return base + "_" + q + "p." + ext;
  }

  function fixLocalHost(u) {
    try {
      const x = new URL(u, location.href);
      if (["0.0.0.0", "127.0.0.1", "localhost"].includes(x.hostname)) {
        x.hostname = location.hostname;
        if (location.protocol === "https:") x.protocol = "https:";
      }
      return x.href;
    } catch (_) { return u; }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isMobileBrowser() {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
  }

  // Approximate MB when locked or when Worker CORS hides Content-Length
  function estimateBytesFallback(q, durationS, sourceSizeMb, maxAvailQ) {
    const kbps = FALLBACK_KBPS[q] || 750;
    if (sourceSizeMb > 0 && maxAvailQ) {
      const maxKbps = FALLBACK_KBPS[maxAvailQ] || 1350;
      const ratio = Math.min(1, kbps / maxKbps);
      return sourceSizeMb * ratio * 1024 * 1024;
    }
    if (durationS > 0) {
      return (kbps * 1000 / 8) * durationS;
    }
    return 0;
  }

  // ------------------------------------------------ M3U8 parser (browser port)

  function parseAttrs(s) {
    const o = {};
    const re = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      let v = m[2];
      if (v.startsWith('"')) v = v.slice(1, -1);
      o[m[1].toUpperCase()] = v;
    }
    return o;
  }

  function parseKey(str) {
    const a = parseAttrs(str);
    const method = String(a.METHOD || "NONE").toUpperCase();
    if (method === "NONE") return null;
    if (method.startsWith("SAMPLE-AES")) {
      throw new Error("DRM-protected streams cannot be downloaded.");
    }
    if (!a.URI) throw new Error("Missing encryption key URI.");
    return { method, uri: a.URI, iv: a.IV || null, bytes: null };
  }

  function parseM3U8(text) {
    const out = { isMaster: false, variants: [], segments: [], mediaSequence: 0, initSegment: null };
    let curKey = null;
    let curDur = null;
    let curRange = null;
    let seq = 0;
    let pendingVariant = null;
    const lastEnd = Object.create(null);

    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-KEY:")) { curKey = parseKey(line.slice(11)); continue; }
      if (line.startsWith("#EXT-X-MAP:")) {
        const a = parseAttrs(line.slice(11));
        if (a.URI) out.initSegment = { uri: a.URI, key: curKey };
        continue;
      }
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        out.mediaSequence = parseInt(line.split(":")[1], 10) || 0;
        seq = out.mediaSequence;
        continue;
      }
      if (line.startsWith("#EXT-X-STREAM-INF:")) { pendingVariant = parseAttrs(line.slice(18)); continue; }
      if (line.startsWith("#EXTINF:")) { curDur = parseFloat(line.slice(8).split(",")[0].trim()); continue; }
      if (line.startsWith("#EXT-X-BYTERANGE:")) {
        const parts = line.slice(17).split("@");
        curRange = { length: parseInt(parts[0], 10) || 0, start: parts.length > 1 ? parseInt(parts[1], 10) : null };
        continue;
      }
      if (line.startsWith("#")) continue;

      if (pendingVariant) {
        out.isMaster = true;
        out.variants.push({
          url: line,
          bandwidth: parseInt(pendingVariant.BANDWIDTH, 10) || 0,
          resolution: pendingVariant.RESOLUTION || ""
        });
        pendingVariant = null;
        continue;
      }
      let range = null;
      if (curRange) {
        const start = curRange.start != null ? curRange.start : (lastEnd[line] || 0);
        range = { start, length: curRange.length };
        lastEnd[line] = start + curRange.length;
        curRange = null;
      }
      out.segments.push({ uri: line, duration: curDur || 0, key: curKey, range, seq: seq++ });
      curDur = null;
    }
    return out;
  }

  function pickBestVariant(vs) {
    const area = (r) => { const m = /(\d+)x(\d+)/.exec(r || ""); return m ? Number(m[1]) * Number(m[2]) : 0; };
    return vs.slice().sort((a, b) => (b.bandwidth - a.bandwidth) || (area(b.resolution) - area(a.resolution)))[0] || vs[0];
  }

  async function loadPlaylist(streamUrl, signal) {
    let url = fixLocalHost(streamUrl);
    const r = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
    if (!r.ok) {
      if (r.status === 403) throw new Error("Stream link expired. Please replay the video.");
      throw new Error("Could not load stream playlist.");
    }
    let text = await r.text();
    let baseUrl = r.url || url;
    let parsed = parseM3U8(text);

    if (parsed.isMaster) {
      if (!parsed.variants.length) throw new Error("Playlist has no variants.");
      const best = pickBestVariant(parsed.variants);
      const vUrl = new URL(best.url, baseUrl).href;
      const r2 = await fetch(vUrl, { mode: "cors", credentials: "omit", signal });
      if (!r2.ok) throw new Error("Could not load variant playlist.");
      text = await r2.text();
      baseUrl = r2.url || vUrl;
      parsed = parseM3U8(text);
    }
    if (!parsed.segments.length) throw new Error("Playlist has no video segments.");
    return { parsed, baseUrl };
  }

  async function probeSegmentSize(url, signal) {
    // 1. Lightweight HEAD (0 bytes body)
    try {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(url, { method: "HEAD", mode: "cors", credentials: "omit", signal: ctrl.signal });
        const cl = parseInt(res.headers.get("content-length") || "", 10);
        if (res.ok && cl > 0) return cl;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    } catch (_) {}

    // 2. Fallback: Range bytes=0-0 reading total from Content-Range
    try {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(url, {
          method: "GET",
          mode: "cors",
          credentials: "omit",
          headers: { Range: "bytes=0-0" },
          signal: ctrl.signal
        });
        const cr = res.headers.get("content-range") || "";
        const m = cr.match(/\/(\d+)$/);
        if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
        if (m) {
          const total = parseInt(m[1], 10);
          if (total > 0) return total;
        }
        const cl = parseInt(res.headers.get("content-length") || "", 10);
        if (res.status === 200 && cl > 0) return cl;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    } catch (_) {}

    return 0;
  }

  async function estimatePlaylistBytes(parsed, baseUrl, signal) {
    const segs = parsed.segments;
    if (!segs.length) return { bytes: 0, exact: false };

    // Exact if all segments specify BYTERANGE
    if (segs.every((s) => s.range && s.range.length > 0)) {
      const sum = segs.reduce((a, s) => a + s.range.length, 0);
      return { bytes: sum, exact: true };
    }

    const totalDur = segs.reduce((a, s) => a + (s.duration || 0), 0);
    const idxs = Array.from(new Set([
      Math.floor(segs.length * 0.2),
      Math.floor(segs.length * 0.5),
      Math.floor(segs.length * 0.8)
    ].filter((i) => i >= 0 && i < segs.length)));

    const sizes = await Promise.all(idxs.map((i) => {
      const u = new URL(segs[i].uri, baseUrl).href;
      return probeSegmentSize(u, signal);
    }));

    let sampleBytes = 0;
    let sampleDur = 0;
    let sampleCount = 0;
    idxs.forEach((idx, k) => {
      if (sizes[k] > 0) {
        sampleBytes += sizes[k];
        sampleDur += segs[idx].duration || 0;
        sampleCount++;
      }
    });

    if (sampleCount > 0) {
      if (totalDur > 0 && sampleDur > 0) {
        return { bytes: (sampleBytes / sampleDur) * totalDur, exact: true };
      }
      return { bytes: (sampleBytes / sampleCount) * segs.length, exact: true };
    }
    return { bytes: 0, exact: false };
  }

  // ------------------------------------------------ AES decryption (Web Crypto)

  function hexToBytes(hex) {
    const clean = String(hex).replace(/^0[xX]/, "");
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  function seqToIv(seq) {
    const iv = new Uint8Array(16);
    const dv = new DataView(iv.buffer);
    const hi = Math.floor(seq / 4294967296);
    const lo = seq >>> 0;
    dv.setUint32(8, hi, false);
    dv.setUint32(12, lo, false);
    return iv;
  }

  async function getCryptoKey(key, baseUrl, keyCache, signal) {
    if (key.bytes) return key.bytes;
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("Encrypted videos require HTTPS to download in the browser.");
    }
    if (keyCache.has(key.uri)) {
      key.bytes = keyCache.get(key.uri);
      return key.bytes;
    }
    const url = new URL(key.uri, baseUrl).href;
    const r = await fetch(url, { mode: "cors", credentials: "omit", signal });
    if (!r.ok) throw new Error("Could not fetch decryption key.");
    const raw = await r.arrayBuffer();
    const cryptoKey = await window.crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
    keyCache.set(key.uri, cryptoKey);
    key.bytes = cryptoKey;
    return cryptoKey;
  }

  async function fetchSegmentBytes(seg, baseUrl, keyCache, signal) {
    const url = new URL(seg.uri, baseUrl).href;
    let lastErr = null;
    for (let attempt = 1; attempt <= SEG_RETRIES; attempt++) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const headers = {};
        if (seg.range) {
          headers.Range = "bytes=" + seg.range.start + "-" + (seg.range.start + seg.range.length - 1);
        }
        const r = await fetch(url, { mode: "cors", credentials: "omit", headers, signal });
        if (r.status !== 200 && r.status !== 206) {
          throw new Error("HTTP " + r.status);
        }
        let ab = await r.arrayBuffer();
        if (seg.range && r.status === 200) {
          ab = ab.slice(seg.range.start, Math.min(ab.byteLength, seg.range.start + seg.range.length));
        }
        if (seg.key) {
          const ck = await getCryptoKey(seg.key, baseUrl, keyCache, signal);
          const iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(seg.seq);
          ab = await window.crypto.subtle.decrypt({ name: "AES-CBC", iv }, ck, ab);
        }
        return new Uint8Array(ab);
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        lastErr = e;
        if (attempt < SEG_RETRIES) await sleep(800 * attempt);
      }
    }
    throw new Error("Segment failed: " + (lastErr ? lastErr.message : "unknown error"));
  }

  // ------------------------------------------------ Jobs, slots, toast, notification

  function currentJob() {
    const surl = state.info && state.info.surl;
    return surl ? Array.from(jobs.values()).find((j) => j.surl === surl) : null;
  }

  // Ek sath max 2 download (saare tabs mila ke). Returns release(), ya null agar slot khali nahi.
  async function acquireSlot() {
    if (navigator.locks && navigator.locks.request) {
      for (let i = 1; i <= MAX_DOWNLOADS; i++) {
        const release = await new Promise((resolve) => {
          navigator.locks.request("ytp-dl-slot-" + i, { ifAvailable: true }, (lock) => {
            if (!lock) { resolve(null); return undefined; }
            return new Promise((done) => resolve(done));
          }).catch(() => resolve(null));
        });
        if (release) return release;
      }
      return null;
    }
    if (localSlots >= MAX_DOWNLOADS) return null;
    localSlots++;
    return () => { localSlots--; };
  }

  function toast(text, isError) {
    const el = document.createElement("div");
    el.className = "ytp-dl-toast" + (isError ? " is-err" : "");
    el.setAttribute("role", "status");
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function getSW() {
    if (!("serviceWorker" in navigator) || !("Notification" in window)) return Promise.resolve(null);
    if (!swPromise) {
      swPromise = navigator.serviceWorker.register(SW_URL).then((reg) => {
        const w = reg.installing || reg.waiting;
        if (reg.active || !w) return reg;
        return new Promise((resolve) => {
          w.addEventListener("statechange", () => {
            if (w.state === "activated") resolve(reg);
          });
        });
      }).catch(() => null);
    }
    return swPromise;
  }

  function askNotifyPermission() {
    try {
      if ("Notification" in window && Notification.permission === "default") {
        const p = Notification.requestPermission();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (_) {}
  }

  function notifyProgress(job) {
    job.notifyQueue = job.notifyQueue.then(async () => {
      const reg = await getSW();
      if (!reg || job.ended || Notification.permission !== "granted") return;
      await reg.showNotification(job.title + " (" + job.q + "p)", {
        body: job.text,
        tag: job.id,
        data: { id: job.id },
        silent: true,
        renotify: false,
        requireInteraction: true,
        actions: [{ action: "cancel", title: "Cancel" }]
      });
    }).catch(() => {});
  }

  function closeNotification(job) {
    job.ended = true;
    job.notifyQueue = job.notifyQueue.then(async () => {
      const reg = swPromise && await swPromise;
      if (!reg) return;
      (await reg.getNotifications({ tag: job.id })).forEach((n) => n.close());
    }).catch(() => {});
  }

  function cancelJob(id) {
    const job = jobs.get(id);
    if (job) job.ctrl.abort();
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data && e.data.type === "ytp-dl-cancel") cancelJob(e.data.id);
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
  }

  function renderJobs() {
    const box = document.getElementById("ytpDlJobs");
    if (!box) return;
    for (const row of Array.from(box.children)) {
      if (!jobs.has(row.dataset.id)) row.remove();
    }
    for (const job of jobs.values()) {
      let row = box.querySelector('[data-id="' + job.id + '"]');
      if (!row) {
        row = document.createElement("div");
        row.className = "ytp-dl-job";
        row.dataset.id = job.id;
        row.innerHTML =
          '<div class="ytp-dl-job-name"></div>' +
          '<progress class="ytp-dl-prog" max="100"></progress>' +
          '<div class="ytp-dl-job-row">' +
            '<div class="ytp-dl-prog-text"></div>' +
            '<button type="button" class="ytp-dl-cancel">Cancel</button>' +
          '</div>';
        row.querySelector(".ytp-dl-job-name").textContent = job.title + " (" + job.q + "p)";
        row.querySelector("button").addEventListener("click", () => cancelJob(job.id));
        box.appendChild(row);
      }
      row.querySelector("progress").value = job.pct;
      row.querySelector(".ytp-dl-prog-text").textContent = job.text;
    }
  }

  // ------------------------------------------------ Modal DOM

  function ensureModal() {
    if (document.getElementById("ytpDlModal")) return;
    const modal = document.createElement("div");
    modal.id = "ytpDlModal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.innerHTML =
      '<div class="ytp-dl-card">' +
        '<div class="ytp-dl-head">' +
          '<h3>Download Video</h3>' +
          '<button type="button" id="ytpDlClose" aria-label="Close">&times;</button>' +
        '</div>' +
        '<p id="ytpDlTitle"></p>' +
        '<div class="ytp-dl-grid" id="ytpDlGrid"></div>' +
        '<div class="ytp-dl-divider"></div>' +
        '<p class="ytp-dl-note" id="ytpDlNote" hidden></p>' +
        '<p class="ytp-dl-msg" id="ytpDlMsg" hidden></p>' +
        '<div id="ytpDlJobs"></div>' +
        '<div class="ytp-dl-actions">' +
          '<button type="button" class="ytp-dl-go" id="ytpDlGo">Download</button>' +
        '</div>' +
        '<button type="button" class="ytp-dl-retry" id="ytpDlRetry" hidden>Retry</button>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener("click", (e) => {
      if (e.target === modal) requestClose();
    });
    document.getElementById("ytpDlClose").addEventListener("click", requestClose);
    document.getElementById("ytpDlGo").addEventListener("click", handlePrimaryClick);
    document.getElementById("ytpDlRetry").addEventListener("click", () => {
      if (state.target) openDownloadModal(state.target);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && modal.classList.contains("open")) requestClose();
    });
  }

  // Card band karne se download cancel nahi hota
  function requestClose() {
    const modal = document.getElementById("ytpDlModal");
    if (modal) modal.classList.remove("open");
  }

  function setMsg(text, kind) {
    const el = document.getElementById("ytpDlMsg");
    if (!el) return;
    el.textContent = text || "";
    el.className = "ytp-dl-msg" + (kind === "err" ? " is-err" : kind === "ok" ? " is-ok" : "");
    el.hidden = !text;
  }

  function renderGrid() {
    const grid = document.getElementById("ytpDlGrid");
    const note = document.getElementById("ytpDlNote");
    const go = document.getElementById("ytpDlGo");
    if (!grid || !note || !go) return;

    const info = state.info;
    const job = currentJob();
    if (job) state.selectedQ = job.q;
    grid.innerHTML = "";

    if (!info) {
      note.hidden = true;
      go.disabled = true;
      go.textContent = "Download";
      return;
    }

    const unlocked = Boolean(info.unlocked);
    for (const q of QUALITIES) {
      const it = state.items[q] || { available: false, label: "N/A" };
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ytp-dl-opt";
      if (!it.available) btn.classList.add("is-unavail");
      else if (!unlocked) btn.classList.add("is-locked");
      else if (state.selectedQ === q) btn.classList.add("is-selected");
      btn.disabled = !it.available || Boolean(job);

      const top = document.createElement("span");
      top.className = "ytp-dl-q";
      top.textContent = q + "p";
      if (it.available && !unlocked) {
        top.insertAdjacentHTML("beforeend", LOCK_SVG);
      }

      const sub = document.createElement("span");
      sub.className = "ytp-dl-mb";
      sub.textContent = !it.available ? "Unavailable" : (it.label || "Checking...");

      btn.appendChild(top);
      btn.appendChild(sub);

      if (it.available) {
        btn.addEventListener("click", () => {
          if (!unlocked) {
            setMsg("All-Access pass (Weekly / Monthly / Ultra) unlocks all download qualities.", "");
            return;
          }
          if (currentJob()) return;
          state.selectedQ = q;
          renderGrid();
        });
      }
      grid.appendChild(btn);
    }

    if (!unlocked) {
      note.hidden = false;
      note.textContent = info.tier === "starter"
        ? "Starter Pass does not include downloads. Upgrade to All-Access to unlock."
        : "Downloads require an All-Access pass (Starter Pass excluded).";
      go.disabled = false;
      go.textContent = "Unlock with All-Access";
    } else {
      note.hidden = true;
      go.disabled = Boolean(job) || !state.selectedQ;
      go.textContent = job
        ? "Downloading....."
        : state.selectedQ
          ? "Download " + state.selectedQ + "p"
          : "Download";
    }
  }

  function handlePrimaryClick() {
    if (!state.info || state.starting || currentJob()) return;
    if (!state.info.unlocked) {
      window.location.href = "/rewards";
      return;
    }
    startDownload(state.selectedQ);
  }

  // ------------------------------------------------ Start Client Download

  async function startDownload(q) {
    const it = state.items[q];
    const info = state.info;
    if (!it || !it.available || !it.stream_url || !info) return;

    state.starting = true;
    let release = null;

    // Pick save target synchronously if desktop supports streaming directly to disk
    let fileHandle = null;
    let writable = null;
    const knownExt = it.parsed ? (it.parsed.initSegment ? "mp4" : "ts") : "ts";
    const supportsPicker = typeof window.showSaveFilePicker === "function" && !isMobileBrowser();

    if (!supportsPicker && it.estBytes > LARGE_BLOB_WARN_BYTES) {
      const ok = window.confirm(
        "This download is about " + fmtMB(it.estBytes) + ". Large files use device memory in mobile browsers. Continue?"
      );
      if (!ok) { state.starting = false; return; }
    }

    release = await acquireSlot();
    if (!release) {
      state.starting = false;
      setMsg(LIMIT_MSG, "err");
      toast(LIMIT_MSG, true);
      return;
    }
    // Picker ke bina wale browsers me permission click ke turant baad maangni padti hai
    if (!supportsPicker) askNotifyPermission();

    if (supportsPicker && it.parsed) {
      try {
        fileHandle = await window.showSaveFilePicker({
          suggestedName: safeFilename(info.title, q, knownExt),
          types: [{
            description: "Video file",
            accept: knownExt === "mp4"
              ? { "video/mp4": [".mp4"] }
              : { "video/mp2t": [".ts"] }
          }]
        });
        writable = await fileHandle.createWritable();
      } catch (e) {
        if (e && e.name === "AbortError") { // user closed save dialog
          release();
          state.starting = false;
          return;
        }
        writable = null;
      }
    }

    askNotifyPermission();

    const ctrl = new AbortController();
    const job = {
      id: "ytp-dl-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
      surl: info.surl,
      title: info.title || "Video",
      q,
      ctrl,
      pct: 0,
      text: "Downloading..... 0%",
      ended: false,
      notifyQueue: Promise.resolve()
    };
    jobs.set(job.id, job);
    state.starting = false;
    const isShowing = () => Boolean(state.info && state.info.surl === job.surl);

    setMsg("", "");
    renderJobs();
    renderGrid();
    notifyProgress(job);

    const t0 = Date.now();
    let lastUi = 0;
    let lastNotify = t0;

    try {
      // Load playlist if not already cached
      let parsed = it.parsed;
      let baseUrl = it.baseUrl;
      if (!parsed) {
        const loaded = await loadPlaylist(it.stream_url, ctrl.signal);
        parsed = loaded.parsed;
        baseUrl = loaded.baseUrl;
        it.parsed = parsed;
        it.baseUrl = baseUrl;
      }

      const rawExt = parsed.initSegment ? "mp4" : "ts";
      const segs = parsed.segments;
      const totalSegs = segs.length + (parsed.initSegment ? 1 : 0);
      const keyCache = new Map();

      let doneCount = 0;
      let gotBytes = 0;
      let failErr = null;
      let nextIdx = 0;

      // Indexed order storage (or ordered drain buffer when writing straight to disk)
      const chunks = writable ? null : new Array(totalSegs);
      const pending = writable ? new Map() : null;
      let nextWriteIdx = 0;

      // Disk par likhna ek hi line (queue) me, warna parallel workers chunk repeat/skip kar dete hain
      let writeChain = Promise.resolve();

      function storeChunk(orderIdx, buf) {
        if (!writable) {
          chunks[orderIdx] = buf;
          return Promise.resolve();
        }
        pending.set(orderIdx, buf);
        writeChain = writeChain.then(async () => {
          while (pending.has(nextWriteIdx)) {
            const chunk = pending.get(nextWriteIdx);
            pending.delete(nextWriteIdx);
            await writable.write(chunk);
            nextWriteIdx++;
          }
        });
        return writeChain;
      }

      function updateProgress(force) {
        const now = Date.now();
        if (!force && now - lastUi < 180) return;
        lastUi = now;
        const pct = Math.min(100, (doneCount / totalSegs) * 100);
        const elSec = Math.max(0.1, (now - t0) / 1000);
        const rate = doneCount / elSec;
        const eta = rate > 0 ? (totalSegs - doneCount) / rate : 0;
        const estPart = it.estBytes > 0 ? " / ~" + fmtMB(it.estBytes) : "";
        job.pct = pct;
        job.text = "Downloading..... " + pct.toFixed(0) + "% · " +
          (fmtMB(gotBytes) || "0 MB") + estPart + " · ETA " + fmtTime(eta);
        renderJobs();
        if (now - lastNotify >= 2000) {
          lastNotify = now;
          notifyProgress(job);
        }
      }

      const offset = parsed.initSegment ? 1 : 0;
      if (parsed.initSegment) {
        const initObj = {
          uri: parsed.initSegment.uri,
          key: parsed.initSegment.key || (segs[0] && segs[0].key),
          seq: 0,
          range: null
        };
        const initBuf = await fetchSegmentBytes(initObj, baseUrl, keyCache, ctrl.signal);
        gotBytes += initBuf.byteLength;
        await storeChunk(0, initBuf);
        doneCount++;
        updateProgress(true);
      }

      async function worker() {
        while (!failErr && !ctrl.signal.aborted) {
          const i = nextIdx++;
          if (i >= segs.length) return;
          try {
            const buf = await fetchSegmentBytes(segs[i], baseUrl, keyCache, ctrl.signal);
            gotBytes += buf.byteLength;
            await storeChunk(i + offset, buf);
            doneCount++;
            updateProgress(false);
          } catch (e) {
            if (!failErr) failErr = e;
            ctrl.abort();
            return;
          }
        }
      }

      const nw = Math.max(1, Math.min(WORKERS, segs.length));
      await Promise.all(Array.from({ length: nw }, () => worker()));
      if (failErr) throw failErr;
      if (ctrl.signal.aborted) throw new DOMException("Aborted", "AbortError");

      updateProgress(true);
      const fname = safeFilename(info.title, q, rawExt);
      const done = (text) => {
        if (isShowing()) setMsg(text, "ok");
        toast("Download complete");
      };

      if (writable) {
        await writable.close();
        writable = null;
        done("Saved " + fname + " (" + fmtMB(gotBytes) + ").");
      } else {
        const mime = rawExt === "mp4" ? "video/mp4" : "video/mp2t";
        const blob = new Blob(chunks, { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = fname;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        done(
          rawExt === "ts"
            ? "Saved " + fname + " (" + fmtMB(gotBytes) + "). Plays in VLC, MX Player, and most players."
            : "Saved " + fname + " (" + fmtMB(gotBytes) + ")."
        );
      }
    } catch (e) {
      if (writable) {
        try { await writable.abort(); } catch (_) {}
      }
      if (e && e.name === "AbortError") {
        if (isShowing()) setMsg("Download cancelled.", "");
        toast("Download cancelled");
      } else {
        const msg = (e && e.message) || "Download failed. Please try again.";
        if (isShowing()) setMsg(msg, "err");
        toast(msg, true);
      }
    } finally {
      closeNotification(job);
      jobs.delete(job.id);
      release();
      renderJobs();
      renderGrid();
    }
  }

  // ------------------------------------------------ Open Modal & Load Info

  async function openDownloadModal(target) {
    if (!target || !target.surl) {
      if (typeof window.showToast === "function") {
        window.showToast("Please paste a link and play a video first.", true);
      } else {
        window.alert("Please paste a link and play a video first.");
      }
      return;
    }
    ensureModal();
    const runId = ++state.runId;
    state.target = target;
    state.info = null;
    state.items = {};
    state.selectedQ = "";
    state.loading = true;

    const modal = document.getElementById("ytpDlModal");
    const titleEl = document.getElementById("ytpDlTitle");
    const retryBtn = document.getElementById("ytpDlRetry");

    titleEl.textContent = target.title || "Video";
    retryBtn.hidden = true;
    setMsg("Loading download qualities...", "");
    renderGrid();
    renderJobs();
    modal.classList.add("open");

    try {
      const r = await fetch("/api/download/info", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ surl: target.surl, pwd: target.pwd || "" })
      });
      const data = await r.json().catch(() => ({}));
      if (runId !== state.runId) return;

      if (!r.ok || !data.ok) {
        setMsg(data.error || "Could not load download options.", "err");
        retryBtn.hidden = false;
        state.loading = false;
        return;
      }

      state.info = data;
      titleEl.textContent = data.title || target.title || "Video";

      const availList = (data.qualities || []).filter((x) => x.available).map((x) => x.q);
      const maxAvailQ = availList.length ? availList[availList.length - 1] : "";

      for (const qObj of data.qualities || []) {
        const estFallback = qObj.available
          ? estimateBytesFallback(qObj.q, data.duration_s, data.size_mb, maxAvailQ)
          : 0;
        state.items[qObj.q] = {
          q: qObj.q,
          available: Boolean(qObj.available),
          stream_url: qObj.stream_url || "",
          estBytes: estFallback,
          label: !qObj.available
            ? "Unavailable"
            : data.unlocked
              ? "Calculating..."
              : (estFallback > 0 ? "~" + fmtMB(estFallback) : "Locked"),
          parsed: null,
          baseUrl: ""
        };
      }

      if (!availList.length) {
        setMsg("No downloadable qualities are available for this video.", "err");
        state.loading = false;
        renderGrid();
        return;
      }

      if (data.unlocked) {
        state.selectedQ = availList.includes("720") ? "720" : availList[availList.length - 1];
      }
      setMsg("", "");
      state.loading = false;
      renderGrid();

      // Real-time client-side MB probing directly against Worker (unlocked only)
      if (data.unlocked) {
        await Promise.all(availList.map(async (q) => {
          const it = state.items[q];
          const cacheKey = data.surl + "|" + q;
          const cached = infoCache.get(cacheKey);
          if (cached && Date.now() - cached.t < CACHE_TTL_MS && cached.stream_url === it.stream_url) {
            it.parsed = cached.parsed;
            it.baseUrl = cached.baseUrl;
            it.estBytes = cached.estBytes;
            it.label = cached.label;
            if (runId === state.runId) renderGrid();
            return;
          }
          try {
            const loaded = await loadPlaylist(it.stream_url);
            if (runId !== state.runId) return;
            it.parsed = loaded.parsed;
            it.baseUrl = loaded.baseUrl;
            const est = await estimatePlaylistBytes(loaded.parsed, loaded.baseUrl);
            if (runId !== state.runId) return;
            if (est.bytes > 0) {
              it.estBytes = est.bytes;
              it.label = "~" + fmtMB(est.bytes);
            } else {
              const fb = estimateBytesFallback(q, data.duration_s, data.size_mb, maxAvailQ);
              it.estBytes = fb;
              it.label = fb > 0 ? "~" + fmtMB(fb) : "Ready";
            }
            infoCache.set(cacheKey, {
              t: Date.now(),
              stream_url: it.stream_url,
              parsed: it.parsed,
              baseUrl: it.baseUrl,
              estBytes: it.estBytes,
              label: it.label
            });
          } catch (_) {
            if (runId !== state.runId) return;
            const fb = estimateBytesFallback(q, data.duration_s, data.size_mb, maxAvailQ);
            it.estBytes = fb;
            it.label = fb > 0 ? "~" + fmtMB(fb) : "Ready";
          }
          if (runId === state.runId) renderGrid();
        }));
      }
    } catch (_) {
      if (runId !== state.runId) return;
      setMsg("Network error. Please try again.", "err");
      retryBtn.hidden = false;
      state.loading = false;
    }
  }

  // ------------------------------------------------ Home Button Binding

  function syncHomeBtn() {
    const btn = document.getElementById("homeDownloadBtn");
    if (!btn) return;
    const cur = window.YTPCurrentVideo;
    if (cur && cur.surl) {
      btn.classList.remove("is-empty");
      btn.title = "Download video";
    } else {
      btn.classList.add("is-empty");
      btn.title = "Play a video first to download";
    }
  }

  function initHomeBtn() {
    const btn = document.getElementById("homeDownloadBtn");
    if (!btn) return;
    syncHomeBtn();
    btn.addEventListener("click", () => {
      openDownloadModal(window.YTPCurrentVideo || null);
    });
    window.addEventListener("ytp:video-ready", syncHomeBtn);
  }

  window.addEventListener("beforeunload", (e) => {
    if (jobs.size) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  window.addEventListener("pagehide", () => {
    for (const job of jobs.values()) closeNotification(job);
  });

  window.openDownloadModal = openDownloadModal;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHomeBtn);
  } else {
    initHomeBtn();
  }
})();
