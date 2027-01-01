import { test, expect } from '@playwright/test';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';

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
  const maxTotalClicks = 500;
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
  const selection = await q.evaluate((root, wanted) => {
    const pill = [...root.querySelectorAll('.pill[data-v]')].find(item => item.dataset.v === wanted);
    if (pill) {
      pill.click();
      return { kind: 'pill', selected: pill.classList.contains('on') };
    }
    const option = [...root.querySelectorAll('label.o')].find(item => item.innerText.trim() === wanted);
    if (!option) return null;
    const input = option.querySelector('input[type="radio"], input[type="checkbox"]');
    if (!input) return null;
    option.click();
    return { kind: 'input', selected: input.checked, inputType: input.type };
  }, choice);
  expect(selection, `Choice not found in the rendered question: ${label} → ${choice}`).not.toBeNull();
  expect(selection.selected, `Choice was not selected: ${label} → ${choice}`).toBeTruthy();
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



async function captureSummaryQualityCase(page, summary, testInfo, scenario, findings = [], checks = {}) {
  const inputs = await page.locator('#form').evaluate(root => {
    const readControl = el => ({
      type: el.type || el.tagName.toLowerCase(),
      label: el.closest('label')?.innerText?.trim() || el.getAttribute('aria-label') || '',
      value: el.type === 'checkbox' || el.type === 'radio' ? null : (el.value ?? ''),
      checked: el.type === 'checkbox' || el.type === 'radio' ? el.checked : null
    });
    return {
      questions: [...root.querySelectorAll('.q[data-l]')].map(q => ({
        label: q.dataset.l,
        controls: [...q.querySelectorAll('input, textarea, select')]
          .filter(el => !el.closest('.tc'))
          .map(readControl),
        selectedPills: [...q.querySelectorAll('.pill.on')]
          .map(el => el.dataset.v || el.getAttribute('aria-label') || el.innerText.trim()),
        gridRows: [...q.querySelectorAll('.row.gi')].map(row => ({
          item: row.dataset.n || '',
          frequency: row.querySelector('input[type="hidden"]')?.value || '',
          worsened: !!row.querySelector('input[type="checkbox"]')?.checked,
          support: row.querySelector('input[type="text"]')?.value || ''
        }))
      })),
      timelineCards: [...root.querySelectorAll('.tc')].map(card => ({
        title: card.querySelector('.tcs')?.innerText?.trim() || '',
        fields: [...card.querySelectorAll('[data-k]')].map(el => ({
          key: el.dataset.k,
          value: el.type === 'checkbox' ? el.checked : (el.value ?? '')
        })),
        selectedPills: [...card.querySelectorAll('.pill.on')]
          .map(el => el.dataset.v || el.getAttribute('aria-label') || el.innerText.trim())
      }))
    };
  });
  const output = await summary.evaluate(root => {
    const sections = [...root.children].filter(el => el.tagName === 'H3').map(heading => {
      const content = [];
      let node = heading.nextElementSibling;
      while (node && node.tagName !== 'H3') {
        content.push(node.innerText || node.textContent || '');
        node = node.nextElementSibling;
      }
      return { heading: heading.innerText.trim(), text: content.join('\n') };
    });
    return { text: root.innerText, html: root.innerHTML, sections };
  });
  const record = { scenario, inputs, output, findings, checks };
  const json = JSON.stringify(record, null, 2);
  console.log('[SUMMARY_QUALITY_CAPTURE] ' + JSON.stringify({ scenario, findings, checks, outputText: output.text }));
  const filename = 'summary-quality-' + scenario.replace(/[^a-z0-9-]/gi, '-') + '.json';
  await mkdir(testInfo.outputDir, { recursive: true });
  const outputPath = testInfo.outputPath(filename);
  await writeFile(outputPath, json, 'utf8');
  await testInfo.attach(filename, { path: outputPath, contentType: 'application/json' });
  return record;
}


async function selectGridRating(page, questionLabel, itemLabel, rating, worsened = false) {
  const q = await question(page, questionLabel);
  const row = q.locator('.row.gi').filter({ has: page.getByText(itemLabel, { exact: true }) });
  await expect(row, `Grid item not found: ${questionLabel} → ${itemLabel}`).toHaveCount(1);
  const accordionHeader = q.locator(':scope > .acch');
  if (await accordionHeader.count()) {
    if (!(await q.evaluate(el => el.classList.contains('open')))) {
      await accordionHeader.click();
    }
  }
  await expect(row, `Grid row is not visible: ${itemLabel}`).toBeVisible();
  const ratingButton = row.locator(`.pill[data-v="${rating}"]`);
  await expect(ratingButton, `Grid rating is not visible: ${itemLabel} → ${rating}`).toBeVisible();
  await ratingButton.click();
  if (worsened) await row.locator('input[type="checkbox"]').check();
  const selected = await row.locator('input[type="hidden"]').inputValue();
  expect(selected, `Grid rating was not saved: ${itemLabel}`).toBe(rating);
}

