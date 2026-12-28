// GH #581: device_fill truth matrix — exact binding, single-operation native
// dispatch, exact verification, mutation-safe correction, and secret
// scrubbing, driven through the runNative seam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_REPLY, REFUSED, appClient } from '../helpers/app-client.ts';

const { _setActiveSessionForTest, _setRunAgentDeviceForTest, markSnapshotDirty } =
  await import('../../dist/agent-device-wrapper.js');
const { createDeviceFillHandler, performExactFill, extractTypingMeta } =
  await import('../../dist/handlers/device-interact.js');
const { updateRefMapFromFlat, clearRefMap } = await import('../../dist/fast-runner-ref-map.js');
const { okResult, failResult } = await import('../../dist/utils.js');
const { HandlerError, fillEvidence, unwrap } = await import('../../dist/qa/adapt.js');
const { QaDispatchContext, QaDispatchError } = await import('../../dist/domain/qa-dispatch.js');
const { createTimingObserver, observeDispatchPhases, formatTimingEvent } =
  await import('../../dist/qa/timing.js');

const NODES = [
  {
    ref: '@e1',
    identifier: 'first-name-pressable',
    type: 'Other',
    rect: { x: 20, y: 100, width: 360, height: 60 },
  },
  {
    ref: '@e2',
    identifier: 'first-name',
    type: 'TextField',
    rect: { x: 40, y: 110, width: 320, height: 40 },
  },
  {
    ref: '@e3',
    identifier: 'last-name',
    type: 'TextField',
    rect: { x: 40, y: 180, width: 320, height: 40 },
  },
  {
    ref: '@e4',
    identifier: 'password',
    type: 'SecureTextField',
    rect: { x: 40, y: 250, width: 320, height: 40 },
  },
  {
    ref: '@e5',
    identifier: 'submit',
    type: 'Button',
    rect: { x: 40, y: 320, width: 320, height: 40 },
  },
];

interface Call {
  cliArgs: string[];
  opts: Record<string, unknown>;
}

interface SeamConfig {
  platform?: 'ios' | 'android';
  nodes?: typeof NODES;
  snapshot?: (count: number) => typeof NODES;
  snapshotEvidence?: {
    truncated?: boolean;
    normalizationDroppedNodes?: number;
    snapshotVerdict?: unknown;
  };
  authorize?: boolean;
  fill?: (call: Call, fillCount: number) => ReturnType<typeof okResult>;
  verify?: (call: Call, verifyCount: number) => ReturnType<typeof okResult>;
}

async function withFillSeam<T>(
  config: SeamConfig,
  run: () => Promise<T>,
): Promise<{ result: T; calls: Call[] }> {
  const platform = config.platform ?? 'ios';
  _setActiveSessionForTest({ platform, deviceId: 'TEST-DEVICE', appId: 'com.test' });
  clearRefMap();
  markSnapshotDirty();
  const nodes = config.nodes ?? NODES;
  updateRefMapFromFlat(nodes as never, { snapshotGeneration: 7, keyboardVisible: false });
  const calls: Call[] = [];
  let fillCount = 0;
  let verifyCount = 0;
  let snapshotCount = 0;
  let lastFill: { target: string; text: string } | null = null;
  _setRunAgentDeviceForTest(async (cliArgs: string[], opts: Record<string, unknown>) => {
    const call = { cliArgs, opts };
    calls.push(call);
    if (cliArgs[0] === 'snapshot') {
      snapshotCount += 1;
      const snapshotNodes = config.snapshot?.(snapshotCount) ?? nodes;
      updateRefMapFromFlat(snapshotNodes as never, {
        snapshotGeneration: 6 + snapshotCount,
        keyboardVisible: false,
      });
      const evidence = config.snapshotEvidence;
      return okResult(
        {
          nodes: snapshotNodes,
          truncated: evidence?.truncated ?? false,
          normalizationDroppedNodes: evidence?.normalizationDroppedNodes ?? 0,
        },
        {
          meta: {
            snapshotVerdict:
              evidence && 'snapshotVerdict' in evidence
                ? evidence.snapshotVerdict
                : {
                    state: 'ok',
                    nodeCount: snapshotNodes.length,
                    refMapUpdated: true,
                    reasons: [],
                  },
          },
        },
      );
    }
    if (cliArgs[0] === 'fill') {
      if (config.authorize) (opts.qaContext as InstanceType<typeof QaDispatchContext>)?.authorize();
      fillCount += 1;
      lastFill = { target: cliArgs[1], text: cliArgs[2] };
      return config.fill
        ? config.fill(call, fillCount)
        : okResult({ typed: true, focusTap: 'performed', inputResolution: 'descriptor' });
    }
    if (cliArgs[0] === 'verify-input') {
      verifyCount += 1;
      if (config.verify) return config.verify(call, verifyCount);
      // The default oracle only reports exact for the value/target the fill
      // actually dispatched — a wrong-value verification can never pass it.
      const matchesFill =
        lastFill !== null && cliArgs[1] === lastFill.target && cliArgs[2] === lastFill.text;
      return matchesFill
        ? okResult({ verifyVerdict: 'exact', verifyStable: true })
        : okResult({ verifyVerdict: 'mismatch', verifyStable: true });
    }
    return okResult({});
  });
  try {
    const result = await run();
    return { result, calls };
  } finally {
    _setRunAgentDeviceForTest(null);
    _setActiveSessionForTest(null);
    clearRefMap();
  }
}

function envelope(result: { content: Array<{ text: string }> }): Record<string, any> {
  return JSON.parse(result.content[0].text);
}

const NATIVE_ONLY = {};

function fakeClient(handlers: {
  read?: () => { value?: string | null; controlled?: boolean } | null;
  typeText?: () => Record<string, unknown>;
}) {
  return {
    isConnected: true,
    evaluate: async (expr: string) => {
      if (expr.includes('readInputValue')) {
        const read = handlers.read?.();
        if (!read) return { error: 'unreadable' };
        return {
          value: JSON.stringify({ value: read.value ?? null, controlled: read.controlled ?? true }),
        };
      }
      if (expr.includes('typeText')) {
        const result = handlers.typeText?.() ?? { error: 'no handler' };
        return {
          value: JSON.stringify(
            result.error || result.handlerCalled === false
              ? result
              : { bindingId: 'ttb:test:1', ...result },
          ),
        };
      }
      return { value: JSON.stringify({}) };
    },
  } as never;
}

test('gh-581: wrapper binds its inner input and dispatches one exact native operation', async () => {
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e1', text: 'Anna' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError, envelope(result as never).error);
  const env = envelope(result as never);
  assert.deepEqual(env.data, { filled: true, method: 'native', length: 4 });
  assert.equal(env.meta.verify, 'exact');
  assert.ok(!calls.some((c) => c.cliArgs[0] === 'press'), 'no separate pre-tap press');
  const fill = calls.find((c) => c.cliArgs[0] === 'fill')!;
  assert.equal(fill.cliArgs[1], '@e2', 'fill targets the inner input, not the wrapper');
  const exactTarget = fill.opts.exactTarget as Record<string, number | string>;
  assert.equal(exactTarget.inputRef, '@e2');
  assert.equal(exactTarget.focusX, 200, 'focus tap is the wrapper center');
  assert.equal(exactTarget.focusY, 130);
  const verify = calls.find((c) => c.cliArgs[0] === 'verify-input')!;
  assert.equal(verify.cliArgs[1], '@e2');
});

test('gh-581: direct testID ref binds without a wrapper', async () => {
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: 'last-name', text: 'Ng' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError);
  const fill = calls.find((c) => c.cliArgs[0] === 'fill')!;
  assert.equal(fill.cliArgs[1], '@e3');
  assert.equal((fill.opts.exactTarget as { focusX: number }).focusX, 200);
});

