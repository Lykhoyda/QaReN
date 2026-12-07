import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import {
  loadAction,
  promoteActionRuntimeWithCAS,
  saveActionRuntimeWithCAS,
} from '../../dist/domain/action-store.js';
import { appendRunRecord } from '../../dist/domain/reusable-action.js';
import { createTmpProject, freshFixtureState } from '../helpers/tmp-project.js';

let project: ReturnType<typeof createTmpProject>;

beforeEach(() => {
  project = createTmpProject();
});

afterEach(() => {
  project.cleanup();
});

const WIZARD_LAST_SEEN_MS = 1_784_608_627_772;
const WIZARD_YAML_MTIME_MS = 1_784_609_721_821;
const DEVICE_ID = '5C10B45B-2065-458B-B885-0F83F49747C8';

function wizardYaml(status: 'active' | 'experimental' = 'active'): string {
  return [
    'appId: com.rndevagent.testapp',
    '---',
    '# id: wizard-create-task',
    '# intent: Create a task end-to-end via the blue + FAB on the Tasks screen.',
    '# tags: [tasks, wizard, create]',
    '# mutates: true',
    `# status: ${status}`,
    '# enginePin: maestro-runner@1.1.28',
    '',
    '- launchApp:',
    '    stopApp: false',
    '- tapOn:',
    '    id: "fab-create-task"',
    '- tapOn:',
    '    id: "wizard-title-input"',
    '- inputText: ${TITLE}',
    '- tapOn:',
    '    id: "wizard-create-btn"',
    '',
  ].join('\n');
}

function oldRun(timestamp: string, durationMs: number) {
  return {
    timestamp,
    durationMs,
    status: 'pass' as const,
    trigger: 'agent' as const,
    autoRepair: {
      attempted: false,
      outcome: 'skipped' as const,
      phases: { firstAttemptMs: durationMs },
    },
    deviceId: DEVICE_ID,
  };
}

function evidenceSidecar() {
  const first = oldRun('2026-07-21T04:35:36.588Z', 30_834);
  const second = oldRun('2026-07-21T04:37:06.770Z', 30_954);
  return {
    ...freshFixtureState(WIZARD_LAST_SEEN_MS),
    updatedAt: second.timestamp,
    runHistory: [first, second],
    stats: {
      totalRuns: 2,
      successCount: 2,
      failureCount: 0,
      avgDurationMs: 30_894,
      lastSuccessAt: second.timestamp,
    },
  };
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('GH-588 V2 disconfirmation: a real sidecar race still fails CAS without losing the winner', () => {
  project.seedAction('wizard-create-task', wizardYaml(), evidenceSidecar());
  const expected = loadAction(project.root, 'wizard-create-task');
  assert.ok(expected);

  const winner = oldRun('2026-07-21T10:01:00.000Z', 111);
  const winnerState = appendRunRecord(expected.state, winner);
  writeFileSync(
    project.sidecarPath('wizard-create-task'),
    JSON.stringify(winnerState, null, 2) + '\n',
  );

  const loser = oldRun('2026-07-21T10:01:01.000Z', 222);
  const result = saveActionRuntimeWithCAS(expected, appendRunRecord(expected.state, loser));
  assert.deepEqual(result, { ok: false, conflict: 'EXTERNAL_WRITE' });
  const persisted = project.readSidecar('wizard-create-task');
  assert.equal(persisted.runHistory.at(-1).timestamp, winner.timestamp);
  assert.equal(
    persisted.runHistory.some((run: { timestamp: string }) => run.timestamp === loser.timestamp),
    false,
  );
});

test('GH-588 V2 disconfirmation: stale forceReload=false baseline still blocks YAML promotion', () => {
  const yaml = wizardYaml('experimental');
  project.seedAction('wizard-create-task', yaml, evidenceSidecar());
  const yamlPath = project.yamlPath('wizard-create-task');
  const pinnedMtime = new Date(WIZARD_YAML_MTIME_MS);
  utimesSync(yamlPath, pinnedMtime, pinnedMtime);
  const yamlHashBefore = sha256(yamlPath);
  const sidecarBefore = readFileSync(project.sidecarPath('wizard-create-task'), 'utf8');

  const expected = loadAction(project.root, 'wizard-create-task');
  assert.ok(expected);
  const result = promoteActionRuntimeWithCAS(
    expected,
    appendRunRecord(expected.state, oldRun('2026-07-21T10:02:00.000Z', 333)),
  );

  assert.deepEqual(result, { ok: false, conflict: 'EXTERNAL_WRITE' });
  assert.equal(sha256(yamlPath), yamlHashBefore);
  assert.equal(readFileSync(yamlPath, 'utf8'), yaml);
  assert.equal(readFileSync(project.sidecarPath('wizard-create-task'), 'utf8'), sidecarBefore);
});