async function selectMedicationUse(page, row, value) {
  const button = row.locator('button.pill[data-v="' + value + '"]');
  await expect(button, 'Medication-use option is not visible: ' + value).toBeVisible();
  await button.evaluate(el => {
    const original = el.onclick;
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const describe = node => node ? {
      tag: node.tagName,
      id: node.id || '',
      className: typeof node.className === 'string' ? node.className : '',
      text: (node.innerText || node.textContent || '').trim().slice(0, 100),
      isTargetButton: node === el,
      containsButton: node.contains?.(el) || false
    } : null;
    const trace = {
      handlerPresent: typeof original === 'function',
      handlerCalls: 0,
      events: [],
      beforeValue: el.closest('.row')?.querySelector('.pg input[type="hidden"]')?.value ?? null,
      buttonRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      pointerEvents: getComputedStyle(el).pointerEvents,
      disabled: el.disabled,
      connectedBefore: el.isConnected,
      hitTest: describe(document.elementFromPoint(x, y)),
      hitStack: document.elementsFromPoint(x, y).slice(0, 6).map(describe),
      nodeRemoved: false
    };
    const eventTypes = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    for (const type of eventTypes) {
      document.addEventListener(type, event => {
        trace.events.push({
          scope: 'document-capture',
          type,
          target: describe(event.target),
          currentTarget: 'document',
          trusted: event.isTrusted,
          x: event.clientX,
          y: event.clientY
        });
      }, true);
      el.addEventListener(type, event => {
        trace.events.push({
          scope: 'button-capture',
          type,
          target: describe(event.target),
          trusted: event.isTrusted,
          x: event.clientX,
          y: event.clientY
        });
      }, true);
    }
    if (original) {
      el.onclick = function (...args) {
        trace.handlerCalls++;
        return original.apply(this, args);
      };
    }
    const group = el.closest('.pg');
    group?.addEventListener('input', () => {
      trace.inputEvents = (trace.inputEvents || 0) + 1;
      trace.valueAtInput = group.querySelector('input[type="hidden"]')?.value ?? null;
    });
    const observer = new MutationObserver(() => {
      if (!el.isConnected) trace.nodeRemoved = true;
    });
    observer.observe(document.querySelector('#form'), { childList: true, subtree: true });
    trace.observer = observer;
    window.__medicationClickTrace = trace;
    window.__medicationButtonNode = el;
  });
  await button.click();
  const trace = await page.evaluate((wanted) => {
    const t = window.__medicationClickTrace || {};
    const original = window.__medicationButtonNode;
    const current = [...document.querySelectorAll('#form button.pill[data-v]')]
      .find(el => el.dataset.v === wanted && el.closest('.row') === original?.closest('.row'));
    const group = current?.closest('.pg') || original?.closest('.pg');
    t.originalConnectedAfter = !!original?.isConnected;
    t.currentNodeIsOriginal = !!current && current === original;
    t.currentButton = current ? {
      outerHTML: current.outerHTML,
      className: current.className,
      onclickPresent: typeof current.onclick === 'function'
    } : null;
    t.finalValue = group?.querySelector('input[type="hidden"]')?.value ?? null;
    t.selectedClass = !!current?.classList.contains('on');
    t.allOptions = [...(group?.querySelectorAll('.pill') || [])].map(item => ({
      value: item.dataset.v,
      selected: item.classList.contains('on')
    }));
    t.inputEvents = t.inputEvents || 0;
    t.observer?.disconnect();
    delete t.observer;
    return t;
  }, value);
  expect(trace.handlerPresent, 'Medication pill has no onclick handler: ' + JSON.stringify(trace)).toBe(true);
  expect(trace.events.some(event => event.type === 'pointerdown'), 'No pointerdown reached the document: ' + JSON.stringify(trace)).toBe(true);
  expect(trace.events.some(event => event.type === 'click'), 'No click reached the document: ' + JSON.stringify(trace)).toBe(true);
  expect(trace.handlerCalls, 'Medication pill handler was not called: ' + JSON.stringify(trace)).toBe(1);
  expect(trace.finalValue, 'Medication value was not retained after click: ' + JSON.stringify(trace)).toBe(value);
  expect(trace.selectedClass, 'Medication pill was not marked selected: ' + JSON.stringify(trace)).toBe(true);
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
  await expect(status.locator('label.o').filter({ hasText: 'גרוש/ה' }).locator('input[type="radio"]')).toBeChecked();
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
  const language = page.locator('#form > section[data-s="0"] .q[data-l="שפת אם"] label.o').filter({ hasText: 'רוסית' }).locator('input[type="checkbox"]');
  const yearsInIsrael = page.locator('#form > section[data-s="0"] .q[data-l="שנים בארץ וגיל תחילת עברית"]');
  await expect(language).toBeChecked();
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

  // The UI hides navigation while a text field has focus. Leave the field,
  // then verify that the navigation returns before using it.
  await page.locator('#form > section[data-s="0"] input[data-l="שם מלא"]').evaluate(element => element.blur());
  await expect(page.locator('body')).not.toHaveClass(/typ/);
  await expect(page.locator('#nxt')).toBeVisible();

  // Use the visible Next and Previous controls, as a user would.
  await page.locator('#nxt').click();
  const referral = page.locator('#form > section[data-s="1"]');
  await expect(referral).toHaveClass(/on/);
  const reason = referral.locator('textarea[data-l="הסיבה העיקרית להגעה לאבחון"]');
  await expect(reason).toBeVisible();
  await reason.fill('בירור קשיי זיכרון לאחר אירוע רפואי.');
  // Text focus hides the navigation controls in the current UI.
  await reason.evaluate(element => element.blur());
  await expect(page.locator('#prv')).toBeVisible();

  await page.locator('#prv').click();
  await expect(page.locator('#form > section[data-s="0"]')).toHaveClass(/on/);
  await expect(page.locator('#form > section[data-s="0"] input[data-l="שם מלא"]')).toHaveValue('בדיקת ניווט');
  await page.locator('#nxt').click();
  await expect(reason).toHaveValue('בירור קשיי זיכרון לאחר אירוע רפואי.');

  // Switch display mode through the visible control, then advance through cards.
  await page.locator('#vm').click();
  await expect(page.locator('body')).toHaveClass(/cardmode/);
  const referralQuestion = referral.locator('.q[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await advanceByNextUntil(page, () => referralQuestion.evaluate(el => el.classList.contains('cs')), 30, 'referral question active in card mode', true);
  const referralAnswer = referralQuestion.locator('textarea[data-l="מה הייתם רוצים שהאבחון יענה עליו?"]');
  await expect(referralAnswer).toBeVisible();
  await referralAnswer.fill('האם הקושי קשור לפגיעה?');
  // Leave the text field before using the hidden navigation controls.
  await referralAnswer.evaluate(element => element.blur());
  await expect(page.locator('#prv')).toBeVisible();

  await page.locator('#prv').click();
  await expect.poll(() => reason.evaluate(el => el.closest('.q').classList.contains('cs'))).toBeTruthy();
  await expect(reason).toHaveValue('בירור קשיי זיכרון לאחר אירוע רפואי.');
  await page.locator('#nxt').click();
  await expect.poll(() => referralQuestion.evaluate(el => el.classList.contains('cs'))).toBeTruthy();
  await expect(referralAnswer).toHaveValue('האם הקושי קשור לפגיעה?');

  const nextSection = page.locator('#form > section[data-s="2"]');
  await advanceByNextUntil(page, () => nextSection.evaluate(el => el.classList.contains('on')), 20, 'next section in card mode', true);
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

async function addTimelineCard(page, type, values) {
  const q = await question(page, 'תחנות חיים');
  await q.locator('.tadd button').filter({ hasText: '+ ' + type }).click();
  const card = q.locator('.tc.open').last();
  await expect(card).toBeVisible();
  for (const [key, value] of Object.entries(values)) {
    if (key === 'now') await card.locator('[data-k="now"]').check();
    else if (key === 'choices') {
      for (const [field, choice] of Object.entries(value)) {
        const group = card.locator('[data-k="' + field + '"]').locator('xpath=..');
        await group.locator('.pill[data-v="' + choice + '"]').click();
      }
    } else await card.locator('[data-k="' + key + '"]').fill(String(value));
  }
  await card.locator('.tdone').click();
}

test('[summary prose] personal and family background is prose for male, female and unspecified gender', async ({ page }, testInfo) => {
  const cases = [
    { gender: 'זכר', expected: 'יש לו שני אחים ואחיות' },
    { gender: 'נקבה', expected: 'יש לה שני אחים ואחיות' },
    { gender: 'אחר', expected: 'במשפחה יש שני אחים ואחיות' }
  ];
  for (let i = 0; i < cases.length; i++) {
    if (i) {
      await page.reload();
      await expect(page.locator('#go1')).toBeVisible();
      await page.locator('#go1').click();
    } else await openApp(page);
    await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
    await textAnswer(page, 'שם מלא', 'נבדק/ת רקע משפחתי');
    await selectChoice(page, 'מין', cases[i].gender);
    await textAnswer(page, 'מספר אחים ואחיות (לא כולל אותך)', '2');
    await textAnswer(page, 'במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)', '2');
    await textAnswer(page, 'מתגורר/ת עם', 'בת זוג ושני ילדים');
    await textAnswer(page, 'תעסוקת האב', 'נהג');
    await textAnswer(page, 'תעסוקת האם', 'מורה');
    await textAnswer(page, 'שנת נישואים', '2011');
    await selectChoice(page, 'יד דומיננטית', 'ימין');
    const summary = await makeSummary(page);
    const narrative = summary.locator('p.narrative').first();
    const paragraph = await narrative.innerText();
    expect(paragraph).toContain(cases[i].expected);
    expect(paragraph).toContain('המגורים הם עם בת זוג ושני ילדים');
    expect(paragraph).toContain('עיסוק האב הוא נהג');
    expect(paragraph).toContain('עיסוק האם הוא מורה');
    expect(paragraph).toContain('הנישואים נערכו בשנת 2011');
    expect(paragraph).toContain('היד הדומיננטית היא ימין');
    expect(paragraph).not.toMatch(/\\/);
    expect(paragraph).not.toMatch(/(\\b\\w+\\b)\\s+\\1/);
    expect(paragraph).not.toMatch(/undefined|null|false/);
    if (i === 0) await captureSummaryQualityCase(page, summary, testInfo, 'personal-family-prose-male');
    if (i === 1) await captureSummaryQualityCase(page, summary, testInfo, 'personal-family-prose-female');
    if (i === 2) await captureSummaryQualityCase(page, summary, testInfo, 'personal-family-prose-unspecified');
  }
});

test('[medium dummy] self-report with a partly completed life history produces a coherent six-part summary', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק דמה בינוני');
  await selectChoice(page, 'מין', 'זכר');
  await selectChoice(page, 'יד דומיננטית', 'ימין');
  await selectChoice(page, 'מצב משפחתי', 'נשוי/אה');
  await textAnswer(page, 'שנת נישואים', '2011');
  await textAnswer(page, 'מספר אחים ואחיות (לא כולל אותך)', '2');
  await textAnswer(page, 'במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)', '2');
  await textAnswer(page, 'תעסוקת האב', 'נהג');
  await textAnswer(page, 'תעסוקת האם', 'מורה');
  await selectChoice(page, 'שפת אם', 'עברית');
  await textAnswer(page, 'ארץ לידה', 'ישראל');
  await textAnswer(page, 'הסיבה העיקרית להגעה לאבחון', 'קושי בזיכרון ובריכוז שהתגבר בשנים האחרונות.');
  await textAnswer(page, 'מה הייתם רוצים שהאבחון יענה עליו?', 'להבין את מקור הקשיים ואת השפעתם על העבודה.');
  await selectChoice(page, 'מתי התחילו הקשיים שבגללם פנית לאבחון?', 'בשנים האחרונות');
  await textAnswer(page, 'בערך מתי (שנה, אפשר בערך)', '2022');
  await selectChoice(page, 'הקשיים הופיעו בבת אחת או בהדרגה?', 'בהדרגה');
  await selectChoice(page, 'מהלך הקשיים', 'מחמיר');
  await selectChoice(page, 'היריון, לידה והתפתחות', 'לא יודע/ת');
  await textAnswer(page, 'פירוט', 'אין מידע זמין על ההתפתחות המוקדמת.');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018 ומטופל תרופתית.');
  await selectChoice(page, 'היסטוריה במשפחה (הורים, אחים, ילדים)', 'הפרעות למידה או ADHD');
  await textAnswer(page, 'משפחה: מי ומתי', 'אח שאובחן בילדות.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  await addTimelineCard(page, 'תיכון', {y1:'1998',y2:'2001',nm:'תיכון עירוני א',rl:'מדעים',choices:{kd:'עיונית',hw:'ממוצע',en:'סיים/ה'}});
  await addTimelineCard(page, 'שירות צבאי או לאומי', {y1:'2001',y2:'2004',nm:'חיל מודיעין',rl:'חוקר',choices:{kd:'צבאי',hw:'טוב',en:'שחרור רגיל'}});
  await addTimelineCard(page, 'לימודים אחרי התיכון', {y1:'2005',y2:'2009',nm:'אוניברסיטת חיפה',rl:'פסיכולוגיה',choices:{kd:'תואר ראשון',hw:'טוב',en:'סיים/ה'}});
  await addTimelineCard(page, 'עבודה', {y1:'2010',y2:'2020',nm:'חברה טכנולוגית',rl:'מנהל פרויקטים',choices:{kd:'משרה מלאה',hw:'טוב',en:'עבר/ה לעבודה אחרת'}});
  await selectChoice(page, 'שעות שינה בלילה', '5-6');
  await selectChoice(page, 'איכות שינה', 'בינונית');
  await selectChoice(page, 'עייפות ביום', 'בינונית');
  await textAnswer(page, 'שעת הליכה לישון ושעת קימה', '00:30–06:30');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'אני שוכח פגישות ומתקשה להתרכז בשיחות ארוכות. בעבודה אני צריך לבדוק את עצמי שוב.');
  await textAnswer(page, 'סדר יום טיפוסי', 'עובד עד אחר הצהריים, חוזר הביתה ומבלה עם המשפחה.');
  await textAnswer(page, 'תחומי עניין ותחביבים', 'הליכה, קריאה ובישול.');
  await textAnswer(page, 'רצונות ושאיפות לעתיד', 'לחזור לתפקוד בטוח בעבודה ולשמור על עצמאות.');
  const summary = await makeSummary(page);
  await captureSummaryQualityCase(page, summary, testInfo, 'medium-completion');
  const headings = await summary.locator(':scope > h3').allTextContents();
  const required = ['פסקת פתיחה','רקע אישי, התפתחותי ומשפחתי','אירוע הפגיעה ומהלכה עד היום','אבחונים קודמים','תלונות','סדר יום, מצב כיום ושאיפות'];
  for (const heading of required) expect(headings).toContain(heading);
  for (let i=1;i<required.length;i++) expect(headings.indexOf(required[i-1])).toBeLessThan(headings.indexOf(required[i]));
  for (const value of ['נבדק דמה בינוני','2011','נהג','מורה','יתר לחץ דם','2018','2024','זיכרון מילולי','תיכון עירוני א','חיל מודיעין','אוניברסיטת חיפה','חברה טכנולוגית','הליכה, קריאה ובישול']) await expect(summary,'Missing expected content: '+value).toContainText(value);
  await expect(summary).toContainText('המידע מבוסס על דיווח עצמי');
});

test('[high-completion dummy] proxy report preserves medical, developmental, timeline, symptom and daily-function details', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'בן/בת משפחה או אדם קרוב');
  await textAnswer(page, 'אם לא המאובחן/ת: שם וקרבה', 'בת זוג');
  await textAnswer(page, 'שם מלא', 'נבדקת דמה מלאה');
  await selectChoice(page, 'מין', 'נקבה');
  await selectChoice(page, 'יד דומיננטית', 'ימין');
  await selectChoice(page, 'מצב משפחתי', 'גרוש/ה');
  await textAnswer(page, 'שנת נישואים', '2005');
  await textAnswer(page, 'שנת גירושים', '2018');
  await textAnswer(page, 'מספר אחים ואחיות (לא כולל אותך)', '1');
  await textAnswer(page, 'במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)', '2');
  await textAnswer(page, 'תעסוקת האב', 'חשמלאי');
  await textAnswer(page, 'תעסוקת האם', 'אחות');
  await selectChoice(page, 'שפת אם', 'רוסית');
  await textAnswer(page, 'באיזו שפה למדת בבית הספר? (למשל עברית, רוסית, ערבית, אנגלית)', 'רוסית');
  await textAnswer(page, 'ארץ לידה', 'אוקראינה');
  await textAnswer(page, 'שנים בארץ וגיל תחילת עברית', 'עלתה בשנת 1998, התחילה ללמוד עברית בגיל 10.');
  await selectChoice(page, 'שליטה בעברית: דיבור', 'טובה');
  await selectChoice(page, 'שליטה בעברית: קריאה', 'בינונית');
  await selectChoice(page, 'שליטה בעברית: כתיבה', 'בינונית');
  await textAnswer(page, 'הסיבה העיקרית להגעה לאבחון', 'מאז תאונת דרכים יש קושי בזיכרון, עייפות וכאבי ראש.');
  await textAnswer(page, 'מה הייתם רוצים שהאבחון יענה עליו?', 'להעריך את השינוי הקוגניטיבי ואת הצרכים בשיקום.');
  await selectChoice(page, 'גורם מפנה', 'רופא');
  await selectChoice(page, 'מתי התחילו הקשיים שבגללם פנית לאבחון?', 'בשנים האחרונות');
  await textAnswer(page, 'בערך מתי (שנה, אפשר בערך)', '2021');
  await selectChoice(page, 'הקשיים הופיעו בבת אחת או בהדרגה?', 'בבת אחת, אחרי אירוע');
  await selectChoice(page, 'התפקוד לפני שהתחילו הקשיים', 'מעל הממוצע');
  await selectChoice(page, 'מהלך הקשיים', 'יציב');
  await textAnswer(page, 'אירוע או נסיבות סביב ההתחלה', 'תאונת דרכים עם חבלת ראש ואשפוז.');
  await selectChoice(page, 'היריון, לידה והתפתחות', 'עיכוב בהתפתחות הדיבור');
  await textAnswer(page, 'פירוט', 'לפי דיווח המשפחה, התחילה לדבר במשפטים בגיל מאוחר יחסית.');
  await selectChoice(page, 'נוירולוגי', 'חבלת ראש או אובדן הכרה');
  await textAnswer(page, 'נוירולוגי: פירוט', 'תאונת דרכים בשנת 2021, אובדן הכרה קצר ואשפוז.');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2019.');
  await selectChoice(page, 'נפשי', 'חרדה');
  await textAnswer(page, 'נפשי: פירוט', 'טופלה בשיחות בשנת 2022.');
  await selectChoice(page, 'היסטוריה במשפחה (הורים, אחים, ילדים)', 'דמנציה או אלצהיימר');
  await textAnswer(page, 'משפחה: מי ומתי', 'סבתא מצד האם, בשנות השמונים לחייה.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2022: האטה במהירות עיבוד וקושי בזיכרון מילולי.');
  await selectChoice(page, 'האם את/ה נוטל/ת תרופות באופן קבוע?', 'כן');
  await addTimelineCard(page, 'תיכון', {y1:'1996',y2:'1999',nm:'תיכון מקיף',rl:'ספרות',choices:{kd:'עיונית',hw:'מעל הממוצע',en:'סיים/ה'}});
  await addTimelineCard(page, 'שירות צבאי או לאומי', {y1:'1999',y2:'2001',nm:'שירות לאומי',rl:'מזכירות',choices:{kd:'לאומי או אזרחי',hw:'טוב',en:'שחרור רגיל'}});
  await addTimelineCard(page, 'לימודים אחרי התיכון', {y1:'2002',y2:'2005',nm:'מכללת תל אביב',rl:'עבודה סוציאלית',choices:{kd:'תואר ראשון',hw:'טוב',en:'סיים/ה'}});
  await addTimelineCard(page, 'עבודה', {y1:'2006',y2:'2021',nm:'מרכז קהילתי',rl:'רכזת',choices:{kd:'משרה מלאה',hw:'טוב',en:'עזב/ה בגלל קשיים או בריאות'}});
  await addTimelineCard(page, 'אירוע משמעותי', {y1:'2021',nm:'תאונת דרכים',choices:{kd:'תאונה או חבלת ראש',hw:'הרבה'}});
  await selectChoice(page, 'שעות שינה בלילה', '5-6');
  await textAnswer(page, 'שעת הליכה לישון ושעת קימה', '23:30–05:30');
  await selectChoice(page, 'איכות שינה', 'ירודה');
  await selectChoice(page, 'עייפות ביום', 'משמעותית');
  await selectChoice(page, 'בעיות שינה', 'יקיצות מרובות');
  await selectChoice(page, 'האם יש כאב מתמשך או חוזר?', 'כן');
  await selectChoice(page, 'סוג הכאב', 'כאבי ראש או מיגרנה');
  await textAnswer(page, 'פירוט ואיפה בגוף', 'כאבי ראש באזור המצח והרקות.');
  await selectChoice(page, 'תדירות', 'כמה פעמים בשבוע');
  await selectChoice(page, 'רמת כאב טיפוסית (0-10)', '4');
  await selectChoice(page, 'רמת כאב בימים הקשים (0-10)', '7');
  await selectChoice(page, 'הכאב משפיע על', 'ריכוז');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'היא שוכחת שיחות מהימים האחרונים, מתקשה לעקוב אחרי הוראות ארוכות ומתעייפת במהירות.');
  await selectChoice(page, 'מי שם לב לקשיים?', 'בן/בת זוג');
  await selectChoice(page, 'מה עוזר להתמודד?', 'תזכורות בטלפון או ביומן');
  await selectChoice(page, 'רישיון נהיגה', 'יש, עם בעיות');
  await textAnswer(page, 'סדר יום טיפוסי', 'קמה, מתארגנת לאט, מבצעת מטלות בבית ונחה בצהריים.');
  await textAnswer(page, 'תחומי עניין ותחביבים', 'גינון, מוזיקה ומפגשים עם חברות.');
  await selectChoice(page, 'חיי חברה', 'פעם בשבוע');
  await textAnswer(page, 'שינויים בולטים בתפקוד היומיומי', 'זקוקה ליותר תזכורות ועזרה בניהול התורים.');
  await textAnswer(page, 'רצונות ושאיפות לעתיד', 'לחזור בהדרגה לפעילות עצמאית ולחוג שבועי.');
  await selectGridRating(page, 'קשב וריכוז', 'איבוד חוט המחשבה באמצע שיחה', 'לפעמים', true);
  await selectGridRating(page, 'פעולות מורכבות', 'ניהול לוח זמנים ופגישות', 'עזרה חלקית', true);
  const summary = await makeSummary(page);
  await captureSummaryQualityCase(page, summary, testInfo, 'high-completion');
  const headings = await summary.locator(':scope > h3').allTextContents();
  const required = ['פסקת פתיחה','רקע אישי, התפתחותי ומשפחתי','אירוע הפגיעה ומהלכה עד היום','אבחונים קודמים','תלונות','סדר יום, מצב כיום ושאיפות'];
  for (const heading of required) expect(headings).toContain(heading);
  for (let i=1;i<required.length;i++) expect(headings.indexOf(required[i-1])).toBeLessThan(headings.indexOf(required[i]));
  for (const value of ['נבדקת דמה מלאה','השאלון מולא על ידי בן משפחה או אדם קרוב','בת זוג','רוסית','אוקראינה','סבתא מצד האם','תאונת דרכים','2021','2022','תיכון מקיף','שירות לאומי','מכללת תל אביב','מרכז קהילתי','כאבי ראש','יקיצות מרובות','גינון, מוזיקה ומפגשים עם חברות']) await expect(summary,'Missing expected content: '+value).toContainText(value);
  await expect(summary).not.toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).toContainText('אינו מוצג כדיווח ישיר של הנבדק/ת');
});

