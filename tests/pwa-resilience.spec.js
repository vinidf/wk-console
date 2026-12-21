const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

test.describe('PWA Installability, Service Worker, Config Migration & file:// Resilience', () => {
  test('serves valid manifest.webmanifest and registers Service Worker over HTTP', async ({ page, request }) => {
    const manifestResp = await request.get('/manifest.webmanifest');
    expect(manifestResp.status()).toBe(200);
    const manifest = await manifestResp.json();
    expect(manifest.name).toBe('KaniPlus');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    for (const icon of manifest.icons) {
      const iconResp = await request.get('/' + icon.src.replace(/^\.\//, ''));
      expect(iconResp.status(), icon.src).toBe(200);
    }

    await page.goto('/index.html');
    const swRegistered = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg && reg.active);
    });
    expect(swRegistered).toBe(true);
  });

  test('migrates legacy wk_paired_cfg_v106 safely without throwing', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.addInitScript(() => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'demo',
        pairedMode: true,
        lessonBatchSize: 6,
        wrapCap: '10'
      }));
    });

    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    const cfg = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().appConfig);
    expect(cfg.lv20BalancedBatching).toBe(true);
    expect(cfg.lv20MaxVocabPerBatch).toBe(2);
    expect(cfg.showAmPmBadges).toBe(true);
    expect(cfg.amCutoffHour).toBe('06:00');
    expect(cfg.amEndHour).toBe('18:00');
    expect(cfg.pmCutoffHour).toBe('18:00');
    expect(cfg.pmEndHour).toBe('06:00');
    expect(cfg.sessionMinItems).toBe(10);
    expect(cfg.wrapCap).toBe('all');
    expect(errors).toEqual([]);
  });

  test('loads cleanly via file:// with zero console or page errors', async ({ page }) => {
    const errors = [];
    const consoleErrors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    const fileUrl = pathToFileURL(path.resolve(__dirname, '..', 'index.html')).href;
    await page.goto(fileUrl);
    await page.locator('#view-onboarding').waitFor({ state: 'visible' });
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
