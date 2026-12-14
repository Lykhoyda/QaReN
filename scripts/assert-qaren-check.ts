import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

interface CoreCleanupEvidence {
  run_id?: string;
  pgid?: number;
  at?: string;
  outcome?: string;
}

interface FreshInstallEvidence {
  run_id?: string;
  app_id?: string;
  device_id?: string;
  proven_absent_at?: string;
  status?: string;
}

interface RunnerDriverDetails {
  result?: string;
  drivers?: {
    result?: string;
    reason?: unknown;
    liveness?: { driver?: string; group?: string };
  }[];
}

const removedOrAbsent = (value: unknown): boolean => value === 'removed' || value === 'absent';

// Evidence a cleaned iOS run keeps beside the borrowed simulator; every other resource must be gone.
const KEPT_RESOURCES = [
  'device_borrowed',
  'ios_simulator',
  'core_cleanup',
  'fresh_install',
  'lane',
  'runner_host',
  'runner_host_absent',
  'runner_driver_cleanup',
];

// Mirrors the CLI's own completion rule for runner teardown (commands/cleanup.rs): after core cleanup
// the CLI proves the exact-simulator runner host absent whether or not it recorded owning one, so
// runner_host_absent and a clean receipt outcome are always required; drivers count only when every
// announced one is retired with no live or unknown process or group and no refusal reason.
function runnerTeardownProven(
  cleanup: Record<string, unknown>,
  cleanupDetails: { runner_driver?: unknown } | undefined,
  resources: Record<string, unknown>,
  udid: string,
): boolean {
  const lane = resources.lane as { device_id?: string } | null | undefined;
  if (lane != null && lane.device_id !== udid) return false;
  const host = resources.runner_host as { udid?: string } | null | undefined;
  const hostAbsent = resources.runner_host_absent;
  if (host != null && host.udid !== udid) return false;
  if (hostAbsent !== true || !removedOrAbsent(cleanup.runner_host)) return false;
  const drivers = resources.runner_driver_cleanup as
    | { details?: RunnerDriverDetails; retired?: unknown[] }
    | null
    | undefined;
  if (drivers == null && cleanup.runner_driver === undefined && cleanupDetails == null) return true;
  const released = (result: unknown) => ['reaped', 'removed', 'absent'].includes(result as string);
  const details = drivers?.details;
  return (
    removedOrAbsent(cleanup.runner_driver) &&
    Array.isArray(details?.drivers) &&
    details.drivers.length > 0 &&
    released(details.result) &&
    details.drivers.every(
      (driver) =>
        released(driver?.result) &&
        driver.reason == null &&
        (driver.liveness == null ||
          (driver.liveness.driver === 'absent' && driver.liveness.group === 'absent')),
    ) &&
    Array.isArray(drivers?.retired) &&
    drivers.retired.length === details.drivers.length &&
    drivers.retired.every((retired) => retired === true) &&
    isDeepStrictEqual(cleanupDetails?.runner_driver, details)
  );
}

function timestamp(value: unknown): number {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
    ? Date.parse(value)
    : NaN;
}

