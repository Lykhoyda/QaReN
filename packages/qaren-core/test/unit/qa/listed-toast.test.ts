import '../../helpers/private-tmp.ts';
// Intent: QaReN's README, "Private texts on screen". On Android a listed text in a toast of the app counts like one on
// the screen, on every read and not only on that of an absence check, and a toast QaReN cannot read counts as a read
// that did not finish. The list still decides only what is published. The real session, walker, capture and Android
// reader client run; the reader's HTTP replies, Metro discovery, the bundle proof and the debugger socket are
// synthetic edges.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { element, screen } from './judgment-fixtures.ts';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;

// What the reader answers in `toast`, as ToastProbe.kt writes it; null is a reply without the field.
type Toast = Record<string, unknown> | null;
interface Case {
  listed?: string[];
  // The answer of every snapshot during the plan, and of those before its first line.
  toast: Toast;
  before?: Toast;
  typed?: string[];
  // Each snapshot's own reply is lost, and the reader hands it out again when asked.
  lost?: true;
  plan?: string;
}
interface Outcome {
  // What a list must leave alone.
  run: { verdict: string; steps: string[]; pictures: string[]; reads: number };
  failure: string;
  video: string;
  cause: unknown;
  listed?: { texts: number; seen?: unknown; unread?: unknown };
  // Whether each snapshot of the plan asked the reader for the toast.
  asked: boolean[];
}

const PLAN = '1. Wait for "note-screen"\n✓ "Board ready"\n✓ "Back"\n';

