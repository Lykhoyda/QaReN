import { currentInputs } from '../qa/inputs.js';

export const RUNNER_TEXT_WITHHELD =
  "[runner message withheld: this run does not keep text from the app's screen]";

export const foregroundTimeoutMessage = (appId: string): string =>
  `Package ${appId} did not foreground within 10000ms`;

// While a run withholds its screen text, a message without a typed code is whatever the platform said, which may quote
// the screen; handlers build new sentences around it, so it is replaced here and not where an error is reported. Typed
// messages are QaReN's own, but some quote the testID the command named.
export function runnerMessage(
  message: string,
  code: string | undefined,
  command: { bundleId?: string; exactIdentifier?: string },
): string {
  if (!currentInputs()?.withholdsScreenText) return message;
  if (code !== undefined && code !== 'RUNNER_ERROR')
    return command.exactIdentifier
      ? message.split(`"${command.exactIdentifier}"`).join('"•••"')
      : message;
  // The open compares this one whole, and it names only the app under test.
  if (command.bundleId && message === foregroundTimeoutMessage(command.bundleId)) return message;
  return RUNNER_TEXT_WITHHELD;
}
