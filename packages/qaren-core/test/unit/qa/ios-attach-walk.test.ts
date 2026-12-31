// The whole core attaching to an iOS app on a stand-in simulator. The app is a real process, `xcrun` a script that
// lists and starts it, `ps` one that shows no other automation driver until the test starts one, and Metro lists no
// page unless the test asks for one. An iOS walk has nothing to ask of Android, so every walk here must leave adb alone.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { HELD_APP, appFolder } from '../../helpers/app-folder.ts';
import { refusesAnotherFolder, standIn } from '../../helpers/stand-in.ts';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import type { Envelope, Refusal, WireRequest } from '../../../dist/qa/wire.js';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const APP = 'com.example.synthetic';
const UDID = '5A4DB0C5-0000-4000-8000-00000000F4CE';

function standIns(dir: string) {
  const pidFile = join(dir, 'app.pid');
  const launches = join(dir, 'launches');
  const read = join(dir, 'read');
  const simulatorReads = join(dir, 'simulator-reads');
  const adbCalls = join(dir, 'adb-calls');
  const pidPart = `${pidFile}.partial`;
  standIn(
    join(dir, 'xcrun'),
    [read, launches, pidPart, simulatorReads],
    `case "$*" in
  *" launchctl list")
    pid=$(cat "${pidFile}")
    printf 'PID\\tStatus\\tLabel\\n'
    if kill -0 "$pid" 2>/dev/null; then printf '%s\\t0\\tUIKitApplication:${APP}[f00d][rb-legacy]\\n' "$pid"; fi
    : > "${read}" ;;
  "simctl launch "*)
    echo "$*" >> "${launches}"
    sleep 60 >/dev/null 2>&1 &
    echo $! > "${pidPart}"
    mv "${pidPart}" "${pidFile}" ;;
  "simctl list devices booted -j")
    echo read >> "${simulatorReads}"
    exit 1 ;;
  *) exit 1 ;;
esac`,
  );
  const driver = join(dir, 'driver');
  standIn(
    join(dir, 'ps'),
    [],
    `[ "$1" = axww ] || exec /bin/ps "$@"
echo "501 /sbin/launchd_sim"
if [ -e "${driver}" ]; then echo "502 /opt/maestro/bin/maestro --device ${UDID} test flow.yaml"; fi`,
  );
  // A walk that gets as far as the runner must not start a real one.
  standIn(join(dir, 'xcodebuild'), [], 'exit 1');
  // An attached Android phone that has the same app.
  standIn(join(dir, 'adb'), [adbCalls], `echo "$*" >> "${adbCalls}"\necho 'package:${APP}'`);
  return { pidFile, launches, read, simulatorReads, adbCalls, driver };
}

