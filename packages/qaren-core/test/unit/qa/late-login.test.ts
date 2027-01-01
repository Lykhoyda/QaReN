// The login screen can render after a step's first look (QARE-1572): when the step's wait ends with it still on
// the screen, the saved login starts once and the step runs again.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import { join as joinScreen } from '../../../dist/qa/screen.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import {
  STORED_TARGET_ELSEWHERE,
  WAIT_BUDGET_MS,
  loginBlock,
  runPlan,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { element, scriptedJudge } from './judgment-fixtures.ts';

type Platform = 'android' | 'ios';
const PLATFORMS = ['android', 'ios'] as const;

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

const view = (elements: Element[], front: Screen['front'] = 'app'): Screen => ({
  front,
  elements,
  visibleText: elements.map((e) => e.label ?? ''),
  coverage: { native: 'complete', react: 'complete' },
});

const text = (ref: string, label: string, testID: string) =>
  element(ref, label, { kind: 'text', testID });
const blank = view([]);
const wall = view([element('@signin', 'Sign in', { testID: 'login-screen' })]);
const home = view([
  text('@home', 'Home', 'home-title'),
  element('@email', 'Email', { kind: 'input', testID: 'email' }),
  element('@profile', 'Profile', { testID: 'profile' }),
]);
const settings = view([text('@settings', 'Settings', 'settings-title')]);
const permission = view([text('@ask', 'Allow notifications?', 'ask')], 'dialog');

interface Sent {
  what: string;
  at: number;
}
interface App {
  deps: WalkerDeps;
  sent: Sent[];
  sentAt(what: string): number | undefined;
}

// The screen is a function of the clock when a 100 ms read completes, and of what was sent before it.
function device(platform: Platform, render: (t: number, app: App) => Screen): App {
  let time = 0;
  const sent: Sent[] = [];
  const send = (what: string) => {
    sent.push({ what, at: time });
    return { ok: true, proven: true };
  };
  const app: App = {
    sent,
    sentAt: (what) => sent.find((s) => s.what === what)?.at,
    deps: {
      platform,
      judge: scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
      async captureScreen() {
        time += 100;
        return render(time, app);
      },
      async press(ref, context) {
        context.authorize();
        return { ...send(ref), proven: false };
      },
      async fill(ref, _text, context) {
        context.authorize();
        return send(`fill ${ref}`);
      },
      scroll: async () => assert.fail('nothing here scrolls'),
      back: async () => assert.fail('nothing here goes back'),
      async dialog(_action, context) {
        context.authorize();
        return send('decline');
      },
      hideDevMenu: async () => ({ ok: true, proven: true }),
      screenshot: async (name) => name,
      now: () => time,
      async sleep(ms) {
        time += ms;
      },
      row() {},
      login: {
        marker: { id: 'login-screen' },
        block: { ...blocks('## QA\n\n### Login\n\n1. Tap "Sign in"\n')[0], slug: 'login' },
      },
    },
  };
  return app;
}

// The signed-in app: Profile opens Settings.
const signedIn = (app: App): Screen => (app.sentAt('@profile') === undefined ? home : settings);
// The login form renders from `from` and stays until the login signs in.
const lateWall =
  (from: number) =>
  (t: number, app: App): Screen =>
    app.sentAt('@signin') !== undefined ? signedIn(app) : t >= from ? wall : blank;

const PLANS = {
  Tap: '1. Tap "Profile"\n✓ "Settings"\n',
  Fill: '1. Fill "Email" with input EMAIL\n2. Tap "Profile"\n✓ "Settings"\n',
  check: '✓ "Home"\n1. Tap "Profile"\n✓ "Settings"\n',
} as const;
type Kind = keyof typeof PLANS;
const planOf = (steps: string) => `## QA\n\n### Open profile\n\n${steps}`;
const FIRST_LINE = 5;

function appRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'qaren-late-login-'));
  mkdirSync(join(root, '.qaren'));
  return root;
}
const savedBlock = (root: string) =>
  readFileSync(join(root, '.qaren', 'actions', 'open-profile.yaml'), 'utf8');

