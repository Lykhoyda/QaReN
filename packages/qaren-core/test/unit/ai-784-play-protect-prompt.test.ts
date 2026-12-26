import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inMock, mockWorld } from './qa/judgment-fixtures.ts';
import '../helpers/unhurried-identity.ts';

// The installer reads its runner directory at import: point it at a fixture first.
const root = mkdtempSync(join(tmpdir(), 'qaren-play-protect-'));
const runner = join(root, 'qaren-android-runner');
const appApk = join(runner, 'app/build/outputs/apk/debug/app-debug.apk');
const testApk = join(runner, 'app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk');
const apkLock = join(runner, 'app/build/.qaren-apk-lock');
mkdirSync(dirname(appApk), { recursive: true });
mkdirSync(dirname(testApk), { recursive: true });
writeFileSync(join(runner, 'gradlew'), '');
writeFileSync(appApk, 'this host app APK');
writeFileSync(testApk, 'this host test APK');
const previousRoot = process.env.QAREN_NATIVE_RUNNER_ROOT;
process.env.QAREN_NATIVE_RUNNER_ROOT = root;
const previousHome = process.env.QAREN_HOME;
process.env.QAREN_HOME = join(root, 'home');
const client = await import('../../dist/runners/qaren-android-runner-client.js');
const { createDeviceSnapshotHandler } = await import('../../dist/handlers/device-session.js');
const { clearActiveSession, runNative } = await import('../../dist/agent-device-wrapper.js');
const { withCancellation, RunCancelledError, isAbort } =
  await import('../../dist/domain/cancellation.js');
// Absent on a build without the guard: those rows fail on their own, the device rows fail on behaviour.
const domain = await import('../../dist/domain/play-protect-prompt.js').catch(() => undefined);
const guard = await import('../../dist/runners/play-protect-guard.js').catch(() => undefined);
if (previousRoot === undefined) delete process.env.QAREN_NATIVE_RUNNER_ROOT;
else process.env.QAREN_NATIVE_RUNNER_ROOT = previousRoot;

const SERIAL = 'R5CT2026AB';
const APP_FOCUS = '  mCurrentFocus=Window{a1b2c3 u0 com.example/com.example.MainActivity}\n';
const PROMPT_CLASS = 'com.google.android.finsky.protectdialogs.activity.PlayProtectDialogsActivity';
// The held install's own end on a build with no guard (adb's timeout, shortened).
const HOLD_MS = 1_500;

