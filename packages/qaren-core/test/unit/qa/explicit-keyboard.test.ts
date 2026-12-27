import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { NativeCaptureError, captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan, parseStep, preparePlan, readPreparedPlan } from '../../../dist/qa/plan.js';
import { loginBlock, runPlan, type BlockStore } from '../../../dist/qa/walker.js';
import {
  loginStepsAllowed,
  readBlock,
  serializeBlock,
  storedFits,
} from '../../../dist/qa/blocks.js';
import { HideEvidence, HideTransitionError } from '../../../dist/domain/keyboard-hide.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { androidAppProcessId } from '../../../dist/handlers/device-session.js';
import {
  admitPlannedKeyboardHide,
  androidKeyboardHideAdapter,
  planHasKeyboardHide,
} from '../../../dist/qa/keyboard-hide-session.js';
import {
  runAndroid,
  withSingleNativeRead,
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  admitAndroidKeyboard,
  androidKeyboardState,
  decodeKeyboardRefusal,
  decodeKeyboardSuccess,
} from '../../../dist/runners/qaren-android-runner-client.js';
import { isMutatingCommand } from '../../../dist/runners/transport-recovery.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import { QA_READ_ONLY_CAPABILITY } from '../../../dist/runners/qa-native-policy.js';
import { typedBoolean } from '../../../dist/cdp-client.js';
import { cleanDiagnostic } from '../../../dist/qa/diagnostics.js';
import { ReactCaptureIncomplete } from '../../../dist/qa/private-input.js';
import { runKeyboardHideLine } from '../../../dist/qa/keyboard-hide.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const APP = 'com.test';
const DEVICE = 'emulator-5554';
const HIDE = '1. Hide the keyboard\n';

const runner = {
  schemaVersion: 1 as const,
  hostPort: 22089,
  devicePort: 22089,
  pid: process.pid,
  deviceId: DEVICE,
  bundleId: APP,
  startedAt: 'now',
  protocolVersion: RUNNER_PROTOCOL_VERSION,
  instanceId: 'instance-1',
  sessionId: 'session-1',
  claimEpoch: 3,
  capability: 'capability-1',
};

type Blur = 'acts' | 'false' | 'ignored' | 'lost' | 'unsent';
type HideReply = 'absent' | 'shown' | 'refused' | 'context' | 'lost';

interface Device {
  keyboard: boolean;
  // A capture that disagrees with the window inventory.
  screenKeyboard?: boolean;
  ime?: 'unknown';
  // The runner's corroborated state turns unknown once the blur ran: window list and system disagree.
  imeUnknownAfterBlur?: boolean;
  // The app's focused top window; a same-app alert taking focus moves it after a screen read.
  focusedWindow?: number;
  focusMoves?: 'first-read' | 'after-blur';
  pids: number[];
  afterBlurPid?: () => number | undefined;
  // What `pidof` and `ps` print to QaReN's own reader, in place of the ids above; its pause is run time.
  adb?: (args: string[]) => string;
  blur: Blur;
  hide: HideReply;
  world: boolean;
  capabilities?: string[];
  commands?: string[];
  healthApp?: string;
  // Health reads that never answer: the adapter's own deadline ends them.
  healthHangsAfter?: number;
  react?: 'reconnected' | 'lost';
  cancelAfter?: string;
  // A development button or an app alert over the app, from this capture on (1-based).
  overlay?: { kind: 'fab' | 'alert'; from: number };
  // Run time that passes inside the blur evaluation.
  shiftAtBlur?: number;
  // The keyboard closes by itself before this capture (1-based).
  closesAtCapture?: number;
  // This capture's first native sample is an empty degraded one; a second would be complete.
  emptyFirstSampleAt?: number;
  // This capture runs past the line's whole budget and then fails (1-based).
  captureOverrunAt?: number;
  // The screen cannot be read from this capture on (1-based), and what Android then names in front.
  unreadableFrom?: number;
  front?: { code: string; message: string };
  // QaReN's own runner stops answering at the first screen read after the blur, and what asking
  // the runner recovery port then answers; without it the walker has no recovery port.
  runnerDiesAfterBlur?: boolean;
  recover?: 'relaunched' | 'down';
  protocolVersion?: number;
  // The app's own Done button, by its testID.
  doneButton?: string;
  presses?: number;
  // The plan lines the walker started, in order.
  starts?: number[];
  // Run time that passes during this keyboard read (1-based).
  shiftAtState?: { at: number; ms: number };
  shift?: number;
  log: string[];
  journal: Map<string, { state: string; result: unknown }>;
}

function device(overrides: Partial<Device> = {}): Device {
  return {
    keyboard: true,
    pids: [],
    blur: 'acts',
    hide: 'absent',
    world: true,
    log: [],
    journal: new Map(),
    ...overrides,
  };
}

function healthBody(d: Device) {
  return {
    ok: true,
    protocolVersion: d.protocolVersion ?? RUNNER_PROTOCOL_VERSION,
    runnerVersion: getPluginVersion(),
    commands: d.commands ?? [...REQUIRED_ANDROID_COMMANDS, 'qaKeyboardState', 'qaKeyboardHide'],
    capabilities: d.capabilities ?? [
      ...REQUIRED_ANDROID_FEATURES,
      QA_READ_ONLY_CAPABILITY,
      'QA_KEYBOARD_HIDE_V1',
    ],
    instanceId: runner.instanceId,
    sessionId: runner.sessionId,
    claimEpoch: runner.claimEpoch,
    deviceId: DEVICE,
    appId: d.healthApp ?? APP,
  };
}

function install(d: Device): void {
  _setFetchForTest(async (url, init) => {
    assert.equal(
      (init?.headers as Record<string, string> | undefined)?.authorization,
      `Bearer ${runner.capability}`,
    );
    if (String(url).endsWith('/health')) {
      d.log.push('health');
      if (
        d.healthHangsAfter !== undefined &&
        d.log.filter((e) => e === 'health').length > d.healthHangsAfter
      )
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
            once: true,
          }),
        );
      return Response.json(healthBody(d));
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const ime =
      d.ime ??
      (d.imeUnknownAfterBlur && d.log.includes('blur') ? 'unknown' : undefined) ??
      (d.keyboard ? 'shown' : 'absent');
    if (body.command === 'qaKeyboardState') {
      d.log.push('state');
      if (body.windowId !== (d.focusedWindow ?? 1)) {
        const refusal = {
          ok: false,
          error: { code: 'ACTION_CONTEXT_CHANGED', message: 'window changed', mutation: 'none' },
        };
        d.journal.set(String(body.commandId), { state: 'failed', result: refusal });
        return Response.json(refusal);
      }
      if (d.shiftAtState && d.log.filter((entry) => entry === 'state').length === d.shiftAtState.at)
        d.shift = (d.shift ?? 0) + d.shiftAtState.ms;
      assert.equal(body.qaReadOnly, true);
      assert.equal(body.appBundleId, APP);
      assert.equal(body.deviceId, DEVICE);
      const reply = { ok: true, data: { imeState: ime } };
      d.journal.set(String(body.commandId), { state: 'completed', result: reply });
      if (d.cancelAfter === 'state') d.cancelled = true;
      return Response.json(reply);
    }
    if (body.command === 'qaKeyboardHide') {
      d.log.push('hide');
      assert.equal(body.qaReadOnly, undefined);
      assert.ok(Number.isSafeInteger(body.budgetMs) && (body.budgetMs as number) > 0);
      assert.ok((body.budgetMs as number) <= 10_000);
      if (d.hide === 'refused' || d.hide === 'context') {
        const reply = {
          ok: false,
          error: {
            code: d.hide === 'context' ? 'ACTION_CONTEXT_CHANGED' : 'KEYBOARD_HIDE_UNAVAILABLE',
            message: 'not qualified',
            mutation: 'none',
          },
        };
        d.journal.set(String(body.commandId), { state: 'failed', result: reply });
        return Response.json(reply);
      }
      if (d.hide === 'absent' || d.hide === 'lost') d.keyboard = false;
      if (d.hide === 'shown') {
        const reply = { ok: true, data: { imeState: 'shown' } };
        d.journal.set(String(body.commandId), { state: 'completed', result: reply });
        return Response.json(reply);
      }
      const reply = { ok: true, data: { imeState: d.keyboard ? 'shown' : 'absent' } };
      d.journal.set(String(body.commandId), { state: 'completed', result: reply });
      if (d.hide === 'lost') throw new TypeError('fetch failed: ECONNRESET');
      return Response.json(reply);
    }
    if (body.command === 'status') {
      d.log.push('status');
      const entry = d.journal.get(String(body.commandId));
      return Response.json({
        ok: true,
        data: {
          commandId: body.commandId,
          state: entry?.state ?? 'unknown',
          ...(entry ? { result: entry.result } : {}),
        },
      });
    }
    throw new Error(`unexpected runner command ${String(body.command)}`);
  });
}

