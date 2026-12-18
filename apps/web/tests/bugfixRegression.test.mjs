import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/* 跨包 bug 修复的源码契约守卫：这些回归藏在异步竞态 / 分支顺序里，
 * 行为测试难以稳定复现，用「真实代码形态」钉住修法，防止后续改动悄悄回退。 */
const ROOT = new URL('../../../', import.meta.url);
const read = (p) => readFileSync(fileURLToPath(new URL(p, ROOT)), 'utf8');

test('图片缓存：L1/L2 过期即使 ETag 命中也必须转后台刷新（不许 fresh||hit 短路）', () => {
  const s = read('apps/server/src/routes/img.ts');
  assert.ok(
    !/if \(fresh \|\| hit\)/.test(s),
    '不能回到 fresh||hit 短路 —— 那会让过期图永远 304 不刷新',
  );
  // L1 命中同样要判新鲜期：热图不能因为一直留在内存里就永不刷新
  const l1 = s.slice(s.indexOf('// ② L1'), s.indexOf('// ③ L2'));
  assert.match(l1, /Date\.now\(\) - hot\.stamp >= ttlMs\(\)/, 'L1 命中要判过期');
  assert.match(
    l1,
    /scheduleRefresh\(db, key, url, targetDim, params, negKey\)/,
    'L1 过期转后台刷新',
  );
  const l2 = s.slice(s.indexOf('// ③ L2'), s.indexOf('// ③.5'));
  assert.match(l2, /if \(!l2\.fresh\)/, 'L2 过期刷新的判据必须是 !l2.fresh');
  assert.match(
    l2,
    /scheduleRefresh\(db, key, url, targetDim, params, negKey\)/,
    'L2 过期转后台刷新',
  );
  assert.match(
    l2,
    /return hit \? notModified\(l2\.cached, key\) : imageResponse\(l2\.cached, key\);/,
  );
  // 后台刷新必须同键去重 + 失败退避
  const sched = s.slice(s.indexOf('function scheduleRefresh('), s.indexOf('/** 读 L2'));
  assert.ok(
    sched.includes('inFlight.has(key) || !refreshBackoff.can(key)'),
    '刷新前先看去重与退避',
  );
  assert.ok(sched.includes('refreshBackoff.fail(key)'), '刷新失败要记退避');
});

