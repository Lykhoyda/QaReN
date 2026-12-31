import '../../helpers/private-tmp.ts';
// Intent: AI-799 and the approved plan for it. A project lists private texts under privateOnScreen. In strict mode a
// listed text on any screen QaReN reads during the clip keeps the clip back, one read anywhere in the run keeps the
// failing step's picture back, and the text is masked wherever QaReN writes it or asks Jev. The verdict, the step
// pictures, the proof of a Tap and what a check finds stay the same as without the list.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { test } from 'node:test';
import { CaptureDeadline, NativeCaptureError } from '../../../dist/qa/capture.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { RunInputs } from '../../../dist/qa/inputs.js';
import { createJev } from '../../../dist/qa/jev.js';
import type { WalkResult } from '../../../dist/qa/ledger.js';
import { lineEdges, parsePrivateOnScreen } from '../../../dist/qa/listed-private.js';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import { matchPrivate, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { Judge } from '../../../dist/qa/questions.js';
import { type NativeNode, join, type Screen } from '../../../dist/qa/screen.js';
import { decodePng } from '../../../dist/qa/tap-pixels.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import { setRedactionKey } from '../../../dist/util/redact.js';
import { choice, element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';
import { noteScreen } from './keyboard-edge-fixtures.ts';
import { keyboardClosed, layout, reading } from './paint-cover-fixtures.ts';

// Red-first: the module is absent on some bases.
const operations: Record<string, any> =
  await import('../../../dist/domain/android-front-operation.js').catch(() => ({}));

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url));
const table = JSON.parse(fixture('listed-private.json').toString()) as {
  listed: string[];
  text: string;
  masked: string;
}[];
const noJev = () => scriptedJudge(() => assert.fail('a quoted line is model-free'));

interface Run {
  result: WalkResult;
  pictures: number;
  sends: string[];
}

type Scenario = () => { deps: WalkerDeps; plan: string };

// One journey, walked with the list or without it, on a fresh copy of the same screens.
async function walk(scenario: Scenario, listed: string[] = [], failing?: Failing): Promise<Run> {
  const { deps, plan } = scenario();
  const privacy = new ObservedPrivacy();
  privacy.listTexts(listed);
  deps.privacy = privacy;
  deps.videoPolicy = 'strict';
  let pictures = 0;
  const sends: string[] = [];
  const { screenshot, press, captureScreen } = deps;
  deps.screenshot = async (name) => {
    pictures += 1;
    return screenshot(name);
  };
  deps.press = async (ref, context) => {
    sends.push(ref);
    return press(ref, context);
  };
  let reads = 0;
  deps.captureScreen = async (options) => {
    reads += 1;
    if (failing?.when(reads, options)) throw failing.error();
    return captureScreen(options);
  };
  const result = (await runPlan(parsePlan(plan).blocks!, deps)) as WalkResult;
  if (failing) failing.reads = reads;
  return { result, pictures, sends };
}

interface Failing {
  when: (read: number, options?: { everyView?: boolean }) => boolean;
  error: () => Error;
  reads?: number;
}

// What a list must leave alone: everything but the publish decision.
function unchanged({ result, pictures, sends }: Run): unknown {
  const { videoPublication: _video, listed: _listed, mediaWithheld, ...rest } = result;
  return { rest, screenshots: mediaWithheld?.screenshots, pictures, sends };
}

const welcome = (...more: Parameters<typeof element>[]) =>
  screen([
    element('@next', 'Next'),
    element('@greeting', 'Welcome, Robin', { kind: 'text' }),
    ...more.map((args) => element(...args)),
  ]);
const plain = (...labels: string[]) =>
  screen([
    element('@next', 'Next'),
    ...labels.map((label, i) => element(`@t${i}`, label, { kind: 'text' })),
  ]);

test('the shared table: which texts a listed text covers, and what is left readable', () => {
  assert.ok(table.length >= 20);
  for (const { listed, text, masked } of table) {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(listed);
    assert.equal(matchPrivate(text, privacy.privateSet(), 'durable').text, masked, text);
  }
});

test('private values that a listed text joins leave no part of any of them readable', () => {
  const values = [
    { text: 'pin-Robin', provenance: 'input' as const },
    { text: 'Robin Hood', provenance: 'listed-text' as const },
    { text: 'Hood-4711', provenance: 'input' as const },
  ];
  assert.equal(
    matchPrivate('Saved pin-Robin Hood-4711 today', { values }, 'durable').text,
    'Saved ••• today',
  );
  const earlier = [
    { text: 'Anna Robin', provenance: 'input' as const },
    { text: 'Robin Hood', provenance: 'input' as const },
    { text: 'Robin', provenance: 'listed-text' as const },
  ];
  assert.equal(
    matchPrivate('Saved Anna Robin Hood today', { values: earlier }, 'durable').text,
    'Saved ••• today',
  );
});

// The privacy a run holds after it typed the value, as a runtime input or into a password field.
function typedAs(kind: 'input' | 'password', value: string, listed: string[]): ObservedPrivacy {
  const privacy = new ObservedPrivacy([value]);
  if (kind === 'input') privacy.classifyInputs([value]);
  else {
    privacy.concealFallback(value, true);
    privacy.didFill(value);
  }
  privacy.listTexts(listed);
  return privacy;
}

