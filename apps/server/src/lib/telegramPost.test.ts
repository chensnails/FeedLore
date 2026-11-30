import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractTelegramPost, parseTelegramPostUrl } from './telegramPost';

/* 单帖预览页的最小可信样本：结构与 Telegram 实际返回一致 ——
 * 外层 `data-post` 带「频道/消息号」，正文在 `.tgme_widget_message_text`，
 * 配图是 `background-image` 的 <a>，时间在 <time datetime>。 */
const page = (post: string, extra = '') => `
<!DOCTYPE html><html><head><title>Telegram Widget</title></head><body>
<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="${post}">
  <div class="tgme_widget_message_bubble">
    <a class="tgme_widget_message_photo_wrap blured" href="https://t.me/x/1"
       style="width:571px;background-image:url('https://cdn5.telesco.pe/file/AAA.jpg')"></a>
    <a class="tgme_widget_message_photo_wrap" href="https://t.me/x/1"
       style="width:571px;background-image:url('https://cdn5.telesco.pe/file/BBB.jpg')"></a>
    <div class="tgme_widget_message_text js-message_text" dir="auto">
      <b>名称：牧神记（2026）</b><br/><br/>描述：一段足够长的正文。${extra}
      <br/><br/>链接：<a href="https://pan.baidu.com/s/1abc?pwd=af2z">https://pan.baidu.com/s/1abc?pwd=af2z</a>
      <br/><br/>📁 大小：2.5G/集<br/>🏷 标签：#牧神记 #动画
    </div>
    <div class="tgme_widget_message_footer">
      <time datetime="2026-11-29T11:44:20+00:00">Nov 29 at 11:44</time>
    </div>
  </div>
</div>
</body></html>`;

test('parseTelegramPostUrl：只认 t.me 的频道帖子永久链接', () => {
  assert.deepEqual(parseTelegramPostUrl('https://t.me/bdwpzhpd/24022'), {
    channel: 'bdwpzhpd',
    id: '24022',
  });
  // 末尾斜杠 / 查询串 / 大小写主机名都是同一条帖子
  assert.deepEqual(parseTelegramPostUrl('https://t.me/bdwpzhpd/24022/'), {
    channel: 'bdwpzhpd',
    id: '24022',
  });
  assert.deepEqual(parseTelegramPostUrl('https://T.ME/bdwpzhpd/24022?single'), {
    channel: 'bdwpzhpd',
    id: '24022',
  });
  assert.deepEqual(parseTelegramPostUrl('https://telegram.me/bdwpzhpd/24022'), {
    channel: 'bdwpzhpd',
    id: '24022',
  });
});

test('parseTelegramPostUrl：频道页 / 邀请链接 / 站外地址一律不认', () => {
  // /s/ 是网页预览页，没有具体消息
  assert.equal(parseTelegramPostUrl('https://t.me/s/bdwpzhpd'), null);
  // 只看频道主页，没有消息号
  assert.equal(parseTelegramPostUrl('https://t.me/bdwpzhpd'), null);
  // 群邀请 / 私有频道内部编号，都拼不出可访问的帖子地址
  assert.equal(parseTelegramPostUrl('https://t.me/+abcdefg'), null);
  assert.equal(parseTelegramPostUrl('https://t.me/joinchat/abc'), null);
  assert.equal(parseTelegramPostUrl('https://t.me/c/1234567/24022'), null);
  // 站外地址与非 URL
  assert.equal(parseTelegramPostUrl('https://example.com/bdwpzhpd/24022'), null);
  assert.equal(parseTelegramPostUrl(''), null);
  assert.equal(parseTelegramPostUrl(null), null);
});

test('extractTelegramPost：正文 / 配图 / 时间都能取回', () => {
  const post = extractTelegramPost(page('bdwpzhpd/24022'), 'https://t.me/bdwpzhpd/24022', '24022');
  assert.ok(post);
  assert.equal(post.postUrl, 'https://t.me/bdwpzhpd/24022');
  assert.equal(post.publishedAt?.toISOString(), '2026-11-29T11:44:20.000Z');
  // 配图按 DOM 顺序转成 <img> 塞到正文前面，灯箱 / 原图工具才有对象
  assert.deepEqual(post.images, [
    'https://cdn5.telesco.pe/file/AAA.jpg',
    'https://cdn5.telesco.pe/file/BBB.jpg',
  ]);
  assert.match(
    post.html,
    /<figure><img src="https:\/\/cdn5\.telesco\.pe\/file\/AAA\.jpg"\/><\/figure>/,
  );
  assert.match(post.html, /名称：牧神记/);
});

test('extractTelegramPost：消息号对不上时拒绝，绝不把别的内容写进当前条目', () => {
  // Telegram 对已删除 / 越界的消息号会返回别的页面，必须靠 data-post 校验拦住
  const wrong = extractTelegramPost(page('bdwpzhpd/24022'), 'https://t.me/bdwpzhpd/99999', '99999');
  assert.equal(wrong, null);
});

test('extractTelegramPost：正文为空 / 页面是空壳时返回 null', () => {
  const noText = `
    <div class="tgme_widget_message" data-post="bdwpzhpd/24022">
      <div class="tgme_widget_message_bubble"></div>
    </div>`;
  assert.equal(extractTelegramPost(noText, 'https://t.me/bdwpzhpd/24022', '24022'), null);
  assert.equal(extractTelegramPost('', 'https://t.me/bdwpzhpd/24022', '24022'), null);
});

test('extractTelegramPost：配图地址里的 & 被正确转义，不会截断 src', () => {
  const html = `
    <div class="tgme_widget_message" data-post="c/1">
      <a class="tgme_widget_message_photo_wrap" style="background-image:url('https://x.test/i.jpg?a=1&amp;b=2')"></a>
      <div class="tgme_widget_message_text">正文</div>
    </div>`;
  const post = extractTelegramPost(html, 'https://t.me/c/1', '1');
  assert.ok(post);
  assert.equal(post.images[0], 'https://x.test/i.jpg?a=1&b=2');
  assert.match(post.html, /a=1&amp;b=2/);
});
