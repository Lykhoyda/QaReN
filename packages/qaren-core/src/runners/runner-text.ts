import { currentInputs } from '../qa/inputs.js';

export const RUNNER_TEXT_WITHHELD =
  "[runner message withheld: this run does not keep text from the app's screen]";
export const CONTINUED_RUNNER_TEXT_WITHHELD =
  '[runner message withheld: the check this run continues saw private text]';

export const foregroundTimeoutMessage = (appId: string): string =>
  `Package ${appId} did not foreground within 10000ms`;

// While a run withholds its screen text, a message without a typed code is whatever the platform said, which may quote
// the screen; handlers build new sentences around it, so it is replaced here and not where an error is reported.
export function runnerMessage(
  message: string,
  code: string | undefined,
  command: { bundleId?: string },
): string {
  if (!currentInputs()?.withholdsScreenText) return message;
  if (code !== undefined && code !== 'RUNNER_ERROR') return message;
  // The open compares this one whole, and it names only the app under test.
  if (command.bundleId && message === foregroundTimeoutMessage(command.bundleId)) return message;
  return currentInputs()?.screenTextWithheldFor === 'continued-private'
    ? CONTINUED_RUNNER_TEXT_WITHHELD
    : RUNNER_TEXT_WITHHELD;
}

// The last 4,000 characters of the runner's start output, kept for its refusal. The instrumentation may print a typed
// value or text from the screen, so a run with inputs, one continuing a check that saw private text, or one that saw a
// secure value it did not type keeps a placeholder instead.
export function runnerStartOutput(tail: string, chunk: string): string {
  const inputs = currentInputs();
  const cause = inputs?.screenTextWithheldFor;
  if (inputs?.hasInputs || cause === 'continued-private' || cause === 'unread-secure')
    return '[private output withheld]';
  return (tail + chunk).slice(-4_000);
}
