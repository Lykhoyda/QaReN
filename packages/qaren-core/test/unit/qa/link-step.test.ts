import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  NativeCaptureError,
  captureScreen,
  type NativeObservation,
} from '../../../dist/qa/capture.js';
import { sendLink, type LinkCommand } from '../../../dist/handlers/app-lifecycle.js';
import { androidAppProcessId } from '../../../dist/handlers/device-session.js';
import { tapSystemAlertOnce } from '../../../dist/handlers/device-system-dialog.js';
import { admitPlannedLinks, createLinkSession } from '../../../dist/qa/link-session.js';
import { linkValues } from '../../../dist/qa/open-link.js';
import { parsePlan, parsePlanWithJev } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { Judge } from '../../../dist/qa/questions.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import { okResult, failResult } from '../../../dist/utils.js';
import { choice, element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// Intent of the Open link step: a plan line that opens the app's own link while the app is open. It is sent
// once, never to a blank app, and nothing QaReN writes holds any part of the link after its scheme.

const APP = 'com.rndevagent.testapp';
const UDID = '00000000-0000-4000-8000-000000000768';
const SERIAL = 'emulator-5554';
const LINK = 'rndatest://deeplink?id=7&token=abc123';

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/${path}`, import.meta.url), 'utf8'));
const recorded = fixture('open-link/recorded.json');
type Node = Record<string, any>;

const read = (nodes: Node[]): NativeObservation => ({
  nodes: nodes as NativeObservation['nodes'],
  truncated: false,
  normalizationDroppedNodes: 0,
  snapshotVerdict: { state: 'ok', refMapUpdated: true, nodeCount: nodes.length, reasons: [] },
});
const relabelled = (nodes: Node[], label: (node: Node) => string): Node[] =>
  nodes.map((node) => ({ ...node, label: label(node) }));

// Two recorded Test App reads; a screen here is one of them with its labels changed.
const androidNodes: Node[] = fixture(
  'android-hidden-input/default-join-input.json',
).inputs.nodes.filter(
  (node: Node) => node.type !== 'Keyboard' && node.type !== 'android.widget.EditText',
);
const iosNodes: Node[] = fixture('device-captures/n1-nested-close-line36-obs22-press.json').joinArgs
  .nodes;
const heading = {
  android: 'Enter the code we sent you',
  ios: 'Close this sheet with the X in the header.',
};

type Platform = 'ios' | 'android';
const base = (platform: Platform) => (platform === 'ios' ? iosNodes : androidNodes);
const blank = (platform: Platform) => read(relabelled(base(platform), () => ''));
const showing = (platform: Platform, text: string) =>
  read(relabelled(base(platform), (node) => (node.label === heading[platform] ? text : '')));
const incomplete = (platform: Platform): NativeObservation => ({
  ...showing(platform, 'Welcome'),
  truncated: true,
});
// A picture-only screen whose one control has a testID and no text.
const picture = (platform: Platform, testID: string) =>
  read(
    base(platform).map((node) => ({
      ...node,
      label: '',
      identifier: node.label === heading[platform] ? testID : '',
    })),
  );
const alert = (labels: string[]) => {
  const rect = { x: 57, y: 340, width: 288, height: 170 };
  return read(
    labels.map((line, index) => {
      const [type, ...words] = line.split(' ');
      return {
        ref: `@e${index}`,
        index,
        depth: index ? 1 : 0,
        ...(index ? { parentIndex: 0 } : {}),
        type,
        label: words.join(' '),
        enabled: true,
        hittable: true,
        rect: index ? { x: 57 + 148 * (index - 1), y: 450, width: 140, height: 48 } : rect,
      };
    }),
  );
};
const PROMPT = () => alert(recorded.ios.promptNodes);
const QUESTION = 'Open in “rn-dev-agent-test”?';
// JUMP is iOS's own wording for an app that opens another one; ELSEWHERE is its question when a second installed
// app takes the plan's link.
const JUMP = () =>
  alert(['Alert “rn-dev-agent-test” wants to open “QaReN Other”', 'Button Cancel', 'Button Open']);
const ELSEWHERE = () => alert(['Alert Open in “QaReN Same”?', 'Button Cancel', 'Button Open']);

const reply = (envelope: { ok: boolean; data?: unknown; error?: string; code?: any; meta?: any }) =>
  envelope.ok ? okResult(envelope.data) : failResult(envelope.error!, envelope.code, envelope.meta);
const CHANGED = {
  ok: false,
  error: 'SYSTEM_ALERT_CHANGED: the system alert changed before the tap; nothing was tapped',
  code: 'SYSTEM_ALERT_CHANGED',
  meta: { mutation: 'none' },
};
const OTHER_TITLE = {
  ok: false,
  error: 'SYSTEM_ALERT_TITLE_MISMATCH: the alert in front has another title; nothing was tapped',
  code: 'SYSTEM_ALERT_TITLE_MISMATCH',
  meta: { mutation: 'none' },
};
const NO_BUTTON = {
  ok: false,
  error: 'SYSTEM_ALERT_BUTTON_NOT_FOUND: no such button; nothing was tapped',
  code: 'SYSTEM_ALERT_BUTTON_NOT_FOUND',
  meta: { mutation: 'none' },
};

interface World {
  platform: Platform;
  // What a read taken now shows; a thrown error is a read that failed.
  screen(world: World): NativeObservation;
  // The runner's answer to a request to tap this button on a system alert.
  alertReply?(label: string, world: World): Parameters<typeof reply>[0];
  sendFails?: boolean;
  pid?(world: World): number;
  // Used instead of `pid`: QaReN's own reader takes these `pidof` and `ps` answers, and its pause moves `now`.
  adb?(args: string[], world: World): string;
  renderErrorAt?: number;
  front?: string;
  runner?: 'alive' | 'app-changed' | 'down' | 'relaunched';
  judge?: Judge;
  extra?: Partial<WalkerDeps>;
  now: number;
  reads: number;
  sentAt: { at: number; read: number }[];
  taps: string[];
}

async function walk(plan: string, given: Partial<World> & Pick<World, 'platform' | 'screen'>) {
  const world: World = { now: 0, reads: 0, sentAt: [], taps: [], ...given };
  const f = walker(
    [],
    world.judge ?? scriptedJudge(() => assert.fail('a literal plan never asks Jev')),
  );
  const { deps } = f;
  deps.platform = world.platform;
  deps.presenceUnavailable = true;
  deps.now = () => world.now;
  deps.sleep = async (ms) => {
    world.now += ms;
  };
  deps.captureScreen = async () => {
    world.reads += 1;
    const at = world.reads;
    const screen = await captureScreen({
      appId: APP,
      requirePrivateInputs: true,
      now: () => world.now,
      native: async () => ({
        ...world.screen(world),
        ...(world.platform === 'ios' ? { appProcessIdentifier: world.pid?.(world) ?? 47672 } : {}),
      }),
      react: async () => ({
        verdict: { state: 'ok', path: 'interactive', complete: true },
        hostEvidence: { hosts: [], complete: true },
        interactive: [],
        ...(world.renderErrorAt === at ? { renderError: true as const } : {}),
      }),
    });
    world.now += 200;
    return screen;
  };
  deps.linkSession = createLinkSession(
    {
      platform: world.platform,
      appId: APP,
      ...(world.platform === 'ios' ? { deviceId: UDID, question: QUESTION } : { deviceId: SERIAL }),
    },
    {
      track: (operation) => operation(),
      ...(world.platform === 'android'
        ? {
            appProcess: async () =>
              world.adb
                ? androidAppProcessId(APP, SERIAL, {
                    run: async (args) => ({
                      code: 0,
                      stdout: world.adb!(args, world),
                      stderr: '',
                    }),
                    pause: deps.sleep,
                  })
                : (world.pid?.(world) ?? 4242),
          }
        : {}),
      openLink: async (url) => {
        assert.equal(url, LINK);
        world.sentAt.push({ at: world.now, read: world.reads });
        return world.sendFails ? 'failed' : 'sent';
      },
      tap: (button, context) =>
        tapSystemAlertOnce(button, context, async (command, options) => {
          const { label } = button;
          assert.deepEqual(command, ['system-alert-tap', label, QUESTION]);
          assert.deepEqual(options?.settle, { enabled: false });
          const answer = world.alertReply?.(label, world) ?? recorded.ios.noAlert;
          if (answer.ok) world.taps.push(label);
          return reply(answer);
        }),
    },
  );
  if (world.front)
    deps.failureFront = async () =>
      ({ refusal: { code: 'APP_NOT_FOREGROUND', message: world.front! } }) as never;
  if (world.runner) deps.recoverRunner = async () => world.runner!;
  Object.assign(deps, world.extra);
  const parsed = parsePlan(plan);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  const ledger = await runPlan(parsed.blocks, deps);
  return { ledger, world, rows: f.rows, link: ledger.steps.find((step) => step.link)?.link };
}

const NOT_SENT =
  'the app was in front but showed no text for 15 s, so QaReN did not send the link; the app may be blank, or this screen has no text';
const refusalOf = (ledger: Awaited<ReturnType<typeof walk>>['ledger']) => {
  assert.equal(ledger.verdict, 'REFUSED', JSON.stringify(ledger));
  return ledger.verdict === 'REFUSED' ? { code: ledger.code, message: ledger.message } : undefined;
};
const line = `Open link "${LINK}"`;

test('iOS: the link goes out once, and the Open question that comes on the third look gets one tap', async () => {
  let looks = 0;
  const { ledger, world, link } = await walk(`1. ${line}\n2. Wait for "Deep Link Target"`, {
    platform: 'ios',
    screen: ({ taps }) => showing('ios', taps.length ? 'Deep Link Target' : 'Welcome'),
    alertReply: () => (++looks < 3 ? recorded.ios.noAlert : recorded.ios.tapped),
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.equal(world.sentAt.length, 1);
  assert.deepEqual(world.taps, ['Open']);
  assert.deepEqual(link, { start: 'open', prompt: 'answered' });
});

test('Android: the link goes out once in the same process and nothing is tapped', async () => {
  const { ledger, world, link } = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => showing('android', 'Welcome'),
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.equal(world.sentAt.length, 1);
  assert.deepEqual(world.taps, []);
  assert.deepEqual(link, { start: 'open', prompt: 'none' });
});

// Source: the report that Open link refused a healthy Android app because a process it had just forked was listed
// beside it. 8195 and its child 8321 were recorded on an API 34 emulator; the restarted app's child 4902 is made up.
test('Android: a process the app has just forked does not stop the link, and a restarted app still does', async () => {
  const forked = (args: string[]) =>
    args.includes('ps') ? '  PID  PPID\n 8195   349\n 8321  8195\n' : '8195 8321\n';
  const healthy = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => showing('android', 'Welcome'),
    adb: forked,
  });
  assert.equal(healthy.ledger.verdict, 'PASS', JSON.stringify(healthy.ledger));
  assert.equal(healthy.world.sentAt.length, 1);

  const restarted = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => blank('android'),
    adb: (args, { reads }) => {
      if (reads < 2) return forked(args);
      return args.includes('ps') ? '  PID  PPID\n 4813   349\n 4902  4813\n' : '4813 4902\n';
    },
  });
  assert.match(restarted.ledger.failure?.seen ?? '', /^APP_PROCESS_CHANGED: /);
  assert.equal(restarted.world.sentAt.length, 0);
});

test('the commands that send a link name one device and app, and quote the link for the device shell', async () => {
  const calls: [string, string[]][] = [];
  const run: LinkCommand = async (file, args) => {
    calls.push([file, args]);
    return { stdout: '', stderr: '' };
  };
  await sendLink({ platform: 'ios', appId: APP, deviceId: UDID }, LINK, run);
  await sendLink({ platform: 'android', appId: APP, deviceId: SERIAL }, LINK, run);
  assert.deepEqual(calls, [
    ['xcrun', ['simctl', 'openurl', UDID, LINK]],
    [
      'adb',
      [
        '-s',
        SERIAL,
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${LINK}'`,
        '-p',
        APP,
      ],
    ],
  ]);
});

