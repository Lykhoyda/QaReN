import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { QaDispatchContext, QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import {
  runNative,
  setActiveSessionInMemoryForTest,
  resetActiveSessionInMemoryForTest,
  _setRunAgentDeviceForTest,
  markSnapshotDirty,
} from '../../../dist/agent-device-wrapper.js';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import {
  runAndroid,
  _setAndroidRunnerStateForTest,
  _setFetchForTest as setAndroidFetch,
} from '../../../dist/runners/qaren-android-runner-client.js';
import { join as projectScreen, type NativeNode } from '../../../dist/qa/screen.js';
import { runInNewContext } from 'node:vm';
import {
  createDevicePressHandler,
  entryMismatchOf,
  extractMutationDisposition,
  performExactFill,
} from '../../../dist/handlers/device-interact.js';
import { clearRefMap, updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import { failResult, okResult } from '../../../dist/utils.js';
import { createRowTimer } from '../../../dist/qa/row-timing.js';
import { HandlerError, describeError, fillEvidence, unwrap } from '../../../dist/qa/adapt.js';
import { classifyNativeVerification } from '../../../dist/handlers/fill-verify.js';
import { isRecord } from '../../../dist/qa/questions.js';
import { recover } from '../../../dist/qa/recover.js';
import { observeTiming, type TimingContext, type TimingEvent } from '../../../dist/qa/timing.js';
import { createStop } from '../../../dist/qa/stop.js';
import { AppProcessGoneError } from '../../../dist/qa/capture.js';
import { runPlan, type ActResult } from '../../../dist/qa/walker.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { captureScreen } from '../../../dist/qa/capture.js';
import * as liveHit from '../../../dist/qa/live-hit.js';
import { nativeCapture } from './platform-presence-fixtures.ts';
import { walker, scriptedJudge, screen, element } from './judgment-fixtures.ts';
import type { ToolResult } from '../../../dist/utils.js';

function fixture(throwSink = false) {
  const source = readFileSync(new URL('../../../dist/qa/walk.js', import.meta.url), 'utf8');
  const from = source.indexOf('function act(');
  const to = source.indexOf('// Attach over CDP', from);
  assert.ok(from >= 0 && to > from);
  const logs: string[] = [];
  const stop = createStop();
  // Execute the built action adapter without starting the wire, CDP, or a device session.
  const act: (
    handler: () => Promise<ToolResult>,
    proven: boolean,
    timing?: TimingContext,
  ) => Promise<ActResult> = runInNewContext(`${source.slice(from, to)}; act`, {
    observeTiming,
    QaDispatchError,
    AppProcessGoneError,
    HandlerError,
    extractMutationDisposition,
    entryMismatchOf,
    describeError,
    fillEvidence,
    unwrap,
    isRecord,
    sentAfterUnavailableRead: liveHit.sentAfterUnavailableRead,
    stop,
    log: (line: string) => {
      logs.push(line);
      if (throwSink) throw new Error('PRIVATE-log-sink');
    },
  });
  return { act, logs, stop };
}

function result(meta?: unknown, ok = true): ToolResult {
  return {
    ...(ok ? {} : { isError: true }),
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok,
          data: { label: 'PRIVATE-data', value: 'PRIVATE-input' },
          ...(ok ? {} : { code: 'TEST_FAILURE', error: 'handler failed' }),
          meta,
        }),
      },
    ],
  };
}

const unknown = {
  method: 'unknown',
  settled: 'unknown',
  hierarchyChanged: 'unknown',
  ms: 'unknown',
};

test('act projects measured send fields into the row contract', async () => {
  const outcome = await fixture().act(
    async () =>
      result({
        timings_ms: { keyboardGuard: 0, liveCheck: 12.5, gesture: 40, runner: 80, settle: 200 },
        settle: { probes: 2 },
      }),
    true,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(outcome.send)), {
    keyboardGuardMs: 0,
    liveCheckMs: 12.5,
    gestureMs: 40,
    runnerMs: 80,
    settleProbes: 2,
  });
});

