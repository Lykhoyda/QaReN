import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { prepareTarget } from '../../../dist/qa/resolve.js';
import { isPossibleInput } from '../../../dist/qa/privacy.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  classifyAndroidHealth,
  runAndroid,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import {
  clearRefMap,
  getScreenPointScale,
  getStatusBarBottom,
} from '../../../dist/fast-runner-ref-map.js';
import { buildDirectionalScrollCliArgs } from '../../../dist/handlers/device-interact.js';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QA_READ_ONLY_CAPABILITY } from '../../../dist/runners/qa-native-policy.js';
import { parseEnvelope } from '../../helpers/result-helpers.js';
import { choice, scriptedJudge, walker } from './judgment-fixtures.ts';
import { androidPresenceCapture } from './platform-presence-fixtures.ts';

const admitRunner = () =>
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: 'test-emulator',
    bundleId: 'com.test',
    startedAt: 'now',
  });
beforeEach(admitRunner);
afterEach(() => {
  _setFetchForTest(globalThis.fetch);
  _setAndroidRunnerStateForTest(null);
  clearRefMap();
});

type Fixture = ReturnType<typeof androidPresenceCapture>;

// The Android runner's wire through the real client mapper and capture, as the walk reads it.
function capturing(
  fixture: () => Fixture,
  capabilities: string[] = [],
  requests: Record<string, unknown>[] = [],
) {
  return async (options?: { platformPresence?: boolean }) => {
    const { data, hostEvidence } = fixture();
    _setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health'))
        return Response.json({
          ok: true,
          protocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerVersion: getPluginVersion(),
          commands: REQUIRED_ANDROID_COMMANDS,
          capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY, ...capabilities],
        });
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      assert.equal(body.command, 'snapshot');
      return Response.json({ ok: true, data });
    });
    return captureScreen({
      appId: 'com.test',
      requirePrivateInputs: true,
      platformPresence: options?.platformPresence,
      now: () => 0,
      native: async (presenceBudgetMs) => {
        const result = parseEnvelope(
          await runAndroid({
            command: 'snapshot',
            deviceId: 'test-emulator',
            bundleId: 'com.test',
            qaReadOnly: true,
            ...(options?.platformPresence ? { platformPresence: true, presenceBudgetMs } : {}),
          }),
        );
        assert.equal(result.ok, true, JSON.stringify(result));
        return { ...result.data, snapshotVerdict: result.meta.snapshotVerdict };
      },
      react: async () => ({
        interactive: [],
        verdict: { state: 'ok', path: 'interactive', complete: true },
        hostEvidence,
      }),
    });
  };
}

// The strict cover rule: transparent full-screen chrome drawn above React content leaves controls not-hittable.
function coveredByChrome() {
  const fixture = androidPresenceCapture();
  for (const node of fixture.data.nodes.slice(2))
    node.presence = {
      ...node.presence,
      status: 'unknown',
      unknownReason: 'not-hittable',
    } as typeof node.presence;
  for (const node of fixture.data.nodes)
    delete (node.presence as { observedUptimeMs?: number }).observedUptimeMs;
  return fixture;
}

const judge = () =>
  scriptedJudge((q) =>
    Object.fromEntries(Object.entries(q).map(([key, question]) => [key, choice(question)])),
  );
const proseCheckJudge = () =>
  scriptedJudge((questions, _index, state) => {
    assert.deepEqual(Object.keys(questions), ['check_1']);
    assert.equal(questions.check_1.type, 'noul');
    assert.match(JSON.stringify(state), /Open Pager QA/);
    return { check_1: { type: 'noul', noul: 0.95 } };
  });

function descendantContainer() {
  const fixture = androidPresenceCapture();
  const container = fixture.data.nodes[2];
  container.type = 'android.widget.ScrollView';
  container.presence.labelSource = 'descendant';
  fixture.data.nodes[3].identifier = '';
  fixture.data.nodes.splice(4);
  fixture.hostEvidence.hosts.splice(0);
  fixture.hostEvidence.typography.nodes.splice(0);
  return fixture;
}