type DeviceWithCancel = Device & { cancelled?: boolean };

const node = (index: number, type: string, extra: Record<string, unknown> = {}) => ({
  ref: `@e${index}`,
  index,
  depth: index === 0 ? 0 : 1,
  ...(index === 0 ? {} : { parentIndex: 0 }),
  type,
  label: '',
  identifier: '',
  packageName: APP,
  enabled: true,
  hittable: true,
  rect: { x: 0, y: 0, width: 400, height: 800 },
  ...extra,
});

function fabNodes(keyboard: boolean) {
  const tuples = JSON.parse(
    readFileSync(new URL('../../fixtures/ai753/android-on-read1.json', import.meta.url), 'utf8'),
  ) as { nodes: [number, number | null, string, [number, number, number, number], boolean][] };
  const nodes: Record<string, unknown>[] = tuples.nodes.map(
    ([index, parent, type, [x, y, width, height], visibleToUser]) => ({
      ref: `@e${index}`,
      index,
      ...(parent === null ? {} : { parentIndex: parent }),
      type,
      rect: { x, y, width, height },
      visibleToUser,
    }),
  );
  if (keyboard)
    nodes.push({
      ref: `@e${nodes.length}`,
      index: nodes.length,
      parentIndex: 0,
      type: 'Keyboard',
      rect: { x: 0, y: 1500, width: 1080, height: 800 },
      visibleToUser: true,
    });
  return {
    nodes,
    keyboardVisible: keyboard,
    truncated: false,
    normalizationDroppedNodes: 0,
    snapshotVerdict: { state: 'ok', refMapUpdated: true, nodeCount: nodes.length, reasons: [] },
  };
}

function raw(keyboard: boolean, title: string, overlay?: 'fab' | 'alert', done?: string) {
  if (overlay === 'fab') return fabNodes(keyboard);
  const nodes = [
    node(0, 'Application'),
    node(1, 'Window'),
    {
      ...node(2, 'android.widget.TextView', {
        label: title,
        identifier: 'title',
        rect: { x: 10, y: 10, width: 200, height: 40 },
      }),
      depth: 2,
      parentIndex: 1,
    },
    ...(done
      ? [
          {
            ...node(4, 'android.widget.Button', {
              label: 'Done',
              identifier: done,
              rect: { x: 10, y: 100, width: 200, height: 60 },
            }),
            depth: 2,
            parentIndex: 1,
          },
        ]
      : []),
    ...(keyboard ? [node(3, 'Keyboard', { rect: { x: 0, y: 500, width: 400, height: 300 } })] : []),
  ];
  return {
    nodes,
    keyboardVisible: keyboard,
    truncated: false,
    normalizationDroppedNodes: 0,
    snapshotVerdict: { state: 'ok', refMapUpdated: true, nodeCount: nodes.length, reasons: [] },
    ...(overlay === 'alert' ? { appAlertWindowIndex: 1 } : {}),
  };
}

interface Run {
  ledger: Awaited<ReturnType<typeof runPlan>>;
  changedLines: (number | undefined)[];
  verdict: string;
  code?: string;
  seen?: string;
  subreason?: string;
  cause?: string;
  reason?: string;
  log: string[];
  sends: number;
  path?: string;
  rowOutcome?: string;
  reactCoverage?: string;
  reactConnections?: string[];
  diagnostics: Record<string, unknown>[];
}