// The commands below answer as they did for the Test App.
const iosApp =
  (appinfo: string = recorded.ios.appinfo): LinkCommand =>
  async (file, args) => {
    if (file === 'xcrun') {
      assert.deepEqual(args, ['simctl', 'appinfo', UDID, APP]);
      return { stdout: appinfo, stderr: '' };
    }
    assert.equal(args.at(-1), '/device/rndevagenttest.app/Info.plist');
    return { stdout: JSON.stringify(recorded.ios.urlTypes), stderr: '' };
  };
const blocksOf = (...links: string[]) =>
  parsePlan(links.map((url, index) => `${index + 1}. Open link "${url}"`).join('\n')).blocks!;
const admit = (platform: Platform, links: string[], run: LinkCommand, appRoot?: string) =>
  admitPlannedLinks(
    {
      platform,
      appId: APP,
      deviceId: platform === 'ios' ? UDID : SERIAL,
      appRoot: appRoot ?? '/nowhere',
      installed: appRoot === undefined,
    },
    blocksOf(...links),
    5_000,
    run,
  );

test('a link whose scheme the installed iOS app does not register is refused before the plan starts', async () => {
  const run = iosApp();
  assert.deepEqual(await admit('ios', [LINK, 'RNDATEST://x'], run), {
    question: QUESTION,
  });
  assert.deepEqual(await admit('ios', [LINK, 'nosuchscheme://x?token=abc123'], run), {
    code: 'LINK_SCHEME_NOT_REGISTERED',
    message:
      'line 2: the installed app does not take this nosuchscheme:// link from outside; nothing was sent',
  });
});

