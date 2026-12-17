// AI-867: a saved Android first Tap on a loading screen waits for its own stored target within the
// launch allowance a fresh Tap gets, sends at most one planned Tap through the stored selector, and
// otherwise finishes once without re-walking the authored label or rewriting the saved block.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import {
  LAUNCH_MISS,
  WAIT_BUDGET_MS,
  runPlan,
  type BlockStore,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { element, scriptedJudge } from './judgment-fixtures.ts';

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

type Coverage = NonNullable<Screen['coverage']>;
const COMPLETE: Coverage = { native: 'complete', react: 'complete' };

const view = (elements: Element[], coverage: Coverage = COMPLETE): Screen => ({
  front: 'app',
  elements,
  visibleText: elements.map((e) => e.label ?? ''),
  coverage,
});

const home = element('@home', 'Home', { kind: 'text', testID: 'home-title' });
// A: the control a fresh walk saved. B: a later control with the same label and another id.
const profileA = (ref = '@a1') => element(ref, 'Profile', { testID: 'profile-a' });
const profileB = (ref = '@b1') => element(ref, 'Profile', { testID: 'profile-b' });
// The text arm's control has no testID, so a fresh walk saves its whole label.
const profileText = (ref = '@a1') => element(ref, 'Profile');
const settings = element('@settings', 'Settings', {
  kind: 'text',
  testID: 'settings-title',
});

interface Capture {
  start: number;
  end?: number;
  observation?: number;
  presence: boolean;
  budgetMs?: number;
  droppedReread: boolean;
}
interface Send {
  kind: 'press' | 'scroll';
  ref?: string;
  at: number;
  line?: number;
  context: number;
}
interface Witness {
  captures: Capture[];
  sends: Send[];
  starts: { operationId: number; line: number; t: number }[];
  rows: LedgerRow[];
}

interface Device {
  deps: WalkerDeps;
  w: Witness;
}

// A device whose screen is a function of the clock at the capture's completion and of what was pressed.
// One monotonic clock: a capture takes `ms(start)` (100 ms unless set), a sleep takes what it asks, and
// nothing else advances time. `frozen` stops the clock entirely.
function device(
  render: (t: number, w: Witness) => Screen,
  options: {
    ms?: (start: number) => number;
    frozen?: boolean;
    extra?: Partial<WalkerDeps>;
  } = {},
): Device {
  let time = 0;
  // Every dispatch context gets its own number, so a second accepted send shows even from a new context.
  const contexts = new WeakMap<object, number>();
  let nextContext = 0;
  const contextId = (context: object): number => {
    if (!contexts.has(context)) contexts.set(context, ++nextContext);
    return contexts.get(context)!;
  };
  const w: Witness = { captures: [], sends: [], starts: [], rows: [] };
  const deps: WalkerDeps = {
    platform: 'android',
    judge: scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
    async captureScreen(captureOptions) {
      const capture: Capture = {
        start: time,
        observation: captureOptions?.observation,
        presence: captureOptions?.platformPresence === true,
        budgetMs: captureOptions?.budgetMs,
        droppedReread: captureOptions?.droppedReread === true,
      };
      w.captures.push(capture);
      if (!options.frozen) time += options.ms?.(time) ?? 100;
      capture.end = time;
      return render(time, w);
    },
    async press(ref, context) {
      // A delivered Tap is counted only after the real dispatch context authorized it.
      context.authorize();
      w.sends.push({
        kind: 'press',
        ref,
        at: time,
        line: context.line,
        context: contextId(context),
      });
      return { ok: true, proven: false };
    },
    async fill() {
      return assert.fail('this plan fills nothing');
    },
    async scroll(_direction, context) {
      context.authorize();
      w.sends.push({
        kind: 'scroll',
        at: time,
        line: context.line,
        context: contextId(context),
      });
      return { ok: true, proven: false };
    },
    async back() {
      return assert.fail('this plan goes back nowhere');
    },
    async dialog() {
      return assert.fail('no dialog is ever in front');
    },
    async hideDevMenu() {
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      return name;
    },
    now: () => time,
    async sleep(ms) {
      if (!options.frozen) time += ms;
    },
    row(row) {
      w.rows.push(row);
    },
    start(event) {
      w.starts.push({
        operationId: event.operationId,
        line: event.line,
        t: event.t,
      });
    },
    ...options.extra,
  };
  return { deps, w };
}