async function run(
  d: DeviceWithCancel,
  options: {
    videoPolicy?: 'non-strict' | 'strict';
    platform?: 'ios' | 'android';
    title?: () => string;
    plan?: string;
    store?: BlockStore;
  } = {},
): Promise<Run> {
  install(d);
  const platform = options.platform ?? 'android';
  const fixture = walker(
    [],
    scriptedJudge(() => assert.fail('a literal plan never asks Jev')),
  );
  fixture.deps.platform = platform;
  fixture.deps.videoPolicy = options.videoPolicy;
  fixture.deps.presenceUnavailable = true;
  fixture.deps.cancelled = () => d.cancelled === true;
  fixture.deps.hideDevMenu = async () => assert.fail('unexpected overlay action');
  const diagnostics: Record<string, unknown>[] = [];
  fixture.deps.diagnostic = (event) => diagnostics.push({ ...event });
  const clock = fixture.deps.now;
  fixture.deps.now = () => clock() + (d.shift ?? 0);
  const worlds = new WeakMap<Screen, number>();
  let captures = 0;
  const started = fixture.deps.start;
  fixture.deps.start = (start) => {
    (d.starts ??= []).push(start.line);
    started?.(start);
  };
  fixture.deps.press = async (ref) => {
    d.log.push(`press ${ref}`);
    d.presses = (d.presses ?? 0) + 1;
    return { ok: true, proven: false };
  };
  fixture.deps.captureScreen = async (input) => {
    if (input?.hideGuardRead !== true) {
      d.log.push('plain-capture');
      return captureScreen({
        appId: APP,
        requirePrivateInputs: true,
        now: () => fixture.deps.now(),
        native: async () =>
          raw(
            d.keyboard,
            d.presses ? `Button presses ${d.presses}` : 'Profile',
            undefined,
            d.doneButton,
          ),
        react: async () => ({
          verdict: { state: 'ok', path: 'interactive', complete: true },
          hostEvidence: { hosts: [], complete: true },
          interactive: [],
        }),
      });
    }
    d.log.push('capture');
    captures++;
    if (d.runnerDiesAfterBlur && d.log.includes('blur') && !d.log.includes('recover'))
      throw new NativeCaptureError();
    if (d.unreadableFrom !== undefined && captures >= d.unreadableFrom)
      throw new NativeCaptureError();
    if (d.captureOverrunAt === captures) {
      d.shift = (d.shift ?? 0) + 20_000;
      throw new Error('the capture ran out of time');
    }
    if (d.closesAtCapture !== undefined && captures >= d.closesAtCapture) d.keyboard = false;
    const overlay = d.overlay && captures >= d.overlay.from ? d.overlay.kind : undefined;
    const keyboard = d.screenKeyboard ?? d.keyboard;
    const focusedWindowId = d.focusedWindow ?? 1;
    let samples = 0;
    const screen = await captureScreen({
      appId: APP,
      requirePrivateInputs: true,
      hideGuardRead: true,
      now: () => fixture.deps.now(),
      native: async () => {
        samples++;
        if (d.emptyFirstSampleAt === captures && samples === 1)
          return {
            nodes: [],
            truncated: false,
            normalizationDroppedNodes: 0,
            snapshotVerdict: {
              state: 'degraded',
              refMapUpdated: false,
              nodeCount: 0,
              reasons: ['empty-capture'],
            },
          };
        return {
          ...raw(keyboard, options.title?.() ?? 'Profile', overlay, d.doneButton),
          focusedWindowId,
        };
      },
      react: async () => {
        if (d.react === 'lost' && d.log.includes('blur'))
          throw new ReactCaptureIncomplete('disconnected');
        return {
          ...(d.react === 'reconnected' && d.log.includes('blur')
            ? { reconnected: true as const }
            : {}),
          verdict: { state: 'ok', path: 'interactive', complete: true },
          hostEvidence: { hosts: [], complete: true },
          interactive: [],
        };
      },
    });
    if (d.world) worlds.set(screen, 1);
    if (
      (d.focusMoves === 'first-read' && captures === 1) ||
      (d.focusMoves === 'after-blur' && d.log.includes('blur'))
    )
      d.focusedWindow = 5;
    return screen;
  };
  if (d.front) {
    const refusal = d.front;
    fixture.deps.failureFront = async () => {
      d.log.push('front');
      return { refusal, clause: `; ${refusal.message}` };
    };
  }
  if (d.recover) {
    const answer = d.recover;
    fixture.deps.recoverRunner = async () => {
      d.log.push('recover');
      return answer;
    };
  }
  let sends = 0;
  const helperWorld = {
    helperWorldGeneration: 1,
    async withPrivateHelperWorld<T>(
      operation: (
        evaluate: (
          expression: string,
          timeoutMs: number,
          authored?: { onDispatched(): void },
        ) => Promise<unknown>,
      ) => Promise<T>,
    ): Promise<T> {
      d.log.push('world');
      return operation(async (_expression, timeoutMs, authored) => {
        assert.ok(timeoutMs > 0 && timeoutMs <= 1500);
        if (d.blur === 'unsent') throw new Error('Private helper world unavailable');
        authored?.onDispatched();
        d.log.push('blur');
        d.shift = (d.shift ?? 0) + (d.shiftAtBlur ?? 0);
        if (d.blur === 'acts') d.keyboard = false;
        if (d.blur === 'false') return false;
        if (d.blur === 'lost') throw new Error('Private helper world unavailable');
        return true;
      });
    },
  };
  if (platform === 'android')
    fixture.deps.keyboardHide = androidKeyboardHideAdapter({
      appId: APP,
      deviceId: DEVICE,
      helperWorld,
      runtimeWorld: (screen: Screen) => worlds.get(screen),
      appProcess: async (appId: string, deviceId: string, options: { known?: number }) => {
        assert.equal(appId, APP);
        assert.equal(deviceId, DEVICE);
        d.log.push('pid');
        const { adb } = d;
        if (adb)
          return androidAppProcessId(appId, deviceId, {
            ...options,
            run: async (args) => ({ code: 0, stdout: adb(args), stderr: '' }),
            pause: async (ms) => {
              d.log.push('pause');
              d.shift = (d.shift ?? 0) + ms;
            },
          });
        if (d.afterBlurPid && d.log.includes('blur')) return d.afterBlurPid();
        return d.pids.length > 1 ? d.pids.shift() : (d.pids[0] ?? 4242);
      },
      track: <T>(operation: () => Promise<T>) => operation(),
    });
  let result: Awaited<ReturnType<typeof runPlan>>;
  try {
    result = await runPlan(
      parsePlan(options.plan ?? HIDE).blocks!,
      fixture.deps,
      [],
      options.store,
    );
  } finally {
    // A plan holding only Hide reads the screen through the Hide guard alone.
    if (!options.plan) assert.equal(d.log.includes('plain-capture'), false);
  }
  sends = d.log.filter((entry) => entry === 'blur' || entry === 'hide').length;
  const row = result.steps.at(-1);
  return {
    ledger: result,
    changedLines: (result.continuityEvents ?? [])
      .filter((e) => e.signal === 'app-process-changed')
      .map((e) => e.line),
    verdict: result.verdict,
    ...('code' in result ? { code: result.code } : {}),
    ...(result.failure
      ? {
          seen: result.failure.seen,
          subreason: result.failure.subreason,
          cause: result.failure.cause,
        }
      : {}),
    ...(row && typeof row.reason === 'string' ? { reason: row.reason } : {}),
    ...(row ? { rowOutcome: row.outcome } : {}),
    ...(row?.reactCoverage ? { reactCoverage: row.reactCoverage } : {}),
    ...(row?.reactConnections ? { reactConnections: [...row.reactConnections] } : {}),
    log: d.log,
    sends,
    diagnostics,
    ...('path' in result && typeof result.path === 'string' ? { path: result.path } : {}),
  };
}

beforeEach(() => {
  _setAndroidRunnerStateForTest(runner);
});
afterEach(() => {
  _setFetchForTest(globalThis.fetch);
  _setAndroidRunnerStateForTest(null);
});

test('only the literal line is Hide the keyboard', () => {
  assert.deepEqual(parseStep('Hide the keyboard'), { kind: 'keyboard-hide' });
  assert.deepEqual(parseStep('hide  THE   keyboard'), { kind: 'keyboard-hide' });
  for (const near of [
    'Hide keyboard',
    'Hide the keyboard please',
    'Dismiss the keyboard',
    'Close the keyboard',
    'Hide the keyboard.',
    'Press Enter',
  ])
    assert.notDeepEqual(parseStep(near), { kind: 'keyboard-hide' }, near);
  for (const label of ['Done', 'Enter', 'Hide the keyboard'])
    for (const verb of ['Press', 'Tap'])
      assert.deepEqual(parseStep(`${verb} "${label}"`), {
        kind: 'press',
        target: { quoted: label, phrase: label },
      });
  assert.deepEqual(parseStep('Fill "qa-key-input" with "Enter"'), {
    kind: 'fill',
    target: { quoted: 'qa-key-input', phrase: 'qa-key-input' },
    text: 'Enter',
  });
  assert.equal(parsePlan(HIDE).blocks![0].items[0].kind, 'keyboard-hide');
  assert.equal(planHasKeyboardHide(parsePlan(HIDE).blocks!), true);
  assert.equal(planHasKeyboardHide(parsePlan('1. Tap "Save"\n').blocks!), false);
});

test('a model fallback can never become Hide the keyboard', () => {
  const markdown = '1. Make the keyboard go away\n';
  const prepared = {
    hash: preparePlan(markdown, []).hash,
    blocks: [
      {
        slug: 'make-the-keyboard-go-away',
        items: [{ line: 1, raw: markdown.trim(), kind: 'keyboard-hide', source: 'jev' }],
      },
    ],
  };
  assert.equal(readPreparedPlan(markdown, prepared), undefined);
});

