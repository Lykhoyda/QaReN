import type { NoticedBy, Request } from './domain.ts';
import type { GitHub } from './github.ts';

// How the station learns that a pull request carries the label. A source hands over every request
// that stands now, as pull request, head commit and label event; the queue decides what is new.
// It starts nothing and posts nothing, so another way of noticing a label replaces only this.
export interface RequestSource {
  watch(receive: Receive, signal: AbortSignal): Promise<void>;
  // Something says there is news: look now instead of at the next interval.
  hint(): void;
}

export interface Receive {
  // May throw, for example on a full disk. The source then reports it and keeps looking.
  // `askedAt` is when the look began: what happened since may be missing from it.
  requests(all: Request[], noticedBy: NoticedBy, askedAt: number): void;
  // Must not throw.
  failed(error: unknown): void;
}

export class Polling implements RequestSource {
  readonly #github: GitHub;
  readonly #seconds: number;
  #hinted = false;
  #wake = new AbortController();

  constructor(github: GitHub, seconds: number) {
    this.#github = github;
    this.#seconds = seconds;
  }

  async watch(receive: Receive, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const started = Date.now();
      const noticedBy = this.#hinted ? 'webhook' : 'poll';
      // Set anew before the look: a hint that comes during it needs another one.
      this.#hinted = false;
      this.#wake = new AbortController();
      try {
        receive.requests(await this.#github.labelled(), noticedBy, started);
      } catch (error) {
        receive.failed(error);
      }
      // Counted from the start of the look, so a slow answer does not delay the next one.
      const rest = this.#seconds * 1000 - (Date.now() - started);
      await pause(Math.max(0, rest), AbortSignal.any([signal, this.#wake.signal]));
    }
  }

  hint(): void {
    this.#hinted = true;
    this.#wake.abort();
  }
}

// Ends early, without an error, when the signal aborts.
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end);
  });
}
