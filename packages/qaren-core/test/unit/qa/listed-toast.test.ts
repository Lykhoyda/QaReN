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
  // How long after the last of the cleared overlays the clip starts.
  clipAfterMs?: number;
  // Recovery hides the dev menu once during the first line, and its snapshots get this answer or are refused.
  menu?: Toast | 'refused';
  typed?: string[];
  // Each snapshot's first reply is lost. The reader's journal keeps no snapshot, so it is taken again, too late for the
  // toast.
  lost?: true;
  // The first look from line `from` on is answered before its toast is read. The next answer brings what that read found,
  // or that answer is lost, or none ever brings it.
  late?: Toast | 'lost' | 'never';
  // The screen took so long that the toast an absence check waited for says nothing about the time before it.
  stale?: true;
  // Every answer brings this toast, late for a look of another run.
  stray?: Toast;
  // From line `from` on, every look is answered before its toast is read, and the next answer brings it: no toast. For
  // the plan's last look that is one after the last step, which brings this or nothing and has a toast of its own.
  last?: { brings?: Toast; own: Toast | 'lost' | 'refused' | 'slow' };
  // The run is stopped once the row of this line is out.
  stopAfter?: number;
  // The run goes through the core's own entry point, with the limits the CLI gives it.
  limits?: { walkBudgetMs: number; stepBudgetMs: number };
  plan?: string;
}
interface Look {
  toast: Toast;
  afterMs?: number;
  // It is answered before its toast is read, and the answer of so many looks later brings what that read found.
  late?: number;
  // It was asked for before the look above it was answered, and is answered after that one.
  overlaps?: true;
}
interface Outcome {
  // What a list must leave alone, also in the requests: anything else in one could make the reader answer later.
  run: {
    verdict: string;
    steps: string[];
    pictures: string[];
    requests: unknown[];
    interrupted?: boolean;
  };
  failure: string;
  video: string;
  cause: unknown;
  listed?: { texts: number; before?: true; seen?: unknown; unread?: unknown };
  // Whether each snapshot of the plan asked for the toast that its answer does not wait for.
  asked: boolean[];
  // Whether each snapshot after the last step waits for its own toast, and how long the run did, in real time.
  extra: boolean[];
  waitedMs: number;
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
    let toast, late, elapsed = performance.now();
    performance.now = () => elapsed;
    let hold;
    const ask = (one, snapshot) => {
      toast = one.toast;
      late = one.late && {looks: one.late, toast: one.toast};
      return snapshot();
    };
    const look = async (looks = [], snapshot) => {
      for (const [i, one] of looks.entries()) {
        const next = looks[i + 1];
        if (one.overlaps) continue;
        elapsed += one.afterMs ?? 0;
        let held, answer;
        if (next?.overlaps)
          await new Promise((arrived) => {
            hold = () => new Promise((resolve) => { answer = resolve; arrived(); });
            held = ask(next, snapshot);
          });
        await ask(one, snapshot);
        if (!held) continue;
        elapsed += next.afterMs ?? 0;
        answer();
        await held;
      }
    };
    let clearing, clipAfterMs;
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {
      clearDevOverlays: async (overlays) => {
        await look(clearing, overlays.observeDevOverlay);
        elapsed += clipAfterMs;
        return okResult({});
      }});
    await edge(${JSON.stringify(moduleUrl('handlers/device-session'))}, {androidAppProcessIds: async () => [41]});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async function () {
      Object.defineProperty(this, 'isConnected', {value: true, configurable: true});
    };
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    const android = await import(${JSON.stringify(moduleUrl('runners/qaren-android-runner-client'))});
    const protocol = await import(${JSON.stringify(moduleUrl('runners/protocol'))});
    const {mainRequest, openSession, stop} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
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
    // The entry point writes its result last on stdout, and then ends the process.
    const {exit, stdout} = process, print = stdout.write.bind(stdout);
    let wire, ended;
    stdout.write = (line, written) => { wire = line || wire; written?.(); return true; };
    process.exit = () => ended();
    const outcomes = [];
    for (const one of ${JSON.stringify(cases)}) {
      toast = {state: 'absent'};
      clearing = one.clearing;
      clipAfterMs = one.clipAfterMs ?? 0;
      let generation = 0, waitedMs = 0, retried = false, planning = false, ending = false;
      const owed = [], requests = [], extra = [], rows = [], pictures = [];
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
        if (ending) extra.push(body.includeToast === true);
        else requests.push({...request, asked: toastBeside === true});
        for (const each of owed) each.looks -= 1;
        const due = owed.filter(({looks}) => looks === 0);
        const end = ending ? one.last : undefined;
        if (end) for (const each of due) each.toast = end.brings;
        else if (one.last && planning && !body.includeToast) late = {looks: 1, toast: {state: 'absent'}};
        const isLate = late !== undefined && !body.includeToast;
        if (isLate) {
          owed.push({commandId, ...late});
          late = undefined;
        }
        if (end?.own === 'slow')
          await new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
          });
        if (end?.own === 'lost' || due.some((each) => each.toast === 'lost')) throw new Error('socket hang up');
        const earlier = {...(one.stray ? {'c-of-another-run': one.stray} : {}),
          ...Object.fromEntries(due.map((each) => [each.commandId, each.toast]))};
        const menu = one.menu !== undefined && body.qaReadOnly !== true;
        if (end?.own === 'refused' || (menu && one.menu === 'refused'))
          return Response.json({ok: false, v: protocol.RUNNER_PROTOCOL_VERSION,
            error: {code: 'COMMAND_FAILED', message: 'the snapshot could not be taken'}});
        if (one.lost && !retried) throw new Error('socket hang up');
        const shown = one.lost ? {state: 'absent'} : menu ? one.menu : end ? end.own : toast;
        retried = false;
        generation += 1;
        const held = hold;
        hold = undefined;
        await held?.();
        return Response.json({ok: true, v: protocol.RUNNER_PROTOCOL_VERSION, data: {nodes, truncated: false,
          normalizationDroppedNodes: 0,
          ...(body.qaReadOnly ? {snapshotGeneration: generation, pointScale: 2.75, keyboardVisible: false} : {}),
          ...(toastBeside ? {earlierToasts: earlier} : {}),
          ...(body.includeToast && one.stale ? {toastStale: true} : {}),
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
      const request = {runId: 'synthetic-toast', t0: now, walkBudgetMs: 60_000, attachBudgetMs: 8_000, plan,
        prepared: preparePlan(plan, blocks), platform: 'android', appId, videoPolicy: 'strict', ...one.limits,
        appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)},
        lease: 'synthetic-toast:0123456789abcdef0123456789abcdef',
        target: {deviceId, deviceName: 'Synthetic Android', metroPort: 8081,
          metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}}};
      const open = async (...given) => {
        const session = await openSession(...given,
          async () => 'loaded',
          () => async ({action, ...args}) => action === 'snapshot'
            ? android.runAndroid({command: 'snapshot', bundleId: appId, deviceId, ...args})
            : okResult({}),
          undefined, async () => 41, async () => undefined, async () => ({status: 'deferred', ms: 0}));
        await look(one.opened, () => session.deps.hideDevMenu());
        toast = {state: 'absent'};
        requests.length = 0;
        const {captureScreen: capture, continuityLine} = session.deps;
        let hidden = one.menu === undefined;
        return {...session, deps: {...session.deps,
          continuityLine: (line) => {
            if (line >= (one.from ?? 1)) {
              toast = one.toast;
              if (!planning && one.late !== undefined)
                late = {looks: one.late === 'never' ? Infinity : 1, toast: one.late};
              planning = true;
            }
            continuityLine(line);
          },
          finishToastReads: async () => {
            const from = Date.now();
            ending = true;
            await session.deps.finishToastReads();
            ending = false;
            waitedMs = Date.now() - from;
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
          }}};
      };
      let ledger;
      if (one.limits) {
        ledger = await new Promise((resolve, reject) => {
          ended = () => resolve(JSON.parse(wire).payload);
          mainRequest(request, privacy, process.ppid, undefined, open).catch(reject);
        });
      } else {
        const session = await open(request, (row) => {
          rows.push(row);
          if (row.line === one.stopAfter) stop.begin();
        }, () => {}, () => {}, privacy, undefined, () => {}, undefined);
        ledger = await stop.track(() => runPlan(blocks, session.deps)).catch((error) => {
          if (!stop.stopping) throw error;
          return {verdict: error.code, steps: rows};
        });
        if (stop.stopping) await stop.drained(1_000);
        await session.close();
      }
      outcomes.push({
        run: {verdict: ledger.verdict, steps: ledger.steps.map((s) => [s.line, s.outcome].join(' ')), pictures,
          requests: requests.map(({asked, ...request}) => request), interrupted: ledger.publicationInterrupted},
        failure: String(ledger.failure?.seen ?? ''), video: ledger.videoPublication,
        cause: ledger.mediaWithheld?.video ?? null, listed: ledger.listed,
        asked: requests.map(({asked}) => asked), extra, waitedMs});
    }
    print('OUT ' + JSON.stringify(outcomes) + '\\n');
    exit(0);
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
const CUSTOM: Toast = { state: 'unreadable', reason: 'custom' };
const ABSENCE = '1. Wait for "note-screen"\n✓ "Board ready"\n✓ "Tulip total" is not on screen\n';
const FAILS = '1. Wait for "note-screen"\n✓ "Board ready"\n✓ "Nowhere"\n';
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
  assert.ok(listed.asked.every(Boolean));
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
  const [quiet, seen, unreadable, missing, stray, lost, plain, failing] = walk([
    { toast: GONE, late: GONE, listed: LIST },
    { toast: GONE, late: TULIP, listed: LIST },
    { toast: GONE, late: { state: 'unreadable', reason: 'probe-unavailable' }, listed: LIST },
    { toast: GONE, late: 'never', stray: TULIP, listed: LIST },
    { toast: GONE, stray: TULIP, listed: LIST },
    { toast: GONE, late: 'lost', listed: LIST },
    { toast: GONE, plan: FAILS },
    { toast: GONE, late: TULIP, from: 3, plan: FAILS, listed: LIST },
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

test('an absence check that ends the plan brings what was late before it, and is judged by its own toast', () => {
  const [plain, clean, seen] = walk([
    { toast: GONE, plan: ABSENCE },
    { toast: GONE, plan: ABSENCE, from: 2, late: GONE, listed: LIST },
    { toast: GONE, plan: ABSENCE, from: 2, late: TULIP, listed: LIST },
  ]);
  // Without React's text, which the synthetic debugger does not have, the check polls until its time is up.
  assert.match(plain.failure, /^CHECK_UNSURE/);
  for (const one of [clean, seen]) {
    assert.deepEqual(one.run, plain.run);
    assert.equal(one.failure, plain.failure.replace('Tulip total', '•••'));
  }
  assert.deepEqual(clean.listed, { texts: 1 });
  assert.equal(clean.video, 'eligible');
  assert.deepEqual(seen.listed, { texts: 1, seen: seenAt(2) });
  assert.equal(seen.video, 'withheld-privacy');
});

// Source: the README's promises that a toast read which is still out after the last step gets one more look, of 2 s at
// most, that a toast none brings counts as unread, and that the list changes no verdict.
test('one more look after the last step frees clip and picture only when the late toast and its own are clean', () => {
  const failing = { toast: GONE, plan: FAILS };
  const saved = { state: 'shown', text: 'Saved' };
  const seen = { seen: seenAt(3) };
  const unread = { unread: { line: 3 } };
  const cases: [last: Case['last'], held: object][] = [
    [{ brings: GONE, own: GONE }, {}],
    [{ brings: saved, own: saved }, {}],
    [{ brings: TULIP, own: GONE }, seen],
    [{ brings: GONE, own: TULIP }, seen],
    [{ brings: { state: 'unreadable', reason: 'probe-unavailable' }, own: GONE }, unread],
    [{ brings: GONE, own: CUSTOM }, unread],
    [{ brings: GONE, own: null }, unread],
    [{ own: GONE }, unread],
    [{ brings: GONE, own: 'lost' }, unread],
    [{ brings: GONE, own: 'refused' }, unread],
  ];
  const [plain, ...listed] = walk([
    failing,
    ...cases.map(([last]) => ({ ...failing, listed: LIST, last })),
  ]);
  assert.deepEqual(plain.run.steps, ['1 pass', '2 pass', '3 fail']);
  assert.ok(plain.run.pictures.length > 0);
  assert.equal(plain.run.interrupted, false);
  listed.forEach((one, i) => {
    const [last, held] = cases[i];
    const about = JSON.stringify(last);
    assert.deepEqual(one.run, plain.run, about);
    assert.equal(one.failure, plain.failure, about);
    assert.deepEqual(one.extra, [true], about);
    // The CLI keeps the failing step's picture back whenever the ledger names a sighting or an unread line.
    assert.deepEqual(one.listed, { texts: 1, ...held }, about);
    assert.equal(one.video, Object.keys(held).length ? 'withheld-privacy' : 'eligible', about);
  });
});

test('a passed run gets that look only for a toast read that is out, and a stopped run or one without a list never', () => {
  const last = { brings: GONE, own: GONE };
  const [late, unlisted, ...done] = walk([
    { toast: GONE, listed: LIST, last },
    { toast: GONE, last },
    { toast: GONE, listed: LIST },
    // The absence check waits for its own toast, and its answer brings the one before it.
    { toast: GONE, listed: LIST, plan: ABSENCE, last },
  ]);
  assert.equal(unlisted.run.verdict, 'PASS', unlisted.failure);
  assert.deepEqual(late.run, unlisted.run);
  assert.deepEqual(late.extra, [true]);
  for (const one of [unlisted, ...done]) assert.deepEqual(one.extra, []);
  for (const one of [late, ...done]) assert.deepEqual(one.listed, { texts: 1 });
  for (const [stopAfter, steps] of [
    [2, ['1 pass', '2 pass']],
    [3, ['1 pass', '2 pass', '3 pass']],
  ] as const) {
    // A stop is for the whole process, so each run has its own.
    const [plain] = walk([{ toast: GONE, stopAfter }]);
    const [listed] = walk([{ toast: GONE, stopAfter, listed: LIST, last }]);
    assert.equal(plain.run.verdict, 'RUN_CANCELLED');
    assert.deepEqual(plain.run.steps, steps);
    assert.deepEqual(listed.run, plain.run);
    assert.deepEqual(listed.extra, []);
  }
});

// Source: the README's promises that the list changes no verdict, and that the look after the last step is left out when
// either limit leaves the run less than 32 s.
test('a look after the last step that hangs changes no result, and without 32 s left there is none', () => {
  const limits = { walkBudgetMs: 60_000, stepBudgetMs: 32_000 };
  for (const plan of [PLAN, FAILS]) {
    const run = { toast: GONE, plan, limits };
    const hangs = { ...run, listed: LIST, last: { brings: GONE, own: 'slow' } } as const;
    const [plain, ...listed] = walk([
      run,
      hangs,
      { ...hangs, limits: { ...limits, stepBudgetMs: 31_999 } },
      { ...hangs, limits: { ...limits, stepBudgetMs: 1_000 } },
      { ...hangs, limits: { ...limits, walkBudgetMs: 31_999 } },
    ]);
    assert.equal(plain.run.verdict, plan === PLAN ? 'PASS' : 'FAIL', plain.failure);
    listed.forEach((one, i) => {
      assert.deepEqual([one.run, one.failure], [plain.run, plain.failure]);
      assert.deepEqual(one.extra, i === 0 ? [true] : []);
      // Without a limit of its own, this look would wait 35 s for its answer.
      assert.ok(one.waitedMs < 2_500, `${one.waitedMs} ms`);
      assert.deepEqual(one.listed, { texts: 1, unread: { line: 3 } });
      assert.equal(one.video, 'withheld-privacy');
    });
  }
});

// Source: the README's promise that a queue which comes more than 1.5 s after its screen read began counts as unread, and
// that the list changes no verdict.
test('an absence check whose toast queue came too late keeps its verdict and holds the clip and the picture', () => {
  const at = { from: 3, plan: ABSENCE };
  const other = { state: 'shown', text: 'Saved' };
  const [plain, timely, slow, plainOther, slowOther, slowSeen] = walk([
    { ...at, toast: GONE },
    { ...at, toast: GONE, listed: LIST },
    { ...at, toast: GONE, listed: LIST, stale: true },
    { ...at, toast: other },
    { ...at, toast: other, listed: LIST, stale: true },
    { ...at, toast: TULIP, listed: LIST, stale: true },
  ]);
  for (const [one, same] of [
    [timely, plain],
    [slow, plain],
    [slowOther, plainOther],
  ] as const) {
    assert.deepEqual(one.run, same.run);
    assert.equal(one.failure, same.failure.replace('Tulip total', '•••'));
  }
  assert.deepEqual(timely.listed, { texts: 1 });
  assert.equal(timely.video, 'eligible');
  // The CLI keeps the failing step's picture back for an unread line too.
  for (const one of [slow, slowOther]) {
    assert.deepEqual(one.listed, { texts: 1, unread: { line: 3 } });
    assert.deepEqual(one.cause, { reason: 'listed-unread', line: 3 });
    assert.equal(one.video, 'withheld-privacy');
  }
  assert.deepEqual(slowSeen.listed, { texts: 1, seen: seenAt(3), unread: { line: 3 } });
  assert.deepEqual(slowSeen.cause, { reason: 'listed-private', ...seenAt(3) });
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

interface Fed extends Look {
  line?: number;
}

// The list, given these looks alone, each asked for after the answer of the one before it.
function feed(looks: Fed[], backwards = false) {
  let [now, moment, asked] = [0, 0, 0];
  const privacy = new ObservedPrivacy();
  privacy.listTexts(LIST, () => now);
  const owed: { id: string; toast: Toast; looks: number }[] = [];
  const look = ({ toast, afterMs = 0, late, line, overlaps }: Fed): void => {
    now += afterMs;
    if (!overlaps) asked = moment += 1;
    const id = `c-${moment}`;
    for (const one of owed) one.looks -= 1;
    const due = owed.filter((one) => one.looks === 0).map((one) => [one.id, one.toast]);
    if (late) owed.push({ id, toast, looks: late });
    privacy.watchToasts(
      {
        toast: late ? { state: 'unreadable', reason: 'late' } : toast,
        look: id,
        asked,
        answered: (moment += 1),
        earlier: [...(backwards ? due.reverse() : due), ['c-of-another-run', TULIP]],
      } as never,
      line,
    );
    if (line !== undefined) privacy.watchRead(screen([element('@home', 'Home')]), line);
  };
  looks.forEach(look);
  return {
    privacy,
    look,
    firstLine: (afterMs = 0) => privacy.watchFirstLine(1, (now += afterMs)),
    login: (afterMs = 0) => {
      now += afterMs;
      privacy.startWindow(5);
      return privacy.listedCause('window');
    },
  };
}

test('a toast that is late for a look before the first line counts there and at that line', () => {
  const brought = (late: Look, ...plan: Fed[]) => {
    const { privacy, look, firstLine } = feed([late]);
    firstLine();
    plan.forEach(look);
    return privacy.listedSummary();
  };
  const next = { toast: GONE, line: 2 };
  assert.deepEqual(brought({ toast: TULIP, late: 1 }), {
    texts: 1,
    before: true,
    unread: { line: 1 },
  });
  assert.deepEqual(brought({ toast: TULIP, late: 1 }, next), {
    texts: 1,
    before: true,
    seen: seenAt(1),
  });
  assert.deepEqual(brought({ toast: GONE, late: 1 }, next), { texts: 1 });
});

test('a late toast belongs to its own look, whose line it names, and to no other look or run', () => {
  const { privacy, look, login } = feed([
    { toast: GONE, late: 2, line: 2 },
    { toast: TULIP, late: 2, line: 3 },
    { toast: GONE, line: 4 },
  ]);
  assert.deepEqual(privacy.listedSummary(), { texts: 1, unread: { line: 3 } });
  assert.deepEqual(login(), { reason: 'listed-unread', line: 3 });
  look({ toast: TULIP, line: 6 });
  // The look of line 3 was the first to show it, and the clip starts at line 5.
  assert.deepEqual(privacy.listedSummary(), { texts: 1, seen: seenAt(3) });
  assert.deepEqual(privacy.listedCause('window'), { reason: 'listed-private', ...seenAt(5) });
});

test('the look that first showed a listed text or an unreadable toast is named, also when its answer comes last', () => {
  for (const [toast, summary] of [
    [TULIP, { texts: 1, seen: seenAt(1) }],
    [CUSTOM, { texts: 1, unread: { line: 1 } }],
  ] as const) {
    const looks = [
      { toast, late: 2, line: 1 },
      { toast, line: 2 },
      { toast: GONE, line: 3 },
    ];
    assert.deepEqual(feed(looks).privacy.listedSummary(), summary);
  }
});

// Three looks 1130, 920 and 710 ms before the clip. A late answer can bring what was read before a newer look, or after
// it: a clean one that came with the third look once ended what the second had seen, and the clip was published.
const AROUND = [210, 210, 210];
const UNLISTED: Toast = { state: 'shown', text: 'Saved' };
const around = (...looks: Fed[]): Fed[] => looks.map((one, i) => ({ afterMs: AROUND[i], ...one }));
const lateAround = (late: Toast, found: Toast): Fed[] =>
  around({ toast: late, late: 2 }, { toast: found }, { toast: GONE, late: 1 });

test('only a clean look asked for after a toast ends it, at the first line and after a saved login', () => {
  const hides = { ...UNLISTED, queuedUnreadable: true };
  const cases: [looks: Fed[], held: string][] = [
    [lateAround(GONE, TULIP), 'seen'],
    [lateAround(UNLISTED, TULIP), 'seen'],
    [lateAround(GONE, CUSTOM), 'unread'],
    [lateAround(GONE, hides), 'unread'],
    [lateAround(UNLISTED, { state: 'unreadable', reason: 'probe-unavailable' }), 'unread'],
    // Each answer says nothing about what the other one found.
    [lateAround(TULIP, CUSTOM), 'seen unread'],
    [around({ toast: TULIP }, { toast: CUSTOM }), 'seen unread'],
    [around({ toast: CUSTOM }, { toast: TULIP }), 'seen unread'],
    // Two late answers come with the third look, whose own can be older than theirs.
    [around({ toast: TULIP, late: 2 }, { toast: GONE, late: 1 }, { toast: GONE }), 'seen'],
    [around({ toast: GONE, late: 2 }, { toast: TULIP, late: 1 }, { toast: GONE }), 'seen'],
    [around({ toast: CUSTOM, late: 1 }, { toast: GONE }), 'unread'],
    [around({ toast: TULIP }, { toast: GONE, overlaps: true }), 'seen'],
    [around({ toast: TULIP }, { toast: GONE }), ''],
    [around({ toast: GONE, late: 2 }, { toast: TULIP }, { toast: GONE }), ''],
    [around({ toast: TULIP }, { toast: GONE, late: 1 }, { toast: UNLISTED, late: 1 }), 'late'],
  ];
  for (const [looks, held] of cases)
    for (const backwards of [false, true]) {
      const about = JSON.stringify([looks, backwards]);
      const plan = feed(looks, backwards);
      plan.firstLine(710);
      // The proof that comes after the clip has started.
      plan.look({ toast: GONE, afterMs: 120, line: 1 });
      const { before, seen, unread } = plan.privacy.listedSummary() ?? {};
      assert.equal(before, true, about);
      assert.deepEqual(seen, held.includes('seen') ? seenAt(1) : undefined, about);
      assert.deepEqual(unread, held.includes('unread') ? { line: 1 } : undefined, about);

      const saved = feed(
        looks.map((one) => ({ ...one, line: 3 })),
        backwards,
      );
      saved.login(710);
      saved.look({ toast: GONE, afterMs: 120, line: 5 });
      const cause = held.includes('seen')
        ? { reason: 'listed-private', ...seenAt(5) }
        : held.includes('unread')
          ? { reason: 'listed-unread', line: 5 }
          : undefined;
      assert.deepEqual(saved.privacy.listedCause('window'), cause, about);
    }
});

test('a clip withheld for a toast stays withheld in the session when an older clean answer comes after it', () => {
  const at = (looks: Look[]): Case => ({
    toast: GONE,
    listed: LIST,
    clearing: looks,
    clipAfterMs: 710,
    opened: [{ toast: GONE, afterMs: 120 }],
  });
  const [seen, unread, both, overlapping, faded] = walk([
    at(lateAround(GONE, TULIP)),
    at(lateAround(GONE, CUSTOM)),
    at(around({ toast: TULIP, late: 2 }, { toast: GONE, late: 1 }, { toast: GONE })),
    at(around({ toast: TULIP }, { toast: GONE, overlaps: true })),
    at(around({ toast: GONE, late: 2 }, { toast: TULIP }, { toast: GONE })),
  ]);
  for (const one of [seen, both, overlapping])
    assert.deepEqual(one.listed, { texts: 1, before: true, seen: seenAt(1) });
  assert.deepEqual(unread.listed, { texts: 1, before: true, unread: { line: 1 } });
  for (const one of [seen, unread, both, overlapping]) assert.equal(one.video, 'withheld-privacy');
  assert.deepEqual(faded.listed, { texts: 1, before: true });
  assert.equal(faded.video, 'eligible');
});

test('a clip that starts after a saved login is held while a toast from before it can still show', () => {
  const at = (...looks: Look[]) => feed(looks.map((one) => ({ ...one, line: 3 }))).login();
  const seen = { reason: 'listed-private', ...seenAt(5) };
  assert.deepEqual(at({ toast: GONE }, { toast: TULIP }), seen);
  assert.deepEqual(at({ toast: TULIP }, { toast: GONE, afterMs: 2_000 }), seen);
  assert.deepEqual(
    at({ toast: TULIP }, { toast: GONE, afterMs: 100 }, { toast: GONE, afterMs: 100 }),
    seen,
  );
  assert.deepEqual(at({ toast: CUSTOM }, { toast: GONE, afterMs: 100 }), {
    reason: 'listed-unread',
    line: 5,
  });
  assert.equal(at({ toast: TULIP }, { toast: GONE }, { toast: GONE, afterMs: 500 }), undefined);
});
