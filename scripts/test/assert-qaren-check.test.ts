import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertCheck } from '../assert-qaren-check.ts';

const coreProof = {
  run_id: 'check-fixture',
  pgid: 9000,
  at: '2026-02-02T02:42:00Z',
  outcome: 'absent',
};
const resetProof = {
  run_id: 'check-fixture',
  app_id: 'com.fixture',
  device_id: 'selected-device',
  proven_absent_at: '2026-02-02T02:40:00Z',
  status: 'proven_absent',
};

const receipt = {
  schema: 'qaren/1',
  verb: 'check',
  run_id: 'check-fixture',
  phase: 'cleaned',
  result: 'pass',
  ledger: { verdict: 'PASS' },
  device: { ios_udid: 'selected-device' },
  outcomes: { fresh_install: 'proven_absent' },
  cleanup: {
    core: 'absent',
    metro: 'removed',
    simulator: 'kept',
    simulator_log: 'kept',
    device_lease: 'removed',
    runner_host: 'absent',
  },
  emitted_at: '2026-02-02T02:43:00Z',
  candidate: { app_id: 'com.fixture' },
  core_cleanup: coreProof,
  fresh_install: resetProof,
};
const record = {
  schema: 'qaren-run/1',
  run_id: 'check-fixture',
  phase: 'cleaned',
  created_at: '2026-02-02T02:39:00Z',
  candidate: { app_id: 'com.fixture' },
  resources: {
    device_borrowed: true,
    ios_simulator: { udid: 'selected-device' },
    core_cleanup: coreProof,
    fresh_install: resetProof,
    runner_host_absent: true,
  },
};
const base = {
  verdict: 'PASS',
  llmTurns: 0,
  escapes: 0,
  recoveries: 0,
  steps: [{ resolvedBy: 'exact' }],
  jev: { calls: 1, callDetails: [{ scope: 'preflight', outcome: 'ok' }] },
};

test('the phrase gate cannot pass merely because the fixed preflight probe ran', () => {
  assert.doesNotThrow(() => assertCheck(receipt, base, false, record));
  assert.throws(() => assertCheck(receipt, base, true, record), /preflight alone is insufficient/);
  const phrase = {
    ...base,
    steps: [{ resolvedBy: 'jev' }],
    jev: { calls: 2, callDetails: [...base.jev.callDetails, { scope: 'walk', outcome: 'ok' }] },
  };
  assert.doesNotThrow(() => assertCheck(receipt, phrase, true, record));
  assert.throws(() => assertCheck(receipt, { ...phrase, llmTurns: 1 }, true, record), /escape/);
  assert.throws(
    () => assertCheck(receipt, { ...phrase, verdict: 'FAIL' }, true, record),
    /both say PASS/,
  );
  assert.throws(() => assertCheck({}, phrase, true, record), /both say PASS/);
});

test('PASS alone is not proof of a clean fresh-install gate', () => {
  for (const invalid of [
    { ...receipt, phase: 'walking' },
    { ...receipt, failure: { code: 'CLEANUP_INCOMPLETE' } },
    { ...receipt, outcomes: {} },
    { ...receipt, cleanup: undefined },
    { ...receipt, cleanup: {} },
    ...['unresolved: retained: metro', 'refused: foreign holder', 'kept', 'unknown'].map(
      (outcome) => ({
        ...receipt,
        cleanup: { ...receipt.cleanup, device_lease: outcome },
      }),
    ),
    { ...receipt, cleanup: { ...receipt.cleanup, core: 'unresolved: still running' } },
    { ...receipt, cleanup: { ...receipt.cleanup, metro: 'kept' } },
    // check only borrows the simulator: its log store is kept, never removed or left unreported.
    ...[undefined, 'removed', 'unresolved: log store retained'].map((outcome) => ({
      ...receipt,
      cleanup: { ...receipt.cleanup, simulator_log: outcome },
    })),
  ]) {
    assert.throws(() => assertCheck(invalid, base, false, record), /clean|fresh/);
  }
  for (const invalid of [
    undefined,
    {},
    { ...record, run_id: 'other-run' },
    { ...record, phase: 'walking' },
    { ...record, failure: { code: 'CLEANUP_INCOMPLETE' } },
    { ...record, resources: undefined },
    { ...record, resources: {} },
    ...['lease', 'metro', 'core', 'build_lock'].map((key) => ({
      ...record,
      resources: { ...record.resources, [key]: {} },
    })),
    { ...record, resources: { ...record.resources, ios_simulator: { udid: 'other-device' } } },
  ]) {
    assert.throws(() => assertCheck(receipt, base, false, invalid), /clean/);
  }
  assert.doesNotThrow(() =>
    assertCheck(
      {
        ...receipt,
        cleanup: {
          metro: 'absent',
          core: 'absent',
          simulator: 'kept',
          simulator_log: 'kept',
          device_lease: 'absent',
          runner_host: 'removed',
        },
      },
      base,
      false,
      record,
    ),
  );
});

