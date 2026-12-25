const { test, expect } = require('@playwright/test');
const { buildMockWkRoutes } = require('./helpers');

const BASE_ASSIGNMENTS = [
  {
    id: 5001,
    object: 'assignment',
    data: {
      subject_id: 2001,
      subject_type: 'kanji',
      srs_stage: 2,
      started_at: '2026-12-01T00:00:00.000Z',
      available_at: '2026-12-10T00:00:00.000Z',
      passed_at: null
    }
  },
  {
    id: 5002,
    object: 'assignment',
    data: {
      subject_id: 3001,
      subject_type: 'vocabulary',
      srs_stage: 3,
      started_at: '2026-12-01T00:00:00.000Z',
      available_at: '2026-12-10T00:00:00.000Z',
      passed_at: null
    }
  },
  {
    id: 5003,
    object: 'assignment',
    data: {
      subject_id: 1001,
      subject_type: 'radical',
      srs_stage: 0,
      started_at: null,
      available_at: '2026-12-10T00:00:00.000Z',
      passed_at: null
    }
  }
];

// statsById: { [subjectId]: { m: meaning_incorrect, r: reading_incorrect } }
async function setupLive(page, { statsById = {}, config = {} } = {}) {
  const tracker = {
    dueAssignments: BASE_ASSIGNMENTS.slice(),
    reviewPosts: []
  };

  const install = buildMockWkRoutes({
    assignments: BASE_ASSIGNMENTS,
    onRequest: async (route, url, method, req) => {
      if (url.pathname === '/v2/review_statistics') {
        const idsRaw = url.searchParams.get('subject_ids');
        if (!idsRaw) return false;
        const ids = idsRaw.split(',').filter(Boolean).map(Number);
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
      if (url.pathname === '/v2/assignments' && url.searchParams.get('immediately_available_for_review') === 'true') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            object: 'collection',
            pages: { next_url: null },
            data: tracker.dueAssignments
          })
        });
        return true;
      }
      if (url.pathname === '/v2/reviews' && method === 'POST') {
        tracker.reviewPosts.push(req.postDataJSON());
        return false;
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
  return tracker;
}

async function getLeechState(page) {
  return page.evaluate(() => window.__KANIPLUS_TEST__.getState().leeches);
}

async function waitForLeechSuspended(page, subjectId) {
  await expect.poll(async () => {
    const leeches = await getLeechState(page);
    return leeches[subjectId]?.suspended === true;
  }).toBe(true);
}

