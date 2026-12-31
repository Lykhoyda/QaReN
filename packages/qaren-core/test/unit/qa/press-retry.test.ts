import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serializeBlock, writeBlock } from '../../../dist/qa/blocks.js';
import { CaptureDeadline, captureScreen } from '../../../dist/qa/capture.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { cleanDiagnostic } from '../../../dist/qa/diagnostics.js';
import * as pressRetry from '../../../dist/qa/press-retry.js';
import { LIVE_HIT_REFUSAL_WORDS } from '../../../dist/qa/live-hit.js';
import { IOS_TAP_REFUSAL_WORDS, pressRetryDetail } from '../../../dist/qa/press-retry.js';
import { SETTLE_DEFAULT_BUDGET_MS } from '../../../dist/lifecycle/settle.js';
import type { LedgerRow } from '../../../dist/qa/ledger.js';
import { describeError, HandlerError } from '../../../dist/qa/adapt.js';
import { attested, permissionPromptReply, type PromptReply } from './platform-presence-fixtures.ts';
import { capturePrivateScreen, MASK, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join as joinScreen, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, walkBlock, type ActResult, type WalkerDeps } from '../../../dist/qa/walker.js';
import { createWriter, resultForWalk } from '../../../dist/qa/wire.js';
import { choice, element, scriptedJudge } from './judgment-fixtures.ts';
import {
  appAlert,
  MAIL_LINE,
  phone,
  save as saveButton,
  screens,
  toast,
  TOAST_ID,
  WORDS,
} from './early-wait-fixtures.ts';

const late = 'The planned transition appeared after the first readback.';
const save = '1. Tap "save"';
const check = '✓ "Review"';
const plan = (markdown = `${save}\n${check}`) => {
  const result = parsePlan(markdown);
  assert.ok(result.blocks, JSON.stringify(result.refused));
  return result.blocks;
};

function page(title = 'Draft', id = 'save', ref = '@old', y = 320): Screen {
  const screen = joinScreen(nativePage(title, id, ref, y), []);
  return { ...screen, front: 'app', coverage: { native: 'complete', react: 'complete' } };
}

function nativePage(title: string, id = 'save', ref = '@old', y = 320) {
  return [
    { ref: '@app', index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      ref: '@window',
      index: 1,
      parentIndex: 0,
      type: 'Window',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      label: title,
      ref: '@title',
      hittable: true,
      rect: { x: 24, y: 104, width: 350, height: 32 },
    },
    {
      index: 3,
      parentIndex: 1,
      type: 'Button',
      label: 'Save',
      identifier: id,
      ref,
      hittable: true,
      rect: { x: 24, y, width: 350, height: 56 },
    },
  ];
}

const draft = () => page();
const review = () => page('Review', 'save', '@new');

function prompt(title: string, pid?: number): Screen {
  return {
    ...page(title, 'allow', '@allow'),
    front: 'dialog',
    coverage: { native: 'incomplete', react: 'unavailable' },
    captureCoverage: { native: 'complete', react: 'unavailable' },
    appProcessIdentifier: pid,
  };
}

const ios: ActResult = { ok: true, proven: false };
const android: ActResult = {
  ok: false,
  proven: false,
  mutation: 'possible',
  error: 'INTERACTION_EFFECT_UNVERIFIED',
};
const moved: ActResult = {
  ok: false,
  proven: false,
  mutation: 'none',
  error: 'TARGET_MOVED_BEFORE_DISPATCH: private geometry',
};

function rig(read: (index: number, time: number, sent: number) => Screen, result = ios) {
  let time = 0;
  let deliveries = 0;
  const sends: string[] = [];
  const actions: string[] = [];
  const rows: LedgerRow[] = [];
  const events: Record<string, unknown>[] = [];
  const reads: number[] = [];
  const deps: WalkerDeps = {
    platform: 'ios',
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    async captureScreen() {
      const index = reads.length;
      reads.push(time);
      return read(index, time, sends.length);
    },
    async press(ref, context) {
      context.authorize();
      sends.push(ref);
      const reply: ActResult = sends.length === 1 ? result : { ok: true, proven: true };
      if (reply.mutation !== 'none' && reply.executed !== false) deliveries++;
      return reply;
    },
    async fill() {
      actions.push('fill');
      return ios;
    },
    async scroll() {
      actions.push('scroll');
      return ios;
    },
    async back() {
      actions.push('back');
      return ios;
    },
    async dialog(action, context) {
      context.authorize();
      actions.push(`dialog ${action}`);
      return { ok: true, proven: true };
    },
    async screenshot() {
      actions.push('shot');
      return 'shot.png';
    },
    row: (row) => rows.push(row),
    pressRetry: (event: Record<string, unknown>) => events.push(event),
  };
  return {
    deps,
    reads,
    sends,
    actions,
    rows,
    events,
    deliveries: () => deliveries,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

function queued(screens: (() => Screen)[], result = ios) {
  return rig((index) => screens[Math.min(index, screens.length - 1)](), result);
}

for (const [platform, result] of [
  ['ios', ios],
  ['android', android],
] as const) {
  for (const scenario of ['shared', 'distinct', 'after-resolution'] as const) {
    test(`H1/H2 ${platform} ${scenario} transition uses one source send and an independent Check`, async () => {
      const f = rig((index, time, sent) => {
        if (sent > 1) return page('Done');
        if (index < 2 || (scenario === 'after-resolution' && time < 35)) return draft();
        return page('Review', scenario === 'shared' ? 'save' : 'continue', '@new');
      }, result);
      f.deps.platform = platform;
      if (scenario === 'after-resolution') {
        const send = f.deps.press;
        f.deps.press = (...args) => {
          f.advance(20);
          return send(...args);
        };
      }
      const resultLedger = await runPlan(plan(), f.deps);
      assert.deepEqual(f.sends, ['@old']);
      assert.equal(f.deliveries(), 1);
      assert.equal(resultLedger.verdict, 'PASS');
      assert.deepEqual(
        f.rows.map(({ attempt, outcome }) => [attempt, outcome]),
        [
          [1, 'pass'],
          [1, 'pass'],
        ],
      );
      assert.equal(resultLedger.steps[0].reason, late);
      assert.equal(f.rows[0].ref, undefined);
      assert.deepEqual(resultLedger.steps[0].selector, { id: 'save' });
      assert.ok(f.reads.length >= 5);
      assert.equal(f.events.length, 1);
      assert.equal(f.events[0].proofReads, 2);
      assert.equal(f.events[0].operationId, f.rows[0].operationId);
    });
  }
}

test('H1 busy Save stays on the original operation until two Review reads', async () => {
  const busy = () => {
    const nodes = nativePage('Draft');
    const screen = joinScreen(
      [
        ...nodes.slice(0, 3),
        { ...nodes[3], enabled: false, hittable: false },
        {
          ref: '@spinner',
          index: 4,
          parentIndex: 3,
          type: 'ActivityIndicator',
          rect: { x: 24, y: 320, width: 350, height: 56 },
        },
      ],
      [],
    );
    return {
      ...screen,
      front: 'app' as const,
      coverage: { native: 'complete', react: 'complete' } as const,
    };
  };
  // The first readback can finish before the pending state paints.
  const f = queued([draft, draft, busy, review]);
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'PASS');
  assert.deepEqual(f.sends, ['@old']);
  assert.equal(f.deliveries(), 1);
  assert.equal(ledger.steps[0].reason, late);
  assert.equal(f.events[0].readsAdmitted, 3);
  assert.equal(f.events[0].proofReads, 2);
  assert.equal(f.events[0].targetChanged, true);
});

const hidden = () => {
  const screen = draft();
  return {
    ...screen,
    elements: screen.elements.map((e) => (e.testID === 'save' ? { ...e, disabled: true } : e)),
  };
};
const ambiguous = () => {
  const screen = draft();
  return {
    ...screen,
    elements: [
      ...screen.elements,
      { ...screen.elements.find((e) => e.testID === 'save')!, ref: '@twin', disabled: true },
    ],
  };
};

for (const [label, changed, subreason] of [
  ['wrong surface', () => page('Interrupted', 'save', '@wrong'), 'screen-changed'],
  ['replacement', () => page('Draft', 'copy', '@wrong'), 'target-changed'],
  ['hidden', hidden, 'target-changed'],
  ['ambiguous', ambiguous, 'target-changed'],
  ['indistinguishable surface', () => page('Draft', 'save', '@wrong'), 'no-effect'],
] as const) {
  test(`H3 ${label} refuses the original line with sticky evidence`, async () => {
    const f = queued([draft, draft, changed, draft]);
    const ledger = await runPlan(plan(), f.deps);
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.subreason, `press-retry-${subreason}`);
    assert.deepEqual(
      f.rows.map(({ attempt, outcome }) => [attempt, outcome]),
      [[1, 'fail']],
    );
    assert.deepEqual(f.actions, []);
  });
}

