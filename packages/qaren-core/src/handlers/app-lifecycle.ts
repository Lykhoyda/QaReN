import { execFile as execFileCb, isAbort } from '../domain/cancellation.js';
import { classifyExecError } from '../domain/maestro-step-parser.js';
import { promisify } from 'node:util';

// Safe by construction: argv arrays only, never shell strings.
// Shared lifecycle ops extracted from startup-replay.ts so device_reset_state
// can report per-step status (terminate vs launch) instead of one combined call.
const execFile = promisify(execFileCb);

const TERMINATE_TIMEOUT_MS = 10_000;
const LAUNCH_TIMEOUT_MS = 15_000;
const LINK_COMMAND_TIMEOUT_MS = 10_000;
// The CLI's own dev-client launch bound; a loaded host can take longer than 15 s to relaunch.
const DEV_CLIENT_LAUNCH_TIMEOUT_MS = 60_000;
const IOS_UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const ANDROID_SERIAL_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveIosLifecycleTarget(deviceId?: string): string {
  if (deviceId === undefined) return 'booted';
  if (!IOS_UDID_RE.test(deviceId)) {
    throw new Error('iOS lifecycle deviceId must be an exact simulator UDID');
  }
  return deviceId;
}

// Exported pure helpers so the iOS lifecycle argv shape is regression-testable
// without spawning simctl — same contract buildAndroidLaunchArgv provides.
export function buildIosLaunchArgv(bundleId: string, deviceId?: string): string[] {
  if (typeof bundleId !== 'string' || bundleId.length === 0) {
    throw new Error('buildIosLaunchArgv: bundleId is required');
  }
  return ['simctl', 'launch', resolveIosLifecycleTarget(deviceId), bundleId];
}

export interface MockLaunchArgs {
  name: string;
  nonce: string;
}

export function buildIosRelaunchArgv(
  bundleId: string,
  deviceId: string,
  initialUrl: string,
  mockScenario?: MockLaunchArgs,
): string[] {
  const argv = [
    'simctl',
    'launch',
    '--terminate-running-process',
    resolveIosLifecycleTarget(deviceId),
    bundleId,
    '--initialUrl',
    initialUrl,
  ];
  if (mockScenario) {
    argv.push('--qaren-mock-scenario', mockScenario.name, '--qaren-mock-nonce', mockScenario.nonce);
  }
  return argv;
}

// Terminates and relaunches the dev client on the exact simulator, pointed at its Metro.
export async function relaunchIosDevClient(
  bundleId: string,
  deviceId: string,
  initialUrl: string,
  mockScenario?: MockLaunchArgs,
  exec: typeof execFile = execFile,
): Promise<void> {
  try {
    await exec('xcrun', buildIosRelaunchArgv(bundleId, deviceId, initialUrl, mockScenario), {
      timeout: DEV_CLIENT_LAUNCH_TIMEOUT_MS,
      encoding: 'utf8',
    });
  } catch (error) {
    if (isAbort(error)) throw error;
    if (mockScenario) {
      throw new Error(
        classifyExecError(error).timedOut
          ? 'the mock dev-client relaunch command timed out'
          : 'the mock dev-client relaunch command failed',
      );
    }
    throw error;
  }
}

export function buildIosTerminateArgv(bundleId: string, deviceId?: string): string[] {
  if (typeof bundleId !== 'string' || bundleId.length === 0) {
    throw new Error('buildIosTerminateArgv: bundleId is required');
  }
  return ['simctl', 'terminate', resolveIosLifecycleTarget(deviceId), bundleId];
}

export function resolveAndroidLifecycleTarget(deviceId?: string): string[] {
  if (deviceId === undefined) return [];
  if (!ANDROID_SERIAL_RE.test(deviceId)) {
    throw new Error('Android lifecycle deviceId must be an exact adb serial');
  }
  return ['-s', deviceId];
}

