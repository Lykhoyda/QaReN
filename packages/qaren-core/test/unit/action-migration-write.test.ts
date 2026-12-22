// The maintenance command rewrites saved actions in place. A migration refused because the action
// changed keeps that change and the prior sidecar; one whose YAML write fails keeps the YAML. Neither
// leaves a temp file. A sidecar written before lastSeenMtimeMs existed keeps its history; one of
// another version is not used.
import '../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriter } from '../../dist/domain/atomic-writer.js';
import {
  commitMigratedActionText,
  loadActionMigrationBaseline,
} from '../../dist/domain/action-store.js';
import { loadOrInitSidecar } from '../../dist/domain/sidecar-io.js';

const BEFORE = 'appId: com.x\n---\n# id: login\n# intent: sign in\n# status: active\n- launchApp\n';
const MIGRATED = BEFORE.replace('- launchApp', '- launchApp:\n    clearState: false');
const EDITED = BEFORE.replace('sign in', 'sign in with a code');
const SIDECAR = `${JSON.stringify({
  schemaVersion: 1,
  revision: 3,
  updatedAt: '2026-06-19T10:00:00Z',
  lastSeenMtimeMs: 1,
  runHistory: [
    { timestamp: '2026-06-19T10:00:00Z', durationMs: 5, status: 'pass', trigger: 'human' },
  ],
  repairHistory: [],
  stats: { totalRuns: 1, successCount: 1, failureCount: 0, avgDurationMs: 5 },
})}\n`;

function savedAction(sidecarText?: string) {
  const root = mkdtempSync(join(tmpdir(), 'migrate-'));
  const actions = join(root, '.qaren', 'actions');
  const state = join(root, '.qaren', 'state');
  mkdirSync(actions, { recursive: true });
  mkdirSync(state);
  const yaml = join(actions, 'login.yaml');
  const sidecar = join(state, 'login.state.json');
  writeFileSync(yaml, BEFORE);
  if (sidecarText !== undefined) writeFileSync(sidecar, sidecarText);
  const leftovers = () =>
    [...readdirSync(actions), ...readdirSync(state)].filter((name) => /\.tmp\.|\.lock/.test(name));
  return { yaml, sidecar, leftovers };
}

function duringYamlWrite(t: TestContext, interrupt: (tmpPath: string) => void): void {
  const write = atomicWriter._writeFileWithMode;
  t.mock.method(
    atomicWriter,
    '_writeFileWithMode',
    (path: string, content: string, mode: number) => {
      write(path, content, mode);
      if (/login\.yaml\.tmp\.[^/]+$/.test(path) && !path.includes('.expected.')) interrupt(path);
    },
  );
}

test('a migration keeps file modes and run history and records the new mtime', () => {
  const action = savedAction(SIDECAR);
  chmodSync(action.yaml, 0o666);
  chmodSync(action.sidecar, 0o640);
  commitMigratedActionText(action.yaml, loadActionMigrationBaseline(action.yaml), MIGRATED);

  assert.equal(readFileSync(action.yaml, 'utf8'), MIGRATED);
  assert.equal(statSync(action.yaml).mode & 0o777, 0o666);
  assert.equal(statSync(action.sidecar).mode & 0o777, 0o640);
  const state = JSON.parse(readFileSync(action.sidecar, 'utf8'));
  assert.equal(state.runHistory[0].timestamp, '2026-06-19T10:00:00Z');
  assert.ok(state.lastSeenMtimeMs >= statSync(action.yaml).mtimeMs);
  assert.deepEqual(action.leftovers(), []);
});

test('a sidecar without lastSeenMtimeMs keeps its history and takes the YAML time', () => {
  const { lastSeenMtimeMs: _omitted, ...older } = JSON.parse(SIDECAR);
  const action = savedAction(JSON.stringify(older));

  const state = loadActionMigrationBaseline(action.yaml).state;
  assert.equal(state.lastSeenMtimeMs, statSync(action.yaml).mtimeMs);
  assert.deepEqual(state.runHistory, older.runHistory);
  assert.equal(state.revision, 3);
});

test('a sidecar of another version starts a fresh history', () => {
  const action = savedAction(JSON.stringify({ ...JSON.parse(SIDECAR), schemaVersion: 2 }));

  const state = loadOrInitSidecar(action.yaml);
  assert.deepEqual(state.runHistory, []);
  assert.equal(state.lastSeenMtimeMs, statSync(action.yaml).mtimeMs);
});

test('an edit made while the migration writes wins, and the prior sidecar comes back', (t) => {
  const action = savedAction(SIDECAR);
  const baseline = loadActionMigrationBaseline(action.yaml);
  duringYamlWrite(t, () => writeFileSync(action.yaml, EDITED));

  assert.throws(
    () => commitMigratedActionText(action.yaml, baseline, MIGRATED),
    /Action changed during migration/,
  );
  assert.equal(readFileSync(action.yaml, 'utf8'), EDITED);
  assert.equal(readFileSync(action.sidecar, 'utf8'), SIDECAR);
  assert.deepEqual(action.leftovers(), []);
});

test('a refused migration of an action without a sidecar leaves none behind', (t) => {
  const action = savedAction();
  const baseline = loadActionMigrationBaseline(action.yaml);
  duringYamlWrite(t, () => writeFileSync(action.yaml, EDITED));

  assert.throws(
    () => commitMigratedActionText(action.yaml, baseline, MIGRATED),
    /Action changed during migration/,
  );
  assert.equal(existsSync(action.sidecar), false);
  assert.deepEqual(action.leftovers(), []);
});

test('a file swapped in while the migration writes is not overwritten, even with the same text', (t) => {
  const action = savedAction(SIDECAR);
  const baseline = loadActionMigrationBaseline(action.yaml);
  duringYamlWrite(t, () => {
    writeFileSync(`${action.yaml}.new`, BEFORE);
    renameSync(`${action.yaml}.new`, action.yaml);
  });

  assert.throws(
    () => commitMigratedActionText(action.yaml, baseline, MIGRATED),
    /Action changed during migration/,
  );
  assert.equal(readFileSync(action.yaml, 'utf8'), BEFORE);
  assert.equal(readFileSync(action.sidecar, 'utf8'), SIDECAR);
  assert.deepEqual(action.leftovers(), []);
});

test('a failed YAML write surfaces its error, keeps the YAML and leaves no temp file', (t) => {
  const action = savedAction(SIDECAR);
  const baseline = loadActionMigrationBaseline(action.yaml);
  duringYamlWrite(t, () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });

  assert.throws(() => commitMigratedActionText(action.yaml, baseline, MIGRATED), {
    code: 'ENOSPC',
  });
  assert.equal(readFileSync(action.yaml, 'utf8'), BEFORE);
  assert.deepEqual(action.leftovers(), []);
});