async function run(app: App, steps: string, root = appRoot()): Promise<Ledger> {
  const store = { appRoot: root, platform: app.deps.platform!, appId: 'com.example.app' };
  const privacy = new ObservedPrivacy();
  const walk = () => runPlan(blocks(planOf(steps)), app.deps, [], store);
  if (!steps.includes('with input')) return (await walk()) as Ledger;
  app.deps.privacy = privacy;
  const inputs = new RunInputs({ EMAIL: 'reader@example.test' }, ['EMAIL'], privacy);
  return (await withInputs(inputs, walk)) as Ledger;
}

// A root whose store holds the block a passing walk of the same plan saved.
async function savedRoot(platform: Platform, steps: string): Promise<string> {
  const root = appRoot();
  const ledger = await run(
    device(platform, (_t, app) => signedIn(app)),
    steps,
    root,
  );
  assert.deepEqual(ledger.blocksWritten, ['open-profile'], JSON.stringify(ledger));
  return root;
}

const logins = (app: App) => app.sent.filter((s) => s.what === '@signin').length;
const NEVER_BEGAN = /the login screen was on the screen, and the saved login never began/;

for (const platform of PLATFORMS)
  for (const kind of Object.keys(PLANS) as Kind[])
    for (const saved of [false, true]) {
      const name = `${platform}, ${saved ? 'saved' : 'unsaved'} first ${kind}`;
      const root = () => (saved ? savedRoot(platform, PLANS[kind]) : appRoot());

      test(`${name}: a login screen that renders late starts the login once, then the step passes`, async () => {
        const app = device(platform, lateWall(3_000));
        const ledger = await run(app, PLANS[kind], await root());
        assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
        assert.equal(logins(app), 1);
        // It starts only after the step's own wait: a login screen can still leave by itself before that.
        assert.ok(app.sentAt('@signin')! >= WAIT_BUDGET_MS - 1_000, JSON.stringify(app.sent));
        assert.ok(
          ledger.steps.some(
            (row) => row.line === FIRST_LINE && /recovered: login/.test(row.reason ?? ''),
          ),
        );
      });

      test(`${name}: a login screen that flashes by while the session restores starts no login`, async () => {
        const app = device(platform, (t, app) =>
          t < 2_000 ? blank : t < 6_000 ? wall : signedIn(app),
        );
        const ledger = await run(app, PLANS[kind], await root());
        assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
        assert.equal(logins(app), 0);
      });
    }

for (const platform of PLATFORMS)
  for (const saved of [false, true])
    for (const next of ['2. Tap "Profile"\n', '✓ "Home"\n2. Tap "Profile"\n'])
      test(`${platform}, ${saved ? 'saved' : 'unsaved'}: a login screen that opens after a later Tap is met by "${next.split('\n')[0]}"`, async () => {
        const steps = `1. Tap "Start"\n${next}✓ "Settings"\n`;
        const start = view([element('@start', 'Start', { testID: 'start' })]);
        const root = appRoot();
        if (saved) {
          const seed = device(platform, (_t, app) =>
            app.sentAt('@start') === undefined ? start : signedIn(app),
          );
          assert.equal((await run(seed, steps, root)).blocksWritten?.length, 1);
        }
        const app = device(platform, (t, app) => {
          const opened = app.sentAt('@start');
          return opened === undefined ? start : lateWall(opened + 3_000)(t, app);
        });
        const ledger = await run(app, steps, root);
        assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
        assert.equal(logins(app), 1);
      });

test('Android: a saved first Tap that met the login screen late keeps its saved block', async () => {
  const root = await savedRoot('android', PLANS.Tap);
  const before = savedBlock(root);
  const ledger = await run(device('android', lateWall(3_000)), PLANS.Tap, root);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(savedBlock(root), before);
});

// A saved step that falls back to its plan line has the same 15 s for its target as an unsaved one, and no more.
for (const [platform, kind] of [
  ['ios', 'Tap'],
  ['ios', 'Fill'],
  ['android', 'Fill'],
] as const)
  test(`${platform}: a saved first ${kind} whose target never appears fails when the launch wait ends`, async () => {
    const app = device(platform, () => blank);
    const ledger = await run(app, PLANS[kind], await savedRoot(platform, PLANS[kind]));
    assert.equal(ledger.verdict, 'FAIL');
    assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND_AFTER_LAUNCH: /);
    assert.doesNotMatch(ledger.failure!.seen, NEVER_BEGAN);
    const endedAt = app.deps.now();
    assert.ok(
      endedAt >= WAIT_BUDGET_MS - 1_000 && endedAt <= WAIT_BUDGET_MS + 1_000,
      `ended at ${endedAt} ms`,
    );
  });