// Intent: the question is known by the name iOS shows, whatever names the app's own Info.plist holds.
test('the expected question is the title iOS showed for each kind of app name', async () => {
  for (const { kind, displayName, title } of recorded.ios.names) {
    const appinfo = recorded.ios.appinfo.replace(
      /^.*CFBundleDisplayName = .*$/m,
      () => displayName,
    );
    assert.deepEqual(await admit('ios', [LINK], iosApp(appinfo)), { question: title }, kind);
  }
});

test('an installed app without a readable name or path is refused before the plan starts', async () => {
  for (const key of ['CFBundleDisplayName', 'Path']) {
    const appinfo = recorded.ios.appinfo.replace(new RegExp(`^.*${key} = .*\\n`, 'm'), '');
    const refused = await admit('ios', [LINK], iosApp(appinfo));
    assert.equal('code' in refused && refused.code, 'LINK_SCHEME_UNREADABLE', key);
  }
});

test('Android asks whether a browser could open the link in the app, without its parameters', async () => {
  const asked: string[][] = [];
  const answer =
    (stdout: string): LinkCommand =>
    async (_file, args) => {
      asked.push(args);
      return { stdout, stderr: '' };
    };
  assert.deepEqual(await admit('android', [LINK], answer(recorded.android.resolved)), {});
  assert.deepEqual(await admit('android', [LINK], answer(recorded.android.unresolved)), {
    code: 'LINK_SCHEME_NOT_REGISTERED',
    message:
      'line 1: the installed app does not take this rndatest:// link from outside; nothing was sent',
  });
  assert.ok(asked[0].includes('android.intent.category.BROWSABLE'));
  assert.ok(asked[0].includes("'rndatest://deeplink'"));
});

type Layout = 'app-local' | 'hoisted' | 'pnpm';
function appWith(t: TestContext, layout: Layout, launcher: string): string {
  const root = mkdtempSync(join(tmpdir(), 'qaren-link-app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (folder: string, name: string, version: string) => {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, 'package.json'), JSON.stringify({ name, version }));
  };
  const app = layout === 'hoisted' ? 'apps/mobile' : '.';
  put(app, 'app', '1.0.0');
  if (layout === 'pnpm') {
    const store = 'node_modules/.pnpm/expo-dev-client@56.0.1/node_modules';
    put(`${store}/expo-dev-client`, 'expo-dev-client', '56.0.1');
    put(`${store}/expo-dev-launcher`, 'expo-dev-launcher', launcher);
    symlinkSync(
      '.pnpm/expo-dev-client@56.0.1/node_modules/expo-dev-client',
      join(root, 'node_modules/expo-dev-client'),
    );
  } else {
    put('node_modules/expo-dev-client', 'expo-dev-client', '56.0.1');
    put('node_modules/expo-dev-launcher', 'expo-dev-launcher', launcher);
  }
  return join(root, app);
}

for (const layout of ['app-local', 'hoisted', 'pnpm'] as const)
  test(`an iOS development build needs Expo's launcher 56 or newer (${layout} packages)`, async (t) => {
    const newer = await admit('ios', [LINK], iosApp(), appWith(t, layout, '56.0.8'));
    assert.deepEqual(newer, { question: QUESTION });
    const never: LinkCommand = async () => assert.fail('no command runs for an old launcher');
    assert.deepEqual(await admit('ios', [LINK], never, appWith(t, layout, '55.0.12')), {
      code: 'LINK_WARM_UNSUPPORTED',
      message:
        'the app uses expo-dev-launcher 55; on Expo SDK 55 and older the link may not reach the app; nothing was sent',
    });
  });

test('an iOS development build without a findable launcher is refused', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-link-app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"name":"app"}');
  const never: LinkCommand = async () => assert.fail('no command runs without a launcher');
  assert.deepEqual(await admit('ios', [LINK], never, root), {
    code: 'LINK_WARM_UNSUPPORTED',
    message:
      "QaReN did not find the app's expo-dev-launcher package; on Expo SDK 55 and older the link may not reach the app; nothing was sent",
  });
});

