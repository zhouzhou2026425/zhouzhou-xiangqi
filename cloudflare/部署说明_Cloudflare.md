# 周周象棋 · 账号服务部署到 Cloudflare（永久免费、不休眠）

改完后账号数据存在 Cloudflare 的 D1 数据库里，网页永远在线，手机不用一直开着。

---

## 准备

注册一个 Cloudflare 账号（免费，邮箱即可，不用绑卡）：https://dash.cloudflare.com/sign-up

全程在手机浏览器或电脑上都能做，下面步骤按「网页控制台」写。

---

## 第一步：建数据库（D1）

1. 登录后左侧菜单点 **Storage & Databases** → **D1 SQL Database**
2. 点 **Create**，名字填 `zzxq-db`，创建
3. 进去点 **Console**（控制台），把 `schema.sql` 的全部内容粘进去，点 **Execute**
4. 看到一列 `Query executed successfully` 就成功了，这时有 5 张表：
   `users`（账号）、`friends`（好友）、`requests`（申请）、`invites`（约战）、`meta`（密钥）

---

## 第二步：建 Worker 并粘代码

1. 左侧菜单 **Compute (Workers)** → **Workers & Pages** → **Create** → **Worker**
2. 名字填 `zzxq-account`，点 **Deploy**
3. 部署后点 **Edit code**（或 Quick Edit），把编辑器里原有代码全删掉
4. 把 `worker.js` 的全部内容粘贴进去，右上角 **Deploy**

---

## 第三步：把数据库绑到 Worker

1. 回到这个 Worker 的详情页 → **Settings** → **Bindings**（或 Variables and Bindings）
2. 点 **Add** → 选 **D1 database**
3. Variable name 必须填 **`DB`**（大写，写错就报错）
4. D1 database 选刚才的 `zzxq-db`，保存

保存后重新打开一次 Worker 的地址，应该显示：

```
周周象棋 · 账号服务运行中
```

看到这行说明服务活着。再访问 `你的地址/api/next-id`，返回 `{"ok":true,"uid":"0000001"}` 就完全正常了。

---

## 第四步：让象棋页面用上它

1. 打开象棋页面（GitHub Pages 那个也行，手机上本地开也行）
2. 点顶部棋手名片 → 弹窗底部「服务器：」后面的 **修改**
3. 填 Worker 地址，例如 `https://zzxq-account.你的账号.workers.dev`（**不要**带结尾斜杠、不要带 `/api`）
4. 保存后关掉弹窗，再点名片 → 注册新账号，玩家 ID 那一行会显示 `0000001`

之后注册、登录、好友、约战、积分同步全部走 Cloudflare，换手机登录同一账号进度自动回来。

---

## 第五步（可选）：把数据库备份下来

D1 控制台 → 选库 → **Export**，可以导出成 SQL 文件存到手机。建议每隔一段时间导一次。

---

## 免费额度够不够

| 项目 | 免费额度 | 你的用量 |
|---|---|---|
| Worker 请求 | 每天 10 万次 | 几个人下一晚上棋，几百次 |
| D1 存储 | 5 GB | 每个账号不到 1 KB |
| D1 读 | 每天 500 万行 | 远达不到 |

结论：正常玩，永远碰不到上限，也不会有「休眠」这回事。

---

## 常见问题

**返回 `服务器出错：D1_ERROR ... no such table`**
第三步的绑定名写错了，或者第一步的建表语句没执行成功。检查 Binding 名字是否为 `DB`，并回 D1 控制台重新执行一遍 `schema.sql`。

**返回 `{"error":"请先登录"}`**
正常，说明接口在跑，只是没带登录凭证。

**页面提示「这个地址没有账号服务器」**
「服务器」里填的地址不对——必须是 Worker 的 `https://xxx.workers.dev`，不能填 GitHub Pages 地址，也不能带 `/api`。

**改了 `worker.js` 之后要做什么**
在编辑器里点一次 Deploy，几秒生效。数据不会丢。

---

## 另一种部署方式（有电脑/会用命令行时更快）

在装有 Node 的机器上：

```bash
npm i -g wrangler
wrangler login
cd cloudflare
wrangler d1 create zzxq-db          # 输出里拿 database_id，填进 wrangler.toml
wrangler d1 execute zzxq-db --remote --file=./schema.sql
wrangler deploy
```

手机 Termux 里同样能做，就是 `npm i -g wrangler` 之后 `wrangler login` 需要在浏览器里点一次授权。