test('the saved block carries one exact Android comment, and nothing else replays as Hide', () => {
  const block = parsePlan(HIDE).blocks![0];
  const rows = [
    {
      block: block.slug,
      line: 1,
      text: block.items[0].raw,
      attempt: 1,
      kind: 'step' as const,
      resolvedBy: 'exact' as const,
      t: 0,
      outcome: 'pass' as const,
    },
  ];
  const android = serializeBlock(block, rows, { appId: APP, platform: 'android' });
  assert.ok('yaml' in android);
  assert.ok(android.yaml.endsWith('\n# 1. Hide the keyboard\n# qaren: keyboard-hide\n'));
  const ios = serializeBlock(block, rows, { appId: APP, platform: 'ios' });
  assert.deepEqual(ios, { unsavable: 'a keyboard action requires an Android block' });
  const stored = readBlock(android.yaml);
  assert.ok(stored && !('invalid' in stored));
  assert.deepEqual(
    stored.steps.map((step) => step.kind),
    ['keyboard-hide'],
  );
  assert.equal(storedFits(block, stored, android.yaml, { appId: APP, platform: 'android' }), true);
  for (const tampered of [
    android.yaml.replace('# qaren: keyboard-hide', '# qaren: keyboard-enter'),
    android.yaml.replace('# qaren: keyboard-hide', '#qaren: keyboard-hide'),
    android.yaml.replace('# qaren: keyboard-hide', '# qaren: keyboard-hide # qaren: keyboard-hide'),
    android.yaml.replace('platform: android', 'platform: ios'),
  ]) {
    const read = readBlock(tampered);
    assert.ok(
      !read || 'invalid' in read || read.steps.every((step) => step.kind !== 'keyboard-hide'),
      tampered,
    );
  }
});

test('Keyboard Enter and Hide the keyboard keep their own saved markers in one block', () => {
  const block = parsePlan('# Mixed\n1. Keyboard Enter\n2. Hide the keyboard\n').blocks![0];
  assert.deepEqual(
    block.items.map((item) => item.kind),
    ['keyboard-enter', 'keyboard-hide'],
  );
  const rows = block.items.map((item, index) => ({
    block: block.slug,
    line: index + 1,
    text: item.raw,
    attempt: 1,
    kind: 'step' as const,
    resolvedBy: 'exact' as const,
    t: 0,
    outcome: 'pass' as const,
  }));
  const saved = serializeBlock(block, rows, { appId: APP, platform: 'android' });
  assert.ok('yaml' in saved);
  assert.ok(
    saved.yaml.endsWith(
      '\n# 1. Keyboard Enter\n# qaren: keyboard-enter\n# 2. Hide the keyboard\n# qaren: keyboard-hide\n',
    ),
  );
  const stored = readBlock(saved.yaml);
  assert.ok(stored && !('invalid' in stored));
  assert.deepEqual(
    stored.steps.map((step) => step.kind),
    ['keyboard-enter', 'keyboard-hide'],
  );
  assert.equal(loginStepsAllowed(stored.steps), false);
  const swapped = saved.yaml
    .replace('# qaren: keyboard-enter', '# qaren: SWAP')
    .replace('# qaren: keyboard-hide', '# qaren: keyboard-enter')
    .replace('# qaren: SWAP', '# qaren: keyboard-hide');
  const read = readBlock(swapped);
  assert.ok(
    !read || 'invalid' in read || read.steps.length !== 2 || read.steps.some((step) => !step),
  );
});

test('a login block never holds Hide the keyboard', () => {
  assert.equal(loginStepsAllowed([{ raw: '1. Hide the keyboard', kind: 'keyboard-hide' }]), false);
  assert.equal(loginStepsAllowed([{ raw: '1. Tap "Go"', kind: 'press' }]), true);
  assert.throws(
    () =>
      loginBlock('login', {
        steps: [{ raw: '1. Hide the keyboard', kind: 'keyboard-hide' }],
      } as Parameters<typeof loginBlock>[1]),
    /login block cannot contain a keyboard action/,
  );
});

test('the line evidence opens a route only at a send and never revives one', () => {
  const evidence = new HideEvidence();
  assert.throws(() => evidence.blurDispatched(), HideTransitionError);
  evidence.markShown();
  assert.equal(evidence.nativeFallbackOpen, true);
  evidence.blurDispatched();
  assert.equal(evidence.possible, 'runtime-blur');
  assert.equal(evidence.nativeFallbackOpen, false);
  assert.throws(() => evidence.nativeDispatched(), HideTransitionError);
  assert.throws(() => evidence.blurDispatched(), HideTransitionError);
  evidence.blurRetired();
  assert.equal(evidence.possible, undefined);
  evidence.nativeDispatched();
  assert.equal(evidence.possible, 'native-clear-focus');
  assert.throws(() => evidence.refuse('X'), HideTransitionError);
  evidence.nativeRetired();
  assert.throws(() => evidence.nativeDispatched(), HideTransitionError);
  assert.throws(() => evidence.blurDispatched(), HideTransitionError);
  assert.equal(evidence.mutatingSends, 2);
  const absent = new HideEvidence();
  absent.markAlreadyAbsent();
  assert.throws(() => absent.markShown(), HideTransitionError);
  assert.deepEqual(absent.outcome, { kind: 'alreadyAbsent' });
});

test('keyboard replies decode strictly per verb', () => {
  assert.equal(decodeKeyboardSuccess({ ok: true, data: { imeState: 'absent' } }), 'absent');
  assert.equal(
    decodeKeyboardSuccess({ ok: true, data: { imeState: 'shown' }, v: RUNNER_PROTOCOL_VERSION }),
    'shown',
  );
  for (const bad of [
    { ok: 'true', data: { imeState: 'absent' } },
    { ok: true, data: { imeState: 'absent', extra: 1 } },
    { ok: true, data: { imeState: 'hidden' } },
    { ok: true, data: { imeState: 'absent' }, error: null },
    { ok: true, data: [] },
    { ok: true, data: { imeState: 'absent' }, v: 999 },
    { ok: true, data: { imeState: 'absent' }, mutation: 'none' },
    Object.create({ ok: true, data: { imeState: 'absent' } }),
  ])
    assert.equal(decodeKeyboardSuccess(bad), undefined, JSON.stringify(bad));
  const refusal = {
    ok: false,
    error: { code: 'KEYBOARD_HIDE_UNAVAILABLE', message: 'x', mutation: 'none' },
  };
  assert.equal(decodeKeyboardRefusal(refusal), 'KEYBOARD_HIDE_UNAVAILABLE');
  for (const bad of [
    { ...refusal, error: { ...refusal.error, mutation: 'possible' } },
    { ...refusal, error: { code: 'KEYBOARD_HIDE_UNAVAILABLE', message: 'x' } },
    { ...refusal, error: { ...refusal.error, code: 'RUNNER_ERROR' } },
    { ...refusal, data: { imeState: 'absent' } },
    { ...refusal, ok: true },
    { ...refusal, error: { ...refusal.error, reason: 'r' } },
  ])
    assert.equal(decodeKeyboardRefusal(bad), undefined, JSON.stringify(bad));
  assert.equal(isMutatingCommand('qaKeyboardHide'), true);
  assert.equal(isMutatingCommand('qaKeyboardState'), false);
});

test('a Hide send reports one keyboard-hide dispatch trace that survives the report contract', async () => {
  const outcome = await run(device());
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  const dispatches = outcome.diagnostics
    .filter((event) => event.stage === 'dispatch')
    .map((event) => cleanDiagnostic({ kind: 'timing', ...event }));
  assert.deepEqual(
    dispatches.map((event) => [event?.code, event?.action, event?.authorizations]),
    [
      ['ACCEPTED', 'keyboard-hide', 1],
      ['COMPLETED', 'keyboard-hide', 1],
    ],
    JSON.stringify(outcome.diagnostics),
  );
});