test('a failed command says fixed words, whatever its error and output hold', async () => {
  const run: LinkCommand = async (file, args) => {
    throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')} ${LINK}`), {
      stdout: LINK,
      stderr: LINK,
    });
  };
  assert.equal(
    await sendLink({ platform: 'ios', appId: APP, deviceId: UDID }, LINK, run),
    'failed',
  );
  assert.equal(
    await sendLink({ platform: 'android', appId: APP, deviceId: SERIAL }, LINK, run),
    'failed',
  );
  for (const platform of ['ios', 'android'] as const)
    assert.deepEqual(await admit(platform, [LINK], run), {
      code: 'LINK_SCHEME_UNREADABLE',
      message:
        'QaReN could not read which links the installed app takes, so it did not start the plan; nothing was sent',
    });
});

test('Android reports a start that began nothing with exit code 0', async () => {
  const run: LinkCommand = async () => ({
    stdout: `Starting: Intent { act=android.intent.action.VIEW dat=${LINK} }\n`,
    stderr: 'Error: Activity not started, unable to resolve Intent\n',
  });
  assert.equal(
    await sendLink({ platform: 'android', appId: APP, deviceId: SERIAL }, LINK, run),
    'failed',
  );
});

// Intent: a link's values the app shows on screen stay out of reports, run files and model questions, with limits: short values and plain path words stay readable.
test('the values of a link are what follows an = sign and the path parts that are more than a word', () => {
  for (const [url, values] of [
    ['myapp://orders/4821?token=demo-secret&page=2', ['4821', 'demo-secret']],
    ['myapp://reset-password/a1b2#access_token=xyz', ['a1b2', 'xyz']],
    ['myapp://find?q=caf%C3%A9+au', ['caf%C3%A9+au', 'café+au', 'caf%C3%A9 au', 'café au']],
    [
      'myapp://go?next=myapp%3A%2F%2Fa%3Ftoken%3Dabc',
      ['myapp%3A%2F%2Fa%3Ftoken%3Dabc', 'myapp://a?token=abc', 'abc'],
    ],
    ['myapp://a?x=%E0%A4', ['%E0%A4']],
    ['myapp://a?d=one=two', ['one=two', 'two']],
    ['myapp://orders?token=abc/def', ['abc', 'abc/def']],
    ['myapp://orders?token=abc;def&page=2', ['abc', 'abc;def']],
    ['myapp://orders/7', []],
    ['myapp://', []],
  ] as const)
    assert.deepEqual(linkValues(url), values, url);
});

// Intent: a link of 100 characters must not hold a plan up for seconds, however many = signs one value has.
test('each further = sign in a value adds one text to read, not four', (t) => {
  const decode = t.mock.method(globalThis, 'decodeURIComponent');
  const pairs = Array.from({ length: 8 }, (_, at) => `k${at}=val${at}`);
  const values = linkValues(`myapp://a?d=${pairs.join(',')}`);
  assert.equal(values.length, 9);
  assert.equal(values.at(-1), 'val7');
  // Two decodes for each of the path `a` and the nine values.
  assert.equal(decode.mock.callCount(), 20);
});

const shows = 'Order 7 on deeplink | Params: {"id":"7","token":"abc123"}';
for (const platform of ['ios', 'android'] as const)
  for (const next of ['2. Tap "Continue"', '2. Wait for "Continue"', '✓ "Continue"'])
    test(`${platform}: a failed ${next} hides the link's token the app shows, and nothing else`, async () => {
      const { ledger, world } = await walk(`1. ${line}\n${next}`, {
        platform,
        screen: ({ sentAt }) => showing(platform, sentAt.length ? shows : 'Welcome'),
      });
      assert.equal(ledger.verdict, 'FAIL');
      assert.equal(world.sentAt.length, 1);
      assert.match(
        ledger.failure?.seen ?? '',
        /Order 7 on deeplink \| Params: \{"id":"7","token":"•••"\}/,
      );
      assert.doesNotMatch(JSON.stringify(ledger), /abc123/);
    });

test('a model question after a link gets a placeholder for the token the app shows', async () => {
  const judge = scriptedJudge((questions) =>
    Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.99 }])),
  );
  const { blocks } = await parsePlanWithJev(`# Links\n1. ${line}\n✓ the order is open\n`, judge);
  const f = walker([], judge);
  let sent = false;
  f.deps.platform = 'android';
  f.deps.captureScreen = async () =>
    screen([element('@text', sent ? shows : 'Welcome', { kind: 'text' })]);
  f.deps.linkSession = createLinkSession(
    { platform: 'android', appId: APP, deviceId: SERIAL },
    {
      appProcess: async () => 4242,
      track: (run) => run(),
      openLink: async () => ((sent = true), 'sent'),
    },
  );
  const ledger = await runPlan(blocks, f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  const asked = JSON.stringify(judge.requests);
  assert.match(asked, /Order 7 on deeplink[^}]*\[QAREN_VALUE_\d+\]/);
  assert.doesNotMatch(asked, /abc123/);
});

// Intent: the README promise that results hide a value the plan types or a link carries, also when the reason is
// that the model picked a control with another name.
for (const [kind, later] of [
  ['link', 'Open link "rndatest://deeplink?token=hidden-Q1940"'],
  ['typed', 'Type "hidden-Q1940" into "Name"'],
])
  test(`a picked control with another name does not bring back a ${kind} value of the plan`, async () => {
    const judge = scriptedJudge((questions) =>
      Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, choice(q)])),
    );
    const { blocks } = parsePlan(`1. Tap the hidden-Q1940 card\n2. ${later}`);
    assert.ok(blocks);
    const f = walker([screen([element('@pay', 'Pay')])], judge);
    const ledger = await runPlan(blocks, f.deps);
    assert.equal(ledger.verdict, 'FAIL');
    assert.doesNotMatch(JSON.stringify(ledger), /q1940/i);
    assert.match(ledger.failure?.seen ?? '', /observed name does not contain every word/);
  });