// Intent: AI-799, and the rule that a part of a typed value is hidden in any letter case. A value that is typed and
// listed is hidden by both: only the typed value's rule covers a part of it, and only the list its full-width form.
test('a value that is typed and listed is hidden in every letter case by either rule', () => {
  for (const [value, ...shown] of [
    ['schmidt', 'SCHMIDT', 'Schmidt', 'SCHMI', 'ＳＣＨＭＩＤＴ'],
    ['SCHMIDT', 'schmidt', 'Midt', 'ｓｃｈｍｉｄｔ'],
    ['Weiß', 'WEISS', 'WEIẞ', 'WEI', 'ＷＥＩＳＳ'],
    ['ELİF', 'elif', 'Elif', 'LIF', 'ｅｌｉｆ'],
  ])
    for (const kind of ['input', 'password'] as const) {
      const set = typedAs(kind, value, [value]).privateSet();
      for (const text of shown)
        for (const policy of ['model', 'durable', 'identifier'] as const)
          assert.deepEqual(
            matchPrivate(`Back ${text} Step`, set, policy),
            { text: 'Back ••• Step', hit: true },
            `${kind} ${value} ${text} ${policy}`,
          );
    }
});

// Intent: AI-799, and the rule that a part of a typed value is hidden in any letter case. The mask over a listed text
// must not cut a word that holds more of a typed value, or the rest of the word is too short to be known as a part.
test('a listed text inside a typed value leaves no rest of that value readable', () => {
  for (const [value, listed, ...shown] of [
    ['Schmidt9x', 'Schmidt', 'SCHMIDT9X', 'schmidt9', 'xSchmidt9'],
    ['Weiß-77', 'Weiß', 'WEISS-7', 'WEIẞ-7'],
    ['anna.schmidt@example.com', 'Schmidt', 'A.SCHMIDT', 'a.Schmidt'],
    ['elif.kaya@example.com', 'Elif', 'ELİF.K', 'Elif.k'],
  ])
    for (const kind of ['input', 'password'] as const) {
      const set = typedAs(kind, value, [listed]).privateSet();
      for (const text of shown)
        for (const policy of ['model', 'durable', 'identifier'] as const)
          assert.deepEqual(
            matchPrivate(`Back ${text} Step`, set, policy),
            { text: 'Back ••• Step', hit: true },
            `${kind} ${listed} in ${text} ${policy}`,
          );
    }
});

// Intent: AI-799. Jev compares texts by their tokens, so a token stands for the listed text alone, never for a longer
// text that also holds a part of a typed value.
test('a judge token for a listed text covers nothing more', () => {
  const mask = typedAs('password', 'Hood-4711', ['Robin Hood']).maskForModel([], []);
  const token = mask.apply('Robin Hood');
  assert.match(token, /^\[QAREN_VALUE_\d\]$/);
  assert.equal(mask.apply('Hello ROBIN HOOD today'), `Hello ${token} today`);
  assert.equal(mask.apply('Hello Robin Hood-47 today'), 'Hello ••• today');
});

test('a list is one to fifty different texts of at most 256 bytes without control characters', () => {
  assert.deepEqual(parsePrivateOnScreen(undefined), []);
  assert.deepEqual(parsePrivateOnScreen({ texts: ['Robin'] }), ['Robin']);
  assert.deepEqual(parsePrivateOnScreen({ texts: ['é'.repeat(128)] }), ['é'.repeat(128)]);
  for (const value of [
    null,
    [],
    ['Robin'],
    {},
    { texts: [] },
    { texts: 'Robin' },
    { texts: ['Robin', 'Robin'] },
    { texts: [' \u00a0'] },
    { texts: ['\u200b\u00ad '] },
    { texts: ['Ro\nbin'] },
    { texts: [7] },
    { texts: ['é'.repeat(128) + 'a'] },
    { texts: Array.from({ length: 51 }, (_, i) => `Name ${i}`) },
    { texts: ['Robin'], testIDs: ['greeting'] },
  ])
    assert.equal(parsePrivateOnScreen(value), undefined, JSON.stringify(value));
});

// The name shows on one screen in the middle of the walk; the plan checks it there by its full text.
const greeted: Scenario = () => {
  const f = walker([], noJev());
  let at = 0;
  f.deps.captureScreen = async () => [plain('Start'), welcome(), plain('End')][at];
  f.deps.press = async () => {
    at += 1;
    return { ok: true, proven: true };
  };
  return {
    deps: f.deps,
    plan: '✓ "Start"\n1. Tap "Next"\n✓ "Welcome, Robin"\n2. Tap "Next"\n✓ "End"',
  };
};

