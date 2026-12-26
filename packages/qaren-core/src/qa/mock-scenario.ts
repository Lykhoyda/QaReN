import { interruptible, isAbort, NoTimeLeft, sleep } from '../domain/cancellation.js';
import {
  ANDROID_RUNNER_BUILD_FAILED,
  ANDROID_RUNNER_BUILD_TIMEOUT,
} from '../domain/android-runner-build.js';
import { currentMockWorld, type MockWorld } from '../domain/mock-world.js';
import { QaDispatchError } from '../domain/qa-dispatch.js';
import { HandlerError } from './adapt.js';
import type { AndroidProcessGuard } from './capture.js';
import { isRecord } from './questions.js';

export const MOCK_PROTOCOL_VERSION = 1 as const;

export const MOCK_PROTOCOL_UNAVAILABLE = 'MOCK_PROTOCOL_UNAVAILABLE';
export const MOCK_REQUEST_FAULT_CONFLICT = 'MOCK_REQUEST_FAULT_CONFLICT';
export const MOCK_SCENARIO_PROCESS_UNPROVEN = 'MOCK_SCENARIO_PROCESS_UNPROVEN';
export const MOCK_SCENARIO_UNCONFIRMED = 'MOCK_SCENARIO_UNCONFIRMED';
export const MOCK_SCENARIO_LOST = 'MOCK_SCENARIO_LOST';

const MESSAGES = {
  [MOCK_PROTOCOL_UNAVAILABLE]:
    'the QaReN core runtime does not match the mock scenario protocol version',
  [MOCK_REQUEST_FAULT_CONFLICT]:
    'request fault steps cannot run in a named mock scenario because the app owns its network mocks',
  [MOCK_SCENARIO_PROCESS_UNPROVEN]: 'the mocked app process could not be proven before attaching',
  [MOCK_SCENARIO_UNCONFIRMED]: 'the app did not confirm entering the requested mock scenario',
  [MOCK_SCENARIO_LOST]: 'the confirmed mock scenario runtime was lost during the walk',
} as const;

export type MockRefusalCode = keyof typeof MESSAGES;

export const mockRefusal = (code: MockRefusalCode): { code: MockRefusalCode; message: string } => ({
  code,
  message: MESSAGES[code],
});

// QaReN's own Android runner build: its real error names paths, times and build steps, which a mocked
// check must not repeat.
export const MOCK_BUILD_MESSAGES = new Map<string, string>([
  [
    ANDROID_RUNNER_BUILD_FAILED,
    'QaReN could not build its own Android runner before attaching to the app.',
  ],
  [
    ANDROID_RUNNER_BUILD_TIMEOUT,
    'QaReN stopped its Android runner build at the time limit before attaching to the app.',
  ],
]);

// Why the app's marker did not confirm the scenario, and how many times it was really read.
export interface MockUnconfirmed {
  reason: 'absent' | 'invalid' | 'mismatch' | 'disconnected' | 'timeout' | 'world-changed';
  attempts: number;
}

export class MockRefused extends HandlerError {
  constructor(
    code: MockRefusalCode,
    readonly unconfirmed?: MockUnconfirmed,
  ) {
    super(code, MESSAGES[code]);
  }
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const NONCE = /^[0-9a-f]{32}$/;

export interface MockWalkScenario {
  v: typeof MOCK_PROTOCOL_VERSION;
  name: string;
  nonce: string;
}

// Preflight carries no nonce: nothing is launched yet.
export function validMockScenario(value: unknown, phase: 'preflight' | 'walk'): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).sort().join(',') === (phase === 'walk' ? 'name,nonce,v' : 'name,v') &&
    value.v === MOCK_PROTOCOL_VERSION &&
    typeof value.name === 'string' &&
    NAME.test(value.name) &&
    (phase === 'preflight' || (typeof value.nonce === 'string' && NONCE.test(value.nonce)))
  );
}

const READ_MS = 1_500;
const REREAD_AFTER_MS = 500;
const PROOF_MS = 3_500;

// Runs no app code and lets only a closed word out; the patterns above allow no quote in the values.
const markerExpression = ({ v, name, nonce }: MockWalkScenario): string =>
  `(function(){try{var d=Object.getOwnPropertyDescriptor(globalThis,'__QAREN_MOCK_READY');if(!d)return 'absent';if(!('value' in d)||d.writable!==false||d.configurable!==false||d.enumerable!==false||typeof d.value!=='string')return 'invalid';return d.value==="v${v}:${name}:${nonce}"?'match':'mismatch';}catch(e){return 'invalid';}})()`;

export interface MockRuntime {
  currentHelperToken(): object | undefined;
  isHelperWorldCurrent(token: object): boolean;
  pinHelperWorld(token: object): void;
  readHelperWorld(
    token: object,
    expression: string,
    timeoutMs: number,
  ): Promise<{ value: unknown } | { failure: MockUnconfirmed['reason'] }>;
}

// The one owner of a mocked walk's identity: the app process and JavaScript runtime that confirmed the
// scenario. Before admission a changed app is refused as unproven; after it, any change is a loss that
// stays recorded whatever happens next.
export class MockSession implements MockWorld {
  starts = 0;
  private pid?: number;
  private world?: object;
  private attempts = 0;
  private admitted = false;
  private latched = false;
  private closed = false;
  private disposed = false;
  private runtime?: MockRuntime;
  private readProcess: (until: number) => Promise<number | undefined> = async () => undefined;