test('act keeps the word of a press sent after an unavailable live check and logs it value-free', async () => {
  const { act, logs } = fixture();
  const outcome = await act(
    async () =>
      okResult(
        {
          message: 'tapped',
          occlusionCheck: 'unavailable',
          liveCheckReason: 'ambiguous',
          liveCheckMs: 81,
          handledMs: 120,
        },
        { meta: { timings_ms: { liveCheck: 81, runner: 120 } } },
      ),
    false,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.liveCheck, 'ambiguous');
  assert.deepEqual(
    logs.filter((line) => line.startsWith('action-live-check=')),
    ['action-live-check={"reason":"ambiguous","reported":"word"}'],
  );
  const hitTested = fixture();
  const tested = await hitTested.act(
    async () => okResult({ message: 'tapped', occlusionCheck: 'hit-tested' }),
    false,
  );
  assert.equal(tested.liveCheck, undefined);
  assert.equal(hitTested.logs.filter((line) => line.startsWith('action-live-check=')).length, 0);
  const refused = fixture();
  const notExecuted = await refused.act(
    async () =>
      okResult({ tapped: false, occlusionCheck: 'unavailable', liveCheckReason: 'deadline' }),
    false,
  );
  assert.equal(notExecuted.ok, false);
  assert.equal(notExecuted.liveCheck, undefined);
  assert.equal(refused.logs.filter((line) => line.startsWith('action-live-check=')).length, 0);
});

for (const platform of ['ios', 'android'] as const) {
  for (const verdict of ['mismatch', 'case-normalized', 'unreadable']) {
    for (const probes of [undefined, 0, 2]) {
      test(`failed exact Fill retains ${probes ?? 'unmeasured'} probes on ${platform} after ${verdict}`, async () => {
        const node = {
          ref: '@e1',
          identifier: 'name',
          type: 'TextField',
          rect: { x: 20, y: 100, width: 320, height: 40 },
        };
        const commands: string[] = [];
        setActiveSessionInMemoryForTest({ platform, deviceId: 'TEST-DEVICE', appId: 'com.test' });
        clearRefMap();
        markSnapshotDirty();
        updateRefMapFromFlat([node], { snapshotGeneration: 7, keyboardVisible: true });
        _setRunAgentDeviceForTest(async (command: string[]) => {
          commands.push(command[0]);
          if (command[0] === 'snapshot') {
            updateRefMapFromFlat([node], { snapshotGeneration: 8, keyboardVisible: true });
            return okResult({ nodes: [node] });
          }
          if (command[0] === 'fill')
            return okResult(
              { typed: true },
              probes === undefined ? {} : { meta: { settle: { probes } } },
            );
          assert.equal(command[0], 'verify-input');
          return okResult({ verifyVerdict: verdict, verifyStable: true });
        });
        try {
          const reply = await performExactFill({ ref: '@e1', text: 'synthetic' }, null, {});
          const envelope = JSON.parse(reply.content[0].text);
          const expectedMutation = verdict === 'unreadable' ? 'possible' : 'observed';
          assert.equal(reply.isError, true);
          assert.equal(envelope.ok, false);
          assert.equal(envelope.code, 'TEXT_ENTRY_UNVERIFIED');
          assert.equal(envelope.meta.mutation, expectedMutation);
          assert.equal(envelope.meta.verification.native, verdict);
          assert.deepEqual(
            commands,
            platform === 'ios'
              ? ['snapshot', 'verify-input', 'fill', 'verify-input']
              : ['snapshot', 'fill', 'verify-input'],
          );
          assert.equal(envelope.meta.settle?.probes, probes);
          assert.equal(envelope.meta.timings_ms, undefined);
          const timer = createRowTimer(0);
          const outcome = await fixture().act(async () => reply, false, {
            now: () => 1,
            observe: (event) => timer.observe(event),
          });
          assert.equal(outcome.ok, false);
          assert.equal(outcome.mutation, expectedMutation);
          assert.match(outcome.error!, /TEXT_ENTRY_UNVERIFIED/);
          const expectedSend = probes === undefined ? undefined : { settleProbes: probes };
          assert.deepEqual(
            JSON.parse(JSON.stringify({ send: outcome.send })),
            expectedSend === undefined ? {} : { send: expectedSend },
          );
          assert.deepEqual(timer.take(2, 0).send, expectedSend);
        } finally {
          _setRunAgentDeviceForTest(null);
          resetActiveSessionInMemoryForTest();
          clearRefMap();
        }
      });
    }
  }
}

