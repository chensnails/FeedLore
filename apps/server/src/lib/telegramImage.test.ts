import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db } from '@feedlore/db';
import {
  isTelegramCdnUrl,
  refreshExpiredTelegramImage,
  resetTelegramImageRefresh,
} from './telegramImage';
import type { fetchTelegramPost } from './telegramPost';

interface Row {
  id: number;
  guid: string;
  link: string | null;
  image: string | null;
  images: string[] | null;
}

function fakeDb(row: Row | null) {
  let updated: Record<string, unknown> | null = null;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => (row ? [row] : []) }),
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          updated = v;
        },
      }),
    }),
  } as unknown as Db;
  return { db, updated: () => updated };
}

const OLD = 'https://cdn5.telesco.pe/file/OLD.jpg';
const NEW = 'https://cdn4.telesco.pe/file/NEW.jpg';

test('isTelegramCdnUrl: 只认 telesco.pe / telegram-cdn.org 及其子域', () => {
  assert.equal(isTelegramCdnUrl(OLD), true);
  assert.equal(isTelegramCdnUrl('https://cdn1.telegram-cdn.org/file/x.jpg'), true);
  assert.equal(isTelegramCdnUrl('https://telesco.pe/file/x.jpg'), true);
  assert.equal(isTelegramCdnUrl('https://evil-telesco.pe/file/x.jpg'), false);
  assert.equal(isTelegramCdnUrl('https://cdn5.telesco.pe.evil.com/x.jpg'), false);
  assert.equal(isTelegramCdnUrl('https://example.com/x.jpg'), false);
  assert.equal(isTelegramCdnUrl('not a url'), false);
});

test('非 Telegram 地址不查库、不抓预览页', async () => {
  resetTelegramImageRefresh();
  const { db, updated } = fakeDb({
    id: 1,
    guid: 'https://t.me/chan/1',
    link: null,
    image: 'https://x.test/a.jpg',
    images: null,
  });
  let called = 0;
  const fetchPost = (async () => {
    called += 1;
    return null;
  }) as unknown as typeof fetchTelegramPost;
  const out = await refreshExpiredTelegramImage(db, 'https://x.test/a.jpg', { fetchPost });
  assert.equal(out, null);
  assert.equal(called, 0);
  assert.equal(updated(), null);
});

test('过期的 Telegram 图片：抓预览页换新地址、回写条目并记住映射', async () => {
  resetTelegramImageRefresh();
  const { db, updated } = fakeDb({
    id: 7,
    guid: 'https://t.me/Remux4KFilm/46273',
    link: 'https://www.themoviedb.org/tv/1',
    image: OLD,
    images: [OLD, 'https://cdn4.telesco.pe/file/OTHER.jpg'],
  });
  let called = 0;
  const fetchPost = (async (ref: { channel: string; id: string }) => {
    called += 1;
    assert.deepEqual(ref, { channel: 'Remux4KFilm', id: '46273' });
    return {
      html: '',
      images: [NEW, 'https://cdn4.telesco.pe/file/OTHER.jpg'],
      publishedAt: null,
      postUrl: '',
    };
  }) as unknown as typeof fetchTelegramPost;

  const first = await refreshExpiredTelegramImage(db, OLD, { fetchPost });
  assert.equal(first, NEW);
  assert.deepEqual(updated(), {
    image: NEW,
    images: [NEW, 'https://cdn4.telesco.pe/file/OTHER.jpg'],
  });

  // 同旧地址再来一次（另一个宽度变体）：走短期记忆，不再抓预览页
  const second = await refreshExpiredTelegramImage(db, OLD, { fetchPost });
  assert.equal(second, NEW);
  assert.equal(called, 1);
});

test('同一旧地址并发解析只抓一次预览页', async () => {
  resetTelegramImageRefresh();
  const { db } = fakeDb({
    id: 8,
    guid: 'https://t.me/chan/2',
    link: null,
    image: OLD,
    images: null,
  });
  let called = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchPost = (async () => {
    called += 1;
    await gate;
    return { html: '', images: [NEW], publishedAt: null, postUrl: '' };
  }) as unknown as typeof fetchTelegramPost;

  const p1 = refreshExpiredTelegramImage(db, OLD, { fetchPost });
  const p2 = refreshExpiredTelegramImage(db, OLD, { fetchPost });
  release();
  assert.deepEqual(await Promise.all([p1, p2]), [NEW, NEW]);
  assert.equal(called, 1);
});

test('预览页抓不到 / 帖子已删 / guid 不是永久链接：返回 null 且不回写', async () => {
  resetTelegramImageRefresh();
  const none = (async () => null) as unknown as typeof fetchTelegramPost;

  const a = fakeDb({ id: 9, guid: 'https://t.me/chan/3', link: null, image: OLD, images: null });
  assert.equal(await refreshExpiredTelegramImage(a.db, OLD, { fetchPost: none }), null);
  assert.equal(a.updated(), null);

  resetTelegramImageRefresh();
  const b = fakeDb({ id: 10, guid: 'not-a-permalink', link: null, image: OLD, images: null });
  let called = 0;
  const spy = (async () => {
    called += 1;
    return null;
  }) as unknown as typeof fetchTelegramPost;
  assert.equal(await refreshExpiredTelegramImage(b.db, OLD, { fetchPost: spy }), null);
  assert.equal(called, 0);

  resetTelegramImageRefresh();
  const c = fakeDb({ id: 11, guid: 'https://t.me/chan/4', link: null, image: OLD, images: null });
  const nonTg = (async () => ({
    html: '',
    images: ['https://example.com/a.jpg'],
    publishedAt: null,
    postUrl: '',
  })) as unknown as typeof fetchTelegramPost;
  assert.equal(await refreshExpiredTelegramImage(c.db, OLD, { fetchPost: nonTg }), null);
  assert.equal(c.updated(), null);
});

test('条目已被并发请求改到新地址：直接复用，不重复抓预览页', async () => {
  resetTelegramImageRefresh();
  const { db } = fakeDb({
    id: 12,
    guid: 'https://t.me/chan/5',
    link: null,
    image: NEW,
    images: null,
  });
  let called = 0;
  const fetchPost = (async () => {
    called += 1;
    return null;
  }) as unknown as typeof fetchTelegramPost;
  const out = await refreshExpiredTelegramImage(db, OLD, { fetchPost });
  assert.equal(out, NEW);
  assert.equal(called, 0);
});
