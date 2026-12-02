'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import Image from 'next/image';

export type GalleryPhoto = {
  id: string;
  url: string;
  width: number;
  height: number;
  alt: string;
  blurDataURL?: string;
  // 缩略图地址：灯箱底部的缩略图带用。公开相册会带上；私密相册接口不下发，没有它就不显示缩略图带
  thumbUrl?: string;
  takenAt?: string;
  cameraMake?: string;
  cameraModel?: string;
  lensModel?: string;
  focalLength?: string;
  aperture?: string;
  shutterSpeed?: string;
  iso?: number;
};

function hasExif(photo: GalleryPhoto): boolean {
  return !!(photo.takenAt || photo.cameraModel || photo.lensModel || photo.aperture || photo.shutterSpeed || photo.iso);
}

// 在浏览器里预加载一张图片，让它进 HTTP 缓存——不是真的往页面里插入这张图，
// 单纯是为了下次真正显示的时候能直接命中缓存，不用重新等网络请求
function preloadImage(url: string) {
  const img = new window.Image();
  img.src = url;
}

// 快门速度、光圈这些术语本身已经是行业通用的简写格式（1/250s、f/1.8），
// 这里只负责把几个字段拼成一行，不做进一步的"人话翻译"
function formatExifLine(photo: GalleryPhoto): string[] {
  const lines: string[] = [];
  if (photo.takenAt) {
    lines.push(
      new Date(photo.takenAt).toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
  }
  const camera = [photo.cameraMake, photo.cameraModel].filter(Boolean).join(' ');
  if (camera) lines.push(camera);
  if (photo.lensModel) lines.push(photo.lensModel);
  const params = [photo.focalLength, photo.aperture, photo.shutterSpeed, photo.iso ? `ISO ${photo.iso}` : null].filter(Boolean);
  if (params.length > 0) lines.push(params.join('  ·  '));
  return lines;
}

export default function PhotoGallery({ photos }: { photos: GalleryPhoto[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [showExif, setShowExif] = useState(false);
  const touchStartX = useRef<number | null>(null);
  // 灯箱的焦点管理：打开时把焦点移到关闭按钮，关闭时还给触发它的那张缩略图，
  // 键盘/读屏用户不会在打开灯箱后还停在被遮住的页面上，关闭后也不会丢失原来的位置
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const isOpen = openIndex !== null;
  // 所有照片都有缩略图、并且不止一张，才显示底部缩略图带
  const hasThumbs = photos.length > 1 && photos.every((p) => !!p.thumbUrl);
  const stripRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpenIndex(null), []);
  const showPrev = useCallback(
    () => setOpenIndex((i) => (i === null ? i : (i - 1 + photos.length) % photos.length)),
    [photos.length]
  );
  const showNext = useCallback(
    () => setOpenIndex((i) => (i === null ? i : (i + 1) % photos.length)),
    [photos.length]
  );

  // 打开大图时锁住背景滚动，键盘走 Esc / ← / → 三个键
  useEffect(() => {
    if (openIndex === null) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    function handleKeydown(e: KeyboardEvent) {
      if (e.key === 'Escape') close();
      if (e.key === 'ArrowLeft') showPrev();
      if (e.key === 'ArrowRight') showNext();
    }
    document.addEventListener('keydown', handleKeydown);

    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', handleKeydown);
    };
  }, [openIndex, close, showPrev, showNext]);

  // 每次切换到一张新图，把它左右相邻的两张预加载好，手感上感觉不到"切一张等一下"的卡顿。
  // 只预加载相邻各一张，不是全部——图集可能有几十上百张，全预加载等于变相把整个原图
  // 目录都下载一遍，浪费流量
  useEffect(() => {
    if (openIndex === null) return;
    preloadImage(photos[(openIndex + 1) % photos.length].url);
    preloadImage(photos[(openIndex - 1 + photos.length) % photos.length].url);
  }, [openIndex, photos]);

  useEffect(() => {
    if (!isOpen) return;
    closeButtonRef.current?.focus();
    return () => lastFocusedRef.current?.focus();
  }, [isOpen]);

  // 切到哪张，缩略图带就把对应那个滚到中间；开了"减少动态效果"就不用平滑滚动
  useEffect(() => {
    if (!isOpen || !hasThumbs) return;
    const active = stripRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({
      inline: 'center',
      block: 'nearest',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }, [isOpen, hasThumbs, openIndex]);

  // 每次换图片，"拍摄信息"面板默认收起，不用手动点关闭
  useEffect(() => {
    setShowExif(false);
  }, [openIndex]);

  function handleTouchStart(e: React.TouchEvent) {
    touchStartX.current = e.touches[0].clientX;
  }
  function handleTouchEnd(e: React.TouchEvent) {
    if (touchStartX.current === null) return;
    const deltaX = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    // 50px 是个经验阈值：太小的话手指没拿稳的轻微晃动也会被误判成一次滑动
    if (Math.abs(deltaX) < 50) return;
    if (deltaX > 0) showPrev();
    else showNext();
  }

  const current = openIndex !== null ? photos[openIndex] : null;

  return (
    <>
      {/* 单列纵向排列：一张接一张往下排，严格按相册里设定的先后顺序，每张图占满内容区宽度、
          保持自己原本的宽高比（宽高在上传时已经存了，浏览器能提前算出占位高度，不会边加载边抖动）。
          所有设备上都是同一种排法，手机上自然也是一张一张往下滑。 */}
      <div className="mt-8 flex flex-col gap-4">
        {photos.map((photo, index) => (
          <button
            key={photo.id}
            type="button"
            onClick={(e) => {
              lastFocusedRef.current = e.currentTarget;
              setOpenIndex(index);
            }}
            className="relative block w-full overflow-hidden bg-[var(--fg-5)] text-left"
            aria-label="点击查看原图"
          >
            <Image
              src={photo.url}
              alt={photo.alt}
              width={photo.width}
              height={photo.height}
              sizes="(max-width: 1024px) 100vw, 900px"
              className="h-auto w-full"
              priority={index === 0}
              loading={index === 0 ? undefined : 'lazy'}
              {...(photo.blurDataURL ? { placeholder: 'blur' as const, blurDataURL: photo.blurDataURL } : {})}
            />
          </button>
        ))}
      </div>

      {openIndex !== null && current && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${current.alt}（${openIndex + 1} / ${photos.length}）`}
          className={`lightbox-fade fixed inset-0 z-50 flex items-center justify-center bg-black/90${hasThumbs ? ' pb-20 sm:pb-24' : ''}`}
          onClick={close}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          <div className="absolute right-3 top-3 flex items-center gap-1">
            {hasExif(current) && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowExif((v) => !v);
                }}
                aria-label="拍摄信息"
                aria-pressed={showExif}
                className="flex h-11 w-11 items-center justify-center rounded-full text-lg text-white/80 hover:bg-white/10 hover:text-white"
              >
                ⓘ
              </button>
            )}
            <button
              ref={closeButtonRef}
              type="button"
              onClick={close}
              aria-label="关闭"
              className="flex h-11 w-11 items-center justify-center rounded-full text-2xl text-white/80 hover:bg-white/10 hover:text-white"
            >
              ✕
            </button>
          </div>

          {photos.length > 1 && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  showPrev();
                }}
                aria-label="上一张"
                className="absolute left-3 top-1/2 hidden h-14 w-14 -translate-y-1/2 items-center justify-center rounded-full text-3xl text-white/80 hover:bg-white/10 hover:text-white sm:flex"
              >
                ‹
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  showNext();
                }}
                aria-label="下一张"
                className="absolute right-3 top-1/2 hidden h-14 w-14 -translate-y-1/2 items-center justify-center rounded-full text-3xl text-white/80 hover:bg-white/10 hover:text-white sm:flex"
              >
                ›
              </button>
            </>
          )}

          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={current.url}
            alt={current.alt}
            onClick={(e) => e.stopPropagation()}
            style={
              current.blurDataURL
                ? { backgroundImage: `url(${current.blurDataURL})`, backgroundSize: 'cover', backgroundPosition: 'center' }
                : undefined
            }
            className={`${hasThumbs ? 'max-h-[calc(100vh-7rem)] sm:max-h-[calc(100vh-8rem)]' : 'max-h-[92vh]'} max-w-[92vw] object-contain`}
          />

          {showExif && hasExif(current) && (
            <div
              onClick={(e) => e.stopPropagation()}
              className={`absolute ${hasThumbs ? 'bottom-24 sm:bottom-28' : 'bottom-14'} left-1/2 max-w-[92vw] -translate-x-1/2 space-y-0.5 rounded-lg bg-black/60 px-4 py-3 text-center text-xs text-white/90`}
            >
              {formatExifLine(current).map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          )}

          {hasThumbs && (
            // 底部缩略图带。外层拦住点击/触摸事件：点缩略图之间的空隙不应该关闭灯箱，
            // 在缩略图带上横向滑动也不应该被当成"左右切图"的手势
            <div
              className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent pb-3 pt-6"
              onClick={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
            >
              <div
                ref={stripRef}
                // 滚动条隐藏掉更好看；桌面鼠标用滚轮的纵向滚动换算成横向滚动
                onWheel={(e) => {
                  if (e.deltaY !== 0 && stripRef.current) stripRef.current.scrollLeft += e.deltaY;
                }}
                className="mx-auto flex w-max max-w-full gap-2 overflow-x-auto px-4 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {photos.map((photo, i) => (
                  <button
                    key={photo.id}
                    type="button"
                    data-active={i === openIndex}
                    onClick={() => setOpenIndex(i)}
                    aria-label={`第 ${i + 1} 张`}
                    aria-current={i === openIndex}
                    className={`h-12 w-12 shrink-0 overflow-hidden rounded transition sm:h-16 sm:w-16 ${
                      i === openIndex ? 'opacity-100 ring-2 ring-white' : 'opacity-50 hover:opacity-90'
                    }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={photo.thumbUrl} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {photos.length > 1 && (
            // 有缩略图带时，"第几张 / 共几张"挪到左上角，给底部让出位置
            <div className={`absolute ${hasThumbs ? 'left-4 top-5' : 'bottom-3 left-1/2 -translate-x-1/2'} rounded-full bg-black/40 px-3 py-1 text-xs text-white/80`}>
              {openIndex + 1} / {photos.length}
            </div>
          )}
        </div>
      )}
    </>
  );
}