test('act carries only measured allowlisted settle metadata', async () => {
  for (const method of ['screen-static', 'snapshot-eq', 'window-gate', 'timeout']) {
    const f = fixture();
    let calls = 0;
    const outcome = await f.act(async () => {
      calls++;
      return result({
        settle: {
          method,
          settled: method !== 'timeout',
          hierarchyChanged: false,
          label: 'PRIVATE-label',
          hash: 'PRIVATE-hash',
        },
        timings_ms: { settle: 2513, value: 'PRIVATE-value' },
        label: 'PRIVATE-other',
      });
    }, true);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.proven, true);
    assert.equal(outcome.settle?.method, method);
    assert.equal(outcome.settle?.ms, 2513);
    assert.equal(calls, 1);
    assert.deepEqual(f.logs, [
      `action-settle=${JSON.stringify({ method, settled: method !== 'timeout', hierarchyChanged: false, ms: 2513 })}`,
    ]);
    assert.ok(!JSON.stringify({ outcome, logs: f.logs }).includes('PRIVATE-'));
  }
});

test('missing or malformed settle metadata is unknown, never disabled or false', async () => {
  const invalid = ['PRIVATE-canary', null, [], {}, 1];
  const cases = [
    undefined,
    null,
    'PRIVATE-canary',
    [],
    {},
    ...invalid.map((settle) => ({ settle })),
    {
      settle: {
        method: 'PRIVATE-canary',
        settled: 'PRIVATE-canary',
        hierarchyChanged: 'PRIVATE-canary',
      },
      timings_ms: { settle: 'PRIVATE-canary' },
    },
    ...[-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, false, {}].map((ms) => ({
      timings_ms: { settle: ms },
    })),
  ];
  for (const meta of cases) {
    const f = fixture();
    const outcome = await f.act(async () => result(meta), false);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.proven, false);
    assert.equal('settle' in outcome, false);
    assert.deepEqual(f.logs, [`action-settle=${JSON.stringify(unknown)}`]);
    assert.ok(!f.logs.join('').includes('PRIVATE-'));
  }
});

test('settle reporting preserves handler errors, rejected promises, and sink failures', async () => {
  for (const throwSink of [false, true]) {
    for (const ok of [false, true]) {
      const f = fixture(throwSink);
      const outcome = await f.act(
        async () =>
          result({ settle: { method: 'timeout', settled: false }, timings_ms: { settle: 0 } }, ok),
        true,
      );
      assert.equal(outcome.ok, ok);
      assert.equal(outcome.proven, ok);
      assert.equal(outcome.error, ok ? undefined : 'TEST_FAILURE: handler failed');
      assert.equal(outcome.settle?.method, 'timeout');
      assert.equal(outcome.settle?.ms, 0);
      assert.deepEqual(f.logs, [
        `action-settle=${JSON.stringify({ ...unknown, method: 'timeout', settled: false, ms: 0 })}`,
      ]);
    }
    const f = fixture(throwSink);
    const outcome = await f.act(async () => {
      throw new Error('TEST_FAILURE: handler failed');
    }, false);
    assert.equal(outcome.error, 'TEST_FAILURE: handler failed');
    assert.deepEqual(f.logs, [`action-settle=${JSON.stringify(unknown)}`]);
  }
});

test('act propagates app-exit errors unchanged without settle diagnostics', async () => {
  const f = fixture();
  const error = new AppProcessGoneError();
  await assert.rejects(
    f.act(async () => {
      throw error;
    }, false),
    (thrown) => thrown === error,
  );
  assert.deepEqual(f.logs, []);
});

test('cancelled act does not dispatch or manufacture settle diagnostics', async () => {
  const f = fixture();
  f.stop.begin();
  const outcome = await f.act(async () => assert.fail('cancelled'), false);
  assert.equal(outcome.ok, false);
  assert.match(outcome.error!, /RUN_CANCELLED/);
  assert.deepEqual(f.logs, []);
});

