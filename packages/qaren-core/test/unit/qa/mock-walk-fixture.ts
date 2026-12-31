// The real walk entry on a scripted app, as its own process: the request arrives on stdin and the
// result leaves on stdout exactly as the CLI sees them. `openApp` runs the real session open against
// scripted JavaScript runtimes behind a real debugger socket; `walkApp` replaces only the session, for
// what a walk does after admission.
import '../../helpers/no-adb.ts';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { join } from 'node:path';
import { createContext, runInContext, type Context } from 'node:vm';
import { setTimeout as pause } from 'node:timers/promises';
import { NO_REPLY, startFakeCDP } from '../../helpers/fake-cdp-server.js';
import {
  _setActiveSessionForTest,
  _setRunAgentDeviceForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import {
  androidProcessGuard,
  captureScreen,
  postAdmissionSnapshots,
  type NativeObservation,
} from '../../../dist/qa/capture.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { currentInputs, withInputs } from '../../../dist/qa/inputs.js';
import type { LinkSend, LinkSession } from '../../../dist/qa/link-session.js';
import {
  mockedProcessGuard,
  mockSession,
  type MockRuntime,
} from '../../../dist/qa/mock-scenario.js';
import { ReactCaptureIncomplete } from '../../../dist/qa/private-input.js';
import type { NativeNode } from '../../../dist/qa/screen.js';
import { mainRequest, openSession, settleReadScreen, stop } from '../../../dist/qa/walk.js';
import type { ActResult } from '../../../dist/qa/walker.js';
import type { NativeRequest } from '../../../dist/qa/keyboard-hide.js';
import { readPrivateRequest, type WireRequest } from '../../../dist/qa/wire.js';
import {
  _setFetchForTest as setAndroidFetch,
  getAndroidRunnerState,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  _setFetchForTest as setIosFetch,
  getFastRunnerState,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import { failResult, okResult, type ToolResult } from '../../../dist/utils.js';
import { choice, scriptedJudge, walker } from './judgment-fixtures.ts';

// A silent runtime never answers the read of its marker, and a dropped one goes away with it.
export type Marker = 'match' | 'absent' | 'mismatch' | 'getter' | 'later' | 'silent' | 'dropped';

// One node the app shows: a button's label, or what else the platform reports of the node.
type Shown = string | Partial<NativeNode>;

export interface Script {
  // openApp: the marker of the runtime QaReN attaches to, and of the one its Fast Refresh change
  // starts on Android. A script without one is played by walkApp.
  first?: Marker;
  reloaded?: Marker;
  // openApp: the nonce of the command that launched the app, where a run launched it.
  nonce?: string;
  // openApp on Android: another test tool drives the device, or QaReN's own runner cannot be built, for
  // this cause.
  driver?: string;
  build?: string;
  // What the app shows after each action it receives, by test ID; the last stays.
  screens?: Record<string, Shown>[];
  // The title of the iOS system prompt in front; its buttons are the screen's nodes. The runner reads a prompt
  // as an Alert with its buttons, and nothing of the app beneath it.
  prompt?: string;
  // walkApp: what only the reads that settle the first press show, by test ID; every later read shows `screens`.
  flash?: Record<string, Shown>;
  // walkApp: the software keyboard is up until the app receives an action.
  keyboard?: true;
  // walkApp: the model may be asked whether a window covers the app.
  veto?: true;
  // walkApp: what became of the debugger connection at the nth screen read.
  connection?: Record<number, 'lost' | 'reconnected'>;
  // walkApp: what React says of the first screen, where that is more than the platform reports.
  react?: Record<string, unknown>;
  // What the device answers to an action instead of having carried it out, by the action's name. One
  // it answers with mutation none never reached the app.
  replies?: Record<string, Partial<ActResult> & { tappedLabel?: string; alertClosed?: boolean }>;
  // walkApp: how the command that opens a link ended; without one it went through and no prompt came.
  linkSend?: LinkSend;
  // walkApp: the saved login block. Whoever starts this process puts it in the app's corpus and pins it
  // in the request; its screen is the one holding the test ID login-screen.
  login?: string;
  // What happens, in this order, to an admitted walk at its nth screen read, as the nth action reaches
  // the app or, in walkApp, as its nth timed wait begins; or to a confirmed app at the read that proves a
  // prepared simulator's first screen.
  change?: At | At[];
  // openApp: QaReN starts its runner for real, up to the process it launches, and these are the ends of
  // those processes in the order they start.
  starts?: ('ready' | 'dies' | 'cancelled')[];
  // openApp: the debugger socket breaks while the device session is still closing, or right after.
  closing?: 'broken first' | 'broken last';
  // Text the private change shows; it holds a declared secret where QaReN must not hash it.
  secret?: string;
  // Changes outgoing lines, as a core that does not match the CLI would.
  forge?: Forge[];
  // The code the child exits with, whatever its result says.
  exit?: number;
}

interface At {
  at: 'read' | 'send' | 'sleep' | 'warm';
  n: number;
  to: Change | Change[];
}

type Change =
  | 'reloaded'
  | 'restarted'
  | 'disconnected'
  | 'cancelled'
  | 'private'
  | 'thrown'
  // walkApp: iOS asks whether to open a link in the app, until QaReN answers with Cancel, or in another app.
  | 'link question'
  | 'other app question'
  | 'process unread'
  | 'runner stopped';

export interface Forge {
  type: string;
  // Which line of that type, from 0.
  nth?: number;
  // Dotted path in the payload to its new value; null removes the key and NONCE is the run's own.
  set?: Record<string, unknown>;
  repeat?: true;
  drop?: true;
  // Breaks the line's JSON, one byte of its text, or its ending.
  garble?: 'json' | 'byte' | 'end';
}

const script: Script = JSON.parse(process.env.QAREN_MOCK_FIXTURE!);
if (script.starts) {
  process.env.PATH = join(process.env.QAREN_NATIVE_RUNNER_ROOT!, 'bin');
  // QaReN gives a health check 1 s. Over HTTP a busy computer used that up, and another program could take the port
  // before the runner's stand-in listened, so the answer is the one the stand-in wrote down when it started.
  const runnerHealth = async (url: unknown): Promise<Response> => {
    const { dir } = JSON.parse(process.env.QAREN_MOCK_RUNNER!);
    const { pid, port, reply } = JSON.parse(readFileSync(join(dir, 'health'), 'utf8'));
    process.kill(pid, 0);
    if (new URL(String(url)).port !== String(port)) throw new Error('nothing listens there');
    return Response.json(reply);
  };
  setAndroidFetch(runnerHealth as typeof fetch);
  setIosFetch(runnerHealth as typeof fetch);
}
const event = (name: string): void => void process.stderr.write(`EVENT ${name}\n`);
const app = {
  pid: 41,
  linkQuestion: '',
  // walkApp on Android: the read of the app's processes beside each screen read fails.
  unread: false,
  current: true,
  reload: async (): Promise<void> => void (app.current = false),
  disconnect: async (): Promise<void> => {},
  stopRunner: async (): Promise<void> => {},
};
const count = { read: 0, send: 0, sleep: 0, warm: 0 };

async function reached(at: keyof typeof count): Promise<void> {
  count[at] += 1;
  const changes = [script.change ?? []].flat();
  for (const to of changes.flatMap((c) => (c.at === at && c.n === count[at] ? c.to : []))) {
    event(`app ${to}`);
    if (to === 'reloaded') await app.reload();
    if (to === 'link question') app.linkQuestion = LINK_QUESTION;
    if (to === 'other app question') app.linkQuestion = 'Open in “Another App”?';
    if (to === 'process unread') app.unread = true;
    if (to === 'restarted') Object.assign(app, { pid: 42, unread: false });
    if (to === 'disconnected') await app.disconnect();
    if (to === 'runner stopped') await app.stopRunner();
    if (to === 'cancelled') {
      // Waiting for a signal does not keep the process running, so a timer does.
      const alive = setInterval(() => {}, 1_000);
      const heard = once(process, 'SIGTERM');
      process.kill(process.pid, 'SIGTERM');
      await heard;
      clearInterval(alive);
    }
    if (to === 'private') currentInputs()!.assertHashSafe(script.secret!);
    if (to === 'thrown') throw new Error('app-only-text');
  }
}

const LINK_QUESTION = 'Open in “Test App”?';
// What the platform reports of the screen the app shows now.
function shownNodes(flash?: Script['flash']): NativeNode[] {
  const screens = script.screens ?? [{ save: 'Save' }, { save: 'Saved' }];
  const asked = { cancel: 'Cancel', open: 'Open' };
  const shown = Object.entries(
    app.linkQuestion ? asked : (flash ?? screens[Math.min(count.send, screens.length - 1)]),
  );
  const node = { enabled: true, hittable: true };
  const box = (y: number, height: number) => ({ rect: { x: 0, y, width: 400, height } });
  const prompt = app.linkQuestion || script.prompt;
  const root = prompt ? { type: 'Alert', label: prompt } : { type: 'Application' };
  return [
    { ...node, ref: 'e0', index: 0, depth: 0, ...root, ...box(0, 800) },
    ...shown.map(([identifier, own], i) => ({
      ...node,
      ref: `e${i + 1}`,
      index: i + 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      identifier,
      ...box(60 + 60 * i, 44),
      ...(typeof own === 'string' ? { label: own } : own),
    })),
  ];
}

const keyboardVisible = () => script.keyboard === true && count.send === 0;
let generation = 0;

// One complete read of that screen. An iOS read of what a person can see is given a budget, and also
// says how and when each node was seen.
function platformRead(appId: string, appliedBudgetMs?: number, flash?: Script['flash']) {
  generation += 1;
  const captureId = `capture-${generation}`;
  const nodes = shownNodes(flash).map((node, nodeIndex) =>
    appliedBudgetMs === undefined
      ? node
      : {
          ...node,
          presence: {
            captureId,
            generation,
            nodeIndex,
            status: 'observed',
            labelSource: 'direct',
            observedUptimeMs: 150,
          },
        },
  );
  const presenceCapture = {
    version: 2,
    source: 'xcui-live',
    enumeration: 'raw-unfiltered',
    appliedBudgetMs,
    captureId,
    appId,
    generation,
    complete: true,
    startedUptimeMs: 100,
    endedUptimeMs: 200,
  };
  return {
    nodes,
    keyboardVisible: keyboardVisible(),
    focusedWindowId: 1,
    truncated: false,
    normalizationDroppedNodes: 0,
    openAlerts: 0,
    snapshotGeneration: generation,
    snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
    ...(appliedBudgetMs === undefined ? {} : { presenceCapture }),
  };
}

// One JavaScript runtime of a development build, with only what the session open reads from it.
function runtime(
  { mockScenario }: WireRequest,
  port: number,
  marker: Marker,
  fastRefreshOff: () => void,
): Context {
  const { name } = mockScenario!;
  const nonce = script.nonce ?? mockScenario!.nonce;
  const world = createContext({
    __DEV__: true,
    setTimeout,
    clearTimeout,
    expo: {
      modules: {
        DevMenuPreferences: {
          setPreferencesAsync: async () => undefined,
          getPreferencesAsync: async () => ({ showFloatingActionButton: false }),
        },
      },
    },
    __REACT_DEVTOOLS_GLOBAL_HOOK__: { getFiberRoots: () => new Set([{}]) },
    __r: { getModules: () => new Map([[1, { verboseName: 'package.json.ts' }]]) },
    __turboModuleProxy: (module: string) =>
      module === 'SourceCode'
        ? { getConstants: () => ({ scriptURL: `http://127.0.0.1:${port}/index.bundle` }) }
        : { setHotLoadingEnabled: fastRefreshOff },
  });
  const define = (property: string) =>
    runInContext(`Object.defineProperty(globalThis,'__QAREN_MOCK_READY',${property})`, world);
  const publish = (value: string) => define(`{value:${JSON.stringify(value)}}`);
  if (marker === 'match') publish(`v1:${name}:${nonce}`);
  if (marker === 'mismatch') publish(`v1:${name}:${'0'.repeat(32)}`);
  if (marker === 'later') setTimeout(() => publish(`v1:${name}:${nonce}`), 300);
  if (marker === 'getter') define(`{get(){throw new Error('app-only-text')}}`);
  return world;
}

type OpenArgs = [
  request: WireRequest,
  row: Parameters<typeof openSession>[1],
  start: Parameters<typeof openSession>[2],
  onClose: Parameters<typeof openSession>[3],
  privacy: Parameters<typeof openSession>[4],
  login: Parameters<typeof openSession>[5],
  diagnostic: Parameters<typeof openSession>[6],
  apiKey: string | undefined,
];

async function openApp(...args: OpenArgs) {
  const [request] = args;
  const { platform, appId, target, runId } = request;
  const title = appId;
  // Metro names an Android device by its model, not by the emulator name the CLI knows.
  const deviceName = platform === 'ios' ? target.deviceName : 'sdk_gphone64_arm64 - 17 - API 37';
  const cdp = await startFakeCDP(0, {
    targets: [{ id: 'app', title, appId, description: appId, deviceName, vm: 'Hermes' }],
  });
  target.metroPort = cdp.port;
  let id = 1;
  let world: Context;
  const announce = () =>
    cdp.emitEvent('Runtime.executionContextCreated', {
      context: { id, uniqueId: `runtime-${id}`, auxData: { isDefault: true } },
    });
  const replace = () => {
    event('runtime replaced');
    world = runtime(request, cdp.port, script.reloaded ?? script.first!, () => undefined);
    id += 1;
    cdp.emitEvent('Runtime.executionContextsCleared', {});
    announce();
  };
  const mock = mockSession() as unknown as {
    admitted: boolean;
    world?: object;
    runtime: MockRuntime;
  };
  // Returns once QaReN's own debugger client has noticed, as it would have by its next look.
  const noticed = async (change: () => void) => {
    change();
    while (mock.world && mock.runtime.isHelperWorldCurrent(mock.world)) await pause(1);
  };
  app.reload = () => noticed(replace);
  app.disconnect = () => noticed(cdp.disconnectAll);
  // Only Android restarts the bundle when Fast Refresh changes.
  world = runtime(request, cdp.port, script.first!, () => {
    if (platform === 'android') setImmediate(replace);
  });
  cdp.setResponse('Runtime.enable', () => {
    event('debugger attached');
    announce();
    return {};
  });
  cdp.setResponse('Runtime.evaluate', ({ expression }: { expression: string }) => {
    if (expression.includes('__QAREN_MOCK_READY')) {
      event('marker read');
      if (script.first === 'dropped') cdp.disconnectAll();
      if (script.first === 'silent') return NO_REPLY;
    }
    try {
      const value = runInContext(expression, world, { timeout: 1_000 });
      return { result: { type: typeof value, value } };
    } catch (error) {
      return { result: {}, exceptionDetails: { text: String(error) } };
    }
  });
  _setActiveSessionForTest({
    name: `qaren-${runId}`,
    platform,
    deviceId: target.deviceId,
    appId,
    openedAt: new Date().toISOString(),
  });
  const runner = () => (platform === 'ios' ? getFastRunnerState() : getAndroidRunnerState());
  let runnerStopped = false;
  app.stopRunner = async () => {
    const pid = runner()?.pid;
    if (pid) process.kill(pid, 'SIGKILL');
    while (runner()) await pause(1);
    runnerStopped = true;
  };
  const capture = async (budgetMs?: number) => {
    if (mock.world) await reached(mock.admitted ? 'read' : 'warm');
    if (runnerStopped && !runner()) return failResult('the runner is gone', 'RN_FAST_RUNNER_DOWN');
    const { snapshotVerdict, ...seen } = platformRead(appId, budgetMs);
    updateRefMapFromFlat(seen.nodes as Parameters<typeof updateRefMapFromFlat>[0], {
      snapshotGeneration: seen.snapshotGeneration,
      keyboardVisible: false,
    });
    return okResult({ appProcessIdentifier: app.pid, ...seen }, { meta: { snapshotVerdict } });
  };
  let typed: string | undefined;
  _setRunAgentDeviceForTest(async ([command, , value], { qaContext } = {}) => {
    if (command === 'snapshot') return capture();
    if (command === 'verify-input')
      return okResult({
        verifyVerdict: typed === value ? 'exact' : 'mismatch',
        verifyStable: true,
      });
    qaContext?.authorize();
    if (command === 'fill') typed = value;
    event(`runner ${command}`);
    const { error, ...reply } = script.replies?.[command] ?? {};
    if (reply.mutation !== 'none') await reached('send');
    return error ? failResult(error, reply) : okResult({ message: 'done', ...reply });
  });
  const session = await openSession(
    ...args,
    async () => 'loaded',
    () => async (input) => {
      event(`${input.action}${input.attachOnly ? ' attach-only' : ''}`);
      if (input.action === 'snapshot' && !input.qaReadOnly) {
        event('snapshot that may start the app');
        throw new Error('app-only-text');
      }
      if (input.action === 'close' && script.closing) {
        cdp.disconnectAll();
        // Longer than an ordinary client waits before it looks for the app again.
        if (script.closing === 'broken first') await pause(1_300);
      }
      return input.action === 'snapshot'
        ? capture(input.platformPresence ? input.presenceBudgetMs : undefined)
        : okResult({});
    },
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => app.pid,
    async () => script.driver,
    async () => {
      event('prepare runner');
      if (script.build) throw new Error(`${script.build}: app-only-text`);
      return { status: 'embedded', ms: 0 };
    },
    // The real reader starts a signed macOS helper, and this app has no screenshots for it to read.
    () => ({
      state: () => 'unavailable',
      ready: async () => false,
      read: async () => 'failed',
      stop: () => {},
    }),
  );
  // A step that waits for the app in vain takes its whole budget, but not in real time.
  let waited = 0;
  const { now } = session.deps;
  Object.assign(session.deps, {
    now: () => now() + waited,
    sleep: async (ms: number) => void (waited += ms),
    screenshot: async () => undefined,
  });
  return session;
}

// A model that picks the first choice and is sure of every yes.
const agreeable = () =>
  scriptedJudge((questions) =>
    Object.fromEntries(
      Object.entries(questions).map(([key, question]) => [
        key,
        question.type === 'choice' ? choice(question) : { type: 'noul', noul: 0.99 },
      ]),
    ),
  );

async function walkApp(
  ...[request, row, start, onClose, privacy, login, diagnostic]: OpenArgs
): ReturnType<typeof openSession> {
  const mock = mockSession()!;
  const world = {};
  mock.attach(
    {
      currentHelperToken: () => world,
      isHelperWorldCurrent: () => app.current,
      pinHelperWorld: () => undefined,
      readHelperWorld: async () => ({ value: 'match' }),
    },
    async () => app.pid,
  );
  diagnostic({ kind: 'mock-phase', phase: 'overlay-settled', reloaded: false });
  await mock.confirm(Infinity);
  diagnostic({ kind: 'mock-phase', phase: 'marker-confirmed' });
  const { deps } = walker([], agreeable());
  const { platform, appId, paceMs } = request;
  const { sleep } = deps;
  // The guard the real Android session puts beside each screen read, here on the scripted process.
  const snapshots = postAdmissionSnapshots(
    async () => okResult({ nodes: [] }, { meta: { foregroundSurface: 'app' } }),
    appId,
  );
  snapshots.admit();
  if (platform === 'android') {
    snapshots.trackAndroid([app.pid]);
    const reads = {
      ids: async () => {
        if (app.unread) throw new Error('adb: device offline');
        return [app.pid];
      },
      parents: async () => new Map([[app.pid, 7]]),
    };
    Object.assign(deps, {
      processGuard: mockedProcessGuard(androidProcessGuard(snapshots, reads, deps.now), mock),
      publicationInterrupted: snapshots.interrupted,
      continuityEvents: snapshots.events,
      continuityEventsDropped: snapshots.dropped,
      continuityLine: snapshots.line,
    });
  }
  const send =
    (action: string) =>
    async (...args: unknown[]) => {
      const reply = script.replies?.[action];
      if (reply?.mutation === 'none') return { ok: false, proven: false, ...reply };
      const context = args.find((value) => value instanceof QaDispatchContext);
      (context as QaDispatchContext | undefined)?.authorize();
      event(`runner ${action}`);
      await reached('send');
      if (script.flash && action === 'press' && count.send === 1) {
        const { snapshotVerdict, ...seen } = platformRead(appId, undefined, script.flash);
        await (context as QaDispatchContext).onSettleRead(
          okResult(seen, { meta: { snapshotVerdict } }),
        );
      }
      return { ok: true, proven: true, ...reply };
    };
  Object.assign(deps, {
    row,
    start,
    privacy,
    platform,
    paceMs,
    sleep: async (ms: number) => {
      await reached('sleep');
      await sleep(ms);
    },
    interruptionVeto: script.veto,
    settleScreen: (read: ToolResult) => settleReadScreen(read, { appId, releaseApp: false }),
    captureScreen: async (input?: { hideGuardRead?: true; platformPresence?: boolean }) => {
      const { hideGuardRead, platformPresence } = input ?? {};
      await reached('read');
      if (platform === 'android') await snapshots.snapshot({});
      const connection = script.connection?.[count.read];
      return captureScreen({
        appId,
        requirePrivateInputs: true,
        now: deps.now,
        hideGuardRead,
        platformPresence,
        native: async (budgetMs) =>
          platformRead(appId, platformPresence ? budgetMs : undefined) as NativeObservation,
        react: async () => {
          if (connection === 'lost') throw new ReactCaptureIncomplete('disconnected');
          return {
            ...(connection ? { reconnected: true } : {}),
            verdict: { state: 'ok', path: 'interactive', complete: true },
            hostEvidence: { hosts: [], complete: true },
            interactive: [],
            ...(count.send ? {} : script.react),
          };
        },
      });
    },
    keyboardHide: {
      admit: async () => ({ ok: true, authority: 'runner' }),
      appProcess: async () => app.pid,
      state: async () => ({ kind: 'state', ime: keyboardVisible() ? 'shown' : 'absent' }),
      runtimeWorld: () => undefined,
      native: async ({ context, evidence, preSend }: NativeRequest<string>) => {
        await preSend();
        if (script.replies?.hide?.mutation === 'none')
          return { refusedBeforeAct: 'KEYBOARD_HIDE_UNAVAILABLE' };
        evidence.nativeDispatched();
        await send('hide')(context);
        return 'acknowledged';
      },
    },
    press: send('press'),
    fill: send('fill'),
    draw: send('draw'),
    scroll: send('scroll'),
    back: send('back'),
    hideDevMenu: send('hide-dev-menu'),
    linkSession: {
      question: LINK_QUESTION,
      open: async () => {
        event('runner link');
        await reached('send');
        return script.linkSend ?? 'none';
      },
      cancelPrompt: async () => {
        event('runner cancel');
        app.linkQuestion = '';
      },
    } satisfies LinkSession,
    ...(login ? { login: { marker: request.loginMarker!, block: login } } : {}),
  });
  const close = async () => {
    event('close');
    mock.dispose();
  };
  onClose(close);
  return { deps, close, admittedAtMs: Date.now() };
}

function forgeOutput(changes: Forge[], nonce: string): void {
  const write = process.stdout.write.bind(process.stdout);
  const seen: Record<string, number> = {};
  let seq = 2;
  const put = (line: object) => write(`${JSON.stringify({ ...line, seq: seq++ })}\n`);
  process.stdout.write = ((written: string, done: () => void) => {
    // The child exits from the callback of an empty write.
    if (!written) return write(written, done);
    const line = JSON.parse(written);
    const nth = seen[line.type] ?? 0;
    seen[line.type] = nth + 1;
    const mine = changes.filter((change) => change.type === line.type && (change.nth ?? 0) === nth);
    if (mine.some((change) => change.drop)) return true;
    const garble = mine.find((change) => change.garble)?.garble;
    if (garble === 'json') return write(`FORGED ${written}`);
    for (const [path, value] of mine.flatMap((change) => Object.entries(change.set ?? {}))) {
      const keys = path.split('.');
      const key = keys.pop()!;
      const owner = keys.reduce((node, part) => node[part], line.payload);
      if (value === null) delete owner[key];
      else owner[key] = value === 'NONCE' ? nonce : value;
    }
    if (garble) {
      const bytes = Buffer.from(`${JSON.stringify({ ...line, seq: seq++ })}\n`);
      if (garble === 'end') return write(bytes.subarray(0, -1));
      bytes[bytes.lastIndexOf('"text":"') + '"text":"'.length] = 0xff;
      return write(bytes);
    }
    if (mine.some((change) => change.repeat)) put(line);
    return put(line);
  }) as typeof process.stdout.write;
}

if (process.argv[2] === '--preflight-stdin') {
  // The model's part of a preflight; plans without one use the real entry.
  const reply = await parseInputPreflight(JSON.parse(await text(process.stdin)), agreeable());
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  process.exitCode = (reply as { ok: boolean }).ok ? 0 : 4;
} else {
  const parsed = await readPrivateRequest(process.stdin);
  if (script.forge) forgeOutput(script.forge, parsed.request.mockScenario!.nonce);
  if (script.exit !== undefined) process.on('exit', () => void (process.exitCode = script.exit));
  parsed.inputs.onRefusal((reason) => stop.begin(reason));
  await withInputs(parsed.inputs, () =>
    mainRequest(parsed.request, parsed.privacy, process.ppid, undefined, (...args) =>
      (script.first ? openApp : walkApp)(...(args as unknown as OpenArgs)),
    ),
  );
}