const STORE = (appRoot: string): BlockStore => ({
  appRoot,
  platform: 'android',
  appId: 'com.example.app',
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-ai867-'));
  mkdirSync(join(dir, '.qaren'));
  return dir;
}

const SLUG = 'open-profile';
const planFor = (quote: string) => `## QA\n\n### Open profile\n\n1. Tap "${quote}"\n✓ "Settings"\n`;
const actionFile = (dir: string) => join(dir, '.qaren', 'actions', `${SLUG}.yaml`);
const TAP_LINE = 5;

interface Arm {
  name: string;
  plan: string;
  fresh: () => Element;
  late: (ref: string) => Element;
  yaml: RegExp;
}
const ID_ARM: Arm = {
  name: 'id',
  plan: planFor('Profile'),
  fresh: () => profileA(),
  late: profileA,
  yaml: /- tapOn: \{ id: "profile-a" \}/,
};
const TEXT_ARM: Arm = {
  name: 'text',
  plan: planFor('Profile'),
  fresh: () => profileText(),
  late: profileText,
  yaml: /- tapOn: \{ text: "Profile" \}/,
};
// The authored line quotes the test id itself.
const AUTHORED_ID_ARM: Arm = {
  name: 'authored id',
  plan: planFor('profile-a'),
  fresh: () => profileA(),
  late: profileA,
  yaml: /- tapOn: \{ id: "profile-a" \}/,
};

const pressed = (w: Witness) => w.sends.some((s) => s.kind === 'press');

// The control: a complete-coverage fresh walk of the same plan saves the stored selector of its arm.
async function seed(dir: string, arm: Arm): Promise<string> {
  const fresh = device((_t, w) => (pressed(w) ? view([settings]) : view([home, arm.fresh()])));
  const ledger = (await runPlan(blocks(arm.plan), fresh.deps, [], STORE(dir))) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(ledger.path, 'walk');
  assert.deepEqual(ledger.blocksWritten, [SLUG]);
  const yaml = readFileSync(actionFile(dir), 'utf8');
  assert.match(yaml, arm.yaml);
  return yaml;
}

// Seeds once per arm and copies the pristine bytes into each independent consumer's own store.
const seeded = new Map<string, string>();
async function store(arm: Arm): Promise<{ dir: string; yaml: string }> {
  let yaml = seeded.get(arm.name);
  if (yaml === undefined) {
    yaml = await seed(root(), arm);
    seeded.set(arm.name, yaml);
  }
  const dir = root();
  mkdirSync(join(dir, '.qaren', 'actions'));
  writeFileSync(actionFile(dir), yaml);
  return { dir, yaml };
}

async function consume(
  arm: Arm,
  app: Device,
): Promise<{ ledger: Ledger; yaml: string; after: string }> {
  const { dir, yaml } = await store(arm);
  const ledger = (await runPlan(blocks(arm.plan), app.deps, [], STORE(dir))) as Ledger;
  return { ledger, yaml, after: readFileSync(actionFile(dir), 'utf8') };
}

const tapRows = (ledger: Ledger) => ledger.steps.filter((row) => row.line === TAP_LINE);

// A single saved block replayed on its own selector, unrepaired and unretried.
function replayedOnly(ledger: Ledger, yaml: string, after: string): void {
  assert.equal(ledger.path, 'replay');
  assert.deepEqual(
    ledger.blocks.map((b) => [b.key, b.source]),
    [[SLUG, 'replayed']],
  );
  assert.deepEqual(ledger.blocksWritten ?? [], []);
  assert.equal(after, yaml);
  assert.deepEqual(
    tapRows(ledger).filter((row) => row.outcome === 'retry'),
    [],
  );
}

const pollStarts = (w: Witness) => w.captures.slice(1).map((c) => c.start);
const presses = (w: Witness) => w.sends.filter((s) => s.kind === 'press');

for (const arm of [ID_ARM, TEXT_ARM, AUTHORED_ID_ARM]) {
  for (const hooks of ['production hooks', 'no recovery hooks'] as const) {
    test(`AI-867 R1 (${arm.name} arm, ${hooks}): a saved first Tap waits for its stored target and taps it once`, async () => {
      const app = device(
        (t, w) =>
          pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, arm.late('@a2')] : [home]),
        hooks === 'production hooks' ? {} : { extra: { hideDevMenu: undefined } },
      );
      const { ledger, yaml, after } = await consume(arm, app);
      assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
      replayedOnly(ledger, yaml, after);
      // The first read with the stored target completes at 2,000 and the Tap is authorized then.
      assert.deepEqual(
        presses(app.w).map((s) => [s.ref, s.at, s.line]),
        [['@a2', 2_000, TAP_LINE]],
      );
      const pass = tapRows(ledger).find((row) => row.outcome === 'pass');
      assert.equal(pass?.implicitWaitMs, 1_900);
      // Polling started right after the refused stored read and never overran the match.
      assert.deepEqual(pollStarts(app.w).slice(0, 4), [100, 700, 1_300, 1_900]);
      // One operation for the Tap line, from its first start to its last.
      const tapStarts = app.w.starts.filter((s) => s.line === TAP_LINE);
      assert.ok(tapStarts.length >= 1);
      assert.equal(new Set(tapStarts.map((s) => s.operationId)).size, 1);
    });
  }
}

test('AI-867 R1s: slow reads with unknown React coverage still find the stored target late', async () => {
  const slow: Coverage = { native: 'complete', react: 'unknown' };
  const app = device(
    (t, w) =>
      pressed(w)
        ? view([settings], slow)
        : view(t >= 3_300 ? [home, profileA('@a2')] : [home], slow),
    { ms: () => 1_600 },
  );
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  assert.deepEqual(
    presses(app.w).map((s) => [s.ref, s.at]),
    [['@a2', 5_300]],
  );
  assert.equal(tapRows(ledger).find((row) => row.outcome === 'pass')?.implicitWaitMs, 3_700);
});

