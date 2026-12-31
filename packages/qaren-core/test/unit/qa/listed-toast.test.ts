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
  // The answer of every snapshot from this plan line on; a snapshot of an earlier line finds no toast.
  toast: Toast;
  from?: number;
  // The answers of the snapshots before the first line, each this long after the one before it: while the dev overlays
  // are cleared, which the clip never shows, and after that.
  clearing?: Look[];
  opened?: Look[];
  // Recovery hides the dev menu once during the first line, and its snapshots get this answer or are refused.
  menu?: Toast | 'refused';
  typed?: string[];
  // Each snapshot's first reply is lost. The reader's journal keeps no snapshot, so it is taken again, too late for the
  // toast.
  lost?: true;
  // The first look from line `from` on is answered before its toast is read. The next answer brings what that read found,
  // or that answer is lost, or none ever brings it.
  late?: Toast | 'lost' | 'never';
  // Every answer brings this toast, late for a look of another run.
  stray?: Toast;
  plan?: string;
}
interface Look {
  toast: Toast;
  afterMs?: number;
}
interface Outcome {
  // What a list must leave alone, also in the requests: anything else in one could make the reader answer later.
  run: { verdict: string; steps: string[]; pictures: string[]; requests: unknown[] };
  failure: string;
  video: string;
  cause: unknown;
  listed?: { texts: number; before?: true; seen?: unknown; unread?: unknown };
  // Whether each snapshot of the plan asked for the toast that its answer does not wait for.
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
    // The clock moves only with the looks, so that how long a toast has been gone does not depend on the computer.
    let toast, elapsed = performance.now();
    performance.now = () => elapsed;
    const look = async (looks, snapshot) => {
      for (const one of looks ?? []) {
        toast = one.toast;
        elapsed += one.afterMs ?? 0;
        await snapshot();
      }
    };
    let clearing;
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {
      clearDevOverlays: async (overlays) => {
        await look(clearing, overlays.observeDevOverlay);
        return okResult({});
      }});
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
      toast = {state: 'absent'};
      clearing = one.clearing;
      let generation = 0;
      let retried = false;
      let planning = false;
      let owed;
      const requests = [];
      android._setFetchForTest(async (url, init) => {
        if (String(url).endsWith('/health'))
          return Response.json({ok: true, protocolVersion: protocol.RUNNER_PROTOCOL_VERSION,
            runnerVersion: protocol.getPluginVersion(), commands: protocol.REQUIRED_ANDROID_COMMANDS,
            capabilities: [...protocol.REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1']});
        const body = JSON.parse(String(init.body));
        if (body.command === 'status') {
          retried = true;
          return Response.json({ok: true, v: protocol.RUNNER_PROTOCOL_VERSION,
            data: {commandId: body.commandId, state: 'completed'}});
        }
        if (body.command !== 'snapshot') return Response.json({ok: true, data: {}});
        const {commandId, toastBeside, ...request} = body;
        requests.push({...request, asked: toastBeside === true});
        const isLate = planning && one.late !== undefined && owed === undefined;
        const brings = isLate || one.late === 'never' ? undefined : owed;
        if (isLate) owed = commandId;
        else if (owed) owed = '';
        if (brings && one.late === 'lost') throw new Error('socket hang up');
        const earlier = {...(one.stray ? {'c-of-another-run': one.stray} : {}), ...(brings ? {[brings]: one.late} : {})};
        const menu = one.menu !== undefined && body.qaReadOnly !== true;
        if (menu && one.menu === 'refused')
          return Response.json({ok: false, v: protocol.RUNNER_PROTOCOL_VERSION,
            error: {code: 'COMMAND_FAILED', message: 'the snapshot could not be taken'}});
        if (one.lost && !retried) throw new Error('socket hang up');
        const shown = one.lost ? {state: 'absent'} : menu ? one.menu : toast;
        retried = false;
        generation += 1;
        return Response.json({ok: true, v: protocol.RUNNER_PROTOCOL_VERSION, data: {nodes, truncated: false,
          normalizationDroppedNodes: 0,
          ...(body.qaReadOnly ? {snapshotGeneration: generation, pointScale: 2.75, keyboardVisible: false} : {}),
          ...(toastBeside ? {earlierToasts: earlier} : {}),
          ...((body.includeToast || toastBeside) && shown
            ? {toast: isLate ? {state: 'unreadable', reason: 'late'} : shown} : {})}});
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
      await look(one.opened, () => session.deps.hideDevMenu());
      toast = {state: 'absent'};
      requests.length = 0;
      const pictures = [];
      const {captureScreen: capture, continuityLine} = session.deps;
      let hidden = one.menu === undefined;
      const ledger = await runPlan(blocks, {...session.deps,
        continuityLine: (line) => {
          if (line >= (one.from ?? 1)) {
            toast = one.toast;
            planning = true;
          }
          continuityLine(line);
        },
        now: () => now,
        sleep: async (ms) => { now += ms; },
        screenshot: async (name) => { pictures.push(name); return name; },
        captureScreen: async (options) => {
          now += 100;
          if (!hidden) {
            hidden = true;
            await session.deps.hideDevMenu();
          }
          return capture(options);
        }});
      await session.close();
      outcomes.push({
        run: {verdict: ledger.verdict, steps: ledger.steps.map((s) => [s.line, s.outcome].join(' ')), pictures,
          requests: requests.map(({asked, ...request}) => request)},
        failure: String(ledger.failure?.seen ?? ''), video: ledger.videoPublication,
        cause: ledger.mediaWithheld?.video ?? null, listed: ledger.listed,
        asked: requests.map(({asked}) => asked)});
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
const GONE: Toast = { state: 'absent' };
const ABSENCE = '1. Wait for "note-screen"\n✓ "Board ready"\n✓ "Tulip total" is not on screen\n';
const LIST = ['Tulip total'];
const seenAt = (line: number) => ({ source: 'listed-text', line });

test('a listed text in a toast holds the clip on any read and changes no verdict', () => {
  const [plain, listed] = walk([{ toast: TULIP }, { toast: TULIP, listed: LIST }]);
  assert.equal(plain.run.verdict, 'PASS');
  assert.equal(plain.video, 'eligible');
  assert.equal(listed.video, 'withheld-privacy');
  assert.deepEqual(listed.cause, { reason: 'listed-private', ...seenAt(1) });
  assert.deepEqual(listed.listed, { texts: 1, seen: seenAt(1) });
  assert.deepEqual(listed.run, plain.run);
});

test('a toast that only the read of a failing absence check meets holds the clip and the picture of that failure', () => {
  const [plain, listed] = walk([
    { toast: TULIP, from: 3, plan: ABSENCE },
    { toast: TULIP, from: 3, plan: ABSENCE, listed: LIST },
  ]);
  assert.equal(plain.run.verdict, 'FAIL');
  assert.deepEqual(plain.run.steps, ['1 pass', '2 pass', '3 fail']);
  assert.equal(plain.video, 'eligible');
  assert.deepEqual(listed.run, plain.run);
  assert.match(listed.failure, /is still on screen in a toast/);
  // An absence check waits for its toast, so no read that nobody waits for may answer it.
  const waits = (request: unknown) => (request as { includeToast?: true }).includeToast === true;
  assert.ok(listed.run.requests.some(waits));
  assert.deepEqual(
    listed.asked,
    listed.run.requests.map((request) => !waits(request)),
  );
  assert.equal(listed.video, 'withheld-privacy');
  assert.deepEqual(listed.cause, { reason: 'listed-private', ...seenAt(3) });
  // The CLI keeps the failing step's picture back whenever the ledger names a sighting or an unread line.
  assert.ok(listed.run.pictures.length > 0);
  assert.deepEqual(listed.listed, { texts: 1, seen: seenAt(3) });
});

test('a toast that waits its turn counts as seen, and other words or no toast keep the clip', () => {
  const [queued, pending, other, none] = walk([
    { toast: { state: 'shown', text: 'Saved', queuedTexts: ['Tulip total'] }, listed: LIST },
    { toast: { state: 'pending', text: 'Tulip total' }, listed: LIST },
    { toast: { state: 'shown', text: 'Saved', queuedTexts: ['Copied'] }, listed: LIST },
    { toast: GONE, listed: LIST },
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
    { state: 'shown', text: 'Saved', queuedTexts: 'Tulip total' },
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

test('a queue the reader garbled leaves the absence check that reads it as it was', () => {
  const saved = { state: 'shown', text: 'Saved' };
  const garbled = { ...saved, queuedTexts: 'Tulip total' };
  const [alone, plain, listed] = walk([
    { toast: saved, plan: ABSENCE },
    { toast: garbled, plan: ABSENCE },
    { toast: garbled, plan: ABSENCE, listed: LIST },
  ]);
  assert.equal(plain.failure, alone.failure);
  for (const one of [plain, listed]) assert.deepEqual(one.run, alone.run);
  assert.deepEqual(listed.listed, { texts: 1, unread: { line: 1 } });
});

test('a snapshot that never brought its toast back counts as unread, however clean the one taken after it is', () => {
  const [plain, lost, refused] = walk([
    { toast: TULIP, lost: true },
    { toast: TULIP, lost: true, listed: LIST },
    { toast: GONE, menu: 'refused', listed: LIST },
  ]);
  assert.equal(plain.run.verdict, 'PASS', plain.failure);
  assert.deepEqual(lost.run, plain.run);
  for (const one of [lost, refused]) {
    assert.deepEqual(one.listed, { texts: 1, unread: { line: 1 } });
    assert.deepEqual(one.cause, { reason: 'listed-unread', line: 1 });
  }
});

test('a toast that is late for its look counts once a later answer brings it, and as unread when none does', () => {
  const fails = '1. Wait for "note-screen"\n✓ "Board ready"\n✓ "Nowhere"\n';
  const [quiet, seen, unreadable, missing, stray, lost, plain, failing] = walk([
    { toast: GONE, late: GONE, listed: LIST },
    { toast: GONE, late: TULIP, listed: LIST },
    { toast: GONE, late: { state: 'unreadable', reason: 'probe-unavailable' }, listed: LIST },
    { toast: GONE, late: 'never', stray: TULIP, listed: LIST },
    { toast: GONE, stray: TULIP, listed: LIST },
    { toast: GONE, late: 'lost', listed: LIST },
    { toast: GONE, plan: fails },
    { toast: GONE, late: TULIP, from: 3, plan: fails, listed: LIST },
  ]);
  for (const one of [quiet, stray]) {
    assert.equal(one.run.verdict, 'PASS', one.failure);
    assert.deepEqual(one.listed, { texts: 1 });
    assert.equal(one.video, 'eligible');
  }
  assert.deepEqual(seen.listed, { texts: 1, seen: seenAt(1) });
  assert.deepEqual(seen.cause, { reason: 'listed-private', ...seenAt(1) });
  for (const one of [unreadable, missing]) {
    assert.deepEqual(one.listed, { texts: 1, unread: { line: 1 } });
    assert.deepEqual(one.cause, { reason: 'listed-unread', line: 1 });
  }
  // The answer that was lost is a look of line 2, and unread itself.
  assert.deepEqual(lost.listed, { texts: 1, unread: { line: 2 } });
  assert.deepEqual(plain.run.steps, ['1 pass', '2 pass', '3 fail']);
  assert.deepEqual(failing.run, plain.run);
  // The CLI keeps the failing step's picture back whenever the ledger names a sighting or an unread line.
  assert.ok(failing.run.pictures.length > 0);
  assert.deepEqual(failing.listed, { texts: 1, seen: seenAt(3) });
  assert.equal(failing.video, 'withheld-privacy');
});

test('a toast that only the snapshots of hiding the dev menu meet during a step counts, and the step stays the same', () => {
  const [plain, listed] = walk([
    { toast: GONE, menu: TULIP },
    { toast: GONE, menu: TULIP, listed: LIST },
  ]);
  assert.equal(plain.run.verdict, 'PASS', plain.failure);
  assert.deepEqual(listed.run, plain.run);
  assert.deepEqual(listed.listed, { texts: 1, seen: seenAt(1) });
  assert.equal(listed.video, 'withheld-privacy');
});

test('without a list no read asks for a toast, and one read for the list alone is no echo of a typed value', () => {
  const typed = {
    toast: { state: 'shown', text: 'Signed in as pilot-user' },
    typed: ['pilot-user'],
  };
  const [plain, listed] = walk([typed, { ...typed, listed: LIST }]);
  assert.ok(plain.asked.length > 0);
  assert.ok(plain.asked.every((asked) => !asked));
  assert.ok(plain.run.requests.every((request) => !('includeToast' in (request as object))));
  assert.ok(listed.asked.every(Boolean));
  assert.deepEqual(listed.run, plain.run);
  assert.equal(listed.video, 'eligible');
});

// The clip starts once the dev overlays are cleared. Android draws a toast for a moment longer than it reports it:
// 500 ms on Android 10 and older, half of that since.
test('a toast from before the first line counts while the clip can still show it, by time and not by the number of looks', () => {
  const quick = [{ toast: TULIP }, { toast: GONE }, { toast: GONE }, { toast: GONE }];
  const [shown, fading, faded, opened, late] = walk([
    { toast: GONE, listed: LIST, clearing: [{ toast: TULIP }] },
    { toast: GONE, listed: LIST, clearing: quick },
    { toast: GONE, listed: LIST, clearing: [...quick, { toast: GONE, afterMs: 600 }] },
    { toast: GONE, listed: LIST, opened: [...quick, { toast: GONE, afterMs: 600 }] },
    { toast: GONE, listed: LIST, lost: true, clearing: [{ toast: GONE }] },
  ]);
  for (const one of [shown, fading, opened]) {
    assert.equal(one.run.verdict, 'PASS', one.failure);
    assert.deepEqual(one.listed, { texts: 1, before: true, seen: seenAt(1) });
  }
  // The recording can still hold its frame, so the CLI must know of it.
  assert.deepEqual(faded.listed, { texts: 1, before: true });
  assert.equal(faded.video, 'eligible');
  assert.deepEqual(late.listed, { texts: 1, before: true, unread: { line: 1 } });
});

test('a toast that is late for a look before the first line counts there and in the plan', () => {
  const late = (toast?: Toast) => {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(LIST, () => 0);
    privacy.watchToast({ state: 'unreadable', reason: 'late' }, undefined, 'c-1');
    privacy.watchFirstLine(1, 0);
    if (toast) privacy.watchLateToast('c-1', toast as never, 2);
    return privacy.listedSummary();
  };
  assert.deepEqual(late(), { texts: 1, before: true, unread: { line: 1 } });
  assert.deepEqual(late(TULIP), { texts: 1, before: true, seen: seenAt(2) });
  assert.deepEqual(late(GONE), { texts: 1 });
});

test('a late toast belongs to its own look, whose line it names, and to no other look or run', () => {
  const privacy = new ObservedPrivacy();
  privacy.listTexts(LIST, () => 0);
  for (const line of [2, 3])
    privacy.watchToast({ state: 'unreadable', reason: 'late' }, line, `c-${line}`);
  privacy.watchLateToast('c-2', GONE as never, 4);
  for (const other of ['c-2', 'c-of-another-run']) privacy.watchLateToast(other, TULIP as never, 4);
  assert.deepEqual(privacy.listedSummary(), { texts: 1, unread: { line: 3 } });
  privacy.startWindow(5);
  assert.deepEqual(privacy.listedCause('window'), { reason: 'listed-unread', line: 3 });
  privacy.watchLateToast('c-3', TULIP as never, 5);
  assert.deepEqual(privacy.listedSummary(), { texts: 1, seen: seenAt(3) });
  assert.equal(privacy.listedCause('window')?.reason, 'listed-private');
});

test('a clip that starts after a saved login is held while a toast from before it can still show', () => {
  const at = (...looks: Look[]) => {
    let now = 0;
    const privacy = new ObservedPrivacy();
    privacy.listTexts(LIST, () => now);
    for (const { toast, afterMs = 0 } of looks) {
      now += afterMs;
      privacy.watchToast(toast as never, 3);
      privacy.watchRead(screen([element('@home', 'Home')]), 3);
    }
    privacy.startWindow(5);
    return privacy.listedCause('window');
  };
  const seen = { reason: 'listed-private', ...seenAt(5) };
  const custom = { state: 'unreadable', reason: 'custom' };
  assert.deepEqual(at({ toast: GONE }, { toast: TULIP }), seen);
  assert.deepEqual(at({ toast: TULIP }, { toast: GONE, afterMs: 2_000 }), seen);
  assert.deepEqual(
    at({ toast: TULIP }, { toast: GONE, afterMs: 100 }, { toast: GONE, afterMs: 100 }),
    seen,
  );
  assert.deepEqual(at({ toast: custom }, { toast: GONE, afterMs: 100 }), {
    reason: 'listed-unread',
    line: 5,
  });
  assert.equal(at({ toast: TULIP }, { toast: GONE }, { toast: GONE, afterMs: 500 }), undefined);
});
