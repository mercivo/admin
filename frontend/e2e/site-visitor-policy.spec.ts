import { expect, test, type Page } from '@playwright/test';

const product = { id: 'guest-product', nameZh: '游客商品', description: '<p>商品说明</p>', price: '88.00', basePrice: 88, moq: 1, img: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', images: [], hot: false, tags: [], category: 'bags', variants: [] };

const prepare = async (page: Page, guestAccessEnabled: boolean, guestPriceMode: 'base' | 'hidden', tags: string[] = [], permissions = ['page.site.editor', 'site.edit', 'site.publish']) => {
  await page.addInitScript((grantedPermissions: string[]) => {
    localStorage.setItem('mercivo_access_token', 'e30.eyJpYXQiOjQwNzA5MDg4MDAsImV4cCI6NDA3MDk5NTIwMH0.signature');
    localStorage.setItem('mercivo_user', JSON.stringify({ role: 'admin', siteId: 'site-1' }));
    localStorage.setItem('mercivo_tenant', JSON.stringify({ permissions: grantedPermissions }));
  }, permissions);
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/auth/me')) return route.fulfill({ json: { data: { permissions } } });
    if (url.pathname.endsWith('/workspace/config/siteEditor')) return route.fulfill({ json: { data: {} } });
    if (url.pathname.endsWith('/workspace/config/system')) return route.fulfill({ json: { data: { inventoryWarning: { enabled: true, threshold: 10 }, storefront: { guestAccessEnabled, guestPriceMode, guestPricePercentage: 100 } } } });
    if (url.pathname.endsWith('/workspace/config/currency')) return route.fulfill({ json: { data: { defaultCurrency: 'CNY', currencies: [{ code: 'CNY', name: '人民币', symbol: '¥', enabled: true }] } } });
    if (url.pathname.endsWith('/workspace/settings')) return route.fulfill({ json: { data: { site: { id: 'site-1', name: '测试站点', description: '', logoUrl: '', defaultLanguage: 'zh_CN', supportedLanguages: ['zh_CN'], defaultCurrency: 'CNY' } } } });
    if (url.pathname.endsWith('/storefront/product-pool')) return route.fulfill({ json: { data: { items: [{ ...product, tags }], total: 1, page: 1, pageSize: 50, categories: [{ code: 'bags', label: '箱包', status: 'enabled', sort: 1, children: [] }], categoryCounts: { bags: 1 }, summary: { totalProducts: 1 } } } });
    if (url.pathname.endsWith('/admin/sites')) return route.fulfill({ json: { data: [{ id: 'site-1', name: '测试站点', slug: 'test-site', status: 'draft', defaultLanguage: 'zh_CN', supportedLanguages: ['zh_CN'], defaultCurrency: 'CNY' }] } });
    return route.fulfill({ json: { data: {} } });
  });
};

test('site design canvas applies the hidden guest price strategy', async ({ page }) => {
  await prepare(page, true, 'hidden');
  await page.goto('/site-editor');
  const canvas = page.locator('.editor-canvas-scroll');
  await expect(canvas.locator('.storefront-header-shell')).toHaveCSS('position', 'static');
  await expect(canvas.locator('.storefront-sticky-header')).toHaveCount(0);
  await expect(canvas.getByText('游客商品', { exact: true })).toBeVisible();
  await expect(canvas.getByText(/¥\s*88\.00/)).toHaveCount(0);
});

test('storefront detail preview shows larger thumbnails only for multiple images', async ({ page }) => {
  await prepare(page, true, 'base');
  const openDetail = () => page.goto('/site-preview/products/guest-product');
  await openDetail();
  await expect(page.locator('.product-gallery-main')).toBeVisible();
  await expect(page.locator('.product-gallery-thumbnails')).toHaveCount(0);

  const images = Array.from({ length: 10 }, (_, index) =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="120"><rect width="40" height="120" fill="hsl(${index * 30},70%,45%)"/></svg>`)}`,
  );
  await page.route('**/api/v1/storefront/product-pool?*', route => route.fulfill({
    json: { data: { items: [{ ...product, images }], total: 1, pageSize: 50, categories: [] } },
  }));
  await page.route('**/api/v1/public/site**', route => route.fulfill({
    json: { data: {
      siteId: 'site-1', versionId: 'version-1', version: 1, locale: 'zh_CN',
      site: { name: '测试站点', slug: 'test-site', defaultLanguage: 'zh_CN', supportedLanguages: ['zh_CN'], defaultCurrency: 'CNY' },
      config: {}, products: [{ ...product, images }], categories: [],
    } },
  }));
  const assertGallery = async () => {
    const strip = page.locator('.product-gallery-thumbnails');
    const first = page.getByRole('button', { name: '查看第 1 张商品图片' });
    const second = page.getByRole('button', { name: '查看第 2 张商品图片' });
    await expect(strip).toHaveCSS('overflow-x', 'auto');
    expect(await strip.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    for (const thumbnail of [first, second]) {
      await expect(thumbnail).toHaveCSS('width', '88px');
      await expect(thumbnail).toHaveCSS('height', '88px');
      await expect(thumbnail).toHaveCSS('position', 'relative');
      await expect(thumbnail).toHaveCSS('border-top-width', '2px');
      const image = thumbnail.locator('img');
      await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalHeight)).toBe(120);
      await expect(image).toHaveCSS('position', 'absolute');
      await expect(image).toHaveCSS('top', '0px');
      await expect(image).toHaveCSS('left', '0px');
      await expect(image).toHaveCSS('width', '84px');
      await expect(image).toHaveCSS('height', '84px');
      await expect(image).toHaveCSS('object-fit', 'contain');
      await expect(image).toHaveCSS('object-position', '50% 50%');
    }
    await expect(first).toHaveCSS('border-top-color', 'rgb(124, 110, 245)');
    await expect(second).toHaveCSS('border-top-color', 'rgb(233, 230, 239)');
    await second.click();
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await expect(second).toHaveCSS('border-top-color', 'rgb(124, 110, 245)');
    await expect(first).toHaveCSS('border-top-color', 'rgb(233, 230, 239)');
    await expect(page.locator('.product-gallery-main img')).toHaveAttribute('src', images[1]);
  };
  await openDetail();
  await assertGallery();

  await page.goto('/site-editor');
  await page.locator('.site-renderer-root[data-device="desktop"]').getByText(product.nameZh, { exact: true }).click();
  await assertGallery();

  await page.goto(`${process.env.STOREFRONT_BASE_URL || 'http://localhost:8080'}/?site=test-site`);
  await page.locator('.site-renderer-root').getByText(product.nameZh, { exact: true }).click();
  await assertGallery();
});

