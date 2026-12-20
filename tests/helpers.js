async function openDemoAndStartReviews(page) {
  await page.goto('/index.html');
  await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));
  await page.locator('#btn-onboard-demo').click();
  await page.locator('#view-dashboard').waitFor({ state: 'visible' });
  await page.locator('#btn-start-reviews').click();
  await page.locator('#view-runner').waitFor({ state: 'visible' });
}

async function advanceUntilStep(page, targetStep, maxSteps = 20) {
  for (let i = 0; i < maxSteps; i++) {
    const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    if (state.currentCard && state.currentCard.step === targetStep) {
      return state.currentCard;
    }
    const inp = page.locator('#answer-input');
    const card = state.currentCard;
    if (!card) throw new Error('No current card available');
    if (card.step === 'meaning') {
      const m = card.item.meanings.find((x) => x.accepted !== false) || card.item.meanings[0];
      await inp.fill(m.meaning);
    } else {
      const r = card.item.readings.find((x) => x.accepted !== false) || card.item.readings[0];
      await inp.fill(r.reading);
    }
    await inp.press('Enter');
    await inp.press('Enter');
  }
  throw new Error(`Could not reach step "${targetStep}" within ${maxSteps} cards`);
}

function buildMockWkRoutes(overrides = {}) {
  const user = overrides.user || {
    username: 'tester',
    level: 5,
    current_vacation_started_at: null,
    subscription: { active: true, type: 'paid', max_level_granted: 60 }
  };

  const subjects = overrides.subjects || [
    {
      id: 1001,
      object: 'radical',
      data: {
        level: 5,
        lesson_position: 1,
        characters: '竹',
        meanings: [{ meaning: 'Bamboo', primary: true, accepted_answer: true }],
        meaning_mnemonic: 'Two stalks of <radical>bamboo</radical>.'
      }
    },
    {
      id: 2001,
      object: 'kanji',
      data: {
        level: 5,
        lesson_position: 2,
        characters: '欠',
        meanings: [{ meaning: 'Lack', primary: true, accepted_answer: true }],
        auxiliary_meanings: [
          { meaning: 'Missing', type: 'whitelist' },
          { meaning: 'Broken', type: 'blacklist' }
        ],
        readings: [
          { reading: 'けつ', type: 'onyomi', primary: true, accepted_answer: true },
          { reading: 'か', type: 'kunyomi', primary: false, accepted_answer: false }
        ],
        meaning_mnemonic: 'A wide open mouth shows a <kanji>lack</kanji>.',
        reading_mnemonic: 'You lack a <reading>けつ</reading>.'
      }
    },
    {
      id: 3001,
      object: 'vocabulary',
      data: {
        level: 5,
        lesson_position: 3,
        characters: '欠点',
        meanings: [{ meaning: 'Shortcoming', primary: true, accepted_answer: true }],
        parts_of_speech: ['noun'],
        readings: [{ reading: 'けってん', type: 'reading', primary: true, accepted_answer: true }],
        meaning_mnemonic: 'A <kanji>lack</kanji> of <kanji>point</kanji>s is a <vocabulary>shortcoming</vocabulary>.',
        reading_mnemonic: 'Read as <reading>けってん</reading>.'
      }
    }
  ];

  const assignments = overrides.assignments || [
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

  return async function installRoutes(page) {
    await page.route('https://api.wanikani.com/v2/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      const method = req.method();

      if (overrides.onRequest) {
        const custom = await overrides.onRequest(route, url, method, req);
        if (custom === true) return;
      }

      if (path === '/v2/user') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: user }) });
      }
      if (path === '/v2/summary') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            data: {
              lessons: [{ available_at: '2026-12-10T00:00:00.000Z', subject_ids: [1001] }],
              reviews: [{ available_at: '2026-12-10T00:00:00.000Z', subject_ids: [2001, 3001] }]
            }
          })
        });
      }
      if (path === '/v2/assignments') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data: assignments })
        });
      }
      if (path === '/v2/subjects') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data: subjects })
        });
      }
      if (path === '/v2/study_materials') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data: [] })
        });
      }
      if (path === '/v2/reviews' && method === 'POST') {
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 999 }) });
      }
      if (path.startsWith('/v2/assignments/') && path.endsWith('/start') && method === 'PUT') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 5003 }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ object: 'collection', pages: { next_url: null }, data: [] }) });
    });
  };
}

module.exports = {
  openDemoAndStartReviews,
  advanceUntilStep,
  buildMockWkRoutes
};