function capturingModes(fixture: () => Fixture) {
  return async (options?: { platformPresence?: boolean }) => {
    const snapshot = structuredClone(fixture());
    if (!options?.platformPresence) Reflect.deleteProperty(snapshot.data, 'presenceCapture');
    return capturing(() => snapshot)(options);
  };
}

test('Android projects a blank descendant-labelled container through the runner wire and selects its card', async () => {
  const fixture = descendantContainer();
  assert.equal(fixture.data.nodes[2].label, '');
  const screen = await capturing(() => fixture)({ platformPresence: true });
  assert.equal(screen.elements[2].label, 'Open Pager QA');
  assert.equal(screen.elements[2].semantic?.nativePresence?.labelSource, 'descendant');
  const result = prepareTarget(
    { kind: 'press', target: { phrase: 'Open Pager QA', quoted: 'Open Pager QA' } },
    screen,
  );
  assert.ok('ref' in result, JSON.stringify(result));
  assert.equal(result.ref, '@e3');
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted press must be model-free')),
  );
  f.deps.captureScreen = capturing(() => fixture);
  assert.equal(
    (await runPlan(parsePlan('1. Tap "Open Pager QA"').blocks!, f.deps)).verdict,
    'PASS',
  );
  assert.deepEqual(f.actions, ['press @e3']);
});

for (const changed of [false, true]) {
  test(`Android provenance readback ${changed ? 'proves changed content' : 'rejects a projection-only change'}`, async () => {
    const fixture = descendantContainer();
    fixture.data.nodes[3].type = 'android.view.ViewGroup';
    fixture.data.nodes[3].label = 'Add coverage, Details';
    const read = capturingModes(() => fixture);
    assert.equal((await read()).elements[2].label, undefined);
    assert.equal(
      (await read({ platformPresence: true })).elements[2].label,
      'Add coverage, Details',
    );
    const f = walker(
      [],
      scriptedJudge(() => assert.fail('quoted press must be model-free')),
    );
    const modes: boolean[] = [];
    const guardModes: boolean[] = [];
    f.deps.captureScreen = (options) => {
      const reads = options?.pressGuardRead ? guardModes : modes;
      reads.push(options?.platformPresence === true);
      return read(options);
    };
    f.deps.press = async (ref) => {
      f.actions.push(`press ${ref}`);
      if (changed) fixture.data.nodes[3].label = 'Home';
      return { ok: true, proven: false };
    };
    const result = await runPlan(parsePlan('1. Tap "Add coverage"').blocks!, f.deps);
    assert.equal(result.verdict, changed ? 'PASS' : 'FAIL', JSON.stringify(result));
    assert.deepEqual(modes, [false, true, false]);
    assert.deepEqual(f.actions, ['press @e3']);
    assert.deepEqual(
      result.steps.map((row) => row.outcome),
      changed ? ['pass'] : ['fail'],
    );
    if (changed) assert.deepEqual(guardModes, []);
    else assert.ok(guardModes.length > 0 && guardModes.every((presence) => !presence));
  });
}

test('Android alert dismissal cannot count a descendant projection change as a callback effect', async () => {
  const fixture = descendantContainer();
  fixture.data.nodes[3].label = 'Coverage';
  const alert = structuredClone(fixture.data.nodes[2]);
  Object.assign(alert, { index: 4, type: 'Alert', label: 'Confirm coverage' });
  alert.presence.nodeIndex = 4;
  alert.presence.labelSource = 'direct';
  const container = structuredClone(fixture.data.nodes[2]);
  Object.assign(container, {
    index: 5,
    parentIndex: 4,
    depth: 3,
    rect: { x: 0, y: 800, width: 1080, height: 800 },
  });
  container.presence.nodeIndex = 5;
  const card = structuredClone(fixture.data.nodes[3]);
  Object.assign(card, {
    index: 6,
    parentIndex: 5,
    depth: 4,
    type: 'android.view.ViewGroup',
    label: 'Add coverage, Details',
    rect: { x: 42, y: 1000, width: 1008, height: 105 },
  });
  card.presence.nodeIndex = 6;
  fixture.data.nodes.push(alert, container, card);
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted alert press must be model-free')),
  );
  const read = capturingModes(() => fixture);
  const modes: boolean[] = [];
  f.deps.captureScreen = (options) => {
    modes.push(options?.platformPresence === true);
    return read(options);
  };
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    fixture.data.nodes.splice(4);
    return { ok: true, proven: false };
  };
  const result = await runPlan(parsePlan('1. Tap "Add coverage"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(f.actions, ['press @e6']);
  assert.equal(result.steps[0].unverifiedPress, true);
  assert.match(result.steps[0].reason ?? '', /UNVERIFIED_PRESS: .*nothing behind it changed/);
  assert.deepEqual(modes, [false, true, false]);
});