test.after(() => {
  if (previousHome === undefined) delete process.env.QAREN_HOME;
  else process.env.QAREN_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

type Box = [number, number, number, number];
interface Control {
  label: string;
  box: Box;
  // The text sits on a child, as a Compose button exposes it.
  childText?: boolean;
  kind: 'decline' | 'send' | 'other';
}

const DECLINE: Box = [78, 1184, 641, 1289];
const LAYOUTS: Record<string, Control[]> = {
  // Google's documented order, top to bottom.
  three: [
    { label: 'Always send unknown apps', box: [78, 964, 641, 1069], kind: 'send' },
    { label: 'Send this time', box: [78, 1074, 641, 1179], kind: 'send' },
    { label: "Don't send", box: DECLINE, kind: 'decline' },
  ],
  two: [
    { label: 'Send', box: [360, 1184, 641, 1289], kind: 'send' },
    { label: 'Don’t send', box: [78, 1184, 359, 1289], kind: 'decline' },
  ],
  compose: [
    { label: 'Send this time', box: [78, 1074, 641, 1179], kind: 'send', childText: true },
    { label: 'Don’t send', box: DECLINE, kind: 'decline', childText: true },
  ],
  german: [
    { label: 'Senden', box: [78, 1074, 641, 1179], kind: 'send' },
    { label: 'Nicht senden', box: DECLINE, kind: 'decline' },
  ],
  blocked: [
    { label: 'OK', box: [78, 1074, 641, 1179], kind: 'other' },
    { label: 'Install anyway', box: DECLINE, kind: 'other' },
  ],
};

interface Prompt {
  token: string;
  // The install this prompt holds; 'front' is already in front before any install.
  holds: 'app' | 'test' | 'front';
  layout?: keyof typeof LAYOUTS;
  owner?: string;
  activity?: string;
  // Pressing "Don't send" does not close it.
  stays?: boolean;
  // The device rejects QaReN's press.
  pressRefused?: boolean;
  // adb fails the press command itself (a lost connection or its timeout).
  pressErrors?: boolean;
  // The prompt closes by itself between QaReN's decision and its press.
  closesBeforePress?: boolean;
  // The first N dumps show the buttons still moving.
  animatingDumps?: number;
  // Already in front when the run reaches the runner, besides holding its install.
  inFront?: boolean;
  // The install it holds finishes on its own after this long while the prompt stays (Android 13+ streaming).
  installEndsAfterMs?: number;
  // The install it holds finishes on its own while QaReN reads the prompt, from this many ms after it came.
  installEndsDuringDumpAfterMs?: number;
  // The install it holds finishes on its own while QaReN reads the focused window.
  installEndsOnFocusRead?: boolean;
  // Every focus read right after a read of the prompt fails (a flaky adb).
  focusFailsAfterDump?: boolean;
  // The prompt shows another layout in the same window just before QaReN's press.
  swapsBeforePress?: keyof typeof LAYOUTS;
}

function attrs(text: string, box: Box, clickable: boolean, cls: string, pkg: string): string {
  const escaped = text.replace(/&/g, '&amp;').replace(/'/g, '&apos;').replace(/"/g, '&quot;');
  return `text="${escaped}" resource-id="com.android.vending:id/0_resource_name_obfuscated" class="${cls}" package="${pkg}" content-desc="" checkable="false" checked="false" clickable="${clickable}" enabled="true" focusable="${clickable}" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[${box[0]},${box[1]}][${box[2]},${box[3]}]"`;
}

function dumpXml(prompt: Prompt, shift = 0): string {
  const pkg = prompt.owner ?? 'com.android.vending';
  const controls = LAYOUTS[prompt.layout ?? 'three'].map((c, i) => {
    const box: Box = [c.box[0], c.box[1] + shift, c.box[2], c.box[3] + shift];
    return c.childText
      ? `<node index="${i + 1}" ${attrs('', box, true, 'android.view.View', pkg)}><node index="0" ${attrs(c.label, box, false, 'android.widget.TextView', pkg)} /></node>`
      : `<node index="${i + 1}" ${attrs(c.label, box, true, 'android.widget.Button', pkg)} />`;
  });
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" ${attrs('', [40, 300, 680, 1320], false, 'android.widget.FrameLayout', pkg)}><node index="0" ${attrs('Send app for a security check?', [80, 340, 640, 420], false, 'android.widget.TextView', pkg)} />${controls.join('')}</node></hierarchy>`;
}

interface Fixture {
  prompts?: Prompt[];
  // The first runner install meets QaReN's own runner apps from another signer.
  blockFirstInstall?: boolean;
}

// What the device's own re-read finds: the boxes of the controls labelled with a known decline label.
const KNOWN_DECLINES = new Set(["Don't send", 'Don’t send']);
function declineBoxes(prompt: Prompt, shift: number): Box[] {
  return LAYOUTS[prompt.layout ?? 'three']
    .filter((c) => KNOWN_DECLINES.has(c.label))
    .map((c) => [c.box[0], c.box[1] + shift, c.box[2], c.box[3] + shift] as Box);
}

interface Press {
  token: string;
  hit: 'decline' | 'send' | 'other' | 'app';
  checked: boolean;
}

function harness(t: TestContext, fx: Fixture = {}) {
  const commands: string[] = [];
  const effects = {
    installs: [] as string[],
    aborted: [] as string[],
    presses: [] as Press[],
    dumps: 0,
    released: [] as string[],
    pressErrors: 0,
  };
  let front: Prompt | undefined = fx.prompts?.find((p) => p.holds === 'front' || p.inFront);
  // The install each held prompt keeps waiting; the next prompt for the same APK holds it again.
  const holding = new Map<string, () => void>();
  const shown = new Map<string, number>();
  let failNextFocus = false;
  let blockedOnce = false;
  const nextPrompt = (apk: string) =>
    fx.prompts?.find((p) => p.holds === apk && !effects.released.includes(p.token));
  const dumpsOf = new Map<string, number>();
  const focusLine = () => {
    if (!front) return APP_FOCUS;
    const owner = front.owner ?? 'com.android.vending';
    const cls = front.activity ? `com.example.${front.activity}` : PROMPT_CLASS;
    return `  mCurrentFocus=Window{${front.token} u0 ${owner}/${cls}}\n`;
  };
  const close = (prompt: Prompt) => {
    if (front === prompt) front = undefined;
    effects.released.push(prompt.token);
    const resolve = holding.get(prompt.holds);
    if (!resolve) return;
    const next = nextPrompt(prompt.holds);
    if (next) front = next;
    else resolve();
  };
  const hitOf = (prompt: Prompt | undefined, x: number, y: number): Press['hit'] => {
    if (!prompt) return 'app';
    const c = LAYOUTS[prompt.layout ?? 'three'].find(
      ({ box }) => x >= box[0] && x < box[2] && y >= box[1] && y < box[3],
    );
    return c?.kind ?? 'other';
  };
  const press = (x: number, y: number, checked: boolean, token?: string) => {
    const prompt = front;
    const hit = hitOf(prompt, x, y);
    effects.presses.push({ token: token ?? prompt?.token ?? '', hit, checked });
    if (prompt && (hit === 'send' || (hit === 'decline' && !prompt.stays))) close(prompt);
  };
  const originalLease = process.env.QAREN_DEVICE_LEASE;
  const originalSerial = process.env.ANDROID_SERIAL;
  const originalExecFile = childProcess.execFile;
  process.env.QAREN_DEVICE_LEASE = 'test-check:0123456789abcdef';
  delete process.env.ANDROID_SERIAL;
  client._setAndroidRunnerStateForTest(null);
  client.consumePendingAndroidUpgradeNote();
  guard?._resetPlayProtectForTest?.();
  guard?._setPlayProtectTimingForTest({ pollMs: 20, settleMs: 10, decideMs: 400, closeMs: 200 });
  t.after(() => {
    if (originalLease === undefined) delete process.env.QAREN_DEVICE_LEASE;
    else process.env.QAREN_DEVICE_LEASE = originalLease;
    if (originalSerial !== undefined) process.env.ANDROID_SERIAL = originalSerial;
    t.mock.restoreAll();
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    guard?._resetPlayProtectForTest?.();
    guard?._setPlayProtectTimingForTest();
    client._setAndroidRunnerStateForTest(null);
    client.consumePendingAndroidUpgradeNote();
    clearActiveSession();
    for (const suffix of ['', '-wal', '-shm', '-journal'])
      rmSync(`${apkLock}${suffix}`, { recursive: true, force: true });
  });
  const execute = (() => {
    throw new Error('use the promisified subprocess boundary');
  }) as typeof childProcess.execFile;
  Object.defineProperty(execute, promisify.custom, {
    configurable: true,
    value: async (file: string, args: string[], options?: { signal?: AbortSignal }) => {
      if (file === join(runner, 'gradlew')) return { stdout: '', stderr: '' };
      assert.equal(file, 'adb');
      const joined = args.join(' ');
      commands.push(joined);
      if (args[0] === 'forward') return { stdout: '' };
      assert.deepEqual(
        args.slice(0, 2),
        ['-s', SERIAL],
        `every device command names the serial: ${joined}`,
      );
      const command = args.slice(2);
      const text = command.join(' ');
      if (command[0] === 'get-state') return { stdout: 'device\n' };
      // The runner's own port forward, after the installs.
      if (command[0] === 'forward') return { stdout: '' };
      if (text === 'shell pm list instrumentation') return { stdout: '' };
      // The runner-app replacement after a signature block.
      if (text.startsWith('shell am force-stop')) return { stdout: '' };
      if (text.startsWith('shell dumpsys activity processes'))
        return { stdout: 'ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n' };
      if (text.startsWith('shell pm list packages')) return { stdout: '' };
      if (command[0] === 'uninstall') return { stdout: 'Success\n' };
      if (text === `shell ${guard?.FOCUS_COMMAND ?? 'dumpsys window | grep -m1 mCurrentFocus'}`) {
        if (failNextFocus) {
          failNextFocus = false;
          throw Object.assign(new Error(`Command failed: adb ${joined}`), { code: 1, stdout: '' });
        }
        if (front?.installEndsOnFocusRead) holding.get(front.holds)?.();
        return { stdout: focusLine() };
      }
      const read = (prompt: Prompt): number => {
        effects.dumps++;
        const seen = (dumpsOf.get(prompt.token) ?? 0) + 1;
        dumpsOf.set(prompt.token, seen);
        const ends = prompt.installEndsDuringDumpAfterMs;
        if (ends !== undefined && performance.now() - (shown.get(prompt.token) ?? 0) >= ends)
          holding.get(prompt.holds)?.();
        return seen <= (prompt.animatingDumps ?? 0) ? seen * 7 : 0;
      };
      if (command[0] === 'exec-out' && /uiautomator dump/.test(text)) {
        if (!front) return { stdout: '' };
        const prompt = front;
        if (prompt.focusFailsAfterDump) failNextFocus = true;
        return { stdout: dumpXml(prompt, read(prompt)) };
      }
      const guarded =
        /^shell p\(\) \{ case .*\{([0-9a-f]+) .*bounds=\\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\\".*input tap /.exec(
          text,
        );
      if (guarded) {
        const [, token, l, t, r, b] = guarded;
        if (front?.closesBeforePress) close(front);
        if (front?.swapsBeforePress) {
          front.layout = front.swapsBeforePress;
          front.swapsBeforePress = undefined;
        }
        if (front?.pressErrors) {
          effects.pressErrors++;
          throw Object.assign(new Error(`Command failed: adb ${joined}`), {
            code: 1,
            stdout: '',
            stderr: 'error: closed',
          });
        }
        const focused =
          front !== undefined && front.token === token && !front.owner && !front.activity;
        if (!focused) return { stdout: 'qaren-press=moved\n' };
        // The device reads the window again and needs one decline label exactly where it was.
        const boxes = declineBoxes(front!, read(front!));
        const same = (box: Box) => box.join() === [l, t, r, b].join();
        if (boxes.length !== 1 || !same(boxes[0])) return { stdout: 'qaren-press=moved\n' };
        if (front!.pressRefused) {
          effects.presses.push({ token, hit: 'decline', checked: true });
          return { stdout: 'qaren-press=255\n' };
        }
        // The device taps the centre of the label it found.
        press(Math.floor((+l + +r) / 2), Math.floor((+t + +b) / 2), true, token);
        return { stdout: 'qaren-press=0\n' };
      }
      // A press with no check on the device of what is in front lands on whatever is there.
      const raw =
        /^shell input tap \$\(\( \((\d+) \+ (\d+)\) \/ 2 \)\) \$\(\( \((\d+) \+ (\d+)\) \/ 2 \)\)/.exec(
          text,
        );
      if (raw) {
        if (front?.closesBeforePress) close(front);
        const [l, r, t, b] = raw.slice(1).map(Number);
        press(Math.floor((l + r) / 2), Math.floor((t + b) / 2), false);
        return { stdout: 'qaren-press=0\n' };
      }
      if (command[0] === 'install') {
        const apk = command[2] === appApk ? 'app' : 'test';
        effects.installs.push(apk);
        if (fx.blockFirstInstall && !blockedOnce) {
          blockedOnce = true;
          throw Object.assign(
            new Error(
              `Command failed: adb ${joined}\nadb: failed to install: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match newer version; ignoring!]\n`,
            ),
            { code: 1, stdout: 'Performing Streamed Install\n', stderr: 'adb: failed to install' },
          );
        }
        const prompt = nextPrompt(apk);
        if (!prompt) return { stdout: 'Performing Streamed Install\nSuccess\n' };
        front = prompt;
        shown.set(prompt.token, performance.now());
        // Android holds the install until the prompt is answered.
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            holding.delete(apk);
            reject(
              Object.assign(new Error(`Command failed: adb ${joined}`), {
                killed: true,
                signal: 'SIGTERM',
                code: null,
                stdout: 'Performing Streamed Install\n',
                stderr: '',
              }),
            );
          }, HOLD_MS);
          const finish = () => {
            clearTimeout(timer);
            holding.delete(apk);
            resolve({ stdout: 'Performing Streamed Install\nSuccess\n' });
          };
          holding.set(apk, finish);
          if (prompt.installEndsAfterMs !== undefined)
            setTimeout(finish, prompt.installEndsAfterMs);
          options?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              holding.delete(apk);
              effects.aborted.push(apk);
              reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
            },
            { once: true },
          );
        });
      }
      assert.fail(`unexpected adb command: ${joined}`);
    },
  });
  childProcess.execFile = execute;
  t.mock.method(childProcess, 'spawn', () => {
    throw new Error('instrumentation launch reached');
  });
  syncBuiltinESMExports();
  return { commands, effects };
}

