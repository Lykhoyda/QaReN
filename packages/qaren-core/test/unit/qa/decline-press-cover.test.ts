import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { declinePressClosed, isDeclinePress, pressRecord } from '../../../dist/qa/recover.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import { element, screen } from './judgment-fixtures.ts';

// AI-653: a planned Tap on a decline control closes the prompt it was pressed on. When its own
// read-back is a complete app capture with no decline control left, a cover that arrives after
// it goes to the ordinary interruption rules instead of the previous-plan-press veto.

// The prompt the plan's own Tap dismisses: a heading and one decline control.
const prompt = (decline = 'Not now') =>
  screen([element('@heading', 'Turn on reminders?', { kind: 'text' }), element('@no', decline)]);
// What the prompt's decline leaves: a screen with no decline control.
const home = () => screen([element('@lists', 'Lists', { kind: 'text' })]);
// The cover that arrives after the read-back: one decline control and nothing else.
const offer = () =>
  screen([
    element('@offer-title', 'Weekend offer', { kind: 'text' }),
    element('@offer-no', 'Not now'),
  ]);
// What the cover's decline leaves: the next step's target.
const lists = () => screen([element('@open', 'Open saved list')]);
// What the next step's own Tap opens.
const saved = () => screen([element('@saved-title', 'Saved list', { kind: 'text' })]);

function capture(platform: 'ios' | 'android'): Screen {
  const { joinArgs: a } = JSON.parse(
    readFileSync(
      new URL(`../../fixtures/${platform}-promo-modal/wait-first-presence.json`, import.meta.url),
      'utf8',
    ),
  );
  return join(
    a.nodes,
    a.digest,
    a.front,
    a.coverage,
    a.reactHostEvidence,
    a.nativePresence,
    a.nativeAcquisition,
  );
}

// `pressed` maps a pressed ref to the screen it leads to; the cover is shown once the planned
// Tap's row has passed, so it is never on that Tap's own read-back.
function app(initial: Screen, pressed: Record<string, () => Screen>, cover?: () => Screen) {
  let current = initial;
  let clock = 0;
  let covered = false;
  const actions: string[] = [];
  const vetoes: string[] = [];
  const notes: string[] = [];
  const deps: WalkerDeps = {
    note: (message) => notes.push(message),
    async captureScreen() {
      return current;
    },
    async press(ref) {
      actions.push(`press ${ref}`);
      if (pressed[ref]) current = pressed[ref]();
      return { ok: true, proven: false, executed: true };
    },
    async fill() {
      throw new Error('unexpected fill');
    },
    async scroll() {
      throw new Error('unexpected scroll');
    },
    async back() {
      throw new Error('unexpected back');
    },
    async dialog() {
      throw new Error('unexpected dialog');
    },
    async hideDevMenu() {
      throw new Error('unexpected dev menu');
    },
    async screenshot(name) {
      return name;
    },
    interruptionRejected: (event) => vetoes.push(event.veto),
    now: () => clock,
    async sleep(ms) {
      clock += ms;
    },
    row(row) {
      if (cover && !covered && row.line === 1 && row.outcome === 'pass') {
        covered = true;
        current = cover();
      }
    },
  };
  return { deps, actions, vetoes, notes, show: (next: Screen) => (current = next) };
}

const run = (text: string, f: ReturnType<typeof app>) => runPlan(parsePlan(text).blocks!, f.deps);

const NEXT_STEPS = ['2. Wait for "Open saved list" to appear', '2. Tap "Open saved list"'];

test('H1: a cover after a planned decline whose read-back is decline-free is declined once', async () => {
  for (const decline of ['Not now', 'Skip', 'Close', 'Cancel', 'Maybe later', 'Don’t allow']) {
    for (const next of NEXT_STEPS) {
      const name = `${decline} / ${next}`;
      const f = app(prompt(decline), { '@no': home, '@offer-no': lists, '@open': saved }, offer);
      const result = await run(`1. Tap "${decline}"\n${next}`, f);
      assert.equal(result.verdict, 'PASS', `${name}: ${result.failure?.seen}`);
      assert.deepEqual(f.actions.slice(0, 2), ['press @no', 'press @offer-no'], name);
      assert.equal(f.actions.filter((a) => a === 'press @no').length, 1, name);
      assert.equal(result.recoveries, 1, name);
      assert.ok(!f.vetoes.includes('previous-plan-press'), name);
      const recovered = result.steps.find((row) => row.line === 2 && row.outcome === 'retry');
      assert.equal(recovered?.interruption?.outcome, 'dismissed', name);
    }
  }
});

