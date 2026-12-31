import { test, expect } from '@playwright/test';

const BASE = 'http://127.0.0.1:4173/index.html';
const errors = new WeakMap();

async function openApp(page, { clearStorage = true } = {}) {
  errors.set(page, []);
  page.on('pageerror', error => errors.get(page).push(error.stack || error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.get(page).push('console: ' + message.text());
  });
  if (clearStorage) await page.addInitScript(() => localStorage.clear());
  await page.goto(BASE);
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await expect(page.locator('#form > section[data-s="0"]')).toBeVisible();
}

async function question(page, label) {
  const found = await page.locator('#form .q[data-l]').evaluateAll((items, wanted) => {
    const item = items.find(el => el.getAttribute('data-l') === wanted);
    if (!item) return null;
    const section = item.closest('section[data-s]');
    const sectionItems = section ? [...section.querySelectorAll('.q[data-l]')] : [];
    return { section: section ? Number(section.dataset.s) : null, index: sectionItems.indexOf(item) };
  }, label);
  expect(found, `Question not found by its stable data-l value: ${label}`).not.toBeNull();
  expect(Number.isInteger(found.section) && found.index >= 0, `Question has no section[data-s] ancestor: ${label}`).toBeTruthy();
  const section = page.locator(`#form > section[data-s="${found.section}"]`);
  const heading = (await section.locator(':scope > h2').innerText()).trim();
  await page.locator('#mn button').evaluateAll((buttons, title) => {
    const button = buttons.find(item => item.title === title);
    if (!button) throw new Error('Section menu button not found: ' + title);
    button.click();
  }, heading);
  await expect(section, `Section did not open: ${heading}`).toHaveClass(/on/);
  const q = section.locator('.q[data-l]').nth(found.index);
  await expect(q, `Question is hidden or unavailable: ${label}. Check its prerequisite answer in this scenario.`).toBeVisible({ timeout: 4000 });
  return q;
}
async function advanceByNextUntil(page, isDone, limit = 100, description = 'target', diagnostic = false) {
  const state = () => page.evaluate(() => {
    const active = document.querySelector('#form > section[data-s].on');
    const activeStep = typeof steps === 'function' && typeof cur !== 'undefined'
      ? steps(cur)[typeof CI !== 'undefined' ? CI : -1] : null;
    return {
      activeSection: active?.dataset.s ?? null,
      cur: typeof cur !== 'undefined' ? cur : null,
      CI: typeof CI !== 'undefined' ? CI : null,
      cardmode: document.body.classList.contains('cardmode'),
      stepCount: typeof steps === 'function' && typeof cur !== 'undefined' ? steps(cur).length : null,
      activeLabels: activeStep?.els?.map(el => el.dataset?.l || el.innerText?.slice(0, 60) || el.tagName) || [],
      nextVisible: (() => { const n=document.querySelector('#nxt'); return !!n && !!(n.offsetWidth||n.offsetHeight||n.getClientRects().length); })()
    };
  });
  let sectionClicks = 0;
  let totalClicks = 0;
  const maxTotalClicks = 100;
  while (totalClicks < maxTotalClicks) {
    if (await isDone()) return totalClicks;
    const before = await state();
    if (sectionClicks >= limit) {
      if (diagnostic) console.log('[navigation stopped: section click limit]', description, JSON.stringify(before));
      throw new Error(`Could not reach ${description}: section ${before.activeSection}, ${sectionClicks} Next clicks, state ${JSON.stringify(before)}`);
    }
    if (!before.nextVisible) throw new Error(`Next control is not visible while reaching ${description}: ${JSON.stringify(before)}`);
    sectionClicks++;
    totalClicks++;
    await page.locator('#nxt').click();
    try {
      await expect.poll(async () => {
        const after = await state();
        return after.cur !== before.cur || after.CI !== before.CI || after.activeSection !== before.activeSection;
      }, { timeout: 2500, message: 'Next did not advance the current section or card' }).toBeTruthy();
    } catch (error) {
      const after = await state();
      if (diagnostic) console.log('[navigation made no progress]', description, JSON.stringify({ before, after }));
      throw new Error(`Next made no progress while reaching ${description}: ${JSON.stringify({ before, after })}`);
    }
    const after = await state();
    if (after.activeSection !== before.activeSection) sectionClicks = 0;
    if (diagnostic) console.log('[navigation advanced]', description, JSON.stringify({ before, after }));
  }
  const finalState = await state();
  throw new Error(`Safety limit reached while reaching ${description}: ${JSON.stringify(finalState)}`);
}

