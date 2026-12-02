import { NextResponse } from 'next/server';
import { clearSession, getSession, revokeAdminSessions } from '@/lib/auth';

export async function POST() {
  // 光清 cookie 只是让这个浏览器"忘掉"令牌，令牌本身在 7 天内仍然有效——被盗的话照样能用。
  // 所以登出时同时把版本号 +1，这个账号名下所有已签发的 session 立即作废（= 所有设备退出登录）。
  const session = await getSession();
  if (session) {
    await revokeAdminSessions(session.userId);
  }
  await clearSession();
  return NextResponse.json({ ok: true });
}
