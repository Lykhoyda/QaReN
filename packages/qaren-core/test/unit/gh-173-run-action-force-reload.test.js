// GH #173 (sub-issue 3): cdp_run_action's `forceReload` flag acknowledges
// any human edit to the YAML as the new baseline before running. With the
// default `forceReload: true`, downstream cdp_repair_action no longer
// aborts with STALE_TARGET when the human is actively composing the YAML
// — that's the high-frequency friction the issue reports. Opt out with
// `forceReload: false` to get the Phase 129 "respect external edits"
// behavior back (the right choice for CI replays of fixed baselines).
//
// Tests cover the `acknowledgeExternalEdit` helper: the sidecar's
// lastSeenMtimeMs is bumped to match the YAML's current stat-mtime, and the
// no-op path (mtime unchanged) does not write.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeExternalEdit, loadAction } from '../../dist/domain/action-store.js';
import { createTmpProject, fixtureYaml } from '../helpers/tmp-project.js';

let project;

beforeEach(() => {
  project = createTmpProject();
});

afterEach(() => {
  project.cleanup();
});

// ─────────────────────────────────────────────────────────────────────────────
// Helper-level: acknowledgeExternalEdit side effect
// ─────────────────────────────────────────────────────────────────────────────

test('acknowledgeExternalEdit: refreshes sidecar lastSeenMtimeMs to YAML current mtime', () => {
  const id = 'demo';
  project.seedAction(id, fixtureYaml({ id }));
  const loaded = loadAction(project.root, id);
  assert.ok(loaded, 'fixture should load');
  const baseline = loaded.state.lastSeenMtimeMs;

  project.simulateHumanEdit(id, fixtureYaml({ id, selectors: ['edited-by-human'] }));
  const editedYaml = loadAction(project.root, id);
  assert.ok(
    editedYaml.state.lastSeenMtimeMs === baseline,
    'sidecar mtime is still pre-edit (the bug surface)',
  );

  const acknowledged = acknowledgeExternalEdit(editedYaml);
  assert.ok(
    acknowledged.state.lastSeenMtimeMs > baseline,
    'returned action.state.lastSeenMtimeMs advanced',
  );

  // Persisted to disk — the next loadAction sees the new mtime.
  const reloaded = loadAction(project.root, id);
  assert.equal(
    reloaded.state.lastSeenMtimeMs,
    acknowledged.state.lastSeenMtimeMs,
    'sidecar JSON was rewritten with the new mtime',
  );
});

test('acknowledgeExternalEdit: no-op when sidecar already matches YAML mtime', () => {
  const id = 'demo';
  project.seedAction(id, fixtureYaml({ id }));
  const loaded = loadAction(project.root, id);
  const sidecarBefore = project.readSidecar(id);

  const acknowledged = acknowledgeExternalEdit(loaded);

  // The returned action is the SAME object reference — no copy, no write.
  assert.equal(acknowledged, loaded, 'returns the input action unchanged when no edit happened');
  const sidecarAfter = project.readSidecar(id);
  assert.deepEqual(sidecarAfter, sidecarBefore, 'sidecar JSON is byte-identical');
});