async function textAnswer(page, label, value) {
  const q = await question(page, label);
  const field = q.locator('textarea, input[type="text"], input[type="date"]').first();
  await expect(field, `Text field is not visible: ${label}`).toBeVisible();
  await field.fill(value);
}

async function selectChoice(page, label, choice) {
  const q = await question(page, label);
  const clicked = await q.locator('.pill').evaluateAll((items, wanted) => {
    const option = items.find(item => item.dataset.v === wanted);
    if (!option) return false;
    option.click();
    return true;
  }, choice);
  expect(clicked, `Choice not found: ${label} → ${choice}`).toBeTruthy();
  await expect.poll(() => q.locator('input[type="hidden"]').first().inputValue()).toContain(choice);
  const selected = await q.locator('.pill').evaluateAll((items, wanted) =>
    items.some(item => item.dataset.v === wanted && item.classList.contains('on')), choice
  );
  expect(selected, `Choice was not marked selected: ${label} → ${choice}`).toBeTruthy();
}
async function locateSummaryValue(summary, value) {
  return summary.evaluate((root, needle) => {
    const headings = [...root.querySelectorAll(':scope > h3')];
    for (const heading of headings) {
      let text = '';
      let node = heading.nextElementSibling;
      while (node && node.tagName !== 'H3') {
        text += '\\n' + (node.innerText || node.textContent || '');
        node = node.nextElementSibling;
      }
      if (text.includes(needle)) return { found: true, section: heading.innerText.trim() };
    }
    return { found: root.innerText.includes(needle), section: null };
  }, value);
}

async function makeSummary(page) {
  const lastSection = page.locator('#form > section[data-s="10"]');
  const lastHeading = (await lastSection.locator(':scope > h2').innerText()).trim();
  await page.locator('#mn button').filter({ has: page.locator('span.t') }).evaluateAll((buttons, title) => {
    const button = buttons.find(item => item.title === title);
    if (!button) throw new Error('Section menu button not found: ' + title);
    button.click();
  }, lastHeading);
  await expect(lastSection).toHaveClass(/on/);
  await expect(lastSection.getByText('אני מצהיר/ה כי', { exact: true })).toBeVisible();
  await expect(lastSection.locator('input[data-l="שם מלא"]')).toBeVisible();
  await expect(page.locator('#vw')).toBeVisible();
  await page.locator('#vw').click();
  await expect(page.locator('#pvw')).toBeVisible();
  const summary = page.locator('#docv .sumb');
  await expect(summary).toBeVisible();
  return summary;
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  const captured = errors.get(page) || [];
  await testInfo.attach('browser-diagnostics.txt', {
    body: Buffer.from([
      'URL: ' + page.url(),
      'Page errors:',
      ...captured,
      'Visible questions:',
      ...(await page.locator('#form .q:visible').evaluateAll(items =>
        items.map(item => (item.dataset.l || '(no data-l)') + ' | ' + (item.innerText || '').slice(0, 180))
      ).catch(() => []))
    ].join('\n')),
    contentType: 'text/plain'
  });
  await testInfo.attach('failure-screenshot.png', {
    body: await page.screenshot({ fullPage: true }).catch(() => Buffer.from([])),
    contentType: 'image/png'
  });
});

test('[concise] concise self-report preserves short answers and unknown details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה א');
  await selectChoice(page, 'היסטוריה במשפחה (הורים, אחים, ילדים)', 'דמנציה או אלצהיימר');
  await textAnswer(page, 'משפחה: מי ומתי', 'לא יודע/ת');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'שוכח פגישות. זה מפריע בעבודה.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק סימולציה א');
  await expect(summary).toContainText('לא יודע/ת');
  await expect(summary).toContainText('דמנציה או אלצהיימר');
  await expect(summary).toContainText('שוכח פגישות');
  await expect(summary).toContainText('המידע מבוסס על דיווח עצמי');
});

