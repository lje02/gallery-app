#!/bin/bash
# 把项目推送到 GitHub（在 VPS 上、项目根目录运行）
#
#   ./scripts/push-github.sh                      # 提交所有改动并推送，提交信息自动生成
#   ./scripts/push-github.sh -m "改了页头布局"      # 自定义提交信息
#   ./scripts/push-github.sh --dry-run            # 只看会提交什么，不提交不推送
#   ./scripts/push-github.sh --setup              # 重新配置远程仓库 / 密钥 / 分支
#
# 第一次运行会一步步问你：仓库地址、分支、提交者名字和邮箱；用 SSH 地址的话会自动生成一把
# 专用的部署密钥，把公钥打印出来，你加到 GitHub 仓库的 Deploy keys 里（要勾选 Allow write access）。
# 配置都保存在项目的 .git/config 里，以后直接运行就行，不会再问。
#
# 安全措施（这是最重要的部分）：
#   - 保证 .gitignore 里有 .env、backups/ 这些条目；已经被 git 跟踪的敏感文件会拦住并提示怎么处理
#   - 提交前扫描：敏感文件名（.env、私钥、数据库备份）、内容里的私钥 / 访问令牌 / 随机生成的密钥，
#     命中就中止，不会提交
#   - 单个文件超过 50MB 就中止（GitHub 单文件上限 100MB）
#   - 绝不 force push；推送被拒绝时只提示原因和处理办法
#
# 非交互用法（自动化）：
#   ./scripts/push-github.sh -y -m "msg" --remote git@github.com:你/仓库.git --branch main \
#       --name "你的名字" --email "你的邮箱"
set -euo pipefail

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

usage() {
  sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
}

MSG=""
ASSUME_YES=false
DRY_RUN=false
FORCE_SETUP=false
OPT_REMOTE=""
OPT_BRANCH=""
OPT_NAME=""
OPT_EMAIL=""

while [ $# -gt 0 ]; do
  case "$1" in
    -m|--message) MSG="${2:-}"; shift 2 ;;
    -y|--yes)     ASSUME_YES=true; shift ;;
    -n|--dry-run) DRY_RUN=true; shift ;;
    --setup)      FORCE_SETUP=true; shift ;;
    --remote)     OPT_REMOTE="${2:-}"; shift 2 ;;
    --branch)     OPT_BRANCH="${2:-}"; shift 2 ;;
    --name)       OPT_NAME="${2:-}"; shift 2 ;;
    --email)      OPT_EMAIL="${2:-}"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *) err "不认识的参数：$1"; echo; usage; exit 1 ;;
  esac
done

confirm() {
  # confirm "提示" —— -y 时直接通过
  [ "$ASSUME_YES" = true ] && return 0
  local ans
  read -rp "$1 [y/N]: " ans
  [ "$ans" = "y" ] || [ "$ans" = "Y" ]
}

# ---------------------------------------------------------------- 0. git 是否可用
if ! command -v git > /dev/null 2>&1; then
  warn "这台机器没有安装 git"
  if command -v apt-get > /dev/null 2>&1 && confirm "用 apt-get 安装 git 吗？"; then
    if [ "$(id -u)" -eq 0 ]; then apt-get update -qq && apt-get install -y -qq git; else sudo apt-get update -qq && sudo apt-get install -y -qq git; fi
  else
    err "请先安装 git 再运行"
    exit 1
  fi
fi

# ---------------------------------------------------------------- 1. .gitignore 必须挡住敏感文件
# 项目自带 .gitignore；这里只补缺的，防止被人改坏或删掉。
REQUIRED_IGNORES=(".env" ".env.*" "!.env.example" "backups/" "*.sql.gz" "*.bak" "node_modules/" ".next/")
touch .gitignore
ADDED_IGNORE=false
for pat in "${REQUIRED_IGNORES[@]}"; do
  if ! grep -qxF -- "$pat" .gitignore; then
    if [ "$ADDED_IGNORE" = false ]; then
      printf '\n# 由 scripts/push-github.sh 补充\n' >> .gitignore
      ADDED_IGNORE=true
    fi
    echo "$pat" >> .gitignore
    warn ".gitignore 缺少 ${pat}，已补上"
  fi
done

# ---------------------------------------------------------------- 2. 初始化仓库
IS_NEW_REPO=false
if [ ! -d .git ]; then
  git init -q
  IS_NEW_REPO=true
  ok "已初始化 git 仓库"
fi

