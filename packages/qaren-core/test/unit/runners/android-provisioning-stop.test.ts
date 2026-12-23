// A cancelled Android runner build must end its own children and say so. Real processes,
// because only macOS's own ps lists itself in the caller's group and shows a process that is ending.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withAndroidRunnerApkLock } from '../../../dist/runners/android-runner-apk-lock.js';
import { ENDING, psState, unreadTerminals, untilEnding } from '../../helpers/ending-process.ts';

const macOS = { skip: process.platform !== 'darwin', timeout: 20_000 };
const dist = new URL('../../../dist/', import.meta.url).href;

// Leads its own process group, as the CLI starts the core. SLOW names one read of the stop that then
// runs a command which outlives the read's own time limit, once.
const CORE = `
import child, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
const [dist, slow, fill] = process.argv.slice(1);
const { probeProcessBirth } = await import(dist + 'lifecycle/process-birth.js');
const { stopAndroidProvisioningChildren } = await import(dist + 'runners/android-provisioning-processes.js');
const writer = spawn('/bin/bash', ['-c', fill + ' echo ready; read -r _'], { stdio: ['pipe', 'pipe', 'inherit'] });
await once(writer.stdout, 'data');
const { birth } = probeProcessBirth(process.pid);
let slowed = 0;
for (const name of ['execFileSync', 'spawnSync']) {
  const real = child[name];
  child[name] = (command, args, options) => {
    const read = command === '/bin/zsh' ? 'identity' : args[0] === '-axo' ? 'list' : 'state';
    if (slowed || read !== slow || !(read === 'list' || args.includes(String(writer.pid)))) return real(command, args, options);
    slowed += 1;
    return real('/bin/sleep', ['20'], options);
  };
}
syncBuiltinESMExports();
const stopped = await stopAndroidProvisioningChildren(birth, process.pid);
const { stdout } = spawnSync('/bin/ps', ['-p', String(writer.pid), '-o', 'state='], { encoding: 'utf8' });
console.log(JSON.stringify({ stopped, slowed, writer: stdout.trim() || writer.signalCode }));
process.exit();
`;

async function stopInOwnGroup({ slow = '', fill = '' } = {}) {
  const core = spawn(
    process.execPath,
    ['--input-type=module', '-e', CORE, '--', dist, slow, fill],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: true },
  );
  try {
    let output = '';
    for await (const chunk of core.stdout) output += String(chunk);
    return JSON.parse(output) as { stopped: boolean; slowed: number; writer: string };
  } finally {
    try {
      process.kill(-core.pid!, 'SIGKILL');
    } catch {}
  }
}

test('the stop ends a child of its own group and succeeds', { timeout: 20_000 }, async () => {
  assert.deepEqual(await stopInOwnGroup(), { stopped: true, slowed: 0, writer: 'SIGKILL' });
});

for (const slow of ['list', 'state', 'identity']) {
  test(`one ${slow} read that runs out of time does not end the stop`, macOS, async () => {
    assert.deepEqual(await stopInOwnGroup({ slow }), {
      stopped: true,
      slowed: 1,
      writer: 'SIGKILL',
    });
  });
}

test('the stop does not wait for a killed child that is still ending', macOS, async () => {
  const terminals = await unreadTerminals();
  try {
    const { stopped, writer } = await stopInOwnGroup({ fill: terminals.fill });
    assert.equal(stopped, true);
    assert.match(writer, ENDING, 'the child was no longer ending when the stop returned');
  } finally {
    terminals.free();
  }
});

test('a caller takes the APK lock of an owner that is still ending', macOS, async () => {
  const lock = join(mkdtempSync(join(tmpdir(), 'qaren-apk-owner-')), 'lock');
  const terminals = await unreadTerminals();
  const owner = spawn(
    '/bin/bash',
    [
      '-c',
      `${terminals.fill} exec "$@"`,
      'owner',
      process.execPath,
      '--input-type=module',
      '-e',
      `const { withAndroidRunnerApkLock } = await import(process.argv[1]);
       await withAndroidRunnerApkLock(process.argv[2], async () => {
         console.log('held');
         await new Promise((resolve) => setTimeout(resolve, 60_000));
       });`,
      '--',
      `${dist}runners/android-runner-apk-lock.js`,
      lock,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: true },
  );
  try {
    await once(owner.stdout, 'data');
    owner.kill('SIGKILL');
    await untilEnding(owner.pid!);
    assert.equal(await withAndroidRunnerApkLock(lock, async () => 'installed'), 'installed');
    assert.match(psState(owner.pid!), ENDING, 'the owner had ended before the caller got the lock');
  } finally {
    owner.kill('SIGKILL');
    terminals.free();
  }
});