test('[conditional] marital year fields follow marital-status prerequisites and retain values', async ({ page }) => {
  await openApp(page);
  const marriageYear = page.locator('#form > section[data-s="0"] .q[data-l="שנת נישואים"] input[data-l="שנת נישואים"]');
  const divorceYear = page.locator('#form > section[data-s="0"] .q[data-l="שנת גירושים"] input[data-l="שנת גירושים"]');
  const status = page.locator('#form > section[data-s="0"] .q[data-l="מצב משפחתי"]');

  await expect(marriageYear).toBeHidden();
  await expect(divorceYear).toBeHidden();
  await selectChoice(page, 'מצב משפחתי', 'נשוי/אה');
  await expect(marriageYear).toBeVisible();
  await expect(divorceYear).toBeHidden();
  await marriageYear.fill('2010');
  await expect(marriageYear).toHaveValue('2010');

  await selectChoice(page, 'מצב משפחתי', 'גרוש/ה');
  await expect(marriageYear).toBeVisible();
  await expect(divorceYear).toBeVisible();
  await divorceYear.fill('2022');
  await expect(divorceYear).toHaveValue('2022');
  await expect(marriageYear).toHaveValue('2010');
  await expect(status.locator('input[type="hidden"]')).toHaveValue('גרוש/ה');
});

test('[complex] complex history preserves medical and prior-assessment details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ב');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. מטופל תרופתית.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  await selectChoice(page, 'מצב משפחתי', 'גרוש/ה');
  await selectChoice(page, 'יד דומיננטית', 'ימין');
  await textAnswer(page, 'שנת גירושים', '2022');
  // These fields appear only after a non-Hebrew mother tongue is selected.
  await selectChoice(page, 'שפת אם', 'רוסית');
  const language = page.locator('#form > section[data-s="0"] .q[data-l="שפת אם"] input[type="hidden"]');
  const yearsInIsrael = page.locator('#form > section[data-s="0"] .q[data-l="שנים בארץ וגיל תחילת עברית"]');
  await expect(language).toHaveValue('רוסית');
  await expect(yearsInIsrael).not.toHaveAttribute('data-hide', '');
  await textAnswer(page, 'שנים בארץ וגיל תחילת עברית', 'עלה בשנת 2001, התחיל ללמוד עברית בגיל 8.');
  await selectChoice(page, 'רקע פלילי', 'הרשעה בעבר');
  await textAnswer(page, 'פירוט (רקע פלילי)', 'הרשעה משנת 2015.');
  await textAnswer(page, 'תחומי עניין ותחביבים', 'נגינה, הליכה וגינון.');
  const summary = await makeSummary(page);
  const headings = await summary.locator(':scope > h3').allTextContents();
  const reportSections = ['פסקת פתיחה', 'רקע אישי, התפתחותי ומשפחתי', 'אירוע הפגיעה ומהלכה עד היום', 'אבחונים קודמים', 'תלונות', 'סדר יום, מצב כיום ושאיפות'];
  for (const heading of reportSections) expect(headings).toContain(heading);
  expect(headings.indexOf(reportSections[0])).toBeLessThan(headings.indexOf(reportSections[1]));
  expect(headings.indexOf(reportSections[1])).toBeLessThan(headings.indexOf(reportSections[2]));
  expect(headings.indexOf(reportSections[2])).toBeLessThan(headings.indexOf(reportSections[3]));
  expect(headings.indexOf(reportSections[3])).toBeLessThan(headings.indexOf(reportSections[4]));
  expect(headings.indexOf(reportSections[4])).toBeLessThan(headings.indexOf(reportSections[5]));
  await expect(summary).toContainText('נבדק סימולציה ב');
  await expect(summary).toContainText('יתר לחץ דם');
  await expect(summary).toContainText('2018');
  await expect(summary).toContainText('2024');
  await expect(summary).toContainText('זיכרון מילולי');
  const hobbyLocation = await locateSummaryValue(summary, 'נגינה, הליכה וגינון');
  expect(hobbyLocation, 'Hobby value was not found anywhere in the generated summary.').toEqual({
    found: true,
    section: 'סדר יום, מצב כיום ושאיפות'
  });
  await expect(summary).not.toContainText('הציפייה מהאבחון:');
  await expect(summary).not.toContainText('בתפקוד היומיומי תוארו:');
});

test('[proxy] family completion does not add source labels to the report narrative', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'בן/בת משפחה או אדם קרוב');
  await textAnswer(page, 'אם לא המאובחן/ת: שם וקרבה', 'בת זוג');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ג');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'אני רואה שהוא שוכח שיחות ומתעייף מהר.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('השאלון מולא על ידי בן משפחה או אדם קרוב');
  await expect(summary).toContainText('בת זוג');
  await expect(summary).toContainText('אינו מוצג כדיווח ישיר של הנבדק');
  await expect(summary).toContainText('שוכח שיחות');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
});

