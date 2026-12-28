// AI-867: a saved Android first Tap on a loading screen waits for its own stored target within the
// launch allowance a fresh Tap gets, sends at most one planned Tap through the stored selector, and
// otherwise finishes once without re-walking the authored label or rewriting the saved block, unless that wait
// ends on the login screen (late-login.test.ts).
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import type { Ledger, LedgerRow, RefusedLedger } from '../../../dist/qa/ledger.js';
import {
  LAUNCH_MISS,
  WAIT_BUDGET_MS,
  runPlan,
  type BlockStore,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import {
  NativeSnapshotIncomplete,
  PrivateInputCaptureError,
} from '../../../dist/qa/private-input.js';
import { AppProcessGoneError } from '../../../dist/domain/app-process.js';
import { dismissCandidate, soleDecline } from '../../../dist/qa/recover.js';
import { join as joinScreen, semanticDisabled, type NativeNode } from '../../../dist/qa/screen.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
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
  kind: 'press' | 'scroll' | 'fill' | 'dialog';
  ref?: string;
  at: number;
  line?: number;
  context: number;
  doubleTap?: boolean;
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
  // Moves the one clock forward, as a stalled port would.
  advance(ms: number): void;
}

// A device whose screen is a function of the clock at the capture's completion and of what was pressed.
// One monotonic clock: a capture takes `ms(start)` (100 ms unless set), a sleep takes what it asks, and
// nothing else advances time. `frozen` stops the clock entirely.
function device(
  render: (t: number, w: Witness) => Screen,
  options: {
    ms?: (start: number) => number;
    frozen?: boolean;
    platform?: 'android' | 'ios';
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
    platform: options.platform ?? 'android',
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
    async press(ref, context, pressOptions) {
      // A delivered Tap is counted only after the real dispatch context authorized it.
      context.authorize();
      w.sends.push({
        kind: 'press',
        ref,
        at: time,
        line: context.line,
        context: contextId(context),
        ...(pressOptions?.doubleTap ? { doubleTap: true } : {}),
      });
      return pressOptions?.doubleTap
        ? { ok: true, proven: true, taps: 2 }
        : { ok: true, proven: false };
    },
    async fill(ref, _text, context) {
      context.authorize();
      w.sends.push({
        kind: 'fill',
        ref,
        at: time,
        line: context.line,
        context: contextId(context),
      });
      return { ok: true, proven: true };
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
    async dialog(action, context) {
      context.authorize();
      w.sends.push({
        kind: 'dialog',
        ref: action,
        at: time,
        line: context.line,
        context: contextId(context),
      });
      return { ok: true, proven: true };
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
  return {
    deps,
    w,
    advance(ms) {
      time += ms;
    },
  };
}

const STORE = (appRoot: string, platform: 'android' | 'ios' = 'android'): BlockStore => ({
  appRoot,
  platform,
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

// A saved plan: the fresh walk that saves it, on its platform, and what the saved selector must be.
interface Saved {
  name: string;
  plan: string;
  yaml: RegExp;
  platform?: 'android' | 'ios';
  seedScreen?: (t: number, w: Witness) => Screen;
  seedExtra?: Partial<WalkerDeps>;
  // Runs the walk inside what the plan needs, such as its runtime inputs.
  around?: <T>(deps: WalkerDeps, walk: () => Promise<T>) => Promise<T>;
}
interface Arm extends Saved {
  fresh: () => Element;
  late: (ref: string) => Element;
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
async function seed(dir: string, arm: Saved): Promise<string> {
  const fresh = device(
    arm.seedScreen ??
      ((_t, w) => (pressed(w) ? view([settings]) : view([home, (arm as Arm).fresh()]))),
    { platform: arm.platform, extra: arm.seedExtra },
  );
  const walk = () => runPlan(blocks(arm.plan), fresh.deps, [], STORE(dir, arm.platform));
  const ledger = (await (arm.around ? arm.around(fresh.deps, walk) : walk())) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(ledger.path, 'walk');
  assert.deepEqual(ledger.blocksWritten, [SLUG], JSON.stringify(ledger.blocks));
  const yaml = readFileSync(actionFile(dir), 'utf8');
  assert.match(yaml, arm.yaml);
  return yaml;
}

// Seeds once per arm and copies the pristine bytes into each independent consumer's own store.
const seeded = new Map<string, string>();
async function store(arm: Saved): Promise<{ dir: string; yaml: string }> {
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
  arm: Saved,
  app: Device,
): Promise<{ ledger: Ledger; yaml: string; after: string }> {
  const { dir, yaml } = await store(arm);
  const walk = () => runPlan(blocks(arm.plan), app.deps, [], STORE(dir, arm.platform));
  const ledger = (await (arm.around ? arm.around(app.deps, walk) : walk())) as Ledger;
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

// A typed refusal reports under its own key; the saved block is still unrepaired, unretried and unchanged.
function unrepaired(ledger: Ledger, yaml: string, after: string): void {
  assert.equal(ledger.path, 'replay');
  assert.deepEqual(ledger.blocksWritten ?? [], []);
  assert.equal(after, yaml);
  assert.deepEqual(
    tapRows(ledger).filter((row) => row.outcome === 'retry'),
    [],
  );
}

const pollStarts = (w: Witness) => w.captures.slice(1).map((c) => c.start);
const presses = (w: Witness) => w.sends.filter((s) => s.kind === 'press');

// The order a stock route takes, as measured on the untouched walker: every row, every read start (p: a
// presence read) and every send. A guard row pins it whole, so a stored wait slipped in anywhere shows.
function trace(ledger: Ledger, w: Witness) {
  return {
    verdict: ledger.verdict,
    path: ledger.path,
    rows: ledger.steps.map(
      (row) => `${row.block === 'login' ? 'login ' : ''}${row.line}:${row.outcome}@${row.t}`,
    ),
    reads: w.captures.map((c) => `${c.start}${c.presence ? 'p' : ''}`),
    sends: w.sends.map((x) => `${x.kind} ${x.ref}@${x.at}`),
  };
}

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

// Intent: a saved step that misses after an Open link line is about the screen the link opened, not the launch.
for (const [platform, front] of [
  ['android', 'app'],
  ['android', 'system'],
  ['ios', 'app'],
] as const)
  test(`${platform}, ${front} in front: a saved first Tap that misses after a link names the link line`, async () => {
    const arm: Arm = { ...ID_ARM, name: `id ${platform}`, platform };
    const { dir, yaml } = await store(arm);
    const app = device((t) => ({ ...view([home]), front: t > 3_000 ? front : 'app' }), {
      platform,
      extra: {
        linkSession: {
          appProcess: async () => 4242,
          open: async () => 'none',
          cancelPrompt: async () => {},
        },
      },
    });
    const plan = arm.plan.replace(
      '\n### ',
      '\n### Open the link\n1. Open link "myapp://a"\n\n### ',
    );
    const ledger = (await runPlan(blocks(plan), app.deps, [], STORE(dir, platform))) as Ledger;
    // Only Android waits inside the replay; iOS falls back to the plan line with the stored target.
    assert.equal(
      ledger.blocks.find((block) => block.key === SLUG)?.source,
      platform === 'ios' ? 'patched' : 'replayed',
    );
    assert.deepEqual(app.w.sends, []);
    assert.match(
      ledger.failure?.seen ?? '',
      front === 'app'
        ? /^TARGET_NOT_FOUND_AFTER_LAUNCH: the saved step's stored test id was not found within its 15 s allowance after the link at line 4/
        : /^TARGET_NOT_FOUND: another surface was in front of the app while the saved step waited for its stored target after the link at line 4/,
      JSON.stringify(ledger),
    );
    if (front === 'app')
      assert.equal(
        ledger.failure?.suggestion,
        `insert Wait for "${platform === 'ios' ? 'Profile' : 'profile-a'}" before line 8; the screen had not rendered it yet`,
      );
    assert.equal(readFileSync(actionFile(dir), 'utf8'), yaml);
  });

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

const disabledA = (ref: string) =>
  element(ref, 'Profile', {
    testID: 'profile-a',
    disabled: true,
    hittable: false,
  });
const failRow = (ledger: Ledger) => tapRows(ledger).find((row) => row.outcome === 'fail');

// QaReN's own runner port, armed to answer that it restarted once; a consumed item never asks it.
function runnerTrap(app: Device): { calls: number[] } {
  const trap = { calls: [] as number[] };
  app.deps.recoverRunner = async () => {
    trap.calls.push(app.deps.now());
    return trap.calls.length === 1 ? 'relaunched' : 'alive';
  };
  return trap;
}

test('AI-867 G1: a same-label control on the first read re-walks at once without waiting', async () => {
  const app = device((_t, w) => (pressed(w) ? view([settings]) : view([home, profileB()])));
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(ledger.blocksWritten, [SLUG]);
  // Only the selector changes: the authored line now saves the control it found.
  assert.equal(after, yaml.replace('"profile-a"', '"profile-b"'));
  // Stock: the authored read presses B at once; no stored wait runs.
  assert.deepEqual(trace(ledger, app.w), {
    verdict: 'PASS',
    path: `replay→walk@${TAP_LINE}`,
    rows: ['5:retry@100', '5:pass@300', '6:pass@400'],
    reads: ['0', '100', '200', '300'],
    sends: ['press @b1@200'],
  });
});

for (const variant of ['disabled A', 'disabled A beside B'] as const) {
  for (const trapped of [false, true]) {
    test(`AI-867 G2/G15${
      trapped ? ' F2' : ''
    } (${variant}): a late disabled stored target ends the item without re-walking${
      trapped ? ' or asking the runner' : ''
    }`, async () => {
      const app = device((t, w) =>
        pressed(w)
          ? view([settings])
          : view(
              t >= 1_000
                ? variant === 'disabled A'
                  ? [home, disabledA('@a2')]
                  : [home, disabledA('@a2'), profileB('@b2')]
                : [home],
            ),
      );
      const trap = trapped ? runnerTrap(app) : undefined;
      const { ledger, yaml, after } = await consume(ID_ARM, app);
      assert.equal(ledger.verdict, 'FAIL');
      replayedOnly(ledger, yaml, after);
      assert.match(ledger.failure!.seen, /^REPLAY_SELECTOR: /);
      assert.deepEqual(app.w.sends, []);
      // The refusal is decided on the first read that holds the disabled stored target.
      assert.equal(failRow(ledger)?.t, 1_400);
      if (trap) assert.deepEqual(trap.calls, []);
    });
  }
}

// Two independent native twins carrying the stored id, far apart on screen.
const twinScreen = (): Screen => {
  const nodes: NativeNode[] = [
    {
      ref: '@home',
      index: 0,
      type: 'TextView',
      label: 'Home',
      identifier: 'home-title',
    },
    {
      ref: '@a2',
      index: 1,
      type: 'Button',
      label: 'Profile',
      identifier: 'profile-a',
      hittable: true,
      enabled: true,
      rect: { x: 0, y: 100, width: 120, height: 44 },
    },
    {
      ref: '@a3',
      index: 2,
      type: 'Button',
      label: 'Profile',
      identifier: 'profile-a',
      hittable: true,
      enabled: true,
      rect: { x: 0, y: 600, width: 120, height: 44 },
    },
  ];
  return { ...joinScreen(nodes, []), front: 'app', coverage: COMPLETE };
};

for (const trapped of [false, true]) {
  test(`AI-867 G3${
    trapped ? ' F2' : ''
  }: two eligible stored twins refuse as ambiguous and send nothing`, async () => {
    const app = device((t, w) =>
      pressed(w) ? view([settings]) : t >= 1_000 ? twinScreen() : view([home]),
    );
    const trap = trapped ? runnerTrap(app) : undefined;
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, /^TARGET_AMBIGUOUS: /);
    assert.deepEqual(app.w.sends, []);
    if (trap) assert.deepEqual(trap.calls, []);
  });
}

// A system dialog without the stored or authored identity, with no decline and no login marker.
const plainDialog = (): Screen => ({
  front: 'dialog',
  elements: [element('@msg', 'Update available', { kind: 'text' })],
  visibleText: ['Update available'],
  coverage: COMPLETE,
});

// A same-label system dialog: its button carries the stored identity's label (and, in the id arm, its id).
const sameLabelDialog = (arm: Arm): Screen => ({
  front: 'dialog',
  elements: [arm.late('@d1')],
  visibleText: ['Profile'],
  coverage: COMPLETE,
});

// Measured on the untouched walker for the same fixtures.
const STOCK_G7A = {
  plain: {
    verdict: 'PASS',
    path: `replay→walk@${TAP_LINE}`,
    rows: ['5:retry@100', '5:retry@300', '5:pass@500', '6:pass@600'],
    reads: ['0', '100', '200p', '300', '400', '500'],
    sends: ['dialog dismiss@300', 'press @a2@400'],
  },
  // The stored selector itself is on the dialog, so replay presses it there: no miss, no gate.
  'same-label id': {
    verdict: 'PASS',
    path: 'replay',
    rows: ['5:pass@200', '6:pass@300'],
    reads: ['0', '100', '200'],
    sends: ['press @d1@100'],
  },
  'same-label text': {
    verdict: 'PASS',
    path: 'replay',
    rows: ['5:pass@200', '6:pass@300'],
    reads: ['0', '100', '200'],
    sends: ['press @d1@100'],
  },
} as const;

// The launch read shows a dialog; after the walk dismisses it, or from 1,000 ms, the app shows Home and A.
for (const entry of ['plain', 'same-label id', 'same-label text'] as const) {
  test(`AI-867 G7a (${entry} dialog): a dialog on the launch read keeps the stock route and never waits`, async () => {
    const arm = entry === 'same-label text' ? TEXT_ARM : ID_ARM;
    const app = device((t, w) =>
      pressed(w)
        ? view([settings])
        : w.sends.some((s) => s.kind === 'dialog') || t >= 1_000
          ? view([home, arm.late('@a2')])
          : entry === 'plain'
            ? plainDialog()
            : sameLabelDialog(arm),
    );
    const { ledger } = await consume(arm, app);
    assert.deepEqual(trace(ledger, app.w), STOCK_G7A[entry]);
  });
}

for (const arm of [ID_ARM, TEXT_ARM]) {
  for (const trapped of [false, true]) {
    test(`AI-867 G7b${trapped ? ' F2' : ''} (${
      arm.name
    } arm): a dialog in front during the wait ends it on another surface`, async () => {
      const app = device((t, w) =>
        pressed(w) ? view([settings]) : t >= 1_000 ? sameLabelDialog(arm) : view([home]),
      );
      const trap = trapped ? runnerTrap(app) : undefined;
      const { ledger, yaml, after } = await consume(arm, app);
      assert.equal(ledger.verdict, 'FAIL');
      replayedOnly(ledger, yaml, after);
      assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: another surface was in front/);
      assert.deepEqual(app.w.sends, []);
      // The first admitted dialog read ends the wait; nothing reads after it.
      assert.equal(app.w.captures.at(-1)?.end, 1_400);
      // The app's own last read was not the dialog, so this is no definite app failure.
      assert.notEqual(ledger.failure!.kind, 'step');
      if (trap) assert.deepEqual(trap.calls, []);
    });
  }
}

const redbox = (): Screen =>
  ({
    front: 'dev-redbox',
    elements: [
      element('@msg', 'TypeError: undefined is not a function', {
        kind: 'text',
      }),
    ],
    visibleText: ['TypeError: undefined is not a function'],
    coverage: COMPLETE,
    devError: { variant: 'redbox' },
  }) as Screen;

for (const trapped of [false, true]) {
  test(`AI-867 G7c${
    trapped ? ' F2' : ''
  }: a development error overlay during the wait keeps its own refusal`, async () => {
    const app = device((t, w) =>
      pressed(w) ? view([settings]) : t >= 1_000 ? redbox() : view([home]),
    );
    const trap = trapped ? runnerTrap(app) : undefined;
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    const refused = ledger as unknown as RefusedLedger;
    assert.equal(refused.verdict, 'REFUSED', JSON.stringify(ledger.failure));
    replayedOnly(ledger, yaml, after);
    assert.match(refused.code, /^DEV_REDBOX_/);
    assert.equal(refused.refusedPlanLine, TAP_LINE);
    assert.deepEqual(app.w.sends, []);
    if (trap) assert.deepEqual(trap.calls, []);
  });
}

for (const at of ['sleep', 'capture'] as const) {
  test(`AI-867 G9 (cancel in ${at}): cancellation during the wait stops it with no later read or Tap`, async () => {
    let cancelled = false;
    const app = device((t) => view(t >= 5_000 ? [home, profileA('@a2')] : [home]));
    const capture = app.deps.captureScreen;
    const sleep = app.deps.sleep;
    if (at === 'capture')
      app.deps.captureScreen = async (options) => {
        const screen = await capture(options);
        if (app.w.captures.length === 4) cancelled = true;
        return screen;
      };
    else
      app.deps.sleep = async (ms) => {
        await sleep(ms);
        if (app.w.captures.length === 4) cancelled = true;
      };
    app.deps.cancelled = () => cancelled;
    // Cancellation leaves through its own channel, never as a step result.
    await assert.rejects(consume(ID_ARM, app), { code: 'RUN_CANCELLED' });
    assert.deepEqual(app.w.sends, []);
    assert.equal(app.w.captures.length, 4);
  });
}

// G10: a saved quoted first Fill keeps the stock route: no stored poll before its hand-on.
const email = (ref = '@email') => element(ref, 'Email', { kind: 'input', testID: 'email-a' });
const FILL: Saved = {
  name: 'fill',
  plan: '## QA\n\n### Open profile\n\n1. Fill "Email" with input EMAIL\n✓ "Settings"\n',
  yaml: /id: "email-a"/,
  around: (deps, walk) => {
    const privacy = new ObservedPrivacy();
    deps.privacy = privacy;
    return withInputs(new RunInputs({ EMAIL: 'reader@example.test' }, ['EMAIL'], privacy), walk);
  },
  seedScreen: (_t, w) =>
    w.sends.some((s) => s.kind === 'fill') ? view([settings]) : view([home, email()]),
};

// QARE-1572 gives a saved Fill the launch wait on its plan line.
test('AI-867 G10: a saved first Fill waits for its target on its authored line, not on its stored one', async () => {
  const app = device((t, w) =>
    w.sends.some((s) => s.kind === 'fill')
      ? view([settings])
      : view(t >= 1_500 ? [home, email('@e2')] : [home]),
  );
  const { ledger } = await consume(FILL, app);
  // Stored miss, authored read and recovery read, the Fill's one fresh decision after its 500 ms pause with its
  // own recovery read, then the launch wait's polls; the check reads last.
  const seen = trace(ledger, app.w);
  assert.equal(app.w.sends.length, 1);
  assert.deepEqual(
    { ...seen, sends: app.w.sends.map((s) => s.kind) },
    {
      verdict: 'PASS',
      path: `replay→walk@${TAP_LINE}`,
      rows: ['5:retry@100', '5:retry@300', '5:pass@1800', '6:pass@1900'],
      reads: ['0', '100', '200p', '800', '900p', '1000', '1600', '1700', '1800'],
      sends: ['fill'],
    },
  );
});

// G11a: a login replay re-arms the launch allowance for the step it retries; a later saved Tap still waits on its
// stored target through replay.
const signIn = (ref = '@signin') => element(ref, 'Sign in', { testID: 'login-screen' });
const start = (ref = '@start') => element(ref, 'Start', { testID: 'start' });
const LOGIN_PLAN =
  '## QA\n\n### Open profile\n\n1. Tap "Start"\n✓ "Home"\n2. Tap "Profile"\n✓ "Settings"\n';
const LOGIN_PROFILE_LINE = 7;
const pressedRef = (w: Witness, ref: string) =>
  w.sends.some((s) => s.kind === 'press' && s.ref === ref);
const LOGIN_SAVED: Saved = {
  name: 'login',
  plan: LOGIN_PLAN,
  yaml: /- tapOn: \{ id: "profile-a" \}/,
  seedScreen: (_t, w) =>
    pressedRef(w, '@a1')
      ? view([settings])
      : pressedRef(w, '@start')
        ? view([home, profileA()])
        : view([start()]),
};
const loginBlock = () => ({
  ...blocks('## QA\n\n### Login\n\n1. Tap "Sign in"\n')[0],
  slug: 'login',
});

test('AI-867 G11a: a login replay re-arms the allowance and the later saved Tap still waits through replay', async () => {
  let signedInAt: number | undefined;
  const app = device((t, w) => {
    if (pressedRef(w, '@a2')) return view([settings]);
    if (!pressedRef(w, '@start')) return view([start()]);
    signedInAt ??= w.sends.find((s) => s.ref === '@signin')?.at;
    if (signedInAt === undefined) return view([signIn()]);
    return view(t >= signedInAt + 3_000 ? [home, profileA('@a2')] : [home]);
  });
  app.deps.login = { marker: { id: 'login-screen' }, block: loginBlock() };
  const { ledger, yaml, after } = await consume(LOGIN_SAVED, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  assert.deepEqual(
    presses(app.w).map((s) => s.ref),
    ['@start', '@signin', '@a2'],
  );
  // Start, the login Tap and Profile each run under their own operation.
  const ops = (line: number) =>
    new Set(app.w.starts.filter((s) => s.line === line).map((s) => s.operationId));
  assert.equal(ops(LOGIN_PROFILE_LINE).size, 1);
  assert.equal(
    [...ops(LOGIN_PROFILE_LINE)].some((id) => ops(5).has(id)),
    false,
  );
  // The check after Start retried once, after the login.
  const checkRows = ledger.steps.filter((row) => row.line === 6 && row.block !== 'login');
  assert.deepEqual(
    checkRows.map((row) => row.outcome),
    ['retry', 'pass'],
  );
  const pass = ledger.steps.find(
    (row) => row.line === LOGIN_PROFILE_LINE && row.outcome === 'pass',
  )!;
  assert.ok(pass.implicitWaitMs! > 0, `implicitWaitMs ${pass.implicitWaitMs}`);
});

test('AI-867 G11b: a login wall on the launch read keeps the stock login route before any stored wait', async () => {
  const app = device((_t, w) =>
    pressedRef(w, '@a2')
      ? view([settings])
      : pressedRef(w, '@signin')
        ? view([home, profileA('@a2')])
        : view([signIn()]),
  );
  app.deps.login = { marker: { id: 'login-screen' }, block: loginBlock() };
  const { ledger } = await consume(ID_ARM, app);
  // Stock: stored miss, authored read, recovery read, then the login Tap at 400 ms; no stored wait first.
  assert.deepEqual(trace(ledger, app.w), {
    verdict: 'PASS',
    path: `replay→walk@${TAP_LINE}`,
    rows: ['5:retry@100', 'login 5:pass@500', '5:retry@500', '5:pass@700', '6:pass@800'],
    reads: ['0', '100', '200p', '300', '400', '500', '600', '700'],
    sends: ['press @signin@400', 'press @a2@600'],
  });
});

// G13–14: a saved late iOS first Tap keeps its stock iOS route, whose plan line has the launch wait (QARE-1572).
const IOS_ARM: Arm = { ...ID_ARM, name: 'ios id', platform: 'ios' };

test('AI-867 G13-14: a saved late iOS first Tap waits on its authored line with no stored wait', async () => {
  const app = device(
    (t, w) => (pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home])),
    { platform: 'ios' },
  );
  const { ledger } = await consume(IOS_ARM, app);
  // Stored miss, authored read and recovery read, then the launch wait's polls and one Tap.
  assert.deepEqual(trace(ledger, app.w), {
    verdict: 'PASS',
    path: `replay→walk@${TAP_LINE}`,
    rows: ['5:retry@100', '5:pass@1700', '6:pass@1800'],
    reads: ['0', '100', '200p', '300', '900', '1500', '1600', '1700'],
    sends: ['press @a2@1600'],
  });
});

const closeOnly = (): Screen => view([element('@close', 'Close')]);

test('AI-867 G16: a sole decline on the app is dismissed by recovery before any stored wait', async () => {
  assert.equal(soleDecline(closeOnly()), true);
  assert.ok(
    dismissCandidate(
      closeOnly(),
      [{ phrase: 'Profile', quoted: 'Profile', kind: 'press', line: TAP_LINE }],
      undefined,
      'surface',
    ),
  );
  const app = device((_t, w) =>
    pressedRef(w, '@a2')
      ? view([settings])
      : pressedRef(w, '@close')
        ? view([home, profileA('@a2')])
        : closeOnly(),
  );
  const { ledger } = await consume(ID_ARM, app);
  // Stock: stored miss, authored read, recovery dismisses Close at 400 ms, then Profile; no stored wait first.
  assert.deepEqual(trace(ledger, app.w), {
    verdict: 'PASS',
    path: `replay→walk@${TAP_LINE}`,
    rows: ['5:retry@100', '5:pass@500', '5:retry@600', '5:pass@800', '6:pass@900'],
    reads: ['0', '100', '200p', '300p', '400p', '500', '600', '700', '800'],
    sends: ['press @close@400', 'press @a2@700'],
  });
});

// G17: a stored whole label never matches a longer label that only contains it.
const save = (ref = '@s1') => element(ref, 'Save');
const SAVE_ARM: Arm = {
  name: 'text save',
  plan: planFor('Save'),
  fresh: () => save(),
  late: save,
  yaml: /- tapOn: \{ text: "Save" \}/,
};

test('AI-867 G17: a stored label is never matched by a label that only contains it', async () => {
  const app = device((t, w) =>
    pressed(w)
      ? view([settings])
      : view(t >= 1_000 ? [home, element('@sd', 'Save, Draft')] : [home]),
  );
  const { ledger, yaml, after } = await consume(SAVE_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.deepEqual(app.w.sends, []);
  assert.doesNotMatch(ledger.failure!.suggestion ?? '', /re-record the block/);
});

test('AI-867 G18: a stored test id is never matched by a label equal to it', async () => {
  const app = device((t, w) =>
    pressed(w)
      ? view([settings])
      : view(t >= 1_000 ? [home, element('@x', 'profile-a', { testID: 'profile-x' })] : [home]),
  );
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.deepEqual(app.w.sends, []);
  assert.doesNotMatch(ledger.failure!.suggestion ?? '', /re-record the block/);
});

test('AI-867 G19: a same-label control seen first is skipped and the stored target is tapped once', async () => {
  const app = device((t, w) =>
    pressed(w)
      ? view([settings])
      : view(
          t >= 2_000
            ? [home, profileB('@b2'), profileA('@a2')]
            : t >= 1_000
              ? [home, profileB('@b2')]
              : [home],
        ),
  );
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  assert.deepEqual(
    presses(app.w).map((s) => [s.ref, s.at]),
    [['@a2', 2_000]],
  );
});

// G21: a walker-level saved double Tap keeps its double gesture after the wait.
const DOUBLE_ARM: Arm = {
  name: 'double',
  plan: '## QA\n\n### Open profile\n\n1. Double tap "Profile"\n✓ "Settings"\n',
  fresh: () => profileA(),
  late: profileA,
  yaml: /profile-a/,
};

test('AI-867 G21: a saved double Tap found late sends one double gesture', async () => {
  const app = device((t, w) =>
    pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  const { ledger, yaml, after } = await consume(DOUBLE_ARM, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  assert.deepEqual(
    presses(app.w).map((s) => [s.ref, s.at, s.doubleTap]),
    [['@a2', 2_000, true]],
  );
});

// A consumed item never reaches the runner restart or the Android front ports.

// Both Android front ports, armed before the item: each answer would act if it were asked.
function frontTrap(app: Device): {
  recoverFront: number;
  failureFront: number;
} {
  const calls = { recoverFront: 0, failureFront: 0 };
  app.deps.recoverFront = async () => {
    calls.recoverFront += 1;
    return { kind: 'restored', declined: false };
  };
  app.deps.failureFront = async () => {
    calls.failureFront += 1;
    return {
      clause: '; another app was in front',
      refusal: {
        code: 'FOREGROUND_APP_CHANGED',
        message: 'another app was in front',
      },
    };
  };
  return calls;
}

for (const variant of ['absent', 'same-label B', 'slow absent', 'frozen'] as const) {
  test(`AI-867 F1 (${variant}): an expired stored wait never asks the runner to restart`, async () => {
    const app = device(
      (t) => view(variant === 'same-label B' && t >= 1_500 ? [home, profileB('@b2')] : [home]),
      variant === 'slow absent'
        ? { ms: () => 1_600 }
        : variant === 'frozen'
          ? { frozen: true }
          : {},
    );
    const trap = runnerTrap(app);
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(app.w.sends, []);
    if (variant === 'frozen') assert.equal(app.w.captures.length, 1 + 31);
    else assert.ok(app.w.captures.every((c) => c.start < WAIT_BUDGET_MS));
  });
}

// F3: a read that fails inside the stored wait ends the item with its own typed outcome.
const faults = {
  'native capture': () => new NativeCaptureError(),
  'private input': () => new PrivateInputCaptureError(),
  'native drops': () => new NativeSnapshotIncomplete(42, ['dropped=3'], 3, 900),
  'app process gone': () => new AppProcessGoneError(),
} as const;
const faultCode: Record<keyof typeof faults, RegExp> = {
  'native capture': /^NATIVE_CAPTURE_UNAVAILABLE$/,
  'private input': /^PRIVATE_INPUT_CAPTURE_UNKNOWN$/,
  'native drops': /^NATIVE_SNAPSHOT_INCOMPLETE$/,
  'app process gone': /^APP_PROCESS_CHANGED$/,
};

for (const [name, fault] of Object.entries(faults) as [keyof typeof faults, () => Error][]) {
  for (const at of [700, 14_500]) {
    test(`AI-867 F3 (${name} at ${at}): a failed read inside the stored wait is final and asks no port`, async () => {
      const app = device(() => view([home]));
      const capture = app.deps.captureScreen;
      app.deps.captureScreen = async (options) => {
        const startedAt = app.deps.now();
        const screen = await capture(options);
        if (startedAt === at) throw fault();
        return screen;
      };
      const trap = runnerTrap(app);
      const ports = frontTrap(app);
      const { ledger, yaml, after } = await consume(ID_ARM, app);
      const refused = ledger as unknown as RefusedLedger;
      unrepaired(ledger, yaml, after);
      if (refused.verdict === 'REFUSED') assert.match(refused.code, faultCode[name]);
      else assert.match(ledger.failure!.seen, new RegExp(faultCode[name].source.slice(1, -1)));
      assert.deepEqual(trap.calls, []);
      assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
      assert.deepEqual(app.w.sends, []);
      // Nothing reads after the failed read.
      assert.equal(app.w.captures.at(-1)?.start, at);
      if (name === 'native drops')
        assert.match(refused.message ?? '', /nodes=42.*read 3 times over 900 ms/);
    });
  }
}

for (const variant of ['render error', 'native incomplete'] as const) {
  test(`AI-867 F3 (${variant}): an unusable read inside the stored wait is final and asks no port`, async () => {
    const app = device((t) =>
      t >= 1_500
        ? variant === 'render error'
          ? { ...view([home]), renderError: true }
          : view([home], { native: 'incomplete', react: 'complete' })
        : view([home]),
    );
    const trap = runnerTrap(app);
    const ports = frontTrap(app);
    const { ledger, yaml, after } = await consume(ID_ARM, app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(
      ledger.failure!.seen,
      variant === 'render error' ? /React Native error screen/ : /^SCREEN_EVIDENCE_INCOMPLETE: /,
    );
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
    assert.equal(app.w.captures.at(-1)?.start, 1_900);
  });
}

// The control for F3: the same failed read in an unsaved first Tap's launch poll does reach the later front port,
// so the zero above is the consumed item's own.
test("AI-867 F3 control: a native failure in an unsaved first Tap's poll reaches the failure front port", async () => {
  const app = device(() => view([home]));
  const capture = app.deps.captureScreen;
  app.deps.captureScreen = async (options) => {
    const screen = await capture(options);
    // The fourth read is inside the unsaved Tap's launch poll.
    if (app.w.captures.length === 4) throw new NativeCaptureError();
    return screen;
  };
  const ports = frontTrap(app);
  await runPlan(blocks(ID_ARM.plan), app.deps);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 1 });
});

// F4: cancellation outranks the expiry it races, and expired evidence before the Tap is final.
test('AI-867 F4 (cancel at the last read): cancellation wins over the launch miss', async () => {
  let cancelled = false;
  const app = device(() => view([home]));
  const capture = app.deps.captureScreen;
  app.deps.captureScreen = async (options) => {
    const startedAt = app.deps.now();
    const screen = await capture(options);
    if (startedAt === 14_500) cancelled = true;
    return screen;
  };
  app.deps.cancelled = () => cancelled;
  const trap = runnerTrap(app);
  await assert.rejects(consume(ID_ARM, app), { code: 'RUN_CANCELLED' });
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(app.w.sends, []);
});

test('AI-867 F4 (expired before the Tap): evidence that expires before authorization ends the item without a fresh read', async () => {
  const app = device((t, w) =>
    pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  const press = app.deps.press;
  let attempts = 0;
  app.deps.press = async (ref, context, options) => {
    attempts += 1;
    // The held decision's evidence outlives its use limit before the Tap is authorized.
    if (attempts === 1) app.advance(60_000);
    return press(ref, context, options);
  };
  const trap = runnerTrap(app);
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, /EXPIRED|DEADLINE/);
  assert.deepEqual(app.w.sends, []);
  assert.equal(attempts, 1);
  assert.deepEqual(trap.calls, []);
  // No capture after the matching read.
  assert.equal(app.w.captures.at(-1)?.end, 2_000);
});

// G23 and F5: the pre-send bracket around the one Tap. The matched read opens it, the comparison screenshot is
// taken, and one closing read follows; `closing` is that read, from the native Button at y=100 the wait matched.
interface ButtonNode {
  ref?: string;
  y?: number;
  identifier?: string;
  type?: string;
  label?: string;
  // The React host's disabled fact, associated by its unique test id; omitted: no React host.
  reactDisabled?: boolean;
}
const nativeScreen = (buttons: ButtonNode[], front: Screen['front'] = 'app'): Screen => {
  const nodes: NativeNode[] = buttons.map((button, index) => ({
    ref: button.ref ?? '@a2',
    index,
    type: button.type ?? 'Button',
    label: button.label ?? 'Profile',
    identifier: button.identifier ?? 'profile-a',
    enabled: true,
    hittable: true,
    rect: { x: 0, y: button.y ?? 100, width: 120, height: 44 },
  }));
  const digest = buttons.flatMap((button) =>
    button.reactDisabled === undefined
      ? []
      : [
          {
            role: 'button',
            testID: button.identifier ?? 'profile-a',
            disabled: button.reactDisabled,
          },
        ],
  );
  return { ...joinScreen(nodes, digest, front, COMPLETE), pointScale: 3 };
};
const nativeProfile = (y: number): Screen => nativeScreen([{ y }]);

interface Bracket {
  app: Device;
  // Captures started before the comparison screenshot was taken; undefined: never taken.
  shotAfter?: number;
  shots: number;
}
// The matched read (A from 1,500) opens the bracket; every read after the screenshot is `closing`. A closing
// Error is thrown by that read instead.
function bracket(
  closing: () => Screen | Error,
  opening: () => Screen = () => nativeProfile(100),
  options: { cancelInShot?: boolean; cancelWithClosing?: boolean } = {},
): Bracket {
  const state: Bracket = { app: undefined as unknown as Device, shots: 0 };
  let cancelled = false;
  state.app = device((t, w) => {
    if (pressed(w)) return view([settings]);
    if (t < 1_500) return view([home]);
    if (state.shots === 0) return opening();
    const screen = closing();
    return screen instanceof Error ? view([home]) : screen;
  });
  const capture = state.app.deps.captureScreen;
  state.app.deps.captureScreen = async (captureOptions) => {
    const screen = await capture(captureOptions);
    if (state.shots > 0) {
      const fault = closing();
      if (options.cancelWithClosing) cancelled = true;
      if (fault instanceof Error) throw fault;
    }
    return screen;
  };
  state.app.deps.comparisonScreenshot = async () => {
    state.shots += 1;
    state.shotAfter = state.app.w.captures.length;
    if (options.cancelInShot) cancelled = true;
    return undefined;
  };
  state.app.deps.cancelled = () => cancelled;
  return state;
}
const closingReads = (b: Bracket) =>
  b.shotAfter === undefined ? undefined : b.app.w.captures.length - b.shotAfter;

for (const [name, closing] of [
  ['moved', () => nativeProfile(400)],
  ['another id', () => nativeScreen([{ identifier: 'profile-c' }])],
] as const) {
  test(`AI-867 G23a/F5 (${name} before the Tap): pre-send movement refuses with no Tap and asks no port`, async () => {
    const b = bracket(closing);
    const trap = runnerTrap(b.app);
    const ports = frontTrap(b.app);
    const { ledger, yaml, after } = await consume(ID_ARM, b.app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, /^TARGET_MOVED_BEFORE_DISPATCH/);
    // The screenshot came first, then exactly one closing read.
    assert.equal(b.shots, 1);
    assert.equal(closingReads(b), 1);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(b.app.w.sends, []);
  });
}

test('AI-867 G23c stable: a stable bracket taps once on the closing read, by its own ref', async () => {
  const b = bracket(() => nativeScreen([{ ref: '@a3' }]));
  const { ledger, yaml, after } = await consume(ID_ARM, b.app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  // The closing read ended at 2,100; its ref, not the opening read's, is the one tapped, with no read between.
  assert.deepEqual(
    presses(b.app.w).map((s) => [s.ref, s.at]),
    [['@a3', 2_100]],
  );
  assert.deepEqual(b.app.w.captures.slice(b.shotAfter).filter((c) => c.end! <= 2_100).length, 1);
});

test('AI-867 G23b: a stored target disabled on the closing read refuses with no Tap', async () => {
  const opening = nativeScreen([{ reactDisabled: false }]);
  const closing = nativeScreen([{ reactDisabled: true }]);
  // Same native control, same frame and hit fact; only the associated React host turned disabled.
  assert.deepEqual(
    [opening, closing].map((s) => semanticDisabled(s.elements[0])),
    [false, true],
  );
  const b = bracket(
    () => closing,
    () => opening,
  );
  const trap = runnerTrap(b.app);
  const ports = frontTrap(b.app);
  const { ledger, yaml, after } = await consume(ID_ARM, b.app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, /^REPLAY_SELECTOR: /);
  assert.equal(closingReads(b), 1);
  assert.deepEqual(b.app.w.sends, []);
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
});

test('AI-867 G23c: a second control with the stored id on the closing read refuses as ambiguous', async () => {
  const b = bracket(() =>
    nativeScreen([{}, { ref: '@s1', type: 'Switch', label: 'Profile alerts', y: 200 }]),
  );
  const trap = runnerTrap(b.app);
  const ports = frontTrap(b.app);
  const { ledger, yaml, after } = await consume(ID_ARM, b.app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, /^TARGET_AMBIGUOUS/);
  assert.equal(closingReads(b), 1);
  assert.deepEqual(b.app.w.sends, []);
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
});

// G23d: the closing read's own fault ends the item as itself.
const closingFaults = {
  'native capture': () => new NativeCaptureError(),
  'native drops': () => new NativeSnapshotIncomplete(42, ['dropped=3'], 3, 900),
  'private input': () => new PrivateInputCaptureError(),
  'app process gone': () => new AppProcessGoneError(),
} as const;
const closingCode: Record<keyof typeof closingFaults, string> = {
  'native capture': 'NATIVE_CAPTURE_UNAVAILABLE',
  'native drops': 'NATIVE_SNAPSHOT_INCOMPLETE',
  'private input': 'PRIVATE_INPUT_CAPTURE_UNKNOWN',
  'app process gone': 'APP_PROCESS_CHANGED',
};
for (const [name, fault] of Object.entries(closingFaults) as [
  keyof typeof closingFaults,
  () => Error,
][]) {
  test(`AI-867 G23d/F5 (${name} on the closing read): the read's own fault ends the item with no Tap`, async () => {
    const b = bracket(fault);
    const trap = runnerTrap(b.app);
    const ports = frontTrap(b.app);
    const { ledger, yaml, after } = await consume(ID_ARM, b.app);
    unrepaired(ledger, yaml, after);
    const refused = ledger as unknown as RefusedLedger;
    if (refused.verdict === 'REFUSED') assert.equal(refused.code, closingCode[name]);
    else assert.match(ledger.failure!.seen, new RegExp(`^${closingCode[name]}`));
    if (name === 'native drops')
      assert.match(refused.message ?? '', /nodes=42.*read 3 times over 900 ms/);
    assert.equal(closingReads(b), 1);
    assert.deepEqual(b.app.w.sends, []);
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
  });
}

for (const [name, closing, seen] of [
  [
    'incomplete native coverage',
    () => ({ ...nativeProfile(100), coverage: { native: 'incomplete', react: 'complete' } }),
    /^SCREEN_EVIDENCE_INCOMPLETE: /,
  ],
  [
    'render error',
    () => ({ ...nativeProfile(100), renderError: true }),
    /React Native error screen/,
  ],
  [
    'dialog',
    () => nativeScreen([{ ref: '@d1' }], 'dialog'),
    /^TARGET_NOT_FOUND: another surface was in front of the app on the saved step's last read before its Tap/,
  ],
] as const) {
  test(`AI-867 G23d (${name} on the closing read): the closing read's own failure ends the item with no Tap`, async () => {
    const b = bracket(closing as () => Screen);
    const trap = runnerTrap(b.app);
    const ports = frontTrap(b.app);
    const { ledger, yaml, after } = await consume(ID_ARM, b.app);
    assert.equal(ledger.verdict, 'FAIL');
    replayedOnly(ledger, yaml, after);
    assert.match(ledger.failure!.seen, seen);
    assert.equal(closingReads(b), 1);
    assert.deepEqual(b.app.w.sends, []);
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
  });
}

test('AI-867 G23d (development error on the closing read): the overlay keeps its own refusal', async () => {
  const b = bracket(redbox);
  const trap = runnerTrap(b.app);
  const { ledger, yaml, after } = await consume(ID_ARM, b.app);
  const refused = ledger as unknown as RefusedLedger;
  assert.equal(refused.verdict, 'REFUSED', JSON.stringify(ledger.failure));
  replayedOnly(ledger, yaml, after);
  assert.equal(refused.code, 'DEV_REDBOX_NO_SAFE_DISMISS');
  assert.deepEqual(b.app.w.sends, []);
  assert.deepEqual(trap.calls, []);
});

// A stop during the bracket ends the run as cancelled: the flag set during the screenshot stops it before the
// closing read, and set with a failing closing read the stop still wins over that fault. RUN_CANCELLED thrown by
// the read itself while the flag stays false is the same stop (not a concurrent flag flip), and a signal abort
// escapes unchanged.
const stops = {
  'flag in screenshot': {
    closing: () => nativeProfile(100),
    options: { cancelInShot: true },
    reads: 0,
    name: 'QaDispatchError',
  },
  'flag with a failing read': {
    closing: () => new NativeCaptureError(),
    options: { cancelWithClosing: true },
    reads: 1,
    name: 'QaDispatchError',
  },
  'thrown with the flag false': {
    closing: () => new QaDispatchError('RUN_CANCELLED'),
    options: {},
    reads: 1,
    name: 'QaDispatchError',
  },
  'signal abort': {
    closing: () => new DOMException('stopped', 'AbortError'),
    options: {},
    reads: 1,
    name: 'AbortError',
  },
} as const;
for (const [name, stop] of Object.entries(stops)) {
  test(`AI-867 G23d (stop: ${name}): a stop in the pre-send bracket ends the run with no Tap`, async () => {
    const b = bracket(stop.closing, undefined, stop.options);
    const trap = runnerTrap(b.app);
    const ports = frontTrap(b.app);
    await assert.rejects(
      consume(ID_ARM, b.app),
      stop.name === 'AbortError' ? { name: 'AbortError' } : { code: 'RUN_CANCELLED' },
    );
    assert.equal(b.shots, 1);
    assert.equal(closingReads(b), stop.reads);
    assert.deepEqual(b.app.w.sends, []);
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
  });
}

// G20: an authorization spends the item's one Tap, whether or not input then landed.
test('AI-867 G20a (result lost): a Tap whose delivery cannot be confirmed is never sent again', async () => {
  let authorized = 0;
  // The Tap did land: the app moved on, so only the lost read-back keeps the item from passing.
  const app = device((t) =>
    authorized > 0 ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  app.deps.press = async (_ref, context) => {
    context.authorize();
    authorized += 1;
    // The runner's read-back was lost after the input edge.
    context.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
  };
  const trap = runnerTrap(app);
  const ports = frontTrap(app);
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  unrepaired(ledger, yaml, after);
  assert.notEqual(ledger.verdict, 'PASS');
  assert.match(ledger.failure!.seen, /^ACTION_OUTCOME_UNCERTAIN/);
  assert.equal(ledger.failure!.subreason, 'dispatch-unconfirmed');
  assert.equal(authorized, 1);
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
});

test('AI-867 G20a (second authorization): one dispatch context cannot authorize the Tap twice', async () => {
  const app = device((t, w) =>
    pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  const counts: number[] = [];
  let second: unknown;
  const press = app.deps.press;
  app.deps.press = async (ref, context, options) => {
    const result = await press(ref, context, options);
    try {
      context.authorize();
    } catch (error) {
      second = error;
    }
    counts.push(context.authorizations);
    return result;
  };
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  unrepaired(ledger, yaml, after);
  assert.equal((second as { code?: string } | undefined)?.code, 'ACTION_OUTCOME_UNCERTAIN');
  assert.deepEqual(counts, [1]);
  assert.equal(presses(app.w).length, 1);
});

// G20b: the runner refuses the one authorized Tap unsent because its centre is covered. A later scroll would
// succeed and A stays eligible, so a second Tap would pass: the item still ends on the first refusal.
const OCCLUDED = 'FOCUS_TARGET_OCCLUDED: covered';
function occludedOnce(app: Device): { authorizations: number; delivered: number } {
  const seen = { authorizations: 0, delivered: 0 };
  app.deps.press = async (ref, context) => {
    context.authorize();
    seen.authorizations += 1;
    if (seen.authorizations === 1) {
      context.settleSend('none');
      return { ok: false, proven: false, mutation: 'none', error: OCCLUDED };
    }
    seen.delivered += 1;
    app.w.sends.push({ kind: 'press', ref, at: app.deps.now(), line: context.line, context: 0 });
    return { ok: true, proven: false };
  };
  return seen;
}

test('AI-867 G20b stock: an unsaved first Tap refused as covered scrolls and taps again', async () => {
  const app = device((_t, w) => (pressed(w) ? view([settings]) : view([home, profileA('@a1')])));
  const seen = occludedOnce(app);
  const ledger = (await runPlan(blocks(ID_ARM.plan), app.deps, [])) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(seen, { authorizations: 2, delivered: 1 });
  assert.deepEqual(
    app.w.sends.map((s) => s.kind),
    ['scroll', 'press'],
  );
});

test('AI-867 G20b: a consumed saved Tap refused unsent ends on that refusal with no second gesture', async () => {
  const app = device((t, w) =>
    pressed(w) ? view([settings]) : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  const seen = occludedOnce(app);
  const trap = runnerTrap(app);
  const ports = frontTrap(app);
  const { ledger, yaml, after } = await consume(ID_ARM, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, /^FOCUS_TARGET_OCCLUDED: covered/);
  assert.deepEqual(seen, { authorizations: 1, delivered: 0 });
  // No clearance scroll, no keyboard dismissal and no second Tap followed.
  assert.deepEqual(app.w.sends, []);
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
});

// G22: positioning before the one Tap stays ordinary. A late A below the fold is scrolled into view once and
// tapped once; a same-label B that the scroll brings instead is never tapped.
const offscreenA = (ref: string) =>
  element(ref, 'Profile', { testID: 'profile-a', offscreen: true, hittable: false });
for (const after of ['A', 'B'] as const) {
  test(`AI-867 G22 (${after} after the scroll): a late offscreen stored target is scrolled to before its one Tap`, async () => {
    const app = device((t, w) => {
      if (pressed(w)) return view([settings]);
      if (w.sends.some((s) => s.kind === 'scroll'))
        return view([home, after === 'A' ? profileA('@a3') : profileB('@b3')]);
      return view(t >= 1_500 ? [home, offscreenA('@a2')] : [home]);
    });
    const trap = runnerTrap(app);
    const ports = frontTrap(app);
    const result = await consume(ID_ARM, app);
    replayedOnly(result.ledger, result.yaml, result.after);
    assert.deepEqual(trap.calls, []);
    assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
    if (after === 'A') {
      assert.equal(result.ledger.verdict, 'PASS', JSON.stringify(result.ledger.failure));
      assert.deepEqual(
        app.w.sends.map((s) => `${s.kind} ${s.ref ?? ''}`.trim()),
        ['scroll', 'press @a3'],
      );
    } else {
      assert.equal(result.ledger.verdict, 'FAIL');
      assert.deepEqual(
        app.w.sends.map((s) => s.kind),
        ['scroll'],
      );
    }
  });
}

// G12: a declared protected value on the waited screens never reaches the ledger, its hint or its rows.
const SECRET = 'reader@example.test';
const PRIVATE_ID: Arm = {
  ...ID_ARM,
  name: 'id with a protected input',
  around: (deps, walk) => {
    const privacy = new ObservedPrivacy();
    deps.privacy = privacy;
    return withInputs(new RunInputs({ EMAIL: SECRET }, ['EMAIL'], privacy), walk);
  },
};
test('AI-867 G12: a protected value on the waited screens stays out of the result, rows and hint', async () => {
  const mail = element('@mail', SECRET, { kind: 'text' });
  const app = device((t) => view(t >= 1_500 ? [home, mail, profileB('@b2')] : [home, mail]));
  const { ledger, yaml, after } = await consume(PRIVATE_ID, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(ledger.failure!.seen, new RegExp(`^${LAUNCH_MISS}: `));
  assert.match(ledger.failure!.suggestion ?? '', /re-record the block/);
  assert.equal(JSON.stringify(ledger).includes(SECRET), false);
  assert.equal(JSON.stringify(app.w.rows).includes(SECRET), false);
  assert.deepEqual(app.w.sends, []);
  // Media stays withheld exactly as for an unsaved first Tap that never finds its target on the same screen.
  const fresh = device(() => view([home, mail]));
  const control = (await PRIVATE_ID.around!(fresh.deps, () =>
    runPlan(blocks(ID_ARM.plan), fresh.deps, []),
  )) as Ledger;
  assert.match(control.failure!.seen, /screen text withheld/);
  assert.equal(ledger.videoPublication, control.videoPublication);
  assert.equal(ledger.failure!.screenshot, control.failure!.screenshot);
  assert.deepEqual(
    ledger.steps.map((row) => row.screenshot),
    control.steps.map((row) => row.screenshot),
  );
});

// F6: the consumed state belongs to its item; a later stale saved Tap still repairs once.
const edit = (id: string, ref = '@e1') => element(ref, 'Edit', { testID: id });
const done = element('@done', 'Done', { kind: 'text', testID: 'done-title' });
const TWO_TAPS: Saved = {
  name: 'two taps',
  plan: '## QA\n\n### Open profile\n\n1. Tap "Profile"\n2. Tap "Edit"\n✓ "Done"\n',
  yaml: /id: "edit-a"/,
  seedScreen: (_t, w) =>
    pressedRef(w, '@e1')
      ? view([done])
      : pressed(w)
        ? view([settings, edit('edit-a')])
        : view([home, profileA()]),
};

test('AI-867 F6: after a waited saved Tap, a later stale saved Tap still repairs once', async () => {
  const app = device((t, w) =>
    pressedRef(w, '@e2')
      ? view([done])
      : pressedRef(w, '@a2')
        ? view([settings, edit('edit-b', '@e2')])
        : view(t >= 1_500 ? [home, profileA('@a2')] : [home]),
  );
  const { ledger, yaml, after } = await consume(TWO_TAPS, app);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(ledger.path, `replay→walk@${TAP_LINE + 1}`);
  assert.deepEqual(ledger.blocksWritten, [SLUG]);
  assert.equal(after, yaml.replace('"edit-a"', '"edit-b"'));
  assert.deepEqual(
    presses(app.w).map((s) => [s.ref, s.at]),
    [
      ['@a2', 2_000],
      ['@e2', presses(app.w)[1]?.at],
    ],
  );
});

// G22 interruption: real Android captures of a full-screen promo presented over a mounted Home. Android lists only
// the modal's window, so the stored target is React-only; the presence read proves it behind the modal. The
// acquisition itself was complete (`nativeAcquisition`), as a device capture records in captureCoverage.
function promo(name: string): Screen {
  const a = JSON.parse(
    readFileSync(
      new URL(`../../fixtures/android-promo-modal/${name}.json`, import.meta.url),
      'utf8',
    ),
  ).joinArgs;
  return {
    ...joinScreen(
      a.nodes,
      a.digest,
      a.front,
      a.coverage,
      a.reactHostEvidence,
      a.nativePresence,
      a.nativeAcquisition,
    ),
    captureCoverage: { native: 'complete', react: 'complete' },
  };
}
const PROMO: Arm = {
  name: 'promo',
  plan: planFor('qa-promo-home-target'),
  fresh: () => element('@t', 'Target', { testID: 'qa-promo-home-target' }),
  late: (ref) => element(ref, 'Target', { testID: 'qa-promo-home-target' }),
  yaml: /- tapOn: \{ id: "qa-promo-home-target" \}/,
};

test('AI-867 G22 (behind a modal): a late stored target proven behind a presented modal fails without dismissal', async () => {
  const app = device((t, w) => {
    if (t < 1_500) return view([home]);
    return w.captures.at(-1)!.presence ? promo('wait-first-presence') : promo('tap-first-press');
  });
  const trap = runnerTrap(app);
  const ports = frontTrap(app);
  const { ledger, yaml, after } = await consume(PROMO, app);
  assert.equal(ledger.verdict, 'FAIL');
  replayedOnly(ledger, yaml, after);
  assert.match(
    ledger.failure!.seen,
    /^"qa-promo-home-target" is mounted behind a presented modal; it was not scrolled/,
  );
  // The matched read at 2,000 and its one presence read; the Close is never pressed.
  assert.deepEqual(
    app.w.captures.slice(-2).map((c) => `${c.start}${c.presence ? 'p' : ''}`),
    ['1900', '2000p'],
  );
  assert.deepEqual(app.w.sends, []);
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(ports, { recoverFront: 0, failureFront: 0 });
});
