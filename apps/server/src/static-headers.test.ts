/* 静态托管的缓存头 —— 必须走真 HTTP 栈才能守住。
 *
 * Hono 在响应 finalized 之后调 `c.header()` 会重建 Response；compress 只要响应 ≥1KB
 * 就会补 `Vary: Accept-Encoding`，这一重建会把「先 next() 再往 c.res.headers 补头」
 * 的 Cache-Control 丢掉。用 app.request() 测不出来（不经过 @hono/node-server 的
 * 响应写出），所以这里起一个真端口。
 *
 * 首页带账号布局注入，缓存住就是「A 的偏好发给 B」，必须是 no-cache。 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';

test('静态文件按档设缓存，且 compress 不会吞掉 Cache-Control', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feedlore-webroot-'));
  await mkdir(join(root, 'assets'));
  // 首页要 >1KB，否则 compress 直接跳过，测不到「Vary 重建」这条路径
  await writeFile(
    join(root, 'index.html'),
    '<html><head><link rel="manifest" href="/manifest.json">' +
      '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"></head><body>' +
      '<p>' +
      'x'.repeat(2048) +
      '</p></body></html>',
  );
  await writeFile(join(root, 'login.html'), '<html><body>' + 'y'.repeat(2048) + '</body></html>');
  // 改密页是第二个独立文档入口：同样必须 no-cache，否则改过的逻辑永远不生效
  await writeFile(
    join(root, 'change-password.html'),
    '<html><body>' + 'w'.repeat(2048) + '</body></html>',
  );
  await writeFile(join(root, 'manifest.json'), '{"name":"t"}');
  await writeFile(join(root, 'sw.js'), '/* sw */' + 'z'.repeat(300));
  await writeFile(join(root, 'assets', 'a.js'), 'console.log(1);');

  /* WEB_ROOT 在 app.ts 加载时读取，所以必须先设环境变量再动态 import。 */
  process.env.WEB_ROOT = root;
  const { createApp } = await import('./app.js');
  const app = createApp({ db: null, auth: null });

  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const cases: Array<[string, string]> = [
      ['/', 'no-cache'],
      ['/login.html', 'no-cache'],
      ['/change-password.html', 'no-cache'],
      ['/sw.js', 'no-cache'],
      ['/manifest.json', 'public, max-age=3600'],
      ['/assets/a.js', 'public, max-age=31536000, immutable'],
    ];
    for (const [path, expected] of cases) {
      const res = await fetch(base + path, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(res.status, 200, `${path} 状态码`);
      assert.equal(res.headers.get('cache-control'), expected, `${path} 的 Cache-Control`);
      await res.arrayBuffer();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

/* 布局注入锚在 manifest link 上：link 属性（id / href / crossorigin）随时可能增减，
 * 按整条标签匹配一旦失配，注入静默丢掉（首屏偏好回默认值，线上很难发现）。 */
test('布局注入容忍 manifest link 的额外属性，插在标签之后', async () => {
  const { injectBootLayout } = await import('./app.js');
  const html =
    '<html><head><link rel="manifest" href="/manifest.json" crossorigin="use-credentials">' +
    '<meta name="theme-color" content="#242424"></head><body></body></html>';
  const c = { req: { raw: { headers: new Headers() } } };
  const deps = {
    auth: { api: { getSession: async () => ({ user: { id: 'u1' } }) } },
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ prefs: null }] }) }) }),
    },
  };
  const out = await injectBootLayout(html, c as never, deps as never);
  const injected = out.indexOf('<script>window.__LAYOUT__');
  assert.ok(injected > 0, '布局没注入：锚点失配');
  assert.ok(
    injected > out.indexOf('crossorigin="use-credentials">'),
    '注入位置应在 manifest link 标签闭合之后',
  );
});

/* prefs 不再塞进会话 Cookie（整包偏好 3.7KB，会把登录响应头撑过 nginx 默认 4k 缓冲
 * → 502）。首屏 layout 必须改从 users.prefs 查库拿，这条守着「摘了字段但忘了补查询」
 * 导致的静默回默认布局。 */
test('布局注入从 users.prefs 查库取值，不依赖会话里的 prefs', async () => {
  const { injectBootLayout } = await import('./app.js');
  const html = '<html><head><link rel="manifest" href="/manifest.json"></head><body></body></html>';
  const c = { req: { raw: { headers: new Headers() } } };
  let queriedId = '';
  const deps = {
    // 会话里**故意不带** prefs：真实实现也不再把它挂进 session
    auth: { api: { getSession: async () => ({ user: { id: 'u42' } }) } },
    db: {
      select: () => ({
        from: () => ({
          where: (cond: unknown) => {
            queriedId = String(cond);
            return { limit: async () => [{ prefs: { layout: { view: 'list', sort: 'old' } } }] };
          },
        }),
      }),
    },
  };
  const out = await injectBootLayout(html, c as never, deps as never);
  assert.ok(out.includes('window.__LAYOUT__'), '布局没注入');
  assert.ok(out.includes('"view":"list"'), '首屏布局必须来自 users.prefs 查询结果');
  assert.ok(queriedId.length > 0, '必须按会话用户过滤 users 表再取 prefs');
});