test('a listed text on a screen keeps the clip back and changes nothing else', async () => {
  const without = await walk(greeted);
  const withList = await walk(greeted, ['Robin']);
  assert.equal(without.result.verdict, 'PASS');
  assert.equal(without.result.videoPublication, 'eligible');
  assert.equal('listed' in without.result, false);
  assert.equal(withList.result.videoPublication, 'withheld-privacy');
  assert.deepEqual(withList.result.mediaWithheld, {
    video: { reason: 'listed-private', source: 'listed-text', line: 2 },
  });
  assert.deepEqual(withList.result.listed, {
    texts: 1,
    seen: { source: 'listed-text', line: 2 },
  });
  assert.equal(withList.result.verdict, 'PASS');
  assert.equal(withList.pictures, without.pictures);
  assert.ok(withList.pictures > 0);
  assert.deepEqual(withList.sends, without.sends);
  assert.deepEqual(
    withList.result.steps.map(({ line, outcome, screenshot, resolvedBy }) => ({
      line,
      outcome,
      screenshot,
      resolvedBy,
    })),
    without.result.steps.map(({ line, outcome, screenshot, resolvedBy }) => ({
      line,
      outcome,
      screenshot,
      resolvedBy,
    })),
  );
  assert.doesNotMatch(JSON.stringify(withList.result), /robin/i);
  assert.match(JSON.stringify(without.result), /Welcome, Robin/);
});

// Source: AI-799. An app often draws a typed name with a typographic apostrophe or an invisible character in it.
test('a listed text drawn with other apostrophes, hyphens, widths or invisible characters keeps the clip back', async () => {
  for (const [listed, drawn] of [
    ["O'Brien", 'Welcome, O\u2019Brien'],
    ['Anne-Marie', 'Welcome, Anne\u2011Marie'],
    ['Robin', 'Welcome, Ro\u00adbin'],
    ['Robin', 'Welcome, Ro\u200bbin'],
    ['Robin', 'Welcome, \uff32\uff4f\uff42\uff49\uff4e'],
  ]) {
    const drawnSo: Scenario = () => {
      const f = walker([], noJev());
      f.deps.captureScreen = async () => plain('Start', drawn);
      return { deps: f.deps, plan: '✓ "Start"' };
    };
    const { result } = await walk(drawnSo, [listed]);
    assert.equal(result.verdict, 'PASS', drawn);
    assert.equal(result.videoPublication, 'withheld-privacy', drawn);
    assert.equal(result.mediaWithheld?.video?.reason, 'listed-private', drawn);
  }
});

test('a listed text that never shows leaves the clip eligible', async () => {
  const withList = await walk(greeted, ['Noor']);
  assert.equal(withList.result.videoPublication, 'eligible');
  assert.deepEqual(withList.result.listed, { texts: 1 });
  assert.deepEqual(unchanged(withList), unchanged(await walk(greeted)));
});

const png = (name: string) => fixture(`tap-pixels/${name}.png`);
// A switch that changes only its pixels, on a screen that greets the person by name.
const pixelProof: Scenario = () => {
  const image = decodePng(png('toggle1-before'))!;
  const nodes: NativeNode[] = [
    {
      ref: '@toggle',
      index: 0,
      type: 'Button',
      label: 'Alerts',
      identifier: 'alerts',
      hittable: true,
      rect: { x: 0, y: 0, width: image.width / 3, height: image.height / 3 },
    },
  ];
  const f = walker([], noJev());
  let pressed = false;
  f.deps.captureScreen = async () => {
    const joined = join(nodes, []);
    return {
      ...joined,
      visibleText: [...joined.visibleText, 'Welcome, Robin'],
      front: 'app',
      pointScale: 3,
      coverage: { native: 'complete', react: 'complete' },
    };
  };
  f.deps.press = async () => {
    pressed = true;
    return { ok: true, proven: false };
  };
  f.deps.comparisonScreenshot = async () => png(pressed ? 'toggle1-after' : 'toggle1-before');
  return { deps: f.deps, plan: '1. Tap "alerts"\n✓ "Alerts"' };
};

test('a Tap that only its pixels prove is proven the same way beside a listed text', async () => {
  const without = await walk(pixelProof);
  const withList = await walk(pixelProof, ['Robin']);
  assert.equal(without.result.verdict, 'PASS', JSON.stringify(without.result));
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.equal(without.result.videoPublication, 'eligible');
  assert.equal(withList.result.videoPublication, 'withheld-privacy');
});

// QaReN goes on after some failed reads and still ends in PASS; then nobody would learn that a screen of the clip was
// never read. `least` is how many such reads a journey must have.
const pollsUntilShown: Scenario = () => {
  const f = walker([], noJev());
  f.deps.captureScreen = async () => (f.deps.now() < 600 ? plain('Loading') : plain('Ready'));
  return { deps: f.deps, plan: '1. Wait for "Ready" to appear\n✓ "Ready"' };
};
const aboveKeyboard: Scenario = () => {
  const f = walker([], noJev());
  f.deps.platform = 'ios';
  f.deps.captureScreen = async (options) => {
    await f.deps.sleep(100);
    return noteScreen(options?.everyView === true);
  };
  return { deps: f.deps, plan: '1. Wait for "profile-note-0" to appear' };
};
const errors = {
  'runs out of time': () => new CaptureDeadline(),
  'ends in an error': () => new NativeCaptureError(),
};

