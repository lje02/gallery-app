import { cache } from 'react';
import { prisma } from '@/lib/db';
import { publicUrl } from '@/lib/storage';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getSiteSettings } from '@/lib/settings';
import { siteUrl } from '@/lib/site-url';
import { GALLERY_PAGE_SIZE, getPageParams, getTotalPages } from '@/lib/pagination';
import BackButton from '@/app/components/BackButton';
import ShareButton from '@/app/components/ShareButton';
import PhotoGallery from '@/app/components/PhotoGallery';
import Pagination from '@/app/components/Pagination';
import AlbumCard from '@/app/components/AlbumCard';
import AdSidebar from '@/app/components/AdSidebar';
import PrivateAlbumGallery from '@/app/components/PrivateAlbumGallery';
import ViewTracker from '@/app/components/ViewTracker';
import { tagBadgeStyle } from '@/lib/tag-color';
import { seededShuffle, currentHourSeed } from '@/lib/seeded-shuffle';
import { publisherBadgeLabel } from '@/lib/publisher-badge';

export const revalidate = 3600;

// 这是个"虚拟路径"路由：域名/xxx 不对应任何一种固定的资源类型，
// 先当图集 slug 查，查不到再当标签名查，两种都查不到才是真的 404。
// 这样前台 URL 里就不用再看到 /albums、/tags 这种实现细节了。
//
// 注意：这里故意不写 generateStaticParams。
// 如果加上它，`next build` 会在构建镜像的阶段就去查数据库拿所有图集 slug，
// 但 docker build 阶段 Postgres 服务通常还没起来（build 和 up 是两个独立阶段），
// 构建环境也不一定连得上数据库，容易导致镜像构建失败。
// 不写这个函数，页面照样是 ISR：第一次访问时按需生成 + 缓存，之后跟静态页一样快。

const getAlbum = cache(async (slug: string) => {
  return prisma.album.findUnique({
    where: { slug, status: 'PUBLISHED' },
    include: {
      photos: { orderBy: { sortOrder: 'asc' } },
      category: { select: { name: true, slug: true, parent: { select: { name: true, slug: true } } } },
      tags: { select: { id: true, name: true } },
    },
  });
});

// 只查存在性，不用把整行数据都拉出来
const tagExists = cache(async (tag: string) => {
  const row = await prisma.tag.findFirst({
    where: { name: tag, albums: { some: { status: 'PUBLISHED' } } },
    select: { id: true },
  });
  return row !== null;
});

// 上一个/下一个图集，按全局发布时间排序（跟首页默认顺序一致——首页是按发布时间从新到旧排的）。
// 所以"上一个"对应更新的那个，"下一个"对应更旧的那个，跟首页列表里的先后顺序保持一致。
// 没有区分当前分类，是因为详情页目前拿不到"访客是从哪个分类点进来的"这个上下文——
// 首页的链接是 /slug，没带 ?category=，要做到"分类内穿梭"得先把这个上下文传过来。
async function getAdjacentAlbums(current: { publishedAt: Date | null; createdAt: Date }) {
  const cursor = current.publishedAt ?? current.createdAt;

  const [prev, next] = await Promise.all([
    prisma.album.findFirst({
      where: { status: 'PUBLISHED', publishedAt: { gt: cursor } },
      orderBy: { publishedAt: 'asc' },
      select: { slug: true, title: true, coverKey: true, coverBlurDataURL: true, visibility: true },
    }),
    prisma.album.findFirst({
      where: { status: 'PUBLISHED', publishedAt: { lt: cursor } },
      orderBy: { publishedAt: 'desc' },
      select: { slug: true, title: true, coverKey: true, coverBlurDataURL: true, visibility: true },
    }),
  ]);

  return { prev, next };
}