test('H2: real promo captures after a planned decline: the React-only target behind the modal is uncovered', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const promo = capture(platform);
    const close = promo.elements.find((e) => e.testID === 'qa-promo-close')!;
    const homeTarget = () =>
      screen([element('@target', 'Promo target', { testID: 'qa-promo-home-target' })]);
    const f = app(prompt(), { '@no': home, [close.ref]: homeTarget }, () => capture(platform));
    const result = await run('1. Tap "Not now"\n2. Wait for "qa-promo-home-target" to appear', f);
    assert.equal(result.verdict, 'PASS', `${platform}: ${result.failure?.seen}`);
    assert.deepEqual(f.actions, ['press @no', `press ${close.ref}`], platform);
    assert.equal(result.recoveries, 1, platform);
  }
});

test('H4: the device row shape: a Wait passes on the promo, then the covered Tap declines it once', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const promo = capture(platform);
    const close = promo.elements.find((e) => e.testID === 'qa-promo-close')!;
    const heading = promo.elements.find((e) => e.kind === 'text')!.label!;
    const homeTarget = () =>
      screen([element('@target', 'Promo target', { testID: 'qa-promo-home-target' })]);
    const tapped = () => screen([element('@tapped', 'Target taps: 1', { kind: 'text' })]);
    const f = app(prompt(), { '@no': home, [close.ref]: homeTarget, '@target': tapped }, () =>
      capture(platform),
    );
    const result = await run(
      `1. Tap "Not now"\n2. Wait for "${heading}" to appear\n3. Tap "qa-promo-home-target"`,
      f,
    );
    assert.equal(result.verdict, 'PASS', `${platform}: ${result.failure?.seen}`);
    assert.deepEqual(f.actions, ['press @no', `press ${close.ref}`, 'press @target'], platform);
    assert.equal(result.recoveries, 1, platform);
  }
});

// A strict permission opt-in: a soft decline and a permission accept, nothing else.
const optIn = () =>
  screen([element('@offer-no', 'Not now'), element('@allow', 'Allow notifications')]);

test('H5: an opt-in after a planned decline with a decline-free read-back goes to the ordinary rule (D3)', async () => {
  const f = app(prompt(), { '@no': home, '@offer-no': lists, '@open': saved }, optIn);
  const result = await run('1. Tap "Not now"\n2. Tap "Open saved list"', f);
  assert.equal(result.verdict, 'PASS', result.failure?.seen);
  assert.deepEqual(f.actions, ['press @no', 'press @offer-no', 'press @open']);
  assert.ok(!f.actions.includes('press @allow'));
  const recovered = result.steps.find((row) => row.line === 2 && row.outcome === 'retry');
  assert.equal(recovered?.interruption?.outcome, 'dismissed');
  assert.equal(recovered?.interruption?.screenClass, 'permission-opt-in');
  assert.notEqual(recovered?.interruption?.afterPlannedPress, true);
});

test('N4: an opt-in after a planned accept keeps the tap-was-answer refusal', async () => {
  const accept = () =>
    screen([element('@heading', 'Turn on reminders?', { kind: 'text' }), element('@yes', 'Allow')]);
  const f = app(accept(), { '@yes': home, '@offer-no': lists, '@open': saved }, optIn);
  const result = await run('1. Tap "Allow"\n2. Tap "Open saved list"', f);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(f.actions, ['press @yes']);
  assert.equal(result.failure?.subreason, 'previous-plan-press');
  assert.match(
    result.failure?.seen ?? '',
    /the previous tap was an opt-in answer, so nothing was dismissed/,
  );
});

test('N1: an opener whose read-back is decline-free still protects the cover', async () => {
  const opener = () => screen([element('@go', 'Continue')]);
  for (const next of NEXT_STEPS) {
    const f = app(opener(), { '@go': home, '@offer-no': lists }, offer);
    const result = await run(`1. Tap "Continue"\n${next}`, f);
    assert.equal(result.verdict, 'FAIL', next);
    assert.deepEqual(f.actions, ['press @go'], next);
    assert.equal(result.failure?.subreason, 'previous-plan-press', next);
  }
});

test('N2: a planned decline whose read-back still shows a decline is protected and never pressed twice', async () => {
  // The press changed the screen, but the prompt's decline is still there.
  const stillPrompt = () =>
    screen([
      element('@heading', 'Turn on reminders now?', { kind: 'text' }),
      element('@no', 'Not now'),
    ]);
  for (const next of NEXT_STEPS) {
    const f = app(prompt(), { '@no': stillPrompt });
    const result = await run(`1. Tap "Not now"\n${next}`, f);
    assert.equal(result.verdict, 'FAIL', next);
    assert.deepEqual(f.actions, ['press @no'], next);
    assert.equal(result.failure?.subreason, 'previous-plan-press', next);
  }
});

