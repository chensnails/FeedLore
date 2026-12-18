import assert from 'node:assert/strict';
import test from 'node:test';
import { createRefreshBackoff, createSemaphore } from './imgThrottle';

test('createSemaphore: 并发不超过上限，排队的任务最终按序全部执行', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let peak = 0;
  const started: number[] = [];
  const tasks = [0, 1, 2, 3, 4].map((i) =>
    sem.run(async () => {
      started.push(i);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return i * 2;
    }),
  );
  // 同步部分只应有两个拿到槽位
  assert.equal(started.length, 2);
  assert.equal(sem.waiting(), 3);
  const out = await Promise.all(tasks);
  assert.deepEqual(out, [0, 2, 4, 6, 8]);
  assert.equal(peak, 2);
  assert.equal(sem.active(), 0);
  assert.equal(sem.waiting(), 0);
});

test('createSemaphore: 任务抛错也要归还槽位，不拖死后续任务', async () => {
  const sem = createSemaphore(1);
  await assert.rejects(
    sem.run(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(sem.active(), 0);
  assert.equal(await sem.run(async () => 'ok'), 'ok');
});

test('createRefreshBackoff: 失败冷却按 5m→10m→20m 翻倍并封顶，成功后清零', () => {
  const b = createRefreshBackoff({
    baseMs: 1_000,
    maxMs: 4_000,
    maxKeys: 10,
  });
  const t0 = 1_000_000;
  assert.equal(b.can('k', t0), true);

  b.fail('k', t0);
  assert.equal(b.can('k', t0 + 999), false);
  assert.equal(b.can('k', t0 + 1_000), true);

  b.fail('k', t0 + 1_000); // 第二次失败：2s
  assert.equal(b.can('k', t0 + 1_000 + 1_999), false);
  assert.equal(b.can('k', t0 + 1_000 + 2_000), true);

  b.fail('k', t0 + 3_000); // 第三次：4s
  assert.equal(b.can('k', t0 + 3_000 + 3_999), false);
  assert.equal(b.can('k', t0 + 3_000 + 4_000), true);

  b.fail('k', t0 + 7_000); // 第四次：封顶 4s
  assert.equal(b.can('k', t0 + 7_000 + 3_999), false);
  assert.equal(b.can('k', t0 + 7_000 + 4_000), true);

  b.ok('k');
  assert.equal(b.size(), 0);
  assert.equal(b.can('k', t0), true);
});

test('createRefreshBackoff: 键数有上限，最旧的先淘汰', () => {
  const b = createRefreshBackoff({ baseMs: 10, maxMs: 10, maxKeys: 2 });
  b.fail('a', 0);
  b.fail('b', 0);
  b.fail('c', 0);
  assert.equal(b.size(), 2);
  // 'a' 被挤掉后不再受限
  assert.equal(b.can('a', 0), true);
  assert.equal(b.can('c', 0), false);
});
