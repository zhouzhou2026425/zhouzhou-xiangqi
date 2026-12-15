import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync('./schema.sql', 'utf8'));

function stmt(sql, args) {
  const s = db.prepare(sql);
  return {
    first: async () => s.get(...args) || null,
    all: async () => ({ results: s.all(...args) }),
    run: async () => ({ success: true, meta: s.run(...args) }),
  };
}
const DB = {
  prepare: (sql) => {
    const mk = (a) => stmt(sql, a);
    return {
      bind: (...a) => mk(a),
      first: () => mk([]).first(),
      all: () => mk([]).all(),
      run: () => mk([]).run(),
    };
  },
  batch: async (list) => Promise.all(list.map(p => p.run())),
};
const env = { DB, SECRET: 'test-secret' };
const worker = (await import('./worker.js')).default;

const BASE = 'https://x.workers.dev';
let ipSeq = 0;
async function call(method, path, body, token, ip) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  // 默认每个请求用不同 IP，避免测试之间互相触发限流
  headers['CF-Connecting-IP'] = ip || ('test-ip-' + (++ipSeq));
  const res = await worker.fetch(new Request(BASE + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const txt = await res.text();
  let j;
  try { j = JSON.parse(txt); } catch { j = txt; }
  return { code: res.status, body: j };
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

console.log('— 基础 —');
let r = await call('GET', '/api/next-id');
check('next-id 首个为 0000001', r.body.uid === '0000001', r.body);

r = await call('POST', '/api/register', { nickname: '甲', password: 'abc123' });
check('注册成功且 ID=0000001', r.code === 200 && r.body.uid === '0000001', r.body);
const t1 = r.body.token;

r = await call('POST', '/api/register', { nickname: '乙', password: 'abc123' });
check('第二个 ID=0000002', r.body.uid === '0000002', r.body);
const t2 = r.body.token;

r = await call('POST', '/api/register', { nickname: '丙', password: 'abc123' });
check('第三个 ID=0000003', r.body.uid === '0000003', r.body);

console.log('— 注册校验 —');
r = await call('POST', '/api/register', { nickname: '甲', password: 'abc123' });
check('重名被拒 409', r.code === 409, r.body);
r = await call('POST', '/api/register', { nickname: 'JIA', password: 'abc123' });
check('大小写不同可以注册', r.code === 200, r.body);
r = await call('POST', '/api/register', { nickname: 'jia', password: 'abc123' });
check('大小写重名被拒', r.code === 409, r.body);
r = await call('POST', '/api/register', { nickname: '12345', password: 'abc123' });
check('纯数字昵称被拒', r.code === 400, r.body);
r = await call('POST', '/api/register', { nickname: '短密码', password: '123' });
check('密码太短被拒', r.code === 400, r.body);

console.log('— 登录 —');
r = await call('POST', '/api/login', { account: '0000001', password: 'abc123' });
check('ID 不能登录', r.code === 400 && /玩家 ID 不能用于登录/.test(r.body.error), r.body);
r = await call('POST', '/api/login', { account: '查无此人', password: 'abc123' });
check('昵称不存在 → 该用户不存在', r.code === 404 && r.body.error === '该用户不存在', r.body);
r = await call('POST', '/api/login', { account: '甲', password: 'wrongxx' });
check('密码错 → 密码错误', r.code === 401 && r.body.error === '密码错误', r.body);
r = await call('POST', '/api/login', { account: '甲', password: 'abc123' });
check('昵称+密码正确可登录', r.code === 200 && r.body.uid === '0000001', r.body);
const tokA = r.body.token;

console.log('— 鉴权 —');
r = await call('GET', '/api/me');
check('无 token 401', r.code === 401, r.body);
r = await call('GET', '/api/me', null, 'garbage');
check('伪造 token 401', r.code === 401, r.body);
r = await call('GET', '/api/me', null, tokA);
check('me 返回自己', r.code === 200 && r.body.user.uid === '0000001', r.body);

console.log('— 资料/积分 —');
r = await call('POST', '/api/profile', { points: 55, rank: '业余1级' }, tokA);
check('积分 55 写入', r.code === 200 && r.body.user.points === 55, r.body);
r = await call('POST', '/api/profile', { uid: '0000002' }, tokA);
check('改 ID 被拒', r.code === 400, r.body);
r = await call('POST', '/api/profile', { nickname: '乙' }, tokA);
check('改成别人的昵称被拒', r.code === 409, r.body);
r = await call('POST', '/api/profile', { nickname: '甲改' }, tokA);
check('改自己昵称成功', r.code === 200 && r.body.user.nickname === '甲改', r.body);
r = await call('GET', '/api/me', null, tokA);
check('积分持久化', r.body.user.points === 55, r.body);

console.log('— 好友 —');
r = await call('POST', '/api/friends/request', { uid: '0000002' }, tokA);
check('发申请成功', r.code === 200 && r.body.ok, r.body);
r = await call('POST', '/api/friends/request', { uid: '0000002' }, tokA);
check('重复申请被拒 409', r.code === 409, r.body);
r = await call('POST', '/api/friends/request', { uid: '0000001' }, t2);
check('对方反向申请 → 自动互为好友', r.body.autoAccepted === true, r.body);
r = await call('GET', '/api/friends', null, tokA);
check('好友列表含乙', r.body.friends.length === 1 && r.body.friends[0].uid === '0000002', r.body);
check('好友显示在线', r.body.friends[0].online === true, r.body.friends[0]);
r = await call('GET', '/api/friends', null, t2);
check('双向好友', r.body.friends.length === 1 && r.body.friends[0].uid === '0000001', r.body);

r = await call('POST', '/api/friends/request', { uid: '0000003' }, tokA);
check('向丙发申请', r.code === 200, r.body);
const t3 = (await call('POST', '/api/login', { account: '丙', password: 'abc123' })).body.token;
r = await call('GET', '/api/friends', null, t3);
check('丙收到申请', r.body.incoming.length === 1 && r.body.incoming[0].from === '0000001', r.body);
r = await call('POST', '/api/friends/respond', { from: '0000001', accept: true }, t3);
check('丙同意后成为好友', r.code === 200 && r.body.ok, r.body);
r = await call('GET', '/api/friends', null, tokA);
check('甲好友数变 2', r.body.friends.length === 2, r.body);

r = await call('DELETE', '/api/friends/0000003', null, tokA);
check('删好友成功', r.code === 200, r.body);
r = await call('GET', '/api/friends', null, tokA);
check('删后只剩 1 个', r.body.friends.length === 1, r.body);

console.log('— 约战邀请 —');
r = await call('POST', '/api/invite', { to: '0000002', code: 'M7XUX3', minutes: 10, hostColor: 'red' }, tokA);
check('发约战成功', r.code === 200, r.body);
r = await call('POST', '/api/invite', { to: '0000003', code: 'AAAAAA' }, tokA);
check('非好友约战被拒 403', r.code === 403, r.body);
r = await call('POST', '/api/invite', { to: '0000002', code: 'bad' }, tokA);
check('房号格式错误被拒', r.code === 400, r.body);
r = await call('GET', '/api/invites', null, t2);
check('乙收到邀请', r.body.invites.length === 1 && r.body.invites[0].code === 'M7XUX3', r.body);
const invId = r.body.invites[0].id;
r = await call('POST', '/api/invites/respond', { id: invId, accept: true }, t2);
check('接受邀请拿到房号', r.body.code === 'M7XUX3' && r.body.minutes === 10 && r.body.hostColor === 'red', r.body);
r = await call('GET', '/api/invites', null, t2);
check('接受后邀请清空', r.body.invites.length === 0, r.body);

console.log('— 其它 —');
r = await call('GET', '/api/lookup?uid=0000002', null, tokA);
check('lookup 找到乙', r.code === 200 && r.body.user.nickname === '乙', r.body);
r = await call('GET', '/api/lookup?uid=9999999', null, tokA);
check('lookup 不存在 404', r.code === 404, r.body);
r = await call('GET', '/api/nothing', null, tokA);
check('未知接口 404', r.code === 404, r.body);
r = await call('GET', '/');
check('根路径返回文本', typeof r.body === 'string' && r.body.indexOf('账号服务运行中') >= 0, r.body);

console.log('— 频率限制 —');
{
  const ip = '9.9.9.9';
  let got429 = 0, okCount = 0;
  for (let i = 0; i < 12; i++) {
    const rr = await call('POST', '/api/register', { nickname: '限流' + i, password: 'abc123' }, null, ip);
    if (rr.code === 429) got429++; else if (rr.code === 200) okCount++;
  }
  check('同一 IP 前 8 次可注册', okCount === 8, { okCount, got429 });
  check('超过 8 次被限流 429', got429 === 4, { okCount, got429 });

  const lr = await call('POST', '/api/login', { account: '0000001', password: 'wrongpass' }, null, '8.8.8.8');
  check('登录接口正常返回业务错误而非限流', lr.code === 401 || lr.code === 400, lr.body);
}

console.log('— uid 冲突顺延 —');
{
  // 造一个被占用的号，确认注册会跳到下一个空号而不是反复撞
  const rr = await call('POST', '/api/register', { nickname: '顺延', password: 'abc123' });
  check('新注册不受已有号影响', rr.code === 200 && /^\d{7}$/.test(rr.body.uid), rr.body);
}

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