for (const [name, scenario, least] of [
  ['a wait', pollsUntilShown, 0],
  ['the picture proof of a Tap', pixelProof, 0],
  ['a wait above the keyboard', aboveKeyboard, 1],
  ['a plain journey', greetingless, 0],
] as const)
  test(`one failed read in ${name} holds the clip and changes nothing else`, async () => {
    const whole: Failing = { when: () => false, error: errors['ends in an error'] };
    assert.equal((await walk(scenario, [], whole)).result.verdict, 'PASS');
    let swallowed = 0;
    for (const error of Object.values(errors))
      for (let n = 1; n <= whole.reads!; n += 1) {
        const failing = (): Failing => ({ when: (read) => read === n, error });
        const without = await walk(scenario, [], failing());
        const withList = await walk(scenario, ['Noor'], failing());
        assert.deepEqual(unchanged(withList), unchanged(without), `read ${n}`);
        assert.notEqual(withList.result.videoPublication, 'eligible', `read ${n}`);
        assert.ok(withList.result.listed?.unread, `read ${n}`);
        if (without.result.verdict !== 'PASS' || without.result.videoPublication !== 'eligible')
          continue;
        swallowed += 1;
        assert.equal(withList.result.videoPublication, 'withheld-privacy');
        assert.equal(withList.result.mediaWithheld?.video?.reason, 'listed-unread');
        assert.equal(
          withList.result.mediaWithheld?.video?.line,
          withList.result.listed!.unread!.line,
        );
      }
    assert.ok(swallowed >= least, `${swallowed} failed reads left a PASS with a clip`);
  });

function greetingless() {
  const f = walker([], noJev());
  let at = 0;
  f.deps.captureScreen = async () => [plain('Start'), plain('End')][at];
  f.deps.press = async () => {
    at = 1;
    return { ok: true, proven: true };
  };
  return { deps: f.deps, plan: '✓ "Start"\n1. Tap "Next"\n✓ "End"' };
}

const everyViewFailsOnce = (): Failing => {
  let failed = false;
  return {
    when: (_read, options) => options?.everyView === true && !failed && (failed = true),
    error: errors['runs out of time'],
  };
};

test('the read of every view above the keyboard holds the clip when it alone fails', async () => {
  const without = await walk(aboveKeyboard, [], everyViewFailsOnce());
  const withList = await walk(aboveKeyboard, ['Noor'], everyViewFailsOnce());
  assert.equal(without.result.verdict, 'PASS');
  assert.equal(without.result.videoPublication, 'eligible');
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.deepEqual(withList.result.mediaWithheld?.video, { reason: 'listed-unread', line: 1 });
});

test('a read that iOS returned incomplete holds the clip at its line', async () => {
  const scenario: Scenario = () => {
    const { deps, plan } = greetingless();
    const { captureScreen } = deps;
    let reads = 0;
    deps.captureScreen = async (options) => {
      const read = await captureScreen(options);
      return ++reads === 1
        ? { ...read, coverage: { native: 'incomplete', react: 'complete' } }
        : read;
    };
    return { deps, plan: plan.replace('✓ "Start"\n', '') };
  };
  const without = await walk(scenario);
  const withList = await walk(scenario, ['Noor']);
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.deepEqual(withList.result.listed, { texts: 1, unread: { line: 1 } });
  assert.notEqual(withList.result.videoPublication, 'eligible');
});

// A Wait passed beside a view that may hide its element reads every view once more, after its verdict.
const coveredWait = async (everyView?: () => Promise<Screen>): Promise<Scenario> => {
  const state = keyboardClosed('plain-cover');
  const covered = await reading(state, false);
  const every = await reading(state, true);
  return () => {
    const { deps } = walker([], noJev());
    deps.platform = 'ios';
    deps.captureScreen = async () => covered;
    deps.coverReads = {
      layout: async () => layout(state),
      everyView:
        everyView ??
        (async () => ({
          ...every,
          elements: [...every.elements, element('@greeting', 'Welcome, Robin', { kind: 'text' })],
        })),
      dragStart: () => assert.fail('a Wait does not scroll'),
    };
    return { deps, plan: '1. Wait for "profile-note-0" to appear' };
  };
};

test('a listed text only the read for a cover saw after a Wait passed holds the clip', async () => {
  const scenario = await coveredWait();
  const without = await walk(scenario);
  const withList = await walk(scenario, ['Robin']);
  assert.equal(without.result.verdict, 'PASS');
  assert.equal(without.result.steps[0].coverUnproven, 'suspect');
  assert.equal(without.result.videoPublication, 'eligible');
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.equal(withList.result.videoPublication, 'withheld-privacy');
  assert.deepEqual(withList.result.mediaWithheld?.video, {
    reason: 'listed-private',
    source: 'listed-text',
    line: 1,
  });
  assert.equal((await walk(scenario, ['Noor'])).result.videoPublication, 'eligible');
});

test('a read for a cover that fails after a Wait passed counts as unread, not as clean', async () => {
  const scenario = await coveredWait(async () => {
    throw new NativeCaptureError();
  });
  const without = await walk(scenario);
  const withList = await walk(scenario, ['Robin']);
  assert.equal(without.result.verdict, 'PASS');
  assert.equal(without.result.steps[0].coverUnproven, 'unchecked');
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.notEqual(withList.result.videoPublication, 'eligible');
  assert.deepEqual(withList.result.listed, { texts: 1, unread: { line: 1 } });
});

