#!/usr/bin/env node
// Runs the launch tests of packages/qaren-cli/tests/pnpm_launch.rs with a real pnpm release. They prove something only
// where that release moves a command, so this script first shows, in the same place, that the exact release is the one in
// use, that there is no terminal, and that a plain start does move the command. It accepts the tests only when each one
// ran, passed and used that pnpm.
//
//   node scripts/ci-newer-pnpm.mts <pnpm version> <folder of that install> <test command...>
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const TESTS = [
  'every_launch_keeps_the_pnpm_command_in_the_group_qaren_records_and_ends',
  'metro_stays_in_its_group_after_the_qaren_that_started_it_has_exited',
  'a_killed_qaren_leaves_no_install_and_no_metro_it_did_not_record',
  'a_command_that_uses_the_private_terminal_neither_hangs_nor_leaves_what_it_prints',
  'what_a_finished_command_leaves_running_is_ended_or_named',
  'what_a_command_leaves_is_named_when_no_other_program_can_start',
  'a_worker_outside_the_group_of_a_stopped_command_is_named',
  'a_command_whose_terminal_reader_dies_ends',
];

class Refusal extends Error {}

function hasTerminal(): boolean {
  try {
    closeSync(openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
}

function output(
  what: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.status !== 0) throw new Refusal(`SETUP: ${what} failed`);
  return result.stdout.trim();
}

function group(text: string): string {
  const last = text.split('\n').at(-1)?.trim() ?? '';
  if (!/^\d+$/.test(last)) throw new Refusal(`SETUP: not a process group: '${last}'`);
  return last;
}

function run(version: string, install: string, command: string[], work: string): void {
  const bin = join(resolve(install), 'node_modules', '.bin');
  const pnpm = join(bin, 'pnpm');
  const env = { ...process.env, QAREN_TEST_PNPM: pnpm, PATH: `${bin}:${process.env.PATH}` };
  writeFileSync(join(work, 'package.json'), '{"private":true}\n');
  const first = output('command -v pnpm', '/bin/sh', ['-c', 'command -v pnpm'], work, env);
  if (first !== pnpm) throw new Refusal(`SETUP: ${pnpm} is not the first pnpm on PATH: ${first}`);
  const found = output('pnpm --version', pnpm, ['--version'], work, env);
  if (found !== version) throw new Refusal(`SETUP: this is pnpm ${found}, not ${version}`);
  if (hasTerminal()) {
    throw new Refusal('SETUP: there is a terminal here, so the tests would prove nothing');
  }
  const own = group(output('ps', 'ps', ['-o', 'pgid=', '-p', String(process.pid)], work, env));
  const ask = ['--silent', 'exec', 'sh', '-c', 'ps -o pgid= -p $$'];
  const moved = group(output('a plain pnpm exec', pnpm, ask, work, env));
  if (own === moved) {
    throw new Refusal(
      `SETUP: pnpm ${version} keeps the group without a terminal, so the tests would prove nothing`,
    );
  }
  console.log(
    `pnpm ${version}: this script is in group ${own}, a plain command moved to ${moved}, no terminal`,
  );

  const [program, ...args] = command;
  const tests = spawnSync(program, [...args, ...TESTS, '--exact', '--show-output'], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // The output of a failed test must reach the log whole.
    maxBuffer: 256 * 1024 * 1024,
  });
  if (tests.status !== 0) {
    console.log(`${tests.stdout ?? ''}${tests.stderr ?? ''}`);
    throw new Refusal(`a launch test failed with pnpm ${version}: ${tests.error ?? tests.status}`);
  }
  const lines = tests.stdout.split('\n');
  console.log(lines.filter((line) => line.startsWith('test ')).join('\n'));
  for (const name of TESTS) {
    if (!lines.includes(`test ${name} ... ok`)) throw new Refusal(`DID_NOT_RUN: ${name}`);
  }
  if (!lines.includes(`pnpm under test: ${pnpm}`)) {
    throw new Refusal(`DID_NOT_RUN: the tests used the stand-in, not pnpm ${version}`);
  }
}

const [version, install, ...command] = process.argv.slice(2);
if (!version || !install || command.length === 0) {
  console.error(
    'usage: node scripts/ci-newer-pnpm.mts <pnpm version> <folder of that install> <test command...>',
  );
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'ci-newer-pnpm-'));
try {
  run(version, install, command, work);
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.log(`::error title=Newer pnpm::${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
