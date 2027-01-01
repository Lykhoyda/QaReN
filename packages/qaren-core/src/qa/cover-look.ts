import { dropPaint, judgedOn, keepCovers } from './painted-cover.js';
import type { PictureRule } from './resolve.js';
import type { PaintMissed, Screen } from './screen.js';
import { WAIT_POLL_MS } from './walker.js';

// The longest one read with a picture may take.
const PICTURE_MS = 3_000;
// Reads that bring no answer after which a step takes no more pictures.
const MAX_MISSES = 2;
// A screen can change while it is read, so a failure needs two answers this far apart.
const AGREE_MS = 500;

export type UnjudgedReason =
  | 'runtime-input'
  | 'screenshots-withheld'
  | 'incomplete-read'
  | 'no-word'
  | 'time'
  | PaintMissed;

interface Read {
  screen: Screen;
  timing: { completedAt: number };
}

export interface LookPorts<T extends Read> {
  plain(until: number): Promise<T>;
  // A read that also takes a picture, or why it brought none.
  pictured(until: number): Promise<T | UnjudgedReason>;
  // Why this run may take no picture now.
  withheld(): UnjudgedReason | undefined;
  now(): number;
  pause(ms: number): Promise<void>;
}

/**
 * The reads of one plan line whose answer a view over an Android list can change. It takes a picture only once a read
 * lists a view in doubt, and a picture that brings no answer leaves the line to today's rule.
 */
export class CoverLook<T extends Read> {
  private asking = false;
  private over = false;
  private misses = 0;
  private last: Screen | undefined;
  private agreeing: { first: number; last: number } | undefined;
  private hidden: { reads: number; first: number; last: number } | undefined;
  private judged = false;
  private reason: UnjudgedReason | undefined;

  constructor(
    readonly line: number,
    readonly rule: PictureRule,
    private readonly ports: LookPorts<T>,
  ) {}

  /** The next read to decide on, starting from `first` when the caller holds one; undefined once `until` has passed. */
  async look(until: number, first?: T): Promise<T | undefined> {
    const { ports } = this;
    let plain = first;
    if (!plain && !this.mayAsk()) {
      if (ports.now() >= until) return undefined;
      plain = await ports.plain(until);
    }
    if (plain) {
      this.keep(plain.screen);
      if (this.rule.doubts(plain.screen).length) this.asking = true;
      if (!this.asking || !this.mayAsk()) return this.found(plain);
    }
    while (this.mayAsk() && ports.now() < until) {
      const read = await this.picture(until);
      if (typeof read !== 'string') return this.found(read);
      this.miss(read);
      if (this.mayAsk())
        await ports.pause(Math.min(WAIT_POLL_MS, Math.max(0, until - ports.now())));
    }
    if (plain) return this.found(plain);
    if (ports.now() >= until) return undefined;
    plain = await ports.plain(until);
    this.keep(plain.screen);
    return this.found(plain);
  }

  /** Before a line fails on a hidden view: the read to decide on again, or undefined when its answer stands. */
  async confirm(current: T): Promise<T | undefined> {
    const { ports, agreeing } = this;
    if (!this.rule.hidden(current.screen) || this.agreed()) return undefined;
    const until = ports.now() + PICTURE_MS;
    if (this.mayAsk()) {
      await ports.pause(Math.max(0, (agreeing?.last ?? 0) + AGREE_MS - ports.now()));
      const read = await this.picture(until);
      if (typeof read !== 'string') {
        this.found(read);
        if (!this.rule.hidden(read.screen) || this.agreed()) return read;
        current = read;
      }
    }
    // One look is no proof of a failure, so today's rule answers.
    this.over = true;
    this.judged = false;
    this.reason = ports.withheld() ?? 'time';
    dropPaint(current.screen);
    this.last = current.screen;
    return current;
  }

  notes(): string[] {
    const { line, hidden, reason, judged } = this;
    return [
      ...(hidden
        ? [
            `cover-hidden ${JSON.stringify({ line, reads: hidden.reads, ms: Math.round(hidden.last - hidden.first) })}`,
          ]
        : []),
      ...(reason && !judged ? [`cover-unjudged ${JSON.stringify({ line, reason })}`] : []),
    ];
  }

  private mayAsk(): boolean {
    if (!this.asking || this.over) return false;
    const withheld = this.ports.withheld();
    if (withheld) this.reason ??= withheld;
    return !withheld;
  }

  private miss(reason: UnjudgedReason): void {
    this.reason ??= reason;
    this.misses += 1;
    if (this.misses >= MAX_MISSES) this.over = true;
  }

  private async picture(until: number): Promise<T | UnjudgedReason> {
    const { ports, rule } = this;
    const read = await ports.pictured(Math.min(until, ports.now() + PICTURE_MS));
    if (typeof read === 'string') return read;
    const { screen } = read;
    this.keep(screen);
    const doubts = rule.doubts(screen);
    const open = doubts.filter(([list, view]) => !judgedOn(view, list, screen));
    if (open.length < doubts.length) this.judged = true;
    if (!open.length || this.shownHidden(screen)) return read;
    if (screen.paintMissed) return screen.paintMissed;
    this.reason ??= ports.withheld() ?? 'no-word';
    return read;
  }

  private keep(screen: Screen): void {
    if (this.last) keepCovers(this.last, screen);
  }

  // Whether this read's own picture hides the line's answer, apart from what earlier reads left.
  private shownHidden(screen: Screen): boolean {
    return !!screen.wordPaint && !!this.rule.hidden({ ...screen, keptCovers: undefined });
  }

  private found(read: T): T {
    const { screen, timing } = read;
    this.last = screen;
    const at = timing.completedAt;
    const hidden = !!this.rule.hidden(screen);
    if (hidden)
      this.hidden = {
        reads: (this.hidden?.reads ?? 0) + 1,
        first: this.hidden?.first ?? at,
        last: at,
      };
    if (this.shownHidden(screen)) this.agreeing = { first: this.agreeing?.first ?? at, last: at };
    else if (screen.wordPaint && !hidden) this.agreeing = undefined;
    return read;
  }

  private agreed(): boolean {
    return !!this.agreeing && this.agreeing.last - this.agreeing.first >= AGREE_MS;
  }
}
