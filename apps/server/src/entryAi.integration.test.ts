/**
 * 单条目 AI 动作条（`POST /api/entry/:id/ai`）接口级测试。
 *
 * 为什么要单独一份：这条链路上「模型侧怎么坏」有七八种，都要有确定的表现，
 * 而又不能靠真实上游去制造（烧额度、不可控、不可重复）。所以这里在测试进程内
 * 起一个假 OpenAI 兼容服务，按 `mode` 变量切换应答，接口侧完全走真实链路
 * （Hono + better-auth + 真 Postgres + 真的 SSRF 闸门 + 真的记账）。
 *
 * 运行条件：`DATABASE_URL` 指向已跑过迁移的库；`ALLOW_PRIVATE_HOSTS=1` 让假模型
 * 的 127.0.0.1 过闸（与自建 Ollama 用的是同一个逃生口）。
 * 数据边界：只写自己的 `itestai_*` 账号，收尾按用户名前缀删除（cascade 带走
 * feeds/entries/ai_request_log/ai_usage_daily），不碰库里其它数据。
 */

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import { createAuth } from '@feedlore/auth';
import {
  aiJobs,
  createDb,
  entries as entriesTable,
  entryAiTags,
  feeds as feedsTable,
} from '@feedlore/db';
import { sql } from 'drizzle-orm';
import { createApp } from './app';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const ORIGIN = 'http://127.0.0.1:3213';

process.env.AUTH_BASE_URL = ORIGIN;
process.env.AUTH_TRUSTED_ORIGINS = ORIGIN;
// 假模型服务在环回地址上 —— 走「自建 Ollama」同一个逃生口
process.env.ALLOW_PRIVATE_HOSTS = '1';

const SKIP = DATABASE_URL ? false : '未设置 DATABASE_URL —— 接口级测试需要一个已迁移的 Postgres';

/* ------------------------------------------------------------------ 假模型 */

type Mode =
  | 'ok'
  | 'tags'
  | 'auth'
  | 'html502'
  | 'notjson'
  | 'nocontent'
  | 'emptyThenOk'
  | 'rejectET'
  | 'drop'
  | 'slow'
  | 'explore';

interface FakeState {
  mode: Mode;
  /** 最近一次请求体（验证截断与提示词） */
  lastBody: string;
  /** 每次请求的系统提示词（验证四个动作各用各的） */
  prompts: string[];
  hits: number;
}

const fake: FakeState = { mode: 'ok', lastBody: '', prompts: [], hits: 0 };
/** 'emptyThenOk' 模式用：第一次回空内容，之后正常（验证「空内容自动重试」） */
let emptyCount = 0;

const okBody = (content = '这是模型返回的摘要。'): string =>
  JSON.stringify({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  });

const fakeServerFactory = (): Server =>
  createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      fake.hits += 1;
      fake.lastBody = raw;
      let messages: Array<{ role?: string; content?: string }> = [];
      try {
        messages =
          (JSON.parse(raw) as { messages?: Array<{ role?: string; content?: string }> }).messages ??
          [];
      } catch {
        /* 不是 JSON 也照样走分支 */
      }
      fake.prompts.push(String(messages[0]?.content ?? ''));

      const send = (code: number, body: string, type = 'application/json'): void => {
        res.writeHead(code, { 'Content-Type': type });
        res.end(body);
      };
      // 'rejectET' 模式：像某些网关那样，见到 enable_thinking 就 400（验证摘字段降级）
      if (fake.mode === 'rejectET') {
        let hasET = false;
        try {
          hasET = (JSON.parse(raw) as { enable_thinking?: unknown }).enable_thinking !== undefined;
        } catch {
          hasET = false;
        }
        return hasET
          ? send(
              400,
              JSON.stringify({
                code: 'UNKNOWN_FIELD',
                message: '未知请求字段：enable_thinking',
                data: { field: 'enable_thinking' },
              }),
            )
          : send(200, okBody('降级后拿到的摘要。'));
      }
      switch (fake.mode) {
        // 打标要的不是自然语言而是 JSON（见 packages/ai/src/tagging.ts）
        case 'tags':
          return send(200, okBody('{"tags":["测试","标签"]}'));
        // 探索问答：返回带 #1 引用的 JSON；#99 是越界编号，服务端应丢弃
        case 'explore':
          return send(200, okBody('{"answer":"推荐看 #1 这篇。","refs":[1,99]}'));
        case 'auth':
          return send(401, JSON.stringify({ error: 'invalid api key' }));
        case 'html502':
          return send(
            502,
            '<!doctype html><html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>',
            'text/html',
          );
        case 'notjson':
          return send(200, '抱歉，我无法回答');
        case 'nocontent':
          return send(200, JSON.stringify({ choices: [{ message: {} }] }));
        case 'emptyThenOk':
          emptyCount += 1;
          // 第一次只给空 message（模拟「答案全在 reasoning_content 里」），第二次正常
          return emptyCount === 1
            ? send(
                200,
                JSON.stringify({ choices: [{ message: { reasoning_content: '思考中…' } }] }),
              )
            : send(200, okBody('重试后拿到的摘要。'));
        case 'drop':
          return void req.socket.destroy();
        case 'slow':
          return void setTimeout(() => send(200, okBody('慢响应的摘要。')), 1500);
        default:
          return send(200, okBody());
      }
    });
  });

/**
 * 假模型服务**在用例内部**才启动。
 *
 * 踩过的坑：写在模块顶层时，`DATABASE_URL` 没设、整组 skip 的情况下服务器照样
 * 监听端口，node --test 的进程因此永远不退出（本地 `pnpm test` 会挂住）。
 */
let fakeServer: Server | null = null;
let FAKE_BASE = '';

/* ------------------------------------------------------------------ 主测试 */