test('act carries the fill evidence class of an unverified fill, never for other refusals', async () => {
  const fill = (
    native: string,
    nativeStable: boolean,
    code = 'TEXT_ENTRY_UNVERIFIED',
  ): ToolResult => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code,
          error: 'The fill typed but the retained native target could not be verified',
          meta: {
            mutation: 'possible',
            verification: classifyNativeVerification(native as never, nativeStable),
          },
        }),
      },
    ],
  });
  const cases: [ToolResult, string | undefined][] = [
    [fill('secure-masked', true), 'masked'],
    [fill('secure-masked', false), 'unavailable'],
    [fill('mismatch', true), 'mismatch'],
    [fill('secure-masked', true, 'FOCUS_TARGET_OCCLUDED'), undefined],
  ];
  for (const [toolResult, expected] of cases) {
    const outcome = await fixture().act(async () => toolResult, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.proven, false);
    assert.equal(outcome.evidence, expected);
  }
});

for (const data of [{ tapped: false }, { executed: false }, { tapped: true, executed: false }]) {
  test(`action adapter rejects non-execution ${JSON.stringify(data)}`, async () => {
    const f = fixture();
    const action = () =>
      f.act(
        async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] }),
        true,
      );
    const outcome = await action();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.proven, false);
    assert.equal(outcome.mutation, 'none');
    for (const front of ['dialog', 'dev-menu'] as const) {
      const recovery = await recover(
        { elements: [], visibleText: [], front },
        { dialog: action, hideDevMenu: action },
      );
      assert.ok(recovery && 'fail' in recovery);
    }
  });
}

test('act carries the keyboard a tap reported, on success and refusal, logged value-free', async () => {
  for (const ok of [true, false]) {
    for (const shown of [true, false]) {
      const f = fixture();
      const outcome = await f.act(async () => result({ keyboardShown: shown }, ok), false);
      assert.equal(outcome.ok, ok);
      assert.equal(outcome.keyboardShown, shown);
      assert.ok(f.logs.includes(`action-keyboard=${JSON.stringify({ shown })}`), f.logs.join());
      assert.ok(!f.logs.join('').includes('PRIVATE-'));
    }
  }
  for (const meta of [undefined, {}, { keyboardShown: 'PRIVATE-canary' }, { keyboardShown: 1 }]) {
    const f = fixture();
    const outcome = await f.act(async () => result(meta), false);
    assert.equal(outcome.keyboardShown, undefined);
    assert.deepEqual(f.logs, [`action-settle=${JSON.stringify(unknown)}`]);
  }
});

test('settle metrics survive withheld logs and preserve action outcomes when the sink throws', async () => {
  for (const throwing of [false, true]) {
    for (const ok of [false, true]) {
      const f = fixture(true);
      const events: TimingEvent[] = [];
      const outcome = await f.act(
        async () =>
          result(
            {
              settle: { method: 'timeout', settled: false, hierarchyChanged: true },
              timings_ms: { settle: 30 },
            },
            ok,
          ),
        true,
        {
          now: () => 100,
          observe: (event) => {
            events.push(event);
            if (throwing) throw Error('private-sink');
          },
        },
      );
      assert.equal(outcome.ok, ok);
      assert.deepEqual(JSON.parse(JSON.stringify(events)), [
        {
          stage: 'settle',
          edge: 'end',
          outcome: 'failed',
          at: 100,
          ms: 30,
          method: 'timeout',
          settled: false,
          hierarchyChanged: true,
        },
      ]);
    }
  }
  const events: TimingEvent[] = [];
  await fixture().act(
    async () =>
      result({
        settle: {
          method: 'private-canary',
          settled: 'private-canary',
          hierarchyChanged: 'private-canary',
        },
        timings_ms: { settle: 'private-canary' },
      }),
    true,
    { now: () => 100, observe: (event) => events.push(event) },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    {
      stage: 'settle',
      edge: 'end',
      outcome: 'unknown',
      at: 100,
      method: 'unknown',
      settled: 'unknown',
      hierarchyChanged: 'unknown',
    },
  ]);
});

