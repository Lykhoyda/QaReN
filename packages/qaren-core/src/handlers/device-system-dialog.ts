import type { ToolResult } from '../utils.js';
import type { ToolErrorCode } from '../types.js';
import { isAbort } from '../domain/cancellation.js';
import { QaDispatchError, type QaDispatchContext } from '../domain/qa-dispatch.js';
import { okResult, failResult, warnResult } from '../utils.js';
import { extractMutationDisposition, fetchSnapshotNodes } from './device-interact.js';
import type { SnapshotFetchResult } from './device-interact.js';
import { hasActiveSession, getActiveSession, runNative } from '../agent-device-wrapper.js';
import { getAndroidRunnerCapabilities } from '../runners/qaren-android-runner-client.js';

// iOS dialog button labels. Note: "Don't Allow" uses U+2019 typographic apostrophe,
// not ASCII '. Both spellings are listed because labels match exactly.
const APOSTROPHE_ASCII = "'";
const APOSTROPHE_CURLY = '\u2019';

const ACCEPT_LABELS_IOS = [
  'Allow',
  'Allow Once',
  'Allow While Using App',
  'OK',
  'Open',
  'Continue',
  'Yes',
  'Accept',
];

const DISMISS_LABELS_IOS_BASE = ['Cancel', 'No', 'Deny', 'Not Now', 'Reject'];

const DISMISS_LABELS_IOS = [
  ...DISMISS_LABELS_IOS_BASE,
  `Don${APOSTROPHE_ASCII}t Allow`,
  `Don${APOSTROPHE_CURLY}t Allow`,
];

const ACCEPT_LABELS_ANDROID = [
  'Allow',
  'ALLOW',
  'While using the app',
  'Only this time',
  'OK',
  'Open',
  'Continue',
  'Yes',
];

const DISMISS_LABELS_ANDROID = [
  'Deny',
  'DENY',
  'Cancel',
  'CANCEL',
  'No',
  'Not now',
  `Don${APOSTROPHE_ASCII}t allow`,
  `Don${APOSTROPHE_CURLY}t allow`,
];

export interface SystemDialogArgs {
  qaContext: QaDispatchContext;
  platform: 'ios' | 'android';
  note?(line: string): void;
}

// GH #545 test seams — same pattern as dev-client-picker.ts: production code
// calls through these indirections so unit tests can swap mocks without
// touching the fast-runner or a live session.
let fetchSnapshotNodesFn: typeof fetchSnapshotNodes = fetchSnapshotNodes;
type TapSystemAlert = (label: string, qaContext: QaDispatchContext) => Promise<ToolResult>;
const tapSystemAlert: TapSystemAlert = (label, qaContext) =>
  runNative(['system-alert-tap', label], { qaContext });
let tapSystemAlertFn: TapSystemAlert = tapSystemAlert;
// The platform of the active session whose runner taps a system alert by its label.
type DialogRunner = () => 'ios' | 'android' | null;
const dialogRunner: DialogRunner = () => {
  if (!hasActiveSession()) return null;
  const platform = getActiveSession()?.platform;
  if (platform === 'ios') return 'ios';
  return platform === 'android' && getAndroidRunnerCapabilities().includes('SYSTEM_ALERT_TAP_V1')
    ? 'android'
    : null;
};
let dialogRunnerFn: DialogRunner = dialogRunner;

export function _setFetchSnapshotNodesForTest(fn: typeof fetchSnapshotNodes): void {
  fetchSnapshotNodesFn = fn;
}
export function _resetFetchSnapshotNodesForTest(): void {
  fetchSnapshotNodesFn = fetchSnapshotNodes;
}
export function _setTapSystemAlertForTest(fn: TapSystemAlert): void {
  tapSystemAlertFn = fn;
}
export function _resetTapSystemAlertForTest(): void {
  tapSystemAlertFn = tapSystemAlert;
}
export function _setDialogRunnerForTest(platform: 'ios' | 'android' | null): void {
  dialogRunnerFn = () => platform;
}
export function _resetDialogRunnerForTest(): void {
  dialogRunnerFn = dialogRunner;
}

export interface RunnerDialogOutcome {
  tapped: boolean;
  matchedLabel?: string;
  dialogTitle?: string;
  availableButtons?: string[];
  tappedRect?: { x: number; y: number; width: number; height: number };
  refusal?: { code: ToolErrorCode; message: string; mutation: 'none' | 'observed' };
}