for (const [name, disposition] of [
  ['clean unproven', ios],
  ['unknown timeout', { ok: false, proven: false, error: 'RUNNER_TIMEOUT: private data' }],
  ['possible', android],
  ['explicit non-invocation', { ok: false, proven: false, executed: false }],
  ['moved', moved],
] as const) {
  test(`H4 ${name} spends the read budget without sending again`, async () => {
    const f = queued([draft], disposition);
    const result = await walkBlock(plan()[0], f.deps, undefined, undefined, undefined, undefined, {
      singleAttempt: true,
    });
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(
      f.deliveries(),
      'executed' in disposition || ('mutation' in disposition && disposition.mutation === 'none')
        ? 0
        : 1,
    );
    assert.equal(result.failure?.subreason, 'press-retry-no-effect');
    assert.deepEqual(f.reads.slice(2), [0, 500, 1000, 1500, 2000, 2500, 3000, 3500]);
    assert.equal(f.events[0].readsStarted, 8);
  });
}

const refused = (error: string): ActResult => ({
  ok: false,
  proven: false,
  mutation: 'none',
  error,
});
const NO_EFFECT = 'ACTION_OUTCOME_UNCERTAIN: No effect was observed within the window.';

// Only the runner's own code and listed reason word may reach the receipt, never the rest of its message.
for (const [name, error, named] of [
  [
    'a moved target without its frames',
    'TARGET_MOVED_BEFORE_DISPATCH: TARGET_MOVED_BEFORE_DISPATCH: target moved before dispatch (retained 24.0,320.0,350.0,56.0; live 24.0,322.0,350.0,56.0; delta 0.0,2.0,0.0,0.0; tolerance 1.0); no tap or typing was performed. Refresh the snapshot and retry.',
    'TARGET_MOVED_BEFORE_DISPATCH',
  ],
  [
    'an open app alert',
    'APP_ALERT_INTERRUPTION: APP_ALERT_INTERRUPTION: an open app alert blocks the gesture point and no alert button was pressed; no gesture was performed.',
    'APP_ALERT_INTERRUPTION',
  ],
  [
    'the listed word when the rest of the message is withheld',
    'LIVE_HIT_UNPROVEN: deadline; [private output withheld]',
    'LIVE_HIT_UNPROVEN: deadline',
  ],
  [
    'the code alone beside a word that is not listed',
    'LIVE_HIT_UNPROVEN: LIVE_HIT_UNPROVEN: canary; no tap was performed.',
    'LIVE_HIT_UNPROVEN',
  ],
  ['nothing for a code that is not listed', 'CANARY_CODE: CANARY_CODE: deadline; canary'],
  [
    'nothing for a message without a code',
    'Save canary could not be used: LIVE_HIT_UNPROVEN: deadline;',
  ],
] as const) {
  test(`an iOS Tap refused unsent names ${name}`, async () => {
    const f = queued([draft], refused(error));
    const ledger = await runPlan(plan(), f.deps);
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(f.events[0].firstDisposition, 'none');
    assert.equal(
      ledger.failure?.seen,
      `${NO_EFFECT}${named ? ` The iOS runner refused the Tap: ${named}.` : ''} The original action was never sent.`,
    );
  });
}

test('a Tap that may have acted names no refusal', async () => {
  const f = queued([draft], {
    ...refused('LIVE_HIT_UNPROVEN: LIVE_HIT_UNPROVEN: deadline; no tap was performed.'),
    mutation: 'possible',
  });
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.failure?.seen, `${NO_EFFECT} The original action may have taken effect.`);
});

test('a Tap that Android refused names no iOS runner', async () => {
  const f = queued([draft], moved);
  f.deps.platform = 'android';
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.failure?.seen, `${NO_EFFECT} The original action was never sent.`);
});

for (const quoted of [true, false]) {
  test(`H5 a ${quoted ? 'quoted' : 'phrase'} Press whose readback opens a system dialog leaves it to the next item`, async () => {
    const phraseDraft = () => {
      const screen = draft();
      return {
        ...screen,
        elements: screen.elements.filter((element) => element.kind === 'button'),
      };
    };
    let dismissed = false;
    const f = rig((_index, _time, sent) => {
      if (sent === 0) return quoted ? draft() : phraseDraft();
      return dismissed ? draft() : prompt('Allow access');
    });
    f.deps.hideDevMenu = async () => {
      throw new Error('unexpected dev menu');
    };
    const dialog = f.deps.dialog;
    f.deps.dialog = async (...args) => {
      dismissed = true;
      return dialog(...args);
    };
    f.deps.judge = scriptedJudge((questions) =>
      Object.fromEntries(
        Object.entries(questions).map(([id, question]) => [
          id,
          choice(question, Object.keys(question.criteria ?? {})[0]),
        ]),
      ),
    );
    const ledger = await runPlan(
      plan(`${quoted ? save : '1. Tap the Save button'}\n✓ "Draft"`),
      f.deps,
    );
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(f.sends, ['@old']);
    assert.deepEqual(
      f.actions.filter((action) => action !== 'shot'),
      ['dialog dismiss'],
    );
    assert.equal(ledger.recoveries, 1);
    assert.deepEqual(f.events, []);
  });
}

for (const [name, pid, expected] of [
  ['iOS', 123, 'PASS'],
  ['Android', undefined, 'FAIL'],
] as const) {
  test(`H5 a late ${name} Dialog with ${pid ? 'process continuity needs its own dispatch' : 'no process number and no known owner is refused'}`, async () => {
    const f = queued([
      () => ({ ...draft(), appProcessIdentifier: pid }),
      () => ({ ...draft(), appProcessIdentifier: pid }),
      () => prompt('Allow access', pid),
    ]);
    f.deps.platform = pid ? 'ios' : 'android';
    const ledger = await runPlan(plan(`${save}\n2. Dismiss the system dialog`), f.deps);
    assert.equal(ledger.verdict, expected);
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(f.actions.filter((action) => action.startsWith('dialog ')).length, pid ? 1 : 0);
    assert.equal(ledger.failure?.subreason, pid ? undefined : 'press-retry-evidence-unavailable');
  });
}

