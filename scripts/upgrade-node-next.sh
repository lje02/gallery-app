#!/bin/bash
# 一键升级 Node 基础镜像（Dockerfile）和 Next.js（package.json + package-lock.json）
# 用法：
#   ./scripts/upgrade-node-next.sh --check       只检查有没有新版本，不改任何文件
#   ./scripts/upgrade-node-next.sh               检查 + 显示变更 + 确认后升级
#   ./scripts/upgrade-node-next.sh --yes         跳过确认直接升级
#   ./scripts/upgrade-node-next.sh --verify      升级后再跑一遍 tsc 类型检查
#   ./scripts/upgrade-node-next.sh --node-only   只升 Node
#   ./scripts/upgrade-node-next.sh --next-only   只升 Next
#
# 规则：
#   - Node：只在当前大版本内升到最新 LTS 小版本（比如 24.x -> 最新 24.x LTS），
#     不会跨大版本；并且会先确认 Docker Hub 上已经有对应的 -alpine 镜像，
#     官方发版和镜像同步之间有时差，没同步出来就先跳过，过一两天再跑。
#   - Next：只在当前大版本内升到最新稳定版（不装 canary/rc），
#     eslint-config-next 跟着一起升到同一个版本。
#   - 跟 renovate.json 不冲突：Renovate 每周一自动开 PR，这个脚本是紧急安全更新时手动立即跑。
#   - 脚本只改文件，不 commit、不部署。升完自己 review diff，再走 ./scripts/deploy.sh。
set -e
set -o pipefail

cd "$(dirname "$0")/.."

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

ok()   { echo -e "${GREEN}✓${NC} $1"; }
warn() { echo -e "${YELLOW}!${NC} $1"; }
err()  { echo -e "${RED}✗${NC} $1"; }

CHECK_ONLY=0
ASSUME_YES=0
VERIFY=0
DO_NODE=1
DO_NEXT=1

for arg in "$@"; do
  case "$arg" in
    --check)     CHECK_ONLY=1 ;;
    --yes|-y)    ASSUME_YES=1 ;;
    --verify)    VERIFY=1 ;;
    --node-only) DO_NEXT=0 ;;
    --next-only) DO_NODE=0 ;;
    -h|--help)   sed -n '2,20p' "$0"; exit 0 ;;
    *) err "未知参数：$arg（--help 看用法）"; exit 1 ;;
  esac
done

command -v curl >/dev/null 2>&1 || { err "缺少命令：curl"; exit 1; }

# 宿主机不一定装了 node/npm（项目是用 Docker 部署的，服务器上通常没有）。
# 没有的话自动改用 Docker 里的 node 镜像来跑 node/npm 命令，镜像版本跟 Dockerfile 一致，
# 这样生成的 package-lock.json 跟构建镜像时用的 npm 是同一个版本，不会出现锁文件格式不一致。
DOCKERFILE_NODE=$(grep -m1 -oE 'FROM node:[0-9]+\.[0-9]+\.[0-9]+-alpine' Dockerfile | sed -E 's/FROM node:([0-9.]+)-alpine/\1/' || true)
DOCKER_NODE_IMAGE="node:${DOCKERFILE_NODE}-alpine"

if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  USE_DOCKER_NODE=0
elif command -v docker >/dev/null 2>&1; then
  USE_DOCKER_NODE=1
  warn "宿主机没有 node/npm，改用 Docker 镜像 ${DOCKER_NODE_IMAGE} 来执行"
else
  err "既没有 node/npm，也没有 docker，没法继续。请安装其中之一。"
  exit 1
fi

# --user 保证容器里生成/改写的文件属于当前用户，不会变成 root 的；
# HOME=/tmp 是因为这个用户在容器里没有家目录，npm 缓存要有个可写的地方。
docker_node() {
  docker run --rm -i --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$PWD":/app -w /app "$DOCKER_NODE_IMAGE" "$@"
}
node_run() { if [ "$USE_DOCKER_NODE" = 1 ]; then docker_node node "$@"; else node "$@"; fi; }
npm_run()  { if [ "$USE_DOCKER_NODE" = 1 ]; then docker_node npm "$@";  else npm "$@";  fi; }

# a 严格大于 b 时返回 0
version_gt() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]
}

NODE_FROM=""
NODE_TO=""
NEXT_FROM=""
NEXT_TO=""