test('strict pictures stop at a screen that shows a hidden value, not at a short one', async () => {
  for (const [text, held] of [
    ['Order 7 on deeplink', false],
    ['Token abc123', true],
  ] as const) {
    const privacy = new ObservedPrivacy();
    const { ledger } = await walk(`1. ${line}\n✓ "${text}"`, {
      platform: 'android',
      screen: ({ sentAt }) => showing('android', sentAt.length ? text : 'Welcome'),
      extra: { privacy, videoPolicy: 'strict' },
    });
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.equal(privacy.latched() !== undefined, held, text);
  }
});

for (const videoPolicy of ['strict', 'non-strict'] as const)
  for (const sent of ['sent', 'failed'] as const)
    test(`${videoPolicy} video, link ${sent}: nothing the run writes holds more than the scheme`, (t) => {
      const root = mkdtempSync(join(tmpdir(), 'qaren-link-entry-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
      const plan = `# Links\n## QA\n1. ${line}\n✓ the screen greets a new user\n`;
      const script = `
        import { writeFileSync } from 'node:fs';
        import { mainRequest } from ${url('../../../dist/qa/walk.js')};
        import { parsePlanWithJev, preparePlan } from ${url('../../../dist/qa/plan.js')};
        import { ObservedPrivacy } from ${url('../../../dist/qa/privacy.js')};
        import { createLinkSession } from ${url('../../../dist/qa/link-session.js')};
        import { choice, element, screen, walker, scriptedJudge } from ${url('./judgment-fixtures.ts')};
        const root = ${JSON.stringify(root)};
        const plan = ${JSON.stringify(plan)};
        const asked = [];
        const judge = scriptedJudge((questions, _index, state) => {
          asked.push({ questions, state });
          return Object.fromEntries(Object.entries(questions).map(([id, question]) => [id,
            question.type === 'choice'
              ? choice(question, Object.keys(question.criteria)[0])
              : { type: 'noul', noul: 0.99 }]));
        });
        const privacy = new ObservedPrivacy();
        const f = walker([], judge);
        f.deps.privacy = privacy;
        f.deps.platform = 'android';
        f.deps.videoPolicy = ${JSON.stringify(videoPolicy)};
        f.deps.captureScreen = async () => screen([element('@welcome', 'Welcome', { kind: 'text' })]);
        f.deps.linkSession = createLinkSession(
          { platform: 'android', appId: ${JSON.stringify(APP)}, deviceId: 'emulator-5554' },
          { appProcess: async () => 4242, track: (run) => run(), openLink: async () => ${JSON.stringify(sent)} },
        );
        const lease = process.env.QAREN_DEVICE_LEASE = 'synthetic-lease';
        const request = { runId: 'synthetic-link', t0: Date.now(), walkBudgetMs: 10000, attachBudgetMs: 10000, plan, prepared: preparePlan(plan, (await parsePlanWithJev(plan, judge)).blocks), platform: 'android', appId: ${JSON.stringify(APP)}, appRoot: root, runDir: root, lease, videoPolicy: ${JSON.stringify(videoPolicy)}, target: { deviceId: 'emulator-5554', deviceName: 'Synthetic', metroPort: 8081, metroUrlForDevice: 'http://127.0.0.1:8081', worktree: root } };
        process.on('exit', () => writeFileSync(root + '/asked.json', JSON.stringify(asked)));
        await mainRequest(request, privacy, process.ppid, undefined, async (_request, row) => {
          f.deps.row = row;
          return { deps: f.deps, admittedAtMs: request.t0, close: async () => {} };
        });
      `;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, TYPESAFE_API_KEY: '' },
      });
      const wire = child.stdout
        .trim()
        .split('\n')
        .map((text) => JSON.parse(text));
      const result = wire.at(-1).payload;
      assert.equal(child.status, sent === 'sent' ? 0 : 4, child.stderr + child.stdout);
      if (sent === 'failed') assert.equal(result.code, 'LINK_NOT_DELIVERED');
      assert.equal(result.steps[0].text, '1. Open link "rndatest://…"');
      if (sent === 'sent')
        assert.deepEqual(result.recipe, { unsavable: 'contains an Open link step' });
      const asked = readFileSync(join(root, 'asked.json'), 'utf8');
      if (sent === 'sent')
        assert.match(asked, /greets a new user/, 'the judge was asked and recorded');
      for (const [name, written] of Object.entries({
        wire: child.stdout,
        log: child.stderr,
        asked,
      }))
        assert.doesNotMatch(written, /abc123|:\/\/deeplink/, name);
      assert.deepEqual(
        readdirSync(root, { recursive: true }).filter((path) => /\.qaren/.test(String(path))),
        [],
      );
    });

test('an app interruption in front of a link line leads to no model question, so the link reaches no model', async () => {
  let reads = 0;
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => blank('android'),
    extra: {
      interruptionVeto: true,
      hideDevMenu: async () => ({ ok: false, proven: false, executed: false }),
      // The dialog ends the line's own wait, and the read recovery then takes finds the app's own offer.
      captureScreen: async () =>
        ++reads === 1
          ? { ...screen([element('@allow', 'Allow')]), front: 'dialog' }
          : screen([element('@offer', 'New offer', { kind: 'text' }), element('@close', 'Close')]),
    },
  });
  assert.equal(
    ledger.failure?.seen.startsWith('SYSTEM_DIALOG_INTERRUPTED: '),
    true,
    JSON.stringify(ledger),
  );
  assert.ok(reads > 1, 'recovery took its own read');
  assert.equal(world.sentAt.length, 0);
});

test('an alert that is not the link’s own is left alone when the app is in front behind it', async () => {
  const permission = alert([
    'Alert “rn-dev-agent-test” Would Like to Send You Notifications',
    'Button Don’t Allow',
    'Button Allow',
  ]);
  const { ledger, world, link } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: ({ sentAt }) => (sentAt.length ? permission : showing('ios', 'Welcome')),
    alertReply: () => NO_BUTTON,
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(link, { start: 'open', prompt: 'other' });
  assert.deepEqual(world.taps, []);
});

