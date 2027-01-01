const { Pool } = require("pg");
const { DATABASE_URL } = require("../config/env");

const pool = new Pool({ connectionString: DATABASE_URL });

// Idle connection toote (DB restart / network) to server crash na ho; pool naya connection bana leta hai
pool.on("error", (err) => {
  console.error("PostgreSQL idle connection error:", err.message);
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS coins INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS checkin_day INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS last_checkin_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS premium_plan TEXT DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS telegram_id BIGINT UNIQUE;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS thumbnails (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      share_url TEXT NOT NULL,
      title TEXT NOT NULL,
      thumbnail_url TEXT DEFAULT '',
      size_mb NUMERIC(10, 2) DEFAULT 0,
      duration_s INTEGER DEFAULT 0,
      views INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS videos (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      token TEXT UNIQUE NOT NULL,
      url_1080 TEXT DEFAULT '',
      url_720 TEXT DEFAULT '',
      url_480 TEXT DEFAULT '',
      url_360 TEXT DEFAULT '',
      dlink TEXT DEFAULT '',
      default_quality TEXT NOT NULL,
      playlist_text TEXT NOT NULL,
      playlists_map JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);

  await pool.query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS dlink TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS playlists_map JSONB DEFAULT '{}'::jsonb;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookmarks (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      surl TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, surl)
    );
    CREATE INDEX IF NOT EXISTS idx_bookmarks_user_created ON bookmarks (user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS watch_history (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      surl TEXT NOT NULL,
      watched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, surl)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_watch_history_user_time ON watch_history (user_id, watched_at DESC);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_surl_exp ON videos (surl, expires_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_token ON videos (token);`);

  await pool.query(`ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS last_viewed_at TIMESTAMPTZ;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ad_sessions (
      nonce TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      user_id INTEGER,
      purpose TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      postback_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      pass_used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_ad_sessions_owner ON ad_sessions (owner, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ad_sessions_user_purpose ON ad_sessions (user_id, purpose, completed_at);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      email TEXT,
      created_ip TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ DEFAULT NULL,
      used_by_tg_id BIGINT DEFAULT NULL
    );
    ALTER TABLE password_reset_tokens
      ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS email TEXT;
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_expires ON password_reset_tokens (expires_at);
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset_tokens (user_id);
    DELETE FROM password_reset_tokens WHERE user_id IS NULL;
  `);

  // Har login ka apna session; logout par row delete -> token band
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      sid TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
  `);

  // Purane videos public hi rahenge (DEFAULT TRUE se bharte hain), naye private
  await pool.query(`
    ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE thumbnails ALTER COLUMN is_public SET DEFAULT FALSE;
    ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT FALSE;
    -- is_blocked = full block, is_hidden = normal block
    ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at TIMESTAMPTZ NOT NULL
    );
    ALTER TABLE thumbnails ADD COLUMN IF NOT EXISTS public_id TEXT;
    ALTER TABLE thumbnails ALTER COLUMN public_id
      SET DEFAULT ('yt_' || substr(md5(random()::text || clock_timestamp()::text), 1, 24));
    UPDATE thumbnails SET public_id = 'yt_' || substr(md5(random()::text || id::text || clock_timestamp()::text), 1, 24)
      WHERE public_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thumbnails_public_id ON thumbnails (public_id);

    ALTER TABLE videos
      ADD COLUMN IF NOT EXISTS pwd_hash TEXT DEFAULT '',
      ADD COLUMN IF NOT EXISTS file_name TEXT,
      ADD COLUMN IF NOT EXISTS size_mb NUMERIC(10, 2),
      ADD COLUMN IF NOT EXISTS duration_s INTEGER,
      ADD COLUMN IF NOT EXISTS thumb TEXT;

    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS banned_permanent BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS banned_until TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS reports (
      surl TEXT NOT NULL,
      ip TEXT NOT NULL,
      reason TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (surl, ip)
    );

    -- Report ab login user ke naam se: ek user ek video par ek hi report
    ALTER TABLE reports ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_pkey;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_surl_user ON reports (surl, user_id);
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS last_report_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS ban_reason TEXT;
  `);

  // Pehle se save password wale links: private karo, password mitao, cache hatao
  await pool.query(`
    DELETE FROM videos WHERE surl IN (SELECT surl FROM thumbnails WHERE share_url ~* 'pwd=');
    UPDATE thumbnails SET is_public = FALSE,
      share_url = regexp_replace(share_url, '([?#&])pwd=[^&#]*', '\\1', 'gi')
      WHERE share_url ~* 'pwd=';
  `);

  // Multiple TeraBox cookies: separate Premium & Normal pools + routing/check settings
  await pool.query(`
    CREATE TABLE IF NOT EXISTS premium_cookies (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      cookie_value TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      status TEXT NOT NULL DEFAULT 'unknown',
      fail_count INTEGER NOT NULL DEFAULT 0,
      cooldown_until TIMESTAMPTZ,
      last_errno TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      last_used_at TIMESTAMPTZ,
      last_ok_at TIMESTAMPTZ,
      last_checked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS normal_cookies (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      cookie_value TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      status TEXT NOT NULL DEFAULT 'unknown',
      fail_count INTEGER NOT NULL DEFAULT 0,
      cooldown_until TIMESTAMPTZ,
      last_errno TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      last_used_at TIMESTAMPTZ,
      last_ok_at TIMESTAMPTZ,
      last_checked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS cookie_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      routing_mode TEXT NOT NULL DEFAULT 'premium_first',
      test_share_url TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO cookie_settings (id, routing_mode, test_share_url)
    VALUES (1, 'premium_first', '')
    ON CONFLICT (id) DO NOTHING;
  `);
}

module.exports = { pool, initDb };