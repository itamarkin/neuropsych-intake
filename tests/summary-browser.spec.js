import { test, expect } from '@playwright/test';




async function openApp(page) {
  await page.addInitScript(() => { addEventListener('error', e => console.log('SCRIPT_ERROR_LOCATION:', e.message, e.filename, e.lineno, e.colno)); });
  page.on('pageerror', error => console.log('PAGEERROR:', error.stack || error.message));
  page.on('console', message => { if (message.type() === 'error') console.log('BROWSER CONSOLE:', message.text()); });
  await page.goto('http://127.0.0.1:4173/index.html');
  console.log('BEFORE START:', await page.locator('#form').innerHTML());
  await page.locator('#go1').click();
  await page.waitForTimeout(500);
  console.log('AFTER START:', (await page.locator('#form').innerHTML()).slice(0,1200));
  await expect(page.locator('#form h2').first()).toBeAttached({timeout:5000});
  await expect(page.locator('#form .q[data-l]').first()).toBeVisible();
}
async function textAnswer(page, label, value) {
  const q = page.locator('.q[data-l]').filter({ has: page.locator('input,textarea') }).filter({ hasText: label }).first();
  const field = q.locator('textarea, input[type=text], input[type=date]').first();
  await field.fill(value);
}
async function selectChoice(page, question, choice) {
  const q = page.locator('.q[data-l]').filter({ hasText: question }).first();
  await q.getByText(choice, { exact: true }).click();
}
async function makeSummary(page) {
  await page.locator('#pdf').click();
  await page.locator('#dlg #no').click();
  return page.locator('#out .sumb');
}

test('simulation 1: concise self-report keeps short answers and unknown information', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה א');
  await textAnswer(page, 'משפחה: מי ומתי', 'לא יודע/ת');
  await textAnswer(page, 'במילים שלך: מה הקשיים שאתם מרגישים, ומה הכי מפריע?', 'שוכח פגישות. זה מפריע בעבודה.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק סימולציה א');
  await expect(summary).toContainText('לא יודע/ת');
  await expect(summary).toContainText('שוכח פגישות');
  await expect(summary).toContainText('רקע משפחתי');
});

test('simulation 2: complex history preserves medical and prior-assessment details', async ({ page }) => {
  await openApp(page);
  await selectChoice(page, 'מי ממלא את השאלון?', 'המאובחן/ת');
  await textAnswer(page, 'שם מלא', 'נבדק סימולציה ב');
  const medical = page.locator('.q[data-l="רפואי כללי"]');
  await medical.getByText('יתר לחץ דם', { exact: true }).click();
  await textAnswer(page, 'רפואי כללי: פירוט', 'אובחן בשנת 2018. מטופל תרופתית.');
  const previous = page.locator('.q[data-l="אבחונים קודמים"]');
  await previous.getByText('נוירופסיכולוגי בבגרות', { exact: true }).click();
  await textAnswer(page, 'אבחונים: שנה וממצאים עיקריים', '2024: קושי בזיכרון מילולי ובקשב.');
  const summary = await makeSummary(page);
  await expect(summary).toContainText('נבדק סימולציה ב');
  await expect(summary).toContainText('יתר לחץ דם');
  await expect(summary).toContainText('2018');
  await expect(summary).toContainText('2024');
  await expect(summary).toContainText('זיכרון מילולי');
});

test('simulation 3: proxy completion is identified as family report', async ({ page }) => {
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
});
