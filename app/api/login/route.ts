import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/db';
import { createUserSession } from '@/lib/user-auth';
import { isRateLimited } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

// 账号锁定（下面的 failedAttempts/lockedUntil）防的是"盯着一个邮箱猛试密码"；
// IP 限流防的是另一种情况——换着不同邮箱高频撞库，单看每个邮箱都还没到阈值，
// 但同一个 IP 短时间内打了很多次登录请求。两者互补，不是重复。
// 跟 /api/monkey/login 是完全独立的两套用户体系、两套限流命名空间，互不影响彼此的额度。
const IP_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const IP_RATE_LIMIT_MAX = 10;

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
  if (await isRateLimited('userloginratelimit', ip, { windowMs: IP_RATE_LIMIT_WINDOW_MS, max: IP_RATE_LIMIT_MAX })) {
    return NextResponse.json({ error: '登录请求过于频繁，请稍后再试' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const email = body && typeof body.email === 'string' ? body.email : undefined;
  const password = body && typeof body.password === 'string' ? body.password : undefined;

  if (!email || !password) {
    return NextResponse.json({ error: '请输入邮箱和密码' }, { status: 400 });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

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

    await prisma.user.update({
      where: { id: user.id },
      data: {
        failedAttempts: shouldLock ? 0 : failedAttempts,
        lockedUntil: shouldLock ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
      },
    });

    return genericLoginFailure();
  }

  if (user.failedAttempts > 0 || user.lockedUntil) {
    await prisma.user.update({ where: { id: user.id }, data: { failedAttempts: 0, lockedUntil: null } });
  }

  await createUserSession(user.id);
  return NextResponse.json({ ok: true });
}
