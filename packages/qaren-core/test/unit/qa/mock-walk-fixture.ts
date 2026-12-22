// The real walk entry on a scripted app, as its own process: the request arrives on stdin and the
// result leaves on stdout exactly as the CLI sees them. `openApp` runs the real session open against
// scripted JavaScript runtimes behind a real debugger socket; `walkApp` replaces only the session, for
// what a walk does after admission.
import { text } from 'node:stream/consumers';
import { createContext, runInContext, type Context } from 'node:vm';
import { startFakeCDP } from '../../helpers/fake-cdp-server.js';
import {
  _setActiveSessionForTest,
  _setRunAgentDeviceForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { currentInputs, withInputs } from '../../../dist/qa/inputs.js';
import { mockSession } from '../../../dist/qa/mock-scenario.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { mainRequest, openSession, stop } from '../../../dist/qa/walk.js';
import { readPrivateRequest, type WireRequest } from '../../../dist/qa/wire.js';
import { okResult } from '../../../dist/utils.js';
import { choice, element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

export type Marker = 'match' | 'absent' | 'mismatch' | 'getter' | 'later';

export interface Script {
  // openApp: the marker of the runtime QaReN attaches to, and of the one its Fast Refresh change
  // starts on Android. A step that fails here starts the real runner; plans that fail use `screens`.
  first?: Marker;
  reloaded?: Marker;
  // walkApp: what the app shows after each action it receives, as test ID to label; the last stays.
  screens?: Record<string, string>[];
  // walkApp: the pinned login block's plan. Its screen is the one holding the test ID login-screen.
  login?: string;
  // What happens to an admitted walk at its nth screen read, or as the nth action reaches the app.
  change?: { at: 'read' | 'send'; n: number; to: Change };
  // Text the private change shows; it holds a declared secret where QaReN must not hash it.
  secret?: string;
  // Changes outgoing lines, as a core that does not match the CLI would.
  forge?: Forge[];
}

type Change = 'reloaded' | 'restarted' | 'disconnected' | 'cancelled' | 'private';

export interface Forge {
  type: string;
  // Which line of that type, from 0.
  nth?: number;
  // Dotted path in the payload to its new value; null removes the key and NONCE is the run's own.
  set?: Record<string, unknown>;
  repeat?: true;
  drop?: true;
  // Breaks the line's JSON.
  garble?: true;
}

const script: Script = JSON.parse(process.env.QAREN_MOCK_FIXTURE!);
const event = (name: string): void => void process.stderr.write(`EVENT ${name}\n`);
const app = {
  pid: 41,
  current: true,
  reload: (): void => void (app.current = false),
  disconnect: (): void => {},
};
const count = { read: 0, send: 0 };

function reached(at: 'read' | 'send'): void {
  count[at] += 1;
  const { change } = script;
  if (change?.at !== at || change.n !== count[at]) return;
  event(`app ${change.to}`);
  if (change.to === 'reloaded') app.reload();
  if (change.to === 'restarted') app.pid = 42;
  if (change.to === 'disconnected') app.disconnect();
  if (change.to === 'cancelled') process.kill(process.pid, 'SIGTERM');
  if (change.to === 'private') currentInputs()!.assertHashSafe(script.secret!);
}

// One JavaScript runtime of a development build, with only what the session open reads from it.
function runtime(
  { mockScenario }: WireRequest,
  port: number,
  marker: Marker,
  fastRefreshOff: () => void,
): Context {
  const { name, nonce } = mockScenario!;
  const world = createContext({
    __DEV__: true,
    setTimeout,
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
  app.reload = replace;
  app.disconnect = cdp.disconnectAll;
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
    if (expression.includes('__QAREN_MOCK_READY')) event('marker read');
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
  _setRunAgentDeviceForTest(async ([command], { qaContext } = {}) => {
    qaContext?.authorize();
    event(`runner ${command}`);
    reached('send');
    return okResult({ message: 'done' });
  });
  const mock = mockSession() as unknown as { admitted: boolean };
  const capture = () => {
    if (mock.admitted) reached('read');
    const box = (y: number, height: number) => ({ rect: { x: 0, y, width: 400, height } });
    const label = count.send ? 'Saved' : 'Save';
    return okResult(
      {
        appProcessIdentifier: app.pid,
        nodes: [
          { ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', ...box(0, 800) },
          { ref: 'e1', index: 1, parentIndex: 0, depth: 1, type: 'Button', label, ...box(40, 40) },
        ],
        truncated: false,
        normalizationDroppedNodes: 0,
      },
      {
        meta: {
          snapshotVerdict: { state: 'ok', nodeCount: 2, refMapUpdated: true, reasons: [] },
        },
      },
    );
  };
  return openSession(
    ...args,
    async () => 'loaded',
    () => async (input) => {
      event(`${input.action}${input.attachOnly ? ' attach-only' : ''}`);
      return input.action === 'snapshot' ? capture() : okResult({});
    },
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => app.pid,
    async () => undefined,
  );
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
  ...[request, row, start, onClose, privacy, , diagnostic]: OpenArgs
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
  const screens = script.screens!.map((shown) =>
    screen(
      Object.entries(shown).map(([testID, label], index) =>
        element(`e${index}`, label, { testID, kind: testID === 'field' ? 'input' : 'button' }),
      ),
    ),
  );
  const { deps } = walker(screens, agreeable());
  const send =
    (action: string) =>
    async (...args: unknown[]) => {
      const context = args.find((value) => value instanceof QaDispatchContext);
      (context as QaDispatchContext | undefined)?.authorize();
      event(`runner ${action}`);
      reached('send');
      return { ok: true, proven: true } as const;
    };
  Object.assign(deps, {
    row,
    start,
    privacy,
    platform: request.platform,
    captureScreen: async () => {
      const shown = screens[Math.min(count.send, screens.length - 1)];
      reached('read');
      return shown;
    },
    press: send('press'),
    fill: send('fill'),
    back: send('back'),
    hideDevMenu: send('hide-dev-menu'),
    ...(script.login
      ? {
          login: {
            marker: { id: 'login-screen' },
            block: { ...parsePlan(script.login).blocks![0], slug: 'login' },
          },
        }
      : {}),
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
    if (mine.some((change) => change.garble)) return write(`FORGED ${written}`);
    for (const [path, value] of mine.flatMap((change) => Object.entries(change.set ?? {}))) {
      const keys = path.split('.');
      const key = keys.pop()!;
      const owner = keys.reduce((node, part) => node[part], line.payload);
      if (value === null) delete owner[key];
      else owner[key] = value === 'NONCE' ? nonce : value;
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
  parsed.inputs.onRefusal((reason) => stop.begin(reason));
  await withInputs(parsed.inputs, () =>
    mainRequest(parsed.request, parsed.privacy, process.ppid, undefined, (...args) =>
      (script.screens ? walkApp : openApp)(...(args as unknown as OpenArgs)),
    ),
  );
}
