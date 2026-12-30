import { test, expect } from '@playwright/test';

const BASE = 'http://127.0.0.1:4173/index.html';
const errors = new WeakMap();

async function openApp(page) {
  errors.set(page, []);
  page.on('pageerror', error => errors.get(page).push(error.stack || error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.get(page).push('console: ' + message.text());
  });
  await page.addInitScript(() => localStorage.clear());
  await page.goto(BASE);
  await expect(page.locator('#go1')).toBeVisible();
  await page.locator('#go1').click();
  await expect(page.locator('#form > section[data-s="0"]')).toBeVisible();
}

async function question(page, label) {
  const found = await page.locator('#form .q[data-l]').evaluateAll((items, wanted) => {
    const index = items.findIndex(item => item.getAttribute('data-l') === wanted);
    if (index < 0) return null;
    return { index, section: Number(items[index].dataset.s) };
  }, label);
  expect(found, `Question not found by its stable data-l value: ${label}`).not.toBeNull();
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
  await page.locator('#mn button').nth(10).click();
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

test('[complex] complex history preserves medical and prior-assessment details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ב');
  await selectChoice(page, 'רפואי כללי', 'יתר לחץ דם');
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. מטופל תרופתית.');
  await selectChoice(page, 'אבחונים קודמים', 'נוירופסיכולוגי בבגרות');
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק סימולציה ב');
  await expect(summary).toContainText('יתר לחץ דם');
  await expect(summary).toContainText('2018');
  await expect(summary).toContainText('2024');
  await expect(summary).toContainText('זיכרון מילולי');
});

test('[proxy] family report is identified without claiming direct patient report', async ({ page }) => {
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

test('[joint] joint completion carries a general source warning only', async ({ page }) => {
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
  for (let i = 0; i < 40 && !(await siblings.isVisible()); i++) await page.locator('#nxt').click();
  await expect(siblings).toBeVisible();
  await siblings.fill('2');
  await expect(birthOrder).not.toHaveAttribute('data-hide');
  await siblings.fill('0');
  await expect(birthOrder).toHaveAttribute('data-hide', '');
  await page.locator('#mn button').nth(1).click();
  await expect(page.locator('#form > section[data-s="1"].on')).toBeVisible();
  await page.locator('#mn button').nth(10).click();
  const finalSection = page.locator('#form > section[data-s="10"]');
  await expect(finalSection).toHaveClass(/on/);
  await expect(finalSection.getByText('אני מצהיר/ה כי', { exact: true })).toBeVisible();
  await expect(finalSection.locator('input[data-l="שם מלא"]')).toBeVisible();
});
