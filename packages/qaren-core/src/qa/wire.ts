import { cleanAdmissionFacts, type AdmissionFacts } from './admission-facts.js';
import { RunInputs, withInputs, currentInputs, type InheritedInput } from './inputs.js';
import { cleanDiagnostic } from './diagnostics.js';
import { keptWithoutInputs, PACE_MAX_MS, PACE_MIN_MS } from './timing.js';
import { ObservedPrivacy } from './privacy.js';
import { isScreenContent, type ScreenContent } from './screen-content.js';
import { assertLoginPolicy, inputInventory } from './input-preflight.js';
import { readBlock } from './blocks.js';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Ledger, LedgerRow, RefusedLedger, Remedy, StepStart, WalkResult } from './ledger.js';
import { ledgerWithoutResult } from './ledger.js';
import {
  MOCK_PROTOCOL_VERSION,
  MOCK_SCENARIO_LOST,
  type MockUnconfirmed,
  type MockWalkScenario,
  mockRefusal,
  validMockScenario,
} from './mock-scenario.js';
import { planRequestFixtures, type PreparedPlan } from './plan.js';
import { parseRequestFixtures } from './request-faults.js';
import { parsePrivateOnScreen } from './listed-private.js';
import { type JevCall, isRecord } from './questions.js';
import type { LoginMarker } from './recover.js';
import { isMockWalk } from '../domain/mock-world.js';
import { isValidActionId } from '../domain/path-safety.js';
import { isAndroidDevClientLaunchUrl } from '../handlers/app-lifecycle.js';
import { parseIosPhysicalTarget, type IosPhysicalTarget } from '../domain/ios-physical-target.js';

export const WIRE_VERSION = 1 as const;

export type EnvelopeType =
  | 'request'
  | 'admitted'
  | 'start'
  | 'diagnostic'
  | 'row'
  | 'resource'
  | 'result'
  | 'cancel';

export interface Envelope<T = unknown> {
  v: typeof WIRE_VERSION;
  runId: string;
  seq: number;
  type: EnvelopeType;
  payload: T;
}

export interface WireTarget {
  deviceId: string;
  // The name Metro reports for the device's runtime; on iOS that is the simulator's name.
  deviceName: string;
  metroPort: number;
  metroUrlForDevice: string;
  worktree: string;
  // The CLI's Metro drain counts of bundle requests and outcomes, and their values when the app launched.
  metroBundleRequests?: {
    path: string;
    atLaunch: number;
    outcomesPath?: string;
    completedAtLaunch?: number;
    failedAtLaunch?: number;
    // iOS: the count of apps whose bundle has run, from a Metro log drain that counts them.
    registeredPath?: string;
    registeredAtLaunch?: number;
  };
  // The CLI's last dev client manifest warm-up before launch.
  manifestWarm?: { ms: number; attempts: number };
  // The CLI pinned this lane; the first screen must be observed before row 1.
  warmLane?: true;
  // Android: the CLI's dev-client deep link of this run's own launch, for the admission's one restart.
  androidLaunchUrl?: string;
  // An installed-app run on a physical iPhone; deviceId is then its hardware UDID.
  iosPhysical?: IosPhysicalTarget;
}

