import type { ToolErrorCode } from '../types.js';
import { ANDROID_RUNNER_MIGRATION_BLOCKED } from './android-runner-identity.js';
import { PLAY_PROTECT_REFUSAL, playProtectRefusalText } from './play-protect-prompt.js';

/**
 * The typed refusals a device runner start raises as an error whose message begins with its code.
 * Every place that turns a failed start into a result line reads the code here, so a new refusal
 * is named once. Pure.
 */
export interface RunnerStartRefusal {
  code: ToolErrorCode;
  /** The result line's text. */
  text: string;
}

// The runner is on the device, but this build cannot use it.
const COMPATIBILITY_REFUSALS = [
  'RUNNER_COMMANDS_STALE',
  'RUNNER_PROTOCOL_MISMATCH',
  'RUNNER_OWNERSHIP_MISMATCH',
] as const satisfies readonly ToolErrorCode[];

/** The runner apps could not be put on the device. Every start site names these. */
export function runnerInstallRefusal(message: string): RunnerStartRefusal | undefined {
  if (message.startsWith(ANDROID_RUNNER_MIGRATION_BLOCKED))
    return { code: ANDROID_RUNNER_MIGRATION_BLOCKED, text: message };
  if (message.startsWith('RUNNER_INSTALL_BLOCKED'))
    return { code: 'RUNNER_INSTALL_BLOCKED', text: message };
  // The Play Protect text goes without its code, which the result line already carries.
  const playProtect = playProtectRefusalText(message);
  return playProtect === undefined ? undefined : { code: PLAY_PROTECT_REFUSAL, text: playProtect };
}

/** Any typed refusal of a runner start; undefined for a failure with no code of its own. */
export function runnerStartRefusal(message: string): RunnerStartRefusal | undefined {
  const code = COMPATIBILITY_REFUSALS.find((prefix) => message.startsWith(prefix));
  return code ? { code, text: message } : runnerInstallRefusal(message);
}
