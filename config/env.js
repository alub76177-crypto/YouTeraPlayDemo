require("dotenv").config();

const HOST = process.env.HOST || "127.0.0.1"; // tunnel/proxy same machine par chalta hai, isliye public interface par expose nahi karte
const PORT = parseInt(process.env.PORT || "8080", 10);
const DATABASE_URL = (process.env.DATABASE_URL || "postgresql://localhost:5432/youteraplay").trim();
const COOKIE_RAW = process.env.TERABOX_COOKIE || "";
const PUBLIC_BASE = (process.env.PUBLIC_BASE || "").replace(/\/+$/, "");

const CF_WORKER_PROXY = (
  process.env.CF_WORKER_PROXY || "https://youteraplay.alub76177.workers.dev/?url="
).trim();

// Signed playlist/segment links ab maximum 24 ghante valid (pehle 10 saal tha)
const PLAYLIST_TTL = Math.min(Number(process.env.PLAYLIST_TTL || 43200) || 43200, 86400);

// TeraBox resolve cache: ek video ka stream 8 ghante cache rehta hai.
// Is window mein dobara same video aaye to TeraBox se FRESH resolve nahi hota —
// wahi cached stream wapas milta hai (cookie ban + speed dono ke liye zaroori).
const CACHE_TTL = Math.min(Math.max(Number(process.env.CACHE_TTL || 28800) || 28800, 600), 86400);

// Signed play links (/fast_stream?...&exp=..&k=..) ki life. Leaked link sirf
// itni der tak hi chalega. Playback ke liye har /create call fresh signature
// deti hai, aur cached video isi window mein reuse hota hai.
const STREAM_ACCESS_TTL = Math.min(Math.max(Number(process.env.STREAM_ACCESS_TTL || 10800) || 10800, 600), 86400);

// Reverse-proxy header trust. Cloudflare tunnel/cloudflared ke piche deploy par
// "true" rakhein — tab client IP cf-connecting-ip se aata hai (sirf LOCAL/private
// connection se aaye requests par). Direct public exposure par "false" rakhein.
const TRUST_PROXY_HEADERS = String(process.env.TRUST_PROXY_HEADERS || "true").toLowerCase() !== "false";

// ---- SIGN_SECRET: ab zaroori hai, weak/default value par server start nahi hoga ----
// AUD-01 fix: pehle sirf 3-value weak-list + length check tha, isliye .env.example ka
// 42-char placeholder (GENERATE_A_32_PLUS_CHAR_RANDOM_SECRET_HERE) length pass kar ke
// publicly-known secret ke saath server chala deta tha. Ab 4 validation layers hain:
//   1. Known placeholder/default deny-list (case-insensitive exact match)
//   2. Placeholder-pattern check (random hex/base64 secret in patterns kabhi contain nahi karta)
//   3. Minimum length
//   4. Low-entropy checks: ek hi char ka repeat, chhote unit ki periodic repetition,
//      sequential run, kam character variety
// Error messages mein secret ki actual value KABHI print nahi hoti (sirf reject reason).
const SIGN_SECRET = (process.env.SIGN_SECRET || "").trim();

const SIGN_SECRET_MIN_LENGTH = 32;
// Public repo / example files / boilerplate mein milne wale known values (lowercase compare).
const SIGN_SECRET_DENYLIST = new Set([
  "",
  "your_sign_secret_here",
  "youteraplay_secret_key_2026",
  "generate_a_32_plus_char_random_secret_here", // .env.example ka placeholder
  "youteraplay_sign_secret",
  "youteraplay_secret",
  "sign_secret",
  "change_me",
  "changeme",
  "change-me",
  "replace_me",
  "replaceme",
  "replace-me",
  "placeholder",
  "please_change_me",
  "set_a_random_secret_here",
  "secret",
  "supersecret",
  "super_secret",
  "mysecret",
  "my_secret",
  "test_secret",
  "dev_secret",
  "default_secret",
  "example_secret",
  "dummy_secret",
  "sample_secret",
  "password",
  "123456",
  "12345678",
  "12345678901234567890",
  "abcdefgh"
]);

// Placeholder-jaise substrings (lowercase compare). Hex (0-9a-f) aur base64 (A-Za-z0-9+/=)
// generated secret mein underscore nahi hota, isliye "_" wale patterns kisi legit generated
// secret par match nahi kar sakte.
const SIGN_SECRET_PLACEHOLDER_PATTERNS = [
  "change_me",
  "changeme",
  "replace_me",
  "replaceme",
  "generate_a_",
  "generate_me",
  "generate_your",
  "placeholder",
  "your_sign_secret",
  "your_secret",
  "your_random_secret",
  "_here",
  "example_secret",
  "dummy_secret",
  "sample_secret"
];