// At most one login per step, whether it began on the step's first look or after its wait.
for (const kind of ['Tap', 'check'] as const)
  for (const from of [0, 3_000])
    test(`a first ${kind} whose login leads back to the login screen shown from ${from} ms gets no second login`, async () => {
      const app = device('android', (t, app) => {
        const signedAt = app.sentAt('@signin');
        return t < from || (signedAt !== undefined && t < signedAt + 1_000) ? blank : wall;
      });
      const ledger = await run(app, PLANS[kind]);
      assert.equal(ledger.verdict, 'FAIL');
      // The login block itself passed: only the step's own mark keeps a second one away.
      assert.ok(ledger.steps.some((row) => /recovered: login/.test(row.reason ?? '')));
      assert.equal(logins(app), 1);
      assert.doesNotMatch(ledger.failure!.seen, NEVER_BEGAN);
    });

for (const kind of ['Tap', 'check'] as const)
  test(`a first ${kind} starts the late login after a system prompt it declined`, async () => {
    const app = device('android', (t, app) => {
      const declined = app.sentAt('decline');
      return declined === undefined ? permission : lateWall(declined + 3_000)(t, app);
    });
    const ledger = await run(app, PLANS[kind]);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(logins(app), 1);
  });

// The login never starts: the receipt must say that its screen was there.
for (const kind of ['Tap', 'check'] as const) {
  for (const saved of kind === 'Tap' ? [false, true] : [false])
    test(`a${saved ? ' saved' : ''} first ${kind} whose login screen leaves as the wait ends says the login never began`, async () => {
      // The read that decides about the login comes after the wait's last read, at about 15 s.
      const lastRead = { wall: false };
      const app = device('android', (t) => {
        if (t < 3_000) return blank;
        if (t < WAIT_BUDGET_MS - 400) return wall;
        if (lastRead.wall) return blank;
        lastRead.wall = true;
        return wall;
      });
      const ledger = await run(
        app,
        PLANS[kind],
        saved ? await savedRoot('android', PLANS[kind]) : appRoot(),
      );
      assert.equal(ledger.verdict, 'FAIL');
      assert.equal(logins(app), 0);
      assert.match(ledger.failure!.seen, NEVER_BEGAN);
    });

  test(`a first ${kind} without a readable login block says the login never began`, async () => {
    const app = device('android', lateWall(3_000));
    app.deps.login = { marker: { id: 'login-screen' } };
    const ledger = await run(app, PLANS[kind]);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(logins(app), 0);
    assert.match(ledger.failure!.seen, NEVER_BEGAN);
    assert.match(
      ledger.failure!.seen,
      /its block is missing, unreadable or saved for another app or platform/,
    );
  });
}

// A saved step whose selector missed on its first look. Until its login ran, only its stored test id may receive
// input: a login form can carry a control with the plan's own words.
const SAVED_STEPS = [
  ['ios', 'Tap', '@profile'],
  ['ios', 'Fill', 'fill @email'],
  ['android', 'Fill', 'fill @email'],
] as const;
const twins = [
  element('@login-email', 'Email', { kind: 'input', testID: 'login-email' }),
  element('@login-profile', 'Profile', { testID: 'login-profile' }),
];
const form = view([...wall.elements, ...twins]);
// The login form behind a sheet that only its own control closes.
const covered = view([text('@title', 'Welcome', 'login-screen'), element('@notnow', 'Not now')]);
const sheet = (label: string) => view([element(`@${label}`, label)]);
const sentOf = (app: App) => app.sent.map((s) => s.what);

