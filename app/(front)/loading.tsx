import AlbumGridSkeleton from '@/app/components/AlbumGridSkeleton';

// 首页在服务端查库（图集列表、标签、广告设置）需要一点时间，这期间先显示骨架，
// 而不是停在上一个页面不动。放在 (front) 路由组里是为了只作用于首页，
// 不会让 /monkey、/login、/register 这些页面导航时也闪一下图集骨架。
export default function Loading() {
  return <AlbumGridSkeleton />;
}
