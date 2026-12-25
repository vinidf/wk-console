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
          date: '2026-12-20',
          stats: { today: 14, accuracy: '88%', passed: '420', days: '19' },
          amPm: {
            date: '2026-12-20',
            amCutoffHour: '06:00',
            amEndHour: '18:00',
            pmCutoffHour: '18:00',
            pmEndHour: '06:00',
            threshold: 10,
            outsideCount: 0,
            am: { count: 14, completed: true, completedAt: '2026-12-20T12:00:00.000Z' },
            pm: { count: 0, completed: false, completedAt: null }
          },
          source: 'endpoint'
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

  test('retries a queued review without its rejected timestamp while preserving answer counts', async ({ page }) => {
    const postedReviews = [];
    const install = buildMockWkRoutes({
      onRequest: async (route, url, method, req) => {
        if (url.pathname !== '/v2/reviews' || method !== 'POST') return false;
        const body = req.postDataJSON();
        postedReviews.push(body);
        if ((body.review && body.review.created_at != null) || body.created_at != null) {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'created_at must be in the acceptable time range' })
          });
          return true;
        }
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 1 }) });
        return true;
      }
    });
    await install(page);

    const outbox = [{
      id: 'legacy_5001',
      kind: 'review',
      assignmentId: 5001,
      characters: '欠',
      payload: {
        created_at: '2099-01-01T00:00:00.000Z',
        review: {
          assignment_id: 5001,
          incorrect_meaning_answers: 1,
          incorrect_reading_answers: 2,
          created_at: '2099-01-01T00:00:00.000Z'
        }
      },
      error: 'HTTP 422: created_at must be in the acceptable time range',
      createdAt: '2026-12-25T10:35:00.000Z'
    }];
    await page.addInitScript((queued) => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        dryRun: false,
        statsEndpointUrl: ''
      }));
      localStorage.setItem('wk_paired_outbox_v106', JSON.stringify(queued));
    }, outbox);

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.locator('#btn-header-settings').click();
    await page.locator('#modal-outbox-list button').filter({ hasText: 'Retry' }).click();
    await page.waitForFunction(() => window.__KANIPLUS_TEST__.getState().outbox.length === 0);

    expect(postedReviews).toEqual([{
      review: {
        assignment_id: 5001,
        incorrect_meaning_answers: 1,
        incorrect_reading_answers: 2
      }
    }]);
  });

  test('clears a stale queued review when the assignment is no longer due', async ({ page }) => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let postedCount = 0;
    const install = buildMockWkRoutes({
      onRequest: async (route, url, method) => {
        if (url.pathname === '/v2/assignments/5001' && method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 5001,
              object: 'assignment',
              data: { subject_id: 2001, available_at: future }
            })
          });
          return true;
        }
        if (url.pathname === '/v2/reviews' && method === 'POST') {
          postedCount++;
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'created_at must be in the acceptable time range' })
          });
          return true;
        }
        return false;
      }
    });
    await install(page);

    const outbox = [{
      id: 'stale_5001',
      kind: 'review',
      assignmentId: 5001,
      characters: '欠',
      payload: {
        review: {
          assignment_id: 5001,
          incorrect_meaning_answers: 1,
          incorrect_reading_answers: 2
        }
      },
      error: 'HTTP 422: created_at must be in the acceptable time range',
      createdAt: '2026-12-25T10:35:00.000Z'
    }];
    await page.addInitScript((queued) => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        dryRun: false,
        statsEndpointUrl: ''
      }));
      localStorage.setItem('wk_paired_outbox_v106', JSON.stringify(queued));
    }, outbox);

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.locator('#btn-header-settings').click();
    await page.locator('#modal-outbox-list button').filter({ hasText: 'Retry' }).click();
    await page.waitForFunction(() => window.__KANIPLUS_TEST__.getState().outbox.length === 0);

    expect(postedCount).toBe(1);
    await expect(page.locator('#modal-outbox-count')).toHaveText('0');
    await expect(page.locator('#modal-outbox-list')).toContainText('No failed items queued.');
  });

  test('keeps a queued review when the assignment is still currently available', async ({ page }) => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    let postedCount = 0;
    const install = buildMockWkRoutes({
      onRequest: async (route, url, method) => {
        if (url.pathname === '/v2/assignments/5001' && method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 5001,
              object: 'assignment',
              data: { subject_id: 2001, available_at: past }
            })
          });
          return true;
        }
        if (url.pathname === '/v2/reviews' && method === 'POST') {
          postedCount++;
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'created_at must be in the acceptable time range' })
          });
          return true;
        }
        return false;
      }
    });
    await install(page);

    const outbox = [{
      id: 'still_due_5001',
      kind: 'review',
      assignmentId: 5001,
      characters: '欠',
      payload: {
        review: {
          assignment_id: 5001,
          incorrect_meaning_answers: 0,
          incorrect_reading_answers: 0
        }
      },
      error: 'previous error',
      createdAt: '2026-12-25T10:35:00.000Z'
    }];
    await page.addInitScript((queued) => {
      localStorage.setItem('wk_paired_cfg_v106', JSON.stringify({
        mode: 'live',
        token: 'test-token-1234',
        dryRun: false,
        statsEndpointUrl: ''
      }));
      localStorage.setItem('wk_paired_outbox_v106', JSON.stringify(queued));
    }, outbox);

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.locator('#btn-header-settings').click();
    await page.locator('#modal-outbox-list button').filter({ hasText: 'Retry' }).click();
    await expect.poll(() => postedCount).toBe(1);

    const remaining = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().outbox);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('still_due_5001');
    expect(remaining[0].error).toContain('HTTP 422');
    await expect(page.locator('#modal-outbox-list')).toContainText('欠');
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

  test('AM/PM defaults to 12h Day/Night split and never marks badges green outside configured windows', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const windowChecks = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const defaultCfg = { amCutoffHour: '06:00', amEndHour: '18:00', pmCutoffHour: '18:00', pmEndHour: '06:00' };
      const narrowCfg = { amCutoffHour: '06:00', amEndHour: '12:00', pmCutoffHour: '18:00', pmEndHour: '23:59' };
      const mk = (y, mo, d, h, m) => new Date(y, mo - 1, d, h, m, 0);

      return {
        dayStart: api.getSessionWindow(mk(2026, 12, 21, 6, 0), defaultCfg),
        dayEnd: api.getSessionWindow(mk(2026, 12, 21, 17, 59), defaultCfg),
        nightStart: api.getSessionWindow(mk(2026, 12, 21, 18, 0), defaultCfg),
        nightAfterMidnight: api.getSessionWindow(mk(2026, 12, 22, 1, 30), defaultCfg),
        nightAfterMidnightDateKey: api.getRhythmDateKey(mk(2026, 12, 22, 1, 30), defaultCfg),
        newDayDateKey: api.getRhythmDateKey(mk(2026, 12, 22, 6, 0), defaultCfg),
        narrowOutsideAfternoon: api.getSessionWindow(mk(2026, 12, 21, 15, 0), narrowCfg),
        narrowOutsidePreDawn: api.getSessionWindow(mk(2026, 12, 21, 3, 0), narrowCfg),
        narrowInsideAm: api.getSessionWindow(mk(2026, 12, 21, 9, 0), narrowCfg),
        narrowInsidePm: api.getSessionWindow(mk(2026, 12, 21, 20, 0), narrowCfg)
      };
    });

    expect(windowChecks.dayStart).toBe('am');
    expect(windowChecks.dayEnd).toBe('am');
    expect(windowChecks.nightStart).toBe('pm');
    expect(windowChecks.nightAfterMidnight).toBe('pm');
    expect(windowChecks.nightAfterMidnightDateKey).toBe('2026-12-21');
    expect(windowChecks.newDayDateKey).toBe('2026-12-22');
    expect(windowChecks.narrowOutsideAfternoon).toBeNull();
    expect(windowChecks.narrowOutsidePreDawn).toBeNull();
    expect(windowChecks.narrowInsideAm).toBe('am');
    expect(windowChecks.narrowInsidePm).toBe('pm');

    // Configure narrow windows via Settings UI so 15:00 is outside both windows
    await page.locator('#btn-header-settings').click();
    await page.locator('#setting-am-time').fill('06:00');
    await page.locator('#setting-am-end-time').fill('12:00');
    await page.locator('#setting-pm-time').fill('18:00');
    await page.locator('#setting-pm-end-time').fill('23:59');
    await page.locator('#btn-close-modal').click();

    // Record 15 completions at 15:00 (outside both windows) -> NEITHER AM nor PM turns green
    const afterOutside = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const outsideTime = new Date(2026, 11, 21, 15, 0, 0);
      for (let i = 0; i < 15; i++) api.recordRhythmCompletion(outsideTime);
      api.renderAmPmBadges(outsideTime);
      return {
        amDone: document.getElementById('badge-session-am').classList.contains('done'),
        pmDone: document.getElementById('badge-session-pm').classList.contains('done')
      };
    });
    expect(afterOutside.amDone).toBe(false);
    expect(afterOutside.pmDone).toBe(false);

    // Record 11 completions inside AM (08:30) -> AM turns green, PM stays uncompleted
    const afterAm = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const amTime = new Date(2026, 11, 21, 8, 30, 0);
      for (let i = 0; i < 11; i++) api.recordRhythmCompletion(amTime);
      api.renderAmPmBadges(amTime);
      return {
        amDone: document.getElementById('badge-session-am').classList.contains('done'),
        pmDone: document.getElementById('badge-session-pm').classList.contains('done')
      };
    });
    expect(afterAm.amDone).toBe(true);
    expect(afterAm.pmDone).toBe(false);
  });

  test('scales desktop layout comfortably while preserving compact mobile layout without overflow', async ({ page, isMobile }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const dashMetrics = await page.evaluate(() => {
      const wrap = document.querySelector('#view-dashboard');
      const heroCount = document.querySelector('#dash-lessons-count');
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        wrapWidth: wrap.getBoundingClientRect().width,
        heroCountFont: parseFloat(getComputedStyle(heroCount).fontSize)
      };
    });
    expect(dashMetrics.overflowX).toBe(false);

    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });

    const runnerMetrics = await page.evaluate(() => {
      const stage = document.querySelector('.runner-stage');
      const form = document.querySelector('#answer-form');
      const controls = document.querySelector('.runner-controls');
      const charEl = document.querySelector('#runner-char');
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        stageHeight: stage.getBoundingClientRect().height,
        formHeight: form.getBoundingClientRect().height,
        controlsWidth: controls.getBoundingClientRect().width,
        charFont: parseFloat(getComputedStyle(charEl).fontSize)
      };
    });
    expect(runnerMetrics.overflowX).toBe(false);

    if (isMobile) {
      expect(dashMetrics.heroCountFont).toBeCloseTo(40, 0);
      expect(runnerMetrics.formHeight).toBeCloseTo(50, 1);
    } else {
      expect(dashMetrics.wrapWidth).toBeGreaterThan(1050);
      expect(dashMetrics.heroCountFont).toBeGreaterThanOrEqual(52);
      expect(runnerMetrics.stageHeight).toBeGreaterThanOrEqual(210);
      expect(runnerMetrics.formHeight).toBeGreaterThanOrEqual(60);
      expect(runnerMetrics.controlsWidth).toBeGreaterThanOrEqual(760);
      expect(runnerMetrics.charFont).toBeGreaterThanOrEqual(80);
    }
  });

  test('Target Level Forecast card computes ETA from daily pace & history, honors config target level and enable toggle', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const card = page.locator('#card-level-eta');
    await expect(card).toBeVisible();
    await expect(page.locator('#eta-card-title')).toHaveText('Level 20 Forecast');
    await expect(page.locator('#btn-eta-config')).toHaveText('Target: Lv. 20 ⚙');

    // Change target level to 30 in Settings -> updates card
    await page.locator('#btn-eta-config').click();
    await page.locator('#setting-target-level').fill('30');
    await page.locator('#setting-target-level').dispatchEvent('change');
    await expect(page.locator('#eta-card-title')).toHaveText('Level 30 Forecast');
    await expect(page.locator('#btn-eta-config')).toHaveText('Target: Lv. 30 ⚙');

    // Target <= current level (Demo level 4) -> Target Reached
    await page.locator('#setting-target-level').fill('4');
    await page.locator('#setting-target-level').dispatchEvent('change');
    await expect(page.locator('#eta-date-main')).toContainText('Target Reached!');

    // Toggle OFF hides card and persists across reload
    await page.locator('#chk-show-level-eta').uncheck();
    await page.locator('#btn-close-modal').click();
    await expect(card).toBeHidden();

    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(card).toBeHidden();

    // Pure math invariants: higher daily pace -> earlier date, lower accuracy -> later date, >14d hiatus handling
    const math = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const baseData = {
        user: { level: 9 },
        dueItems: [],
        levelRadicals: [{ passed: false }],
        levelKanji: [{ passed: false }],
        srsSpread: { apprentice: 50 },
        correctReviews: { past7DaysPct: 85 },
        stats: { today: 40, accuracy: '85%' },
        historySummary: {
          attendance: 0.9,
          recent30Lessons: 0,
          recentLessonsPerDay: 0,
          histLessonsPerCalDay: 6,
          histLessonsPerActiveDay: 6,
          medianDaysPerLevel: 20,
          currentLevelStarted: 0
        }
      };
      const fixedNow = new Date('2026-12-25T12:00:00Z');
      const e6 = api.computeTargetLevelEstimate(baseData, { targetLevel: 20, lessonBatchSize: 6, lv20BalancedBatching: true, etaPaceBasis: 'configured' }, fixedNow);
      const e12 = api.computeTargetLevelEstimate(baseData, { targetLevel: 20, lessonBatchSize: 12, lv20BalancedBatching: true, etaPaceBasis: 'configured' }, fixedNow);
      const lowAccData = { ...baseData, correctReviews: { past7DaysPct: 60 } };
      const eLowAcc = api.computeTargetLevelEstimate(lowAccData, { targetLevel: 20, lessonBatchSize: 6, lv20BalancedBatching: true, etaPaceBasis: 'configured' }, fixedNow);
      const fastLvl = api.computeTargetLevelEstimate({ ...baseData, user: { level: 45 } }, { targetLevel: 46, lessonBatchSize: 50, lv20BalancedBatching: true, etaPaceBasis: 'configured' }, fixedNow);

      // Hiatus >14 days: 30 contiguous active days in Jan 2026, then 90-day break, then 2 days in Dec 2026
      const assigns = [];
      for (let d = 1; d <= 30; d++) {
        assigns.push({ data: { started_at: `2026-01-${String(d).padStart(2, '0')}T12:00:00Z` } });
      }
      assigns.push({ data: { passed_at: '2026-12-23T12:00:00Z' } });
      assigns.push({ data: { passed_at: '2026-12-24T12:00:00Z' } });
      const hist = api.summarizeHistoricalPace(assigns, [], 9, [], fixedNow);

      return { e6Days: e6.totalDays, e12Days: e12.totalDays, eLowAccDays: eLowAcc.totalDays, fastDays: fastLvl.totalDays, att: hist.attendance };
    });

    expect(math.e12Days).toBeLessThan(math.e6Days);
    expect(math.eLowAccDays).toBeGreaterThan(math.e6Days);
    expect(math.fastDays).toBeGreaterThanOrEqual(4);
    expect(math.fastDays).toBeLessThanOrEqual(8);
    expect(math.att).toBeGreaterThanOrEqual(0.9);
  });
});
