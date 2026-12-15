/**
 * 条目查询的共享构件（列表筛选语义的唯一真源）。
 *
 * 从 routes/entries.ts 抽出来的原因：MCP 工具（mcp/tools.ts）要按**同一套**
 * 筛选语义查条目——owner 子查询、关键词覆盖正文与标签、收藏/未读/关注过滤。
 * 抽到 lib 让 HTTP 路由与 MCP 工具共同 import，避免第二份真源悄悄走样。
 */

import { entries, entryAiTags, feeds } from '@feedlore/db';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';

/** 条目查询公共列（详情另加 content）。字段名与 CardRow 一一对应。 */
export const CARD_COLUMNS = {
  id: entries.id,
  feedId: entries.feedId,
  title: entries.title,
  link: entries.link,
  pwd: entries.pwd,
  description: entries.description,
  size: entries.size,
  tags: entries.tags,
  // AI 标签：与手动 tags 物理隔离；按 (entry_id, feeds.owner_id) 取本人那份。
  // 列表/详情都 innerJoin(feeds)，所以 feeds.ownerId 在此可见。
  aiTags: sql<
    string[]
  >`coalesce((select ${entryAiTags.tags} from ${entryAiTags} where ${entryAiTags.entryId} = ${entries.id} and ${entryAiTags.userId} = ${feeds.ownerId}), ARRAY[]::text[])`,
  image: entries.image,
  images: entries.images,
  links: entries.links,
  sourceUrl: entries.sourceUrl,
  publishedAt: entries.publishedAt,
  isRead: entries.isRead,
  isFavorite: entries.isFavorite,
  favoritedAt: entries.favoritedAt,
  bodyJson: entries.bodyJson,
  bodyVersion: entries.bodyVersion,
  feedName: feeds.title,
};

export interface EntryFilter {
  feedIds: number[] | null;
  q?: string | undefined;
  /** 手动标签（entries.tags） */
  tag?: string | undefined;
  /** AI 标签（entry_ai_tags，与手动标签物理隔离）：点文章页「AI 标签」组用它 */
  aiTag?: string | undefined;
  watch?: 'watch' | 'block' | undefined;
  unread?: boolean;
  fav?: boolean;
}

/** 解析 `feeds=1,2,3`；返回 null 表示「没传这个参数」。 */
export function parseFeedIds(raw: string | undefined): number[] | null {
  if (raw === undefined) return null;
  return raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => Math.trunc(n));
}

/** 筛选条件（列表与「全部已读」共用）。owner 走 ARRAY 子查询，因此 UPDATE 也能直接用。 */
export function entryConditions(uid: string, f: EntryFilter): SQL[] {
  const conds: SQL[] = [
    // ANY(ARRAY(...)) 让 owner 过滤成为一次 InitPlan；写成 IN (subquery) 时
    // 规划器会把 feeds 放到过滤之后做 join，逐行多付一次 join 成本。
    sql`${entries.feedId} = ANY(ARRAY(SELECT ${feeds.id} FROM ${feeds} WHERE ${feeds.ownerId} = ${uid}))`,
  ];
  if (f.feedIds !== null) conds.push(inArray(entries.feedId, f.feedIds));
  // @> 才能利用 entries_tags_idx；= ANY(tags) 会退化成全表筛选。
  if (f.tag) conds.push(sql`${entries.tags} @> ARRAY[${f.tag}]::text[]`);
  if (f.aiTag) {
    // AI 标签在独立表，且必须按 owner 取本人那份——和 CARD_COLUMNS.aiTags 的取值口径一致。
    // 用 exists 而不是 join：列表/UPDATE 共用这套条件，join 会放大行数、让 "all read" 误伤。
    conds.push(sql`exists (
      select 1 from ${entryAiTags}
      where ${entryAiTags.entryId} = ${entries.id}
        and ${entryAiTags.userId} = ${uid}
        and ${f.aiTag} = any(${entryAiTags.tags})
    )`);
  }
  if (f.q) {
    // 空格分隔多词 = AND（每个词都要命中任一字段）；引号短语 = 一个整体项。
    // 这样搜「react hooks」能命中标题写 React、正文提 hooks 的文章，而不是只匹配连续整串。
    for (const kw of searchTerms(f.q)) {
      // 转义 LIKE 通配符（% _）与转义符本身（\）：搜「100%」「a_b」要按字面命中。
      const esc = kw.replace(/[\\%_]/g, (c) => '\\' + c);
      const pat = `%${esc}%`;
      // 覆盖标题/摘要/正文/标签：只搜标题/描述时，正文与标签里的关键词搜不到。
      // 正文用裸 ilike：NULL 比较结果为 NULL 等价 false，省掉每行 coalesce 的拷贝。
      conds.push(
        sql`(${entries.title} ilike ${pat}
          or coalesce(${entries.description}, '') ilike ${pat}
          or ${entries.content} ilike ${pat}
          or exists (select 1 from unnest(${entries.tags}) t where t ilike ${pat})
          or exists (select 1 from ${entryAiTags} ait
            where ait.entry_id = ${entries.id} and ait.user_id = ${uid}
              and exists (select 1 from unnest(ait.tags) t where t ilike ${pat})))`,
      );
    }
  }
  if (f.unread) conds.push(eq(entries.isRead, false));
  if (f.fav) conds.push(eq(entries.isFavorite, true));
  if (f.watch) conds.push(eq(entries.watchState, f.watch));
  return conds;
}