const readPrompt = (reply = permissionPromptReply()) =>
  captureScreen({
    now: () => 0,
    native: async () => ({
      ...reply,
      ...attested(reply.nodes.map((node, index) => ({ ...node, ref: `@e${index}` }))),
    }),
    react: async () => ({}),
  });
const latePromptPlan = `${save}\n2. Accept the system dialog`;

// The CLI README's rule for a planned Tap whose dialog appears only after the first readback, on Android.
test('a late Android permission prompt hands over to the planned dialog step', async () => {
  const shown = await readPrompt();
  const f = queued([draft, draft, draft, () => shown], android);
  f.deps.platform = 'android';
  const ledger = await runPlan(plan(latePromptPlan), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(ledger.steps[0].reason, late);
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(
    f.actions.filter((action) => action !== 'shot'),
    ['dialog accept'],
  );
  assert.deepEqual(
    f.events.map(({ outcome, proofReads }) => [outcome, proofReads]),
    [['passed-late', 2]],
  );
});

for (const [name, reads] of [
  ['seen once and then gone', (reply: PromptReply) => [reply, undefined]],
  [
    'whose words change between reads',
    (reply: PromptReply) =>
      // One more than the window reads: its last capture may be followed by a confirming one.
      Array.from({ length: 9 }, (_, read) => {
        const changed = structuredClone(reply);
        changed.nodes.find((node) => node.identifier === 'permission_message')!.label += ` ${read}`;
        return changed;
      }),
  ],
  [
    'hand-made with android as its owner',
    (reply: PromptReply) => {
      reply.nodes[0].packageName = 'android';
      return [reply];
    },
  ],
] as const) {
  test(`a late Android prompt ${name} leaves the Tap uncertain`, async () => {
    const late = await Promise.all(
      reads(permissionPromptReply()).map((reply) => (reply ? readPrompt(reply) : draft())),
    );
    const f = queued([draft, draft, ...late.map((screen) => () => screen)], android);
    f.deps.platform = 'android';
    const ledger = await runPlan(plan(latePromptPlan), f.deps);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.step, 1);
    assert.match(ledger.failure!.seen, /^ACTION_OUTCOME_UNCERTAIN/);
    assert.deepEqual(f.sends, ['@old']);
    assert.deepEqual(f.actions, []);
  });
}

test('a prompt owner never replaces a process number that either read carries', async () => {
  const shown = await readPrompt();
  const [, dialog] = plan(latePromptPlan)[0].items;
  for (const [before, current, proofReads] of [
    [undefined, undefined, 2],
    [123, 123, 2],
    [123, 456, 0],
    [123, undefined, 0],
    [undefined, 123, 0],
  ]) {
    const start = { ...draft(), appProcessIdentifier: before };
    const evidence = new pressRetry.PressRetryEvidence(start, start, dialog, undefined, 'possible');
    for (let read = 0; read < 2; read++)
      evidence.admit({ ...shown, appProcessIdentifier: current });
    assert.equal(evidence.proofReads, proofReads, `${before} then ${current}`);
  }
});

test('H5 expiry is exclusive and a single Review read cannot prove progress', async () => {
  const f = queued([draft, draft, review, draft]);
  f.deps.walkDeadlineMs = 500;
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.failure?.subreason, 'press-retry-screen-changed');
  assert.deepEqual(f.reads, [0, 0, 0]);
  assert.equal(f.events[0].proofReads, 1);
});

test('H5 a final overrun after stillness yields unavailable evidence', async () => {
  const f = queued([
    draft,
    draft,
    draft,
    () => {
      throw new CaptureDeadline();
    },
  ]);
  f.deps.walkDeadlineMs = 1000;
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.failure?.subreason, 'press-retry-evidence-unavailable');
  assert.equal(f.events[0].readOverran, true);
});

for (const videoPolicy of ['strict', 'non-strict'] as const) {
  for (const failure of ['empty', 'runner-down'] as const)
    test(`H6 ${videoPolicy} latches a native ${failure} read after a late pass`, async () => {
      const f = queued([draft]);
      f.deps.videoPolicy = videoPolicy;
      let nativeReads = 0;
      const readsPerGuard: number[] = [];
      f.deps.captureScreen = async (options) => {
        const start = nativeReads;
        try {
          return await captureScreen({
            ...options,
            requirePrivateInputs: true,
            async native() {
              const index = nativeReads++;
              if (index === 2 && failure === 'runner-down')
                throw new HandlerError('RN_FAST_RUNNER_DOWN', 'synthetic runner loss', {
                  runnerRelaunch: true,
                });
              return {
                ...attested(index === 2 ? [] : nativePage(index < 2 ? 'Draft' : 'Review')),
                snapshotGeneration: 7,
                keyboardVisible: false,
              };
            },
            async react() {
              return {};
            },
            now: f.deps.now,
          });
        } finally {
          if (options?.pressGuardRead) readsPerGuard.push(nativeReads - start);
        }
      };
      const ledger = await runPlan(plan(), f.deps);
      assert.equal(ledger.verdict, 'PASS');
      assert.equal(ledger.videoPublication, 'unknown');
      assert.equal(ledger.nonStrictPublication, undefined);
      assert.deepEqual(f.actions, []);
      assert.equal(f.events[0].readsStarted, 3);
      assert.equal(f.events[0].readsAdmitted, 2);
      assert.deepEqual(readsPerGuard, [1, 1, 1]);
    });

  test(`H6 ${videoPolicy} sends fixed terminal detail and no late screen data`, async () => {
    const f = queued([draft, draft, () => page('LATE-CANARY-59388')]);
    f.deps.videoPolicy = videoPolicy;
    const wire: string[] = [];
    const writer = createWriter((line) => wire.push(line), 'press-test');
    const ledger = await runPlan(plan(), f.deps);
    writer.diagnostic(f.events[0]);
    assert.equal(writer.result(resultForWalk(ledger, 'lease')), 1);
    assert.equal(ledger.steps[0].reason, ledger.failure?.seen);
    assert.equal(f.rows[0].reason, undefined);
    assert.ok(!JSON.stringify({ wire, ledger }).includes('LATE-CANARY-59388'));
    assert.strictEqual(f.rows[0].screenshot, undefined);
    assert.equal(ledger.failure?.subreason, 'press-retry-screen-changed');
  });
}

const CHANGED =
  'ACTION_OUTCOME_UNCERTAIN: The screen changed without proving the planned transition.';