for (const [platform, kind, target] of SAVED_STEPS) {
  test(`${platform}: a saved first ${kind} sends nothing to a late login form with its words, and logs in once`, async () => {
    const root = await savedRoot(platform, PLANS[kind]);
    const before = savedBlock(root);
    const app = device(platform, (t, app) =>
      app.sentAt('@signin') !== undefined ? signedIn(app) : t >= 3_000 ? form : blank,
    );
    const ledger = await run(app, PLANS[kind], root);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(sentOf(app).slice(0, 2), ['@signin', target]);
    assert.equal(logins(app), 1);
    assert.equal(savedBlock(root), before);
  });

  test(`${platform}: a saved first ${kind} passes over a control with its words that comes and goes`, async () => {
    const app = device(platform, (t, app) =>
      t < 3_000 ? blank : t < 6_000 ? view([...twins]) : signedIn(app),
    );
    const ledger = await run(app, PLANS[kind], await savedRoot(platform, PLANS[kind]));
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(sentOf(app)[0], target);
  });

  test(`${platform}: a saved first ${kind} sends nothing to the login form a dismissal uncovers`, async () => {
    const app = device(platform, (t, app) => {
      if (app.sentAt('@signin') !== undefined) return signedIn(app);
      return app.sentAt('@notnow') !== undefined ? form : t >= 3_000 ? covered : blank;
    });
    const ledger = await run(app, PLANS[kind], await savedRoot(platform, PLANS[kind]));
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(sentOf(app).slice(0, 3), ['@notnow', '@signin', target]);
    assert.equal(logins(app), 1);
  });

  test(`${platform}: a runner restart during a saved first ${kind}'s wait does not send it to a control with its words`, async () => {
    let restarted = 0;
    const app = device(platform, (t, app) => {
      if (t >= 3_000 && !restarted) throw new NativeCaptureError();
      return t < 3_000 ? blank : t < 6_000 ? view([...twins]) : signedIn(app);
    });
    app.deps.recoverRunner = async () => {
      if (app.deps.now() < 3_000) return 'alive';
      restarted += 1;
      return 'relaunched';
    };
    const ledger = await run(app, PLANS[kind], await savedRoot(platform, PLANS[kind]));
    assert.equal(restarted, 1);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(sentOf(app)[0], target);
  });

  test(`${platform}: a runner restart that leaves a saved first ${kind}'s wait no time still starts the login it saw`, async () => {
    const root = await savedRoot(platform, PLANS[kind]);
    let restarted = 0;
    const app = device(platform, lateWall(3_000));
    const read = app.deps.captureScreen;
    app.deps.captureScreen = async (...args) => {
      if (app.deps.now() >= 6_000 && !restarted) {
        await app.deps.sleep!(WAIT_BUDGET_MS);
        throw new NativeCaptureError();
      }
      return read(...args);
    };
    app.deps.recoverRunner = async () => {
      if (app.deps.now() < 6_000 || restarted) return 'alive';
      restarted += 1;
      return 'relaunched';
    };
    const ledger = await run(app, PLANS[kind], root);
    assert.equal(restarted, 1);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(logins(app), 1);
  });

  test(`${platform}: a saved first ${kind} whose words end up on another control advises recording the block again`, async () => {
    const app = device(platform, (t) => (t < 3_000 ? blank : view([...twins])));
    const ledger = await run(app, PLANS[kind], await savedRoot(platform, PLANS[kind]));
    assert.equal(ledger.verdict, 'FAIL');
    assert.deepEqual(app.sent, []);
    assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND_AFTER_LAUNCH: the saved step's stored/);
    assert.equal(ledger.failure!.suggestion, STORED_TARGET_ELSEWHERE);
  });
}

// The saved Android first Tap waits for its stored target alone, and that wait ends the step in every case but one.
test('Android: a saved first Tap leaves a control with its words on the late login screen alone', async () => {
  const root = await savedRoot('android', PLANS.Tap);
  const before = savedBlock(root);
  const app = device('android', (t) => (t >= 3_000 ? form : blank));
  const ledger = await run(app, PLANS.Tap, root);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(app.sent, []);
  assert.match(ledger.failure!.seen, NEVER_BEGAN);
  assert.equal(ledger.failure!.suggestion, STORED_TARGET_ELSEWHERE);
  assert.equal(savedBlock(root), before);
});

