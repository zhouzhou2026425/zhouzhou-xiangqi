// ============================================================
// 周周象棋 · 账号与好友服务（Cloudflare Worker + D1）
// 与 server-auth.js 接口完全一致，前端无需改动
// 部署：wrangler deploy   或 在 Cloudflare 控制台粘贴本文件
// ============================================================

const ONLINE_MS = 70 * 1000;
const REQ_KEEP_MS = 7 * 24 * 3600 * 1000;
const INVITE_KEEP_MS = 10 * 60 * 1000;
const PBKDF2_ITER = 20000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Cache-Control': 'no-store'
};

function json(obj, code) {
  return new Response(JSON.stringify(obj), {
    status: code || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS)
  });
}

function hex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function rndHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return hex(a.buffer.slice(a.byteOffset, a.byteOffset + n));
}

function padUid(n) { return String(n).padStart(7, '0'); }
function nowMs() { return Date.now(); }

function cleanNick(v) {
  const s = String(v == null ? '' : v).trim().replace(/[\u0000-\u001f]/g, '');
  return s.slice(0, 14);
}
function nickKey(v) { return cleanNick(v).toLowerCase(); }

async function hashPass(pass, saltHex) {
  const enc = new TextEncoder();
  const km = await crypto.subtle.importKey('raw', enc.encode(String(pass)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(saltHex), iterations: PBKDF2_ITER, hash: 'SHA-256' },
    km, 256
  );
  return hex(bits);
}

// 服务端密钥：优先环境变量 SECRET，否则存 meta 表（首次自动生成）
let MEM_SECRET = null;
async function getSecret(env) {
  if (env && env.SECRET) return env.SECRET;
  if (MEM_SECRET) return MEM_SECRET;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  const row = await env.DB.prepare('SELECT v FROM meta WHERE k = ?1').bind('secret').first();
  if (row && row.v) { MEM_SECRET = row.v; return row.v; }
  const v = rndHex(32);
  await env.DB.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?1, ?2)').bind('secret', v).run();
  const again = await env.DB.prepare('SELECT v FROM meta WHERE k = ?1').bind('secret').first();
  MEM_SECRET = (again && again.v) || v;
  return MEM_SECRET;
}

async function makeToken(env, uid) {
  const secret = await getSecret(env);
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', km, new TextEncoder().encode(uid));
  return uid + '.' + hex(sig).slice(0, 40);
}

async function authUid(req, env) {
  const h = req.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  if (!m) return null;
  const tok = m[1].trim();
  const i = tok.indexOf('.');
  if (i <= 0) return null;
  const uid = tok.slice(0, i);
  const expect = await makeToken(env, uid);
  if (expect !== tok) return null;
  const row = await env.DB.prepare('SELECT uid FROM users WHERE uid = ?1').bind(uid).first();
  return row ? uid : null;
}

function statBlock(w, l, d) {
  const games = w + l + d;
  return { wins: w, losses: l, draws: d, games: games,
    winRate: games ? Math.round(w * 1000 / games) / 10 : 0 };
}

function publicUser(u, p) {
  const prof = p || {};
  const ow = prof.wins || 0, ol = prof.losses || 0, od = prof.draws || 0;
  const pw = prof.pve_wins || 0, pl = prof.pve_losses || 0, pd = prof.pve_draws || 0;
  const online = statBlock(ow, ol, od);
  const pve = statBlock(pw, pl, pd);
  const total = statBlock(ow + pw, ol + pl, od + pd);
  return Object.assign({
    uid: u.uid,
    nickname: u.nickname,
    points: u.points || 0,
    rank: u.rank || '',
    avatar: prof.avatar || '',
    title: prof.title || '',
    online: nowMs() - (u.last_seen || 0) < ONLINE_MS,
    lastSeen: u.last_seen || 0
  }, total, { onlineStats: online, pveStats: pve });
}

// ---- 玩家资料（头像/称号/战绩）----
const TITLE_STEPS = [
  { games: 50, rate: 0.70, name: '棋坛名宿' },
  { games: 30, rate: 0.60, name: '象棋好手' },
  { games: 15, rate: 0.00, name: '棋社常客' },
  { games: 5,  rate: 0.00, name: '街头棋手' },
  { games: 1,  rate: 0.00, name: '初出茅庐' }
];
function autoTitle(w, l, d) {
  const games = w + l + d;
  const rate = games ? w / games : 0;
  for (const t of TITLE_STEPS) {
    if (games >= t.games && rate >= t.rate) return t.name;
  }
  return '新手上路';
}

