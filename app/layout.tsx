import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';
import { getSiteSettings } from '@/lib/settings';
import { getContrastTextColor } from '@/lib/color';
import { getNavLinks } from '@/lib/navlinks';
import { publicUrl } from '@/lib/storage';
import SiteNav from './components/SiteNav';
import SearchButton from './components/SearchButton';
import ThemeToggle from './components/ThemeToggle';
import AuthWidget from './components/AuthWidget';
import Footer from './components/Footer';
import BackToTop from './components/BackToTop';
import MobileAdPopup from './components/MobileAdPopup';
import { siteUrl } from '@/lib/site-url';

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getSiteSettings();
  return {
    metadataBase: new URL(siteUrl()),
    title: {
      default: settings.siteTitle,
      template: `%s`,
    },
    description: settings.siteDescription,
    // 这里的 openGraph / twitter 是全站默认值。子路由（比如图集详情页）如果自己
    // 在 generateMetadata 里定义了 openGraph，会整体覆盖掉这里的值；
    // 没有单独定义的页面（首页、关于、标签、搜索）就用这份默认值，
    // 分享图片则由 app/opengraph-image.tsx 自动兜底提供。
    openGraph: {
      type: 'website',
      siteName: settings.siteTitle,
      title: settings.siteTitle,
      description: settings.siteDescription,
      locale: 'zh_CN',
    },
    twitter: {
      card: 'summary_large_image',
      title: settings.siteTitle,
      description: settings.siteDescription,
    },
    alternates: {
      types: { 'application/rss+xml': `${siteUrl()}/feed.xml` },
    },
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [settings, navLinks] = await Promise.all([getSiteSettings(), getNavLinks()]);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: settings.siteTitle,
    url: siteUrl(),
    potentialAction: {
      '@type': 'SearchAction',
      target: `${siteUrl()}/search?q={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  };

  return (
    <html
      lang="zh-CN"
      style={
        {
          '--bg-color': settings.backgroundColor,
          '--text-color': settings.textColor,
          '--accent-color': settings.accentColor,
          '--accent-contrast': getContrastTextColor(settings.accentColor),
        } as React.CSSProperties
      }
    >
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
        />
        {/* 在 hydration 之前、首帧绘制之前就把主题 class 加上去，避免"先亮一下再变"的闪烁。
            规则：存了 'dark' 就是夜间；存了 'light'（或老版本遗留的 'glass'）就是日间；
            没存过偏好就跟随系统的深色/浅色设置。
            这段必须跟 ThemeToggle.tsx 里的 STORAGE_KEY（'gallery-theme'）和取值保持一致。 */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){var t=null;try{t=localStorage.getItem('gallery-theme');}catch(e){}var d=t==='dark'||(t!=='light'&&t!=='glass'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d){document.documentElement.classList.add('dark-mode');}})();",
          }}
        />
      </head>
      <body>
        {/* 手机：标题一行、按钮一行（两行）；md 及以上合并成一行，标题在左、按钮在右，
            吸顶的页头少占约 40px 高度，滚动浏览时遮挡更少 */}
        <header className="site-header flex flex-col gap-2.5 px-6 py-4 md:flex-row md:items-center md:justify-between md:gap-6 md:py-3.5">
          <Link href="/" className="flex min-w-0 items-center gap-2.5 text-[22px] font-semibold tracking-wide md:text-2xl">
            {settings.logoKey && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={publicUrl(settings.logoKey)} alt="" className="h-8 w-auto shrink-0 object-contain md:h-9" />
            )}
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: 'var(--accent-color)' }}
            />
            <span className="site-title truncate">{settings.siteTitle}</span>
          </Link>
          <div className="flex items-center justify-end gap-1 md:shrink-0">
            <ThemeToggle />
            <AuthWidget />
            <SearchButton />
            <SiteNav links={navLinks} />
          </div>
        </header>
        <main className="min-h-screen">{children}</main>
        <Footer siteTitle={settings.siteTitle} icpNumber={settings.icpNumber} contactInfo={settings.contactInfo} />
        <BackToTop />
        <MobileAdPopup codes={[settings.mobileAdCode1, settings.mobileAdCode2, settings.mobileAdCode3]} />
      </body>
    </html>
  );
}
