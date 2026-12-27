import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoTimeLeft } from '../../dist/domain/cancellation.js';
import {
  androidAppProcessId,
  androidAppProcessIds,
  androidProcessParents,
} from '../../dist/handlers/device-session.js';

const APP = 'com.rndevagent.testapp';

const sequence = (reads: { stdout: string; code?: unknown; stderr?: string }[]) => {
  const queue = [...reads];
  const calls: string[][] = [];
  const waits: number[] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    const next = queue.shift() ?? { stdout: '', code: 1, stderr: '' };
    return { code: next.code ?? 0, stdout: next.stdout, stderr: next.stderr ?? '' };
  };
  const pause = async (ms: number) => {
    waits.push(ms);
  };
  return { run, pause, calls, waits };
};

test('P1 one pid is the app process, read on the exact serial', async () => {
  const fake = sequence([{ stdout: '4321\n' }]);
  assert.equal(await androidAppProcessId('com.rndevagent.testapp', 'emulator-5554', fake), 4321);
  assert.deepEqual(fake.calls, [
    ['-s', 'emulator-5554', 'shell', 'pidof', 'com.rndevagent.testapp'],
  ]);
  assert.deepEqual(fake.waits, []);
});

test('P2 two empty reads a second apart mean not running', async () => {
  const fake = sequence([
    { stdout: '', code: 1 },
    { stdout: '', code: 1 },
  ]);
  assert.equal(
    await androidAppProcessId('com.rndevagent.testapp', 'emulator-5554', fake),
    undefined,
  );
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(fake.waits, [1000]);
});

// Source: the report that healthy Android apps were refused because a process they had just forked was listed beside
// them. Ids and parents recorded on API 34 and 36 emulators.
const PS = '  PID  PPID\n';

test('P3 a process the app has just forked is not a second app', async () => {
  const beside = ` 8195   349\n 8321  8195\n`;
  for (const [label, reads, app, waits] of [
    ['still running', [{ stdout: '8195 8321\n' }, { stdout: `${PS}${beside}` }], 8195, [1000]],
    ['already ended', [{ stdout: '6956 7074\n' }, { stdout: `${PS} 6956   349\n` }], 6956, [1000]],
    [
      'listed as the app starts',
      [{ stdout: '', code: 1 }, { stdout: '8195 8321\n' }, { stdout: `${PS}${beside}` }],
      8195,
      [1000, 1000],
    ],
  ] as const) {
    const fake = sequence([...reads]);
    assert.equal(await androidAppProcessId(APP, 'emulator-5554', fake), app, label);
    assert.equal(fake.calls.length, reads.length, label);
    assert.deepEqual(fake.waits, waits, label);
  }
});