// The saved login signs in on a screen that greets the last user; the clip starts after it.
const login =
  (wall: Screen, home = plain('Home')): Scenario =>
  () => {
    const f = walker([], noJev());
    let loggedIn = false;
    f.deps.captureScreen = async () => {
      await f.deps.sleep(50);
      return loggedIn ? home : wall;
    };
    f.deps.press = async (ref) => {
      if (ref === '@login') loggedIn = true;
      return { ok: true, proven: true };
    };
    f.deps.hideDevMenu = async () => ({ ok: true, proven: true });
    f.deps.login = {
      marker: { id: 'login-screen' },
      block: parsePlan('1. Wait for "Sign in" to appear\n2. Tap "Sign in"').blocks![0],
    };
    // The login block's own lines are 1 and 2, so a line taken from it shows.
    return { deps: f.deps, plan: '\n\n\n\n1. Tap "Next"\n✓ "Home"' };
  };
// A login whose form sits right above the iOS keyboard, so its wait needs the read of every view.
const loginAboveKeyboard: Scenario = () => {
  const { deps, plan } = login(plain('Login'))();
  deps.platform = 'ios';
  let loggedIn = false;
  deps.captureScreen = async (options) => {
    await deps.sleep(50);
    if (loggedIn) return plain('Home');
    const form = await noteScreen(options?.everyView === true);
    return { ...form, coverage: { native: 'complete', react: 'complete' } };
  };
  deps.press = async () => {
    loggedIn = true;
    return { ok: true, proven: true };
  };
  deps.login = {
    marker: { id: 'profile-notes-input' },
    block: parsePlan('1. Wait for "profile-note-0" to appear\n2. Tap "profile-notes-save"')
      .blocks![0],
  };
  return { deps, plan };
};
const wall = (greeting: string) =>
  screen([
    element('@login', 'Sign in', { testID: 'login-screen' }),
    element('@hello', greeting, { kind: 'text' }),
  ]);

test('a listed text seen only during the replayed login holds the failing picture, not the clip', async () => {
  const { result } = await walk(login(wall('Welcome back, Robin')), ['Robin']);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(typeof result.publishFromMs, 'number');
  assert.equal(result.videoPublication, 'eligible');
  assert.deepEqual(result.listed?.seen, { source: 'listed-text', line: 5 });
});

test('a read that fails only during the replayed login holds the failing picture, not the clip', async () => {
  const without = await walk(loginAboveKeyboard, [], everyViewFailsOnce());
  const withList = await walk(loginAboveKeyboard, ['Robin'], everyViewFailsOnce());
  assert.equal(without.result.verdict, 'PASS', JSON.stringify(without.result));
  assert.deepEqual(unchanged(withList), unchanged(without));
  assert.equal(withList.result.videoPublication, 'eligible');
  assert.deepEqual(withList.result.listed?.unread, { line: 5 });
  assert.equal(withList.result.listed?.seen, undefined);
});

test('the extra read for a cover inside the replayed login names the plan line it interrupted', async () => {
  const covered = await coveredWait();
  const { result } = await walk(() => {
    const { deps, plan } = loginAboveKeyboard();
    const { captureScreen } = deps;
    const form = covered().deps;
    deps.captureScreen = async (options) => {
      const read = await captureScreen(options);
      if (read.visibleText.includes('Home')) return read;
      return {
        ...(await form.captureScreen(options)),
        coverage: { native: 'complete', react: 'complete' },
      };
    };
    deps.coverReads = form.coverReads;
    return { deps, plan };
  }, ['Robin']);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(result.listed, { texts: 1, seen: { source: 'listed-text', line: 5 } });
});

test('a listed text on the screen the clip starts on holds the clip, even when no later read shows it', async () => {
  const scenario: Scenario = () => {
    const { deps, plan } = login(wall('Welcome back'))();
    const { captureScreen } = deps;
    let homeReads = 0;
    deps.captureScreen = async (options) => {
      const read = await captureScreen(options);
      const isHome = read.visibleText.includes('Home');
      return isHome && ++homeReads === 1
        ? { ...read, visibleText: [...read.visibleText, 'Welcome, Robin'] }
        : read;
    };
    return { deps, plan };
  };
  const { result } = await walk(scenario, ['Robin']);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(typeof result.publishFromMs, 'number');
  assert.equal(result.videoPublication, 'withheld-privacy');
  assert.equal(result.mediaWithheld?.video?.reason, 'listed-private');
});

// A Tap can be proven by a changed screen hash, so a label that also holds a runtime input keeps the listed text in it.
test('a listed text stays in the label a screen hash is made of', () => {
  const privacy = new ObservedPrivacy();
  privacy.listTexts(['Robin']);
  const inputs = new RunInputs({ CODE: 'zebra-9177' }, ['CODE'], privacy);
  assert.equal(inputs.maskFilledEcho({ label: 'Robin zebra-9177' }).label, 'Robin •••');
});