test('post-settle dispatch refusal retains the measured settle metric with withheld logs', async (t) => {
  let now = 0;
  let snapshots = 0;
  const sends: string[] = [];
  const events: TimingEvent[] = [];
  t.mock.method(Date, 'now', () => now);
  setActiveSessionInMemoryForTest({
    name: 'qa',
    platform: 'ios',
    appId: 'qa.app',
    deviceId: 'qa-device',
  });
  _setFastRunnerStateForTest({
    pid: process.pid,
    port: 12345,
    deviceId: 'qa-device',
    bundleId: 'qa.app',
    capability: 'test-capability',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  });
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health')) {
      if (snapshots >= 2) {
        _setFastRunnerStateForTest(null);
        return Response.json({ ok: false }, { status: 503 });
      }
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: REQUIRED_IOS_FEATURES,
      });
    }
    const body = JSON.parse(String(init?.body));
    sends.push(body.command);
    if (body.command === 'snapshot') {
      snapshots++;
      now += 17;
      return Response.json({ ok: true, data: { nodes: [] } });
    }
    assert.equal(body.command, 'type');
    now += 12847;
    return Response.json({ ok: true, data: { typed: true } });
  });
  try {
    const context = new QaDispatchContext(100000, () => now);
    let thrown: unknown;
    const outcome = await fixture(true).act(
      async () => {
        try {
          return await runNative(['fill', '@field', 'private-code', '--clear-first'], {
            qaContext: context,
            qaTiming: { now: () => now, observe: (event) => events.push(event) },
            focusedType: true,
            focusedProof: async () => true,
          });
        } catch (error) {
          thrown = error;
          throw error;
        }
      },
      true,
      { now: () => 900000, observe: (event) => events.push(event) },
    );
    assert.equal(outcome.ok, false);
    assert.equal(context.authorizations, 2);
    assert.equal(thrown, context.refusal);
    assert.throws(
      () => context.assertComplete(),
      (error) => error === thrown,
    );
    assert.equal(context.authorizations, 2);
    assert.equal(context.refusalDiagnostic?.stage, 'settle');
    assert.equal(context.refusalDiagnostic?.nativeCode, null);
    assert.equal(context.refusalDiagnostic?.mutating, true);
    assert.deepEqual(sends, ['type', 'type', 'snapshot', 'snapshot']);
    assert.deepEqual(
      events.filter((event) => event.stage === 'settle'),
      [
        {
          stage: 'settle',
          edge: 'end',
          outcome: 'ok',
          at: 900000,
          ms: 34,
          method: 'snapshot-eq',
          settled: true,
          hierarchyChanged: 'unknown',
        },
      ],
    );
    assert.ok(!JSON.stringify(events).includes('private-code'));
  } finally {
    _setFastRunnerStateForTest(null);
    _setFetchForTest(fetch);
    resetActiveSessionInMemoryForTest();
  }
});

test('retained settle metadata admits only measured finite facts without replacing a refusal', async () => {
  for (const ms of [0, 12.5, Number.MAX_SAFE_INTEGER]) {
    for (const throwing of [false, true]) {
      const secret = 'private/settle-canary';
      const error = new QaDispatchError('ACTION_CONTEXT_CHANGED');
      error.retainSettle({
        settle: {
          method: 'timeout',
          settled: false,
          hierarchyChanged: true,
          label: secret,
          hash: secret,
        },
        timings_ms: { settle: ms, text: secret },
        text: secret,
      });
      const events: TimingEvent[] = [];
      const outcome = await fixture(true).act(
        async () => {
          throw error;
        },
        true,
        {
          now: () => 900000,
          observe: (event) => {
            events.push(event);
            if (throwing) throw Error(secret);
          },
        },
      );
      assert.equal(outcome.ok, false);
      assert.equal(outcome.mutation, 'possible');
      assert.deepEqual(events, [
        {
          stage: 'settle',
          edge: 'end',
          outcome: 'failed',
          at: 900000,
          ms,
          method: 'timeout',
          settled: false,
          hierarchyChanged: true,
        },
      ]);
      for (const token of [
        secret,
        encodeURIComponent(secret),
        Buffer.from(secret).toString('hex'),
        Buffer.from(secret).toString('base64'),
      ])
        assert.ok(!JSON.stringify({ events, meta: error.settleMeta }).includes(token));
    }
  }
  for (const ms of [
    undefined,
    null,
    'private-canary',
    -1,
    Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
    true,
    {},
    [],
  ]) {
    const error = new QaDispatchError('ACTION_CONTEXT_CHANGED');
    error.retainSettle({
      settle: { method: 'timeout', settled: false },
      timings_ms: { settle: ms },
    });
    assert.equal(error.settleMeta, undefined);
  }
  const error = new QaDispatchError('ACTION_CONTEXT_CHANGED');
  error.retainSettle({
    settle: {
      method: 'private-canary',
      settled: 'private-canary',
      hierarchyChanged: 'private-canary',
    },
    timings_ms: { settle: 0 },
  });
  assert.deepEqual(error.settleMeta, {
    settle: { method: null, settled: null, hierarchyChanged: null },
    timings_ms: { settle: 0 },
  });
  let getterCalls = 0;
  const hostile = Object.defineProperty({}, 'timings_ms', {
    get() {
      getterCalls++;
      throw Error('private-canary');
    },
  });
  const unmeasured = new QaDispatchError('ACTION_CONTEXT_CHANGED');
  unmeasured.retainSettle(hostile);
  assert.equal(getterCalls, 0);
  assert.equal(unmeasured.settleMeta, undefined);
});

