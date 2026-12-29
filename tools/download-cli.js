#!/usr/bin/env node
'use strict';

/**
 * download.js — fast_stream / m3u8 (HLS) + direct URL downloader
 * ---------------------------------------------------------------
 * YouTeraPlayDemo jaise local server ke resolved stream URLs (jaise
 *   http://127.0.0.1:8000/fast_stream?token=xxxx.m3u8&exp=...&k=...)
 * aur kisi bhi .m3u8 playlist ya direct file URL ko download karta hai.
 *
 * Zero dependencies — sirf Node.js (v14+) chahiye. Agar system me ffmpeg
 * hai to .ts stream ko bina re-encode kiye proper .mp4 me remux kar deta hai.
 *
 * Kya handle karta hai:
 *   - Media + master playlists (best variant auto-pick)
 *   - AES-128 / AES-256 encrypted segments (EXT-X-KEY, IV auto)
 *   - fMP4 (EXT-X-MAP init segment) aur plain TS dono
 *   - EXT-X-BYTERANGE (partial segment downloads)
 *   - Relative + absolute segment URLs, redirects (301/302/307/308)
 *   - Parallel segment download + retry + progress/speed/ETA
 *
 * Usage:
 *   node download.js "<url>" [options]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REQ_TIMEOUT_MS = 45000;
const MAX_REDIRECTS = 8;
const SEG_RETRIES = 3;

// ---------------------------------------------------------------- CLI

function printHelp() {
  console.log(`download.js — TeraBox fast_stream (m3u8) / HLS / direct URL downloader

Usage:
  node download.js "<stream-url>" [options]

Examples:
  node download.js "http://127.0.0.1:8000/fast_stream?token=xxx.m3u8&exp=...&k=..."
  node download.js "http://127.0.0.1:8000/fast_stream?token=xxx.m3u8&exp=...&k=..." -o movie.mp4 -w 8
  node download.js "https://example.com/video.m3u8" --ts
  node download.js "https://example.com/file.mp4" -o file.mp4

Options:
  -o, --output <file>    Output file (default: auto download_<time>.mp4/.ts)
  -w, --workers <n>      Parallel segment downloads (default 6, max 16)
  -r, --referer <url>    Referer header (kuch CDN links ke liye zaroori)
  -H, --header "K: V"    Extra header (repeatable)
      --ts, --no-ffmpeg  Raw .ts/.mp4 stream rakho, ffmpeg remux skip karo
      --info             Sirf playlist info (segments/duration/encryption)
      --insecure         TLS certificate verification off (self-signed host)
  -h, --help             Ye help`);
}

function parseArgs(argv) {
  const opts = { url: null, output: null, workers: 6, remux: true, referer: null, headers: [], insecure: false, info: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
    else if (a === '-o' || a === '--output') opts.output = argv[++i];
    else if (a === '-w' || a === '--workers') opts.workers = Math.min(16, Math.max(1, parseInt(argv[++i], 10) || 6));
    else if (a === '-r' || a === '--referer') opts.referer = argv[++i];
    else if (a === '-H' || a === '--header') opts.headers.push(argv[++i]);
    else if (a === '--ts' || a === '--no-ffmpeg') opts.remux = false;
    else if (a === '--info') opts.info = true;
    else if (a === '--insecure') opts.insecure = true;
    else if (a.startsWith('-')) { console.error(`Unknown option: ${a}\n`); printHelp(); process.exit(1); }
    else if (opts.url) { console.error('Sirf ek URL do (quotes me wrap karo, & wale URLs shell me bina quotes ke tootte hain).'); process.exit(1); }
    else opts.url = a;
  }
  if (!opts.url) { printHelp(); process.exit(1); }
  return opts;
}

function baseHeaders(opts) {
  const h = {
    'User-Agent': UA,
    'Accept': '*/*',
    'Accept-Encoding': 'identity',
    'Connection': 'keep-alive'
  };
  if (opts.referer) h['Referer'] = opts.referer;
  for (const s of opts.headers) {
    const i = s.indexOf(':');
    if (i > 0) h[s.slice(0, i).trim()] = s.slice(i + 1).trim();
    else console.warn(`[!] Header ignore "${s}" (format "Key: Value" hona chahiye)`);
  }
  return h;
}