for (const [name, runtimeInput, value, result, fixed] of [
  [
    'without runtime inputs',
    undefined,
    'effect',
    ios,
    `${CHANGED} The original action may have taken effect.`,
  ],
  [
    'with runtime inputs',
    'ZXQ9VJ8K5',
    'effect',
    ios,
    `${CHANGED} The original action may have taken effect.`,
  ],
  [
    'that names the iOS refusal',
    undefined,
    'deadline',
    refused(
      'LIVE_HIT_UNPROVEN: LIVE_HIT_UNPROVEN: deadline; native target activation unavailable; no tap was performed.',
    ),
    `${CHANGED} The iOS runner refused the Tap: LIVE_HIT_UNPROVEN: deadline. The original action was never sent.`,
  ],
] as const)
  test(`H6 late observed data cannot rewrite fixed Press detail ${name}`, async () => {
    const carrier = () => {
      const screen = page('Wrong page');
      const field = element('@secure', 'Secure field', { kind: 'input', secure: true });
      screen.elements.push(field);
      capturePrivateScreen(screen, [
        { values: [value], secure: true, elements: [field], associationUnique: true },
      ]);
      return screen;
    };
    const f = queued([draft, draft, carrier], result);
    const privacy = new ObservedPrivacy();
    f.deps.privacy = privacy;
    const run = () => runPlan(plan(), f.deps);
    const ledger = runtimeInput
      ? await withInputs(new RunInputs({ TOKEN: runtimeInput }, ['TOKEN'], privacy), run)
      : await run();
    assert.equal(ledger.verdict, 'FAIL');
    assert.notEqual(privacy.redact(value), value);
    assert.equal(ledger.failure?.seen, fixed);
    assert.equal(ledger.steps[0].reason, fixed);
    assert.deepEqual(f.actions, []);
  });

// Source: the agreed limit of input masking for a refused Tap. A value that shares only letters with QaReN's own
// refusal words hides none of them; a value that is such a word, or holds one whole, still hides it.
const RUNNER_REFUSAL =
  'LIVE_HIT_UNPROVEN: deadline; native target activation unavailable; no tap was performed.';
const refusedRun = (inputs: RunInputs, privacy: ObservedPrivacy) =>
  withInputs(inputs, () => {
    const { code, message } = describeError(new HandlerError('LIVE_HIT_UNPROVEN', RUNNER_REFUSAL));
    const f = queued([draft], refused(`${code}: ${message}`));
    f.deps.privacy = privacy;
    return runPlan(plan(), f.deps);
  });
for (const [value, named, code = 'ACTION_OUTCOME_UNCERTAIN:'] of [
  ['liveLINE9', 'LIVE_HIT_UNPROVEN: deadline'],
  ['deadline', 'LIVE_HIT_UNPROVEN'],
  ['Deadline-77', 'LIVE_HIT_UNPROVEN'],
  // This value also shares `_UN` with the step's own code, which is not a refusal word and stays hidden.
  ['live_hit_unproven-77', `${MASK} deadline`, MASK],
] as const)
  for (const tier of ['SECRET', 'TEST-PII'] as const)
    test(`a refused Tap beside the ${tier} input ${value} names ${named}`, async () => {
      const privacy = new ObservedPrivacy();
      const inputs = new RunInputs(
        { TOKEN: value },
        ['TOKEN'],
        privacy,
        tier === 'TEST-PII' ? ['TOKEN'] : [],
      );
      const wire: string[] = [];
      const ledger = await refusedRun(inputs, privacy);
      const detail = `${code} No effect was observed within the window. The iOS runner refused the Tap: ${named}. The original action was never sent.`;
      assert.equal(ledger.steps[0].reason, detail);
      assert.equal(ledger.failure?.seen, detail);
      createWriter((line) => wire.push(line), 'press-test').result(resultForWalk(ledger, 'lease'));
      assert.equal(JSON.parse(wire[0]).payload.failure.seen, detail);
    });

// Source: the two masking rules of one run. Its log hides app text, the same word included; the refused Tap's own
// sentence names that word.
test('a refused Tap keeps its reason while the log hides a listed text over two lines beside that word', async () => {
  const privacy = new ObservedPrivacy();
  privacy.listTexts(['Robin Hood']);
  const inputs = new RunInputs({ TOKEN: 'liveLINE9' }, ['TOKEN'], privacy, ['TOKEN']);
  assert.equal(inputs.logMask()('saw Robin\nHood deadline\nleft\n'), `saw ${MASK} ${MASK}\nleft\n`);
  const ledger = await refusedRun(inputs, privacy);
  assert.equal(
    ledger.steps[0].reason,
    'ACTION_OUTCOME_UNCERTAIN: No effect was observed within the window. The iOS runner refused the Tap: LIVE_HIT_UNPROVEN: deadline. The original action was never sent.',
  );
});

test('every refusal a Tap can name stays whole beside a value that shares any three of its letters', () => {
  for (const refusal of [
    'APP_ALERT_INTERRUPTION',
    'TARGET_MOVED_BEFORE_DISPATCH',
    ...LIVE_HIT_REFUSAL_WORDS.map((word) => `LIVE_HIT_UNPROVEN: ${word}`),
  ]) {
    const detail = pressRetryDetail('press-retry-no-effect', 'none', false, refusal);
    for (const word of refusal.split(': '))
      for (let at = 0; at + 3 <= word.length; at++) {
        const value = `${word.slice(at, at + 3).toLowerCase()}#7`;
        const inputs = new RunInputs({ TOKEN: value }, ['TOKEN'], new ObservedPrivacy());
        assert.ok(
          inputs.redactDeclared(detail, IOS_TAP_REFUSAL_WORDS).includes(` the Tap: ${refusal}. `),
          `${value} in ${refusal}`,
        );
      }
  }
});

test('a value that shares letters with refusal words hides them in app text and runner messages', () => {
  const privacy = new ObservedPrivacy();
  new RunInputs({ TOKEN: 'liveLINE9' }, ['TOKEN'], privacy);
  assert.equal(privacy.redact('Payment deadline: Friday'), `Payment ${MASK} Friday`);
  assert.equal(
    privacy.redact(RUNNER_REFUSAL),
    `${MASK} ${MASK} ${MASK} target activation unavailable; no tap was performed.`,
  );
});

const diagnostic = {
  kind: 'press-retry',
  line: 1,
  operationId: 1,
  outcome: 'passed-late',
  readsStarted: 3,
  readsAdmitted: 2,
  proofReads: 2,
  screenChanged: true,
  targetChanged: false,
  initialUnchanged: true,
  initialDialog: false,
  readOverran: false,
  confirmingRead: false,
  firstDisposition: 'possible',
  networkIdle: 'unknown',
};

test('H6 diagnostic is closed and eligible without runtime inputs', () => {
  assert.deepEqual(cleanDiagnostic(diagnostic), diagnostic);
  for (const invalid of [
    { line: 0 },
    { operationId: 0 },
    { readsStarted: 1.5 },
    { readsStarted: 9 },
    { readsStarted: 10, readsAdmitted: 9, confirmingRead: true },
    { confirmingRead: 'true' },
    { readsAdmitted: 4 },
    { proofReads: 1 },
    { initialDialog: 'false' },
    { firstDisposition: 'tap' },
    { networkIdle: 'yes' },
    { extra: 'rejected' },
  ])
    assert.equal(cleanDiagnostic({ ...diagnostic, ...invalid }), undefined);
  const confirmed = { ...diagnostic, readsStarted: 9, readsAdmitted: 9, confirmingRead: true };
  assert.deepEqual(cleanDiagnostic(confirmed), confirmed);
  const { confirmingRead: _omitted, ...legacy } = diagnostic;
  assert.equal(cleanDiagnostic(legacy), undefined);
  const wire: string[] = [];
  createWriter((line) => wire.push(line), 'press-test').diagnostic(diagnostic);
  assert.ok(wire.some((line) => line.includes('"press-retry"')));
});