const LAUNCHED = /instrumentation launch reached/;
const REFUSAL =
  /^ANDROID_PLAY_PROTECT_PROMPT: a Google Play Protect prompt to send an app for a security check was in front while QaReN prepared its device runner/;

function pureDomain() {
  assert.ok(domain, 'the Play Protect prompt domain module is missing');
  return domain;
}

// --- Pure rules --------------------------------------------------------------------------------

test('AI-784 P1: the focus line names a Play Protect prompt only for the Play Store and its prompt activity', () => {
  const d = pureDomain();
  const prompt = d.parseFocusedWindow(
    `  mCurrentFocus=Window{4621bf5 u0 com.android.vending/${PROMPT_CLASS}}\n`,
  );
  assert.deepEqual(prompt, {
    state: 'window',
    token: '4621bf5',
    packageName: 'com.android.vending',
    activity: 'PlayProtectDialogsActivity',
  });
  assert.equal(d.isPlayProtectPrompt(prompt), true);
  assert.equal(d.isPlayProtectPrompt(d.parseFocusedWindow(APP_FOCUS)), false);
  // A same-named activity in another package is not the prompt.
  assert.equal(
    d.isPlayProtectPrompt(
      d.parseFocusedWindow(
        'mCurrentFocus=Window{1 u0 dev.qaren.fixture/.PlayProtectDialogsActivity}',
      ),
    ),
    false,
  );
  // Another Play Store screen is not the prompt.
  assert.equal(
    d.isPlayProtectPrompt(
      d.parseFocusedWindow(
        'mCurrentFocus=Window{2 u0 com.android.vending/com.android.vending.AssetBrowserActivity}',
      ),
    ),
    false,
  );
  assert.deepEqual(d.parseFocusedWindow('  mCurrentFocus=null\n'), { state: 'none' });
  assert.deepEqual(
    d.parseFocusedWindow('mCurrentFocus=Window{3 u0 Application Not Responding: com.example}'),
    { state: 'window', token: '3', notResponding: 'com.example' },
  );
  assert.deepEqual(d.parseFocusedWindow('garbage'), { state: 'unreadable' });
});

