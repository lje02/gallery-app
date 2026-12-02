'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';

export type HotAlbum = {
  id: string;
  slug: string;
  title: string;
  coverUrl: string;
  blurDataURL: string | null;
  viewCount: number;
};

function formatViews(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')} 万`;
  return String(n);
}

// 首页顶部的"热门图集"横向滑动条，只在桌面端（lg 及以上）显示。
// 手动滑动（滚动吸附 + 左右箭头），不自动轮播——自动轮播会在用户看图时晃动、
// 也不利于读屏和键盘操作。封面用的是 600px 缩略图，卡片宽度 224~288px，清晰度足够。
export default function HotCarousel({ albums }: { albums: HotAlbum[] }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);

  const updateEdges = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setAtStart(el.scrollLeft <= 1);
    setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
  }, []);

  // 窄屏时整块是 display:none，宽度为 0；窗口拉宽变成可见时 ResizeObserver 会触发一次重新计算
  useEffect(() => {
    updateEdges();
    const el = trackRef.current;
    if (!el) return;
    const observer = new ResizeObserver(updateEdges);
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateEdges]);

  function scrollByPage(direction: 1 | -1) {
    const el = trackRef.current;
    if (!el) return;
    el.scrollBy({
      left: direction * el.clientWidth * 0.8,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }

  const arrowClass =
    'flex h-8 w-8 items-center justify-center rounded-full border border-[var(--fg-10)] text-lg leading-none text-[var(--fg-70)] transition hover:bg-[var(--fg-10)] hover:text-[var(--text-color)] disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent';

  return (
    <section aria-label="热门图集" className="hidden px-4 pt-5 lg:block">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-medium text-[var(--fg-60)]">热门图集</h2>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => scrollByPage(-1)} disabled={atStart} aria-label="向左滑动" className={arrowClass}>
            ‹
          </button>
          <button type="button" onClick={() => scrollByPage(1)} disabled={atEnd} aria-label="向右滑动" className={arrowClass}>
            ›
          </button>
        </div>
      </div>

      <div
        ref={trackRef}
        onScroll={updateEdges}
        className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {albums.map((album) => (
          <Link
            key={album.id}
            href={`/${album.slug}`}
            className="group relative block aspect-[4/3] w-56 shrink-0 snap-start overflow-hidden rounded-lg bg-[var(--fg-5)] outline outline-1 -outline-offset-1 outline-[color:var(--fg-10)] transition duration-300 hover:shadow-lg hover:shadow-black/20 xl:w-64 2xl:w-72"
          >
            <Image
              src={album.coverUrl}
              alt={album.title}
              fill
              sizes="288px"
              className="object-cover transition duration-500 group-hover:scale-105"
              {...(album.blurDataURL ? { placeholder: 'blur' as const, blurDataURL: album.blurDataURL } : {})}
            />
            {/* 标题压在封面底部的深色渐变上，不管封面是亮是暗、站点是什么主题，白字都看得清 */}
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent px-3 pb-2.5 pt-8">
              <p className="truncate text-sm font-medium text-white">{album.title}</p>
              <p className="mt-0.5 text-xs text-white/70">{formatViews(album.viewCount)} 浏览</p>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
