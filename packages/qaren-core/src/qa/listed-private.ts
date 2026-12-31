import {
  type AndroidToast,
  type Element,
  join,
  type NativeNode,
  reachesNoVisiblePart,
  type Screen,
} from './screen.js';

// Texts a project lists as private when its screens show them (`privateOnScreen` in .qaren/config.yaml). Seeing one
// decides only what may be published: it never stops a picture, a Tap proof or a check, so no verdict changes.

const MAX_TEXTS = 50;
const MAX_TEXT_BYTES = 256;
const WHOLE_WORD_LETTERS = 4;

// The CLI validates the same limits with the key and rule named; undefined here means a request it did not build.
export function parsePrivateOnScreen(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (Object.keys(value).join() !== 'texts') return undefined;
  const { texts } = value as { texts: unknown };
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_TEXTS) return undefined;
  const valid = texts.every(
    (text) =>
      typeof text === 'string' &&
      /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(text) &&
      !/\p{Cc}/u.test(text) &&
      Buffer.byteLength(text, 'utf8') <= MAX_TEXT_BYTES,
  );
  return valid && new Set(texts).size === texts.length ? texts : undefined;
}

interface Folded {
  chars: string[];
  starts: number[];
  ends: number[];
  // Whether the character continues a word, and whether something invisible stands before it.
  words: boolean[];
  gaps: boolean[];
}

const WORD = /^[\p{Alphabetic}\p{N}\p{M}_]/u;
const LETTER = /[\p{Alphabetic}\p{N}]/u;
// Characters no font draws, such as a zero-width space, a soft hyphen or a direction mark.
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
const SOFT_HYPHEN = '\u00ad';
// A letter with its marks. Half-width kana carry their voicing in a character of its own.
const MARKED = /[^][\p{M}\uff9e\uff9f]*/gu;
// What can follow in a Hangul syllable written as its parts.
const HANGUL_PART = /^[\u1160-\u11ff]/u;
const HALF_WIDTH_HANGUL = /^[\uffa1-\uffdc]/u;

// One spelling for the ways an app draws a character: compatibility forms such as full-width letters, and the
// typographic apostrophes, quotes and hyphens. NFKC turns a lone accent into a space and a mark, so those that stand
// for an apostrophe go first. listed.rs holds the same sets.
const typed = (text: string): string =>
  text
    .replace(/[\u0060\u00b4\u02b9\u02bb-\u02bd\u2018\u2019\u201b\u2032\ua78b\ua78c]/gu, "'")
    .replace(/[\u201c-\u201f\u2033]/gu, '"')
    .replace(/[\u2010-\u2015\u2043\u2212]/gu, '-');
const plain = (text: string): string => typed(typed(text).normalize('NFKC'));

// The visible units: a letter with its marks, or a Hangul syllable written as its parts. A half-width letter joins only
// another one, and a full-width one joins none: "ㄳ" after a name is drawn beside it, although Unicode would compose it
// into the last syllable.
function unitsOf(visible: string): string[] {
  const units: string[] = [];
  for (const [unit] of visible.matchAll(MARKED)) {
    const last = units.at(-1);
    const parts =
      HANGUL_PART.test(unit) ||
      (HALF_WIDTH_HANGUL.test(unit) && HALF_WIDTH_HANGUL.test(last ?? ''));
    if (last && parts && plain(last + unit) !== plain(last) + plain(unit))
      units[units.length - 1] = last + unit;
    else units.push(unit);
  }
  return units;
}

// Lower case first: the capital "ẞ" becomes "ss" only by way of "ß". Turkish writes a capital "i" with its dot, which
// lower case leaves behind as a mark of its own. One character at a time, so no "Σ" is folded by its place in a word, and
// composed again, since "ΐ" has no capital of its own.
const caseless = (text: string): string =>
  [...text]
    .map((char) => char.toLowerCase().toUpperCase().toLowerCase())
    .join('')
    .replace(/i\u0307+/gu, 'i')
    .normalize('NFC');

