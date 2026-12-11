/**
 * 偏好接口（契约：contract.prefs.get / update）
 *
 * 数据来源两处：
 * - `users.prefs`（jsonb）：布局 / 过滤规则 / 关注屏蔽 / webhook / 日报配置；
 * - `user_llm`（侧表）：模型 baseUrl / model / thinking，以及**只看「有没有 key」**。
 *
 * 外观（主题 / 字号 / 正文排版）不在这里：它只存在浏览器本机 localStorage，
 * 服务端不读不写；账号里遗留的 `prefs.appearance` 已废弃。
 *
 * 读的一律是「清洗后的视图」：库里可能躺着老版本写的脏值（比如 view='table' 之后
 * 被删掉的枚举），直接透出会让前端渲染出白屏或让 assertResponse 500。
 * 清洗器在 `lib/prefs.ts`，与 legacy `lib/prefs.js` 行为一致。
 *
 * 写的三条语义（与 legacy 一致，别改成「整份替换」）：
 * 1. layout 是**按现有值合并后再清洗**：前端只提交改动的键时，
 *    未提交的键必须保持用户原值，不能被 sanitize 的默认值冲掉。
 * 2. filters / watchRules 是**整组替换**：规则是列表，部分合并没有意义。
 * 3. digest 的 `lastAuto` 是服务端调度器独占写入的字段，客户端提交的同名字段一律忽略 ——
 *    否则用户每改一次别的选项就会把「今天已跑过」抹掉，调度器会在同一时间点反复重跑。
 */

import { getCryptoSecret, userLlmForStore, userLlmForView } from '@feedlore/ai';
import type { AuthInstance } from '@feedlore/auth';
import {
  type PrefsPatchBody,
  prefsPatchBody,
  prefsResponse,
  prefs as prefsSpec,
} from '@feedlore/contract';
import { type Db, entries, feeds, userLlm, users } from '@feedlore/db';
import { zValidator } from '@hono/zod-validator';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { ApiException, apiError } from '../lib/apiError';
import {
  deleteLlmModel,
  deleteLlmVendor,
  listLlmModels,
  listLlmVendors,
  loadLlmRoutes,
  saveLlmRoutes,
  upsertLlmModel,
  upsertLlmVendor,
} from '../lib/llmProviders';
import { assertPublicHost } from '../lib/net';
import {
  sanitizeDigest,
  sanitizeFilters,
  sanitizeLayout,
  sanitizeRules,
  sanitizeWatchExpireDays,
  sanitizeWatchRules,
  sanitizeWebhook,
  userDigest,
  userFilters,
  userGroupOrder,
  userLayout,
  userRules,
  userWatchExpireDays,
  userWatchRules,
  userWebhook,
} from '../lib/prefs';
import { lastRuleFailure, lastRuleRun } from '../lib/ruleRuntime';
import { mergeRuleEffects } from '../lib/rules';
import { assertResponse, BadRequest } from '../lib/validate';
import { expireWatchTags } from '../lib/watch-expire';
import { type AppEnv, requireAuth } from '../middleware/auth';

/**
 * 模型配置行 → 契约视图（`lib/ai` 的 `userLlmForView`）。
 *
 * 掩码需要解密，而解密需要 cryptoSecret —— 所以视图不能脱离 db 生成。
 * 与 legacy 的差别只在「谁负责解密」：那边 `userLlmForView(prefs, cryptoSecret)`，
 * 这里密文落的是 `user_llm` 侧表，形状换了但语义一致。
 */
type PrefsBag = Record<string, unknown>;

