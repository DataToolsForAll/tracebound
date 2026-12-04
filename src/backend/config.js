// Per-project configuration in KVS (cfg:proj:{projectKey}). No personal data is stored: the
// record says when the settings were saved, not who saved them.
import { DEFAULT_CONFIG, normalizeConfig } from '../engine/index.js';
import { AppError, CODES } from './errors.js';
import { K } from './keys.js';
import { appendAudit } from './audit.js';

/**
 * @returns {Promise<{configured:boolean, config:object, errors:string[], updatedAt:string|null}>}
 */
export async function getConfig(store, projectKey) {
  const stored = await store.get(K.config(projectKey));
  if (!stored) {
    return { configured: false, config: normalizeConfig(DEFAULT_CONFIG).config, errors: [], updatedAt: null };
  }
  const { config, errors } = normalizeConfig(stored);
  return { configured: true, config, errors, updatedAt: stored.updatedAt ?? null };
}

/**
 * Validates and saves a config, then appends CONFIG_SAVED to the audit chain.
 */
export async function saveConfig(store, projectKey, input, nowIso) {
  const { config, errors } = normalizeConfig(input);
  if (errors.length) {
    throw new AppError(CODES.CONFIG_INVALID, `The settings were not saved: ${errors.join(' ')}`, { details: { errors } });
  }
  const value = { schema: 1, ...config, updatedAt: nowIso };
  await store.set(K.config(projectKey), value);
  const rec = await appendAudit(store, projectKey, {
    type: 'CONFIG_SAVED', subject: { projectKey }, data: { config },
  }, nowIso);
  return { configured: true, config, errors: [], updatedAt: nowIso, auditSeq: rec.seq };
}