// After a prompt covered the app, two extra reads prove an earlier Tap; no step looks at them again.
test('a listed text only the two reads after a covering prompt saw holds the clip', async () => {
  const save = () => element('@save', 'Save', { testID: 'save' });
  const covered =
    (review: string): Scenario =>
    () => {
      const f = walker([], noJev());
      f.deps.platform = 'android';
      let reads = 0;
      f.deps.recoverFront = async ({ cut }) => {
        cut();
        return { kind: 'restored', declined: true };
      };
      f.deps.captureScreen = async () => {
        reads += 1;
        if (reads === 2) {
          operations.markAndroidFrontStop?.();
          throw new NativeCaptureError();
        }
        if (reads === 1) return screen([save()]);
        const extra = reads <= 4 ? [element('@who', review, { kind: 'text' })] : [];
        return screen([save(), element('@t', 'Review', { kind: 'text' }), ...extra]);
      };
      f.deps.press = async (_ref, context) => {
        context.authorize();
        context.settleSend?.('completed');
        return { ok: true, proven: true };
      };
      return { deps: f.deps, plan: '1. Tap "Save"\n✓ "Review"' };
    };
  const { result } = await walk(covered('Policy of Robin'), ['Robin']);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(result.videoPublication, 'withheld-privacy');
  assert.deepEqual(result.mediaWithheld?.video, {
    reason: 'listed-private',
    source: 'listed-text',
    line: 1,
  });
});

test('a question to Jev holds a token in place of the listed text', async () => {
  const ask = async (listed: string[]) => {
    const judge = scriptedJudge((questions) =>
      Object.fromEntries(
        Object.entries(questions).map(([key, question]) => [
          key,
          question.type === 'choice' ? choice(question) : { type: 'noul', noul: 0.99 },
        ]),
      ),
    );
    const f = walker([welcome()], judge);
    f.deps.privacy = new ObservedPrivacy();
    f.deps.privacy.listTexts(listed);
    await runPlan(parsePlan('✓ The screen greets Robin by name').blocks!, f.deps);
    return JSON.stringify(judge.requests);
  };
  assert.match(await ask([]), /Welcome, Robin/);
  const masked = await ask(['Robin']);
  assert.match(masked, /Welcome, /);
  assert.doesNotMatch(masked, /robin/i);
});

const preflightRequest = (plan: string, privateOnScreen?: unknown) => ({
  v: 1,
  phase: 'plan-preflight',
  plan,
  platform: 'ios',
  appId: 'com.example.app',
  inputProtocol: 1,
  inputs: {},
  ...(privateOnScreen === undefined ? {} : { privateOnScreen }),
});

test('the check of a plan before any device refuses a bad list without quoting it', async () => {
  const preflight = (privateOnScreen: unknown) =>
    parseInputPreflight(preflightRequest('1. Tap "Next"', privateOnScreen), noJev());
  assert.equal(((await preflight({ texts: ['Robin'] })) as { ok: boolean }).ok, true);
  await assert.rejects(
    preflight({ texts: ['Robin', 'Robin'] }),
    (error: Error) => !/robin/i.test(`${error.message} ${error.stack}`),
  );
});

test('the first call before any device confirms the list by its size and quotes no text', async () => {
  const inventory = (privateOnScreen?: unknown) =>
    parseInputPreflight(
      { ...preflightRequest('1. Tap "Next"', privateOnScreen), phase: 'input-inventory' },
      noJev(),
    );
  assert.deepEqual(await inventory({ texts: ['Robin', 'Müller'] }), {
    ok: true,
    inputProtocol: 1,
    requiredInputs: [],
    privateOnScreen: 2,
  });
  assert.deepEqual(await inventory(), { ok: true, inputProtocol: 1, requiredInputs: [] });
  await assert.rejects(
    inventory({ texts: ['Robin', 'Robin'] }),
    (error: Error) => !/robin/i.test(`${error.message} ${error.stack}`),
  );
});

test('a phrase line sent to Jev before any device holds a mask in place of the listed text', async () => {
  const sent = async (privateOnScreen?: unknown) => {
    const bodies: string[] = [];
    const judge = createJev({
      apiKey: 'fake-private-credential',
      sleep: async () => undefined,
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response('{}', { status: 422 });
      },
    });
    // The first question only proves that Jev answers; the plan's own lines follow it.
    const ready: Judge = {
      calls: judge.calls,
      ask: async (state, questions, scope) =>
        scope === 'preflight'
          ? { preflight: { type: 'noul', noul: 0.99 } }
          : judge.ask(state, questions, scope),
    };
    await parseInputPreflight(
      preflightRequest('1. Visit the tile of Robin', privateOnScreen),
      ready,
    );
    return bodies.join('\n');
  };
  assert.match(await sent(), /Visit the tile of Robin/);
  const masked = await sent({ texts: ['Robin'] });
  assert.match(masked, /Visit the tile of /);
  assert.doesNotMatch(masked, /robin/i);
});

test('a long divider beside short listed texts is masked like any other line', () => {
  const privacy = new ObservedPrivacy();
  privacy.listTexts(['-', '--', '---', '----', '- Robin']);
  assert.equal(privacy.logMask()(`${'-'.repeat(60 * 1024)} left\n`), '••• left\n');
});