for (const separate of [false, true]) {
  test(`H7 saved replay preserves original selector and ${separate ? 'cross-block' : 'same-block'} Check`, async () => {
    const appRoot = mkdtempSync(join(tmpdir(), 'press-retry-'));
    try {
      const blocks = plan(
        separate ? `### Save\n${save}\n### Review\n${check}` : `${save}\n${check}`,
      );
      const store = { appRoot, appId: 'com.example.app', platform: 'ios' as const };
      for (const block of blocks) {
        const stored = serializeBlock(
          block,
          block.items.map((item) => ({
            block: block.slug,
            line: item.line,
            text: item.raw,
            attempt: 1,
            kind: 'step',
            resolvedBy: 'exact',
            t: 0,
            outcome: 'pass',
            ...(item.kind === 'press' ? { selector: { id: 'save' } } : {}),
          })),
          store,
        );
        assert.ok('yaml' in stored);
        writeBlock(appRoot, block.slug, stored.yaml);
      }
      const f = queued([draft, draft, review]);
      const ledger = await runPlan(blocks, f.deps, [], store);
      assert.deepEqual(f.sends, ['@old']);
      assert.equal(ledger.verdict, 'PASS');
      assert.equal(ledger.blocks[0].source, 'replayed');
      assert.deepEqual(ledger.steps[0].selector, { id: 'save' });
      assert.equal(ledger.steps[0].reason, late);
      assert.ok(f.reads.length >= 5);
      const file = join(appRoot, '.qaren', 'actions', `${blocks[0].slug}.yaml`);
      const bytes = readFileSync(file);
      const wrong = queued([draft, draft, () => page('Wrong')]);
      const failed = await runPlan(blocks, wrong.deps, [], store);
      assert.deepEqual(wrong.sends, ['@old']);
      assert.equal(failed.failure?.subreason, 'press-retry-screen-changed');
      assert.equal(failed.blocks[0].source, 'replayed');
      assert.equal(wrong.rows[0].operationId, wrong.events[0].operationId);
      assert.deepEqual(readFileSync(file), bytes);
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  });
}

for (const [name, before, candidate, successor, expected] of [
  ['already present', () => page('Review'), review, check, 'press-retry-no-effect'],
  [
    'ambiguous exact ID',
    draft,
    () => {
      const screen = page('Review', 'next');
      screen.elements.push(draft().elements.find((e) => e.testID === 'save')!);
      return {
        ...screen,
        elements: [
          ...screen.elements,
          { ...screen.elements.find((e) => e.testID === 'next')!, ref: '@twin', disabled: true },
        ],
      };
    },
    '2. Tap "next"',
    'press-retry-screen-changed',
  ],
  ['phrase successor', draft, review, '2. Tap the continue button', 'press-retry-screen-changed'],
  ['no execution', draft, review, check, 'press-retry-screen-changed'],
] as const) {
  test(`H7 ${name} cannot prove the original Press`, async () => {
    const f = queued([before, before, candidate], name === 'no execution' ? moved : ios);
    const ledger = await runPlan(plan(`${save}\n${successor}`), f.deps);
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(ledger.failure?.subreason, expected);
    assert.equal(f.rows.length, 1);
  });
}

test('H5 an incomplete read resets the proof pair and a later change of process terminates it', async () => {
  const f = queued([
    () => ({ ...draft(), appProcessIdentifier: 123 }),
    () => ({ ...draft(), appProcessIdentifier: 123 }),
    () => ({ ...review(), appProcessIdentifier: 123 }),
    () => {
      throw new NativeSnapshotIncomplete(0, ['unattested']);
    },
    () => ({ ...review(), appProcessIdentifier: 456 }),
  ]);
  f.deps.appProcess = { expected: 123 };
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.failure?.seen ?? '', /APP_PROCESS_CHANGED/);
  assert.equal(f.events[0].outcome, 'process-ended');
  assert.equal(f.events[0].proofReads, 0);
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.actions, []);
});

function withSavedStore(
  run: (store: { appRoot: string; appId: string; platform: 'ios' }) => Promise<void>,
): Promise<void> {
  const appRoot = mkdtempSync(join(tmpdir(), 'press-successor-'));
  return run({ appRoot, appId: 'com.example.app', platform: 'ios' }).finally(() => {
    rmSync(appRoot, { recursive: true, force: true });
  });
}

function saveSelector(
  block: ReturnType<typeof plan>[number],
  store: { appRoot: string; appId: string; platform: 'ios' },
  selector: { id: string } | { text: string },
): void {
  const item = block.items[0];
  const result = serializeBlock(
    block,
    [
      {
        block: block.slug,
        line: item.line,
        text: item.raw,
        attempt: 1,
        kind: 'step',
        resolvedBy: 'exact',
        t: 0,
        outcome: 'pass',
        selector,
      },
    ],
    store,
  );
  assert.ok('yaml' in result);
  writeBlock(store.appRoot, block.slug, result.yaml);
}

for (const saved of [true, false]) {
  test(`H7 a cross-block successor reuses the validated ${saved ? 'stored ID' : 'absence'}`, () =>
    withSavedStore(async (store) => {
      const blocks = plan(`### Save\n${save}\n### Next\n2. Tap "next"`);
      if (saved) saveSelector(blocks[1], store, { id: 'next' });
      const destination = () => page('Review', 'next', '@next');
      const f = queued([draft, draft, destination]);
      let proofReads = -1;
      const event = f.deps.pressRetry;
      f.deps.pressRetry = (decision) => {
        event?.(decision);
        proofReads = f.reads.length;
        saveSelector(blocks[1], store, { text: 'next' });
      };
      const ledger = await runPlan(blocks, f.deps, [], store);
      assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
      assert.equal(ledger.blocks[1].source, saved ? 'replayed' : 'discovered');
      assert.deepEqual(f.sends, ['@old', '@next']);
      assert.ok(proofReads >= 4);
      assert.ok(f.reads.length >= proofReads + 2);
    }));
}

for (const [action, label, verdict] of [
  ['Tap "next"', 'Review', 'FAIL'],
  ['Fill "next" with "sample"', 'Review', 'FAIL'],
  ['Wait for "next"', 'Review', 'FAIL'],
  ['Wait for "next"', 'next', 'PASS'],
] as const) {
  test(`H7 stored text ${action} keeps its discriminator with visible title "${label}"`, () =>
    withSavedStore(async (store) => {
      const blocks = plan(`### Save\n${save}\n### Next\n2. ${action}`);
      saveSelector(blocks[1], store, { text: 'next' });
      const destination = () => page(label, 'next', '@next');
      const f = queued([draft, draft, destination]);
      const ledger = await runPlan(blocks, f.deps, [], store);
      assert.equal(ledger.verdict, verdict, JSON.stringify(ledger.failure));
      assert.deepEqual(f.sends, ['@old']);
      assert.equal(f.events[0].proofReads, verdict === 'PASS' ? 2 : 0);
      assert.equal(ledger.steps.length, verdict === 'PASS' ? 2 : 1);
    }));
}

