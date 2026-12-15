import { expect, type Page, test } from '@playwright/test';

/*
 * 横屏 / 折叠屏固定视口矩阵。
 *
 * 断点契约来自 07-responsive.css / 10-mobile.css / 04-settings.css：
 *   - 移动导航（抽屉 + 底栏）：max-width:720px 或（max-height:500px 且 pointer:coarse）
 *   - 设置外壳下钻与详情贴底共用同一紧凑断点：
 *     max-width:820px 或（max-height:500px 且 pointer:coarse）
 *
 * 由此 821–1080px 粗指针矮屏（折叠展开横屏、大屏手机横屏）的设置层随导航一起降级，
 * 不再出现「导航已移动、设置仍桌面两栏」的夹层；下面的 mobileSettings 逐视口锁定该契约。
 */

type Viewport = {
  name: string;
  width: number;
  height: number;
  /** 期望导航形态：移动抽屉 + 底栏（否则常驻侧栏） */
  mobileNav: boolean;
  /** 期望设置外壳形态：贴底下钻（否则桌面两栏） */
  mobileSettings: boolean;
  /** 折叠展开宽屏：侧栏常驻但宽度按 232px，主列很宽 */
  wide?: boolean;
};

const VIEWPORTS: Viewport[] = [
  {
    name: 'phone-landscape-667x375',
    width: 667,
    height: 375,
    mobileNav: true,
    mobileSettings: true,
  },
  {
    name: 'phone-landscape-844x390',
    width: 844,
    height: 390,
    mobileNav: true,
    mobileSettings: true,
  },
  {
    name: 'phone-landscape-932x430',
    width: 932,
    height: 430,
    mobileNav: true,
    mobileSettings: true,
  },
  { name: 'tablet-1180x820', width: 1180, height: 820, mobileNav: false, mobileSettings: false },
  {
    name: 'fold-unfolded-wide-2200x1800',
    width: 2200,
    height: 1800,
    mobileNav: false,
    mobileSettings: false,
    wide: true,
  },
  {
    name: 'fold-unfolded-tall-1800x2200',
    width: 1800,
    height: 2200,
    mobileNav: false,
    mobileSettings: false,
    wide: true,
  },
  { name: 'fold-covered-344x882', width: 344, height: 882, mobileNav: true, mobileSettings: true },
  {
    name: 'fold-covered-narrow-280x653',
    width: 280,
    height: 653,
    mobileNav: true,
    mobileSettings: true,
  },
];

const MIN_TAP = 43.5;

type Rect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

async function rect(page: Page, selector: string): Promise<Rect> {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, `${selector} 应有可见几何`).not.toBeNull();
  return {
    left: box!.x,
    top: box!.y,
    right: box!.x + box!.width,
    bottom: box!.y + box!.height,
    width: box!.width,
    height: box!.height,
  };
}

async function settled(page: Page, selector: string) {
  await page.locator(selector).evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
  });
}

async function bootAt(page: Page, vp: Viewport) {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.goto('/');
  await expect.poll(() => page.locator('#readerList .art-item').count()).toBeGreaterThanOrEqual(20);
  await settled(page, '#readerView');
}

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  (page as Page & { __browserErrors?: string[] }).__browserErrors = errors;
});

test.afterEach(async ({ page }) => {
  const errors = (page as Page & { __browserErrors?: string[] }).__browserErrors || [];
  expect(errors, '真实浏览器不应有未捕获异常或控制台错误').toEqual([]);
});

