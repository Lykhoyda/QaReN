// An Android app may refuse a Fill's text and put its own value back. The real walk, act adapter, Fill handler and
// Android runner client run here; only the runner's replies, the screen and the app's answers are scripted.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { CDPClient } from '../../../dist/cdp-client.js';
import { clearRefMap, updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import { createDeviceFillHandler } from '../../../dist/handlers/device-interact.js';
import { HandlerError, describeError } from '../../../dist/qa/adapt.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type NativeNode } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
} from '../../../dist/runners/qaren-android-runner-client.js';
import { failResult, type ToolResult } from '../../../dist/utils.js';
import { CLOSED, NO_REPLY, appClient } from '../../helpers/app-client.ts';
import { NO_REPLY as UNANSWERED, startFakeCDP } from '../../helpers/fake-cdp-server.js';
import { actAdapter } from './act-adapter.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const VALUE = 'zq-8842-xk';
const UNCHANGED = 'The app did not keep the typed text: the field shows what it showed before';
const NO_ANSWER =
  'The app did not answer after the text was set, so QaReN cannot tell whether it kept the text';
const SAME_DOTS =
  'The password field shows the same dots as before, so QaReN cannot tell whether the app kept the new password';
const CONNECTION_LOST =
  'The connection to the app was lost after the text was set, so QaReN cannot tell whether it kept the text';

afterEach(() => {
  _setAndroidRunnerStateForTest(null);
  _setFetchForTest(globalThis.fetch);
  resetActiveSessionInMemoryForTest();
  clearRefMap();
});

const typed = { data: { typed: true, focusTap: 'performed' } };
const refused = (mutation: string) => ({
  error: { code: 'SET_TEXT_REJECTED', message: `the runner's own words`, mutation },
});
const read = (verifyVerdict: string, more: object = {}) => ({
  verifyVerdict,
  verifyStable: true,
  ...more,
});
const unchanged = read('mismatch', { verifyUnchanged: true });

interface Script {
  type?: { data: object } | { error: object };
  // The runner's final reads in order; the last one repeats.
  reads: object[];
  secure?: boolean;
  secret?: boolean;
  // Without one, the app has no connection when the Fill starts.
  app?: { client: unknown };
  fill?: () => Promise<ToolResult>;
}

async function fill(script: Script) {
  const secure = script.secure ?? false;
  const nodes = [
    { type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      type: 'android.widget.EditText',
      identifier: 'code',
      rect: { x: 20, y: 100, width: 320, height: 44 },
      ...(secure ? { secure } : {}),
    },
  ].map((node, index) => ({
    ...node,
    ref: `@e${index}`,
    index,
    depth: index,
    ...(index ? { parentIndex: 0 } : {}),
    enabled: true,
    hittable: true,
  })) as NativeNode[];
  updateRefMapFromFlat(nodes as never, { snapshotGeneration: 1, keyboardVisible: false });
  setActiveSessionInMemoryForTest({
    name: 'qa',
    platform: 'android',
    appId: 'qa.app',
    deviceId: 'qa-device',
  });
  _setAndroidRunnerStateForTest({
    schemaVersion: 1,
    hostPort: 12345,
    devicePort: 12345,
    pid: process.pid,
    deviceId: 'qa-device',
    bundleId: 'qa.app',
    startedAt: '',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  } as never);
  const sent: string[] = [];
  let reads = 0;
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1'],
      });
    const { command } = JSON.parse(String(init?.body));
    if (command === 'snapshot')
      return Response.json({
        ok: true,
        data: { nodes, snapshotGeneration: 2, keyboardVisible: false },
      });
    if (command === 'isWindowUpdating')
      return Response.json({ ok: true, data: { updating: false } });
    sent.push(command);
    if (command === 'verifyInput')
      return Response.json({
        ok: true,
        data: script.reads[Math.min(reads++, script.reads.length - 1)],
      });
    const reply = script.type ?? typed;
    return Response.json({ ok: !('error' in reply), ...reply });
  });
  const shown = join(
    nodes,
    [{ role: 'textinput', testID: 'code', capabilities: { press: false, fill: true } }],
    'app',
    { native: 'complete', react: 'complete' },
  );
  const f = walker(
    [shown],
    scriptedJudge(() => assert.fail('a quoted plan asks no model')),
  );
  const { act } = actAdapter();
  const handler = createDeviceFillHandler(() => (script.app?.client ?? null) as never);
  const privacy = new ObservedPrivacy();
  Object.assign(f.deps, {
    platform: 'android',
    privacy,
    fill: (ref, text, qaContext, privateValue, onPrivateInput, alwaysRetype) =>
      act(
        script.fill ??
          (() =>
            handler({ ref, text, qaContext, privateValue, onPrivateInput, alwaysRetype } as never)),
        false,
      ),
  } satisfies Partial<WalkerDeps>);
  const run = () =>
    runPlan(
      parsePlan(`1. Fill "code" with ${script.secret ? 'input CODE' : `"${VALUE}"`}`).blocks!,
      f.deps,
    );
  const ledger = script.secret
    ? await withInputs(new RunInputs({ CODE: VALUE }, ['CODE'], privacy, []), run)
    : await run();
  return {
    verdict: ledger.verdict,
    seen: renderReason(ledger.failure?.seen ?? '', (text) => text),
    reasons: ledger.steps.map((row) => row.reason ?? ''),
    outcomes: ledger.steps.map((row) => row.outcome),
    sent,
    kept: JSON.stringify({ ledger, rows: f.rows }),
  };
}