test('H7 a block precondition is the immediate successor', async () => {
  const blocks = plan(`### Save\n${save}\n### Next\nstarts on: "gate"\n2. Tap "next"`);
  const f = queued([draft, draft, () => page('Review', 'next', '@next')]);
  const ledger = await runPlan(blocks, f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(f.sends, ['@old']);
  assert.equal(ledger.steps.length, 1);
  assert.equal(f.events[0].proofReads, 0);
});

test('H7 an authored Wait does not combine a literal-text vote with an exact-ID vote', async () => {
  const f = queued([draft, draft, () => page('next'), () => page('Review', 'next'), draft]);
  const ledger = await runPlan(plan(`${save}\n2. Wait for "next"`), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.steps.length, 1);
  assert.deepEqual(f.sends, ['@old']);
});

test('H5 a transient planned Dialog with no process evidence stays unavailable', async () => {
  const f = queued([draft, draft, () => prompt('Allow access'), draft]);
  f.deps.platform = 'android';
  const ledger = await runPlan(plan(`${save}\n2. Dismiss the system dialog`), f.deps);
  assert.equal(ledger.failure?.subreason, 'press-retry-evidence-unavailable');
  assert.deepEqual(f.actions, []);
  assert.equal(f.events[0].screenChanged, true);
});

test('H5 a stop during the guard pause preempts its decision', async () => {
  const f = queued([draft, draft, review]);
  let cancelled = false;
  f.deps.cancelled = () => cancelled;
  f.deps.sleep = async () => {
    cancelled = true;
  };
  const result = await runPlan(plan(), f.deps);
  assert.match(result.failure?.seen ?? '', /RUN_CANCELLED/);
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.events, []);
  assert.equal(f.reads.length, 3);
});

for (const arrives of [true, false]) {
  test(`H5 a saved-login Tap ${arrives ? 'is proven by' : 'keeps its context without'} the recovered outer step`, async () => {
    let sentAt: number | undefined;
    const signIn = () => page('Sign in', 'signin', '@signin');
    const f = rig((_index, time, sent) => {
      if (sent === 0 || !arrives || time < sentAt! + 600) return signIn();
      return page('Home', 'home', '@home');
    });
    const send = f.deps.press;
    f.deps.press = async (...args) => {
      sentAt ??= f.deps.now();
      return send(...args);
    };
    f.deps.hideDevMenu = async () => {
      throw new Error('unexpected dev menu');
    };
    f.deps.login = {
      marker: { id: 'signin' },
      block: { ...plan('1. Tap "signin"')[0], slug: 'login' },
    };
    const outcome = await walkBlock(plan('1. Tap "home"')[0], f.deps);
    if (arrives) {
      assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
      assert.deepEqual(f.sends, ['@signin', '@home']);
      assert.deepEqual(
        outcome.rows.map(({ block, outcome }) => [block, outcome]),
        [
          ['login', 'pass'],
          [outcome.block.key, 'retry'],
          [outcome.block.key, 'pass'],
        ],
      );
      assert.equal(outcome.rows[0].reason, late);
      assert.deepEqual(
        f.events.map((event) => event.outcome),
        ['passed-late'],
      );
      return;
    }
    assert.equal(outcome.block.outcome, 'fail');
    assert.deepEqual(f.sends, ['@signin']);
    const reason = outcome.failure?.subreason;
    assert.ok(reason?.startsWith('press-retry-'), reason);
    assert.equal(
      outcome.failure?.seen,
      `the login block did not pass: ${pressRetryDetail(reason as never, 'possible')}`,
    );
  });
}

// AI-567 follow-up: one confirming read after the window when its last read cast the first vote.
const drafts = (count: number) => Array.from({ length: count }, () => draft);
const lastSlot = (confirm: () => Screen) => [draft, draft, ...drafts(7), review, confirm];
const windowReads = [0, 500, 1000, 1500, 2000, 2500, 3000, 3500];

for (const [platform, result] of [
  ['ios', ios],
  ['android', android],
] as const) {
  test(`C1 ${platform} a last-slot first vote is confirmed by one read after the window`, async () => {
    const f = queued(lastSlot(review), result);
    f.deps.platform = platform;
    const ledger = await runPlan(plan(), f.deps);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(f.deliveries(), 1);
    assert.deepEqual(
      f.rows.map(({ attempt, outcome }) => [attempt, outcome]),
      [
        [1, 'pass'],
        [1, 'pass'],
      ],
    );
    assert.equal(ledger.steps[0].reason, late);
    // Two captures before the window, eight in it, one confirming read, then the Check's own capture.
    assert.deepEqual(f.reads.slice(2, 11), [...windowReads, 4000]);
    assert.equal(f.reads.length, 12);
    assert.equal(f.events.length, 1);
    assert.deepEqual(
      {
        outcome: f.events[0].outcome,
        readsStarted: f.events[0].readsStarted,
        readsAdmitted: f.events[0].readsAdmitted,
        proofReads: f.events[0].proofReads,
        confirmingRead: f.events[0].confirmingRead,
        readOverran: f.events[0].readOverran,
      },
      {
        outcome: 'passed-late',
        readsStarted: 9,
        readsAdmitted: 9,
        proofReads: 2,
        confirmingRead: true,
        readOverran: false,
      },
    );
    assert.deepEqual(cleanDiagnostic(f.events[0]), f.events[0]);
  });
}

// 300 ms reads: the window (600-4600) ends on a full pause. 330 ms reads: the pause after the vote is
// cut at the window end (4660) and the confirming read waits the rest of the 500 ms (until 4810).
for (const [ms, starts] of [
  [300, [0, 300, 600, 1400, 2200, 3000, 3800, 4600, 4900]],
  [330, [0, 330, 660, 1490, 2320, 3150, 3980, 4810, 5140]],
] as const) {
  test(`C1 ${ms} ms reads end the window by time and keep the 500 ms cadence for the confirming read`, async () => {
    const screens = [draft, draft, draft, draft, draft, draft, review, review];
    const f = rig((index) => screens[Math.min(index, screens.length - 1)]());
    const read = f.deps.captureScreen;
    f.deps.captureScreen = async (options) => {
      const screen = await read(options);
      f.advance(ms);
      return screen;
    };
    const ledger = await runPlan(plan(), f.deps);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(f.sends, ['@old']);
    assert.deepEqual(f.reads, starts);
    assert.equal(f.events[0].readsStarted, 6);
    assert.equal(f.events[0].confirmingRead, true);
  });
}

test('C1 the confirming limit is the settle budget and leaves room after the window', () => {
  // A namespace read keeps the file loadable on a build without the constant.
  const limit = (pressRetry as Record<string, unknown>).PRESS_RETRY_CONFIRM_LIMIT_MS;
  assert.equal(limit, SETTLE_DEFAULT_BUDGET_MS);
  assert.ok((limit as number) > pressRetry.PRESS_RETRY_WINDOW_MS + pressRetry.PRESS_RETRY_POLL_MS);
});

