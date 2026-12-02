import SettingsForm from './SettingsForm';
import { getSiteSettings } from '@/lib/settings';
import { publicUrl } from '@/lib/storage';
import { requirePermissionPage, getCurrentAdmin } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  await requirePermissionPage('settings');
  const admin = await getCurrentAdmin();
  // 广告代码只有超级管理员能改（接口那边也会拦，这里只是不给子管理员看到这块输入框）
  const canEditAdCode = admin?.role === 'SUPER_ADMIN';
  const settings = await getSiteSettings();
  const logoUrl = settings.logoKey ? publicUrl(settings.logoKey) : null;

  return (
    <div className="mx-auto max-w-xl px-4 py-8">
      <h1 className="mb-6 text-xl">网站外观设置</h1>
      <SettingsForm initial={settings} initialLogoUrl={logoUrl} canEditAdCode={canEditAdCode} />
    </div>
  );
}
