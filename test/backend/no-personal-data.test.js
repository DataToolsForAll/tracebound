// No personal data is stored. Every resolver handler and every Rovo action runs against the fake
// site with a distinctive caller account id; then every key and value in the fake KVS, every
// queue payload and every console line is scanned. The caller id must appear nowhere, and neither
// may the account id, name or email of a Jira changelog author or of an assignee (those are read
// from Jira live and may be shown, but are never written by the app).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, drainQueue } from './fakes.js';
import { makeHandlers, RESOLVER_KEYS } from '../../src/backend/handlers.js';
import { makeActions } from '../../src/backend/actions.js';
import { K } from '../../src/backend/keys.js';
import { DEFAULT_CONFIG, SAMPLE_PLAN } from '../../src/engine/index.js';

const CALLER = '712020:test-caller-id';
const AUTHOR = '712020:changelog-author-id';
const AUTHOR_NAME = 'Distinctive Author Name';
const AUTHOR_EMAIL = 'distinctive.author@example.test';
const ASSIGNEE = '712020:assignee-id';
const TEXT_FIELD = 'customfield_10040';
const FORBIDDEN = [CALLER, AUTHOR, AUTHOR_NAME, AUTHOR_EMAIL, ASSIGNEE];

const REQ7 = SAMPLE_PLAN.issues.find((i) => i.ref === 'REQ-7').paragraphs;

