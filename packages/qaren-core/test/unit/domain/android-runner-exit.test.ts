import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  androidDeviceLowMemoryMessage,
  androidRunnerExitProbeCommand,
  classifyAndroidRunnerExit,
  parseAndroidRunnerExitProbe,
} from '../../../dist/domain/android-runner-exit.js';
import { runnerStartRefusal } from '../../../dist/domain/runner-start-refusal.js';

const RUNNER = 'dev.lykhoyda.qaren.androidrunner';

// The shape an API 37 emulator prints for `dumpsys activity exit-info <package>`, newest first.
function probe(now: string, records: Array<[at: string, reason: string]>, memory = true): string {
  return [
    '__qaren_now__',
    now,
    'ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)',
    'Last Timestamp of Persistence Into Persistent Storage: 2026-12-09 11:30:20.202',
    `  package: ${RUNNER}`,
    '    Historical Process Exit for uid=10190',
    ...records.flatMap(([at, reason], index) => [
      `        ApplicationExitInfo #${index}:`,
      `          timestamp=${at} pid=${4000 + index} realUid=10190 packageUid=10190 definingUid=10190 user=0`,
      `          process=${RUNNER} reason=${reason} subreason=0 (UNKNOWN) status=0`,
      '          importance=400 pss=0.00 rss=96MB state=empty trace=null',
      '          description=null',
    ]),
    '__qaren_meminfo__',
    ...(memory ? ['MemTotal:        4008368 kB', 'MemAvailable:     210944 kB'] : []),
  ].join('\n');
}

test('the probe reads the device clock, the runner exit records and the device memory in one shell call', () => {
  const command = androidRunnerExitProbeCommand(RUNNER);
  assert.match(command, /dumpsys activity exit-info dev\.lykhoyda\.qaren\.androidrunner/);
  assert.match(command, /\/proc\/meminfo/);
  const parsed = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:49:58', [['2026-12-09 11:49:57.123', '3 (LOW_MEMORY)']]),
  );
  assert.deepEqual(parsed, {
    now: '2026-12-09 11:49:58',
    exits: [{ process: RUNNER, reason: 3, at: '2026-12-09 11:49:57.123' }],
    memory: { totalKiB: 4008368, availableKiB: 210944 },
  });
});

test('a low-memory kill recorded since this start is the cause, with the device memory', () => {
  const read = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:49:58', [
      ['2026-12-09 11:49:57.123', '3 (LOW_MEMORY)'],
      ['2026-12-09 10:02:11.000', '4 (CRASH)'],
    ]),
  );
  assert.deepEqual(classifyAndroidRunnerExit(read, RUNNER, 1_500), {
    kind: 'low-memory',
    memory: { totalKiB: 4008368, availableKiB: 210944 },
  });
  // The clock is read to the second, so a kill in the same second still counts.
  const sameSecond = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:49:57', [['2026-12-09 11:49:57.900', '3 (LOW_MEMORY)']], false),
  );
  assert.deepEqual(classifyAndroidRunnerExit(sameSecond, RUNNER, 200), { kind: 'low-memory' });
});

test('only the newest exit since this start decides, and any other reason is not low memory', () => {
  const crashAfterKill = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:50:10', [
      ['2026-12-09 11:50:09.500', '4 (CRASH)'],
      ['2026-12-09 11:50:05.000', '3 (LOW_MEMORY)'],
    ]),
  );
  assert.deepEqual(classifyAndroidRunnerExit(crashAfterKill, RUNNER, 8_000), { kind: 'other' });
  const signalled = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:50:10', [['2026-12-09 11:50:09.500', '10 (USER_REQUESTED)']]),
  );
  assert.deepEqual(classifyAndroidRunnerExit(signalled, RUNNER, 3_000), { kind: 'other' });
});

test('an older kill, another process, an unreadable clock or no record leaves the cause unrecorded', () => {
  const older = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:49:58', [['2026-12-09 11:40:00.000', '3 (LOW_MEMORY)']]),
  );
  assert.deepEqual(classifyAndroidRunnerExit(older, RUNNER, 5_000), { kind: 'unrecorded' });
  const kill = parseAndroidRunnerExitProbe(
    probe('2026-12-09 11:49:58', [['2026-12-09 11:49:57.123', '3 (LOW_MEMORY)']]),
  );
  assert.deepEqual(classifyAndroidRunnerExit(kill, 'com.example.app', 5_000), {
    kind: 'unrecorded',
  });
  // A record dated ahead of the device clock is not this start's either.
  assert.deepEqual(
    classifyAndroidRunnerExit(
      parseAndroidRunnerExitProbe(
        probe('2026-12-09 11:49:50', [['2026-12-09 11:49:57.123', '3 (LOW_MEMORY)']]),
      ),
      RUNNER,
      5_000,
    ),
    { kind: 'unrecorded' },
  );
  const noClock = parseAndroidRunnerExitProbe(
    probe('Wed Dec  9 11:49:58 CET 2026', [['2026-12-09 11:49:57.123', '3 (LOW_MEMORY)']]),
  );
  assert.equal(noClock.now, undefined);
  assert.deepEqual(classifyAndroidRunnerExit(noClock, RUNNER, 5_000), { kind: 'unrecorded' });
  // Before API 30 the command is unknown and prints no record.
  const oldDevice = parseAndroidRunnerExitProbe(
    '__qaren_now__\n2026-12-09 11:49:58\nUnknown dumpsys activity command: exit-info\n__qaren_meminfo__\nMemTotal: 2000000 kB\nMemAvailable: 10000 kB\n',
  );
  assert.deepEqual(oldDevice.exits, []);
  assert.deepEqual(classifyAndroidRunnerExit(oldDevice, RUNNER, 5_000), { kind: 'unrecorded' });
});

test('the low-memory refusal is typed, names the device memory and clears the host', () => {
  const message = androidDeviceLowMemoryMessage({ totalKiB: 4008368, availableKiB: 210944 });
  assert.equal(
    message,
    "ANDROID_DEVICE_LOW_MEMORY: the Android device's low-memory killer stopped QaReN's Android runner while it was starting. The device has 3.8 GiB of memory, 0.2 GiB available after the kill. The device ran out of memory, not the host running QaReN.",
  );
  assert.deepEqual(runnerStartRefusal(`${message}; runner cleanup also failed: x`), {
    code: 'ANDROID_DEVICE_LOW_MEMORY',
    text: `${message.slice('ANDROID_DEVICE_LOW_MEMORY: '.length)}; runner cleanup also failed: x`,
  });
  assert.equal(
    androidDeviceLowMemoryMessage(),
    "ANDROID_DEVICE_LOW_MEMORY: the Android device's low-memory killer stopped QaReN's Android runner while it was starting. The device ran out of memory, not the host running QaReN.",
  );
});
