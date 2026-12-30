import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import * as acorn from 'acorn';
import * as espree from 'espree';
import { parseScript as parseMeriyah } from 'meriyah';
import { parse as parseBabel } from '@babel/parser';
import { parseSync as parseSwc } from '@swc/core';
import { parse as parseHtml5 } from 'parse5';
import { chromium } from 'playwright';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const results = [];
const selectedCheck = process.env.DIAG_CHECK;
function record(name, fn) {
  if (selectedCheck && !name.startsWith(selectedCheck + '.')) return;
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || 'OK' });
  } catch (error) {
    results.push({ name, ok: false, detail: error.stack || error.message });
  }
}
function locateScript(source) {
  const lower = source.toLowerCase();
  const open = lower.indexOf('<script');
  if (open < 0) throw new Error('No <script> tag found');
  const openEnd = source.indexOf('>', open);
  if (openEnd < 0) throw new Error('Unclosed <script> opening tag');
  const close = lower.indexOf('</script', openEnd + 1);
  if (close < 0) throw new Error('No closing </script> tag found');
  const closeEnd = source.indexOf('>', close);
  if (closeEnd < 0) throw new Error('Malformed closing </script> tag');
  const code = source.slice(openEnd + 1, close);
  const line = source.slice(0, openEnd + 1).split('\n').length;
  return { code, line, open, close, closeEnd };
}
const extracted = locateScript(html);
const code = extracted.code;
const filename = '/tmp/neuropsych-inline-check.js';
writeFileSync(filename, '\n'.repeat(extracted.line - 1) + code);

record('1. Inline script extraction and boundaries', () => {
  if (!code.trim() || extracted.close <= extracted.open || extracted.closeEnd <= extracted.close) {
    throw new Error('Inline script extraction returned an empty or invalid range');
  }
  return `Extracted ${code.length} characters from original HTML line ${extracted.line}`;
});
record('2. HTML5 parser structure', () => {
  const doc = parseHtml5(html);
  const found = [];
  const visit = (node) => {
    if (node.tagName === 'script') found.push(node);
    for (const child of node.childNodes || []) visit(child);
    if (node.content) visit(node.content);
  };
  visit(doc);
  if (found.length !== 1) throw new Error(`HTML5 parser found ${found.length} script elements`);
  const parsed = found[0].childNodes?.map((n) => n.value || '').join('') || '';
  if (parsed.trim() !== code.trim()) throw new Error('HTML5 parser extraction differs from source extraction');
  return 'HTML5 tree contains the same single inline script';
});
record('3. V8 vm.Script compile with original line offset', () => {
  new vm.Script(code, { filename: 'index.html', lineOffset: extracted.line - 1 });
  return 'V8 compilation passed';
});
record('4. Node --check with original line numbers', () => {
  const result = spawnSync(process.execPath, ['--check', filename], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim());
  return 'Node syntax check passed';
});
record('5. Acorn parser', () => {
  acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  return 'Acorn parsed script';
});
record('6. Espree parser', () => {
  espree.parse(code, { ecmaVersion: 'latest', sourceType: 'script', loc: true });
  return 'Espree parsed script';
});
record('7. Meriyah parser', () => {
  parseMeriyah(code, { next: true, loc: true });
  return 'Meriyah parsed script';
});
record('8. Babel parser', () => {
  parseBabel(code, { sourceType: 'script', errorRecovery: false });
  return 'Babel parsed script';
});
record('9. SWC parser', () => {
  const parsed = parseSwc(code, { syntax: 'ecmascript' });
  if (!parsed) throw new Error('SWC returned no syntax tree');
  return 'SWC parsed script';
});

if (!selectedCheck || selectedCheck === '10') {
const browserResult = await (async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.stack || error.message));
    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    if (errors.length) throw new Error(errors.join('\n---\n'));
    return { name: '10. Chromium browser parse and startup', ok: true, detail: 'No uncaught script errors during page load' };
  } catch (error) {
    return { name: '10. Chromium browser parse and startup', ok: false, detail: error.stack || error.message };
  } finally {
    await browser?.close();
  }
})();
results.push(browserResult);
}

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'} | ${result.name}`);
  console.log(result.detail);
}
try { unlinkSync(filename); } catch {}
const failed = results.filter((result) => !result.ok);
console.log(`\\nDiagnostic ${selectedCheck || 'all'} summary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
