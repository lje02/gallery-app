# Cloudflare 配置：安全、限流、缓存规则

本文按这个项目的实际路由、应用自带的限流和缓存头来写。文中的 `example.com` 换成你的主域名，
`images.example.com` 换成你的图片（对象存储）域名。

> 套餐额度以 Cloudflare 后台和官方文档为准（2026 年 8 月的文档）：
> 免费版自定义规则 5 条、不支持正则；限流规则 1 条，统计周期和封禁时长只能选 10 秒；缓存规则 10 条。

## 0. 先决条件（比规则本身更重要）

### 0.1 让源站拿到真实访客 IP

应用的限流（`lib/client-ip.ts`）读的是反代传来的 `X-Real-IP`。放到 Cloudflare 后面之后，
如果不处理，应用看到的所有访客都是 Cloudflare 的少数几个出口 IP，同一个 IP 的请求会被合并计数，
正常用户会被误伤成 429。

在 nginx 网关（`nginx-gateway.sh` 管理的站点配置，或你自己的 nginx）里：

```bash
# 用 Cloudflare 官方公布的 IP 段生成配置（IP 段会变，建议做成定时任务每周更新）
{
  for ip in $(curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6); do
    echo "set_real_ip_from $ip;"
  done
  echo "real_ip_header CF-Connecting-IP;"
} | sudo tee /etc/nginx/conf.d/cloudflare-realip.conf
```

然后在反代到 web 的 location 里，把真实 IP 和信任密钥传给应用：

```nginx
proxy_set_header X-Real-IP $remote_addr;                 # realip 模块处理后，这里就是访客真实 IP
proxy_set_header X-Forwarded-For $remote_addr;           # 覆盖，不要透传客户端自己带来的
proxy_set_header X-Proxy-Trust-Secret "与 .env 里 PROXY_TRUST_SECRET 相同的值";
```

> 如果 `.env` 里配了 `PROXY_TRUST_SECRET`，但反代没带这个头，应用会把**所有请求**都当成 `unknown` 这一个 IP，
> 登录限流会变成全站共用一个桶。上线后试着正常登录几次，确认没有被误锁。

### 0.2 源站只放行 Cloudflare

只允许 Cloudflare 的 IP 段访问 80/443（防火墙或云厂商安全组），否则别人直接访问源站 IP 就绕过了所有规则。
例如 ufw（先确认你自己的 SSH 不会被挡）：

```bash
for ip in $(curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6); do
  sudo ufw allow proto tcp from "$ip" to any port 443
done
```

也可以用 Cloudflare Tunnel，源站不开任何公网端口。

### 0.3 站点设置

- SSL/TLS 模式用 **Full (strict)**，开 Always Use HTTPS。
- **关闭** Rocket Loader、Email Address Obfuscation：它们会改写页面，Next 的 hydration 会出错。
- 图片域名上**不要**开 Polish、Mirage 这类会重新压缩图片的功能，会破坏原图。
- Tiered Cache（分层缓存）可以打开，免费版就有。

## 1. WAF 自定义规则（免费版最多 5 条）

### 规则 1：后台和后台接口 → Managed Challenge

```
starts_with(http.request.uri.path, "/monkey") or starts_with(http.request.uri.path, "/api/monkey")
```

打开后台页面先过一次验证，之后后台里的接口请求会带着验证通过的 cookie，不会被挡。
如果你的 IP 固定，更好的做法是在上面的条件后面加 `and not ip.src in {你的IP}`，动作改成 Block。

### 规则 2：扫描探测路径 → Block

和 `proxy.ts` 里的 `SCAN_PATTERN` 保持一致，让这些请求到不了源站：

