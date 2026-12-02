-- 管理员会话版本号，用来让已签发的 admin_session 令牌可以被主动撤销。
-- 令牌里带着签发时的版本号，校验时跟这一列比对，不一致就视为失效。
-- 改密码、登出、开关两步验证、超级管理员帮忙重置密码时会把它 +1。
-- 默认 0：已有账号不受影响（但旧令牌没有版本号，部署后会被要求重新登录一次，这是预期的）。
ALTER TABLE "AdminUser" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
