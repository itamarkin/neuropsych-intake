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
    const index = items.findIndex(item => item.getAttribute('data-l') === wanted);
    if (index < 0) return null;
    const section = items[index].closest('section[data-s]');
    return { index, section: section ? Number(section.dataset.s) : null };
  }, label);
  expect(found, `Question not found by its stable data-l value: ${label}`).not.toBeNull();
  expect(Number.isInteger(found.section), `Question has no section[data-s] ancestor: ${label}`).toBeTruthy();
  const heading = (await page.locator(`#form > section[data-s="${found.section}"] > h2`).innerText()).trim();
  await page.locator('#mn button').filter({ has: page.locator('span.t') }).evaluateAll((buttons, title) => {
    const button = buttons.find(item => item.title === title);
    if (!button) throw new Error('Section menu button not found: ' + title);
    button.click();
  }, heading);
  await expect(page.locator(`#form > section[data-s="${found.section}"].on`), `Section did not open: ${heading}`).toBeVisible();
  const q = page.locator('#form .q[data-l]').nth(found.index);
  await expect(q, `Question is hidden or unavailable: ${label}`).toBeVisible({ timeout: 4000 });
  return q;
}

async function advanceByNextUntil(page, isDone, limit = 100, description = 'target', diagnostic = false) {
  const state = () => page.evaluate(() => {
    const nxt = document.querySelector('#nxt');
    const style = nxt ? getComputedStyle(nxt) : null;
    const rect = nxt ? nxt.getBoundingClientRect() : null;
    const one = document.querySelector('#one, .onebox');
    return {
      activeSection: document.querySelector('#form > section[data-s].on')?.dataset.s ?? null,
      cur: typeof cur !== 'undefined' ? cur : null,
      CI: typeof CI !== 'undefined' ? CI : null,
      cardmode: document.body.classList.contains('cardmode'),
      nos: document.body.classList.contains('nos'),
      bodyClasses: document.body.className,
      nxt: nxt ? {
        display: style.display, visibility: style.visibility, disabled: nxt.disabled,
        rect: rect ? { width: rect.width, height: rect.height } : null,
        text: nxt.innerText
      } : null,
      onebox: one ? { visible: !!(one.offsetWidth || one.offsetHeight || one.getClientRects().length), className: one.className } : null,
      stepCount: typeof steps === 'function' && typeof cur !== 'undefined' ? steps(cur).length : null
    };
  });
  let activeSection = (await state()).activeSection;
  let clicksInSection = 0;
  let totalClicks = 0;
  const maxTotalClicks = 1100;
  while (totalClicks < maxTotalClicks) {
    if (await isDone()) return totalClicks;
    const before = await state();
    if (before.activeSection !== activeSection) {
      activeSection = before.activeSection;
      clicksInSection = 0;
    }
    if (clicksInSection >= limit) {
      if (diagnostic) console.log('[cardmode section limit reached]', description, JSON.stringify(before));
      throw new Error(`Could not leave section ${activeSection} after ${limit} clicks on #nxt while reaching ${description}`);
    }
    clicksInSection++;
    totalClicks++;
    if (diagnostic) console.log('[cardmode before #nxt]', description, clicksInSection, JSON.stringify(before));
    await page.locator('#nxt').click();
    if (diagnostic) console.log('[cardmode after #nxt]', description, clicksInSection, JSON.stringify(await state()));
  }
  if (await isDone()) return totalClicks;
  if (diagnostic) console.log('[cardmode final state]', description, JSON.stringify(await state()));
  throw new Error(`Could not reach ${description} after ${maxTotalClicks} total clicks on #nxt`);
}

async function textAnswer(page, label, value) {
  const q = await question(page, label);
  const field = q.locator('textarea, input[type="text"], input[type="date"]').first();
  await expect(field, `Text field is not visible: ${label}`).toBeVisible();
  await field.fill(value);
}

async function selectChoice(page, label, choice) {
  const q = await question(page, label);
  const option = q.getByText(choice, { exact: true });
  await expect(option, `Choice not found: ${label} → ${choice}`).toBeVisible();
  await option.click();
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
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).not.toContainText('השאלון מולא על ידי בן משפחה');
});

test('[complex] complex history preserves medical and prior-assessment details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ב');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. מטופל תרופתית.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  await selectChoice(page, 'יד דומיננטית', 'ימין');
  await textAnswer(page, 'שנת נישואים', '2010');
  await textAnswer(page, 'שנת גירושים', '2022');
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
  await expect(summary).toContainText('שוכח שיחות');
  await expect(summary).not.toContainText('השאלון מולא על ידי בן משפחה או אדם קרוב');
  await expect(summary).not.toContainText('אינו מוצג כדיווח ישיר של הנבדק');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
});

test('[joint] joint completion does not add source labels to the report narrative', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'מילוי משותף');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ד');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'יש קושי לזכור שיחות.');
  const summary = await makeSummary(page);
  await expect(summary).not.toContainText('השאלון מולא במשותף');
  await expect(summary).not.toContainText('יש לברר בפגישה מי מסר כל פרט');
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).not.toContainText('דיווחו של בן משפחה');
});