// ---------------------------------------------------------------- HTTP

function requestOnce(urlStr, headers, insecure) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error(`Invalid URL: ${urlStr}`)); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error(`Unsupported protocol: ${u.protocol}`));
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'GET', headers, timeout: REQ_TIMEOUT_MS, rejectUnauthorized: !insecure }, resolve);
    req.on('timeout', () => req.destroy(new Error(`Timeout after ${REQ_TIMEOUT_MS / 1000}s: ${shortUrl(urlStr)}`)));
    req.on('error', reject);
    req.end();
  });
}

async function fetchResponse(urlStr, headers, insecure) {
  let current = urlStr;
  for (let i = 0; ; i++) {
    if (i > MAX_REDIRECTS) throw new Error(`Too many redirects: ${shortUrl(urlStr)}`);
    const res = await requestOnce(current, headers, insecure);
    const code = res.statusCode || 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current).href;
      continue;
    }
    return { res, finalUrl: current };
  }
}

function collect(res, maxBytes) {
  const limit = maxBytes || 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => {
      size += c.length;
      if (size > limit) { res.destroy(); reject(new Error('Response too large')); return; }
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    // Zaroori: explicit pause() ke baad 'data' listener attach akela resume NAHI karta
    res.resume();
  });
}

// Single-subscription reader — response par EK HI baar listeners lagate hain.
// (Pehle wala pause->remove->re-attach pattern chhoti responses par race tha:
// 'end' pehle hi 'data' ke saath usi tick me fire ho jata tha aur stream
// "ended" ho kar collect() ko hamesha ke liye rok deta tha.)
function streamReader(res) {
  const chunks = [];
  let buffering = true;
  let gotFirst = false;
  let done = false;
  let firstResolve;
  let failReject;
  const first = new Promise((resolve, reject) => { firstResolve = resolve; failReject = reject; });
  let bodyResolve;
  let bodyReject;
  const body = new Promise((resolve, reject) => { bodyResolve = resolve; bodyReject = reject; });

  res.on('data', (c) => {
    if (buffering) chunks.push(c);
    if (!gotFirst) { gotFirst = true; firstResolve(c); }
  });
  res.on('end', () => {
    done = true;
    if (!gotFirst) firstResolve(null);
    bodyResolve(Buffer.concat(chunks));
  });
  const fail = (e) => {
    if (!done) { done = true; failReject(e); bodyReject(e); }
  };
  res.on('error', fail);
  res.on('aborted', () => fail(new Error('Connection aborted mid-response')));

  return {
    first,
    body,
    // Direct-file path: RAM me buffer karna band karo (stream aage pipe hogi)
    stopBuffering: () => { buffering = false; }
  };
}

function statusError(res, urlStr) {
  res.resume();
  const code = res.statusCode;
  let hint = '';
  if (code === 403) hint = ' (token/exp/k expire ya invalid — naya stream link banao)';
  else if (code === 404) hint = ' (not found)';
  else if (code === 429) hint = ' (rate limit — workers kam karo ya thodi der baad try karo)';
  return new Error(`HTTP ${code}: ${shortUrl(urlStr)}${hint}`);
}

function shortUrl(u) {
  const s = String(u);
  return s.length > 120 ? s.slice(0, 117) + '...' : s;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------- M3U8 parsing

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
  const method = String(a.METHOD || 'NONE').toUpperCase();
  if (method === 'NONE') return null;
  if (method.startsWith('SAMPLE-AES')) {
    throw new Error('SAMPLE-AES (DRM) wali playlist download nahi ho sakti.');
  }
  if (!a.URI) throw new Error(`EXT-X-KEY ${method} ke liye URI missing`);
  return { method, uri: a.URI, iv: a.IV || null, bytes: null };
}