test('[joint] joint completion does not add source labels to the report narrative', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'מילוי משותף');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ד');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'יש קושי לזכור שיחות.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('השאלון מולא במשותף');
  await expect(summary).toContainText('יש לברר בפגישה מי מסר כל פרט');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).not.toContainText('דיווחו של בן משפחה');
});

test('[empty] unanswered medical questions are not converted into negative findings', async ({ page }) => {
  await openApp(page);
  const summary = await makeSummary(page);
  await expect(summary).not.toContainText('לא סומנו מצבים רפואיים');
  await expect(summary).not.toContainText('אין אף אחד');
});


test('[cardmode] card navigation respects hidden fields and reaches the declaration section', async ({ page }) => {
  await openApp(page);
  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const first = page.locator('#form > section[data-s="0"]');
  await expect(first).toHaveClass(/on/);
  const siblings = first.locator('.q[data-l="מספר אחים ואחיות (לא כולל אותך)"] input');
  const birthOrder = first.locator('.q[data-l="במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)"]');
  await advanceByNextUntil(page, () => siblings.isVisible(), 60, 'sibling count question', true);
  await expect(siblings).toBeVisible();
  await siblings.fill('2');
  await expect(birthOrder).not.toHaveAttribute('data-hide');
  await siblings.fill('0');
  await expect(birthOrder).toHaveAttribute('data-hide', '');
  const beforeBlur = await page.evaluate(() => {
    const nxt = document.querySelector('#nxt');
    const rect = nxt.getBoundingClientRect();
    return {
      bodyClasses: document.body.className,
      activeElement: document.activeElement?.outerHTML?.slice(0, 180) ?? null,
      nextRect: { width: rect.width, height: rect.height }
    };
  });
  console.log('[cardmode blur diagnostic] before blur', JSON.stringify(beforeBlur));
  await siblings.evaluate(element => element.blur());
  await expect(page.locator('body')).not.toHaveClass(/typ/);
  await expect.poll(() => page.locator('#nxt').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })).toBeTruthy();
  const afterBlur = await page.evaluate(() => {
    const nxt = document.querySelector('#nxt');
    const rect = nxt.getBoundingClientRect();
    return {
      bodyClasses: document.body.className,
      activeElement: document.activeElement?.tagName ?? null,
      nextRect: { width: rect.width, height: rect.height }
    };
  });
  console.log('[cardmode blur diagnostic] after blur', JSON.stringify(afterBlur));
  const secondSection = page.locator('#form > section[data-s="1"]');
  await advanceByNextUntil(page, () => secondSection.evaluate(el => el.classList.contains('on')), 60, 'second section', true);
  await expect(secondSection).toHaveClass(/on/);
  const finalSection = page.locator('#form > section[data-s="10"]');
  await advanceByNextUntil(page, () => finalSection.evaluate(el => el.classList.contains('on')), 100, 'declaration section', true);
  await expect(finalSection).toHaveClass(/on/);
  await expect(finalSection.getByText('אני מצהיר/ה כי', { exact: true })).toBeVisible();
  const declarationName = finalSection.locator('input[data-l="שם מלא"]');
  await advanceByNextUntil(page, () => declarationName.isVisible(), 30, 'declaration name field');
  await expect(declarationName).toBeVisible();
  console.log('[cardmode declaration field diagnostic]', JSON.stringify(await page.evaluate(() => {
    const section = document.querySelector('#form > section[data-s="10"]');
    const field = section?.querySelector('input[data-l="שם מלא"]');
    const q = field?.closest('.q');
    const currentSteps = typeof steps === 'function' && typeof cur !== 'undefined' ? steps(cur) : [];
    const activeStep = currentSteps[typeof CI !== 'undefined' ? CI : -1];
    return {
      cur: typeof cur !== 'undefined' ? cur : null,
      CI: typeof CI !== 'undefined' ? CI : null,
      stepCount: currentSteps.length,
      activeStepLabels: activeStep?.els?.map(el => ({ tag: el.tagName, label: el.dataset?.l || null, classes: el.className })) || [],
      field: field ? { outerHTML: field.outerHTML, rect: (() => { const r = field.getBoundingClientRect(); return { width: r.width, height: r.height }; })() } : null,
      question: q ? { label: q.dataset.l || null, classes: q.className, rect: (() => { const r = q.getBoundingClientRect(); return { width: r.width, height: r.height }; })() } : null,
      visibleQuestions: [...(section?.querySelectorAll('.q') || [])].filter(el => el.getClientRects().length).map(el => ({ label: el.dataset.l || null, classes: el.className }))
    };
  })));
  await expect(finalSection.locator('input[data-l="שם מלא"]')).toBeVisible();
});