// The comparison that ignores Android's text handles also judges alert presses.
test('Android alert dismissal cannot count a vanished text handle as a callback effect', async () => {
  const fixture = androidPresenceCapture();
  const { nodes } = fixture.data;
  const add = (parentIndex: number, fields: Record<string, unknown>) => {
    const index = nodes.length;
    const node = { ...structuredClone(nodes[4]), index, parentIndex, ...fields };
    node.depth = nodes[parentIndex].depth + 1;
    node.presence.nodeIndex = index;
    nodes.push(node);
    return index;
  };
  const alert = add(2, { type: 'Alert', label: 'Discard the note?' });
  add(alert, { type: 'android.widget.Button', label: 'Discard' });
  add(1, {
    type: 'android.view.View',
    label: '',
    identifier: 'insertion_handle',
    textHandle: true,
    rect: { x: 60, y: 1360, width: 60, height: 60 },
  });
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('quoted alert press must be model-free')),
  );
  f.deps.captureScreen = capturingModes(() => fixture);
  f.deps.press = async () => {
    nodes.splice(alert);
    return { ok: true, proven: false };
  };
  const result = await runPlan(parsePlan('1. Tap "Discard"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(result.steps[0].unverifiedPress, true);
});

test('Android retains ambiguity between real siblings under a derived container label', async () => {
  const fixture = descendantContainer();
  const sibling = structuredClone(fixture.data.nodes[3]);
  sibling.index = 4;
  sibling.rect.y = 400;
  sibling.presence.nodeIndex = 4;
  fixture.data.nodes.push(sibling);
  const screen = await capturing(() => fixture)({ platformPresence: true });
  assert.equal(screen.elements[2].label, 'Open Pager QA, Open Pager QA');
  const result = prepareTarget(
    { kind: 'press', target: { phrase: 'Open Pager QA', quoted: 'Open Pager QA' } },
    screen,
  );
  assert.ok('refuse' in result && result.refuse === 'TARGET_AMBIGUOUS', JSON.stringify(result));
});

test('Android carries descendant labels through nested blank containers to the hittable card', async () => {
  const fixture = descendantContainer();
  const card = fixture.data.nodes[3];
  const text = structuredClone(card);
  text.index = 4;
  text.parentIndex = 3;
  text.depth = 4;
  text.type = 'android.widget.TextView';
  text.presence.nodeIndex = 4;
  fixture.data.nodes.push(text);
  card.type = 'android.view.ViewGroup';
  card.label = '';
  card.presence.labelSource = 'descendant';
  const screen = await capturing(() => fixture)({ platformPresence: true });
  assert.equal(screen.elements[2].label, 'Open Pager QA');
  assert.equal(screen.elements[3].label, 'Open Pager QA');
  const result = prepareTarget(
    { kind: 'press', target: { phrase: 'Open Pager QA', quoted: 'Open Pager QA' } },
    screen,
  );
  assert.ok('ref' in result, JSON.stringify(result));
  assert.equal(result.ref, '@e3');
});

test('Android does not reclassify a container with its own label as descendant-labelled', async () => {
  const fixture = descendantContainer();
  fixture.data.nodes[2].label = 'Open Pager QA';
  fixture.data.nodes[2].presence.labelSource = 'direct';
  const screen = await capturing(() => fixture)({ platformPresence: true });
  const result = prepareTarget(
    { kind: 'press', target: { phrase: 'Open Pager QA', quoted: 'Open Pager QA' } },
    screen,
  );
  assert.equal(screen.elements[2].semantic?.nativePresence?.labelSource, 'direct');
  assert.equal(screen.elements[2].label, 'Open Pager QA');
  assert.ok('refuse' in result && result.refuse === 'TARGET_AMBIGUOUS', JSON.stringify(result));
});

