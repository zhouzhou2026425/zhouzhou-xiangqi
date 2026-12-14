#!/usr/bin/env bash
# 周周象棋 · 一键更新线上版本（Termux 用）
#
# 用法：
#   bash update.sh "提交说明"                        # 只提交仓库里已有的改动
#   bash update.sh "提交说明" ~/storage/downloads/index-v5.html index.html
#   bash update.sh "提交说明" ~/storage/downloads/build-apk.yml .github/workflows/build-apk.yml
#
# 最后两个参数是「源文件 → 仓库内目标路径」，可以写多组，成对出现。

set -u

OWNER_REPO="zhouzhou2026425/zhouzhou-xiangqi"
BRANCH="main"
MSG="${1:-更新象棋前端}"
shift || true

REPO="${ZZXQ_REPO:-$HOME/zhouzhou-xiangqi}"

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
bad() { printf '\033[1;31m✗ %s\033[0m\n' "$*"; }

md5_of() {
  if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | awk '{print $1}'
  else md5 -q "$1"; fi
}

# ---------- 0. 环境检查 ----------
say "0/5 检查环境"
command -v git >/dev/null 2>&1 || { bad "没装 git，先执行 pkg install git openssh"; exit 1; }
[ -d "$REPO/.git" ] || { bad "找不到仓库：$REPO"; echo "先执行：git clone git@github.com:${OWNER_REPO}.git $REPO"; exit 1; }
cd "$REPO" || exit 1
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock 2>/dev/null
ok "仓库位置 $REPO"

# ---------- 1. 拉取远端最新 ----------
say "1/5 同步远端代码"
git pull --rebase --autostash origin "$BRANCH" || { bad "拉取失败，检查网络或 SSH 配置"; exit 1; }
ok "已同步到最新"

# ---------- 2. 拷贝新文件 ----------
say "2/5 替换文件"
if [ $# -gt 0 ]; then
  while [ $# -ge 2 ]; do
    SRC="$1"; DST="$2"; shift 2
    SRC="${SRC/#\~/$HOME}"
    if [ ! -f "$SRC" ]; then bad "源文件不存在：$SRC"; exit 1; fi
    mkdir -p "$(dirname "$DST")"
    cp -f "$SRC" "$DST"
    ok "$DST  ←  $(basename "$SRC")  ($(wc -c < "$DST" | tr -d ' ') 字节)"
  done
else
  echo "  未指定文件，仅提交仓库内已有改动"
fi

# ---------- 3. 提交并推送 ----------
say "3/5 提交并推送"
if git diff --quiet && git diff --cached --quiet && [ -z "$(git status --porcelain)" ]; then
  bad "没有任何改动，无需推送"
  exit 0
fi
git add -A
git commit -q -m "$MSG" || { bad "提交失败"; exit 1; }
echo "  提交：$(git log --oneline -1)"
git push origin "$BRANCH" || { bad "推送失败（检查 SSH key 是否已加到 GitHub）"; exit 1; }
ok "已推送到 GitHub"

# ---------- 4. 等 GitHub 收录 ----------
say "4/5 等待 GitHub 收录（最多 90 秒）"
LOCAL_MD5=""
[ -f index.html ] && LOCAL_MD5=$(md5_of index.html)
RAW="https://raw.githubusercontent.com/${OWNER_REPO}/${BRANCH}/index.html"
REMOTE_MD5="$LOCAL_MD5"
for i in $(seq 1 15); do
  REMOTE_MD5=$(curl -sL --max-time 20 "$RAW?t=$(date +%s)" | md5sum | awk '{print $1}')
  [ "$REMOTE_MD5" = "$LOCAL_MD5" ] && break
  printf '  第 %s 次…远端还是旧版，6 秒后重试\n' "$i"
  sleep 6
done
if [ "$REMOTE_MD5" = "$LOCAL_MD5" ]; then ok "仓库 main 已是新版  md5=$REMOTE_MD5"
else bad "仓库 main 仍是旧版  md5=$REMOTE_MD5"; echo "  稍等一两分钟再运行 bash update.sh 复查一次"; fi

# ---------- 5. 校验线上 Pages ----------
say "5/5 校验线上页面"
PAGES="https://zhouzhou2026425.github.io/zhouzhou-xiangqi/index.html"
for i in $(seq 1 10); do
  P_MD5=$(curl -sL --max-time 20 "$PAGES?t=$(date +%s)" | md5sum | awk '{print $1}')
  [ "$P_MD5" = "$LOCAL_MD5" ] && break
  printf '  Pages 还在部署中…6 秒后重试（%s/10）\n' "$i"
  sleep 6
done
if [ "$P_MD5" = "$LOCAL_MD5" ]; then
  ok "线上已更新  md5=$P_MD5"
  echo "  打开 https://zhouzhou2026425.github.io/zhouzhou-xiangqi/ 即可看到新版"
else
  bad "线上仍是旧版 md5=$P_MD5"
  echo "  通常再等 1~3 分钟，或到 Actions 页看 Deploy 是否有报错"
fi

command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock 2>/dev/null
echo