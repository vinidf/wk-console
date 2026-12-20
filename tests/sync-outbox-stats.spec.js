const { test, expect } = require('@playwright/test');
const { buildMockWkRoutes } = require('./helpers');

test.describe('Network-Mocked Sync, Outbox Retry & Study Stats Endpoint', () => {
  test('syncs WaniKani v2 + stats endpoint, marks tag Endpoint, and handles Sync button feedback', async ({ page }) => {
    const install = buildMockWkRoutes();
    await install(page);

    await page.route('**/api/kaniplus/stats', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          reviewsToday: 14,
          accuracy7d: 88,
          passedItems: 420,
          studyDays: 19,
          rhythm: {
            '2026-12-20': {
              am: { count: 14, completed: true, completedAt: '2026-12-20T09:00:00.000Z' },
              pm: { count: 0, completed: false, completedAt: null }
            }
          }
        })
      });
    });

    await page.addInitScript(() => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        dryRun: false,
        showAmPmBadges: true,
        statsEndpointUrl: 'https://func-expcat-de4c10.azurewebsites.net/api/kaniplus/stats'
      }));
    });

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#stats-source-tag')).toHaveText('Endpoint');
    await expect(page.locator('#am-pm-badges')).not.toHaveClass(/hidden/);

    // Verify Sync button works cleanly and recovers from busy state
    const syncBtn = page.locator('#btn-header-sync');
    await syncBtn.click();
    await expect(syncBtn).toBeEnabled();
  });

  test('falls back gracefully to Derived / Approx when stats endpoint fails', async ({ page }) => {
    const install = buildMockWkRoutes();
    await install(page);

    await page.route('**/api/kaniplus/stats', async (route) => {
      await route.fulfill({ status: 503, body: 'unavailable' });
    });

    await page.addInitScript(() => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        statsEndpointUrl: 'https://func-expcat-de4c10.azurewebsites.net/api/kaniplus/stats'
      }));
    });

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#stats-source-tag')).toHaveText('Derived / Approx');
  });

  test('queues failed POST /v2/reviews into outbox and retries on next sync without errors', async ({ page }) => {
    let failReviews = true;
    const postedReviews = [];
    const install = buildMockWkRoutes({
      onRequest: async (route, url, method, req) => {
        if (url.pathname === '/v2/reviews' && method === 'POST') {
          postedReviews.push(req.postData());
          if (failReviews) {
            await route.fulfill({ status: 500, body: 'server error' });
            return true;
          }
          await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 1 }) });
          return true;
        }
        return false;
      }
    });
    await install(page);
    await page.route('**/api/kaniplus/stats', (route) => route.fulfill({ status: 404, body: '' }));

    await page.addInitScript(() => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        dryRun: false
      }));
    });

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });

    // Complete first item (kanji 欠: Lack / けつ)
    const inp = page.locator('#answer-input');
    await inp.fill('Lack');
    await inp.press('Enter');
    await inp.press('Enter');
    await inp.fill('けつ');
    await inp.press('Enter');

    await page.waitForFunction(() => window.__KANIPLUS_TEST__.getState().outbox.length === 1);
    failReviews = false;

    await page.locator('#btn-runner-home').click();
    await page.locator('#btn-header-sync').click();
    await page.waitForFunction(() => window.__KANIPLUS_TEST__.getState().outbox.length === 0);
    expect(postedReviews.length).toBeGreaterThanOrEqual(2);
  });

  test('renders WaniKani-style Correct Reviews card in demo mode and from endpoint payload', async ({ page }) => {
    // 1. Demo mode (87.50%, inside 85-95% Learning Zone, previous period 74.89%)
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    await expect(page.locator('#cr-gauge-svg .cr-seg')).toHaveCount(20);
    await expect(page.locator('#cr-gauge-svg .cr-seg.zone')).toHaveCount(2);
    await expect(page.locator('#cr-pct')).toHaveText('87.50%');
    await expect(page.locator('#cr-prev-pct')).toHaveText('74.89%');
    await expect(page.locator('#cr-zone-pill')).toHaveText("You're in The Learning Zone!");
    await expect(page.locator('#cr-zone-pill')).toHaveClass(/in-zone/);

    // 2. Endpoint payload (72.66%, outside Learning Zone, 15 filled segments)
    const install = buildMockWkRoutes();
    await install(page);
    await page.route('**/api/kaniplus/stats', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          stats: { today: 32, accuracy: '73%', passed: '1221', days: '398' },
          correctReviews: {
            past7DaysPct: 72.66,
            previousPeriodPct: 74.89,
            exact: true,
            learningZoneMin: 85,
            learningZoneMax: 95
          },
          source: 'endpoint'
        })
      });
    });

    await page.addInitScript(() => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        statsEndpointUrl: 'https://func-expcat-de4c10.azurewebsites.net/api/kaniplus/stats'
      }));
    });

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#cr-pct')).toHaveText('72.66%');
    await expect(page.locator('#cr-prev-pct')).toHaveText('74.89%');
    await expect(page.locator('#cr-zone-pill')).toHaveText("You're outside The Learning Zone!");
    await expect(page.locator('#cr-zone-pill')).not.toHaveClass(/in-zone/);
    await expect(page.locator('#cr-gauge-svg .cr-seg.filled')).toHaveCount(15);

    // 3. Ramp-up window (< 7 days, uncalibrated) + calibration apply flow
    let lastCalBody = null;
    await page.unroute('**/api/kaniplus/stats');
    await page.route('**/api/kaniplus/stats', async (route) => {
      const reqBody = route.request().postDataJSON() || {};
      if (reqBody.calibrateCorrectReviews) {
        lastCalBody = reqBody.calibrateCorrectReviews;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            stats: { today: 47, accuracy: '72%', passed: '1219', days: '398' },
            correctReviews: {
              past7DaysPct: 72.46,
              previousPeriodPct: 74.89,
              exact: false,
              calibrated: true,
              trackedDays: 1,
              trackedSince: '2026-12-20',
              fullWindow: false,
              past7DaysReviews: 15,
              learningZoneMin: 85,
              learningZoneMax: 95
            },
            source: 'endpoint'
          })
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          stats: { today: 47, accuracy: '64%', passed: '1219', days: '398' },
          correctReviews: {
            past7DaysPct: 63.83,
            previousPeriodPct: null,
            exact: true,
            calibrated: false,
            trackedDays: 1,
            trackedSince: '2026-12-20',
            fullWindow: false,
            past7DaysReviews: 15,
            learningZoneMin: 85,
            learningZoneMax: 95
          },
          source: 'endpoint'
        })
      });
    });

    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#cr-sub-text')).toHaveText('Since Dec 20 (1/7d · 15 rev)');
    await expect(page.locator('#cr-prev-pct')).toHaveText('— (needs 7d)');
    await expect(page.locator('#cr-approx-tag')).toHaveClass(/hidden/);

    await page.locator('#btn-header-settings').click();
    await page.locator('#setting-cal-past7').fill('72.46');
    await page.locator('#setting-cal-prev7').fill('74.89');
    await page.locator('#btn-cal-apply').click();
    await page.waitForFunction(() => document.getElementById('cr-pct').textContent === '72.46%');
    expect(lastCalBody).toEqual({ past7DaysPct: 72.46, previousPeriodPct: 74.89, estimated7dAnswers: 2000 });
    await expect(page.locator('#cr-sub-text')).toHaveText('Past 7 Days');
    await expect(page.locator('#cr-approx-tag')).toHaveText('Calibrated');
    await expect(page.locator('#cr-prev-pct')).toHaveText('74.89%');
  });
});
