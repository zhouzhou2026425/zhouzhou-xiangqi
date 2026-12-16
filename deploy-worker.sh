#!/usr/bin/env bash
# 周周象棋 · 后端一键部署（Termux 用）
#
# 第一次运行会问三样东西，存到 ~/.zzxq-cf.conf 里（只有你自己能读），
# 以后直接 bash deploy-worker.sh 就推送上线。
#
# 用法：
#   bash deploy-worker.sh              # 部署 cloudflare/worker.js
#   bash deploy-worker.sh --reset      # 重新填写账户信息

set -u

CONF="$HOME/.zzxq-cf.conf"
REPO="${ZZXQ_REPO:-$HOME/zhouzhou-xiangqi}"
SCRIPT_NAME="zzxq-account"
API="https://api.cloudflare.com/client/v4"

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
bad() { printf '\033[1;31m✗ %s\033[0m\n' "$*"; }

if [ "${1:-}" = "--reset" ]; then rm -f "$CONF"; fi
[ -f "$CONF" ] && . "$CONF"

# ---------- 1. 收集账户信息 ----------
ask_setup() {
  say "第一次运行，只需要填一样东西"

  if [ -z "${CF_API_TOKEN:-}" ]; then
    echo
    echo "① API Token"
    echo "   打开 https://dash.cloudflare.com/profile/api-tokens"
    echo "   → Create Token → 模板选 Edit Cloudflare Workers → Create Token"
    echo "   （Token 只显示一次，当场复制）"
    read -r -s -p "   粘贴后回车（输入时不显示）: " CF_API_TOKEN
    echo
    if [ -z "$CF_API_TOKEN" ]; then bad "Token 不能为空"; exit 1; fi
  fi
}

# 用 Token 自动查 Account ID
auto_account() {
  [ -n "${CF_ACCOUNT_ID:-}" ] && return 0
  local list
  list=$(curl -s --max-time 20 "$API/accounts" -H "Authorization: Bearer $CF_API_TOKEN")
  case "$list" in
    *'"success":false'*)
      bad "Token 无效或权限不足"
      echo "$list" | head -c 400
      echo
      return 1
      ;;
  esac
  CF_ACCOUNT_ID=$(printf '%s' "$list" | grep -o '"id":"[a-f0-9]\{32\}"' | head -1 | cut -d'"' -f4)
  if [ -z "$CF_ACCOUNT_ID" ]; then
    bad "没查到 Account ID"
    return 1
  fi
  ok "Account ID: $CF_ACCOUNT_ID"
}

