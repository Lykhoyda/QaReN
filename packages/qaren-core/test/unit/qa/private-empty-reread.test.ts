import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import {
  boundedCapture,
  captureScreen,
  CaptureDeadline,
  NativeCaptureError,
  AppProcessGoneError,
  type NativeObservation,
} from '../../../dist/qa/capture.js';
import { HandlerError } from '../../../dist/qa/adapt.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { nativeCapture } from './platform-presence-fixtures.ts';
import type { TimingEvent } from '../../../dist/qa/timing.js';

function emptyCapture(): NativeObservation {
  return {
    nodes: [],
    truncated: false,
    normalizationDroppedNodes: 0,
    snapshotVerdict: {
      state: 'degraded',
      nodeCount: 0,
      refMapUpdated: false,
      reasons: ['empty-capture'],
    },
  };
}

function clock(t: TestContext) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return {
    now: () => now,
    elapse(ms: number) {
      now += ms;
    },
    async advance(ms: number) {
      now += ms;
      t.mock.timers.tick(ms);
      await nextTurn();
    },
  };
}

function droppedCapture(dropped = 5): NativeObservation {
  return {
    nodes: [{ ref: '@partial', type: 'Button', label: 'Partial screen' }],
    truncated: false,
    normalizationDroppedNodes: dropped,
    snapshotVerdict: { state: 'ok', nodeCount: 1, refMapUpdated: true, reasons: [] },
  };
}

for (const withEmpty of [false, true]) {
  test(`dropped private capture recovers to a fresh complete screen${withEmpty ? ' through an empty read' : ''}`, async (t) => {
    const time = clock(t);
    const events: TimingEvent[] = [];
    const reads: number[] = [];
    let reactReads = 0;
    const result = captureScreen({
      requirePrivateInputs: true,
      now: time.now,
      timing: (event) => events.push(event),
      native: async () => {
        reads.push(time.now());
        if (reads.length === 1) return droppedCapture();
        if (withEmpty && reads.length === 2) return emptyCapture();
        return {
          ...droppedCapture(0),
          nodes: [{ ref: '@complete', type: 'Button', label: 'Complete screen' }],
        };
      },
      react: async () => {
        reactReads++;
        return {};
      },
    }).catch((error: Error) => error);
    await nextTurn();
    assert.equal(reactReads, 0);
    await time.advance(499);
    assert.deepEqual(reads, [0]);
    await time.advance(1);
    if (withEmpty) await time.advance(500);
    const screen = await result;
    assert.ok(!(screen instanceof Error), String(screen));
    assert.equal(screen.captureCoverage?.native, 'complete');
    assert.deepEqual(
      screen.elements.map((element) => element.ref),
      ['@complete'],
    );
    assert.deepEqual(reads, withEmpty ? [0, 500, 1_000] : [0, 500]);
    assert.equal(reactReads, 1);
    assert.deepEqual(
      events.filter((event) => event.stage === 'native-reread'),
      [{ stage: 'native-reread', edge: 'point', outcome: 'ok', at: 500 }],
    );
  });
}

for (const firstReadMs of [0, 20_900]) {
  test(`persistent dropped private capture stops at the settle or total window after ${firstReadMs}ms`, async (t) => {
    const time = clock(t);
    const reads: number[] = [];
    const events: TimingEvent[] = [];
    let reactReads = 0;
    let finished = false;
    const result = captureScreen({
      requirePrivateInputs: true,
      now: time.now,
      timing: (event) => events.push(event),
      native: async () => {
        reads.push(time.now());
        if (reads.length === 1) time.elapse(firstReadMs);
        return droppedCapture(reads.length === 1 ? 5 : 3);
      },
      react: async () => {
        reactReads++;
        return {};
      },
    }).catch((error: Error) => {
      finished = true;
      return error;
    });
    await nextTurn();
    const deadline = firstReadMs === 0 ? 6_000 : 22_000;
    while (time.now() + 500 < deadline) await time.advance(500);
    await time.advance(deadline - time.now() - 1);
    assert.equal(finished, false);
    await time.advance(1);
    const error = await result;
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    assert.equal(error.nodes, 1);
    assert.deepEqual(error.causes, ['read=ordinary', 'dropped=3', 'retry-deadline']);
    assert.equal(reads.length, firstReadMs === 0 ? 12 : 3);
    assert.equal(reads.at(-1), deadline - (firstReadMs === 0 ? 500 : 100));
    assert.equal(
      events.filter((event) => event.stage === 'native-reread').length,
      reads.length - 1,
    );
    assert.equal(reactReads, 1);
    assert.equal(time.now(), deadline);
  });
}