// 相关推荐：同分类 或者 有任意重合标签的其他已发布图集，标签重合数量越多排越靠前。
// 分类只作为召回条件之一（决定"够不够格出现在候选里"），不参与排序权重——
// 分类相同但一个标签都不重合的两个图集，相关性未必比"分类不同但标签重合两个"高，
// 与其编一个跨维度的权重公式，不如就用"匹配标签数"这一个直观的信号，效果已经够用。
// 没有分类也没有标签的图集直接跳过，没什么可推荐的依据。
async function getRelatedAlbums(album: { id: string; categoryId: string | null; tags: { id: string }[] }) {
  const tagIds = album.tags.map((t) => t.id);
  if (!album.categoryId && tagIds.length === 0) return [];

  const candidates = await prisma.album.findMany({
    where: {
      status: 'PUBLISHED',
      id: { not: album.id },
      OR: [
        ...(album.categoryId ? [{ categoryId: album.categoryId }] : []),
        ...(tagIds.length > 0 ? [{ tags: { some: { id: { in: tagIds } } } }] : []),
      ],
    },
    select: {
      slug: true,
      title: true,
      coverKey: true,
      coverBlurDataURL: true,
      visibility: true,
      tags: { select: { id: true, name: true } },
      publishedBy: { select: { role: true, email: true } },
    },
    orderBy: { publishedAt: 'desc' },
    take: 16, // 多拿一些候选，按匹配标签数重新排序后再截断到实际展示数量，避免召回太窄
  });

  return candidates
    .map((a) => ({
      ...a,
      matchedTags: a.tags.filter((t) => tagIds.includes(t.id)).length,
      tags: a.tags.map((t) => t.name), // AlbumCard 要的是标签名字符串数组，不是 { id, name } 对象
      publisherLabel: publisherBadgeLabel(a.publishedBy),
    }))
    .sort((a, b) => b.matchedTags - a.matchedTags) // Array.sort 是稳定排序，同分数的保留原本按发布时间倒序的次序
    .slice(0, 6);
}

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}): Promise<Metadata> {
  const { slug } = await params;

  const album = await getAlbum(slug);
  if (album) {
    const settings = await getSiteSettings();
    const title = `${album.title} - ${settings.siteTitle}`;
    const description = album.description || settings.siteDescription;
    // 私密相册没设封面时，不能兜底用 photos[0] —— OG/Twitter 这些 meta 标签是写进
    // 页面 <head> 里的，任何人查看源码都能看到，等于把第一张私密照片的直链泄露出去了。
    // 公开相册没这个顾虑，跟之前行为保持一致。
    const cover = album.coverKey || (album.visibility === 'PUBLIC' ? album.photos[0]?.r2Key : undefined);
    const url = `${siteUrl()}/${album.slug}`;

    return {
      title,
      description,
      alternates: { canonical: url },
      openGraph: {
        title,
        description,
        url,
        type: 'article',
        // 供社交平台预览卡片、搜索引擎判断内容新鲜度用，不是给人看的展示位
        publishedTime: (album.publishedAt ?? album.createdAt).toISOString(),
        images: cover ? [{ url: publicUrl(cover) }] : undefined,
      },
      twitter: {
        card: cover ? 'summary_large_image' : 'summary',
        title,
        description,
        images: cover ? [publicUrl(cover)] : undefined,
      },
    };
  }

  const tag = decodeURIComponent(slug);
  if (await tagExists(tag)) {
    const { page } = getPageParams(await searchParams);
    const [settings, sample] = await Promise.all([
      getSiteSettings(),
      // 拿这个标签下最新的一张封面图当分享预览图，比用兜底的站点默认图更相关
      prisma.album.findFirst({
        where: { status: 'PUBLISHED', tags: { some: { name: tag } } },
        orderBy: { publishedAt: 'desc' },
        select: { coverKey: true },
      }),
    ]);

    const title = `标签：${tag}`;
    const description = `${settings.siteTitle}中标记为「${tag}」的图集`;
    const url = `${siteUrl()}/${encodeURIComponent(tag)}`;
    const image = sample?.coverKey ? publicUrl(sample.coverKey) : undefined;

    return {
      title,
      description,
      alternates: { canonical: url },
      // 翻页页面（第 2 页起）跟第 1 页内容重复度高，不值得单独索引
      ...(page > 1 ? { robots: { index: false, follow: true } } : {}),
      openGraph: {
        title,
        description,
        url,
        type: 'website',
        images: image ? [{ url: image }] : undefined,
      },
      twitter: {
        card: image ? 'summary_large_image' : 'summary',
        title,
        description,
        images: image ? [image] : undefined,
      },
    };
  }

  return {};
}

