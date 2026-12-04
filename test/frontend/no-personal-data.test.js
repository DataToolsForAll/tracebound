// The UI shows no stored person: no Actor or By column, no "cleared by", and no "The app" stand-in
// for a person. The only account id shown is the Jira changelog author of a change, read live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REASON_PRIVACY_HINT } from '../../src/frontend/lib/forms.js';

const FRONT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'frontend');
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const src = Object.fromEntries(walk(FRONT).filter((f) => /\.(js|jsx)$/.test(f)).map((f) => [f, readFileSync(f, 'utf8')]));

test('no frontend file reads a stored person field or shows an Actor / By column', () => {
  for (const [file, text] of Object.entries(src)) {
    assert.doesNotMatch(text, /\.(actor|createdBy|updatedBy|requestedBy)\b|clearance\.by\b/, file);
    assert.doesNotMatch(text, /content: '(Actor|By)'/, file);
    assert.doesNotMatch(text, />The app</, file);
  }
});

test('the only User component shows the live Jira changelog author', () => {
  const uses = Object.entries(src).flatMap(([file, text]) => [...text.matchAll(/<User accountId=\{([^}]*)\}/g)].map((m) => [file, m[1]]));
  assert.deepEqual(uses.map(([, expr]) => expr), ['f.changedBy']);
});

test('the clearance reason has a hint not to include personal details', () => {
  assert.match(REASON_PRIVACY_HINT, /personal details/);
  const modal = Object.entries(src).find(([f]) => f.endsWith('ImpactModal.jsx'))[1];
  assert.match(modal, /\{REASON_PRIVACY_HINT\}/);
});