for (const withEmpty of [false, true]) {
  test(`an overrunning dropped re-read remembers its cause${withEmpty ? ' across an empty read' : ''}`, async (t) => {
    const time = clock(t);
    let reads = 0;
    const result = captureScreen({
      requirePrivateInputs: true,
      now: time.now,
      native: async () => {
        if (++reads === 1) return droppedCapture();
        if (withEmpty && reads === 2) return emptyCapture();
        return new Promise<NativeObservation>(() => {});
      },
      react: async () => assert.fail('no React read after native evidence expires'),
    }).catch((error: Error) => error);
    await nextTurn();
    await time.advance(500);
    if (withEmpty) await time.advance(500);
    assert.equal(reads, withEmpty ? 3 : 2);
    await time.advance(6_000 - time.now());
    const error = await result;
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    assert.equal(error.nodes, 1);
    assert.deepEqual(error.causes, ['read=ordinary', 'dropped=5', 'retry-deadline']);
    assert.equal(error.reads, reads);
    assert.equal(error.elapsedMs, 6_000);
    assert.equal(time.now(), 6_000);
  });
}

test('a dropped re-read whose deadline passes before it starts counts only the first read', async (t) => {
  const time = clock(t);
  let reads = 0;
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    timing: (event) => {
      if (event.stage === 'native-reread') time.elapse(6_000);
    },
    native: async () => {
      reads++;
      return droppedCapture();
    },
    react: async () => assert.fail('no React read after native evidence expires'),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
  assert.deepEqual(error.causes, ['read=ordinary', 'dropped=5', 'retry-deadline']);
  assert.equal(error.reads, 1);
  assert.equal(reads, 1);
});

for (const changed of ['truncated', 'degraded'] as const) {
  test(`a dropped re-read that becomes ${changed} refuses its own causes without an expiry marker`, async (t) => {
    const time = clock(t);
    let reads = 0;
    let reactReads = 0;
    const final = droppedCapture(2);
    if (changed === 'truncated') final.truncated = true;
    else
      final.snapshotVerdict = { state: 'degraded', nodeCount: 1, refMapUpdated: true, reasons: [] };
    const result = captureScreen({
      requirePrivateInputs: true,
      now: time.now,
      native: async () => (++reads === 1 ? droppedCapture() : final),
      react: async () => {
        reactReads++;
        return {};
      },
    }).catch((error: Error) => error);
    await nextTurn();
    await time.advance(500);
    const error = await result;
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    assert.deepEqual(
      error.causes,
      changed === 'truncated'
        ? ['read=ordinary', 'truncated', 'dropped=2']
        : ['read=ordinary', 'dropped=2', 'verdict=degraded'],
    );
    assert.equal(reads, 2);
    assert.equal(reactReads, 1);
  });
}

test('dropped private captures with another cause, a wait budget or presence mode refuse after one read', async () => {
  const dropped = droppedCapture();
  for (const [native, options, causes] of [
    [{ ...dropped, truncated: true }, {}, ['read=ordinary', 'truncated', 'dropped=5']],
    [
      {
        ...dropped,
        snapshotVerdict: { state: 'degraded', nodeCount: 1, refMapUpdated: true, reasons: [] },
      },
      {},
      ['read=ordinary', 'dropped=5', 'verdict=degraded'],
    ],
    [dropped, { budgetMs: 1_000 }, ['read=ordinary', 'dropped=5']],
    [dropped, { platformPresence: true }, ['read=presence', 'dropped=5']],
  ] as const) {
    let reads = 0;
    let reactReads = 0;
    const events: TimingEvent[] = [];
    await assert.rejects(
      captureScreen({
        requirePrivateInputs: true,
        ...options,
        timing: (event) => events.push(event),
        native: async () => {
          reads++;
          return native;
        },
        react: async () => {
          reactReads++;
          return {};
        },
      }),
      (error) => {
        assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
        assert.deepEqual(error.causes, causes);
        return true;
      },
    );
    assert.equal(reads, 1);
    assert.equal(reactReads, 1);
    assert.equal(
      events.some((event) => event.stage === 'native-reread'),
      false,
    );
  }
});