for (const excluded of [
  'input',
  'secure',
  'disabled',
  'unobserved',
  'offscreen',
  'oversized',
] as const) {
  test(`Android descendant label projection excludes ${excluded} content`, async () => {
    const fixture = descendantContainer();
    const child = fixture.data.nodes[3];
    if (excluded === 'input') {
      child.type = 'android.widget.EditText';
      child.presence.labelSource = 'value';
    }
    if (excluded === 'secure') Reflect.set(child, 'secure', true);
    if (excluded === 'disabled') child.enabled = false;
    if (excluded === 'unobserved' || excluded === 'offscreen') {
      child.presence.status = 'unknown';
      Reflect.deleteProperty(child.presence, 'observedUptimeMs');
    }
    if (excluded === 'offscreen') child.visibleToUser = false;
    if (excluded === 'oversized') child.label = 'x'.repeat(4097);
    const screen = await capturing(() => fixture)({ platformPresence: true });
    assert.equal(screen.elements[2].label, undefined);
  });
}

test('Android descendant projection excludes a React-designated input exposed as a native container', async () => {
  const fixture = descendantContainer();
  fixture.data.nodes[3].type = 'android.view.ViewGroup';
  fixture.data.nodes[3].identifier = 'field';
  const original = androidPresenceCapture();
  const host = original.hostEvidence.hosts[1];
  host.testID = 'field';
  Object.assign(host.capabilities, { fill: true });
  fixture.hostEvidence.hosts.push(host);
  fixture.hostEvidence.typography.nodes.push({
    ...original.hostEvidence.typography.nodes[1],
    hostIndex: 0,
    parentHostIndex: null,
    hostType: 'AndroidTextInput',
  });
  const screen = await capturing(() => fixture)({ platformPresence: true });
  assert.equal(isPossibleInput(screen.elements[3]), true);
  assert.equal(screen.elements[2].label, undefined);
});

test('Android bounds the complete derived label without emitting a truncated prefix', async () => {
  const fixture = descendantContainer();
  fixture.data.nodes[3].label = 'a'.repeat(2048);
  const sibling = structuredClone(fixture.data.nodes[3]);
  sibling.index = 4;
  sibling.presence.nodeIndex = 4;
  sibling.rect.y = 400;
  sibling.label = 'b'.repeat(2048);
  fixture.data.nodes.push(sibling);
  const screen = await capturing(() => fixture)({ platformPresence: true });
  assert.equal(screen.elements[2].label, undefined);
});

test('the Android capture retains its point scale for scroll gesture insets', async () => {
  const fixture = androidPresenceCapture();
  Reflect.deleteProperty(fixture.data, 'pointScale');
  await capturing(() => fixture)({ platformPresence: true });
  assert.equal(getScreenPointScale(), fixture.data.presenceCapture.pointScale);
  clearRefMap();
  assert.equal(getScreenPointScale(), 1);
});

test('the status bar the Android runner reports reaches the screen and the scroll', async () => {
  const read = async (statusBarBottom: unknown) => {
    const fixture = androidPresenceCapture();
    Object.assign(fixture.data, { statusBarBottom });
    return capturing(() => fixture)({ platformPresence: true });
  };
  assert.equal((await read(142)).statusBarBottom, 142);
  assert.equal(getStatusBarBottom(), 142);
  for (const unusable of [undefined, null, 0, -1, '142']) {
    assert.equal((await read(unusable)).statusBarBottom, undefined, String(unusable));
    assert.equal(getStatusBarBottom(), undefined, String(unusable));
  }
  await read(142);
  clearRefMap();
  assert.equal(getStatusBarBottom(), undefined);
});