test('missing core cleanup cannot be replaced by the absence of a core resource', () => {
  assert.throws(
    () =>
      assertCheck(
        { ...receipt, cleanup: { ...receipt.cleanup, core: undefined } },
        base,
        false,
        record,
      ),
    /core|clean/,
  );
});

test('core cleanup must be complete, positive and durably bound to this run', () => {
  for (const proof of [
    undefined,
    {},
    { ...coreProof, run_id: 'other' },
    { ...coreProof, pgid: undefined },
    { ...coreProof, pgid: 1 },
    { ...coreProof, outcome: 'unresolved' },
    { ...coreProof, outcome: undefined },
    { ...coreProof, at: undefined },
    { ...coreProof, at: 'garbage' },
    { ...coreProof, at: '2026-02-02T02:38:00Z' },
    { ...coreProof, at: '2026-02-02T02:44:00Z' },
  ]) {
    assert.throws(
      () => assertCheck({ ...receipt, core_cleanup: proof }, base, false, record),
      /core/,
    );
    assert.throws(
      () =>
        assertCheck(receipt, base, false, {
          ...record,
          resources: { ...record.resources, core_cleanup: proof },
        }),
      /core/,
    );
    assert.throws(
      () =>
        assertCheck({ ...receipt, core_cleanup: proof }, base, false, {
          ...record,
          resources: { ...record.resources, core_cleanup: proof },
        }),
      /core/,
    );
  }
  assert.throws(
    () =>
      assertCheck(receipt, base, false, {
        ...record,
        resources: { ...record.resources, core_cleanup: { ...coreProof, pgid: 9001 } },
      }),
    /core/,
  );
});

test('fresh reset requires matching complete durable evidence for the selected app and device', () => {
  for (const proof of [
    undefined,
    {},
    { ...resetProof, run_id: 'other' },
    { ...resetProof, app_id: 'com.other' },
    { ...resetProof, app_id: undefined },
    { ...resetProof, device_id: 'other' },
    { ...resetProof, status: 'unknown' },
    { ...resetProof, proven_absent_at: undefined },
    { ...resetProof, proven_absent_at: 'garbage' },
    { ...resetProof, proven_absent_at: '2026-02-02T02:38:00Z' },
    { ...resetProof, proven_absent_at: '2026-02-02T02:43:00Z' },
  ]) {
    assert.throws(
      () => assertCheck({ ...receipt, fresh_install: proof }, base, false, record),
      /fresh/,
    );
    assert.throws(
      () =>
        assertCheck(receipt, base, false, {
          ...record,
          resources: { ...record.resources, fresh_install: proof },
        }),
      /fresh/,
    );
    assert.throws(
      () =>
        assertCheck({ ...receipt, fresh_install: proof }, base, false, {
          ...record,
          resources: { ...record.resources, fresh_install: proof },
        }),
      /fresh/,
    );
  }
  assert.throws(
    () => assertCheck(receipt, base, false, { ...record, candidate: { app_id: 'com.other' } }),
    /fresh/,
  );
  assert.throws(
    () =>
      assertCheck(receipt, base, false, {
        ...record,
        resources: {
          ...record.resources,
          fresh_install: { ...resetProof, proven_absent_at: '2026-02-02T02:41:00Z' },
        },
      }),
    /fresh/,
  );
});

// Trimmed from a real `qaren check --fresh-install` of the literal plan on an iOS 27 simulator:
// the receipt, run record and ledger keep every field the gate reads, verbatim.
const cleaned = JSON.parse(
  readFileSync(new URL('./fixtures/qaren-check-ios-cleaned.json', import.meta.url), 'utf8'),
);

