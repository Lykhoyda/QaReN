import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  STARTUP_ROW_FIELDS,
  WIRE_VERSION,
  createWriter,
  exitCodeFor,
  missingResult,
  parseEnvelope,
  parsePrivateRequest,
  parsePublicRequest,
  parseRequest,
  readRequest,
  startupRow,
  verdictAgrees,
  WireError,
} from '../../../dist/qa/wire.js';
import type { WireRequest } from '../../../dist/qa/wire.js';
import { buildLedger } from '../../../dist/qa/ledger.js';
import type { LedgerRow } from '../../../dist/qa/ledger.js';

const request: WireRequest = {
  runId: 'check-1',
  t0: 1_770_000_000_000,
  walkBudgetMs: 300_000,
  attachBudgetMs: 120_000,
  plan: '1. Tap "A"\n',
  platform: 'ios',
  appId: 'com.example.app',
  appRoot: '/tmp/qaren/app',
  runDir: '/tmp/qaren/runs/check-1',
  lease: 'check-1:0123456789abcdef0123456789abcdef',
  target: {
    deviceId: 'UDID',
    deviceName: 'iPhone 17',
    metroPort: 8791,
    metroUrlForDevice: 'http://127.0.0.1:8791',
    worktree: '/tmp/app',
  },
};

const row = (line: number): LedgerRow => ({
  block: 'plan',
  line,
  text: `${line}. Tap "A"`,
  attempt: 1,
  kind: 'step',
  resolvedBy: 'exact',
  ref: '@e1',
  screenshot: `screenshots/0${line}-line${line}.png`,
  t: line * 100,
  outcome: 'pass',
});

test('envelopes round-trip with increasing seq after the request', async () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  writer.row(startupRow());
  writer.admitted();
  writer.row(row(1));
  const exit = writer.result(
    buildLedger([{ key: 'plan', outcome: 'pass', source: 'discovered' }], [row(1)]),
  );
  assert.equal(exit, 0);
  assert.equal(writer.seq, 5);
  const parsed = lines.map((l) => parseEnvelope(l.trim()));
  assert.deepEqual(
    parsed.map((e) => [e?.v, e?.runId, e?.seq, e?.type]),
    [
      [WIRE_VERSION, 'check-1', 2, 'row'],
      [WIRE_VERSION, 'check-1', 3, 'admitted'],
      [WIRE_VERSION, 'check-1', 4, 'row'],
      [WIRE_VERSION, 'check-1', 5, 'result'],
    ],
  );
  assert.ok(
    lines.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n')),
    'one JSON object per line',
  );

  const requestLine = `${JSON.stringify({ v: 1, runId: 'check-1', seq: 1, type: 'request', payload: request })}\n`;
  assert.deepEqual(parseRequest(requestLine.trim()), request);
  assert.deepEqual(
    await readRequest(Readable.from([requestLine.slice(0, 20), requestLine.slice(20)])),
    request,
  );
});

test('a step start envelope carries only the value-free line identity', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  writer.start({
    operationId: 3,
    line: 2,
    kind: 'step',
    t: 500,
    text: 'Type "secret" into "Email"',
  } as Parameters<typeof writer.start>[0]);
  const envelope = parseEnvelope(lines[0].trim());
  assert.equal(envelope?.type, 'start');
  assert.deepEqual(envelope?.payload, { operationId: 3, line: 2, kind: 'step', t: 500 });
});

test('the result verdict and the exit code agree', () => {
  const pass = buildLedger([], []);
  const fail = buildLedger([], [row(1)], { step: 1, seen: 'nothing' });
  assert.equal(exitCodeFor(pass), 0);
  assert.equal(exitCodeFor(fail), 1);
  assert.equal(
    exitCodeFor({
      verdict: 'REFUSED',
      code: 'METRO_ORIGIN_MISMATCH',
      message: 'port',
      lease: request.lease,
    }),
    4,
  );
  for (const [verdict, exit, agrees] of [
    ['PASS', 0, true],
    ['FAIL', 1, true],
    ['REFUSED', 4, true],
    ['PASS', 1, false],
    ['FAIL', 0, false],
    ['REFUSED', 0, false],
    ['PASS', 4, false],
  ] as const) {
    assert.equal(verdictAgrees(verdict, exit), agrees, `${verdict}/${exit}`);
  }
});