// Case folded, in one spelling, without invisible characters and with each run of spaces as one space; every character
// keeps the span it came from, so a match can be cut out of the original text.
function fold(text: string): Folded {
  const folded: Folded = { chars: [], starts: [], ends: [], words: [], gaps: [] };
  let visible = '';
  const origin: number[] = [];
  const parted = new Set<number>();
  let offset = 0;
  for (const char of text) {
    if (!INVISIBLE.test(char)) {
      for (let i = 0; i < char.length; i += 1) origin.push(offset + i);
      visible += char;
      // A soft hyphen only says where one word may break.
    } else if (char !== SOFT_HYPHEN) parted.add(visible.length);
    offset += char.length;
  }
  let at = 0;
  for (const unit of unitsOf(visible)) {
    const start = origin[at];
    const end = origin[at + unit.length - 1] + 1;
    let gap = parted.has(at);
    const push = (char: string, word: boolean): void => {
      folded.chars.push(char);
      folded.starts.push(start);
      folded.ends.push(end);
      folded.words.push(word);
      folded.gaps.push(gap);
      gap = false;
    };
    if (/^\p{White_Space}$/u.test(unit)) {
      if (folded.chars.at(-1) === ' ') folded.ends[folded.ends.length - 1] = end;
      else push(' ', false);
    } else
      for (const char of caseless(plain(unit)))
        // The drawn character decides: the sign in "Tim™" ends the word although its letters are T and M.
        push(char, WORD.test(unit) && char !== "'");
    at += unit.length;
  }
  return folded;
}

interface Entry {
  chars: string[];
  words: boolean[];
  wholeWord: boolean;
}

const entries = new Map<string, Entry>();

function entryOf(text: string): Entry {
  const known = entries.get(text);
  if (known) return known;
  const seen = [...text].filter((char) => !INVISIBLE.test(char)).join('');
  const trimmed = seen.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  const letters = [...plain(trimmed)].filter((char) => LETTER.test(char));
  const { chars, words } = fold(trimmed);
  const entry = {
    chars,
    words,
    // A name in a script without letter case is often one or two characters and has no spaces around it.
    wholeWord:
      letters.length <= WHOLE_WORD_LETTERS &&
      !letters.some(
        (char) => /\p{Alphabetic}/u.test(char) && !/[\p{Lowercase}\p{Uppercase}]/u.test(char),
      ),
  };
  entries.set(text, entry);
  return entry;
}

export interface ListedSpan {
  start: number;
  end: number;
  value: string;
}

// Whether the word at the character before this index goes on at it.
const goesOn = ({ chars, words, gaps }: Folded, index: number): boolean =>
  index > 0 && index < chars.length && words[index - 1] && words[index] && !gaps[index];

// Up to four letters match as a whole word with an optional final "s"; longer texts match anywhere.
export function listedSpans(text: string, listed: readonly string[]): ListedSpan[] {
  if (!listed.length || !text) return [];
  const folded = fold(text);
  const { chars, starts, ends } = folded;
  const joined = chars.join('');
  return listed.flatMap((value) => {
    const entry = entryOf(value);
    if (!joined.includes(entry.chars.join(''))) return [];
    const spans: ListedSpan[] = [];
    for (let from = 0; from + entry.chars.length <= chars.length; from += 1) {
      if (!entry.chars.every((char, i) => chars[from + i] === char)) continue;
      let to = from + entry.chars.length;
      if (entry.wholeWord) {
        if (entry.words[0] && goesOn(folded, from)) continue;
        if (entry.words.at(-1) && goesOn(folded, to)) {
          if (chars[to] !== 's' || goesOn(folded, to + 1)) continue;
          to += 1;
        }
      }
      spans.push({ start: starts[from], end: ends[to - 1], value });
    }
    return spans;
  });
}

// The start of a line as far as it goes on with a listed text that began in the text before it, and the first words of a
// listed text that the line ends with, that text included. One space follows them for the break, so blank lines do not add up.
// open_start in listed.rs finds them by the same rule.
export function lineEdges(open: string, line: string, names: readonly string[]): [string, string] {
  const text = open + line;
  const over = listedSpans(open && text, names).filter(({ start }) => start < open.length);
  const folded = fold(names.length ? text : '');
  const { chars, starts, ends } = folded;
  const end = chars.length - Number(chars.at(-1) === ' ');
  let first = text.length;
  for (const { chars: name } of names.map(entryOf))
    for (const [size, char] of name.entries()) {
      const at = end - size;
      if (!size || char !== ' ' || name.some((a, i) => i < size && a !== chars[at + i])) continue;
      if (goesOn(folded, at) && entryOf(name.slice(0, size).join('')).wholeWord) continue;
      first = Math.min(first, starts[at]);
    }
  const on = Math.max(0, ...over.map(({ end }) => end - open.length));
  return [line.slice(0, on), first < text.length ? `${text.slice(first, ends[end - 1])} ` : ''];
}