```
starts_with(lower(http.request.uri.path), "/wp-") or
starts_with(lower(http.request.uri.path), "/.env") or
starts_with(lower(http.request.uri.path), "/.git") or
starts_with(lower(http.request.uri.path), "/.aws") or
starts_with(lower(http.request.uri.path), "/.ssh") or
starts_with(lower(http.request.uri.path), "/phpmyadmin") or
starts_with(lower(http.request.uri.path), "/pma") or
starts_with(lower(http.request.uri.path), "/administrator") or
lower(http.request.uri.path) contains "xmlrpc.php" or
lower(http.request.uri.path) in {"/admin" "/config"} or
ends_with(lower(http.request.uri.path), ".sql") or
ends_with(lower(http.request.uri.path), ".bak") or
ends_with(lower(http.request.uri.path), ".old") or
ends_with(lower(http.request.uri.path), ".swp") or
ends_with(lower(http.request.uri.path), ".conf") or
ends_with(lower(http.request.uri.path), ".ini") or
ends_with(lower(http.request.uri.path), ".log")
```

不要写成 `"/."` 这种宽泛匹配，会误伤 `/.well-known/`（证书校验、security.txt 等）。

### 规则 3：空 UA 和常见扫描工具 → Block

```
http.user_agent eq "" or
lower(http.user_agent) contains "sqlmap" or
lower(http.user_agent) contains "nikto" or
lower(http.user_agent) contains "masscan" or
lower(http.user_agent) contains "zgrab" or
lower(http.user_agent) contains "nuclei" or
lower(http.user_agent) contains "gobuster" or
lower(http.user_agent) contains "wpscan"
```

### 规则 4：图片防盗链 → Block（可选）

只挡“带着别人网站 Referer”的请求；直接打开图片、下载原图（没有 Referer）不受影响；搜索引擎等已验证爬虫放行。

```
http.host eq "images.example.com" and
http.referer ne "" and
not starts_with(http.referer, "https://example.com/") and
not starts_with(http.referer, "https://www.example.com/") and
not cf.client.bot
```

缺点：RSS 阅读器（Feedly 等）里的图片也会被挡。在意订阅用户的话先不开这条，或把对应阅读器的域名加进放行条件。

### 规则 5：留空

遇到攻击时临时加规则用（按国家、ASN 挑战等）。

## 2. 限流规则（免费版只有 1 条）

用作整站的“洪水闸”：

- **匹配条件**：
  ```
  http.host eq "example.com" and not starts_with(http.request.uri.path, "/_next/static")
  ```
- **统计依据**：IP
- **阈值**：10 秒内超过 **200** 个请求
- **动作**：Block，持续 10 秒（免费版只能选 10 秒）

200 这个值是故意比应用自带的限流宽松的（见第 4 节）：应用在里层精细地管，Cloudflare 只负责在源站之前挡住真正的洪水。

付费计划的限流规则更多、周期更长（Pro 最长一分钟，Business 最长十分钟），可以再加：

| 路径 | 建议 |
| --- | --- |
| `/api/monkey/login*`、`/api/login` | 每 IP 每分钟 10 次，封禁更久 |
| `/api/register` | 每 IP 每小时 3～5 次 |
| `/api/albums/*/view` | 每 IP 每分钟 20～60 次 |

阈值参考的是应用里已有的限流值。

## 3. 缓存规则（免费版 10 条，下面用 5 条）

**顺序很重要：规则 1 必须放最前面。**

### 规则 1：绝不缓存 → Bypass cache

```
starts_with(http.request.uri.path, "/api") or
starts_with(http.request.uri.path, "/monkey") or
http.request.uri.path in {"/login" "/register"}
```

尤其是 `/api/albums/*/photos`：私密相册靠它每次实时鉴权，被缓存就会泄露。

### 规则 2：静态资源

- 条件：`starts_with(http.request.uri.path, "/_next/static")`
- 可缓存，Edge TTL 一年，Browser TTL 遵循源站（Next 本来就带 `immutable`）

### 规则 3：图片域名

