// Upgrade path. Installations of the contest build that were in use before the 4 December 2026
// update hold records in the old format: audit records with an "actor" account id inside the
// hashed content, clearances with "by", baselines with "createdBy" (in the index and inside the
// hashed payload), settings with "updatedBy" and sample-data runs with "requestedBy". Clearance
// audit records may also hold @mentions (with account ids) in the stored field text.
//
// The new code must read them without error, still verify the audit chain and the baselines,
// never return the stored person to the browser or to Rovo, and never copy the old account id
// into a record it writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, drainQueue, projectCtx, issueCtx } from './fakes.js';
import { makeHandlers } from '../../src/backend/handlers.js';
import { makeActions } from '../../src/backend/actions.js';
import { K } from '../../src/backend/keys.js';
import { CHUNK_SIZE } from '../../src/backend/baselines.js';
import {
  SAMPLE_PLAN, canonicalJson, sha256Hex, GENESIS_HASH, splitChunks, joinChunks, verifyChain,
} from '../../src/engine/index.js';

const OLD = '557058:0f1d-old-format-person';
const OLD_FIELDS = /"(actor|by|createdBy|updatedBy|requestedBy)":/;
const REQ7 = SAMPLE_PLAN.issues.find((i) => i.ref === 'REQ-7').paragraphs;

const has = (value, needle) => JSON.stringify(value).includes(needle);

/**
 * Rewrites what the new code stored into the format the contest build wrote before the update:
 * every person field the old code set, mentions in cleared field text, and every hash recomputed
 * so the old-format chain and baselines are genuinely valid.
 */
async function toOldFormat(store, projectKey) {
  // The old build had no clean-up marker.
  await store.delete(K.legacyClean(projectKey));
  const cfg = await store.get(K.config(projectKey));
  await store.set(K.config(projectKey), { ...cfg, updatedBy: OLD });

  for (const [k, v] of [...store.map.entries()]) {
    if (k.startsWith(K.clearancePrefix(projectKey))) await store.set(k, { ...v, by: OLD });
  }
  const ptr = await store.get(K.seedProj(projectKey));
  const run = await store.get(K.seedRun(ptr.runId));
  await store.set(K.seedRun(ptr.runId), { ...run, requestedBy: OLD });

  const head = await store.get(K.auditHead(projectKey));
  const newHashBySeq = { 0: GENESIS_HASH };
  let prev = GENESIS_HASH;
  for (let seq = 1; seq <= head.seq; seq++) {
    const rec = await store.get(K.audit(projectKey, seq));
    delete rec.hash;
    rec.actor = OLD;
    rec.prevHash = prev;
    if (rec.type === 'LINK_CLEARED' || rec.type === 'UPSTREAM_CLEARED') {
      // The old build stored Jira's field text as it was, mentions included.
      rec.data.fields = rec.data.fields.map((f) => ({ ...f, after: `${f.after} Checked by [~accountid:${OLD}].` }));
    }
    if (rec.type === 'BASELINE_FROZEN') {
      const idx = await store.get(K.baselineIndex(projectKey));
      const meta = idx.items.find((b) => b.id === rec.subject.baselineId);
      const chunks = [];
      for (let n = 0; n < meta.chunks; n++) chunks.push(await store.get(K.baselineChunk(projectKey, meta.id, n)));
      const payload = JSON.parse(joinChunks(chunks));
      payload.createdBy = OLD;
      if (payload.auditHead) payload.auditHead = { seq: payload.auditHead.seq, hash: newHashBySeq[payload.auditHead.seq] };
      const json = canonicalJson(payload);
      const hash = sha256Hex(json);
      const parts = splitChunks(json, CHUNK_SIZE);
      for (let n = 0; n < parts.length; n++) await store.set(K.baselineChunk(projectKey, meta.id, n), parts[n]);
      await store.set(K.baselineIndex(projectKey), {
        items: idx.items.map((b) => (b.id === meta.id ? { ...b, hash, chunks: parts.length, createdBy: OLD } : b)),
      });
      rec.data = { ...rec.data, hash };
    }
    rec.hash = sha256Hex(canonicalJson(rec));
    await store.set(K.audit(projectKey, seq), rec);
    newHashBySeq[seq] = rec.hash;
    prev = rec.hash;
  }
  await store.set(K.auditHead(projectKey), { seq: head.seq, hash: prev });
  return { oldHeadSeq: head.seq, runId: ptr.runId };
}

