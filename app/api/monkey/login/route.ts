import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/db';
import { createSession, createPendingTwoFactorSession } from '@/lib/auth';
import { isRateLimited } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

// 账号锁定（下面的 failedAttempts/lockedUntil）防的是"盯着一个邮箱猛试密码"；
// 这里的 IP 限流防的是另一种情况——换着不同邮箱高频撞库，账号锁定单独看每个邮箱都还没到阈值，
// 但同一个 IP 短时间内打了很多次登录请求。两者互补，不是重复。
const IP_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const IP_RATE_LIMIT_MAX = 10; // 每个 IP 每分钟最多 10 次登录请求（不管邮箱密码对不对，先按请求数算）

// 邮箱不存在时拿来做"假比对"的固定哈希：不存在的账号也照样跑一次 bcrypt，
// 避免靠响应时间（存在的账号慢、不存在的快）判断邮箱有没有注册。
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('timing-equalizer-not-a-real-password', 10);

// 账号不存在、密码错、账号被锁定三种情况统一返回同一个响应（相同状态码、相同文案），
// 不再提示"还可以尝试 N 次"或"账号已锁定"——这些差异只会出现在真实存在的账号上，
// 会让攻击者枚举出哪些邮箱已注册。锁定规则本身不变（连续输错 5 次锁 15 分钟）。
function genericLoginFailure() {
  return NextResponse.json(
    { error: `邮箱或密码错误（连续输错 ${MAX_ATTEMPTS} 次账号会被临时锁定 ${LOCK_MINUTES} 分钟）` },
    { status: 401 },
  );
}


export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  if (await isRateLimited('loginratelimit', ip, { windowMs: IP_RATE_LIMIT_WINDOW_MS, max: IP_RATE_LIMIT_MAX })) {
    return NextResponse.json({ error: '登录请求过于频繁，请稍后再试' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const email = body && typeof body.email === 'string' ? body.email : undefined;
  const password = body && typeof body.password === 'string' ? body.password : undefined;

  if (!email || !password) {
    return NextResponse.json({ error: '请输入邮箱和密码' }, { status: 400 });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.adminUser.findUnique({ where: { email: normalizedEmail } });

  // 不管账号存不存在、是否被锁定，都先跑一次 bcrypt，耗时保持一致
  const valid = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);

  if (!user) {
    return genericLoginFailure();
  }

  // 锁定期间即使密码对也不放行，且响应跟密码错完全一样
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    return genericLoginFailure();
  }

  if (!valid) {
    const failedAttempts = user.failedAttempts + 1;
    const shouldLock = failedAttempts >= MAX_ATTEMPTS;

    await prisma.adminUser.update({
      where: { id: user.id },
      data: {
        failedAttempts: shouldLock ? 0 : failedAttempts,
        lockedUntil: shouldLock ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
      },
    });

    return genericLoginFailure();
  }

  // 登录成功，清空失败记录
  if (user.failedAttempts > 0 || user.lockedUntil) {
    await prisma.adminUser.update({
      where: { id: user.id },
      data: { failedAttempts: 0, lockedUntil: null },
    });
  }

  // 只有超级管理员账号会强制两步验证（见 app/monkey/(protected)/account/TwoFactorSetup.tsx
  // 里的说明：权限最高、影响最大，子管理员暂不适用）。密码验证通过之后先不发正式 session，
  // 换发一个只能用来提交一次验证码的短期令牌，浏览器带着它去 /api/monkey/login/verify-2fa
  // 走第二步；twoFactorRequired 让前端知道要弹出验证码输入框，而不是直接跳进后台。
  if (user.role === 'SUPER_ADMIN' && user.twoFactorEnabled) {
    await createPendingTwoFactorSession(user.id);
    return NextResponse.json({ twoFactorRequired: true });
  }

  await createSession(user.id);
  return NextResponse.json({ ok: true });
}