test('a refused action retains its outcome and measured settle on the same ledger row', async () => {
  const run = async (timed: boolean) => {
    const f = walker(
      [screen([element('@save', 'Save')])],
      scriptedJudge(() => assert.fail('quoted targets need no judge')),
    );
    if (timed) f.deps.timing = () => {};
    const adapter = fixture();
    f.deps.press = () =>
      adapter.act(
        async () => ({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                data: { executed: false },
                meta: { settle: { method: 'snapshot-eq' }, timings_ms: { settle: 12.4 } },
              }),
            },
          ],
        }),
        true,
      );
    return runPlan(parsePlan('1. Tap "Save"').blocks!, f.deps);
  };
  const timed = await run(true);
  const plain = await run(false);
  assert.equal(timed.verdict, 'FAIL');
  assert.equal(timed.steps.length, 1);
  assert.deepEqual(timed.failure, plain.failure);
  assert.deepEqual(
    timed.steps.map(({ timing: _timing, ...row }) => row),
    plain.steps,
  );
  for (const row of timed.steps) {
    assert.match(row.reason ?? '', /The original action was never sent/);
    assert.equal(row.timing?.settleMethod, 'snapshot-eq');
    assert.equal(row.timing?.settleMs, 12);
  }
});

for (const [kind, plan, dispatches] of [
  ['tap', '1. Tap "save"', 1],
  ['fill', '1. Fill "save" with "demo"', 1],
  ['wait', '1. Wait for "Save" to appear', 0],
  ['scroll', '1. Scroll down', 1],
  ['scroll-reached', '1. Scroll until you see "Save"', 0],
] as const) {
  test(`${kind} ledger rows carry measured preparation and only dispatched settles without diagnostics`, async () => {
    const f = walker(
      [],
      scriptedJudge(() => assert.fail('quoted targets need no judge')),
    );
    const adapter = fixture(true);
    let now = 0;
    let captures = 0;
    let sends = 0;
    f.deps.now = () => now;
    f.deps.timing = () => {};
    f.deps.captureScreen = async (options) => {
      const native = nativeCapture();
      captures++;
      if (kind === 'fill') native.nodes[1].type = 'TextField';
      if (kind === 'scroll' && sends) native.nodes[1].label = 'Done';
      return captureScreen({
        appId: 'com.test',
        now: () => now,
        timing: options?.timing,
        native: async () => {
          now += 100;
          return {
            ...native,
            presenceCapture: {
              ...native.presenceCapture,
              diagnostics: {
                preparationSamples: 6,
                preparationResets: 0,
                phaseMs: { preparation: 80 },
                label: 'PRIVATE-capture',
              },
            },
          };
        },
        react: async () => ({
          interactive: [],
          verdict: { state: 'ok', complete: true },
          hostEvidence: { hosts: [], complete: true },
        }),
      });
    };
    const dispatch = () =>
      adapter.act(async () => {
        sends++;
        now += 30;
        return result({
          settle: { method: 'snapshot-eq' },
          timings_ms: { settle: 12.4 },
          value: 'PRIVATE-action',
        });
      }, true);
    f.deps.press = dispatch;
    f.deps.fill = dispatch;
    f.deps.scroll = dispatch;
    const ledger = await runPlan(parsePlan(plan).blocks!, f.deps);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(sends, dispatches);
    assert.equal(ledger.steps.length, 1);
    const timing = ledger.steps[0].timing!;
    assert.equal(timing.preparationSamples, captures * 6);
    assert.equal(timing.preparationResets, 0);
    assert.ok(captures > 0);
    if (dispatches) {
      assert.equal(timing.settleMethod, 'snapshot-eq');
      assert.equal(timing.settleMs, 12);
    } else {
      assert.equal('settleMethod' in timing, false);
      assert.equal('settleMs' in timing, false);
    }
    assert.deepEqual(f.rows[0].timing, timing);
    assert.ok(!JSON.stringify(timing).includes('PRIVATE-'));
  });
}