let profileMigrated = false;
// 老库补人机战绩三列（D1 不支持 ADD COLUMN IF NOT EXISTS，用 PRAGMA 判断）
async function migrateProfile(env) {
  if (profileMigrated) return;
  try {
    const info = await env.DB.prepare('PRAGMA table_info(user_profile)').all();
    const names = new Set((info.results || []).map(function (c) { return c.name; }));
    if (!names.size) return; // 表还没建，ensureProfile 会按新结构建
    for (const c of ['pve_wins', 'pve_losses', 'pve_draws']) {
      if (!names.has(c)) {
        await env.DB.prepare('ALTER TABLE user_profile ADD COLUMN ' + c + ' INTEGER NOT NULL DEFAULT 0').run();
      }
    }
    profileMigrated = true;
  } catch (e) { /* 下次请求再试 */ }
}

async function getProfile(env, uid) {
  try {
    await migrateProfile(env);
    const row = await env.DB.prepare('SELECT * FROM user_profile WHERE uid = ?1').bind(uid).first();
    if (row) return row;
  } catch (e) { /* 表还没建 */ }
  return { uid: uid, avatar: '', title: '', wins: 0, losses: 0, draws: 0,
    pve_wins: 0, pve_losses: 0, pve_draws: 0 };
}

async function ensureProfile(env, uid) {
  try {
    await env.DB.prepare('INSERT OR IGNORE INTO user_profile (uid, avatar, title, wins, losses, draws, updated_at) VALUES (?1, "", "", 0, 0, 0, ?2)')
      .bind(uid, nowMs()).run();
  } catch (e) { /* 忽略 */ }
}

async function adminKey(env) {
  try {
    const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'admin_key'").first();
    return (row && row.v) || '';
  } catch (e) { return ''; }
}

function isAdmin(req, key) {
  const got = String(req.headers.get('X-Admin-Key') || '').trim();
  return !!key && got === key;
}

async function isFriend(env, a, b) {
  const row = await env.DB.prepare('SELECT 1 AS x FROM friends WHERE a = ?1 AND b = ?2').bind(a, b).first();
  return !!row;
}

async function addFriendship(env, a, b) {
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO friends (a, b) VALUES (?1, ?2)').bind(a, b),
    env.DB.prepare('INSERT OR IGNORE INTO friends (a, b) VALUES (?1, ?2)').bind(b, a)
  ]);
}

async function dropFriendship(env, a, b) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM friends WHERE a = ?1 AND b = ?2').bind(a, b),
    env.DB.prepare('DELETE FROM friends WHERE a = ?1 AND b = ?2').bind(b, a)
  ]);
}

async function pruneOld(env) {
  const t = nowMs();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM requests WHERE ts < ?1').bind(t - REQ_KEEP_MS),
    env.DB.prepare('DELETE FROM invites WHERE ts < ?1').bind(t - INVITE_KEEP_MS)
  ]);
}

// ---- 简易频率限制（D1 计数，按时间窗口） ----
// 表不存在时直接放行，不影响正常使用
async function rateHit(env, key, limit, winMs) {
  const t = nowMs();
  const bucket = Math.floor(t / winMs);
  const k = key + ':' + bucket;
  try {
    await env.DB.prepare(
      'INSERT INTO rate_limit (k, ts, n) VALUES (?1, ?2, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1'
    ).bind(k, t).run();
    const row = await env.DB.prepare('SELECT n FROM rate_limit WHERE k = ?1').bind(k).first();
    const n = (row && row.n) || 1;
    return { over: n > limit, n: n };
  } catch (e) {
    return { over: false, n: 0 };
  }
}

function clientIp(req) {
  return req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'unknown';
}

const RL_REGISTER = { limit: 8, win: 10 * 60 * 1000 };   // 同一 IP 十分钟最多注册 8 次
const RL_LOGIN = { limit: 30, win: 10 * 60 * 1000 };     // 同一 IP 十分钟最多登录 30 次

async function pruneRateLimit(env) {
  try {
    await env.DB.prepare('DELETE FROM rate_limit WHERE ts < ?1').bind(nowMs() - 3600000).run();
  } catch (e) { /* 表还没建就跳过 */ }
}

async function nextUidNumber(env) {
  const row = await env.DB.prepare("SELECT MAX(CAST(uid AS INTEGER)) AS m FROM users").first();
  return ((row && row.m) ? Number(row.m) : 0) + 1;
}