test('Android: a saved first Tap leaves the screen that replaced the late login screen alone', async () => {
  const root = await savedRoot('android', PLANS.Tap);
  const before = savedBlock(root);
  let shown = false;
  const app = device('android', (t) => {
    if (t < 3_000) return blank;
    if (t < WAIT_BUDGET_MS - 400) return wall;
    if (shown) return view([...twins]);
    shown = true;
    return wall;
  });
  const ledger = await run(app, PLANS.Tap, root);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(app.sent, []);
  assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND_AFTER_LAUNCH: the saved step's stored/);
  assert.match(ledger.failure!.seen, NEVER_BEGAN);
  assert.equal(savedBlock(root), before);
});

test('Android: a saved first Tap that declined a prompt first still logs in on a late login screen', async () => {
  const root = await savedRoot('android', PLANS.Tap);
  const before = savedBlock(root);
  const app = device('android', (t, app) => {
    const declined = app.sentAt('decline');
    return declined === undefined ? permission : lateWall(declined + 3_000)(t, app);
  });
  const ledger = await run(app, PLANS.Tap, root);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(sentOf(app), ['decline', '@signin', '@profile']);
  assert.equal(savedBlock(root), before);
});

test("Android: a saved first Fill keeps its plan line's second look before the wait", async () => {
  const root = await savedRoot('android', PLANS.Fill);
  const renamed = view([
    ...home.elements.filter((e) => e.ref !== '@email'),
    element('@email2', 'Email', { kind: 'input', testID: 'email-new' }),
  ]);
  const app = device('android', (t, app) =>
    app.sentAt('@profile') !== undefined ? settings : t >= 600 ? renamed : blank,
  );
  const ledger = await run(app, PLANS.Fill, root);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(app.sentAt('fill @email2')! < 2_000, JSON.stringify(app.sent));
  assert.match(savedBlock(root), /id: "email-new"/);
});

// React can list a field before the native screen has it. A Fill refuses such a field unless the keyboard can reach
// it, so its launch wait goes on, within the same 15 s (seen in an Android run of a saved first Fill).
const halfDrawn = view([element('react:1', 'Email', { kind: 'input', testID: 'email' })]);
for (const [platform, saved] of [
  ['android', true],
  ['ios', true],
  ['ios', false],
] as const) {
  const name = `${platform}: ${saved ? 'a saved' : 'an unsaved'} first Fill`;
  const root = () => (saved ? savedRoot(platform, PLANS.Fill) : appRoot());

  test(`${name} waits for a field that only React lists at first`, async () => {
    const app = device(platform, (t, app) =>
      t < 4_000 ? blank : t < 7_000 ? halfDrawn : signedIn(app),
    );
    const ledger = await run(app, PLANS.Fill, await root());
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(
      app.sent.map((s) => s.what),
      ['fill @email', '@profile'],
    );
  });

  test(`${name} sends nothing to a field that only React lists until the wait ends`, async () => {
    const app = device(platform, (t) => (t < 4_000 ? blank : halfDrawn));
    const ledger = await run(app, PLANS.Fill, await root());
    assert.equal(ledger.verdict, 'FAIL');
    assert.match(ledger.failure!.seen!, /^TARGET_NOT_FOUND: no eligible element/);
    assert.deepEqual(app.sent, []);
    const end = app.deps.now();
    assert.ok(end >= WAIT_BUDGET_MS - 1_000 && end <= WAIT_BUDGET_MS + 2_000, `ended at ${end}`);
  });

  test(`${name} logs in at once when only React lists its field on the login screen`, async () => {
    const both = view([...wall.elements, ...halfDrawn.elements]);
    const app = device(platform, (t, app) => {
      const screen = lateWall(4_000)(t, app);
      return screen === wall ? both : screen;
    });
    const ledger = await run(app, PLANS.Fill, await root());
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(
      app.sent.map((s) => s.what),
      ['@signin', 'fill @email', '@profile'],
    );
    assert.ok(app.sentAt('@signin')! < 6_000, `signed in at ${app.sentAt('@signin')}`);
  });

  test(`${name} logs in once when the login screen replaces a field that only React listed`, async () => {
    const app = device(platform, (t, app) =>
      t >= 4_000 && t < 5_000 ? halfDrawn : lateWall(5_000)(t, app),
    );
    const ledger = await run(app, PLANS.Fill, await root());
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(
      app.sent.map((s) => s.what),
      ['@signin', 'fill @email', '@profile'],
    );
  });
}