HAS_REMOTE=false
git remote get-url origin > /dev/null 2>&1 && HAS_REMOTE=true

# ---------------------------------------------------------------- 3. 首次配置 / --setup
setup() {
  log "配置远程仓库"

  local url="$OPT_REMOTE"
  if [ -z "$url" ]; then
    local cur=""
    cur=$(git remote get-url origin 2>/dev/null || true)
    echo "GitHub 仓库地址（推荐 SSH 形式 git@github.com:用户名/仓库名.git）。"
    echo "建议仓库设成 Private，并且在 GitHub 上创建时不要勾选 README / .gitignore / License。"
    read -rp "仓库地址${cur:+ [当前: $cur]}: " url
    url="${url:-$cur}"
  fi
  if [ -z "$url" ]; then err "没有填仓库地址"; exit 1; fi

  case "$url" in
    git@*|ssh://*|https://*|http://*|/*|file://*) ;;
    *) err "看不懂这个地址：$url"; exit 1 ;;
  esac

  local branch="$OPT_BRANCH"
  if [ -z "$branch" ]; then
    local curb
    curb=$(git symbolic-ref --short -q HEAD 2>/dev/null || echo "main")
    read -rp "分支名 [${curb}]: " branch
    branch="${branch:-$curb}"
  fi
  # 把当前（还没有任何提交时是"未出生"的）分支切到想要的名字
  git symbolic-ref HEAD "refs/heads/${branch}"

  if git remote get-url origin > /dev/null 2>&1; then
    git remote set-url origin "$url"
  else
    git remote add origin "$url"
  fi
  ok "远程仓库：${url}（分支 ${branch}）"

  # 提交者身份：只写在这个仓库里，不动全局配置
  local name="$OPT_NAME" email="$OPT_EMAIL"
  [ -z "$name" ]  && name=$(git config user.name 2>/dev/null || true)
  [ -z "$email" ] && email=$(git config user.email 2>/dev/null || true)
  if [ -z "$name" ]; then read -rp "提交者名字: " name; fi
  if [ -z "$email" ]; then
    echo "提交者邮箱（想不暴露真实邮箱，可以用 GitHub 提供的 noreply 地址：数字ID+用户名@users.noreply.github.com）"
    read -rp "提交者邮箱: " email
  fi
  if [ -z "$name" ] || [ -z "$email" ]; then err "名字和邮箱都要填"; exit 1; fi
  git config user.name "$name"
  git config user.email "$email"

  # SSH 地址：生成这个项目专用的密钥，并让这个仓库只用这把密钥
  case "$url" in
    git@*|ssh://*)
      if ! command -v ssh-keygen > /dev/null 2>&1; then
        err "这台机器没有 ssh-keygen（OpenSSH 客户端），装一下再运行：apt-get install -y openssh-client"
        exit 1
      fi
      local key="${GITHUB_PUSH_KEY:-$HOME/.ssh/gallery_github}"
      mkdir -p "$(dirname "$key")"
      chmod 700 "$(dirname "$key")"
      if [ ! -f "$key" ]; then
        ssh-keygen -t ed25519 -N "" -C "gallery-vps-$(hostname)" -f "$key" > /dev/null
        ok "已生成部署密钥：${key}"
      else
        ok "沿用已有密钥：${key}"
      fi
      git config core.sshCommand "ssh -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

      echo
      echo "把下面这行公钥加到 GitHub："
      echo "  仓库 → Settings → Deploy keys → Add deploy key，勾选 Allow write access"
      echo "  （部署密钥只对这一个仓库有效，泄露了影响也只限于这个仓库）"
      echo
      cat "${key}.pub"
      echo
      if [ "$ASSUME_YES" = false ]; then
        read -rp "加好之后按回车继续…" _
      fi
      ;;
    https://*|http://*)
      warn "HTTPS 方式推送需要 GitHub 个人访问令牌（PAT）当密码，首次推送时会提示输入。"
      warn "更推荐改用 SSH 地址 + 部署密钥；用 HTTPS 的话令牌权限只给这个仓库的 Contents 读写。"
      ;;
  esac

  log "测试能不能连上远程仓库"
  if git ls-remote --heads origin > /dev/null 2>&1; then
    ok "连接成功"
  else
    warn "连不上远程仓库。常见原因：公钥还没加到 Deploy keys、仓库地址写错、VPS 访问不了 GitHub。"
    warn "可以先继续，推送时如果失败，处理完再重新运行脚本即可。"
  fi
}

