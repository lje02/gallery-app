import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/db';
import { isRateLimited } from '@/lib/rate-limit';

// 高危后台操作（新增管理员、改子管理员权限/重置密码、改广告代码）的"再验证"：
// 要求请求里带上当前登录管理员自己的密码。
//
// 目的：session cookie 是 httpOnly，页面脚本读不到，但同源脚本能直接发请求、浏览器会自动带上它。
// 再验证需要的密码只在管理员本人脑子里，借用会话的脚本拿不到，也就没法静默提权或持久化。
//
// 返回 null 表示通过；否则返回可以直接 return 的错误响应。
// 状态码故意用 403 而不是 401，避免前端把"密码输错"当成"登录失效"而跳回登录页。
export async function requireReauth(userId: string, password: unknown): Promise<NextResponse | null> {
  if (typeof password !== 'string' || password.length === 0) {
    return NextResponse.json({ error: '这个操作需要再输入一次你当前的登录密码' }, { status: 403 });
  }

  // 防止拿着被借用的会话在这里暴力猜密码：每个管理员 10 分钟内最多 10 次（成功也计数）
  if (await isRateLimited('reauth', userId, { windowMs: 10 * 60_000, max: 10 })) {
    return NextResponse.json({ error: '尝试次数太多，请稍后再试' }, { status: 429 });
  }

  const admin = await prisma.adminUser.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  if (!admin || !(await bcrypt.compare(password, admin.passwordHash))) {
    return NextResponse.json({ error: '当前密码不对' }, { status: 403 });
  }
  return null;
}
