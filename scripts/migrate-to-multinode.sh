#!/bin/bash
# 把"单机模式"（数据库和 Redis 跟应用在同一台机器上，docker-compose.local-db.yml）
# 迁移成"多节点模式"（数据库和 Redis 在 WireGuard 内网里的共享实例上）。
#
# 在现在这台单机上、项目根目录运行：./scripts/migrate-to-multinode.sh
#
# 做的事（每一步都会先让你确认）：
#   1. 检查当前确实是单机模式，连通并检查你给的共享库 / 共享 Redis
#   2. 停掉 web（站点这时不可用，通常一两分钟），备份本机数据库
#   3. 把数据导进共享库（单个事务，失败会整体回滚，不会留下半个库），核对关键表的行数
#   4. 备份 .env，停掉本机的数据库容器，改 .env 指向共享库，重新启动 web
#
# 不会做的事：不会删除本机的数据卷（gallery-pgdata / gallery-redisdata），留着做回滚用。
# 第二个节点怎么加，脚本最后会打印出来。
set -eE
set -o pipefail

cd "$(dirname "$0")/.."

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

log()  { echo -e "${BLUE}==>${NC} $1"; }
ok()   { echo -e "${GREEN}✓${NC} $1"; }
warn() { echo -e "${YELLOW}!${NC} $1"; }
err()  { echo -e "${RED}✗${NC} $1"; }

# 把连接串里的密码遮掉再显示
mask_url() { echo "$1" | sed -E 's#(://[^:/@]+:)[^@]*@#\1****@#'; }

# 在 .env 里设置 KEY=VALUE：先删掉已有的同名有效行，再追加到末尾。
# 用 cat > 写回而不是 mv，保留 .env 原来的权限和属主。
set_env() {
  local key="$1" value="$2" tmp
  tmp=$(mktemp)
  grep -v "^${key}=" .env > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
}

# ---- 出错时的善后：切换 .env 之前出错，单机环境原样没动，把 web 重新拉起来 ----
SWITCHED=false
STOPPED_WEB=false
on_fail() {
  local code=$?
  trap - ERR
  echo
  err "迁移中途出错（退出码 ${code}）"
  if [ "$SWITCHED" = false ]; then
    if [ "$STOPPED_WEB" = true ]; then
      warn "还没改动 .env，单机环境是完整的，正在把 web 重新启动…"
      docker compose start web > /dev/null 2>&1 || warn "web 没起来，手动执行：docker compose start web"
    fi
    echo "  本机数据库没有被改动，排查完问题可以重新运行这个脚本。"
  else
    warn "已经改过 .env，现在的状态要人工确认。回滚办法见下面："
    print_rollback
  fi
  exit "$code"
}
trap on_fail ERR

print_rollback() {
  echo "  回滚到单机模式（共享库里新写入的数据不会带回来）："
  echo "    cp ${ENV_BACKUP:-.env.bak-before-multinode-*} .env"
  echo "    docker compose up -d"
}

# ---- 0. 前置检查 ----
log "检查当前环境"

if [ ! -f .env ]; then
  err "找不到 .env，请在项目根目录运行"
  exit 1
fi
# shellcheck disable=SC1091
set -a; source .env; set +a

if ! echo "${COMPOSE_FILE:-}" | grep -q "docker-compose.local-db.yml"; then
  err ".env 里没有启用 docker-compose.local-db.yml，当前看起来不是单机模式，不需要迁移"
  exit 1
fi
SRC_URL="${DATABASE_URL:-}"
if [ -z "$SRC_URL" ]; then
  err ".env 里没有 DATABASE_URL"
  exit 1
fi

for cmd in docker psql pg_dump gzip; do
  if ! command -v "$cmd" > /dev/null 2>&1; then
    err "本机缺少 ${cmd}（psql / pg_dump 是 PostgreSQL 客户端工具，装法见 scripts/first-deploy.sh 或 backup.sh 里的提示）"
    exit 1
  fi
done

if ! psql "$SRC_URL" -Atc "SELECT 1" > /dev/null 2>&1; then
  err "连不上本机数据库，先确认容器在运行：docker compose ps"
  exit 1
fi
ok "当前是单机模式，本机数据库可连接"

# ---- 1. 共享库 / 共享 Redis 的连接信息 ----
echo
echo "需要共享库和共享 Redis 的连接串（pg-redis-shared.sh 部署的，走 WireGuard 内网）。"
echo "输入时不回显，回车确认。"
echo
read -rsp "共享库 DATABASE_URL（postgresql://用户:密码@WG的IP:5432/库名）: " DST_URL; echo
read -rsp "共享 Redis REDIS_URL（redis://:密码@WG的IP:6379）: " DST_REDIS; echo
read -rp  "这台机器的 WireGuard IP（web 只绑这个内网地址；留空 = 保持 127.0.0.1，前面用本机 nginx 转发）: " WG_IP_INPUT