test('AI-784 P2: "Don\'t send" is pressed at its own centre in every known layout, never a send control', () => {
  const d = pureDomain();
  for (const [layout, expected] of [
    ['three', { x: 359, y: 1236, label: { left: 78, top: 1184, right: 641, bottom: 1289 } }],
    ['two', { x: 218, y: 1236, label: { left: 78, top: 1184, right: 359, bottom: 1289 } }],
    ['compose', { x: 359, y: 1236, label: { left: 78, top: 1184, right: 641, bottom: 1289 } }],
  ] as const) {
    const decision = d.declineTarget(d.parseUiDump(dumpXml({ token: '1', holds: 'app', layout })));
    assert.deepEqual(decision, { kind: 'press', ...expected }, layout);
  }
});

test('AI-784 P3: QaReN presses nothing unless the prompt is proven to be the send-for-a-check prompt', () => {
  const d = pureDomain();
  const decide = (prompt: Prompt) => d.declineTarget(d.parseUiDump(dumpXml(prompt)));
  // Another language: no known decline label.
  assert.deepEqual(decide({ token: '1', holds: 'app', layout: 'german' }), {
    kind: 'unproven',
    reason: 'no-decline',
  });
  // Another Play Protect dialog (blocked app): nothing to decline, and "Install anyway" is never pressed.
  assert.deepEqual(decide({ token: '1', holds: 'app', layout: 'blocked' }), {
    kind: 'unproven',
    reason: 'no-decline',
  });
  // The same buttons drawn by another package.
  assert.deepEqual(decide({ token: '1', holds: 'app', owner: 'dev.qaren.fixture' }), {
    kind: 'unproven',
    reason: 'not-play-store',
  });
  // A decline with no send control beside it is not this prompt.
  const lone = dumpXml({ token: '1', holds: 'app' }).replace(
    /text="(Always send unknown apps|Send this time)"/g,
    'text="Details"',
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(lone)), { kind: 'unproven', reason: 'no-send' });
  // Two declines: ambiguous.
  const twice = dumpXml({ token: '1', holds: 'app' }).replace(
    'text="Send this time"',
    'text="Don&apos;t send"',
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(twice)), {
    kind: 'unproven',
    reason: 'ambiguous-decline',
  });
  // A send control under the press point.
  // The label sits outside its control, so its centre would press something else.
  const astray = dumpXml({ token: '1', holds: 'app', layout: 'compose' }).replace(
    `${attrs('Don’t send', [78, 1184, 641, 1289], false, 'android.widget.TextView', 'com.android.vending')}`,
    `${attrs('Don’t send', [78, 1300, 641, 1400], false, 'android.widget.TextView', 'com.android.vending')}`,
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(astray)), {
    kind: 'unproven',
    reason: 'no-bounds',
  });
  // Coordinates past the safe integer range are not trusted either.
  const huge = dumpXml({ token: '1', holds: 'app' }).replace(
    'bounds="[78,1184][641,1289]"',
    'bounds="[78,1184][99999999999999999999,1289]"',
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(huge)), { kind: 'unproven', reason: 'no-bounds' });
  // Bounds that start off screen are not trusted.
  const offScreen = dumpXml({ token: '1', holds: 'app' }).replace(
    'bounds="[78,1184][641,1289]"',
    'bounds="[-20,1184][641,1289]"',
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(offScreen)), {
    kind: 'unproven',
    reason: 'no-bounds',
  });
  // A send control nested inside the decline control, under its centre.
  const nested = dumpXml({ token: '1', holds: 'app' }).replace(
    `${attrs("Don't send", [78, 1184, 641, 1289], true, 'android.widget.Button', 'com.android.vending')} />`,
    `${attrs("Don't send", [78, 1184, 641, 1289], true, 'android.widget.Button', 'com.android.vending')}><node index="0" ${attrs('Send', [300, 1200, 420, 1270], true, 'android.widget.Button', 'com.android.vending')} /></node>`,
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(nested)), {
    kind: 'unproven',
    reason: 'shared-point',
  });
  const shared = dumpXml({ token: '1', holds: 'app' }).replace(
    'bounds="[78,1074][641,1179]"',
    'bounds="[78,1074][641,1300]"',
  );
  assert.deepEqual(d.declineTarget(d.parseUiDump(shared)), {
    kind: 'unproven',
    reason: 'shared-point',
  });
  assert.deepEqual(d.declineTarget(d.parseUiDump('')), { kind: 'unproven', reason: 'unreadable' });
  assert.deepEqual(d.declineTarget(d.parseUiDump('<hierarchy><node')), {
    kind: 'unproven',
    reason: 'unreadable',
  });
});