test('a missing result is a FAIL attributed to the last row, and the startup row carries the required fields', () => {
  const rows = [startupRow(), row(1), row(2)];
  const ledger = missingResult(rows, 'the child died');
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(ledger.failure, {
    step: 2,
    seen: 'the child died',
    screenshot: 'screenshots/02-line2.png',
  });
  assert.equal(ledger.steps.length, 3);
  assert.equal(exitCodeFor(ledger), 1);

  const onlyStartup = missingResult([startupRow()], 'died at startup');
  assert.deepEqual(onlyStartup.failure, { step: 0, seen: 'died at startup' });
  const startup = startupRow() as unknown as Record<string, unknown>;
  for (const field of STARTUP_ROW_FIELDS) assert.ok(field in startup, field);
  assert.equal(startup.line, 0);
  assert.equal(startup.outcome, 'pass');
});

test('a missing result names the in-flight step when one had started', () => {
  const rows = [startupRow(), row(7)];
  assert.equal(missingResult(rows, 'refused mid-step', 8).failure?.step, 8);
  assert.equal(missingResult(rows, 'refused mid-step').failure?.step, 7);
});

test('malformed envelopes and requests are rejected', () => {
  assert.equal(parseEnvelope('not json'), null);
  assert.equal(
    parseEnvelope(JSON.stringify({ v: 2, runId: 'x', seq: 1, type: 'row', payload: {} })),
    null,
  );
  assert.equal(
    parseEnvelope(JSON.stringify({ v: 1, runId: 'x', seq: 1, type: 'bogus', payload: {} })),
    null,
  );
  assert.throws(
    () => parseRequest(JSON.stringify({ v: 1, runId: 'x', seq: 1, type: 'row', payload: {} })),
    /expected a request/,
  );
  assert.throws(
    () =>
      parseRequest(
        JSON.stringify({
          v: 1,
          runId: 'x',
          seq: 1,
          type: 'request',
          payload: { ...request, target: undefined },
        }),
      ),
    /missing required fields/,
  );
  for (const appRoot of [undefined, 'relative/app'])
    assert.throws(
      () =>
        parseRequest(
          JSON.stringify({
            v: 1,
            runId: 'x',
            seq: 1,
            type: 'request',
            payload: { ...request, appRoot },
          }),
        ),
      /missing required fields/,
    );
  assert.throws(
    () =>
      parseRequest(
        JSON.stringify({ v: 1, runId: 'other', seq: 1, type: 'request', payload: request }),
      ),
    /names another run/,
  );
  assert.throws(
    () =>
      parseRequest(
        JSON.stringify({ v: 1, runId: 'check-1', seq: 2, type: 'request', payload: request }),
      ),
    /seq 1/,
  );
  assert.throws(
    () =>
      parseRequest(
        JSON.stringify({
          v: 1,
          runId: 'check-1',
          seq: 1,
          type: 'request',
          payload: { ...request, target: { ...request.target, metroPort: 70000 } },
        }),
      ),
    /missing required fields/,
  );
  for (const deviceName of [undefined, '', '  '])
    assert.throws(
      () =>
        parseRequest(
          JSON.stringify({
            v: 1,
            runId: 'check-1',
            seq: 1,
            type: 'request',
            payload: { ...request, target: { ...request.target, deviceName } },
          }),
        ),
      /missing required fields/,
    );
});