/**
 * `sort=relevance` 的分层打分（只在 q 非空时调用；无 q 由路由退回新→旧）。
 *
 * 关键词口径必须与上面的 ilike 条件一致：这里用**原始词**做 strpos，不把
 * `%`/`_`/`\` 的 LIKE 转义串带进来，否则搜「100%」会把转义符一起比，永远 0 分。
 * 层级：标题（前缀命中再加成） > 标签 > 摘要 > 正文。正文只占 10 分：
 * 它很长、几乎什么都命中，权重给高了会把「标题就是这个词」的那条压下去。
 * 同分再用发布时间 / id 稳定兜底，保证分页不重不漏。
 */
export function relevanceScore(q: string | undefined, uid: string): SQL | null {
  const terms = searchTerms(q);
  if (!terms.length) return null;
  const parts = terms.map((raw) => {
    const kw = raw.toLowerCase();
    const tagHit = () => sql`(exists (
                 select 1 from unnest(${entries.tags}) as tg where strpos(lower(tg), ${kw}) > 0
               ) or exists (select 1 from ${entryAiTags} ait
                 where ait.entry_id = ${entries.id} and ait.user_id = ${uid}
                   and exists (select 1 from unnest(ait.tags) tg where strpos(lower(tg), ${kw}) > 0)))`;
    return sql`(case when strpos(lower(coalesce(${entries.title}, '')), ${kw}) > 0
                then 100 + case when strpos(lower(coalesce(${entries.title}, '')), ${kw}) = 1 then 20 else 0 end
                else 0 end)
            + (case when ${tagHit()} then 60 else 0 end)
            + (case when strpos(lower(coalesce(${entries.description}, '')), ${kw}) > 0 then 30 else 0 end)
            + (case when strpos(lower(coalesce(${entries.title}, '')), ${kw}) = 0
                     and strpos(lower(coalesce(${entries.description}, '')), ${kw}) = 0
                     and not ${tagHit()}
                then 10 else 0 end)`;
  });
  return parts.length === 1 ? parts[0]! : sql.join(parts, sql` + `);
}

/** 防止调用方漏 and()：单发也很常见，这里给个便捷包装。 */
export function entryWhere(uid: string, f: EntryFilter) {
  return and(...entryConditions(uid, f));
}

/** 单个查询最多拆几个词：再多对 ilike 组合的过滤成本与收益都不划算。 */
export const MAX_SEARCH_TERMS = 8;

/**
 * 搜索候选窗口：先按当前排序/时间取最近命中的前 N 条，再在窗口内算相关度。
 * 全库逐行 ILIKE 正文 + 精确 count 在几十万条库上单次要 ~15s（前端 8s 超时），
 * 限定窗口后常见词一两秒就能返回；窗口外的命中以「N+」总数表示。
 */
export const SEARCH_CANDIDATE_LIMIT = 300;

function cleanTerm(raw: string): string {
  return raw
    .replace(/^"+|"+$/g, '')
    .trim()
    .slice(0, 100);
}

/**
 * 把搜索词拆成「必须同时命中」的词项（空格分词，双引号包住的短语算一项）。
 * 单字（如中文单字）保留，空项去重，最多 MAX_SEARCH_TERMS 项。
 * 例：`react hooks` → ['react','hooks']；`"machine learning" 论文` → ['machine learning','论文']。
 */
export function searchTerms(q: string | undefined): string[] {
  const s = String(q ?? '').trim();
  if (!s) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null = re.exec(s);
  while (m && out.length < MAX_SEARCH_TERMS) {
    const raw = cleanTerm(m[1] ?? m[2] ?? '');
    if (raw) {
      const key = raw.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(raw);
      }
    }
    m = re.exec(s);
  }
  return out;
}