  constructor(
    readonly scenario: MockWalkScenario,
    private readonly now: () => number = () => performance.now(),
  ) {}

  attach(runtime: MockRuntime, readProcess: (until: number) => Promise<number | undefined>): void {
    this.runtime = runtime;
    this.readProcess = readProcess;
  }

  get lost(): boolean {
    if (this.admitted && !this.disposed && !this.current(this.world)) this.latched = true;
    return this.latched;
  }

  live(identity = this.world): boolean {
    return !this.closed && !this.lost && (identity === undefined || this.current(identity));
  }

  // QaReN is about to replace the app process itself; the next one it proves is the walk's.
  relaunching(): void {
    this.pid = undefined;
  }

  async proveProcess(until = Infinity): Promise<void> {
    const pid = await this.process(until);
    if (this.now() >= until) this.refuseWorld('timeout');
    if (pid === undefined || (this.pid !== undefined && pid !== this.pid)) this.refuseProcess();
    this.pid = pid;
  }

  // One deadline covers the whole proof, so a proof that finishes after it admits nothing.
  async confirm(deadline: number): Promise<void> {
    const until = Math.min(deadline, this.now() + PROOF_MS);
    const world = this.runtime?.currentHelperToken();
    await this.proveProcess(until);
    let outcome = world ? await this.readMarker(world, until) : 'disconnected';
    await this.proveProcess(until);
    if (outcome === 'match' && !this.current(world)) outcome = 'world-changed';
    if (outcome !== 'match') this.refuseWorld(outcome);
    this.world = world!;
    this.runtime!.pinHelperWorld(world!);
  }

  async prove(identity = this.world ?? this.runtime?.currentHelperToken()): Promise<object> {
    const pid = this.closed ? undefined : await this.process(Infinity);
    if (this.closed) throw new QaDispatchError('RUN_CANCELLED');
    if (pid === undefined || pid !== this.pid) this.refuseProcess();
    if (!identity || !this.live(identity))
      this.refuseWorld(identity ? 'world-changed' : 'disconnected');
    return identity;
  }

  // Announces the admission in the same turn as its last proof, so no send can come between them.
  async admit(announce: () => void): Promise<void> {
    await this.prove();
    this.admitted = true;
    announce();
  }

  // The walk has its evidence: one last proof, which latches a loss itself, and no send after it.
  async settle(): Promise<void> {
    if (this.admitted && !this.lost) await this.prove().catch(() => undefined);
    this.closed = true;
  }

  // Called just before QaReN disconnects the debugger itself, which is not the app's loss.
  dispose(): void {
    this.latched = this.lost;
    this.disposed = true;
  }

  private current(world: object | undefined): boolean {
    return world !== undefined && this.runtime?.isHelperWorldCurrent(world) === true;
  }

  // Undefined when the app is not running or its process cannot be read.
  private process(until: number): Promise<number | undefined> {
    return interruptible(() => this.readProcess(until)).catch((error: unknown) => {
      if (isAbort(error)) throw error;
      if (error instanceof NoTimeLeft) this.refuseWorld('timeout');
      return undefined;
    });
  }

  private refuseProcess(): never {
    return this.refuse(new MockRefused(MOCK_SCENARIO_PROCESS_UNPROVEN));
  }

  private refuseWorld(reason: MockUnconfirmed['reason']): never {
    const { attempts } = this;
    return this.refuse(new MockRefused(MOCK_SCENARIO_UNCONFIRMED, { reason, attempts }));
  }

  private refuse(beforeAdmission: MockRefused): never {
    if (!this.admitted) throw beforeAdmission;
    this.latched = true;
    throw new MockRefused(MOCK_SCENARIO_LOST);
  }

  private async readMarker(
    world: object,
    until: number,
  ): Promise<MockUnconfirmed['reason'] | 'match'> {
    const read = async () => {
      if (!this.current(world)) return 'world-changed';
      const startedAt = this.now();
      const budget = Math.min(READ_MS, Math.floor(until - startedAt));
      if (budget <= 0) return 'timeout';
      this.attempts += 1;
      const answer = await interruptible(() =>
        this.runtime!.readHelperWorld(world, markerExpression(this.scenario), budget),
      );
      if (this.now() - startedAt >= budget) return 'timeout';
      if ('failure' in answer) return answer.failure;
      const { value } = answer;
      return value === 'match' || value === 'absent' || value === 'mismatch' ? value : 'invalid';
    };
    const first = await read();
    // Only absence can still change: the app defines its marker once, after its mocks are in place.
    if (first !== 'absent' || until - this.now() <= REREAD_AFTER_MS) return first;
    await sleep(REREAD_AFTER_MS);
    return read();
  }
}

// The session owns a mocked walk's identity, so a change the Android guard finds ends the walk as that
// session's loss, at the step that met it. The guard's own finding stays in the ledger.
export function mockedProcessGuard(
  guard: AndroidProcessGuard,
  mock: Pick<MockSession, 'prove'>,
): AndroidProcessGuard {
  return {
    ...guard,
    async check(deadline) {
      const answer = await guard.check(deadline);
      if (answer === 'changed') await mock.prove();
      return answer;
    },
    async settle() {
      const standing = await guard.settle();
      return standing.state === 'changed' ? { ...standing, reported: true } : standing;
    },
  };
}

// The session of the mocked walk this code runs in, if it runs in one.
export function mockSession(): MockSession | undefined {
  const world = currentMockWorld();
  return world instanceof MockSession ? world : undefined;
}
