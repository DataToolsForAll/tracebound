// Fresh visibility checks for stored records. Baselines, audit records and sample-data runs are
// stored by the app and carry issue keys, summaries and before/after field text, so before they
// are returned they are filtered to the issues the caller can browse now (issue security levels
// included). Fails closed: an issue that was deleted, moved or cannot be read counts as hidden.
import { expectOk } from './errors.js';
import { chunk, isIssueKey } from './util.js';

export const VISIBILITY_BATCH = 100; // POST /rest/api/3/issue/bulkfetch takes at most 100 issues

/**
 * The keys among `keys` the caller can browse. One POST /rest/api/3/issue/bulkfetch per 100 keys
 * (it returns only issues the caller may see and lists the rest under issueErrors). Keys in
 * `known` (already read as this caller) are not asked again. A 429 surfaces as RATE_LIMITED
 * through expectOk after the client's own rate-limit retry.
 * @param {{mode:string, post:Function}} jira  asUser
 * @param {string[]} keys
 * @param {{projectKey?:string, known?:Set<string>}} [opts]
 * @returns {Promise<Set<string>>}
 */
export async function visibleIssueKeys(jira, keys, { projectKey, known } = {}) {
  const visible = new Set();
  const ask = [];
  for (const k of new Set((keys ?? []).filter(isIssueKey))) {
    if (known?.has(k)) visible.add(k);
    else ask.push(k);
  }
  for (const group of chunk(ask, VISIBILITY_BATCH)) {
    const res = await jira.post('/rest/api/3/issue/bulkfetch', { issueIdsOrKeys: group, fields: ['summary'] });
    const json = expectOk(res, { endpoint: 'POST /rest/api/3/issue/bulkfetch', permission: 'Browse projects', as: jira.mode, projectKey });
    const asked = new Set(group);
    for (const i of json?.issues ?? []) if (asked.has(i?.key)) visible.add(i.key);
  }
  return visible;
}

/** Issue keys named in an audit record's subject (downKey, upKey, taskKey, ...). */
export function auditRecordKeys(rec) {
  return Object.values(rec?.subject ?? {}).filter(isIssueKey);
}

/**
 * Audit records whose every subject issue is visible. Records naming no issue (settings, sample
 * runs, baselines) are kept.
 * @returns {Promise<{records:object[], hiddenCount:number}>}
 */
export async function filterAuditRecords(jira, projectKey, records) {
  const visible = await visibleIssueKeys(jira, records.flatMap(auditRecordKeys), { projectKey });
  const out = records.filter((r) => auditRecordKeys(r).every((k) => visible.has(k)));
  return { records: out, hiddenCount: records.length - out.length };
}

/** Issue keys a stored baseline payload names. */
export function baselineKeys(payload) {
  const keys = [];
  for (const i of payload?.items ?? []) {
    keys.push(i.key);
    for (const t of i.tests ?? []) keys.push(t.key);
  }
  for (const u of payload?.upstream ?? []) keys.push(u.ctrlKey, u.reqKey);
  return keys.filter(isIssueKey);
}

/**
 * A baseline payload with hidden issues omitted: items, their test rows and upstream rows that
 * name a hidden issue are dropped. Readiness and KPI counts are aggregate and kept as frozen.
 * @returns {Promise<{payload:object, hiddenCount:number}>}
 */
export async function filterBaselinePayload(jira, projectKey, payload) {
  const all = new Set(baselineKeys(payload));
  const visible = await visibleIssueKeys(jira, [...all], { projectKey });
  const show = (k) => visible.has(k);
  const out = {
    ...payload,
    items: (payload?.items ?? []).filter((i) => show(i.key)).map((i) => ({ ...i, tests: (i.tests ?? []).filter((t) => show(t.key)) })),
    upstream: (payload?.upstream ?? []).filter((u) => show(u.ctrlKey) && show(u.reqKey)),
  };
  const hiddenCount = [...all].filter((k) => !visible.has(k)).length;
  return { payload: out, hiddenCount };
}

/**
 * A sample-data run with the issues the caller cannot see left out of refToKey and refToId, and
 * warnings naming them dropped. Keys the run already deleted are not checked (they no longer
 * exist and the run stores only their keys).
 * @param {{known?:Set<string>}} [opts]  keys already read as this caller
 * @returns {Promise<object|null>}
 */
export async function filterSeedRun(jira, run, opts = {}) {
  if (!run) return run;
  const removed = new Set(run.removedKeys ?? []);
  const keys = Object.values(run.refToKey ?? {}).filter((k) => !removed.has(k));
  if (!keys.length) return run;
  const visible = await visibleIssueKeys(jira, keys, { projectKey: run.projectKey, known: opts.known });
  const hidden = new Set(keys.filter((k) => !visible.has(k)));
  if (!hidden.size) return run;
  const refToKey = {};
  const refToId = {};
  for (const [ref, key] of Object.entries(run.refToKey ?? {})) {
    if (hidden.has(key)) continue;
    refToKey[ref] = key;
    if (run.refToId?.[ref] !== undefined) refToId[ref] = run.refToId[ref];
  }
  const mentionsHidden = (w) => [...hidden].some((k) => new RegExp(`(^|[^A-Z0-9_])${k}(?!\\d)`).test(String(w)));
  return {
    ...run,
    refToKey,
    refToId,
    warnings: (run.warnings ?? []).filter((w) => !mentionsHidden(w)),
    ...(Array.isArray(run.skipped) ? { skipped: run.skipped.filter((k) => !hidden.has(k)) } : {}),
    ...(run.error ? {
      error: {
        ...run.error,
        message: mentionsHidden(run.error.message ?? '') ? 'The run stopped at an issue you cannot see.' : run.error.message,
        hint: run.error.hint && mentionsHidden(run.error.hint) ? null : run.error.hint,
      },
    } : {}),
    hiddenIssues: hidden.size,
  };
}