if [ "$FORCE_SETUP" = true ] || [ "$HAS_REMOTE" = false ] || [ -n "$OPT_REMOTE" ]; then
  setup
elif [ -z "$(git config user.email 2>/dev/null || true)" ] || [ -z "$(git config user.name 2>/dev/null || true)" ]; then
  setup
fi

BRANCH=$(git symbolic-ref --short -q HEAD || true)
if [ -z "$BRANCH" ]; then err "当前不在任何分支上（detached HEAD），请先 git checkout 到一个分支"; exit 1; fi

# ---------------------------------------------------------------- 4. 本地还没有提交、但远程已有内容：接上远程的历史
HAS_COMMITS=false
git rev-parse --verify -q HEAD > /dev/null 2>&1 && HAS_COMMITS=true

if [ "$HAS_COMMITS" = false ] && git ls-remote --exit-code --heads origin "$BRANCH" > /dev/null 2>&1; then
  warn "远程仓库的 ${BRANCH} 分支已经有内容，而本地还没有任何提交。"
  echo "  可以把本地文件接到远程的历史后面：远程有、本地没有的文件会在这次提交里显示为删除，"
  echo "  下面的提交预览里会让你看到，确认后才会提交。"
  if confirm "接上远程的历史吗？（选 n 就中止，你可以换一个空仓库）"; then
    git fetch -q origin "$BRANCH"
    git reset -q FETCH_HEAD   # 默认 --mixed：只移动 HEAD 和暂存区，不动工作目录里的文件
    ok "已接上远程历史"
  else
    err "已中止。去 GitHub 上建一个空仓库，再用 --setup 换成新地址。"
    exit 1
  fi
fi

# ---------------------------------------------------------------- 5. 暂存并做安全检查
git add -A

STAGED=$(git diff --cached --name-only)