for (const platformPresence of [false, true]) {
  test(`Android snapshot density keeps scroll endpoints 48 dp from window edges with presence=${platformPresence}`, async () => {
    const fixture = androidPresenceCapture();
    if (!platformPresence) {
      Reflect.deleteProperty(fixture.data, 'presenceCapture');
      for (const node of fixture.data.nodes) Reflect.deleteProperty(node, 'presence');
    }
    await capturing(() => fixture)({ platformPresence });
    setActiveSessionInMemoryForTest({
      name: 'test-scroll-density',
      platform: 'android',
      deviceId: 'test-emulator',
      openedAt: '2026-10-19T00:00:00.000Z',
    });
    try {
      assert.equal(getScreenPointScale(), fixture.data.pointScale);
      const within = fixture.data.nodes[0].rect;
      const inset = 48 * fixture.data.pointScale;
      for (const direction of ['up', 'down'] as const) {
        const [, , y1, , y2] = buildDirectionalScrollCliArgs(
          direction,
          0.6,
          undefined,
          undefined,
          within,
        ).map(Number);
        for (const y of [y1, y2]) {
          assert.ok(y >= inset, `${y} < ${inset}`);
          assert.ok(y <= within.height - inset, `${y} > ${within.height - inset}`);
        }
      }
    } finally {
      resetActiveSessionInMemoryForTest();
    }
  });
}

test('an Android phrase tap on a visible unique control refuses with the presence gap and presses nothing', async () => {
  const requests: Record<string, unknown>[] = [];
  const j = judge();
  const f = walker([], j);
  f.deps.captureScreen = capturing(coveredByChrome, undefined, requests);
  const result = await runPlan(parsePlan('1. Tap the Open Pager QA button').blocks!, f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'SCREEN_EVIDENCE_INCOMPLETE');
  // The real Test App's Home refuses with this gap: its hosts cannot anchor to not-hittable nodes.
  assert.match(
    result.failure?.seen ?? '',
    /SCREEN_EVIDENCE_INCOMPLETE: an observation has unknown press capability \(.*interactive React hosts? unassociated\)/,
  );
  assert.doesNotMatch(result.failure?.seen ?? '', /NATIVE_PRESENCE_UNUSABLE/);
  assert.deepEqual(f.actions, []);
  assert.equal(j.requests.length, 0);
  assert.equal(requests[0].platformPresence, true);
  assert.equal(requests[0].presenceBudgetMs, 20_000);
});

