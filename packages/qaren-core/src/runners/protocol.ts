import { readFileSync } from 'node:fs';
import type { RunIOSArgs } from './qaren-ios-runner-client.js';
import type { RunAndroidArgs } from './qaren-android-runner-client.js';
import { candidatePluginManifestFiles, firstExistingFile } from './runtime-paths.js';

export const RUNNER_PROTOCOL_VERSION = 2;
export const MIN_SUPPORTED_RUNNER_PROTOCOL = 1;

export type RunnerIncompatibilityReason =
  | 'legacy'
  | 'protocol-older'
  | 'protocol-newer'
  | 'version-skew'
  | 'missing-commands'
  | 'missing-features';

export type RunnerCompatibility =
  | { compatible: true }
  | { compatible: false; reason: RunnerIncompatibilityReason; missing?: string[] };

export const REQUIRED_IOS_COMMANDS = [
  'tap',
  'type',
  // GH #581: exact post-settle fill verification. Gating on this command
  // rejects/rebuilds pre-#581 artifacts whose `type` still blind-types.
  'verifyInput',
  'drag',
  'longPress',
  'pinch',
  'snapshot',
  'screenshot',
  'back',
  'keyboardDismiss',
  'status',
] as const satisfies readonly RunIOSArgs['command'][];

export const REQUIRED_IOS_FEATURES = [
  'EXACT_KEYBOARD_TARGET_GUARD',
  'FILL_EVIDENCE_V1',
  'FOCUSED_REPLACE_V2',
  'HIT_TESTED_DISPATCH_V1',
  'TARGET_FRAME_GUARD_V1',
  'SNAPSHOT_FIDELITY_V1',
  'SYSTEM_ALERT_TAP_V1',
  'SYSTEM_ALERT_TITLE_V1',
  // A changed runner source alone is not rebuilt; requiring what it added is what rebuilds a stale one.
  'OPEN_ALERTS_V1',
  'UNNAMED_ALERTS_V1',
] as const;

export const REQUIRED_ANDROID_FEATURES = [
  'APP_SCOPED_EXACT_INTERACTION',
  'FILL_EVIDENCE_V1',
  // Android's narrower occlusion guard, not the iOS accessibility hit test.
  'DISPATCH_OCCLUSION_GUARD_V1',
  'SYSTEM_ALERT_TAP_V1',
  // V2 counts only enabled, visible, clickable views as same-window covers; the core's React hit test
  // supplies the rest, so a V1 runner (any visible view covers) cannot pair with this core.
  'A11Y_PRESENCE_V2',
  // A runner without it reports no focus, so a focused hidden input would be refused as unfocused.
  'FOCUSED_HIDDEN_INPUT_V1',
  // Without each node's own scrollable report, a navigation wrapper that cannot scroll is still dragged.
  'SCROLLABLE_FACT_V1',
  // A runner without it takes the cover check's screenshot unasked, on a run that withholds screenshots too.
  'COVER_SCREENSHOT_OPT_IN_V1',
  // Without the drawing order, a list under Expo's empty layer is refused wherever a view is listed before it.
  'DRAWING_ORDER_V1',
  // Android omits non-touchable toast windows from accessibility; without the toast probe an absence check misses them.
  'ANDROID_TOAST_V1',
  // A runner without it sends a shared label as if it were a testID, so an app-filled password would count as typed.
  'IDENTIFIER_IS_LABEL_V1',
  // A runner without it loses the field after a refusal, so a refused Fill cannot name its cause.
  'FILL_CAUSE_V1',
  // A runner without it takes no picture of a list's words, so a cover listed before the list is dragged and passed.
  'QA_TEXT_PAINT_V1',
  // A runner without it does not mark the words of a Text with a role such as link, or marks a turned-off field's value as such words.
  'OWN_TEXT_V1',
] as const;

export const REQUIRED_ANDROID_COMMANDS = [
  'tap',
  'type',
  // GH #581: same exact-verification gate as iOS.
  'verifyInput',
  'drag',
  'longPress',
  'pinch',
  'snapshot',
  'screenshot',
  'back',
  'dismissKeyboard',
  'status',
  'systemAlertTap',
] as const satisfies readonly RunAndroidArgs['command'][];

export function classifyRunnerCompatibility(
  health: {
    protocolVersion?: number;
    runnerVersion?: string;
    commands?: string[];
    capabilities?: string[];
  },
  pluginVersion: string | null,
  requiredCommands?: readonly string[],
  requiredFeatures?: readonly string[],
): RunnerCompatibility {
  if (health.protocolVersion === undefined) return { compatible: false, reason: 'legacy' };
  if (health.protocolVersion < MIN_SUPPORTED_RUNNER_PROTOCOL) {
    return { compatible: false, reason: 'protocol-older' };
  }
  if (health.protocolVersion > RUNNER_PROTOCOL_VERSION) {
    return { compatible: false, reason: 'protocol-newer' };
  }
  if (
    pluginVersion !== null &&
    health.runnerVersion !== undefined &&
    health.runnerVersion !== pluginVersion
  ) {
    return { compatible: false, reason: 'version-skew' };
  }
  // GH #418: strict on absence — an artifact that doesn't enumerate commands
  // predates enumeration and by definition predates any newer verb.
  if (requiredCommands !== undefined) {
    const advertised = new Set(health.commands ?? []);
    const missing = requiredCommands.filter((c) => !advertised.has(c));
    if (missing.length > 0) {
      return { compatible: false, reason: 'missing-commands', missing };
    }
  }
  if (requiredFeatures !== undefined) {
    const advertised = new Set(health.capabilities ?? []);
    const missing = requiredFeatures.filter((feature) => !advertised.has(feature));
    if (missing.length > 0) {
      return { compatible: false, reason: 'missing-features', missing };
    }
  }
  return { compatible: true };
}

// Fail-open plugin-version read: null when the manifest can't be read, which
// disables the version-skew check but never blocks a session.
let cachedPluginVersion: string | null | undefined;

export function getPluginVersion(): string | null {
  if (cachedPluginVersion !== undefined) return cachedPluginVersion;
  try {
    const manifestPath = firstExistingFile(candidatePluginManifestFiles());
    if (!manifestPath) {
      cachedPluginVersion = null;
      return cachedPluginVersion;
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { version?: string };
    cachedPluginVersion = typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    cachedPluginVersion = null;
  }
  return cachedPluginVersion;
}

export function _setPluginVersionForTest(v: string | null | undefined): void {
  cachedPluginVersion = v;
}