test('the target may carry the value-free Metro bundle-request signal', () => {
  const line = (metroBundleRequests: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, target: { ...request.target, metroBundleRequests } },
    });
  const signal = { path: '/tmp/qaren/runs/check-1/logs/metro.bundle-requests', atLaunch: 0 };
  assert.deepEqual(parseRequest(line(signal)).target.metroBundleRequests, signal);
  const outcomes = {
    ...signal,
    outcomesPath: '/tmp/qaren/runs/check-1/logs/metro.bundle-outcomes',
    completedAtLaunch: 2,
    failedAtLaunch: 0,
  };
  assert.deepEqual(parseRequest(line(outcomes)).target.metroBundleRequests, outcomes);
  // The CLI's count of apps whose bundle has run.
  const registered = {
    ...outcomes,
    registeredPath: '/tmp/qaren/runs/check-1/logs/metro.bundle-registrations',
    registeredAtLaunch: 1,
  };
  assert.deepEqual(parseRequest(line(registered)).target.metroBundleRequests, registered);
  for (const bad of [
    null,
    { ...registered, registeredPath: 'relative' },
    { ...registered, registeredAtLaunch: -1 },
    { ...registered, registeredAtLaunch: undefined },
    { ...registered, registeredPath: undefined },
    { path: 'relative', atLaunch: 0 },
    { path: signal.path, atLaunch: -1 },
    { path: signal.path, atLaunch: 1.5 },
    { atLaunch: 0 },
    { ...outcomes, outcomesPath: 'relative' },
    { ...outcomes, completedAtLaunch: -1 },
    { ...outcomes, failedAtLaunch: 0.5 },
    { ...signal, completedAtLaunch: 0, failedAtLaunch: 0 },
    { ...outcomes, failedAtLaunch: undefined },
  ])
    assert.throws(() => parseRequest(line(bad)), /missing required fields/);
});

test('the target may carry the CLI manifest warm-up as counts only', () => {
  const line = (manifestWarm: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, target: { ...request.target, manifestWarm } },
    });
  const warm = { ms: 4_200, attempts: 2 };
  assert.deepEqual(parseRequest(line(warm)).target.manifestWarm, warm);
  for (const bad of [
    null,
    { ms: -1, attempts: 2 },
    { ms: 1.5, attempts: 2 },
    { ms: 4_200, attempts: 0 },
    { ms: '4200', attempts: 2 },
    { attempts: 2 },
  ])
    assert.throws(() => parseRequest(line(bad)), /missing required fields/);
});

test('the target may mark a pinned warm lane, and only with true', () => {
  const line = (warmLane: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, target: { ...request.target, warmLane } },
    });
  assert.equal(parseRequest(line(true)).target.warmLane, true);
  assert.equal(parseRequest(line(undefined)).target.warmLane, undefined);
  for (const bad of [false, 'true', 1, null])
    assert.throws(() => parseRequest(line(bad)), /missing required fields/);
});

test('the request may name the installed app as its source, and only that source', () => {
  const line = (appSource: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, appSource },
    });
  assert.equal(parsePublicRequest(line('installed')).appSource, 'installed');
  assert.equal(parseRequest(line('installed')).appSource, 'installed');
  assert.equal(parsePublicRequest(line(undefined)).appSource, undefined);
  for (const bad of ['x', 'dev', true, null])
    assert.throws(() => parsePublicRequest(line(bad)), /missing required fields/);
});

// Intent: check --pace takes whole seconds from 1 to 10; the walk gets exactly what was asked for or nothing starts.
test('the request carries a pace from 1 to 10 s and refuses any other', () => {
  const line = (paceMs: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, paceMs },
    });
  for (const good of [1_000, 4_000, 10_000])
    assert.equal(parsePublicRequest(line(good)).paceMs, good);
  assert.equal('paceMs' in parsePublicRequest(line(undefined)), false);
  for (const bad of [0, 999, 10_001, 2_500.5, '4000', null, true])
    assert.throws(() => parsePublicRequest(line(bad)), /missing required fields/, String(bad));
});