// "" return kare to secret theek hai, warna reject reason (bina value print kiye)
function signSecretRejectReason(v) {
  if (!v) return "set hi nahi hai (missing/empty)";
  if (/[\u0000-\u001f\u007f]/.test(v)) return "isme control characters hain";
  const lower = v.toLowerCase();
  if (SIGN_SECRET_DENYLIST.has(lower)) {
    return "ye ek known default/placeholder value hai (public example/boilerplate)";
  }
  for (const pat of SIGN_SECRET_PLACEHOLDER_PATTERNS) {
    if (lower.includes(pat)) {
      return `ye placeholder value jaisa lag raha hai (matched pattern: "${pat}")`;
    }
  }
  if (v.length < SIGN_SECRET_MIN_LENGTH) {
    return `ye bahut chhota hai (${v.length} chars) — kam se kam ${SIGN_SECRET_MIN_LENGTH} character ka random secret chahiye`;
  }
  if (/^(.)\1+$/.test(v)) return "ye poora ek hi character ki repetition hai";
  // Chhote unit (<=16 chars) ki >=3 baar repetition, e.g. "0123456789abcdef" x 6
  const maxUnit = Math.min(16, Math.floor(v.length / 3));
  for (let unit = 1; unit <= maxUnit; unit++) {
    if (v.length % unit === 0 && v === v.slice(0, unit).repeat(v.length / unit)) {
      return `ye ${unit}-char pattern ki repetition hai, random nahi`;
    }
  }
  // Lamba sequential run, e.g. "0123456789abcdef..."
  let run = 1;
  for (let i = 1; i < v.length; i++) {
    run = v.charCodeAt(i) === v.charCodeAt(i - 1) + 1 ? run + 1 : 1;
    if (run >= 16) return "isme sequential characters ka lamba run hai, random nahi";
  }
  if (new Set(v).size < 8) return "isme character variety bahut kam hai (weak secret)";
  return "";
}

const SIGN_SECRET_PROBLEM = signSecretRejectReason(SIGN_SECRET);
if (SIGN_SECRET_PROBLEM) {
  throw new Error(
    `SIGN_SECRET invalid: ${SIGN_SECRET_PROBLEM}.\n` +
      ".env mein kam se kam 32 character ka RANDOM secret set karein (placeholder/default/weak value allowed nahi).\n" +
      "Generate karne ke liye: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"\n" +
      "Dhyan rahe: yahi secret Cloudflare Worker mein bhi set hona chahiye."
  );
}

// ---- AUTH_SECRET: sirf login token ke liye. SIGN_SECRET se alag, Worker me NAHI dalna ----
const AUTH_SECRET = (process.env.AUTH_SECRET || "").trim();
if (AUTH_SECRET.length < 32 || AUTH_SECRET === SIGN_SECRET) {
  throw new Error(
    "AUTH_SECRET missing/weak hai. .env mein kam se kam 32 character ka random secret set karein (SIGN_SECRET se alag).\n" +
      "Generate karne ke liye: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\""
  );
}

const APP_ID = "250528";
const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const HLS_QUALITIES = ["M3U8_AUTO_1080", "M3U8_AUTO_720", "M3U8_AUTO_480", "M3U8_AUTO_360"];
const DM_DOMAINS = ["dm.terabox.app", "dm.1024tera.com"];

const ALLOWED_DOMAINS = [
  "terabox.com",
  "teraboxurl.com",
  "terabox.app",
  "terasharefile.com",
  "1024terabox.com",
  "1024tera.com",
  "4funbox.com",
  "mirrobox.com",
  "nephobox.com",
  "momerybox.com",
  "tibibox.com",
  "freeterabox.com",
  "teraboxlink.com"
];

// Extra hostnames jinhe server apna URL banane ke liye trust kare (domain milne ke baad)
// *.trycloudflare.com aur localhost hamesha allowed hain.
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Cross-origin sites jinhe API call karne ki permission ho (same-origin ko zarurat nahi)
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// ---------------- Ads ----------------
let AD_URL = (process.env.AD_URL || "").trim();
if (AD_URL && !(AD_URL.startsWith("https://") || AD_URL.startsWith("/"))) {
  console.warn("[ads] AD_URL https:// ya / se start hona chahiye. Ads disable kiye gaye.");
  AD_URL = "";
}
const ADS_ENABLED = String(process.env.ADS_ENABLED || "false").toLowerCase() === "true" && Boolean(AD_URL);
const AD_TYPE = String(process.env.AD_TYPE || "iframe").toLowerCase() === "video" ? "video" : "iframe";
const AD_CLICK_URL = (process.env.AD_CLICK_URL || "").trim();
const AD_MIN_SECONDS = Math.min(60, Math.max(5, parseInt(process.env.AD_MIN_SECONDS || "15", 10) || 15));
const AD_VERIFY_MODE = String(process.env.AD_VERIFY_MODE || "timer").toLowerCase() === "postback" ? "postback" : "timer";
const AD_POSTBACK_SECRET = (process.env.AD_POSTBACK_SECRET || "").trim();
const AD_COIN_REWARD = Math.max(1, parseInt(process.env.AD_COIN_REWARD || "5", 10) || 5);
const AD_COIN_DAILY_CAP = Math.max(1, parseInt(process.env.AD_COIN_DAILY_CAP || "10", 10) || 10);

function cookieHeader() {
  let c = COOKIE_RAW.replace(/[\r\n]+/g, " ").trim();
  if (c.toLowerCase().startsWith("cookie:")) c = c.slice(7).trim();
  return c.replace(/^"|"$/g, "").trim();
}

module.exports = {
  HOST,
  PORT,
  DATABASE_URL,
  PUBLIC_BASE,
  CF_WORKER_PROXY,
  PLAYLIST_TTL,
  CACHE_TTL,
  STREAM_ACCESS_TTL,
  TRUST_PROXY_HEADERS,
  SIGN_SECRET,
  AUTH_SECRET,
  APP_ID,
  UA_DESKTOP,
  HLS_QUALITIES,
  DM_DOMAINS,
  ALLOWED_DOMAINS,
  ALLOWED_HOSTS,
  CORS_ORIGINS,
  ADS_ENABLED,
  AD_URL,
  AD_TYPE,
  AD_CLICK_URL,
  AD_MIN_SECONDS,
  AD_VERIFY_MODE,
  AD_POSTBACK_SECRET,
  AD_COIN_REWARD,
  AD_COIN_DAILY_CAP,
  cookieHeader
};