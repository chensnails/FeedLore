import { expect, type Page, test } from '@playwright/test';

/** login.css 的共用令牌由 build-css 从主站主题源生成；在真实浏览器里校验三档主题不漂移。 */
async function token(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
    name,
  );
}

test('登录页主题令牌：三档主题从主站源生成且别名随主题变化', async ({ page }) => {
  await page.goto('/login.html');
  await expect(page.locator('#loginForm')).toBeVisible();

  const cases = [
    { theme: 'light', bg: '#f4f5f7', accent: '#1f5ce8', muted: '#57616f' },
    { theme: 'dark', bg: '#242424', accent: '#7aa2ff', muted: '#b0b0b0' },
    { theme: 'github', bg: '#0d1117', accent: '#1f6feb', muted: '#9198a1' },
  ];
  for (const c of cases) {
    await page.evaluate((theme) => {
      document.documentElement.setAttribute('data-theme', theme);
    }, c.theme);
    expect(await token(page, '--bg'), `${c.theme} 背景色`).toBe(c.bg);
    expect(await token(page, '--accent'), `${c.theme} 主色`).toBe(c.accent);
    // --muted / --faint 是生成块里的别名，必须跟随主题的 --text-muted / --text-faint
    expect(await token(page, '--muted'), `${c.theme} 次要文字`).toBe(
      await token(page, '--text-muted'),
    );
    expect(await token(page, '--muted'), `${c.theme} 次要文字色值`).toBe(c.muted);
  }

  // 登录专有派生值仍在标记块之外：随 --accent 走，不被生成块覆盖。
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  const glowLight = await token(page, '--accent-glow');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  expect(await token(page, '--accent-glow')).not.toBe(glowLight);
  expect(await token(page, '--fs-xl')).toBe('1.25rem');
});
