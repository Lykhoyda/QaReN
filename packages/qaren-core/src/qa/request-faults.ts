// Request faults: a plan step that fails, delays or answers the app's own requests whose URL contains a text.
// The rules live in the app's JavaScript runtime, so nothing outside the app under test is shaped.
// RequestFaultSession owns a run's rules from armed to settled; the in-app script and the walker are adapters.
import { randomUUID } from 'node:crypto';
import type { ResultPayload } from './wire.js';
import { MOCK_REQUEST_FAULT_CONFLICT, mockRefusal } from './mock-scenario.js';
import {
  addExpression,
  finishExpression,
  installExpression,
  renewExpression,
  restoreExpression,
} from './request-fault-runtime.js';

export const REQUEST_FAULT_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;
export type RequestFaultMethod = (typeof REQUEST_FAULT_METHODS)[number];

export const REQUEST_FAULT_MAX_DELAY_MS = 60_000;
export const REQUEST_FAULT_MAX_MATCH = 200;
export const REQUEST_FAULT_MAX_COUNT = 20;
// The app stops applying rules once the lease runs out; the core renews it well inside that window.
export const REQUEST_FAULT_LEASE_MS = 8_000;
export const REQUEST_FAULT_RENEW_MS = 2_000;
const EVALUATE_TIMEOUT_MS = 2_000;

// afterMs: how long the app's request is held before it fails; without it, it fails at once.
type FailAction =
  | { kind: 'status'; status: number; afterMs?: number }
  | { kind: 'network-error'; afterMs?: number };
// The request is answered with the JSON text of a file in the app's .qaren/fixtures. The rule holds the file's
// name only; its text reaches the session apart from the plan and is never written to a row or the result.
type AnswerAction = { kind: 'fixture'; fixtureFile: string; status: number };
export type RequestFaultAction = { kind: 'delay'; ms: number } | FailAction | AnswerAction;

export interface RequestFault {
  // next: the first `count` matching requests after the step; every: each one until the walk ends.
  scope: 'next' | 'every';
  count?: number;
  method?: RequestFaultMethod;
  // A case-sensitive substring of the request URL.
  match: string;
  action: RequestFaultAction;
}

export const REQUEST_FAULT_FORM =
  'request fault needs Fail the next request to "text" with status 500, Fail the next request to "text" with a network error, or Delay the next request to "text" by 3 seconds';
export const REQUEST_FAULT_COUNT = `request fault count must be from 1 to ${REQUEST_FAULT_MAX_COUNT}`;
export const REQUEST_FAULT_METHOD = `request fault method must be one of ${REQUEST_FAULT_METHODS.join(', ')}`;
export const REQUEST_FAULT_TEXT = `request fault URL text must be 1 to ${REQUEST_FAULT_MAX_MATCH} characters in quotes`;
export const REQUEST_FAULT_STATUS = 'request fault status must be from 400 to 599';
export const REQUEST_FAULT_DELAY = `request fault delay must be from 1 ms to ${REQUEST_FAULT_MAX_DELAY_MS / 1000} seconds`;
export const REQUEST_FAULT_REPAIR =
  'use Fail the next request to "/path" with status 500, Fail the next request to "/path" with a network error, or Delay the next request to "/path" by 3 seconds; write the next 3 requests for a count, or every request for all of them; end a Fail line with after 10 seconds to hold the request before it fails';

export const REQUEST_FIXTURE_FORM =
  'request fixture needs Answer the next request to "text" with fixture "name.json", optionally followed by with status 200';
export const REQUEST_FIXTURE_NAME =
  'request fixture file must be a plain .json file name in quotes';
export const REQUEST_FIXTURE_STATUS =
  'request fixture status must be from 200 to 599, and not 204, 205 or 304';
export const REQUEST_FIXTURE_HEAD = 'request fixture cannot answer HEAD, which has no body';
// One per answered line: the most fixture references a plan may hold.
export const REQUEST_FIXTURE_MAX_REFERENCES = 16;
export const REQUEST_FIXTURE_MAX_BYTES = 64 * 1024;
export const REQUEST_FIXTURE_MAX_TOTAL_BYTES = 256 * 1024;

// A line that starts like a fault step is decided here, never by the model. An Answer line also needs a quoted
// request target or a fixture clause, so a prompt such as Answer the friend request from Bob stays a phrase.
const CLAIM = /^(?:fail|delay)\b.*\brequests?\b/i;
const ANSWER_CLAIM =
  /^answer\s+(?:(?:(?:(?:the\s+)?next(?:\s+\d+)?|every|all)\s+)?(?:[a-z]+\s+)?requests?\s+(?:to|for|matching)\s+["“]|.*\bwith\s+fixture\b)/i;
const FORM =
  /^(fail|delay|answer)\s+(?:(every|all)|(?:the\s+)?next(?:\s+(\d+))?)\s+(?:([a-z]+)\s+)?requests?\s+(?:to|for|matching)\s+(?:"([^"]*)"|“([^”]*)”)\s*(.*)$/i;
const STATUS = /^with\s+(?:an?\s+)?(?:http\s+)?status(?:\s+code)?\s+(\d{3})$/i;
const NETWORK = /^with\s+a\s+network\s+error$/i;
const DELAY = /^by\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)$/i;
const LATE_ENDING = /^(.+?)\s+after\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)$/i;