test('[treatment history] past and current treatment are routed to their correct report sections and detailed table', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'טיפול נפשי', 'בעבר');
  await selectChoice(page, 'סוג הטיפול', 'פסיכולוג או פסיכותרפיה');
  await textAnswer(page, 'טיפול: מתי ופירוט', 'טיפול פסיכולוגי שהתקיים בשנת 2018.');
  await selectChoice(page, 'הפרעת אכילה (אנורקסיה, בולימיה, אכילה בולמוסית או כל הפרעת אכילה אחרת)', 'כיום');
  await textAnswer(page, 'הפרעת אכילה: מאיזו שנה, ופירוט אם רוצים', 'החל בשנת 2024.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('טיפול נפשי בעבר');
  await expect(summary).toContainText('הפרעת אכילה כיום');
  const past = await locateSummaryValue(summary, 'טיפול נפשי בעבר');
  const current = await locateSummaryValue(summary, 'הפרעת אכילה כיום');
  expect(past.section).toBe('רקע אישי, התפתחותי ומשפחתי');
  expect(current.section).toBe('אירוע הפגיעה ומהלכה עד היום');
  await expect(summary).toContainText('פסיכולוג או פסיכותרפיה');
  await expect(summary).toContainText('טיפול פסיכולוגי שהתקיים בשנת 2018.');
  await expect(summary).toContainText('החל בשנת 2024.');
});

