import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { revalidatePath } from 'next/cache';
import { invalidateSiteSettingsCache } from '@/lib/settings';
import { broadcastCacheInvalidation } from '@/lib/cache-broadcast';
import { requirePermissionApi } from '@/lib/auth';
import { requireReauth } from '@/lib/reauth';

export async function GET() {
  const auth = await requirePermissionApi('settings');
  if ('response' in auth) return auth.response;

  const settings = await prisma.siteSetting.findUnique({ where: { id: 1 } });
  return NextResponse.json(settings);
}

// 广告代码会原样在每个访客（包括超级管理员自己）的浏览器里执行 <script>，
// 等于"能写入这几个字段 = 能在整站任意页面跑任意 JS"。"设置"权限的子管理员如果能改，
// 就可以借超级管理员浏览前台页面时执行的脚本，以对方身份调用 /api/monkey/admins 等接口，
// 实现提权。所以这几个字段只允许超级管理员修改。
const AD_CODE_FIELDS = [
  'adCode1',
  'adCode2',
  'adCode3',
  'adCode4',
  'adCode5',
  'mobileAdCode1',
  'mobileAdCode2',
  'mobileAdCode3',
] as const;

// 各文本字段的长度上限，防止后台账号被盗/误操作时往库里塞超大内容拖垮每个页面都要读的设置缓存
const TEXT_LIMITS: Record<string, number> = {
  siteTitle: 100,
  siteDescription: 500,
  icpNumber: 100,
  contactInfo: 500,
  aboutContent: 20_000,
};
const AD_CODE_MAX_LENGTH = 20_000;
const COLOR_FIELDS = ['backgroundColor', 'textColor', 'accentColor'] as const;
const LOGO_KEY_PATTERN = /^[A-Za-z0-9/_.-]{1,200}$/;
// 前端用 canvas.toDataURL('image/png') 生成的缩小版 logo，只接受这一种格式，不接受 svg 等能带脚本的类型
const LOGO_DATA_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const LOGO_DATA_MAX_LENGTH = 1_000_000;

function validateSettingsBody(body: Record<string, unknown>): string | null {
  for (const [field, max] of Object.entries(TEXT_LIMITS)) {
    if (!(field in body) || body[field] === undefined) continue;
    if (typeof body[field] !== 'string') return `${field} 必须是文本`;
    if ((body[field] as string).length > max) return `${field} 太长了（上限 ${max} 个字符）`;
  }
  for (const field of AD_CODE_FIELDS) {
    if (!(field in body) || body[field] === undefined) continue;
    if (typeof body[field] !== 'string') return `${field} 必须是文本`;
    if ((body[field] as string).length > AD_CODE_MAX_LENGTH) return `${field} 太长了（上限 ${AD_CODE_MAX_LENGTH} 个字符）`;
  }
  for (const field of COLOR_FIELDS) {
    if (!(field in body) || body[field] === undefined) continue;
    if (typeof body[field] !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(body[field] as string)) {
      return `${field} 必须是 #RRGGBB 格式的颜色`;
    }
  }
  if ('logoKey' in body && body.logoKey !== undefined && body.logoKey !== null && body.logoKey !== '') {
    const key = body.logoKey;
    if (typeof key !== 'string' || !LOGO_KEY_PATTERN.test(key) || key.includes('..')) return 'logoKey 格式不对';
  }
  if ('logoData' in body && body.logoData !== null && body.logoData !== undefined) {
    const data = body.logoData;
    if (typeof data !== 'string' || data.length > LOGO_DATA_MAX_LENGTH || !LOGO_DATA_PATTERN.test(data)) {
      return 'logoData 格式不对或太大';
    }
  }
  return null;
}