function parseM3U8(text) {
  const out = { isMaster: false, variants: [], segments: [], mediaSequence: 0, initSegment: null };
  let curKey = null;
  let curDur = null;
  let curRange = null;
  let seq = 0;
  let pendingVariant = null;
  const lastEnd = Object.create(null); // BYTERANGE without @ — previous end track karne ke liye

  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY:')) { curKey = parseKey(line.slice(11)); continue; }
    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      if (a.URI) out.initSegment = { uri: a.URI, key: curKey };
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      out.mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      seq = out.mediaSequence;
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) { pendingVariant = parseAttrs(line.slice(18)); continue; }
    if (line.startsWith('#EXTINF:')) { curDur = parseFloat(line.slice(8).split(',')[0].trim()); continue; }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const parts = line.slice(17).split('@');
      curRange = { length: parseInt(parts[0], 10) || 0, start: parts.length > 1 ? parseInt(parts[1], 10) : null };
      continue;
    }
    if (line.startsWith('#')) continue; // baaki tags/comments

    // URI line
    if (pendingVariant) {
      out.isMaster = true;
      out.variants.push({
        url: line,
        bandwidth: parseInt(pendingVariant.BANDWIDTH, 10) || 0,
        resolution: pendingVariant.RESOLUTION || ''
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
  const area = (r) => { const m = /(\d+)x(\d+)/.exec(r || ''); return m ? Number(m[1]) * Number(m[2]) : 0; };
  return vs.slice().sort((a, b) => (b.bandwidth - a.bandwidth) || (area(b.resolution) - area(a.resolution)))[0] || vs[0];
}

function absolutize(u, base) {
  try { return new URL(u, base).href; } catch (e) { throw new Error(`Bad URL "${u}"`); }
}

// ---------------------------------------------------------------- Decryption

function decryptSeg(data, keyBytes, key) {
  let iv;
  if (key.iv) {
    iv = Buffer.from(String(key.iv).replace(/^0[xX]/, ''), 'hex');
    if (iv.length !== 16) throw new Error(`Bad IV length ${iv.length}`);
  } else {
    // IV na ho to media sequence number (16-byte big-endian) use hota hai (HLS spec)
    iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(key.seq != null ? key.seq : 0), 8);
  }
  const algo = key.method === 'AES-256' ? 'aes-256-cbc' : 'aes-128-cbc';
  const d = crypto.createDecipheriv(algo, keyBytes, iv);
  return Buffer.concat([d.update(data), d.final()]);
}

async function getKey(key, ctx) {
  if (key.bytes) return key.bytes;
  const hit = ctx.keyCache.get(key.uri);
  if (hit) { key.bytes = hit; return hit; }
  const url = absolutize(key.uri, ctx.baseUrl);
  const { res } = await fetchResponse(url, ctx.headers, ctx.insecure);
  if (res.statusCode !== 200) throw statusError(res, url);
  const buf = await collect(res, 1024 * 1024);
  const want = key.method === 'AES-256' ? 32 : 16;
  if (buf.length !== want) throw new Error(`Key size ${buf.length} bytes, expected ${want}: ${shortUrl(url)}`);
  ctx.keyCache.set(key.uri, buf);
  key.bytes = buf;
  return buf;
}

// ---------------------------------------------------------------- Segment download

async function fetchSegment(seg, outFile, ctx) {
  const url = absolutize(seg.uri, ctx.baseUrl);
  let lastErr = null;
  for (let attempt = 1; attempt <= SEG_RETRIES; attempt++) {
    try {
      const h = Object.assign({}, ctx.headers);
      if (seg.range) h['Range'] = `bytes=${seg.range.start}-${seg.range.start + seg.range.length - 1}`;
      const { res } = await fetchResponse(url, h, ctx.insecure);
      const code = res.statusCode || 0;
      if (code !== 200 && code !== 206) throw statusError(res, url);
      let buf = await collect(res, 512 * 1024 * 1024);
      // Agar server Range header ignore karke poora file de de — khud slice karo
      if (seg.range && code === 200) {
        buf = buf.slice(seg.range.start, Math.min(buf.length, seg.range.start + seg.range.length));
      }
      if (seg.key) {
        const kb = await getKey(seg.key, ctx);
        buf = decryptSeg(buf, kb, Object.assign({ seq: seg.seq }, seg.key));
      }
      fs.writeFileSync(outFile, buf);
      ctx.onBytes(buf.length);
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < SEG_RETRIES) await sleep(800 * attempt);
    }
  }
  throw new Error(`segment #${seg.seq + 1} (${shortUrl(url)}): ${lastErr ? lastErr.message : 'unknown error'}`);
}