test('[treatment history] treatment details without a status remain in the detailed table and are flagged for review', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'טיפול נפשי', 'בעבר');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('טיפול נפשי בעבר');
  await expect(summary).toContainText('סומן טיפול נפשי, אך לא צוין מתי או פירוט. כדאי להשלים אם המידע זמין.');
});


test('[document] detailed answers and tables survive preview, Word export and print flow', async ({ page }) => {
  await page.addInitScript(() => {
    window.__printCalls = 0;
    window.print = () => { window.__printCalls += 1; };
  });
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק מסמך בדיקה');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018 ומטופל תרופתית.');
  await selectChoice(page, 'האם את/ה נוטל/ת תרופות באופן קבוע?', 'כן');

  const medication = await question(page, 'תרופות');
  const row = medication.locator('.row').first();
  const medicationFields = row.locator('input[type="text"]');
  await medicationFields.nth(0).fill('תרופת בדיקה');
  await medicationFields.nth(1).fill('10 מ״ג');
  await medicationFields.nth(2).fill('יתר לחץ דם');
  await medicationFields.nth(3).fill('2018');
  await row.locator('.pill[data-v="קבוע"]').click();

  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק מסמך בדיקה');
  await expect(summary).toContainText('יתר לחץ דם');
  await expect(summary).toContainText('2018');

  const document = page.locator('#docv');
  await expect(document).toContainText('חלק א: תשובות השאלון');
  await expect(document).toContainText('חלק ב: תקציר למאבחן');
  await expect(document).toContainText('תרופת בדיקה');
  await expect(document).toContainText('10 מ״ג');
  await expect(document.locator('table').first()).toBeVisible();
  expect(await document.locator('table').count()).toBeGreaterThanOrEqual(2);

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#vw1').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.doc$/);
  const filePath = await download.path();
  expect((await stat(filePath)).size).toBeGreaterThan(100);
  const exportedHtml = await readFile(filePath, 'utf8');
  expect(exportedHtml).toContain('נבדק מסמך בדיקה');
  expect(exportedHtml).toContain('תרופת בדיקה');
  expect(exportedHtml).toContain('חלק ב: תקציר למאבחן');

  await page.locator('#vw').click();
  await expect(page.locator('#pvw')).toBeVisible();
  await page.locator('#vw2').click();
  await expect(page.locator('#dlg')).toBeVisible();
  await page.locator('#go').click();
  await expect.poll(() => page.evaluate(() => window.__printCalls)).toBe(1);
});