// Nobody reads the error output before the result is there, as when the log step is behind: more waits in the reader
// than the pipe holds.
test('the reader ends only when its log has taken the last line', async (t) => {
  const plan = '1. Tap "Tasks"';
  const lease = 'synthetic-lease';
  const payload = {
    runId: 'synthetic-last-line',
    t0: Date.now(),
    walkBudgetMs: 10_000,
    attachBudgetMs: 10_000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: '/synthetic',
    runDir: '/synthetic',
    lease,
    target: {
      deviceId: 'synthetic',
      deviceName: 'Synthetic',
      metroPort: 8081,
      metroUrlForDevice: 'http://127.0.0.1:8081',
      worktree: '/synthetic',
    },
    privateOnScreen: { texts: ['Robin Hood'] },
  };
  const script = `
    import { runWalkStdin } from ${JSON.stringify(new URL('../../../dist/qa/walk.js', import.meta.url))};
    await runWalkStdin(undefined, async () => {
      process.stderr.write('a finished line\\n'.repeat(32 * 1024) + 'bye Robin Hood');
      throw new Error('no app');
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      TYPESAFE_API_KEY: '',
      QAREN_DEVICE_LEASE: lease,
      QAREN_HOME: mkdtempSync(`${tmpdir()}/qaren-home-`),
      LOG_LEVEL: 'warn',
    },
    // A reader that waits for its log before it writes the result would wait forever: nobody reads that log yet.
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  t.after(() => child.kill('SIGKILL'));
  let wire = '';
  let log = '';
  child.stderr.setEncoding('utf8');
  child.stdout.setEncoding('utf8').on('data', (text) => {
    wire += text;
    if (wire.includes('"type":"result"') && !child.stderr.listenerCount('data'))
      child.stderr.on('data', (piece) => (log += piece));
  });
  child.stdout.on('end', () => child.stderr.resume());
  child.stdin.end(
    `${JSON.stringify({ v: 1, runId: payload.runId, seq: 1, type: 'request', payload })}\n`,
  );
  const [code] = await once(child, 'close');
  assert.equal(code, 4, wire + log);
  assert.equal(log.length, 'a finished line\n'.length * 32 * 1024 + 'bye •••'.length);
  assert.ok(log.endsWith('a finished line\nbye •••'), log.slice(-60));
});

test('a stored identity over two lines takes no third line of its write from the log', () => {
  const privacy = new ObservedPrivacy(['Marian']);
  privacy.listTexts(['Robin Hood']);
  privacy.withholdScreens({ cause: 'run-policy', pictures: false });
  privacy.maskStoredIdentities(['123', '7\n', 'code 9\n']);
  const log = privacy.logMask();
  assert.equal(log('begin '), '');
  assert.equal(log('1\n23 left\nprogress\n'), '•••\n•••\nprogress\n');
  // Only the mask on the name makes the digits one identity: signs between digits do not part them.
  assert.equal(log('1\nMarian23\nprogress\n'), '•••\nprogress\n');
  assert.equal(log('begin '), '');
  assert.equal(log('1\nMarian23\nprogress\nta'), '•••\n•••\nprogress\n');
  assert.equal(log('il\n'), 'tail\n');
  // Earlier masks move the identity in the masked text, and take line ends from it.
  assert.equal(log('begin '), '');
  assert.equal(log('Marian or 1\nMarian23\nprogress\n'), '•••\n•••\nprogress\n');
  assert.equal(log('begin '), '');
  assert.equal(log('Robin\nHood or 1\nMarian23\nprogress\n'), '•••\n•••\n•••\nprogress\n');
  // A write whose last line end the mask takes is saved at once.
  assert.equal(log('by code 9\n'), 'by •••');
  assert.equal(log('left\n'), 'left\n');
  assert.equal(log('begin '), '');
  assert.equal(log('by code 9\n'), '•••\n');
  assert.equal(log('left\n'), 'left\n');
  // An identity too short to be masked everywhere is masked in quotes, with the line's end in it.
  for (const quoted of ['"7\n"', '“7\n”']) {
    assert.equal(
      log(`step ${quoted} left\nprogress\nby Mari`),
      `step ${quoted[0]}•••${quoted.at(-1)} left\nprogress\n`,
    );
    assert.equal(log('an left\n'), '•••\n');
    assert.equal(log('begin '), '');
    assert.equal(log(`Robin\nHood ${quoted} left\nprogress\n`), '•••\n•••\n•••\nprogress\n');
  }
});

// Intent: two limits of output masking hold in one text. A mask over a listed text also covers the line's end inside it
// and reports that end; a word QaReN wrote itself stays readable, unless it is part of the listed text.
for (const [name, listed, text, shown] of [
  [
    'a listed text over two lines is hidden whole while an own word beside it stays readable',
    'Robin Hood',
    'Robin\nHood deadline liveLINE9\nleft\n',
    '••• deadline •••\nleft\n',
  ],
  [
    'an own word inside a listed text over two lines is hidden with it',
    'Robin deadline',
    'Robin\ndeadline left\n',
    '••• left\n',
  ],
] as const)
  test(name, () => {
    const privacy = new ObservedPrivacy();
    privacy.listTexts([listed]);
    privacy.classifyInputs(['liveLINE9'], []);
    const ends = new Set<number>();
    assert.equal(privacy.redact(text, true, 'durable', { ends, ownWords: ['deadline'] }), shown);
    assert.deepEqual([...ends], ['Robin'.length]);
  });

test('blank lines add nothing to the first words that wait for the rest of a listed text', () => {
  assert.deepEqual(lineEdges('Robin ', ' \u200b\n', ['Robin Hood']), ['', 'Robin ']);
});

const linesOf = (text: string): string[] => text.split(/(?<=[\n\r])/);
const hidden = (line: string): string => line.replace(/\S(?:.*\S)?/gu, '•••');
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

// Whether the log holds, in this order, each masked line or the raw lines it stands for hidden whole. A mask that covers a
// line's end stands for more than one raw line.
function linesAgree(raw: string[], masked: string[], shown: string[]): boolean {
  if (!masked.length) return !raw.length && !shown.length;
  const [line, ...rest] = masked;
  const fits = new RegExp(`^${line.split('•••').map(literal).join('[^]+')}$`, 'u');
  return raw.some((_, i) => {
    const stoodFor = raw.slice(0, i + 1);
    return (
      fits.test(stoodFor.join('')) &&
      [[line], stoodFor.map(hidden)].some(
        (saved) =>
          saved.every((one, at) => one === shown[at]) &&
          linesAgree(raw.slice(i + 1), rest, shown.slice(saved.length)),
      )
    );
  });
}

// The rule for core.log: a finished line leaves the reader as masks over each of its writes leave it, or with nothing of
// it to read. The next step then reads what it always read, or finds nothing.
test('every finished line of the log is masked write by write or hidden whole', (t) => {
  assert.ok(linesAgree(['Robin\n', 'Robin\n'], ['•••\n', 'Robin\n'], ['•••\n', '•••\n']));
  assert.ok(!linesAgree(['Robin\n', 'Robin\n'], ['•••\n', 'Robin\n'], ['Robin\n', '•••\n']));
  t.after(() => setRedactionKey(undefined));
  let state = 2385;
  const below = (most: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 16) % most;
  };
  const pick = <T>(list: readonly T[]): T => list[below(list.length)];
  const names = ['Robin', 'R𝐨bin', 'Hood', 'Li', 'Ann', 'Zoë', 'Bo', 'al', 'Moore', 'AB'];
  const words = [
    'by',
    'left',
    'critical',
    'xLi',
    'café',
    'Basic',
    'token=',
    'a private key',
    '1',
    '23',
    '"7\n"',
    '“7\n”',
    'code 9\n',
  ];
  const some = (most: number): string[] => [
    ...new Set(
      Array.from({ length: below(4) }, () =>
        Array.from({ length: 1 + below(most) }, () => pick(names)).join(' '),
      ),
    ),
  ];
  for (let run = 0; run < 3000; run += 1) {
    // Whole lines and one-word texts leave nothing to hide beyond the masks.
    const whole = run % 4 === 0;
    const key = pick(['', 'AB', 'z', 'Robin', 'Hood Robin']);
    setRedactionKey(key);
    const listed = some(whole ? 1 : 3);
    const inputs = some(2);
    const typed = some(2);
    const privacy = new ObservedPrivacy(typed);
    privacy.listTexts(listed);
    privacy.classifyInputs(inputs, []);
    if (run % 3 === 0) {
      privacy.withholdScreens({ cause: 'run-policy', pictures: false });
      // A mask over the last line end of a write joins the next write to its line, which the rule does not read.
      privacy.maskStoredIdentities([...some(2), '123', '7\n', ...(whole ? ['code 9\n'] : [])]);
    }
    const text = Array.from(
      { length: 2 + below(10) },
      () => pick(below(3) ? names : words) + pick([' ', ' ', ' ', '', '\n', '\n  ', '\r\n']),
    ).join('');
    // A string is cut between the halves of a letter, bytes anywhere in one.
    const sent = run % 2 ? Buffer.from(text) : text;
    const inLetters = [...Array(sent.length).keys()].filter((at) =>
      typeof sent === 'string' ? /[\udc00-\udfff]/.test(sent[at]) : (sent[at] & 0xc0) === 0x80,
    );
    const cuts = Array.from({ length: below(4) }, () =>
      inLetters.length && below(2) ? pick(inLetters) : below(sent.length),
    ).sort((a, b) => a - b);
    const writes = whole
      ? linesOf(text)
      : [0, ...cuts].map((from, i) => sent.slice(from, cuts[i] ?? sent.length));
    const alone = writes.map((write) => Buffer.from(write).toString());
    const letters = new StringDecoder('utf8');
    const log = privacy.logMask();
    const shown = writes
      .map((write, i) => log(alone[i], letters.write(write)))
      .concat(log('', letters.end(), true))
      .join('')
      // The mention that makes the next step withhold the whole log stands before its line.
      .replaceAll('[private key]', '');
    const masked = alone.map((write) => privacy.redact(write)).join('');
    const facts = JSON.stringify({ key, listed, inputs, typed, alone, masked, shown });
    if (whole) assert.equal(shown, masked, facts);
    assert.ok(linesAgree(linesOf(alone.join('')), linesOf(masked), linesOf(shown)), facts);
  }
});
