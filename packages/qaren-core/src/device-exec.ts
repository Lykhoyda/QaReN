import * as child from 'node:child_process';
import { errorMonitor, type EventEmitter } from 'node:events';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { ledger, type Complete } from './qa/fixture/send-ledger.js';

// Only closed verbs may reach the history. In particular, never persist shell arguments.
function deviceVerb(bin: string, args: string[]): string | undefined {
  const [first, second, third, fourth, fifth] = args;
  if (bin === 'xcodebuild') return first === '-version' ? 'version' : 'xcodebuild';
  if (bin === 'simctl' || bin === 'xcrun') {
    if (bin === 'xcrun')
      return first === 'simctl' ? deviceVerb('simctl', args.slice(1)) : 'unknown';
    if (first === 'spawn' && third === 'launchctl' && fourth === 'list' && !fifth)
      return 'launchctl-list';
    if (first === 'io' && third === 'screenshot') return 'screenshot';
    return [
      'appinfo',
      'get_app_container',
      'list',
      'listapps',
      'launch',
      'terminate',
      'spawn',
      'uninstall',
    ].includes(first)
      ? first
      : 'unknown';
  }
  if (bin !== 'adb') return;
  if (first === '-s') return deviceVerb('adb', args.slice(2));
  if (first === 'forward')
    return second === '--remove'
      ? 'forward-remove'
      : second === '--list'
        ? 'forward-list'
        : 'forward';
  if (first === 'exec-out' && second === 'screencap') return 'screenshot';
  if (first === 'shell') {
    if (second === 'am' && ['instrument', 'start', 'force-stop'].includes(third)) return third;
    if (second === 'pm' && ['path', 'list'].includes(third)) return `pm-${third}`;
    return ['getprop', 'pidof', 'dumpsys', 'ps', 'sha256sum', 'monkey', 'input'].includes(second)
      ? second
      : 'unknown';
  }
  return ['install', 'uninstall', 'devices', 'get-state'].includes(first) ? first : 'unknown';
}

const reads = new Set([
  'version',
  'launchctl-list',
  'screenshot',
  'appinfo',
  'get_app_container',
  'list',
  'listapps',
  'forward-list',
  'pm-list',
  'pm-path',
  'getprop',
  'pidof',
  'dumpsys',
  'ps',
  'sha256sum',
  'devices',
  'get-state',
]);

// A timeout or signal can interrupt the host after the device has already acted.
function failure(error: unknown): 'unknown' | 'failed' {
  if (!error || typeof error !== 'object') return 'failed';
  if (('killed' in error && error.killed) || ('signal' in error && error.signal)) return 'unknown';
  if (
    'code' in error &&
    (error.code === null || error.code === 'ETIMEDOUT' || error.code === 'ABORT_ERR')
  )
    return 'unknown';
  // execFileSync also reports null status for a tool it could not start (pid 0).
  return 'status' in error && error.status === null && 'pid' in error && error.pid
    ? 'unknown'
    : 'failed';
}

function exitOutcome(
  code: number | null,
  signal: NodeJS.Signals | null,
  error: unknown,
  killed = false,
) {
  if (signal || killed) return 'unknown';
  if (error) return failure(error);
  return code === null ? 'unknown' : code === 0 ? 'ok' : 'failed';
}

function observe<T>(args: unknown[], execute: (complete?: Complete) => T): T {
  const record = ledger();
  if (!record || typeof args[0] !== 'string') return execute();
  const verb = deviceVerb(basename(args[0]), Array.isArray(args[1]) ? args[1] : []);
  if (!verb) return execute();
  const complete = record.intent({ class: 'device-exec', verb, mutation: !reads.has(verb) });
  try {
    return execute(complete);
  } catch (error) {
    complete(failure(error));
    throw error;
  }
}

export const execFileSync = ((...args: unknown[]) =>
  observe(args, (complete) => {
    const result = Reflect.apply(child.execFileSync, undefined, args);
    complete?.('ok');
    return result;
  })) as typeof child.execFileSync;

export const spawnSync = ((...args: unknown[]) =>
  observe(args, (complete) => {
    const result = Reflect.apply(child.spawnSync, undefined, args);
    complete?.(exitOutcome(result.status, result.signal, result.error));
    return result;
  })) as typeof child.spawnSync;

function start(fn: typeof child.spawn | typeof child.execFile, args: unknown[]) {
  return observe(args, (complete) => {
    const process = Reflect.apply(fn, undefined, args) as child.ChildProcess;
    if (complete) {
      let error: unknown;
      const events: EventEmitter = process;
      events.once(errorMonitor, (cause) => {
        error = cause;
      });
      process.once('close', (code, signal) =>
        complete(exitOutcome(code, signal, error, process.killed)),
      );
    }
    return process;
  });
}

export const spawn = ((...args: unknown[]) => start(child.spawn, args)) as typeof child.spawn;
export const execFile = ((...args: unknown[]) =>
  start(child.execFile, args)) as typeof child.execFile;
Object.defineProperty(execFile, promisify.custom, {
  // Observe the actual child promise even if cancellation has released its caller.
  value: (...args: unknown[]) =>
    observe(args, (complete) => {
      const result = Reflect.apply(promisify(child.execFile), undefined, args);
      if (complete)
        result.then(
          () => complete('ok'),
          (error: unknown) => complete(failure(error)),
        );
      return result;
    }),
});