# ---------------- Node ----------------
if [ "$DO_NODE" = 1 ]; then
  echo -e "${BLUE}== 检查 Node 基础镜像 ==${NC}"

  NODE_FROM=$(grep -m1 -oE 'FROM node:[0-9]+\.[0-9]+\.[0-9]+-alpine' Dockerfile | sed -E 's/FROM node:([0-9.]+)-alpine/\1/' || true)
  if [ -z "$NODE_FROM" ]; then
    err "Dockerfile 里没找到形如 node:X.Y.Z-alpine 的 FROM 行"
    exit 1
  fi
  NODE_MAJOR="${NODE_FROM%%.*}"

  # index.json 按时间倒序，第一个匹配当前大版本且标了 LTS 的就是最新
  LATEST_NODE=$(curl -fsSL --max-time 20 https://nodejs.org/dist/index.json | node_run -e "
    let s = '';
    process.stdin.on('data', d => s += d).on('end', () => {
      const major = process.argv[1];
      const hit = JSON.parse(s).find(r => r.version.startsWith('v' + major + '.') && r.lts);
      if (hit) console.log(hit.version.slice(1));
    });
  " "$NODE_MAJOR")

  if [ -z "$LATEST_NODE" ]; then
    err "没能从 nodejs.org 查到 Node ${NODE_MAJOR}.x 的最新 LTS"
    exit 1
  fi

  echo "当前：$NODE_FROM    最新 LTS（${NODE_MAJOR}.x）：$LATEST_NODE"

  if ! version_gt "$LATEST_NODE" "$NODE_FROM"; then
    ok "Node 已经是最新"
  elif ! curl -fsS -o /dev/null --max-time 20 \
        "https://hub.docker.com/v2/repositories/library/node/tags/${LATEST_NODE}-alpine"; then
    warn "Docker Hub 上还没有 node:${LATEST_NODE}-alpine（官方镜像同步有时差），Node 先跳过，过一两天再跑"
  else
    NODE_TO="$LATEST_NODE"
    warn "可升级：Node $NODE_FROM -> $NODE_TO"
  fi
fi

# ---------------- Next ----------------
if [ "$DO_NEXT" = 1 ]; then
  echo
  echo -e "${BLUE}== 检查 Next.js ==${NC}"

  # 以锁文件里实际装的版本为准（package.json 的 ^ 范围可能比实际装的低）
  NEXT_FROM=$(node_run -p "
    const lock = require('./package-lock.json');
    (lock.packages['node_modules/next'] || {}).version ||
      require('./package.json').dependencies.next.replace(/^[^0-9]*/, '')
  ")
  NEXT_MAJOR="${NEXT_FROM%%.*}"

  # npm 的范围查询默认不含预发布版本，所以不会升到 canary/rc
  LATEST_NEXT=$(npm_run view "next@^${NEXT_MAJOR}" version --json | node_run -e "
    let s = '';
    process.stdin.on('data', d => s += d).on('end', () => {
      const v = JSON.parse(s);
      console.log((Array.isArray(v) ? v : [v]).join('\n'));
    });
  " | sort -V | tail -1)

  if [ -z "$LATEST_NEXT" ]; then
    err "没能从 npm 查到 next@${NEXT_MAJOR}.x 的最新版本"
    exit 1
  fi

  echo "当前：$NEXT_FROM    最新（${NEXT_MAJOR}.x）：$LATEST_NEXT"

  if version_gt "$LATEST_NEXT" "$NEXT_FROM"; then
    NEXT_TO="$LATEST_NEXT"
    warn "可升级：Next.js $NEXT_FROM -> $NEXT_TO"
  else
    ok "Next.js 已经是最新"
  fi
fi

echo
if [ -z "$NODE_TO" ] && [ -z "$NEXT_TO" ]; then
  ok "没有需要升级的内容"
  exit 0
fi

if [ "$CHECK_ONLY" = 1 ]; then
  warn "--check 模式，不做任何修改"
  exit 0
fi

if [ "$ASSUME_YES" != 1 ]; then
  read -r -p "确认升级？[y/N] " ANSWER
  case "$ANSWER" in
    y|Y|yes|YES) ;;
    *) echo "已取消"; exit 0 ;;
  esac
fi

# ---------------- 执行升级 ----------------
if [ -n "$NODE_TO" ]; then
  echo
  echo -e "${BLUE}== 升级 Dockerfile 里的 Node ==${NC}"
  # 三个 stage（deps/builder/runner）一起改，保证版本一致
  sed -i.bak -E "s#^(FROM node:)[0-9]+\.[0-9]+\.[0-9]+(-alpine)#\1${NODE_TO}\2#" Dockerfile
  rm -f Dockerfile.bak

  COUNT=$(grep -cE "^FROM node:${NODE_TO//./\\.}-alpine" Dockerfile || true)
  TOTAL=$(grep -cE '^FROM node:' Dockerfile || true)
  if [ "$COUNT" != "$TOTAL" ]; then
    err "Dockerfile 里有 FROM node 行没被改到（$COUNT/$TOTAL），请手动检查"
    exit 1
  fi
  ok "Dockerfile：$COUNT 个 stage 已改为 node:${NODE_TO}-alpine"
  DOCKER_NODE_IMAGE="node:${NODE_TO}-alpine"
fi

if [ -n "$NEXT_TO" ]; then
  echo
  echo -e "${BLUE}== 升级 Next.js ==${NC}"
  # 用 --package-lock-only 在宿主机/容器里都只更新 package.json 和锁文件，
  # 不往项目目录里装 node_modules（服务器上是 Docker 构建，不需要）
  npm_run install --package-lock-only "next@^${NEXT_TO}" "eslint-config-next@^${NEXT_TO}"
  ok "package.json / package-lock.json 已更新到 next@${NEXT_TO}"
fi

if [ "$VERIFY" = 1 ]; then
  echo
  echo -e "${BLUE}== 类型检查 ==${NC}"
  if [ ! -d node_modules ]; then
    warn "项目目录里没有 node_modules，跳过类型检查（Docker 构建时 next build 本身会做类型检查）"
  else
    npm_run exec -- tsc --noEmit
    ok "tsc 通过"
  fi
fi

echo
ok "完成。下一步："
echo "  1. git diff 看一下改动（Dockerfile / package.json / package-lock.json）"
echo "  2. 本地或 CI 跑一次 npm run build 确认能构建"
echo "  3. ./scripts/deploy.sh 重新构建镜像并发布"
