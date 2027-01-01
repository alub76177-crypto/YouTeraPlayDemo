const crypto = require("crypto");
const { pool } = require("../db/pool");
const { safeEqual } = require("../utils/auth");

// Admin login is separate from user login: credentials are stored only in .env, not in the DB.
const SESSION_HOURS = 2;

const scryptAsync = (pw, salt) =>
  new Promise((resolve, reject) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? reject(e) : resolve(k))));

function adminConfig() {
  const username = String(process.env.ADMIN_USERNAME || "").trim();
  const passwordHash = String(process.env.ADMIN_PASSWORD_HASH || "").trim();
  if (!username || !/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(passwordHash)) return null;
  return { username, passwordHash };
}

// Store the token HMAC in the DB rather than the raw token. Changing credentials invalidates old tokens.
const hashToken = (token, cfg) =>
  crypto.createHmac("sha256", `${cfg.username}|${cfg.passwordHash}`).update(token).digest("hex");

async function createAdminSession(username, password) {
  const cfg = adminConfig();
  if (!cfg) return null;
  const [salt, key] = cfg.passwordHash.split(":");
  const derived = await scryptAsync(password, salt);
  const passOk = crypto.timingSafeEqual(derived, Buffer.from(key, "hex"));
  const userOk = safeEqual(username, cfg.username);
  if (!passOk || !userOk) return null;

  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO admin_sessions (token_hash, expires_at) VALUES ($1, NOW() + ($2 || ' hours')::INTERVAL)",
    [hashToken(token, cfg), String(SESSION_HOURS)]
  );
  return { token, expires_in_seconds: SESSION_HOURS * 3600 };
}

// Validate token format, active DB session, and expiry on every admin request
async function requireAdmin(req, res, next) {
  res.set("Cache-Control", "no-store");
  const cfg = adminConfig();
  const match = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization || ""));
  if (cfg && match) {
    const tokenHash = hashToken(match[1], cfg);
    const { rowCount } = await pool.query(
      "SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()",
      [tokenHash]
    );
    if (rowCount) {
      req.admin = { username: cfg.username, tokenHash };
      return next();
    }
  }
  return res.status(401).json({ ok: false, code: "ADMIN_LOGIN_REQUIRED", error: "Admin login required" });
}

module.exports = { adminConfig, createAdminSession, requireAdmin };