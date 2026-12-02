import { getSiteSettings } from '@/lib/settings';
import AdCodeRenderer from './AdCodeRenderer';

// 桌面端专用的广告栏，配合各个相册页面的 8:2 两栏布局使用。
// 移动端/平板（lg 断点以下）直接不渲染——窄屏本来就寸土寸金，硬塞一个
// 20% 宽的侧栏只会把主内容挤得更窄，不如直接不显示。
//
// 广告代码在 /monkey/settings 后台维护（SiteSetting.adCode1~adCode5），5 个广告位
// 各自独立一份，不是重复同一份代码——改完立即生效不用重新部署——真正执行
// <script> 的逻辑在 AdCodeRenderer 里（这个组件本身是 async Server Component，
// 不方便直接操作 DOM）。
//
// 没配置广告代码的广告位什么都不渲染（不再显示虚线占位框）：
//   - 一个广告都没配：整个组件返回 null。外层的两栏 grid 用 `lg:has-[aside]` 判断里面有没有
//     <aside>，没有就自动退回单栏，主内容占满整行并居中，右边不会空出一块。
//   - 配了部分：只渲染配了的那几个，并且带上面板底色 + 边框，把它们包成一个整体
export default async function AdSidebar({ count = 5 }: { count?: number }) {
  const settings = await getSiteSettings();
  const codes = [settings.adCode1, settings.adCode2, settings.adCode3, settings.adCode4, settings.adCode5];
  // count 超过 5（目前项目里没有这种用法，但留个兜底）就从头循环取代码，不会越界访问 undefined
  const activeCodes = Array.from({ length: count }, (_, i) => codes[i % codes.length]).filter((c) => c?.trim());

  if (activeCodes.length === 0) return null;

  return (
    // items-stretch 是 CSS Grid 的默认值，不用显式写在这里——父级的两栏 grid 容器
    // 不会覆盖这个默认行为，所以这个 aside 本来就会被拉伸到跟旁边主内容区一样高。
    // 背景色 + 圆角边框把整个侧栏包成一个"面板"，广告摆完之后剩下的空间就是这个面板本身的背景色
    <aside className="hidden lg:flex lg:flex-col lg:gap-4 lg:rounded-lg lg:border lg:border-[var(--fg-10)] lg:bg-[var(--fg-5)] lg:p-4">
      {activeCodes.map((code, i) => (
        <AdCodeRenderer key={i} code={code} />
      ))}
    </aside>
  );
}