// Intent: the navigation-only mode reaches the walk whole or the request is refused.
test('the request carries the navigation-only mode for an installed app only', () => {
  const line = (
    interaction: unknown,
    extra: Record<string, unknown> = { appSource: 'installed' },
  ) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, interaction, ...extra },
    });
  const mode = { policy: 'navigation-only', targets: ['tab-home'] };
  assert.deepEqual(parsePublicRequest(line(mode)).interaction, mode);
  assert.deepEqual(parsePublicRequest(line({ ...mode, targets: [] })).interaction, {
    policy: 'navigation-only',
    targets: [],
  });
  assert.equal(parsePublicRequest(line(undefined)).interaction, undefined);
  for (const bad of [
    null,
    'navigation-only',
    { policy: 'full', targets: [] },
    { policy: 'navigation-only' },
    { policy: 'navigation-only', targets: 'tab-home' },
    { policy: 'navigation-only', targets: [''] },
    { policy: 'navigation-only', targets: [1] },
    { ...mode, source: 'flag' },
  ])
    assert.throws(
      () => parsePublicRequest(line(bad)),
      /missing required fields/,
      JSON.stringify(bad),
    );
  assert.throws(() => parsePublicRequest(line(mode, {})), /missing required fields/);
});

test('a continued request names the kept process by pid, and on Android where its Metro counts bundle requests', () => {
  const line = (continued: unknown, extra = {}) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, continued, ...extra },
    });
  const android = { platform: 'android' };
  const counted = '/runs/check-1/logs/metro.bundle-requests';
  assert.deepEqual(parsePublicRequest(line({ pid: 41 })).continued, {
    pid: 41,
  });
  assert.equal(parsePublicRequest(line(undefined)).continued, undefined);
  assert.deepEqual(
    parsePublicRequest(line({ pid: 41, bundleRequests: counted }, android)).continued,
    {
      pid: 41,
      bundleRequests: counted,
    },
  );
  // The CLI's JSON writer orders keys alphabetically, so bundleRequests arrives before pid.
  assert.deepEqual(
    parsePublicRequest(line({ bundleRequests: counted, pid: 41 }, android)).continued,
    { pid: 41, bundleRequests: counted },
  );
  assert.deepEqual(parsePublicRequest(line({ pid: 41 }, android)).continued, {
    pid: 41,
  });
  for (const bad of [41, { pid: 0 }, { pid: 1.5 }, { pid: 41, birth: 1 }, null])
    assert.throws(() => parsePublicRequest(line(bad)), /missing required fields/);
  for (const [bad, extra] of [
    [{ pid: 41, bundleRequests: counted }, {}],
    [{ pid: 41, bundleRequests: 'logs/metro.bundle-requests' }, android],
    [{ pid: 41, bundleRequests: 7 }, android],
    [{ pid: 41 }, { appSource: 'installed' }],
    [{ pid: 41 }, { ...android, appSource: 'installed' }],
  ] as const)
    assert.throws(
      () => parsePublicRequest(line(bad, extra)),
      /missing required fields/,
      JSON.stringify([bad, extra]),
    );
});

const iosPhysical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};

const physicalLine = (
  physical: unknown,
  extra: Record<string, unknown> = {},
  deviceId: string = iosPhysical.hardwareUdid,
) =>
  JSON.stringify({
    v: 1,
    runId: 'check-1',
    seq: 1,
    type: 'request',
    payload: {
      ...request,
      appSource: 'installed',
      ...extra,
      target: { ...request.target, deviceId, iosPhysical: physical },
    },
  });

test('an installed-app iOS request may name a physical iPhone, with every field valid', () => {
  assert.deepEqual(parseRequest(physicalLine(iosPhysical)).target.iosPhysical, iosPhysical);
  const older = { ...iosPhysical, hardwareUdid: 'A'.repeat(40) };
  assert.deepEqual(
    parseRequest(physicalLine(older, {}, older.hardwareUdid)).target.iosPhysical,
    older,
  );
  const ipv4 = { ...iosPhysical, tunnelAddress: '192.0.2.10' };
  assert.deepEqual(parseRequest(physicalLine(ipv4)).target.iosPhysical, ipv4);
  assert.equal(parseRequest(physicalLine(undefined)).target.iosPhysical, undefined);
});