const ANSWER =
  /^with\s+fixture\s+(?:"([^"]*)"|“([^”]*)”)(?:\s+with\s+(?:an?\s+)?(?:http\s+)?status(?:\s+code)?\s+(\d{3}))?$/i;
const FIXTURE_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,90}\.json$/;
// These responses carry no body.
const BODYLESS = [204, 205, 304];

function parseAnswer(ending: string, method?: string): AnswerAction | { refuse: string } {
  const answer = ANSWER.exec(ending);
  if (!answer) return { refuse: REQUEST_FIXTURE_FORM };
  if (method === 'HEAD') return { refuse: REQUEST_FIXTURE_HEAD };
  const fixtureFile = answer[1] ?? answer[2] ?? '';
  if (!FIXTURE_FILE.test(fixtureFile)) return { refuse: REQUEST_FIXTURE_NAME };
  const status = Number(answer[3] ?? 200);
  if (status < 200 || status > 599 || BODYLESS.includes(status))
    return { refuse: REQUEST_FIXTURE_STATUS };
  return { kind: 'fixture', fixtureFile, status };
}

// The fixture table of a run, checked against the names its plan answers from. Undefined when it is not exactly
// those files, one is not JSON within the limits, or together, counted once per reference, they are too large.
export function parseRequestFixtures(
  value: unknown,
  references: readonly string[],
): ReadonlyMap<string, string> | undefined {
  if (value === undefined) return references.length === 0 ? new Map() : undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const table = new Map<string, unknown>(Object.entries(value));
  if (references.length === 0 || references.length > REQUEST_FIXTURE_MAX_REFERENCES)
    return undefined;
  if (table.size !== new Set(references).size) return undefined;
  let total = 0;
  for (const name of references) {
    const text = table.get(name);
    if (typeof text !== 'string') return undefined;
    const bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > REQUEST_FIXTURE_MAX_BYTES || total > REQUEST_FIXTURE_MAX_TOTAL_BYTES)
      return undefined;
    try {
      JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  return table as Map<string, string>;
}

// Undefined when the duration is out of bounds.
function durationMs(amount: string, unit: string): number | undefined {
  const ms = Math.round(Number(amount) * (unit.toLowerCase().startsWith('m') ? 1 : 1000));
  return ms < 1 || ms > REQUEST_FAULT_MAX_DELAY_MS ? undefined : ms;
}

export function parseRequestFault(rest: string): RequestFault | { refuse: string } | null {
  const text = rest.trim();
  const answers = ANSWER_CLAIM.test(text);
  if (!answers && !CLAIM.test(text)) return null;
  const form = FORM.exec(text);
  if (!form) return { refuse: answers ? REQUEST_FIXTURE_FORM : REQUEST_FAULT_FORM };
  const [, verb, every, countText, methodText, straight, curly, tail] = form;
  const count = countText === undefined ? 1 : Number(countText);
  if (!Number.isInteger(count) || count < 1 || count > REQUEST_FAULT_MAX_COUNT)
    return { refuse: REQUEST_FAULT_COUNT };
  let method: RequestFaultMethod | undefined;
  if (methodText !== undefined) {
    const upper = methodText.toUpperCase();
    if (!(REQUEST_FAULT_METHODS as readonly string[]).includes(upper))
      return { refuse: REQUEST_FAULT_METHOD };
    method = upper as RequestFaultMethod;
  }
  const match = straight ?? curly ?? '';
  if (match.length === 0 || match.length > REQUEST_FAULT_MAX_MATCH)
    return { refuse: REQUEST_FAULT_TEXT };
  // One space for each run of spaces: LATE_ENDING would otherwise take minutes over a very long run.
  const ending = tail.trim().replace(/\s+/g, ' ');
  let action: RequestFaultAction | undefined;
  if (verb.toLowerCase() === 'fail') {
    let fail: FailAction | undefined;
    const late = LATE_ENDING.exec(ending);
    const failure = late ? late[1] : ending;
    const status = STATUS.exec(failure);
    if (status) {
      const code = Number(status[1]);
      if (code < 400 || code > 599) return { refuse: REQUEST_FAULT_STATUS };
      fail = { kind: 'status', status: code };
    } else if (NETWORK.test(failure)) fail = { kind: 'network-error' };
    if (fail && late) {
      fail.afterMs = durationMs(late[2], late[3]);
      if (fail.afterMs === undefined) return { refuse: REQUEST_FAULT_DELAY };
    }
    action = fail;
  } else if (answers) {
    const answer = parseAnswer(ending, method);
    if ('refuse' in answer) return answer;
    action = answer;
  } else {
    const delay = DELAY.exec(ending);
    if (delay) {
      const ms = durationMs(delay[1], delay[2]);
      if (ms === undefined) return { refuse: REQUEST_FAULT_DELAY };
      action = { kind: 'delay', ms };
    }
  }
  if (!action) return { refuse: REQUEST_FAULT_FORM };
  return every
    ? { scope: 'every', ...(method ? { method } : {}), match, action }
    : { scope: 'next', count, ...(method ? { method } : {}), match, action };
}

// The receipt entry names each rule by its plan line instead of its URL text.
export interface RequestFaultRuleSummary {
  line: number;
  action: RequestFaultAction['kind'];
  status?: number;
  delayMs?: number;
  afterMs?: number;
  fixtureFile?: string;
  method?: RequestFaultMethod;
  scope: RequestFault['scope'];
  count?: number;
  // Absent when the run cannot know it: the app restarted, or gave no last count for the rule. Also absent for
  // a rule whose matching request went out unshaped because QaReN cannot know how the app's fetch sends it, where a
  // total would not show whether the rule's URL text matched.
  matched?: number;
}

// cleared: the app acknowledged the end of shaping. lapsed: the end got no answer it could trust, so any
// rules still in the app stop on their own when the in-app lease runs out. reloaded: the app's JavaScript
// had restarted and held no rules at the end.
export type RequestFaultCleanup = 'cleared' | 'lapsed' | 'reloaded';

// hidden: React Native's LogBox bar was kept off the screen while the rules were set. hiddenLogs counts every
// message behind it, unhandledRejections the part of them that are unhandled promise rejections. unavailable: the
// bar could not be turned off in at least one of the app's runtimes. Never message text.
export type LogBoxBar =
  | { bar: 'hidden'; hiddenLogs: number; unhandledRejections: number }
  | { bar: 'unavailable' };

const MAX_HIDDEN_LOGS = 9_999;

export interface RequestFaultSummary {
  rules: RequestFaultRuleSummary[];
  cleanup: RequestFaultCleanup;
  // Times the rules were set again after the app's JavaScript restarted during the walk.
  rearmed?: number;
  // The app found its lease had run out with a rule unspent or a late failure held, so a total of 0 does not
  // show that the rule's URL text matched nothing: a matching request may have gone out unshaped.
  leaseExpired?: true;
  // Absent when the run never touched the bar, as in an app that keeps it off itself.
  logBox?: LogBoxBar;
}

function isLate(fault: RequestFault): fault is RequestFault & { action: { afterMs: number } } {
  return 'afterMs' in fault.action && fault.action.afterMs !== undefined;
}

export function answersFromFixture(fault: RequestFault): fault is RequestFault & {
  action: AnswerAction;
} {
  return fault.action.kind === 'fixture';
}

export function ruleSummary(
  line: number,
  fault: RequestFault,
  matched: number | undefined,
): RequestFaultRuleSummary {
  return {
    line,
    action: fault.action.kind,
    ...('status' in fault.action ? { status: fault.action.status } : {}),
    ...(answersFromFixture(fault) ? { fixtureFile: fault.action.fixtureFile } : {}),
    ...(fault.action.kind === 'delay' ? { delayMs: fault.action.ms } : {}),
    ...(isLate(fault) ? { afterMs: fault.action.afterMs } : {}),
    ...(fault.method ? { method: fault.method } : {}),
    scope: fault.scope,
    ...(fault.scope === 'next' ? { count: fault.count ?? 1 } : {}),
    ...(matched === undefined ? {} : { matched }),
  };
}

export type FaultEvaluate = (
  expression: string,
  timeoutMs: number,
) => Promise<{ value?: unknown; error?: string }>;

export interface FaultTimers {
  every(ms: number, tick: () => void): () => void;
}

const realTimers: FaultTimers = {
  every(ms, tick) {
    const handle = setInterval(tick, ms);
    handle.unref();
    return () => clearInterval(handle);
  },
};

interface Armed {
  key: string;
  line: number;
  fault: RequestFault;
  matched: number;
  remaining: number | null;
}

interface AppCount {
  key: string;
  matched: number;
  remaining: number | null;
}

// Why a late failure or a fixture answer was not carried out, or cannot be shown to have been, by reason. The CLI
// picks its advice by these words (failure.rs), and the rule is named by its plan line.
const LATE = 'the late failure';
const FIXTURE = 'the request fixture';
type Shaping = typeof LATE | typeof FIXTURE;
const UNAVAILABLE = {
  'unsupported-wrapper': (what: Shaping, which: string) =>
    `the app's current request hooks cannot ${what === LATE ? 'hold' : 'answer with'} ${what} from ${which}; reload the development app before a new run`,
  'pending-at-finish': (what: Shaping, which: string) =>
    `the walk ended while ${what} from ${which} was still waiting, so the app never got it`,
  'unanswered-finish': (what: Shaping, which: string) =>
    `the app gave no answer to the walk's final read, so QaReN cannot tell whether ${what} from ${which} was still waiting`,
  'missing-hook': (what: Shaping, which: string) =>
    `a request could not be given ${what} from ${which}: its XMLHttpRequest lacks a completion hook of React Native's; the request ended in the app, unsent`,
  'response-failed': (what: Shaping, which: string) =>
    `a request could not be given ${what} from ${which}: its answer could not be made; the request ended in the app, unsent`,
  'lost-while-held': (what: Shaping, which: string) =>
    `the app's JavaScript restarted, or another run took the app over, while ${what} from ${which} was held or still set, so QaReN cannot tell whether the app got it`,
  head: (what: Shaping, which: string) =>
    `a request could not be given ${what} from ${which}: it was a HEAD request, whose answer has no body; the request ended in the app, unsent`,
  'response-type': (what: Shaping, which: string) =>
    `a request could not be given ${what} from ${which}: its XMLHttpRequest asked for a response type other than text or JSON; the request ended in the app, unsent`,
} as const;
type UnavailableReason = keyof typeof UNAVAILABLE;
type AppUnavailable = { key: string; reason: UnavailableReason };

type BarReading = { state: 'hidden'; logs: number; rejections: number } | { state: 'unavailable' };

function barReading(value: unknown): BarReading | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { state, logs, rejections } = value as Record<string, unknown>;
  if (state === 'unavailable') return { state };
  return state === 'hidden' &&
    typeof logs === 'number' &&
    typeof rejections === 'number' &&
    Number.isSafeInteger(logs) &&
    Number.isSafeInteger(rejections) &&
    rejections >= 0 &&
    rejections <= logs
    ? { state, logs, rejections }
    : undefined;
}

