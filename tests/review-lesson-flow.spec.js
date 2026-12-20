const { test, expect } = require('@playwright/test');
const { openDemoAndStartReviews } = require('./helpers');

test.describe('Paired Review Flow, Draft Persistence & Lv. 20 Lesson Batching', () => {
  test('persists active review draft across full page reload', async ({ page }) => {
    await openDemoAndStartReviews(page);
    const before = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(before.activeDraft).toBeTruthy();

    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.reload();
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await expect(page.locator('#btn-resume-draft')).toBeVisible();
  });

  test('Wrap-Up toggle trims active queue and restores stashed items', async ({ page }) => {
    await openDemoAndStartReviews(page);
    const startRem = Number(await page.locator('#stat-r-rem').textContent());
    await page.locator('#btn-tb-wrap').click();
    await expect(page.locator('#btn-tb-wrap')).toHaveClass(/wrap-active/);
    const wrapRem = Number(await page.locator('#stat-r-rem').textContent());
    expect(wrapRem).toBeLessThanOrEqual(startRem);

    await page.locator('#btn-tb-wrap').click();
    await expect(page.locator('#btn-tb-wrap')).not.toHaveClass(/wrap-active/);
    expect(Number(await page.locator('#stat-r-rem').textContent())).toBe(startRem);
  });

  test('Lv. 20 Balanced Lesson Batching respects Day-1 radicals, vocab cap, no-starvation, and flag OFF', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));

    const res = await page.evaluate(() => {
      const select = window.__KANIPLUS_TEST__.selectLessonBatch;
      const items = [
        { assignmentId: 1, subjectId: 1, object: 'vocabulary', level: 4, lessonPosition: 1 },
        { assignmentId: 2, subjectId: 2, object: 'vocabulary', level: 4, lessonPosition: 2 },
        { assignmentId: 3, subjectId: 3, object: 'vocabulary', level: 4, lessonPosition: 3 },
        { assignmentId: 4, subjectId: 4, object: 'kanji', level: 5, lessonPosition: 1 },
        { assignmentId: 5, subjectId: 5, object: 'kanji', level: 5, lessonPosition: 2 },
        { assignmentId: 6, subjectId: 6, object: 'kanji', level: 5, lessonPosition: 3 },
        { assignmentId: 7, subjectId: 7, object: 'kanji', level: 5, lessonPosition: 4 },
        { assignmentId: 8, subjectId: 8, object: 'radical', level: 5, lessonPosition: 1 },
        { assignmentId: 9, subjectId: 9, object: 'radical', level: 5, lessonPosition: 2 }
      ];
      const balanced = select(items, { lessonBatchSize: 6, lv20BalancedBatching: true, lv20MaxVocabPerBatch: 2 }, 5);
      const legacy = select(items, { lessonBatchSize: 6, lv20BalancedBatching: false, lv20MaxVocabPerBatch: 2 }, 5);
      const vocabOnly = select(items.slice(0, 3), { lessonBatchSize: 6, lv20BalancedBatching: true, lv20MaxVocabPerBatch: 1 }, 5);
      const day1Only = select(items, { lessonBatchSize: 6, lv20BalancedBatching: true, lv20MaxVocabPerBatch: 2 }, 5, { day1RadicalsOnly: true });
      return {
        balancedObjects: balanced.map((x) => x.object),
        balancedVocabCount: balanced.filter((x) => x.object === 'vocabulary').length,
        legacyIds: legacy.map((x) => x.subjectId),
        vocabOnlyLen: vocabOnly.length,
        day1Objects: day1Only.map((x) => x.object)
      };
    });

    expect(res.balancedObjects.slice(0, 2)).toEqual(['radical', 'radical']);
    expect(res.balancedVocabCount).toBeLessThanOrEqual(2);
    expect(res.legacyIds).toEqual([1, 2, 3, 4, 5, 6]);
    expect(res.vocabOnlyLen).toBe(3);
    expect(res.day1Objects).toEqual(['radical', 'radical']);
  });
});