export interface WireRequest {
  runId: string;
  t0: number;
  walkBudgetMs: number;
  stepBudgetMs?: number;
  attachBudgetMs: number;
  plan: string;
  prepared?: PreparedPlan;
  preflightCalls?: JevCall[];
  platform: 'ios' | 'android';
  appId: string;
  appRoot: string;
  // A pull request run: its blocks are read and saved only in its own worktree, never through a link.
  ownBlocksOnly?: true;
  runDir: string;
  lease: string;
  target: WireTarget;
  videoPolicy?: 'strict' | 'non-strict' | 'undeclared';
  playProtectAutoDecline?: boolean;
  loginBlock?: string;
  loginMarker?: LoginMarker;
  loginSnapshot?: { slug: string; content: string | null };
  // installed: the app already on the device, with no debugger, no bundle proof and no model.
  // mock: a development build the CLI launched into the named scenario below.
  appSource?: 'installed' | 'mock';
  mockScenario?: MockWalkScenario;
  // Navigation-only mode: the closed set of inputs, and the testIDs a Tap may name.
  interaction?: { policy: 'navigation-only'; targets: string[] };
  // check --continue-from: the CLI proved this process is the one an earlier run left on screen and did not
  // launch it again; the walk must start and stay on it. Android only: the file holding this run's Metro
  // bundle-request count, which must stay 0, since a bundle request reloads the kept app's JavaScript.
  continued?: { pid: number; bundleRequests?: string };
  // The run this one continues from may have shown private text this process never learned: no screen leaves.
  privateHistory?: true;
  // What a run of an installed app keeps of the app's screen. Missing means hide-text: an older CLI sends no key.
  screenContent?: ScreenContent;
  // check --pace: the least time in ms between the last acting or waiting step's pass and the next paced step.
  paceMs?: number;
  // Fixture texts by file name, from the private request line only; parsePublicRequest never returns them.
  requestFixtures?: ReadonlyMap<string, string>;
}

// Exactly one of id or text, never empty.
export function validMarker(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    (keys[0] === 'id' || keys[0] === 'text') &&
    typeof value[keys[0]] === 'string' &&
    (value[keys[0]] as string).length > 0
  );
}

export interface Refusal extends Partial<Omit<Ledger, 'verdict'>> {
  verdict: 'REFUSED';
  code: string;
  message: string;
  lease: string;
  admission?: AdmissionFacts;
  // Mocked walks only: why the app did not confirm, the advice to print, which stop ended a walk
  // without its ledger, and a scenario loss that happened beside a more important stop.
  unconfirmed?: MockUnconfirmed;
  remedy?: Remedy;
  stop?: 'cancel' | 'privacy' | 'teardown';
  lost?: true;
  // CONTINUATION_UNPROVEN only: the closed reason, which survives the masking of the message.
  continuation?:
    | 'app_not_running'
    | 'app_process_changed'
    | 'app_identity_unknown'
    | 'app_reloaded'
    | 'app_reload_unknown';
}

// interaction and paceMs: the walk's confirmation that it ran under the mode and the pace the CLI asked for.
export type ResultPayload = (Ledger | Refusal) & {
  interaction?: 'navigation-only';
  paceMs?: number;
};

export function resultForWalk(result: WalkResult, lease: string): ResultPayload {
  return result.verdict === 'REFUSED' ? { ...result, lease } : result;
}

// A lost scenario replaces the walk's verdict and keeps what the walk observed, its failed line included.
export function lostMockResult(
  walked: Partial<Omit<RefusedLedger, 'verdict'>> & { interaction?: unknown },
  lease: string,
  failed: { line: number; sent: boolean } | undefined,
): Refusal {
  const {
    interaction: _interaction,
    recipe: _recipe,
    refusedPlanLine: _line,
    refusedLineSent: _sent,
    ...observed
  } = walked;
  return {
    ...observed,
    ...(failed && failed.line === observed.failure?.step
      ? { refusedPlanLine: failed.line, ...(failed.sent ? { refusedLineSent: true as const } : {}) }
      : {}),
    // Advice for the refusal this one replaces.
    remedy: undefined,
    ...mockRefusal(MOCK_SCENARIO_LOST),
    verdict: 'REFUSED',
    lease,
  };
}

function validInteraction(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).sort().join(',') === 'policy,targets' &&
    value.policy === 'navigation-only' &&
    Array.isArray(value.targets) &&
    value.targets.every((target) => typeof target === 'string' && target.trim() !== '')
  );
}

export class WireError extends Error {}

export class RequestFixturesInvalid extends WireError {
  constructor() {
    super('request fixtures are invalid');
  }
}

export class PrivateListInvalid extends WireError {
  constructor() {
    super('the list of private texts is invalid');
  }
}

// The result line and the exit code must agree: 0 PASS, 1 FAIL, 4 typed refusal.
export function exitCodeFor(result: ResultPayload): 0 | 1 | 4 {
  switch (result.verdict) {
    case 'PASS':
      return 0;
    case 'FAIL':
      return 1;
    default:
      return 4;
  }
}