test('[quality capture] concise complaint preserves the reported wording without unsupported interpretation', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק איכות תלונה');
  const complaint = 'מאבד חוט מחשבה באמצע שיחה, בעיקר בשיחות ארוכות.';
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', complaint);
  const summary = await makeSummary(page);
  await expect(summary).toContainText('מאבד חוט מחשבה באמצע שיחה');
  await expect(summary).toContainText('המידע מבוסס על דיווח עצמי');
  await expect(summary).not.toContainText('תפקודים ניהוליים');
  await expect(summary).not.toContainText('זיכרון פרוספקטיבי');
  await captureSummaryQualityCase(page, summary, testInfo, 'complaint-no-inference', [], {
    sourceComplaint: complaint,
    complaintPresent: true,
    unsupportedCognitiveInterpretationFound: false
  });
});

test('[quality capture] household information is retained and its narrative placement is reviewed', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק איכות מגורים');
  const household = 'בת זוג ושני ילדים';
  await textAnswer(page, 'מתגורר/ת עם', household);
  const summary = await makeSummary(page);
  await expect(summary).toContainText('מתגורר/ת עם ' + household);
  const record = await captureSummaryQualityCase(page, summary, testInfo, 'household-placement', [], {
    sourceHouseholdAnswer: household,
    answerRetainedSomewhereInSummary: true
  });
  const narrativeHeadings = new Set([
    'פסקת פתיחה',
    'רקע אישי, התפתחותי ומשפחתי',
    'אירוע הפגיעה ומהלכה עד היום',
    'אבחונים קודמים',
    'תלונות',
    'סדר יום, מצב כיום ושאיפות'
  ]);
  const narrative = record.output.sections
    .filter(section => narrativeHeadings.has(section.heading))
    .map(section => section.text)
    .join('\n');
  const inNarrative = narrative.includes(household);
  const inDetailedSection = record.output.text.includes('מגורים') && record.output.text.includes(household);
  const findings = [];
  if (!inNarrative && inDetailedSection) {
    findings.push('HOUSEHOLD_MISSING_FROM_NARRATIVE: התשובה מופיעה במידע המפורט אך לא בשש פסקאות התקציר.');
  }
  await captureSummaryQualityCase(page, summary, testInfo, 'household-placement-result', findings, {
    answerRetainedSomewhereInSummary: true,
    answerIncludedInNarrative: inNarrative,
    answerIncludedInDetailedSection: inDetailedSection
  });
  expect(inNarrative, 'Household information should appear in the narrative summary, not only in the detailed section').toBe(true);
});