function failsOnceWith(result: Awaited<ReturnType<typeof fill>>, sentence: string) {
  assert.equal(result.verdict, 'FAIL', result.reasons.join('\n'));
  assert.deepEqual(result.outcomes, ['fail']);
  assert.equal(
    result.seen.split('; last observed on screen:')[0],
    `TEXT_ENTRY_UNVERIFIED: ${sentence}; the fill may have mutated the field; not retrying`,
  );
}

test('a refused text that no key can type fails at once and says the app did not keep it', async () => {
  const result = await fill({ type: refused('none'), reads: [unchanged] });
  failsOnceWith(result, UNCHANGED);
  assert.deepEqual(result.sent, ['type', 'verifyInput']);
});

for (const [name, last] of [
  ['masked', read('secure-masked')],
  ['not readable', read('unreadable', { verifyStable: false })],
] as const)
  test(`a refused text whose last read is ${name} keeps its one retry and never passes`, async () => {
    const result = await fill({
      type: refused('none'),
      reads: [last],
      secure: name === 'masked',
    });
    assert.equal(result.verdict, 'FAIL');
    assert.deepEqual(result.outcomes, ['retry', 'fail']);
    assert.equal(result.sent.filter((command) => command === 'type').length, 2);
  });

// The runner now finds the field again after such a refusal, so its masked read must not pass the step as unverified.
test('a password that was refused after the keys fails when its last read is masked', async () => {
  const result = await fill({
    type: refused('observed'),
    reads: [read('secure-masked')],
    secure: true,
  });
  assert.equal(result.verdict, 'FAIL', result.reasons.join('\n'));
  assert.deepEqual(result.sent, ['type', 'verifyInput']);
});

test('a password with the dots of the old one is set once and says what nobody can tell', async () => {
  const app = appClient([undefined]);
  const result = await fill({ type: refused('possible'), reads: [], secure: true, app });
  failsOnceWith(result, SAME_DOTS);
  assert.deepEqual(result.sent, ['type']);
  assert.equal(app.asked.length, 0);
});

test('an accepted password still passes as unverified', async () => {
  const result = await fill({ reads: [read('secure-masked')], secure: true });
  assert.equal(result.verdict, 'PASS');
  assert.match(
    result.reasons.join('\n'),
    /UNVERIFIED_FILL: the field's final value reads back masked/,
  );
});

test('a text that the silent app may still take back fails instead of passing as typed', async () => {
  const app = appClient([NO_REPLY]);
  const result = await fill({ reads: [read('exact')], app });
  failsOnceWith(result, NO_ANSWER);
  assert.deepEqual(result.sent, ['type', 'verifyInput']);
  assert.equal(app.asked.length, 1);
});

test('a connection that comes back is asked again before the last read', async () => {
  const kept = appClient([CLOSED, undefined], 1);
  const passes = await fill({ reads: [read('exact')], app: kept });
  assert.equal(passes.verdict, 'PASS', passes.reasons.join('\n'));
  assert.equal(passes.reasons.join('\n').includes('UNVERIFIED_FILL'), false);
  assert.equal(kept.asked.length, 2);
  const [first, second] = kept.asked.map(([, , limit]) => limit as number);
  assert.ok(second < first, `one limit for both questions: ${first}, then ${second}`);

  const refusing = appClient([CLOSED, undefined], 1);
  const untilItAnswers = {
    app: refusing,
    get reads() {
      return [refusing.answered ? unchanged : read('exact')];
    },
  };
  failsOnceWith(await fill(untilItAnswers), UNCHANGED);
  assert.equal(refusing.asked.length, 2);

  const silent = appClient([CLOSED, NO_REPLY], 1);
  failsOnceWith(await fill({ reads: [read('exact')], app: silent }), NO_ANSWER);
});