// On iOS some fields stay React-only for good, and a Fill still types into them with the keyboard: after a tap on the
// one pressable wrapper around the field, or at once while React reports the field focused. Such a field ends the wait.
const wrapped = joinScreen(
  [
    {
      ref: '@wrap',
      identifier: 'email-pressable',
      type: 'Other',
      hittable: true,
      rect: { x: 20, y: 100, width: 360, height: 60 },
    },
  ],
  [{ role: 'textinput', testID: 'email', capabilities: { fill: true } }],
  'app',
  { native: 'complete', react: 'complete' },
);
const WRAPPED_FILL = '1. Fill "email" with input EMAIL\n2. Tap "Profile"\n✓ "Settings"\n';
for (const [route, saved, keyboardVisible, field, sent] of [
  ['tapping its wrapper', false, false, wrapped, ['@wrap', 'type @wrap', '@profile']],
  ['tapping its wrapper', true, false, wrapped, ['@wrap', 'type @wrap', '@profile']],
  ['its focus', false, true, halfDrawn, ['type email', '@profile']],
] as const) {
  test(`ios: ${saved ? 'a saved' : 'an unsaved'} first Fill reaches a late React-only field through ${route} at once`, async () => {
    const typing = (platform: Platform, from: number) => {
      const app = device(platform, (t, app) => {
        if (app.sent.some(({ what }) => what.startsWith('type '))) return signedIn(app);
        if (t < from) return blank;
        const keyboard = keyboardVisible || app.sentAt('@wrap') !== undefined;
        return { ...field, keyboardVisible: keyboard };
      });
      app.deps.reactFocused = async (testID) => keyboardVisible && testID === 'email';
      app.deps.typeFocused = async (ref, _text, _testID, context) => {
        context.authorize();
        app.sent.push({ what: `type ${ref}`, at: app.deps.now() });
        return { ok: true, proven: true };
      };
      return app;
    };
    const root = appRoot();
    if (saved) assert.equal((await run(typing('ios', 0), WRAPPED_FILL, root)).verdict, 'PASS');
    const app = typing('ios', 4_000);
    const ledger = await run(app, WRAPPED_FILL, root);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(
      app.sent.map((s) => s.what),
      sent,
    );
    assert.ok(app.sent[0].at < 6_000, `acted at ${app.sent[0].at}`);
  });
}

test('ios: a first Fill keeps waiting while the keyboard is up for another field', async () => {
  const app = device('ios', (t, app) =>
    t < 4_000 ? blank : t < 7_000 ? { ...halfDrawn, keyboardVisible: true } : signedIn(app),
  );
  app.deps.reactFocused = async () => false;
  app.deps.typeFocused = async () => assert.fail('the field does not hold the focus');
  const ledger = await run(app, PLANS.Fill);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(
    app.sent.map((s) => s.what),
    ['fill @email', '@profile'],
  );
});

for (const kind of ['Tap', 'check'] as const) {
  test(`a first ${kind} dismisses what covers the late login screen once, then logs in once`, async () => {
    const app = device('android', (t, app) => {
      if (app.sentAt('@signin') !== undefined) return signedIn(app);
      return app.sentAt('@notnow') !== undefined ? wall : t >= 3_000 ? covered : blank;
    });
    const ledger = await run(app, PLANS[kind]);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(sentOf(app), ['@notnow', '@signin', '@profile']);
  });

  test(`a first ${kind} does not dismiss a second time what comes back over the late login screen`, async () => {
    const app = device('android', (t, app) =>
      app.sentAt('@notnow') === undefined
        ? view([element('@notnow', 'Not now')])
        : t < 3_000
          ? blank
          : covered,
    );
    const ledger = await run(app, PLANS[kind]);
    assert.equal(ledger.verdict, 'FAIL');
    assert.deepEqual(sentOf(app), ['@notnow']);
    assert.match(ledger.failure!.seen, /the app interruption did not disappear/);
  });

  test(`a first ${kind} starts no login when its login screen flashes by after a declined prompt`, async () => {
    const app = device('android', (t, app) => {
      const declined = app.sentAt('decline');
      if (declined === undefined) return permission;
      return t < declined + 4_000 ? wall : signedIn(app);
    });
    const ledger = await run(app, PLANS[kind]);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(logins(app), 0);
  });
}

