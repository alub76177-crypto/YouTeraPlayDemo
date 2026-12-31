// /api/public ki DB rows ka chhota in-memory cache (single server).
// Sirf DB data cache hota hai; HD/limit jaise per-user checks har request par alag chalte hain.
const TTL_MS = 30 * 1000;
const MAX_PAGES = 80;

let entry = null;
let pending = null;
let pages = new Map();
let pendingPages = new Map();
let generation = 0;

async function getPublicRows(loader) {
  if (entry && Date.now() - entry.at < TTL_MS) return entry;
  if (pending) return pending; // ek saath aayi requests ek hi query share karti hain
  const gen = generation;
  const p = (async () => {
    const at = Date.now();
    const fresh = { rows: await loader(), at };
    if (gen === generation) entry = fresh; // beech me clear hua ho to purana data save nahi
    return fresh;
  })();
  pending = p;
  try {
    return await p;
  } finally {
    if (pending === p) pending = null;
  }
}

async function getPublicPage(key, loader) {
  const hit = pages.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  if (hit) pages.delete(key);

  const inflight = pendingPages.get(key);
  if (inflight) return inflight;

  const gen = generation;
  const p = (async () => {
    const at = Date.now();
    const data = await loader();
    const fresh = { ...data, at };
    if (gen === generation) {
      if (pages.size >= MAX_PAGES) {
        const oldestKey = pages.keys().next().value;
        if (oldestKey !== undefined) pages.delete(oldestKey);
      }
      pages.set(key, fresh);
    }
    return fresh;
  })();
  pendingPages.set(key, p);
  try {
    return await p;
  } finally {
    if (pendingPages.get(key) === p) pendingPages.delete(key);
  }
}

function clearPublicCache() {
  generation += 1;
  entry = null;
  pending = null;
  pages.clear();
  pendingPages.clear();
}

module.exports = { getPublicRows, getPublicPage, clearPublicCache };
