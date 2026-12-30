import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script\\s*>/gi)]
  .filter((match) => match[1].trim());

if (scripts.length !== 1) {
  console.error(`Expected exactly one executable inline script; found ${scripts.length}.`);
  process.exit(1);
}

const match = scripts[0];
const contentStart = match.index + match[0].indexOf('>') + 1;
const sourceLine = html.slice(0, contentStart).split('\\n').length;

try {
  new vm.Script(match[1], {
    filename: 'index.html',
    lineOffset: sourceLine - 1,
  });
  console.log('Inline JavaScript syntax: OK');
} catch (error) {
  console.error('Inline JavaScript syntax error in index.html:');
  console.error(error.stack || error.message);
  process.exit(1);
}