type AppReply =
  | {
      state: 'ok';
      counts?: AppCount[];
      added?: number;
      lapsed?: boolean;
      unknownFetch?: string[];
      unknownWhy?: 'options';
      unavailable?: AppUnavailable;
    }
  | { state: 'missing' | 'foreign' }
  | { state: 'lost'; key: string }
  | { state: 'unreachable'; reason: string };

export const hasRequestFault = (items: readonly { kind: string }[]): boolean =>
  items.some((item) => item.kind === 'request-fault');

// iOS simulator only for now; installed release builds have no debugger to reach the app's JavaScript.
export function requestFaultRefusal(
  blocks: readonly { items: readonly { kind: string }[] }[],
  platform: string | undefined,
  appSource: 'installed' | 'mock' | undefined,
): { code: string; message: string } | undefined {
  if (!blocks.some((block) => hasRequestFault(block.items))) return undefined;
  // Before the platform rule: the app's own mocks replace its network layer on either platform.
  if (appSource === 'mock') return mockRefusal(MOCK_REQUEST_FAULT_CONFLICT);
  if (platform !== 'ios')
    return {
      code: 'REQUEST_FAULT_PLATFORM_UNSUPPORTED',
      message: 'request fault steps run on the iOS simulator only',
    };
  if (appSource === 'installed')
    return {
      code: 'REQUEST_FAULT_UNAVAILABLE',
      message:
        'request fault steps need the debugger connection of a development build; an installed app has none',
    };
  return undefined;
}

