import { cancellableFetch } from '../domain/cancellation.js';
import { ledger } from '../qa/fixture/send-ledger.js';
import { isMutatingCommand, parseStatusProbeReply } from './transport-recovery.js';

type Command = { command?: unknown; commandId?: string; qaFrontEdge?: unknown };
const READS = new Set([
  'health',
  'status',
  'snapshot',
  'screenshot',
  'verifyInput',
  'isWindowUpdating',
  'qaKeyboardState',
  'hitProbe',
]);
const UUID = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const COMMAND_ID = new RegExp(`^c-${UUID}$`, 'i');
const RECEIPT = new RegExp(
  `^1;g=(?:unknown|${UUID});p=\\d+;b=\\d+;s=\\d+;r=\\d+;d=\\d+;t=\\d+;x=\\d+;u=\\d+;v=\\d+(?:;(?:tap|double|back|press|drag|text|focus|dismiss|alert|home|rotate|launch|activate|terminate|guard|decline|start|clear|key|pinch)=[0-9a-z]{1,13},[0-9a-z]{1,13},[0-9a-z]{1,13})*$`,
  'i',
);

// Headers outside the closed vocabulary are not evidence and may contain response values.
function receipt(response: Response): string {
  const value = response.headers?.get?.('Qaren-Receipt');
  if (value == null) return 'absent';
  if (value === '1;rejected;p=0') return value;
  return value.length <= 1024 && RECEIPT.test(value) ? value : 'invalid';
}

export function recordDecoded(body: Command, reply: { ok?: boolean; data?: unknown }): void {
  const record = ledger();
  if (!record || !body.commandId || !COMMAND_ID.test(body.commandId)) return;
  const data = reply?.data;
  const probe = body.command === 'status' ? parseStatusProbeReply(reply, body.commandId) : null;
  const fromJournal =
    !!probe &&
    probe.state !== 'unknown' &&
    probe.result !== undefined &&
    !!data &&
    typeof data === 'object' &&
    'fromJournal' in data &&
    data.fromJournal === true;
  record.mark('decoded', { commandId: body.commandId, ok: reply?.ok === true, fromJournal });
}

export function readerFetch(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  body?: Command,
  resend = false,
  beforeFetch?: () => void,
): Promise<Response> {
  const record = ledger();
  if (!record && !beforeFetch) return cancellableFetch(fetcher, url, init);
  // Cancellation and the final keyboard authority check precede intent. Nothing awaits before fetch.
  return cancellableFetch(
    (input, options) => {
      beforeFetch?.();
      if (!record) return fetcher(input, options);
      const tag = body && !resend ? record.reads.tag(body) : undefined;
      const commandId =
        body?.commandId && COMMAND_ID.test(body.commandId) ? body.commandId : undefined;
      if (tag) {
        options = { ...options, body: JSON.stringify({ ...body, ...tag }) };
        record.mark('tagged', { ...tag, commandId });
      }
      const command = !body
        ? 'health'
        : typeof body.command === 'string'
          ? body.command
          : 'unknown';
      const verb = READS.has(command) || isMutatingCommand(command) ? command : 'unknown';
      const complete = record.intent({
        class: 'runner-http',
        verb,
        commandId,
        resend,
        mutation: !READS.has(verb),
        qaFrontEdge: body?.qaFrontEdge === true,
      });
      try {
        const pending = fetcher(input, options);
        void pending.then(
          (response) =>
            complete('received', { status: response.status, receipt: receipt(response) }),
          () => complete('unknown', { receipt: 'absent' }),
        );
        return pending;
      } catch (error) {
        complete('unknown', { receipt: 'absent' });
        throw error;
      }
    },
    url,
    init,
  );
}
