// Intent: a Tap or Fill that waits for its target re-reads a dropped-node native snapshot inside
// that wait instead of refusing NATIVE_SNAPSHOT_INCOMPLETE after one read, and drops that outlast
// the re-read window still refuse with their counts, never as a missing target.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { boundedCapture, captureScreen } from '../../../dist/qa/capture.js';
import { runPlan, WAIT_BUDGET_MS, type BlockStore } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';
import type { TimingEvent } from '../../../dist/qa/timing.js';

const TARGET = 'bottom_sheet_close_button';
const NATIVE_READ_MS = 100;

interface Device {
  // When the target joins the screen, on the walk's clock.
  appearAt: number;
  // The plan line whose first budgeted capture (its target poll's first) drops nodes on its first read;
  // 'persistent' drops every read after the walk's first.
  drops: number | undefined | 'persistent';
  field?: boolean;
  videoPolicy?: 'strict' | 'non-strict';
  // The app's saved blocks; the walk then replays a saved block on Android.
  store?: BlockStore;
}

const mocked = new WeakSet<TestContext>();

// One clock drives the walker, capture's re-read sleeps and boundedCapture's deadline, as on a device.
async function walk(t: TestContext, plan: string, device: Device) {
  let now = 0;
  if (!mocked.has(t)) {
    mocked.add(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.timers.reset();
      syncBuiltinESMExports();
    });
  }
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('literal plan')),
  );
  f.deps.now = () => now;
  f.deps.sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (device.videoPolicy) f.deps.videoPolicy = device.videoPolicy;
  if (device.store) f.deps.platform = 'android';
  const events: TimingEvent[] = [];
  f.deps.timing = (event) => events.push(event);
  let screenshots = 0;
  f.deps.screenshot = async (name) => {
    screenshots++;
    return name;
  };
  let reads = 0;
  const polls: { line: number | undefined; nativeReads: number }[] = [];
  let line: number | undefined;
  const budgeted = new Map<number | undefined, number>();
  f.deps.continuityLine = (next) => {
    line = next;
  };
  f.deps.captureScreen = (options) => {
    const readLine = line;
    const nth = options?.budgetMs === undefined ? 0 : (budgeted.get(readLine) ?? 0) + 1;
    if (nth > 0) budgeted.set(readLine, nth);
    let nativeReads = 0;
    // Each budgeted capture's own native reads: a re-read shows as a second read inside one capture.
    const poll = nth > 0 ? { line: readLine, nativeReads: 0 } : undefined;
    if (poll) polls.push(poll);
    return boundedCapture(options?.budgetMs, () =>
      captureScreen({
        ...options,
        requirePrivateInputs: true,
        appId: 'com.test',
        now: f.deps.now,
        native: async () => {
          reads++;
          nativeReads++;
          if (poll) poll.nativeReads++;
          await f.deps.sleep(NATIVE_READ_MS);
          const source = nativeCapture();
          const present = f.deps.now() >= device.appearAt;
          const node = source.nodes[1] as Record<string, unknown>;
          node.label = present ? 'Close' : 'Home';
          node.identifier = present ? TARGET : 'home';
          if (device.field && present) node.type = 'TextField';
          const dropped =
            device.drops === 'persistent'
              ? reads >= 2
              : device.drops === readLine && nth === 1 && nativeReads === 1;
          return { ...source, normalizationDroppedNodes: dropped ? 3 : 0 };
        },
        react: async () => ({
          interactive: [],
          verdict: { state: 'ok', path: 'interactive', complete: true },
          hostEvidence: { hosts: [], complete: true },
        }),
      }),
    );
  };
  let settled: unknown = 'pending';
  void runPlan(parsePlan(plan).blocks!, f.deps, [], device.store).then(
    (result) => (settled = result),
    (error: unknown) => (settled = error),
  );
  for (let ticks = 0; settled === 'pending' && ticks < 5_000; ticks++) {
    now += 10;
    t.mock.timers.tick(10);
    await nextTurn();
  }
  assert.notEqual(settled, 'pending', 'the walk settles');
  assert.ok(!(settled instanceof Error), String(settled));
  const rereads = events
    .filter((event) => event.stage === 'native-reread')
    .map((event) => event.line);
  return {
    result: settled as Awaited<ReturnType<typeof runPlan>>,
    actions: f.actions,
    rereads,
    screenshots,
    reads,
    polls,
    now,
  };
}