export class RequestFaultUnavailable extends Error {
  readonly code: string = 'REQUEST_FAULT_UNAVAILABLE';
}

// The app lost a "next" rule while it was unspent (its JavaScript restarted, it stopped holding the rule, or it
// gave no trustworthy final answer), so how many requests the rule still shapes is unknown: a request may have
// used it after the last count read. The walk stops instead of setting the rule again from a stale count.
export class RequestFaultCountUnknown extends RequestFaultUnavailable {
  override readonly code: string = 'REQUEST_FAULT_COUNT_UNKNOWN';
}

// The app found its lease had run out with a rule unspent or a late failure held: the run did not renew the
// rules within REQUEST_FAULT_LEASE_MS, so a request made in that gap may have gone out without its fault and
// no step after it tested what the plan says. The walk stops; the app's counts stay exact.
export class RequestFaultLapsed extends RequestFaultUnavailable {
  override readonly code: string = 'REQUEST_FAULT_LAPSED';
}

// A request a rule matched, or may have matched, went out unshaped because QaReN cannot know how the app's fetch
// sends it, and the walk stops rather than shape it by a guess. Either the global fetch is neither Expo's nor
// React Native's by its own mark, such as an app's mock or monitoring wrapper, which may forward to either or
// answer the call itself, and those fail, delay and reuse a request differently; or React Native's fetch got a
// call whose URL, method or abort signal is not a plain data field, which QaReN cannot read without running the
// app's code, and React Native's fetch reads it again.
export class RequestFaultFetchUnknown extends RequestFaultUnavailable {
  override readonly code: string = 'REQUEST_FAULT_FETCH_UNKNOWN';

  constructor(
    message: string,
    readonly cause: 'fetch' | 'options' = 'fetch',
  ) {
    super(message);
  }
}

// The app could not carry out a late failure or a fixture answer, or cannot show that it did. The affected request ended in the app
// and was never sent. Its code is the general one; the message names the cause.
export class RequestFaultActionUnavailable extends RequestFaultUnavailable {
  constructor(
    which: string,
    readonly reason: UnavailableReason,
    readonly what: Shaping = LATE,
  ) {
    super(UNAVAILABLE[reason](what, which));
  }
}

export type RequestFaultStop =
  | RequestFaultActionUnavailable
  | RequestFaultCountUnknown
  | RequestFaultLapsed
  | RequestFaultFetchUnknown;