async function walk(
  t: TestContext,
  // `answers`: the page also takes a debugger connection. `answers a restart`: it leaves each one open and unanswered
  // until the app has been started again. Otherwise Metro closes each one.
  {
    kept = false,
    page,
    deviceName = 'Sandbox iPhone',
    attachBudgetMs = 50_000,
  }: {
    kept?: boolean;
    page?: 'listed' | 'answers' | 'answers a restart';
    deviceName?: string;
    attachBudgetMs?: number;
  } = {},
  mockScenario?: WireRequest['mockScenario'],
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'qaren-app-end-')));
  const { pidFile, launches, read, simulatorReads, adbCalls, driver } = standIns(dir);
  const app = spawn('sleep', ['60'], { stdio: 'ignore' });
  await writeFile(pidFile, String(app.pid));
  const appPid = (): number => Number(readFileSync(pidFile, 'utf8'));

  const metro = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(request.url === '/json/list' ? JSON.stringify(page ? [listed()] : []) : '{}');
  });
  let connections = 0;
  const debuggers = new WebSocketServer({ noServer: true });
  metro.on('upgrade', (request, socket, head) => {
    connections++;
    if (page === 'answers a restart') {
      if (!existsSync(launches)) return void t.after(() => socket.destroy());
    } else if (page !== 'answers') return void socket.destroy();
    debuggers.handleUpgrade(request, socket, head, (client) =>
      client.on('message', (data) => {
        const { id, params } = JSON.parse(String(data));
        // The development check asks for a word; every other question here is answered yes.
        const value = params?.expression?.startsWith('typeof __DEV__') ? 'true' : true;
        client.send(JSON.stringify({ id, result: { result: { type: typeof value, value } } }));
      }),
    );
  });
  metro.listen(0, '127.0.0.1');
  await once(metro, 'listening');
  const { port } = metro.address() as AddressInfo;
  const listed = () => ({
    id: 'page-1',
    title: `${APP} (${deviceName})`,
    appId: APP,
    deviceName,
    description: 'React Native Bridgeless [C++ connection]',
    vm: 'Hermes',
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page-1`,
    reactNative: { logicalDeviceId: 'device-1', capabilities: { prefersFuseboxFrontend: true } },
  });
  const counted = join(dir, 'metro.bundle-registrations');
  await writeFile(counted, '0\n');

  const plan = '1. Tap "synthetic-button"\n';
  const runId = 'synthetic-app-end';
  const lease = `${runId}:0123456789abcdef0123456789abcdef`;
  const request: WireRequest = {
    runId,
    t0: Date.now(),
    walkBudgetMs: 60_000,
    attachBudgetMs,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: APP,
    appRoot: appFolder(HELD_APP),
    runDir: dir,
    lease,
    target: {
      deviceId: UDID,
      deviceName,
      metroPort: port,
      metroUrlForDevice: `http://127.0.0.1:${port}`,
      worktree: root,
      metroBundleRequests: {
        path: join(dir, 'metro.bundle-requests'),
        atLaunch: 0,
        registeredPath: counted,
        registeredAtLaunch: 0,
      },
    },
    ...(kept ? { continued: { pid: app.pid! } } : {}),
    ...(mockScenario ? { appSource: 'mock' as const, mockScenario } : {}),
  };
  const child = spawn(process.execPath, [join(root, 'packages/qaren-core/dist/qa/walk.js')], {
    cwd: root,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, QAREN_DEVICE_LEASE: lease },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let log = '';
  child.stdout.on('data', (bytes) => (stdout += bytes));
  child.stderr.on('data', (bytes) => (log += bytes));
  let over = false;
  const closed = once(child, 'close').finally(() => (over = true));
  // Stops with the test: a wait that outlived the test's timeout would keep the whole test run from ending.
  // Stops with the walk too, whose log then says why it ended.
  const until = async (seen: () => boolean): Promise<void> => {
    while (!seen()) {
      assert.equal(over, false, `the walk has ended:\n${log}${stdout}`);
      await delay(100, undefined, { signal: t.signal });
    }
  };
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    app.kill('SIGKILL');
    try {
      process.kill(appPid(), 'SIGKILL');
    } catch {
      // The test ended it already.
    }
    metro.closeAllConnections();
    metro.close();
    const asked = existsSync(adbCalls) ? readFileSync(adbCalls, 'utf8') : '';
    await rm(dir, { recursive: true });
    assert.equal(asked, '', 'the iOS walk asked adb');
  });
  child.stdin.end(
    `${JSON.stringify({ v: 1, runId, seq: 1, type: 'request', payload: request })}\n`,
  );
  return {
    appPid,
    until,
    async end(): Promise<number> {
      // An end before the watch has read the process is noted without its process ID.
      await until(() => existsSync(read));
      app.kill('SIGKILL');
      return Date.now();
    },
    cancel: () => child.kill('SIGTERM'),
    startDriver: () => writeFile(driver, ''),
    log: () => log,
    connections: () => connections,
    simulatorReads: () =>
      existsSync(simulatorReads) ? readFileSync(simulatorReads, 'utf8').split('\n').length - 1 : 0,
    // Renamed into place, as the CLI does: the core gives up the hold on a count it cannot read.
    async registered(count: number): Promise<void> {
      await writeFile(`${counted}.partial`, `${count}\n`);
      await rename(`${counted}.partial`, counted);
    },
    launched: () => existsSync(launches),
    launches: () => (existsSync(launches) ? readFileSync(launches, 'utf8').trim().split('\n') : []),
    async result() {
      const [exit] = await closed;
      assert.equal(exit, 4, log);
      const result = stdout
        .trim()
        .split('\n')
        .map((line): Envelope<Refusal> => JSON.parse(line))
        .find((message) => message.type === 'result')?.payload;
      assert.ok(result, log);
      return { result, log };
    },
  };
}

test(
  'the walk starts an ended app once, says so on its result, and refuses its second end',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t);
    const firstPid = run.appPid();
    const endedAt = await run.end();
    await run.until(run.launched);
    await delay(1_500);
    const secondEnd = Date.now();
    process.kill(run.appPid(), 'SIGKILL');
    const { result, log } = await run.result();
    assert.ok(Date.now() - secondEnd <= 10_000);
    assert.equal(result.code, 'CDP_NOT_CONNECTED');
    assert.equal(result.admission?.inner, 'app_process_ended');
    assert.equal(result.admission?.liveness, 'dead');
    assert.equal('attachRestart' in result.admission!, false);
    assert.equal(result.attachRestart?.by, 'relaunch');
    assert.equal(result.attachRestart.pid, firstPid);
    const noted = result.attachRestart.endedAtMs - endedAt;
    assert.ok(noted >= 0 && noted <= 2_000, `noted ${noted} ms after the end`);
    assert.deepEqual(run.launches().length, 1);
    assert.match(run.launches()[0], /^simctl launch --terminate-running-process \S+ com\.example/);
    assert.equal(log.match(/ios start: the app's process ended at \d+ ms/g)?.length, 2);
    assert.match(log, /ios start: restart sent at \d+ ms/);
  },
);

