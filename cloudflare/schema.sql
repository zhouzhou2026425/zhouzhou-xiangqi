-- 周周象棋账号库（Cloudflare D1）
-- 用法：控制台 → Storage & Databases → D1 → 选中库 → 控制台，粘贴执行
CREATE TABLE IF NOT EXISTS users (
  uid        TEXT PRIMARY KEY,
  nickname   TEXT NOT NULL,
  nick_key   TEXT NOT NULL UNIQUE,
  salt       TEXT NOT NULL,
  pass_hash  TEXT NOT NULL,
  points     INTEGER NOT NULL DEFAULT 0,
  rank       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friends (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE TABLE IF NOT EXISTS requests (
  from_uid TEXT NOT NULL,
  to_uid   TEXT NOT NULL,
  ts       INTEGER NOT NULL,
  PRIMARY KEY (from_uid, to_uid)
);
CREATE TABLE IF NOT EXISTS invites (
  id         TEXT PRIMARY KEY,
  from_uid   TEXT NOT NULL,
  to_uid     TEXT NOT NULL,
  code       TEXT NOT NULL,
  minutes    INTEGER NOT NULL,
  host_color TEXT NOT NULL,
  ts         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_friends_b  ON friends(b);
CREATE INDEX IF NOT EXISTS idx_requests_to ON requests(to_uid);
CREATE INDEX IF NOT EXISTS idx_invites_to ON invites(to_uid);

-- 接口频率限制（同一 IP 在时间窗口内的请求计数）
-- 不建这张表也能正常用，只是限流不生效
CREATE TABLE IF NOT EXISTS rate_limit (
  k  TEXT PRIMARY KEY,   -- 形如 reg:IP:窗口序号
  ts INTEGER,            -- 最近一次命中时间（毫秒）
  n  INTEGER DEFAULT 1   -- 窗口内次数
);