// A PASS or FAIL reached after the walk's request faults stopped (a "next" rule's count became unknown, the
// rules lapsed in the app, a late failure could not be carried out, or a matched request went out unshaped because
// QaReN cannot know how the app's fetch sends it) is not recorded; the walk ends refused, keeping its steps and fault
// summary. A failed step keeps only where the walk stopped: its judgment, cause and suggested plan edit go,
// because the stop, not the plan, ended the walk, so the plan is not marked broken and the advice is the
// refusal's own. A generic fault step refusal (the app could not be reached to set a rule) gives way to the
// stop, which names the cause; any other refusal, cancellation included, stays as it is. A late failure still
// waiting at the end only takes back a PASS: a step that failed did so whatever the request would have done.
export function refuseOnRequestFaultStop(
  payload: ResultPayload,
  lost: RequestFaultStop | undefined,
  lease: string,
): ResultPayload {
  if (!lost) return payload;
  if (payload.verdict === 'REFUSED' && payload.code !== 'REQUEST_FAULT_UNAVAILABLE') return payload;
  if (
    lost instanceof RequestFaultActionUnavailable &&
    lost.reason.endsWith('-finish') &&
    payload.verdict !== 'PASS'
  )
    return payload;
  const { failure, ...rest } = payload;
  const stopped = failure && {
    step: failure.step,
    seen: failure.seen,
    ...(failure.screenshot !== undefined ? { screenshot: failure.screenshot } : {}),
    ...(failure.screen !== undefined ? { screen: failure.screen } : {}),
  };
  return {
    ...rest,
    ...(stopped ? { failure: stopped } : {}),
    verdict: 'REFUSED',
    code: lost.code,
    message: lost.message,
    lease,
  };
}

const LOSS = {
  restarted: "the app's JavaScript restarted during the walk",
  dropped: 'the app answered a count read without the rule',
  unanswered: "the app gave no answer to the walk's final read of its counts",
} as const;

export class RequestFaultSession {
  private readonly rules = new Map<string, Armed>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopRenew?: () => void;
  private rearmed = 0;
  private settled?: Promise<RequestFaultSummary | undefined>;
  // The current runtime's last reading; its counts only grow, so a new one replaces it.
  private bar?: BarReading;
  // The last reading of each runtime a restart ended.
  private readonly endedBars: BarReading[] = [];
  // Set before the first install is sent: an install may wrap the app's requests even when its arm then refuses.
  private installSent = false;
  // Set while the app may lack an unspent rule because it did not acknowledge setting it again.
  private restorePending = false;
  private stopReason?: RequestFaultStop;
  // Which read first found the stop: one during the walk (a renewal, arm or restore) or the final one.
  private lostBy?: 'walk' | 'end';
  // The rules whose count the app lost, or whose request went out unshaped because QaReN cannot know how the
  // app's fetch sends it; the summary leaves their totals out.
  private readonly uncertain = new Set<string>();
  // Set once the app reported its lease ran out with a rule unspent or a late failure held, whichever stop
  // came first: a total of 0 then does not show that a rule's URL text matched nothing.
  private expired = false;
  // The rules whose count a lapsed app confirmed. A lapsed app shapes and counts nothing more until the end,
  // so a later read that loses the count leaves these totals exact.
  private readonly frozen = new Set<string>();
  // The rule last sent to the app, which may hold it although its answer was lost.
  private arming?: Pick<Armed, 'key' | 'line' | 'fault'>;
  // The rule whose late failure the app still held at its last answer; a restart after it loses that failure.
  private held?: string;

  constructor(
    private readonly evaluate: FaultEvaluate,
    private readonly owner: string = randomUUID(),
    private readonly timers: FaultTimers = realTimers,
    // The run's fixtures by file name, as the CLI read them once before the walk.
    private readonly fixtures: ReadonlyMap<string, string> = new Map(),
  ) {}

  get armed(): boolean {
    return this.rules.size > 0;
  }

  // Set once a "next" rule's count or a late failure was lost, the rules lapsed, or a request went out unshaped
  // because QaReN cannot know how the app's fetch sends it; the walk stops with it.
  get stopped(): RequestFaultStop | undefined {
    return this.stopReason;
  }

  get stoppedBy(): 'walk' | 'end' | undefined {
    return this.lostBy;
  }

  check(): void {
    if (this.stopReason) throw this.stopReason;
  }

  // Arms one plan line's rule. Arming the same line again (a recovery walking it again) replaces it.
  arm(key: string, line: number, fault: RequestFault): Promise<void> {
    return this.serial(async () => {
      if (this.settled) throw new RequestFaultUnavailable('the walk has already ended');
      this.check();
      const others = this.unspent(key);
      // A runtime that restarted since the last renewal lost the earlier rules. They go back first, in
      // arming order, so the first-match order stays the same, and the new rule passes only once they did.
      const fresh = await this.install([fault, ...others.map((rule) => rule.fault)]);
      if (fresh || this.restorePending) await this.restore(key);
      this.check();
      if (this.restorePending)
        throw new RequestFaultUnavailable(
          'the app did not accept the earlier rules again after its JavaScript restarted',
        );
      const previous = this.rules.get(key);
      const armed: Armed = {
        key,
        line,
        fault,
        matched: previous?.matched ?? 0,
        remaining: fault.scope === 'next' ? (fault.count ?? 1) : null,
      };
      this.arming = armed;
      const reply = await this.call(
        addExpression(this.owner, this.appRule(armed), REQUEST_FAULT_LEASE_MS),
      );
      if (reply.state !== 'ok')
        throw new RequestFaultUnavailable(
          reply.state === 'unreachable'
            ? `the app did not accept the rule: ${reply.reason}`
            : 'the app did not accept the rule',
        );
      // A lapsed app added nothing; lapse keeps the other rules' counts its answer carries.
      if (this.stopOn(reply)) this.check();
      // The app moves a replaced rule to the end of its list; the session keeps the same order.
      this.rules.delete(key);
      this.rules.set(key, armed);
      this.merge(reply.counts);
      this.stopRenew ??= this.timers.every(REQUEST_FAULT_RENEW_MS, () => {
        void this.serial(() => this.renew()).catch(() => undefined);
      });
    });
  }

