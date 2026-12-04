// People data in stored field text: clearance records replace @mentions and account ids, and
// people fields (user or group pickers) cannot be saved as substantive fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, projectCtx, drainQueue } from './fakes.js';
import { makeHandlers } from '../../src/backend/handlers.js';
import { redactPeople } from '../../src/backend/clearances.js';
import { substantiveFieldProblems } from '../../src/backend/jiraOps.js';
import { DEFAULT_CONFIG } from '../../src/engine/index.js';
import { K } from '../../src/backend/keys.js';

test('redactPeople replaces wiki mentions, legacy mentions and bare account ids, and nothing else', () => {
  assert.equal(redactPeople('Ask [~accountid:712020:0a1b2c3d-4e5f-6789-abcd-ef0123456789] now.'), 'Ask [mention] now.');
  assert.equal(redactPeople('Ask [~jsmith] and [~accountid:5b10ac8d82e05b22cc7d4ef5].'), 'Ask [mention] and [mention].');
  assert.equal(redactPeople('Owner 712020:0a1b2c3d-4e5f-6789-abcd-ef0123456789 signed.'), 'Owner [mention] signed.');
  const plain = 'Dose limit 20 units at 10:30, see [link|https://x.test] and {code}a[0]{code}.';
  assert.equal(redactPeople(plain), plain);
  assert.equal(redactPeople(null), null);
  assert.equal(redactPeople('(text not available)'), '(text not available)');
});

test('saveConfig refuses user, multi-user and group picker fields and unknown fields; accepts a text field', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  const save = (ids) => h['project.saveConfig']({ payload: { config: { ...DEFAULT_CONFIG, substantiveFieldIds: ['summary', 'description', ...ids] } }, context: projectCtx() });
  for (const id of ['customfield_10050', 'customfield_10051', 'customfield_10052', 'customfield_99999']) {
    const r = await save([id]);
    assert.equal(r.ok, false, id);
    assert.equal(r.error.code, 'CONFIG_INVALID', id);
    assert.match(r.error.message, new RegExp(id), id);
  }
  const mixed = await save(['customfield_10040', 'customfield_10050']);
  assert.equal(mixed.ok, false);
  assert.equal((await w.store.get(K.config('PUMP'))) ?? null, null, 'nothing was saved');
  const ok = await save(['customfield_10040']);
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
  assert.deepEqual(ok.data.config.substantiveFieldIds, ['summary', 'description', 'customfield_10040']);
});

test('saveConfig with custom fields fails closed when the field list cannot be read; defaults need no field read', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  w.jira.override(({ method, path }) => (method === 'GET' && path === '/rest/api/3/field' ? { ok: false, status: 500, json: { errorMessages: ['boom'] }, retryAfter: null } : null));
  const r = await h['project.saveConfig']({ payload: { config: { ...DEFAULT_CONFIG, substantiveFieldIds: ['summary', 'description', 'customfield_10040'] } }, context: projectCtx() });
  assert.equal(r.ok, false);
  const before = w.jira.calls('GET', /^\/rest\/api\/3\/field$/).length;
  const d = await h['project.saveConfig']({ payload: { config: DEFAULT_CONFIG }, context: projectCtx() });
  assert.equal(d.ok, true, JSON.stringify(d.error));
  assert.equal(w.jira.calls('GET', /^\/rest\/api\/3\/field$/).length, before, 'no field read for summary and description only');
});

test('substantiveFieldProblems accepts select and labels-like fields', async () => {
  const jira = {
    mode: 'user',
    get: async () => ({ ok: true, status: 200, json: [
      { id: 'customfield_1', name: 'Severity', schema: { type: 'option' } },
      { id: 'customfield_2', name: 'Tags', schema: { type: 'array', items: 'string' } },
      { id: 'customfield_3', name: 'Due', schema: { type: 'date' } },
      { id: 'customfield_4', name: 'Something', schema: { type: 'any' } },
    ] }),
  };
  const problems = await substantiveFieldProblems(jira, ['customfield_1', 'customfield_2', 'customfield_3', 'customfield_4']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /customfield_4/);
});

test('settings saved before the update that name a people field: a new clearance stores no names from it', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  const call = async (name, payload = {}) => {
    const r = await h[name]({ payload, context: projectCtx('PUMP') });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.error)}`);
    return r.data;
  };
  await call('project.useDefaults');
  const start = await call('seed.start');
  await drainQueue(w.queue, w.jobDeps);
  const run = await w.store.get(K.seedRun(start.runId));
  // Old-format settings, never checked: a user picker and a text field as extra fields.
  const cfg = await w.store.get(K.config('PUMP'));
  await w.store.set(K.config('PUMP'), { ...cfg, substantiveFieldIds: ['summary', 'description', 'customfield_10050', 'customfield_10040'] });
  const req7 = run.refToKey['REQ-7'];
  w.jira.edit(req7, 'customfield_10050', 'Alice Example');
  w.jira.edit(req7, 'customfield_10040', 'Dose limit is 20 units.');
  const view = await call('project.getView');
  const s = view.trace.links.find((l) => l.state === 'SUSPECT' && l.itemKey === req7);
  assert.ok(s, 'the people-field change makes a link suspect');
  await call('link.clear', { downKey: s.testKey, upKey: s.itemKey, kind: 'link', fingerprint: s.fingerprint, reason: 'Reviewed: the approver change does not affect the test.' });
  const head = await w.store.get(K.auditHead('PUMP'));
  const rec = await w.store.get(K.audit('PUMP', head.seq));
  assert.equal(rec.type, 'LINK_CLEARED');
  assert.equal(JSON.stringify(rec).includes('Alice Example'), false, 'the name is not stored');
  const people = rec.data.fields.find((f) => f.fieldId === 'customfield_10050');
  assert.equal(people.after, '(not stored: not a text field)');
  const text = rec.data.fields.find((f) => f.fieldId === 'customfield_10040');
  assert.match(text.after, /20 units/, 'a text field keeps its text');
});

test('a clearance stores no custom field text when the field list cannot be read', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  const call = async (name, payload = {}) => {
    const r = await h[name]({ payload, context: projectCtx('PUMP') });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.error)}`);
    return r.data;
  };
  await call('project.useDefaults');
  const start = await call('seed.start');
  await drainQueue(w.queue, w.jobDeps);
  const run = await w.store.get(K.seedRun(start.runId));
  const cfg = await w.store.get(K.config('PUMP'));
  await w.store.set(K.config('PUMP'), { ...cfg, substantiveFieldIds: ['summary', 'description', 'customfield_10040'] });
  const req7 = run.refToKey['REQ-7'];
  w.jira.edit(req7, 'customfield_10040', 'Dose limit is 20 units.');
  const view = await call('project.getView');
  const s = view.trace.links.find((l) => l.state === 'SUSPECT' && l.itemKey === req7);
  assert.ok(s);
  w.jira.override(({ method, path }) => (method === 'GET' && path === '/rest/api/3/field' ? { ok: false, status: 500, json: { errorMessages: ['boom'] }, retryAfter: null } : null));
  await call('link.clear', { downKey: s.testKey, upKey: s.itemKey, kind: 'link', fingerprint: s.fingerprint, reason: 'Reviewed: wording only, no retest needed.' });
  const head = await w.store.get(K.auditHead('PUMP'));
  const rec = await w.store.get(K.audit('PUMP', head.seq));
  assert.equal(rec.data.fields.find((f) => f.fieldId === 'customfield_10040').after, '(not stored: not a text field)');
});