for (const [name, confirm, expected] of [
  ['the old screen', draft, 'press-retry-screen-changed'],
  ['a different screen', () => page('Interrupted', 'save', '@wrong'), 'press-retry-screen-changed'],
  ['an unplanned system dialog', () => prompt('Allow access', 123), 'press-retry-screen-changed'],
  ['a replaced target', () => page('Draft', 'copy', '@wrong'), 'press-retry-target-changed'],
] as const) {
  test(`C2 a confirming read that shows ${name} keeps the refusal and reads once`, async () => {
    // A build that took more than one read after the window would reach the later Review reads.
    const f = queued([...lastSlot(confirm), review, review]);
    const ledger = await runPlan(plan(), f.deps);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.subreason, expected);
    assert.equal(ledger.failure?.seen, pressRetryDetail(expected, 'possible'));
    assert.deepEqual(f.sends, ['@old']);
    assert.deepEqual(f.actions, []);
    assert.deepEqual(
      f.rows.map(({ attempt, outcome }) => [attempt, outcome]),
      [[1, 'fail']],
    );
    assert.deepEqual(f.reads.slice(2), [...windowReads, 4000]);
    assert.equal(f.events[0].outcome, expected);
    assert.equal(f.events[0].readsStarted, 9);
    assert.equal(f.events[0].proofReads, 0);
    assert.equal(f.events[0].confirmingRead, true);
  });
}

for (const [name, failure] of [
  ['incomplete', () => new NativeSnapshotIncomplete(0, ['unattested'])],
  ['overrun', () => new CaptureDeadline()],
] as const) {
  test(`C2 an ${name} confirming read keeps the refusal and withholds media`, async () => {
    const f = queued(
      lastSlot(() => {
        throw failure();
      }),
    );
    const ledger = await runPlan(plan(), f.deps);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.subreason, 'press-retry-screen-changed');
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(f.reads.length, 11);
    assert.equal(f.events[0].confirmingRead, true);
    assert.equal(f.events[0].readsStarted, 9);
    assert.equal(f.events[0].readsAdmitted, 8);
    assert.equal(f.events[0].proofReads, 0);
    assert.equal(f.events[0].readOverran, name === 'overrun');
    assert.equal(ledger.videoPublication, 'unknown');
  });
}

test('C2 a confirming read that returns after the settle budget cannot confirm', async () => {
  const f = queued(lastSlot(review));
  const read = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    const index = f.reads.length;
    const screen = await read(options);
    // Window opens at 0; the confirming read starts at 4000 and its result lands at 6000.
    if (index === 10) f.advance(2000);
    return screen;
  };
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.subreason, 'press-retry-screen-changed');
  assert.deepEqual(f.sends, ['@old']);
  assert.equal(f.events[0].readOverran, true);
  assert.equal(f.events[0].confirmingRead, true);
});

for (const [name, screens, verdict, reads] of [
  ['an earlier first vote without a second', [...drafts(6), review, draft], 'FAIL', 8],
  ['two in-window votes', [...drafts(6), review, review], 'PASS', 8],
  ['no vote', drafts(8), 'FAIL', 8],
] as const) {
  test(`C3 ${name} takes no confirming read`, async () => {
    const f = queued([draft, draft, ...screens, review, review]);
    const ledger = await runPlan(plan(), f.deps);
    assert.equal(ledger.verdict, verdict);
    assert.deepEqual(f.sends, ['@old']);
    assert.deepEqual(f.reads.slice(2, 2 + reads), windowReads.slice(0, reads));
    assert.equal(f.events[0].readsStarted, reads);
    assert.equal(f.events[0].confirmingRead, false);
    if (verdict === 'FAIL') assert.equal(f.reads.length, 2 + reads);
  });
}

for (const [deadline, verdict] of [
  [4000, 'FAIL'],
  [3600, 'FAIL'],
  [4001, 'PASS'],
] as const) {
  test(`C4 a walk deadline at ${deadline} ms bounds the confirming read`, async () => {
    const f = queued(lastSlot(review));
    f.deps.walkDeadlineMs = deadline;
    let slept = 0;
    const sleep = f.deps.sleep;
    f.deps.sleep = async (ms) => {
      slept += ms;
      await sleep(ms);
    };
    const ledger = await runPlan(plan(), f.deps);
    if (verdict === 'FAIL') assert.equal(slept, 3500);
    assert.equal(ledger.verdict, verdict);
    assert.deepEqual(f.sends, ['@old']);
    assert.equal(f.events[0].confirmingRead, verdict === 'PASS');
    assert.equal(f.reads.length, verdict === 'PASS' ? 12 : 10);
    if (verdict === 'FAIL') {
      assert.equal(ledger.failure?.subreason, 'press-retry-screen-changed');
      assert.equal(f.events[0].proofReads, 1);
    }
  });
}

test('C4 an iOS planned Dialog first seen in the last slot is confirmed and then acts once', async () => {
  const pid = 123;
  const app = () => ({ ...draft(), appProcessIdentifier: pid });
  const f = queued([app, app, ...Array(7).fill(app), () => prompt('Allow access', pid)]);
  const ledger = await runPlan(plan(`${save}\n2. Dismiss the system dialog`), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.sends, ['@old']);
  assert.equal(f.actions.filter((action) => action.startsWith('dialog ')).length, 1);
  assert.equal(f.events[0].confirmingRead, true);
});

test('C5 a read that cannot start at the window end still leaves the confirming read', async () => {
  // The voting read ends at 4099, so its full 500 ms pause stops 1 ms short of the window end (4600).
  // The loop top sees 4599 and the capture sees 4600: the old early exit skipped the confirming read.
  const screens = [draft, draft, draft, draft, draft, draft, review, review];
  let tick = false;
  const f = rig((index) => screens[Math.min(index, screens.length - 1)]());
  let time = 0;
  f.deps.now = () => (tick ? time++ : time);
  f.deps.sleep = async (ms) => {
    time += ms;
    if (f.reads.length === 7) tick = true;
  };
  f.deps.captureScreen = async () => {
    const index = f.reads.length;
    f.reads.push(time);
    const screen = screens[Math.min(index, screens.length - 1)]();
    time += index === 6 ? 299 : 300;
    return screen;
  };
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.sends, ['@old']);
  assert.equal(f.events[0].confirmingRead, true);
  assert.equal(f.events[0].readsStarted, 6);
});

// 300 ms reads: the voting read ends at 4100 and the pause aimed at the window end (4600) wakes at 4599.
function earlyWake(screens: (() => Screen)[]) {
  const f = queued(screens);
  const read = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    const screen = await read(options);
    f.advance(300);
    return screen;
  };
  let woke = false;
  const sleep = f.deps.sleep;
  f.deps.sleep = async (ms) => {
    await sleep(ms);
    if (!woke && f.deps.now() === 4600) {
      woke = true;
      f.advance(-1);
    }
  };
  return f;
}

test('C6 a pause aimed at the window end that wakes early still leaves the confirming read', async () => {
  const f = earlyWake([draft, draft, draft, draft, draft, draft, review, review]);
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.reads, [0, 300, 600, 1400, 2200, 3000, 3800, 4600, 4900]);
  const { outcome, readsStarted, readsAdmitted, confirmingRead, readOverran } = f.events[0];
  assert.deepEqual(
    { outcome, readsStarted, readsAdmitted, confirmingRead, readOverran },
    {
      outcome: 'passed-late',
      readsStarted: 6,
      readsAdmitted: 6,
      confirmingRead: true,
      readOverran: false,
    },
  );
});

test('C7 a pause aimed at the window end that wakes early ends a window without a vote on time', async () => {
  const f = earlyWake(drafts(8));
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.subreason, 'press-retry-no-effect');
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.reads, [0, 300, 600, 1400, 2200, 3000, 3800]);
  assert.equal(f.events[0].readOverran, false);
  assert.equal(f.events[0].readsStarted, 5);
  assert.equal(f.events[0].readsAdmitted, 5);
  assert.notEqual(ledger.videoPublication, 'unknown');
});