for (const vp of VIEWPORTS) {
  test(`${vp.name}：无溢出、导航形态正确、内容区与命中区在视口内`, async ({ page }) => {
    await bootAt(page, vp);

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      '文档不应横向溢出',
    ).toBe(true);
    expect(await page.locator('body main:visible').count()).toBe(1);

    const menu = page.locator('#readerMenuBtn');
    const tabbar = page.locator('#mobileTabbarRoot .viewnav');
    const side = page.locator('#readerSide');
    if (vp.mobileNav) {
      await expect(menu).toBeVisible();
      await expect(tabbar).toBeVisible();
      await expect(side).toBeHidden();
      const menuBox = await rect(page, '#readerMenuBtn');
      expect(menuBox.height, '频道按钮高度').toBeGreaterThanOrEqual(36);
      for (const selector of ['#mobileTabbarRoot .viewnav-btn']) {
        const target = await rect(page, selector);
        expect(target.height, selector).toBeGreaterThanOrEqual(MIN_TAP);
      }
    } else {
      await expect(menu).toBeHidden();
      await expect(tabbar).toBeHidden();
      await expect(side).toBeVisible();
    }

    const main = await rect(page, '.reader-main');
    expect(main.left).toBeGreaterThanOrEqual(0);
    expect(main.right).toBeLessThanOrEqual(vp.width + 1);
    expect(main.top).toBeGreaterThanOrEqual(0);
  });

  test(`${vp.name}：设置层不出视口，形态与断点一致`, async ({ page }) => {
    await bootAt(page, vp);
    await page.evaluate(() => history.pushState({}, '', location.href));
    await page.locator('.overflow-btn:visible').first().click();
    await page.locator('.overflow-menu .overflow-item', { hasText: /^设置$/ }).click();
    const modal = page.locator('.settings-modal');
    await modal.waitFor();
    await settled(page, '.settings-modal');

    const cls = (await modal.getAttribute('class')) || '';
    expect(
      cls.includes('mobile-home'),
      `设置层形态应为 ${vp.mobileSettings ? '移动' : '桌面'}`,
    ).toBe(vp.mobileSettings);
    await expect
      .poll(async () => {
        const r = await rect(page, '.settings-modal');
        return r.left >= 0 && r.top >= 0 && r.right <= vp.width + 1 && r.bottom <= vp.height + 1;
      }, '设置层应完整落在视口内')
      .toBe(true);

    // 切到分区并打开详情：抽屉/贴底两种形态都不得超出视口
    await page.locator('.tab[data-tab="source"]').click();
    await page.evaluate(() => {
      const group = document.querySelector('.feed-group-head.collapsed') as HTMLElement | null;
      if (group) group.click();
    });
    await page.evaluate(() => {
      const row = document.querySelector('.feed-row') as HTMLElement | null;
      if (row) row.click();
    });
    const sheet = page.locator('.ds-sheet');
    await sheet.waitFor();
    await settled(page, '.ds-sheet');
    await expect
      .poll(async () => {
        const r = await rect(page, '.ds-sheet');
        return r.left >= 0 && r.top >= 0 && r.right <= vp.width + 1 && r.bottom <= vp.height + 1;
      }, '设置详情层应完整落在视口内')
      .toBe(true);

    if (vp.mobileSettings) {
      const modalBox = await rect(page, '.settings-modal');
      const sheetBox = await rect(page, '.ds-sheet');
      expect(sheetBox.width, '移动详情层应铺满设置弹层宽度').toBeGreaterThanOrEqual(
        modalBox.width - 2,
      );
      expect(sheetBox.height, '移动详情层应利用紧凑视口的纵向空间').toBeGreaterThanOrEqual(
        Math.min(vp.height * 0.5, 320),
      );
    }
  });
}

test('阅读节奏：段距与首行缩进档位真实改变正文排版', async ({ page }) => {
  const vp: Viewport = {
    name: 'reader-rhythm',
    width: 1200,
    height: 800,
    mobileNav: false,
    mobileSettings: false,
  };
  await bootAt(page, vp);
  await page.locator('.overflow-btn:visible').first().click();
  await page.locator('.overflow-menu .overflow-item', { hasText: /^设置$/ }).click();
  await page.locator('.tab[data-tab="appearance"]').click();

  const metrics = () =>
    page.evaluate(() => {
      const root = document.documentElement;
      const cs = getComputedStyle(root);
      return {
        gap: cs.getPropertyValue('--reader-gap').trim(),
        indent: cs.getPropertyValue('--reader-indent').trim(),
        gapAttr: root.getAttribute('data-reader-gap'),
        indentAttr: root.getAttribute('data-reader-indent'),
      };
    });

  const before = await metrics();
  expect(before.gapAttr).toBe('m');
  expect(before.indentAttr).toBe('m');
  expect(before.gap).toBe('1.15em');
  expect(before.indent).toBe('2em');

  await page.locator('[data-reader-gap="l"]').click();
  await expect.poll(async () => (await metrics()).gapAttr).toBe('l');
  expect((await metrics()).gap).toBe('1.8em');

  await page.locator('[data-reader-indent="s"]').click();
  await expect.poll(async () => (await metrics()).indentAttr).toBe('s');
  expect((await metrics()).indent).toBe('0');
});
