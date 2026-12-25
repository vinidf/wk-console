const { test, expect } = require('@playwright/test');
const { buildMockWkRoutes } = require('./helpers');

// statsById: { [subjectId]: { m: meaning_incorrect, r: reading_incorrect } }
async function setupLiveWithStats(page, { statsById = {}, assignments, config = {} } = {}) {
  const install = buildMockWkRoutes({
    ...(assignments ? { assignments } : {}),
    onRequest: async (route, url) => {
      if (url.pathname === '/v2/review_statistics') {
        const ids = (url.searchParams.get('subject_ids') || '')
          .split(',')
          .filter(Boolean)
          .map(Number);
        const data = ids
          .filter((id) => statsById[id])
          .map((id) => ({
            id: 9000 + id,
            object: 'review_statistic',
            data: {
              subject_id: id,
              meaning_incorrect: statsById[id].m || 0,
              reading_incorrect: statsById[id].r || 0,
              meaning_correct: 10,
              reading_correct: 10,
              percentage_correct: 50,
              hidden: false
            }
          }));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data })
        });
        return true;
      }
      return false;
    }
  });
  await install(page);
  await page.route('**/api/kaniplus/stats', (route) => route.fulfill({ status: 404, body: '' }));

  await page.addInitScript((cfg) => {
    localStorage.setItem('wk_paired_cfg_v106', JSON.stringify(cfg));
  }, {
    mode: 'live',
    token: 'test-token-1234',
    dryRun: false,
    statsEndpointUrl: '',
    leechControlEnabled: true,
    leechThreshold: 8,
    ...config
  });

  await page.goto('/index.html');
  await page.locator('#view-dashboard').waitFor({ state: 'visible' });
}

async function getLeechState(page) {
  return page.evaluate(() => window.__KANIPLUS_TEST__.getState().leeches);
}