test('AI-784 P4: the refusal text is value-free and names no app', () => {
  const d = pureDomain();
  for (const reason of ['unproven', 'not-closed', 'press-refused', 'repeated'] as const) {
    const error = new d.PlayProtectPromptError(reason);
    assert.match(error.message, REFUSAL);
    assert.equal(
      d.playProtectRefusalText(error.message)?.startsWith('a Google Play Protect prompt'),
      true,
    );
    assert.doesNotMatch(error.message, /com\.example|security check\?|Send app for/);
  }
  assert.equal(d.playProtectRefusalText('RUNNER_INSTALL_BLOCKED: x'), undefined);
});

// --- On the device ------------------------------------------------------------------------------

// What the core wrote to its log: closed words and numbers only, never a label or the prompt's text.
function captureLog(t: TestContext): string[] {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  });
  return lines;
}
const PROMPT_TEXT =
  /security check\?|Send this time|Always send unknown apps|Don.t send|Nicht senden/;

test('AI-784 D1: a prompt holding the runner install is answered "Don\'t send" once and the install completes', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'aa1', holds: 'app' }] });
  const log = captureLog(t);
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, [{ token: 'aa1', hit: 'decline', checked: true }]);
  assert.deepEqual(effects.installs, ['app', 'test']);
  assert.deepEqual(effects.aborted, []);
  const own = log.filter((l) => l.includes('play-protect:'));
  assert.deepEqual(
    own.map((l) => l.replace(/ms=\d+/, 'ms=N')),
    [
      'qaren-core: play-protect: pressed prompt=1 at=359,1236 during=install\n',
      'qaren-core: play-protect: declined prompt=1 ms=N\n',
    ],
  );
  assert.ok(!log.some((l) => PROMPT_TEXT.test(l)), 'no label or prompt text in the log');
});

test('AI-784 D2: one prompt per runner APK: each is answered once, in turn', async (t) => {
  const { effects } = harness(t, {
    prompts: [
      { token: 'aa1', holds: 'app' },
      { token: 'bb2', holds: 'test', layout: 'compose' },
    ],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(
    effects.presses.map((p) => [p.token, p.hit]),
    [
      ['aa1', 'decline'],
      ['bb2', 'decline'],
    ],
  );
});

test('AI-784 D3: a prompt already in front is answered before the runner installs', async (t) => {
  // The installs need no answer and finish at once, so only the look before them can find it.
  const { effects } = harness(t, { prompts: [{ token: 'cc3', holds: 'front' }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, [{ token: 'cc3', hit: 'decline', checked: true }]);
});

test('AI-784 D4: an unproven prompt is refused within the decision window, the install is stopped and nothing is pressed', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'dd4', holds: 'app', layout: 'german' }] });
  const started = performance.now();
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), { message: REFUSAL });
  assert.ok(
    performance.now() - started < HOLD_MS,
    'refused before the install would end on its own',
  );
  assert.deepEqual(effects.presses, []);
  assert.deepEqual(effects.aborted, ['app']);
  assert.deepEqual(effects.installs, ['app']);
});

test('AI-784 D4b: the refused prompt leaves only closed words in the log', async (t) => {
  harness(t, { prompts: [{ token: 'dd5', holds: 'app', layout: 'german' }] });
  const log = captureLog(t);
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), { message: REFUSAL });
  assert.deepEqual(
    log.filter((l) => l.includes('play-protect:')),
    ['qaren-core: play-protect: unproven reason=no-decline\n'],
  );
  assert.ok(!log.some((l) => PROMPT_TEXT.test(l)));
});

