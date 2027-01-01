import { isMockWalk } from '../domain/mock-world.js';
import { currentInputs, InputPrivacyRefusal } from './inputs.js';
import { liveHitRefusalWord } from './live-hit.js';
import { fillCauseSentence } from '../handlers/fill-verify.js';
import type { ToolResult } from '../utils.js';

export class HandlerError extends Error {
  readonly code: string;
  readonly meta?: Record<string, unknown>;

  constructor(code: string, message: string, meta?: Record<string, unknown>) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    this.meta = meta;
  }
}

interface Envelope<T> {
  ok?: boolean;
  data?: T;
  error?: string;
  code?: string;
  meta?: Record<string, unknown>;
}

export interface Unwrapped<T> {
  data: T;
  meta?: Record<string, unknown>;
}

export function unwrap<T>(result: ToolResult): Unwrapped<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content[0]?.text ?? '');
  } catch {
    throw new HandlerError('BAD_RESPONSE', 'the handler returned a non-JSON envelope');
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as Envelope<T>).ok !== 'boolean') {
    throw new HandlerError('BAD_RESPONSE', 'the handler returned an envelope without an ok flag');
  }
  const envelope = parsed as Envelope<T>;
  if (result.isError || envelope.ok !== true) {
    const code =
      envelope.code ??
      (typeof envelope.meta?.code === 'string' ? (envelope.meta.code as string) : 'HANDLER_FAILED');
    throw new HandlerError(code, envelope.error ?? 'the handler failed', envelope.meta);
  }
  return { data: envelope.data as T, ...(envelope.meta ? { meta: envelope.meta } : {}) };
}

// The kept handlers stay as they are; the walker calls them through this unwrap.
export function adapt<A, T = unknown>(
  handler: (args: A) => Promise<ToolResult>,
): (args: A) => Promise<Unwrapped<T>> {
  return async (args) => unwrap<T>(await handler(args));
}

// The evidence class a refused fill still proved; masked and unavailable are unverified, never verified.
export function fillEvidence(
  error: unknown,
): 'masked' | 'unavailable' | 'mismatch' | 'case-normalized' | undefined {
  if (!(error instanceof HandlerError) || error.code !== 'TEXT_ENTRY_UNVERIFIED') return undefined;
  const evidence = (error.meta?.verification as { evidence?: unknown } | undefined)?.evidence;
  return evidence === 'masked' ||
    evidence === 'unavailable' ||
    evidence === 'mismatch' ||
    evidence === 'case-normalized'
    ? evidence
    : undefined;
}

const UNEXPECTED_ERROR_WITHHELD =
  "[error text withheld: this run does not keep text from the app's screen]";
const MOCK_ERROR_WITHHELD = '[error text withheld: it may quote data the mocked app does not show]';
const CONTINUED_UNEXPECTED_ERROR_WITHHELD =
  '[error text withheld: the check this run continues saw private text]';

export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof InputPrivacyRefusal) return { code: 'CORE_REFUSED', message: error.message };
  const described = describeRawError(error);
  const inputs = currentInputs();
  // Nobody wrote this sentence for a person to read: an exception may quote whatever it was handling.
  if (described.code === 'UNEXPECTED_ERROR') {
    if (inputs?.withholdsScreenText)
      described.message =
        inputs.screenTextWithheldFor === 'continued-private'
          ? CONTINUED_UNEXPECTED_ERROR_WITHHELD
          : UNEXPECTED_ERROR_WITHHELD;
    else if (isMockWalk()) described.message = MOCK_ERROR_WITHHELD;
  }
  if (!inputs?.hasInputs && !inputs?.hasListed) return described;
  const cause = error instanceof HandlerError ? error.meta?.fillCause : undefined;
  const message = inputs.hasStrictInputs
    ? (fillCauseSentence(cause) ?? '[private output withheld]')
    : inputs.redact(described.message);
  // The listed reason word is QaReN's own, never text from the app or an input.
  const word = liveHitRefusalWord(`${described.code}: ${described.message}`);
  const lost = word && liveHitRefusalWord(`${described.code}: ${message}`) !== word;
  return {
    code: described.code,
    message: lost && inputs.showsOwnWord(word) ? `${word}; ${message}` : message,
  };
}

function describeRawError(error: unknown): { code: string; message: string } {
  if (error instanceof HandlerError) return { code: error.code, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  const prefixed = /^([A-Z][A-Z0-9_]+):\s*(.*)$/s.exec(message);
  return prefixed
    ? { code: prefixed[1], message: prefixed[2] }
    : { code: 'UNEXPECTED_ERROR', message };
}
