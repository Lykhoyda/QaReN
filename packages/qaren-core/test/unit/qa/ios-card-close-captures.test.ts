import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dismissCandidate } from '../../../dist/qa/recover.js';
import type { InterruptionDiagnostic, RecoveryTarget } from '../../../dist/qa/recover.js';
import { join, type DigestEntry, type NativeNode } from '../../../dist/qa/screen.js';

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

const nativeCard = a.nodes.findIndex((n: NativeNode) => n.identifier === 'qa-banner-card');
const closeHost = a.digest.find(
  (d: DigestEntry) => d.label === 'Maybe later' && d.hostIndex !== undefined,
).hostIndex;

const decide = (targets: RecoveryTarget[], change: (capture: typeof a) => void = () => {}) => {
  const records: InterruptionDiagnostic[] = [];
  const capture = structuredClone(a);
  change(capture);
  const screen = join(
    capture.nodes,
    capture.digest,
    capture.front,
    capture.coverage,
    capture.reactHostEvidence,
    capture.nativePresence,
    capture.nativeAcquisition,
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

for (const [other, change] of [
  [
    'has its own test ID',
    (c: typeof a) => (c.reactHostEvidence.hosts[closeHost].testID = 'other-control'),
  ],
  [
    'has another label',
    (c: typeof a) =>
      (c.digest.find((d: DigestEntry) => d.hostIndex === closeHost).label = 'Remove card'),
  ],
] as const) {
  test(`device card: a React button at the same frame that ${other} does not keep the native one`, () => {
    assert.deepEqual(decide([waitFor('qa-banner-card', 8)], change).result, {
      label: 'Maybe later',
    });
  });
}

test('device card: text on another element that shares the card test ID does not keep the button', () => {
  const offer: RecoveryTarget = {
    phrase: 'Offer',
    quoted: 'Offer',
    exact: 'text',
    kind: 'wait',
    line: 9,
  };
  const { result } = decide([waitFor('home-login-btn', 8), offer], (c) => {
    const index = c.nodes.length;
    c.nodes.push({ ...c.nodes[nativeCard], index, ref: `@e${index}`, label: 'Offer' });
    c.nativePresence.nodes.push(c.nativePresence.nodes[nativeCard]);
  });
  assert.deepEqual(result, { label: 'Maybe later' });
});
