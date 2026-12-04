// Regression tests for two findings of the live Jira test: after "Remove sample data" the
// Baselines, Audit log and Settings tabs were unreachable (the empty state replaced the tabs), and
// "Remove sample data" deleted about 30 issues on one click without a confirmation.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { renderPage, textOf, cleanupAll, stopBundler } from './harness.js';
import { seededWorld } from '../backend/seeded.js';
import { makeWorld, projectCtx, drainQueue } from '../backend/fakes.js';
import { makeHandlers } from '../../src/backend/handlers.js';
import {
  VIEW, projectViewState, projectSections, removeSampleText, runLabelOf,
} from '../../src/frontend/lib/view.js';

const PROJECT_CTX = { ...projectCtx(), locale: 'en-US', moduleKey: 'tb-project-page' };
const ADMIN_CTX = { accountId: 'user-1', extension: {}, moduleKey: 'tb-admin', locale: 'en-US' };
const viaHandlers = (h, context) => (key, payload) => h[key]({ payload, context });

afterEach(cleanupAll);
after(stopBundler);

const selectTab = async (ui, i) => {
  await ui.act(async () => ui.find('Tabs').props.onChange(i));
  await ui.settle();
};

// ---------------------------------------------------------------- which sections show

test('projectSections: configured project without trace issues shows the tabs, the empty state in tab one', () => {
  const state = projectViewState({ view: { configured: true, info: { issueCount: 0 }, seed: null } });
  assert.equal(state, VIEW.NO_TRACE_ISSUES);
  assert.deepEqual(projectSections(state), { seedPanel: false, readiness: false, tabs: true, firstTab: VIEW.NO_TRACE_ISSUES });
});

test('projectSections: every state', () => {
  assert.deepEqual(projectSections(VIEW.READY), { seedPanel: false, readiness: true, tabs: true, firstTab: 'MATRIX' });
  // Not set up: the onboarding stays in tab one, and the other tabs stay reachable, because
  // clearances and baselines made on the default labels need no saved settings.
  assert.deepEqual(projectSections(VIEW.NOT_CONFIGURED), { seedPanel: false, readiness: false, tabs: true, firstTab: VIEW.NOT_CONFIGURED });
  assert.deepEqual(projectSections(VIEW.SEEDING), { seedPanel: true, readiness: false, tabs: false, firstTab: null });
  for (const s of [VIEW.LOADING, VIEW.ERROR, undefined]) {
    assert.deepEqual(projectSections(s), { seedPanel: false, readiness: false, tabs: false, firstTab: null }, String(s));
  }
});

test('removeSampleText: names the project and run label, what is deleted and what is kept', () => {
  const run = { runId: 'abcd1234-ffff' };
  const t = removeSampleText({ projectKey: 'PUMP', run });
  assert.match(t.deletes, /sample issues that Tracebound created in PUMP/);
  assert.match(t.deletes, new RegExp(`labelled ${runLabelOf(run)}`));
  assert.match(t.deletes, /clearances recorded on them/);
  assert.match(t.deletes, /cannot undo/);
  assert.match(t.keeps, /re-verification tasks/);
  assert.match(t.keeps, /baselines/);
  assert.match(t.keeps, /audit log/);
  assert.equal(t.cancel, 'Cancel');
  assert.equal(t.confirm, 'Delete sample issues');
  assert.match(removeSampleText({}).deletes, /created in this project \(at most 30\)/);
});

// ---------------------------------------------------------------- project page

test('project page: Remove sample data asks first; Cancel deletes nothing', async () => {
  const w = await seededWorld();
  const ui = await renderPage('project-page.jsx', { invokeImpl: viaHandlers(w.h, PROJECT_CTX), context: PROJECT_CTX });
  await ui.click('Remove sample data');
  assert.equal(textOf(ui.find('ModalTitle')), 'Delete the sample issues?');
  assert.match(ui.text(), /sample issues that Tracebound created in PUMP/);
  assert.match(ui.text(), /Kept: re-verification tasks/);
  // Cancel comes before the danger button.
  const buttons = ui.find('ModalFooter').findAll((n) => n.type === 'Button').map(textOf);
  assert.deepEqual(buttons, ['Cancel', 'Delete sample issues']);
  assert.equal(ui.find('Button', (n) => textOf(n) === 'Delete sample issues').props.appearance, 'danger');
  await ui.click('Cancel');
  assert.equal(ui.findAll('ModalTitle').length, 0);
  assert.ok(!ui.calls.some((c) => c.key === 'seed.remove'), 'Cancel starts no removal');
  assert.match(ui.text(), /Sample data loaded/);

  await ui.click('Remove sample data');
  await ui.click('Delete sample issues');
  assert.equal(ui.calls.filter((c) => c.key === 'seed.remove').length, 1);
  assert.equal(ui.findAll('ModalTitle').length, 0);
  assert.match(ui.text(), /Removing sample data/);
});