test('AI-784 D5: a prompt that stays after one "Don\'t send" is refused, never pressed again', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'ee5', holds: 'app', stays: true }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, REFUSAL);
    assert.match(err.message, /pressed "Don't send" once and the prompt stayed/);
    return true;
  });
  assert.equal(effects.presses.length, 1);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D6: the same-looking prompt of another package, or another activity, is never pressed', async (t) => {
  for (const prompt of [
    { token: 'ff6', holds: 'app' as const, owner: 'dev.qaren.fixture' },
    { token: 'ff7', holds: 'app' as const, activity: 'PlayProtectDialogsActivityTwin' },
  ]) {
    await t.test(prompt.owner ?? prompt.activity!, async (t) => {
      const { effects } = harness(t, { prompts: [prompt] });
      // Not QaReN's to answer: the install keeps waiting and ends on its own, as before.
      await assert.rejects(
        client.startAndroidRunner(SERIAL, 'com.example', 0),
        /APK install failed/,
      );
      assert.deepEqual(effects.presses, []);
      assert.equal(effects.dumps, 0);
    });
  }
});

test('AI-784 D7: with no prompt, nothing is read beyond the focus line and nothing is pressed', async (t) => {
  const { effects, commands } = harness(t);
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.equal(effects.dumps, 0);
  assert.deepEqual(effects.presses, []);
  assert.ok(
    commands.some((c) => c.includes('mCurrentFocus')),
    'the look before the installs ran',
  );
});

test('AI-784 D8: a prompt still animating is pressed only after two reads agree', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'aa8', holds: 'app', animatingDumps: 2 }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, [{ token: 'aa8', hit: 'decline', checked: true }]);
  assert.ok(effects.dumps >= 4, `dumps ${effects.dumps}`);
});

test('AI-784 D9: a prompt that closes before the press is not pressed and owes nothing', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'aa9', holds: 'app', closesBeforePress: true }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, []);
});

test('AI-784 D10: a press the device rejects is refused once', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'ab1', holds: 'app', pressRefused: true }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, /did not confirm QaReN's press/);
    return true;
  });
  assert.equal(effects.presses.length, 1);
});

test('AI-784 D11: at most four prompts are answered in one runner provisioning', async (t) => {
  const prompts: Prompt[] = [
    { token: 'c1', holds: 'front' },
    { token: 'c2', holds: 'app' },
    { token: 'c3', holds: 'app' },
    { token: 'c4', holds: 'app' },
    { token: 'c5', holds: 'test' },
  ];
  const { effects } = harness(t, { prompts });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, /more than 4 prompts came/);
    return true;
  });
  assert.equal(effects.presses.length, 4);
  assert.ok(effects.presses.every((p) => p.hit === 'decline'));
});

test('AI-784 D12: session-open names the prompt with its own code, not runner-down', async (t) => {
  harness(t, { prompts: [{ token: 'dd5', holds: 'app', layout: 'blocked' }] });
  const handler = createDeviceSnapshotHandler({
    launchAndroidApp: async () => {
      throw new Error('must not launch after an unanswered prompt');
    },
    reapAndroidRunner: async () => {},
  });
  const result = await handler({
    action: 'open',
    platform: 'android',
    deviceId: SERIAL,
    appId: 'com.example',
  });
  const body = JSON.parse(result.content[0]!.text) as {
    ok: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'ANDROID_PLAY_PROTECT_PROMPT');
  assert.match(body.error!, /^a Google Play Protect prompt to send an app for a security check/);
});

test('AI-784 D13: runAndroid names the prompt with its own code', async (t) => {
  harness(t, { prompts: [{ token: 'dd6', holds: 'app', layout: 'german' }] });
  const result = await client.runAndroid({
    command: 'snapshot',
    deviceId: SERIAL,
    bundleId: 'com.example',
  });
  const body = JSON.parse(result.content[0]!.text) as { code?: string };
  assert.equal(body.code, 'ANDROID_PLAY_PROTECT_PROMPT');
});

test('AI-784 D13b: the native wrapper names the prompt with its own code, not runner-down', async (t) => {
  const serialBefore = process.env.ANDROID_SERIAL;
  harness(t, { prompts: [{ token: 'dd8', holds: 'app', layout: 'german' }] });
  // No session is open: the wrapper takes the device from the environment, never `adb devices`.
  process.env.ANDROID_SERIAL = SERIAL;
  t.after(() => {
    if (serialBefore === undefined) delete process.env.ANDROID_SERIAL;
    else process.env.ANDROID_SERIAL = serialBefore;
  });
  const result = await runNative(['snapshot'], { platform: 'android' });
  const body = JSON.parse(result.content[0]!.text) as {
    ok: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'ANDROID_PLAY_PROTECT_PROMPT');
  assert.match(body.error!, /^a Google Play Protect prompt to send an app for a security check/);
});

test('AI-784 D14: cancellation while a prompt holds the install stays a cancellation', async (t) => {
  const controller = new AbortController();
  const { effects } = harness(t, { prompts: [{ token: 'ee7', holds: 'app', layout: 'german' }] });
  setTimeout(() => controller.abort(new RunCancelledError()), 60);
  await assert.rejects(
    withCancellation(controller.signal, () => client.startAndroidRunner(SERIAL, 'com.example', 0)),
    (err: Error) => {
      assert.ok(isAbort(err), `expected cancellation, got ${err.message}`);
      assert.doesNotMatch(err.message, /ANDROID_PLAY_PROTECT_PROMPT/);
      return true;
    },
  );
  assert.deepEqual(effects.presses, []);
});

test('AI-784 D15: a prompt QaReN cannot answer that holds no install is left in front, as before', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'f15', holds: 'front', layout: 'german' }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, []);
  assert.ok(effects.dumps > 0, 'QaReN looked at the prompt');
  assert.deepEqual(effects.aborted, []);
});

