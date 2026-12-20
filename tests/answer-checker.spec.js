const { test, expect } = require('@playwright/test');
const { openDemoAndStartReviews, advanceUntilStep } = require('./helpers');

test.describe('WaniKani Answer Checker Warnings, Eye-Only Protection & Accordions', () => {
  test('gradeReading matches WaniKani warning/shake rules using real app logic', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));

    const out = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const kanji = {
        subjectId: 1,
        object: 'kanji',
        readings: [
          { reading: 'すい', type: 'onyomi', primary: true, accepted: true },
          { reading: 'みず', type: 'kunyomi', primary: false, accepted: false }
        ]
      };
      const kanjiKun = {
        subjectId: 2,
        object: 'kanji',
        readings: [
          { reading: 'たけ', type: 'kunyomi', primary: true, accepted: true },
          { reading: 'ちく', type: 'onyomi', primary: false, accepted: false }
        ]
      };
      const kanjiNanori = {
        subjectId: 3,
        object: 'kanji',
        readings: [
          { reading: 'あきら', type: 'nanori', primary: true, accepted: true },
          { reading: 'めい', type: 'onyomi', primary: false, accepted: false }
        ]
      };
      const vocab = {
        subjectId: 4,
        object: 'vocabulary',
        readings: [
          { reading: 'ほんやく', type: 'reading', primary: true, accepted: true },
          { reading: 'あやまり', type: 'reading', primary: false, accepted: false }
        ]
      };
      const bigSmall = {
        subjectId: 5,
        object: 'vocabulary',
        readings: [{ reading: 'びょういん', type: 'reading', primary: true, accepted: true }]
      };

      return {
        wrongKunForOn: api.gradeReading('みず', kanji),
        wrongOnForKun: api.gradeReading('ちく', kanjiKun),
        wrongOnForNanori: api.gradeReading('めい', kanjiNanori),
        vocabWrongNoShake: api.gradeReading('あやまり', vocab),
        forgotNN: api.gradeReading('ほにゃく', vocab),
        kanjiInReading: api.gradeReading('水', kanji),
        leftoverAscii: api.gradeReading('su1', kanji),
        bigSmallIncorrect: api.gradeReading('びよういん', bigSmall)
      };
    });

    expect(out.wrongKunForOn.status).toBe('shake');
    expect(out.wrongKunForOn.msg).toContain("on'yomi");
    expect(out.wrongOnForKun.status).toBe('shake');
    expect(out.wrongOnForKun.msg).toContain("kun'yomi");
    expect(out.wrongOnForNanori.status).toBe('shake');
    expect(out.wrongOnForNanori.msg).toContain('nanori');
    expect(out.vocabWrongNoShake.status).toBe('incorrect');
    expect(out.forgotNN.status).toBe('shake');
    expect(out.forgotNN.msg).toContain("nn");
    expect(out.kanjiInReading.status).toBe('shake');
    expect(out.kanjiInReading.msg).toContain('not kanji');
    expect(out.leftoverAscii.status).toBe('shake');
    expect(out.bigSmallIncorrect.status).toBe('incorrect');
  });

  test('gradeMeaning enforces auxiliaryMeanings whitelist/blacklist, verb "to ", kana/romaji shakes', async ({ page }) => {
    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.__KANIPLUS_TEST__));

    const out = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      const parsed = api.parseApiSubject({
        id: 777,
        object: 'vocabulary',
        data: {
          level: 1,
          characters: '食べる',
          meanings: [{ meaning: 'To Eat', primary: true, accepted_answer: true }],
          auxiliary_meanings: [
            { meaning: 'Consume', type: 'whitelist' },
            { meaning: 'Drink', type: 'blacklist' }
          ],
          readings: [{ reading: 'たべる', type: 'reading', primary: true, accepted_answer: true }],
          parts_of_speech: ['ichidan verb', 'transitive verb']
        }
      });
      const sushi = {
        subjectId: 888,
        object: 'vocabulary',
        meanings: [{ meaning: 'Sushi', primary: true, accepted: true }],
        readings: [{ reading: 'すし', type: 'reading', primary: true, accepted: true }],
        auxiliaryMeanings: [],
        partsOfSpeech: ['noun']
      };
      return {
        parsedAuxCount: parsed.auxiliaryMeanings.length,
        whitelistOk: api.gradeMeaning('consume', parsed),
        blacklistNoTypo: api.gradeMeaning('drink', parsed),
        missingTo: api.gradeMeaning('eat', parsed),
        kanaShake: api.gradeMeaning('たべる', parsed),
        romajiReadingShake: api.gradeMeaning('taberu', parsed),
        loanwordAccepted: api.gradeMeaning('sushi', sushi),
        minorTypo: api.gradeMeaning('consmue', parsed)
      };
    });

    expect(out.parsedAuxCount).toBe(2);
    expect(out.whitelistOk.status).toBe('correct');
    expect(out.blacklistNoTypo.status).toBe('incorrect');
    expect(out.missingTo.status).toBe('shake');
    expect(out.missingTo.msg).toContain("'to'");
    expect(out.kanaShake.status).toBe('shake');
    expect(out.kanaShake.msg).toContain('English');
    expect(out.romajiReadingShake.status).toBe('shake');
    expect(out.romajiReadingShake.msg).toContain('reading');
    expect(out.loanwordAccepted.status).toBe('correct');
    expect(out.minorTypo.status).toBe('correct');
    expect(out.minorTypo.msg).toContain('bit off');
  });

  test('UI shakes with warning banner, clears warning when typing resumes, and focuses Item Info accordion', async ({ page }) => {
    await openDemoAndStartReviews(page);
    await advanceUntilStep(page, 'meaning');

    const inp = page.locator('#answer-input');
    const fb = page.locator('#runner-feedback');
    await inp.fill('あいう');
    await inp.press('Enter');
    await expect(fb).toContainText('English');

    await inp.fill('w');
    await expect(fb).toHaveText('');

    // Trigger Eye-Only incorrect answer and verify zero spoilers before opening Eye
    await inp.fill('totallywrongmeaning');
    await inp.press('Enter');
    await expect(page.locator('#answer-form')).toHaveClass(/incorrect/);
    await expect(page.locator('#btn-tb-audio')).toBeDisabled();
    await expect(page.locator('#drawer-info')).toHaveClass(/hidden/);

    // Open Item Info and verify only active step accordion is expanded
    await page.locator('#btn-tb-info').click();
    await expect(page.locator('#drawer-info')).not.toHaveClass(/hidden/);
    const meaningAcc = page.locator('#drawer-info .info-acc[data-section="meaning"]');
    const readingAcc = page.locator('#drawer-info .info-acc[data-section="reading"]');
    await expect(meaningAcc).not.toHaveClass(/collapsed/);
    if (await readingAcc.count()) {
      await expect(readingAcc).toHaveClass(/collapsed/);
    }

    // Show All expands all sections and toggles label to Focus
    const toggleAll = page.locator('#btn-info-toggle-all');
    await expect(toggleAll).toHaveText('Show All');
    await toggleAll.click();
    await expect(toggleAll).toHaveText('Focus');
    if (await readingAcc.count()) {
      await expect(readingAcc).not.toHaveClass(/collapsed/);
    }
  });
});