export function verdictAgrees(verdict: string, exit: number): boolean {
  return (
    (verdict === 'PASS' && exit === 0) ||
    (verdict === 'FAIL' && exit === 1) ||
    (verdict === 'REFUSED' && exit === 4)
  );
}

// The first row the child writes, so a child that dies later always has a last row.
export const STARTUP_ROW_FIELDS = [
  'block',
  'line',
  'attempt',
  'kind',
  'resolvedBy',
  't',
  'outcome',
] as const;

export function startupRow(): LedgerRow {
  return {
    block: '',
    line: 0,
    text: 'startup',
    attempt: 1,
    kind: 'step',
    resolvedBy: 'exact',
    t: 0,
    outcome: 'pass',
  };
}

const TYPES: ReadonlySet<string> = new Set([
  'request',
  'admitted',
  'start',
  'diagnostic',
  'row',
  'resource',
  'result',
  'cancel',
]);

// Each optional signal is all-or-nothing: a path with its launch baselines, or none of them.
function signalValid(path: unknown, ...atLaunch: unknown[]): boolean {
  if (path === undefined && atLaunch.every((count) => count === undefined)) return true;
  return (
    typeof path === 'string' &&
    isAbsolute(path) &&
    atLaunch.every((count) => Number.isSafeInteger(count) && (count as number) >= 0)
  );
}

function optionalSignalsValid(signal: NonNullable<WireTarget['metroBundleRequests']>): boolean {
  return (
    signalValid(signal.outcomesPath, signal.completedAtLaunch, signal.failedAtLaunch) &&
    signalValid(signal.registeredPath, signal.registeredAtLaunch)
  );
}

function validCall(value: unknown): boolean {
  return (
    isRecord(value) &&
    Array.isArray(value.questionIds) &&
    value.questionIds.every((id) => typeof id === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(id)) &&
    ['preflight', 'parse'].includes(String(value.scope)) &&
    Number.isSafeInteger(value.ms) &&
    (value.ms as number) >= 0 &&
    (value.inputTokens === null ||
      (Number.isSafeInteger(value.inputTokens) && (value.inputTokens as number) >= 0)) &&
    ['ok', 'timeout', 'deadline', 'network', 'http', 'invalid'].includes(String(value.outcome)) &&
    (value.diagnostic === undefined ||
      value.diagnostic === null ||
      value.diagnostic === 'retry-after-outside-window') &&
    (value.status === undefined ||
      (Number.isInteger(value.status) &&
        (value.status as number) >= 100 &&
        (value.status as number) <= 599))
  );
}

export function parseEnvelope(line: string): Envelope | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const e = value as Record<string, unknown>;
  if (
    e.v !== WIRE_VERSION ||
    typeof e.runId !== 'string' ||
    typeof e.seq !== 'number' ||
    typeof e.type !== 'string' ||
    !TYPES.has(e.type) ||
    e.payload === undefined
  ) {
    return null;
  }
  return e as unknown as Envelope;
}