test('P7 several ids that do not come down to one app say why', async () => {
  for (const [ids, parents, cause] of [
    // Main and work profile.
    [
      '4583 6477',
      { stdout: `${PS} 4583   473\n 6477   473\n` },
      /^more than one process of the app/,
    ],
    ['8195 8321', { stdout: PS, code: 1 }, /^the app's process ended/],
    [
      '8195 8321',
      { stdout: '', code: 1, stderr: 'error: device offline' },
      /^the processes' parents could not be read$/,
    ],
  ] as const) {
    const fake = sequence([{ stdout: `${ids}\n` }, parents]);
    await assert.rejects(androidAppProcessId(APP, 'emulator-5554', fake), { message: cause });
  }
});

test('P8 a known app is the same while it is listed and another one when it is not, in one answer', async () => {
  for (const [ids, found] of [
    ['8195 8321', 8195],
    ['8321 8195', 8195],
    ['4813 4902', 4813],
    ['4813', 4813],
  ] as const) {
    const fake = sequence([{ stdout: `${ids}\n` }]);
    assert.equal(
      await androidAppProcessId(APP, 'emulator-5554', { ...fake, known: 8195 }),
      found,
      ids,
    );
    assert.deepEqual([fake.calls.length, fake.waits], [1, []], ids);
  }
  const gone = sequence([]);
  assert.equal(
    await androidAppProcessId(APP, 'emulator-5554', { ...gone, known: 8195 }),
    undefined,
  );
});

test('P9 the second look is not started when the caller has no time left for it', async () => {
  const fake = sequence([{ stdout: '8195 8321\n' }]);
  await assert.rejects(
    androidAppProcessId(APP, 'emulator-5554', { ...fake, until: performance.now() + 1000 }),
    NoTimeLeft,
  );
  assert.deepEqual([fake.calls.length, fake.waits], [1, []]);
});

test('P4 a failed read rejects', async () => {
  const fake = sequence([{ stdout: '', code: 255, stderr: 'error: device offline' }]);
  await assert.rejects(androidAppProcessId('com.rndevagent.testapp', 'emulator-5554', fake));
  assert.deepEqual(fake.waits, []);
});

test('P5 an app id or serial that is not exact is refused before adb runs', async () => {
  const fake = sequence([{ stdout: '1\n' }]);
  await assert.rejects(androidAppProcessId('com.app; reboot', 'emulator-5554', fake));
  await assert.rejects(androidAppProcessId('com.rndevagent.testapp', '', fake));
  assert.deepEqual(fake.calls, []);
});

test('P6 one empty read followed by a pid returns that pid', async () => {
  const fake = sequence([{ stdout: '', code: 1 }, { stdout: '4321\n' }]);
  assert.equal(await androidAppProcessId('com.rndevagent.testapp', 'emulator-5554', fake), 4321);
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(fake.waits, [1000]);
});

// R22 of the Android restart guard plan. Outputs recorded on API 30, 34 and 36 emulators.
test('R22 the walk reads every id one pidof answer prints, until the caller deadline', async () => {
  const asked: [string[], number][] = [];
  const answering =
    (stdout: string, code = 0, stderr = '', killed = false) =>
    async (args: string[], until: number) => {
      asked.push([args, until]);
      return { code, stdout, stderr, killed };
    };
  assert.deepEqual(
    await androidAppProcessIds(APP, 'emulator-5554', 1000, answering('4583 6477\n')),
    [4583, 6477],
  );
  assert.deepEqual(asked, [[['-s', 'emulator-5554', 'shell', 'pidof', APP], 1000]]);
  assert.deepEqual(await androidAppProcessIds(APP, 'emulator-5554', 1000, answering('', 1)), []);
  await assert.rejects(
    androidAppProcessIds(APP, 'emulator-5554', 1000, answering('', 1, 'error: device offline')),
  );
  await assert.rejects(
    androidAppProcessIds(APP, 'emulator-5554', 1000, answering('4583\n', 0, '', true)),
  );
});

test('R22 ps answers with the parent of each id that still runs', async () => {
  const asked: [string[], number][] = [];
  const parents = (
    stdout: string,
    {
      code = 0,
      stderr = '',
      killed = false,
    }: { code?: unknown; stderr?: string; killed?: boolean } = {},
  ) =>
    androidProcessParents([6956, 7074], 'emulator-5554', 5000, async (args, until) => {
      asked.push([args, until]);
      return { code, stdout, stderr, killed };
    });
  assert.deepEqual(
    await parents('  PID  PPID\n 6956   349\n 7074  6956\n'),
    new Map([
      [6956, 349],
      [7074, 6956],
    ]),
  );
  assert.deepEqual(asked, [
    [['-s', 'emulator-5554', 'shell', 'ps', '-o', 'PID,PPID', '-p', '6956,7074'], 5000],
  ]);
  // The child has ended: only the app's row is left.
  assert.deepEqual(await parents('  PID  PPID\n 6956   349\n'), new Map([[6956, 349]]));
  // Nothing runs: Android 11 prints its wider header and exits 0, Android 14 and later exit 1.
  assert.deepEqual(await parents('  PID   PPID\n'), new Map());
  assert.deepEqual(await parents('  PID  PPID\n', { code: 1 }), new Map());
  await assert.rejects(parents('', { code: 1, stderr: 'error: device offline' }));
  await assert.rejects(parents('  PID  PPID\n 6956   349\n', { killed: true }));
});
