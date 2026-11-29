import { scrypt, timingSafeEqual } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { createAuthMiddleware } from 'better-auth/api';
import { verifyPassword } from 'better-auth/crypto';
import { admin, openAPI, username } from 'better-auth/plugins';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * @feedlore/auth — better-auth 集成骨架（v2 P1 脚手架）。
 *
 * 设计要点见同目录 DESIGN.md。本文件是可编译的骨架，表明 better-auth + Hono + Drizzle
 * 的组合在类型层面成立；真正落地需等 packages/db 的 auth schema 就绪（P3）。
 */

/**
 * 旧版（legacy）密码哈希的兼容标记。
 *
 * legacy 用 `scryptSync(pwd, salt, 64)`（Node 默认 N=16384,r=8,p=1），better-auth
 * 默认是 r=16 —— 两者不能走同一条校验路径。迁移脚本把旧版的 `salt` / `password_hash`
 * 原样存成 `legacy$<salt>$<hex>`，这里识别该前缀并复刻 legacy 的派生参数；
 * 首次成功登录后由 after 钩子换成 better-auth 的哈希（r=16），老格式随即退场。
 *
 * 前缀用 `$` 是为了和 better-auth 的 `salt:hash` 天然区分（salt 是 hex，不含 `$`）。
 */
const LEGACY_PASSWORD_PREFIX = 'legacy$';

/** 迁移脚本写入 v2 accounts.password 的格式。 */
export function formatLegacyPasswordHash(salt: string, hash: string): string {
  return `${LEGACY_PASSWORD_PREFIX}${salt}$${hash}`;
}

export function isLegacyPasswordHash(hash: string | null | undefined): boolean {
  return typeof hash === 'string' && hash.startsWith(LEGACY_PASSWORD_PREFIX);
}

/** 用户名校验规则：`/^[\w.\-@]{1,40}$/`，区分大小写。 */
export function isLegacyUsername(value: string): boolean {
  return /^[\w.\-@]{1,40}$/.test(value);
}

