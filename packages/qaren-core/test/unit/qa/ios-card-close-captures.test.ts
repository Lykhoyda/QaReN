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
const nativeClose = a.nodes.findIndex((n: NativeNode) => n.label === 'Maybe later');
const closeHost = a.digest.find(
  (d: DigestEntry) => d.label === 'Maybe later' && d.hostIndex !== undefined,
).hostIndex;
const cardHost = a.reactHostEvidence.hosts.findIndex(
  (h: { testID?: string }) => h.testID === 'qa-banner-card',
);
const closeEntry = (c: typeof a): DigestEntry =>
  c.digest.find((d: DigestEntry) => d.hostIndex === closeHost);

// A button with no accessibility label of its own, named by the text inside it.
const namedByChildText = (c: typeof a) => {
  c.reactHostEvidence.typography.nodes[closeHost].accessibility.authoredLabel = 'absent';
  delete closeEntry(c).label;
  closeEntry(c).text = 'Maybe later';
};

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

for (const [shape, change] of [
  ['is named by its child text', namedByChildText],
  ['is a link', (c: typeof a) => (c.nodes[nativeClose].type = 'Link')],
  ['is a switch', (c: typeof a) => (c.nodes[nativeClose].type = 'Switch')],
] as const) {
  test(`device card: a close control that ${shape} is not tapped`, () => {
    assert.equal(decide([waitFor('qa-banner-card', 8)], change).result, undefined);
  });
}

for (const [other, change] of [
  [
    'has its own test ID',
    (c: typeof a) => (c.reactHostEvidence.hosts[closeHost].testID = 'other-control'),
  ],
  [
    'is labelled otherwise, whatever its child text says',
    (c: typeof a) => Object.assign(closeEntry(c), { label: 'Remove card', text: 'Maybe later' }),
  ],
] as const) {
  test(`device card: a React button at the same frame that ${other} does not keep the native one`, () => {
    assert.deepEqual(decide([waitFor('qa-banner-card', 8)], change).result, {
      label: 'Maybe later',
    });
  });
}

// A second card below the first with the same test ID, each carrying its own text.
const twoCards = (c: typeof a) => {
  c.nodes[nativeCard].label = 'Offer';
  const { rect } = c.nodes[nativeCard];
  const below = { ...rect, y: rect.y + rect.height };
  const index = c.nodes.length;
  c.nodes.push({
    ...c.nodes[nativeCard],
    index,
    ref: `@e${index}`,
    label: 'Other offer',
    rect: below,
  });
  c.nativePresence.nodes.push(c.nativePresence.nodes[nativeCard]);
  const { hosts, typography } = c.reactHostEvidence;
  typography.nodes.push({ ...typography.nodes[cardHost], hostIndex: hosts.length, rect: below });
  // Siblings are painted in order, and two sharing a place leave the tap unresolved.
  hosts.push({ ...hosts[cardHost], order: hosts[cardHost].order + 100 });
};
const withOwnTestID = (c: typeof a) => {
  c.nodes[nativeClose].identifier = 'qa-close';
  c.reactHostEvidence.hosts[closeHost].testID = 'qa-close';
  closeEntry(c).testID = 'qa-close';
};
const laterText = (text: string): RecoveryTarget[] => [
  waitFor('home-login-btn', 8),
  { phrase: text, quoted: text, exact: 'text', kind: 'wait', line: 9 },
];

for (const [button, change] of [
  ['without a test ID', twoCards],
  [
    'with its own test ID',
    (c: typeof a) => {
      twoCards(c);
      withOwnTestID(c);
    },
  ],
] as const) {
  test(`device card: of two cards sharing a test ID, the named one keeps its button ${button}`, () => {
    assert.equal(decide(laterText('Offer'), change).result, undefined);
  });

  test(`device card: of two cards sharing a test ID, the other's text does not keep a button ${button}`, () => {
    assert.deepEqual(decide(laterText('Other offer'), change).result, { label: 'Maybe later' });
  });
}

test("device card: of two native cards at one frame, neither one's text keeps the button", () => {
  const oneFrame = (c: typeof a) => {
    twoCards(c);
    c.nodes.at(-1).rect = c.nodes[nativeCard].rect;
  };
  assert.deepEqual(decide(laterText('Other offer'), oneFrame).result, { label: 'Maybe later' });
});

// A second native control with the button's label and frame: React's one pressable could be either.
// It is disabled, so the button stays the only one recovery can tap.
for (const [where, parentIndex] of [
  ['in the same window', a.nodes[nativeClose].parentIndex],
  ['outside every window', undefined],
] as const) {
  test(`device card: a link ${where} sharing the button's label and frame leaves it unprotected`, () => {
    const withTwinLink = (c: typeof a) => {
      const index = c.nodes.length;
      c.nodes.push({
        ...c.nodes[nativeClose],
        index,
        ref: `@e${index}`,
        type: 'Link',
        enabled: false,
        parentIndex,
      });
      c.nativePresence.nodes.push(c.nativePresence.nodes[nativeClose]);
    };
    assert.deepEqual(decide([waitFor('qa-banner-card', 8)], withTwinLink).result, {
      label: 'Maybe later',
    });
  });
}