test('[quality capture] contradictory negative family-history choice and free-text detail are surfaced for review', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק איכות היסטוריה משפחתית');
  await selectChoice(page, 'היסטוריה במשפחה (הורים, אחים, ילדים)', 'אין אף אחד');
  const familyDetail = 'סבתא מצד האם אובחנה עם דמנציה בשנות השמונים לחייה.';
  await textAnswer(page, 'משפחה: מי ומתי', familyDetail);
  const summary = await makeSummary(page);
  await expect(summary).not.toContainText('לא דווח על היסטוריה רפואית או נפשית במשפחה');
  await expect(summary).toContainText('סבתא מצד האם');
  await expect(summary).toContainText('נקודות להשלמה או לבירור');
  await expect(summary).toContainText('יש לברר את הסתירה');
  const text = await summary.innerText();
  const contradictionPresent =
    text.includes('לא דווח על היסטוריה רפואית או נפשית במשפחה') &&
    text.includes('סבתא מצד האם');
  const conflictFlagPresent = text.includes('יש לברר את הסתירה');
  const findings = contradictionPresent
    ? ['CONTRADICTORY_FAMILY_HISTORY: מוצגת שלילה לצד פירוט חיובי של היסטוריה משפחתית. נדרשת הבהרה.']
    : [];
  await captureSummaryQualityCase(page, summary, testInfo, 'family-history-conflict', findings, {
    selectedNegativeChoice: 'אין אף אחד',
    sourceFamilyDetail: familyDetail,
    contradictoryStatementsPresent: contradictionPresent,
    conflictFlagPresent
  });
  expect(contradictionPresent, 'A negative family-history statement must not remain beside positive detail').toBe(false);
  expect(conflictFlagPresent, 'The conflicting answers must be included in review flags').toBe(true);
});


test('[quality capture] empty answers do not leak internal values into the summary', async ({ page }, testInfo) => {
  await openApp(page);
  await textAnswer(page, 'שם מלא', 'נבדק ללא תשובות');
  const summary = await makeSummary(page);
  const text = await summary.innerText();
  expect(text).not.toMatch(/\b(?:false|true|undefined|null)\b/);
  expect(text).not.toMatch(/(?:^|[.:]\s)0(?:[.!?,;\s]|$)/m);
  await captureSummaryQualityCase(page, summary, testInfo, 'empty-no-internal-values', [], {
    noBooleanOrNullTokens: true,
    noNumericZeroSentinels: true
  });
});

test('[quality capture] a user-entered zero remains a valid answer', async ({ page }, testInfo) => {
  await openApp(page);
  await textAnswer(page, 'שם מלא', 'נבדק מספר אחים אפס');
  await textAnswer(page, 'מספר אחים ואחיות (לא כולל אותך)', '0');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('אחים');
  await expect(summary).toContainText('0');
  await captureSummaryQualityCase(page, summary, testInfo, 'valid-zero-answer', [], {
    sourceAnswer: '0',
    zeroPreserved: true
  });
});