test('命令面板：懒挂载用 pending 意图补开，不靠合成 keydown 竞态', () => {
  const mounts = read('apps/web/src/kernel/mounts.tsx');
  const bridge = read('apps/web/src/kernel/bridge.ts');
  const cmdk = read('apps/web/src/cmdk/CommandPalette.tsx');
  assert.ok(bridge.includes("cmdkPending: '__cmdkPending'"), '桥清单要登记 cmdkPending');
  assert.ok(mounts.includes("provide('cmdkPending', true)"), '入口要记下打开意图');
  assert.ok(
    !/new KeyboardEvent\('keydown'/.test(mounts),
    '不许再补发合成按键（早于 useEffect 监听）',
  );
  const effect = cmdk.slice(cmdk.indexOf('// 懒加载补开'), cmdk.indexOf('// 开合状态同步'));
  assert.ok(effect.includes("get('cmdkPending')"), '组件挂载后要主动消费 pending');
  assert.ok(effect.includes("revoke('cmdkPending')"), 'pending 只消费一次');
});

test('改密：session cookieCache 两个前缀名都过期，且用 append 不覆盖别的 Set-Cookie', () => {
  const s = read('apps/server/src/routes/admin.ts');
  assert.ok(s.includes("'better-auth.session_data'"), '无前缀名要清');
  assert.ok(s.includes("'__Secure-better-auth.session_data'"), 'HTTPS 前缀名也要清');
  const start = s.indexOf('const secure = new URL(c.req.url)');
  assert.ok(start > 0, '要找到改密清 cookie 的分支');
  const block = s.slice(start, start + 700);
  assert.ok(block.includes('{ append: true }'), '多条 Set-Cookie 必须 append');
  assert.ok(block.includes("name.startsWith('__Secure-')"), '带前缀的删除头必须带 Secure 属性');
});

test('阅读位置：顶边越线的条目整条滚出视口时直接 return，不挪到下一条算负偏移', () => {
  const s = read('apps/web/src/core/reader.articles.ts');
  assert.ok(
    /if \(pick && pick\.getBoundingClientRect\(\)\.bottom <= mainTop\) return;/.test(s),
    '整条在视口上方应直接放弃记录',
  );
  assert.ok(
    !/pick = at \+ 1 < items\.length/.test(s),
    '不能补偿挪到 at+1 —— 它顶边还在视口下方，offset 必为负会误清位置',
  );
});

test('单篇刷新：入口锚在发布时间行，只替换正文缓存且按钮自带防重复点击', () => {
  const body = read('apps/web/src/views/ReaderView.body.tsx');
  const pub = body.slice(body.indexOf('if (e.date) {'), body.indexOf('if (e.tags'));
  assert.ok(pub.includes('{refreshSlot}'), '刷新入口必须挂在发布时间这一行');
  const core = read('apps/web/src/core/reader.articles.ts');
  const fn = core.slice(
    core.indexOf('export async function readerRefreshEntry'),
    core.indexOf('/** 正文加载失败的「重试」'),
  );
  assert.ok(fn.includes('state.rdBody.set(id, detail)'), '只替换当前正文缓存');
  assert.ok(!/rdEntries\s*=/.test(fn), '不许重排 / 覆盖列表数据');
  assert.ok(!/isRead|isFavorite/.test(fn), '不许在刷新入口里改用户标记');
  const btn = read('apps/web/src/ui/EntryRefreshButton.tsx');
  assert.ok(btn.includes('if (busy.current) return;'), 'busy ref 必须先于状态拦连点');
  assert.ok(btn.includes('data-state={status}'), '加载 / 成功 / 失败必须落到 DOM 状态');
  assert.ok(btn.includes("disabled={status === 'loading'}"), '加载中必须禁用按钮');
});

test('单篇刷新：卡面内容字段按 id 原位同步，不重排、不碰标记、不重拉列表', () => {
  /* 正文换了但卡面还是旧封面 —— 用户会以为刷新没生效。修法是按 id 找到那一个对象、
   * 展开覆盖内容字段。这里钉住三件事：换哪些字段、怎么换、绝不能做什么。 */
  const core = read('apps/web/src/core/reader.articles.ts');
  const fn = core.slice(
    core.indexOf('function replaceCardFieldsInLists'),
    core.indexOf('/** 正文加载失败的「重试」'),
  );
  assert.ok(fn.length > 0, '必须有 replaceCardFieldsInLists');

  // 换哪些：卡面可见的内容字段都得在清单里（常量定义在函数之前，从整份文件里取）
  const fieldStart = core.indexOf('const CARD_CONTENT_FIELDS');
  assert.ok(fieldStart > 0, '必须有 CARD_CONTENT_FIELDS 常量');
  const fields = core.slice(fieldStart, core.indexOf('] as const', fieldStart));
  for (const f of ['name', 'desc', 'size', 'tags', 'image', 'images', 'link', 'date', 'feedId']) {
    assert.ok(new RegExp(`'${f}'`).test(fields), `内容字段清单缺 ${f}，卡面会留旧值`);
  }

  // 怎么换：切片后按下标赋值，数组身份与顺序都不变
  assert.ok(/list\.slice\(\)/.test(fn), '必须 slice 后改副本，不能原地改共享数组');
  assert.ok(/arr\[idx\]\s*=/.test(fn), '只按 idx 换那一个元素');
  // 绝不能做：重排 / 过滤 / 拼接 / 重拉
  for (const bad of [/\.sort\(/, /\.filter\(/, /\.splice\(/, /\.unshift\(/, /\.push\(/]) {
    assert.ok(!bad.test(fn), `不许 ${bad} —— 会打乱用户已经翻出来的位置`);
  }
  assert.ok(!/loadReader|loadPage/.test(fn), '不许重拉列表');

  // 两页都要同步：文章页与卡片页是两份列表
  assert.ok(/state\.rdEntries/.test(fn) && /state\.entries/.test(fn), '两页列表都要同步');

  // 标记不许被覆盖
  assert.ok(
    !/isRead|isFavorite|favoritedAt/.test(
      fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
    ),
    '已读 / 收藏不在同步字段里（列表可能有未回写的乐观更新）',
  );

  // 入口必须真的调用它，并且触发卡片墙重绘（helper 在入口之前，切片要从入口往后取）
  const entry = core.slice(
    core.indexOf('export async function readerRefreshEntry'),
    core.indexOf('/** 正文加载失败的「重试」'),
  );
  assert.ok(entry.includes('replaceCardFieldsInLists(id, detail)'), '刷新后必须同步卡面');
  assert.ok(/render\(\)/.test(entry), '必须触发卡片墙重绘，否则切回去还是旧卡面');
});

test('单篇刷新后端：复用解析链但只写当前条目，不触发整轮订阅刷新', () => {
  const s = read('apps/server/src/lib/entryRefresh.ts');
  assert.ok(s.includes('loadFeed('), '必须真的回源拉订阅');
  assert.ok(s.includes('enhanceWithFullText('), '全文增强复用同一条链路');
  assert.ok(s.includes('force: true'), '手动刷新不能吃 7 天全文缓存');
  assert.ok(!/\bupsertEntries\(/.test(s), '不能走整频道 upsert');
  assert.ok(!/refreshFeeds\(/.test(s), '不能触发整轮刷新');
  const write = s.slice(s.indexOf('.set({ ...merged'), s.indexOf('// 重读详情'));
  assert.ok(
    !/isRead|isFavorite|watchState|publishedAt|title:/.test(write),
    '用户标记 / 标题 / 发布时间不在写回字段里',
  );
});

test('探索页引用卡：按 id 开正文弹层，不再用 feedId=0 跳文章页', () => {
  const ex = read('apps/web/src/ai/ExplorePane.tsx');
  assert.ok(
    !/jumpToFeed\(/.test(ex),
    '探索页不许再用 jumpToFeed（引用卡拿不到 feedId，0 会落进空频道）',
  );
  assert.ok(ex.includes('readerEntryCard(hit.id)'), '引用卡必须按 id 向服务端取这条的详情');
  assert.ok(ex.includes('<CardDetail'), '打开正文复用卡片页那套弹层');
  assert.ok(ex.includes('if (openingRef.current) return;'), '连点只能发一次请求');
  const core = read('apps/web/src/core/reader.articles.ts');
  const fn = core.slice(
    core.indexOf('export async function readerEntryCard'),
    core.indexOf('/** 单篇手动重新抓取的超时'),
  );
  assert.ok(fn.includes("'/api/entries/'"), '走详情接口');
  assert.ok(fn.includes('res.status === 404'), '被删的条目要返回 null，让调用方提示「已不存在」');
  assert.ok(!/rdEntries|rdExpanded|jumpToFeed/.test(fn), '不许顺带改动文章页列表状态');
});

test('会话 Cookie 不许带 prefs：整包偏好会把登录响应头顶过 4KB 被反代打成 502', () => {
  const auth = read('packages/auth/src/index.ts');
  const fields = auth.slice(auth.indexOf('additionalFields:'), auth.indexOf('plugins: ['));
  assert.ok(
    !/^\s*prefs:\s*\{/m.test(fields),
    'additionalFields 里不许再挂 prefs —— cookieCache 会把它整包写进 session_data Cookie',
  );
  const app = read('apps/server/src/app.ts');
  assert.ok(
    app.includes('select({ prefs: users.prefs })'),
    '首屏 __LAYOUT__ 注入必须改查 users.prefs，否则摘了字段就静默回默认布局',
  );
});