test('the same alert with the app no longer in front refuses the line and names the alert', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: ({ sentAt }) => {
      if (sentAt.length) throw new NativeCaptureError();
      return showing('ios', 'Welcome');
    },
    alertReply: () => NO_BUTTON,
    runner: 'alive',
  });
  assert.deepEqual(refusalOf(ledger), {
    code: 'LINK_NOT_DELIVERED',
    message:
      'a system alert was in front of the app after the link was sent; QaReN sent the link once and does not send it again',
  });
  assert.equal(world.sentAt.length, 1);
  assert.deepEqual(world.taps, []);
});

// Intent: after an Open link line QaReN answers only the question that names the app under test.
test('a question the app itself causes at once is not answered for the link, and the next line declines it', async () => {
  let open = true;
  let looks = 0;
  const actions: string[] = [];
  const { ledger, world, link } = await walk(`1. ${line}\n2. Tap "Welcome"`, {
    platform: 'ios',
    screen: ({ sentAt }) => (sentAt.length && open ? JUMP() : showing('ios', 'Welcome')),
    alertReply: () => {
      looks += 1;
      return OTHER_TITLE;
    },
    extra: {
      hideDevMenu: async () => ({ ok: true, proven: true, executed: false }),
      press: async (_ref, context) => {
        context.authorize();
        actions.push('press');
        return { ok: true, proven: true };
      },
      dialog: async (action, context) => {
        context.authorize();
        actions.push(`dialog ${action}`);
        open = false;
        return { ok: true, proven: true };
      },
    },
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(link, { start: 'open', prompt: 'other' });
  assert.equal(looks, 1, 'the link line does not wait out its 5 s behind that question');
  assert.deepEqual(world.taps, []);
  assert.deepEqual(actions, ['dialog dismiss', 'press']);
});

test('a question that opens the link in an app with another name is left alone and refuses the line', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: ({ sentAt }) => (sentAt.length ? ELSEWHERE() : showing('ios', 'Welcome')),
    alertReply: () => OTHER_TITLE,
  });
  assert.deepEqual(refusalOf(ledger), {
    code: 'LINK_NOT_DELIVERED',
    message:
      'the system asked whether to open the link in an app with another name than the app under test, and QaReN left that question alone; QaReN sent the link once and does not send it again',
  });
  assert.deepEqual(world.taps, []);
  assert.equal(world.sentAt.length, 1);
});

test('an alert that changed before the tap is asked again and gets one tap', async () => {
  let looks = 0;
  const { ledger, world, link } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: () => showing('ios', 'Welcome'),
    alertReply: () => (++looks === 1 ? CHANGED : recorded.ios.tapped),
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(world.taps, ['Open']);
  assert.equal(link?.prompt, 'answered');
});

test('an Open question that stays after its taps gets one Cancel and refuses the line', async () => {
  const stays = {
    ...recorded.ios.tapped,
    data: { ...recorded.ios.tapped.data, alertClosed: false },
  };
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: ({ sentAt }) => (sentAt.length ? PROMPT() : showing('ios', 'Welcome')),
    alertReply: (label) =>
      label === 'Open'
        ? stays
        : { ...stays, data: { ...stays.data, tappedLabel: 'Cancel', alertClosed: true } },
  });
  assert.equal(refusalOf(ledger)?.code, 'LINK_NOT_DELIVERED');
  assert.match(refusalOf(ledger)!.message, /still asked whether to open the link/);
  assert.equal(world.sentAt.length, 1);
  assert.equal(world.taps.filter((label) => label === 'Cancel').length, 1);
});

test('an Open question that first shows on a later read gets one Cancel and refuses the line', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'ios',
    screen: ({ sentAt }) => (sentAt.length ? PROMPT() : showing('ios', 'Welcome')),
    alertReply: (label) =>
      label === 'Cancel'
        ? { ...recorded.ios.tapped, data: { ...recorded.ios.tapped.data, tappedLabel: 'Cancel' } }
        : recorded.ios.noAlert,
  });
  assert.match(refusalOf(ledger)!.message, /still asked whether to open the link/);
  assert.deepEqual(world.taps, ['Cancel']);
  assert.equal(world.sentAt.length, 1);
});

// Intent: a system prompt that opens late is declined once and the touch it stopped repeated, but that rule never
// touches the link: its own Open question is answered with Open, and the link is not sent again.
const INTERRUPTED = {
  ok: false,
  error:
    'SYSTEM_ALERT_INTERRUPTION: a system prompt opened over the app and none of its buttons was pressed',
  code: 'SYSTEM_ALERT_INTERRUPTION',
  meta: { mutation: 'none' },
};
const PERMISSION = () =>
  alert([
    'Alert “rn-dev-agent-test” Would Like to Send You Notifications',
    'Button Don’t Allow',
    'Button Allow',
  ]);

