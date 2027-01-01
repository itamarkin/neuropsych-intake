import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dStart = source.indexOf('const D=[');
const dEnd = source.indexOf('\nconst ACC=', dStart);
const sStart = source.indexOf('function summary(out)');
const sEnd = source.indexOf('\nfunction mk()', sStart);
assert.ok(dStart >= 0 && dEnd > dStart, 'Could not locate the questionnaire definition (D).');
assert.ok(sStart >= 0 && sEnd > sStart, 'Could not locate summary(out).');
const questionnaire = source.slice(dStart, dEnd);
const summary = source.slice(sStart, sEnd);

// These fields are intentionally handled through a shared helper, are administrative,
// or are represented by a derived value rather than by their literal label.
const explicitRoutes = {
  'מי ממלא את השאלון?': 'who() and the clinician-facing source flag',
  'תאריך לידה': 'ageOf() in the opening paragraph',
  'ילדים': 'kidsText() in the personal-background paragraph',
  'שליטה בעברית: דיבור': 'the shared Hebrew proficiency loop',
  'שליטה בעברית: קריאה': 'the shared Hebrew proficiency loop',
  'שליטה בעברית: כתיבה': 'the shared Hebrew proficiency loop',
  'נוירולוגי': 'MEDY/MC medical-condition collector',
  'נוירולוגי: פירוט': 'MEDY detail collector and medical table',
  'נוירו-התפתחותי': 'MEDY/MC medical-condition collector',
  'נוירו-התפתחותי: פירוט': 'MEDY detail collector and medical table',
  'רפואי כללי': 'MEDY/MC medical-condition collector',
  'רפואי כללי: פירוט': 'MEDY detail collector and medical table',
  'נפשי: פירוט': 'MEDY detail collector and medical table',
  'טלפון': 'contact detail; intentionally excluded from the clinical narrative',
  'דוא״ל': 'contact detail; intentionally excluded from the clinical narrative',
  'כתובת נוכחית': 'contact detail; intentionally excluded from the clinical narrative',
  'איש קשר (שם, קרבה, טלפון)': 'administrative emergency contact; intentionally excluded from the clinical narrative',
  'אני מצהיר/ה כי': 'consent declaration; intentionally excluded from the clinical narrative',
  'תאריך': 'signature date; intentionally excluded from the clinical narrative'
};

