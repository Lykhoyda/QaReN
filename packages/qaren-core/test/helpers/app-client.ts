import {
  CDPProtocolError,
  CDPRequestTimeoutError,
  CDPTargetClosedError,
} from '../../dist/cdp/transport.js';

export const NO_REPLY = new CDPRequestTimeoutError('no reply');
export const CLOSED = new CDPTargetClosedError('closed');
export const REFUSED = new CDPProtocolError(-32000, 'context gone');

// An app's connection that answers one question after another; the last answer repeats. After CLOSED it stays away for
// as many looks at `isConnected` as `awayFor` says. Each answer takes 20 ms, so that a read which does not wait for
// it finds `answered` still false.
export function appClient(answers: (Error | undefined)[], awayFor = 0, onLook = () => {}) {
  const asked: unknown[][] = [];
  let away = 0;
  let answered = false;
  return {
    asked,
    get answered() {
      return answered;
    },
    client: {
      get isConnected() {
        if (away === 0) return true;
        onLook();
        away--;
        return false;
      },
      evaluate: async (...args: unknown[]) => {
        const answer = answers[Math.min(asked.push(args), answers.length) - 1];
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (answer === CLOSED) away = awayFor;
        if (answer) throw answer;
        answered = true;
        return { value: 0 };
      },
    } as never,
  };
}
