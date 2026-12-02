export const PAGE_SIZE = 16;

// 前台图集列表（首页 / 搜索 / 标签页）每页数量。桌面端网格是 5~6 列（xl 5 列、2xl 6 列），
// 24 在 2xl 下正好 6 列×4 行，xl 下 5 列×约 5 行；窄屏 4 列×6 行、3 列×8 行、2 列×12 行也都能整除或接近。
// 后台列表仍用上面的 PAGE_SIZE，不受影响。
export const GALLERY_PAGE_SIZE = 24;

export function getPageParams(
  searchParams: { [key: string]: string | string[] | undefined },
  pageSize: number = PAGE_SIZE,
) {
  const raw = searchParams.page;
  const page = Math.max(1, parseInt(Array.isArray(raw) ? raw[0] : raw || '1', 10) || 1);
  return {
    page,
    skip: (page - 1) * pageSize,
    take: pageSize,
  };
}

export function getTotalPages(totalCount: number, pageSize: number = PAGE_SIZE) {
  return Math.max(1, Math.ceil(totalCount / pageSize));
}