export default async function VirtualSlugPage({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  const { slug } = await params;

  const album = await getAlbum(slug);
  if (album) {
    return <AlbumView album={album} />;
  }

  const tag = decodeURIComponent(slug);
  if (await tagExists(tag)) {
    return <TagView tag={tag} searchParams={searchParams} />;
  }

  notFound();
}

// ---------------------------------------------------------------------------
// 图集详情视图
// ---------------------------------------------------------------------------

type AlbumWithRelations = NonNullable<Awaited<ReturnType<typeof getAlbum>>>;

async function AlbumView({ album }: { album: AlbumWithRelations }) {
  const { prev, next } = await getAdjacentAlbums(album);
  const relatedAlbums = await getRelatedAlbums(album);

  const albumUrl = `${siteUrl()}/${album.slug}`;
  // ImageGallery + 每张图片对应的 ImageObject：帮助 Google 图片搜索理解这是一个图集，
  // 以及每张图的尺寸、说明文字，从而更容易被图片搜索收录、展示更完整的信息。
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ImageGallery',
    name: album.title,
    description: album.description || undefined,
    url: albumUrl,
    ...(album.visibility === 'PUBLIC' && album.photos.length > 0
      ? {
          image: album.photos.map((photo) => publicUrl(photo.r2Key)),
          associatedMedia: album.photos.map((photo) => ({
            '@type': 'ImageObject',
            contentUrl: publicUrl(photo.r2Key),
            width: photo.width,
            height: photo.height,
            name: photo.altText || album.title,
          })),
        }
      : {}),
  };

  // 有广告：max-w-6xl 两栏（内容 80% + 广告栏）；没广告：单栏，收窄到 max-w-4xl 居中，
  // 这样单列大图的宽度跟有广告时的主内容列差不多，不会因为没广告就突然变得特别大
  return (
    <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 px-4 py-8 lg:has-[aside]:max-w-6xl lg:has-[aside]:grid-cols-[4fr_1fr]">
      <div id="top" className="min-w-0">
      <script
        type="application/ld+json"
        // JSON.stringify 出来的内容都来自数据库字段，理论上可能含 </script> 之类的字符，
        // 用 <\/script> 转义一下，避免被浏览器提前截断这段 script 标签
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      {album.category && (
        <div className="flex items-center gap-1 text-sm uppercase tracking-wide text-[var(--fg-50)]">
          {album.category.parent && (
            <>
              <Link href={`/?category=${album.category.parent.slug}`} className="hover:text-[var(--text-color)]">
                {album.category.parent.name}
              </Link>
              <span>/</span>
            </>
          )}
          <Link href={`/?category=${album.category.slug}`} className="hover:text-[var(--text-color)]">
            {album.category.name}
          </Link>
        </div>
      )}
      <h1 className="mt-2 text-2xl font-semibold leading-snug sm:text-3xl">{album.title}</h1>
      <time
        dateTime={(album.publishedAt ?? album.createdAt).toISOString()}
        className="mt-2 block text-sm text-[var(--fg-50)]"
      >
        {(album.publishedAt ?? album.createdAt).toLocaleDateString('zh-CN', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        })}
      </time>
      {album.description && <p className="mt-2 text-[var(--fg-60)]">{album.description}</p>}
      {album.tags.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {album.tags.map((tag) => (
            <Link
              key={tag.id}
              href={`/${encodeURIComponent(tag.name)}`}
              style={tagBadgeStyle(tag.name)}
              className="rounded-full px-3 py-1 text-xs transition hover:opacity-80"
            >
              {tag.name}
            </Link>
          ))}
        </div>
      )}

      <div className="mt-4 -ml-3">
        <ShareButton
          title={album.title}
          coverUrl={
            album.coverKey || (album.visibility === 'PUBLIC' && album.photos[0]?.r2Key)
              ? publicUrl(album.coverKey || (album.visibility === 'PUBLIC' ? album.photos[0]!.r2Key : ''))
              : undefined
          }
        />
      </div>

      {album.visibility === 'PUBLIC' ? (
        <PhotoGallery
          photos={album.photos.map((photo, index) => ({
            id: photo.id,
            url: publicUrl(photo.r2Key),
            // 灯箱底部缩略图带用的小图（600px webp；原图本来就小时它和原图是同一个文件）
            thumbUrl: publicUrl(photo.thumbKey),
            width: photo.width,
            height: photo.height,
            // 没单独写说明的照片用"相册标题 + 序号"，避免同一页里几十张图 alt 完全一样
            alt: photo.altText || `${album.title} - 第 ${index + 1} 张`,
            blurDataURL: photo.blurDataURL || undefined,
            takenAt: photo.takenAt ? photo.takenAt.toISOString() : undefined,
            cameraMake: photo.cameraMake || undefined,
            cameraModel: photo.cameraModel || undefined,
            lensModel: photo.lensModel || undefined,
            focalLength: photo.focalLength || undefined,
            aperture: photo.aperture || undefined,
            shutterSpeed: photo.shutterSpeed || undefined,
            iso: photo.iso || undefined,
          }))}
        />
      ) : (
        <div className="mt-6">
          <PrivateAlbumGallery slug={album.slug} albumTitle={album.title} />
        </div>
      )}

      {relatedAlbums.length > 0 && (
        <div className="mt-14">
          <h2 className="mb-4 text-sm font-medium text-[var(--fg-60)]">你可能还喜欢</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {relatedAlbums.map((related) => (
              <AlbumCard key={related.slug} album={related} priority={false} />
            ))}
          </div>
        </div>
      )}

      <div className="mt-10 -mx-3 flex items-center justify-between gap-1 text-sm">
        <Link
          href="/"
          className="flex min-h-11 items-center gap-1 rounded px-3 text-[var(--fg-50)] hover:bg-[var(--fg-5)] hover:text-[var(--text-color)]"
        >
          <span aria-hidden>⌂</span> 首页
        </Link>

        <a
          href="#top"
          className="flex min-h-11 items-center gap-1 rounded px-3 text-[var(--fg-50)] hover:bg-[var(--fg-5)] hover:text-[var(--text-color)]"
        >
          <span aria-hidden>↑</span> 返回顶部
        </a>

        <BackButton />
      </div>

      <nav className="mt-4 grid grid-cols-2 gap-3 border-t border-[var(--fg-10)] pt-6">
        {prev ? (
          <Link href={`/${prev.slug}`} className="group flex min-w-0 items-center gap-3 overflow-hidden">
            {prev.coverKey && (
              <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded bg-[var(--fg-5)]">
                <Image
                  src={publicUrl(prev.coverKey)}
                  alt=""
                  fill
                  sizes="56px"
                  className="object-cover"
                  {...(prev.coverBlurDataURL
                    ? { placeholder: 'blur' as const, blurDataURL: prev.coverBlurDataURL }
                    : {})}
                />
                {prev.visibility === 'PRIVATE' && (
                  <span
                    aria-hidden
                    className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-black/60"
                    title="需要授权访问"
                  />
                )}
              </div>
            )}
            <div className="min-w-0">
              <p className="text-xs text-[var(--fg-50)]">上一个</p>
              <p className="truncate text-sm text-[var(--fg-80)] group-hover:text-[var(--text-color)]">
                {prev.title}
              </p>
            </div>
          </Link>
        ) : (
          <div />
        )}

        {next ? (
          <Link
            href={`/${next.slug}`}
            className="group flex min-w-0 items-center justify-end gap-3 overflow-hidden text-right"
          >
            <div className="min-w-0">
              <p className="text-xs text-[var(--fg-50)]">下一个</p>
              <p className="truncate text-sm text-[var(--fg-80)] group-hover:text-[var(--text-color)]">
                {next.title}
              </p>
            </div>
            {next.coverKey && (
              <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded bg-[var(--fg-5)]">
                <Image
                  src={publicUrl(next.coverKey)}
                  alt=""
                  fill
                  sizes="56px"
                  className="object-cover"
                  {...(next.coverBlurDataURL
                    ? { placeholder: 'blur' as const, blurDataURL: next.coverBlurDataURL }
                    : {})}
                />
                {next.visibility === 'PRIVATE' && (
                  <span
                    aria-hidden
                    className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-black/60"
                    title="需要授权访问"
                  />
                )}
              </div>
            )}
          </Link>
        ) : (
          <div />
        )}
      </nav>

      {/* 浏览量埋点：客户端上报，不影响静态页缓存 */}
      <ViewTracker slug={album.slug} />
      </div>

      <AdSidebar />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 标签列表视图
