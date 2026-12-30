// Fail hone wale TeraBox lookups ki limit (fake links se server/cookie abuse rokne ke liye).
// Sirf fail hui koshishein ginti hain; sahi links aur cached videos par koi asar nahi.
const { getIdentity } = require("./quotaService");

const MAX_FAILS = 10;
const WINDOW_MS = 10 * 60 * 1000;
const entries = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, e] of entries) if (!e.busy && e.reset <= now) entries.delete(k);
}, WINDOW_MS).unref();

// TeraBox call se PEHLE. Chal rahi requests bhi ginti hain, taaki parallel spam limit paar na kare.
// ok=false -> block. ok=true -> kaam khatam hone par done(failed) zaroor call karein.
function beginLookup(req) {
  const key = getIdentity(req).keys[0]; // user id, ya guest ka IP (IPv6 = /64)
  const now = Date.now();
  let e = entries.get(key);
  if (!e) entries.set(key, (e = { fails: 0, busy: 0, reset: 0 }));
  if (e.reset <= now) e.fails = 0;
  if (e.fails + e.busy >= MAX_FAILS) {
    return { ok: false, retryAfter: e.fails ? Math.max(1, Math.ceil((e.reset - now) / 1000)) : 5 };
  }
  e.busy += 1;
  return {
    ok: true,
    done(failed) {
      e.busy -= 1;
      if (!failed) return;
      const t = Date.now();
      if (e.reset <= t) {
        e.fails = 0;
        e.reset = t + WINDOW_MS;
      }
      e.fails += 1;
    }
  };
}

function sendBlocked(res, retryAfter) {
  res.set("Retry-After", String(retryAfter));
  return res.status(429).json({
    ok: false,
    code: "RATE_LIMITED",
    error: "Too many failed links. Please try again later.",
    retry_after_seconds: retryAfter
  });
}

module.exports = { beginLookup, sendBlocked };