  // Reads the counts and ends shaping in the app. Bounded and idempotent; undefined when nothing was armed.
  settle(): Promise<RequestFaultSummary | undefined> {
    this.settled ??= this.serial(async () => {
      this.stopRenew?.();
      this.stopRenew = undefined;
      if (this.stopReason) this.lostBy ??= 'walk';
      if (this.rules.size === 0) {
        // An add that ran but lost its answer left a rule in the app that this session never recorded; the
        // final read still reports whether it lapsed there.
        if (this.installSent && this.stopOn(await this.finalRead())) this.lostBy ??= 'end';
        return undefined;
      }
      const first = await this.call(finishExpression(this.owner));
      // One more bounded read. The app keeps its first finish answer for this run, so a retry after a lost
      // answer returns it again; a second answer other than ok shows the hook is gone.
      const retried = first.state === 'unreachable';
      const reply = retried ? await this.call(finishExpression(this.owner)) : first;
      const live = this.unspent();
      if (reply.state === 'ok') {
        const held = new Set((reply.counts ?? []).map((count) => count.key));
        this.merge(reply.counts);
        if (this.stopOn(reply)) this.lostBy ??= 'end';
        if (
          this.lose(
            live.filter((rule) => !held.has(rule.key)),
            'dropped',
          )
        )
          this.lostBy ??= 'end';
        return this.summary('cleared');
      }
      const answered = !retried && reply.state !== 'unreachable';
      const late = [...this.rules.values()].find((rule) => isLate(rule.fault));
      if (!answered && late) this.stopAction(late.key, 'unanswered-finish');
      if (this.lose(live, answered ? 'restarted' : 'unanswered')) this.lostBy ??= 'end';
      return this.summary(answered ? 'reloaded' : 'lapsed');
    });
    return this.settled;
  }

  private summary(cleanup: RequestFaultCleanup): RequestFaultSummary {
    return {
      rules: [...this.rules.values()]
        .sort((a, b) => a.line - b.line)
        .map((rule) =>
          ruleSummary(
            rule.line,
            rule.fault,
            this.uncertain.has(rule.key) ? undefined : rule.matched,
          ),
        ),
      cleanup,
      ...(this.rearmed > 0 ? { rearmed: this.rearmed } : {}),
      ...(this.expired ? { leaseExpired: true as const } : {}),
      ...this.logBox(),
    };
  }

  private logBox(): { logBox?: LogBoxBar } {
    const readings = [...this.endedBars, ...(this.bar ? [this.bar] : [])];
    if (readings.length === 0) return {};
    let hiddenLogs = 0;
    let unhandledRejections = 0;
    for (const reading of readings) {
      if (reading.state === 'unavailable') return { logBox: { bar: 'unavailable' } };
      hiddenLogs += reading.logs;
      unhandledRejections += reading.rejections;
    }
    return {
      logBox: {
        bar: 'hidden',
        hiddenLogs: Math.min(hiddenLogs, MAX_HIDDEN_LOGS),
        unhandledRejections: Math.min(unhandledRejections, MAX_HIDDEN_LOGS),
      },
    };
  }

  private async finalRead(): Promise<AppReply> {
    const first = await this.call(finishExpression(this.owner));
    return first.state === 'unreachable' ? this.call(finishExpression(this.owner)) : first;
  }

  // Checks the app can apply every given rule. Resolves true when its runtime held none of this session's rules.
  private async install(faults: readonly RequestFault[]): Promise<boolean> {
    this.installSent = true;
    const answers = faults.some(answersFromFixture);
    const needs = [
      ...(faults.some(isLate) ? ['lateFailure'] : []),
      ...(answers ? ['requestFixture'] : []),
    ];
    const reply = await this.read(installExpression(this.owner, needs));
    if ('error' in reply && reply.error !== undefined)
      throw new RequestFaultUnavailable(
        `the app's JavaScript could not be reached: ${reply.error}`,
      );
    const caps = (reply as { value?: unknown }).value as
      | {
          state?: string;
          fresh?: boolean;
          fetch?: boolean;
          fetchCanFail?: boolean;
          xhr?: boolean;
          xhrCanFail?: boolean;
        }
      | undefined;
    if (caps?.state === 'unsupported')
      throw new RequestFaultActionUnavailable(
        'this plan',
        'unsupported-wrapper',
        answers ? FIXTURE : LATE,
      );
    if (!caps || caps.state !== 'ok')
      throw new RequestFaultUnavailable("the app's JavaScript did not accept the request hook");
    // A fresh runtime holds none of the session's rules, whatever this install goes on to refuse, so the
    // loss is recorded first. The line being walked again counts too: its earlier total went with the app.
    if (caps.fresh === true) {
      if (this.bar) this.endedBars.push(this.bar);
      this.bar = undefined;
      this.lose(this.unspent(), 'restarted');
    }
    this.check();
    if (!caps.fetch && !caps.xhr)
      throw new RequestFaultUnavailable('the app has neither fetch nor XMLHttpRequest to shape');
    if (
      faults.some((fault) => fault.action.kind !== 'delay') &&
      ((caps.fetch && !caps.fetchCanFail) || (caps.xhr && !caps.xhrCanFail))
    )
      throw new RequestFaultUnavailable(
        caps.xhr && !caps.xhrCanFail
          ? "this React Native version's XMLHttpRequest cannot be failed from JavaScript"
          : 'the app has no Response to build a failed fetch with',
      );
    return caps.fresh === true;
  }