test('project page: after the sample data is removed, Baselines, Audit log and Settings are reachable', async () => {
  const w = await seededWorld();
  const ui = await renderPage('project-page.jsx', { invokeImpl: viaHandlers(w.h, PROJECT_CTX), context: PROJECT_CTX });
  await ui.click('Remove sample data');
  await ui.click('Delete sample issues');
  await drainQueue(w.queue, w.jobDeps);

  const page = await renderPage('project-page.jsx', { invokeImpl: viaHandlers(w.h, PROJECT_CTX), context: PROJECT_CTX });
  assert.match(page.text(), /No issues with a Tracebound role yet/);
  const tabs = page.findAll('Tab').map(textOf);
  assert.deepEqual(tabs, ['Matrix', 'Suspects (0)', 'Baselines', 'Audit log', 'Settings']);

  await selectTab(page, 2);
  assert.match(page.text(), /Release 2\.0 \(sample\)/, 'the sample baseline is kept and listed');
  await selectTab(page, 3);
  assert.match(page.text(), /Sample data removed/);
  await page.click('Verify chain');
  assert.match(page.text(), /\d+ records, chain intact/);
  await selectTab(page, 4);
  assert.ok(page.findAll('LoadingButton', (n) => textOf(n) === 'Save settings').length === 1);
  await selectTab(page, 0);
  assert.match(page.text(), /No issues with a Tracebound role yet/);
});

test('project page: a project that is not set up keeps the onboarding in tab one, the other tabs reachable', async () => {
  const w = makeWorld();
  const h = makeHandlers(w.deps);
  const ui = await renderPage('project-page.jsx', { invokeImpl: viaHandlers(h, PROJECT_CTX), context: PROJECT_CTX });
  assert.match(ui.text(), /Tracebound is not set up for this project/);
  assert.ok(ui.findAll('LoadingButton', (n) => textOf(n) === 'Load sample data').length === 1);
  assert.deepEqual(ui.findAll('Tab').map(textOf), ['Matrix', 'Suspects (0)', 'Baselines', 'Audit log', 'Settings']);
  await selectTab(ui, 3);
  assert.ok(ui.calls.some((c) => c.key === 'audit.list'));
});

// ---------------------------------------------------------------- admin page

test('admin page: Remove sample data asks first; Cancel deletes nothing; confirming starts the removal', async () => {
  const w = await seededWorld();
  const ui = await renderPage('admin-page.jsx', { invokeImpl: viaHandlers(w.h, ADMIN_CTX), context: ADMIN_CTX });
  await ui.act(async () => ui.find('Textfield').props.onChange({ target: { value: 'PUMP' } }));
  await ui.click('Check');
  await ui.click('Remove sample data');
  assert.equal(textOf(ui.find('ModalTitle')), 'Delete the sample issues?');
  assert.match(ui.text(), /created in PUMP/);
  await ui.click('Cancel');
  assert.ok(!ui.calls.some((c) => c.key === 'admin.seedRemove'), 'Cancel starts no removal');
  assert.equal(ui.findAll('ModalTitle').length, 0);

  await ui.click('Remove sample data');
  await ui.click('Delete sample issues');
  const rm = ui.calls.filter((c) => c.key === 'admin.seedRemove');
  assert.equal(rm.length, 1);
  assert.equal(rm[0].payload.projectKey, 'PUMP');
  assert.equal(rm[0].payload.runId, w.runId);
});

test('admin page: the setup page has no own "Tracebound setup" heading; Get started keeps its heading', async () => {
  const w = await seededWorld();
  const ui = await renderPage('admin-page.jsx', { invokeImpl: viaHandlers(w.h, ADMIN_CTX), context: ADMIN_CTX });
  assert.equal(ui.findAll('Heading', (n) => n.props.as === 'h1').length, 0);
  const gs = { ...ADMIN_CTX, moduleKey: 'tb-get-started' };
  const ui2 = await renderPage('admin-page.jsx', { invokeImpl: viaHandlers(w.h, gs), context: gs });
  assert.deepEqual(ui2.findAll('Heading', (n) => n.props.as === 'h1').map(textOf), ['Get started with Tracebound']);
});