test('AI-784 D16: an install that finishes on its own while QaReN decides is not refused, and QaReN stops reading', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f16', holds: 'app', layout: 'german', installEndsAfterMs: 60 }],
  });
  guard?._setPlayProtectTimingForTest({ pollMs: 20, settleMs: 10, decideMs: 3000, closeMs: 200 });
  const started = performance.now();
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.ok(performance.now() - started < 1500, 'stopped reading once the install ended');
  assert.deepEqual(effects.presses, []);
  assert.deepEqual(effects.aborted, []);
});

test('AI-784 D17: a prompt pressed once before the install is never pressed again while it holds the install', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f17', holds: 'app', inFront: true, stays: true }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, /pressed "Don't send" once and the prompt stayed/);
    return true;
  });
  assert.equal(effects.presses.length, 1);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D18: a press adb cannot confirm is refused once and never sent again', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'f18', holds: 'app', pressErrors: true }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, /did not confirm QaReN's press/);
    assert.doesNotMatch(err.message, /APK install failed/);
    return true;
  });
  assert.equal(effects.pressErrors, 1);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D19: a prompt pressed in one runner start is not pressed again by a later start in the run', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'f19', holds: 'front', stays: true }] });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.equal(effects.presses.length, 1);
});

test('AI-784 D20: a prompt whose layout changes just before the press is not pressed', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f20', holds: 'app', swapsBeforePress: 'blocked' }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), { message: REFUSAL });
  assert.deepEqual(effects.presses, []);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D21: a prompt holding the reinstall after a runner-app replacement keeps its own refusal', async (t) => {
  harness(t, {
    blockFirstInstall: true,
    prompts: [{ token: 'f21', holds: 'app', layout: 'german' }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, REFUSAL);
    assert.doesNotMatch(err.message, /RUNNER_INSTALL_BLOCKED/);
    return true;
  });
});

test('AI-784 D22: an install that ends while QaReN reads the prompt is not pressed', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f22', holds: 'app', stays: true, installEndsDuringDumpAfterMs: 0 }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.deepEqual(effects.presses, []);
  assert.deepEqual(effects.aborted, []);
});