// The client's own check of a new link takes 1.5 s, and it counts the link as connected meanwhile. When the app is still
// busy, it gives the link up without failing the questions on it, and opens the next one 2 s later.
test('a text is kept when the app first answers on the second link after a drop', async (t) => {
  const metro = await startFakeCDP(0, {
    targets: [
      { id: 'page', title: 'qa.app', vm: 'Hermes', deviceName: 'Pixel 5', appId: 'qa.app' },
    ],
  });
  let dropped = false;
  let checks = 0;
  metro.setResponse('Runtime.evaluate', (params: unknown) => {
    const { expression } = params as { expression: string };
    if (expression === '0' && !dropped) {
      dropped = true;
      metro.disconnectAll();
      return UNANSWERED;
    }
    if (dropped && expression === '1+1') checks++;
    // The setup of a link watches for this request and would otherwise wait for it twice.
    if (expression.startsWith('void fetch('))
      metro.emitEvent('Network.requestWillBeSent', {
        requestId: `${checks}`,
        request: { url: '', method: 'GET' },
      });
    return dropped && checks < 2 ? UNANSWERED : { result: { type: 'boolean', value: true } };
  });
  const client = new CDPClient(metro.port);
  t.after(async () => {
    await client.disconnect();
    await metro.close();
  });
  await client.autoConnect(metro.port);
  const result = await fill({ reads: [read('exact')], app: { client } });
  assert.equal(result.verdict, 'PASS', result.reasons.join('\n'));
  assert.equal(result.reasons.join('\n').includes('UNVERIFIED_FILL'), false);
  assert.equal(checks, 2);
});

test('no question goes out on a link that the client still tries', async () => {
  const early = appClient([undefined], 0, undefined, 1).client as Pick<
    CDPClient,
    'evaluate' | 'reconnectState'
  >;
  assert.equal(early.reconnectState.active, true);
  await assert.rejects(early.evaluate('0'), NO_REPLY, 'the stand-in answers on a link still tried');

  const kept = appClient([undefined], 0, undefined, 1);
  const passes = await fill({ reads: [read('exact')], app: kept });
  assert.equal(passes.verdict, 'PASS', passes.reasons.join('\n'));
  assert.equal(kept.asked.length, 1);

  const refusing = appClient([undefined], 0, undefined, 1);
  const untilItAnswers = {
    app: refusing,
    get reads() {
      return [refusing.answered ? unchanged : read('exact')];
    },
  };
  failsOnceWith(await fill(untilItAnswers), UNCHANGED);
});

for (const [when, end, asked] of [
  ['while QaReN looks', (pass: () => void) => pass(), 0],
  ['right after the look', (pass: () => void) => queueMicrotask(pass), 1],
] as const)
  test(`a limit that ends ${when} at a ready link gives no question extra time`, async (t) => {
    const now = performance.now.bind(performance);
    let skipped = 0;
    t.mock.method(performance, 'now', () => now() + skipped);
    const app = appClient([undefined]);
    const client = Object.create(app.client, {
      reconnectState: {
        get: () => {
          end(() => (skipped += 20_000));
          return { active: false };
        },
      },
    });
    const result = await fill({ reads: [read('exact')], app: { client } });
    assert.equal(app.asked.length, asked);
    if (!asked) return failsOnceWith(result, CONNECTION_LOST);
    const limit = app.asked[0][2] as number;
    assert.ok(limit > 9_000, `asked with the ${limit} ms that were left at the look`);
  });

test('a connection that stays away fails the Fill and names itself', async (t) => {
  const warnings: string[] = [];
  const warned = (warning: Error) => warnings.push(warning.name);
  process.on('warning', warned);
  t.after(() => process.off('warning', warned));
  const now = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, 'now', () => now() + skipped);
  const app = appClient([CLOSED], Infinity, () => {
    skipped += 4_000;
  });
  const result = await fill({ reads: [read('exact')], app });
  failsOnceWith(result, CONNECTION_LOST);
  assert.deepEqual(result.sent, ['type', 'verifyInput']);
  assert.equal(app.asked.length, 1);
  // Node warns once about a timer with a negative time, which is a wait that began after the limit.
  assert.equal(warnings.includes('TimeoutNegativeWarning'), false);

  const again = await fill({ reads: [read('exact')], app: appClient([CLOSED], 1) });
  failsOnceWith(again, CONNECTION_LOST);
});