  private async renew(): Promise<void> {
    if (this.settled || this.rules.size === 0) return;
    const reply = await this.call(renewExpression(this.owner, REQUEST_FAULT_LEASE_MS));
    if (reply.state === 'unreachable') return;
    const live = this.unspent();
    if (reply.state === 'ok') {
      this.merge(reply.counts);
      if (this.stopOn(reply)) return;
      const held = new Set((reply.counts ?? []).map((count) => count.key));
      const gone = live.filter((rule) => !held.has(rule.key));
      if (this.lose(gone, 'dropped')) return;
      if (this.restorePending || gone.length > 0) await this.restore();
      return;
    }
    // The app's JavaScript restarted (or another run took it over): set the unspent rules again, unless a
    // "next" rule or a late failure was among them.
    if (this.lose(live, 'restarted')) return;
    if (live.length > 0) await this.restore();
  }

  // Records the given unspent rules' totals as unknown. A lost "next" rule also stops the walk; an "every"
  // rule goes on shaping and only its total is left out, but one with a late failure stops on a restart. True
  // once the walk stopped, by this loss or an earlier stop. restarted: the app reported a new runtime or no
  // hook of this run. dropped: this run's hook answered without the rule, which shows the count is gone but
  // not why. unanswered: the final read got no answer it could trust.
  private lose(gone: readonly Armed[], cause: 'restarted' | 'dropped' | 'unanswered'): boolean {
    // A late "every" rule may have held a request since the last renewal, so it is never set again.
    const late = this.held ?? gone.find((rule) => isLate(rule.fault))?.key;
    if (cause === 'restarted' && late) this.stopAction(late, 'lost-while-held');
    const lost = gone.filter((rule) => !this.frozen.has(rule.key));
    for (const rule of lost) this.uncertain.add(rule.key);
    const finite = lost.filter((one) => one.remaining !== null);
    if (finite.length > 0)
      this.stop(
        new RequestFaultCountUnknown(
          `${LOSS[cause]}, so how many requests the rule at line ${finite[0].line} shaped is unknown`,
        ),
      );
    return this.stopReason !== undefined;
  }

  // The first stop stays, but one that leaves the app's requests in doubt replaces a late failure's.
  private stop(reason: RequestFaultStop): void {
    if (
      !this.stopReason ||
      (this.stopReason instanceof RequestFaultActionUnavailable &&
        !(reason instanceof RequestFaultActionUnavailable))
    )
      this.stopReason = reason;
  }

  private stopAction(key: string, reason: UnavailableReason): void {
    const rule = this.rules.get(key) ?? this.arming;
    const what = rule && answersFromFixture(rule.fault) ? FIXTURE : LATE;
    this.stop(new RequestFaultActionUnavailable(`line ${rule?.line}`, reason, what));
  }

  // Records a request the app let go out unshaped because QaReN cannot know how the app's fetch sends it, then
  // any lapse.
  private stopOn(reply: AppReply): boolean {
    if (reply.state === 'ok' && reply.unknownFetch !== undefined && reply.unknownFetch.length > 0) {
      for (const key of reply.unknownFetch) this.uncertain.add(key);
      const line = this.rules.get(reply.unknownFetch[0])?.line;
      const which = line === undefined ? 'request fault rule' : `rule at line ${line}`;
      const message =
        reply.unknownWhy === 'options'
          ? `a request that the ${which} matched, or may have matched, gave React Native's fetch its URL, method or abort signal through a getter or another field that is not plain data; QaReN cannot read it without running the app's code, and React Native's fetch reads it again, so QaReN let the request go out without its fault and stopped instead of guessing`
          : `a request that the ${which} matched, or may have matched, went through a fetch function QaReN cannot identify as Expo's or React Native's; it may forward to either or answer the call itself, and those fail and delay a request differently, so QaReN let the request go out without its fault and stopped instead of guessing`;
      this.stop(
        new RequestFaultFetchUnknown(message, reply.unknownWhy === 'options' ? 'options' : 'fetch'),
      );
      this.stopRenew?.();
      this.stopRenew = undefined;
    }
    this.lapse(reply);
    if (reply.state === 'ok' && reply.unavailable !== undefined) {
      this.stopAction(reply.unavailable.key, reply.unavailable.reason);
      this.stopRenew?.();
      this.stopRenew = undefined;
    }
    return this.stopReason !== undefined;
  }

  // Records a lapse the app reported, keeps the counts it confirmed and stops renewing, since the app keeps
  // lapsed rules out until the end. A total already unknown stays
  // out of the summary: nothing removes a rule from uncertain.
  private lapse(reply: AppReply): void {
    if (reply.state === 'ok' && reply.lapsed === true) {
      this.expired = true;
      this.merge(reply.counts);
      for (const count of reply.counts ?? []) this.frozen.add(count.key);
      this.stop(
        new RequestFaultLapsed(
          `the run did not renew the request fault rules within ${REQUEST_FAULT_LEASE_MS / 1000} seconds, so the app stopped applying them and a request may have gone out without its fault`,
        ),
      );
      this.stopRenew?.();
      this.stopRenew = undefined;
    }
  }