for (const front of ['dev-menu', 'dev-fab'] as const)
  test(`a first Tap that cleared a ${front} still starts the saved login on a late login screen`, async () => {
    let cleared: number | undefined;
    const app = device('android', (t, app) =>
      cleared === undefined ? view([], front) : lateWall(cleared + 3_000)(t, app),
    );
    app.deps.hideDevMenu = async () => {
      cleared = app.deps.now();
      return { ok: true, proven: true };
    };
    const ledger = await run(app, PLANS.Tap);
    assert.notEqual(cleared, undefined);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(logins(app), 1);
  });

test('a first Tap that dismissed two interruptions dismisses no third over the late login screen', async () => {
  const app = device('android', (t, app) => {
    if (app.sentAt('@Skip') === undefined) return sheet('Skip');
    if (app.sentAt('@Later') === undefined) return sheet('Later');
    return t < 5_000 ? blank : covered;
  });
  const ledger = await run(app, PLANS.Tap);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(sentOf(app), ['@Skip', '@Later']);
  assert.match(ledger.failure!.seen, NEVER_BEGAN);
});

// Where QaReN signs in nowhere, a login screen starts nothing and the receipt does not speak of a login.
for (const [mode, limits] of [
  ['navigation-only mode', { interaction: navigationOnly(['profile']) }],
  ['on a physical iPhone', { readOnly: true }],
] as [string, Partial<WalkerDeps>][])
  test(`${mode}: a late login screen starts no login`, async () => {
    const app = device('ios', (t) => (t >= 3_000 ? wall : blank));
    Object.assign(app.deps, limits);
    const ledger = await run(app, '✓ "Home"\n');
    assert.equal(ledger.verdict, 'FAIL');
    assert.deepEqual(app.sent, []);
    assert.doesNotMatch(ledger.failure!.seen, NEVER_BEGAN);
  });

const EDITS = (line: number) =>
  new RegExp(
    `^in the saved login block: a quoted Wait passes only on a whole text, and line ${line} quotes part of one: ` +
      'quote the whole text, or, when part of it varies, use a check line \\(✓\\) with the same words, ' +
      'which passes on part of a text$',
  );
const SAW_PART = /a read showed the quoted words only inside a longer text/;
const note = (label: string) => view([...wall.elements, text('@note', label, 'note')]);

test('a saved login Wait stored as text that saw part of a text carries the reason and both edits', async () => {
  const app = device('android', () => note('Reminder set for 9:00'));
  app.deps.login!.block = loginBlock('login', {
    header: { appId: 'com.example.app', plan: 'login', planHash: 'h', platform: 'android' },
    steps: [
      {
        raw: '1. Wait for "Reminder set for" to appear',
        kind: 'wait',
        selector: { text: 'Reminder set for' },
      },
    ],
  });
  const ledger = await run(app, PLANS.Tap);
  assert.match(ledger.failure!.seen, SAW_PART);
  assert.match(ledger.failure!.suggestion!, EDITS(1));
});

test('a whole text seen by an earlier login does not drop the advice of the next one', async () => {
  const app = device('android', (_t, app) => {
    if (app.sentAt('@profile') === undefined)
      return app.sentAt('@signin') === undefined ? note('Ready') : home;
    return note('Ready now');
  });
  app.deps.login!.block = {
    ...blocks('## QA\n\n### Login\n\n1. Wait for "Ready" to appear\n2. Tap "Sign in"\n')[0],
    slug: 'login',
  };
  const ledger = await run(app, '1. Tap "Profile"\n2. Tap "Email"\n');
  assert.deepEqual(sentOf(app), ['@signin', '@profile']);
  assert.match(ledger.failure!.seen, SAW_PART);
  assert.match(ledger.failure!.suggestion!, EDITS(5));
});