# 5.1 已经被跟踪的敏感文件：.gitignore 对已跟踪的文件不起作用，得先从索引里删掉
BAD_NAME_RE='(^|/)\.env(\.[^/]*)?$|(^|/)backups/|\.(pem|key|p12|pfx)$|(^|/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$|\.sql\.gz$'
BAD_FILES=$(echo "$STAGED" | grep -E "$BAD_NAME_RE" | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$BAD_FILES" ]; then
  err "要提交的文件里有敏感文件，已中止："
  echo "$BAD_FILES" | sed 's/^/    /'
  echo
  echo "  如果它们之前被 git 跟踪过，.gitignore 管不到，需要先从 git 里移除（本地文件保留）："
  echo "    git rm -r --cached <上面的文件或目录>"
  echo "  注意：如果它们已经推送到过 GitHub，里面的密码、密钥就算泄露了，必须去换掉，光删文件没用。"
  git reset -q
  exit 1
fi

# 5.2 单个文件太大
TOO_BIG=""
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  size=$(stat -c %s "$f" 2>/dev/null || stat -f %z "$f" 2>/dev/null || echo 0)
  if [ "$size" -gt $((50 * 1024 * 1024)) ]; then
    TOO_BIG="${TOO_BIG}    ${f}（$((size / 1024 / 1024))MB）\n"
  fi
done < <(git diff --cached --name-only -z)
if [ -n "$TOO_BIG" ]; then
  err "有单个文件超过 50MB（GitHub 单文件上限是 100MB），已中止："
  printf '%b' "$TOO_BIG"
  git reset -q
  exit 1
fi

# 5.3 内容里的密钥 / 令牌（只报文件名，不把内容打印出来）
if [ "${SKIP_SECRET_SCAN:-0}" != "1" ]; then
  SECRET_PATTERNS=(
    '-----BEGIN [A-Z ]*PRIVATE KEY-----'
    'AKIA[0-9A-Z]{16}'
    'gh[pousr]_[A-Za-z0-9]{36,}'
    'github_pat_[A-Za-z0-9_]{50,}'
    'xox[baprs]-[A-Za-z0-9-]{10,}'
    '(AUTH_SECRET|USER_AUTH_SECRET|PROXY_TRUST_SECRET|S3_SECRET_ACCESS_KEY|LOCAL_DB_PASSWORD|LOCAL_REDIS_PASSWORD)=[A-Za-z0-9/+]{32,}'
  )
  HITS=""
  for pat in "${SECRET_PATTERNS[@]}"; do
    # 排除脚本自己：它里面有这些模式的文字描述
    files=$(git grep --cached -lE -e "$pat" -- . ':!scripts/push-github.sh' 2>/dev/null || true)
    [ -n "$files" ] && HITS="${HITS}${files}"$'\n'
  done
  HITS=$(echo "$HITS" | sed '/^$/d' | sort -u)
  if [ -n "$HITS" ]; then
    err "这些文件的内容里像是有密钥、令牌或私钥，已中止："
    echo "$HITS" | sed 's/^/    /'
    echo
    echo "  把密钥挪进 .env（.env 不会被提交），代码里只读环境变量，再重新运行。"
    echo "  如果确认是误报（比如文档里的示例），可以临时跳过检查：SKIP_SECRET_SCAN=1 ./scripts/push-github.sh"
    git reset -q
    exit 1
  fi
fi
ok "安全检查通过（没有敏感文件、没有超大文件、没发现密钥）"

# ---------------------------------------------------------------- 6. 看看要提交什么
HAS_CHANGES=true
git diff --cached --quiet && HAS_CHANGES=false

AHEAD=0
if git rev-parse --verify -q "origin/${BRANCH}" > /dev/null 2>&1; then
  AHEAD=$(git rev-list --count "origin/${BRANCH}..HEAD" 2>/dev/null || echo 0)
elif [ "$HAS_COMMITS" = true ]; then
  AHEAD=1   # 远程还没有这个分支，本地已有提交，需要推送
fi

if [ "$HAS_CHANGES" = false ] && [ "$AHEAD" -eq 0 ]; then
  ok "没有任何改动，不需要推送"
  exit 0
fi

if [ "$HAS_CHANGES" = true ]; then
  echo
  log "这次要提交的改动："
  git diff --cached --stat | tail -n 25
  TOTAL=$(echo "$STAGED" | grep -c . || true)
  [ "$TOTAL" -gt 25 ] && echo "  …… 共 ${TOTAL} 个文件（只显示最后 25 行）"
fi
if [ "$AHEAD" -gt 0 ] && [ "$HAS_CHANGES" = false ]; then
  log "没有新的改动，但本地有 ${AHEAD} 个提交还没推送"
fi

if [ "$DRY_RUN" = true ]; then
  git reset -q
  ok "--dry-run：到此为止，没有提交也没有推送"
  exit 0
fi

echo
if ! confirm "确认提交并推送到 origin/${BRANCH} 吗？"; then
  git reset -q
  echo "已取消，什么都没有提交"
  exit 0
fi

# ---------------------------------------------------------------- 7. 提交
if [ "$HAS_CHANGES" = true ]; then
  if [ -z "$MSG" ]; then
    MSG="update: $(date '+%Y-%m-%d %H:%M:%S') from $(hostname)"
  fi
  git commit -q -m "$MSG"
  ok "已提交：${MSG}"
fi

# ---------------------------------------------------------------- 8. 推送（绝不 force）
log "推送到 origin/${BRANCH}"
PUSH_LOG=$(mktemp)
if git push -u origin "$BRANCH" > "$PUSH_LOG" 2>&1; then
  ok "推送成功"
  rm -f "$PUSH_LOG"
else
  cat "$PUSH_LOG" | sed 's/^/    /'
  echo
  err "推送失败。对照输出里的原因处理："
  if grep -qiE "Permission denied|publickey|could not read" "$PUSH_LOG"; then
    echo "  - 认证失败：公钥没加到 Deploy keys，或者没勾选 Allow write access；或者地址写错。"
    echo "    重新配置：./scripts/push-github.sh --setup"
  elif grep -qiE "rejected|non-fast-forward|fetch first" "$PUSH_LOG"; then
    echo "  - 远程有本地没有的提交（比如你在别处也推送过）。脚本不会强制覆盖，先合并再推："
    echo "      git pull --rebase origin ${BRANCH}"
    echo "    解决冲突（如果有）之后重新运行本脚本。"
  elif grep -qiE "large|100 MB|exceeds" "$PUSH_LOG"; then
    echo "  - 有文件超过 GitHub 的大小限制，需要从提交里移除（见 git filter-repo 或重新提交）。"
  else
    echo "  - 其他原因，看上面的输出。提交已经保存在本地，处理完重新运行本脚本即可。"
  fi
  rm -f "$PUSH_LOG"
  exit 1
fi

echo
REMOTE_URL=$(git remote get-url origin)
ok "完成：${REMOTE_URL}（分支 ${BRANCH}，最新提交 $(git rev-parse --short HEAD)）"
