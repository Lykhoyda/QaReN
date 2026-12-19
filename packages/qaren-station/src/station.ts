import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.ts';
import {
  afterAttempt,
  enter,
  hasAttemptLeft,
  MAX_ATTEMPTS,
  isActive,
  nextQueued,
  noteBody,
  noteMarker,
  pauseBody,
  pauseIsAnnounced,
  pauseMarker,
  publishIsFinal,
  runIsSpoiled,
  reconcile,
  type Attempt,
  type Job,
  type NoticedBy,
  type Pause,
  type PauseCause,
  type Request,
} from './domain.ts';
import { GitHub, type Comment, type PullRequest, type SignIn } from './github.ts';
import { commandLines, run } from './processes.ts';
import { Qaren } from './qaren.ts';
import { pause, Polling, type RequestSource } from './requests.ts';
import { Store } from './store.ts';
import { readSecret, Webhook, type Receiver } from './webhook.ts';

const ENVIRONMENT = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'DEVELOPER_DIR',
];
const SIGNED_OUT = 'GITHUB_AUTH_UNAVAILABLE';
const RUN_ID_POLL_MS = 500;
const GONE_POLL_MS = 500;
const REFUSAL_LOG_MS = 60_000;

// `again`: there may be more to do now. `idle`: nothing until a request arrives or the next look.
// `later`: something was refused, so wait a full interval even if a request arrives.
type Step = 'again' | 'idle' | 'later';

export class Station {
  readonly #config: Config;
  readonly #signIn: SignIn;
  readonly #log: (line: string) => void;
  readonly #store: Store;
  readonly #github: GitHub;
  readonly #qaren: Qaren;
  readonly #source: RequestSource;
  readonly #stop = new AbortController();
  #walk: ChildProcess | null = null;
  // A state file from before a restart may name labels that are gone by now.
  #heard = false;
  #wake = new AbortController();

  constructor(config: Config, signIn: SignIn, log: (line: string) => void) {
    this.#config = config;
    this.#signIn = signIn;
    this.#log = log;
    this.#store = new Store(config.state, config.repository);
    const environment = () => this.#environment();
    this.#github = new GitHub(config.repository, environment);
    this.#qaren = new Qaren(config, environment);
    this.#source = new Polling(this.#github, config.pollSeconds);
  }

  async run(): Promise<void> {
    const receive = {
      requests: (all: Request[], by: NoticedBy) => this.#receive(all, by),
      failed: (error: unknown) => {
        this.#store.state.lastPollError = messageOf(error);
        this.#log(`looking for requests failed: ${messageOf(error)}`);
        this.#saveIfPossible();
      },
    };
    await Promise.all([
      this.#source.watch(receive, this.#stop.signal),
      this.#listen(),
      this.#workLoop(),
    ]);
  }

  // Calls only bring the next look forward, so nothing here can stop the station from polling.
  async #listen(): Promise<void> {
    const { webhook, repository, pollSeconds } = this.#config;
    const { state } = this.#store;
    state.webhook = webhook && {
      listening: false,
      lastCallAt: state.webhook?.lastCallAt ?? null,
      error: null,
    };
    this.#store.save();
    const status = state.webhook;
    if (!webhook || !status) return;
    let refusalLoggedAt = 0;
    const receiver: Receiver = {
      listening: () => {
        Object.assign(status, { listening: true, error: null });
        this.#saveIfPossible();
        this.#log(`webhook: listening on 127.0.0.1:${webhook.port}`);
      },
      called: (labelled) => {
        status.lastCallAt = now();
        this.#saveIfPossible();
        if (labelled) this.#source.hint();
      },
      failed: (error) => {
        if (status.error !== messageOf(error)) this.#log(`webhook is down: ${messageOf(error)}`);
        Object.assign(status, { listening: false, error: messageOf(error) });
        this.#saveIfPossible();
      },
      refused: (code) => {
        // Strangers will call a public address all day; their calls must not fill the log.
        if (Date.now() - refusalLoggedAt < REFUSAL_LOG_MS) return;
        refusalLoggedAt = Date.now();
        this.#log(`webhook: refused a call with ${code}`);
      },
    };
    await new Webhook(webhook, repository).serve(receiver, this.#stop.signal, pollSeconds);
  }