test('a cleaned iOS run that kept lane, runner host and driver retirement evidence passes', () => {
  assert.doesNotThrow(() => assertCheck(cleaned.receipt, cleaned.ledger, false, cleaned.record));
});

const omit = <T extends Record<string, unknown>>(value: T, key: string) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

test('a runner host or driver not proven gone fails the gate', () => {
  const { receipt: actual, record: stored, ledger } = cleaned;
  const withResources = (resources: Record<string, unknown>) => ({
    ...stored,
    resources: { ...stored.resources, ...resources },
  });
  for (const record of [
    { ...stored, resources: omit(stored.resources, 'runner_host_absent') },
    withResources({ runner_host_absent: false }),
    withResources({ runner_host: { ...stored.resources.runner_host, udid: 'other-device' } }),
    withResources({ lane: { ...stored.resources.lane, device_id: 'other-device' } }),
    withResources({
      runner_drivers: [{ pgid: 9100, identity: { pid: 9100, started_at: 'x' } }],
    }),
    withResources({ runner_driver_unproven: true }),
    withResources({ runner_cleanup_cause: 'host_cleanup_failed' }),
    { ...stored, resources: omit(stored.resources, 'runner_driver_cleanup') },
  ])
    assert.throws(() => assertCheck(actual, ledger, false, record), /clean teardown/);
  // An observed host absence needs no recorded ownership, but it is never optional.
  const unowned = {
    ...stored,
    resources: omit(omit(stored.resources, 'runner_host'), 'runner_host_absent'),
  };
  assert.throws(
    () =>
      assertCheck(
        { ...actual, cleanup: omit(actual.cleanup, 'runner_host') },
        ledger,
        false,
        unowned,
      ),
    /clean teardown/,
  );
  assert.doesNotThrow(() =>
    assertCheck(actual, ledger, false, {
      ...stored,
      resources: omit(stored.resources, 'runner_host'),
    }),
  );
  for (const receipt of [
    ...['unresolved: runner host still running', 'kept'].map((outcome) => ({
      ...actual,
      cleanup: { ...actual.cleanup, runner_host: outcome },
    })),
    { ...actual, cleanup: omit(actual.cleanup, 'runner_host') },
    { ...actual, cleanup: omit(actual.cleanup, 'runner_driver') },
    {
      ...actual,
      cleanup: {
        ...actual.cleanup,
        runner_driver: 'refused: runner proof refused (IdentityUnknown)',
      },
    },
    omit(actual, 'cleanup_details'),
  ])
    assert.throws(() => assertCheck(receipt, ledger, false, stored), /clean teardown/);
});

test('driver retirement must be complete and free of live, unknown or refused proof', () => {
  const { receipt: actual, record: stored, ledger } = cleaned;
  const driverCleanup = stored.resources.runner_driver_cleanup;
  const details = driverCleanup.details;
  const driver = details.drivers[0];
  // The receipt projects the record's details, so each bad proof is written to both documents.
  const both = (bad: Record<string, unknown>, retired: unknown[] = driverCleanup.retired) =>
    [
      { ...actual, cleanup_details: { runner_driver: bad } },
      {
        ...stored,
        resources: { ...stored.resources, runner_driver_cleanup: { details: bad, retired } },
      },
    ] as const;
  const withDriver = (changes: Record<string, unknown>) => ({
    ...details,
    drivers: [{ ...driver, ...changes }],
  });
  for (const [receipt, record] of [
    ...['unresolved', 'refused'].map((result) => both({ ...details, result })),
    ...['unresolved', 'refused'].map((result) => both(withDriver({ result }))),
    both(withDriver({ reason: 'identity_unknown' })),
    ...[
      { driver: 'present', group: 'absent' },
      { driver: 'unknown', group: 'absent' },
      { driver: 'foreign', group: 'absent' },
      { driver: 'absent', group: 'present' },
      { driver: 'absent', group: 'unknown' },
    ].map((liveness) => both(withDriver({ liveness }))),
    both(details, [false]),
    both(details, []),
    both(details, [true, true]),
    both({ ...details, drivers: [] }, []),
  ])
    assert.throws(() => assertCheck(receipt, ledger, false, record), /clean teardown/);
  const [receipt, record] = both(
    withDriver({ result: 'reaped', liveness: { driver: 'absent', group: 'absent' } }),
  );
  assert.doesNotThrow(() => assertCheck(receipt, ledger, false, record));
});