export function parsePublicRequest(line: string): WireRequest {
  const envelope = parseEnvelope(line);
  if (!envelope) throw new WireError('the first stdin line is not a v1 wire envelope');
  if (envelope.type !== 'request')
    throw new WireError(`expected a request envelope, got ${envelope.type}`);
  if (envelope.seq !== 1) throw new WireError('the request must be seq 1');
  const p = envelope.payload as Partial<WireRequest> | null;
  const target = p?.target as Partial<WireTarget> | undefined;
  const bad =
    !p ||
    typeof p.runId !== 'string' ||
    !p.runId ||
    !Number.isSafeInteger(p.t0) ||
    !Number.isSafeInteger(p.walkBudgetMs) ||
    (p.walkBudgetMs as number) < 1 ||
    (p.stepBudgetMs !== undefined &&
      (!Number.isSafeInteger(p.stepBudgetMs) || p.stepBudgetMs < 1)) ||
    !Number.isSafeInteger(p.attachBudgetMs) ||
    (p.attachBudgetMs as number) < 1 ||
    typeof p.plan !== 'string' ||
    (p.preflightCalls !== undefined &&
      (!Array.isArray(p.preflightCalls) || !p.preflightCalls.every(validCall))) ||
    (p.platform !== 'ios' && p.platform !== 'android') ||
    typeof p.appId !== 'string' ||
    typeof p.appRoot !== 'string' ||
    !isAbsolute(p.appRoot) ||
    (p.ownBlocksOnly !== undefined && p.ownBlocksOnly !== true) ||
    typeof p.runDir !== 'string' ||
    typeof p.lease !== 'string' ||
    !target ||
    typeof target.deviceId !== 'string' ||
    typeof target.deviceName !== 'string' ||
    target.deviceName.trim() === '' ||
    !Number.isInteger(target.metroPort) ||
    (target.metroPort as number) < 1 ||
    (target.metroPort as number) > 65535 ||
    typeof target.metroUrlForDevice !== 'string' ||
    typeof target.worktree !== 'string' ||
    (target.metroBundleRequests !== undefined &&
      (typeof target.metroBundleRequests?.path !== 'string' ||
        !isAbsolute(target.metroBundleRequests.path) ||
        !Number.isSafeInteger(target.metroBundleRequests.atLaunch) ||
        target.metroBundleRequests.atLaunch < 0 ||
        !optionalSignalsValid(target.metroBundleRequests))) ||
    (target.manifestWarm !== undefined &&
      (!Number.isSafeInteger(target.manifestWarm?.ms) ||
        target.manifestWarm.ms < 0 ||
        !Number.isSafeInteger(target.manifestWarm.attempts) ||
        target.manifestWarm.attempts < 1)) ||
    (target.warmLane !== undefined && target.warmLane !== true) ||
    (target.androidLaunchUrl !== undefined &&
      (p.platform !== 'android' ||
        !isAndroidDevClientLaunchUrl(target.androidLaunchUrl, target.metroPort as number))) ||
    (p.loginBlock !== undefined && (!isValidActionId(p.loginBlock) || !p.loginMarker)) ||
    (p.loginMarker !== undefined && !validMarker(p.loginMarker)) ||
    (p.videoPolicy !== undefined &&
      !['strict', 'non-strict', 'undeclared'].includes(p.videoPolicy)) ||
    (p.playProtectAutoDecline !== undefined && typeof p.playProtectAutoDecline !== 'boolean') ||
    (p.appSource !== undefined && !['installed', 'mock'].includes(p.appSource)) ||
    (p.appSource === 'mock'
      ? !validMockScenario(p.mockScenario, 'walk') || p.privateHistory !== undefined
      : p.mockScenario !== undefined) ||
    (p.interaction !== undefined &&
      (p.appSource !== 'installed' || !validInteraction(p.interaction))) ||
    (p.continued !== undefined &&
      ((p.platform !== 'ios' && p.platform !== 'android') ||
        p.appSource !== undefined ||
        !isRecord(p.continued) ||
        !(
          Object.keys(p.continued).sort().join(',') === 'pid' ||
          (p.platform === 'android' &&
            Object.keys(p.continued).sort().join(',') === 'bundleRequests,pid' &&
            typeof p.continued.bundleRequests === 'string' &&
            isAbsolute(p.continued.bundleRequests))
        ) ||
        !Number.isSafeInteger(p.continued.pid) ||
        p.continued.pid < 1)) ||
    (p.paceMs !== undefined &&
      (!Number.isSafeInteger(p.paceMs) || p.paceMs < PACE_MIN_MS || p.paceMs > PACE_MAX_MS)) ||
    (p.privateHistory !== undefined &&
      (p.privateHistory !== true ||
        (p.platform !== 'ios' && p.platform !== 'android') ||
        p.appSource !== undefined)) ||
    (p.screenContent !== undefined &&
      (p.appSource !== 'installed' || !isScreenContent(p.screenContent))) ||
    (target.iosPhysical !== undefined &&
      (p.platform !== 'ios' ||
        p.appSource !== 'installed' ||
        // The walk derives these from the request's interaction; the target never brings its own.
        (target.iosPhysical as Partial<IosPhysicalTarget> | null)?.navigationTargets !==
          undefined ||
        parseIosPhysicalTarget(target.iosPhysical)?.hardwareUdid !== target.deviceId));
  if (bad) throw new WireError('the request payload is missing required fields');
  if (p.runId !== envelope.runId) throw new WireError('the request payload names another run');
  const {
    inputs: _inputs,
    inputProtocol: _protocol,
    ...publicRequest
  } = p as Partial<WireRequest> & { inputs?: unknown; inputProtocol?: unknown };
  const keys = [
    'runId',
    't0',
    'walkBudgetMs',
    'stepBudgetMs',
    'attachBudgetMs',
    'plan',
    'prepared',
    'preflightCalls',
    'platform',
    'appId',
    'appRoot',
    'ownBlocksOnly',
    'runDir',
    'lease',
    'target',
    'videoPolicy',
    'playProtectAutoDecline',
    'loginBlock',
    'loginMarker',
    'loginSnapshot',
    'appSource',
    'mockScenario',
    'interaction',
    'continued',
    'privateHistory',
    'screenContent',
    'paceMs',
  ];
  return Object.fromEntries(
    Object.entries(publicRequest).filter(([key]) => keys.includes(key)),
  ) as unknown as WireRequest;
}