// ---------------------------------------------------------------- Helpers

function fmtBytes(n) {
  if (!isFinite(n) || n < 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)}${u[i]}`;
}

function fmtTime(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(ss)}` : `${m}:${p(ss)}`;
}

function concatFiles(files, outFile) {
  const outFd = fs.openSync(outFile, 'w');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    for (const f of files) {
      const fd = fs.openSync(f, 'r');
      try {
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) fs.writeSync(outFd, buf, 0, n);
      } finally { fs.closeSync(fd); }
    }
  } finally { fs.closeSync(outFd); }
}

function findFfmpeg() {
  for (const c of ['ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/snap/bin/ffmpeg']) {
    try {
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 10000 });
      if (r.status === 0) return c;
    } catch (_) { /* ignore */ }
  }
  return null;
}

function remuxToMp4(ffmpegBin, inFile, outFile) {
  console.log('[*] Remuxing to mp4 (stream copy, no re-encode)...');
  const r = spawnSync(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-fflags', '+genpts', '-i', inFile,
    '-c', 'copy', '-movflags', '+faststart', outFile
  ], { encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error(`[!] ffmpeg remux fail${r.stderr ? ':\n' + String(r.stderr).trim() : ''}`);
    return false;
  }
  return true;
}

function defaultBaseName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `download_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Output plan: user ka -o respect karo (ext ke hisaab se), warna auto name
function planOutput(opts, rawExt, ffmpegOk) {
  const wantExt = opts.output ? path.extname(opts.output).toLowerCase() : '';
  if (!opts.output) {
    if (ffmpegOk && opts.remux) return { raw: `${defaultBaseName()}.tmp.${rawExt}`, final: `${defaultBaseName()}.mp4` };
    return { raw: `${defaultBaseName()}.${rawExt}`, final: null };
  }
  if (wantExt === '.ts' || (wantExt && wantExt !== '.mp4')) {
    if (wantExt && wantExt !== '.ts') console.warn(`[!] "-o ${opts.output}": sirf .mp4/.ts sensible hai — raw stream isi file me likha jayega.`);
    return { raw: opts.output, final: null };
  }
  // .mp4 (ya extension ke bina): remux hoga
  if (ffmpegOk && opts.remux) {
    const base = wantExt === '.mp4' ? opts.output.slice(0, -4) : opts.output;
    return { raw: `${base}.tmp.${rawExt}`, final: `${base}.mp4` };
  }
  const base = wantExt === '.mp4' ? opts.output.slice(0, -4) : opts.output;
  console.warn('[!] ffmpeg nahi mila / remux off — raw stream file likhi jayegi.');
  return { raw: `${base}.${rawExt}`, final: null };
}

// ---------------------------------------------------------------- HLS download

async function downloadHLS(text, playlistUrl, opts, headers) {
  let parsed = parseM3U8(text);
  let plUrl = playlistUrl;

  if (parsed.isMaster) {
    if (!parsed.variants.length) throw new Error('Master playlist me koi variant nahi mila');
    const best = pickBestVariant(parsed.variants);
    console.log(`[i] Master playlist: ${parsed.variants.length} variants, best = ${best.resolution || ''}${best.bandwidth ? ' ' + Math.round(best.bandwidth / 1000) + ' kbps' : ''}`.trim());
    const r = await fetchResponse(absolutize(best.url, plUrl), headers, opts.insecure);
    if (r.res.statusCode !== 200) throw statusError(r.res, r.finalUrl);
    text = (await collect(r.res)).toString('utf8');
    plUrl = r.finalUrl;
    parsed = parseM3U8(text);
    if (parsed.isMaster) throw new Error('Variant bhi master playlist nikla — unsupported');
  }

  const segs = parsed.segments;
  if (!segs.length) throw new Error('Playlist me koi segment nahi mila (empty ya live-preview playlist?)');
  const duration = segs.reduce((a, s) => a + (s.duration || 0), 0);
  const encSeg = segs.find((s) => s.key);
  const encInfo = encSeg ? `${encSeg.key.method}${parsed.initSegment && parsed.initSegment.key ? ' + init' : ''}` : 'none';

  console.log(`[i] Segments: ${segs.length} | duration: ~${fmtTime(duration)} | encryption: ${encInfo}${parsed.initSegment ? ' | fMP4 (EXT-X-MAP)' : ''}`);
  if (opts.info) return;

  const keyCache = new Map();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlsdl-'));
  let keepTmp = false;
  let totalBytes = 0;
  const t0 = Date.now();

  try {
    const ctx = {
      headers, insecure: opts.insecure, keyCache, baseUrl: plUrl,
      onBytes: (n) => { totalBytes += n; }
    };

    let doneCount = 0;
    let failErr = null;
    let nextIdx = 0;
    const segFiles = [];

    const printProg = (force) => {
      const now = Date.now();
      if (!force && now - t0 < 500) return;
      const el = Math.max(0.001, (now - t0) / 1000);
      const rate = doneCount / el;
      const eta = rate > 0 ? (segs.length - doneCount) / rate : 0;
      const pct = ((doneCount / segs.length) * 100).toFixed(1);
      process.stdout.write(`\r[HLS] ${doneCount}/${segs.length} (${pct}%) ${fmtBytes(totalBytes)} @ ${fmtBytes(totalBytes / el)}/s ETA ${fmtTime(eta)}   `);
    };

    async function worker() {
      while (!failErr) {
        const i = nextIdx++;
        if (i >= segs.length) return;
        const f = path.join(tmpDir, String(i).padStart(6, '0') + '.seg');
        try {
          await fetchSegment(segs[i], f, ctx);
        } catch (e) {
          if (!failErr) failErr = e;
          return;
        }
        doneCount++;
        printProg(false);
      }
    }

    // Init segment (fMP4) — pehle download
    if (parsed.initSegment) {
      const initFile = path.join(tmpDir, 'init.seg');
      const initObj = { uri: parsed.initSegment.uri, key: parsed.initSegment.key || (segs[0] && segs[0].key), seq: 0, range: null };
      await fetchSegment(initObj, initFile, ctx);
      segFiles.push(initFile);
      console.log('[i] Init segment downloaded');
    }

    const nw = Math.max(1, Math.min(opts.workers, segs.length));
    await Promise.all(Array.from({ length: nw }, () => worker()));
    // Workers parallel me complete hote hain — files ko segment order me hi add karo
    for (let i = 0; i < segs.length; i++) segFiles.push(path.join(tmpDir, String(i).padStart(6, '0') + '.seg'));
    printProg(true);
    process.stdout.write('\n');
    if (failErr) throw failErr;

    console.log(`[✓] ${segs.length} segments downloaded (${fmtBytes(totalBytes)}) in ${fmtTime((Date.now() - t0) / 1000)}`);

    // Output plan
    const rawExt = parsed.initSegment ? 'mp4' : 'ts';
    const ffmpegBin = opts.remux ? findFfmpeg() : null;
    const plan = planOutput(opts, rawExt, Boolean(ffmpegBin));

    concatFiles(segFiles, plan.raw);

    if (plan.final && ffmpegBin) {
      if (remuxToMp4(ffmpegBin, plan.raw, plan.final)) {
        fs.rmSync(plan.raw, { force: true });
        const sz = fs.statSync(plan.final).size;
        console.log(`[✓] Done: ${path.resolve(plan.final)} (${fmtBytes(sz)})`);
      } else {
        const keep = plan.raw.replace(/\.tmp\.(ts|mp4)$/, '.$1');
        if (keep !== plan.raw) fs.renameSync(plan.raw, keep);
        console.log(`[i] Raw stream isi me saved hai: ${path.resolve(keep)}`);
      }
    } else {
      console.log(`[✓] Done: ${path.resolve(plan.raw)} (${fmtBytes(fs.statSync(plan.raw).size)})`);
      if (opts.remux && !ffmpegBin) console.log('[i] Tip: ffmpeg install karne par agli baar .mp4 direct milega (--ts se raw hi rakh sakte ho).');
    }
  } catch (e) {
    keepTmp = true;
    if (!/partial temp/.test(e.message)) e.message += ` | partial temp: ${tmpDir}`;
    throw e;
  } finally {
    if (!keepTmp) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------- Direct file download

async function downloadDirect(res, first, finalUrl, opts) {
  const ct = String(res.headers['content-type'] || '').toLowerCase();
  let ext = '';
  if (ct.includes('mp4')) ext = 'mp4';
  else if (ct.includes('webm')) ext = 'webm';
  else if (ct.includes('matroska')) ext = 'mkv';
  else {
    try { ext = (path.extname(new URL(finalUrl).pathname) || '.bin').slice(1).toLowerCase(); } catch (_) { ext = ''; }
    if (!ext || ext.length > 5) ext = 'bin';
  }
  const plan = planOutput(opts, ext, false);
  const outFile = plan.raw;
  const total = parseInt(res.headers['content-length'], 10) || 0;
  console.log(`[i] Direct download -> ${outFile}${total ? ` (${fmtBytes(total)})` : ''}`);

  const ws = fs.createWriteStream(outFile);
  let got = 0;
  const t0 = Date.now();
  let lastPrint = 0;
  if (first && first.length) { ws.write(first); got += first.length; }
  res.on('data', (c) => {
    got += c.length;
    const now = Date.now();
    if (now - lastPrint > 250) {
      lastPrint = now;
      const el = Math.max(0.001, (now - t0) / 1000);
      const pct = total ? `${Math.min(100, (got / total) * 100).toFixed(1)}%` : fmtBytes(got);
      process.stdout.write(`\r[DL] ${pct} ${fmtBytes(got)} @ ${fmtBytes(got / el)}/s   `);
    }
  });
  await new Promise((resolve, reject) => {
    res.pipe(ws);
    ws.on('error', reject);
    res.on('error', reject);
    ws.on('finish', resolve);
  });
  process.stdout.write('\n');
  console.log(`[✓] Done: ${path.resolve(outFile)} (${fmtBytes(got)})`);
}

// ---------------------------------------------------------------- Main

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const headers = baseHeaders(opts);
  console.log(`[*] URL: ${opts.url}`);

  const { res, finalUrl } = await fetchResponse(opts.url, headers, opts.insecure);
  if (res.statusCode !== 200) throw statusError(res, finalUrl);
  if (finalUrl !== opts.url) console.log(`[*] Redirected -> ${shortUrl(finalUrl)}`);

  const reader = streamReader(res);
  const first = await reader.first;
  const ct = String(res.headers['content-type'] || '').toLowerCase();
  const head = first ? first.slice(0, 2048).toString('utf8') : '';
  const isPlaylist = ct.includes('mpegurl') || ct.includes('m3u8') || head.trimStart().startsWith('#EXTM3U');

  if (isPlaylist) {
    const buf = await reader.body;
    await downloadHLS(buf.toString('utf8'), finalUrl, opts, headers);
  } else {
    reader.stopBuffering();
    await downloadDirect(res, first, finalUrl, opts);
  }
  process.exit(0);
}

process.on('SIGINT', () => {
  console.log('\n[!] Interrupted — partial temp files os temp dir me reh sakte hain.');
  process.exit(130);
});

main().catch((e) => {
  console.error(`\n[x] FAIL: ${e.message}`);
  process.exit(1);
});