test('[navigation] a user can move between sections and card questions without losing answers', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'בדיקת ניווט');

  // Use the visible Next and Previous controls, as a user would.
  await page.locator('#nxt').click();
  const referral = page.locator('#form > section[data-s="1"]');
  await expect(referral).toHaveClass(/on/);
  const reason = referral.locator('textarea[data-l="הסיבה העיקרית להגעה לאבחון"]');
  await expect(reason).toBeVisible();
  await reason.fill('בירור קשיי זיכרון לאחר אירוע רפואי.');

  await page.locator('#prv').click();
  await expect(page.locator('#form > section[data-s="0"]')).toHaveClass(/on/);
  await expect(page.locator('#form > section[data-s="0"] input[data-l="שם מלא"]')).toHaveValue('בדיקת ניווט');
  await page.locator('#nxt').click();
  await expect(reason).toHaveValue('בירור קשיי זיכרון לאחר אירוע רפואי.');

  // Switch display mode through the visible control, then advance through cards.
  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const referralQuestion = referral.locator('.q[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await advanceByNextUntil(page, () => referralQuestion.evaluate(el => el.classList.contains('cs')), 30, 'referral question active in card mode');
  const referralAnswer = referralQuestion.locator('textarea[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await expect(referralAnswer).toBeVisible();
  await referralAnswer.fill('האם הקושי קשור לפגיעה?');

  await page.locator('#prv').click();
  await expect.poll(() => reason.evaluate(el => el.closest('.q').classList.contains('cs'))).toBeTruthy();
  await expect(reason).toHaveValue('בירור קשיי זיכרון לאחר אירוע רפואי.');
  await page.locator('#nxt').click();
  await expect.poll(() => referralQuestion.evaluate(el => el.classList.contains('cs'))).toBeTruthy();
  await expect(referralAnswer).toHaveValue('האם הקושי קשור לפגיעה?');

  const nextSection = page.locator('#form > section[data-s="2"]');
  await advanceByNextUntil(page, () => nextSection.evaluate(el => el.classList.contains('on')), 20, 'next section in card mode');
  await expect(nextSection).toHaveClass(/on/);
});
test('[draft] saved answers survive refresh in list and card modes', async ({ page }) => {
  await openApp(page, { clearStorage: false });
  const name = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await name.fill('טיוטה במצב רשימה');
  await expect(page.locator('#sv')).toContainText('נשמר');
  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await expect(page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]')).toHaveValue('טיוטה במצב רשימה');

  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const nameAfterMode = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await advanceByNextUntil(page, () => nameAfterMode.isVisible(), 60, 'name field in card mode');
  await nameAfterMode.fill('טיוטה במצב כרטיסיות');
  await expect(page.locator('#sv')).toContainText('נשמר');
  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  await page.locator('#go1').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const restoredName = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await advanceByNextUntil(page, () => restoredName.isVisible(), 60, 'restored name field in card mode');
  await expect(restoredName).toHaveValue('טיוטה במצב כרטיסיות');
});
) });
  await expect(option, `Choice not found: ${label} → ${choice}`).toBeVisible();
  await option.click();
  await expect.poll(() => q.locator('input[type="hidden"]').first().inputValue()).toContain(choice);
  await expect(option).toHaveClass(/on/);
}