export const PRIVATE_REQUEST_MAX_BYTES = 16 * 1024 * 1024;

export async function readPrivateLine(input: AsyncIterable<Buffer | string>): Promise<string> {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let bytes = 0;
  for await (const chunk of input) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > PRIVATE_REQUEST_MAX_BYTES) throw new WireError('private request exceeds limit');
    buffered += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const newline = buffered.indexOf('\n');
    if (newline >= 0) return buffered.slice(0, newline).trim();
  }
  const line = (buffered + decoder.end()).trim();
  if (!line) throw new WireError('stdin closed before a request arrived');
  return line;
}

export function parsePrivateRequest(line: string): {
  request: WireRequest;
  inputs: RunInputs;
  privacy: ObservedPrivacy;
} {
  const request = parsePublicRequest(line);
  const payload = parseEnvelope(line)!.payload;
  if (!isRecord(payload)) throw new WireError('runtime inputs are invalid');
  const fixtures = parseRequestFixtures(
    payload.requestFixtures,
    request.platform === 'ios' && !request.appSource ? planRequestFixtures(request.plan) : [],
  );
  if (!fixtures) throw new RequestFixturesInvalid();
  const listed = parsePrivateOnScreen(payload.privateOnScreen);
  if (!listed) throw new PrivateListInvalid();
  if (request.loginSnapshot !== undefined) {
    const snap = request.loginSnapshot;
    if (
      !isRecord(snap) ||
      Object.keys(snap).sort().join(',') !== 'content,slug' ||
      snap.slug !== request.loginBlock ||
      !request.loginMarker ||
      !validMarker(request.loginMarker) ||
      (snap.content !== null && typeof snap.content !== 'string')
    )
      throw new WireError('runtime inputs are invalid');
  }
  if (request.loginSnapshot?.content) {
    const stored = readBlock(request.loginSnapshot.content);
    if (
      'invalid' in stored ||
      stored.header.appId !== request.appId ||
      stored.header.platform !== request.platform
    )
      throw new WireError('runtime inputs are invalid');
  }
  const inventory = inputInventory(request.plan, request.loginSnapshot);
  const names = inventory.requiredInputs;
  if (
    (names.length ||
      payload.inputs !== undefined ||
      payload.inheritedInputs !== undefined ||
      payload.inputProtocol !== undefined) &&
    payload.inputProtocol !== 1
  )
    throw new WireError('runtime inputs are invalid');
  if (request.loginBlock && names.length && !request.loginSnapshot)
    throw new WireError('runtime inputs are invalid');
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs(
    payload.inputs ?? {},
    names,
    privacy,
    inventory.nonSecretInputs,
    (payload.inheritedInputs ?? []) as InheritedInput[],
  );
  withInputs(inputs, () => {
    assertLoginPolicy(request.loginSnapshot, inputs);
    for (const text of [request.runId, request.appId, request.lease, request.loginBlock ?? ''])
      inputs.assertHashSafe(text);
  });
  privacy.listTexts(listed);
  if (fixtures.size === 0) return { request, inputs, privacy };
  privacy.withholdScreens({ cause: 'request-fixture', pictures: true });
  return { request: { ...request, requestFixtures: fixtures }, inputs, privacy };
}