// The step's own read misses the target, so its first budgeted read is the target poll's first read.
for (const videoPolicy of ['strict', 'non-strict'] as const) {
  test(`the first Tap after launch re-reads a dropped target-poll read and keeps ${videoPolicy} media`, async (t) => {
    const plan = `1. Tap "${TARGET}"`;
    const control = await walk(t, plan, { appearAt: 600, drops: undefined, videoPolicy });
    const dropped = await walk(t, plan, { appearAt: 600, drops: 1, videoPolicy });
    assert.equal(control.result.verdict, 'PASS', JSON.stringify(control.result.failure));
    assert.equal(dropped.result.verdict, 'PASS', JSON.stringify(dropped.result.failure));
    assert.deepEqual(dropped.actions, ['press @e1']);
    assert.deepEqual(dropped.rereads, [1]);
    assert.notEqual(dropped.result.videoPublication, 'unknown');
    assert.equal(dropped.result.videoPublication, control.result.videoPublication);
    assert.equal(dropped.screenshots, control.screenshots);
  });
}

for (const shape of ['Tap right after a Tap', 'Fill as the first step after launch'] as const) {
  test(`a ${shape} re-reads a dropped target-poll read and keeps its media`, async (t) => {
    const tapAfterTap = shape === 'Tap right after a Tap';
    const plan = tapAfterTap
      ? `1. Tap "home"\n2. Tap "${TARGET}"`
      : `1. Fill "${TARGET}" with "hello"`;
    const line = tapAfterTap ? 2 : 1;
    // Line 1's press and its settle reads come first; the target appears well inside line 2's wait.
    const appearAt = tapAfterTap ? 2_000 : 600;
    const device = { appearAt, field: !tapAfterTap };
    const control = await walk(t, plan, { ...device, drops: undefined });
    assert.equal(control.result.verdict, 'PASS', JSON.stringify(control.result.failure));
    const dropped = await walk(t, plan, { ...device, drops: line });
    assert.equal(dropped.result.verdict, 'PASS', JSON.stringify(dropped.result.failure));
    assert.deepEqual(dropped.actions, control.actions);
    assert.deepEqual(dropped.rereads, [line]);
    assert.notEqual(dropped.result.videoPublication, 'unknown');
    assert.equal(dropped.result.videoPublication, control.result.videoPublication);
    assert.equal(dropped.screenshots, control.screenshots);
  });
}

test('persistent drops in a target poll refuse NATIVE_SNAPSHOT_INCOMPLETE after the re-read window', async (t) => {
  const { result, actions, now } = await walk(t, `1. Tap "${TARGET}"`, {
    appearAt: Number.POSITIVE_INFINITY,
    drops: 'persistent',
  });
  assert.equal(result.verdict, 'REFUSED');
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.deepEqual(actions, []);
  // The poll's first read starts after the step's own 100 ms read and drops; each re-read takes
  // 100 ms after a 500 ms pause, so reads start at 100, 700, ... 6,100 ms and the window, 6 s
  // after the drop was read at 200 ms, closes as the eleventh ends, long before the 15 s allowance.
  assert.equal(
    result.failure?.seen,
    'The native snapshot was incomplete (nodes=2; causes=read=ordinary,dropped=3,retry-deadline); read 11 times over 6100 ms.',
  );
  assert.ok(now < WAIT_BUDGET_MS, `refused at ${now} ms`);
});