test('the Open question of a link is answered with Open and never declined as a late prompt', async () => {
  let open = false;
  const declined: unknown[] = [];
  const { ledger, world } = await walk(`1. ${line}\n2. Tap "Welcome"`, {
    platform: 'ios',
    screen: ({ sentAt, taps }) => {
      open = sentAt.length > 0 && !taps.length;
      return open ? PROMPT() : showing('ios', 'Welcome');
    },
    alertReply: () => recorded.ios.tapped,
    extra: {
      press: async (_ref, context) => {
        context.authorize();
        return { ok: true, proven: true };
      },
      dialog: async (action) => {
        declined.push(action);
        return { ok: true, proven: true };
      },
    },
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(world.taps, ['Open']);
  assert.deepEqual(declined, []);
  assert.equal(world.sentAt.length, 1);
});

for (const during of ['the link’s own look for its question', 'the next Tap'] as const)
  test(`a late prompt during ${during} sends the link once`, async () => {
    let prompt = false;
    const actions: string[] = [];
    const { ledger, world } = await walk(`1. ${line}\n2. Tap "Welcome"`, {
      platform: 'ios',
      screen: () => (prompt ? PERMISSION() : showing('ios', 'Welcome')),
      alertReply: () => {
        if (during === 'the next Tap') return recorded.ios.noAlert;
        prompt = true;
        return INTERRUPTED;
      },
      extra: {
        hideDevMenu: async () => ({ ok: true, proven: true, executed: false }),
        press: async (_ref, context) => {
          context.authorize();
          actions.push('press');
          if (during === 'the next Tap' && actions.length === 1) {
            prompt = true;
            return { ok: false, proven: false, mutation: 'none', error: INTERRUPTED.error };
          }
          return { ok: true, proven: true };
        },
        dialog: async (action, context) => {
          context.authorize();
          actions.push(`dialog ${action}`);
          prompt = false;
          return { ok: true, proven: true };
        },
      },
    });
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.equal(world.sentAt.length, 1);
    assert.deepEqual(world.taps, []);
    assert.deepEqual(actions, [
      ...(during === 'the next Tap' ? ['press'] : []),
      'dialog dismiss',
      'press',
    ]);
  });

// Intent: a plan never passes when iOS's Open question came only after the link line and was declined.
// The question opens before a Tap reads the screen, or between that read and the touch, which is then withheld.
type Meets = 'read' | 'touch' | 'both';
async function lateQuestion(
  plan: string,
  meets: Meets,
  opensAt: number,
  {
    question = PROMPT,
    alertReply = () => recorded.ios.noAlert,
  }: {
    question?: () => NativeObservation;
    alertReply?: World['alertReply'];
  } = {},
) {
  let prompt = false;
  let asked = false;
  const actions: string[] = [];
  const result = await walk(plan, {
    platform: 'ios',
    screen: () => (prompt ? question() : showing('ios', 'Welcome')),
    alertReply: (label, world) =>
      label === 'Cancel'
        ? { ...recorded.ios.tapped, data: { ...recorded.ios.tapped.data, tappedLabel: 'Cancel' } }
        : alertReply(label, world),
    extra: {
      hideDevMenu: async () => ({ ok: true, proven: true, executed: false }),
      row: (row) => {
        if (meets !== 'touch' && row.line === opensAt - 1 && row.outcome === 'pass') prompt = true;
      },
      press: async (_ref, context) => {
        context.authorize();
        actions.push('press');
        if (meets !== 'read' && !asked) {
          asked = prompt = true;
          return { ok: false, proven: false, mutation: 'none', error: INTERRUPTED.error };
        }
        return { ok: true, proven: true };
      },
      dialog: async (action, context) => {
        context.authorize();
        actions.push(`dialog ${action}`);
        prompt = false;
        return { ok: true, proven: true };
      },
    },
  });
  return { ...result, actions };
}

for (const meets of ['read', 'touch'] as const) {
  const withheld = meets === 'touch' ? ['press'] : [];

  test(`an Open question that a later Tap meets at its ${meets} gets one Cancel and refuses naming the link line`, async () => {
    const { ledger, world, actions } = await lateQuestion(`1. ${line}\n2. Tap "Welcome"`, meets, 2);
    assert.deepEqual(refusalOf(ledger), {
      code: 'LINK_NOT_DELIVERED',
      message:
        'the system asked whether to open a link in an app only after the Open link line 1 had passed, and QaReN did not allow it; QaReN sent the link once and does not send it again',
    });
    assert.deepEqual(world.taps, ['Cancel']);
    assert.deepEqual(actions, withheld);
    assert.equal(world.sentAt.length, 1);
  });

  test(`a question the app itself causes that a later Tap meets at its ${meets} is declined and the plan goes on`, async () => {
    const { ledger, world, actions } = await lateQuestion(
      `1. ${line}\n2. Tap "Welcome"`,
      meets,
      2,
      { question: JUMP },
    );
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.deepEqual(world.taps, []);
    assert.deepEqual(actions, [...withheld, 'dialog dismiss', 'press']);
  });

  test(`a question about the link in another app that a later Tap meets at its ${meets} is left alone and refuses`, async () => {
    const { ledger, world, actions } = await lateQuestion(
      `1. ${line}\n2. Tap "Welcome"`,
      meets,
      2,
      { question: ELSEWHERE },
    );
    assert.equal(refusalOf(ledger)?.code, 'LINK_NOT_DELIVERED');
    assert.deepEqual(world.taps, []);
    assert.deepEqual(actions, withheld);
  });

  test(`without a link line, an Open question met at a Tap's ${meets} is declined and the plan goes on`, async () => {
    const { ledger, world, actions } = await lateQuestion(
      '1. Wait for "Welcome"\n2. Tap "Welcome"',
      meets,
      2,
    );
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.deepEqual(world.taps, []);
    assert.deepEqual(actions, [...withheld, 'dialog dismiss', 'press']);
  });
}

for (const [ended, plan, meets, taps, before] of [
  ['the link line answered its question', `1. ${line}\n2. Tap "Welcome"`, 'touch', ['Open'], []],
  [
    'a dialog step answered the late question',
    `1. ${line}\n2. Accept the dialog\n3. Tap "Welcome"`,
    'both',
    [],
    ['dialog accept'],
  ],
  [
    'the next link line answered its question',
    `1. ${line}\n2. ${line}\n3. Tap "Welcome"`,
    'touch',
    ['Open'],
    [],
  ],
] as const)
  test(`once ${ended}, a new Open question is declined and the plan goes on`, async () => {
    const links = plan.split('Open link').length - 1;
    const { ledger, world, actions } = await lateQuestion(plan, meets, 2, {
      alertReply: (_label, { sentAt }) =>
        taps.length && sentAt.length === links ? recorded.ios.tapped : recorded.ios.noAlert,
    });
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.deepEqual(world.taps, taps);
    assert.deepEqual(actions, [...before, 'press', 'dialog dismiss', 'press']);
  });

test('a command that fails is not repeated and the row says the outcome is unknown', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => showing('android', 'Welcome'),
    sendFails: true,
  });
  assert.deepEqual(refusalOf(ledger), {
    code: 'LINK_NOT_DELIVERED',
    message:
      'QaReN ran the command that opens the link once, and it did not succeed; QaReN does not know whether the app received the link and does not send it again',
  });
  assert.equal(world.sentAt.length, 1);
});

