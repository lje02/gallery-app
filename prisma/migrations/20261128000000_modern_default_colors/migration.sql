-- 日间主题默认配色改为"暖调纸感"：米白底 #f6f3ee + 暖黑字 #1f1b16 + 赭橙强调色 #c2410c。
-- 只改列的默认值，以及"三个颜色仍然是旧默认值（从没在后台改过）"的那一行——
-- 在后台自定义过配色的站点不受影响，保留自己的颜色。
ALTER TABLE "SiteSetting" ALTER COLUMN "backgroundColor" SET DEFAULT '#f6f3ee';
ALTER TABLE "SiteSetting" ALTER COLUMN "textColor" SET DEFAULT '#1f1b16';
ALTER TABLE "SiteSetting" ALTER COLUMN "accentColor" SET DEFAULT '#c2410c';

UPDATE "SiteSetting"
SET "backgroundColor" = '#f6f3ee', "textColor" = '#1f1b16', "accentColor" = '#c2410c'
WHERE "backgroundColor" IN ('#0b0b0b', '#1e1e1e')
  AND "textColor" = '#f2f2f0'
  AND "accentColor" = '#ffffff';
