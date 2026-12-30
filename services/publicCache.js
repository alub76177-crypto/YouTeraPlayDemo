// /api/public ki DB rows ka chhota in-memory cache (single server).
// Sirf DB data cache hota hai; HD/limit jaise per-user checks har request par alag chalte hain.
const TTL_MS = 30 * 1000;
let entry = null;
let pending = null;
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

function clearPublicCache() {
  generation += 1;
  entry = null;
  pending = null;
}

module.exports = { getPublicRows, clearPublicCache };
