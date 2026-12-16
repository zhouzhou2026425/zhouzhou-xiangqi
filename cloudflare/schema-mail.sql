-- 周周象棋 · 邮件 / 头像 / 战绩 扩展表
-- 用法：Cloudflare 控制台 → D1 → zzxq-db → Console，整段粘贴执行（可重复执行）

CREATE TABLE IF NOT EXISTS user_profile (
  uid        TEXT PRIMARY KEY,
  avatar     TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  wins       INTEGER NOT NULL DEFAULT 0,
  losses     INTEGER NOT NULL DEFAULT 0,
  draws      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mail (
  id        TEXT PRIMARY KEY,
  kind      TEXT NOT NULL DEFAULT 'all',
  to_uid    TEXT NOT NULL DEFAULT '',
  title     TEXT NOT NULL,
  body      TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '周周象棋',
  ts        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_ts ON mail(ts);
CREATE INDEX IF NOT EXISTS idx_mail_to ON mail(to_uid);

CREATE TABLE IF NOT EXISTS mail_read (
  uid     TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  PRIMARY KEY (uid, mail_id)
);

-- 管理员发信密钥不放这个文件里（仓库可能公开）。
-- 单独用一条 SQL 写入，密钥只在你自己机器上：
--   INSERT OR REPLACE INTO meta (k, v) VALUES ('admin_key', '你的密钥');
-- 换密钥也是这一条，改完立刻生效。