test('an Android phrase tap resolves when both the native rule and the React hit test reach the control', async () => {
  const j = judge();
  const f = walker([], j);
  f.deps.captureScreen = capturing(androidPresenceCapture);
  const result = await runPlan(parsePlan('1. Tap the Open Pager QA button').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', result.failure?.seen);
  assert.deepEqual(f.actions, ['press @e3']);
  assert.equal(j.requests.length, 1);
});

// A transparent full-screen React view drawn above the button with the default pointerEvents (auto):
// the runner sees no clickable cover, but React Native gives the touch to the overlay.
function underReactOverlay(pointerEvents?: 'none') {
  const fixture = androidPresenceCapture();
  fixture.hostEvidence.hosts.push({
    role: null,
    roleSource: 'none',
    capabilities: {},
    order: 1,
    ...(pointerEvents ? { pointerEvents } : {}),
  } as (typeof fixture.hostEvidence.hosts)[number]);
  fixture.hostEvidence.typography.nodes.push({
    hostIndex: 3,
    parentHostIndex: 0,
    rootIndex: 0,
    hostType: 'RCTView',
    rect: fixture.hostEvidence.typography.nodes[0].rect,
    text: { kind: 'none' },
  } as (typeof fixture.hostEvidence.typography.nodes)[number]);
  return fixture;
}

test('an Android phrase tap on a control a React overlay covers refuses and presses nothing', async () => {
  const f = walker([], judge());
  f.deps.captureScreen = capturing(() => underReactOverlay());
  const result = await runPlan(parsePlan('1. Tap the Open Pager QA button').blocks!, f.deps);
  assert.notEqual(result.verdict, 'PASS');
  // The covered button keeps its identity but offers no press: nothing is left to choose from.
  assert.match(
    result.failure?.seen ?? '',
    /^TARGET_NOT_FOUND: the screen has no eligible candidates/,
  );
  assert.deepEqual(f.actions, []);
  const passThrough = walker([], judge());
  passThrough.deps.captureScreen = capturing(() => underReactOverlay('none'));
  const through = await runPlan(
    parsePlan('1. Tap the Open Pager QA button').blocks!,
    passThrough.deps,
  );
  assert.equal(through.verdict, 'PASS', through.failure?.seen);
  assert.deepEqual(passThrough.actions, ['press @e3']);
});

test('an incomplete or stale Android capture is unusable before any action', async () => {
  for (const spoil of [
    (f: Fixture) => void (f.data.presenceCapture.complete = false),
    (f: Fixture) => void (f.data.presenceCapture.generation = 3),
    (f: Fixture) => void (f.data.nodes[3].presence.generation = 3),
  ]) {
    const f = walker([], judge());
    f.deps.captureScreen = capturing(() => {
      const fixture = androidPresenceCapture();
      spoil(fixture);
      return fixture;
    });
    const result = await runPlan(parsePlan('1. Tap the Open Pager QA button').blocks!, f.deps);
    assert.notEqual(result.verdict, 'PASS');
    assert.match(result.failure?.seen ?? '', /NATIVE_PRESENCE_UNUSABLE/);
    assert.deepEqual(f.actions, []);
  }
});

// AI-859: the runner's raw presence replies, as each classification sends them on the wire.
type Reply = Record<string, unknown>;
const failure = (phase: string, reason: string) => ({
  diagnostics: { failure: { phase, reason } },
});

function failedPresence(phase: string, reason: string, generation = 3): Reply {
  const { data } = androidPresenceCapture();
  return {
    ...data,
    nodes: data.nodes.map((node) => ({
      ...node,
      ...(node.label === 'Open Pager QA' ? { label: 'Close Pager QA' } : {}),
      presence: { ...node.presence, generation, status: 'unknown', observedUptimeMs: undefined },
    })),
    snapshotGeneration: generation,
    presenceCapture: {
      ...data.presenceCapture,
      generation,
      complete: false,
      ...failure(phase, reason),
    },
  };
}

// A sampled tree the pass could not certify keeps its first-pass nodes but no keyboard state.
function uncertifiedRetained(phase: string, reason: string, generation = 3): Reply {
  const reply: Reply = {
    ...failedPresence(phase, reason, generation),
    requiresFreshGeneration: true,
  };
  delete reply.keyboardVisible;
  return reply;
}

// A confirmed contradiction withholds the whole first tree and counts no drop for it.
function contradictedWithheld(phase: string, reason: string, generation = 3): Reply {
  return { ...uncertifiedRetained(phase, reason, generation), nodes: [] };
}

const stable = (): Reply => ({ ...androidPresenceCapture().data });

const uncertifiedCauses = [
  ['an index-only shift', 'revalidation', 'enumeration-changed'],
  ['second-pass allowance exhaustion', 'revalidation', 'enumeration-changed'],
  ['a partial second read', 'revalidation', 'enumeration-changed'],
  ['an unanswered refresh or parent', 'observation', 'read-unavailable'],
] as const;
const contradictions = [
  ['one clock tick', 'observation', 'read-unavailable'],
  ['a parent swap', 'observation', 'read-unavailable'],
  ['a remount', 'revalidation', 'enumeration-changed'],
  ['a confirmed window loss', 'final-eligibility', 'ineligible'],
] as const;
const presenceSteps = [
  ['an unquoted action', '1. Tap the Open Pager QA button', 'press', ['press @e3']],
  ['a non-wait prose Check', '✓ The Open Pager QA button is visible', 'check', []],
] as const;

// Each presence read takes the next reply, applying the budget it was sent; the last one repeats.
function capturingReplies(replies: Array<() => Record<string, unknown>>, reads: { count: number }) {
  return async (options?: { platformPresence?: boolean }) => {
    assert.equal(options?.platformPresence, true);
    _setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health'))
        return Response.json({
          ok: true,
          protocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerVersion: getPluginVersion(),
          commands: REQUIRED_ANDROID_COMMANDS,
          capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY],
        });
      const data = replies[Math.min(reads.count, replies.length - 1)]();
      reads.count += 1;
      const { command, platformPresence, presenceBudgetMs } = JSON.parse(String(init?.body));
      assert.equal(command, 'snapshot');
      assert.equal(platformPresence, true);
      data.presenceCapture = {
        ...(data.presenceCapture as object),
        appliedBudgetMs: presenceBudgetMs,
      };
      return Response.json({ ok: true, data });
    });
    let clock = 0;
    return captureScreen({
      appId: 'com.test',
      requirePrivateInputs: true,
      platformPresence: true,
      now: () => (clock += 1_000),
      native: async (presenceBudgetMs) => {
        const result = parseEnvelope(
          await runAndroid({
            command: 'snapshot',
            deviceId: 'test-emulator',
            bundleId: 'com.test',
            qaReadOnly: true,
            platformPresence: true,
            presenceBudgetMs,
          }),
        );
        assert.equal(result.ok, true, JSON.stringify(result));
        return { ...result.data, snapshotVerdict: result.meta.snapshotVerdict };
      },
      react: async () => ({
        interactive: [],
        verdict: { state: 'ok', path: 'interactive', complete: true },
        hostEvidence: androidPresenceCapture().hostEvidence,
      }),
    });
  };
}

