const { test, expect } = require('@playwright/test');
const { openDemoAndStartReviews, advanceUntilStep } = require('./helpers');

test.describe('Romaji-to-Hiragana IME (including Android/Samsung composition echo)', () => {
  test.beforeEach(async ({ page }) => {
    await openDemoAndStartReviews(page);
    await advanceUntilStep(page, 'reading');
  });

  async function fireComp(page, val, inputType = 'insertCompositionText') {
    await page.evaluate(({ v, t }) => {
      const inp = document.getElementById('answer-input');
      inp.value = v;
      try { inp.setSelectionRange(v.length, v.length); } catch (_) {}
      let ev;
      try {
        ev = new InputEvent('input', { bubbles: true, inputType: t, isComposing: t === 'insertCompositionText' });
      } catch (_) {
        ev = new Event('input', { bubbles: true });
      }
      inp.dispatchEvent(ev);
    }, { v: val, t: inputType });
  }

  test('converts standard romaji, digraphs, 4-char sequences, and katakana via real app code', async ({ page }) => {
    const results = await page.evaluate(() => {
      const api = window.__KANIPLUS_TEST__;
      return {
        ketten: api.convertRomajiToHiragana('ketten', true),
        gakkou: api.convertRomajiToHiragana('gakkou', true),
        kitte: api.convertRomajiToHiragana('kitte', true),
        chichyuukai: api.convertRomajiToHiragana('chichyuukai', true),
        matcha: api.convertRomajiToHiragana('matcha', true),
        zasshi: api.convertRomajiToHiragana('zasshi', true),
        honLive: api.convertRomajiToHiragana('hon', false),
        honSubmit: api.convertRomajiToHiragana('hon', true),
        kata: api.convertRomajiToHiragana('サキマワリ', true)
      };
    });

    expect(results).toEqual({
      ketten: 'けってん',
      gakkou: 'がっこう',
      kitte: 'きって',
      chichyuukai: 'ちちゅうかい',
      matcha: 'まっちゃ',
      zasshi: 'ざっし',
      honLive: 'ほn',
      honSubmit: 'ほん',
      kata: 'さきまわり'
    });
  });

  test('regression: ketten under normal Android insertCompositionText produces けってn (never けっえn)', async ({ page }) => {
    const inp = page.locator('#answer-input');
    await page.evaluate(() => {
      const el = document.getElementById('answer-input');
      el.value = '';
      window.__KANIPLUS_TEST__.resetImeState();
      el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    for (const ch of 'ketten') {
      const cur = await inp.inputValue();
      await fireComp(page, cur + ch);
    }
    expect(await inp.inputValue()).toBe('けってn');

    await page.evaluate(() => {
      document.getElementById('answer-input').dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(await inp.inputValue()).toBe('けってn');
  });

  test('handles double-consonant words under full Samsung stale-buffer echoes', async ({ page }) => {
    const cases = [
      {
        label: 'ketten (stale echo)',
        steps: ['k', 'ke', 'けt', 'けtt', 'けっtte', 'けってtten'],
        expected: 'けってn'
      },
      {
        label: 'gakkou (stale echo)',
        steps: ['g', 'ga', 'がk', 'がkk', 'がっkko', 'がっこkkou'],
        expected: 'がっこう'
      },
      {
        label: 'zasshi (normal Android)',
        steps: ['z', 'za', 'ざs', 'ざss', 'ざっsh', 'ざっshi'],
        expected: 'ざっし'
      },
      {
        label: 'icchi (normal Android)',
        steps: ['i', 'いc', 'いcc', 'いっch', 'いっchi'],
        expected: 'いっち'
      },
      {
        label: 'happyou (normal Android)',
        steps: ['h', 'ha', 'はp', 'はpp', 'はっpy', 'はっpyo', 'はっぴょu'],
        expected: 'はっぴょう'
      }
    ];

    for (const tc of cases) {
      await page.evaluate(() => {
        const el = document.getElementById('answer-input');
        el.value = '';
        window.__KANIPLUS_TEST__.resetImeState();
        el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      });
      for (const s of tc.steps) {
        await fireComp(page, s);
      }
      expect(await page.locator('#answer-input').inputValue(), tc.label).toBe(tc.expected);
    }
  });

  test('deduplicates chichyuukai Samsung echo and handles backspace during echo', async ({ page }) => {
    await page.evaluate(() => {
      const el = document.getElementById('answer-input');
      el.value = '';
      window.__KANIPLUS_TEST__.resetImeState();
      el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });

    await fireComp(page, 'chi');
    expect(await page.locator('#answer-input').inputValue()).toBe('ち');
    await fireComp(page, 'ちchic');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちc');
    await fireComp(page, 'ちchich');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちch');
    // Backspace during active Samsung echo
    await fireComp(page, 'ちchic');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちc');
    await fireComp(page, 'ちchich');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちch');
    await fireComp(page, 'ちchichu');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちちゅ');
    await fireComp(page, 'ちちゅchichuu');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちちゅう');
    await fireComp(page, 'ちちゅうchichuukai');
    expect(await page.locator('#answer-input').inputValue()).toBe('ちちゅうかい');
  });

  test('locks submitted answer without using readOnly (prevents Android IME flicker)', async ({ page }) => {
    const inp = page.locator('#answer-input');
    await inp.fill('あああ');
    await inp.press('Enter');
    expect(await inp.getAttribute('readonly')).toBeNull();
    const state = await page.evaluate(() => window.__KANIPLUS_TEST__.getState());
    expect(state.answerState).toBe('incorrect');
  });
});