- 条件：`http.host eq "images.example.com" and not http.request.uri.query contains "X-Amz-Signature"`
- 可缓存，Edge TTL 和 Browser TTL 都设一年
- 依据：上传的文件名里有随机 UUID（`photos/年份/uuid.扩展名`），同一个文件不会被覆盖，缓存一年没有问题
- 排除带签名的链接，是为了不缓存私密相册的临时链接

### 规则 4：订阅和站点地图

- 条件：`http.request.uri.path in {"/feed.xml" "/sitemap.xml" "/robots.txt"}`
- 可缓存，Edge TTL 一小时，Browser TTL 遵循源站

### 规则 5（可选）：匿名访客的页面 HTML

```
http.host eq "example.com" and
http.request.method eq "GET" and
not starts_with(http.request.uri.path, "/api") and
not starts_with(http.request.uri.path, "/monkey") and
not starts_with(http.request.uri.path, "/_next") and
not http.request.uri.path in {"/login" "/register"} and
not http.request.uri.query contains "_rsc=" and
not http.request.uri.query contains "token=" and
not http.cookie contains "admin_session" and
not http.cookie contains "user_session"
```

- 可缓存，Edge TTL 120 秒，并**忽略源站的缓存头**
- 为什么安全：相册页是所有访客共用的静态页；私密相册的照片和分享链接 token 都是页面加载后在浏览器里单独请求接口获取的，不在 HTML 里
- 排除 `_rsc=`（Next 客户端导航的请求）和 `token=`（分享链接）
- 代价：后台发布或修改后，前台最多两分钟才生效
- 建议前 4 条先上线观察一周，再决定要不要开这一条

## 4. 应用自带的限流：要不要放宽

放到 Cloudflare 后面、真实 IP 传对了之后，**大部分不用动**：

| 限流 | 位置 | 阈值 | 结论 |
| --- | --- | --- | --- |
| 整站通用 | `proxy.ts` | 10 秒 100 次（原 60） | **已放宽**，见下 |
| 页面预取 | `proxy.ts` | 10 秒 150 次（新增单独的桶） | **新增**，见下 |
| 后台登录 / 两步验证 | `api/monkey/login*` | 每分钟 10 次 | 保持：属于防暴力破解，Cloudflare 不替代它 |
| 用户登录 | `api/login` | 每分钟 10 次 | 保持 |
| 注册 | `api/register` | 每小时 3 次 | 保持；共用出口 IP 的人多时可调到 5，已有 Turnstile 兜底 |
| 浏览量上报 | `api/albums/*/view` | 每分钟 20 次 | 保持；共用 IP 时只是少计一点浏览量，无害 |
| 照片列表 | `api/albums/*/photos` | 10 秒 8 次 | 保持 |
| 敏感操作再验证 | `lib/reauth.ts` | 10 分钟 10 次 | 保持 |

改动的原因：

1. **通用限流 60 → 100**：公司、校园的 NAT 和手机运营商的 CGNAT 会让很多人共用一个出口 IP，60 次/10 秒容易被正常浏览撞到。
2. **预取单独计数**：首页每页 24 张卡片，Next 的 `<Link>` 会预取视口里的链接，翻页的话几秒内十几二十个预取请求是正常的，不该混在“枚举路径”的扫描里一起算。预取头是客户端自己带的、可以伪造，所以不是直接放行，而是单独给一个上限（150）。
3. **三层阈值从内到外递增**：应用普通请求 100 → 应用预取 150 → Cloudflare 整站 200。里层先精细地管，最外层只挡洪水。

### 上线后要确认的几件事

- 正常登录几次，确认没有被误锁（见 0.1 的 `PROXY_TRUST_SECRET` 提示）。
- 在 Cloudflare 的 Security Events 里看有没有误伤，重点看 RSS 阅读器、社交网站抓取预览图、搜索引擎爬虫。
- 看缓存命中率：图片域名和 `/_next/static` 应该接近 100%。