for (const [step, plan, kind, actions] of presenceSteps) {
  const stepJudge = kind === 'check' ? proseCheckJudge : judge;
  const parsePresencePlan = () => {
    const { blocks } = parsePlan(plan);
    assert.ok(blocks);
    const item = blocks[0].items[0];
    assert.equal(item.kind, kind);
    if (item.kind === 'check') assert.equal(item.literal, false);
    return blocks;
  };
  test(`${step} is satisfied only by the stable generation after an uncertified or contradicted one`, async () => {
    for (const [cause, phase, reason] of [...uncertifiedCauses, ...contradictions]) {
      admitRunner();
      const reads = { count: 0 };
      const j = stepJudge();
      const f = walker([], j);
      const stale = uncertifiedCauses.some(([name]) => name === cause)
        ? uncertifiedRetained(phase, reason)
        : contradictedWithheld(phase, reason);
      f.deps.captureScreen = capturingReplies([() => stale, stable], reads);
      const result = await runPlan(parsePresencePlan(), f.deps);
      assert.equal(result.verdict, 'PASS', `${cause}: ${result.failure?.seen}`);
      assert.ok(reads.count >= 2, `${cause}: presence reads ${reads.count}`);
      assert.deepEqual(f.actions, actions, cause);
      assert.equal(j.requests.length, 1, cause);
      assert.doesNotMatch(JSON.stringify(j.requests), /Close Pager QA/, cause);
    }
  });

  test(`${step} never lets a perpetually uncertified generation act or count as evidence`, async () => {
    for (const reply of [
      () => uncertifiedRetained('revalidation', 'enumeration-changed'),
      () => contradictedWithheld('observation', 'read-unavailable'),
    ]) {
      admitRunner();
      const reads = { count: 0 };
      const j = stepJudge();
      const f = walker([], j);
      f.deps.captureScreen = capturingReplies([reply], reads);
      const result = await runPlan(parsePresencePlan(), f.deps);
      assert.equal(result.verdict, 'REFUSED', result.failure?.seen);
      assert.equal((result as { code?: string }).code, 'NATIVE_SNAPSHOT_INCOMPLETE');
      assert.ok(reads.count >= 2, `presence reads: ${reads.count}`);
      assert.deepEqual(f.actions, []);
      assert.equal(j.requests.length, 0);
    }
  });

  test(`${step} keeps genuine losses, late replies and unsampled turnover on their existing paths`, async () => {
    const cases: Array<[string, Reply[], RegExp]> = [
      [
        'zero sampled leaves with a modal or foreground turnover',
        [failedPresence('final-eligibility', 'ineligible'), stable()],
        /NATIVE_PRESENCE_UNUSABLE/,
      ],
      [
        'a true initial drop',
        [
          {
            ...failedPresence('initial-eligibility', 'ineligible'),
            nodes: failedPresence('initial-eligibility', 'ineligible').nodes.slice(0, 4),
            normalizationDroppedNodes: 1,
          },
          stable(),
        ],
        /NATIVE_SNAPSHOT_INCOMPLETE/,
      ],
      [
        'a truncated initial read',
        [{ ...failedPresence('initial-eligibility', 'ineligible'), truncated: true }, stable()],
        /NATIVE_SNAPSHOT_INCOMPLETE/,
      ],
      [
        'a late reply behind a newer generation',
        [contradictedWithheld('observation', 'read-unavailable', 5), stable()],
        /NATIVE_CAPTURE_UNAVAILABLE/,
      ],
    ];
    for (const [cause, replies, seen] of cases) {
      admitRunner();
      const reads = { count: 0 };
      const j = stepJudge();
      const f = walker([], j);
      f.deps.captureScreen = capturingReplies(
        replies.map((reply) => () => structuredClone(reply)),
        reads,
      );
      const result = await runPlan(parsePresencePlan(), f.deps);
      assert.notEqual(result.verdict, 'PASS', cause);
      assert.match(`${(result as { code?: string }).code} ${result.failure?.seen}`, seen, cause);
      assert.equal(reads.count, cause.startsWith('a late reply') ? 2 : 1, cause);
      assert.deepEqual(f.actions, [], cause);
      assert.equal(j.requests.length, 0, cause);
    }
  });
}