// Every text the read reports for a view that has any part on screen. A view React alone reports has no position.
function textsOnScreen(screen: Screen): string[] {
  const shown = (element: Element): boolean =>
    !element.ref.startsWith('react:') && !reachesNoVisiblePart(element);
  return [
    ...screen.visibleText,
    ...(screen.labelText ?? []),
    ...(screen.unresolvedText ?? []),
    ...screen.elements
      .filter(shown)
      .flatMap((element) => [element.label, element.value, element.placeholder])
      .filter((text): text is string => !!text),
  ];
}

function snapshotTexts(nodes: readonly unknown[]): string[] {
  const reported = nodes.filter(
    (node): node is NativeNode => typeof node === 'object' && node !== null,
  );
  // The runner numbers its views before any is dropped, and join reads a parent as a place in this list.
  const places = new Map(reported.map((node, i) => [node.index, i]));
  try {
    return textsOnScreen(
      join(
        reported.map((node, i) => {
          const parent = node.parentIndex === undefined ? undefined : places.get(node.parentIndex);
          return {
            ...node,
            ref: `@e${i}`,
            index: i,
            parentIndex: parent !== undefined && parent < i ? parent : undefined,
          };
        }),
        [],
      ),
    );
  } catch {
    // A reply too broken to place its views: any text in it may have been on the screen.
    return reported
      .flatMap((node) => [node.label, node.value])
      .filter((text) => typeof text === 'string');
  }
}

export type ListedCause =
  | { reason: 'listed-private'; source: 'listed-text'; line: number }
  | { reason: 'listed-unread'; line: number };

export interface ListedSummary {
  texts: number;
  // A listed text or a toast QaReN could not read showed before the plan's first line.
  before?: true;
  seen?: { source: 'listed-text'; line: number };
  unread?: { line: number };
}

// What the runner answered about the toast of one look, by a count that goes on with every request and every answer.
export interface ToastAnswer {
  toast: AndroidToast;
  look?: string;
  asked: number;
  answered: number;
  // By look: the toasts that were late for the answers of those looks.
  earlier: [look: string, toast: AndroidToast][];
}

const KINDS = ['seen', 'unread'] as const;
type Findings = Partial<Record<(typeof KINDS)[number], number>>;

// `look`: when the look that found it was asked for.
interface Finding {
  line: number;
  look: number;
}
type FirstFindings = Partial<Record<(typeof KINDS)[number], Finding>>;

// How long Android 10 and older draw a toast after they stop reporting it. Newer versions take half of that.
const TOAST_FADE_MS = 500;

// What the reads of a run found, by plan line: in the whole run, since the published clip starts, and on the newest look.
export class ListedTexts {
  private readonly run: FirstFindings = {};
  private window: FirstFindings = {};
  private windowStart: Finding = { line: 0, look: 0 };
  private latest: Findings = {};
  private before = false;
  // Until when the screen can show what was found in a toast, which has no end before a clean look, or on a view before
  // the plan's first line, of which only that moment is known. `answered`: when that toast came.
  private readonly shown = {
    seen: { until: -Infinity, answered: 0 },
    unread: { until: -Infinity, answered: 0 },
  };
  // The looks that were answered before their toast was read, until a later answer brings it.
  private readonly late = new Map<string, { line?: number; look: number }>();
  private answered = 0;
  private first?: number;

  constructor(
    readonly texts: readonly string[],
    private readonly now = () => performance.now(),
  ) {}