test('a physical iPhone target refuses any missing, extra or malformed field', () => {
  const { appPid: _pid, ...withoutPid } = iosPhysical;
  for (const bad of [
    null,
    'physical',
    [],
    { ...iosPhysical, extra: true },
    // The phone's tap list comes only from the request's interaction.
    { ...iosPhysical, navigationTargets: ['buy-now'] },
    withoutPid,
    { ...iosPhysical, hardwareUdid: '00000000-0000-0000-0000-000000000000' },
    { ...iosPhysical, coredeviceId: 'not-a-uuid' },
    { ...iosPhysical, tunnelAddress: '' },
    { ...iosPhysical, tunnelAddress: ' fd00::1' },
    { ...iosPhysical, tunnelAddress: 'phone.local' },
    { ...iosPhysical, tunnelAddress: 'fe80::1%en0' },
    { ...iosPhysical, teamId: 'abcde12345' },
    { ...iosPhysical, teamId: 'ABCDE1234' },
    { ...iosPhysical, runnerBundleId: 'dev.qaren.runner.other12345' },
    { ...iosPhysical, appPid: 0 },
    { ...iosPhysical, appPid: -1 },
    { ...iosPhysical, appPid: 1.5 },
    { ...iosPhysical, appPid: '36623' },
  ])
    assert.throws(
      () => parseRequest(physicalLine(bad)),
      /missing required fields/,
      JSON.stringify(bad),
    );
});

test('a physical iPhone is accepted only for an installed iOS app on the device it names', () => {
  for (const extra of [{ appSource: undefined }, { platform: 'android' }])
    assert.throws(
      () => parsePublicRequest(physicalLine(iosPhysical, extra)),
      /missing required fields/,
      JSON.stringify(extra),
    );
  assert.throws(
    () => parsePublicRequest(physicalLine(iosPhysical, {}, request.target.deviceId)),
    /missing required fields/,
  );
});

test('a multibyte character split across chunks still decodes', async () => {
  const line = `${JSON.stringify({ v: 1, runId: 'check-1', seq: 1, type: 'request', payload: { ...request, plan: '✓ "Tasks"\n' } })}\n`;
  const bytes = Buffer.from(line, 'utf8');
  const cut = bytes.indexOf(Buffer.from('✓', 'utf8')) + 1;
  const parsed = await readRequest(Readable.from([bytes.subarray(0, cut), bytes.subarray(cut)]));
  assert.equal(parsed.plan, '✓ "Tasks"\n');
});

test('nothing may follow the result line', () => {
  const writer = createWriter(() => undefined, 'check-1');
  writer.result(buildLedger([], []));
  assert.throws(() => writer.row(row(1)), /already written/);
  assert.throws(() => writer.result(buildLedger([], [])), /already written/);
});

test('preflight accounting round-trips and rejects malformed or walk-scoped entries', () => {
  const preflightCalls = [
    {
      scope: 'preflight',
      questionIds: ['preflight'],
      inputTokens: 12,
      ms: 15,
      outcome: 'ok',
      status: 200,
    },
  ];
  const encoded = (calls: unknown) =>
    JSON.stringify({
      v: 1,
      runId: request.runId,
      seq: 1,
      type: 'request',
      payload: { ...request, preflightCalls: calls },
    });
  assert.deepEqual(parseRequest(encoded(preflightCalls)).preflightCalls, preflightCalls);
  const bounded = [
    { ...preflightCalls[0], outcome: 'deadline', diagnostic: 'retry-after-outside-window' },
  ];
  assert.deepEqual(parseRequest(encoded(bounded)).preflightCalls, bounded);
  for (const calls of [
    null,
    {},
    [null],
    [{ ...preflightCalls[0], ms: -1 }],
    [{ ...preflightCalls[0], scope: 'walk' }],
    [{ ...preflightCalls[0], questionIds: ['private text not an id'] }],
    [{ ...preflightCalls[0], inputTokens: -5 }],
    [{ ...preflightCalls[0], diagnostic: 'private transport message' }],
    [{ ...preflightCalls[0], diagnostic: 42 }],
  ])
    assert.throws(() => parseRequest(encoded(calls)), /missing required fields/);
});