case "$DST_URL" in postgresql://*|postgres://*) ;; *) err "DATABASE_URL 应该以 postgresql:// 开头"; exit 1 ;; esac
case "$DST_REDIS" in redis://*|rediss://*) ;; *) err "REDIS_URL 应该以 redis:// 开头"; exit 1 ;; esac
if [ "$DST_URL" = "$SRC_URL" ]; then
  err "共享库地址跟本机数据库是同一个，没法迁移"
  exit 1
fi

log "检查共享库"
if ! psql "$DST_URL" -Atc "SELECT 1" > /dev/null 2>&1; then
  err "连不上共享库（WireGuard 是否连通？连接串是否正确？）：$(mask_url "$DST_URL")"
  exit 1
fi
SRC_MAJOR=$(( $(psql "$SRC_URL" -Atc "SHOW server_version_num") / 10000 ))
DST_MAJOR=$(( $(psql "$DST_URL" -Atc "SHOW server_version_num") / 10000 ))
if [ "$DST_MAJOR" -lt "$SRC_MAJOR" ]; then
  err "共享库是 PostgreSQL ${DST_MAJOR}，比本机的 ${SRC_MAJOR} 低，低版本一般导不进高版本的备份，先升级共享库"
  exit 1
fi
ok "共享库可连接（PostgreSQL ${DST_MAJOR}，本机是 ${SRC_MAJOR}）"

