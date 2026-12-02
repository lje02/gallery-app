# syntax=docker/dockerfile:1
# ↑ 必须是文件第一行：启用 BuildKit 的 --mount=type=secret 语法，
# 下面 npm run build 那一步要用它来避免 DATABASE_URL 写进 ARG/ENV。

# 基础镜像故意锁死到具体小版本（而不是用 node:24-alpine 这种浮动 tag），
# 这样每次 build 用的 Node 版本是确定的、可复现的，升级 Node 变成一个显式的
# "改这三行 + 提交"的动作，留痕、可回滚，不会在某次不知情的重新构建里悄悄换掉。
#
# 不用自己盯着 https://nodejs.org/en/blog/vulnerability 看：仓库根目录的
# renovate.json 配了 Renovate，它会定期检测 Docker Hub 上有没有新的
# node:*-alpine 版本，自动开一个 PR 把下面三行改掉（三个 stage 分到同一个 PR
# 里一起改，不会出现三个 stage 版本不一致的情况）。看到 PR 之后照常 review
# changelog / 安全公告，确认没问题再合并——不会自动合并。
#
# 注：nodejs.org 发版和 Docker Hub 官方镜像同步之间通常有几小时到一两天的窗口。
# 2026-11-11 官方发布的 24.22.3（修 http2、tls/http 两个 HIGH 级漏洞）已同步出 -alpine 镜像，
# 下面三行已经跟着升到 24.22.3-alpine。
# ---- 依赖安装 ----
FROM node:24.22.3-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

# ---- 构建 ----
FROM node:24.22.3-alpine AS builder
RUN apk add --no-cache openssl
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# next.config.js 的图片域名白名单在这一步就会写死进构建产物，
# 必须在这里就能拿到真实值，光靠运行时的 .env 是不够的（那是启动容器时才生效）
ARG S3_PUBLIC_HOSTNAME
ENV S3_PUBLIC_HOSTNAME=$S3_PUBLIC_HOSTNAME

# 根布局（app/layout.tsx）在设置了站点 Logo 后会调用 lib/r2.ts 的 publicUrl()
# 拼 Logo 图片地址，这个函数直接读 process.env.S3_PUBLIC_URL，构建期不传的话
# 拿到的是 undefined，prerender 时 undefined.replace(...) 直接把构建炸掉
ARG S3_PUBLIC_URL
ENV S3_PUBLIC_URL=$S3_PUBLIC_URL

# NEXT_PUBLIC_ 开头的变量会被 next build 直接写死进前端 JS 包里，不是运行时读取的——
# 光靠容器启动时 env_file 挂进去的 .env 是不够的，那时候前端代码早就构建完了。
# 没传的话 app/components/TurnstileWidget.tsx 里 siteKey 恒为 undefined，
# 组件直接 return null 不渲染，用户永远拿不到 token，注册接口的人机验证必然失败。
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY
ENV NEXT_PUBLIC_TURNSTILE_SITE_KEY=$NEXT_PUBLIC_TURNSTILE_SITE_KEY

RUN npx prisma generate

# next build 阶段会尝试预渲染静态/ISR页面（比如 /tags），根布局又会查
# siteSetting/navLink，所以构建时也得能连上库，跟运行时用同一个 DATABASE_URL。
#
# 这里改用 BuildKit secret 挂载而不是 ARG/ENV：DATABASE_URL 含数据库明文密码，
# 用 ARG 传的话会被固化进这一层的镜像历史（docker history 能直接读出来），哪怕
# 最终 runner 阶段没有 COPY 这层也一样——builder 中间层只要留在本地 cache 或被
# push 到 registry，密码就泄露了。secret mount 只在这一条 RUN 命令的进程环境里
# 存在，命令结束就没了，不会写进任何层。对应 docker-compose.yml 里的
# secrets.database_url（源是宿主机的 DATABASE_URL 环境变量）。
RUN --mount=type=secret,id=database_url \
    DATABASE_URL="$(cat /run/secrets/database_url)" npm run build

# 把 create-admin 脚本打包成一个独立的 .cjs 文件。
# 这样运行时容器不需要再装 tsx/esbuild，也不用操心 lib/ 目录有没有一起拷进去——
# bcryptjs 和 lib/password.ts 都被打包进这一个文件里了，只有 @prisma/client 保持外部引用
# （运行时从 node_modules 正常加载，不能打包进去，因为它内部关联着生成好的查询引擎二进制文件）。
RUN npx esbuild prisma/create-admin.ts --bundle --platform=node --format=cjs \
      --outfile=prisma/create-admin.cjs --external:@prisma/client

# 定时发布脚本照搬同一套模式打包成 .cjs，见 README「定时发布」那节的 crontab 用法
RUN npx esbuild prisma/publish-scheduled.ts --bundle --platform=node --format=cjs \
      --outfile=prisma/publish-scheduled.cjs --external:@prisma/client

# 拼音搜索字段的一次性回填脚本，同样打包成 .cjs，见 README「拼音搜索」那节的用法
RUN npx esbuild prisma/backfill-title-pinyin.ts --bundle --platform=node --format=cjs \
      --outfile=prisma/backfill-title-pinyin.cjs --external:@prisma/client

# ---- 运行 ----
FROM node:24.22.3-alpine AS runner
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

COPY --from=builder /app/node_modules/prisma ./node_modules/prisma
COPY --from=builder /app/node_modules/.bin ./node_modules/.bin
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "server.js"]
