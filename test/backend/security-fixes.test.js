// Fixes from the 4 Dec 2026 security audit: seeder scope (baseline and removal), fresh visibility
// checks on stored data, the getChangeImpact permission check, the release-filter cap and no raw
// upstream error text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, drainQueue, projectCtx } from './fakes.js';
import { seededWorld } from './seeded.js';
import { makeHandlers } from '../../src/backend/handlers.js';
import { makeActions } from '../../src/backend/actions.js';
import { runLabel } from '../../src/backend/seeder.js';
import { K } from '../../src/backend/keys.js';
import { expectOk } from '../../src/backend/errors.js';
import { parseBody, NON_JSON_MESSAGE } from '../../src/backend/jiraClient.js';
import { checkRelease, MAX_RELEASE_LENGTH } from '../../src/backend/util.js';
import { visibleIssueKeys } from '../../src/backend/visibility.js';
import { createReverifyTask } from '../../src/backend/reverify.js';

const parse = (s) => JSON.parse(s);
const SECRET = 'Confidential: recall plan for lot 42';

// ---- 1a: the sample baseline covers only the run's own issues ----

test('1a sample baseline: a trace issue the run did not create is not read into the baseline', async () => {
  const w = makeWorld();
  // A pre-existing requirement under a security level the requester cannot see.
  const other = w.jira.addIssue({ key: 'PUMP-900', summary: SECRET, labels: ['trace-req'] });
  w.jira.state.hiddenFromUser.add(other.key);
  const h = makeHandlers(w.deps);
  const s = await h['seed.start']({ payload: {}, context: projectCtx() });
  assert.equal(s.ok, true, JSON.stringify(s.error));
  await drainQueue(w.queue, w.jobDeps);
  const run = await w.store.get(K.seedRun(s.data.runId));
  assert.equal(run.status, 'done', JSON.stringify(run.error));
  assert.equal(run.actual.readinessPct, 92); // the foreign requirement does not change the sample's numbers
  const idx = await w.store.get(K.baselineIndex('PUMP'));
  const meta = idx.items[0];
  const chunks = [];
  for (let n = 0; n < meta.chunks; n++) chunks.push(await w.store.get(K.baselineChunk('PUMP', meta.id, n)));
  const payload = JSON.parse(chunks.join(''));
  assert.equal(payload.items.length, 12);
  assert.ok(!chunks.join('').includes(SECRET));
  assert.ok(payload.items.every((i) => Object.values(run.refToKey).includes(i.key)));
  // The app's trace search was limited by key.
  const searches = w.jira.calls('POST', /^\/rest\/api\/3\/search\/jql$/).filter((c) => c.mode === 'app' && /labels in/.test(c.body.jql));
  assert.ok(searches.length > 0);
  for (const c of searches) assert.match(c.body.jql, /AND key in \(/);
});

// ---- 1b: removal deletes only the run's issues ----

test('1b remove: an issue someone else labelled with the run label is not deleted', async () => {
  const w = await seededWorld();
  const label = runLabel(w.runId);
  const foreign = w.jira.addIssue({ key: 'PUMP-500', summary: 'Not sample data', labels: [label] });
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  const run = await w.store.get(K.seedRun(w.runId));
  assert.equal(run.status, 'removed', JSON.stringify(run.error));
  assert.ok(w.jira.issue(foreign.key), 'the foreign issue still exists');
  assert.equal(w.jira.state.issues.size, 1);
  assert.equal(w.jira.calls('DELETE').length, 30);
  assert.ok(w.jira.calls('DELETE').every((c) => Object.values(w.run.refToKey).includes(c.path.split('/').pop())));
  assert.ok(run.warnings.some((x) => /1 other issue\(s\) carry the label/.test(x)));
});

test('1b remove: a run issue that lost the run label is skipped and reported', async () => {
  const w = await seededWorld();
  const k = w.key('REQ-3');
  w.jira.issue(k).fields.labels = ['trace-req'];
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  const run = await w.store.get(K.seedRun(w.runId));
  assert.equal(run.status, 'removed');
  assert.ok(w.jira.issue(k), `${k} was kept`);
  assert.deepEqual(run.skipped, [k]);
  assert.ok(run.warnings.some((x) => x.startsWith(`${k} no longer carries the label`)));
  assert.equal(w.jira.state.issues.size, 1);
  const audit = await w.call('audit.list');
  assert.equal(audit.data.records[0].data.skipped, 1);
});

test('1b remove: a run issue with a subtask the run did not create is skipped; nothing passes deleteSubtasks', async () => {
  const w = await seededWorld();
  const parent = w.key('TEST-2');
  const sub = w.jira.addIssue({ key: 'PUMP-600', summary: 'Someone else\'s subtask', typeId: '10002', parentKey: parent });
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  const run = await w.store.get(K.seedRun(w.runId));
  assert.equal(run.status, 'removed', JSON.stringify(run.error));
  assert.ok(w.jira.issue(parent), 'parent kept');
  assert.ok(w.jira.issue(sub.key), 'foreign subtask kept');
  assert.deepEqual(run.skipped, [parent]);
  assert.ok(run.warnings.some((x) => x === `${parent} has 1 subtask(s) the sample run did not create, so it was not deleted.`));
  assert.ok(!run.warnings.some((x) => x.includes(sub.key)), 'the foreign subtask key is not named');
  for (const c of w.jira.calls('DELETE')) assert.equal(c.query.deleteSubtasks, undefined);
});

test('1b remove: a subtask the run created is deleted before its parent, without deleteSubtasks', async () => {
  const w = await seededWorld();
  const parent = w.key('TEST-2');
  const childRef = 'TEST-3';
  const child = w.key(childRef);
  // Make one run issue a subtask of another (both recorded in refToKey).
  w.jira.issue(child).fields.parent = { key: parent };
  w.jira.issue(parent).fields.subtasks.push({ id: w.jira.issue(child).id, key: child });
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  const run = await w.store.get(K.seedRun(w.runId));
  assert.equal(run.status, 'removed', JSON.stringify(run.error));
  assert.equal(w.jira.state.issues.size, 0);
  assert.deepEqual(run.skipped, []);
  const order = w.jira.calls('DELETE').map((c) => c.path.split('/').pop());
  assert.ok(order.indexOf(child) < order.indexOf(parent));
});

// ---- 2: stored data needs Browse projects and a fresh visibility check ----

test('2 baseline, audit and seed handlers require Browse projects', async () => {
  const w = await seededWorld();
  const bl = await w.call('baseline.list');
  const id = bl.data[0].id;
  w.jira.state.perms.BROWSE_PROJECTS = false;
  for (const [name, payload] of [['baseline.list', {}], ['baseline.get', { id }], ['baseline.verify', { id }], ['audit.list', {}], ['audit.verify', {}], ['seed.status', { runId: w.runId }]]) {
    const r = await w.call(name, payload);
    assert.equal(r.ok, false, name);
    assert.equal(r.error.code, 'FORBIDDEN', name);
    assert.match(r.error.message, /Browse projects/, name);
  }
});

test('2 a user who can see everything gets the same baseline, audit and run as before', async () => {
  const w = await seededWorld();
  w.demoEdit();
  const t14 = w.key('TEST-14');
  const req7 = w.key('REQ-7');
  const view = await w.call('project.getView');
  const entry = view.data.trace.links.find((l) => l.testKey === t14 && l.itemKey === req7);
  const clr = await w.call('link.clear', { kind: 'link', downKey: t14, upKey: req7, fingerprint: entry.fingerprint, reason: 'Wording only, no change to the limit.' });
  assert.equal(clr.ok, true, JSON.stringify(clr.error));
  const bl = await w.call('baseline.list');
  const got = await w.call('baseline.get', { id: bl.data[0].id });
  assert.equal(got.ok, true, JSON.stringify(got.error));
  assert.equal(got.data.hiddenCount, 0);
  assert.equal(got.data.payload.items.length, 12);
  const audit = await w.call('audit.list');
  assert.equal(audit.data.hiddenCount, 0);
  assert.equal(audit.data.records.length, audit.data.headSeq);
  assert.ok(audit.data.records.some((r) => r.type === 'LINK_CLEARED'));
  const st = await w.call('seed.status', { runId: w.runId });
  assert.deepEqual(st.data.run.refToKey, w.run.refToKey);
  assert.equal(st.data.run.hiddenIssues, undefined);
  assert.equal(view.data.seed.hiddenIssues, undefined);
  // getView reuses its own search: no extra visibility call when every run issue is in it.
  const before = w.jira.calls('POST', /issue\/bulkfetch$/).length;
  await w.call('project.getView');
  assert.equal(w.jira.calls('POST', /issue\/bulkfetch$/).length, before);
});

test('2 records about issues the user cannot see are omitted, with a hidden count', async () => {
  const w = await seededWorld();
  w.demoEdit();
  const t14 = w.key('TEST-14');
  const req7 = w.key('REQ-7');
  const view = await w.call('project.getView');
  const entry = view.data.trace.links.find((l) => l.testKey === t14 && l.itemKey === req7);
  await w.call('link.clear', { kind: 'link', downKey: t14, upKey: req7, fingerprint: entry.fingerprint, reason: 'Wording only, no change to the limit.' });
  // REQ-7 now gets an issue security level the user is not in.
  w.jira.state.hiddenFromUser.add(req7);

  const audit = await w.call('audit.list');
  assert.equal(audit.ok, true, JSON.stringify(audit.error));
  assert.ok(!audit.data.records.some((r) => r.type === 'LINK_CLEARED'), 'the clearance with before/after text is omitted');
  assert.equal(audit.data.hiddenCount, 1);
  assert.ok(audit.data.records.some((r) => r.type === 'SEED_STARTED'), 'records naming no issue are kept');
  assert.ok(!JSON.stringify(audit.data).includes('25 units'));

  const bl = await w.call('baseline.list');
  const got = await w.call('baseline.get', { id: bl.data[0].id });
  assert.equal(got.data.hiddenCount, 1);
  assert.ok(!got.data.payload.items.some((i) => i.key === req7));
  assert.ok(!JSON.stringify(got.data.payload).includes(req7));
  assert.equal(got.data.payload.items.length, 11);
  // Verification still covers the stored payload.
  const v = await w.call('baseline.verify', { id: bl.data[0].id });
  assert.equal(v.data.ok, true);

  const st = await w.call('seed.status', { runId: w.runId });
  assert.equal(st.data.run.hiddenIssues, 1);
  assert.ok(!Object.values(st.data.run.refToKey).includes(req7));
  assert.equal(st.data.run.refToId['REQ-7'], undefined);
  const v2 = await w.call('project.getView');
  assert.equal(v2.data.seed.hiddenIssues, 1);
  assert.ok(!Object.values(v2.data.seed.refToKey).includes(req7));
});

test('2 visibleIssueKeys: bulk calls of at most 100 keys, invalid keys never sent, 429 reported', async () => {
  const w = makeWorld();
  for (let n = 1; n <= 150; n++) w.jira.addIssue({ key: `PUMP-${n}`, summary: `I${n}` });
  w.jira.state.hiddenFromUser.add('PUMP-7');
  const keys = [...Array.from({ length: 150 }, (_, i) => `PUMP-${i + 1}`), 'bad key', 'PUMP-7'];
  const vis = await visibleIssueKeys(w.jira.asUser, keys, { projectKey: 'PUMP', known: new Set(['PUMP-1']) });
  assert.equal(vis.size, 149);
  assert.ok(!vis.has('PUMP-7'));
  const calls = w.jira.calls('POST', /issue\/bulkfetch$/);
  assert.deepEqual(calls.map((c) => c.body.issueIdsOrKeys.length), [100, 49]);
  assert.ok(calls.every((c) => c.mode === 'user'));
  w.jira.override(({ path }) => (path === '/rest/api/3/issue/bulkfetch' ? { ok: false, status: 429, json: null, retryAfter: 3 } : undefined));
  await assert.rejects(visibleIssueKeys(w.jira.asUser, ['PUMP-2']), (e) => e.code === 'RATE_LIMITED' && e.retryAfter === 3);
});

// ---- 3: getChangeImpact checks Browse projects ----

test('3 getChangeImpact: Browse projects is checked first, like the other actions', async () => {
  const w = await seededWorld();
  const ok = parse(await w.actions.getChangeImpact({ issueKey: w.key('REQ-7') }, {}));
  assert.equal(ok.data.role, 'req');
  w.jira.state.perms.BROWSE_PROJECTS = false;
  const n = w.jira.calls('POST', /search\/jql$/).length;
  const e = parse(await w.actions.getChangeImpact({ issueKey: w.key('REQ-7') }, {}));
  assert.equal(e.error.code, 'FORBIDDEN');
  assert.match(e.error.message, /read change impact/);
  assert.equal(w.jira.calls('POST', /search\/jql$/).length, n, 'no issue was read');
});

// ---- 4: release filter is capped ----

test('4 release filter longer than 255 characters is rejected with VALIDATION everywhere', async () => {
  assert.equal(checkRelease(''), null);
  assert.equal(checkRelease(null), null);
  assert.equal(checkRelease('x'.repeat(MAX_RELEASE_LENGTH)), 'x'.repeat(255));
  assert.throws(() => checkRelease('x'.repeat(256)), (e) => e.code === 'VALIDATION');
  const w = await seededWorld();
  const long = 'v'.repeat(256);
  const g = await w.call('project.getView', { release: long });
  assert.equal(g.error.code, 'VALIDATION');
  const f = await w.call('baseline.freeze', { name: 'x', release: long });
  assert.equal(f.error.code, 'VALIDATION');
  const a = parse(await w.actions.getReadiness({ projectKey: 'PUMP', release: long }, {}));
  assert.equal(a.error.code, 'VALIDATION');
  const b = parse(await w.actions.getTraceGaps({ projectKey: 'PUMP', release: long }, {}));
  assert.equal(b.error.code, 'VALIDATION');
  const ok = await w.call('project.getView', { release: 'v'.repeat(255) });
  assert.equal(ok.ok, true);
});

// ---- 5: no raw upstream text ----

test('5 a non-JSON Jira body is replaced by a generic message; the status code is kept', () => {
  const html = '<html><body>Internal proxy error at node 10.2.3.4 token=abc</body></html>';
  assert.deepEqual(parseBody(html), { message: NON_JSON_MESSAGE });
  assert.equal(parseBody(''), null);
  assert.deepEqual(parseBody('{"errorMessages":["x"]}'), { errorMessages: ['x'] });
  try {
    expectOk({ ok: false, status: 502, json: parseBody(html) }, { endpoint: 'GET /x', as: 'user' });
    assert.fail('expected a throw');
  } catch (e) {
    assert.match(e.message, /Jira returned 502 for GET \/x/);
    assert.ok(!e.message.includes('proxy'));
  }
  try {
    expectOk({ ok: false, status: 400, json: { errorMessages: ['bad'], errors: { summary: 'too long' }, secret: 'raw' } }, { endpoint: 'POST /y', as: 'user' });
    assert.fail('expected a throw');
  } catch (e) {
    assert.deepEqual(e.details, { status: 400, fields: ['summary'] });
  }
});

test('5 re-verification task: a 400 from Jira reports the status and field ids, not Jira\'s text', async () => {
  const w = await seededWorld();
  w.demoEdit();
  w.jira.state.requiredField = 'customfield_10050';
  w.jira.override(({ method, path }) => (method === 'POST' && path === '/rest/api/3/issue'
    ? { ok: false, status: 400, json: { errorMessages: ['Raw upstream text that must not leak'], errors: { customfield_10050: 'Secret field help' } }, retryAfter: null } : undefined));
  await assert.rejects(
    createReverifyTask({ jira: w.jira.asUser, store: w.store, now: w.now }, { projectKey: 'PUMP', downKey: w.key('TEST-14'), upKey: w.key('REQ-7') }),
    (e) => {
      assert.equal(e.code, 'JIRA_ERROR');
      assert.equal(e.status, 400);
      assert.equal(e.message, 'Jira returned 400 and refused to create the task.');
      assert.match(e.hint, /customfield_10050/);
      assert.ok(!JSON.stringify({ m: e.message, h: e.hint, d: e.details }).includes('Raw upstream'));
      assert.ok(!JSON.stringify(e.details).includes('Secret field help'));
      return true;
    },
  );
});

test('makeActions and makeHandlers wiring is unchanged for the resolver key list', () => {
  const keys = Object.keys(makeHandlers({}));
  for (const k of ['baseline.list', 'baseline.get', 'baseline.verify', 'audit.list', 'audit.verify', 'seed.status']) assert.ok(keys.includes(k));
  assert.equal(typeof makeActions({}).getChangeImpact, 'function');
});