// Intent: a Tap or Fill target poll's budgeted read re-reads a dropped-node snapshot inside its wait,
// and drops that outlast the window refuse before the wait's own deadline can report a missing target.
function targetPollCapture(
  time: ReturnType<typeof clock>,
  budgetMs: number,
  native: () => Promise<NativeObservation>,
  react: () => Promise<object> = async () => ({}),
  events: TimingEvent[] = [],
) {
  let settled: unknown = 'pending';
  const result = boundedCapture(budgetMs, () =>
    captureScreen({
      requirePrivateInputs: true,
      budgetMs,
      droppedReread: true,
      now: time.now,
      timing: (event) => events.push(event),
      native,
      react,
    }),
  ).then(
    (screen) => (settled = screen),
    (error: unknown) => (settled = error),
  );
  return { result, settled: () => settled };
}

test("a target poll's budgeted dropped read re-reads to a complete screen", async (t) => {
  const time = clock(t);
  const events: TimingEvent[] = [];
  const reads: number[] = [];
  const poll = targetPollCapture(
    time,
    3_000,
    async () => {
      reads.push(time.now());
      return reads.length === 1
        ? droppedCapture()
        : {
            ...droppedCapture(0),
            nodes: [{ ref: '@complete', type: 'Button', label: 'Complete screen' }],
          };
    },
    undefined,
    events,
  );
  await nextTurn();
  await time.advance(500);
  await poll.result;
  const screen = poll.settled();
  assert.ok(!(screen instanceof Error), String(screen));
  assert.deepEqual(
    (screen as { elements: { ref: string }[] }).elements.map((element) => element.ref),
    ['@complete'],
  );
  assert.deepEqual(reads, [0, 500]);
  assert.deepEqual(
    events.filter((event) => event.stage === 'native-reread'),
    [{ stage: 'native-reread', edge: 'point', outcome: 'ok', at: 500 }],
  );
});

for (const hang of [false, true]) {
  test(`persistent drops in a target poll's 3 s read refuse at 2.5 s${hang ? ' while a re-read hangs' : ''}`, async (t) => {
    const time = clock(t);
    const reads: number[] = [];
    const poll = targetPollCapture(time, 3_000, async () => {
      reads.push(time.now());
      if (hang && reads.length === 4) return new Promise<NativeObservation>(() => {});
      return droppedCapture();
    });
    await nextTurn();
    while (poll.settled() === 'pending' && time.now() < 3_000) await time.advance(100);
    const error = poll.settled();
    assert.ok(!(error instanceof CaptureDeadline), String(error));
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    assert.deepEqual(error.causes, ['read=ordinary', 'dropped=5', 'retry-deadline']);
    assert.equal(error.reads, hang ? 4 : 5);
    assert.equal(error.elapsedMs, 2_500);
    assert.equal(time.now(), 2_500);
  });
}

test("a target poll's read with less time than the margin refuses its dropped read at once", async (t) => {
  const time = clock(t);
  const events: TimingEvent[] = [];
  let reads = 0;
  let reactReads = 0;
  const poll = targetPollCapture(
    time,
    400,
    async () => {
      reads++;
      return droppedCapture();
    },
    async () => {
      reactReads++;
      return {};
    },
    events,
  );
  await nextTurn();
  while (poll.settled() === 'pending' && time.now() < 400) await time.advance(100);
  const error = poll.settled();
  assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
  assert.deepEqual(error.causes, ['read=ordinary', 'dropped=5', 'retry-deadline']);
  assert.equal(error.elapsedMs, 0);
  assert.equal(reads, 1);
  assert.equal(reactReads, 0);
  assert.equal(
    events.some((event) => event.stage === 'native-reread'),
    false,
  );
});

test("a slow React read cannot carry a target poll's dropped-read refusal past its deadline", async (t) => {
  const time = clock(t);
  let reactReads = 0;
  const poll = targetPollCapture(
    time,
    3_000,
    async () => droppedCapture(),
    async () => {
      reactReads++;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return {};
    },
  );
  await nextTurn();
  while (poll.settled() === 'pending' && time.now() < 4_500) await time.advance(100);
  const error = poll.settled();
  assert.ok(!(error instanceof CaptureDeadline), String(error));
  assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
  assert.deepEqual(error.causes, ['read=ordinary', 'dropped=5', 'retry-deadline']);
  assert.equal(time.now(), 2_500);
  assert.equal(reactReads, 0);
});

