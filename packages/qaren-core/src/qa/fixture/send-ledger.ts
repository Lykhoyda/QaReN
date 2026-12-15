import { closeSync, openSync, writeSync } from 'node:fs';
import { ReadRole, type Tag } from './read-role.js';

type Term = 'walk' | 'row' | 'origin' | 'item' | 'caller' | 'read' | 'hide-line' | 'hide-settle';
type Fields = Record<string, number | boolean | string | null | undefined>;
export type Outcome = 'ok' | 'failed' | 'unknown' | 'received' | 'sent';
export type Complete = (outcome: Outcome, fields?: Fields) => void;
export type Send = {
  class: 'runner-http' | 'cdp' | 'device-exec';
  verb: string;
  mutation: boolean;
  commandId?: string | number;
  cdpClass?: string;
  qaFrontEdge?: boolean;
  resend?: boolean;
};

// A Core child runs one walk. Existing socket callbacks can run outside its async context,
// so only item attribution is async-local; the send inventory covers the whole child.
let active: SendLedger | undefined;
export function ledger(): SendLedger | undefined {
  return active?.available ? active : undefined;
}
export async function withLedger<T>(record: SendLedger, run: () => Promise<T>): Promise<T> {
  if (active) throw new Error('A walk already owns the send history');
  active = record;
  try {
    return await run();
  } finally {
    active = undefined;
  }
}

const tick = () => process.hrtime.bigint().toString();

export class SendLedger {
  readonly reads = new ReadRole();
  private seq = 0;
  private fd?: number;
  private pending: string[] = [];
  private closed = false;

  constructor() {
    this.mark('clock', { perf: performance.now() });
  }

  get available(): boolean {
    return !this.closed;
  }

  arm(path: string, tag: Tag): boolean {
    if (this.closed || this.fd !== undefined) return false;
    try {
      this.fd = openSync(path, 'wx', 0o600);
      for (const line of this.pending) this.append(line);
      this.pending = [];
      this.reads.select(tag);
      return true;
    } catch {
      this.discard();
      return false;
    }
  }

  private append(line: string): void {
    if (this.fd === undefined) {
      if (this.pending.length >= 4096) this.discard();
      else this.pending.push(line);
    } else if (writeSync(this.fd, line) !== Buffer.byteLength(line)) {
      throw new Error('incomplete send history');
    }
  }

  // An incomplete prefix must never acquire an end marker. The app verdict is independent.
  discard(): void {
    this.closed = true;
    this.pending = [];
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      try {
        closeSync(fd);
      } catch {
        // The writer is retired even when the descriptor cannot be closed again safely.
      }
    }
  }

  mark(kind: string, fields: Fields = {}): number {
    return this.write(kind, fields, this.reads.item());
  }

  private write(kind: string, fields: Fields, item: ReturnType<ReadRole['item']>): number {
    if (this.closed) return 0;
    const seq = ++this.seq;
    try {
      this.append(`${JSON.stringify({ seq, kind, host: tick(), ...item, ...fields })}\n`);
    } catch {
      this.discard();
    }
    return seq;
  }

  deadline(term: Term, value?: number, fields?: Fields): void {
    this.mark('deadline', {
      term,
      value: Number.isFinite(value) ? value : null,
      perf: performance.now(),
      ...fields,
    });
  }

  intent(send: Send): Complete {
    const item = this.reads.item();
    const sendId = this.mark('intent', { ...send, hostSend: tick() });
    return (outcome, fields) => {
      this.write('outcome', { hostRecv: tick(), send: sendId, outcome, ...fields }, item);
    };
  }

  finish(): void {
    if (this.fd !== undefined) this.mark('end');
    this.discard();
  }
}