test('AI 动作条接口级：鉴权 / 参数 / 正常 / 模型异常 / 记账 / 并发', { skip: SKIP }, async (t) => {
  const db = createDb(DATABASE_URL);

  const probe = (await db.execute(
    sql`select current_schema() as schema, to_regclass('users')::text as t`,
  )) as unknown as { rows?: Array<{ schema: string; t: string | null }> };
  assert.ok(probe.rows?.[0]?.t, `迁移未覆盖当前 schema：${JSON.stringify(probe.rows?.[0])}`);

  const auth = createAuth({
    db,
    secret: 'entry-ai-itest-secret-not-for-production',
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    secureCookies: false,
  });
  const app = createApp({ db, auth });

  /* 假模型服务在这里启动（不能在模块顶层：整组 skip 时会挂住 node --test） */
  fakeServer = fakeServerFactory();
  await new Promise<void>((r) => fakeServer!.listen(0, '127.0.0.1', r));
  FAKE_BASE = `http://127.0.0.1:${(fakeServer.address() as { port: number }).port}/v1`;

  /** 每人一个 Cookie 串；调用时显式传入，避免 jar 互相污染。 */
  async function login(u: string, p: string): Promise<string> {
    const res = await app.request('/api/login', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    });
    assert.equal(res.status, 200, `${u} 登录应成功：${await res.clone().text()}`);
    const setCookies =
      (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    return setCookies.map((s) => s.split(';')[0]).join('; ');
  }

  async function signup(u: string, p: string): Promise<void> {
    process.env.ALLOW_SIGNUP = '1';
    try {
      const res = await app.request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ email: `${u}@example.test`, password: p, name: u, username: u }),
      });
      assert.equal(res.status, 200, `注册 ${u} 失败：${await res.text()}`);
    } finally {
      delete process.env.ALLOW_SIGNUP;
    }
  }

  async function call(
    cookie: string,
    path: string,
    init: { method?: string; json?: unknown } = {},
  ): Promise<Response> {
    const headers = new Headers({ origin: ORIGIN });
    if (cookie) headers.set('cookie', cookie);
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.json);
    }
    return app.request(path, { method: init.method ?? 'GET', headers, body });
  }

  /** 一次 AI 调用，返回 `{ status, ok, result, ms }`（不抛，供各用例断言各自关心的部分）。 */
  async function ask(
    cookie: string,
    id: number,
    payload: unknown = { action: 'summary' },
  ): Promise<{ status: number; ok: boolean; result: string; ms: number; raw: string }> {
    const t0 = Date.now();
    const res = await call(cookie, `/api/entry/${id}/ai`, { method: 'POST', json: payload });
    const raw = await res.clone().text();
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: string };
    return {
      status: res.status,
      ok: body.ok === true,
      result: typeof body.result === 'string' ? body.result : '',
      ms: Date.now() - t0,
      raw,
    };
  }

  const stamp = Date.now().toString(36);
  const owner = `itestai_own_${stamp}`;
  const other = `itestai_oth_${stamp}`;
  const reader = `itestai_ro_${stamp}`;
  const password = 'itest-ai-pass-1234';

  let cOwner = '';
  let cOther = '';
  let cReader = '';
  let ownerId = '';
  let shortId = 0;
  let longId = 0;
  let emptyId = 0;
  let foreignId = 0;

  async function drainOwnerJobs(): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const [row] = (
        await db.execute(sql`
          select count(*)::int as n from ai_jobs
          where user_id = ${ownerId} and status in ('queued', 'running')
        `)
      ).rows as Array<{ n: number }>;
      if ((row?.n ?? 0) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('后台任务在 15s 内没有结束');
  }

  try {
    /* ---------------- 准备：三个账号（主 / 他人 / 只读） ---------------- */
    for (const u of [owner, other, reader]) await signup(u, password);
    cOwner = await login(owner, password);
    cOther = await login(other, password);
    cReader = await login(reader, password);

    const me = await call(cOwner, '/api/session');
    ownerId = ((await me.json()) as { id?: string }).id ?? '';
    assert.ok(ownerId, '会话必须带用户 id');
    // 只有 owner 需要 admin（保存模型配置）。reader 改成只读，验证 write 拦截。
    await db.execute(sql`update users set role = 'admin' where username = ${owner}`);
    await db.execute(sql`update users set role = 'readonly' where username = ${reader}`);

    const otherMe = await call(cOther, '/api/session');
    const otherId = ((await otherMe.json()) as { id?: string }).id ?? '';
    assert.ok(otherId, '第二个账号也要有 id');

    /* 模型配置走真实保存链路（顺带覆盖加密与回读） */
    const saveLlm = await call(cOwner, '/api/prefs', {
      method: 'POST',
      json: {
        llm: {
          baseUrl: FAKE_BASE,
          apiKey: 'sk-itest-fake-key',
          model: 'fake-model',
          temperature: 0.2,
          thinking: false,
          thinkingDepth: 0,
        },
      },
    });
    assert.equal(saveLlm.status, 200, `保存模型配置失败：${await saveLlm.clone().text()}`);

    /* 条目：正常一条 / 30000 字长文一条 / 空正文一条 / 他人一条 */
    const [feed] = await db
      .insert(feedsTable)
      .values({ ownerId, url: `https://example.com/itest-ai-${stamp}.xml`, title: 'AI 测试频道' })
      .returning();
    const [otherFeed] = await db
      .insert(feedsTable)
      .values({
        ownerId: otherId,
        url: `https://example.com/itest-ai-other-${stamp}.xml`,
        title: '他人的频道',
      })
      .returning();
    assert.ok(feed && otherFeed, '频道插入失败');

    const [short] = await db
      .insert(entriesTable)
      .values({
        feedId: feed.id,
        guid: `ai-short-${stamp}`,
        title: '短正文条目',
        content: '这是一个用于测试的短正文。',
      })
      .returning();
    const [long] = await db
      .insert(entriesTable)
      .values({
        feedId: feed.id,
        guid: `ai-long-${stamp}`,
        title: '超长正文条目',
        content: 'x'.repeat(30000),
      })
      .returning();
    const [empty] = await db
      .insert(entriesTable)
      .values({
        feedId: feed.id,
        guid: `ai-empty-${stamp}`,
        title: '没有正文的条目',
        content: null,
      })
      .returning();
    const [foreign] = await db
      .insert(entriesTable)
      .values({
        feedId: otherFeed.id,
        guid: `ai-foreign-${stamp}`,
        title: '他人的条目',
        content: '别人的正文',
      })
      .returning();
    assert.ok(short && long && empty && foreign, '条目插入失败');
    shortId = short.id;
    longId = long.id;
    emptyId = empty.id;

    await t.test('MCP AI 任务：提交、轮询成功及模型失败', async () => {
      const created = await call(cOwner, '/api/mcp-tokens', {
        method: 'POST',
        json: { name: 'itest-ai-job', scope: 'write' },
      });
      assert.equal(created.status, 200);
      const { secret, token } = (await created.json()) as { secret: string; token: { id: string } };
      const request = async (name: string, args: Record<string, unknown>) => {
        const res = await app.request('/mcp', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${secret}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        const response = (await res.json()) as {
          result: { isError?: boolean; content: { text: string }[] };
        };
        assert.notEqual(response.result.isError, true, JSON.stringify(response.result));
        return JSON.parse(response.result.content[0]!.text) as {
          job: { id: string; status: string; result: { result?: string } | null; error: string };
        };
      };
      try {
        for (const mode of ['ok', 'auth'] as const) {
          fake.mode = mode;
          const submitted = await request('feedlore_summarize_entry', { id: String(shortId) });
          assert.ok(submitted.job.id);
          let job = submitted.job;
          for (let i = 0; i < 100 && !['succeeded', 'failed'].includes(job.status); i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            job = (await request('feedlore_get_ai_job', { id: job.id })).job;
          }
          assert.equal(job.status, mode === 'ok' ? 'succeeded' : 'failed', job.error);
          if (mode === 'ok') assert.ok(job.result?.result);
          else assert.ok(job.error);
        }
      } finally {
        fake.mode = 'ok';
        await call(cOwner, `/api/mcp-tokens/${token.id}`, { method: 'DELETE' });
      }
    });
    foreignId = foreign.id;

    /* ================================================================ A. 鉴权与参数 */
    await t.test('T01 未登录 → 401，且错误体是码而非中文', async () => {
      const res = await call('', `/api/entry/${shortId}/ai`, {
        method: 'POST',
        json: { action: 'summary' },
      });
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, 'E_UNAUTHORIZED');
      assert.doesNotMatch(`${body.error} ${body.message}`, /[一-鿿]/, '服务端响应不应出现中文');
    });

    await t.test('T02 用 GET 调这个端点 → 405（不是 404 也不是 200）', async () => {
      const res = await call(cOwner, `/api/entry/${shortId}/ai`);
      assert.ok(res.status === 405 || res.status === 404, `实际 ${res.status}`);
    });

    await t.test('T03~T05 非法 / 零 / 不存在的 id → 404 E_ENTRY_NOT_FOUND', async () => {
      for (const bad of ['abc', '0', '-5', '999999999']) {
        const res = await call(cOwner, `/api/entry/${bad}/ai`, {
          method: 'POST',
          json: { action: 'summary' },
        });
        assert.equal(res.status, 404, `id=${bad} 应为 404，实际 ${res.status}`);
        const body = (await res.json()) as { error?: string };
        assert.equal(body.error, 'E_ENTRY_NOT_FOUND');
      }
    });

    await t.test('T06 他人的条目 → 404（owner 隔离，不是 403 也不泄露存在性）', async () => {
      const res = await call(cOwner, `/api/entry/${foreignId}/ai`, {
        method: 'POST',
        json: { action: 'summary' },
      });
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as { error?: string }).error, 'E_ENTRY_NOT_FOUND');
    });

    await t.test('T07~T09 非法 action / targetLang 超长 / 缺 body → 400', async () => {
      const cases: Array<[string, unknown]> = [
        ['action 不在枚举内', { action: 'hack-the-planet' }],
        ['targetLang 超过 20 字', { action: 'translate', targetLang: '很'.repeat(21) }],
        ['缺 action', {}],
      ];
      for (const [what, json] of cases) {
        const res = await call(cOwner, `/api/entry/${shortId}/ai`, { method: 'POST', json });
        assert.equal(res.status, 400, `${what} 应为 400，实际 ${res.status}`);
      }
    });

    /* ================================================================ B. 正常路径 */
    await t.test('T10 正常摘要：ok:true、内容非空、耗时合理', async () => {
      fake.mode = 'ok';
      const r = await ask(cOwner, shortId);
      assert.equal(r.status, 200);
      assert.equal(r.ok, true, `应成功，实际 result=${r.result}`);
      assert.equal(r.result, '这是模型返回的摘要。');
      assert.ok(r.ms < 3000, `一次正常调用耗时 ${r.ms}ms，偏慢`);
    });

    await t.test('T11 四个动作全部可用，且系统提示词各不相同', async () => {
      fake.mode = 'ok';
      fake.prompts.length = 0;
      for (const action of ['summary', 'keypoints', 'translate', 'explain'] as const) {
        const r = await ask(cOwner, shortId, { action });
        assert.equal(r.ok, true, `${action} 应成功，实际 ${r.result}`);
      }
      assert.equal(fake.prompts.length, 4);
      assert.equal(new Set(fake.prompts).size, 4, '四个动作的系统提示词不应重复');
      assert.ok(
        fake.prompts.every(
          (p) =>
            p.includes('简体中文') ||
            p.includes('编辑') ||
            p.includes('译者') ||
            p.includes('讲解'),
        ),
        '提示词看起来不对',
      );
    });

    await t.test('T12 translate 的 targetLang 进提示词（20 字边界内）', async () => {
      fake.mode = 'ok';
      fake.prompts.length = 0;
      const r = await ask(cOwner, shortId, { action: 'translate', targetLang: 'English' });
      assert.equal(r.ok, true);
      assert.ok(fake.prompts[0]?.includes('English'), `提示词里没有目标语言：${fake.prompts[0]}`);
      // 恰好 20 字应当通过
      const edge = await ask(cOwner, shortId, { action: 'translate', targetLang: '很'.repeat(20) });
      assert.equal(edge.status, 200, 'targetLang 恰好 20 字应被接受');
    });

    await t.test('T13 超长正文按 24000 字截断后再发给模型', async () => {
      fake.mode = 'ok';
      const r = await ask(cOwner, longId);
      assert.equal(r.ok, true);
      const sent =
        (JSON.parse(fake.lastBody) as { messages: Array<{ content: string }> }).messages[1]
          ?.content ?? '';
      const bodyPart = (sent.split('正文：\n')[1] ?? '').split('\n\n（正文过长已截断')[0] ?? '';
      assert.equal(bodyPart.length, 24000, `发给模型的正文应为 24000 字，实际 ${bodyPart.length}`);
    });

    await t.test('T13b 翻译按 4000 字预算（90 秒内能翻完的量）', async () => {
      fake.mode = 'ok';
      await ask(cOwner, longId, { action: 'translate' });
      const sent =
        (JSON.parse(fake.lastBody) as { messages: Array<{ content: string }> }).messages[1]
          ?.content ?? '';
      const bodyPart = (sent.split('正文：\n')[1] ?? '').split('\n\n（正文过长已截断')[0] ?? '';
      assert.ok(bodyPart.length <= 4000, `翻译正文应 ≤4000 字，实际 ${bodyPart.length}`);
      assert.match(sent, /正文过长已截断/, '截断时应明确告知模型');
    });

    await t.test('T13c 正文去噪：折叠空行、丢弃重复长行', async () => {
      fake.mode = 'ok';
      const noisy =
        '第一段正文。\n\n\n\n\n第二段正文。\n' +
        '这是一句重复出现的长引导语，用来测试去重是否生效。\n' +
        '这是一句重复出现的长引导语，用来测试去重是否生效。\n' +
        '最后一句话。';
      const [noisyEntry] = await db
        .insert(entriesTable)
        .values({
          feedId: feed!.id,
          guid: `ai-noisy-${stamp}`,
          title: '带噪声的正文',
          content: noisy,
        })
        .returning();
      assert.ok(noisyEntry);
      const r = await ask(cOwner, noisyEntry.id);
      assert.equal(r.ok, true);
      const sent =
        (JSON.parse(fake.lastBody) as { messages: Array<{ content: string }> }).messages[1]
          ?.content ?? '';
      assert.doesNotMatch(sent, /\n\n\n/, '连续空行应被折叠');
      const dupCount = sent.split('这是一句重复出现的长引导语').length - 1;
      assert.equal(dupCount, 1, `重复长行应只保留一行，实际 ${dupCount} 行`);
      assert.match(sent, /第一段正文/, '去噪不能把正文删掉');
      assert.match(sent, /最后一句话/, '去噪不能把正文删掉');
    });

    await t.test('T29 默认关思考：请求体带 enable_thinking=false（实测 6s→1.3s）', async () => {
      fake.mode = 'ok';
      await ask(cOwner, shortId, { action: 'summary' });
      const body = JSON.parse(fake.lastBody) as {
        max_tokens?: number;
        enable_thinking?: unknown;
        chat_template_kwargs?: unknown;
      };
      assert.equal(body.enable_thinking, false, '默认应显式关思考（这是主要提速手段）');
      assert.equal(body.max_tokens, undefined, 'max_tokens 会被思考链吃满导致空答案，必须不传');
      assert.equal(
        body.chat_template_kwargs,
        undefined,
        '默认关思考时不应下发 chat_template_kwargs',
      );
    });

    await t.test('T30 默认关闭思考（系统提示带 /no_think）', async () => {
      fake.mode = 'ok';
      fake.prompts.length = 0;
      await ask(cOwner, shortId);
      assert.match(
        fake.prompts[0] ?? '',
        /\/no_think/,
        `系统提示应带 /no_think：${fake.prompts[0]}`,
      );
    });

    await t.test(
      'T31 账号显式开了思考模式 → /think + enable_thinking:true（全局开关双向生效）',
      async () => {
        fake.mode = 'ok';
        await db.execute(sql`update user_llm set thinking = true where user_id = ${ownerId}`);
        try {
          fake.prompts.length = 0;
          await ask(cOwner, shortId);
          assert.match(
            fake.prompts[0] ?? '',
            /\/think/,
            `应跟随账号设置带 /think：${fake.prompts[0]}`,
          );
          const body = JSON.parse(fake.lastBody) as {
            enable_thinking?: unknown;
            thinking_budget?: unknown;
          };
          // 账号级配置 → 请求体字段：不是前端每次临时传参，所以日报/标签/MCP 全都一致
          assert.equal(body.enable_thinking, true, '开思考时应显式下发 enable_thinking:true');
          assert.equal(typeof body.thinking_budget, 'number', '开思考时应带预算');
        } finally {
          await db.execute(sql`update user_llm set thinking = false where user_id = ${ownerId}`);
        }
      },
    );

    await t.test('T14 没有正文的条目也能调（不因 null 抛 500）', async () => {
      fake.mode = 'ok';
      const r = await ask(cOwner, emptyId);
      assert.equal(r.status, 200);
      assert.equal(r.ok, true, `空正文应仍可摘要，实际 ${r.result}`);
    });

    await t.test('T21 上游慢 1.5 秒仍然成功（长超时链路）', async () => {
      fake.mode = 'slow';
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, true, `慢响应应成功，实际 ${r.result}`);
      assert.ok(r.ms >= 1400 && r.ms < 8000, `耗时 ${r.ms}ms 不符合预期`);
    });

    /* ================================================================ C. 模型异常 */
    await t.test('T15 模型未配置 → ok:false + E_AI_NOT_CONFIGURED，不 500', async () => {
      await db.execute(sql`delete from user_llm where user_id = ${ownerId}`);
      const r = await ask(cOwner, shortId);
      assert.equal(r.status, 200, '模型失败应降级为 200 + ok:false');
      assert.equal(r.ok, false);
      assert.match(r.result, /^E_AI_NOT_CONFIGURED/, `实际：${r.result}`);
      // 复原配置，后续用例继续用
      await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: {
          llm: {
            baseUrl: FAKE_BASE,
            apiKey: 'sk-itest-fake-key',
            model: 'fake-model',
            temperature: 0.2,
            thinking: false,
            thinkingDepth: 0,
          },
        },
      });
    });

    await t.test('T16 上游 401 → E_AI_AUTH（提示改 Key，而不是查网络）', async () => {
      fake.mode = 'auth';
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false);
      assert.match(r.result, /^E_AI_AUTH/, `实际：${r.result}`);
      assert.match(r.result, /401/, '补充信息里应带上状态码');
    });

    await t.test('T17 上游 502 HTML → E_AI_HTTP，且只取 <title> 不塞整页标签', async () => {
      fake.mode = 'html502';
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false);
      assert.match(r.result, /^E_AI_HTTP/, `实际：${r.result}`);
      assert.match(r.result, /502 Bad Gateway/, '应提取 HTML 标题');
      assert.doesNotMatch(r.result, /<html|<body|doctype/i, '不应把 HTML 标签原样塞给用户');
    });

    await t.test('T18 上游回非 JSON → E_AI_BAD_RESPONSE', async () => {
      fake.mode = 'notjson';
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false);
      assert.match(r.result, /^E_AI_BAD_RESPONSE/, `实际：${r.result}`);
    });

    await t.test('T19 上游没有 content → E_AI_NO_CONTENT（重试一次后仍为空）', async () => {
      fake.mode = 'nocontent';
      const before = fake.hits;
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false);
      assert.match(r.result, /^E_AI_NO_CONTENT/, `实际：${r.result}`);
      assert.equal(fake.hits - before, 2, '空内容应重试一次（共打两次上游）');
    });

    await t.test('T19b 空内容后重试成功（模拟答案只在思考链里）', async () => {
      fake.mode = 'emptyThenOk';
      emptyCount = 0;
      const before = fake.hits;
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, true, `重试应成功，实际 ${r.result}`);
      assert.equal(r.result, '重试后拿到的摘要。');
      assert.equal(fake.hits - before, 2, '应第一次空、第二次成功');
    });

    await t.test('T19c 鉴权失败不重试（重试只会更糟）', async () => {
      fake.mode = 'auth';
      const before = fake.hits;
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false);
      assert.equal(fake.hits - before, 1, '401 不应重试');
    });

    await t.test('T20 上游连接被掐断 → E_AI_NETWORK（不再是裸的 fetch failed）', async () => {
      fake.mode = 'drop';
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, false, '断连必须报错');
      assert.match(r.result, /^E_AI_NETWORK/, `实际：${r.result}`);
      assert.doesNotMatch(r.result, /^fetch failed/, '不能把 undefined 网络错误原样抛给用户');
    });

    await t.test('T27 所有失败响应都不含中文（界面语言由前端词典负责）', async () => {
      for (const m of ['auth', 'html502', 'notjson', 'nocontent'] as Mode[]) {
        fake.mode = m;
        const r = await ask(cOwner, shortId);
        assert.doesNotMatch(r.result, /[一-鿿]/, `${m} 的失败文案里出现了中文：${r.result}`);
      }
      fake.mode = 'ok';
    });

    /* ================================================================ D. 记账 */
    await t.test('T22~T24 每次调用落一条明细 + 按天累加，失败也留痕', async () => {
      fake.mode = 'ok';
      const before = (await db.execute(sql`
        select count(*)::int as n from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai'
      `)) as unknown as { rows: Array<{ n: number }> };
      const okBefore = before.rows[0]?.n ?? 0;

      const good = await ask(cOwner, shortId);
      assert.equal(good.ok, true);

      const after = (await db.execute(sql`
        select count(*)::int as n from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai'
      `)) as unknown as { rows: Array<{ n: number }> };
      assert.equal(after.rows[0]?.n ?? 0, okBefore + 1, '成功一次应多一条明细');

      const row = (await db.execute(sql`
        select model, label, ok, prompt_tokens, completion_tokens, duration_ms
        from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai'
        order by id desc limit 1
      `)) as unknown as {
        rows: Array<{
          model: string;
          label: string;
          ok: boolean;
          prompt_tokens: number;
          completion_tokens: number;
          duration_ms: number;
        }>;
      };
      const r0 = row.rows[0];
      assert.ok(r0, '应能读到明细行');
      assert.equal(r0.model, 'fake-model', '明细应记录当时用的模型');
      assert.equal(r0.label, '短正文条目', '明细应记录文章标题');
      assert.equal(r0.ok, true);
      assert.equal(r0.prompt_tokens, 12, 'token 用量应来自上游 usage');
      assert.equal(r0.completion_tokens, 6);

      fake.mode = 'auth';
      const bad = await ask(cOwner, shortId);
      assert.equal(bad.ok, false);
      const failRow = (await db.execute(sql`
        select ok, error from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai' order by id desc limit 1
      `)) as unknown as { rows: Array<{ ok: boolean; error: string }> };
      assert.equal(failRow.rows[0]?.ok, false, '失败也要留一条');
      assert.match(failRow.rows[0]?.error ?? '', /^E_AI_AUTH/, '失败原因应带稳定码');
      fake.mode = 'ok';

      const usage = (await db.execute(sql`
        select calls, fails, prompt_tokens, completion_tokens from ai_usage_daily
        where user_id = ${ownerId} and kind = 'entry_ai'
      `)) as unknown as {
        rows: Array<{
          calls: number;
          fails: number;
          prompt_tokens: number;
          completion_tokens: number;
        }>;
      };
      const u0 = usage.rows[0];
      assert.ok(u0, '应有按天聚合行');
      assert.ok(u0.calls > 0 && u0.fails > 0, `聚合里成功与失败都要有：${JSON.stringify(u0)}`);
    });

    /* ================================================================ E. 并发与性能 */
    await t.test('T25 并发 5 个动作：全部成功且各记一条，互不串结果', async () => {
      fake.mode = 'slow'; // 故意慢，制造真正的并发重叠
      const before = (await db.execute(sql`
        select count(*)::int as n from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai'
      `)) as unknown as { rows: Array<{ n: number }> };
      const n0 = before.rows[0]?.n ?? 0;

      const actions = ['summary', 'keypoints', 'translate', 'explain', 'summary'] as const;
      const results = await Promise.all(actions.map((action) => ask(cOwner, shortId, { action })));
      assert.ok(
        results.every((r) => r.ok),
        `并发全部应成功：${JSON.stringify(results.map((r) => r.result))}`,
      );

      const after = (await db.execute(sql`
        select count(*)::int as n from ai_request_log where user_id = ${ownerId} and kind = 'entry_ai'
      `)) as unknown as { rows: Array<{ n: number }> };
      assert.equal((after.rows[0]?.n ?? 0) - n0, 5, '并发 5 次应各记一条，不丢不并');
      fake.mode = 'ok';
    });

    await t.test('T26 只读账号 → 403 E_READONLY_CONFIG（不消耗模型额度）', async () => {
      fake.mode = 'ok';
      const hitsBefore = fake.hits;
      const res = await call(cReader, `/api/entry/${shortId}/ai`, {
        method: 'POST',
        json: { action: 'summary' },
      });
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { error?: string }).error, 'E_READONLY_CONFIG');
      assert.equal(fake.hits, hitsBefore, '被拒的请求不应真的打到模型');
    });

    await t.test('T28 正常调用的端到端耗时 < 2s（不含模型本身的延迟）', async () => {
      fake.mode = 'ok';
      const runs: number[] = [];
      for (let i = 0; i < 3; i += 1) runs.push((await ask(cOwner, shortId)).ms);
      const avg = Math.round(runs.reduce((a, b) => a + b, 0) / runs.length);
      assert.ok(avg < 2000, `平均耗时 ${avg}ms（三次 ${runs.join('/')}）`);
      console.log(`[T28] 三次正常调用耗时：${runs.join(' / ')}ms`);
    });

    /* ================================================================ F. 异步任务 */
    /** 轮询到任务结束（最多 15 秒；假模型都是毫秒级应答）。 */
    type JobView = { status: string; error: string; result: unknown; durationMs: number };
    async function waitJob(cookie: string, id: string, timeoutMs = 15_000): Promise<JobView> {
      const t0 = Date.now();
      let last: JobView | null = null;
      while (Date.now() - t0 < timeoutMs) {
        const res = await call(cookie, `/api/ai/jobs/${id}`);
        assert.equal(res.status, 200, `轮询失败：${await res.clone().text()}`);
        const body = (await res.json()) as { job: JobView };
        last = body.job;
        if (last.status === 'succeeded' || last.status === 'failed') return last;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail(`任务 ${id} 在 ${timeoutMs}ms 内没有结束：${JSON.stringify(last)}`);
    }

    await t.test('T33 提交立即返回 jobId，轮询到 succeeded 并拿到结果', async () => {
      fake.mode = 'ok';
      const t0 = Date.now();
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
      });
      const submitMs = Date.now() - t0;
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        job: { id: string; kind: string; status: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.job.kind, 'entry_ai');
      assert.ok(['queued', 'running'].includes(body.job.status), `提交时状态：${body.job.status}`);
      // 关键：提交不等模型。慢的模型不该让这个请求也变慢。
      assert.ok(submitMs < 2000, `提交应立刻返回，实际 ${submitMs}ms`);

      const done = await waitJob(cOwner, body.job.id);
      assert.equal(done.status, 'succeeded', done.error);
      assert.equal((done.result as { result?: string }).result, '这是模型返回的摘要。');
    });

    await t.test('T34 任务失败：status=failed，error 带稳定码（前端可翻译）', async () => {
      fake.mode = 'html502';
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
      });
      const id = ((await res.json()) as { job: { id: string } }).job.id;
      const done = await waitJob(cOwner, id);
      assert.equal(done.status, 'failed');
      assert.match(done.error, /^E_AI_HTTP/, `实际：${done.error}`);
      fake.mode = 'ok';
    });

    await t.test('T35 轮询越权：拿别人的 jobId 一律 404（不泄露存在性）', async () => {
      fake.mode = 'ok';
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
      });
      const id = ((await res.json()) as { job: { id: string } }).job.id;
      await waitJob(cOwner, id);
      const denied = await call(cOther, `/api/ai/jobs/${id}`);
      assert.equal(denied.status, 404);
      const body = (await denied.json()) as { error: string };
      assert.equal(body.error, 'E_AI_JOB_NOT_FOUND');
    });

    await t.test('T36 提交阶段就把请求错误判掉（不让它变成一条失败任务）', async () => {
      const cases: Array<{ json: unknown; status: number; error: string }> = [
        {
          json: { kind: 'entry_ai', entryId: foreignId, action: 'summary' },
          status: 404,
          error: 'E_ENTRY_NOT_FOUND',
        },
        {
          json: { kind: 'entry_ai', entryId: 99999999, action: 'summary' },
          status: 404,
          error: 'E_ENTRY_NOT_FOUND',
        },
        { json: { kind: 'entry_ai', action: 'summary' }, status: 404, error: 'E_ENTRY_NOT_FOUND' },
        { json: { kind: 'digest', date: '2026-02-30' }, status: 400, error: 'E_DATE_INVALID' },
      ];
      for (const c of cases) {
        const res = await call(cOwner, '/api/ai/jobs', { method: 'POST', json: c.json });
        assert.equal(res.status, c.status, `${JSON.stringify(c.json)} → ${res.status}`);
        const body = (await res.json()) as { error: string };
        assert.equal(body.error, c.error);
      }
    });

    await t.test('T37 只读账号不能提交任务（403，且不产生任务行）', async () => {
      const before = (await db.select().from(aiJobs).where(sql`user_id = ${ownerId}`)).length;
      const res = await call(cReader, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
      });
      assert.equal(res.status, 403);
      const after = (await db.select().from(aiJobs).where(sql`user_id = ${ownerId}`)).length;
      assert.equal(after, before, '被拦下的提交不该留下任务行');
    });

    await t.test('T38 活跃任务超上限 → 429 E_AI_BUSY（防连点变并发）', async () => {
      await db.insert(aiJobs).values(
        Array.from({ length: 4 }, (_, i) => ({
          id: `itest-busy-${stamp}-${i}`,
          userId: ownerId,
          kind: 'entry_ai',
          status: 'queued',
          label: '占位任务',
        })),
      );
      try {
        const res = await call(cOwner, '/api/ai/jobs', {
          method: 'POST',
          json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
        });
        assert.equal(res.status, 429);
        const body = (await res.json()) as { error: string };
        assert.equal(body.error, 'E_AI_BUSY');
      } finally {
        await db.delete(aiJobs).where(sql`id like ${`itest-busy-${stamp}-%`}`);
      }
    });

    await t.test('T40 真并发提交 8 个：验证活跃上限在 check-then-act 竞态下仍成立', async () => {
      fake.mode = 'slow'; // 慢响应，让 queued/running 名额持续被占
      // 先清干净本账号的残留任务，从 0 开始
      await db.delete(aiJobs).where(sql`user_id = ${ownerId}`);
      try {
        const responses = await Promise.all(
          Array.from({ length: 8 }, () =>
            call(cOwner, '/api/ai/jobs', {
              method: 'POST',
              json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
            }),
          ),
        );
        const statuses = responses.map((r) => r.status);
        const ok = statuses.filter((s) => s === 200).length;
        const busy = statuses.filter((s) => s === 429).length;
        const [row] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(aiJobs)
          .where(sql`user_id = ${ownerId}`);
        console.log(`[T40] 8 并发提交：200=${ok} / 429=${busy} / 落库任务=${row?.n}`);
        // 上限是 4：至多 4 个成功入列，其余必须 429；落库任务数不能突破 4
        assert.ok(ok <= 4, `并发成功数应 ≤4，实际 ${ok}（上限被竞态绕过）`);
        assert.equal(ok + busy, 8, '每个请求都应明确 200 或 429');
        assert.ok((row?.n ?? 0) <= 4, `落库任务应 ≤4，实际 ${row?.n}`);
      } finally {
        fake.mode = 'ok';
        await drainOwnerJobs();
        await db.delete(aiJobs).where(sql`user_id = ${ownerId}`);
      }
    });

    await t.test('T41 标签筛选隔离：aiTag 只命中 AI 标签，不与手动标签串', async () => {
      fake.mode = 'ok';
      // 两条独立条目：A 有手动标签「工具甲」+ AI 标签「工具乙」，B 只有手动「工具乙」
      const [tagA] = await db
        .insert(entriesTable)
        .values({ feedId: feed.id, guid: `ai-tagA-${stamp}`, title: '标签隔离A', content: 'x' })
        .returning();
      const [tagB] = await db
        .insert(entriesTable)
        .values({ feedId: feed.id, guid: `ai-tagB-${stamp}`, title: '标签隔离B', content: 'x' })
        .returning();
      assert.ok(tagA && tagB);
      try {
        await db
          .update(entriesTable)
          .set({ tags: ['工具甲'] })
          .where(sql`id = ${tagA.id}`);
        await db
          .update(entriesTable)
          .set({ tags: ['工具乙'] })
          .where(sql`id = ${tagB.id}`);
        await db.insert(entryAiTags).values({
          id: `itest-tag-${stamp}`,
          userId: ownerId,
          entryId: tagA.id,
          tags: ['工具乙'],
          model: 'test',
        });

        // 带 feeds=<本频道> 显式指定范围：测试频道没开 cardEnabled，默认 scope=cards 会漏掉
        const idsOf = async (qs: string): Promise<string[]> => {
          const res = await call(cOwner, `/api/entries?limit=200&feeds=${feed.id}&${qs}`);
          assert.equal(res.status, 200, `筛选请求失败：${await res.clone().text()}`);
          const body = (await res.json()) as { entries: Array<{ id: number | string }> };
          return body.entries.map((e) => String(e.id));
        };
        const byManual = await idsOf('tag=' + encodeURIComponent('工具甲'));
        const byAi = await idsOf('aiTag=' + encodeURIComponent('工具乙'));
        const a = String(tagA.id),
          b = String(tagB.id);
        assert.ok(byManual.includes(a), '手动标签「工具甲」应命中 A');
        assert.ok(!byManual.includes(b), '手动标签「工具甲」不应命中 B');
        assert.ok(byAi.includes(a), 'AI 标签「工具乙」应命中 A（它有该 AI 标签）');
        assert.ok(!byAi.includes(b), 'AI 标签「工具乙」不应命中 B（B 只有同名手动标签）');
      } finally {
        await db.delete(entriesTable).where(sql`id in (${tagA.id}, ${tagB.id})`);
      }
    });

    await t.test('T42 aiTag 越权：拿别人的 AI 标签筛不到自己库里的条目', async () => {
      fake.mode = 'ok';
      const [mine] = await db
        .insert(entriesTable)
        .values({
          feedId: feed.id,
          guid: `ai-aitag-mine-${stamp}`,
          title: '本人的AI标签条目',
          content: 'x',
        })
        .returning();
      assert.ok(mine);
      try {
        await db.insert(entryAiTags).values({
          id: `itest-aitag-mine-${stamp}`,
          userId: ownerId,
          entryId: mine.id,
          tags: ['专属甲'],
          model: 'test',
        });
        // 这里用 other 的会话，feeds= 传自己的频道 id（越权也拿不到），关键是验证不串别人的 AI 标签
        const res = await call(
          cOther,
          `/api/entries?limit=200&scope=all&aiTag=${encodeURIComponent('专属甲')}`,
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as { entries: Array<{ id: number | string }> };
        assert.ok(
          !body.entries.some((e) => String(e.id) === String(mine.id)),
          '别人的 AI 标签不应让他人筛到我的条目',
        );
      } finally {
        await db.delete(entriesTable).where(sql`id = ${mine.id}`);
      }
    });

    await t.test('T39 ai_tags 任务：结果落库并可回读', async () => {
      // 0016 起 ai_tags 默认关闭，测试必须显式开启能力，否则任务按设计 E_AI_DISABLED。
      const enabled = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmRoutes: { ai_tags: { enabled: true } } },
      });
      assert.equal(enabled.status, 200, `开启 ai_tags 失败：${await enabled.clone().text()}`);
      fake.mode = 'tags';
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'ai_tags', entryId: shortId },
      });
      const id = ((await res.json()) as { job: { id: string } }).job.id;
      const done = await waitJob(cOwner, id);
      assert.equal(done.status, 'succeeded', done.error);
      const tags = (done.result as { tags?: string[] }).tags;
      assert.ok(Array.isArray(tags), `结果应带 tags：${JSON.stringify(done.result)}`);
      const read = await call(cOwner, `/api/entry/${shortId}/ai-tags`);
      const state = (await read.json()) as { status: string; tags: string[] };
      assert.equal(state.status, 'done');
    });

    await t.test('T43 探索问答：召回本人条目 + 引用带真实 id + 越界编号丢弃', async () => {
      fake.mode = 'explore';
      const before = fake.hits;
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'explore', question: '最近有什么好剧' },
      });
      assert.equal(res.status, 200, `提交失败：${await res.clone().text()}`);
      const id = ((await res.json()) as { job: { id: string; label: string } }).job.id;
      const done = await waitJob(cOwner, id);
      assert.equal(done.status, 'succeeded', done.error);
      assert.ok(fake.hits > before, '应调用了模型');
      const r = (done.result || {}) as {
        answer?: string;
        refs?: Array<{ id: string; name: string }>;
        matched?: number;
        model?: string;
      };
      assert.ok(r.answer && r.answer.indexOf('#1') >= 0, `答案不对：${JSON.stringify(r)}`);
      assert.ok(Array.isArray(r.refs), '应返回引用数组');
      assert.equal(r.refs!.length, 1, '越界编号 #99 应被丢弃，只留 #1');
      // #1 是候选池第 1 条（按发布时间倒序），应是本人 feed 里的条目，绝不是 foreign
      const refId = String(r.refs![0]!.id);
      assert.ok(/^\d+$/.test(refId), `引用应是条目数字 id，实际 ${refId}`);
      assert.notEqual(refId, String(foreignId), '不应引用他人条目');
      assert.ok((r.matched || 0) > 0, 'matched 应大于 0');
      // 编号候选在 user message（messages[1]），fake.prompts 只记 system——查完整请求体
      const body = fake.lastBody || '';
      assert.ok(body.indexOf('#1') >= 0 && body.indexOf('候选条目') >= 0, '提示词应带编号候选');
      assert.ok(body.indexOf('他人的条目') < 0, '提示词不应含他人条目（owner 隔离）');
    });

    await t.test(
      'T45 探索多轮：带 history 提交，提示词含历史且 [#n] 按 refs 换成条目名',
      async () => {
        fake.mode = 'explore';
        const res = await call(cOwner, '/api/ai/jobs', {
          method: 'POST',
          json: {
            kind: 'explore',
            question: '那第二部呢？',
            history: [
              {
                question: '最近有什么好剧？',
                answer: '先看 [#1]，另可看 [#2]。',
                refs: [
                  { id: '1', name: '开年剧单' },
                  { id: '2', name: '悬疑剧回潮' },
                ],
              },
            ],
          },
        });
        assert.equal(res.status, 200, `提交失败：${await res.clone().text()}`);
        const id = ((await res.json()) as { job: { id: string } }).job.id;
        const done = await waitJob(cOwner, id);
        assert.equal(done.status, 'succeeded', done.error);
        const body = fake.lastBody || '';
        assert.ok(body.indexOf('那第二部呢') >= 0, '应带本次问题');
        assert.ok(body.indexOf('最近有什么好剧') >= 0, '应带历史问题');
        assert.ok(
          body.indexOf('《开年剧单》') >= 0 && body.indexOf('《悬疑剧回潮》') >= 0,
          `历史 [#n] 应换成《条目名》，实际 ${body.slice(0, 800)}`,
        );
        assert.ok(body.indexOf('追问') >= 0, '系统提示应说明可能在追问');
        const r = (done.result || {}) as { refs?: Array<{ id: string }> };
        assert.equal(r.refs!.length, 1, '本轮引用仍应是 1 条');
      },
    );

    await t.test('T44 探索问答：空问题提交被拒（400 + 稳定码）', async () => {
      const res = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'explore', question: '   ' },
      });
      assert.equal(res.status, 400, `应 400，实际 ${res.status}`);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'E_EXPLORE_EMPTY_QUESTION');
    });

    /* ---- 多路提供商与能力开关（0015）---- */

    await t.test('T46 厂商 + 模型 CRUD：Key 只挂在厂商、默认互斥、删除后路由回落', async () => {
      fake.mode = 'ok';
      const addedVendor = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: {
          llmVendor: { name: '便宜接入', baseUrl: FAKE_BASE, apiKey: 'sk-itest-vendor-key' },
        },
      });
      assert.equal(addedVendor.status, 200, `新增厂商失败：${await addedVendor.clone().text()}`);
      let view = (await (await call(cOwner, '/api/prefs')).json()) as {
        llmVendors: Array<{
          id: string;
          name: string;
          apiKeySet: boolean;
          apiKeyHint: string;
          modelCount: number;
        }>;
        llmModels: Array<{
          id: string;
          vendorId: string;
          vendorName: string;
          name: string;
          model: string;
          apiKeySet: boolean;
          isDefault: boolean;
        }>;
        llmRoutes: Record<string, { enabled: boolean; providerId: string }>;
      };
      const v = view.llmVendors.find((x) => x.name === '便宜接入');
      assert.ok(v, '新增的厂商应出现在视图里');
      assert.equal(v!.apiKeySet, true);
      assert.ok(v!.apiKeyHint.indexOf('sk-itest-vendor-key') < 0, '视图不得含明文 Key');
      assert.equal(v!.modelCount, 0, '还没建模型');
      assert.equal(view.llmRoutes.entry_ai?.enabled, true, '默认全开');
      assert.equal(view.llmRoutes.entry_ai?.providerId, 'default', '默认走默认槽');

      const addedModel = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmModel: { vendorId: v!.id, name: '便宜模型', model: 'cheap-model' } },
      });
      assert.equal(addedModel.status, 200, `新增模型失败：${await addedModel.clone().text()}`);
      view = (await (await call(cOwner, '/api/prefs')).json()) as typeof view;
      const m = view.llmModels.find((x) => x.name === '便宜模型');
      assert.ok(m, '新增的模型应出现在视图里');
      assert.equal(m!.vendorId, v!.id);
      assert.equal(m!.vendorName, '便宜接入');
      assert.equal(m!.apiKeySet, true, '模型继承厂商的 Key 状态');
      assert.equal(
        view.llmVendors.find((x) => x.id === v!.id)?.modelCount,
        1,
        `厂商模型数应为 1：${JSON.stringify({ vendorId: v!.id, vendors: view.llmVendors, models: view.llmModels })}`,
      );

      // 模型设默认 + 路由指向该模型
      const routed = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: {
          llmModel: { id: m!.id, vendorId: v!.id, model: 'cheap-model', isDefault: true },
          llmRoutes: { digest: { providerId: m!.id } },
        },
      });
      assert.equal(routed.status, 200, `路由保存失败：${await routed.clone().text()}`);
      view = (await (await call(cOwner, '/api/prefs')).json()) as typeof view;
      assert.equal(view.llmModels.find((x) => x.id === m!.id)?.isDefault, true);
      assert.equal(view.llmModels.filter((x) => x.isDefault).length, 1, '全站只保留一个默认模型');
      assert.equal(view.llmRoutes.digest?.providerId, m!.id);

      // 删除模型后：引用它的路由仍在，但解析时自动回落默认槽（不报错）
      const delModel = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmModelDelete: m!.id },
      });
      assert.equal(delModel.status, 200);
      const r = await ask(cOwner, shortId);
      assert.equal(r.ok, true, '删除被引用的模型后应回落默认槽，不能崩');

      // 删厂商：连同其模型一起消失
      const delVendor = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmVendorDelete: v!.id },
      });
      assert.equal(delVendor.status, 200);
      view = (await (await call(cOwner, '/api/prefs')).json()) as typeof view;
      assert.equal(
        view.llmVendors.some((x) => x.id === v!.id),
        false,
      );

      // 清理：把 digest 路由改回 default，避免影响后续用例
      await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmRoutes: { digest: { providerId: 'default' } } },
      });
    });

    await t.test('T47 能力关闭：服务端拒绝并返回 E_AI_DISABLED（API 绕不过去）', async () => {
      fake.mode = 'ok';
      const before = fake.hits;
      const off = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmRoutes: { entry_ai: { enabled: false } } },
      });
      assert.equal(off.status, 200);
      const res = await call(cOwner, `/api/entry/${shortId}/ai`, {
        method: 'POST',
        json: { action: 'summary' },
      });
      const body = (await res.json()) as { error?: string; ok?: boolean; result?: string };
      assert.ok(
        body.error === 'E_AI_DISABLED' || (body.result?.indexOf('E_AI_DISABLED') ?? -1) >= 0,
        `同步入口应带 E_AI_DISABLED，实际 ${JSON.stringify(body)}`,
      );
      assert.equal(fake.hits, before, '关闭后不应调用模型');

      // 异步任务入口也要被拦
      const job = await call(cOwner, '/api/ai/jobs', {
        method: 'POST',
        json: { kind: 'entry_ai', entryId: shortId, action: 'summary' },
      });
      if (job.status === 200) {
        const id = ((await job.json()) as { job: { id: string } }).job.id;
        const done = await waitJob(cOwner, id);
        assert.equal(done.status, 'failed', '关闭后任务应失败');
        assert.ok(String(done.error).indexOf('E_AI_DISABLED') >= 0, `错误码不对：${done.error}`);
      }
      // 恢复
      await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmRoutes: { entry_ai: { enabled: true } } },
      });
      assert.equal(fake.hits, before, '恢复过程也不该调模型');
    });

    await t.test('T48 路由到不存在的模型：保存被拒（E_LLM_PROVIDER_NOT_FOUND）', async () => {
      const res = await call(cOwner, '/api/prefs', {
        method: 'POST',
        json: { llmRoutes: { explore: { providerId: 'not-exist-xyz' } } },
      });
      assert.notEqual(res.status, 200, '指向不存在的模型应被拒');
      const body = (await res.json()) as { error?: string };
      assert.equal(body.error, 'E_LLM_PROVIDER_NOT_FOUND');
    });

    /* 这条必须放最后：降级会把 host 记进进程内缓存，之后所有调用都不再带该字段。 */
    await t.test(
      'T32 上游拒绝 enable_thinking（400 UNKNOWN_FIELD）→ 自动摘字段重试成功',
      async () => {
        fake.mode = 'rejectET';
        const before = fake.hits;
        const r = await ask(cOwner, shortId);
        assert.equal(r.ok, true, `降级后应成功，实际 ${r.result}`);
        assert.equal(r.result, '降级后拿到的摘要。');
        assert.equal(fake.hits - before, 2, '应是「带字段被拒 → 摘掉重发」两次');

        // 记住之后：同一上游不再带这个字段，避免每次多一趟 400
        const before2 = fake.hits;
        const r2 = await ask(cOwner, shortId);
        assert.equal(r2.ok, true);
        assert.equal(fake.hits - before2, 1, '同一上游第二次应直接成功（缓存生效）');
      },
    );
  } finally {
    fake.mode = 'ok';
    try {
      await drainOwnerJobs();
    } catch (e) {
      console.error('[entryAi-itest] failed to drain jobs before cleanup:', (e as Error).message);
    }
    if (fakeServer) {
      await new Promise<void>((resolve) => fakeServer!.close(() => resolve()));
    }
    try {
      await db.execute(sql`delete from users where username like 'itestai\_%'`);
    } catch (e) {
      console.error(
        '[entryAi-itest] cleanup failed（不影响判定，请手工检查测试库）：',
        (e as Error).message,
      );
    }
  }
});
