// 首页图集列表的加载骨架：列数、间距、封面比例、圆角都跟真实的 AlbumCard 网格一致，
// 真实内容替换进来时位置基本不跳动。颜色用 --fg-5，日间/夜间两套主题自动适配；
// 骨架按"没有广告"的布局画（单栏居中、占满宽度）；站点配了广告时真实页面右边会多出广告栏，
// 内容区会略窄一点——骨架屏出现的时间很短，这点差异可以接受。
// motion-safe: 让开了"减少动态效果"的用户看到的是静态色块而不是脉动。
export default function AlbumGridSkeleton({ count = 24 }: { count?: number }) {
  return (
    <div role="status" aria-busy="true" aria-label="加载中" className="mx-auto max-w-[1800px]">
      {/* 给真实页面顶部的排序栏留一点位置 */}
      <div className="h-10" />
      <div className="px-1 lg:px-4">
        <div className="grid grid-cols-2 gap-x-3 gap-y-5 p-1 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {Array.from({ length: count }, (_, i) => (
            <div key={i}>
              <div className="aspect-square rounded-lg bg-[var(--fg-5)] motion-safe:animate-pulse" />
              <div className="mt-2 h-4 w-3/4 rounded bg-[var(--fg-5)] motion-safe:animate-pulse" />
              <div className="mt-2 h-3 w-1/2 rounded bg-[var(--fg-5)] motion-safe:animate-pulse" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