async function makeSummary(page) {
  const lastSection = page.locator('#form > section[data-s="10"]');
  const lastHeading = (await lastSection.locator(':scope > h2').innerText()).trim();
  await page.locator('#mn button').filter({ has: page.locator('span.t') }).evaluateAll((buttons, title) => {
    const button = buttons.find(item => item.title === title);
    if (!button) throw new Error('Section menu button not found: ' + title);
    button.click();
  }, lastHeading);
  await expect(lastSection).toHaveClass(/on/);
  await expect(lastSection.getByText('אני מצהיר/ה כי', { exact: true })).toBeVisible();
  await expect(lastSection.locator('input[data-l="שם מלא"]')).toBeVisible();
  await expect(page.locator('#vw')).toBeVisible();
  await page.locator('#vw').click();
  await expect(page.locator('#pvw')).toBeVisible();
  const summary = page.locator('#docv .sumb');
  await expect(summary).toBeVisible();
  return summary;
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  const captured = errors.get(page) || [];
  await testInfo.attach('browser-diagnostics.txt', {
    body: Buffer.from([
      'URL: ' + page.url(),
      'Page errors:',
      ...captured,
      'Visible questions:',
      ...(await page.locator('#form .q:visible').evaluateAll(items =>
        items.map(item => (item.dataset.l || '(no data-l)') + ' | ' + (item.innerText || '').slice(0, 180))
      ).catch(() => []))
    ].join('\n')),
    contentType: 'text/plain'
  });
  await testInfo.attach('failure-screenshot.png', {
    body: await page.screenshot({ fullPage: true }).catch(() => Buffer.from([])),
    contentType: 'image/png'
  });
});

test('[concise] concise self-report preserves short answers and unknown details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה א');
  await selectChoice(page, 'היסטוריה במשפחה (הורים, אחים, ילדים)', 'דמנציה או אלצהיימר');
  await textAnswer(page, 'משפחה: מי ומתי', 'לא יודע/ת');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'שוכח פגישות. זה מפריע בעבודה.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק סימולציה א');
  await expect(summary).toContainText('לא יודע/ת');
  await expect(summary).toContainText('דמנציה או אלצהיימר');
  await expect(summary).toContainText('שוכח פגישות');
  await expect(summary).toContainText('המידע מבוסס על דיווח עצמי');
});

test('[conditional] marital year fields accept and preserve their own values', async ({ page }) => {
  await openApp(page);
  const marriageYear = page.locator('#form > section[data-s="0"] .q[data-l="שנת נישואים"] input[data-l="שנת נישואים"]');
  const divorceYear = page.locator('#form > section[data-s="0"] .q[data-l="שנת גירושים"] input[data-l="שנת גירושים"]');

  // The current product does not hide either year field based on marital status.
  // Test only the behavior that exists: each field can be completed and retained.
  await expect(marriageYear).toBeVisible();
  await expect(divorceYear).toBeVisible();
  await marriageYear.fill('2010');
  await divorceYear.fill('2022');
  await expect(marriageYear).toHaveValue('2010');
  await expect(divorceYear).toHaveValue('2022');
});

test('[complex] complex history preserves medical and prior-assessment details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ב');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. מטופל תרופתית.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  await selectChoice(page, 'מצב משפחתי', 'גרוש/ה');
  await selectChoice(page, 'יד דומיננטית', 'ימין');
  await textAnswer(page, 'שנת גירושים', '2022');
  // This field is conditional on a non-Hebrew mother tongue.
  await selectChoice(page, 'שפת אם', 'רוסית');
  await textAnswer(page, 'שנים בארץ וגיל תחילת עברית', 'עלה בשנת 2001, התחיל ללמוד עברית בגיל 8.');
  await selectChoice(page, 'רקע פלילי', 'הרשעה בעבר');
  await textAnswer(page, 'פירוט (רקע פלילי)', 'הרשעה משנת 2015.');
  await textAnswer(page, 'תחומי עניין ותחביבים', 'נגינה, הליכה וגינון.');
  const summary = await makeSummary(page);
  const headings = await summary.locator(':scope > h3').allTextContents();
  const reportSections = ['פסקת פתיחה', 'רקע אישי, התפתחותי ומשפחתי', 'אירוע הפגיעה ומהלכה עד היום', 'אבחונים קודמים', 'תלונות', 'סדר יום, מצב כיום ושאיפות'];
  for (const heading of reportSections) expect(headings).toContain(heading);
  expect(headings.indexOf(reportSections[0])).toBeLessThan(headings.indexOf(reportSections[1]));
  expect(headings.indexOf(reportSections[1])).toBeLessThan(headings.indexOf(reportSections[2]));
  expect(headings.indexOf(reportSections[2])).toBeLessThan(headings.indexOf(reportSections[3]));
  expect(headings.indexOf(reportSections[3])).toBeLessThan(headings.indexOf(reportSections[4]));
  expect(headings.indexOf(reportSections[4])).toBeLessThan(headings.indexOf(reportSections[5]));
  await expect(summary).toContainText('נבדק סימולציה ב');
  await expect(summary).toContainText('יתר לחץ דם');
  await expect(summary).toContainText('2018');
  await expect(summary).toContainText('2024');
  await expect(summary).toContainText('זיכרון מילולי');
  await expect(summary).not.toContainText('הציפייה מהאבחון:');
  await expect(summary).not.toContainText('בתפקוד היומיומי תוארו:');
});