export function assertCheck(
  receipt: unknown,
  ledger: unknown,
  requireJevWalk: boolean,
  runRecord: unknown,
): void {
  const r = receipt as
    | {
        schema?: string;
        verb?: string;
        run_id?: string;
        phase?: string;
        failure?: unknown;
        emitted_at?: string;
        candidate?: { app_id?: string };
        core_cleanup?: CoreCleanupEvidence;
        fresh_install?: FreshInstallEvidence;
        result?: string;
        ledger?: { verdict?: string };
        device?: { ios_udid?: string };
        cleanup?: Record<string, unknown>;
        cleanup_details?: { runner_driver?: unknown };
        outcomes?: { fresh_install?: string };
      }
    | undefined;
  const record = runRecord as
    | {
        schema?: string;
        run_id?: string;
        phase?: string;
        failure?: unknown;
        created_at?: string;
        candidate?: { app_id?: string };
        resources?: Record<string, unknown> & {
          device_borrowed?: boolean;
          ios_simulator?: { udid?: string };
          core_cleanup?: CoreCleanupEvidence;
          fresh_install?: FreshInstallEvidence;
        };
      }
    | undefined;
  const l = ledger as
    | {
        verdict?: string;
        llmTurns?: number;
        escapes?: number;
        recoveries?: number;
        jev?: { calls?: number; callDetails?: { scope: string; outcome: string }[] };
        steps?: { resolvedBy: string }[];
      }
    | undefined;
  if (r?.result !== 'pass' || r?.ledger?.verdict !== 'PASS' || l?.verdict !== 'PASS')
    throw new Error('receipt and ledger must both say PASS');
  if (
    r.schema !== 'qaren/1' ||
    r.verb !== 'check' ||
    r.phase !== 'cleaned' ||
    r.failure != null ||
    !r.run_id ||
    r.run_id === 'none' ||
    !r.device?.ios_udid ||
    !r.cleanup ||
    !removedOrAbsent(r.cleanup.device_lease) ||
    !removedOrAbsent(r.cleanup.metro) ||
    !removedOrAbsent(r.cleanup.core) ||
    r.cleanup.simulator !== 'kept' ||
    // This gate omits --shutdown-device-on-exit, so the borrowed simulator's log store is kept.
    r.cleanup.simulator_log !== 'kept' ||
    Object.entries(r.cleanup).some(
      ([name, value]) =>
        name !== 'simulator' && name !== 'simulator_log' && !removedOrAbsent(value),
    ) ||
    record?.schema !== 'qaren-run/1' ||
    record.run_id !== r.run_id ||
    record.phase !== 'cleaned' ||
    record.failure != null ||
    record.resources?.device_borrowed !== true ||
    record.resources.ios_simulator?.udid !== r.device.ios_udid ||
    Object.entries(record.resources).some(
      ([name, value]) => !KEPT_RESOURCES.includes(name) && value != null,
    ) ||
    !runnerTeardownProven(r.cleanup, r.cleanup_details, record.resources, r.device.ios_udid)
  )
    throw new Error(
      'the phase gate requires proven clean teardown in the receipt and matching run record',
    );
  const core = r.core_cleanup;
  const storedCore = record.resources.core_cleanup;
  if (
    !core ||
    !storedCore ||
    core.run_id !== r.run_id ||
    !Number.isInteger(core.pgid) ||
    (core.pgid ?? 0) < 2 ||
    core.outcome !== r.cleanup.core ||
    !(['run_id', 'pgid', 'at', 'outcome'] as const).every((key) => core[key] === storedCore[key]) ||
    !(
      timestamp(record.created_at) <= timestamp(core.at) &&
      timestamp(core.at) <= timestamp(r.emitted_at)
    )
  )
    throw new Error(
      'the phase gate requires positive, durable, run-bound core group cleanup proof',
    );
  const fresh = r.fresh_install;
  const storedFresh = record.resources.fresh_install;
  if (
    r.outcomes?.fresh_install !== 'proven_absent' ||
    !fresh ||
    !storedFresh ||
    fresh.status !== 'proven_absent' ||
    fresh.run_id !== r.run_id ||
    !fresh.app_id ||
    fresh.app_id !== r.candidate?.app_id ||
    fresh.app_id !== record.candidate?.app_id ||
    fresh.device_id !== r.device.ios_udid ||
    !(['run_id', 'app_id', 'device_id', 'proven_absent_at', 'status'] as const).every(
      (key) => fresh[key] === storedFresh[key],
    ) ||
    !(
      timestamp(record.created_at) <= timestamp(fresh.proven_absent_at) &&
      timestamp(fresh.proven_absent_at) <= timestamp(core.at)
    )
  )
    throw new Error(
      'the phase gate requires matching durable fresh-install absence for this run, app and device',
    );
  if (l.llmTurns !== 0 || l.escapes !== 0 || l.recoveries !== 0)
    throw new Error('the phase gate must not use recovery or an escape');
  if (
    requireJevWalk &&
    (!((l.jev?.calls ?? 0) > 0) ||
      !l.jev?.callDetails?.some((c) => c.scope === 'walk' && c.outcome === 'ok') ||
      !l.steps?.some((s) => s.resolvedBy === 'jev'))
  )
    throw new Error(
      'phrase gate needs a successful walk judgment; preflight alone is insufficient',
    );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const receipt = JSON.parse(readFileSync(0, 'utf8'));
    const ledger = JSON.parse(readFileSync(receipt.artifacts.ledger, 'utf8'));
    const record = JSON.parse(readFileSync(receipt.artifacts.run_record, 'utf8'));
    assertCheck(receipt, ledger, process.env.QAREN_REQUIRE_JEV_WALK === '1', record);
    console.log(
      `gate:qaren-check: PASS steps=${receipt.ledger.steps} jev.calls=${ledger.jev.calls} report=${receipt.artifacts.report}`,
    );
  } catch {
    console.error('gate:qaren-check: receipt, ledger or run record did not meet the phase gate');
    process.exitCode = 1;
  }
}