test(
  'a refusal for another reason still says that the walk started the app again',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t, { page: 'answers' });
    await run.end();
    await run.until(() => run.log().includes('ios start: restart sent'));
    // The driver check before the restart answers for the next 5 s too.
    await delay(5_500);
    await run.startDriver();
    await run.registered(1);
    const { result } = await run.result();
    assert.equal(result.code, 'BUSY_FOREIGN_FLOW');
    assert.equal(result.attachRestart?.by, 'relaunch');
  },
);

test(
  'a cancelled walk still says that it started the app again',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t);
    await run.end();
    await run.until(() => run.log().includes('ios start: restart sent'));
    run.cancel();
    const { result } = await run.result();
    assert.equal(result.code, 'RUN_CANCELLED');
    assert.equal(result.attachRestart?.by, 'relaunch');
  },
);

test('an ended mocked app starts again in its scenario', { timeout: 40_000 }, async (t) => {
  const nonce = '0'.repeat(32);
  const run = await walk(t, {}, { v: 1, name: 'one', nonce });
  await run.end();
  await run.until(() => run.log().includes('ios start: restart sent'));
  run.cancel();
  const { result, log } = await run.result();
  assert.equal(result.attachRestart?.by, 'relaunch');
  assert.match(run.launches().join(), /^[^,]+ --qaren-mock-scenario one --qaren-mock-nonce 0{32}$/);
  assert.equal(`${JSON.stringify(result)}${log}`.includes(nonce), false, 'the nonce leaks');
});

test('the walk never starts a kept app again', { timeout: 40_000 }, async (t) => {
  const run = await walk(t, { kept: true });
  const endedAt = await run.end();
  const { result } = await run.result();
  assert.ok(Date.now() - endedAt <= 10_000);
  assert.equal(result.admission?.inner, 'app_process_ended');
  assert.equal(result.attachRestart, undefined);
  assert.deepEqual(run.launches(), []);
  assert.match(result.message, /an earlier run left running .* QaReN does not relaunch it$/);
});

test(
  'the walk connects to each start of the app only once Metro counts that bundle as run',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t, { page: 'listed' });
    const holds = (): number => run.log().split('ios start: holding the debugger').length - 1;
    await run.until(() => holds() > 0);
    await delay(2_000);
    assert.equal(run.connections(), 0, run.log());
    await run.registered(1);
    await run.until(() => run.connections() > 0);
    assert.match(
      run.log(),
      /ios start: the hold ended at \d+ ms: loaded\n(.*\n)*?.*ios start: debugger connect at \d+ ms/,
    );

    await run.end();
    await run.until(() => holds() > 1);
    const before = run.connections();
    await delay(2_000);
    assert.equal(run.connections(), before, run.log());
    assert.equal(run.launches().length, 1);
    await run.registered(2);
    await run.until(() => run.connections() > before);
  },
);

// An interrupted connection must leave the next one free to start. No connection opens before the restart here, so the
// app ends while one is opening. Only an end in the 0.5 s after the walk has given one up, at 1.5 s, interrupts none.
test(
  'an app that ends while the debugger connection opens is started again and connected',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t, { page: 'answers a restart' });
    await run.registered(1);
    await run.until(() => run.connections() > 0);
    await run.end();
    await run.until(() => run.log().includes('ios start: restart sent'));
    await run.registered(2);
    // The session opens only once the app has answered over the debugger.
    await run.until(() => run.log().includes('ios start: opening the session'));
    assert.equal(run.launches().length, 1);
  },
);

test(
  'the walk connects to a kept app without waiting for a registration',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t, { kept: true, page: 'listed' });
    await run.until(() => run.connections() > 0);
    assert.doesNotMatch(run.log(), /hold/);
  },
);

test(
  'a simulator nothing can name is looked for until the attach time is over, not taken for the Android phone with the same app',
  { timeout: 40_000 },
  async (t) => {
    const run = await walk(t, { page: 'listed', deviceName: 'qa-lane', attachBudgetMs: 6_000 });
    await run.registered(1);
    const { result } = await run.result();
    assert.equal(result.code, 'CDP_NOT_CONNECTED');
    assert.ok(run.simulatorReads() > 2, `simctl was asked ${run.simulatorReads()} times`);
    assert.equal(run.connections(), 0);
  },
);

// Rule for this repository's tests: a stand-in writes only into its own folder.
test('the stand-in xcrun and adb refuse to write into another folder', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'qaren-app-end-')));
  t.after(() => rm(dir, { recursive: true }));
  const files = standIns(dir);
  writeFileSync(files.pidFile, '1');
  refusesAnotherFolder(t, join(dir, 'adb'), ['devices'], files.adbCalls);
  const xcrun = join(dir, 'xcrun');
  refusesAnotherFolder(t, xcrun, 'simctl list devices booted -j'.split(' '), files.simulatorReads);
  refusesAnotherFolder(t, xcrun, `simctl spawn ${UDID} launchctl list`.split(' '), files.read);
  refusesAnotherFolder(t, xcrun, `simctl launch ${UDID} ${APP}`.split(' '), files.launches);
});