test('another app in front after the send is named, and the app is not raised', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'android',
    screen: ({ sentAt }) => {
      if (sentAt.length) throw new NativeCaptureError();
      return showing('android', 'Welcome');
    },
    front: 'another app is in front',
  });
  assert.deepEqual(refusalOf(ledger), {
    code: 'LINK_NOT_DELIVERED',
    message:
      'another app is in front after the link was sent; QaReN sent the link once and does not send it again',
  });
  assert.equal(world.sentAt.length, 1);
});

for (const platform of ['android', 'ios'] as const) {
  test(`${platform}: a blank app gets the link only after its first text`, async () => {
    const { ledger, world } = await walk(`1. ${line}`, {
      platform,
      screen: ({ reads }) => (reads < 3 ? blank(platform) : showing(platform, 'Welcome')),
    });
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
    assert.deepEqual(
      world.sentAt.map((sent) => sent.read),
      [3],
    );
  });

  test(`${platform}: an app that stays blank for 15 seconds never gets the link`, async () => {
    const { ledger, world } = await walk(`1. ${line}`, { platform, screen: () => blank(platform) });
    assert.deepEqual(refusalOf(ledger), { code: 'LINK_NOT_DELIVERED', message: NOT_SENT });
    assert.equal(world.sentAt.length, 0);
    assert.ok(world.now >= 15_000 && world.now < 17_000, String(world.now));
  });
}

test('text that only a control’s label carries also proves that the app has drawn', async () => {
  const labelled = read(
    relabelled(iosNodes, (node) =>
      node.type === 'Other' && node.identifier === 'qa-nested-close-sheet' ? 'Something new' : '',
    ),
  );
  const { ledger, world } = await walk(`1. ${line}`, { platform: 'ios', screen: () => labelled });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(
    world.sentAt.map((sent) => sent.read),
    [1],
  );
});

test('a loading text that never changes gets the link once, and the row passes', async () => {
  const { ledger, world, link } = await walk(`1. ${line}\n2. Wait for "Deep Link Target"`, {
    platform: 'android',
    screen: () => showing('android', 'Loading'),
  });
  assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger));
  assert.deepEqual(link, { start: 'open', prompt: 'none' });
  assert.equal(world.sentAt.length, 1);
});

test('a Tap that misses after a link names the link line, not a Tap', async () => {
  const { ledger, world } = await walk(
    // The first Tap spends the launch allowance.
    `1. Tap "Navigate up"\n2. ${line}\n3. Tap "Continue"`,
    {
      platform: 'android',
      screen: () => showing('android', 'Loading'),
    },
  );
  assert.match(
    ledger.failure?.seen ?? '',
    /the step did not find it within its 15 s allowance after the link at line 2/,
    JSON.stringify(ledger),
  );
  assert.equal(world.sentAt.length, 1);
});

test('the plan’s first Tap or Fill that misses after a link names the link line, not the launch', async () => {
  for (const step of ['Tap "Continue"', 'Fill "Name" with "Ada"']) {
    const { ledger, world } = await walk(`1. ${line}\n2. ${step}`, {
      platform: 'android',
      screen: () => showing('android', 'Loading'),
    });
    assert.equal(world.sentAt.length, 1, step);
    assert.match(
      ledger.failure?.seen ?? '',
      /^TARGET_NOT_FOUND: .*the step did not find it within its 15 s allowance after the link at line 1/,
      step,
    );
    assert.doesNotMatch(JSON.stringify(ledger), /after launch|AFTER_LAUNCH|first screen/, step);
    assert.ok(world.now >= 15_000 && world.now < 20_000, `${step}: ${world.now}`);
  }
});

test('a picture-only screen gets the link after 15 seconds when an earlier line found something', async () => {
  const { ledger, world } = await walk(`1. Wait for "map-ready"\n2. ${line}`, {
    platform: 'android',
    screen: () => picture('android', 'map-ready'),
  });
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.equal(world.sentAt.length, 1);
  assert.ok(world.sentAt[0].at >= 15_000, String(world.sentAt[0].at));
});

test('a picture-only screen with the link line first never gets the link', async () => {
  const { ledger, world } = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => picture('android', 'map-ready'),
  });
  assert.deepEqual(refusalOf(ledger), { code: 'LINK_NOT_DELIVERED', message: NOT_SENT });
  assert.equal(world.sentAt.length, 0);
});

test('what ends the wait for text keeps its own cause, and the link is not sent', async () => {
  const process = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => blank('android'),
    pid: ({ reads }) => (reads < 2 ? 4242 : 5151),
  });
  assert.match(process.ledger.failure?.seen ?? '', /^APP_PROCESS_CHANGED: /);

  const red = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => blank('android'),
    renderErrorAt: 2,
  });
  assert.match(red.ledger.failure?.seen ?? '', /^the app is showing a React Native error screen/);
  assert.ok(red.world.now < 5_000, 'a render error ends the wait at once');

  const unread = await walk(`1. ${line}`, {
    platform: 'android',
    screen: () => incomplete('android'),
  });
  assert.match(JSON.stringify(unread.ledger), /(SNAPSHOT|EVIDENCE)_INCOMPLETE/);

  for (const { ledger, world } of [process, red, unread]) {
    assert.equal(world.sentAt.length, 0);
    assert.doesNotMatch(JSON.stringify(ledger), /showed no text/);
  }
});