export function parseRequest(line: string): WireRequest {
  return parsePrivateRequest(line).request;
}
export async function readRequest(input: AsyncIterable<Buffer | string>): Promise<WireRequest> {
  return parseRequest(await readPrivateLine(input));
}
export async function readPrivateRequest(input: AsyncIterable<Buffer | string>) {
  return parsePrivateRequest(await readPrivateLine(input));
}

export interface WireWriter {
  diagnostic(payload: unknown): void;
  admitted(mocked?: boolean): void;
  start(payload: StepStart): void;
  // `sent`: whether this step's own action may have reached the app; only a mocked walk says so.
  row(payload: LedgerRow, sent?: boolean): void;
  runnerDriver(pid: number): void;
  result(payload: ResultPayload): 0 | 1 | 4;
  readonly seq: number;
}

// seq 1 is the request the CLI wrote; everything the child writes counts up from 2.
export function createWriter(write: (line: string) => void, runId: string): WireWriter {
  let seq = 1;
  let closed = false;
  let diagnostics = 0;
  let outcomes = 0;
  const send = (type: EnvelopeType, payload: unknown): void => {
    if (closed) throw new WireError('the result line was already written; nothing may follow it');
    seq += 1;
    const envelope: Envelope = { v: WIRE_VERSION, runId, seq, type, payload };
    write(`${JSON.stringify(envelope)}\n`);
  };
  return {
    diagnostic: (payload) => {
      if (closed) return;
      try {
        const clean = cleanDiagnostic(payload);
        if (!clean) return;
        if (
          !currentInputs()?.hasInputs &&
          !(
            clean.kind === 'timing' &&
            clean.code === 'CENTRE_COVERED' &&
            clean.branch !== undefined
          ) &&
          ![
            'target-miss',
            'media-withheld',
            'label-provenance',
            'interruption-rejected',
            'press-retry',
            'mock-phase',
          ].includes(String(clean.kind)) &&
          !(clean.kind === 'metric' && keptWithoutInputs(clean.stage, isMockWalk()))
        )
          return;
        if (clean.kind === 'block-outcome' || clean.kind === 'login-outcome') {
          if (outcomes >= 10_000) return;
          outcomes++;
        } else {
          if (diagnostics >= 20_000) return;
          diagnostics++;
        }
        send('diagnostic', clean);
      } catch {
        // Diagnostics cannot change the run's outcome.
      }
    },
    admitted: (mocked = false) =>
      send('admitted', mocked ? { mockProtocol: MOCK_PROTOCOL_VERSION } : {}),
    start: ({ operationId, line, kind, t, mock }) =>
      send('start', { operationId, line, kind, t, ...mock }),
    row: (payload, sent) => send('row', sent === undefined ? payload : { ...payload, sent }),
    // The CLI records the driver's own process group before it can outlive this child.
    runnerDriver: (pid) => {
      if (!closed) send('resource', { kind: 'runner_driver', pid });
    },
    result: (payload) => {
      if (payload.verdict === 'REFUSED' && payload.admission !== undefined) {
        const admission = cleanAdmissionFacts(payload.admission);
        if (!admission) throw new WireError('invalid admission facts');
        payload = { ...payload, admission };
      }
      send('result', payload);
      closed = true;
      return exitCodeFor(payload);
    },
    get seq() {
      return seq;
    },
  };
}

export function missingResult(rows: LedgerRow[], seen: string, inFlight?: number): Ledger {
  return ledgerWithoutResult(rows, seen, inFlight);
}
