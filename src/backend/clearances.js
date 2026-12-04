// Clearances ("not substantive" with a reason). The audit chain is the source of truth; the
// clr: keys are derived lookups written after the audit record.
import { AppError, CODES } from './errors.js';
import { K, queryAll } from './keys.js';
import { appendAudit } from './audit.js';
import { requirePermissions } from './permissions.js';
import { loadTraceAround } from './traceService.js';
import { findTraceEntry } from '../engine/index.js';
import { nonTextFieldIds } from './jiraOps.js';

export const REASON_MIN = 10;

/** Stored instead of the before and after text of a field that is not a text field. */
export const FIELD_TEXT_NOT_STORED = '(not stored: not a text field)';
export const REASON_MAX = 500;

export const MENTION_PLACEHOLDER = '[mention]';

/**
 * The field text as stored in a clearance's audit record: Jira @mentions (wiki markup
 * [~accountid:...] or the older [~username]) and bare account ids (NNNNNN:uuid) are replaced, so
 * the append-only record holds no account id. Only the stored copy is changed; the fingerprint
 * and the diff shown live are computed from Jira's text as it is.
 * @param {unknown} text
 */
export function redactPeople(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\[~[^\]\r\n]*\]/g, MENTION_PLACEHOLDER)
    .replace(/\b\d{6}:[0-9A-Za-z][0-9A-Za-z-]{7,}\b/g, MENTION_PLACEHOLDER);
}

export async function listClearances(store, projectKey) {
  const rows = await queryAll(store, K.clearancePrefix(projectKey));
  // Clearances written before the 4 December 2026 update carry "by" (an account id). It is left
  // out here, so it never reaches the trace, the browser or Rovo (see legacy.js).
  return rows.map((r) => r.value).filter((v) => v && v.fingerprint).map((v) => {
    const c = { ...v };
    delete c.by;
    return c;
  });
}

/**
 * @param {{jira:object, store:object, now:()=>Date}} deps   jira is asUser
 * @param {{projectKey:string, downKey:string, upKey:string, kind:'link'|'upstream', fingerprint:string, reason:string}} args
 *   No personal data is stored: the clearance and its audit record say what was cleared, why and
 *   when, not who cleared it. The reason is stored as the person typed it. The changed fields'
 *   before and after text is stored with @mentions and account ids replaced (redactPeople);
 *   people fields cannot be substantive (project.saveConfig refuses them). Settings saved before
 *   that check existed may still name one, so custom fields are checked again here and the text
 *   of any field that is not a text field (or cannot be checked) is not stored.
 */
export async function clearEntry(deps, args) {
  const reason = String(args.reason ?? '').trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    throw new AppError(CODES.VALIDATION, `A reason of ${REASON_MIN} to ${REASON_MAX} characters is required (got ${reason.length}).`,
      { hint: 'Say why the change does not affect what the test verifies.' });
  }
  if (args.kind !== 'link' && args.kind !== 'upstream') {
    throw new AppError(CODES.VALIDATION, 'kind must be "link" or "upstream".');
  }
  const { trace } = await loadTraceAround(deps, args.projectKey, args.upKey);
  const found = findTraceEntry(trace, args.downKey, args.upKey);
  if (!found || found.kind !== args.kind) {
    throw new AppError(CODES.NOT_FOUND, `No ${args.kind} between ${args.downKey} and ${args.upKey} was found.`,
      { hint: 'Refresh the page: the link may have been removed.' });
  }
  const entry = found.entry;
  if (!entry.fingerprint || entry.fingerprint !== args.fingerprint) {
    throw new AppError(CODES.STALE, 'The change you were looking at is out of date (the issue changed again or the test was re-run).',
      { hint: 'The view will reload. Review the new change before clearing it.' });
  }
  if (entry.state === 'CLEARED') {
    return { alreadyCleared: true, clearance: entry.clearance, auditSeq: entry.clearance?.auditSeq ?? null };
  }
  await requirePermissions(deps.jira, args.projectKey, ['EDIT_ISSUES'], 'clear a suspect flag');
  const changed = entry.change?.fields ?? [];
  const customIds = [...new Set(changed.map((f) => String(f.fieldId)).filter((id) => id.startsWith('customfield_')))];
  let notText = new Set();
  try {
    notText = await nonTextFieldIds(deps.jira, customIds);
  } catch {
    notText = new Set(customIds); // the field list could not be read: store no custom field text
  }
  const nowIso = deps.now().toISOString();
  const rec = await appendAudit(deps.store, args.projectKey, {
    type: args.kind === 'link' ? 'LINK_CLEARED' : 'UPSTREAM_CLEARED',
    subject: { downKey: args.downKey, upKey: args.upKey },
    data: {
      fingerprint: entry.fingerprint,
      reason,
      fields: changed.map((f) => (notText.has(String(f.fieldId))
        ? { fieldId: f.fieldId, before: FIELD_TEXT_NOT_STORED, after: FIELD_TEXT_NOT_STORED }
        : { fieldId: f.fieldId, before: redactPeople(f.before), after: redactPeople(f.after) })),
      changeReason: entry.change?.reason ?? null,
    },
  }, nowIso);
  const clearance = {
    schema: 1,
    kind: args.kind,
    projectKey: args.projectKey,
    downKey: args.downKey,
    upKey: args.upKey,
    fingerprint: entry.fingerprint,
    reason,
    at: nowIso,
    auditSeq: rec.seq,
  };
  await deps.store.set(K.clearance(args.projectKey, args.kind, args.downKey, args.upKey), clearance);
  return { alreadyCleared: false, clearance, auditSeq: rec.seq };
}