test('AI-784 D23: a refusal reached after the install ended on its own leaves the prompt instead', async (t) => {
  // Pressed once by the look and left; the same window then holds the install, which ends on its own
  // while QaReN reads the focus, just before QaReN would refuse "pressed once and it stayed".
  const { effects } = harness(t, {
    prompts: [
      { token: 'f23', holds: 'app', inFront: true, stays: true, installEndsOnFocusRead: true },
    ],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  assert.equal(effects.presses.length, 1);
  assert.deepEqual(effects.aborted, []);
});

// --- The device commands themselves, under a real shell ----------------------------------------

test('the focus command reads the live line, never the focus an earlier not-responding report saved', () => {
  assert.ok(guard, 'the Play Protect guard module is missing');
  const stuck = 'Window{6854d5d u0 Application Not Responding: com.example}';
  const saved = '  mCurrentFocus=Window{a1b2c3 u0 com.example/com.example.MainActivity}';
  const live = `  mCurrentFocus=${stuck}`;
  const full = ['WINDOW MANAGER LAST ANR (dumpsys window lastanr)', saved, live];
  // Which section holds the live line; the full dump prints the saved one before it on both.
  for (const [android, sections] of [
    ['10 to 14', { displays: ['  Display: mDisplayId=0', live], windows: ['  Window #0'] }],
    ['9 and older', { displays: ['  Display: mDisplayId=0'], windows: ['  Window #0', live] }],
    ['none focused', { displays: ['  mCurrentFocus=null'], windows: ['  Window #0'] }],
    ['no focus line', { displays: [], windows: [] }],
  ] as const) {
    const print = (lines: readonly string[]) =>
      lines.map((line) => `echo '${line}'`).join('; ') || ':';
    const read = childProcess.spawnSync(
      '/bin/sh',
      [
        '-c',
        `dumpsys() { case "$*" in "window displays") ${print(sections.displays)};; "window windows") ${print(sections.windows)};; *) ${print(full)};; esac; }; ${guard.FOCUS_COMMAND}`,
      ],
      { encoding: 'utf8' },
    );
    const focus = pureDomain().parseFocusedWindow(read.stdout);
    if (android === 'none focused' || android === 'no focus line') {
      assert.equal(read.status, android === 'none focused' ? 0 : 1);
      assert.notEqual(focus.state, 'window', android);
    } else {
      assert.equal(read.stdout.trim(), live.trim(), android);
      assert.equal(focus.state === 'window' && focus.notResponding, 'com.example', android);
    }
  }
});

test('AI-784 P5: the device-side press checks the window, the label and its place before it taps', async (t) => {
  assert.ok(guard, 'the Play Protect guard module is missing');
  const shim = mkdtempSync(join(tmpdir(), 'qaren-pp-shell-'));
  t.after(() => rmSync(shim, { recursive: true, force: true }));
  const write = (name: string, body: string) => {
    writeFileSync(join(shim, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  // The second focus read (after the device's dump) may show something else.
  write(
    'dumpsys',
    'n=$(cat "$QAREN_TEST_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$QAREN_TEST_COUNT"; if [ "$n" -ge 2 ] && [ -n "$QAREN_TEST_FOCUS2" ]; then printf "%s\\n" "$QAREN_TEST_FOCUS2"; else printf "%s\\n" "$QAREN_TEST_FOCUS"; fi',
  );
  write('uiautomator', '[ -s "$QAREN_TEST_XML" ] || exit 1; cp "$QAREN_TEST_XML" "$2"');
  write('input', 'echo "$*" >> "$QAREN_TEST_TAPS"; exit "${QAREN_TEST_INPUT_EXIT:-0}"');
  const xml = join(shim, 'prompt.xml');
  const taps = join(shim, 'taps.log');
  const dump = join(shim, 'device-dump.xml');
  const label = { left: 78, top: 1184, right: 641, bottom: 1289 };
  const count = join(shim, 'focus-reads');
  const run = (focus: string, prompt: string, inputExit = '0', focusAfterDump = '') => {
    writeFileSync(xml, prompt);
    rmSync(taps, { force: true });
    rmSync(count, { force: true });
    const out = childProcess.execFileSync(
      '/bin/sh',
      ['-c', guard!.pressCommand('aa1', label, dump)],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${shim}:${process.env.PATH}`,
          QAREN_TEST_FOCUS: focus,
          QAREN_TEST_XML: xml,
          QAREN_TEST_TAPS: taps,
          QAREN_TEST_INPUT_EXIT: inputExit,
          QAREN_TEST_COUNT: count,
          QAREN_TEST_FOCUS2: focusAfterDump,
        },
      },
    );
    const tapped = existsSync(taps) ? readFileSync(taps, 'utf8') : '';
    return { out: out.trim(), tapped: tapped.trim(), dumpLeft: existsSync(dump) };
  };
  const prompt = (token: string, owner = 'com.android.vending', cls = PROMPT_CLASS) =>
    `  mCurrentFocus=Window{${token} u0 ${owner}/${cls}}`;
  const three = dumpXml({ token: 'aa1', holds: 'app' });
  assert.deepEqual(run(prompt('aa1'), three), {
    out: 'qaren-press=0',
    tapped: 'tap 359 1236',
    dumpLeft: false,
  });
  // The curly apostrophe written as a character reference still counts.
  assert.equal(
    run(prompt('aa1'), three.replace('Don&apos;t send', 'Don&#8217;t send')).out,
    'qaren-press=0',
  );
  for (const [why, focus, body] of [
    ['another window token', prompt('bb2'), three],
    ['another package', prompt('aa1', 'dev.qaren.fixture'), three],
    [
      'another Play Store activity',
      prompt('aa1', 'com.android.vending', 'com.android.vending.AssetBrowserActivity'),
      three,
    ],
    ['the app in front', APP_FOCUS.trim(), three],
    [
      'the label moved',
      prompt('aa1'),
      dumpXml({ token: 'aa1', holds: 'app', animatingDumps: 1 }, 7),
    ],
    ['another dialog', prompt('aa1'), dumpXml({ token: 'aa1', holds: 'app', layout: 'blocked' })],
    [
      'two decline labels',
      prompt('aa1'),
      three.replace('text="Send this time"', 'text="Don&apos;t send"'),
    ],
    ['the dump failed and wrote no file', prompt('aa1'), ''],
  ] as const) {
    assert.deepEqual(
      run(focus, body),
      { out: 'qaren-press=moved', tapped: '', dumpLeft: false },
      why,
    );
  }
  assert.deepEqual(run(prompt('aa1'), three, '1'), {
    out: 'qaren-press=1',
    tapped: 'tap 359 1236',
    dumpLeft: false,
  });
  // The prompt left focus while the device read it again: no tap.
  assert.deepEqual(run(prompt('aa1'), three, '0', APP_FOCUS.trim()), {
    out: 'qaren-press=moved',
    tapped: '',
    dumpLeft: false,
  });
  assert.throws(() => guard!.pressCommand('aa1; reboot', label), /invalid/);
  assert.throws(
    () => guard!.pressCommand('aa1', { left: 10, top: 10, right: 10, bottom: 20 }),
    /invalid/,
  );
});

test('AI-784 D24: one window seen by several runner starts counts once against the bound', async (t) => {
  harness(t, { prompts: [{ token: 'f24', holds: 'front', layout: 'german' }] });
  const log = captureLog(t);
  for (let start = 0; start < 6; start++)
    await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), LAUNCHED);
  const left = log.filter((l) => l.includes('left prompt'));
  assert.equal(left.length, 6);
  assert.ok(
    left.every((l) => l.includes('reason=unproven')),
    left.join(''),
  );
});

test('AI-784 D25: a press the device did not confirm keeps that reason when the window holds the install', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f25', holds: 'app', inFront: true, pressRefused: true }],
  });
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), (err: Error) => {
    assert.match(err.message, /did not confirm QaReN's press/);
    return true;
  });
  assert.equal(effects.presses.length, 1);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D26: a focus read that fails after reading the prompt does not restart the decision window', async (t) => {
  const { effects } = harness(t, {
    prompts: [{ token: 'f26', holds: 'app', layout: 'german', focusFailsAfterDump: true }],
  });
  const log = captureLog(t);
  await assert.rejects(client.startAndroidRunner(SERIAL, 'com.example', 0), { message: REFUSAL });
  assert.ok(
    log.includes('qaren-core: play-protect: unproven reason=focus-unreadable\n'),
    log.join(''),
  );
  assert.deepEqual(effects.presses, []);
  assert.deepEqual(effects.aborted, ['app']);
});

test('AI-784 D27: a named mock walk whose app is gone presses nothing on a prompt it finds', async (t) => {
  const { effects } = harness(t, { prompts: [{ token: 'aa1', holds: 'front' }] });
  const world = Object.assign(mockWorld(), { alive: false });
  await assert.rejects(
    inMock(() => client.startAndroidRunner(SERIAL, 'com.example', 0), world),
    { code: 'MOCK_SCENARIO_LOST' },
  );
  assert.deepEqual([effects.presses, effects.dumps], [[], 1]);
});