test('[quality capture] selected sensory information appears in the narrative background', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק מידע חושי');
  await selectChoice(page, 'ראייה, שמיעה ומוטוריקה', 'משקפיים או עדשות');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('רקע חושי ומוטורי: משקפיים או עדשות');
  await captureSummaryQualityCase(page, summary, testInfo, 'sensory-background', [], {
    selectedSensoryInformation: 'משקפיים או עדשות',
    includedInNarrative: true
  });
});


test('[quality capture] negative development answer and free-text detail do not create contradictory statements', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סתירת התפתחות');
  await selectChoice(page, 'היריון, לידה והתפתחות', 'אין אף אחד');
  const detail = 'נמסר על עיכוב בהתפתחות הדיבור.';
  await textAnswer(page, 'פירוט', detail);
  const summary = await makeSummary(page);
  const text = await summary.innerText();
  expect(text).not.toContain('לא דווח על קשיים או אירועים חריגים בהיריון');
  await expect(summary).toContainText(detail);
  await expect(summary).toContainText('יש לברר את הסתירה');
  await captureSummaryQualityCase(page, summary, testInfo, 'development-history-conflict', [], {
    negativeChoice: 'אין אף אחד',
    detail,
    contradictoryNegativePhrasePresent: text.includes('לא דווח על קשיים או אירועים חריגים בהיריון')
  });
});

test('[quality capture] no-pain answer and pain details are flagged without a negative narrative', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סתירת כאב');
  await selectChoice(page, 'האם יש כאב מתמשך או חוזר?', 'לא');
  const detail = 'כאבי ראש באזור המצח והרקות.';
  // Simulate a previously saved detail that became hidden after the answer changed to "לא".
  await page.locator('#form .q[data-l="פירוט ואיפה בגוף"]').evaluate((q, value) => {
    const field = q.querySelector('textarea, input[type="text"]');
    field.value = value;
  }, detail);
  const summary = await makeSummary(page);
  const text = await summary.innerText();
  const negativeStatement = await locateSummaryValue(summary, 'נמסר שאין כאב מתמשך או חוזר');
  expect(negativeStatement.section).not.toBe('תלונות');
  await expect(summary).toContainText(detail);
  await expect(summary).toContainText('נמסר שאין כאב מתמשך או חוזר');
  await expect(summary).toContainText('יש לברר את הסתירה');
  await captureSummaryQualityCase(page, summary, testInfo, 'pain-history-conflict', [], {
    negativeChoice: 'לא',
    detail,
    negativeStatementSection: negativeStatement.section,
    negativeStatementExcludedFromComplaintNarrative: negativeStatement.section !== 'תלונות'
  });
});

test('[quality capture] invalid birth date is not used to calculate age', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק תאריך לא תקין');
  const q = await question(page, 'תאריך לידה');
  const parts = q.locator('input[type="text"]');
  await parts.nth(0).fill('31');
  await parts.nth(1).fill('02');
  await parts.nth(2).fill('2000');
  const summary = await makeSummary(page);
  const text = await summary.innerText();
  expect(text).not.toMatch(/בן\s+\d+|בת\s+\d+/);
  await expect(summary).toContainText('תאריך הלידה אינו תקין או נמצא בעתיד');
  await captureSummaryQualityCase(page, summary, testInfo, 'invalid-birth-date', [], {
    sourceBirthDate: '31.02.2000',
    ageWasNotCalculated: !/בן\s+\d+|בת\s+\d+/.test(text)
  });
});


test('[quality capture] medication as-needed details remain available when there is no regular medication use', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק תרופה לפי צורך');
  await selectChoice(page, 'האם את/ה נוטל/ת תרופות באופן קבוע?', 'לא');
  const medication = await question(page, 'תרופות');
  const row = medication.locator('.row').first();
  const fields = row.locator('input[type="text"]');
  await fields.nth(0).fill('משכך כאבים');
  await fields.nth(1).fill('500 מ״ג');
  await fields.nth(2).fill('כאבי ראש');
  await fields.nth(3).fill('2024');
  await selectMedicationUse(page, row, 'לפי צורך');
  await expect(row.locator('.pg input[type="hidden"]')).toHaveValue('לפי צורך');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נמסר שאין נטילה קבועה של תרופות');
  await expect(summary).toContainText('משכך כאבים');
  await expect(summary).toContainText('לפי צורך');
  const text = await summary.innerText();
  expect(text).not.toContain('יש לברר את הסתירה');
  await captureSummaryQualityCase(page, summary, testInfo, 'medication-as-needed-without-regular-use', [], {
    regularUseAnswer: 'לא',
    medicationName: 'משכך כאבים',
    use: 'לפי צורך',
    detailsPreserved: text.includes('משכך כאבים') && text.includes('לפי צורך')
  });
});

test('[quality capture] regular medication details conflict with a negative regular-use answer', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סתירת תרופות');
  await selectChoice(page, 'האם את/ה נוטל/ת תרופות באופן קבוע?', 'לא');
  const medication = await question(page, 'תרופות');
  const row = medication.locator('.row').first();
  const fields = row.locator('input[type="text"]');
  await fields.nth(0).fill('תרופה קבועה');
  await fields.nth(1).fill('10 מ״ג');
  await fields.nth(2).fill('יתר לחץ דם');
  await fields.nth(3).fill('2020');
  await selectMedicationUse(page, row, 'קבוע');
  await expect(row.locator('.pg input[type="hidden"]')).toHaveValue('קבוע');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('תרופה קבועה');
  await expect(summary).toContainText('יש לברר את הסתירה');
  await captureSummaryQualityCase(page, summary, testInfo, 'medication-regular-use-conflict', [], {
    regularUseAnswer: 'לא',
    medicationUse: 'קבוע',
    conflictFlagPresent: (await summary.innerText()).includes('יש לברר את הסתירה')
  });
});

test('[quality capture] none plus a positive medical option is flagged without dropping the positive information', async ({ page }, testInfo) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק בחירות רפואיות סותרות');
  const q = await question(page, 'נוירולוגי');
  await q.evaluate(root => {
    const none = [...root.querySelectorAll('label.o')].find(label => label.innerText.trim() === 'אין אף אחד');
    const positive = [...root.querySelectorAll('label.o')].find(label => label.innerText.trim() === 'חבלת ראש או אובדן הכרה');
    none.querySelector('input').checked = true;
    positive.querySelector('input').checked = true;
  });
  const summary = await makeSummary(page);
  await expect(summary).toContainText('חבלת ראש או אובדן הכרה');
  await expect(summary).toContainText('יש לברר את הסתירה');
  await captureSummaryQualityCase(page, summary, testInfo, 'medical-none-positive-conflict', [], {
    selectedOptions: ['אין אף אחד', 'חבלת ראש או אובדן הכרה'],
    positiveInformationPreserved: (await summary.innerText()).includes('חבלת ראש או אובדן הכרה')
  });
});