  // Why GitHub's calls cannot be received, or null. It holds no job back.
  webhookProblem(): string | null {
    try {
      if (this.#config.webhook) readSecret(this.#config.webhook.secretFile);
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  // Cancels a run in progress, which tears itself down, and lets a report being posted finish.
  stop(): void {
    this.#stop.abort();
    this.#walk?.kill('SIGTERM');
    this.#wake.abort();
  }

  // Why no run can start now, or null. Cheapest first.
  async preflight(): Promise<string | null> {
    const { app, qarenConfig, defaultPlan, qarenHome, minimumFreeGiB } = this.#config;
    const settings = textOf(qarenConfig);
    if (settings === null) return 'the app config cannot be read';
    // Without it `qaren publish` could push saved blocks to a pull request's branch.
    if (!/^keepBlocksLocal:\s*true\s*(#.*)?$/m.test(settings)) {
      return 'the app config must set keepBlocksLocal: true';
    }
    const plan = textOf(defaultPlan);
    if (plan === null) return 'the default plan cannot be read';
    if (!/^#\s.*\bdefault\b/im.test(plan)) return 'the default plan must say default in its title';
    const disk = statfsSync(existsSync(qarenHome) ? qarenHome : dirname(qarenHome));
    const free = (disk.bavail * disk.bsize) / 2 ** 30;
    if (free < minimumFreeGiB) return `${free.toFixed(0)} GiB free, below ${minimumFreeGiB} GiB`;
    const env = await this.#environment();
    const signIn = await this.#signIn.problem(env);
    if (signIn) return signIn;
    const fetched = await run('git', ['-C', app, 'fetch', '--quiet', 'origin'], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (fetched.code !== 0) return 'git cannot fetch the repository';
    return this.#qaren.doctor();
  }

  async #environment(): Promise<NodeJS.ProcessEnv> {
    // A service started at login has no locale, and CocoaPods fails without a UTF-8 one.
    const env: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8' };
    for (const name of [...ENVIRONMENT, ...this.#config.passEnvironment]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    return { ...env, ...(await this.#signIn.environment()) };
  }

  get #stopping(): boolean {
    return this.#stop.signal.aborted;
  }

  // --- Requests ---

  #receive(requests: Request[], noticedBy: NoticedBy): void {
    const { state } = this.#store;
    const known = new Set(state.jobs);
    reconcile(state.jobs, requests, now(), noticedBy);
    this.#store.forgetOld(requests, Date.now());
    state.lastPollAt = now();
    state.lastPollError = null;
    this.#store.save();
    this.#heard = true;
    for (const job of state.jobs)
      if (!known.has(job)) this.#say(job, `queued, noticed by ${noticedBy}`);
    this.#wake.abort();
  }

  async #announcePause(): Promise<void> {
    const { state } = this.#store;
    const pause = state.pause;
    if (!pause || !pauseIsAnnounced(pause, Date.now(), this.#config.pollSeconds * 1000)) return;
    for (const job of state.jobs.filter((j) => j.stage === 'queued' && !j.pauseNoted)) {
      try {
        const found = await this.#github.read(job.pr);
        const posted = found.ownComments.some((c) => c.body.startsWith(pauseMarker(job)));
        if (!posted && (found.eventId === null || state.pause !== pause)) continue;
        if (posted) job.pauseNoted = true;
        else await this.#postPauseNote(job, pause);
      } catch (error) {
        // One pull request that cannot be read must not keep the others from hearing.
        this.#say(job, `pause note failed: ${messageOf(error)}`);
        continue;
      }
      this.#store.save();
    }
  }

  // Like the note that ends a job: a refused comment is tried a few times, then given up.
  async #postPauseNote(job: Job, pause: Pause): Promise<void> {
    const file = join(this.#folder(job), 'pause.md');
    try {
      await this.#github.comment(job.pr, file, pauseBody(job, pause));
      job.pauseNoted = true;
      this.#say(job, 'pause note posted');
    } catch (error) {
      job.pauseTries += 1;
      job.pauseNoted = job.pauseTries > this.#config.publishRetrySeconds.length;
      this.#say(job, `pause note refused: ${messageOf(error)}`);
    }
  }

  // --- Jobs ---

  async #workLoop(): Promise<void> {
    while (!this.#stopping) {
      this.#wake = new AbortController();
      let next: Step = 'later';
      try {
        next = await this.#step();
        if (next !== 'again') await this.#announcePause();
      } catch (error) {
        this.#log(`trying again: ${messageOf(error)}`);
      }
      const wait = this.#config.pollSeconds * 1000;
      if (next === 'idle') await pause(wait, this.#wake.signal);
      if (next === 'later') await this.#sleep(wait);
    }
  }

  // Moves one job as far as it goes.
  async #step(): Promise<Step> {
    const { state } = this.#store;
    // Found here only after a restart or a failed step: every stage picks up where it was.
    const active = state.jobs.find(isActive);
    if (active) return this.#resume(active);
    if (!(await this.#lift())) return 'idle';
    const job = this.#heard ? nextQueued(state.jobs) : undefined;
    if (!job) return 'idle';
    const problem = await this.preflight();
    if (problem) {
      this.#pause('preflight', problem, null);
      return 'later';
    }
    this.#unpause('preflight');
    // Its label may have gone during the check.
    if (job.stage !== 'queued' || this.#stopping) return 'again';
    return this.#start(job);
  }

  async #resume(job: Job): Promise<Step> {
    this.#say(job, `resuming at ${job.stage}`);
    switch (job.stage) {
      case 'planning':
        return this.#start(job);
      case 'running': {
        const attempt = job.attempts.at(-1)!;
        // The CLI ends itself when its station dies; its teardown must finish first.
        if (!(await this.#gone([this.#attemptFolder(job, attempt)]))) return 'later';
        return this.#settle(job, attempt, false);
      }
      case 'reporting':
        return this.#report(job);
      default:
        return this.#note(job);
    }
  }

  async #start(job: Job): Promise<Step> {
    this.#enter(job, 'planning');
    const attempt: Attempt = {
      number: job.attempts.length + 1,
      startedAt: now(),
      runId: null,
      outcome: 'running',
      refusal: null,
      cleanup: 'unknown',
      appStarted: false,
      publishTimeouts: 0,
    };
    const folder = this.#attemptFolder(job, attempt);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const staged = join(this.#config.state, 'plans', `${job.pr}.md`);
    job.planSource = existsSync(staged) ? 'staged' : 'default';
    copyFileSync(
      job.planSource === 'staged' ? staged : this.#config.defaultPlan,
      join(folder, 'plan.md'),
    );
    job.signInBlock = await this.#signInBlock(job);
    if (this.#stopping) {
      this.#enter(job, 'queued');
      return 'again';
    }
    job.attempts.push(attempt);
    this.#enter(job, 'running');

    let named = false;
    const watch = setInterval(() => {
      try {
        attempt.runId ??= this.#qaren.findRun(folder, attempt.startedAt);
        if (!attempt.runId) return;
        attempt.appStarted = this.#qaren.facts(attempt.runId).appStarted;
        if (named && !attempt.appStarted) return;
        if (!named) this.#say(job, `run ${attempt.runId}`);
        named = true;
        this.#saveIfPossible();
        if (!attempt.appStarted) return;
      } catch (error) {
        // Both are looked up again when the run ends.
        this.#say(job, `the run cannot be read yet: ${messageOf(error)}`);
      }
      clearInterval(watch);
    }, RUN_ID_POLL_MS);
    try {
      const { timedOut } = await this.#qaren.pr(job.pr, folder, (child) => {
        this.#walk = child;
        // A stop that came after the check above found no child to end.
        if (this.#stopping) child.kill('SIGTERM');
      });
      return await this.#settle(job, attempt, timedOut);
    } finally {
      clearInterval(watch);
      this.#walk = null;
    }
  }

  // `qaren pr` replays sign-in from the pull request's own commit. A commit without the block is
  // still tested and reported, and its video stays private when a password field was on screen.
  // Recorded so that a report without video explains itself; never a reason not to run.
  async #signInBlock(job: Job): Promise<Job['signInBlock']> {
    const settings = textOf(this.#config.qarenConfig) ?? '';
    const slug = /^loginBlock:\s*['"]?([A-Za-z0-9][A-Za-z0-9_.-]*)/m.exec(settings)?.[1];
    if (!slug) return 'not-configured';
    const git = async (args: string[]) =>
      run('git', ['-C', this.#config.app, ...args], { env: await this.#environment() });
    const fetched = await git(['fetch', '--quiet', 'origin', `refs/pull/${job.pr}/head`]);
    if (fetched.code !== 0) return 'unknown';
    for (const extension of ['yaml', 'yml']) {
      const path = `${job.head}:./.qaren/actions/${slug}.${extension}`;
      if ((await git(['cat-file', '-e', path])).code === 0) return 'present';
    }
    return 'missing';
  }

  // Decides what an ended `qaren pr` means. Safe to repeat: it saves nothing until it has decided.
  async #settle(job: Job, attempt: Attempt, timedOut: boolean): Promise<Step> {
    const folder = this.#attemptFolder(job, attempt);
    const receipt = this.#qaren.receipt(folder, 'pr');
    const named = receipt && receipt.run_id !== 'none' ? receipt.run_id : null;
    const runId = named ?? attempt.runId ?? this.#qaren.findRun(folder, attempt.startedAt);
    const interrupted = timedOut || !receipt || receipt.failure?.code === 'RUN_CANCELLED';
    if (interrupted) {
      // A run killed in its walk leaves its driver in the simulator, and cleanup then refuses the
      // device as busy until the simulator is down. It answers an error when it already is.
      await run('xcrun', ['simctl', 'shutdown', this.#config.device], {
        env: await this.#environment(),
      });
    }
    const cleaned =
      !runId || (await this.#qaren.isCleaned(runId)) || (await this.#qaren.cleanup(runId));
    const facts = runId ? this.#qaren.facts(runId) : null;

    attempt.runId = runId;
    attempt.cleanup = cleaned ? 'cleaned' : 'unproven';
    attempt.appStarted ||= facts?.appStarted ?? false;
    attempt.refusal = timedOut
      ? { code: 'STATION_TIME_LIMIT', phase: 'time_limit' }
      : !receipt
        ? { code: 'RUN_INTERRUPTED', phase: 'interrupted' }
        : (receipt.failure ?? null) && {
            code: receipt.failure!.code,
            phase: receipt.failure!.phase,
          };
    if (facts?.walked) attempt.outcome = 'walked';
    else if (interrupted && this.#stopping) attempt.outcome = 'stopped';
    // The time limit is a failure of the run. Only a cut that the run did not cause is always repeated.
    else if (timedOut) attempt.outcome = 'refused';
    else if (interrupted) attempt.outcome = 'interrupted';
    else if (receipt.failure?.code === 'DEVICE_BUSY') attempt.outcome = 'busy';
    else if (receipt.failure?.code === SIGNED_OUT) attempt.outcome = 'signed-out';
    // Lost a moment later, it fails the fetch of the pull request under another code.
    else if (!runId && (await this.#signedOut())) attempt.outcome = 'signed-out';
    else attempt.outcome = 'refused';
    job.head = facts?.tested ?? job.head;
    job.verdict = facts?.walked ? facts.verdict : null;
    this.#say(job, `attempt ${attempt.number} ${attempt.outcome}, cleanup ${attempt.cleanup}`);

    if (!cleaned) {
      this.#pause('cleanup-unproven', `qaren cleanup could not finish run ${runId}`, runId);
    }
    if (attempt.outcome === 'busy') job.busyPolls += 1;
    const next = afterAttempt(job, attempt);
    switch (next) {
      case 'report':
        this.#enter(job, 'reporting');
        return this.#report(job);
      case 'note':
        job.refusal = attempt.refusal ?? { code: 'UNKNOWN', phase: 'unknown' };
        this.#enter(job, 'noting');
        return this.#note(job);
      case 'pause':
        this.#pause('device-busy', 'the simulator stayed busy for ten polls', null);
        this.#enter(job, 'queued');
        return 'later';
      default:
        this.#enter(job, 'queued');
        return next === 'retry' ? 'again' : 'later';
    }
  }

  async #report(job: Job): Promise<Step> {
    const attempt = job.attempts.at(-1)!;
    const runId = attempt.runId!;
    const folder = this.#attemptFolder(job, attempt);
    for (const wait of [...this.#config.publishRetrySeconds, null]) {
      // A publisher that died can leave its upload running; posting beside it would post twice.
      if (!(await this.#gone(['publish', runId])) || !(await this.#commentsGone(job))) {
        return 'later';
      }
      if (await this.#signedOut()) return 'later';
      const { timedOut } = await this.#qaren.publish(runId, folder, () => {});
      const receipt = this.#qaren.receipt(folder, 'publish');
      if (receipt?.result === 'published') {
        job.reportUrl = this.#qaren.reportUrl(runId);
        this.#enter(job, 'done');
        return 'again';
      }
      const code = timedOut
        ? 'STATION_TIME_LIMIT'
        : (receipt?.failure?.code ?? 'PUBLISH_INTERRUPTED');
      this.#say(job, `publish ${receipt?.result ?? 'gave no answer'}: ${code}`);
      // Saved, because waiting for what the ended publish left running can leave this loop.
      if (timedOut) attempt.publishTimeouts += 1;
      this.#store.save();
      // The CLI says so only once the comment is posted; before that it is any failed publish.
      // Publishing the run again posts what is missing and nothing twice.
      if ((await this.#signedOut()) || code === SIGNED_OUT) return 'later';
      const spent = attempt.publishTimeouts >= MAX_ATTEMPTS;
      if (wait === null || spent || publishIsFinal(receipt?.result ?? 'failed', code)) {
        attempt.outcome = 'refused';
        attempt.refusal = { code, phase: 'publish' };
        job.refusal = attempt.refusal;
        job.verdict = null;
        if (runIsSpoiled(code) && hasAttemptLeft(job)) return this.#runAgain(job, runId, code);
        this.#enter(job, 'noting');
        return this.#note(job);
      }
      await this.#sleep(wait * 1000);
      if (this.#stopping) break;
    }
    return 'later';
  }

  // For a run that can never be published. The app is tested once more.
  async #runAgain(job: Job, runId: string, code: string): Promise<Step> {
    // An earlier publish of this run may have posted before its record was spoiled.
    if (reportIn(await this.#github.read(job.pr), job)) {
      this.#enter(job, 'noting');
      return this.#note(job);
    }
    if (code === 'OWNERSHIP_UNPROVEN' && !(await this.#qaren.cleanup(runId))) {
      job.attempts.at(-1)!.cleanup = 'unproven';
      this.#pause('cleanup-unproven', `qaren cleanup could not finish run ${runId}`, runId);
    }
    this.#enter(job, 'queued');
    return 'again';
  }

  // Ends a job that has no report. A failed read is retried at every poll, because GitHub being
  // away says nothing about this job; a refused write is retried a few times, then given up.
  async #note(job: Job): Promise<Step> {
    if (!(await this.#commentsGone(job))) return 'later';
    const before = await this.#github.read(job.pr);
    const report = reportIn(before, job);
    const marker = noteMarker(job);
    const note = before.ownComments.find((c) => c.body.startsWith(marker));
    try {
      if (report) job.reportUrl = report.url;
      else if (note) job.noteUrl = note.url;
      else {
        const body = noteBody(job, job.refusal!, before.head !== job.head);
        job.noteUrl = await this.#github.comment(job.pr, join(this.#folder(job), 'note.md'), body);
      }
      this.#store.save();
      const after = await this.#github.read(job.pr);
      // A newer head or a newer label event is a request of its own and keeps the label.
      if (after.head === job.head && after.eventId === job.eventId) {
        await this.#github.removeLabel(job.pr);
      }
      this.#enter(job, report ? 'done' : 'noted');
    } catch (error) {
      job.noteTries += 1;
      this.#say(job, `note failed: ${messageOf(error)}`);
      if (job.noteTries > this.#config.publishRetrySeconds.length) this.#enter(job, 'abandoned');
      else this.#store.save();
      return 'later';
    }
    return 'again';
  }

  // --- Pauses ---

  // True when a job may start. A pause for an unproven cleanup or a busy device outlives restarts.
  async #lift(): Promise<boolean> {
    const pause = this.#store.state.pause;
    const asked = join(this.#config.state, 'resume');
    const resumed = existsSync(asked);
    if (!pause) {
      // Asked for too early: it must not lift a later pause unseen.
      rmSync(asked, { force: true });
      return true;
    }
    switch (pause.cause) {
      case 'cleanup-unproven': {
        const runId = pause.runId!;
        if (!resumed && !(await this.#qaren.isCleaned(runId))) return false;
        rmSync(asked, { force: true });
        // `status` repeats the saved phase, which a later cleanup that failed leaves at `cleaned`.
        if (!(await this.#qaren.cleanup(runId))) return false;
        break;
      }
      case 'device-busy':
        if (!resumed) return false;
        for (const job of this.#store.state.jobs) job.busyPolls = 0;
        break;
      case 'preflight':
        // The caller runs the check again, and the pause keeps its start until that passes.
        return true;
    }
    rmSync(asked, { force: true });
    this.#unpause(pause.cause);
    return true;
  }

  // Pauses while the sign-in is gone, and ends that pause when it is back.
  async #signedOut(): Promise<boolean> {
    const problem = await this.#signIn.problem(await this.#environment());
    if (problem) this.#pause('preflight', problem, null);
    else this.#unpause('preflight');
    return problem !== null;
  }

  #pause(cause: PauseCause, detail: string, runId: string | null): void {
    const { state } = this.#store;
    // An unproven cleanup is owed until it is proven; nothing found later may hide it.
    if (state.pause?.cause === 'cleanup-unproven' && cause !== 'cleanup-unproven') return;
    if (state.pause?.cause === cause && state.pause.detail === detail) return;
    const since = state.pause?.cause === cause ? state.pause.since : now();
    state.pause = { cause, detail, since, runId };
    this.#store.save();
    this.#log(`paused, ${cause}: ${detail}`);
  }

  #unpause(cause: PauseCause): void {
    if (this.#store.state.pause?.cause !== cause) return;
    this.#store.state.pause = null;
    this.#store.save();
    this.#log(`resumed after ${cause}`);
  }

  // --- Waiting ---

  // Waits until no process on this Mac carries all the words. Past the grace the station says it is
  // paused, and the caller looks again later.
  async #gone(words: string[]): Promise<boolean> {
    const until = Date.now() + this.#config.stopGraceSeconds * 1000;
    const wanted = words.map((word) => word.toLowerCase());
    for (;;) {
      const lines = await commandLines(await this.#environment());
      if (!lines.some((line) => wanted.every((word) => line.toLowerCase().includes(word)))) {
        this.#unpause('process-still-running');
        return true;
      }
      if (this.#stopping) return false;
      if (Date.now() > until) {
        this.#pause('process-still-running', 'a process of an earlier run has not ended', null);
        return false;
      }
      await this.#sleep(GONE_POLL_MS);
    }
  }

  #commentsGone(job: Job): Promise<boolean> {
    return this.#gone([`pr comment ${job.pr} `, this.#config.repository]);
  }

  #sleep(ms: number): Promise<void> {
    return pause(ms, this.#stop.signal);
  }

  // --- Records ---

  #folder(job: Job): string {
    const folder = join(this.#config.state, 'jobs', job.id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  #attemptFolder(job: Job, attempt: Attempt): string {
    return join(this.#config.state, 'jobs', job.id, `attempt-${attempt.number}`);
  }

  // The stage is on disk before the work of that stage begins.
  #enter(job: Job, stage: Job['stage']): void {
    enter(job, stage, now());
    this.#store.save();
    this.#say(job, stage);
  }

  // For what is only told to people. The next save that matters writes it too.
  #saveIfPossible(): void {
    try {
      this.#store.save();
    } catch (error) {
      this.#log(`the state file cannot be written: ${messageOf(error)}`);
    }
  }

  #say(job: Job, what: string): void {
    this.#log(`#${job.pr} ${job.head.slice(0, 7)}: ${what}`);
  }
}

const now = (): string => new Date().toISOString();

const reportIn = (pull: PullRequest, job: Job): Comment | undefined => {
  const marks = job.attempts.map((attempt) => `<!-- qaren-run: ${attempt.runId} `);
  return pull.ownComments.find(({ body }) => marks.some((mark) => body.startsWith(mark)));
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function textOf(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
