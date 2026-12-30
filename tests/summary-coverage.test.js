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
  assert.match(summary, /const medq=qf\('תרופות'\)/, 'Medication rows must be collected.');
  assert.match(summary, /tdata\(\)\.R/, 'Timeline entries must be collected.');
  assert.match(summary, /function summary\(out\)/);
});

test('the seven report content blocks are present in the expected order', () => {
  const headings = [
    '1. פסקת פתיחה',
    '2. רקע אישי, התפתחותי ומשפחתי',
    '3. אירוע הפגיעה ומהלכה עד היום',
    '4. אבחונים קודמים',
    '5. תלונות',
    '6. סדר יום ומצב כיום',
    '7. שאיפות ומטרות'
  ];
  const positions = headings.map(h => summary.indexOf("H('" + h + "')"));
  assert.ok(positions.every(p => p >= 0), 'One or more required report blocks are missing.');
  assert.deepEqual([...positions].sort((a,b) => a-b), positions, 'Report blocks are not in the required order.');
});

test('unknown medical answers are preserved rather than treated as negative answers', () => {
  assert.match(summary, /const no=v=>!v\|\|\['אין אף אחד','לא','אין'\]\.includes\(v\)/);
  assert.doesNotMatch(summary, /const no=v=>[^;]*'לא יודע\/ת'/);
});

test('family history is generated in section 2 and not section 3', () => {
  const familyParagraph = summary.indexOf("NP('רקע משפחתי'");
  const section2 = summary.indexOf("H('2. רקע אישי, התפתחותי ומשפחתי')");
  const section3 = summary.indexOf("H('3. אירוע הפגיעה ומהלכה עד היום')");
  assert.ok(familyParagraph > section2 && familyParagraph < section3);
  assert.doesNotMatch(summary.slice(section3), /רקע משפחתי/);
});

test('informant identity is made explicit for proxy and joint completion', () => {
  assert.match(summary, /השאלון מולא על ידי בן משפחה או אדם קרוב/);
  assert.match(summary, /השאלון מולא במשותף/);
  assert.ok(summary.includes('אינו מוצג כדיווח ישיר של הנבדק/ת'));
});