  private unspent(except?: string): Armed[] {
    return [...this.rules.values()].filter((rule) => rule.key !== except && rule.remaining !== 0);
  }

  // Sets the unspent rules, other than the one being armed, again in arming order, in one app-side step that
  // keeps the live counts of rules the app still holds; a lost "next" rule stops the walk before this. Every
  // path checks the app can apply them first. Until the app acknowledges, the restore stays pending and the
  // next renewal or arm tries again.
  private async restore(except?: string): Promise<void> {
    if (this.stopReason) return;
    const live = this.unspent(except);
    this.restorePending = live.length > 0;
    if (!this.restorePending) return;
    let fresh: boolean;
    try {
      fresh = await this.install(live.map((rule) => rule.fault));
    } catch (error) {
      if (error instanceof RequestFaultActionUnavailable) this.stop(error);
      return;
    }
    // A restart during the restore itself left no rule in the app; install recorded any lost count.
    if (fresh && this.stopReason) return;
    const reply = await this.call(
      restoreExpression(
        this.owner,
        live.map((rule) => this.appRule(rule)),
        REQUEST_FAULT_LEASE_MS,
      ),
    );
    if (reply.state === 'lost') {
      this.lose(
        live.filter((rule) => rule.key === reply.key),
        'dropped',
      );
      return;
    }
    if (reply.state !== 'ok') return;
    this.merge(reply.counts);
    if (this.stopOn(reply)) return;
    this.restorePending = false;
    if ((reply.added ?? 0) > 0) this.rearmed += 1;
  }

  private appRule(rule: Armed) {
    const { action } = rule.fault;
    const text = action.kind === 'fixture' ? this.fixtures.get(action.fixtureFile) : undefined;
    if (action.kind === 'fixture' && text === undefined)
      throw new RequestFaultUnavailable(`the request fixture for line ${rule.line} is missing`);
    return {
      key: rule.key,
      scope: rule.fault.scope,
      method: rule.fault.method ?? null,
      match: rule.fault.match,
      action:
        action.kind === 'fixture' ? { kind: action.kind, status: action.status, text } : action,
      matched: rule.matched,
      remaining: rule.remaining,
    };
  }

  private merge(counts: AppCount[] | undefined): void {
    for (const count of counts ?? []) {
      const rule = this.rules.get(count.key);
      if (!rule) continue;
      rule.matched = count.matched;
      rule.remaining = count.remaining;
    }
  }

  // With fixtures in the run, an error is never repeated: the app's or the debugger's words may quote the
  // expression, which holds a fixture's text.
  private async read(expression: string): Promise<{ value?: unknown; error?: string }> {
    const result = await this.evaluate(expression, EVALUATE_TIMEOUT_MS).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }));
    return result.error !== undefined && this.fixtures.size > 0
      ? { error: 'the read failed (details withheld: request fixtures)' }
      : result;
  }

  private async call(expression: string): Promise<AppReply> {
    const result = await this.read(expression);
    if (result.error !== undefined) return { state: 'unreachable', reason: result.error };
    const value = result.value as { state?: unknown; counts?: unknown; key?: unknown } | undefined;
    if (value?.state === 'missing' || value?.state === 'foreign') return { state: value.state };
    if (value?.state === 'lost' && typeof value.key === 'string')
      return { state: 'lost', key: value.key };
    if (value?.state !== 'ok') return { state: 'unreachable', reason: 'the app gave no answer' };
    const { added, lapsed, unknownFetch, unknownWhy, unavailable, waiting } = value as {
      added?: unknown;
      lapsed?: unknown;
      unknownFetch?: unknown;
      unknownWhy?: unknown;
      unavailable?: unknown;
      waiting?: unknown;
    };
    if (
      (unavailable !== undefined && !this.isUnavailable(unavailable)) ||
      (waiting !== undefined && !this.isRule(waiting))
    )
      return { state: 'unreachable', reason: 'the app gave an answer QaReN cannot trust' };
    this.held = waiting;
    // A reading QaReN cannot trust is dropped: it says nothing about the rules, so the rest of the answer stands.
    this.bar = barReading((value as { bar?: unknown }).bar) ?? this.bar;
    return {
      state: 'ok',
      counts: Array.isArray(value.counts) ? (value.counts as AppCount[]) : [],
      ...(typeof added === 'number' ? { added } : {}),
      ...(lapsed === true ? { lapsed } : {}),
      ...(Array.isArray(unknownFetch)
        ? { unknownFetch: unknownFetch.filter((key): key is string => typeof key === 'string') }
        : {}),
      ...(unknownWhy === 'options' ? { unknownWhy } : {}),
      ...(unavailable !== undefined ? { unavailable } : {}),
    };
  }

  private isUnavailable(value: unknown): value is AppUnavailable {
    if (typeof value !== 'object' || value === null || Object.keys(value).length !== 2)
      return false;
    const { key, reason } = value as { key?: unknown; reason?: unknown };
    return this.isRule(key) && typeof reason === 'string' && Object.hasOwn(UNAVAILABLE, reason);
  }

  private isRule(key: unknown): key is string {
    return typeof key === 'string' && (this.rules.has(key) || this.arming?.key === key);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