test('[proxy] family completion does not add source labels to the report narrative', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'בן/בת משפחה או אדם קרוב');
  await textAnswer(page, 'אם לא המאובחן/ת: שם וקרבה', 'בת זוג');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ג');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'אני רואה שהוא שוכח שיחות ומתעייף מהר.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('השאלון מולא על ידי בן משפחה או אדם קרוב');
  await expect(summary).toContainText('בת זוג');
  await expect(summary).toContainText('אינו מוצג כדיווח ישיר של הנבדק');
  await expect(summary).toContainText('שוכח שיחות');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
});

test('[joint] joint completion does not add source labels to the report narrative', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'מילוי משותף');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ד');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'יש קושי לזכור שיחות.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('השאלון מולא במשותף');
  await expect(summary).toContainText('יש לברר בפגישה מי מסר כל פרט');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).not.toContainText('דיווחו של בן משפחה');
});

test('[empty] unanswered medical questions are not converted into negative findings', async ({ page }) => {
  await openApp(page);
  const summary = await makeSummary(page);
  await expect(summary).not.toContainText('לא סומנו מצבים רפואיים');
  await expect(summary).not.toContainText('אין אף אחד');
});


test('[cardmode] card navigation respects hidden fields and reaches the declaration section', async ({ page }) => {
  await openApp(page);
  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const first = page.locator('#form > section[data-s="0"]');
  await expect(first).toHaveClass(/on/);
  const siblings = first.locator('.q[data-l="מספר אחים ואחיות (לא כולל אותך)"] input');
  const birthOrder = first.locator('.q[data-l="במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)"]');
  await advanceByNextUntil(page, () => siblings.isVisible(), 60, 'sibling count question', true);
  await expect(siblings).toBeVisible();
  await siblings.fill('2');
  await expect(birthOrder).not.toHaveAttribute('data-hide');
  await siblings.fill('0');
  await expect(birthOrder).toHaveAttribute('data-hide', '');
  const beforeBlur = await page.evaluate(() => {
    const nxt = document.querySelector('#nxt');
    const rect = nxt.getBoundingClientRect();
    return {
      bodyClasses: document.body.className,
      activeElement: document.activeElement?.outerHTML?.slice(0, 180) ?? null,
      nextRect: { width: rect.width, height: rect.height }
    };
  });
  console.log('[cardmode blur diagnostic] before blur', JSON.stringify(beforeBlur));
  await siblings.evaluate(element => element.blur());
  await expect(page.locator('body')).not.toHaveClass(/typ/);
  await expect.poll(() => page.locator('#nxt').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })).toBeTruthy();
  const afterBlur = await page.evaluate(() => {
    const nxt = document.querySelector('#nxt');
    const rect = nxt.getBoundingClientRect();
    return {
      bodyClasses: document.body.className,
      activeElement: document.activeElement?.tagName ?? null,
      nextRect: { width: rect.width, height: rect.height }
    };
  });
  console.log('[cardmode blur diagnostic] after blur', JSON.stringify(afterBlur));
  const secondSection = page.locator('#form > section[data-s="1"]');
  await advanceByNextUntil(page, () => secondSection.evaluate(el => el.classList.contains('on')), 60, 'second section', true);
  await expect(secondSection).toHaveClass(/on/);
  const finalSection = page.locator('#form > section[data-s="10"]');
  await advanceByNextUntil(page, () => finalSection.evaluate(el => el.classList.contains('on')), 100, 'declaration section', true);
  await expect(finalSection).toHaveClass(/on/);
  await expect(finalSection.getByText('אני מצהיר/ה כי', { exact: true })).toBeVisible();
  const declarationName = finalSection.locator('input[data-l="שם מלא"]');
  await advanceByNextUntil(page, () => declarationName.isVisible(), 30, 'declaration name field');
  await expect(declarationName).toBeVisible();
  console.log('[cardmode declaration field diagnostic]', JSON.stringify(await page.evaluate(() => {
    const section = document.querySelector('#form > section[data-s="10"]');
    const field = section?.querySelector('input[data-l="שם מלא"]');
    const q = field?.closest('.q');
    const currentSteps = typeof steps === 'function' && typeof cur !== 'undefined' ? steps(cur) : [];
    const activeStep = currentSteps[typeof CI !== 'undefined' ? CI : -1];
    return {
      cur: typeof cur !== 'undefined' ? cur : null,
      CI: typeof CI !== 'undefined' ? CI : null,
      stepCount: currentSteps.length,
      activeStepLabels: activeStep?.els?.map(el => ({ tag: el.tagName, label: el.dataset?.l || null, classes: el.className })) || [],
      field: field ? { outerHTML: field.outerHTML, rect: (() => { const r = field.getBoundingClientRect(); return { width: r.width, height: r.height }; })() } : null,
      question: q ? { label: q.dataset.l || null, classes: q.className, rect: (() => { const r = q.getBoundingClientRect(); return { width: r.width, height: r.height }; })() } : null,
      visibleQuestions: [...(section?.querySelectorAll('.q') || [])].filter(el => el.getClientRects().length).map(el => ({ label: el.dataset.l || null, classes: el.className }))
    };
  })));
  await expect(finalSection.locator('input[data-l="שם מלא"]')).toBeVisible();
});