DST_TABLES=$(psql "$DST_URL" -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")
if [ "$DST_TABLES" -gt 0 ]; then
  warn "共享库的 public 里已经有 ${DST_TABLES} 张表。继续的话，同名的表会被本机的数据覆盖（会先给共享库留一份快照）"
fi

log "检查共享 Redis"
if timeout 20 docker run --rm --network host redis:7-alpine redis-cli -u "$DST_REDIS" ping 2>/dev/null | grep -q PONG; then
  ok "共享 Redis 可连接"
else
  err "连不上共享 Redis（WireGuard 是否连通？密码是否正确？）：$(mask_url "$DST_REDIS")"
  exit 1
fi

# ---- 2. 确认 ----
echo
echo "即将执行："
echo "  1. 停掉 web（站点暂时不可用，数据库较小的话一两分钟）"
echo "  2. 备份本机数据库，导入共享库，核对数据"
echo "  3. 停掉本机 PostgreSQL / Redis 容器（数据卷保留），.env 改成指向共享库，重启 web"
echo "  共享库：$(mask_url "$DST_URL")"
echo
read -rp "确认开始吗？输入 yes 继续: " CONFIRM
if [ "$CONFIRM" != "yes" ]; then
  echo "已取消，什么都没有改动"
  exit 0
fi

# ---- 3. 停 web，备份 ----
log "停止 web（避免迁移期间有新写入）"
docker compose stop web
STOPPED_WEB=true

log "备份本机数据库（常规备份，会按 backup.sh 的规则留存/上传 R2）"
MARKER=$(mktemp)
./scripts/backup.sh
STD_BACKUP=$(ls -t backups/backup-*.sql.gz 2>/dev/null | head -1)
if [ -z "$STD_BACKUP" ] || [ ! "$STD_BACKUP" -nt "$MARKER" ]; then
  err "没找到刚生成的备份文件，不继续"
  rm -f "$MARKER"
  exit 1
fi
rm -f "$MARKER"
ok "常规备份：${STD_BACKUP}"

# 迁移专用导出：不带属主和权限信息（共享库里的角色名可能跟本机不一样，带着会导入失败）
TS=$(date +%Y%m%d-%H%M%S)
MIGRATE_FILE="backups/migrate-${TS}.sql.gz"
log "导出迁移用的数据"
pg_dump "$SRC_URL" --clean --if-exists --no-owner --no-privileges | gzip > "$MIGRATE_FILE"
if [ "$(gzip -dc "$MIGRATE_FILE" 2>/dev/null | head -c 2)" != "--" ]; then
  err "导出内容看起来是空的或不完整"
  rm -f "$MIGRATE_FILE"
  exit 1
fi
ok "迁移文件：${MIGRATE_FILE}"

# ---- 4. 导入共享库 ----
if [ "$DST_TABLES" -gt 0 ]; then
  log "给共享库原有数据留一份快照"
  DST_SNAPSHOT="backups/before-migrate-target-${TS}.sql.gz"
  pg_dump "$DST_URL" --clean --if-exists | gzip > "$DST_SNAPSHOT"
  ok "已保存到 ${DST_SNAPSHOT}"
fi

log "导入共享库（单个事务，失败会整体回滚）"
gunzip -c "$MIGRATE_FILE" | psql "$DST_URL" -v ON_ERROR_STOP=1 --single-transaction -q > /dev/null
ok "导入完成"

# ---- 5. 核对数据 ----
log "核对关键表的行数"
MISMATCH=false
for t in Album Photo AdminUser; do
  a=$(psql "$SRC_URL" -Atc "SELECT count(*) FROM \"$t\"" 2>/dev/null || echo "?")
  b=$(psql "$DST_URL" -Atc "SELECT count(*) FROM \"$t\"" 2>/dev/null || echo "?")
  if [ "$a" = "$b" ] && [ "$a" != "?" ]; then
    ok "${t}：${a} = ${b}"
  else
    err "${t}：本机 ${a}，共享库 ${b}"
    MISMATCH=true
  fi
done
if [ "$MISMATCH" = true ]; then
  err "行数对不上，不切换。本机数据库没有被改动，重新启动 web 后可以继续用单机模式"
  false  # 触发 on_fail，把 web 拉起来
fi

# ---- 6. 切换 ----
log "停掉本机 PostgreSQL / Redis 容器（数据卷保留）"
# 必须在改 .env 之前执行：这时 COMPOSE_FILE 还指向叠加文件，compose 才知道要停哪些服务
docker compose down
SWITCHED=true

ENV_BACKUP=".env.bak-before-multinode-${TS}"
cp -p .env "$ENV_BACKUP"
ok ".env 已备份为 ${ENV_BACKUP}"

# 注释掉单机模式的配置（保留着，回滚时好找）
sed -i.tmp \
  -e 's/^COMPOSE_FILE=/# COMPOSE_FILE=/' \
  -e 's/^LOCAL_DB_PASSWORD=/# LOCAL_DB_PASSWORD=/' \
  -e 's/^LOCAL_REDIS_PASSWORD=/# LOCAL_REDIS_PASSWORD=/' \
  -e 's/^LOCAL_DB_PORT=/# LOCAL_DB_PORT=/' \
  -e 's/^LOCAL_REDIS_PORT=/# LOCAL_REDIS_PORT=/' \
  .env
rm -f .env.tmp

set_env DATABASE_URL "$DST_URL"
set_env REDIS_URL "$DST_REDIS"
if [ -n "$WG_IP_INPUT" ]; then
  set_env WG_IP "$WG_IP_INPUT"
fi
# 前面 source .env 时这些变量被导出进了当前 shell，而 docker compose 里 shell 环境变量的优先级高于 .env：
# 不清掉的话，下面的 docker compose 会继续叠加本机数据库文件、继续用旧的连接串和旧的 WG_IP。
# 清掉之后 compose 会自己重新读刚改好的 .env。
unset COMPOSE_FILE LOCAL_DB_PASSWORD LOCAL_REDIS_PASSWORD LOCAL_DB_PORT LOCAL_REDIS_PORT DATABASE_URL REDIS_URL WG_IP
ok ".env 已改为指向共享库"

log "用新配置启动 web"
docker compose up -d

CID=$(docker compose ps -q web)
HEALTHY=false
for i in $(seq 1 45); do
  STATUS=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$CID" 2>/dev/null || echo "unknown")
  if [ "$STATUS" = "healthy" ] || [ "$STATUS" = "running" ]; then
    HEALTHY=true
    break
  fi
  sleep 2
done

echo
if [ "$HEALTHY" = true ]; then
  ok "迁移完成，web 已经在用共享库了"
else
  warn "web 90 秒内没有变成健康状态，去看日志：docker compose logs --tail=100 web"
  print_rollback
fi

cat <<EOF

后续：

  1. 打开站点，登录后台，看几个图集和照片是否正常。

  2. 加第二个节点（在新机器上）：
       - 装好 Docker，加入同一个 WireGuard mesh，clone 本项目
       - 把这台机器的 .env 复制过去（里面的 AUTH_SECRET / USER_AUTH_SECRET 必须所有节点一模一样，
         否则登录会在节点之间来回掉线），只改 WG_IP 为新机器自己的 WireGuard IP：
           scp .env 新机器:/项目目录/.env
       - 在新机器上：docker compose up -d --build
       - 不要在新机器上重新跑 first-deploy.sh（它会重新生成密钥、再创建一次管理员）
       - 用 nginx-gateway.sh 在前面做负载均衡，上游指向各节点的 WireGuard IP:3000

  3. 如果用了外部 cron 做定时发布，只让其中一个节点跑。

  4. 回滚（共享库里迁移后新写入的数据不会带回来）：
       cp ${ENV_BACKUP} .env && docker compose up -d

  5. 稳定运行一两周之后，再回收本机数据库的数据卷（不可恢复，确认不需要回滚了再做）：
       docker volume ls | grep -E 'gallery-(pgdata|redisdata)'
       docker volume rm <上面列出的两个卷名>
EOF