test('site publishing closes immediately, prevents repeat writes and preserves notes on failure', async ({ page }) => {
  await prepare(page, true, 'base');
  let saveCount = 0;
  let publishCount = 0;
  let finishPublish: () => void = () => {};
  const delayedPublish = new Promise<void>(resolve => { finishPublish = resolve; });
  const notes: string[] = [];
  await page.route('**/api/v1/workspace/config/siteEditor', async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    saveCount++;
    await route.fulfill({ status: saveCount === 1 ? 500 : 200, json: { data: {} } });
  });
  await page.route('**/api/v1/admin/sites/site-1/publish', async route => {
    publishCount++;
    notes.push(route.request().postDataJSON().releaseNote);
    if (publishCount === 1) {
      return route.fulfill({ status: 500, json: { message: '测试发布失败' } });
    }
    await delayedPublish;
    return route.fulfill({ json: { data: { id: 'version-2', version: 2 } } });
  });
  await page.goto('/site-editor');
  const publish = page.getByRole('button', { name: '发布站点', exact: true });
  const dialog = page.getByRole('dialog', { name: '发布站点' });
  const note = dialog.getByRole('textbox', { name: '发版备注' });
  const confirm = dialog.getByRole('button', { name: '确认发布' });

  await publish.click();
  await note.fill('   ');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: /取\s*消/ }).click();
  await expect(dialog).toBeHidden();
  expect(saveCount).toBe(0);

  await publish.click();
  await note.fill('  测试站点发布  ');
  await confirm.click();
  await expect(page.getByText('草稿保存失败，发布未提交')).toBeVisible();
  expect(publishCount).toBe(0);

  await publish.click();
  await expect(note).toHaveValue('  测试站点发布  ');
  await confirm.click();
  await expect(page.getByText('发布失败，请重试')).toBeVisible();

  await publish.click();
  await expect(note).toHaveValue('  测试站点发布  ');
  await confirm.evaluate(element => {
    (element as HTMLButtonElement).click();
    (element as HTMLButtonElement).click();
  });
  await expect(dialog).toBeHidden();
  await expect(page.getByText('发布中', { exact: true })).toBeVisible();
  await expect(publish).toBeDisabled();
  await expect(page.getByRole('button', { name: '保存草稿' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '站点预览' })).toBeDisabled();
  await expect.poll(() => notes).toEqual(['测试站点发布', '测试站点发布']);
  expect(saveCount).toBe(3);

  const canvas = page.locator('.site-renderer-root');
  await canvas.locator('[data-section-type="hero"]').click();
  const editorInput = page.locator('.editor-right-panel textarea').first();
  await editorInput.fill('发布期间的新草稿');
  await expect(page.getByText('有修改待保存')).toBeVisible();
  finishPublish();
  await expect(page.getByText('版本 v2 已发布')).toBeVisible();
  await expect(page.getByText('有修改待保存')).toBeVisible();
  await expect(editorInput).toHaveValue('发布期间的新草稿');
  await publish.click();
  await expect(note).toHaveValue('');
});

test('site design toolbar renders compact icon actions with hover labels', async ({ page }) => {
  await prepare(page, true, 'base');
  await page.goto('/site-editor');

  const toolbarActions = page.locator('.editor-toolbar-action');
  await expect(toolbarActions).toHaveCount(4);
  expect(await toolbarActions.allTextContents()).toEqual(['', '', '', '']);
  for (const label of ['保存草稿', '站点预览', '查看已发布站点', '发布站点']) {
    const action = page.getByRole('button', { name: label, exact: true });
    await expect(action).toHaveCSS('width', '34px');
    await action.locator('..').hover();
    await expect(page.locator('.ant-tooltip').filter({ hasText: label })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: '查看已发布站点' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '发布站点', exact: true })).toHaveClass(/is-primary/);
});

