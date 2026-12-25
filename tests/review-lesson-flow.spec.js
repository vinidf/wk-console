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

  test('Review session cap defaults to All on load, reload, and after starting a session', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const capAll = page.locator('#cap-grid .cap-btn[data-cap="all"]');
    const cap10 = page.locator('#cap-grid .cap-btn[data-cap="10"]');
    const cap25 = page.locator('#cap-grid .cap-btn[data-cap="25"]');

    await expect(capAll).toHaveClass(/active/);

    await cap10.click();
    await expect(cap10).toHaveClass(/active/);
    const storedAfterClick = await page.evaluate(() => JSON.parse(localStorage.getItem('wk_paired_cfg_v106') || '{}').wrapCap);
    expect(storedAfterClick).toBeUndefined();

    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    await expect(capAll).toHaveClass(/active/);
    const capAfterStart = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().appConfig.wrapCap);
    expect(capAfterStart).toBe('all');

    await cap25.click();
    await expect(cap25).toHaveClass(/active/);
    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(capAll).toHaveClass(/active/);
  });

  test('Context sentences highlight Guru+ kanji, dim unknown kanji, add inline audio with anti-spoiler lock, and persist engine', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    // Unit-check highlight helper directly (Guru+ pink vs Apprentice/unknown gray vs kana plain)
    const fragInfo = await page.evaluate(() => {
      const frag = window.__KANIPLUS_TEST__.renderHighlightedContextSentence('大人と水曜', {
        '大': { subjectId: 301, srsStage: 6 },
        '人': { subjectId: 302, srsStage: 5 },
        '水': { subjectId: 102, srsStage: 3 }
      });
      const div = document.createElement('div');
      div.appendChild(frag);
      return {
        known: Array.from(div.querySelectorAll('.ctx-kanji.known')).map((el) => el.textContent),
        unknown: Array.from(div.querySelectorAll('.ctx-kanji.unknown')).map((el) => el.textContent),
        text: div.textContent
      };
    });
    expect(fragInfo.known).toEqual(['大', '人']);
    expect(fragInfo.unknown).toEqual(['水', '曜']);
    expect(fragInfo.text).toBe('大人と水曜');

    // Chunk splitter sanity check
    const chunks = await page.evaluate(() => window.__KANIPLUS_TEST__.splitJapaneseTtsChunks('あ'.repeat(40) + '。' + 'い'.repeat(40) + '。', 50));
    expect(chunks.length).toBe(2);

    // Settings audio engine persists across reload
    await page.locator('#btn-header-settings').click();
    await page.locator('#setting-ctx-audio-engine').selectOption('browser');
    await page.locator('#btn-close-modal').click();
    await page.reload();
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    const savedEngine = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().appConfig.contextAudioEngine);
    expect(savedEngine).toBe('browser');

    // In Review Step 1 (Meaning) for vocab with context sentences, inline audio btn is disabled (anti-spoiler)
    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    const hasVocabWithCtx = await page.evaluate(() => {
      const s = window.__KANIPLUS_TEST__.getState();
      return Boolean(s.currentCard && s.currentCard.item.contextSentences && s.currentCard.item.contextSentences.length);
    });
    if (hasVocabWithCtx) {
      await page.locator('#btn-tb-info').click();
      await page.locator('#info-accordion-root .info-acc').first().waitFor({ state: 'visible' });
      const ctxBtn = page.locator('#info-accordion-root .ctx-audio-btn').first();
      await expect(ctxBtn).toBeDisabled();
    }
  });

  test('Review Ordering supports all 4 WaniKani modes, persists across reload, and applies before session cap', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    // 1. Unit-check all 4 ordering invariants
    const orderCheck = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const sample = [
        { assignmentId: 1, level: 9, srsStage: 8 },
        { assignmentId: 2, level: 4, srsStage: 5 },
        { assignmentId: 3, level: 7, srsStage: 2 },
        { assignmentId: 4, level: 2, srsStage: 4 },
        { assignmentId: 5, level: 5, srsStage: 7 },
        { assignmentId: 6, level: 3, srsStage: 1 }
      ];
      const shuf = api.orderReviewItems(sample, 'shuffled').map((x) => x.assignmentId);
      const appFirst = api.orderReviewItems(sample, 'apprentice_first').map((x) => x.srsStage);
      const lowerSrs = api.orderReviewItems(sample, 'lower_srs_first').map((x) => x.srsStage);
      const lowerLvl = api.orderReviewItems(sample, 'lower_levels_first').map((x) => x.level);
      return { shufLen: shuf.length, appFirst, lowerSrs, lowerLvl };
    });

    expect(orderCheck.shufLen).toBe(6);
    expect(orderCheck.appFirst.slice(0, 3).every((s) => s <= 4)).toBe(true);
    expect(orderCheck.appFirst.slice(3).every((s) => s >= 5)).toBe(true);
    expect(orderCheck.lowerSrs).toEqual([1, 2, 4, 5, 7, 8]);
    expect(orderCheck.lowerLvl).toEqual([2, 3, 4, 5, 7, 9]);

    // 2. Select Lower SRS Stages First via Settings & verify persistence across reload
    await expect(page.locator('#dash-review-order-label')).toHaveText('Order: Shuffled');
    await page.locator('#btn-dash-review-order').click();
    await page.locator('#setting-review-order').selectOption('lower_srs_first');
    await expect(page.locator('#review-order-desc')).toContainText('Apprentice → Guru → Master → Enlightened');
    await page.locator('#btn-close-modal').click();
    await expect(page.locator('#dash-review-order-label')).toHaveText('Order: Lower SRS Stages First');

    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#dash-review-order-label')).toHaveText('Order: Lower SRS Stages First');

    // 3. Capping to 10 (or starting session) orders items before slicing
    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    const queueStages = await page.evaluate(() => {
      const s = window.__KANIPLUS_TEST__.getState();
      return (s.activeDraft && s.activeDraft.queue || []).map((q) => q.item.srsStage);
    });
    expect(queueStages[0]).toBe(2);
    expect(queueStages[queueStages.length - 1]).toBe(5);
  });
});
