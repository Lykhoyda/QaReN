import type { ToolErrorCode } from '../types.js';
import { PLAY_PROTECT_REFUSAL, playProtectRefusalText } from './play-protect-prompt.js';
import { ANDROID_RUNNER_ARTIFACT_UNAVAILABLE } from './android-runner-build.js';
import { ANDROID_DEVICE_LOW_MEMORY } from './android-runner-exit.js';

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

/**
 * The runner apps could not be put on the device, their packaged bytes are unproven, or the device
 * itself stopped the runner while it started. Every start site names these.
 */
export function runnerDeviceRefusal(message: string): RunnerStartRefusal | undefined {
  if (message.startsWith('RUNNER_INSTALL_BLOCKED'))
    return { code: 'RUNNER_INSTALL_BLOCKED', text: message };
  // These texts go without their code, which the result line already carries.
  for (const code of [ANDROID_RUNNER_ARTIFACT_UNAVAILABLE, ANDROID_DEVICE_LOW_MEMORY] as const)
    if (message.startsWith(`${code}: `)) return { code, text: message.slice(code.length + 2) };
  const playProtect = playProtectRefusalText(message);
  return playProtect === undefined ? undefined : { code: PLAY_PROTECT_REFUSAL, text: playProtect };
}

// The phone's team could not sign the runner; the text names the cause's own next step.
const SIGNING_REFUSALS = ['IOS_RUNNER_SIGNING_FAILED'] as const satisfies readonly ToolErrorCode[];

/** Any typed refusal of a runner start; undefined for a failure with no code of its own. */
export function runnerStartRefusal(message: string): RunnerStartRefusal | undefined {
  const code = [...COMPATIBILITY_REFUSALS, ...SIGNING_REFUSALS].find((prefix) =>
    message.startsWith(prefix),
  );
  return code ? { code, text: message } : runnerDeviceRefusal(message);
}