test('no resolver handler or Rovo action writes an account id, name or email to storage, a queue payload or a log line', async () => {
  const logs = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
  for (const m of methods) {
    console[m] = (...args) => {
      logs.push(args.map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      }).join(' '));
    };
  }
  try {
    const w = makeWorld();
    const h = makeHandlers(w.deps);
    const actions = makeActions(w.deps);
    const called = new Set();
    // The caller id is in every place Forge may put it: context.accountId and principal.accountId.
    const project = { accountId: CALLER, principal: { accountId: CALLER }, extension: { project: { key: 'PUMP' } } };
    const admin = { accountId: CALLER, principal: { accountId: CALLER }, extension: {}, moduleKey: 'tb-admin' };
    const issueCtx = (key) => ({ accountId: CALLER, principal: { accountId: CALLER }, extension: { issue: { key }, project: { key: 'PUMP' } } });
    const call = async (name, payload = {}, context = project, { mustSucceed = true } = {}) => {
      called.add(name);
      const r = await h[name]({ payload, context });
      if (mustSucceed) assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.error)}`);
      return r;
    };
    // Rovo: the documented invocation context, plus an accountId inside payload.context.
    const invocation = { installContext: 'ari:cloud:jira::site/1', principal: { accountId: CALLER }, accountId: CALLER };
    const rovoCtx = { cloudId: 'c', moduleKey: 'm', accountId: CALLER, jira: { projectKey: 'PUMP' } };
    const act = async (name, payload) => {
      const out = JSON.parse(await actions[name]({ ...payload, context: rovoCtx }, invocation));
      assert.equal(out.error, undefined, `${name}: ${JSON.stringify(out.error)}`);
      return out;
    };

    // Settings, then sample data (queue consumer included). A people field (user picker) is refused,
    // because its history is display names; a text custom field is accepted.
    await call('project.useDefaults');
    const refused = await call('project.saveConfig', { config: { ...DEFAULT_CONFIG, substantiveFieldIds: ['summary', 'description', 'customfield_10050'] } }, project, { mustSucceed: false });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'CONFIG_INVALID');
    await call('project.saveConfig', { config: { ...DEFAULT_CONFIG, substantiveFieldIds: ['summary', 'description', TEXT_FIELD] } });
    await call('project.getConfig');
    await call('project.issueTypes');
    const start = await call('seed.start');
    await drainQueue(w.queue, w.jobDeps);
    const run = await w.store.get(K.seedRun(start.data.runId));
    assert.equal(run.status, 'done');
    const key = (ref) => run.refToKey[ref];

    // Jira data that names people: a changelog author with name and email, a test assignee, and
    // @mentions (wiki markup carrying an account id, as Jira writes them into the changelog) in the
    // description and in a text custom field that is configured as substantive.
    w.jira.edit(key('REQ-7'), 'description', [`${REQ7[0].replace('25 units', '20 units')} Ask [~accountid:${AUTHOR}] to confirm.`, REQ7[1]], { author: AUTHOR });
    w.jira.issue(key('REQ-7')).fields[TEXT_FIELD] = 'Limit confirmed by pharmacy.';
    w.jira.edit(key('REQ-7'), TEXT_FIELD, `Limit confirmed by [~accountid:${CALLER}] and ${ASSIGNEE}.`, { author: AUTHOR });
    for (const issue of w.jira.state.issues.values()) {
      for (const hist of issue.changelog) {
        if (hist.author?.accountId === AUTHOR) Object.assign(hist.author, { displayName: AUTHOR_NAME, emailAddress: AUTHOR_EMAIL, avatarUrls: { '48x48': 'https://avatar.example.test/a.png' } });
      }
    }
    for (const t of SAMPLE_PLAN.issues.filter((i) => i.role === 'test')) {
      const issue = w.jira.issue(key(t.ref));
      if (issue) issue.fields.assignee = { accountId: ASSIGNEE, displayName: AUTHOR_NAME, emailAddress: AUTHOR_EMAIL };
    }

    const view = await call('project.getView');
    await call('project.getView', { onlyGaps: true });
    const suspects = view.data.trace.links.filter((l) => l.state === 'SUSPECT');
    const upstream = view.data.trace.upstream.filter((u) => u.state === 'UPSTREAM_CHANGED');
    assert.ok(suspects.length >= 2, 'the demo edit leaves at least two suspect links');
    assert.ok(upstream.length >= 1, 'the demo edit leaves an upstream flag');
    const [s1, s2] = suspects;
    const u1 = upstream[0];

    // The changelog author really flows through the app (read live from Jira) ...
    const impact = await call('link.getImpact', { downKey: s1.testKey, upKey: s1.itemKey });
    assert.ok(JSON.stringify(impact.data).includes(AUTHOR), 'positive control: the live author id is returned');

    // ... and every write path runs.
    const task = await call('link.createReverifyTask', { downKey: s1.testKey, upKey: s1.itemKey, note: 'Please re-run after the limit change.' });
    assert.equal(task.data.created, true);
    assert.equal(w.jira.issue(task.data.taskKey).fields.assignee?.accountId, ASSIGNEE, 'positive control: the assignee was copied in Jira');
    await call('link.clear', { downKey: s1.testKey, upKey: s1.itemKey, kind: 'link', fingerprint: s1.fingerprint, reason: 'Typo-level change only; the limit is tested elsewhere.' });
    await call('link.clear', { downKey: u1.ctrlKey, upKey: u1.reqKey, kind: 'upstream', fingerprint: u1.fingerprint, reason: 'The control already covers the lower limit.' });
    // Positive control: the cleared field text, mentions replaced, is in the stored audit records.
    const clearedRecs = [...w.store.map.values()].filter((v) => v && (v.type === 'LINK_CLEARED' || v.type === 'UPSTREAM_CLEARED'));
    assert.equal(clearedRecs.length, 2);
    for (const rec of clearedRecs) {
      const ids = rec.data.fields.map((f) => f.fieldId);
      assert.ok(ids.includes('description') && ids.includes(TEXT_FIELD), `cleared fields: ${ids}`);
      const desc = rec.data.fields.find((f) => f.fieldId === 'description');
      assert.match(desc.after, /20 units.*Ask \[mention\] to confirm\./s);
      assert.equal(rec.data.fields.find((f) => f.fieldId === TEXT_FIELD).after, 'Limit confirmed by [mention] and [mention].');
    }
    const frozen = await call('baseline.freeze', { name: 'Release 2.1', release: null });
    await call('baseline.list');
    await call('baseline.get', { id: frozen.data.id });
    await call('baseline.verify', { id: frozen.data.id });
    await call('audit.list', { limit: 25 });
    const verified = await call('audit.verify');
    assert.equal(verified.data.ok, true);
    await call('issue.getPanel', {}, issueCtx(s1.itemKey));
    await call('seed.status', { runId: start.data.runId });

    // Rovo actions (the GET ones and the CREATE one).
    for (const name of ['getReadiness', 'listSuspects', 'getTraceGaps']) await act(name, { projectKey: 'PUMP' });
    await act('getChangeImpact', { issueKey: s2.itemKey });
    const rovoTask = await act('createReverification', { testKey: s2.testKey, itemKey: s2.itemKey, note: 'Created from Rovo.' });
    assert.ok(rovoTask.data.taskKey);

    // Admin page.
    await call('admin.health', { projectKey: 'PUMP' }, admin);
    await call('admin.health', {}, admin);
    await call('admin.listProjects', {}, admin);
    await call('admin.seedStatus', { projectKey: 'PUMP' }, admin);

    // Remove the sample, load it again from the admin page, remove that too.
    await call('seed.remove', { runId: start.data.runId });
    await drainQueue(w.queue, w.jobDeps, w.queue.pushed.length - 1);
    const again = await call('admin.seedStart', { projectKey: 'PUMP' }, admin);
    await drainQueue(w.queue, w.jobDeps, w.queue.pushed.length - 1);
    await call('admin.seedStatus', { projectKey: 'PUMP', runId: again.data.runId }, admin);
    await call('admin.seedRemove', { projectKey: 'PUMP', runId: again.data.runId }, admin);
    await drainQueue(w.queue, w.jobDeps, w.queue.pushed.length - 1);
    assert.equal((await w.store.get(K.seedRun(again.data.runId))).status, 'removed');

    // Every resolver handler and every Rovo action ran.
    assert.deepEqual([...called].sort(), [...RESOLVER_KEYS].sort(), 'every resolver handler is exercised');
    assert.deepEqual(Object.keys(actions).sort(), ['createReverification', 'getChangeImpact', 'getReadiness', 'getTraceGaps', 'listSuspects']);

    // The scan: every key and value in storage, every queue payload, every log line.
    assert.ok(w.store.map.size > 20, 'the store holds the records that were written');
    const haystacks = [
      ...[...w.store.map.entries()].map(([k, v]) => ({ where: `KVS ${k}`, text: `${k} ${JSON.stringify(v)}` })),
      ...w.queue.pushed.map((b, i) => ({ where: `queue payload ${i}`, text: JSON.stringify(b) })),
      ...logs.map((l, i) => ({ where: `log line ${i}`, text: l })),
    ];
    for (const { where, text } of haystacks) {
      for (const needle of FORBIDDEN) assert.equal(text.includes(needle), false, `${where} contains ${needle}`);
    }
    // No stored record has a field meant for a person.
    const personFields = /"(actor|by|createdBy|updatedBy|requestedBy|accountId|displayName|emailAddress|avatarUrls|changedBy|author|assignee)":/;
    for (const [k, v] of w.store.map.entries()) assert.doesNotMatch(JSON.stringify(v), personFields, `KVS ${k}`);
  } finally {
    for (const m of methods) console[m] = saved[m];
  }
});
