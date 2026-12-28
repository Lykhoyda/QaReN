// GH #111: two concurrent pair writes against the same action must not unlink
// each other's in-flight tmp files. Each write owns a unique
// `.tmp.<pid>.<base36-time>.<base36-rand>` stamp, and cleanupOrphans deletes
// only matching files older than ORPHAN_MAX_AGE_MS.
import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriter, ORPHAN_MAX_AGE_MS } from '../../dist/domain/atomic-writer.js';

const BEFORE = 'body: before\n';

function freshAction(name) {
  const dir = mkdtempSync(join(tmpdir(), 'gh111-'));
  const yaml = join(dir, `${name}.yaml`);
  writeFileSync(yaml, BEFORE);
  return { dir, yaml, sidecar: join(dir, 'state', `${name}.state.json`) };
}

function write({ yaml, sidecar }, content, expected = BEFORE) {
  const state = {
    schemaVersion: 1,
    revision: 1,
    updatedAt: '2026-06-19T10:00:00Z',
    lastSeenMtimeMs: 0,
    runHistory: [],
    repairHistory: [],
    stats: { totalRuns: 0, successCount: 0, failureCount: 0, avgDurationMs: 0 },
  };
  const always = () => true;
  const result = atomicWriter.pairWriteConditional(
    yaml,
    content,
    sidecar,
    state,
    always,
    always,
    expected,
  );
  assert.ok(result, 'the pair write must be accepted');
  assert.equal(readFileSync(yaml, 'utf8'), content);
}

function plantTmp(path, ageMs) {
  writeFileSync(path, 'left by another writer');
  const seconds = (Date.now() - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
}

test('two pair writes for the same action use different tmp stamps', (t) => {
  const writes = t.mock.method(atomicWriter, '_writeFileWithMode');
  const action = freshAction('alpha');
  write(action, 'body: a\n');
  write(action, 'body: b\n', 'body: a\n');

  const yamlTmps = writes.mock.calls
    .map((call) => call.arguments[0])
    .filter((path) => /\.yaml\.tmp\.\d+\.[a-z0-9]+\.[a-z0-9]+$/.test(path));
  assert.equal(yamlTmps.length, 2);
  assert.notEqual(yamlTmps[0], yamlTmps[1]);
});

test('a stale tmp file of the same action is cleaned up', () => {
  const action = freshAction('target');
  const stale = `${action.yaml}.tmp.99999.aged.deadbe`;
  plantTmp(stale, ORPHAN_MAX_AGE_MS + 60_000);
  write(action, 'body: after\n');
  assert.equal(existsSync(stale), false);
});

test("a concurrent writer's fresh tmp file is preserved", () => {
  const action = freshAction('target');
  const fresh = `${action.yaml}.tmp.55555.fresh.cafe01`;
  plantTmp(fresh, 0);
  write(action, 'body: after\n');
  assert.equal(existsSync(fresh), true);
});

test("another action's stale tmp file is preserved", () => {
  const action = freshAction('target');
  const unrelated = join(action.dir, 'other.yaml.tmp.11111.aged.beef02');
  plantTmp(unrelated, ORPHAN_MAX_AGE_MS + 60_000);
  write(action, 'body: after\n');
  assert.equal(existsSync(unrelated), true);
});

test('ORPHAN_MAX_AGE_MS is 5 minutes', () => {
  assert.equal(ORPHAN_MAX_AGE_MS, 300_000);
});

test('repeated pair writes leave only the YAML and its sidecar', () => {
  const action = freshAction('iter');
  let before = BEFORE;
  for (let i = 0; i < 5; i++) {
    write(action, `body: iter${i}\n`, before);
    before = `body: iter${i}\n`;
  }
  assert.deepEqual(readdirSync(action.dir).sort(), ['iter.yaml', 'state']);
  assert.deepEqual(readdirSync(join(action.dir, 'state')), ['iter.state.json']);
});