// ---------------------------------------------------------------------------

type SortOption = 'new' | 'views' | 'random';
const SORT_LABELS: Record<SortOption, string> = { new: '最新', views: '最热', random: '随机' };

const TAG_ALBUM_SELECT = {
  id: true,
  title: true,
  slug: true,
  coverKey: true,
  coverBlurDataURL: true,
  visibility: true,
  tags: { select: { name: true } },
  publishedBy: { select: { role: true, email: true } },
} as const;

async function TagView({ tag, searchParams }: { tag: string; searchParams: SearchParams }) {
  const sp = await searchParams;
  const { page, skip, take } = getPageParams(sp, GALLERY_PAGE_SIZE);
  const sort: SortOption = sp.sort === 'views' || sp.sort === 'random' ? sp.sort : 'new';

  const where = { status: 'PUBLISHED' as const, tags: { some: { name: tag } } };

  let rawAlbums: {
    id: string;
    title: string;
    slug: string;
    coverKey: string | null;
    coverBlurDataURL: string | null;
    visibility: 'PUBLIC' | 'PRIVATE';
    tags: { name: string }[];
    publishedBy: { role: 'SUPER_ADMIN' | 'ADMIN'; email: string } | null;
  }[];
  let totalCount: number;

  if (sort === 'random') {
    // 跟首页 app/(front)/page.tsx 是同一套思路：先只查 id，用"当前小时"当种子洗牌切出这一页，
    // 再单独查这一小撮的完整字段——避免把这个标签下全部图集的完整数据都查出来
    const allIds = await prisma.album.findMany({ where, select: { id: true }, orderBy: { publishedAt: 'desc' } });
    totalCount = allIds.length;
    const shuffledIds = seededShuffle(allIds.map((a) => a.id), currentHourSeed());
    const pageIds = shuffledIds.slice(skip, skip + take);

    const rows = await prisma.album.findMany({ where: { id: { in: pageIds } }, select: TAG_ALBUM_SELECT });
    const byId = new Map(rows.map((r) => [r.id, r]));
    rawAlbums = pageIds.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
  } else {
    const orderBy = sort === 'views' ? ({ viewCount: 'desc' } as const) : ({ publishedAt: 'desc' } as const);
    const [rows, count] = await Promise.all([
      prisma.album.findMany({ where, orderBy, skip, take, select: TAG_ALBUM_SELECT }),
      prisma.album.count({ where }),
    ]);
    rawAlbums = rows;
    totalCount = count;
  }

  const albums = rawAlbums.map((a) => ({
    ...a,
    tags: a.tags.map((t) => t.name),
    publisherLabel: publisherBadgeLabel(a.publishedBy),
  }));
  const totalPages = getTotalPages(totalCount, GALLERY_PAGE_SIZE);

  function sortLink(target: SortOption) {
    const qs = new URLSearchParams();
    if (target !== 'new') qs.set('sort', target);
    const query = qs.toString();
    return query ? `/${encodeURIComponent(tag)}?${query}` : `/${encodeURIComponent(tag)}`;
  }

  return (
    <div className="mx-auto max-w-[1800px]">
      <div className="flex items-center justify-between gap-2 px-4 py-4">
        <h1 className="text-lg text-[var(--fg-80)]">
          标签：<span className="text-[var(--text-color)]">{tag}</span>
        </h1>
        <Link href="/tags" className="text-sm text-[var(--fg-50)] hover:text-[var(--text-color)]">
          全部标签
        </Link>
      </div>

      <div className="flex justify-end gap-1 px-4 pb-2 text-xs">
        {(Object.keys(SORT_LABELS) as SortOption[]).map((option) => (
          <Link
            key={option}
            href={sortLink(option)}
            aria-current={sort === option}
            className={
              sort === option
                ? 'rounded-full px-3 py-1 text-[var(--accent-contrast)]'
                : 'rounded-full px-3 py-1 text-[var(--fg-50)] hover:text-[var(--text-color)]'
            }
            style={sort === option ? { backgroundColor: 'var(--accent-color)' } : undefined}
          >
            {SORT_LABELS[option]}
          </Link>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-6 px-1 lg:has-[aside]:grid-cols-[4fr_1fr] lg:px-4">
        <div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-5 p-1 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
            {albums.map((album, index) => (
              <AlbumCard key={album.slug} album={album} priority={index < 6} />
            ))}
            {albums.length === 0 && (
              <p className="col-span-full p-8 text-center text-[var(--fg-50)]">这个标签下暂时没有图集</p>
            )}
          </div>

          <Pagination
            currentPage={page}
            totalPages={totalPages}
            basePath={`/${encodeURIComponent(tag)}`}
            extraParams={{ sort: sort !== 'new' ? sort : undefined }}
          />
        </div>

        <AdSidebar />
      </div>
    </div>
  );
}