async function readJson(req) {
  try { return await req.json(); } catch (e) { return null; }
}

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === 'OPTIONS') return json({ ok: true }, 200);
  if (!path.startsWith('/api/')) {
    return new Response('周周象棋 · 账号服务运行中\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  // ---- 下一个可用玩家 ID ----
  if (path === '/api/next-id' && req.method === 'GET') {
    let n = await nextUidNumber(env);
    let uid = padUid(n);
    let guard = 0;
    while (await env.DB.prepare('SELECT 1 AS x FROM users WHERE uid = ?1').bind(uid).first()) {
      n += 1; uid = padUid(n);
      if (++guard > 1000) break;
    }
    return json({ ok: true, uid: uid });
  }

  // ---- 注册 ----
  if (path === '/api/register' && req.method === 'POST') {
    const rl = await rateHit(env, 'reg:' + clientIp(req), RL_REGISTER.limit, RL_REGISTER.win);
    if (rl.over) return json({ error: '操作太频繁了，过几分钟再试' }, 429);
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const nick = cleanNick(body.nickname);
    const pass = String(body.password || '');
    if (nick.length < 1) return json({ error: '昵称不能为空' }, 400);
    if (/^\d+$/.test(nick)) return json({ error: '昵称不能是纯数字，换个名字吧' }, 400);
    if (pass.length < 6) return json({ error: '密码至少 6 位' }, 400);

    const key = nickKey(nick);
    const dup = await env.DB.prepare('SELECT uid FROM users WHERE nick_key = ?1').bind(key).first();
    if (dup) return json({ error: '这个昵称已被占用，换一个吧' }, 409);

    const salt = rndHex(16);
    const ph = await hashPass(pass, salt);
    const ts = nowMs();
    const points = Math.max(0, Number(body.points) || 0);
    const rank = cleanNick(body.rank);

    let uid = null;
    const uidBase = await nextUidNumber(env);   // 基数只算一次，重试时往后顺延，避免反复撞同一个号
    for (let i = 0; i < 20; i++) {
      const cand = padUid(uidBase + i);
      try {
        await env.DB.prepare(
          'INSERT INTO users (uid, nickname, nick_key, salt, pass_hash, points, rank, created_at, last_seen) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)'
        ).bind(cand, nick, key, salt, ph, points, rank, ts, ts).run();
        uid = cand;
        break;
      } catch (e) {
        const msg = String(e && e.message || e);
        if (msg.indexOf('UNIQUE') >= 0) continue;
        throw e;
      }
    }
    if (!uid) return json({ error: '注册的人太多，稍后再试' }, 429);

    const row = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first();
    return json({ ok: true, uid: uid, token: await makeToken(env, uid), user: publicUser(row) });
  }

  // ---- 登录 ----
  if (path === '/api/login' && req.method === 'POST') {
    const rl = await rateHit(env, 'login:' + clientIp(req), RL_LOGIN.limit, RL_LOGIN.win);
    if (rl.over) return json({ error: '尝试次数太多，歇一会儿再登录' }, 429);
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const raw = String(body.account || '').trim();
    const pass = String(body.password || '');
    if (!raw) return json({ error: '请输入昵称' }, 400);
    if (/^\d+$/.test(raw)) return json({ error: '玩家 ID 不能用于登录，请用昵称登录' }, 400);

    const user = await env.DB.prepare('SELECT * FROM users WHERE nick_key = ?1').bind(nickKey(raw)).first();
    if (!user) return json({ error: '该用户不存在' }, 404);
    const ph = await hashPass(pass, user.salt);
    if (ph !== user.pass_hash) return json({ error: '密码错误' }, 401);

    const ts = nowMs();
    await env.DB.prepare('UPDATE users SET last_seen = ?1 WHERE uid = ?2').bind(ts, user.uid).run();
    user.last_seen = ts;
    return json({ ok: true, uid: user.uid, token: await makeToken(env, user.uid), user: publicUser(user) });
  }

  // ---- 版本与更新说明（公开，客户端启动时比对）----
  if (path === '/api/notice' && req.method === 'GET') {
    let ver = '', note = '', ts = 0;
    try {
      const rows = await env.DB.prepare("SELECT k, v FROM meta WHERE k IN ('latest_version','update_note','update_ts')").all();
      for (const r of (rows.results || [])) {
        if (r.k === 'latest_version') ver = r.v;
        else if (r.k === 'update_note') note = r.v;
        else if (r.k === 'update_ts') ts = Number(r.v) || 0;
      }
    } catch (e) { /* meta 表异常时也能返回空 */ }
    return json({ ok: true, version: ver, note: note, ts: ts });
  }

  // ---- 管理端：群发邮件（Termux 脚本用）----
  if (path === '/api/admin/mail' && req.method === 'POST') {
    const key = await adminKey(env);
    if (!isAdmin(req, key)) return json({ error: '管理密钥不对' }, 403);
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const title = String(body.title || '').trim().slice(0, 40);
    const text = String(body.body || '').trim().slice(0, 4000);
    if (!title) return json({ error: '标题不能为空' }, 400);
    if (!text) return json({ error: '正文不能为空' }, 400);
    const id = 'm' + nowMs().toString(36) + rndHex(3);
    const to = String(body.to || '').trim().toUpperCase();
    const kind = to ? 'one' : 'all';
    await env.DB.prepare(
      'INSERT INTO mail (id, kind, to_uid, title, body, from_name, ts) VALUES (?1,?2,?3,?4,?5,?6,?7)'
    ).bind(id, kind, kind === 'one' ? to : '', title, text, '周周象棋', nowMs()).run();
    const cnt = kind === 'all'
      ? await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first()
      : null;
    return json({ ok: true, id: id, to: kind === 'all' ? 'all' : to, receivers: cnt ? cnt.c : 1 });
  }

  // ---- 管理端：导出全部玩家名单 ----
  if (path === '/api/admin/players' && req.method === 'GET') {
    const key = await adminKey(env);
    if (!isAdmin(req, key)) return json({ error: '管理密钥不对' }, 403);
    let rows = [];
    try {
      const res = await env.DB.prepare(
        'SELECT u.uid, u.nickname, u.points, u.rank, u.created_at, u.last_seen, ' +
        'p.title, p.wins, p.losses, p.draws, p.pve_wins, p.pve_losses, p.pve_draws, ' +
        "CASE WHEN p.avatar LIKE 'data:%' THEN 'custom' ELSE p.avatar END AS avatar " +
        'FROM users u LEFT JOIN user_profile p ON p.uid = u.uid ORDER BY u.uid'
      ).all();
      rows = res.results || [];
    } catch (e) {
      const res = await env.DB.prepare('SELECT uid, nickname, points, rank, created_at, last_seen FROM users ORDER BY uid').all();
      rows = res.results || [];
    }
    const list = rows.map(function (r) {
      const w = (r.wins || 0) + (r.pve_wins || 0);
      const l = (r.losses || 0) + (r.pve_losses || 0);
      const d = (r.draws || 0) + (r.pve_draws || 0);
      const games = w + l + d;
      return {
        uid: r.uid,
        nickname: r.nickname,
        points: r.points || 0,
        rank: r.rank || '',
        title: r.title || '',
        wins: w, losses: l, draws: d, games: games,
        onlineWins: r.wins || 0, onlineLosses: r.losses || 0, onlineDraws: r.draws || 0,
        pveWins: r.pve_wins || 0, pveLosses: r.pve_losses || 0, pveDraws: r.pve_draws || 0,
        winRate: games ? Math.round(w * 1000 / games) / 10 : 0,
        avatar: r.avatar || '',
        createdAt: r.created_at || 0,
        lastSeen: r.last_seen || 0,
        online: nowMs() - (r.last_seen || 0) < ONLINE_MS
      };
    });
    return json({ ok: true, total: list.length, players: list });
  }

  // ---- 管理端：发布版本更新提示 ----
  if (path === '/api/admin/notice' && req.method === 'POST') {
    const key = await adminKey(env);
    if (!isAdmin(req, key)) return json({ error: '管理密钥不对' }, 403);
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const ver = String(body.version || '').trim().slice(0, 20);
    const note = String(body.note || '').trim().slice(0, 1000);
    if (!ver) return json({ error: '版本号不能为空' }, 400);
    const ts = nowMs();
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('latest_version', ?1)").bind(ver),
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('update_note', ?1)").bind(note),
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('update_ts', ?1)").bind(String(ts))
    ]);
    return json({ ok: true, version: ver, note: note, ts: ts });
  }

  // ---- 管理端：整库逻辑备份（SQL，Termux 脚本调用）----
  if (path === '/api/admin/dump' && req.method === 'GET') {
    const key = await adminKey(env);
    if (!isAdmin(req, key)) return json({ error: '管理密钥不对' }, 403);
    const q = function (sql) { return env.DB.prepare(sql).all(); };
    const esc = function (v) {
      if (v === null || v === undefined) return 'NULL';
      if (typeof v === 'number' && isFinite(v)) return String(v);
      if (v instanceof Uint8Array) {
        let hex = '';
        for (const b of v) hex += ('0' + b.toString(16)).slice(-2);
        return "X'" + hex + "'";
      }
      // SQL 字符串允许直接含换行，只需把单引号翻倍
      return "'" + String(v).replace(/'/g, "''") + "'";
    };
    let out = '-- 周周象棋数据库备份 ' + new Date().toISOString() + '\n';
    out += '-- 恢复：Cloudflare D1 控制台执行本文件全部语句（INSERT OR REPLACE，不删多余数据）\n';
    out += 'PRAGMA foreign_keys=OFF;\n';
    try {
      const tRes = await q("SELECT name FROM sqlite_master WHERE type='table' " +
        "AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\_cf\_%' ESCAPE '\\' ORDER BY name");
      for (const tRow of (tRes.results || [])) {
        const t = tRow.name;
        if (!/^[A-Za-z0-9_]+$/.test(t)) continue;
        const info = await q('PRAGMA table_info("' + t + '")');
        const cols = (info.results || []).map(function (c) { return c.name; });
        if (!cols.length) continue;
        const data = await q('SELECT * FROM "' + t + '"');
        out += '\n-- 表 ' + t + '（' + ((data.results || []).length) + ' 行）\n';
        for (const row of (data.results || [])) {
          const vals = cols.map(function (c) { return esc(row[c]); }).join(',');
          out += 'INSERT OR REPLACE INTO "' + t + '" ("' + cols.join('","') + '") VALUES (' + vals + ');\n';
        }
      }
    } catch (e) {
      return json({ error: '导出失败：' + (e && e.message) }, 500);
    }
    return new Response(out, {
      headers: {
        'content-type': 'text/sql; charset=utf-8',
        'content-disposition': 'attachment; filename="zzxq-backup.sql"',
        'cache-control': 'no-store'
      }
    });
  }

  // ---- 以下需要登录 ----
  const uid = await authUid(req, env);
  if (!uid) return json({ error: '请先登录' }, 401);
  await env.DB.prepare('UPDATE users SET last_seen = ?1 WHERE uid = ?2').bind(nowMs(), uid).run();
  const me = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first();

  // ---- 我的资料 ----
  if (path === '/api/me' && req.method === 'GET') {
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM friends WHERE a = ?1').bind(uid).first();
    const prof = await getProfile(env, uid);
    return json({ ok: true, user: publicUser(me, prof), friends: (cnt && cnt.c) || 0 });
  }

  // ---- 同步昵称/积分/段位 ----
  if (path === '/api/profile' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    if (body.uid != null && String(body.uid) !== me.uid) {
      return json({ error: '玩家 ID 由注册顺序生成，不能修改' }, 400);
    }
    let nick = me.nickname;
    if (body.nickname) {
      const n2 = cleanNick(body.nickname);
      if (n2) {
        if (/^\d+$/.test(n2)) return json({ error: '昵称不能是纯数字，换个名字吧' }, 400);
        const k2 = nickKey(n2);
        if (k2 !== me.nick_key) {
          const dup = await env.DB.prepare('SELECT uid FROM users WHERE nick_key = ?1 AND uid <> ?2').bind(k2, uid).first();
          if (dup) return json({ error: '这个昵称已被占用，换一个吧' }, 409);
        }
        nick = n2;
      }
    }
    const points = body.points != null ? Math.max(0, Number(body.points) || 0) : me.points;
    const rank = body.rank ? cleanNick(body.rank) : me.rank;
    await env.DB.prepare('UPDATE users SET nickname = ?1, nick_key = ?2, points = ?3, rank = ?4 WHERE uid = ?5')
      .bind(nick, nickKey(nick), points, rank, uid).run();
    const row = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first();
    return json({ ok: true, user: publicUser(row) });
  }

  // ---- 心跳 ----
  if (path === '/api/heartbeat' && req.method === 'POST') {
    return json({ ok: true });
  }

  // ---- 好友列表 ----
  if (path === '/api/friends' && req.method === 'GET') {
    await pruneOld(env);
    await pruneRateLimit(env);
    const fl = await env.DB.prepare(
      'SELECT u.* FROM friends f JOIN users u ON u.uid = f.b WHERE f.a = ?1'
    ).bind(uid).all();
    const base = fl.results || [];
    let profMap = {};
    try {
      if (base.length) {
        const ids = base.map(function (u) { return u.uid; });
        const ph = ids.map(function (_, i) { return '?' + (i + 1); }).join(',');
        const pr = await env.DB.prepare('SELECT * FROM user_profile WHERE uid IN (' + ph + ')').bind.apply(null, ids).all();
        (pr.results || []).forEach(function (r) { profMap[r.uid] = r; });
      }
    } catch (e) { /* 表未建 */ }
    const friends = base.map(function (u) { return publicUser(u, profMap[u.uid]); });
    friends.sort(function (a, b) {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return b.lastSeen - a.lastSeen;
    });
    const inc = await env.DB.prepare(
      'SELECT r.from_uid AS uid, r.ts, u.nickname FROM requests r LEFT JOIN users u ON u.uid = r.from_uid WHERE r.to_uid = ?1'
    ).bind(uid).all();
    const out = await env.DB.prepare(
      'SELECT r.to_uid AS uid, r.ts, u.nickname FROM requests r LEFT JOIN users u ON u.uid = r.to_uid WHERE r.from_uid = ?1'
    ).bind(uid).all();
    return json({
      ok: true,
      friends: friends,
      incoming: (inc.results || []).map(function (r) {
        return { from: r.uid, nickname: r.nickname || '已注销玩家', ts: r.ts };
      }),
      outgoing: (out.results || []).map(function (r) {
        return { to: r.uid, nickname: r.nickname || '未知玩家', ts: r.ts };
      })
    });
  }

  // ---- 搜索玩家 ----
  if (path === '/api/lookup' && req.method === 'GET') {
    const id = String(url.searchParams.get('uid') || '').trim().toUpperCase();
    const u = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(id).first();
    if (!u) return json({ error: '没有找到这个玩家 ID' }, 404);
    const pf = await getProfile(env, id);
    const g = (pf.wins || 0) + (pf.losses || 0) + (pf.draws || 0);
    return json({
      ok: true, user: publicUser(u, pf), games: g,
      winRate: g ? Math.round((pf.wins || 0) * 1000 / g) / 10 : 0,
      isFriend: await isFriend(env, uid, id), isSelf: id === uid
    });
  }

  // ---- 发好友申请 ----
  if (path === '/api/friends/request' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const to = String(body.uid || '').trim().toUpperCase();
    const target = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(to).first();
    if (!to || !target) return json({ error: '没有找到这个玩家' }, 404);
    if (to === uid) return json({ error: '不能加自己为好友' }, 400);
    if (await isFriend(env, uid, to)) return json({ error: '你们已经是好友了' }, 409);
    const exists = await env.DB.prepare('SELECT 1 AS x FROM requests WHERE from_uid = ?1 AND to_uid = ?2').bind(uid, to).first();
    if (exists) return json({ error: '已经发过申请，等对方处理' }, 409);

    const back = await env.DB.prepare('SELECT 1 AS x FROM requests WHERE from_uid = ?1 AND to_uid = ?2').bind(to, uid).first();
    if (back) {
      await env.DB.prepare('DELETE FROM requests WHERE from_uid = ?1 AND to_uid = ?2').bind(to, uid).run();
      await addFriendship(env, uid, to);
      return json({ ok: true, autoAccepted: true, friend: publicUser(target) });
    }
    await env.DB.prepare('INSERT OR REPLACE INTO requests (from_uid, to_uid, ts) VALUES (?1, ?2, ?3)')
      .bind(uid, to, nowMs()).run();
    return json({ ok: true });
  }

  // ---- 处理好友申请 ----
  if (path === '/api/friends/respond' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const from = String(body.from || '').trim().toUpperCase();
    const accept = body.accept === true || body.accept === 1;
    const reqRow = await env.DB.prepare('SELECT 1 AS x FROM requests WHERE from_uid = ?1 AND to_uid = ?2').bind(from, uid).first();
    if (!reqRow) return json({ error: '这条申请已失效' }, 404);
    await env.DB.prepare('DELETE FROM requests WHERE from_uid = ?1 AND to_uid = ?2').bind(from, uid).run();
    if (accept) {
      const u = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(from).first();
      if (u) {
        await addFriendship(env, uid, from);
        return json({ ok: true, friend: publicUser(u) });
      }
    }
    return json({ ok: true, rejected: true });
  }

  // ---- 删好友 ----
  if (path.indexOf('/api/friends/') === 0 && req.method === 'DELETE') {
    const target = decodeURIComponent(path.slice('/api/friends/'.length)).toUpperCase();
    await dropFriendship(env, uid, target);
    return json({ ok: true });
  }

  // ---- 发约战邀请 ----
  if (path === '/api/invite' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const to = String(body.to || '').trim().toUpperCase();
    const code = String(body.code || '').trim().toUpperCase();
    const target = await env.DB.prepare('SELECT uid FROM users WHERE uid = ?1').bind(to).first();
    if (!target) return json({ error: '对方不在线' }, 404);
    if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: '房号不对' }, 400);
    if (!(await isFriend(env, uid, to))) return json({ error: '只有好友才能约战' }, 403);

    await env.DB.prepare('DELETE FROM invites WHERE from_uid = ?1 AND to_uid = ?2').bind(uid, to).run();
    await env.DB.prepare(
      'INSERT INTO invites (id, from_uid, to_uid, code, minutes, host_color, ts) VALUES (?1,?2,?3,?4,?5,?6,?7)'
    ).bind(rndHex(6), uid, to, code, Number(body.minutes) || 10, body.hostColor === 'black' ? 'black' : 'red', nowMs()).run();
    return json({ ok: true });
  }

  // ---- 拉取收到的邀请 ----
  if (path === '/api/invites' && req.method === 'GET') {
    await pruneOld(env);
    const rows = await env.DB.prepare(
      'SELECT i.*, u.nickname FROM invites i LEFT JOIN users u ON u.uid = i.from_uid WHERE i.to_uid = ?1'
    ).bind(uid).all();
    const list = (rows.results || []).map(function (v) {
      return {
        id: v.id,
        from: v.from_uid,
        nickname: v.nickname || '玩家',
        code: v.code,
        minutes: v.minutes,
        hostColor: v.host_color,
        ts: v.ts
      };
    });
    return json({ ok: true, invites: list });
  }

  // ---- 处理邀请 ----
  if (path === '/api/invites/respond' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const id = String(body.id || '');
    const inv = await env.DB.prepare('SELECT * FROM invites WHERE id = ?1 AND to_uid = ?2').bind(id, uid).first();
    if (!inv) return json({ error: '这条邀请已失效' }, 404);
    await env.DB.prepare('DELETE FROM invites WHERE id = ?1').bind(id).run();
    return json({
      ok: true,
      accepted: body.accept === true,
      code: inv.code,
      minutes: inv.minutes,
      hostColor: inv.host_color
    });
  }

  // ---- 玩家资料卡（点赞头像看详情）----
  if (path === '/api/player' && req.method === 'GET') {
    const id = String(url.searchParams.get('uid') || '').trim().toUpperCase();
    if (!id) return json({ error: '缺少玩家 ID' }, 400);
    const u = await env.DB.prepare('SELECT * FROM users WHERE uid = ?1').bind(id).first();
    if (!u) return json({ error: '没有找到这个玩家' }, 404);
    const prof = await getProfile(env, id);
    const ow = prof.wins || 0, ol = prof.losses || 0, od = prof.draws || 0;
    const pw = prof.pve_wins || 0, pl = prof.pve_losses || 0, pd = prof.pve_draws || 0;
    const games = ow + ol + od + pw + pl + pd;
    const wins = ow + pw;
    return json({
      ok: true,
      user: publicUser(u, prof),
      games: games,
      winRate: games ? Math.round(wins * 1000 / games) / 10 : 0,
      onlineStats: statBlock(ow, ol, od),
      pveStats: statBlock(pw, pl, pd),
      isFriend: await isFriend(env, uid, id),
      isSelf: id === uid
    });
  }

  // ---- 保存头像 ----
  if (path === '/api/profile/avatar' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const av = String(body.avatar || '');
    // 允许：preset:N（内置头像）或 data:image/...;base64,... （自传图片，限 60KB）
    if (av && !/^preset:\d{1,2}$/.test(av) && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(av)) {
      return json({ error: '头像格式不支持' }, 400);
    }
    if (av.length > 80000) return json({ error: '头像太大了，换一张小一点的' }, 413);
    await ensureProfile(env, uid);
    await env.DB.prepare('UPDATE user_profile SET avatar = ?1, updated_at = ?2 WHERE uid = ?3').bind(av, nowMs(), uid).run();
    return json({ ok: true, avatar: av });
  }

  // ---- 上报一局结果（计算胜率与称号）----
  if (path === '/api/result' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json({ error: '请求格式不对' }, 400);
    const r = String(body.result || '');
    if (['win', 'loss', 'draw'].indexOf(r) < 0) return json({ error: '结果只能是 win/loss/draw' }, 400);
    // mode=pve 计人机战绩，其余（online/缺省）计真人联机
    const mode = body.mode === 'pve' ? 'pve' : 'online';
    await migrateProfile(env);
    await ensureProfile(env, uid);
    const prof = await getProfile(env, uid);
    const pre = mode === 'pve'
      ? { w: prof.pve_wins || 0, l: prof.pve_losses || 0, d: prof.pve_draws || 0 }
      : { w: prof.wins || 0, l: prof.losses || 0, d: prof.draws || 0 };
    const w = pre.w + (r === 'win' ? 1 : 0);
    const l = pre.l + (r === 'loss' ? 1 : 0);
    const d = pre.d + (r === 'draw' ? 1 : 0);
    if (mode === 'pve') {
      await env.DB.prepare('UPDATE user_profile SET pve_wins=?1, pve_losses=?2, pve_draws=?3, updated_at=?4 WHERE uid=?5')
        .bind(w, l, d, nowMs(), uid).run();
    } else {
      await env.DB.prepare('UPDATE user_profile SET wins=?1, losses=?2, draws=?3, updated_at=?4 WHERE uid=?5')
        .bind(w, l, d, nowMs(), uid).run();
    }
    // 称号按总战绩（人机 + 联机）
    const after = await getProfile(env, uid);
    const tw = (after.wins || 0) + (after.pve_wins || 0);
    const tl = (after.losses || 0) + (after.pve_losses || 0);
    const td = (after.draws || 0) + (after.pve_draws || 0);
    const title = autoTitle(tw, tl, td);
    await env.DB.prepare('UPDATE user_profile SET title=?1 WHERE uid=?2').bind(title, uid).run();
    const onlineStats = statBlock(after.wins || 0, after.losses || 0, after.draws || 0);
    const pveStats = statBlock(after.pve_wins || 0, after.pve_losses || 0, after.pve_draws || 0);
    const total = statBlock(tw, tl, td);
    return json({
      ok: true, mode: mode, title: title,
      wins: total.wins, losses: total.losses, draws: total.draws,
      games: total.games, winRate: total.winRate,
      onlineStats: onlineStats, pveStats: pveStats
    });
  }

  // ---- 我的邮箱（广播 + 私信）----
  if (path === '/api/mail' && req.method === 'GET') {
    let list = [];
    try {
      const rows = await env.DB.prepare(
        'SELECT m.id, m.title, m.body, m.from_name, m.ts, m.kind, ' +
        'CASE WHEN r.uid IS NULL THEN 0 ELSE 1 END AS is_read ' +
        'FROM mail m LEFT JOIN mail_read r ON r.mail_id = m.id AND r.uid = ?1 ' +
        "WHERE m.kind = 'all' OR m.to_uid = ?1 ORDER BY m.ts DESC LIMIT 60"
      ).bind(uid).all();
      list = (rows.results || []).map(function (m) {
        return {
          id: m.id, title: m.title, body: m.body, from: m.from_name || '周周象棋',
          ts: m.ts, kind: m.kind, read: !!m.is_read
        };
      });
    } catch (e) { /* 表未建时返回空列表 */ }
    const unread = list.filter(function (m) { return !m.read; }).length;
    return json({ ok: true, mails: list, unread: unread });
  }

  // ---- 标记已读 ----
  if (path === '/api/mail/read' && req.method === 'POST') {
    const body = (await readJson(req)) || {};
    try {
      if (body.all === true) {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO mail_read (uid, mail_id, ts) SELECT ?1, id, ?2 FROM mail WHERE kind = ?3 OR to_uid = ?1'
        ).bind(uid, nowMs(), 'all').run();
      } else {
        const id = String(body.id || '');
        if (!id) return json({ error: '缺少邮件 ID' }, 400);
        await env.DB.prepare('INSERT OR IGNORE INTO mail_read (uid, mail_id, ts) VALUES (?1, ?2, ?3)')
          .bind(uid, id, nowMs()).run();
      }
    } catch (e) { return json({ error: '邮件表还没建好' }, 500); }
    return json({ ok: true });
  }

  return json({ error: '接口不存在' }, 404);
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return json({ error: '服务器出错：' + (e && e.message ? e.message : '未知') }, 500);
    }
  }
};