# 用 Token 自动查 D1 database id（按库名 zzxq-db 匹配）
auto_db() {
  [ -n "${CF_DB_ID:-}" ] && return 0
  local list
  list=$(curl -s --max-time 20 "$API/accounts/$CF_ACCOUNT_ID/d1/database" -H "Authorization: Bearer $CF_API_TOKEN")
  CF_DB_ID=$(printf '%s' "$list" | tr '}' '\n' | grep '"name":"zzxq-db"' | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p' | head -1)
  if [ -n "$CF_DB_ID" ]; then
    ok "D1 database id: $CF_DB_ID"
    return 0
  fi
  echo
  echo "② D1 database id（自动查询没成功，手动填一下）"
  echo "   Cloudflare → D1 → zzxq-db → 看地址栏 .../databases/ 后面那串"
  read -r -p "   粘贴后回车: " CF_DB_ID
}

CF_ACCOUNT_ID="${CF_ACCOUNT_ID:-}"
CF_API_TOKEN="${CF_API_TOKEN:-}"
CF_DB_ID="${CF_DB_ID:-}"

if [ -z "$CF_API_TOKEN" ]; then ask_setup; fi
auto_account || { bad "账户信息不完整，运行 bash deploy-worker.sh --reset 重来"; exit 1; }
auto_db

{
  echo "CF_ACCOUNT_ID=$CF_ACCOUNT_ID"
  echo "CF_API_TOKEN=$CF_API_TOKEN"
  echo "CF_DB_ID=$CF_DB_ID"
} > "$CONF"
chmod 600 "$CONF" 2>/dev/null
ok "配置已保存到 $CONF"

# ---------- 可选：只执行一段 SQL（建表用）----------
# 用法：bash deploy-worker.sh --sql cloudflare/schema-mail.sql
if [ "${1:-}" = "--sql" ]; then
  SQLFILE="${2:-}"
  [ -f "$SQLFILE" ] || SQLFILE="$REPO/$SQLFILE"
  if [ ! -f "$SQLFILE" ]; then bad "找不到 SQL 文件：${2:-}"; exit 1; fi
  say "在 D1 上执行 $SQLFILE"
  SQLJSON=$(python3 -c 'import json,sys;print(json.dumps({"sql":open(sys.argv[1],encoding="utf-8").read()}))' "$SQLFILE" 2>/dev/null)
  if [ -z "${SQLJSON:-}" ]; then bad "需要 python3 来转义 SQL"; exit 1; fi
  RESP=$(curl -s --max-time 60 -X POST \
    "$API/accounts/$CF_ACCOUNT_ID/d1/database/$CF_DB_ID/query" \
    -H "Authorization: Bearer $CF_API_TOKEN" \
    -H "Content-Type: application/json" \
    --data "$SQLJSON")
  if printf '%s' "$RESP" | grep -q '"success":[[:space:]]*true'; then
    ok "SQL 执行完成"
    echo "  随便查一下表：" 
    curl -s --max-time 30 -X POST "$API/accounts/$CF_ACCOUNT_ID/d1/database/$CF_DB_ID/query" \
      -H "Authorization: Bearer $CF_API_TOKEN" -H "Content-Type: application/json" \
      --data '{"sql":"SELECT name FROM sqlite_master WHERE type=\"table\" ORDER BY name"}' \
      | python3 -c 'import json,sys;d=json.load(sys.stdin);print("  现有表:", ", ".join(r["name"] for r in d["result"][0]["results"]))' 2>/dev/null
  else
    bad "SQL 执行失败"
    echo "$RESP" | head -c 500
    exit 1
  fi
  exit 0
fi

WORKER="$REPO/cloudflare/worker.js"
if [ ! -f "$WORKER" ]; then
  bad "找不到 $WORKER"
  echo "先在仓库目录里执行 git pull"
  exit 1
fi

# ---------- 2. 读线上现有配置，避免把兼容日期改坏 ----------
say "1/4 读取线上现有配置"
COMPAT=$(curl -s --max-time 20 \
  "$API/accounts/$CF_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME/settings" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  | sed -n 's/.*"compatibility_date"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
if [ -z "$COMPAT" ]; then
  COMPAT="2024-06-01"
  echo "  读不到兼容日期，使用保守值 $COMPAT"
else
  echo "  兼容日期: $COMPAT"
fi

# ---------- 3. 上传 ----------
say "2/4 上传 worker.js ($(wc -c < "$WORKER" | tr -d ' ') 字节)"
META_FILE=$(mktemp)
cat > "$META_FILE" <<EOF
{"main_module":"worker.js","compatibility_date":"$COMPAT","bindings":[{"type":"d1","name":"DB","id":"$CF_DB_ID"}]}
EOF

RESP=$(curl -s --max-time 90 -X PUT \
  "$API/accounts/$CF_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME" \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -F "metadata=@$META_FILE;type=application/json" \
  -F "worker.js=@$WORKER;type=application/javascript+module")
rm -f "$META_FILE"

if printf '%s' "$RESP" | grep -q '"success":[[:space:]]*true'; then
  ok "部署成功"
else
  bad "部署失败"
  echo "$RESP" | head -c 600
  echo
  exit 1
fi

# ---------- 4. 等待生效并验证 ----------
say "3/4 等待生效"
for i in 1 2 3 4 5 6 7 8; do
  sleep 3
  BODY=$(curl -s --max-time 15 "https://api.freezzxq.top/api/next-id")
  if printf '%s' "$BODY" | grep -q '"ok"'; then
    ok "接口正常：$BODY"
    break
  fi
  echo "  第 $i 次…还在生效"
  BODY=""
done

if [ -z "${BODY:-}" ]; then
  bad "接口没响应，去 Cloudflare 的 Logs 看看"
  exit 1
fi

say "4/4 确认限流表"
echo "  限流需要 D1 里有 rate_limit 表；没建的话执行："
echo "  CREATE TABLE IF NOT EXISTS rate_limit (k TEXT PRIMARY KEY, ts INTEGER, n INTEGER DEFAULT 1);"
echo
ok "全部完成"