test('a login block needs a marker with exactly one of id or text', () => {
  const line = (payload: object) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, ...payload },
    });
  const accepted = parseRequest(
    line({ loginBlock: 'log-in', loginMarker: { id: 'login-screen' } }),
  );
  assert.equal(accepted.loginBlock, 'log-in');
  assert.deepEqual(parseRequest(line({ loginMarker: { text: 'Sign in' } })).loginMarker, {
    text: 'Sign in',
  });
  for (const bad of [
    { loginBlock: 'log-in' },
    { loginBlock: '../x', loginMarker: { id: 'a' } },
    { loginBlock: 'log-in', loginMarker: { id: 'a', text: 'b' } },
    { loginBlock: 'log-in', loginMarker: { id: '' } },
    { loginMarker: { label: 'a' } },
  ])
    assert.throws(() => parseRequest(line(bad)), WireError);
});

test('a spawned runner driver is announced as a resource envelope before the result only', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  writer.runnerDriver(4242);
  writer.result(buildLedger([], []));
  writer.runnerDriver(4343);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [
      {
        v: WIRE_VERSION,
        runId: 'check-1',
        seq: 2,
        type: 'resource',
        payload: { kind: 'runner_driver', pid: 4242 },
      },
      JSON.parse(lines[1]),
    ],
  );
  assert.equal(JSON.parse(lines[1]).type, 'result');
});

const admission = {
  attempt: 2,
  lastStarted: 'retry_wait',
  lastCompleted: 'attach',
  inner: 'non_dev_bundle',
  relaunches: 0,
  relaunchFailed: false,
  liveness: 'not_probed',
  elapsedMs: 1000,
  remainingMs: 19000,
  budgetMs: 20000,
  attachBudgetMs: 1000,
  walkBudgetMs: 20000,
  targetsTotal: 1,
  devTrue: 0,
  devFalse: 1,
  devUndefined: 0,
  devUnknown: 0,
} as const;

test('refusal wire retains only validated value-free admission facts', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  assert.equal(
    writer.result({
      verdict: 'REFUSED',
      code: 'DEV_TARGET_MISSING',
      message: 'development bundle required',
      lease: 'lease',
      admission: {
        ...admission,
        targetId: 'private-canary',
        inference: { private: 'private-canary' },
      } as any,
    }),
    4,
  );
  assert.deepEqual(JSON.parse(lines[0]!).payload.admission, admission);
  assert.doesNotMatch(lines[0]!, /private-canary/);
});

for (const invalid of [
  { ...admission, devFalse: -1 },
  { ...admission, devUnknown: 1 },
  { ...admission, elapsedMs: 0.5 },
  { ...admission, inner: 'private-canary' },
]) {
  test(`invalid admission facts never reach the refusal wire: ${JSON.stringify(invalid)}`, () => {
    const lines: string[] = [];
    const writer = createWriter((line) => lines.push(line), 'check-1');
    assert.throws(
      () =>
        writer.result({
          verdict: 'REFUSED',
          code: 'DEV_TARGET_MISSING',
          message: 'development bundle required',
          lease: 'lease',
          admission: invalid as any,
        }),
      WireError,
    );
    assert.deepEqual(lines, []);
  });
}

test('WR1: an Android target may carry only the CLI launch URL for its own Metro port', () => {
  const url =
    'rndatest://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8791%2F%3FdisableOnboarding%3D1&disableFab=1&__expo_disable_fab=1&__expo_disable_auto_launch=1';
  const line = (platform: string, androidLaunchUrl: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, platform, target: { ...request.target, androidLaunchUrl } },
    });
  assert.equal(parseRequest(line('android', url)).target.androidLaunchUrl, url);
  assert.equal(parseRequest(line('android', undefined)).target.androidLaunchUrl, undefined);
  for (const [platform, bad] of [
    ['ios', url],
    ['android', 42],
    ['android', url.replace('8791', '8792')],
    ['android', url.replace('127.0.0.1', '10.0.2.2')],
    ['android', url + '%26x%3D1'],
    ['android', url.replace('rndatest', 'rnda test')],
    ['android', 'rnda;test' + url.slice('rndatest'.length)],
  ] as const)
    assert.throws(() => parseRequest(line(platform, bad)), /missing required fields/, String(bad));
});

