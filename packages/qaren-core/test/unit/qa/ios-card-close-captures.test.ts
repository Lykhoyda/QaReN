import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dismissCandidate } from '../../../dist/qa/recover.js';
import type { InterruptionDiagnostic, RecoveryTarget } from '../../../dist/qa/recover.js';
import { join } from '../../../dist/qa/screen.js';

// A real iOS 27.2 capture at the moment a Wait for a tall in-page card timed out: the card has a
// test ID, its close button has only the label "Maybe later", and the native tree lists the card
// beside the button rather than above it. Recovery must not close what a step is waiting for.
const { joinArgs: a } = JSON.parse(
  readFileSync(new URL('../../fixtures/ios-card-close/wait-timeout.json', import.meta.url), 'utf8'),
);

const waitFor = (id: string, line: number): RecoveryTarget => ({
  phrase: id,
  quoted: id,
  exact: 'id',
  kind: 'wait',
  line,
});

const decide = (targets: RecoveryTarget[]) => {
  const records: InterruptionDiagnostic[] = [];
  const screen = join(
    a.nodes,
    a.digest,
    a.front,
    a.coverage,
    a.reactHostEvidence,
    a.nativePresence,
    a.nativeAcquisition,
  );
  return {
    result: dismissCandidate(screen, targets, (record) => records.push(record), 'absent-surface'),
    records,
  };
};

for (const [step, targets] of [
  ['the current step', [waitFor('qa-banner-card', 8)]],
  ['a later step', [waitFor('home-login-btn', 8), waitFor('qa-banner-card', 9)]],
] as const) {
  test(`device card: the close button of the card ${step} names is not tapped`, () => {
    const { result, records } = decide([...targets]);
    assert.equal(result, undefined);
    assert.deepEqual(
      records[0].elements.map((e) => e.failed),
      ['target-ancestor'],
    );
  });
}

test('device card: the same close button is still tapped when no step names the card', () => {
  assert.deepEqual(decide([waitFor('home-login-btn', 8)]).result, { label: 'Maybe later' });
});