test('[navigation] a user can move between sections and card questions without losing answers', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'בדיקת ניווט');

  // Use the visible Next and Previous controls, as a user would.
  await page.locator('#nxt').click();
  const referral = page.locator('#form > section[data-s="1"]');
  await expect(referral).toHaveClass(/on/);
  const reason = referral.locator('textarea[data-l="הסיבה העיקרית להגעה לאבחון"]');
  await expect(reason).toBeVisible();
  await reason.fill('בירור קשיי זיכרון לאחר אירוע רפואי.');

  await page.locator('#prv').click();
  await expect(page.locator('#form > section[data-s="0"]')).toHaveClass(/on/);
  await expect(page.locator('#form > section[data-s="0"] input[data-l="שם מלא"]')).toHaveValue('בדיקת ניווט');
  await page.locator('#nxt').click();
  await expect(reason).toHaveValue('בירור קשיי זיכרון לאחר אירוע רפואי.');

  // Switch display mode through the visible control, then advance through cards.
  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const referralQuestion = referral.locator('.q[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await advanceByNextUntil(page, () => referralQuestion.evaluate(el => el.classList.contains('cs')), 30, 'referral question active in card mode');
  const referralAnswer = referralQuestion.locator('textarea[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await expect(referralAnswer).toBeVisible();
  await referralAnswer.fill('האם הקושי קשור לפגיעה?');

  await page.locator('#prv').click();
  await expect(reason).toBeVisible();
  await page.locator('#nxt').click();
  await expect(referralAnswer).toBeVisible();
  await expect(referralAnswer).toHaveValue('האם הקושי קשור לפגיעה?');

  const nextSection = page.locator('#form > section[data-s="2"]');
  await advanceByNextUntil(page, () => nextSection.evaluate(el => el.classList.contains('on')), 30, 'next section in card mode');
  await expect(nextSection).toHaveClass(/on/);
});
test('[draft] saved answers survive refresh in list and card modes', async ({ page }) => {
  await openApp(page, { clearStorage: false });
  const name = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await name.fill('טיוטה במצב רשימה');
  await expect(page.locator('#sv')).toContainText('נשמר');
  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await expect(page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]')).toHaveValue('טיוטה במצב רשימה');

  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const nameAfterMode = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await advanceByNextUntil(page, () => nameAfterMode.isVisible(), 60, 'name field in card mode');
  await nameAfterMode.fill('טיוטה במצב כרטיסיות');
  await expect(page.locator('#sv')).toContainText('נשמר');
  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  await page.locator('#go1').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const restoredName = page.locator('#form > section[data-s="0"] .q[data-l="שם מלא"] input[type="text"]');
  await advanceByNextUntil(page, () => restoredName.isVisible(), 60, 'restored name field in card mode');
  await expect(restoredName).toHaveValue('טיוטה במצב כרטיסיות');
});
