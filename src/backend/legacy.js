// Records written before the 4 December 2026 update. Installations of the contest build that were
// in use before then hold records with the Atlassian account id of the person who acted:
//   audit records     "actor"        inside the hashed content (cannot be removed: it would break the chain)
//   baselines         "createdBy"    in the index entry and inside the hashed payload
//   clearances        "by"
//   settings          "updatedBy"
//   sample-data runs  "requestedBy"
// and clearance audit records may hold @mentions in the stored field text. Hash verification runs
// on the records as stored; everything returned to the browser or to Rovo goes through these
// helpers first, so the stored person is never shown or returned. Records the app rewrites (the
// baseline index, a sample-data run) are written back without the field, so the old id is never
// copied into a new record. cleanLegacyPeople removes the field once per project from every record
// that is not hashed (settings, clearances, the baseline index, finished sample-data runs).
import { K, queryAll } from './keys.js';
import { redactPeople } from './clearances.js';

export const LEGACY_PERSON_FIELDS = Object.freeze(['actor', 'by', 'createdBy', 'updatedBy', 'requestedBy']);

/** A shallow copy without the person fields older builds wrote; anything else is returned as is. */
export function withoutPeople(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = { ...value };
  for (const f of LEGACY_PERSON_FIELDS) delete out[f];
  return out;
}

/**
 * An audit record as returned to a reader: no actor, and @mentions or account ids in cleared field
 * text replaced with [mention]. The stored record is not changed and still verifies; its hash is
 * returned as stored.
 */
export function auditRecordForReader(rec) {
  const out = withoutPeople(rec);
  if (out && Array.isArray(out.data?.fields)) {
    out.data = {
      ...out.data,
      fields: out.data.fields.map((f) => (f && typeof f === 'object'
        ? { ...f, before: redactPeople(f.before), after: redactPeople(f.after) }
        : f)),
    };
  }
  return out;
}

const hasPerson = (v) => !!v && typeof v === 'object' && LEGACY_PERSON_FIELDS.some((f) => f in v);
const UNFINISHED_RUN = new Set(['queued', 'running', 'removing']);

/** Re-reads the record just before writing, so a copy the app has just rewritten is not replaced. */
async function stripStored(store, key) {
  const v = await store.get(key);
  if (hasPerson(v)) await store.set(key, withoutPeople(v));
}

/**
 * One-time, idempotent removal of the old account id from the project's records that are not
 * hashed: settings updatedBy, clearance by, baseline index createdBy and requestedBy on finished
 * sample-data runs (an unfinished run is rewritten without it by its job). Audit records and
 * baseline snapshots are left as stored, because their hashes cover the field. A marker key
 * stops it from running again.
 */
export async function cleanLegacyPeople(store, projectKey) {
  if (await store.get(K.legacyClean(projectKey))) return false;
  await stripStored(store, K.config(projectKey));
  for (const r of await queryAll(store, K.clearancePrefix(projectKey))) {
    if (hasPerson(r.value)) await stripStored(store, r.key);
  }
  const idx = await store.get(K.baselineIndex(projectKey));
  if (Array.isArray(idx?.items) && idx.items.some(hasPerson)) {
    await store.set(K.baselineIndex(projectKey), { ...idx, items: idx.items.map(withoutPeople) });
  }
  for (const r of await queryAll(store, K.seedRunPrefix)) {
    const run = r.value;
    if (run?.projectKey === projectKey && hasPerson(run) && !UNFINISHED_RUN.has(run.status)) await stripStored(store, r.key);
  }
  await store.set(K.legacyClean(projectKey), { schema: 1, done: true });
  return true;
}

/** A stored sample-data run without requestedBy (null when missing). */
export async function readSeedRun(store, runId) {
  const run = (await store.get(K.seedRun(runId))) ?? null;
  return withoutPeople(run);
}
