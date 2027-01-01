import { currentInputs } from './inputs.js';
import { tryRawScreenshot } from '../handlers/device-screenshot-raw.js';
import { captureRunnerScreenshot } from '../runners/qaren-ios-runner-client.js';

export async function captureQaScreenshot(
  platform: 'ios' | 'android',
  path: string,
  deviceId: string | undefined,
  appId: string,
  videoPolicy?: 'strict' | 'non-strict' | 'undeclared',
  // The iOS runner answers one command at a time, so a capture beside the walk's reads goes through simctl.
  beside?: boolean,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const inputs = currentInputs();
  if (inputs?.hasInputs && (videoPolicy !== 'non-strict' || inputs.hasStrictInputs))
    return { ok: false, reason: 'WITHHELD_PRIVATE_INPUT' };
  if (platform === 'ios') {
    if (!deviceId) return { ok: false, reason: 'TARGET_IDENTITY_UNAVAILABLE' };
    if (beside) return tryRawScreenshot(platform, path, deviceId);
    return (await captureRunnerScreenshot(deviceId, appId, path))
      ? { ok: true }
      : { ok: false, reason: 'RUNNER_SCREENSHOT_UNAVAILABLE' };
  }
  return tryRawScreenshot(platform, path, deviceId);
}