/**
 * Force-stop the app. Idempotent on both platforms — exits 0 even if the app
 * wasn't running. iOS: `xcrun simctl terminate <exact-udid|booted> <bundleId>`;
 * callers with an active session pass its exact UDID. Android:
 * `adb [-s <serial>] shell am force-stop <bundleId>`. Errors are propagated so callers can
 * decide whether to abort or continue (a hung adb is more interesting than
 * an iOS app that wasn't running).
 */
export async function terminateApp(
  bundleId: string,
  platform: 'ios' | 'android',
  deviceId?: string,
): Promise<void> {
  if (platform === 'ios') {
    await execFile('xcrun', buildIosTerminateArgv(bundleId, deviceId), {
      timeout: TERMINATE_TIMEOUT_MS,
      encoding: 'utf8',
    });
  } else {
    await execFile(
      'adb',
      [...resolveAndroidLifecycleTarget(deviceId), 'shell', 'am', 'force-stop', bundleId],
      {
        timeout: TERMINATE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
  }
}

// The CLI's dev-client deep link for this run's Metro (cli/adapters/devclient.rs:14-21), and nothing else.
export function isAndroidDevClientLaunchUrl(url: unknown, metroPort: number): url is string {
  if (typeof url !== 'string') return false;
  const scheme = url.slice(0, Math.max(0, url.indexOf('://')));
  return (
    /^[A-Za-z][A-Za-z0-9+.-]{0,127}$/.test(scheme) &&
    url ===
      `${scheme}://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${metroPort}%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1`
  );
}

// The CLI's own Android launch (cli/adapters/android.rs:865-903); the app id, serial and URL are checked before any command.
export function buildAndroidDevClientStartArgv(
  appId: string,
  serial: string,
  url: string,
  mockScenario?: MockLaunchArgs,
): string[] {
  if (!/^[A-Za-z0-9._]+$/.test(appId))
    throw new Error('the dev-client start needs an exact Android app id');
  if (url.includes("'")) throw new Error('the dev-client start needs a launch URL without a quote');
  const argv = [
    ...resolveAndroidLifecycleTarget(serial),
    'shell',
    'am',
    'start',
    '-a',
    'android.intent.action.VIEW',
    '--ez',
    'EXDevMenuDisableAutoLaunch',
    'true',
    '-d',
    `'${url}'`,
  ];
  if (mockScenario) {
    argv.push(
      '--es',
      'qaren.mock.scenario',
      mockScenario.name,
      '--es',
      'qaren.mock.nonce',
      mockScenario.nonce,
    );
  }
  argv.push(appId);
  return argv;
}

// Sent once: a command that outlives its limit is reported as timed out and never sent again.
export async function startAndroidDevClient(
  appId: string,
  serial: string,
  url: string,
  mockScenario?: MockLaunchArgs,
  exec: typeof execFile = execFile,
): Promise<'sent' | 'timed_out'> {
  const argv = buildAndroidDevClientStartArgv(appId, serial, url, mockScenario);
  try {
    await exec('adb', argv, { timeout: DEV_CLIENT_LAUNCH_TIMEOUT_MS, encoding: 'utf8' });
    return 'sent';
  } catch (error) {
    if (isAbort(error)) throw error;
    // A deadline, not an output overflow, which also kills the child.
    if (classifyExecError(error).timedOut) return 'timed_out';
    if (mockScenario) throw new Error('the mock dev-client start command failed');
    throw error;
  }
}

export function buildIosOpenLinkArgv(deviceId: string, url: string): string[] {
  return ['simctl', 'openurl', resolveIosLifecycleTarget(deviceId), url];
}

// No BROWSABLE category: the development launcher of some Expo SDKs crashes on it. The link stands in single
// quotes because adb joins its arguments into one line for the device's own shell.
export function buildAndroidOpenLinkArgv(appId: string, serial: string, url: string): string[] {
  return [
    ...resolveAndroidLifecycleTarget(serial),
    'shell',
    'am',
    'start',
    '-W',
    '-a',
    'android.intent.action.VIEW',
    '-d',
    deviceQuoted(url),
    '-p',
    androidAppId(appId),
  ];
}

// Asks with BROWSABLE, which the send leaves out: a link no browser could open is not one the app offers.
export function buildAndroidResolveLinkArgv(appId: string, serial: string, link: string): string[] {
  return [
    ...resolveAndroidLifecycleTarget(serial),
    'shell',
    'cmd',
    'package',
    'resolve-activity',
    '-a',
    'android.intent.action.VIEW',
    '-c',
    'android.intent.category.BROWSABLE',
    '-d',
    deviceQuoted(link),
    '-p',
    androidAppId(appId),
  ];
}

function deviceQuoted(url: string): string {
  if (url.includes("'")) throw new Error('the link command needs a link without a single quote');
  return `'${url}'`;
}

function androidAppId(appId: string): string {
  if (!/^[A-Za-z0-9._]+$/.test(appId))
    throw new Error('the link command needs an exact Android app id');
  return appId;
}

export type LinkCommand = (
  file: string,
  args: string[],
  options: { timeout: number; encoding: 'utf8' },
) => Promise<{ stdout: string; stderr: string }>;

// Sent once. A failure is one fixed word: the command, its output and its error can hold the whole link.
export async function sendLink(
  app: { platform: 'ios' | 'android'; appId: string; deviceId: string },
  url: string,
  run: LinkCommand = execFile,
): Promise<'sent' | 'failed'> {
  const ios = app.platform === 'ios';
  const args = ios
    ? buildIosOpenLinkArgv(app.deviceId, url)
    : buildAndroidOpenLinkArgv(app.appId, app.deviceId, url);
  try {
    const { stdout, stderr } = await run(ios ? 'xcrun' : 'adb', args, {
      timeout: LINK_COMMAND_TIMEOUT_MS,
      encoding: 'utf8',
    });
    // Older Android versions end `am start` with exit code 0 although nothing was started.
    return /^Error(?: type \d+)?:?/m.test(`${stdout}\n${stderr}`) ? 'failed' : 'sent';
  } catch (error) {
    if (isAbort(error)) throw error;
    return 'failed';
  }
}

/**
 * CDP-004: build a package-scoped Android launch argv for `adb`.
 *
 * Why `-p` (not a bare trailing bundleId): the bare form was parsed by
 * `am start` as an intent URI, which let unrelated packages match the
 * implicit MAIN/LAUNCHER resolution. `-p <package>` restricts intent
 * resolution to the requested package. `-W` waits for launch so failures
 * surface as non-zero exits instead of being silently lost.
 *
 * Exported as a pure helper so the argv shape can be regression-tested
 * without spawning adb.
 */
export function buildAndroidLaunchArgv(bundleId: string, deviceId?: string): string[] {
  if (typeof bundleId !== 'string' || bundleId.length === 0) {
    throw new Error('buildAndroidLaunchArgv: bundleId is required');
  }
  return [
    ...resolveAndroidLifecycleTarget(deviceId),
    'shell',
    'am',
    'start',
    '-W',
    '-a',
    'android.intent.action.MAIN',
    '-c',
    'android.intent.category.LAUNCHER',
    '-p',
    bundleId,
  ];
}

/**
 * Launch the app. iOS: `xcrun simctl launch <exact-udid|booted> <bundleId>`;
 * active-session callers use the exact UDID. Android: the MAIN/LAUNCHER intent
 * scoped to the package via `-p` (CDP-004).
 * Throws on failure.
 */
export async function launchApp(
  bundleId: string,
  platform: 'ios' | 'android',
  deviceId?: string,
): Promise<void> {
  if (platform === 'ios') {
    await execFile('xcrun', buildIosLaunchArgv(bundleId, deviceId), {
      timeout: LAUNCH_TIMEOUT_MS,
      encoding: 'utf8',
    });
  } else {
    await execFile('adb', buildAndroidLaunchArgv(bundleId, deviceId), {
      timeout: LAUNCH_TIMEOUT_MS,
      encoding: 'utf8',
    });
  }
}
