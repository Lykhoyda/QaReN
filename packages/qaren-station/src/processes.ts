import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

export interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  seconds?: number;
}

const HELPER_SECONDS = 120;

// For short helper commands. A command that cannot start or is stopped at its limit has no code.
export function run(command: string, args: string[], options: RunOptions): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Not spawn's own `timeout`: for a command that cannot start, its timer stays and keeps this
    // process alive until it ends.
    const limit = setTimeout(
      () => child.kill('SIGKILL'),
      (options.seconds ?? HELPER_SECONDS) * 1000,
    );
    const end = (result: Result) => {
      clearTimeout(limit);
      resolve(result);
    };
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
    child.on('error', (error) => end({ code: null, stdout, stderr: String(error) }));
    child.on('close', (code) => end({ code, stdout, stderr }));
  });
}

export interface LongOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: string;
  stderr: string;
  limitSeconds: number;
  graceSeconds: number;
  onSpawn?: (child: ChildProcess) => void;
}

// For `qaren pr` and `qaren publish`. Output goes to files, so a receipt written after this process
// died is still there for the next one.
export function runToFiles(
  command: string,
  args: string[],
  options: LongOptions,
): Promise<{ timedOut: boolean }> {
  const out = openSync(options.stdout, 'w', 0o600);
  const err = openSync(options.stderr, 'w', 0o600);
  return new Promise((resolve) => {
    let timedOut = false;
    let kill: NodeJS.Timeout | undefined;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', out, err],
    });
    closeSync(out);
    closeSync(err);
    options.onSpawn?.(child);
    const limit = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), options.graceSeconds * 1000);
    }, options.limitSeconds * 1000);
    const end = () => {
      clearTimeout(limit);
      clearTimeout(kill);
      resolve({ timedOut });
    };
    child.on('error', end);
    child.on('exit', end);
  });
}

// Looks for processes a dead station left behind. It only looks: a process that is not this
// station's child is waited for, never signalled.
export async function commandLines(env: NodeJS.ProcessEnv): Promise<string[]> {
  const listed = await run('/bin/ps', ['-axww', '-o', 'command='], { env });
  if (listed.code !== 0) throw new Error('cannot list processes');
  return listed.stdout.split('\n');
}