test('records in the old format (actor, by, createdBy, updatedBy, requestedBy) are read, verified and never returned', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  const actions = makeActions(w.deps);
  const ctx = projectCtx('PUMP');
  const call = async (name, payload = {}, context = ctx) => {
    const r = await h[name]({ payload, context });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.error)}`);
    return r.data;
  };

  // Build real data with the current code: settings, the sample run (its baseline and audit
  // records), a link and an upstream clearance, and a second baseline.
  await call('project.useDefaults');
  const start = await call('seed.start');
  await drainQueue(w.queue, w.jobDeps);
  const run = await w.store.get(K.seedRun(start.runId));
  assert.equal(run.status, 'done');
  const key = (ref) => run.refToKey[ref];
  w.jira.edit(key('REQ-7'), 'description', [REQ7[0].replace('25 units', '20 units'), REQ7[1]]);
  const view0 = await call('project.getView');
  const [s1, s2] = view0.trace.links.filter((l) => l.state === 'SUSPECT');
  const u1 = view0.trace.upstream.find((u) => u.state === 'UPSTREAM_CHANGED');
  assert.ok(s1 && s2 && u1, 'the edit leaves two suspect links and an upstream flag');
  await call('link.clear', { downKey: s1.testKey, upKey: s1.itemKey, kind: 'link', fingerprint: s1.fingerprint, reason: 'Wording only; the limit is tested elsewhere.' });
  await call('link.clear', { downKey: u1.ctrlKey, upKey: u1.reqKey, kind: 'upstream', fingerprint: u1.fingerprint, reason: 'The control already covers the lower limit.' });
  await call('baseline.freeze', { name: 'Release 2.1', release: null });

  // Turn every stored record into the old format, with valid hashes.
  const { oldHeadSeq, runId } = await toOldFormat(w.store, 'PUMP');
  const stored = [...w.store.map.values()].map((v) => JSON.stringify(v)).join('\n');
  for (const f of ['"actor":', '"by":', '"createdBy":', '"updatedBy":', '"requestedBy":']) {
    assert.ok(stored.includes(f), `the old-format store has ${f}`);
  }
  const rawChain = [];
  for (let seq = 1; seq <= oldHeadSeq; seq++) rawChain.push(await w.store.get(K.audit('PUMP', seq)));
  assert.equal(verifyChain(rawChain).ok, true, 'the old-format chain is valid as stored');

  // Every read path. None may fail, and none may return the old account id or a person field.
  const responses = [];
  const read = async (name, payload, context) => {
    const data = await call(name, payload, context);
    responses.push({ name, data });
    return data;
  };
  // Write paths that echo a stored record, before the first view cleans anything: clearing an
  // already-cleared old clearance returns the stored clearance.
  const again = await read('link.clear', { downKey: s1.testKey, upKey: s1.itemKey, kind: 'link', fingerprint: s1.fingerprint, reason: 'Already cleared before the update.' });
  assert.equal(again.alreadyCleared, true);
  assert.equal((await w.store.get(K.config('PUMP'))).updatedBy, OLD, 'nothing is cleaned before a view');

  const view = await read('project.getView');
  // The first view removed the old id from every record that is not hashed, once.
  for (const [k, v] of w.store.map.entries()) {
    const hashed = (k.startsWith('bl:PUMP:') && !k.endsWith(':index')) || (k.startsWith('audit:PUMP:') && v?.seq <= oldHeadSeq);
    if (hashed) continue;
    assert.equal(has(v, OLD), false, `${k} still carries the old account id after the first view`);
  }
  assert.ok(await w.store.get(K.legacyClean('PUMP')), 'the clean-up marker is written');
  const writesBefore = w.store.ops.filter(([op]) => op === 'set').length;
  await read('project.getView', { onlyGaps: true });
  assert.equal(w.store.ops.filter(([op]) => op === 'set').length, writesBefore, 'the clean-up runs only once');
  const cleared = view.trace.links.find((l) => l.testKey === s1.testKey && l.itemKey === s1.itemKey);
  assert.equal(cleared.state, 'CLEARED', 'the old-format clearance still applies');
  assert.equal(view.trace.upstream.find((u) => u.ctrlKey === u1.ctrlKey && u.reqKey === u1.reqKey).state, 'CLEARED');
  assert.equal(view.seed.runId, runId);
  await read('project.getConfig');

  const impact = await read('link.getImpact', { downKey: s1.testKey, upKey: s1.itemKey });
  assert.equal(impact.entry.entry.clearance.reason,'Wording only; the limit is tested elsewhere.', 'the clearance is shown, without the person');
  await read('link.getImpact', { downKey: u1.ctrlKey, upKey: u1.reqKey });
  await read('issue.getPanel', {}, issueCtx(s1.itemKey));
  await read('issue.getPanel', {}, issueCtx(s1.testKey));

  const list = await read('baseline.list');
  assert.equal(list.length, 2);
  for (const b of list) {
    const got = await read('baseline.get', { id: b.id });
    assert.ok(got.payload.items.length > 0);
    const v = await read('baseline.verify', { id: b.id });
    assert.equal(v.ok, true, `old-format baseline ${b.name} verifies: ${JSON.stringify(v.problem)}`);
    assert.equal(v.auditMatches, true);
  }

  let page = await read('audit.list', { limit: 25 });
  const seen = [...page.records];
  while (page.nextBeforeSeq) {
    page = await read('audit.list', { limit: 25, beforeSeq: page.nextBeforeSeq });
    seen.push(...page.records);
  }
  assert.equal(seen.length, oldHeadSeq, 'every old record is listed');
  for (const rec of seen) assert.match(rec.hash, /^[0-9a-f]{64}$/);
  const clrRec = seen.find((r) => r.type === 'LINK_CLEARED');
  assert.match(clrRec.data.fields.find((f) => f.fieldId === 'description').after, /Checked by \[mention\]\./, 'a stored mention is shown as [mention]');
  const verified = await read('audit.verify');
  assert.equal(verified.ok, true, `the old-format chain verifies: ${JSON.stringify(verified)}`);
  assert.equal(verified.count, oldHeadSeq);

  await read('seed.status', { runId });
  await read('admin.seedStatus', { projectKey: 'PUMP' }, { extension: {}, moduleKey: 'tb-admin' });
  await read('admin.seedStatus', { projectKey: 'PUMP', runId }, { extension: {}, moduleKey: 'tb-admin' });
  await read('admin.listProjects', {}, { extension: {}, moduleKey: 'tb-admin' });
  await read('admin.health', { projectKey: 'PUMP' }, { extension: {}, moduleKey: 'tb-admin' });

  // Rovo actions read the same stored clearances and settings.
  const rovo = { context: { jira: { projectKey: 'PUMP' } } };
  for (const name of ['getReadiness', 'listSuspects', 'getTraceGaps']) {
    const out = JSON.parse(await actions[name]({ ...rovo, projectKey: 'PUMP' }, {}));
    assert.equal(out.error, undefined, `${name}: ${JSON.stringify(out.error)}`);
    responses.push({ name: `rovo ${name}`, data: out });
  }
  const ci = JSON.parse(await actions.getChangeImpact({ ...rovo, issueKey: s1.itemKey }, {}));
  assert.equal(ci.error, undefined, `getChangeImpact: ${JSON.stringify(ci.error)}`);
  responses.push({ name: 'rovo getChangeImpact', data: ci });

  for (const { name, data } of responses) {
    assert.equal(has(data, OLD), false, `${name} returned the old account id`);
    assert.doesNotMatch(JSON.stringify(data), OLD_FIELDS, `${name} returned a person field`);
  }

  // Writes after the upgrade: new records go on top of the old ones and never copy the old id.
  const s2now = view.trace.links.find((l) => l.testKey === s2.testKey && l.itemKey === s2.itemKey);
  assert.equal(s2now.state, 'SUSPECT');
  await call('link.createReverifyTask', { downKey: s2now.testKey, upKey: s2now.itemKey, note: 'Re-run after the update.' });
  await call('link.clear', { downKey: s2now.testKey, upKey: s2now.itemKey, kind: 'link', fingerprint: s2now.fingerprint, reason: 'Reviewed after the update; no retest needed.' });
  const fresh = await call('baseline.freeze', { name: 'Release 2.2', release: null });
  await call('project.saveConfig', { config: view.config });
  await call('seed.remove', { runId });
  await drainQueue(w.queue, w.jobDeps, w.queue.pushed.length - 1);
  assert.equal((await w.store.get(K.seedRun(runId))).status, 'removed');

  const head = await w.store.get(K.auditHead('PUMP'));
  assert.ok(head.seq > oldHeadSeq, 'new records were appended');
  for (let seq = oldHeadSeq + 1; seq <= head.seq; seq++) {
    const rec = await w.store.get(K.audit('PUMP', seq));
    assert.equal(has(rec, OLD), false, `new audit record #${seq} carries the old account id`);
    assert.equal('actor' in rec, false);
  }
  for (const [k, v] of w.store.map.entries()) {
    const oldChunk = k.startsWith('bl:PUMP:') && !k.endsWith(':index') && !k.startsWith(`bl:PUMP:${fresh.id}:`);
    const oldAudit = k.startsWith('audit:PUMP:') && v?.seq <= oldHeadSeq;
    if (oldChunk || oldAudit) continue; // old hashed records, kept as stored
    assert.equal(has(v, OLD), false, `${k} carries the old account id after a write`);
  }
  // The chain (old records, then new ones) and every baseline still verify.
  assert.equal((await call('audit.verify')).ok, true);
  for (const b of await call('baseline.list')) assert.equal((await call('baseline.verify', { id: b.id })).ok, true, b.name);
});