test('a native failure on a dropped re-read remains a native capture failure', async (t) => {
  const time = clock(t);
  let reads = 0;
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    native: async () => {
      if (++reads === 1) return droppedCapture();
      throw new Error('private-native-failure-canary');
    },
    react: async () => assert.fail('failed acquisition must not read React'),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const error = await result;
  assert.ok(error instanceof NativeCaptureError, String(error));
  assert.equal(error.message, 'Native capture is unavailable.');
  assert.equal(reads, 2);
});

test('a complete first private capture keeps one native read and its timing stages', async () => {
  let reads = 0;
  let reactReads = 0;
  const events: TimingEvent[] = [];
  const screen = await captureScreen({
    requirePrivateInputs: true,
    now: () => 0,
    timing: (event) => events.push(event),
    native: async () => {
      reads++;
      return { ...droppedCapture(0) };
    },
    react: async () => {
      reactReads++;
      return {};
    },
  });
  assert.equal(screen.captureCoverage?.native, 'complete');
  assert.equal(reads, 1);
  assert.equal(reactReads, 1);
  assert.deepEqual(
    events.map(({ stage, edge }) => [stage, edge]),
    [
      ['native-total', 'start'],
      ['native-total', 'end'],
      ['react-private', 'start'],
      ['react-private', 'end'],
      ['join-private', 'start'],
      ['join-private', 'end'],
    ],
  );
});

function incompletePresence() {
  const native = nativeCapture();
  return {
    ...native,
    keyboardVisible: undefined,
    presenceCapture: {
      ...native.presenceCapture,
      complete: false,
      diagnostics: { failure: { phase: 'revalidation', reason: 'enumeration-changed' } },
    },
    snapshotVerdict: {
      ...native.snapshotVerdict,
      state: 'degraded',
      refMapUpdated: false,
      reasons: ['snapshot-ref-freshness-unknown'],
    },
  };
}

// The long-list shape: a harmless node read failed first, then revalidation left the capture incomplete.
function decisivePresence(
  decisiveFailure: unknown = {
    phase: 'revalidation',
    reason: 'enumeration-changed',
    mismatch: { kind: 'node', index: 1, fieldMask: 16, beforeType: 9, afterType: 9 },
  },
) {
  const native = incompletePresence();
  return {
    ...native,
    presenceCapture: {
      ...native.presenceCapture,
      diagnostics: {
        failure: { phase: 'observation', reason: 'read-unavailable' },
        decisiveFailure,
      },
    },
  };
}

const DECISIVE_CAUSES = [
  'presence-failure=observation:read-unavailable',
  'presence-incomplete=revalidation:enumeration-changed',
  'presence-incomplete-mismatch=node',
];

test('a persistently incomplete presence refusal and log name the decisive failure beside the first', async (t) => {
  const time = clock(t);
  const logs: string[] = [];
  const result = captureScreen({
    requirePrivateInputs: true,
    platformPresence: true,
    now: time.now,
    native: async () => decisivePresence(),
    react: async () => ({}),
    warn: (line) => logs.push(line),
  }).catch((error: Error) => error);
  await nextTurn();
  for (let poll = 0; poll < 12; poll++) await time.advance(500);
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
  for (const cause of DECISIVE_CAUSES) {
    assert.ok(error.causes.includes(cause), cause);
    assert.ok(error.message.includes(cause), cause);
    assert.ok(logs.includes(cause), cause);
  }
});

test('a deadline-cut re-read keeps the decisive presence failure with retry-deadline', async (t) => {
  const time = clock(t);
  const logs: string[] = [];
  const prior = decisivePresence();
  Object.assign(prior.presenceCapture.diagnostics, {
    deadline: { phase: 'finalization', read: 'finalization', edge: 'after' },
    detail: 'deadline-private-canary',
  });
  let reads = 0;
  const result = captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    now: time.now,
    native: async () => (++reads === 1 ? prior : new Promise<NativeObservation>(() => {})),
    warn: (line) => logs.push(line),
    react: async () => assert.fail('no React read after incomplete native evidence expires'),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  assert.equal(reads, 2);
  await time.advance(6_000 - time.now());
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
  for (const cause of [...DECISIVE_CAUSES, 'presence-deadline=finalization:finalization:after']) {
    assert.ok(error.causes.includes(cause), cause);
    assert.ok(error.message.includes(cause), cause);
    assert.ok(logs.includes(cause), cause);
  }
  assert.ok(error.causes.includes('retry-deadline'));
  assert.equal(error.causes[0], 'read=presence');
  assert.equal(error.reads, reads);
  assert.equal(error.elapsedMs, 6_000);
  assert.equal([error.message, ...logs].join('\n').includes('deadline-private-canary'), false);
});