test('only a validated typed CDP Boolean is a blur reply', () => {
  assert.equal(typedBoolean({ result: { type: 'boolean', value: false } }), false);
  assert.equal(
    typedBoolean({ result: { type: 'boolean', value: true, description: 'true' } }),
    true,
  );
  for (const bad of [
    { result: { type: 'boolean', value: 'false' } },
    { result: { type: 'string', value: false } },
    { result: { type: 'boolean', value: false, description: 'true' } },
    { result: { type: 'boolean', value: false, subtype: 'null' } },
    { result: { type: 'boolean', value: false, objectId: '1' } },
    { result: { type: 'boolean', unserializableValue: 'false' } },
    { result: { type: 'boolean', value: false }, exceptionDetails: {} },
    { result: Object.create({ type: 'boolean', value: false }) },
    {},
    null,
  ])
    assert.equal(typedBoolean(bad), undefined, JSON.stringify(bad));
});

test('an already hidden keyboard passes on two independent pairs with nothing sent', async () => {
  const outcome = await run(device({ keyboard: false }));
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'Keyboard already hidden');
  assert.equal(outcome.sends, 0);
  const pair = ['health', 'pid', 'capture', 'health', 'state', 'pid'];
  assert.deepEqual(outcome.log, [...pair, ...pair]);
});

test('the runtime blur is the one possible action, sent after its final pre-send pair', async () => {
  const outcome = await run(device());
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'Keyboard hidden');
  assert.equal(outcome.sends, 1);
  const blur = outcome.log.indexOf('blur');
  assert.deepEqual(outcome.log.slice(blur - 7, blur), [
    'world',
    'health',
    'pid',
    'capture',
    'health',
    'state',
    'pid',
  ]);
  assert.ok(!outcome.log.includes('hide'));
  assert.deepEqual(outcome.log.slice(blur + 1, blur + 7), [
    'health',
    'pid',
    'capture',
    'health',
    'state',
    'pid',
  ]);
});

test('a screen change under the hidden keyboard is named, never compared by pixels', async () => {
  let reads = 0;
  const outcome = await run(device(), { title: () => (++reads > 2 ? 'Saved' : 'Profile') });
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'Keyboard hidden; app screen changed');
});

test('a typed false retires the blur and the native route is the only one left', async () => {
  const outcome = await run(device({ blur: 'false', hide: 'absent' }));
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.log.filter((entry) => entry === 'hide').length, 1);
  assert.equal(outcome.log.filter((entry) => entry === 'blur').length, 1);
});