test('C2 a process change on the confirming read ends as process-ended', async () => {
  const app = (screen: () => Screen, pid: number) => () => ({
    ...screen(),
    appProcessIdentifier: pid,
  });
  const f = queued([
    app(draft, 123),
    app(draft, 123),
    ...Array(7).fill(app(draft, 123)),
    app(review, 123),
    app(review, 456),
  ]);
  f.deps.appProcess = { expected: 123 };
  const ledger = await runPlan(plan(), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.failure?.seen ?? '', /APP_PROCESS_CHANGED/);
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.actions, []);
  assert.equal(f.events[0].outcome, 'process-ended');
  assert.equal(f.events[0].confirmingRead, true);
  assert.equal(f.events[0].readsAdmitted, 8);
});

test('C2 a RedBox on the confirming read refuses without a dismissal', async () => {
  const overlay = (): Screen => ({
    ...page('Error', 'dismiss', '@dismiss'),
    front: 'dev-redbox',
    devError: { variant: 'redbox', dismissRef: '@dismiss' },
  });
  const f = queued(lastSlot(overlay));
  const result = await walkBlock(plan()[0], f.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(result.refusal?.code, 'DEV_REDBOX_ACTION_UNCERTAIN');
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.actions, []);
  assert.equal(f.events[0].outcome, 'capture-refused');
  assert.equal(f.events[0].confirmingRead, true);
});

test('C2 a stop during the confirming pause preempts the decision', async () => {
  const f = queued(lastSlot(review));
  let cancelled = false;
  let sleeps = 0;
  const sleep = f.deps.sleep;
  f.deps.cancelled = () => cancelled;
  f.deps.sleep = async (ms) => {
    await sleep(ms);
    // Seven pauses inside the window, then the confirming pause.
    if (++sleeps === 8) cancelled = true;
  };
  const result = await runPlan(plan(), f.deps);
  assert.match(result.failure?.seen ?? '', /RUN_CANCELLED/);
  assert.deepEqual(f.sends, ['@old']);
  assert.deepEqual(f.events, []);
  assert.equal(f.reads.length, 10);
});

test('P1: recovered press requires original absence and two complete same-app votes', () => {
  const next = plan()[0].items[1];
  const before = { ...draft(), appProcessIdentifier: 811 };
  const yes = { ...review(), appProcessIdentifier: 811 };
  const vote = pressRetry.recoveredPressProven ?? (() => false);
  assert.equal(vote(next, before, yes, yes), true);
  assert.equal(vote(next, before, before, yes), false);
  assert.equal(vote(next, yes, yes, yes), false);
  assert.equal(vote(next, before, yes, { ...yes, appProcessIdentifier: 812 }), false);
  assert.equal(vote(next, before, yes, { ...yes, front: 'dialog' }), false);
  assert.equal(
    vote(next, before, yes, { ...yes, coverage: { native: 'incomplete', react: 'complete' } }),
    false,
  );
  assert.equal(vote(undefined, before, yes, yes), false);
});

// QARE-1752: what counts as new words after a Tap, and as words that have gone.
const waitFor = (line: string) => parsePlan(`1. ${line}`).blocks![0].items[0];
const quotedWait = waitFor(`Wait for "${WORDS}" to appear`);
const oldScreen = () => phone([saveButton]);

test('U1: a reading shows new words when the old screen listed them nowhere', () => {
  assert.equal(pressRetry.wordsAppeared(quotedWait, oldScreen(), screens.open()), true);
});

for (const [name, next, before, seen] of [
  ['the old screen lists them', quotedWait, phone([saveButton, toast()]), screens.open()],
  ['only a longer text holds them', quotedWait, oldScreen(), screens.longerText()],
  [
    'another process shows them',
    quotedWait,
    oldScreen(),
    { ...screens.open(), appProcessIdentifier: 42 },
  ],
  [
    'the reading is incomplete',
    quotedWait,
    oldScreen(),
    { ...screens.open(), coverage: { native: 'incomplete', react: 'unknown' } },
  ],
  [
    'the reading has a dev error',
    quotedWait,
    oldScreen(),
    { ...screens.open(), devError: { message: 'Render error' } },
  ],
  [
    'an app alert may have covered the old screen',
    quotedWait,
    phone([saveButton, appAlert]),
    screens.open(),
  ],
  ['the Wait is described', waitFor('Wait for the reminder message'), oldScreen(), screens.open()],
  [
    'the Wait has a precondition',
    { ...quotedWait, precondition: true },
    oldScreen(),
    screens.open(),
  ],
  ['the Wait asks the person', { ...quotedWait, person: true }, oldScreen(), screens.open()],
  ['no Wait follows', undefined, oldScreen(), screens.open()],
] as const)
  test(`U1: words are not new when ${name}`, () => {
    assert.equal(pressRetry.wordsAppeared(next as never, before, seen as Screen), false);
  });

// Views the phone's list leaves out, such as one hidden from accessibility or a text under a labelled view.
for (const [name, words, host, text] of [
  ['a view with that testID', TOAST_ID, { testID: TOAST_ID, hidden: true }, { kind: 'none' }],
  ['a text with those words', WORDS, {}, { kind: 'block', content: `${WORDS} today` }],
] as const)
  test(`U1: words are not new when React drew ${name} on the old screen`, () => {
    const before = oldScreen();
    before.reactHostEvidence = {
      hosts: [{ role: null, roleSource: 'none', capabilities: {}, ...host }],
      complete: true,
      typography: { nodes: [{ hostType: 'RCTText', text }], complete: true },
    } as never;
    const next = waitFor(`Wait for "${words}" to appear`);
    assert.equal(pressRetry.wordsAppeared(next, before, screens.open()), false);
    assert.equal(pressRetry.wordsAppeared(next, oldScreen(), screens.open()), true);
  });

for (const [name, late, words, left] of [
  ['the message has gone', screens.gone, WORDS, true],
  ['only a longer text is left', screens.longerText, WORDS, true],
  ['the message slid off the screen', screens.slidOff, WORDS, true],
  ['the message stays mounted in React only', screens.onlyInReact, TOAST_ID, true],
  ['it is open', screens.open, WORDS, false],
  ['it is under the keyboard', screens.underKeyboard, WORDS, false],
  ['it is under a native view', screens.underView, WORDS, false],
  ['it is behind an app alert', screens.behindAlert, WORDS, false],
  ['its text is unresolved', screens.unresolved, WORDS, false],
  ['the reading is incomplete', screens.incomplete, WORDS, false],
  ['it is hidden in place on Android', screens.hiddenInPlace, WORDS, false],
  [
    'a tall element still fills half its area behind an alert',
    screens.tallBehindAlert,
    TOAST_ID,
    false,
  ],
  ['the place of the input is unknown', screens.fieldPlaceUnknown, TOAST_ID, false],
  ['a field line is under the keyboard', screens.mailUnderKeyboard, MAIL_LINE, false],
] as const)
  test(`U2: the words ${left ? 'have left' : 'have not left'} when ${name}`, () => {
    assert.equal(pressRetry.wordsLeft(words, late()), left);
  });