export async function PATCH(req: NextRequest) {
  const auth = await requirePermissionApi('settings');
  if ('response' in auth) return auth.response;

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: '请求格式不对' }, { status: 400 });
  }

  const admin = await prisma.adminUser.findUnique({ where: { id: auth.session.userId }, select: { role: true } });
  if (admin?.role === 'SUPER_ADMIN') {
    // 超级管理员改广告代码前也要再验一次密码：广告代码等于"全站任意 JS"，
    // 不能让一个被借用的会话悄悄把恶意代码写进去持久化。没改动广告字段的普通保存不受影响。
    const current = await prisma.siteSetting.findUnique({ where: { id: 1 } });
    const currentRecord = (current ?? {}) as Record<string, unknown>;
    const adChanged = AD_CODE_FIELDS.some((field) => {
      if (!(field in body)) return false;
      const incoming = typeof body[field] === 'string' ? body[field] : '';
      const existing = typeof currentRecord[field] === 'string' ? (currentRecord[field] as string) : '';
      return incoming !== existing;
    });
    if (adChanged) {
      const reauth = await requireReauth(auth.session.userId, body.currentPassword);
      if (reauth) return reauth;
    }
  } else {
    // 设置表单保存时会把所有字段（包括没改动的广告代码）整体提交，所以不能"出现就拒绝"，
    // 只有跟当前库里的值不一样（真的想改）才拒绝；没改动的，直接从 body 里剔除不写库。
    const current = await prisma.siteSetting.findUnique({ where: { id: 1 } });
    const currentRecord = (current ?? {}) as Record<string, unknown>;
    for (const field of AD_CODE_FIELDS) {
      if (!(field in body)) continue;
      const incoming = typeof body[field] === 'string' ? body[field] : '';
      const existing = typeof currentRecord[field] === 'string' ? (currentRecord[field] as string) : '';
      if (incoming !== existing) {
        return NextResponse.json({ error: '只有超级管理员能修改广告代码' }, { status: 403 });
      }
      delete body[field];
    }
  }

  const validationError = validateSettingsBody(body);
  if (validationError) {
    return NextResponse.json({ error: validationError }, { status: 400 });
  }
  const {
    siteTitle,
    siteDescription,
    logoKey,
    backgroundColor,
    textColor,
    accentColor,
    icpNumber,
    contactInfo,
    aboutContent,
    adCode1,
    adCode2,
    adCode3,
    adCode4,
    adCode5,
    mobileAdCode1,
    mobileAdCode2,
    mobileAdCode3,
  } = body;

  const settings = await prisma.siteSetting.upsert({
    where: { id: 1 },
    update: {
      siteTitle,
      siteDescription,
      logoKey,
      backgroundColor,
      textColor,
      accentColor,
      icpNumber,
      contactInfo,
      aboutContent,
      adCode1,
      adCode2,
      adCode3,
      adCode4,
      adCode5,
      mobileAdCode1,
      mobileAdCode2,
      mobileAdCode3,
    },
    create: {
      id: 1,
      siteTitle,
      siteDescription,
      logoKey,
      backgroundColor,
      textColor,
      accentColor,
      icpNumber,
      contactInfo,
      aboutContent,
      adCode1,
      adCode2,
      adCode3,
      adCode4,
      adCode5,
      mobileAdCode1,
      mobileAdCode2,
      mobileAdCode3,
    },
  });

  // logoData 只在前端这次确实改了 logo（重新上传或点了移除）时才会出现在 body 里，
  // 没改动的话就不动 SiteAsset 这张表，避免每次保存设置都重写一遍图片数据。
  if ('logoData' in body) {
    await prisma.siteAsset.upsert({
      where: { id: 1 },
      update: { logoData: body.logoData },
      create: { id: 1, logoData: body.logoData },
    });
  }

  // layout 是所有页面共用的，type: 'layout' 会让所有路由的布局缓存一起失效，改完立即生效；
  // Redis 里缓存的那份 settings 也要一起清掉，不然新请求可能命中缓存里的旧数据
  await invalidateSiteSettingsCache();
  revalidatePath('/', 'layout');
  // 多节点部署时，这个请求只落在了一个节点上，revalidatePath 只清了这个节点自己的页面缓存，
  // 广播出去让其它节点也刷新各自的缓存
  await broadcastCacheInvalidation([{ path: '/', type: 'layout' }]);

  return NextResponse.json(settings);
}