test('a native refusal that states no mutation is a typed refusal, never a pass', async () => {
  const outcome = await run(device({ world: false, hide: 'refused' }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(outcome.log.filter((entry) => entry === 'hide').length, 1);
  assert.ok(!outcome.log.includes('status'));
});

test('an unanswered blur forbids the native route and a visible keyboard ends uncertain', async () => {
  const outcome = await run(device({ blur: 'lost' }));
  assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
  assert.equal(outcome.subreason, 'keyboard-visible');
  assert.match(outcome.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
  assert.ok(!outcome.log.includes('hide'));
  assert.equal(outcome.sends, 1);
});

test('an acknowledged blur still needs independent proof: a kept keyboard is uncertain', async () => {
  const outcome = await run(device({ blur: 'ignored' }));
  assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
  assert.equal(outcome.subreason, 'keyboard-visible');
  assert.equal(outcome.cause, 'keyboard_hide');
  assert.equal(outcome.sends, 1);
});

test('a blur that was never sent refuses with nothing sent and no native fallback', async () => {
  const outcome = await run(device({ blur: 'unsent' }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(outcome.sends, 0);
});

test('a session without an admitted runtime world uses the native route once', async () => {
  const outcome = await run(device({ world: false }));
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.ok(!outcome.log.includes('world'));
  assert.equal(outcome.log.filter((entry) => entry === 'hide').length, 1);
});

test('a lost native reply is read once from the journal and never resent', async () => {
  const outcome = await run(device({ world: false, hide: 'lost' }));
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.log.filter((entry) => entry === 'hide').length, 1);
  assert.equal(outcome.log.filter((entry) => entry === 'status').length, 1);
});

// The CLI consumes this same ledger. Timestamps and capture metadata vary between walks.
const changedHide: Run['ledger'] = JSON.parse(
  readFileSync(new URL('../../fixtures/hide-process-changed.json', import.meta.url), 'utf8'),
);
function hideReport({ verdict, steps, failure, continuityEvents }: Run['ledger']) {
  assert.ok(failure);
  const { step, seen, cause, subreason } = failure;
  return {
    verdict,
    steps: steps.map(({ origin, line, text, attempt, kind, outcome, reason }) => ({
      origin,
      line,
      text,
      attempt,
      kind,
      outcome,
      reason,
    })),
    failure: { step, seen, cause, subreason },
    continuityEvents: continuityEvents?.map(({ signal, line, counted }) => ({
      signal,
      line,
      counted,
    })),
  };
}

for (const videoPolicy of ['non-strict', 'strict'] as const) {
  test(`${videoPolicy} reader loss after blur stops before a second PID or restart`, async () => {
    const outcome = await run(device({ runnerDiesAfterBlur: true, recover: 'relaunched' }), {
      videoPolicy,
    });
    assert.equal(outcome.verdict, 'FAIL');
    assert.equal(outcome.subreason, 'context-unverified');
    assert.equal(outcome.sends, 1);
    assert.deepEqual(outcome.log.slice(outcome.log.indexOf('blur') + 1), [
      'health',
      'pid',
      'capture',
    ]);
    assert.deepEqual(outcome.changedLines, []);
    assert.doesNotMatch(outcome.seen ?? '', /APP_PROCESS_CHANGED/);
  });
  test(`${videoPolicy} only timely process proof adds a cause to an uncertain Hide`, async (t) => {
    for (const sample of ['replacement', 'absent', 'invalid', 'fault', 'late', 'cancel'] as const) {
      await t.test(sample, async () => {
        const d: DeviceWithCancel = device({ recover: 'relaunched' });
        d.afterBlurPid = () => {
          if (sample === 'absent') return undefined;
          if (sample === 'fault') throw new Error('PRIVATE-PID');
          if (sample === 'invalid') return 0;
          if (sample === 'late') d.shift = 6000;
          if (sample === 'cancel') d.cancelled = true;
          return 9999;
        };
        if (sample === 'cancel') {
          await assert.rejects(
            run(d, { videoPolicy }),
            (error: unknown) => error instanceof QaDispatchError && error.code === 'RUN_CANCELLED',
          );
          return;
        }
        const outcome = await run(d, { videoPolicy });
        assert.equal(outcome.verdict, 'FAIL', sample);
        assert.equal(outcome.cause, 'keyboard_hide');
        const changed = sample === 'replacement' || sample === 'absent';
        if (changed) {
          assert.deepEqual(hideReport(outcome.ledger), hideReport(changedHide));
          assert.equal(outcome.ledger.continuityEventsDropped, 0);
          assert.deepEqual(outcome.log.slice(outcome.log.indexOf('blur') + 1), ['health', 'pid']);
        } else {
          assert.equal(
            outcome.subreason,
            sample === 'late' ? 'deadline-expired' : 'context-unverified',
          );
        }
        assert.equal(outcome.sends, 1);
        assert.ok(!outcome.log.includes('recover'));
        assert.match(outcome.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN:/);
        assert.doesNotMatch(outcome.seen ?? '', /9999|PRIVATE-PID/);
        assert.equal(outcome.seen?.includes('APP_PROCESS_CHANGED'), changed, sample);
        assert.equal(outcome.reason, outcome.seen);
        assert.deepEqual(outcome.changedLines, changed ? [1] : []);
      });
    }
  });
}

test('a read lost after the blur stays uncertain when the runner does not come back', async () => {
  for (const d of [
    device({ runnerDiesAfterBlur: true, recover: 'down' }),
    device({ runnerDiesAfterBlur: true }),
  ]) {
    const outcome = await run(d);
    assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
    assert.match(outcome.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
    assert.equal(outcome.sends, 1);
    assert.equal(outcome.log.filter((entry) => entry === 'recover').length, 0);
  }
});

test('iOS refuses before any read or send', async () => {
  const outcome = await run(device(), { platform: 'ios' });
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_PLATFORM_UNSUPPORTED');
  assert.equal(outcome.cause, 'keyboard_hide');
  assert.deepEqual(outcome.log, []);
});

test('an older runner pair is refused before any keyboard command', async () => {
  for (const missing of [
    { capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY] },
    { commands: [...REQUIRED_ANDROID_COMMANDS, 'qaKeyboardState'] },
  ]) {
    const outcome = await run(device(missing));
    assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
    assert.equal(outcome.code, 'KEYBOARD_RUNNER_PAIR_REQUIRED');
    assert.deepEqual(outcome.log, ['health']);
  }
});

test('feature admission at session open refuses an older pair and a foreign claim', async () => {
  const older = device({ capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY] });
  install(older);
  assert.deepEqual(await admitPlannedKeyboardHide(APP, DEVICE, 1000), {
    code: 'KEYBOARD_RUNNER_PAIR_REQUIRED',
    message: 'Hide the keyboard needs the matching QaReN Android runner apps; nothing was sent.',
  });
  const foreign = device({ healthApp: 'com.other' });
  install(foreign);
  assert.equal(
    (await admitPlannedKeyboardHide(APP, DEVICE, 1000))?.code,
    'KEYBOARD_HIDE_UNAVAILABLE',
  );
  install(device());
  assert.equal(await admitPlannedKeyboardHide(APP, DEVICE, 1000), undefined);
  assert.equal((await admitAndroidKeyboard('com.other', DEVICE)).ok, false);
});

test('an app process change before any send refuses; after a send it is uncertain', async () => {
  const before = await run(device({ pids: [4242, 4243] }));
  assert.equal(before.verdict, 'REFUSED', JSON.stringify(before));
  assert.equal(before.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(before.sends, 0);
  // The Hide-only diagnosis is not a reason a generic dispatch may supply.
  const error = new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'app-process-changed');
  assert.equal(error.uncertainReason, 'unknown');
  for (const videoPolicy of ['non-strict', 'strict'] as const) {
    const d = device({ pids: [4242, 4242, 4242, 4242, 4242, 9999], blur: 'ignored' });
    const after = await run(d, { videoPolicy });
    assert.deepEqual(hideReport(after.ledger), hideReport(changedHide));
    assert.equal(after.sends, 1);
    assert.deepEqual(after.log.slice(after.log.indexOf('blur') + 1), [
      'health',
      'pid',
      'capture',
      'health',
      'state',
      'pid',
    ]);
  }
});

// Source: the report that Hide the keyboard refused a healthy Android app because a process it had just forked was
// listed beside it. Ids and parents recorded on an API 34 emulator.
test('a process the app has just forked does not stop Hide, and a restarted app still does', async () => {
  const forked = (args: string[]) =>
    args.includes('ps') ? '  PID  PPID\n 8195   349\n 8321  8195\n' : '8195 8321\n';
  const healthy = await run(device({ adb: forked }));
  assert.equal(healthy.verdict, 'PASS', JSON.stringify(healthy));
  assert.equal(healthy.sends, 1);
  // Only the first reading chooses the app: a second look beside every screen read would age it.
  assert.equal(healthy.log.filter((entry) => entry === 'pause').length, 1);

  const d = device();
  d.adb = (args) => (d.log.includes('capture') ? '4813 4902\n' : forked(args));
  const restarted = await run(d);
  assert.equal(restarted.verdict, 'REFUSED', JSON.stringify(restarted));
  assert.equal(restarted.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(restarted.sends, 0);
});

test('a capture that contradicts the focused keyboard state refuses with nothing sent', async () => {
  const outcome = await run(device({ keyboard: false, screenKeyboard: true }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(outcome.sends, 0);
  const unknown = await run(device({ ime: 'unknown' }));
  assert.equal(unknown.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(unknown.sends, 0);
});

test('a same-app alert that takes focus between a screen read and its state read refuses before any send', async () => {
  const outcome = await run(device({ focusMoves: 'first-read' }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(outcome.sends, 0);
});

test('a same-app alert that takes focus after the blur leaves the outcome uncertain, never a pass', async () => {
  const outcome = await run(device({ focusMoves: 'after-blur' }));
  assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
  assert.match(outcome.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
  assert.equal(outcome.subreason, 'context-unverified');
  assert.equal(outcome.sends, 1);
});

test('a keyboard state the system input method does not corroborate after the blur never passes', async () => {
  const outcome = await run(device({ imeUnknownAfterBlur: true }));
  assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
  assert.match(outcome.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
  assert.equal(outcome.sends, 1);
});

test('the generic runner entry refuses both keyboard verbs before any request', async () => {
  const d = device();
  install(d);
  for (const command of ['qaKeyboardState', 'qaKeyboardHide']) {
    const result = await runAndroid({
      command: command as never,
      qaReadOnly: command === 'qaKeyboardState',
      deviceId: DEVICE,
      bundleId: APP,
    });
    const envelope = JSON.parse(result.content[0]!.text) as { ok: boolean; code?: string };
    assert.equal(result.isError, true);
    assert.deepEqual([envelope.ok, envelope.code], [false, 'INVALID_ARGUMENT']);
  }
  assert.deepEqual(d.log, []);
});

test('a keyboard state read without the screen read window identity never reaches the runner', async () => {
  const d = device();
  install(d);
  const admission = await admitAndroidKeyboard(APP, DEVICE);
  assert.ok(admission.ok);
  for (const windowId of [Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.deepEqual(await androidKeyboardState(admission.authority, 2000, windowId), {
      kind: 'failure',
      code: 'KEYBOARD_HIDE_UNAVAILABLE',
      mutation: 'none',
    });
  assert.equal(d.log.includes('state'), false);
});

test('run cancellation keeps precedence over every Hide outcome', async () => {
  await assert.rejects(
    run(device({ cancelAfter: 'state' })),
    (error: unknown) => error instanceof QaDispatchError && error.code === 'RUN_CANCELLED',
  );
});

test('a failed journal entry holding success data never attests absence', async () => {
  const d = device({ keyboard: false });
  let first = true;
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health')) {
      d.log.push('health');
      return Response.json(healthBody(d));
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    d.log.push(String(body.command));
    if (body.command === 'qaKeyboardState' && first) {
      first = false;
      throw new TypeError('fetch failed: ECONNRESET');
    }
    if (body.command === 'status')
      return Response.json({
        ok: true,
        data: {
          commandId: body.commandId,
          state: 'failed',
          result: { ok: true, data: { imeState: 'absent' } },
        },
      });
    throw new Error('unexpected resend');
  });
  const admission = await admitAndroidKeyboard(APP, DEVICE);
  assert.ok(admission.ok);
  const read = await androidKeyboardState(admission.authority, 2000, 1);
  assert.deepEqual(read, { kind: 'failure', code: 'KEYBOARD_HIDE_UNAVAILABLE', mutation: 'none' });
  assert.deepEqual(d.log, ['health', 'health', 'qaKeyboardState', 'status']);
});

test('protocol stamps on a keyboard reply and its status shell are integers in range', async () => {
  assert.equal(
    decodeKeyboardSuccess({ ok: true, data: { imeState: 'absent' }, v: 1.5 }),
    undefined,
  );
  assert.equal(
    decodeKeyboardSuccess({ ok: true, data: { imeState: 'absent' }, v: '2' }),
    undefined,
  );
  const d = device({ keyboard: false });
  let first = true;
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health')) return Response.json(healthBody(d));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    d.log.push(String(body.command));
    if (body.command === 'qaKeyboardState' && first) {
      first = false;
      throw new TypeError('fetch failed: ECONNRESET');
    }
    return Response.json({
      ok: true,
      v: 'invalid',
      data: {
        commandId: body.commandId,
        state: 'completed',
        result: { ok: true, data: { imeState: 'absent' } },
      },
    });
  });
  const admission = await admitAndroidKeyboard(APP, DEVICE);
  assert.ok(admission.ok);
  assert.deepEqual(await androidKeyboardState(admission.authority, 2000, 1), {
    kind: 'failure',
    code: 'KEYBOARD_HIDE_UNAVAILABLE',
    mutation: 'none',
  });
  assert.deepEqual(d.log, ['qaKeyboardState', 'status']);
});

test('a health read that outlives its budget is a typed outcome, before and after a send', async () => {
  const before = await run(device({ healthHangsAfter: 0 }));
  assert.equal(before.verdict, 'REFUSED', JSON.stringify(before));
  assert.equal(before.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(before.sends, 0);
  const after = await run(device({ blur: 'ignored', healthHangsAfter: 4 }));
  assert.equal(after.verdict, 'FAIL', JSON.stringify(after));
  assert.match(after.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
  assert.equal(after.subreason, 'context-unverified');
  assert.equal(after.sends, 1);
});

test('a React reconnect after the blur passes Hide and records the recovery on its row', async () => {
  const outcome = await run(device({ react: 'reconnected' }));
  assert.equal(outcome.verdict, 'PASS', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'Keyboard hidden');
  assert.equal(outcome.reactCoverage, 'reconnected');
  assert.deepEqual(outcome.reactConnections, ['reconnected']);
});

test('a React loss after the blur keeps the native Hide pass but refuses the run and saves nothing', async (t) => {
  const plan = '### Keyboard actions\n1. Hide the keyboard\n';
  const stores = ['lost', 'control'].map((name) => {
    const appRoot = mkdtempSync(join(tmpdir(), `qaren-hide-${name}-`));
    t.after(() => rmSync(appRoot, { recursive: true, force: true }));
    mkdirSync(join(appRoot, '.qaren'));
    return { appRoot, platform: 'android', appId: APP } satisfies BlockStore;
  });
  const control = await run(device(), { plan, store: stores[1] });
  assert.equal(control.verdict, 'PASS', JSON.stringify(control));
  assert.ok(existsSync(join(stores[1]!.appRoot, '.qaren', 'actions', 'keyboard-actions.yaml')));
  const outcome = await run(device({ react: 'lost' }), { plan, store: stores[0] });
  assert.equal(outcome.rowOutcome, 'pass', JSON.stringify(outcome));
  assert.equal(outcome.reason, 'Keyboard hidden');
  assert.equal(outcome.reactCoverage, 'lost');
  assert.deepEqual(outcome.reactConnections, ['lost']);
  assert.equal(outcome.verdict, 'REFUSED');
  assert.equal(outcome.code, 'REACT_COVERAGE_LOST');
  assert.equal(outcome.sends, 1);
  assert.equal(
    existsSync(join(stores[0]!.appRoot, '.qaren', 'actions', 'keyboard-actions.yaml')),
    false,
  );
});

test('an admission that throws is a typed refusal, never an escaped error', async () => {
  let reads = 0;
  const result = await runKeyboardHideLine({
    platform: 'android',
    adapter: {
      admit: async () => {
        throw new Error('the keyboard read deadline passed');
      },
      appProcess: async () => assert.fail('no process read after a failed admission'),
      state: async () => assert.fail('no state read after a failed admission'),
      runtimeWorld: () => undefined,
      blur: async () => assert.fail('no blur'),
      native: async () => assert.fail('no native send'),
    },
    now: () => 0,
    deadline: 15_000,
    assertActive: () => {},
    cancelled: () => false,
    capture: async () => {
      reads++;
      return assert.fail('no capture');
    },
    mutate: async () => assert.fail('no mutation'),
    pause: async () => {},
    foreignFront: async () => undefined,
    devOverlayMessage: 'overlay',
  });
  assert.equal(result.kind, 'refused');
  assert.equal(result.kind === 'refused' && result.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(reads, 0);
});

test('a development button or an app alert in the same capture vetoes Hide before and after a send', async () => {
  for (const kind of ['fab', 'alert'] as const) {
    const before = await run(device({ overlay: { kind, from: 2 } }));
    assert.equal(before.verdict, 'REFUSED', `${kind} ${JSON.stringify(before)}`);
    assert.equal(before.code, 'KEYBOARD_HIDE_UNAVAILABLE', kind);
    assert.equal(before.sends, 0, kind);
    const after = await run(device({ overlay: { kind, from: 3 } }));
    assert.equal(after.verdict, 'FAIL', `${kind} ${JSON.stringify(after)}`);
    assert.match(after.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
    assert.equal(after.sends, 1, kind);
  }
  const control = await run(device());
  assert.equal(control.verdict, 'PASS', JSON.stringify(control));
});

test('a blur no-op whose dispatch evidence then expires refuses, even if the keyboard later closes', async () => {
  const outcome = await run(
    device({ blur: 'false', hide: 'shown', shiftAtBlur: 11_000, closesAtCapture: 4 }),
  );
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(outcome.log.filter((entry) => entry === 'hide').length, 0);
  assert.equal(outcome.log.filter((entry) => entry === 'capture').length, 3);
  const live = await run(device({ blur: 'false', hide: 'shown', closesAtCapture: 4 }));
  assert.equal(live.verdict, 'PASS', JSON.stringify(live));
  assert.equal(live.log.filter((entry) => entry === 'hide').length, 1);
});

test('a Hide read keeps its first empty native sample terminal, never retried into a clean one', async () => {
  const outcome = await run(device({ emptyFirstSampleAt: 2 }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.equal(outcome.sends, 0);
  assert.equal(
    outcome.seen,
    'The screen could not be read completely for Hide the keyboard; nothing was sent.',
  );
});

test('an unreadable screen before Hide sends anything is refused with the window Android has in front', async () => {
  const front = {
    code: 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT',
    message: 'front: system-dialog; reason: not-responding; process: system-ui',
  };
  // The first read, the read that confirms a hidden keyboard, and the read just before the send.
  for (const [keyboard, unreadableFrom] of [
    [true, 1],
    [false, 2],
    [true, 2],
  ] as const) {
    const at = `keyboard=${keyboard} read=${unreadableFrom}`;
    const named = await run(device({ keyboard, unreadableFrom, front }));
    assert.equal(named.verdict, 'REFUSED', at);
    assert.equal(named.code, front.code, at);
    assert.equal(named.seen, front.message, at);
    assert.equal(named.sends, 0, at);
    assert.equal(named.log.filter((entry) => entry === 'front').length, 1, at);
    const unnamed = await run(device({ keyboard, unreadableFrom }));
    assert.equal(unnamed.code, 'NATIVE_CAPTURE_UNAVAILABLE', at);
  }
  const sent = await run(device({ runnerDiesAfterBlur: true, front }));
  assert.equal(sent.verdict, 'FAIL');
  assert.match(sent.seen ?? '', /^ACTION_OUTCOME_UNCERTAIN: /);
  assert.equal(sent.log.includes('front'), false);
});

test('a status shell must say ok: true before its journal entry can attest a keyboard state', async () => {
  for (const ok of ['true', 1, undefined]) {
    const d = device({ keyboard: false });
    let first = true;
    _setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health')) return Response.json(healthBody(d));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      d.log.push(String(body.command));
      if (body.command === 'qaKeyboardState' && first) {
        first = false;
        throw new TypeError('fetch failed: ECONNRESET');
      }
      return Response.json({
        ...(ok === undefined ? {} : { ok }),
        data: {
          commandId: body.commandId,
          state: 'completed',
          result: { ok: true, data: { imeState: 'absent' } },
        },
      });
    });
    const admission = await admitAndroidKeyboard(APP, DEVICE);
    assert.ok(admission.ok);
    assert.deepEqual(await androidKeyboardState(admission.authority, 2000, 1), {
      kind: 'failure',
      code: 'KEYBOARD_HIDE_UNAVAILABLE',
      mutation: 'none',
    });
  }
});

test('a confirming pair whose screen read went stale never proves the keyboard already hidden', async () => {
  const outcome = await run(device({ keyboard: false, shiftAtState: { at: 2, ms: 11_000 } }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'KEYBOARD_HIDE_UNAVAILABLE');
  assert.equal(outcome.sends, 0);
  const fresh = await run(device({ keyboard: false, shiftAtState: { at: 2, ms: 2_000 } }));
  assert.equal(fresh.verdict, 'PASS', JSON.stringify(fresh));
});

test('a cancelled run ends the line as a rejection, never as a Hide refusal', async () => {
  let cancelled = false;
  let sends = 0;
  const pending = runKeyboardHideLine({
    platform: 'android',
    adapter: {
      admit: async () => ({ ok: true, authority: 'a' }),
      appProcess: async () => 7,
      state: async () => assert.fail('no keyboard read after the cancelled screen read'),
      runtimeWorld: () => undefined,
      blur: async () => assert.fail('no blur'),
      native: async () => {
        sends++;
        return 'acknowledged';
      },
    },
    now: () => 0,
    deadline: 15_000,
    assertActive: () => {
      if (cancelled) {
        const error = new Error('cancelled');
        error.name = 'AbortError';
        throw error;
      }
    },
    cancelled: () => cancelled,
    capture: async () => {
      cancelled = true;
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
    mutate: async () => assert.fail('no mutation'),
    pause: async () => {},
    foreignFront: async () => undefined,
    devOverlayMessage: 'overlay',
  });
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  assert.equal(sends, 0);
});

test('a Hide read never takes a second native snapshot after a lost reply', async () => {
  const readOnlySnapshot = {
    command: 'snapshot' as const,
    qaReadOnly: true,
    deviceId: DEVICE,
    bundleId: APP,
  };
  const lostSnapshot = async () => {
    const sent: string[] = [];
    _setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health')) return Response.json(healthBody(device()));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(String(body.command));
      if (body.command === 'snapshot' && sent.filter((c) => c === 'snapshot').length === 1)
        throw new Error('socket hang up');
      if (body.command === 'status')
        return Response.json({
          ok: true,
          v: RUNNER_PROTOCOL_VERSION,
          data: { commandId: body.commandId, state: 'completed' },
        });
      return Response.json({ ok: true, v: RUNNER_PROTOCOL_VERSION, data: { nodes: [] } });
    });
    return sent;
  };
  const single = await lostSnapshot();
  const read = await withSingleNativeRead(() => runAndroid(readOnlySnapshot));
  assert.equal(read.isError, true);
  assert.deepEqual(single, ['snapshot', 'status']);
  const ordinary = await lostSnapshot();
  const resent = await runAndroid(readOnlySnapshot);
  assert.equal(resent.isError, undefined);
  assert.deepEqual(ordinary, ['snapshot', 'status', 'snapshot']);
});

test('a runner advertising a fractional protocol version is not the matching pair', async () => {
  install(device({ protocolVersion: RUNNER_PROTOCOL_VERSION + 0.5 }));
  const admission = await admitAndroidKeyboard(APP, DEVICE);
  assert.deepEqual(admission, { ok: false, code: 'KEYBOARD_RUNNER_PAIR_REQUIRED' });
});

test('a native refusal for a changed app context keeps its own code', async () => {
  const outcome = await run(device({ world: false, hide: 'context' }));
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome));
  assert.equal(outcome.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(outcome.cause, 'keyboard_hide');
  const unqualified = await run(device({ world: false, hide: 'refused' }));
  assert.equal(unqualified.code, 'KEYBOARD_HIDE_UNAVAILABLE');
});

test('a readback that runs out of the line budget is deadline-expired, not unverified context', async () => {
  const outcome = await run(device({ blur: 'ignored', captureOverrunAt: 3 }));
  assert.equal(outcome.verdict, 'FAIL', JSON.stringify(outcome));
  assert.equal(outcome.subreason, 'deadline-expired');
  assert.equal(outcome.sends, 1);
});

test('a saved Hide block replays once, and a later selector miss patches from that later line', async (t) => {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-hide-replay-'));
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, '.qaren'));
  const store: BlockStore = { appRoot, platform: 'android', appId: APP };
  const plan = '### Keyboard actions\n1. Hide the keyboard\n2. Press "Done"\n';
  const file = join(appRoot, '.qaren', 'actions', 'keyboard-actions.yaml');
  const presses = (r: Run) => r.log.filter((entry) => entry.startsWith('press ')).length;
  const first = device({ doneButton: 'qa-done' });
  const discovered = await run(first, { plan, store });
  assert.equal(discovered.verdict, 'PASS', JSON.stringify(discovered));
  assert.equal(discovered.sends, 1);
  assert.equal(presses(discovered), 1);
  const saved = readFileSync(file, 'utf8');
  assert.match(saved, /# 1\. Hide the keyboard\n# qaren: keyboard-hide\n/);
  const second = device({ doneButton: 'qa-done' });
  const replayed = await run(second, { plan, store });
  assert.equal(replayed.verdict, 'PASS', JSON.stringify(replayed));
  assert.equal(replayed.path, 'replay');
  assert.equal(replayed.sends, 1);
  assert.equal(presses(replayed), 1);
  assert.equal(readFileSync(file, 'utf8'), saved);
  assert.deepEqual(
    [first.starts, second.starts],
    [
      [2, 3],
      [2, 3],
    ],
  );
  for (const videoPolicy of ['non-strict', 'strict'] as const) {
    const changed = device({ doneButton: 'qa-done', afterBlurPid: () => 9999 });
    const stopped = await run(changed, { plan, store, videoPolicy });
    assert.equal(stopped.path, 'replay');
    assert.equal(stopped.verdict, 'FAIL');
    assert.deepEqual(hideReport(stopped.ledger).failure, { ...changedHide.failure, step: 2 });
    assert.deepEqual(stopped.changedLines, [2]);
    assert.deepEqual(stopped.ledger.blocksWritten, []);
    assert.deepEqual(changed.starts, [2]);
    assert.equal(stopped.sends, 1);
    assert.equal(presses(stopped), 0);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
  const renamed = device({ doneButton: 'qa-finish' });
  const patched = await run(renamed, { plan, store });
  assert.equal(patched.verdict, 'PASS', JSON.stringify(patched));
  assert.equal(patched.path, 'replay→walk@3');
  // The Hide line runs once; only the missed later line is walked again.
  assert.deepEqual(renamed.starts, [2, 3, 3]);
  assert.equal(patched.sends, 1);
  assert.equal(presses(patched), 1);
  assert.match(readFileSync(file, 'utf8'), /qa-finish/);
});