// AI-867 G8: a saved Android first Tap whose stored target is not yet on the launch screen waits for it, and that
// wait's own polls re-read a dropped read the same way; drops that outlast the window still refuse with counts.
const SAVED = `## QA\n\n### Close sheet\n\n1. Tap "${TARGET}"\n`;
const SAVED_LINE = 5;
async function savedStore(t: TestContext): Promise<{ store: BlockStore; yaml: string }> {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-ai867-g8-'));
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, '.qaren'));
  const store: BlockStore = { appRoot, platform: 'android', appId: 'com.test' };
  const seed = await walk(t, SAVED, { appearAt: 0, drops: undefined, store });
  assert.equal(seed.result.verdict, 'PASS', JSON.stringify(seed.result.failure));
  assert.deepEqual(seed.result.blocksWritten, ['close-sheet']);
  const yaml = readFileSync(join(appRoot, '.qaren', 'actions', 'close-sheet.yaml'), 'utf8');
  assert.match(yaml, new RegExp(`- tapOn: \\{ id: "${TARGET}" \\}`));
  return { store, yaml };
}

for (const videoPolicy of ['strict', 'non-strict'] as const) {
  test(`AI-867 G8 (${videoPolicy}): a saved first Tap's stored wait re-reads a dropped poll read and taps once`, async (t) => {
    const { store, yaml } = await savedStore(t);
    const control = await walk(t, SAVED, { appearAt: 600, drops: undefined, videoPolicy, store });
    const dropped = await walk(t, SAVED, { appearAt: 600, drops: SAVED_LINE, videoPolicy, store });
    for (const run of [control, dropped]) {
      assert.equal(run.result.verdict, 'PASS', JSON.stringify(run.result.failure));
      assert.equal(run.result.path, 'replay');
      assert.deepEqual(run.result.blocksWritten ?? [], []);
      assert.deepEqual(run.actions, ['press @e1']);
    }
    assert.equal(
      readFileSync(join(store.appRoot, '.qaren', 'actions', 'close-sheet.yaml'), 'utf8'),
      yaml,
    );
    // The poll's first read dropped nodes and was read once more, on the same line.
    assert.deepEqual(dropped.rereads, [SAVED_LINE]);
    assert.deepEqual(control.rereads, []);
    // The stored wait's first poll is the line's first budgeted capture: two native reads, then one each.
    const native = (run: typeof control) =>
      run.polls.filter((poll) => poll.line === SAVED_LINE).map((poll) => poll.nativeReads);
    assert.equal(
      native(control).every((n) => n === 1),
      true,
    );
    assert.equal(native(dropped)[0], 2);
    assert.equal(
      native(dropped)
        .slice(1)
        .every((n) => n === 1),
      true,
    );
    assert.notEqual(dropped.result.videoPublication, 'unknown');
    assert.equal(dropped.result.videoPublication, control.result.videoPublication);
    assert.equal(dropped.screenshots, control.screenshots);
  });
}

test('AI-867 G8 (persistent drops): a saved first Tap refuses NATIVE_SNAPSHOT_INCOMPLETE with its counts', async (t) => {
  const { store, yaml } = await savedStore(t);
  const { result, actions, now, polls } = await walk(t, SAVED, {
    appearAt: Number.POSITIVE_INFINITY,
    drops: 'persistent',
    store,
  });
  // The refusal comes from the stored wait's poll, which kept re-reading inside one budgeted capture.
  assert.equal(polls.length, 1);
  assert.equal(polls[0].line, SAVED_LINE);
  assert.ok(polls[0].nativeReads > 1);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.deepEqual(actions, []);
  assert.equal(
    readFileSync(join(store.appRoot, '.qaren', 'actions', 'close-sheet.yaml'), 'utf8'),
    yaml,
  );
  assert.match(
    result.failure?.seen ?? '',
    /^The native snapshot was incomplete \(nodes=2; causes=read=ordinary,dropped=3,retry-deadline\); read \d+ times over \d+ ms\.$/,
  );
  assert.ok(now < WAIT_BUDGET_MS, `refused at ${now} ms`);
});
