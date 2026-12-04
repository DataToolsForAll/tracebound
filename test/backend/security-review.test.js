// Independent review of the 4 Dec 2026 security fixes: gaps found and closed in review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drainQueue } from './fakes.js';
import { seededWorld } from './seeded.js';
import { runLabel, runSeed } from '../../src/backend/seeder.js';
import { K } from '../../src/backend/keys.js';

test('review: crash-resume does not adopt an older issue that was relabelled and renamed to a plan ref', async () => {
  const w = await seededWorld();
  const run = await w.store.get(K.seedRun(w.runId));
  const ref = 'REQ-3';
  const orig = w.key(ref);
  const summary = w.jira.issue(orig).fields.summary;
  // The run's own issue is gone; an issue created an hour before the run now carries its label and summary.
  w.jira.state.issues.delete(orig);
  const old = w.jira.addIssue({ key: 'PUMP-700', summary, labels: ['trace-req', runLabel(w.runId)], created: Date.parse(run.startedAt) - 3600_000 });
  const refToKey = { ...run.refToKey };
  const refToId = { ...run.refToId };
  delete refToKey[ref];
  delete refToId[ref];
  await w.store.set(K.seedRun(w.runId), { ...run, status: 'running', phase: 'create', refToKey, refToId, actual: null });
  const r = await runSeed(w.jobDeps, { runId: w.runId });
  assert.equal(r.status, 'done');
  const after = await w.store.get(K.seedRun(w.runId));
  assert.notEqual(after.refToKey[ref], old.key, 'the older issue was not adopted');
  assert.ok(after.refToKey[ref], 'a fresh issue was created for the ref');
  // So removal leaves it alone.
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  assert.ok(w.jira.issue(old.key), 'the older issue still exists after removal');
});

test('review: removal skips a run issue that was moved (Jira answers with another key)', async () => {
  const w = await seededWorld();
  const k = w.key('REQ-4');
  const label = runLabel(w.runId);
  w.jira.state.overrides.push(({ method, path }) => (method === 'GET' && path === `/rest/api/3/issue/${k}`
    ? { ok: true, status: 200, json: { id: '99999', key: 'OTHER-1', fields: { labels: [label], subtasks: [] } }, retryAfter: null }
    : null));
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  const run = await w.store.get(K.seedRun(w.runId));
  assert.equal(run.status, 'removed', JSON.stringify(run.error));
  assert.deepEqual(run.skipped, [k]);
  assert.ok(!w.jira.calls('DELETE').some((c) => c.path.endsWith(`/${k}`) || c.path.endsWith('/OTHER-1')));
});

test('review: seed.remove needs Browse projects, even for a run that is already removed', async () => {
  const w = await seededWorld();
  await w.call('seed.remove', { runId: w.runId });
  await drainQueue(w.queue, w.jobDeps, 1);
  w.jira.state.perms.BROWSE_PROJECTS = false;
  const r = await w.call('seed.remove', { runId: w.runId });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'FORBIDDEN');
});

test('review: seed.start and seed.remove return the run filtered like seed.status (refToKey, skipped, error)', async () => {
  const w = await seededWorld();
  const hidden = w.key('REQ-5');
  w.jira.state.hiddenFromUser.add(hidden);
  const again = await w.call('seed.start');
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.equal(again.data.hiddenIssues, 1);
  assert.ok(!Object.values(again.data.refToKey).includes(hidden));

  const run = await w.store.get(K.seedRun(w.runId));
  await w.store.set(K.seedRun(w.runId), {
    ...run, status: 'failed', skipped: [hidden],
    error: { code: 'JIRA_PERMISSION', message: `Jira returned 403 when the app deleted ${hidden}.`, hint: `Look at ${hidden}.`, phase: 'remove' },
  });
  const st = await w.call('seed.status', { runId: w.runId });
  assert.equal(st.ok, true, JSON.stringify(st.error));
  assert.deepEqual(st.data.run.skipped, []);
  const names = (s) => new RegExp(`${hidden}(?![0-9])`).test(s);
  assert.ok(!names(JSON.stringify(st.data.run)), 'the hidden key is not named anywhere');
  const rm = await w.call('seed.remove', { runId: w.runId });
  assert.equal(rm.ok, true, JSON.stringify(rm.error));
  assert.ok(!names(JSON.stringify(rm.data)));
});