for (const hooks of ['production hooks', 'no recovery hooks'] as const) {
  test(`AI-867 R2 (${hooks}): a stored target that never appears ends once at the launch allowance`, async () => {
    const app = device(
      () => view([home]),
      hooks === 'production hooks' ? {} : { extra: { hideDevMenu: undefined } },
    );
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
    assert.equal(ledger.failure!.step, TAP_LINE);
    assert.deepEqual(app.w.sends, []);
    // No read starts at or after the allowance: the last poll starts at 14,500.
    assert.ok(app.w.captures.every((c) => c.start < WAIT_BUDGET_MS));
    assert.equal(pollStarts(app.w).at(-1), 14_500);
    const fail = tapRows(ledger).find((row) => row.outcome === 'fail');
    assert.equal(fail?.t, WAIT_BUDGET_MS);
    assert.equal(fail?.implicitWaitMs, WAIT_BUDGET_MS - 100);
    assert.equal(ledger.failure!.suggestion?.includes('re-record'), false);
  });
}

test('AI-867 R2 frozen clock: the poll count alone bounds the wait at 31 polls', async () => {
  const app = device(() => view([home]), { frozen: true });
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  // One refused stored read, then exactly WAIT_BUDGET_MS / WAIT_POLL_MS + 1 polls.
  assert.equal(app.w.captures.length, 1 + 31);
  assert.deepEqual(app.w.sends, []);
});

for (const hooks of ['production hooks', 'no recovery hooks'] as const) {
  test(`AI-867 R3 (${hooks}): a same-label control with another id is never tapped and earns the refresh hint`, async () => {
    const app = device(
      (t) => view(t >= 1_500 ? [home, profileB('@b2')] : [home]),
      hooks === 'production hooks' ? {} : { extra: { hideDevMenu: undefined } },
    );
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
    assert.deepEqual(app.w.sends, []);
    assert.ok(app.w.captures.every((c) => c.start < WAIT_BUDGET_MS));
    assert.equal(tapRows(ledger).find((row) => row.outcome === 'fail')?.t, WAIT_BUDGET_MS);
    assert.match(ledger.failure!.suggestion ?? '', /re-record the block/);
    // The hint is fixed words: no value from the screen.
    assert.doesNotMatch(ledger.failure!.suggestion ?? '', /profile-b/);
  });
}

// T1–T3: the hint speaks only for the last admitted read of this item. A read that starts at 14,500 and
// completes at or after 15,000 is rejected and never replaces it.
const lastRead = (ms: number) => (start: number) => (start === 14_500 ? ms : 100);

for (const ms of [500, 600]) {
  test(`AI-867 T1 (finish at ${
    14_500 + ms
  }): a rejected last read with B gives no hint over a blank admitted read`, async () => {
    const app = device((t) => view(t >= WAIT_BUDGET_MS ? [home, profileB('@b2')] : [home]), {
      ms: lastRead(ms),
    });
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
    assert.doesNotMatch(ledger.failure!.suggestion ?? '', /re-record the block/);
    assert.deepEqual(app.w.captures.at(-1)?.start, 14_500);
    assert.deepEqual(app.w.sends, []);
  });
}

test('AI-867 T2: an admitted read with B keeps its hint when the rejected last read is blank', async () => {
  const app = device(
    (t) => view(t >= 1_500 && t < WAIT_BUDGET_MS ? [home, profileB('@b2')] : [home]),
    {
      ms: lastRead(500),
    },
  );
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.match(ledger.failure!.suggestion ?? '', /re-record the block/);
  assert.deepEqual(app.w.sends, []);
});

test('AI-867 T3: an earlier read with B gives no hint once a later admitted read is blank', async () => {
  const app = device((t) => view(t >= 1_500 && t < 10_000 ? [home, profileB('@b2')] : [home]));
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.doesNotMatch(ledger.failure!.suggestion ?? '', /re-record the block/);
  assert.deepEqual(app.w.sends, []);
});

test('AI-867 T3 late A: a stored target on a read that completes at the allowance is not tapped', async () => {
  const app = device((t) => view(t >= WAIT_BUDGET_MS ? [home, profileA('@a2')] : [home]), {
    ms: lastRead(500),
  });
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.deepEqual(app.w.sends, []);
});

test('AI-867 T3 unusable: an unusable read with B before the allowance keeps its evidence refusal and no B claim', async () => {
  const app = device((t) =>
    t >= 1_500
      ? view([home, profileB('@b2')], {
          native: 'incomplete',
          react: 'complete',
        })
      : view([home]),
  );
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, /^SCREEN_EVIDENCE_INCOMPLETE: /);
  assert.doesNotMatch(ledger.failure!.suggestion ?? '', /re-record the block/);
  assert.deepEqual(app.w.sends, []);
  // The refusal ends the item: no read starts after the unusable one.
  assert.equal(app.w.captures.at(-1)?.start, 1_900);
});