function questionnaireLabels() {
  return [...new Set([...questionnaire.matchAll(/\b(?:f|c|m)\('([^']*)'/g)].map(match => match[1]))];
}

test('every fixed questionnaire field has a declared route into the summary or an explicit exclusion', () => {
  const labels = questionnaireLabels();
  const missing = labels.filter(label =>
    !summary.includes("'" + label + "'") &&
    !summary.includes('"' + label + '"') &&
    !Object.hasOwn(explicitRoutes, label)
  );
  assert.deepEqual(missing, [], 'Fields without a traceable summary route: ' + missing.join(', '));
  for (const [label, reason] of Object.entries(explicitRoutes)) {
    assert.ok(labels.includes(label), 'Stale exception: ' + label);
    assert.ok(reason.length > 8, 'Each exception must explain its route or exclusion: ' + label);
  }
});

test('shared question types have explicit summary collectors', () => {
  assert.match(summary, /q\.k=='g'/, 'Grouped cognitive and daily-function items must be collected.');
  assert.match(summary, /q\.k=='s'/, 'Substance-use questions must be collected.');
  assert.match(summary, /const medRows=rawTableRows\('תרופות'\)/, 'Medication rows must be collected through the shared table reader.');
  assert.match(summary, /tdata\(\)\.R/, 'Timeline entries must be collected.');
  assert.match(summary, /function summary\(out\)/);
});

test('the six report sections are present in the expected order', () => {
  const headings = [
    'פסקת פתיחה',
    'רקע אישי, התפתחותי ומשפחתי',
    'אירוע הפגיעה ומהלכה עד היום',
    'אבחונים קודמים',
    'תלונות',
    'סדר יום, מצב כיום ושאיפות'
  ];
  const positions = headings.map(h => summary.indexOf("H('" + h + "')"));
  assert.ok(positions.every(p => p >= 0), 'One or more required report sections are missing.');
  assert.deepEqual([...positions].sort((a,b) => a-b), positions, 'Report sections are not in the required order.');
});

test('personal, language, education and routine fields use the structured narrative builders', () => {
  const section2 = summary.indexOf("H('רקע אישי, התפתחותי ומשפחתי')");
  const section3 = summary.indexOf("H('אירוע הפגיעה ומהלכה עד היום')");
  const section6 = summary.indexOf("H('סדר יום, מצב כיום ושאיפות')");
  const detailed = summary.indexOf("H('מידע מפורט לעיון המאבחן')");
  assert.ok(section2 >= 0 && section3 > section2 && section6 > section3 && detailed > section6);
  const background = summary.slice(section2, section3);
  const current = summary.slice(section6, detailed);
  for (const label of ['מספר אחים ואחיות (לא כולל אותך)','במקום ה-כמה את/ה בין האחים? (1 = הבכור/ה)','תעסוקת האב','תעסוקת האם','שנת נישואים','שנת גירושים','יד דומיננטית']) {
    assert.ok(summary.includes("F('" + label + "')") || summary.includes("choiceText('" + label + "')"), 'Family field is not collected: ' + label);
  }
  assert.match(summary, /const familySentences=\[\]/);
  assert.match(summary, /NPG\('רקע משפחתי ואישי',familySentences\)/);
  assert.match(summary, /const languageSentences=\[\]/);
  assert.match(summary, /NPG\('רקע לשוני',languageSentences\)/);
  assert.match(summary, /const lifeNarrative=r=>/);
  assert.match(summary, /NPG\('השכלה, שירות ותעסוקה'/);
  assert.match(summary, /const routine=clean\(\[/);
  assert.match(current, /if\(routine\.length\)NP\('סדר יום, עיסוקים ונהיגה',routine\)/);
  assert.match(summary, /F\('תחומי עניין ותחביבים'\)/);
  assert.match(summary, /F\('סדר יום טיפוסי'\)/);
  assert.match(summary, /C\('רישיון נהיגה'\)/);
  assert.ok(background.includes("NPG('רקע רפואי ונפשי במשפחה',familyHistory)"), 'Family history is not routed to section 2.');
});
test('unknown medical answers are preserved rather than treated as negative answers', () => {
  assert.match(summary, /const no=v=>!v\|\|\['אין אף אחד','לא','אין'\]\.includes\(v\)/);
  assert.doesNotMatch(summary, /const no=v=>[^;]*'לא יודע\/ת'/);
});

test('family history is generated in the personal and family background section', () => {
  const familyParagraph = summary.indexOf("NPG('רקע רפואי ונפשי במשפחה',familyHistory)");
  const section2 = summary.indexOf("H('רקע אישי, התפתחותי ומשפחתי')");
  const section3 = summary.indexOf("H('אירוע הפגיעה ומהלכה עד היום')");
  assert.ok(familyParagraph > section2 && familyParagraph < section3);
  assert.doesNotMatch(summary.slice(section3), /NP\('רקע רפואי ונפשי במשפחה'/);
});

test('informant identity is made explicit for proxy and joint completion', () => {
  assert.match(summary, /השאלון מולא על ידי בן משפחה או אדם קרוב/);
  assert.match(summary, /השאלון מולא במשותף/);
  assert.ok(summary.includes('אינו מוצג כדיווח ישיר של הנבדק/ת'));
});

test('conditional fields have explicit prerequisites in the product rules', () => {
  assert.match(source, /WH\(\['שנת נישואים'\],'מצב משפחתי',\['נשוי\/אה','גרוש\/ה','אלמן\/ה','פרוד\/ה'\]\)/);
  assert.match(source, /WH\(\['שנת גירושים'\],'מצב משפחתי',\['גרוש\/ה'\]\)/);
  assert.match(source, /const ml=selOf\(qf\('שפת אם'\)\),nh=ml\.length>0&&!ml\.includes\('עברית'\)/);
  assert.match(source, /'שנים בארץ וגיל תחילת עברית','שליטה בעברית: דיבור','שליטה בעברית: קריאה','שליטה בעברית: כתיבה'/);
});