test('[empty] unanswered medical questions are not converted into negative findings', async ({ page }) => {
  await openApp(page);
  const summary = await makeSummary(page);
  await expect(summary).not.toContainText('לא סומנו מצבים רפואיים');
  await expect(summary).not.toContainText('אין אף אחד');
});

test('[negative] an explicit negative medical answer is preserved', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'נוירולוגי', 'אין אף אחד');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('לא דווח על מצבים בתחום נוירולוגי');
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

test('[structure] steps and touched preserve their pre-wrapper section behavior', async ({ page }) => {
  console.log('[structure] start');
  await openApp(page);
  console.log('[structure] openApp complete');
  const compare = async (stage) => {
    console.log('[structure] compare start', stage);
    const result = await page.evaluate(() => {
    const normalize = (steps, section) => steps.map(step => ({
      els: step.els.map(el => [...section.children].indexOf(el)),
      g: step.g ? [...section.children].indexOf(step.g) : null,
      row: step.row ? [...step.g.querySelectorAll('.row.gi')].indexOf(step.row) : null,
      j: step.j ?? null
    }));
    const legacySteps = section => {
      const S = []; let pn = [];
      [...section.children].forEach(e => {
        if (e.tagName === 'H2' || e.classList.contains('smeta') || e.classList.contains('fam') ||
            e.classList.contains('kq') || e.classList.contains('onebox')) return;
        if (e.classList.contains('note') || e.tagName === 'H3') { pn.push(e); return; }
        if (e.hasAttribute('data-hide')) return;
        const sk = e.querySelector('.skip');
        if (sk) {
          if (sk.checked) { S.push({ els: [...pn, e], g: e }); pn = []; return; }
          [...e.querySelectorAll('.row.gi')].forEach((r, j) =>
            S.push({ els: j ? [e] : [...pn, e], g: e, row: r, j }));
          pn = []; return;
        }
        S.push({ els: [...pn, e] }); pn = [];
      });
      if (pn.length) S.push({ els: pn });
      return S;
    };
    const legacyTouched = section => [...section.querySelectorAll('input,select,textarea')]
      .some(x => !x.dataset.nt && ((x.type === 'checkbox' || x.type === 'radio') ? x.checked : x.value));
    return [...document.querySelectorAll('#form > section[data-s]')].map(section => {
      const i = Number(section.dataset.s);
      return {
        section: i,
        stepsMatch: JSON.stringify(normalize(steps(i), section)) === JSON.stringify(normalize(legacySteps(section), section)),
        touchedMatches: touched(i) === legacyTouched(section),
        actualStepCount: steps(i).length,
        expectedStepCount: legacySteps(section).length
      };
    });
    });
    console.log('[structure] compare complete', stage, JSON.stringify(result));
    return result;
  };
  const initial = await compare('initial');
  console.log('[structure] initial assertions start');
  expect(initial).toHaveLength(11);
  for (const section of initial) {
    console.log('[structure] initial section assertions', section.section, JSON.stringify(section));
    expect(section.stepsMatch, `steps() differs in section ${section.section}`).toBeTruthy();
    expect(section.touchedMatches, `touched() differs in section ${section.section}`).toBeTruthy();
    expect(section.actualStepCount).toBe(section.expectedStepCount);
  }
  console.log('[structure] initial assertions complete');
  const firstText = page.locator('#form > section[data-s="0"] input[type="text"]').first();
  console.log('[structure] first text fill start');
  await firstText.fill('בדיקת touched');
  console.log('[structure] first text fill complete');
  const afterInput = await compare('afterInput');
  for (const section of afterInput) {
    console.log('[structure] afterInput section assertions', section.section, JSON.stringify(section));
    expect(section.stepsMatch, `steps() changed unexpectedly in section ${section.section}`).toBeTruthy();
    expect(section.touchedMatches, `touched() changed unexpectedly in section ${section.section}`).toBeTruthy();
  }
  console.log('[structure] afterInput assertions complete');
  const skip = page.locator('#form > section[data-s] .skip').first();
  const skipCount = await skip.count();
  console.log('[structure] skip count', skipCount);
  if (skipCount) {
    console.log('[structure] skip check start', await skip.evaluate(el => ({ checked: el.checked, section: el.closest('section[data-s]')?.dataset.s })));
    await skip.check();
    console.log('[structure] skip check complete');
    const afterSkip = await compare('afterSkip');
    for (const section of afterSkip) {
      console.log('[structure] afterSkip section assertions', section.section, JSON.stringify(section));
      expect(section.stepsMatch, `steps() differs after skip toggle in section ${section.section}`).toBeTruthy();
      expect(section.touchedMatches, `touched() differs after skip toggle in section ${section.section}`).toBeTruthy();
    }
  }
  console.log('[structure] complete');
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