function tapProof(result: ToolResult): {
  tappedLabel?: unknown;
  tappedRect?: unknown;
  alertClosed?: unknown;
} {
  try {
    const data = (JSON.parse(result.content[0]?.text ?? '{}') as { data?: unknown }).data;
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function isRect(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every(
    (k) => typeof r[k] === 'number' && Number.isFinite(r[k]),
  );
}

// One chosen label, one dispatch: the runner taps that dialog button element, never a coordinate.
async function tapNamedButton(
  label: string,
  qaContext: QaDispatchContext,
  why: { unnamed: string; open: string },
): Promise<RunnerDialogOutcome> {
  let tap: ToolResult;
  try {
    tap = await tapSystemAlertFn(label, qaContext);
  } catch (error) {
    qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    throw error;
  }
  qaContext.assertComplete();
  if (tap.isError) {
    if (extractMutationDisposition(tap) !== 'none')
      qaContext.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    const { code, error } = JSON.parse(tap.content[0]?.text ?? '{}') as {
      code?: ToolErrorCode;
      error?: string;
    };
    return {
      tapped: false,
      refusal: {
        code: code ?? 'DIALOG_TAP_UNPROVEN',
        message: error ?? 'the alert button tap was refused; nothing was tapped',
        mutation: 'none',
      },
    };
  }
  const proof = tapProof(tap);
  const unproven = (reason: string): RunnerDialogOutcome => ({
    tapped: false,
    refusal: {
      code: 'DIALOG_TAP_UNPROVEN',
      message: `DIALOG_TAP_UNPROVEN: ${reason}`,
      mutation: 'observed',
    },
  });
  if (proof.tappedLabel !== label || !isRect(proof.tappedRect)) return unproven(why.unnamed);
  if (proof.alertClosed !== true) return unproven(why.open);
  return { tapped: true, matchedLabel: label, tappedRect: proof.tappedRect };
}

// closed: tapped, and the alert left. open: tapped or perhaps tapped, and the alert was not seen to leave.
// other: the alert has another title than the one asked for, or not that one button; nothing was tapped.
// unread: no usable answer, or the alert changed before the tap; the caller may ask again.
export type SystemAlertAnswer = 'closed' | 'open' | 'no-alert' | 'other' | 'unread';

export function systemAlertAnswer(result: ToolResult, label: string): SystemAlertAnswer {
  if (!result.isError) {
    const proof = tapProof(result);
    if (proof.tappedLabel !== label) return 'unread';
    return proof.alertClosed === true ? 'closed' : 'open';
  }
  let code: unknown;
  try {
    code = (JSON.parse(result.content[0]?.text ?? '{}') as { code?: unknown }).code;
  } catch {
    return 'unread';
  }
  switch (code) {
    case 'SYSTEM_ALERT_NOT_FOUND':
      return 'no-alert';
    case 'SYSTEM_ALERT_TITLE_MISMATCH':
    case 'SYSTEM_ALERT_BUTTON_NOT_FOUND':
    case 'SYSTEM_ALERT_BUTTON_AMBIGUOUS':
      return 'other';
    case 'SYSTEM_ALERT_TAP_FAILED':
      return 'open';
    default:
      return 'unread';
  }
}

// Taps the button only on the alert with exactly this title; the runner compares both in one command.
// Settle stays off: after a tap it takes an ordinary snapshot, which brings the app to the front.
export async function tapSystemAlertOnce(
  { title, label }: { title: string; label: string },
  qaContext: QaDispatchContext,
  run: typeof runNative = runNative,
): Promise<SystemAlertAnswer> {
  try {
    const result = await run(['system-alert-tap', label, title], {
      qaContext,
      settle: { enabled: false },
    });
    return systemAlertAnswer(result, label);
  } catch (error) {
    if (isAbort(error) || (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED'))
      throw error;
    return 'unread';
  }
}

// System dialogs above the app require the native runner; QA snapshot uncertainty never permits fallback.
export async function tapSystemDialogViaRunner(
  labels: string[],
  qaContext: QaDispatchContext,
  platform: 'ios' | 'android',
  note?: (line: string) => void,
): Promise<RunnerDialogOutcome | null> {
  const failed = (
    stage: 'session' | 'snapshot-failed' | 'empty-capture' | 'root-not-alert' | 'recovered-tier',
  ) => {
    try {
      note?.(`system-dialog-stage=${stage}`);
    } catch {
      /* Diagnostics cannot change dialog authority. */
    }
  };
  qaContext.check();
  if (dialogRunnerFn() !== platform) {
    failed('session');
    qaContext.invalidate();
    return null;
  }
  let snap: SnapshotFetchResult;
  try {
    snap = await fetchSnapshotNodesFn(false, qaContext);
  } catch {
    failed('snapshot-failed');
    qaContext.invalidate();
    return null;
  }
  if (!snap.ok) {
    failed(snap.reason === 'empty-capture' ? 'empty-capture' : 'snapshot-failed');
    qaContext.invalidate();
    return null;
  }
  const root = snap.nodes[0];
  if (!root?.type || snap.recoveredTier) {
    failed(!root?.type ? 'root-not-alert' : 'recovered-tier');
    qaContext.invalidate();
  }
  if (root?.type !== 'Alert') {
    failed('root-not-alert');
    return null;
  }
  const buttons = snap.nodes.slice(1);
  for (const label of labels) {
    // Exact label only. A dialog line chooses among these known constants; a Tap's label is read from the prompt
    // and goes through createDeviceTapSystemDialogButtonHandler.
    if (!buttons.some((n) => n.label === label)) continue;
    const outcome = await tapNamedButton(label, qaContext, {
      unnamed: `the runner did not prove it tapped the "${label}" button`,
      open: `"${label}" was tapped but the alert stayed open`,
    });
    return { ...outcome, dialogTitle: root.label };
  }
  return {
    tapped: false,
    dialogTitle: root.label,
    availableButtons: buttons.map((n) => n.label ?? n.identifier ?? '').filter((l) => l.length > 0),
  };
}

async function handleSystemDialog(
  args: SystemDialogArgs,
  iosLabels: string[],
  androidLabels: string[],
): Promise<ToolResult> {
  const { platform } = args;
  const labels = platform === 'ios' ? iosLabels : androidLabels;
  const runner = await tapSystemDialogViaRunner(labels, args.qaContext, platform, args.note);
  return dialogResult(runner, platform, labels);
}

function dialogResult(
  runner: RunnerDialogOutcome | null,
  platform: 'ios' | 'android',
  labels: string[],
): ToolResult {
  if (runner?.tapped) {
    return okResult(
      {
        tapped: true,
        platform,
        matchedLabel: runner.matchedLabel,
        tappedLabel: runner.matchedLabel,
        tappedRect: runner.tappedRect,
        dialogTitle: runner.dialogTitle,
        via: platform === 'ios' ? 'qaren-ios-runner' : 'qaren-android-runner',
      },
      { meta: { verify: 'exact' } },
    );
  }
  if (runner?.refusal) {
    return failResult(runner.refusal.message, runner.refusal.code, {
      mutation: runner.refusal.mutation,
      platform,
      dialogTitle: runner.dialogTitle,
    });
  }
  if (runner) {
    return warnResult(
      {
        tapped: false,
        platform,
        dialogTitle: runner.dialogTitle,
        availableButtons: runner.availableButtons,
        triedLabels: labels,
      },
      `A system dialog${runner.dialogTitle ? ` ("${runner.dialogTitle}")` : ''} is on screen but none of the probed labels matched its buttons. Retry with label set to one of availableButtons.`,
      { code: 'DIALOG_BUTTON_NOT_FOUND' },
    );
  }
  return failResult(
    'NO_SYSTEM_DIALOG: no system dialog is in front of the app; nothing was tapped',
    'NO_SYSTEM_DIALOG',
    { mutation: 'none', platform, triedLabels: labels },
  );
}

export function createDeviceAcceptSystemDialogHandler(): (
  args: SystemDialogArgs,
) => Promise<ToolResult> {
  return async (args) => handleSystemDialog(args, ACCEPT_LABELS_IOS, ACCEPT_LABELS_ANDROID);
}

export function createDeviceDismissSystemDialogHandler(): (
  args: SystemDialogArgs,
) => Promise<ToolResult> {
  return async (args) => handleSystemDialog(args, DISMISS_LABELS_IOS, DISMISS_LABELS_ANDROID);
}

// Taps the one button a Tap line chose on the prompt it read. The runner finds the button again by its exact
// label, so no second snapshot is taken. That label is screen text: no message here may repeat it.
export function createDeviceTapSystemDialogButtonHandler(): (
  args: SystemDialogArgs & { button: string },
) => Promise<ToolResult> {
  return async ({ button, qaContext, platform }) => {
    qaContext.check();
    if (dialogRunnerFn() !== platform) {
      qaContext.invalidate();
      return dialogResult(null, platform, []);
    }
    const outcome = await tapNamedButton(button, qaContext, {
      unnamed: 'the runner did not prove it tapped the named button',
      open: 'the named button was tapped but the prompt stayed open',
    });
    return dialogResult(outcome, platform, []);
  };
}