test('site design toolbar keeps preview but hides publish actions without publish permission', async ({ page }) => {
  await prepare(page, true, 'base', [], ['page.site.editor', 'site.edit']);
  await page.goto('/site-editor');

  await expect(page.getByRole('button', { name: '保存草稿', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '站点预览', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '查看已发布站点', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发布站点', exact: true })).toHaveCount(0);
  await expect(page.getByText('当前套餐仅支持草稿', { exact: true })).toBeVisible();
});

test('site design product cards do not reserve a tag row when tags are empty', async ({ page }) => {
  await prepare(page, true, 'base');
  await page.goto('/site-editor');

  const card = page.locator('[data-editor-canvas] .group').filter({ hasText: '游客商品' }).first();
  const summary = card.locator('.site-editor-product-summary');
  const tagRow = card.locator('.site-editor-product-summary + [class~="my-2.5"]');
  await expect(summary).toHaveCSS('margin-bottom', '10px');
  await expect(tagRow).toBeHidden();
});

test('site design product cards put spacing below the description instead of above tags', async ({ page }) => {
  await prepare(page, true, 'base', ['定制']);
  await page.goto('/site-editor');

  const card = page.locator('[data-editor-canvas] .group').filter({ hasText: '游客商品' }).first();
  await expect(card.locator('.site-editor-product-summary')).toHaveCSS('margin-bottom', '10px');
  await expect(card.locator('.site-editor-product-summary + [class~="my-2.5"]')).toHaveCSS('margin-top', '0px');
});

test('site design product cards visually separate the unchanged image canvas', async ({ page }) => {
  await prepare(page, true, 'base');
  await page.goto('/site-editor');

  const imageArea = page.locator('[data-editor-canvas] .site-product-card-image').first();
  const image = imageArea.getByRole('img', { name: '游客商品' });
  await expect(imageArea).toHaveCSS('background-color', 'rgb(245, 246, 244)');
  await expect(imageArea).toHaveCSS('box-shadow', 'rgb(229, 232, 228) 0px 0px 0px 1px inset');
  await expect(image).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(image).toHaveCSS('object-fit', 'contain');
  await expect(image).toHaveCSS('object-position', '50% 50%');
});

test('draft preview renders the guest access disabled notice', async ({ page }) => {
  await prepare(page, false, 'hidden');
  await page.goto('/site-preview');
  const notice = page.getByRole('alert');
  await expect(notice.getByRole('heading', { name: '暂不开放游客访问' })).toBeVisible();
  await expect(notice.getByText('当前站点仅对授权客户开放，请联系站点管理员获取访问权限。')).toBeVisible();
});

test('draft preview applies the hidden guest price strategy', async ({ page }) => {
  await prepare(page, true, 'hidden');
  await page.goto('/site-preview');
  await expect(page.getByText('游客商品', { exact: true })).toBeVisible();
  await expect(page.getByText(/¥\s*88\.00/)).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(async () => Math.round((await page.locator('.storefront-sticky-header').boundingBox())?.y ?? -1)).toBe(0);
});

test('site design canvas uses an internal product route and restores its own scroll position', async ({ page }) => {
  await prepare(page, true, 'base');
  await page.goto('/site-editor');
  const canvas = page.locator('.editor-canvas-scroll');
  const card = canvas.getByRole('button', { name: /游客商品/ });
  await expect(card).toBeVisible();
  await card.click({ trial: true });
  const homeScroll = await canvas.evaluate(element => element.scrollTop);
  await card.click();
  await expect(page).toHaveURL(/\/site-editor$/);
  await expect(canvas.locator('.product-detail-page')).toBeVisible();
  await expect.poll(() => canvas.evaluate(element => element.scrollTop)).toBe(0);
  await canvas.getByRole('button', { name: '首页', exact: true }).click();
  await expect(canvas.locator('.product-detail-page')).toHaveCount(0);
  await expect.poll(() => canvas.evaluate(element => element.scrollTop)).toBe(homeScroll);
});

test('draft preview uses a product URL and browser history restores the home page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepare(page, true, 'base');
  await page.goto('/site-preview');
  await page.getByRole('button', { name: /游客商品/ }).click();
  await expect(page).toHaveURL(/\/site-preview\/products\/guest-product$/);
  await expect(page.locator('.product-detail-page')).toBeVisible();
  await expect(page.locator('.storefront-sticky-header')).toHaveCSS('position', 'sticky');
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(async () => Math.round((await page.locator('.storefront-sticky-header').boundingBox())?.y ?? -1)).toBe(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/site-preview$/);
  await expect(page.locator('.product-detail-page')).toHaveCount(0);
  await expect(page.getByText('游客商品', { exact: true })).toBeVisible();
});