test('a malformed decisive failure adds no presence-incomplete cause or content', async () => {
  for (const decisive of [
    { phase: 'private-phase-canary', reason: 'enumeration-changed' },
    { phase: 'revalidation', reason: 'private-reason-canary' },
    {
      phase: 'revalidation',
      reason: 'enumeration-changed',
      mismatch: { kind: 'private-kind-canary' },
    },
    'private-string-canary',
  ]) {
    const logs: string[] = [];
    const error = await captureScreen({
      requirePrivateInputs: true,
      platformPresence: true,
      budgetMs: 1_000,
      native: async () => decisivePresence(decisive),
      react: async () => ({}),
      warn: (line) => logs.push(line),
    }).catch((error: Error) => error);
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    const valid = typeof decisive === 'object' && 'mismatch' in decisive;
    assert.equal(
      error.causes.includes('presence-incomplete=revalidation:enumeration-changed'),
      valid,
    );
    assert.equal(
      [...error.causes, ...logs].some((cause) => cause.startsWith('presence-incomplete-mismatch=')),
      false,
    );
    assert.equal([error.message, ...logs].join('\n').includes('canary'), false);
  }
});

test('incomplete presence waits for a fresh complete capture even without private-fill history', async (t) => {
  const time = clock(t);
  let reads = 0;
  let reactReads = 0;
  const result = captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    appId: 'com.test',
    now: time.now,
    native: async (budget) => {
      if (++reads === 1) return incompletePresence();
      const native = nativeCapture();
      native.presenceCapture.appliedBudgetMs = budget;
      return native;
    },
    react: async () => {
      reactReads++;
      return {};
    },
  }).catch((error: Error) => error);
  await nextTurn();
  assert.equal(reactReads, 0);
  await time.advance(500);
  const screen = await result;
  assert.ok(!(screen instanceof Error), String(screen));
  assert.equal(screen.coverage?.native, 'complete');
  assert.equal(reads, 2);
  assert.equal(reactReads, 1);
});