test('gh-581: final verification uses the fill operation token after ref recycling', async () => {
  const replacement = NODES.map((node) =>
    node.identifier === 'last-name'
      ? { ...node, ref: '@e8', identifier: 'replacement-name' }
      : node,
  );
  const { result, calls } = await withFillSeam(
    {
      fill: (call) => {
        updateRefMapFromFlat(replacement as never, {
          snapshotGeneration: 8,
          keyboardVisible: false,
        });
        return okResult({ typed: true, operationToken: call.opts.exactTarget });
      },
      verify: () => okResult({ verifyVerdict: 'exact', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'Ng' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError, envelope(result as never).error);
  const fill = calls.find((call) => call.cliArgs[0] === 'fill')!;
  const verify = calls.find((call) => call.cliArgs[0] === 'verify-input')!;
  const fillTarget = fill.opts.exactTarget as { inputRef: string; operationToken: string };
  const verifyTarget = verify.opts.exactTarget as { inputRef: string; operationToken: string };
  assert.equal(verify.cliArgs[1], '@e3');
  assert.equal(verifyTarget.inputRef, '@e3');
  assert.ok(fillTarget.operationToken.length > 0);
  assert.equal(verifyTarget.operationToken, fillTarget.operationToken);
});

test('gh-581: duplicate wrapper mapping rejects without mutation', async () => {
  const nodes = [
    ...NODES,
    {
      ref: '@e9',
      identifier: 'first-name',
      type: 'TextField',
      rect: { x: 40, y: 400, width: 320, height: 40 },
    },
  ];
  const { result, calls } = await withFillSeam({ nodes }, () =>
    performExactFill({ alwaysRetype: true, ref: '@e1', text: 'Anna' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TARGET_AMBIGUOUS');
  assert.equal(env.meta.mutation, 'none');
  assert.ok(!calls.some((c) => c.cliArgs[0] === 'fill'), 'no mutation dispatched');
});

test('gh-581: duplicate direct testIDs reject without mutation', async () => {
  const nodes = [
    ...NODES,
    {
      ref: '@e9',
      identifier: 'last-name',
      type: 'TextField',
      rect: { x: 40, y: 400, width: 320, height: 40 },
    },
  ];
  const { result, calls } = await withFillSeam({ nodes }, () =>
    performExactFill({ alwaysRetype: true, ref: 'last-name', text: 'x' }, null, NATIVE_ONLY),
  );
  assert.equal(envelope(result as never).code, 'TARGET_AMBIGUOUS');
  assert.ok(!calls.some((c) => c.cliArgs[0] === 'fill'));
});

for (const [name, ref, duplicateIndex] of [
  ['positional input', '@e3', 2],
  ['direct input ID', 'last-name', 2],
  ['positional wrapper', '@e1', 0],
  ['wrapper inner input', 'first-name-pressable', 1],
] as const) {
  test(`gh-581: QA ${name} preserves ambiguity when a twin appears at binding`, async () => {
    const context = new QaDispatchContext(10, () => 1);
    const { result, calls } = await withFillSeam(
      {
        snapshot: () => [
          ...NODES,
          {
            ...NODES[duplicateIndex],
            ref: '@e9',
            rect: { x: 40, y: 400, width: 320, height: 40 },
          },
        ],
      },
      () =>
        createDeviceFillHandler(() => null as never)({
          alwaysRetype: true,
          ref,
          text: 'x',
          qaContext: context,
        }),
    );
    const env = envelope(result);
    assert.equal(env.code, 'TARGET_AMBIGUOUS');
    assert.equal(env.meta.mutation, 'none');
    assert.deepEqual(env.meta.pathsTried, []);
    assert.deepEqual(
      calls.map((call) => call.cliArgs[0]),
      ['snapshot'],
    );
    assert.doesNotThrow(() => context.assertComplete());
  });
}

test('gh-581: QA unique bindings still fill and verify without invalidation', async () => {
  for (const ref of ['@e3', 'last-name', '@e1', 'first-name-pressable']) {
    const context = new QaDispatchContext(10, () => 1);
    const { result, calls } = await withFillSeam({}, () =>
      createDeviceFillHandler(() => null as never)({
        alwaysRetype: true,
        ref,
        text: 'x',
        qaContext: context,
      }),
    );
    assert.equal(envelope(result).ok, true, ref);
    assert.deepEqual(
      calls.map((call) => call.cliArgs[0]),
      ['snapshot', 'fill', 'verify-input'],
    );
    assert.doesNotThrow(() => context.assertComplete());
  }
});

test('gh-581: a non-input ref rejects instead of typing into ambient focus', async () => {
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e5', text: 'x' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'NO_TEXT_INPUT_TARGET');
  assert.equal(env.meta.mutation, 'none');
  assert.ok(!calls.some((c) => c.cliArgs[0] === 'fill'));
});

test('gh-581: unverifiable outcome is an error, never filled:true', async () => {
  const { result, calls } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'unreadable', verifyStable: false }) },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.mutation, 'possible');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1, 'no blind retype');
});

test('gh-581: unstable native exact never promotes to success', async () => {
  const { result } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'exact', verifyStable: false }) },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  assert.equal(envelope(result as never).code, 'TEXT_ENTRY_UNVERIFIED');
});

test('gh-581: stable mismatch refuses after one native mutation on iOS and Android', async () => {
  const fixtures = [
    { platform: 'ios' as const, nodes: NODES, ref: '@e3' },
    {
      platform: 'android' as const,
      nodes: [
        {
          ref: '@e3',
          identifier: 'last-name',
          type: 'android.widget.EditText',
          rect: { x: 40, y: 180, width: 320, height: 40 },
        },
      ] as typeof NODES,
      ref: '@e3',
    },
  ];
  for (const fixture of fixtures) {
    const { result, calls } = await withFillSeam(
      {
        platform: fixture.platform,
        nodes: fixture.nodes,
        verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }),
      },
      () =>
        performExactFill(
          { alwaysRetype: true, ref: fixture.ref, text: 'value' },
          null,
          NATIVE_ONLY,
        ),
    );
    const env = envelope(result as never);
    const fills = calls.filter((call) => call.cliArgs[0] === 'fill');
    const verifies = calls.filter((call) => call.cliArgs[0] === 'verify-input');
    assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED', fixture.platform);
    assert.equal(env.meta.mutation, 'observed', fixture.platform);
    assert.deepEqual(env.meta.pathsTried, ['native'], fixture.platform);
    assert.equal(fills.length, 1, fixture.platform);
    assert.equal(verifies.length, 1, fixture.platform);
    assert.equal(
      (verifies[0].opts.exactTarget as { operationToken: string }).operationToken,
      (fills[0].opts.exactTarget as { operationToken: string }).operationToken,
      fixture.platform,
    );
  }
});

test('gh-581: stable mismatch on A cannot mutate replacement B with the same identity fields', async () => {
  const replacement = NODES.map((node) =>
    node.identifier === 'last-name' ? { ...node, ref: '@e8' } : node,
  );
  let replacementMutations = 0;
  const { result, calls } = await withFillSeam(
    {
      fill: (_call, fillCount) => {
        if (fillCount > 1) replacementMutations += 1;
        updateRefMapFromFlat(replacement as never, {
          snapshotGeneration: 9,
          keyboardVisible: false,
        });
        return okResult({ typed: true });
      },
      verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }),
      snapshot: (count) => (count === 1 ? NODES : replacement),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  const fills = calls.filter((call) => call.cliArgs[0] === 'fill');
  const verifies = calls.filter((call) => call.cliArgs[0] === 'verify-input');
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.mutation, 'observed');
  assert.equal(fills.length, 1);
  assert.equal(replacementMutations, 0);
  assert.equal(calls.filter((call) => call.cliArgs[0] === 'snapshot').length, 1);
  assert.equal(
    (verifies[0].opts.exactTarget as { operationToken: string }).operationToken,
    (fills[0].opts.exactTarget as { operationToken: string }).operationToken,
  );
});

test('gh-581: a stable mismatch cannot dispatch a second native mutation', async () => {
  const { result, calls } = await withFillSeam(
    {
      fill: (_call, fillCount) =>
        fillCount === 1
          ? okResult({ typed: true })
          : failResult('target moved', 'FOCUS_TARGET_OCCLUDED', { mutation: 'none' }),
      verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.mutation, 'observed');
  assert.equal(calls.filter((call) => call.cliArgs[0] === 'fill').length, 1);
});

// Intent: the iOS runner's clear can leave the lines below a field's middle, and the step must say so instead of only
// naming a mismatch.
test('a mismatch in an iOS field with several lines says that old text can remain', async () => {
  const says = async (type: string) => {
    const nodes = [{ ...NODES[2], type }];
    const { result } = await withFillSeam(
      { nodes, verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }) },
      () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
    );
    return /old text below the middle line can remain/.test(envelope(result as never).error ?? '');
  };
  assert.equal(await says('TextView'), true);
  assert.equal(await says('TextField'), false);
});