test('N3: a planned decline whose read-back is incomplete keeps protection', async () => {
  const partial = (): Screen => ({ ...home(), coverage: { native: 'complete', react: 'partial' } });
  for (const next of NEXT_STEPS) {
    const f = app(prompt(), { '@no': partial, '@offer-no': lists }, offer);
    const result = await run(`1. Tap "Not now"\n${next}`, f);
    assert.equal(result.verdict, 'FAIL', next);
    assert.deepEqual(f.actions, ['press @no'], next);
    assert.equal(result.failure?.subreason, 'previous-plan-press', next);
  }
});

test('H3: after an opener, a planned decline with a decline-free read-back ends the opener protection too', async () => {
  // Tap Continue opens the prompt (protected); Not now closes it on a decline-free read-back,
  // which also lapses the opener's protection exactly as a later decline-free pass does today.
  const opener = () => screen([element('@go', 'Continue')]);
  const f = app(opener(), {
    '@go': () => prompt(),
    '@no': home,
    '@offer-no': lists,
    '@open': saved,
  });
  f.deps.row = (row) => {
    if (row.line === 2 && row.outcome === 'pass') f.show(offer());
  };
  const result = await run('1. Tap "Continue"\n2. Tap "Not now"\n3. Tap "Open saved list"', f);
  assert.equal(result.verdict, 'PASS', result.failure?.seen);
  assert.deepEqual(f.actions, ['press @go', 'press @no', 'press @offer-no', 'press @open']);
});

test('L1: core.log names each passed planned decline and whether it armed protection', async () => {
  const notes = (f: ReturnType<typeof app>) =>
    f.notes.filter((note) => note.startsWith('decline-press='));
  const closed = app(prompt(), { '@no': home, '@offer-no': lists, '@open': saved }, offer);
  await run('1. Tap "Not now"\n2. Tap "Open saved list"', closed);
  assert.deepEqual(notes(closed), ['decline-press={"line":1,"protected":false}']);
  const stillPrompt = () =>
    screen([
      element('@heading', 'Turn on reminders now?', { kind: 'text' }),
      element('@no', 'Not now'),
    ]);
  const kept = app(prompt(), { '@no': stillPrompt });
  await run('1. Tap "Not now"\n2. Tap "Open saved list"', kept);
  assert.deepEqual(notes(kept), ['decline-press={"line":1,"protected":true}']);
  const opener = app(screen([element('@go', 'Continue')]), { '@go': home });
  await run('1. Tap "Continue"\n2. Tap "Open saved list"', opener);
  assert.deepEqual(notes(opener), []);
});

test('U1: declinePressClosed needs a decline label, a complete read-back and no decline left', () => {
  const tap = prompt();
  const record = pressRecord(tap, tap.elements[1]);
  assert.equal(record.label, 'not now');
  assert.equal(declinePressClosed(record, home()), true);
  assert.equal(declinePressClosed({ label: 'NOT  NOW' }, home()), false);
  assert.equal(declinePressClosed({ label: 'continue' }, home()), false);
  assert.equal(declinePressClosed({}, home()), false);
  assert.equal(declinePressClosed(undefined, home()), false);
  assert.equal(declinePressClosed(record, offer()), false);
  assert.equal(
    declinePressClosed(record, { ...home(), coverage: { native: 'complete', react: 'partial' } }),
    false,
  );
  assert.equal(declinePressClosed(record, { ...home(), front: 'dialog' }), false);
  // The tapped label still on the read-back, offscreen or as static text, keeps protection.
  for (const left of [
    element('@no', 'Not now', { offscreen: true }),
    element('@no-text', 'NOT  NOW', { kind: 'text' }),
  ])
    assert.equal(declinePressClosed(record, screen([...home().elements, left])), false, left.ref);
  for (const label of ['close', 'not now', 'maybe later', 'later', 'skip', 'no thanks'])
    assert.equal(isDeclinePress({ label }), true, label);
  for (const label of ['dismiss', 'cancel', "don't allow"])
    assert.equal(isDeclinePress({ label }), true, label);
  for (const label of ['continue', 'allow', 'ok', 'got it', 'done', 'not now please'])
    assert.equal(isDeclinePress({ label }), false, label);
});