test('AI-796 A1 refuses terminally through the action adapter and never calls runner dismissal', async () => {
  const appId = 'qa.app';
  const deviceId = 'qa-device';
  const screenWithKeyboard = (keyboard: boolean, afterRefusal = false) => {
    const nodes: NativeNode[] = [
      { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
      {
        ref: '@window',
        type: 'Window',
        parentIndex: 0,
        rect: { x: 0, y: 0, width: 400, height: 800 },
      },
      {
        ref: '@submit',
        type: 'android.widget.Button',
        identifier: 'submit',
        label: 'Continue',
        parentIndex: 1,
        hittable: true,
        rect: { x: 20, y: 650, width: 100, height: 48 },
      },
      ...(keyboard
        ? [
            {
              ref: '@keyboard',
              type: 'Keyboard',
              parentIndex: 0,
              rect: { x: 0, y: 500, width: 400, height: 300 },
            },
          ]
        : []),
      ...(afterRefusal
        ? [
            {
              ref: '@next',
              type: 'android.widget.Button',
              identifier: 'next',
              label: 'Next',
              parentIndex: 1,
              hittable: true,
              rect: { x: 20, y: 100, width: 100, height: 48 },
            },
          ]
        : []),
    ];
    return {
      ...projectScreen(nodes, [], 'app', { native: 'complete', react: 'complete' }),
      keyboardVisible: keyboard,
    };
  };
  setActiveSessionInMemoryForTest({ name: 'qa', platform: 'android', appId, deviceId });
  _setAndroidRunnerStateForTest({
    schemaVersion: 1,
    hostPort: 12345,
    devicePort: 12345,
    pid: process.pid,
    deviceId,
    bundleId: appId,
    startedAt: '',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  });
  const commands: string[] = [];
  setAndroidFetch(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1'],
      });
    const body = JSON.parse(String(init?.body));
    commands.push(body.command);
    return Response.json({ ok: true, data: {} });
  });
  updateRefMapFromFlat(
    [
      {
        ref: '@submit',
        type: 'android.widget.Button',
        rect: { x: 20, y: 650, width: 100, height: 48 },
      },
    ] as never,
    { snapshotGeneration: 1, keyboardVisible: false },
  );
  try {
    const covered = screenWithKeyboard(true);
    const f = walker(
      [covered, covered, covered, screenWithKeyboard(false), screenWithKeyboard(false, true)],
      scriptedJudge(() => assert.fail('literal only')),
    );
    f.deps.platform = 'android';
    f.deps.dismissAndroidKeyboard = async (context) => {
      context.authorize();
      return 'js';
    };
    f.deps.dismissKeyboard = async (context) => {
      await runAndroid({
        command: 'dismissKeyboard',
        bundleId: appId,
        deviceId,
        qaContext: context,
      });
      return 'native-control';
    };
    const handler = createDevicePressHandler(() => {
      throw new Error('unexpected CDP action');
    });
    let calls = 0;
    f.deps.press = (ref, qaContext, options) => {
      calls++;
      if (calls > 1) return Promise.resolve({ ok: true, proven: true });
      return fixture().act(() => handler({ ...options, ref, qaContext }), false);
    };
    const result = await runPlan(parsePlan('1. Tap "submit"\n2. Tap "next"\n').blocks!, f.deps);
    assert.deepEqual(commands, []);
    assert.equal(result.verdict, 'FAIL');
    assert.match(JSON.stringify(result.failure?.seen), /ACTION_CONTEXT_CHANGED/);
    assert.equal(f.actions.length, 1);
    assert.match(f.actions[0], /^scroll /);
    assert.equal(calls, 1);
  } finally {
    clearRefMap();
    resetActiveSessionInMemoryForTest();
    _setAndroidRunnerStateForTest(null);
    setAndroidFetch(fetch);
  }
});