test('gh-581: secure uncontrolled masked value hard-fails and is not retried', async () => {
  const { result, calls } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'secure-masked', verifyStable: true }) },
    () => performExactFill({ alwaysRetype: true, ref: '@e4', text: 'value-a' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
  const verify = calls.find((c) => c.cliArgs[0] === 'verify-input')!;
  assert.equal((verify.opts.exactTarget as { secure?: boolean }).secure, true);
});

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} native binding reports secure discovery before typing`, async () => {
    let discovered = false;
    const { result, calls } = await withFillSeam(
      {
        platform,
        fill: () => {
          assert.equal(discovered, true);
          return okResult({ typed: true });
        },
        verify: () => okResult({ verifyVerdict: 'secure-masked', verifyStable: true }),
      },
      () =>
        performExactFill(
          {
            alwaysRetype: true,
            ref: '@e4',
            text: 'value-a',
            privateValue: false,
            onPrivateInput: () => {
              discovered = true;
            },
          },
          null,
          NATIVE_ONLY,
        ),
    );
    assert.equal(envelope(result as never).code, 'TEXT_ENTRY_UNVERIFIED');
    assert.equal(calls.filter((call) => call.cliArgs[0] === 'fill').length, 1);
    const verify = calls.find((call) => call.cliArgs[0] === 'verify-input')!;
    assert.equal((verify.opts.exactTarget as { secure?: boolean }).secure, true);
  });
}

test('I5: the real fill envelope carries the evidence class the walker maps', async () => {
  const cases = [
    { verdict: 'secure-masked', stable: true, expected: 'masked' },
    { verdict: 'secure-masked', stable: false, expected: 'unavailable' },
    { verdict: 'mismatch', stable: true, expected: 'mismatch' },
    { verdict: 'mismatch', stable: false, expected: 'unavailable' },
    { verdict: 'ambiguous', stable: true, expected: 'unavailable' },
    { verdict: 'target-lost', stable: false, expected: 'unavailable' },
    { verdict: 'unreadable', stable: true, expected: 'unavailable' },
    { verdict: 'unreadable', stable: false, expected: 'unavailable' },
  ];
  for (const { verdict, stable, expected } of cases) {
    const { result } = await withFillSeam(
      { verify: () => okResult({ verifyVerdict: verdict, verifyStable: stable }) },
      () =>
        performExactFill({ alwaysRetype: true, ref: '@e4', text: 'value-a' }, null, NATIVE_ONLY),
    );
    let caught: unknown;
    try {
      unwrap(result as never);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof HandlerError, verdict);
    assert.equal(fillEvidence(caught), expected, `${verdict} stable=${stable}`);
  }
  assert.equal(fillEvidence(new Error('TEXT_ENTRY_UNVERIFIED: x')), undefined);
});

test('gh-581: ambiguous and target-lost verdicts hard-fail without retype', async () => {
  for (const verdict of ['ambiguous', 'target-lost']) {
    const { result, calls } = await withFillSeam(
      { verify: () => okResult({ verifyVerdict: verdict, verifyStable: true }) },
      () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
    );
    assert.equal(envelope(result as never).code, 'TEXT_ENTRY_UNVERIFIED', verdict);
    assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1, verdict);
  }
});

test('gh-581: runner refusal with mutation none maps to NO_TEXT_INPUT_TARGET', async () => {
  const { result } = await withFillSeam(
    {
      fill: () =>
        failResult('NO_TEXT_INPUT_TARGET: gone', 'NO_TEXT_INPUT_TARGET', { mutation: 'none' }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'NO_TEXT_INPUT_TARGET');
  assert.equal(env.meta.mutation, 'none');
});

test('gh-581: a runner moved-target refusal keeps its code and names the lost binding for the walker', async () => {
  const { result, calls } = await withFillSeam(
    {
      fill: () =>
        failResult(
          'TARGET_MOVED_BEFORE_DISPATCH: target moved before dispatch (retained 20.0,400.0,300.0,44.0; live 20.0,300.0,300.0,44.0; delta 0.0,-100.0,0.0,0.0; tolerance 1.0); no tap or typing was performed.',
          'TARGET_MOVED_BEFORE_DISPATCH',
          { mutation: 'none' },
        ),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TARGET_MOVED_BEFORE_DISPATCH');
  assert.equal(env.meta.mutation, 'none');
  assert.equal(env.meta.bindingLost, 'moved');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
  // The walker matches this prefix; the runner's own code is not repeated after it.
  let thrown: unknown;
  try {
    unwrap(result as never);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof HandlerError);
  assert.match(
    `${thrown.code}: ${thrown.message}`,
    /^TARGET_MOVED_BEFORE_DISPATCH: The fill's native attempt was refused before mutation: target moved before dispatch \(retained /,
  );
});

// The class is read from the runner's own code before it is mapped, so a focus, synthesis,
// alert or timeout refusal that also maps to NO_TEXT_INPUT_TARGET names no lost binding.
for (const [code, message, mutation, lost] of [
  [
    'NO_TEXT_INPUT_TARGET',
    'NO_TEXT_INPUT_TARGET: the described text input is no longer present on screen; no typing was performed',
    'none',
    'no-input-at-edge',
  ],
  [
    'NO_TEXT_INPUT_TARGET',
    'NO_TEXT_INPUT_TARGET: the target descriptor matches more than one live text input; no typing was performed',
    'none',
    'no-input-at-edge',
  ],
  [
    'NO_TEXT_INPUT_TARGET',
    "NO_TEXT_INPUT_TARGET: the target descriptor is not from the runner's current snapshot generation; refresh the snapshot and rebind the input before typing",
    'none',
    'no-input-at-edge',
  ],
  [
    'NO_TEXT_INPUT_TARGET',
    'Exact input @e3 could not be rebound in the current snapshot generation — nothing was dispatched. Refresh the snapshot and rebind the input.',
    'none',
    'no-input-at-edge',
  ],
  [
    'KEYBOARD_TARGET_STALE',
    'KEYBOARD_TARGET_STALE: the keyboard target changed before activation; no gesture was performed.',
    'none',
    'no-input-at-edge',
  ],
  [
    'TEXT_TARGET_FOCUS_FAILED',
    'TEXT_TARGET_FOCUS_FAILED: the bound input did not gain keyboard focus after tapping the declared focus target; no typing was performed. Increase waitForKeyboardMs or refresh the snapshot and retry.',
    'none',
    undefined,
  ],
  [
    'TEXT_SYNTHESIS_UNAVAILABLE',
    'text synthesis is unavailable on this Xcode; no typing was performed.',
    'none',
    undefined,
  ],
  [
    'APP_ALERT_INTERRUPTION',
    'APP_ALERT_INTERRUPTION: an open app alert blocks the gesture point and no alert button was pressed; no tap was performed. Snapshot the alert and tap one of its buttons.',
    'none',
    undefined,
  ],
  ['RUNNER_TIMEOUT', 'main thread execution timed out', 'possible', undefined],
] as const) {
  test(`gh-581: a ${code} fill refusal (${message.slice(0, 48)}) names ${lost ?? 'no'} lost binding`, async () => {
    const { result, calls } = await withFillSeam(
      {
        fill: () => failResult(message, code, { mutation }),
        // A send that may have typed is read back; an unreadable field keeps the refusal.
        verify: () => okResult({ verifyVerdict: 'unavailable', verifyStable: false }),
      },
      () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
    );
    const env = envelope(result as never);
    assert.equal(env.code, mutation === 'none' ? 'NO_TEXT_INPUT_TARGET' : 'TEXT_ENTRY_UNVERIFIED');
    assert.equal(env.meta.bindingLost, lost);
    if (mutation === 'none') assert.equal(env.meta.mutation, 'none');
    assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
  });
}

// Intent: a fill withheld for a late system prompt keeps the runner's code, so the walk can repeat it.
for (const code of ['SYSTEM_ALERT_INTERRUPTION', 'SYSTEM_ALERT_UNREADABLE'] as const) {
  const withheld = () => failResult(`${code}: fixed words`, code, { mutation: 'none' });
  test(`a named fill withheld for a late prompt keeps ${code}`, async () => {
    const { result } = await withFillSeam({ fill: withheld }, () =>
      performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
    );
    const env = envelope(result as never);
    assert.equal(env.code, code);
    assert.equal(env.meta.mutation, 'none');
  });
}

test('gh-581: a named input gone from the bind snapshot names the lost binding', async () => {
  const { result, calls } = await withFillSeam(
    { snapshot: () => NODES.filter((node) => node.identifier !== 'last-name') },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'NO_TEXT_INPUT_TARGET');
  assert.match(env.error, /identity is absent in the current snapshot/);
  assert.equal(env.meta.bindingLost, 'bind-lost');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 0);
});

test('gh-581: under a QA context a named input gone from the bind snapshot loses the binding before any send', async () => {
  const context = new QaDispatchContext(10, () => 1);
  const { result, calls } = await withFillSeam(
    { snapshot: () => NODES.filter((node) => node.identifier !== 'last-name'), authorize: true },
    async () => {
      try {
        return await performExactFill(
          { alwaysRetype: true, ref: '@e3', text: 'value', qaContext: context },
          null,
          NATIVE_ONLY,
        );
      } catch (error) {
        return (error as Error).message;
      }
    },
  );
  assert.equal(result, 'ACTION_CONTEXT_CHANGED');
  assert.equal(context.bindingLostBeforeSend, 'bind-lost');
  assert.equal(context.authorizations, 0);
  assert.deepEqual(
    calls.map((call) => call.cliArgs[0]),
    ['snapshot'],
  );
});

// qaRefusal: under a QA context a failed bind snapshot invalidates the context, while a non-input
// element or a testID mismatch returns its own refusal.
for (const [name, config, ref, testID, qaRefusal] of [
  // An empty capture is the bind snapshot's own failure: it proves nothing about the field.
  ['an empty bind snapshot', { snapshot: () => [] }, '@e3', undefined, 'ACTION_CONTEXT_CHANGED'],
  ['a non-input element', {}, '@e5', undefined, 'NO_TEXT_INPUT_TARGET'],
  ['a testID that names another input', {}, '@e3', 'first-name', 'NO_TEXT_INPUT_TARGET'],
] as const) {
  test(`gh-581: ${name} refuses the fill without naming a lost binding`, async () => {
    const { result, calls } = await withFillSeam(config, () =>
      performExactFill(
        { alwaysRetype: true, ref, text: 'value', ...(testID ? { testID } : {}) },
        null,
        NATIVE_ONLY,
      ),
    );
    const env = envelope(result as never);
    assert.equal(env.code, 'NO_TEXT_INPUT_TARGET');
    assert.equal(env.meta.mutation, 'none');
    assert.equal(env.meta.bindingLost, undefined);
    assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 0);
  });

  test(`gh-581: under a QA context ${name} keeps its own refusal and loses no binding`, async () => {
    const context = new QaDispatchContext(10, () => 1);
    const { result, calls } = await withFillSeam(config, async () => {
      try {
        return await performExactFill(
          {
            alwaysRetype: true,
            ref,
            text: 'value',
            qaContext: context,
            ...(testID ? { testID } : {}),
          },
          null,
          NATIVE_ONLY,
        );
      } catch (error) {
        return error;
      }
    });
    if (qaRefusal === 'ACTION_CONTEXT_CHANGED') {
      assert.equal((result as Error).message, 'ACTION_CONTEXT_CHANGED');
      assert.equal(context.refusal?.code, 'ACTION_CONTEXT_CHANGED');
    } else {
      const env = envelope(result as never);
      assert.equal(env.code, qaRefusal);
      assert.equal(env.meta.mutation, 'none');
      assert.equal(env.meta.bindingLost, undefined);
      assert.doesNotThrow(() => context.assertComplete());
    }
    assert.equal(context.bindingLostBeforeSend, undefined);
    assert.equal(context.authorizations, 0);
    assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 0);
  });
}

test('gh-581: occluded focus preserves its mutation-free refusal code', async () => {
  const { result } = await withFillSeam(
    {
      fill: () =>
        failResult('focus point is occluded', 'FOCUS_TARGET_OCCLUDED', { mutation: 'none' }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'FOCUS_TARGET_OCCLUDED');
  assert.equal(env.meta.mutation, 'none');
});

test('gh-581: possibly-mutating runner failure recovers ONLY via exact read-back', async () => {
  const recovered = await withFillSeam(
    {
      fill: () => failResult('timeout', 'RUNNER_TIMEOUT', { mutation: 'possible' }),
      verify: () => okResult({ verifyVerdict: 'exact', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const recoveredEnv = envelope(recovered.result as never);
  assert.equal(recoveredEnv.data.filled, true);
  assert.equal(recoveredEnv.meta.recovered, 'post-error-exact-readback');
  assert.equal(recovered.calls.filter((c) => c.cliArgs[0] === 'fill').length, 1, 'never resent');

  const unproven = await withFillSeam(
    {
      fill: () => failResult('timeout', 'RUNNER_TIMEOUT', { mutation: 'possible' }),
      verify: () => okResult({ verifyVerdict: 'unreadable', verifyStable: false }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const unprovenEnv = envelope(unproven.result as never);
  assert.equal(unprovenEnv.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(unprovenEnv.meta.mutation, 'possible');
  assert.equal(unproven.calls.filter((c) => c.cliArgs[0] === 'fill').length, 1, 'never resent');
});

test('gh-581: unlabeled runner failure defaults to possible mutation (no blind descent)', async () => {
  const { result, calls } = await withFillSeam(
    {
      fill: () => failResult('mystery failure'),
      verify: () => okResult({ verifyVerdict: 'unreadable', verifyStable: false }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  assert.equal(envelope(result as never).code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
});

test('gh-581: empty text is a verified clear (clear-first dispatch + exact empty read-back)', async () => {
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e3', text: '' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError);
  const fill = calls.find((c) => c.cliArgs[0] === 'fill')!;
  assert.ok(fill.cliArgs.includes('--clear-first'));
  const env = envelope(result as never);
  assert.deepEqual(env.data, { filled: true, method: 'native', length: 0 });
  const verify = calls.find((c) => c.cliArgs[0] === 'verify-input')!;
  assert.equal(verify.cliArgs[2], '');
});

test('a strict fill replaces an already-filled field and verifies the exact plan text', async () => {
  for (const [initial, text] of [
    ['Ada', 'Grace'],
    ['', 'Grace'],
    ['Ada', ''],
  ]) {
    let field = initial;
    const { result, calls } = await withFillSeam(
      {
        fill: (call) => {
          const typed = call.cliArgs[2];
          field = call.cliArgs.includes('--clear-first') ? typed : field + typed;
          return okResult({ typed: true, focusTap: 'performed', inputResolution: 'descriptor' });
        },
        verify: (call) =>
          okResult({
            verifyVerdict: call.cliArgs[2] === field ? 'exact' : 'mismatch',
            verifyStable: true,
          }),
      },
      () => performExactFill({ alwaysRetype: true, ref: '@e3', text }, null, NATIVE_ONLY),
    );
    assert.ok(!(result as { isError?: boolean }).isError, `${initial} -> ${text}`);
    assert.equal(field, text, `${initial} -> ${text}`);
    assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
  }
});

test('gh-581: rejected native A never rebinds to replacement B with the same testID', async () => {
  const replacement = NODES.map((node) =>
    node.identifier === 'last-name' ? { ...node, ref: '@e8' } : node,
  );
  let replacementMutations = 0;
  const { result, calls } = await withFillSeam(
    {
      fill: (call) => {
        if (call.cliArgs[1] === '@e8') replacementMutations += 1;
        updateRefMapFromFlat(replacement as never, {
          snapshotGeneration: 9,
          keyboardVisible: false,
        });
        return failResult('rejected', 'SET_TEXT_REJECTED', { mutation: 'none' });
      },
      snapshot: (count) => (count === 1 ? NODES : replacement),
    },
    () =>
      createDeviceFillHandler(() => null as never)({
        alwaysRetype: true,
        ref: '@e3',
        text: 'value',
      }),
  );
  const env = envelope(result as never);
  const fills = calls.filter((call) => call.cliArgs[0] === 'fill');
  const verifies = calls.filter((call) => call.cliArgs[0] === 'verify-input');
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.mutation, 'none');
  assert.deepEqual(env.meta.pathsTried, ['native']);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].cliArgs[1], '@e3');
  assert.equal(replacementMutations, 0);
  assert.equal(calls.filter((call) => call.cliArgs[0] === 'snapshot').length, 1);
  assert.equal(
    verifies.filter(
      (call) => !(call.opts.exactTarget as { operationToken?: string }).operationToken,
    ).length,
    0,
  );
});

test('gh-581: possible SET_TEXT_REJECTED hard-fails without verification', async () => {
  const { result, calls } = await withFillSeam(
    {
      fill: () => failResult('rejected', 'SET_TEXT_REJECTED', { mutation: 'possible' }),
      verify: () => okResult({ verifyVerdict: 'exact', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.mutation, 'possible');
  assert.equal(calls.filter((call) => call.cliArgs[0] === 'verify-input').length, 0);
});

test('gh-581: observed SET_TEXT_REJECTED requires independent verification', async () => {
  const exact = await withFillSeam(
    {
      fill: () => failResult('rejected', 'SET_TEXT_REJECTED', { mutation: 'observed' }),
      verify: () => okResult({ verifyVerdict: 'exact', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  assert.equal(envelope(exact.result as never).data.filled, true);
  assert.equal(exact.calls.filter((call) => call.cliArgs[0] === 'verify-input').length, 1);

  const mismatch = await withFillSeam(
    {
      fill: () => failResult('rejected', 'SET_TEXT_REJECTED', { mutation: 'observed' }),
      verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, NATIVE_ONLY),
  );
  const mismatchEnv = envelope(mismatch.result as never);
  assert.equal(mismatchEnv.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(mismatchEnv.meta.mutation, 'observed');
  assert.equal(mismatch.calls.filter((call) => call.cliArgs[0] === 'verify-input').length, 1);
});

test('gh-581: android parity — EditText fixtures, same arbiter, same success rule', async () => {
  const androidNodes = [
    {
      ref: '@e1',
      identifier: 'first-name-pressable',
      type: 'android.view.ViewGroup',
      rect: { x: 20, y: 100, width: 360, height: 60 },
    },
    {
      ref: '@e2',
      identifier: 'first-name',
      type: 'android.widget.EditText',
      rect: { x: 40, y: 110, width: 320, height: 40 },
    },
  ];
  const { result, calls } = await withFillSeam(
    { platform: 'android', nodes: androidNodes as never },
    () => performExactFill({ alwaysRetype: true, ref: '@e1', text: 'Anna' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError, envelope(result as never).error);
  assert.equal(envelope(result as never).meta.verify, 'exact');
  const fill = calls.find((c) => c.cliArgs[0] === 'fill')!;
  assert.equal(fill.cliArgs[1], '@e2', 'binds the EditText, not the ViewGroup wrapper');
  assert.ok(calls.some((c) => c.cliArgs[0] === 'verify-input'));
});

const ANDROID_FIELD = [
  {
    ref: '@e2',
    identifier: 'first-name',
    type: 'android.widget.EditText',
    rect: { x: 40, y: 110, width: 320, height: 40 },
  },
];
const androidFill = (
  config: Pick<SeamConfig, 'fill' | 'verify'>,
  client: Parameters<typeof performExactFill>[1] = null,
) =>
  withFillSeam({ platform: 'android', nodes: ANDROID_FIELD as never, ...config }, () =>
    performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, client, NATIVE_ONLY),
  );
const refusedFill = (mutation: string) => () =>
  failResult('rejected', 'SET_TEXT_REJECTED', { mutation });
const finalRead =
  (verifyVerdict: string, more: Record<string, unknown> = {}) =>
  () =>
    okResult({ verifyVerdict, verifyStable: true, ...more });

for (const [name, fill, otherwise] of [
  ['the keys were typed', refusedFill('observed'), /observed a rejected native mutation/],
  ['the runner saw no change', refusedFill('none'), /observed a rejected native mutation/],
  ['the runner saw the text', undefined, /typed a different value/],
] as const) {
  test(`android: a field that shows its earlier text after ${name} names that cause`, async () => {
    const { result, calls } = await androidFill({
      fill,
      verify: finalRead('mismatch', { verifyUnchanged: true }),
    });
    const env = envelope(result as never);
    assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
    assert.equal(
      env.error,
      'The app did not keep the typed text: the field shows what it showed before',
    );
    assert.equal(env.meta.fillCause, 'unchanged');
    assert.equal(env.meta.mutation, 'observed');
    assert.equal(env.meta.verification.evidence, 'mismatch');
    assert.equal(calls.filter((call) => call.cliArgs[0] === 'fill').length, 1);
  });

  test(`android: a field that shows another text after ${name} keeps its own message`, async () => {
    const { result } = await androidFill({ fill, verify: finalRead('mismatch') });
    const env = envelope(result as never);
    assert.match(env.error, otherwise);
    assert.equal(env.meta.mutation, 'observed');
    assert.equal('fillCause' in env.meta, false);
  });
}

test('android: a refusal without a seen change passes only when the last read shows the text', async () => {
  const exact = await androidFill({ fill: refusedFill('none'), verify: finalRead('exact') });
  assert.equal(envelope(exact.result as never).meta.verify, 'exact');
  for (const verdict of ['secure-masked', 'unreadable', 'target-lost', 'ambiguous']) {
    const { result } = await androidFill({
      fill: refusedFill('none'),
      verify: finalRead(verdict),
    });
    const env = envelope(result as never);
    assert.equal(env.meta.mutation, 'none', verdict);
    assert.equal(
      env.error,
      'The fill could not verify the fill through the retained native target.',
      verdict,
    );
    assert.equal('verification' in env.meta, false, verdict);
  }
});

test('android: the app is asked once, as a read, between the write and the last read', async () => {
  const app = appClient([undefined]);
  const questionsBefore: [string, number][] = [];
  // The app puts its old text back only when it comes to the question; until then the field shows the typed one.
  const { result } = await androidFill(
    {
      fill: () => {
        questionsBefore.push(['fill', app.asked.length]);
        return okResult({ typed: true, focusTap: 'performed', inputResolution: 'descriptor' });
      },
      verify: () => {
        questionsBefore.push(['verify-input', app.asked.length]);
        return app.answered
          ? finalRead('mismatch', { verifyUnchanged: true })()
          : finalRead('exact')();
      },
    },
    app.client,
  );
  assert.equal(envelope(result as never).meta.fillCause, 'unchanged');
  assert.deepEqual(questionsBefore, [
    ['fill', 0],
    ['verify-input', 1],
  ]);
  assert.equal(app.asked.length, 1);
  const [expression, awaitPromise, limit, kind] = app.asked[0];
  assert.deepEqual([expression, awaitPromise, kind], ['0', false, 'read']);
  assert.ok((limit as number) > 9_000 && (limit as number) <= 10_000, String(limit));
});

test('android: an error from the app is an answer too', async () => {
  const app = appClient([REFUSED]);
  const { result } = await androidFill({ verify: finalRead('exact') }, app.client);
  assert.equal(envelope(result as never).meta.verify, 'exact');
  assert.equal(app.asked.length, 1);
});

for (const [name, fill] of [
  ['a write', undefined],
  ['a refusal without a seen change', refusedFill('none')],
  ['a refusal after the keys', refusedFill('observed')],
  [
    'a write that ended in an error',
    () => failResult('late', 'RUNNER_TIMEOUT', { mutation: 'possible' }),
  ],
] as const) {
  test(`android: after ${name}, a text the silent app may still take back is not verified`, async () => {
    const app = appClient([NO_REPLY]);
    const { result } = await androidFill({ fill, verify: finalRead('exact') }, app.client);
    const env = envelope(result as never);
    assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
    assert.equal(
      env.error,
      'The app did not answer after the text was set, so QaReN cannot tell whether it kept the text',
    );
    assert.equal(env.meta.fillCause, 'no-answer');
    assert.equal(env.meta.mutation, 'possible');
    assert.equal(env.meta.verification.evidence, 'no-answer');
    assert.equal(app.asked.length, 1);
  });
}

for (const [verdict, stable, evidence] of [
  ['secure-masked', true, 'masked'],
  ['unreadable', false, 'unavailable'],
] as const)
  test(`android: a silent app leaves the result of a last read that is ${verdict} as it was`, async () => {
    const { result } = await androidFill(
      { verify: finalRead(verdict, { verifyStable: stable }) },
      appClient([NO_REPLY]).client,
    );
    const env = envelope(result as never);
    assert.match(env.error, /could not be verified; not retrying/);
    assert.equal(env.meta.verification.evidence, evidence);
    assert.equal('fillCause' in env.meta, false);
  });

test('android: a stopped run and a lost mock scenario end the wait as themselves', async () => {
  for (const error of [
    Object.assign(new Error('stopped'), { name: 'AbortError' }),
    new QaDispatchError('MOCK_SCENARIO_LOST'),
  ]) {
    const reads: unknown[] = [];
    await assert.rejects(
      androidFill(
        {
          verify: (call) => {
            reads.push(call);
            return finalRead('exact')();
          },
        },
        appClient([error]).client,
      ),
      (thrown) => thrown === error,
    );
    assert.equal(reads.length, 0);
  }
});

test('ios: the app is not asked before the last read', async () => {
  const app = appClient([NO_REPLY]);
  const { result } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e1', text: 'Anna' }, app.client, NATIVE_ONLY),
  );
  assert.equal(envelope(result as never).meta.verify, 'exact');
  assert.equal(app.asked.length, 0);
});

// AI-489: an input the app keeps fully transparent is not visible to the user and not hittable,
// yet holds focus; the runner binds it by identifier and focus, and the handler's gates still run.
test('AI-489: android fill of a focused hidden input verifies through the same gates', async () => {
  const hiddenNodes = [
    {
      ref: '@e2',
      identifier: 'otp-input-hidden',
      type: 'android.widget.EditText',
      rect: { x: 55, y: 566, width: 970, height: 158 },
      visibleToUser: false,
      hittable: false,
      enabled: true,
      focused: true,
    },
  ];
  const { result, calls } = await withFillSeam(
    {
      platform: 'android',
      nodes: hiddenNodes as never,
      fill: () =>
        okResult({
          typed: true,
          method: 'setText',
          setTextOutcome: 'accepted',
          focusTap: 'skipped-exact-focused',
          inputResolution: 'identifier-focused-hidden',
        }),
    },
    () => performExactFill({ alwaysRetype: true, ref: '@e2', text: '7391' }, null, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError, envelope(result as never).error);
  assert.equal(envelope(result as never).meta.verify, 'exact');
  const fills = calls.filter((c) => c.cliArgs[0] === 'fill');
  assert.equal(fills.length, 1);
  assert.equal(fills[0].cliArgs[1], '@e2');
  const verify = calls.find((c) => c.cliArgs[0] === 'verify-input')!;
  const fillToken = (fills[0].opts.exactTarget as { operationToken: string }).operationToken;
  assert.ok(typeof fillToken === 'string' && fillToken.length > 0);
  assert.equal(
    (verify.opts.exactTarget as { operationToken?: string } | undefined)?.operationToken,
    fillToken,
    'verification reads the input the fill bound',
  );
  assert.doesNotMatch(JSON.stringify(result), /7391/);
});

test('gh-581: bare "EditText" snapshot type never binds on Android', async () => {
  const bareNodes = [
    {
      ref: '@e2',
      identifier: 'first-name',
      type: 'EditText',
      rect: { x: 40, y: 110, width: 320, height: 40 },
    },
  ];
  const { result } = await withFillSeam({ platform: 'android', nodes: bareNodes as never }, () =>
    performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, null, NATIVE_ONLY),
  );
  assert.equal(envelope(result as never).code, 'NO_TEXT_INPUT_TARGET');
});

test('gh-581: React evidence cannot promote a native mismatch', async () => {
  let evaluations = 0;
  const client = {
    isConnected: true,
    evaluate: async () => {
      evaluations += 1;
      return { value: JSON.stringify({ value: 'value', controlled: true }) };
    },
  } as never;
  const { result, calls } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'mismatch', verifyStable: true }) },
    () => performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, client, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(evaluations, 0);
  assert.ok(!JSON.stringify(env).includes('"filled":true'));
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
});

test('gh-581: controlled inputs use native authority without React dispatch', async () => {
  let evaluations = 0;
  const client = {
    isConnected: true,
    evaluate: async () => {
      evaluations += 1;
      return { value: JSON.stringify({ value: 'Anna', controlled: true }) };
    },
  } as never;
  const { result, calls } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'exact', verifyStable: true }) },
    () => performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, client, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError);
  const env = envelope(result as never);
  assert.deepEqual(env.data, { filled: true, method: 'native', length: 4 });
  assert.equal(env.meta.verify, 'exact');
  assert.equal(evaluations, 0);
  assert.ok(calls.some((c) => c.cliArgs[0] === 'fill'));
});

test('gh-581: React state never promotes unavailable native verification', async () => {
  let evaluations = 0;
  const client = {
    isConnected: true,
    evaluate: async () => {
      evaluations += 1;
      return { value: JSON.stringify({ value: 'Anna', controlled: true }) };
    },
  } as never;
  for (const [verifyVerdict, verifyStable] of [
    ['unavailable', false],
    ['secure-masked', true],
    ['target-lost', false],
  ] as const) {
    const { result, calls } = await withFillSeam(
      { verify: () => okResult({ verifyVerdict, verifyStable }) },
      () => performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, client, NATIVE_ONLY),
    );
    const env = envelope(result as never);
    assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED', verifyVerdict);
    assert.equal(env.meta.mutation, 'possible', verifyVerdict);
    assert.ok(
      calls.some((c) => c.cliArgs[0] === 'verify-input'),
      verifyVerdict,
    );
    assert.ok(
      calls.some((c) => c.cliArgs[0] === 'fill'),
      verifyVerdict,
    );
  }
  assert.equal(evaluations, 0);
});

test('gh-581: conflicting explicit testID rejects before any mutation', async () => {
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill(
      { alwaysRetype: true, ref: '@e2', testID: 'last-name', text: 'Anna' },
      fakeClient({ read: () => ({ value: '', controlled: true }) }),
      NATIVE_ONLY,
    ),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'NO_TEXT_INPUT_TARGET');
  assert.equal(env.meta.mutation, 'none');
  assert.ok(!calls.some((c) => c.cliArgs[0] === 'fill'));
});

test('gh-581: cancellation after mismatch cannot trigger another mutation', async () => {
  const abortController = new AbortController();
  const { result, calls } = await withFillSeam(
    {
      verify: () => {
        abortController.abort();
        return okResult({ verifyVerdict: 'mismatch', verifyStable: true });
      },
    },
    () =>
      performExactFill({ alwaysRetype: true, ref: '@e3', text: 'value' }, null, {
        ...NATIVE_ONLY,
        abortSignal: abortController.signal,
      }),
  );
  const env = envelope(result as never);
  assert.equal(env.meta.mutation, 'observed');
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1);
});

test('gh-581: device fill never dispatches a React handler', async () => {
  let typeTextCalls = 0;
  const client = fakeClient({
    read: () => ({ value: null, controlled: false }),
    typeText: () => {
      typeTextCalls += 1;
      return { controlled: false, handlerCalled: 'onChangeText', valueBefore: null };
    },
  });
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, client, NATIVE_ONLY),
  );
  assert.ok(!(result as { isError?: boolean }).isError);
  assert.equal(typeTextCalls, 0, 'fiber typeText never fired for an uncontrolled input');
  assert.ok(
    calls.some((c) => c.cliArgs[0] === 'fill'),
    'native tier used',
  );
});

test('gh-581: a failing React client cannot affect native fill', async () => {
  const client = {
    isConnected: true,
    evaluate: async (expr: string) => {
      if (expr.includes('readInputValue')) {
        return { value: JSON.stringify({ value: '', controlled: true }) };
      }
      throw new Error('socket closed mid-dispatch');
    },
  } as never;
  const { result, calls } = await withFillSeam({}, () =>
    performExactFill({ alwaysRetype: true, ref: '@e2', text: 'Anna' }, client, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.data.filled, true);
  assert.equal(env.data.method, 'native');
  assert.ok(calls.some((c) => c.cliArgs[0] === 'fill'));
});

test('gh-581: no envelope ever echoes the requested text', async () => {
  const secret = 'sekrit-canary-1234';
  const scenarios: Array<() => Promise<{ result: unknown }>> = [
    () =>
      withFillSeam({}, () =>
        performExactFill({ alwaysRetype: true, ref: '@e1', text: secret }, null, NATIVE_ONLY),
      ),
    () =>
      withFillSeam(
        { verify: () => okResult({ verifyVerdict: 'unreadable', verifyStable: false }) },
        () => performExactFill({ alwaysRetype: true, ref: '@e3', text: secret }, null, NATIVE_ONLY),
      ),
    () =>
      withFillSeam(
        { fill: () => failResult('refused', 'NO_TEXT_INPUT_TARGET', { mutation: 'none' }) },
        () => performExactFill({ alwaysRetype: true, ref: '@e3', text: secret }, null, NATIVE_ONLY),
      ),
    () => {
      let value = '';
      const client = fakeClient({
        read: () => ({ value, controlled: true }),
        typeText: () => {
          value = secret;
          return { controlled: true, handlerCalled: 'onChangeText', valueBefore: '' };
        },
      });
      return withFillSeam({}, () =>
        performExactFill({ alwaysRetype: true, ref: '@e2', text: secret }, client, NATIVE_ONLY),
      );
    },
  ];
  for (const scenario of scenarios) {
    const outcome = await scenario();
    const text = (outcome.result as { content: Array<{ text: string }> }).content[0].text;
    assert.ok(!text.includes(secret), 'envelope leaked the requested text (redacted)');
  }
});

test('gh-581: extractTypingMeta surfaces typingBurst + keyboardWaitMs from the runner envelope', () => {
  const result = okResult({ typed: true, typingBurst: true, keyboardWaitMs: 120 });
  assert.deepEqual(extractTypingMeta(result), { burst: true, keyboardWaitMs: 120 });
  assert.equal(extractTypingMeta(okResult({ typed: true })), null);
  assert.equal(extractTypingMeta(failResult('nope')), null);
});

test('a native read-back differing only by letter case is unverified with case evidence, not a mismatch', async () => {
  const { result, calls } = await withFillSeam(
    { verify: () => okResult({ verifyVerdict: 'case-normalized', verifyStable: true }) },
    () =>
      performExactFill({ alwaysRetype: true, ref: '@e3', text: 'Hello Ada' }, null, NATIVE_ONLY),
  );
  const env = envelope(result as never);
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(env.meta.verification.evidence, 'case-normalized');
  assert.equal(env.meta.mutation, 'observed');
  assert.doesNotMatch(JSON.stringify(env), /Hello|Ada/);
  assert.equal(calls.filter((c) => c.cliArgs[0] === 'fill').length, 1, 'no retype');
});

const placeholderKey = 'placeholder-privacy-sentinel-851';
const unnamedInput = {
  ref: '@e1',
  type: 'TextField',
  rect: { x: 20, y: 100, width: 300, height: 44 },
};
const placeholderEntry = {
  role: 'textinput',
  inputHostIndices: [0],
  placeholder: placeholderKey,
  capabilities: { press: false, fill: true },
};
const placeholderTree = () => ({
  interactive: [placeholderEntry],
  hostEvidence: {
    complete: true,
    hosts: [{ role: 'textinput', roleSource: 'role', capabilities: { fill: true } }],
  },
  verdict: { state: 'ok', path: 'interactive', complete: true },
});

function placeholderClient(tree: unknown = placeholderTree(), failure?: string) {
  let reads = 0;
  const expressions: string[] = [];
  return {
    get reads() {
      return reads;
    },
    expressions,
    client: {
      isConnected: true,
      async withPrivateHelperWorld(
        operation: (evaluate: (expression: string) => Promise<unknown>) => Promise<unknown>,
      ) {
        reads++;
        if (failure) throw new Error(failure);
        return operation(async (expression) => {
          expressions.push(expression);
          return tree === 'render-error'
            ? { v: 1, id: '851', state: 'refused', reason: 'render-error' }
            : { v: 1, id: '851', state: 'ready', tree: JSON.stringify(tree) };
        });
      },
    },
  };
}

test('QA placeholder identity confirms once before native fill without entering output sinks', async (t) => {
  for (const layers of [
    [placeholderEntry],
    [{ ...placeholderEntry, compositeWrapper: true }, placeholderEntry],
  ]) {
    const client = placeholderClient({ ...placeholderTree(), interactive: layers });
    const context = new QaDispatchContext(10, () => 1);
    const output: string[] = [];
    const stdout = t.mock.method(process.stdout, 'write', (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    const stderr = t.mock.method(process.stderr, 'write', (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    const events: unknown[] = [];
    observeDispatchPhases({
      now: () => 1,
      observe: createTimingObserver((event) => {
        events.push(event);
        process.stderr.write(formatTimingEvent(event));
      }),
    });
    let observed;
    try {
      observed = await withFillSeam({ nodes: [unnamedInput] as never, authorize: true }, () =>
        performExactFill(
          {
            ref: '@e1',
            text: 'query',
            placeholderIdentity: placeholderKey,
            qaContext: context,
            alwaysRetype: true,
          },
          client.client as never,
          {},
        ),
      );
    } finally {
      observeDispatchPhases(undefined);
      stdout.mock.restore();
      stderr.mock.restore();
    }
    assert.equal(envelope(observed.result).ok, true);
    assert.equal(client.reads, 1);
    assert.deepEqual(
      observed.calls.map((call) => call.cliArgs[0]),
      ['snapshot', 'fill', 'verify-input'],
    );
    assert.ok(events.length >= 2);
    assert.ok(output.length >= 2);
    assert.equal(context.authorizations, 1);
    assert.doesNotThrow(() => context.assertComplete());
    assert.equal(
      JSON.stringify([
        observed,
        output,
        events,
        client.expressions,
        context.refusalDiagnostic,
      ]).includes(placeholderKey),
      false,
    );
  }
});

test('the dispatch-time React read binds the placeholder of a long sheet through the real producer', async () => {
  const { longListSheet } = await import('./qa/long-list-capture-fixtures.ts');
  const { client } = longListSheet(260, placeholderKey);
  const context = new QaDispatchContext(10, () => 1);
  const observed = await withFillSeam({ nodes: [unnamedInput] as never, authorize: true }, () =>
    performExactFill(
      {
        ref: '@e1',
        text: 'query',
        placeholderIdentity: placeholderKey,
        qaContext: context,
        alwaysRetype: true,
      },
      client as never,
      {},
    ),
  );
  assert.equal(envelope(observed.result).ok, true);
  assert.deepEqual(
    observed.calls.map((call) => call.cliArgs[0]),
    ['snapshot', 'fill', 'verify-input'],
  );
  assert.equal(context.authorizations, 1);
});

for (const [name, snapshotEvidence] of [
  ['truncated', { truncated: true }],
  ['dropped', { normalizationDroppedNodes: 1 }],
  [
    'degraded',
    { snapshotVerdict: { state: 'degraded', nodeCount: 1, refMapUpdated: true, reasons: [] } },
  ],
  [
    'map update failed',
    { snapshotVerdict: { state: 'ok', nodeCount: 1, refMapUpdated: false, reasons: [] } },
  ],
  ['verdict missing', { snapshotVerdict: undefined }],
  [
    'node count mismatch',
    { snapshotVerdict: { state: 'ok', nodeCount: 2, refMapUpdated: true, reasons: [] } },
  ],
] as const) {
  test(`QA placeholder identity refuses ${name} binding acquisition before the React read`, async () => {
    const client = placeholderClient();
    const context = new QaDispatchContext(10, () => 1);
    const { result, calls } = await withFillSeam(
      { nodes: [unnamedInput] as never, snapshotEvidence },
      async () => {
        try {
          return await performExactFill(
            { ref: '@e1', text: 'query', placeholderIdentity: placeholderKey, qaContext: context },
            client.client as never,
            {},
          );
        } catch (error) {
          return error;
        }
      },
    );
    assert.equal((result as Error).message, 'ACTION_CONTEXT_CHANGED');
    assert.equal(context.bindingLostBeforeSend, undefined);
    assert.equal(context.authorizations, 0);
    assert.equal(client.reads, 0);
    assert.deepEqual(
      calls.map((call) => call.cliArgs[0]),
      ['snapshot'],
    );
  });
}

for (const [name, tree, failure] of [
  [
    'changed placeholder',
    { ...placeholderTree(), interactive: [{ ...placeholderEntry, placeholder: 'Other search' }] },
  ],
  [
    'two fill hosts',
    {
      ...placeholderTree(),
      hostEvidence: {
        complete: true,
        hosts: [...placeholderTree().hostEvidence.hosts, ...placeholderTree().hostEvidence.hosts],
      },
    },
  ],
  ['hidden entry', { ...placeholderTree(), interactive: [{ ...placeholderEntry, hidden: true }] }],
  [
    'test id entry',
    { ...placeholderTree(), interactive: [{ ...placeholderEntry, testID: 'another' }] },
  ],
  [
    'incomplete React',
    { ...placeholderTree(), verdict: { state: 'degraded', path: 'interactive', complete: false } },
  ],
  [
    'incomplete hosts',
    { ...placeholderTree(), hostEvidence: { ...placeholderTree().hostEvidence, complete: false } },
  ],
  ['unreadable tree', undefined, `private read failed: ${placeholderKey}`],
  ['render error', 'render-error'],
] as const) {
  test(`QA placeholder identity refuses ${name} without leaking the key`, async (t) => {
    const client = placeholderClient(tree, failure);
    const context = new QaDispatchContext(10, () => 1);
    const output: string[] = [];
    const stdout = t.mock.method(process.stdout, 'write', (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    const stderr = t.mock.method(process.stderr, 'write', (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    const log = t.mock.method(console, 'log', (...args: unknown[]) => {
      output.push(JSON.stringify(args));
    });
    const events: unknown[] = [];
    observeDispatchPhases({
      now: () => 1,
      observe: createTimingObserver((event) => {
        events.push(event);
        process.stderr.write(formatTimingEvent(event));
      }),
    });
    let observed;
    try {
      observed = await withFillSeam({ nodes: [unnamedInput] as never }, async () => {
        try {
          return await performExactFill(
            { ref: '@e1', text: 'query', placeholderIdentity: placeholderKey, qaContext: context },
            client.client as never,
            {},
          );
        } catch (error) {
          const { describeError } = await import('../../dist/qa/adapt.js');
          return describeError(error);
        }
      });
    } finally {
      observeDispatchPhases(undefined);
      stdout.mock.restore();
      stderr.mock.restore();
      log.mock.restore();
    }
    assert.deepEqual(observed.result, {
      code: 'UNEXPECTED_ERROR',
      message: 'ACTION_CONTEXT_CHANGED',
    });
    assert.ok(events.length >= 2);
    assert.ok(output.length >= 2);
    assert.equal(context.refusal?.code, 'ACTION_CONTEXT_CHANGED');
    // Only a complete read naming another placeholder proves the unnamed input is no longer the one bound.
    assert.equal(
      context.bindingLostBeforeSend,
      name === 'changed placeholder' ? 'bind-lost' : undefined,
    );
    assert.equal(context.authorizations, 0);
    assert.equal(client.reads, 1);
    assert.deepEqual(
      observed.calls.map((call) => call.cliArgs[0]),
      ['snapshot'],
    );
    assert.equal(
      JSON.stringify([
        observed,
        output,
        events,
        client.expressions,
        context.refusalDiagnostic,
      ]).includes(placeholderKey),
      false,
    );
  });
}

for (const [name, snapshot] of [
  ['moved', () => [{ ...unnamedInput, rect: { ...unnamedInput.rect, y: 300 } }]],
  [
    'joined by a second input',
    () => [unnamedInput, { ...unnamedInput, ref: '@e2', rect: { ...unnamedInput.rect, y: 300 } }],
  ],
] as const) {
  test(`an unnamed input ${name} at a complete bind snapshot loses the binding before any read or send`, async () => {
    const client = placeholderClient();
    const context = new QaDispatchContext(10, () => 1);
    const { result, calls } = await withFillSeam(
      { nodes: [unnamedInput] as never, snapshot: snapshot as never, authorize: true },
      async () => {
        try {
          return await performExactFill(
            { ref: '@e1', text: 'query', placeholderIdentity: placeholderKey, qaContext: context },
            client.client as never,
            {},
          );
        } catch (error) {
          return (error as Error).message;
        }
      },
    );
    assert.equal(result, 'ACTION_CONTEXT_CHANGED');
    assert.equal(context.bindingLostBeforeSend, 'bind-lost');
    assert.equal(context.authorizations, 0);
    assert.equal(client.reads, 0);
    assert.deepEqual(
      calls.map((call) => call.cliArgs[0]),
      ['snapshot'],
    );
  });
}

test('positional unnamed device_fill without the QA identity keeps its original refusal', async () => {
  const client = placeholderClient();
  const { result, calls } = await withFillSeam({ nodes: [unnamedInput] as never }, () =>
    performExactFill({ ref: '@e1', text: 'query' }, client.client as never, {}),
  );
  assert.match(
    envelope(result).error,
    /ref @e1 has no robust pre-refresh identity for unique rebinding/,
  );
  assert.equal(envelope(result).meta.bindingLost, undefined);
  assert.equal(client.reads, 0);
  assert.deepEqual(
    calls.map((call) => call.cliArgs[0]),
    ['snapshot'],
  );
});

for (const [name, platform, useContext, useClient] of [
  ['without QA context', 'ios', false, true],
  ['on Android', 'android', true, true],
  ['without a React client', 'ios', true, false],
] as const) {
  test(`placeholder identity cannot opt into confirmation ${name}`, async () => {
    const client = placeholderClient();
    const context = useContext ? new QaDispatchContext(10, () => 1) : undefined;
    const observed = await withFillSeam({ platform, nodes: [unnamedInput] as never }, async () => {
      try {
        return await performExactFill(
          { ref: '@e1', text: 'query', placeholderIdentity: placeholderKey, qaContext: context },
          useClient ? (client.client as never) : null,
          {},
        );
      } catch (error) {
        return (error as Error).message;
      }
    });
    if (context) {
      assert.equal(observed.result, 'ACTION_CONTEXT_CHANGED');
      assert.equal(context.bindingLostBeforeSend, undefined);
      assert.equal(context.authorizations, 0);
    } else assert.match(envelope(observed.result as never).error, /no robust pre-refresh identity/);
    assert.equal(client.reads, 0);
    assert.deepEqual(
      observed.calls.map((call) => call.cliArgs[0]),
      ['snapshot'],
    );
    assert.equal(JSON.stringify(observed).includes(placeholderKey), false);
  });
}

for (const code of ['LIVE_HIT_UNPROVEN', 'RN_FAST_RUNNER_STALE'] as const) {
  test(`strict Fill preserves ${code} through the handler boundary without a typing fallback`, async () => {
    const { result, calls } = await withFillSeam(
      { fill: () => failResult('strict focus unavailable', code, { mutation: 'none' }) },
      () =>
        performExactFill(
          { alwaysRetype: true, requireLiveHit: true, ref: '@e3', text: 'x' },
          null,
          NATIVE_ONLY,
        ),
    );
    const env = envelope(result);
    assert.equal(env.code, code);
    assert.equal(env.meta.mutation, 'none');
    const fills = calls.filter((call) => call.cliArgs[0] === 'fill');
    assert.equal(fills.length, 1);
    assert.ok(fills[0].cliArgs.includes('--require-live-hit'));
    assert.equal(
      calls.filter((call) => ['press', 'type', 'verify-input'].includes(call.cliArgs[0])).length,
      0,
    );
    assert.throws(
      () => unwrap(result),
      (error) => error instanceof HandlerError && error.code === code,
    );
  });
}