// A wait gives its layout read one chance; the walker's deadline owns any retry.
test('a wait-budgeted presence capture makes exactly one native read inside that budget', async () => {
  const budgets: number[] = [];
  const result = await captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    appId: 'com.test',
    budgetMs: 7_250.6,
    native: async (budget) => {
      budgets.push(budget);
      return incompletePresence();
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  assert.ok(result instanceof NativeSnapshotIncomplete, String(result));
  assert.deepEqual(budgets, [7_250]);
});

test('persistent incomplete presence refuses with a value-free acquisition reason within the capture deadline', async (t) => {
  const time = clock(t);
  let reads = 0;
  const native = incompletePresence();
  Object.assign(native.presenceCapture.diagnostics.failure, {
    privateDetail: 'private-code-canary',
  });
  const result = captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    now: time.now,
    native: async (budget) => {
      reads++;
      time.elapse(reads === 1 ? 20_900 : budget);
      return native;
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete);
  assert.match(error.message, /keyboard-state-unknown/);
  assert.match(error.message, /presence-failure=revalidation:enumeration-changed/);
  assert.equal(error.message.includes('private-code-canary'), false);
  assert.equal(reads, 2);
  assert.equal(time.now(), 22_000);
});

for (const firstReadMs of [20_500, 4_000]) {
  test(`a deadline-cut presence re-read preserves the prior causes after a ${firstReadMs}ms first read`, async (t) => {
    const time = clock(t);
    let reads = 0;
    const result = captureScreen({
      platformPresence: true,
      requirePrivateInputs: true,
      now: time.now,
      native: async () => {
        if (++reads === 1) {
          time.elapse(firstReadMs);
          const incomplete = incompletePresence();
          Object.assign(incomplete.nodes[1], { value: 'deadline-private-canary' });
          Object.assign(incomplete.presenceCapture.diagnostics.failure, {
            detail: 'deadline-private-canary',
          });
          return incomplete;
        }
        return new Promise<NativeObservation>(() => {});
      },
      react: async () => assert.fail('no React read after incomplete native evidence expires'),
    }).catch((error: Error) => error);
    await nextTurn();
    await time.advance(500);
    assert.equal(reads, 2);
    const deadline = Math.min(firstReadMs + 6_000, 22_000);
    await time.advance(deadline - time.now());
    const error = await result;
    assert.ok(error instanceof NativeSnapshotIncomplete, String(error));
    assert.equal(error.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
    assert.equal(error.nodes, 2);
    assert.ok(error.causes.includes('keyboard-state-unknown'));
    assert.ok(error.causes.includes('presence-failure=revalidation:enumeration-changed'));
    assert.ok(error.causes.includes('retry-deadline'));
    assert.equal(error.message.includes('deadline-private-canary'), false);
    assert.equal(time.now(), deadline);
  });
}

test('a real acquisition failure after incomplete presence does not inherit the retry deadline refusal', async (t) => {
  const time = clock(t);
  for (const failure of [
    new HandlerError('RN_FAST_RUNNER_DOWN', 'private-error-canary'),
    new AppProcessGoneError(),
  ]) {
    let reads = 0;
    const result = captureScreen({
      platformPresence: true,
      requirePrivateInputs: true,
      now: time.now,
      native: async () => {
        if (++reads === 1) return incompletePresence();
        throw failure;
      },
      react: async () => assert.fail('failed acquisition must not read React'),
    }).catch((error: Error) => error);
    await nextTurn();
    await time.advance(500);
    const error = await result;
    assert.ok(
      error instanceof
        (failure instanceof AppProcessGoneError ? AppProcessGoneError : NativeCaptureError),
    );
    assert.equal(error.message.includes('retry-deadline'), false);
    assert.equal(error.message.includes('private-error-canary'), false);
    assert.equal(reads, 2);
  }
});

test('an alert arriving before presence enumeration yields an empty incomplete read, then a fresh alert capture', async (t) => {
  const time = clock(t);
  let reads = 0;
  const result = captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    now: time.now,
    native: async () =>
      ++reads === 1
        ? {
            ...incompletePresence(),
            nodes: [],
            presenceCapture: {
              ...incompletePresence().presenceCapture,
              diagnostics: { failure: { phase: 'initial-eligibility', reason: 'ineligible' } },
            },
            snapshotVerdict: {
              state: 'degraded',
              nodeCount: 0,
              refMapUpdated: false,
              reasons: ['empty-capture', 'snapshot-ref-freshness-unknown'],
            },
          }
        : {
            nodes: [
              { ref: '@alert', type: 'Alert', label: 'Allow notifications?' },
              { ref: '@allow', type: 'Button', label: 'Allow' },
            ],
            truncated: false,
            normalizationDroppedNodes: 0,
            keyboardVisible: false,
            snapshotGeneration: 8,
            snapshotVerdict: { state: 'ok', nodeCount: 2, refMapUpdated: true, reasons: [] },
          },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const screen = await result;
  assert.ok(!(screen instanceof Error), String(screen));
  assert.equal(screen.front, 'dialog');
  assert.equal(screen.captureCoverage?.native, 'complete');
  assert.equal(reads, 2);
});

test('a fresh capture that still contains private input keeps its value masked and pixels withheld', async (t) => {
  const time = clock(t);
  let reads = 0;
  const secret = 'still-visible-code';
  const result = captureScreen({
    platformPresence: true,
    requirePrivateInputs: true,
    appId: 'com.test',
    now: time.now,
    native: async (budget) => {
      if (++reads === 1) return incompletePresence();
      const native = nativeCapture();
      native.presenceCapture.appliedBudgetMs = budget;
      return {
        ...native,
        nodes: [
          native.nodes[0],
          {
            ...native.nodes[1],
            type: 'TextField',
            value: secret,
          },
        ],
      };
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const screen = await result;
  assert.ok(!(screen instanceof Error), String(screen));
  const privacy = new ObservedPrivacy();
  privacy.observe(screen);
  assert.equal(privacy.canScreenshot(), false);
  assert.equal(privacy.redact(secret), '•••');
});

test('malformed, truncated and ordinary presence reads never enter the presence settle loop', async (t) => {
  const time = clock(t);
  const native = incompletePresence();
  const cases = [
    { ...native, truncated: true },
    { ...native, normalizationDroppedNodes: 1 },
    { ...native, snapshotGeneration: undefined },
    { ...native, keyboardVisible: 'false' },
    { ...native, presenceCapture: { ...native.presenceCapture, generation: 8 } },
    { ...native, presenceCapture: { ...native.presenceCapture, version: 1 } },
    { ...native, presenceCapture: undefined },
    { ...native, snapshotVerdict: { ...native.snapshotVerdict, nodeCount: 3 } },
  ];
  for (const source of cases) {
    let reads = 0;
    await assert.rejects(
      captureScreen({
        requirePrivateInputs: true,
        platformPresence: true,
        now: time.now,
        native: async () => {
          reads++;
          return source;
        },
        react: async () => ({}),
      }),
      NativeSnapshotIncomplete,
    );
    assert.equal(reads, 1);
  }
  let reads = 0;
  await assert.rejects(
    captureScreen({
      requirePrivateInputs: true,
      now: time.now,
      native: async () => {
        reads++;
        return native;
      },
      react: async () => ({}),
    }),
    NativeSnapshotIncomplete,
  );
  assert.equal(reads, 1);
  assert.equal(time.now(), 0);
});

test('persistent incomplete presence stops at the existing settle deadline', async (t) => {
  const time = clock(t);
  let reads = 0;
  const result = captureScreen({
    requirePrivateInputs: true,
    platformPresence: true,
    now: time.now,
    native: async () => {
      reads++;
      return incompletePresence();
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  for (let poll = 0; poll < 12; poll++) await time.advance(500);
  assert.ok((await result) instanceof NativeSnapshotIncomplete);
  assert.equal(reads, 12);
  assert.equal(time.now(), 6_000);
});

test('private capture re-reads a transitional empty snapshot and admits only the populated read', async (t) => {
  const time = clock(t);
  const reads: number[] = [];
  let reactReads = 0;
  const result = captureScreen({
    requirePrivateInputs: true,
    appId: 'com.test',
    now: time.now,
    native: async (budget) => {
      reads.push(time.now());
      if (reads.length === 1) return emptyCapture();
      const populated = nativeCapture();
      populated.presenceCapture.appliedBudgetMs = budget;
      return populated;
    },
    react: async () => {
      reactReads++;
      return {};
    },
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(499);
  assert.deepEqual(reads, [0]);
  await time.advance(1);
  const screen = await result;
  assert.ok(!(screen instanceof Error), String(screen));
  assert.deepEqual(reads, [0, 500]);
  assert.equal(screen.captureCoverage?.native, 'complete');
  assert.equal(screen.coverage?.native, 'complete');
  assert.ok(screen.elements.some((element) => element.label === 'Save'));
  assert.equal(reactReads, 1);
});

test('a persistently empty private capture refuses unchanged after the existing settle budget', async (t) => {
  const time = clock(t);
  const reads: number[] = [];
  let finished = false;
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    native: async (budget) => {
      reads.push(time.now());
      assert.ok(budget <= (reads.length === 1 ? 20_000 : 6_000 - time.now()));
      return emptyCapture();
    },
    react: async () => ({}),
  }).catch((error: Error) => {
    finished = true;
    return error;
  });
  await nextTurn();
  for (let poll = 0; poll < 11; poll++) await time.advance(500);
  assert.equal(finished, false);
  await time.advance(499);
  assert.equal(finished, false);
  await time.advance(1);
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete);
  assert.equal(error.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.equal(
    error.message,
    'The native snapshot was incomplete (nodes=0; causes=read=ordinary,verdict=degraded,ref-map-not-updated,reason=empty-capture,node-count-mismatch); read 12 times over 6000 ms.',
  );
  assert.equal(error.reads, 12);
  assert.equal(reads.length, 12);
  assert.equal(reads.at(-1), 5_500);
});

test('empty re-reads share the total capture budget with the first native read', async (t) => {
  const time = clock(t);
  const reads: number[] = [];
  const budgets: number[] = [];
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    native: async (budget) => {
      reads.push(time.now());
      budgets.push(budget);
      if (reads.length === 1) time.elapse(20_900);
      return emptyCapture();
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  await time.advance(500);
  await time.advance(99);
  assert.deepEqual(reads, [0, 21_400, 21_900]);
  await time.advance(1);
  assert.ok((await result) instanceof NativeSnapshotIncomplete);
  assert.deepEqual(budgets, [20_000, 600, 100]);
  assert.equal(time.now(), 22_000);
});

test('private capture refuses other incomplete snapshots immediately without polling', async (t) => {
  const time = clock(t);
  const empty = emptyCapture();
  const verdict = {
    state: 'degraded',
    nodeCount: 0,
    refMapUpdated: false,
    reasons: ['empty-capture'],
  };
  const nonempty = nativeCapture();
  const cases: NativeObservation[] = [
    { ...nonempty, snapshotVerdict: { ...nonempty.snapshotVerdict, state: 'degraded' } },
    { ...empty, truncated: true },
    { ...empty, normalizationDroppedNodes: 1 },
    { ...empty, normalizationDroppedNodes: undefined },
    { ...empty, truncated: undefined },
    { ...empty, nodes: undefined },
    { ...empty, snapshotVerdict: { ...verdict, state: 'failed' } },
    { ...empty, snapshotVerdict: { ...verdict, nodeCount: 1 } },
    { ...empty, snapshotVerdict: { ...verdict, refMapUpdated: undefined } },
    { ...empty, snapshotVerdict: { ...verdict, reasons: [] } },
    {
      ...empty,
      snapshotVerdict: { ...verdict, reasons: ['empty-capture', 'snapshot-ref-freshness-unknown'] },
    },
  ];
  for (const source of cases) {
    let reads = 0;
    await assert.rejects(
      captureScreen({
        requirePrivateInputs: true,
        now: time.now,
        native: async () => {
          reads++;
          return source;
        },
        react: async () => ({}),
      }),
      NativeSnapshotIncomplete,
    );
    assert.equal(reads, 1);
    assert.equal(time.now(), 0);
  }
});

test('an empty retry that becomes non-empty but incomplete still refuses on that read', async (t) => {
  const time = clock(t);
  let reads = 0;
  const nonempty = nativeCapture();
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    native: async () => (++reads === 1 ? emptyCapture() : { ...nonempty, truncated: true }),
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  const error = await result;
  assert.ok(error instanceof NativeSnapshotIncomplete);
  assert.equal(error.nodes, 2);
  assert.deepEqual(error.causes, ['read=ordinary', 'truncated']);
  assert.equal(reads, 2);
});

test('ordinary empty capture retains its immediate incomplete result', async () => {
  let reads = 0;
  const screen = await captureScreen({
    native: async () => {
      reads++;
      return emptyCapture();
    },
    react: async () => ({}),
  });
  assert.equal(reads, 1);
  assert.equal(screen.captureCoverage?.native, 'incomplete');
});

test('private capture does not retry runner failures outside relaunch recovery', async (t) => {
  const time = clock(t);
  for (const error of [
    new HandlerError('RN_FAST_RUNNER_DOWN', 'unavailable'),
    new HandlerError('RUNNER_OWNERSHIP_MISMATCH', 'unavailable', { runnerRelaunch: true }),
    new HandlerError('RN_FAST_RUNNER_STALE', 'unavailable', { runnerRelaunch: true }),
  ]) {
    let reads = 0;
    await assert.rejects(
      captureScreen({
        requirePrivateInputs: true,
        now: time.now,
        native: async () => {
          reads++;
          throw error;
        },
        react: async () => ({}),
      }),
      NativeCaptureError,
    );
    assert.equal(reads, 1);
    assert.equal(time.now(), 0);
  }
});

test('reader relaunch retries share the total capture deadline', async (t) => {
  const time = clock(t);
  const budgets: number[] = [];
  const result = captureScreen({
    requirePrivateInputs: true,
    now: time.now,
    native: async (budget) => {
      budgets.push(budget);
      if (budgets.length === 1) time.elapse(20_900);
      throw new HandlerError('RN_FAST_RUNNER_DOWN', 'unavailable', {
        runnerRelaunch: true,
      });
    },
    react: async () => ({}),
  }).catch((error: Error) => error);
  await nextTurn();
  await time.advance(500);
  await time.advance(500);
  await time.advance(100);
  assert.ok((await result) instanceof NativeCaptureError);
  assert.deepEqual(budgets, [20_000, 600, 100]);
  assert.equal(time.now(), 22_000);
});