function walk(cases: Case[]): Outcome[] {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-listed-toast-'));
  const script = `
    import {mock} from 'node:test';
    const {okResult} = await import(${JSON.stringify(moduleUrl('utils'))});
    const edge = async (url, exports) => {
      const real = await import(url);
      mock.module(url, {namedExports: {...real, ...exports}});
    };
    await edge(${JSON.stringify(moduleUrl('cdp/discovery'))}, {waitForExactPortTargets: async () => {}});
    await edge(${JSON.stringify(moduleUrl('qa/prove'))}, {
      prove: async () => ({ok: true, scriptURL: 'http://127.0.0.1:8081/index.bundle', appModules: 3})});
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {clearDevOverlays: async () => okResult({})});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async function () {
      Object.defineProperty(this, 'isConnected', {value: true, configurable: true});
    };
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    const android = await import(${JSON.stringify(moduleUrl('runners/qaren-android-runner-client'))});
    const protocol = await import(${JSON.stringify(moduleUrl('runners/protocol'))});
    const {openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {parsePlan, preparePlan} = await import(${JSON.stringify(moduleUrl('qa/plan'))});
    const {runPlan} = await import(${JSON.stringify(moduleUrl('qa/walker'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const appId = 'com.example.synthetic';
    const deviceId = 'emulator-5784';
    const view = (index, depth, type, label, identifier, y, height) => ({index, depth,
      ...(index ? {parentIndex: depth - 1} : {}), type, label, identifier, packageName: appId, enabled: true,
      hittable: depth === 2, visibleToUser: true, clickable: type.endsWith('Button'), scrollable: false,
      rect: {x: 0, y, width: 1080, height}});
    const nodes = [
      view(0, 0, 'Application', '', '', 0, 2340),
      view(1, 1, 'Window', '', '', 0, 2340),
      view(2, 2, 'android.widget.TextView', 'Board ready', 'note-screen', 165, 82),
      view(3, 2, 'android.widget.Button', 'Back', 'back-out', 275, 121),
    ];
    const outcomes = [];
    for (const one of ${JSON.stringify(cases)}) {
      let toast = one.before === undefined ? {state: 'absent'} : one.before;
      let generation = 0;
      const asked = [];
      const kept = new Map();
      android._setFetchForTest(async (url, init) => {
        if (String(url).endsWith('/health'))
          return Response.json({ok: true, protocolVersion: protocol.RUNNER_PROTOCOL_VERSION,
            runnerVersion: protocol.getPluginVersion(), commands: protocol.REQUIRED_ANDROID_COMMANDS,
            capabilities: [...protocol.REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1']});
        const body = JSON.parse(String(init.body));
        if (body.command === 'status')
          return Response.json({ok: true, v: protocol.RUNNER_PROTOCOL_VERSION,
            data: {commandId: body.commandId, state: 'completed', result: kept.get(body.commandId)}});
        if (body.command !== 'snapshot') return Response.json({ok: true, data: {}});
        asked.push(body.includeToast === true);
        generation += 1;
        const reply = {ok: true, v: protocol.RUNNER_PROTOCOL_VERSION, data: {nodes, truncated: false,
          normalizationDroppedNodes: 0, snapshotGeneration: generation, pointScale: 2.75, keyboardVisible: false,
          ...(body.includeToast === true && toast ? {toast} : {})}};
        if (!one.lost) return Response.json(reply);
        kept.set(body.commandId, reply);
        throw new Error('socket hang up');
      });
      android._setAndroidRunnerStateForTest({hostPort: 22089, devicePort: 22089, pid: process.pid, deviceId,
        bundleId: appId, startedAt: 'now', protocolVersion: protocol.RUNNER_PROTOCOL_VERSION});
      const privacy = new ObservedPrivacy(one.typed ?? []);
      privacy.listTexts(one.listed ?? []);
      const plan = one.plan ?? ${JSON.stringify(PLAN)};
      const {blocks} = parsePlan(plan);
      let now = Date.now();
      const session = await openSession(
        {runId: 'synthetic-toast', t0: now, walkBudgetMs: 60_000, attachBudgetMs: 8_000, plan,
          prepared: preparePlan(plan, blocks), platform: 'android', appId, videoPolicy: 'strict',
          appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)},
          lease: 'synthetic-toast:0123456789abcdef0123456789abcdef',
          target: {deviceId, deviceName: 'Synthetic Android', metroPort: 8081,
            metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}, warmLane: true}},
        () => {}, () => {}, () => {}, privacy, undefined, () => {}, undefined,
        async () => 'loaded',
        () => async ({action, ...args}) => action === 'snapshot'
          ? android.runAndroid({command: 'snapshot', bundleId: appId, deviceId, ...args})
          : okResult({}),
        undefined, async () => 41, async () => undefined, async () => ({status: 'deferred', ms: 0}));
      if (one.before !== undefined) await session.deps.hideDevMenu();
      toast = one.toast;
      asked.length = 0;
      const pictures = [];
      const capture = session.deps.captureScreen;
      const ledger = await runPlan(blocks, {...session.deps,
        now: () => now,
        sleep: async (ms) => { now += ms; },
        screenshot: async (name) => { pictures.push(name); return name; },
        captureScreen: (options) => { now += 100; return capture(options); }});
      await session.close();
      outcomes.push({
        run: {verdict: ledger.verdict, steps: ledger.steps.map((s) => [s.line, s.outcome].join(' ')), pictures,
          reads: asked.length},
        failure: String(ledger.failure?.seen ?? ''), video: ledger.videoPublication,
        cause: ledger.mediaWithheld?.video ?? null, listed: ledger.listed, asked});
    }
    console.log('OUT ' + JSON.stringify(outcomes));
    process.exit(0);
  `;
  try {
    const child = spawnSync(
      'bash',
      [
        join(root, 'scripts/qaren-sim-sandbox.sh'),
        process.execPath,
        '--experimental-test-module-mocks',
        '--input-type=module',
        '-e',
        script,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          QAREN_SANDBOX_DIR: join(scratch, 'sandbox'),
          QAREN_HOME: join(scratch, 'home'),
          QAREN_DEVICE_LEASE: 'synthetic-toast:0123456789abcdef0123456789abcdef',
          TYPESAFE_API_KEY: '',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    const out = /^OUT (.*)$/m.exec(child.stdout)?.[1];
    assert.ok(out, child.stderr + child.stdout);
    return JSON.parse(out);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const TULIP: Toast = { state: 'shown', text: 'Tulip total' };
const ABSENCE = '1. Wait for "note-screen"\n✓ "Tulip total" is not on screen\n';
const LIST = ['Tulip total'];
const seenAt = (line: number) => ({ source: 'listed-text', line });

test('a listed text in a toast holds the clip on any read, also one of an absence check, and changes no verdict', () => {
  const [plain, listed, plainAbsence, listedAbsence] = walk([
    { toast: TULIP },
    { toast: TULIP, listed: LIST },
    { toast: TULIP, plan: ABSENCE },
    { toast: TULIP, plan: ABSENCE, listed: LIST },
  ]);
  assert.equal(plain.run.verdict, 'PASS');
  assert.equal(plain.video, 'eligible');
  assert.equal(listed.video, 'withheld-privacy');
  assert.deepEqual(listed.cause, { reason: 'listed-private', ...seenAt(1) });
  // The CLI keeps the failing step's picture back whenever the ledger names a sighting or an unread line.
  assert.deepEqual(listed.listed, { texts: 1, seen: seenAt(1) });
  assert.deepEqual(listed.run, plain.run);

  assert.equal(plainAbsence.run.verdict, 'FAIL');
  assert.deepEqual(listedAbsence.run, plainAbsence.run);
  assert.match(listedAbsence.failure, /is still on screen in a toast/);
  assert.equal(listedAbsence.video, 'withheld-privacy');
  assert.deepEqual(listedAbsence.listed, { texts: 1, seen: seenAt(1) });
});

test('a toast that waits its turn counts as seen, and other words or no toast keep the clip', () => {
  const [queued, pending, other, none] = walk([
    { toast: { state: 'shown', text: 'Saved', queuedTexts: ['Tulip total'] }, listed: LIST },
    { toast: { state: 'pending', text: 'Tulip total' }, listed: LIST },
    { toast: { state: 'shown', text: 'Saved', queuedTexts: ['Copied'] }, listed: LIST },
    { toast: { state: 'absent' }, listed: LIST },
  ]);
  for (const one of [queued, pending]) {
    assert.deepEqual(one.listed, { texts: 1, seen: seenAt(1) });
    assert.equal(one.video, 'withheld-privacy');
  }
  for (const one of [other, none]) {
    assert.deepEqual(one.listed, { texts: 1 });
    assert.equal(one.video, 'eligible');
  }
});

test('a toast that cannot be read, or that the reader leaves out, counts as a read that did not finish', () => {
  const toasts: Toast[] = [
    { state: 'unreadable', reason: 'custom' },
    { state: 'unreadable', reason: 'probe-unavailable' },
    { state: 'shown', text: 'Saved', queuedUnreadable: true },
    { state: 'somewhere' },
    null,
  ];
  walk(toasts.map((toast) => ({ toast, listed: LIST }))).forEach((one, i) => {
    const about = JSON.stringify(toasts[i]);
    assert.equal(one.run.verdict, 'PASS', about);
    assert.deepEqual(one.listed, { texts: 1, unread: { line: 1 } }, about);
    assert.deepEqual(one.cause, { reason: 'listed-unread', line: 1 }, about);
  });
});

test('a toast counts on a snapshot from before the first line and on one whose reply came back late', () => {
  const [before, late] = walk([
    { before: TULIP, toast: { state: 'absent' }, listed: LIST },
    { toast: TULIP, listed: LIST, lost: true },
  ]);
  for (const one of [before, late]) {
    assert.equal(one.run.verdict, 'PASS', one.failure);
    assert.deepEqual(one.listed, { texts: 1, seen: seenAt(1) });
  }
});

test('without a list no read asks for a toast, and one read for the list alone is no echo of a typed value', () => {
  const typed = {
    toast: { state: 'shown', text: 'Signed in as pilot-user' },
    typed: ['pilot-user'],
  };
  const [plain, listed] = walk([typed, { ...typed, listed: LIST }]);
  assert.ok(plain.asked.length > 0);
  assert.ok(plain.asked.every((asked) => !asked));
  assert.ok(listed.asked.every(Boolean));
  assert.deepEqual(listed.run, plain.run);
  assert.equal(listed.video, 'eligible');
});

// After a saved login the clip starts on the newest look at the screen. Android draws a toast for a moment longer than
// it reports it, so the look right after it was reported can still show it.
test('a clip that starts on a toast, or right after the last read of one, is held, and a later one is not', () => {
  const nodes = [
    { index: 0, type: 'StaticText', label: 'Home', rect: { x: 0, y: 0, width: 9, height: 9 } },
  ];
  const at = (...toasts: Toast[]) => {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(LIST);
    for (const toast of toasts) {
      privacy.watchSnapshot(nodes, 3, toast as never);
      privacy.watchRead(screen([element('@home', 'Home')]), 3);
    }
    privacy.startWindow(5);
    return privacy.listedCause('window');
  };
  const gone = { state: 'absent' };
  assert.deepEqual(at(gone, TULIP), { reason: 'listed-private', ...seenAt(5) });
  assert.deepEqual(at(TULIP, gone), { reason: 'listed-private', ...seenAt(5) });
  assert.deepEqual(at({ state: 'unreadable', reason: 'custom' }), {
    reason: 'listed-unread',
    line: 5,
  });
  assert.equal(at(TULIP, gone, gone), undefined);
});