test.describe('Leech Control (local unlearn from lifetime misses)', () => {
  test('suspends an active item whose lifetime misses exceed the threshold', async ({ page }) => {
    // Kanji 欠 (2001, Apprentice 2): 5 meaning + 4 reading = 9 lifetime misses > 8.
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 4 } } });

    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);
    const leeches = await getLeechState(page);
    expect(leeches['2001'].lifetimeIncorrect).toBe(9);
    expect(leeches['2001'].baselineIncorrect).toBe(0);

    // Mock due list has 3 items; the leech is removed from the KaniPlus queue.
    await expect(page.locator('#dash-due-count')).toHaveText('2');

    await page.locator('#btn-header-settings').click();
    await expect(page.locator('#settings-modal')).not.toContainText('Unlearned Leeches');
    await expect(page.locator('#leech-count')).toHaveCount(0);
    await expect(page.locator('#leech-list')).toHaveCount(0);
    await expect(page.locator('.leech-relearn-btn')).toHaveCount(0);
  });

  test('does not suspend at exactly the threshold (misses must exceed X)', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 8, r: 0 } } });

    await expect.poll(async () => {
      const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
      return Boolean(state.reviewStatsBySubject['2001']);
    }).toBe(true);

    const leeches = await getLeechState(page);
    expect(Object.keys(leeches).filter((k) => leeches[k].suspended)).toEqual([]);
    await expect(page.locator('#dash-due-count')).toHaveText('3');
  });

  test('never suspends burned items, however many lifetime misses they have', async ({ page }) => {
    const assignments = [
      { id: 5001, object: 'assignment', data: { subject_id: 2001, subject_type: 'kanji', srs_stage: 9, started_at: '2026-01-01T00:00:00.000Z', available_at: '2026-12-10T00:00:00.000Z', passed_at: '2026-06-01T00:00:00.000Z' } },
      { id: 5002, object: 'assignment', data: { subject_id: 3001, subject_type: 'vocabulary', srs_stage: 3, started_at: '2026-12-01T00:00:00.000Z', available_at: '2026-12-10T00:00:00.000Z', passed_at: null } },
      { id: 5003, object: 'assignment', data: { subject_id: 1001, subject_type: 'radical', srs_stage: 0, started_at: null, available_at: '2026-12-10T00:00:00.000Z', passed_at: null } }
    ];
    await setupLiveWithStats(page, {
      assignments,
      statsById: { 2001: { m: 60, r: 39 } }
    });

    await expect.poll(async () => {
      const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
      return Boolean(state.reviewStatsBySubject['2001']);
    }).toBe(true);

    const leeches = await getLeechState(page);
    expect(leeches['2001']?.suspended).toBeFalsy();
    await expect(page.locator('#dash-due-count')).toHaveText('3');
  });

  test('restoreLeechItem resets the baseline and returns the item to the queue', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);
    await expect(page.locator('#dash-due-count')).toHaveText('2');

    await page.evaluate(() => {
      window.__KANIPLUS_TEST__.restoreLeechItem(2001, { resetBaseline: true });
      window.__KANIPLUS_TEST__.renderDashboard();
    });

    const leeches = await getLeechState(page);
    expect(leeches['2001'].suspended).toBe(false);
    expect(leeches['2001'].baselineIncorrect).toBe(9);
    await expect(page.locator('#dash-due-count')).toHaveText('3');
    const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(state.dueItems.some((d) => d.subjectId === 2001)).toBe(true);

    const effective = await page.evaluate(() => window.__KANIPLUS_TEST__.getEffectiveMisses(2001, 9));
    expect(effective).toBe(0);
  });

  test('raising the threshold restores leeches that now fit under it', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);

    await page.locator('#btn-header-settings').click();
    await page.locator('#setting-leech-threshold').fill('20');
    await page.locator('#setting-leech-threshold').evaluate((el) => {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === false).toBe(true);
    await expect(page.locator('#dash-due-count')).toHaveText('3');
  });

  test('suspension persists across reloads via localStorage', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);

    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);
    await expect(page.locator('#dash-due-count')).toHaveText('2');
  });

  test('normalizeLeechThreshold clamps to 1..50 with Anki default 8', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    const values = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      return {
        empty: api.normalizeLeechThreshold(''),
        zero: api.normalizeLeechThreshold(0),
        three: api.normalizeLeechThreshold(3),
        huge: api.normalizeLeechThreshold(999),
        text: api.normalizeLeechThreshold('abc'),
        unknownEffective: api.getEffectiveMisses(424242, 10)
      };
    });
    expect(values).toEqual({ empty: 8, zero: 8, three: 3, huge: 50, text: 8, unknownEffective: 10 });
  });

  test('mid-session miss over threshold suspends without re-injecting on Relearn while not due', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 4, r: 4 } } });
    await expect.poll(async () => {
      const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
      return Boolean(state.reviewStatsBySubject['2001']);
    }).toBe(true);

    // Complete 2001 with 1 miss -> lifetime misses become 9 > 8, suspended mid-session
    await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const state = api.getState();
      const item = { subjectId: 2001, assignmentId: 5001, characters: '欠', object: 'kanji', level: 5, srsStage: 2 };
      api.applyLocalReviewUpdate(item, 1);
      api.recordLocalReviewMisses(item, 1, 0, 1);
      return state;
    });

    const afterMiss = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(afterMiss.leeches['2001']?.suspended).toBe(true);
    expect(afterMiss.dueItems.some((d) => d.subjectId === 2001)).toBe(false);

    // Restore resets baseline, but must NOT push already-reviewed item back into dueItems
    await page.evaluate(() => window.__KANIPLUS_TEST__.restoreLeechItem(2001, { resetBaseline: true }));

    const afterRelearn = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(afterRelearn.leeches['2001'].suspended).toBe(false);
    expect(afterRelearn.leeches['2001'].baselineIncorrect).toBe(9);
    expect(afterRelearn.dueItems.some((d) => d.subjectId === 2001)).toBe(false);
  });

  test('toggling leech control and threshold preserves srsSpread and avoids duplicate dueItems', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await expect.poll(async () => (await getLeechState(page))['2001']?.suspended === true).toBe(true);

    const spreadSuspended = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().srsSpread);
    expect(spreadSuspended.apprentice).toBe(1);

    await page.locator('#btn-header-settings').click();
    await page.locator('#chk-leech-control').uncheck();
    await page.locator('#chk-leech-control').check();
    await page.locator('#chk-leech-control').uncheck();

    const afterToggle = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(afterToggle.srsSpread.apprentice).toBe(2);
    expect(afterToggle.dueItems.filter((d) => d.subjectId === 2001).length).toBe(1);
  });

  test('lowering leech threshold in Settings prunes newly suspended items from paused activeDraft', async ({ page }) => {
    await setupLiveWithStats(page, { statsById: { 2001: { m: 5, r: 0 }, 3001: { m: 1, r: 0 } } });
    await expect.poll(async () => {
      const s = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
      return Boolean(s.reviewStatsBySubject['2001']);
    }).toBe(true);

    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const beforeLen = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().activeDraft.queue.length);
    expect(beforeLen).toBe(2);

    await page.locator('#btn-header-settings').click();
    await page.locator('#setting-leech-threshold').fill('3');
    await page.locator('#setting-leech-threshold').evaluate((el) => {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await expect.poll(async () => {
      const s = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
      return s.activeDraft?.queue?.map((e) => e.item.subjectId) || [];
    }).toEqual([3001]);
  });
});
