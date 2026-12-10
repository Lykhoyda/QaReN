import type { ToolErrorCode } from '../types.js';

/**
 * Why the device ended QaReN's Android runner before it answered, read from Android's own process
 * exit record (`dumpsys activity exit-info`, API 30 and later). Only a record proven to belong to
 * this start counts; anything unreadable or older leaves the start's own refusal as it is. Pure.
 */
export const ANDROID_DEVICE_LOW_MEMORY = 'ANDROID_DEVICE_LOW_MEMORY' satisfies ToolErrorCode;

// android.app.ApplicationExitInfo.REASON_LOW_MEMORY: the low-memory killer (lmkd) ended the process.
const REASON_LOW_MEMORY = 3;

// Section markers of the one shell read; the device's clock line comes first.
export const EXIT_PROBE_NOW = '__qaren_now__';
export const EXIT_PROBE_MEMORY = '__qaren_meminfo__';

/** One shell command whose output `parseAndroidRunnerExitProbe` reads. */
export function androidRunnerExitProbeCommand(process: string): string {
  return [
    `echo ${EXIT_PROBE_NOW}; date '+%Y-%m-%d %H:%M:%S'`,
    `dumpsys activity exit-info ${process}`,
    `echo ${EXIT_PROBE_MEMORY}; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo`,
  ].join('; ');
}

export interface AndroidProcessExit {
  process: string;
  reason: number;
  /** Device-local wall-clock time, as Android prints it. */
  at: string;
}

export interface AndroidDeviceMemory {
  totalKiB: number;
  availableKiB: number;
}

export interface AndroidRunnerExitProbe {
  /** Device-local wall-clock time of the read, to the second. */
  now?: string;
  exits: AndroidProcessExit[];
  memory?: AndroidDeviceMemory;
}

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?$/;

// Both clock readings come from the device in its own zone, so comparing them as if they were UTC
// is exact; a zone change between them makes the record look foreign, which only loses the cause.
function localMs(text: string): number | undefined {
  const m = LOCAL_TIME.exec(text.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, ms] = m;
  return Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!, ms ? +ms : 0);
}

export function parseAndroidRunnerExitProbe(stdout: string): AndroidRunnerExitProbe {
  const probe: AndroidRunnerExitProbe = { exits: [] };
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  const nowAt = lines.indexOf(EXIT_PROBE_NOW);
  if (nowAt >= 0 && localMs(lines[nowAt + 1] ?? '') !== undefined) probe.now = lines[nowAt + 1];
  let at: string | undefined;
  let total: number | undefined;
  let available: number | undefined;
  for (const line of lines) {
    const stamp = /^timestamp=(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s/.exec(line);
    if (stamp) {
      at = stamp[1];
      continue;
    }
    const exit = /^process=(\S+) reason=(\d+)\b/.exec(line);
    if (exit && at) {
      probe.exits.push({ process: exit[1]!, reason: Number(exit[2]), at });
      at = undefined;
      continue;
    }
    const mem = /^(MemTotal|MemAvailable):\s+(\d+) kB$/.exec(line);
    if (mem) {
      if (mem[1] === 'MemTotal') total = Number(mem[2]);
      else available = Number(mem[2]);
    }
  }
  if (total !== undefined && available !== undefined)
    probe.memory = { totalKiB: total, availableKiB: available };
  return probe;
}

// The device clock is read to the second after the exit, so a record of this start can look up to a
// second younger than it is; the rest covers the read's own round trip.
const CLOCK_SLACK_MS = 2_000;

export type AndroidRunnerExitCause =
  | { kind: 'low-memory'; memory?: AndroidDeviceMemory }
  | { kind: 'other' }
  | { kind: 'unrecorded' };

/**
 * The newest exit of `process` that happened since this start (`startedAgoMs` before the read).
 * `unrecorded` means the device has not written one yet, or its clock or record is unreadable.
 */
export function classifyAndroidRunnerExit(
  probe: AndroidRunnerExitProbe,
  process: string,
  startedAgoMs: number,
): AndroidRunnerExitCause {
  const now = probe.now === undefined ? undefined : localMs(probe.now);
  if (now === undefined) return { kind: 'unrecorded' };
  let newest: { exit: AndroidProcessExit; at: number } | undefined;
  for (const exit of probe.exits) {
    if (exit.process !== process) continue;
    const at = localMs(exit.at);
    if (at === undefined) continue;
    const age = now - at;
    if (age < -CLOCK_SLACK_MS || age > startedAgoMs + CLOCK_SLACK_MS) continue;
    if (!newest || at > newest.at) newest = { exit, at };
  }
  if (!newest) return { kind: 'unrecorded' };
  if (newest.exit.reason !== REASON_LOW_MEMORY) return { kind: 'other' };
  return probe.memory ? { kind: 'low-memory', memory: probe.memory } : { kind: 'low-memory' };
}

function gib(kib: number): string {
  return (kib / 1024 / 1024).toFixed(1);
}

/** The refusal a low-memory kill of the starting runner raises; the code leads, as every typed start refusal's does. */
export function androidDeviceLowMemoryMessage(memory?: AndroidDeviceMemory): string {
  const numbers = memory
    ? ` The device has ${gib(memory.totalKiB)} GiB of memory, ${gib(memory.availableKiB)} GiB available after the kill.`
    : '';
  return (
    `${ANDROID_DEVICE_LOW_MEMORY}: the Android device's low-memory killer stopped QaReN's Android runner while it was starting.` +
    `${numbers} The device ran out of memory, not the host running QaReN.`
  );
}