  read(screen: Screen, line: number): void {
    const complete = (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete';
    this.latest = {
      ...(this.lists(textsOnScreen(screen)) ? { seen: line } : {}),
      ...(complete ? {} : { unread: line }),
    };
    this.keep(this.latest);
  }

  failedRead(line: number): void {
    this.latest = { unread: line };
    this.keep(this.latest);
  }

  // The read around a snapshot may throw it away and take another, so it adds a sighting and nothing else: a broken
  // one is no failed read. Without a line the plan has not begun.
  snapshot(nodes: readonly unknown[], line?: number): void {
    if (!this.lists(snapshotTexts(nodes))) return;
    if (line === undefined) {
      this.before = true;
      this.shown.seen.until = Math.max(this.shown.seen.until, this.now());
      return;
    }
    this.latest = { ...this.latest, seen: line };
    this.keep({ seen: line });
  }

  // The app's toast on every snapshot, because no read of the screen shows it. Without a line the plan has not begun.
  toasts({ toast, look, asked, answered, earlier }: ToastAnswer, line?: number): void {
    this.answered = answered;
    if (look !== undefined && toast.state === 'unreadable' && toast.reason === 'late')
      this.late.set(look, { line, look: asked });
    else this.toast(toast, asked, line);
    for (const [id, found] of earlier) {
      const own = this.late.get(id);
      // A look of another run is none of this run's.
      if (!own) continue;
      this.late.delete(id);
      this.toast(found, own.look, own.line);
    }
  }

  // A toast is read at an unknown moment between the request for its look and the answer that brings it. So only a clean
  // look that was asked for after the answer with a toast proves that toast gone, in whatever order the answers come.
  private toast(toast: AndroidToast, look: number, line?: number): void {
    // A toast that waits behind another one shows next, and maybe between two reads.
    const found = {
      seen: 'text' in toast && this.lists([toast.text, ...(toast.queuedTexts ?? [])]),
      unread: 'text' in toast ? toast.queuedUnreadable === true : toast.state === 'unreadable',
    };
    const clean = !found.seen && !found.unread;
    for (const kind of KINDS)
      if (found[kind]) this.shown[kind] = { until: Infinity, answered: this.answered };
      else if (clean && look > this.shown[kind].answered)
        this.shown[kind].until = Math.min(this.shown[kind].until, this.now() + TOAST_FADE_MS);
    if (line === undefined) this.before ||= !clean;
    const at = line ?? this.first;
    this.keep(
      { ...(found.seen ? { seen: at } : {}), ...(found.unread ? { unread: at } : {}) },
      look,
    );
  }

  get toastReadOut(): boolean {
    return this.late.size > 0;
  }

  // A toast that no answer brought was never read.
  private missing(): FirstFindings {
    const [oldest] = this.late.values();
    const line = oldest?.line ?? this.first;
    return !oldest || line === undefined ? {} : { unread: { ...oldest, line } };
  }

  // The plan's first line. `from`: when the clip started, on the clock of `now`.
  firstLine(line: number, from: number): void {
    this.first = line;
    for (const kind of KINDS) if (this.shown[kind].until > from) this.keep({ [kind]: line });
  }

  private lists(texts: readonly string[]): boolean {
    return texts.some((text) => listedSpans(text, this.texts).length);
  }

  // The look that was asked for first counts, in whatever order the answers come.
  private keep(found: Findings, look = this.answered): void {
    const first = (kept: Finding | undefined, next: Finding): Finding =>
      kept && kept.look <= next.look ? kept : next;
    for (const kind of KINDS) {
      const line = found[kind];
      if (line === undefined) continue;
      const own = { line, look };
      this.run[kind] = first(this.run[kind], own);
      // What an older look found can still show where the clip starts.
      this.window[kind] = first(
        this.window[kind],
        look < this.windowStart.look ? this.windowStart : own,
      );
    }
  }

  // The clip starts on the newest read, or on a newer snapshot or a toast, which still shows.
  startWindow(line: number): void {
    this.windowStart = { line, look: this.answered };
    this.window = {};
    for (const kind of KINDS)
      if (this.latest[kind] !== undefined || this.shown[kind].until > this.now())
        this.window[kind] = this.windowStart;
  }

  cause(scope: 'run' | 'window'): ListedCause | undefined {
    const { seen, unread } = { ...this.missing(), ...this[scope] };
    if (seen) return { reason: 'listed-private', source: 'listed-text', line: seen.line };
    if (unread) return { reason: 'listed-unread', line: unread.line };
  }

  summary(): ListedSummary {
    const { seen, unread } = { ...this.missing(), ...this.run };
    return {
      texts: this.texts.length,
      ...(this.before || [...this.late.values()].some((look) => look.line === undefined)
        ? { before: true }
        : {}),
      ...(seen ? { seen: { source: 'listed-text', line: seen.line } } : {}),
      ...(unread ? { unread: { line: unread.line } } : {}),
    };
  }
}