test('a connection that comes back after the limit is not asked again', async (t) => {
  const now = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, 'now', () => now() + skipped);
  // The limit runs out while QaReN sleeps between two looks; at the second one the connection is back.
  const app = appClient([CLOSED, undefined], 1, () => {
    setTimeout(() => (skipped += 20_000), 0);
  });
  failsOnceWith(await fill({ reads: [read('exact')], app }), CONNECTION_LOST);
  assert.equal(app.asked.length, 1);
});

test('an accepted password still passes as unverified when the app is silent', async () => {
  const result = await fill({
    reads: [read('secure-masked')],
    secure: true,
    app: appClient([NO_REPLY]),
  });
  assert.equal(result.verdict, 'PASS', result.reasons.join('\n'));
  assert.match(result.reasons.join('\n'), /UNVERIFIED_FILL/);
});

test('a refused password from a SECRET input fails with the full sentence and without its value', async () => {
  const result = await fill({ reads: [unchanged], secure: true, secret: true });
  failsOnceWith(result, UNCHANGED);
  assert.equal(result.kept.includes(VALUE), false);
});

for (const [cause, sentence] of [
  ['unchanged', UNCHANGED],
  ['no-answer', NO_ANSWER],
  ['same-dots', SAME_DOTS],
  ['connection-lost', CONNECTION_LOST],
  ['another word', '[private output withheld]'],
  ['toString', '[private output withheld]'],
])
  test(`with a SECRET input the cause "${cause}" shows only its own fixed sentence`, async () => {
    const result = await fill({
      reads: [],
      secret: true,
      fill: async () =>
        failResult(`the handler quotes ${VALUE}`, 'TEXT_ENTRY_UNVERIFIED', {
          mutation: 'observed',
          fillCause: cause,
        }),
    });
    failsOnceWith(result, sentence);
    assert.equal(result.kept.includes(VALUE), false);
  });

for (const [given, secret, listed, cause, shown] of [
  ['a SECRET input and a private list', true, true, 'unchanged', UNCHANGED],
  ['a SECRET input and a private list', true, true, 'no-answer', NO_ANSWER],
  ['a SECRET input and a private list', true, true, 'same-dots', SAME_DOTS],
  ['a SECRET input and a private list', true, true, 'connection-lost', CONNECTION_LOST],
  ['a SECRET input and a private list', true, true, 'another word', '[private output withheld]'],
  ['a SECRET input and a private list', true, true, undefined, '[private output withheld]'],
  ['only a private list', false, true, 'unchanged', 'the handler quotes •••'],
  ['only a private list', false, true, undefined, 'the handler quotes •••'],
  ['neither of them', false, false, undefined, 'the handler quotes Robin'],
] as const)
  test(`with ${given}, a failure with ${cause ?? 'no'} cause reads "${shown}"`, () => {
    const privacy = new ObservedPrivacy();
    if (listed) privacy.listTexts(['Robin']);
    const inputs = secret
      ? new RunInputs({ CODE: VALUE }, ['CODE'], privacy)
      : new RunInputs({}, [], privacy);
    const error = new HandlerError('TEXT_ENTRY_UNVERIFIED', 'the handler quotes Robin', {
      fillCause: cause,
    });
    assert.deepEqual(
      withInputs(inputs, () => describeError(error)),
      { code: 'TEXT_ENTRY_UNVERIFIED', message: shown },
    );
  });

test('one run with a SECRET input names a refused Fill and a refused iOS Tap and withholds any other error', () => {
  const inputs = new RunInputs({ CODE: VALUE }, ['CODE'], new ObservedPrivacy());
  const shown = (code: string, message: string, meta?: Record<string, unknown>) =>
    withInputs(inputs, () => describeError(new HandlerError(code, message, meta))).message;
  assert.deepEqual(
    [
      shown('TEXT_ENTRY_UNVERIFIED', `the handler quotes ${VALUE}`, { fillCause: 'unchanged' }),
      shown('LIVE_HIT_UNPROVEN', `LIVE_HIT_UNPROVEN: deadline; near ${VALUE}`),
      shown('TEXT_ENTRY_UNVERIFIED', `the handler quotes ${VALUE}`),
    ],
    [UNCHANGED, 'deadline; [private output withheld]', '[private output withheld]'],
  );
});