async function changeLeechThreshold(page, value) {
  await page.locator('#btn-header-settings').click();
  await page.locator('#setting-leech-threshold').fill(String(value));
  await page.locator('#setting-leech-threshold').evaluate((el) => {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('#btn-close-modal').click();
}

async function answerCurrentCardCorrectly(page) {
  const card = await page.evaluate(() => {
    const state = window.__KANIPLUS_TEST__.getState();
    const current = state.currentCard;
    if (!current) return null;
    return {
      step: current.step,
      meaning: (current.item.meanings.find((m) => m.accepted !== false) || current.item.meanings[0]).meaning,
      reading: (current.item.readings.find((r) => r.accepted !== false) || current.item.readings[0]).reading,
      assignmentId: current.item.assignmentId,
      syncedCount: state.activeDraft ? state.activeDraft.syncedCount : 0,
      outboxCount: state.outbox.length
    };
  });
  if (!card) throw new Error('No current card available');

  const inp = page.locator('#answer-input');
  await inp.fill(card.step === 'reading' ? card.reading : card.meaning);
  await inp.press('Enter');
  await page.waitForFunction(() => window.__KANIPLUS_TEST__.getState().answerState !== 'idle');

  const pendingSync = await page.evaluate((assignmentId) => {
    const state = window.__KANIPLUS_TEST__.getState();
    const entry = state.activeDraft && Array.isArray(state.activeDraft.queue)
      ? state.activeDraft.queue.find((e) => e.item && e.item.assignmentId === assignmentId)
      : null;
    return Boolean(entry && entry.submitted);
  }, card.assignmentId);

  if (pendingSync) {
    await page.waitForFunction(([syncedBefore, outboxBefore]) => {
      const state = window.__KANIPLUS_TEST__.getState();
      if (!state.activeDraft) return true;
      return state.activeDraft.syncedCount > syncedBefore || state.outbox.length > outboxBefore;
    }, [card.syncedCount, card.outboxCount]);
  }

  // Advance past the answered step. Waiting for sync above avoids the finishSession race on the last item.
  await inp.press('Enter');
}

async function completeCurrentSession(page, maxCards = 12) {
  for (let i = 0; i < maxCards; i++) {
    if (await page.locator('#view-summary').isVisible()) return;
    const hasCard = await page.evaluate(() => Boolean(window.__KANIPLUS_TEST__.getState().currentCard));
    if (!hasCard) {
      await page.waitForTimeout(25);
      continue;
    }
    await answerCurrentCardCorrectly(page);
  }
  await expect(page.locator('#view-summary')).toBeVisible();
}

test.describe('Separate Leech Review Session', () => {
  test('dashboard card sits below Lessons/Reviews and counts only suspended, server-due leeches', async ({ page }) => {
    await setupLive(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await waitForLeechSuspended(page, 2001);

    const placement = await page.evaluate(() => {
      const dashboard = document.getElementById('view-dashboard');
      const hero = document.querySelector('#view-dashboard .hero-grid');
      const card = document.getElementById('card-leech-reviews');
      const correct = document.getElementById('card-correct-reviews');
      const follows = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
      return {
        insideDashboard: dashboard.contains(card),
        afterHero: follows(hero, card),
        beforeCorrect: follows(card, correct),
        heading: document.getElementById('leech-review-title')?.textContent
      };
    });
    expect(placement).toEqual({
      insideDashboard: true,
      afterHero: true,
      beforeCorrect: true,
      heading: 'Leech Reviews'
    });

    await expect(page.locator('#dash-due-count')).toHaveText('2');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('1');
    await expect(page.locator('#dash-leech-total')).toHaveText('1 suspended leech total');
    await expect(page.locator('#dash-leech-due-label')).toHaveText('due now');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeEnabled();
    await expect(leechBtn).toContainText('Start Leech Reviews (1)');

    const dueLeeches = await page.evaluate(() => window.__KANIPLUS_TEST__.getDueLeechItems()
      .map((it) => ({ subjectId: it.subjectId, assignmentId: it.assignmentId })));
    expect(dueLeeches).toEqual([{ subjectId: 2001, assignmentId: 5001 }]);

    // Normal reviews exclude the suspended leech.
    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    const normalDraft = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        subjectIds: state.activeDraft.queue.map((e) => e.item.subjectId).sort((a, b) => a - b),
        sessionKind: state.activeDraft.sessionKind
      };
    });
    expect(normalDraft).toEqual({ subjectIds: [1001, 3001], sessionKind: undefined });
  });

  test('suspended leech that WaniKani no longer reports due is in neither due lane but stays suspended', async ({ page }) => {
    const tracker = await setupLive(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await waitForLeechSuspended(page, 2001);
    await expect(page.locator('#dash-leech-due-count')).toHaveText('1');
    await expect(page.locator('#dash-due-count')).toHaveText('2');

    // Server now only reports 3001 due; 2001 is suspended and no longer due.
    tracker.dueAssignments = BASE_ASSIGNMENTS.filter((a) => a.data.subject_id === 3001);
    await page.locator('#btn-header-sync').click();

    await expect(page.locator('#dash-due-count')).toHaveText('1');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-total')).toHaveText('1 suspended leech total · 1 not due yet');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeDisabled();
    await expect(leechBtn).toHaveText('No Due Leeches');

    const afterSync = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        suspended: state.leeches['2001']?.suspended,
        dueLeeches: window.__KANIPLUS_TEST__.getDueLeechItems().length,
        dueSubjects: state.dueItems.map((d) => d.subjectId).sort((a, b) => a - b)
      };
    });
    expect(afterSync).toEqual({ suspended: true, dueLeeches: 0, dueSubjects: [3001] });
  });

  test('paired leech session queues only due leeches, posts a normal review, and keeps the item suspended', async ({ page }) => {
    const tracker = await setupLive(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await waitForLeechSuspended(page, 2001);

    await page.locator('#btn-start-leech-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });

    const draft = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        mode: state.activeDraft.mode,
        sessionKind: state.activeDraft.sessionKind,
        pairedMode: state.activeDraft.pairedMode,
        subjectIds: state.activeDraft.queue.map((e) => e.item.subjectId),
        cardSubjectId: state.currentCard?.item.subjectId,
        cardAssignmentId: state.currentCard?.item.assignmentId,
        cardStep: state.currentCard?.step
      };
    });
    expect(draft).toEqual({
      mode: 'review',
      sessionKind: 'leech',
      pairedMode: true,
      subjectIds: [2001],
      cardSubjectId: 2001,
      cardAssignmentId: 5001,
      cardStep: 'meaning'
    });

    await completeCurrentSession(page);

    await expect(page.locator('#summary-title')).toHaveText('Leech Review Complete!');
    await expect(page.locator('#summary-sub')).toContainText('remain suspended');
    await expect(page.locator('#sum-done')).toHaveText('1');
    await expect(page.locator('#sum-synced')).toHaveText('1');
    expect(tracker.reviewPosts).toEqual([
      {
        review: {
          assignment_id: 5001,
          incorrect_meaning_answers: 0,
          incorrect_reading_answers: 0
        }
      }
    ]);

    const leeches = await getLeechState(page);
    expect(leeches['2001'].suspended).toBe(true);
    expect(leeches['2001'].lifetimeIncorrect).toBe(9);

    await page.locator('#btn-summary-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#dash-due-count')).toHaveText('2');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-total')).toHaveText('1 suspended leech total · 1 not due yet');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeDisabled();
    await expect(leechBtn).toHaveText('No Due Leeches');
  });

  test('standard mode leech session uses the same review runner and keeps the item suspended', async ({ page }) => {
    const tracker = await setupLive(page, {
      statsById: { 2001: { m: 5, r: 4 } },
      config: { pairedMode: false }
    });
    await waitForLeechSuspended(page, 2001);

    await page.locator('#btn-start-leech-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });

    const draft = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        pairedMode: state.activeDraft.pairedMode,
        sessionKind: state.activeDraft.sessionKind,
        subjectIds: state.activeDraft.queue.map((e) => e.item.subjectId)
      };
    });
    expect(draft).toEqual({ pairedMode: false, sessionKind: 'leech', subjectIds: [2001] });

    await completeCurrentSession(page);

    await expect(page.locator('#summary-title')).toHaveText('Leech Review Complete!');
    await expect(page.locator('#sum-done')).toHaveText('1');
    expect(tracker.reviewPosts).toHaveLength(1);
    expect(tracker.reviewPosts[0].review.assignment_id).toBe(5001);
    expect((await getLeechState(page))['2001'].suspended).toBe(true);
  });

  test('Relearn removes the item from the leech lane and returns it to normal reviews', async ({ page }) => {
    await setupLive(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await waitForLeechSuspended(page, 2001);

    await page.evaluate(() => {
      window.__KANIPLUS_TEST__.restoreLeechItem(2001, { resetBaseline: true });
      window.__KANIPLUS_TEST__.renderDashboard();
    });

    const leeches = await getLeechState(page);
    expect(leeches['2001'].suspended).toBe(false);
    expect(leeches['2001'].baselineIncorrect).toBe(9);

    await expect(page.locator('#dash-due-count')).toHaveText('3');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-total')).toHaveText('No suspended leeches');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeDisabled();
    await expect(leechBtn).toHaveText('No Due Leeches');

    await page.locator('#btn-start-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    const normalSubjects = await page.evaluate(() => window.__KANIPLUS_TEST__.getState()
      .activeDraft.queue.map((e) => e.item.subjectId).sort((a, b) => a - b));
    expect(normalSubjects).toEqual([1001, 2001, 3001]);
  });

  test('leech draft survives settings changes and sync while due, then prunes when no longer due', async ({ page }) => {
    const tracker = await setupLive(page, { statsById: { 2001: { m: 5, r: 4 } } });
    await waitForLeechSuspended(page, 2001);

    await page.locator('#btn-start-leech-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    const resumeBanner = page.locator('#resume-banner');
    await expect(resumeBanner).toBeVisible();
    await expect(page.locator('#resume-meta')).toHaveText('1 leech item remaining in Leech Review');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('wk_paired_draft_v106');
      if (!raw) return false;
      try {
        return JSON.parse(raw).sessionKind === 'leech';
      } catch (e) {
        return false;
      }
    });

    // Lowering the threshold re-runs leech evaluation, but must not prune a leech draft's suspended queue.
    await changeLeechThreshold(page, 3);
    const afterThreshold = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        sessionKind: state.activeDraft?.sessionKind,
        subjectIds: state.activeDraft?.queue.map((e) => e.item.subjectId) || []
      };
    });
    expect(afterThreshold).toEqual({ sessionKind: 'leech', subjectIds: [2001] });

    // Reload restores the leech draft and the resume banner even in paired mode.
    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const state = window.__KANIPLUS_TEST__?.getState();
      return Boolean(state && state.activeDraft && state.activeDraft.sessionKind === 'leech');
    });
    await expect(page.locator('#resume-banner')).toBeVisible();
    await expect(page.locator('#resume-meta')).toHaveText('1 leech item remaining in Leech Review');
    await page.locator('#btn-resume-session').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    await expect(page.locator('#runner-char')).toHaveText('欠');
    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    // Sync while the leech is still due keeps the leech draft item.
    tracker.dueAssignments = BASE_ASSIGNMENTS.filter((a) => a.data.subject_id !== 3001);
    await page.locator('#btn-header-sync').click();
    await expect(page.locator('#dash-due-count')).toHaveText('1');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('1');
    const afterStillDueSync = await page.evaluate(() => {
      const state = window.__KANIPLUS_TEST__.getState();
      return {
        sessionKind: state.activeDraft?.sessionKind,
        subjectIds: state.activeDraft?.queue.map((e) => e.item.subjectId) || []
      };
    });
    expect(afterStillDueSync).toEqual({ sessionKind: 'leech', subjectIds: [2001] });

    // Sync after the leech is no longer due prunes the leech draft (leech itself stays suspended).
    tracker.dueAssignments = [];
    await page.locator('#btn-header-sync').click();
    await expect(page.locator('#dash-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect.poll(async () => page.evaluate(() => window.__KANIPLUS_TEST__.getState().activeDraft)).toBeNull();
    await expect(page.locator('#dash-leech-total')).toHaveText('1 suspended leech total · 1 not due yet');
    expect((await getLeechState(page))['2001'].suspended).toBe(true);
  });

  test('demo mode disables the leech session and explains it is live-only', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
    await page.locator('#btn-onboard-demo').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-due-label')).toHaveText('live only');
    await expect(page.locator('#dash-leech-total')).toHaveText('Connect live WaniKani to review suspended leeches');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeDisabled();
    await expect(leechBtn).toHaveText('Live Mode Only');
  });

  test('live mode with no suspended leeches shows the empty disabled state', async ({ page }) => {
    await setupLive(page);
    await expect(page.locator('#dash-due-count')).toHaveText('3');
    await expect(page.locator('#dash-leech-due-count')).toHaveText('0');
    await expect(page.locator('#dash-leech-total')).toHaveText('No suspended leeches');
    const leechBtn = page.locator('#btn-start-leech-reviews');
    await expect(leechBtn).toBeDisabled();
    await expect(leechBtn).toHaveText('No Due Leeches');
  });

  test('leech card mirrors Review Ordering pill and has an independent ephemeral Wrap-Up Session Cap', async ({ page }) => {
    // Build 12 subjects/assignments/stats all suspended as due leeches (SRS stages 4 down to 1)
    const manySubjects = [];
    const manyAssignments = [];
    const statsById = {};
    for (let i = 0; i < 12; i++) {
      const sid = 6000 + i;
      const aid = 7000 + i;
      const st = i < 2 ? 4 : 2;
      manySubjects.push({
        id: sid,
        object: 'radical',
        data: {
          level: 1 + (i % 5),
          lesson_position: i + 1,
          characters: String.fromCodePoint(0x4e00 + i),
          meanings: [{ meaning: `Rad${i}`, primary: true, accepted_answer: true }],
          meaning_mnemonic: 'm'
        }
      });
      manyAssignments.push({
        id: aid,
        object: 'assignment',
        data: {
          subject_id: sid,
          subject_type: 'radical',
          srs_stage: st,
          started_at: '2026-12-01T00:00:00.000Z',
          available_at: '2026-12-10T00:00:00.000Z',
          passed_at: null
        }
      });
      statsById[sid] = { m: 10, r: 0 };
    }

    const install = buildMockWkRoutes({
      subjects: manySubjects,
      assignments: manyAssignments,
      onRequest: async (route, url) => {
        if (url.pathname === '/v2/review_statistics') {
          const idsRaw = url.searchParams.get('subject_ids');
          if (!idsRaw) return false;
          const ids = idsRaw.split(',').filter(Boolean).map(Number);
          const data = ids.filter((id) => statsById[id]).map((id) => ({
            id: 9000 + id,
            object: 'review_statistic',
            data: { subject_id: id, meaning_incorrect: 10, reading_incorrect: 0, meaning_correct: 2, reading_correct: 0, percentage_correct: 17, hidden: false }
          }));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data }) });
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
        dryRun: false,
        statsEndpointUrl: '',
        leechControlEnabled: true,
        leechThreshold: 8
      }));
    });

    await page.goto('/index.html');
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });

    await expect(page.locator('#dash-leech-due-count')).toHaveText('12');
    await expect(page.locator('#dash-leech-rev-mode')).toHaveText('Paired: Meaning → Reading');
    await expect(page.locator('#dash-leech-order-label')).toHaveText('Order: Shuffled');
    await expect(page.locator('#leech-cap-grid .cap-btn[data-cap="all"]')).toHaveClass(/active/);
    const orderPillColor = await page.locator('#btn-dash-leech-order').evaluate((el) => getComputedStyle(el).color);
    expect(orderPillColor).toBe('rgb(120, 53, 15)');

    // Clicking leech order pill opens Settings and syncs with Review Ordering changes
    await page.locator('#btn-dash-leech-order').click();
    await page.locator('#setting-review-order').selectOption('lower_srs_first');
    await page.locator('#btn-close-modal').click();
    await expect(page.locator('#dash-leech-order-label')).toHaveText('Order: Lower SRS Stages First');
    await expect(page.locator('#dash-review-order-label')).toHaveText('Order: Lower SRS Stages First');

    // Selecting 10 on Leech Reviews does not affect Paired Reviews cap and is not persisted
    await page.locator('#leech-cap-grid .cap-btn[data-cap="10"]').click();
    await expect(page.locator('#leech-cap-grid .cap-btn[data-cap="10"]')).toHaveClass(/active/);
    await expect(page.locator('#cap-grid .cap-btn[data-cap="all"]')).toHaveClass(/active/);
    await expect(page.locator('#btn-start-leech-reviews')).toHaveText('Start Leech Reviews (10 of 12) →');
    const storedLeechCap = await page.evaluate(() => JSON.parse(localStorage.getItem('wk_paired_cfg_v106') || '{}').leechWrapCap);
    expect(storedLeechCap).toBeUndefined();

    // Starting Leech Reviews slices after ordering (all 10 SRS=2 items first) and resets cap to All
    await page.locator('#btn-start-leech-reviews').click();
    await page.locator('#view-runner').waitFor({ state: 'visible' });
    const stages = await page.evaluate(() => window.__KANIPLUS_TEST__.getState().activeDraft.queue.map((q) => q.item.srsStage));
    expect(stages.length).toBe(10);
    expect(stages.every((s) => s === 2)).toBe(true);

    await page.locator('#btn-runner-home').click();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#leech-cap-grid .cap-btn[data-cap="all"]')).toHaveClass(/active/);

    // Non-persistence across reload
    await page.locator('#leech-cap-grid .cap-btn[data-cap="25"]').click();
    await page.reload();
    await page.locator('#view-dashboard').waitFor({ state: 'visible' });
    await expect(page.locator('#leech-cap-grid .cap-btn[data-cap="all"]')).toHaveClass(/active/);
  });
});