/** 回调版 scrypt：不阻塞事件循环，参数与 legacy 的 scryptSync 默认值一致。 */
function scryptLegacy(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function verifyLegacyPassword(hash: string, password: string): Promise<boolean> {
  const parts = hash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  if (expected.length !== 64) return false;
  const actual = await scryptLegacy(password, salt);
  return timingSafeEqual(actual, expected);
}

/**
 * 密码校验入口：legacy 标记走旧版参数，其余交给 better-auth 默认实现。
 * 导出是为了让「迁移后仍能用原密码登录」有独立的回归测试。
 */
export async function verifyPasswordHash(data: {
  hash: string;
  password: string;
}): Promise<boolean> {
  if (isLegacyPasswordHash(data.hash)) return verifyLegacyPassword(data.hash, data.password);
  return verifyPassword(data);
}

/**
 * 受信来源：静态列表，或按请求推导的函数。
 *
 * 零配置部署里域名是未知的（不填任何东西），只能从请求的 Host
 * 推出「同源」候选。浏览器带来的 Origin 无法伪造：跨站请求的 Origin 是攻击者
 * 域名，与本站 Host 对不上，仍会被拒。
 */
export type TrustedOrigins =
  | string[]
  | ((request?: Request) => (string | undefined | null)[] | Promise<(string | undefined | null)[]>);

export interface CreateAuthOptions {
  /**
   * Drizzle pg 实例（来自 packages/db）。
   * 泛型放开：db 包导出的是带具体 schema 的 NodePgDatabase<typeof schema>，
   * 而 better-auth 的 drizzleAdapter 只按运行时形态访问表；若把泛型收紧成
   * Record<string, never>，传入具体实例会因 dbName 不兼容而编译失败。
   */
  // biome-ignore lint/suspicious/noExplicitAny: better-auth drizzleAdapter 只按运行时形态访问表，收紧泛型会因 dbName 不兼容而编译失败
  db: NodePgDatabase<any>;
  /** 会话加密密钥（对应 AUTH_SECRET / BETTER_AUTH_SECRET）。 */
  secret: string;
  /** 后端基础 URL，better-auth 用于拼接回调。 */
  baseURL: string;
  /** 受信前端源（SPA 跨域携带 Cookie 必需）。 */
  trustedOrigins: TrustedOrigins;
  /**
   * Cookie 是否仅限 HTTPS。
   * ⚠️ 默认 true（生产正确），但在**纯 HTTP 环境（如内网测试容器）下浏览器/客户端
   * 不会回传 secure Cookie**，表现为「登录成功但后续请求仍 401」。测试栈必须显式传 false。
   */
  secureCookies?: boolean;
  /**
   * 是否信任反代的客户端 IP 头（`X-Forwarded-For` / `X-Real-IP`）。
   *
   * ⚠️ 只有**确实挂在反代后面**时才开：直接暴露端口时开它，任何人都能伪造该头，
   * 把登录限流按 IP 分桶的防护变成一句空话（换一个 header 就是一次新配额）。
   * 不开的代价是 better-auth 拿不到客户端 IP → 限流退化成「全站共用一个桶」，
   * 别人连错几次密码就可能把你也锁在门外。生产（1Panel 反代 → 3211）应当开启。
   */
  trustProxy?: boolean;
}

export function createAuth(opts: CreateAuthOptions) {
  return betterAuth({
    // ⚠️ usePlural 必须显式开启：better-auth 默认按**单数**表名（user/session/account/
    // verification）查找，而 packages/db 的 schema 是复数（users/sessions/...）。
    // 漏掉这一项时编译期一切正常，运行期才抛 SchemaMismatchError（Missing tables）。
    database: drizzleAdapter(opts.db, { provider: 'pg', usePlural: true }),
    secret: opts.secret,
    baseURL: opts.baseURL,
    trustedOrigins: opts.trustedOrigins,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 4,
      requireEmailVerification: false,
      // 只替换 verify：新密码仍用 better-auth 默认 scrypt(r=16) 生成
      password: { verify: verifyPasswordHash },
    },
    /* better-auth 自身的无状态端点可使用签名缓存；FeedLore 的业务鉴权与
     * /api/session 显式 disableCookieCache，确保降级、改密和会话吊销立即生效。 */
    session: {
      cookieCache: { enabled: true, maxAge: 10, strategy: 'compact' },
    },
    /* 业务字段：首次登录必须改密。
     *
     * 放在 additionalFields 而不是每次请求查库：getSession 会把它一起带回来，
     * 中间件与前端都零额外往返。`input: false` 表示客户端不能通过
     * /api/auth/update-user 之类把它改成 false 来绕过强制改密 —— 只有
     * 服务端（/api/account 改密成功后）直接写库才能清掉这个标记。 */
    user: {
      additionalFields: {
        mustChangePassword: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
        /* ⚠️ 不要把 users.prefs 挂成 additionalField。
         *
         * cookieCache 会把 session.user 整包写进 `better-auth.session_data` Cookie：
         * 偏好里带着 filters / watchRules / groupOrder / appearance，序列化后 3.7KB 起步，
         * 登录响应头合计超过 4KB —— nginx 默认 `proxy_buffer_size 4k` 直接
         * `upstream sent too big header` 返回 502（表现为「密码对但登录不了」），
         * 而且浏览器的单 Cookie 4KB 上限也随时会被撑爆。
         * 首屏需要的只是 layout，由 app.ts 在注入 `window.__LAYOUT__` 时查一次
         * users.prefs 即可（仅 HTML 文档请求，API 不受影响）。 */
      },
    },
    /* 登录统一走 /api/login（外层已按客户端 IP 限流），直连 /api/auth/sign-in/*
     * 在 app.ts 被拒。这里关掉 better-auth 的登录桶：它拿不到可信 IP 时会退化成
     * 全站共享的 3 次/10 秒桶，让一个人就能把所有人锁在门外。 */
    rateLimit: {
      customRules: {
        '/sign-in/email': false,
        '/sign-in/username': false,
      },
    },
    // username：保持 legacy「用户名即登录标识」的体验（better-auth 默认走 email）。
    // 默认插件只收 [A-Za-z0-9_.] 且强制小写；本站规则是 [\w.\-@]{1,40} 且区分大小写，
    // 不放宽的话，带 `-`/`@` 或大写的存量用户名迁移后根本登不进来。
    // admin：提供 /api/auth/admin/* 与 user.role 列，替代手写 isAdmin()
    // openAPI：可选，便于生成客户端与文档
    plugins: [
      username({
        minUsernameLength: 1,
        maxUsernameLength: 40,
        usernameNormalization: false,
        usernameValidator: isLegacyUsername,
      }),
      admin(),
      openAPI(),
    ],
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        // legacy 哈希登录成功后原地换成 r=16；verify 拿不到用户 id，只能在这里做。
        // 失败只记日志：密码已经校验通过，不能因为后台升级失败把用户挡在门外。
        // /api/login 走的是 username 插件（/sign-in/username），别只盯 email。
        if (ctx.path !== '/sign-in/email' && ctx.path !== '/sign-in/username') return;
        const user = ctx.context.newSession?.user;
        const body = ctx.body as { password?: unknown } | undefined;
        if (!user || typeof body?.password !== 'string') return;
        try {
          const account = await ctx.context.internalAdapter.findCredentialAccount(user.id);
          if (!isLegacyPasswordHash(account?.password)) return;
          const upgraded = await ctx.context.password.hash(body.password);
          await ctx.context.internalAdapter.updatePassword(user.id, upgraded);
        } catch (err) {
          ctx.context.logger.error(
            'failed to upgrade the legacy password hash (this sign-in still succeeds)',
            err,
          );
        }
      }),
    },
    advanced: {
      // secure Cookie 在纯 HTTP 下不会被回传 → 登录成功却仍 401，测试栈务必传 false。
      defaultCookieAttributes: {
        secure: opts.secureCookies ?? true,
        httpOnly: true,
        // 本站与 API 同源部署：Lax 足以保持登录态，同时让浏览器不随跨站 POST 带 Cookie。
        // （None 只适用于真正的跨站前端；这里用了反而把 CSRF 防线全押在 Origin 校验上。）
        sameSite: 'lax',
      },
      // 反代后面才信任 XFF：见 CreateAuthOptions.trustProxy 注释
      ...(opts.trustProxy
        ? { ipAddress: { ipAddressHeaders: ['x-forwarded-for', 'x-real-ip'] } }
        : {}),
    },
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;
/** 注入到 Hono context 的会话类型（c.get('user') / c.get('session')）。 */
export type SessionUser = AuthInstance['$Infer']['Session']['user'];
export type SessionData = AuthInstance['$Infer']['Session']['session'];