test('[summary quality] unknown development detail does not create a false contradiction, while positive detail is flagged', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק בדיקת אי-ידיעה');
  await selectChoice(page, 'היריון, לידה והתפתחות', 'לא יודע/ת');
  await textAnswer(page, 'פירוט', 'אין מידע זמין על ההתפתחות המוקדמת.');
  let summary = await makeSummary(page);
  await expect(summary).toContainText('אין מידע זמין על ההתפתחות המוקדמת');
  await expect(summary).not.toContainText('יש לברר את הסתירה');

  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק בדיקת מידע חיובי');
  await selectChoice(page, 'היריון, לידה והתפתחות', 'לא יודע/ת');
  await textAnswer(page, 'פירוט', 'נמסר על עיכוב בהתפתחות הדיבור.');
  summary = await makeSummary(page);
  await expect(summary).toContainText('נמסר על עיכוב בהתפתחות הדיבור');
  await expect(summary).toContainText('יש לברר את הסתירה');
});

test('[summary quality] same-year and overlapping timeline periods are not placed after onset; medical detail years are used cautiously', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק כרונולוגיה');
  await selectChoice(page, 'מתי התחילו הקשיים שבגללם פנית לאבחון?', 'בשנים האחרונות');
  await textAnswer(page, 'בערך מתי (שנה, אפשר בערך)', '2021');
  await selectChoice(page, 'נוירולוגי', 'חבלת ראש או אובדן הכרה');
  await textAnswer(page, 'נוירולוגי: פירוט', 'תאונת דרכים בשנת 2021 עם אובדן הכרה קצר.');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2019.');
  await addTimelineCard(page, 'עבודה', {y1:'2006',y2:'2021',nm:'מקום עבודה',rl:'עובד',choices:{kd:'משרה מלאה',hw:'טוב',en:'עזב/ה בגלל קשיים או בריאות'}});
  await addTimelineCard(page, 'אירוע משמעותי', {y1:'2021',nm:'תאונת דרכים',choices:{kd:'תאונה או חבלת ראש',hw:'הרבה'}});
  const summary = await makeSummary(page);
  await expect(summary).toContainText('מצבים רפואיים שצוינו לפני מועד תחילת הקשיים');
  await expect(summary).toContainText('מצבים רפואיים שלא ניתן למקם ביחס לתחילת הקשיים');
  await expect(summary).toContainText('שינויים במסלול החיים שלא ניתן למקם ביחס לתחילת הקשיים');
  await expect(summary).not.toContainText('שינויים שתוארו במסלול החיים לאחר מועד תחילת הקשיים');
});

test('[summary quality] reason text is introduced neutrally and life-history labels are not duplicated', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק ניסוח מסלול חיים');
  const reason = 'מאז תאונת דרכים יש קושי בזיכרון, עייפות וכאבי ראש.';
  await textAnswer(page, 'הסיבה העיקרית להגעה לאבחון', reason);
  await selectChoice(page, 'מין', 'נקבה');
  await addTimelineCard(page, 'תיכון', {y1:'1998',y2:'2001',nm:'תיכון עירוני א',rl:'מדעים',choices:{kd:'עיונית',hw:'ממוצע',en:'סיים/ה'}});
  await addTimelineCard(page, 'שירות צבאי או לאומי', {y1:'2001',y2:'2003',nm:'שירות לאומי',rl:'מזכירות',choices:{kd:'לאומי או אזרחי',hw:'טוב',en:'שחרור רגיל'}});
  const summary = await makeSummary(page);
  await expect(summary).toContainText('סיבת הפנייה כפי שנמסרה: ' + reason);
  await expect(summary).not.toContainText('הפנייה לאבחון נעשתה על רקע מאז');
  const narrative = await summary.innerText();
  expect(narrative).not.toContain('בתיכון בתיכון עירוני א');
  expect(narrative).not.toContain('בשירות לאומי או אזרחי בשירות לאומי');
  expect(narrative).toContain('סיימה את המסגרת');
});


test('[summary quality] medical year from one selected domain detail is retained, but multiple years remain unplaced', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק תאריך רפואי');
  await selectChoice(page, 'מתי התחילו הקשיים שבגללם פנית לאבחון?', 'בשנים האחרונות');
  await textAnswer(page, 'בערך מתי (שנה, אפשר בערך)', '2022');
  await selectChoice(page, 'נוירולוגי', 'חבלת ראש או אובדן הכרה');
  await textAnswer(page, 'נוירולוגי: פירוט', 'תאונת דרכים בשנת 2020.');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. שינוי בטיפול בשנת 2021.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נוירולוגי — חבלת ראש או אובדן הכרה (2020)');
  await expect(summary).toContainText('רפואי כללי — יתר לחץ דם');
  await expect(summary).not.toContainText('רפואי כללי — יתר לחץ דם (2018)');
  await expect(summary).toContainText('מצבים רפואיים שמועדם לא צוין');
});
test('[summary quality] no rating is not reported as absence of difficulty; explicit no-difficulty is distinct', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק ללא דירוגים');
  let summary = await makeSummary(page);
  let text = await summary.innerText();
  expect(text).not.toContain('לא סומנו קשיים תכופים');
  expect(text).not.toContain('לא סומנו פעולות שדורשות עזרה');

  await page.reload();
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק שסומן ללא קושי');
  const cognitive = await question(page, 'זיכרון');
  if (!(await cognitive.locator('.accb').isVisible())) await cognitive.locator('.acch').click();
  await cognitive.locator('.skip').check();
  const daily = await question(page, 'פעולות בסיסיות');
  if (!(await daily.locator('.accb').isVisible())) await daily.locator('.acch').click();
  await daily.locator('.skip').check();
  summary = await makeSummary(page);
  text = await summary.innerText();
  expect(text).toContain('לא תואר קושי בפריטים שנבדקו בתחום זה');
  expect(text).toContain('סומן שאין קושי בתחום התפקוד היומיומי');
  expect(text).not.toContain('לא סומנו קשיים תכופים');
});