test('a runner without the presence pass serves no QA read and is sent no snapshot', async () => {
  await assert.rejects(runAndroidPresence([]), /ACTION_CONTEXT_CHANGED/);
});

test('a runner advertising only the earlier presence rule is stale: no QA read, no snapshot', async () => {
  // A11Y_PRESENCE_V1 counted any visible view above a control as a cover; the core's React hit test
  // pairs only with the tighter V2 rule, so the earlier runner is rebuilt rather than paired.
  await assert.rejects(runAndroidPresence(['A11Y_PRESENCE_V1']), /ACTION_CONTEXT_CHANGED/);
  const health = {
    protocolVersion: RUNNER_PROTOCOL_VERSION,
    commands: [...REQUIRED_ANDROID_COMMANDS],
    capabilities: [
      ...REQUIRED_ANDROID_FEATURES.filter((f) => f !== 'A11Y_PRESENCE_V2'),
      'A11Y_PRESENCE_V1',
    ],
  };
  assert.deepEqual(classifyAndroidHealth(health), {
    compatible: false,
    reason: 'missing-features',
    missing: ['A11Y_PRESENCE_V2'],
  });
});

test('a unique quoted Android press uses ordinary capture and retains literal targeting', async () => {
  const requests: Record<string, unknown>[] = [];
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('literal plans must not call Jev')),
  );
  f.deps.captureScreen = capturing(coveredByChrome, undefined, requests);
  const result = await runPlan(parsePlan('1. Tap "home-pager-qa-btn"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS', result.failure?.seen);
  assert.deepEqual(f.actions, ['press @e3']);
  assert.equal(requests[0].platformPresence, undefined);
  assert.ok(requests.every((request) => request.platformPresence !== true));
});

async function runAndroidPresence(capabilities: string[]) {
  const sent: string[] = [];
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [
          ...REQUIRED_ANDROID_FEATURES.filter((f) => !f.startsWith('A11Y_PRESENCE_')),
          QA_READ_ONLY_CAPABILITY,
          ...capabilities,
        ],
      });
    sent.push(JSON.parse(String(init?.body)).command);
    return Response.json({ ok: true, data: androidPresenceCapture().data });
  });
  try {
    return parseEnvelope(
      await runAndroid({
        command: 'snapshot',
        deviceId: 'test-emulator',
        bundleId: 'com.test',
        qaReadOnly: true,
        platformPresence: true,
        presenceBudgetMs: 20_000,
      }),
    );
  } finally {
    assert.deepEqual(sent, []);
  }
}
