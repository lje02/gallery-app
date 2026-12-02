import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { jwtVerify } from 'jose';
import { getAuthSecretBytes, ADMIN_SESSION_PURPOSE } from '@/lib/auth-secret';
import { getClientIp } from '@/lib/client-ip';
import { isRateLimited } from '@/lib/rate-limit';

const secret = getAuthSecretBytes();

// 常见扫描器/爬虫探测的路径特征。命中的直接 404，不进 /[slug] 的数据库查询。
// 因为本站是 flat virtual routing（域名/xxx 先当图集 slug 查、查不到再当标签名查），
// 不拦的话每一条扫描请求都会白白打两次 Postgres。
const SCAN_PATTERN =
  /(^\/\.(?:env|git|DS_Store)(\/|$))|(^\/(?:wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma)(\/|$))|(\.(?:sql|bak|old|swp|conf|ini|log)$)|(^\/(?:config|admin|administrator|\.aws|\.ssh)(\/|$))/i;

// 通用限流：同一 IP 在窗口期内请求数超过阈值就先拦一道，
// 主要防的是"路径不在上面特征库里，但短时间内高频枚举很多不同路径"这种模式
// （比如暴力猜图集 slug），特征匹配挡不住这种。
const GENERAL_WINDOW_MS = 10_000;
// 普通请求：10 秒内同一 IP 最多 100 个。比原来的 60 放宽了——多人共用一个出口 IP
// （公司/校园 NAT、手机运营商 CGNAT）时，60 太容易被正常浏览撞到。
const GENERAL_MAX = 100;
// 页面预取请求单独一个更宽松的桶：首页每页 24 张卡片，Next 的 <Link> 会预取视口里的链接，
// 加上翻页，几秒内十几二十个预取请求是正常的，不该跟"枚举路径"的扫描混在一起算。
// 之所以不是直接放行：预取头是客户端自己带的，攻击者也能伪造，所以只给单独的、更高的上限。
const PREFETCH_MAX = 150;
// 这两个值都要比 Cloudflare 那条整站限流（docs/cloudflare-rules.md 里的 200 次/10 秒）低：
// 里层先精细地管，外层 Cloudflare 只负责挡真正的洪水。

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (SCAN_PATTERN.test(pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  const ip = getClientIp(req);
  if (ip !== 'unknown') {
    // Next 客户端路由预取请求会带 next-router-prefetch 头（浏览器原生预取则带 purpose: prefetch）
    const isPrefetch = req.headers.has('next-router-prefetch') || req.headers.get('purpose') === 'prefetch';
    const limited = isPrefetch
      ? await isRateLimited('scanguard-prefetch', ip, { windowMs: GENERAL_WINDOW_MS, max: PREFETCH_MAX })
      : await isRateLimited('scanguard', ip, { windowMs: GENERAL_WINDOW_MS, max: GENERAL_MAX });
    if (limited) return new NextResponse('Too Many Requests', { status: 429 });
  }

  // 登录页和登录接口本身不拦截；verify-2fa 是登录流程的第二步，这时候还没有
  // admin_session（要等这一步验证通过才会签发），走的是单独的 admin_2fa_pending
  // 短期令牌，由 route handler 自己校验，不能套用下面这段"必须带 admin_session"的逻辑
  if (
    pathname === '/monkey/login' ||
    pathname === '/api/monkey/login' ||
    pathname === '/api/monkey/login/verify-2fa'
  ) {
    return NextResponse.next();
  }

  if (pathname.startsWith('/monkey') || pathname.startsWith('/api/monkey')) {
    const token = req.cookies.get('admin_session')?.value;
    if (!token) {
      return redirectToLogin(req);
    }
    try {
      const { payload } = await jwtVerify(token, secret);
      // 同 lib/auth.ts getSession：只认正式 session，不认同密钥签的 admin_2fa_pending 令牌
      if (payload.purpose !== ADMIN_SESSION_PURPOSE) return redirectToLogin(req);
      return NextResponse.next();
    } catch {
      return redirectToLogin(req);
    }
  }

  return NextResponse.next();
}

function redirectToLogin(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const loginUrl = new URL('/monkey/login', req.url);
  return NextResponse.redirect(loginUrl);
}

// 覆盖全站（排除 Next 静态资源、图片优化接口和常见静态文件后缀），
// 这样扫描拦截和限流才能罩住 /[slug] 这种能匹配任意路径的动态路由，
// 不只是 /monkey 后台。
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map)$).*)'],
};
