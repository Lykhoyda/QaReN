import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  runAndroid,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
} from '../../../dist/runners/protocol.js';
import { observeSnapshots } from '../../../dist/runners/snapshot-observer.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { element, screen } from './judgment-fixtures.ts';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;

type Place = 'reread' | 'dev-menu' | 'keyboard';
// Where the walk stands when the snapshot comes back.
type When =
  | 'plan line 7'
  | 'last before line 1'
  | 'older before line 1'
  | 'before the app was admitted'
  | 'login replay in line 7';
interface Outcome {
  asked: string[];
  outcome: unknown;
  listed: { texts: number; before?: true; seen?: unknown; unread?: unknown } | null;
  cause: unknown;
}

// Source: AI-799. The real session, its captures, its dev-menu recovery, its keyboard dismissal and the iOS runner
// client run; the runner's HTTP replies, Metro discovery, the bundle proof and the debugger socket are synthetic edges.
function session(
  place: Place,
  label: string,
  listed: string[],
  when: When = 'plan line 7',
): Outcome {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-listed-session-'));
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
    const when = ${JSON.stringify(when)};
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {clearDevOverlays: async (overlays) => {
      if (when === 'before the app was admitted') await overlays.observeDevOverlay();
      return okResult({});
    }});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    CDPClient.prototype.connectExact = async () => {};
    CDPClient.prototype.autoConnect = async () => {};
    CDPClient.prototype.evaluate = async (expression) =>
      ({value: /DevMenuPreferences|DevSettings/.test(expression) ? 'ok' : true});
    CDPClient.prototype.disconnect = async () => {};
    CDPClient.prototype.withPrivateHelperWorld = async (operation) =>
      operation(async () => ({error: 'synthetic end after the start'}));
    const ios = await import(${JSON.stringify(moduleUrl('runners/qaren-ios-runner-client'))});
    const protocol = await import(${JSON.stringify(moduleUrl('runners/protocol'))});
    const device = await import(${JSON.stringify(moduleUrl('agent-device-wrapper'))});
    const {openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {parsePlan, preparePlan} = await import(${JSON.stringify(moduleUrl('qa/plan'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const {QaDispatchContext} = await import(${JSON.stringify(moduleUrl('domain/qa-dispatch'))});
    const place = ${JSON.stringify(place)};
    const deviceId = '00000000-0000-0000-0000-000000000000';
    const appId = 'com.example.synthetic';
    const rect = {x: 0, y: 0, width: 400, height: 800};
    const tree = (label, more = []) => [
      {index: 0, depth: 0, type: 'Application', rect},
      {index: 1, parentIndex: 0, depth: 1, type: 'Button', label, rect: {...rect, height: 48}},
      ...more,
    ];
    const trees = when === 'before the app was admitted' ? [tree(${JSON.stringify(label)})] : [];
    const asked = [];
    ios._setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health'))
        return Response.json({ok: true, protocolVersion: protocol.RUNNER_PROTOCOL_VERSION,
          runnerVersion: protocol.getPluginVersion(), commands: protocol.REQUIRED_IOS_COMMANDS,
          capabilities: [...protocol.REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1']});
      const {command} = JSON.parse(String(init.body));
      asked.push(command);
      if (command !== 'snapshot') return Response.json({ok: true, data: {wasVisible: true, dismissed: true}});
      return Response.json({ok: true, data: {nodes: trees.shift() ?? tree('Saved'), truncated: false,
        snapshotGeneration: asked.length, keyboardVisible: false, appProcessIdentifier: 41}});
    });
    device.setActiveSessionInMemoryForTest({name: 'synthetic-listed', platform: 'ios', deviceId, appId,
      openedAt: new Date().toISOString()});
    ios._setFastRunnerStateForTest({pid: process.pid, port: 12345, deviceId, bundleId: appId,
      capability: 'test-capability', protocolVersion: protocol.RUNNER_PROTOCOL_VERSION});
    const privacy = new ObservedPrivacy();
    privacy.listTexts(${JSON.stringify(listed)});
    const plan = '1. Wait for "note-screen"';
    const opened = await openSession(
      {runId: 'synthetic-listed', t0: Date.now(), walkBudgetMs: 12000, attachBudgetMs: 8000, plan,
        prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'ios', appId,
        appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)},
        lease: 'synthetic-listed:0123456789abcdef0123456789abcdef',
        target: {deviceId, deviceName: 'Synthetic iPhone', metroPort: 8081,
          metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}, warmLane: true}},
      () => {}, () => {}, () => {}, privacy, undefined, () => {}, undefined, async () => 'loaded',
      () => async ({action}) => action === 'snapshot'
        ? ios.runIOS({command: 'snapshot', bundleId: appId, qaReadOnly: true})
        : okResult({}),
      async () => ({active: false, warning: null, fromCache: false, scanMs: 0}), async () => 41);
    const early = when.includes('before');
    if (!early) {
      opened.deps.continuityLine(7);
      opened.deps.start({line: 7});
    }
    // As the walker does for a login's own second line.
    if (when === 'login replay in line 7') {
      opened.deps.continuityLine(7);
      opened.deps.start({line: 2});
    }
    // The next snapshot alone shows the label. In a read it also misses a frame, so the read takes another one.
    const unfinished = place === 'reread' ? [{index: 2, parentIndex: 0, depth: 1, type: 'Other'}] : [];
    if (when !== 'before the app was admitted') trees.push(tree(${JSON.stringify(label)}, unfinished));
    // Hiding the menu takes several snapshots; before line 1 all of the first hiding show the label.
    if (early) trees.push(...Array(8).fill(trees[0]));
    asked.length = 0;
    const outcome = await ({
      reread: async () => (await opened.deps.captureScreen()).elements.flatMap((e) => e.label ?? []),
      'dev-menu': async () => (await opened.deps.hideDevMenu()).ok,
      keyboard: () => opened.deps.dismissKeyboard(new QaDispatchContext(10, () => 1)),
    })[place]();
    if (early) trees.length = 0;
    if (when === 'older before line 1') await opened.deps.hideDevMenu();
    if (early) {
      opened.deps.continuityLine(1);
      await opened.deps.captureScreen();
    }
    const answer = {asked: [...asked], outcome, listed: privacy.listedSummary() ?? null,
      cause: privacy.listedCause('window') ?? null};
    console.log('ANSWER ' + JSON.stringify(answer));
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
          QAREN_DEVICE_LEASE: 'synthetic-listed:0123456789abcdef0123456789abcdef',
          TYPESAFE_API_KEY: '',
        },
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    const answer = /^ANSWER (.*)$/m.exec(child.stdout)?.[1];
    assert.ok(answer, child.stderr + child.stdout);
    return JSON.parse(answer);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const places: [Place, string][] = [
  ['reread', 'a snapshot that a read throws away'],
  ['dev-menu', 'a snapshot taken while the dev menu is hidden'],
  ['keyboard', 'the snapshot after a keyboard is closed'],
];
for (const [place, name] of places)
  test(`a listed text only ${name} showed holds the clip, and the same snapshot without one does not`, () => {
    const seen = session(place, 'Welcome, Robin', ['Robin']);
    const line = { source: 'listed-text', line: 7 };
    assert.deepEqual(seen.listed, { texts: 1, seen: line });
    assert.deepEqual(seen.cause, { reason: 'listed-private', ...line });
    const clean = session(place, 'Welcome', ['Robin']);
    assert.deepEqual(clean.listed, { texts: 1 });
    assert.equal(clean.cause, null);
    // The list changes neither the number of reads nor what the caller gets.
    const without = session(place, 'Welcome, Robin', []);
    assert.equal(without.listed, null);
    assert.deepEqual([seen.asked, seen.outcome], [without.asked, without.outcome]);
    assert.ok(seen.asked.includes('snapshot'));
    if (place === 'reread') assert.deepEqual([seen.asked.length, seen.outcome], [2, ['Saved']]);
  });

// Source: AI-799. The clip starts when the app was admitted, so it shows what a snapshot after that saw, also when line
// 1's read no longer does. Of an earlier one only an old frame can tell, so the CLI must know of it.
test('a listed text before the first plan line holds the clip at that line, and one from before the app was admitted does not', () => {
  const line = { source: 'listed-text', line: 1 };
  const last = session('dev-menu', 'Welcome, Robin', ['Robin'], 'last before line 1');
  assert.deepEqual(last.listed, { texts: 1, before: true, seen: line });
  assert.deepEqual(last.cause, { reason: 'listed-private', ...line });
  const older = session('dev-menu', 'Welcome, Robin', ['Robin'], 'older before line 1');
  assert.ok(older.asked.length > last.asked.length);
  assert.deepEqual(older.listed, { texts: 1, before: true, seen: line });
  assert.deepEqual(older.cause, { reason: 'listed-private', ...line });
  const setup = session('dev-menu', 'Welcome, Robin', ['Robin'], 'before the app was admitted');
  assert.deepEqual(setup.listed, { texts: 1, before: true });
  assert.equal(setup.cause, null);
});

test('a snapshot during a login replay names the plan line it interrupted, not the line of the login', () => {
  const seen = session('dev-menu', 'Welcome, Robin', ['Robin'], 'login replay in line 7');
  assert.deepEqual(seen.listed, { texts: 1, seen: { source: 'listed-text', line: 7 } });
});

const rect = { x: 0, y: 0, width: 400, height: 800 };
const line = { source: 'listed-text', line: 3 };

// Source: AI-799. Android has a runner client of its own, and a snapshot whose reply was lost comes back another way.
test('the Android client shows the list a snapshot it answered and one it recovered', async (t) => {
  const nodes = [
    { index: 0, depth: 0, type: 'android.widget.FrameLayout', rect },
    { index: 1, parentIndex: 0, depth: 1, type: 'android.widget.TextView', label: 'Robin', rect },
  ];
  const reply = { ok: true, v: 1, data: { nodes, snapshotGeneration: 1 } };
  t.after(() => {
    observeSnapshots(undefined);
    _setAndroidRunnerStateForTest(null);
    _setFetchForTest(globalThis.fetch);
  });
  for (const lost of [false, true]) {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(['Robin']);
    observeSnapshots((seen) => seen && privacy.watchSnapshot(seen, 3));
    _setAndroidRunnerStateForTest({
      schemaVersion: 1,
      hostPort: 22111,
      devicePort: 22089,
      pid: process.pid,
      deviceId: 'emulator-5554',
      bundleId: 'com.example',
      startedAt: new Date().toISOString(),
      protocolVersion: 1,
    });
    _setFetchForTest(async (url, init) => {
      if (String(url).endsWith('/health'))
        return Response.json({
          ok: true,
          protocolVersion: 1,
          commands: REQUIRED_ANDROID_COMMANDS,
          capabilities: REQUIRED_ANDROID_FEATURES,
        });
      const { command, commandId } = JSON.parse(String(init?.body));
      if (command === 'status')
        return Response.json({
          ok: true,
          v: 1,
          data: { commandId, state: 'completed', result: reply },
        });
      if (lost) throw new Error('socket hang up');
      return Response.json(reply);
    });
    const result = await runAndroid({ command: 'snapshot', bundleId: 'com.example' });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    assert.deepEqual(privacy.listedSummary(), { texts: 1, seen: line }, `lost: ${lost}`);
  }
});

// Source: AI-799. After a saved login the clip starts on the newest look at the screen, also when that was a snapshot.
test('a snapshot newer than the last read counts for a clip that starts on it, an older one does not', () => {
  const at = (...looks: ('clean read' | 'listed snapshot')[]) => {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(['Robin']);
    for (const look of looks)
      if (look === 'clean read') privacy.watchRead(screen([element('@next', 'Next')]), 3);
      else privacy.watchSnapshot([{ index: 0, type: 'StaticText', label: 'Robin', rect }], 3);
    privacy.startWindow(3);
    return privacy.listedCause('window');
  };
  assert.deepEqual(at('clean read', 'listed snapshot'), { reason: 'listed-private', ...line });
  assert.equal(at('listed snapshot', 'clean read'), undefined);
});

// Source: AI-799. A snapshot follows the rule of a whole read: a text counts when a part of its view can be on screen.
test('a single snapshot counts only a view with a part on the screen, and an unreadable one is no failed read', () => {
  const root = { index: 0, depth: 0, type: 'Application', rect };
  const list = { index: 4, parentIndex: 0, depth: 1, type: 'ScrollView', rect };
  // The runner numbered these views before it dropped some, so a number is not a place in the list.
  const name = (y: number) => ({
    index: 9,
    parentIndex: 4,
    depth: 2,
    type: 'StaticText',
    label: 'Robin',
    rect: { x: 0, y, width: 400, height: 40 },
  });
  const summary = (...nodes: unknown[]) => {
    const privacy = new ObservedPrivacy();
    privacy.listTexts(['Robin']);
    privacy.watchSnapshot(nodes, 3);
    return privacy.listedSummary();
  };
  assert.deepEqual(summary(root, list, name(780)), { texts: 1, seen: line });
  assert.deepEqual(summary(root, list, name(900)), { texts: 1 });
  // A frame does not say whether it cuts its content off.
  assert.deepEqual(summary(root, { ...list, rect: { ...rect, height: 300 } }, name(400)), {
    texts: 1,
    seen: line,
  });
  // A frame outside the screen proves nothing when a view inside it is on the screen.
  const holder = { ...name(-90), index: 4, parentIndex: 0, depth: 1, type: 'Other' };
  assert.deepEqual(summary(root, holder), { texts: 1 });
  assert.deepEqual(summary(root, holder, { ...name(100), label: 'Policy' }), {
    texts: 1,
    seen: line,
  });
  assert.deepEqual(summary(null, 7, {}), { texts: 1 });
  assert.deepEqual(summary({ ...root, type: 5 }, { ...name(10), identifier: 5 }), {
    texts: 1,
    seen: line,
  });
});
