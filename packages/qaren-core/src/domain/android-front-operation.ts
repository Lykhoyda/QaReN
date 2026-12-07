import { AsyncLocalStorage } from 'node:async_hooks';

export type AndroidSendDisposition = 'none' | 'possible' | 'completed';
export type AndroidRecoveryCut = 'restartable' | 'verify-only';
export type AndroidFillVerdict = 'exact' | 'uncertain';

type Mode = 'normal' | 'recover-before-send' | 'read-only' | 'offered' | 'resumed' | 'closed';
type Admission = Readonly<{ generation: number; resumed: boolean }>;
type SendHandle = Readonly<{ admission: Admission }>;
type RestartPermit = Readonly<{ generation: number }>;

/**
 * One logical Android walk item, nested login included: which sends may leave, whether any may
 * have reached the device, and the single recovery the item may spend.
 */
export class AndroidFrontOperation {
  private mode: Mode = 'normal';
  private readonly pending = new Set<SendHandle>();
  private hadInput = false;
  private permit?: RestartPermit;
  private resumedAdmission?: Admission;
  private generation = 0;
  private stopped = false;
  private stale = false;
  private fillVerifier?: () => Promise<AndroidFillVerdict>;

  constructor(
    private readonly deadline: number,
    private readonly now: () => number,
    private readonly cancelled: () => boolean = () => false,
  ) {}

  get readGeneration(): number {
    return this.generation;
  }

  get frontStopped(): boolean {
    return this.stopped;
  }

  get runnerStale(): boolean {
    return this.stale;
  }

  private current(): boolean {
    const now = this.now();
    return !this.cancelled() && Number.isFinite(now) && now < this.deadline;
  }

  admit(generation: number, planned: boolean): Admission | undefined {
    if (!this.current() || this.stopped || generation !== this.generation) return;
    if (this.mode === 'normal') return Object.freeze({ generation, resumed: false });
    if (this.mode !== 'resumed' || !planned) return;
    this.mode = 'closed';
    return (this.resumedAdmission = Object.freeze({ generation, resumed: true }));
  }

  beginSend(admission: Admission): SendHandle | undefined {
    if (!this.current() || this.stopped || admission.generation !== this.generation) return;
    // A renewed generation spends its one planned send only: no clearance or follow-on input.
    const open =
      (this.mode === 'normal' && !admission.resumed) ||
      (this.mode === 'closed' &&
        admission === this.resumedAdmission &&
        !this.hadInput &&
        this.pending.size === 0);
    if (!open) return;
    const handle = Object.freeze({ admission });
    this.pending.add(handle);
    return handle;
  }

  // Only a pending handle settles; a reply after the cut cannot undo what the cut decided.
  settle(handle: SendHandle, disposition: AndroidSendDisposition): boolean {
    if (!this.pending.delete(handle)) return false;
    if (disposition !== 'none') this.hadInput = true;
    return true;
  }

  markFrontStop(generation: number): void {
    if (generation === this.generation) this.stopped = true;
  }

  markRunnerStale(generation: number): void {
    if (generation !== this.generation) return;
    this.stale = true;
    this.stopped = true;
  }

  // The latest write of the current generation is the one a cut can interrupt.
  registerFillVerifier(verify: () => Promise<AndroidFillVerdict>): void {
    this.fillVerifier = verify;
  }

  takeFillVerifier(): (() => Promise<AndroidFillVerdict>) | undefined {
    const verify = this.fillVerifier;
    this.fillVerifier = undefined;
    return verify;
  }

  cutForRecovery(): AndroidRecoveryCut | undefined {
    if (!this.current() || this.mode !== 'normal') {
      this.invalidate();
      return;
    }
    if (this.pending.size === 0 && !this.hadInput) {
      this.mode = 'recover-before-send';
      return 'restartable';
    }
    this.hadInput = true;
    this.pending.clear();
    this.mode = 'read-only';
    return 'verify-only';
  }

  invalidate(): void {
    this.pending.clear();
    this.permit = undefined;
    this.mode = 'closed';
    this.resumedAdmission = undefined;
  }

  restored(): RestartPermit | undefined {
    if (!this.current() || this.stale || this.mode !== 'recover-before-send') return;
    this.mode = 'offered';
    return (this.permit = Object.freeze({ generation: this.generation }));
  }

  restart(permit: RestartPermit | undefined): boolean {
    if (!this.current() || this.mode !== 'offered' || !permit || permit !== this.permit)
      return false;
    this.permit = undefined;
    this.generation++;
    this.stopped = false;
    this.fillVerifier = undefined;
    this.mode = 'resumed';
    return true;
  }
}

type Scope = Readonly<{ operation: AndroidFrontOperation; generation: number }>;
const scope = new AsyncLocalStorage<Scope>();

export function androidFrontScope<T>(operation: AndroidFrontOperation, run: () => T): T {
  return scope.run({ operation, generation: operation.readGeneration }, run);
}

export function currentAndroidFrontOperation(): AndroidFrontOperation | undefined {
  return scope.getStore()?.operation;
}

export function markAndroidFrontStop(): void {
  const current = scope.getStore();
  current?.operation.markFrontStop(current.generation);
}

export function markAndroidRunnerStale(): void {
  const current = scope.getStore();
  current?.operation.markRunnerStale(current.generation);
}