/** 把任意对象安全地当成 prefs 分组读（库里可能是 null / 字符串 / 数组）。 */
function groupOf(prefs: PrefsBag, key: string): Record<string, unknown> {
  const v = prefs[key];
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function prefsRoutes(db: Db | null, auth: AuthInstance | null) {
  return (
    new Hono<AppEnv>()
      .post(
        '/api/rules/preview',
        requireAuth(auth, 'user'),
        zValidator('json', z.object({ rules: z.array(z.unknown()).max(100) })),
        async (c) => {
          if (!db) return apiError(c, 'E_DB_NOT_READY');
          const rules = sanitizeRules(c.req.valid('json').rules);
          const rows = await db
            .select({
              id: entries.id,
              guid: entries.guid,
              title: entries.title,
              description: entries.description,
              content: entries.content,
              tags: entries.tags,
              feedId: feeds.id,
              groupName: feeds.groupName,
            })
            .from(entries)
            .innerJoin(feeds, eq(feeds.id, entries.feedId))
            .where(eq(feeds.ownerId, c.get('user').id))
            .orderBy(desc(entries.id))
            .limit(200);
          const matches = rows.flatMap((row) => {
            const effect = mergeRuleEffects(rules, row, {
              id: row.feedId,
              groupName: row.groupName,
            });
            return effect ? [{ id: String(row.id), title: row.title, effect }] : [];
          });
          return c.json({ examined: rows.length, matches });
        },
      )
      .post(
        '/api/rules/apply-preview',
        requireAuth(auth, 'write'),
        zValidator(
          'json',
          z.object({
            rules: z.array(z.unknown()).max(100),
            ids: z.array(z.string().regex(/^\d+$/)).min(1).max(200),
          }),
        ),
        async (c) => {
          if (!db) return apiError(c, 'E_DB_NOT_READY');
          const body = c.req.valid('json');
          const rules = sanitizeRules(body.rules);
          const ids = [...new Set(body.ids.map(Number))].filter(Number.isSafeInteger);
          const uid = c.get('user').id;
          const result = await db.transaction(async (tx) => {
            const rows = await tx
              .select({
                id: entries.id,
                guid: entries.guid,
                title: entries.title,
                description: entries.description,
                content: entries.content,
                tags: entries.tags,
                isFavorite: entries.isFavorite,
                isRead: entries.isRead,
                feedId: feeds.id,
                groupName: feeds.groupName,
              })
              .from(entries)
              .innerJoin(feeds, eq(feeds.id, entries.feedId))
              .where(and(eq(feeds.ownerId, uid), inArray(entries.id, ids)))
              .for('update');
            let matched = 0;
            for (const row of rows) {
              const effect = mergeRuleEffects(rules, row, {
                id: row.feedId,
                groupName: row.groupName,
              });
              if (!effect) continue;
              matched++;
              const set: {
                tags?: string[];
                isFavorite?: boolean;
                favoritedAt?: Date;
                isRead?: boolean;
                readAt?: Date;
              } = {};
              if (effect.tags.length)
                set.tags = [...new Set([...(row.tags ?? []), ...effect.tags])].slice(0, 24);
              if (effect.favorite && !row.isFavorite) {
                set.isFavorite = true;
                set.favoritedAt = new Date();
              }
              if (effect.markRead && !row.isRead) {
                set.isRead = true;
                set.readAt = new Date();
              }
              if (Object.keys(set).length)
                await tx.update(entries).set(set).where(eq(entries.id, row.id));
            }
            return { examined: rows.length, matched };
          });
          return c.json(result);
        },
      )
      /* ---------------- GET /api/prefs ---------------- */
      .get(prefsSpec.get.path, requireAuth(auth, 'user'), async (c) => {
        if (!db) return apiError(c, 'E_DB_NOT_READY');

        const uid = c.get('user').id;

        const [userRow] = await db
          .select({ prefs: users.prefs })
          .from(users)
          .where(eq(users.id, uid))
          .limit(1);
        if (!userRow) return apiError(c, 'E_USER_NOT_FOUND', { status: 401 });

        const [llmRow] = await db
          .select({
            encryptedKey: userLlm.encryptedKey,
            baseUrl: userLlm.baseUrl,
            model: userLlm.model,
            temperature: userLlm.temperature,
            thinking: userLlm.thinking,
            thinkingDepth: userLlm.thinkingDepth,
          })
          .from(userLlm)
          .where(eq(userLlm.userId, uid))
          .limit(1);

        const secret = await getCryptoSecret(db);
        const [llmVendorsView, llmModelsView, llmRoutesView] = await Promise.all([
          listLlmVendors(db, uid),
          listLlmModels(db, uid),
          loadLlmRoutes(db, uid),
        ]);
        /* `llm` 是 0015 之前的旧视图，新前端不再读它；这里从默认模型回填，
         * 让仍按旧形状读的客户端（或回滚后的旧界面）拿到一致的默认配置。
         * 没有任何模型时才回落到 user_llm 旧默认槽。 */
        const defaultModel = llmModelsView.find((m) => m.isDefault) || null;
        const llmView = defaultModel
          ? {
              baseUrl: defaultModel.baseUrl,
              model: defaultModel.model,
              temperature: defaultModel.temperature,
              thinking: defaultModel.thinking,
              thinkingDepth: defaultModel.thinkingDepth,
              apiKeySet: defaultModel.apiKeySet,
              apiKeyHint: defaultModel.apiKeyHint,
            }
          : userLlmForView(llmRow, secret);
        const prefs = userRow.prefs;

        const payload = assertResponse(
          prefsResponse,
          {
            groupOrder: userGroupOrder(prefs),
            layout: userLayout(prefs),
            filters: userFilters(prefs),
            watchRules: userWatchRules(prefs),
            watchExpireDays: userWatchExpireDays(prefs),
            webhookUrl: userWebhook(prefs),
            digest: userDigest(prefs),
            rules: userRules(prefs),
            ruleLastRun: lastRuleRun(uid),
            ruleLastFailure: lastRuleFailure(uid),
            llm: llmView,
            llmVendors: llmVendorsView,
            llmModels: llmModelsView,
            llmRoutes: llmRoutesView,
          },
          'GET /api/prefs',
        );
        return c.json(payload);
      })

      /* ---------------- POST /api/prefs ---------------- */
      .post(
        prefsSpec.update.path,
        requireAuth(auth, 'user'),
        zValidator('json', prefsPatchBody, (result) => {
          if (!result.success) throw new BadRequest('POST /api/prefs', result.error.issues);
        }),
        async (c) => {
          if (!db) return apiError(c, 'E_DB_NOT_READY');

          const uid = c.get('user').id;
          const body: PrefsPatchBody = c.req.valid('json');

          /* 只读账户仍可调整「怎么看」（布局 / 分组顺序；外观已存浏览器本机、不走本接口），
           * 但不能再改「抓什么、怎么处理」：过滤规则、关注屏蔽、Webhook、日报、模型全部拒绝。 */
          if (c.get('user').role === 'readonly') {
            const blocked = (
              [
                'filters',
                'watchRules',
                'watchExpireDays',
                'webhookUrl',
                'digest',
                'rules',
                'llm',
              ] as const
            ).filter((k) => body[k] !== undefined);
            if (blocked.length) {
              throw new ApiException('E_READONLY_RULES');
            }
          }

          const [userRow] = await db
            .select({ prefs: users.prefs })
            .from(users)
            .where(eq(users.id, uid))
            .limit(1);
          if (!userRow) return apiError(c, 'E_USER_NOT_FOUND', { status: 401 });

          const prev = (userRow.prefs ?? {}) as PrefsBag;
          const next: PrefsBag = { ...prev };

          if (Array.isArray(body.groupOrder)) {
            next.groupOrder = body.groupOrder
              .filter((g): g is string => typeof g === 'string')
              .map((g) => g.trim().slice(0, 40))
              .filter(Boolean);
          }

          // 合并后再清洗：只改一个布局键不该把其余项重置成默认值
          if (body.layout) {
            next.layout = sanitizeLayout({ ...groupOf(prev, 'layout'), ...body.layout });
          }
          // 规则整组替换（非法规则被清洗器丢弃，而不是整体报错）
          if (Array.isArray(body.filters)) {
            next.filters = sanitizeFilters(body.filters);
          }
          if (Array.isArray(body.watchRules)) {
            next.watchRules = sanitizeWatchRules(body.watchRules);
          }
          if (body.watchExpireDays !== undefined) {
            next.watchExpireDays = sanitizeWatchExpireDays(body.watchExpireDays);
          }

          if (typeof body.webhookUrl === 'string') {
            const hook = sanitizeWebhook(body.webhookUrl);
            /* 保存即校验（S-06）：地址一旦落库，之后每次命中关注规则都会向它 POST。
             * 空串表示「清空」，放行。 */
            if (hook) {
              try {
                await assertPublicHost(hook);
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                throw new ApiException('E_WEBHOOK_URL_UNREACHABLE', { detail: msg });
              }
            }
            next.webhookUrl = hook;
          }

          if (body.digest) {
            const prevDigest = groupOf(prev, 'digest');
            const merged = sanitizeDigest({ ...prevDigest, ...body.digest });
            // lastAuto 只归服务端调度器写
            merged.lastAuto = typeof prevDigest.lastAuto === 'string' ? prevDigest.lastAuto : '';
            next.digest = merged;
          }

          if (Array.isArray(body.rules)) {
            next.rules = sanitizeRules(body.rules);
          }

          await db
            .update(users)
            .set({ prefs: next, updatedAt: sql`now()` })
            .where(eq(users.id, uid));

          // 缩短保留期要立刻生效，不必等下一轮抓取
          if (body.watchExpireDays !== undefined) {
            await expireWatchTags(db, uid).catch(() => 0);
          }

          /* ---- 模型配置：写 user_llm 侧表 ----
           * apiKey 走 packages/ai 的 AEAD 加密（与 legacy 密文格式兼容，迁移不用重填）。
           * 三态语义：字符串非空 → 换新密文；空串 → 清除；未提交 → 不动。
           * 不区分的话，前端「只改模型名」会把已存的 Key 一起冲掉。 */
          if (body.llm) {
            // 模型地址也是出网口（服务端会带着 Key 向它 POST）——只在真的改了时才校验
            const nextBase = typeof body.llm.baseUrl === 'string' ? body.llm.baseUrl.trim() : '';
            if (nextBase) {
              try {
                await assertPublicHost(nextBase);
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                throw new ApiException('E_MODEL_URL_UNREACHABLE', { detail: msg });
              }
            }

            const secret = await getCryptoSecret(db);
            const llmSet = userLlmForStore(
              {
                ...(body.llm.apiKey !== undefined ? { apiKey: body.llm.apiKey.trim() } : {}),
                ...(body.llm.baseUrl !== undefined ? { baseUrl: body.llm.baseUrl } : {}),
                ...(body.llm.model !== undefined ? { model: body.llm.model } : {}),
                ...(body.llm.temperature !== undefined
                  ? { temperature: body.llm.temperature }
                  : {}),
                ...(body.llm.thinking !== undefined ? { thinking: body.llm.thinking } : {}),
                ...(body.llm.thinkingDepth !== undefined
                  ? { thinkingDepth: body.llm.thinkingDepth }
                  : {}),
              },
              secret,
            );

            if (Object.keys(llmSet).length) {
              await db
                .insert(userLlm)
                .values({ userId: uid, ...llmSet })
                .onConflictDoUpdate({
                  target: userLlm.userId,
                  set: { ...llmSet, updatedAt: sql`now()` },
                });
            }
          }

          /* ---- 厂商 / 模型（0017）：单条 upsert / 删除 / 路由合并 ----
           * 都写 user_llm 或 llm_vendors / llm_providers，串行执行避免同一行竞态。 */
          if (body.llmVendor) {
            await upsertLlmVendor(db, uid, body.llmVendor);
          }
          if (body.llmVendorDelete) {
            await deleteLlmVendor(db, uid, body.llmVendorDelete);
          }
          if (body.llmModel) {
            await upsertLlmModel(db, uid, body.llmModel);
          }
          if (body.llmModelDelete) {
            await deleteLlmModel(db, uid, body.llmModelDelete);
          }
          if (body.llmRoutes) {
            await saveLlmRoutes(db, uid, body.llmRoutes);
          }

          const payload = assertResponse(
            prefsSpec.update.response,
            {
              ok: true,
              groupOrder: userGroupOrder(next),
              layout: userLayout(next),
              filters: userFilters(next),
              watchRules: userWatchRules(next),
              watchExpireDays: userWatchExpireDays(next),
              webhookUrl: userWebhook(next),
              digest: userDigest(next),
              rules: userRules(next),
            },
            'POST /api/prefs',
          );
          return c.json(payload);
        },
      )
  );
}