// The walker's moved-Fill gate reads the handler's lost-binding class from either error branch.
for (const origin of ['moved', 'no-input-at-edge', 'bind-lost'] as const) {
  test(`act carries a refused Fill's lost binding (${origin}) from both error branches`, async () => {
    const meta = { mutation: 'none', pathsTried: [], bindingLost: origin };
    const refused = await fixture().act(
      async () => failResult('no text was entered', 'NO_TEXT_INPUT_TARGET', meta),
      false,
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.mutation, 'none');
    assert.equal(refused.bindingLost, origin);
    const thrown = await fixture().act(async () => {
      throw new HandlerError('NO_TEXT_INPUT_TARGET', 'no text was entered', meta);
    }, false);
    assert.equal(thrown.mutation, 'none');
    assert.equal(thrown.bindingLost, origin);
  });
}

// An Android Tap's failure names the control the runner refused it for.
test('act carries the cover of an occluded Tap, and drops one without a whole frame', async () => {
  const refused = async (cover: unknown) => {
    const act = await fixture().act(
      async () =>
        failResult('FOCUS_TARGET_OCCLUDED: covered', 'FOCUS_TARGET_OCCLUDED', {
          mutation: 'none',
          cover,
        }),
      false,
    );
    // The fixture runs walk.js in its own realm, so its objects have another prototype.
    return act.cover && JSON.parse(JSON.stringify(act.cover));
  };
  const frame = { x: 0, y: 1298, width: 1080, height: 1102 };
  assert.deepEqual(await refused({ ...frame, identifier: 'campaign-sheet' }), {
    frame,
    identifier: 'campaign-sheet',
  });
  assert.deepEqual(await refused(frame), { frame });
  for (const broken of [undefined, 'sheet', { ...frame, width: 'PRIVATE-label' }])
    assert.equal(await refused(broken), undefined);
});

// The error starts with its code exactly once, whoever wrote it: other readers split the code off at the first colon, and
// a longer code that only begins like this one is still text.
test('act names the code of a refusal once, from both error branches', async () => {
  const code = 'FOCUS_TARGET_OCCLUDED';
  for (const [text, shown] of [
    [`${code}: the tap point is covered`, `${code}: the tap point is covered`],
    ['the tap point is covered', `${code}: the tap point is covered`],
    [`${code}_BY_KEYS: covered`, `${code}: ${code}_BY_KEYS: covered`],
  ] as const) {
    const meta = { mutation: 'none' };
    const refused = await fixture().act(async () => failResult(text, code, meta), false);
    assert.equal(refused.error, shown);
    const thrown = await fixture().act(async () => {
      throw new HandlerError(code, text, meta);
    }, false);
    assert.equal(thrown.error, shown);
  }
});

test('act carries no lost binding for a refusal that names none or an unknown one', async () => {
  for (const meta of [{ mutation: 'none' }, { mutation: 'none', bindingLost: 'PRIVATE-label' }]) {
    const refused = await fixture().act(
      async () => failResult('no text was entered', 'NO_TEXT_INPUT_TARGET', meta),
      false,
    );
    assert.equal(refused.bindingLost, undefined);
    const thrown = await fixture().act(async () => {
      throw new HandlerError('NO_TEXT_INPUT_TARGET', 'no text was entered', meta);
    }, false);
    assert.equal(thrown.bindingLost, undefined);
  }
});