test('AI-796 emits only the centre-covered decision facts on an input-free run', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  const base = {
    kind: 'timing',
    stage: 'decision',
    code: 'CENTRE_COVERED',
    line: 2,
    at: 20,
    acquisitionMs: 1,
    observationAgeMs: 3,
  };
  const facts = {
    branch: 'keyboard',
    keyboardVisible: true,
    centreInsideKeyboard: true,
    viewportOutside: null,
  };
  writer.diagnostic({
    ...base,
    clearanceDiagnostic: {
      predicate: { ...facts, text: 'private-test-value' },
      label: 'private-test-value',
    },
  });
  writer.diagnostic({ ...base, code: 'ACCEPTED', clearanceDiagnostic: { predicate: facts } });
  writer.diagnostic({
    ...base,
    clearanceDiagnostic: { predicate: { ...facts, branch: 'private-test-value' } },
  });
  writer.diagnostic({ ...base, stage: 'dispatch', clearanceDiagnostic: { predicate: facts } });
  const { centreInsideKeyboard: _inside, ...missingFlag } = facts;
  writer.diagnostic({ ...base, clearanceDiagnostic: { predicate: missingFlag } });
  writer.diagnostic({
    ...base,
    clearanceDiagnostic: { predicate: { ...facts, keyboardVisible: 'true' } },
  });
  const viewport = {
    branch: 'viewport',
    keyboardVisible: null,
    centreInsideKeyboard: null,
    viewportOutside: true,
  };
  writer.diagnostic({ ...base, clearanceDiagnostic: { predicate: viewport } });
  assert.deepEqual(
    lines.map((line) => parseEnvelope(line)?.payload),
    [
      { ...base, ...facts },
      { ...base, ...viewport },
    ],
  );
});

test('B0 wire accepts only the fixed mask marker and masked names', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'check-1');
  const miss = {
    kind: 'target-miss',
    line: 2,
    reason: 'present-but-unavailable',
    truncated: false,
    candidates: [{ label: '•••', identifier: '•••', match: 'exact', aggregated: false }],
    labelsWithheld: true,
  };
  writer.diagnostic(miss);
  writer.diagnostic({ ...miss, labelsWithheld: 'private-test-value' });
  writer.diagnostic({ ...miss, labelsWithheld: false });
  for (const key of ['label', 'identifier']) {
    writer.diagnostic({
      ...miss,
      candidates: [{ ...miss.candidates[0], [key]: 'private-test-value' }],
    });
  }
  assert.deepEqual(
    lines.map((line) => parseEnvelope(line)?.payload),
    [miss],
  );
});

// Intent: AI-799. The project's list of private texts travels only on the private line, and a bad list is refused
// without any of its texts.
test('a list of private texts is read from the private line alone', () => {
  const line = (privateOnScreen: unknown) =>
    JSON.stringify({
      v: 1,
      runId: 'check-1',
      seq: 1,
      type: 'request',
      payload: { ...request, inputProtocol: 1, inputs: {}, privateOnScreen },
    });
  const listed = line({ texts: ['Robin'] });
  const { privacy, request: parsed } = parsePrivateRequest(listed);
  assert.equal(privacy.redact('Welcome, Robin'), 'Welcome, •••');
  assert.doesNotMatch(JSON.stringify(parsed), /robin|privateOnScreen/i);
  assert.doesNotMatch(JSON.stringify(parsePublicRequest(listed)), /robin|privateOnScreen/i);
  for (const value of [
    { texts: [] },
    { texts: ['Robin', 'Robin'] },
    ['Robin'],
    { names: ['Robin'] },
  ])
    assert.throws(
      () => parsePrivateRequest(line(value)),
      (error: unknown) =>
        error instanceof WireError && error.message === 'the list of private texts is invalid',
    );
});
