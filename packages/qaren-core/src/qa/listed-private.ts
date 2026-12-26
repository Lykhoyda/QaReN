import {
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
      /\P{White_Space}/u.test(text) &&
      !/\p{Cc}/u.test(text) &&
      Buffer.byteLength(text, 'utf8') <= MAX_TEXT_BYTES,
  );
  return valid && new Set(texts).size === texts.length ? texts : undefined;
}

interface Folded {
  chars: string[];
  starts: number[];
  ends: number[];
}

const WORD = /[\p{Alphabetic}\p{N}\p{M}_]/u;
const LETTER = /[\p{Alphabetic}\p{N}]/u;
// A letter with its marks, or a Hangul syllable written as its parts: the units NFC composes.
const COMPOSED = /(?:[\u1100-\u115f][\u1160-\u11a7][\u11a8-\u11ff]?|[^])\p{M}*/gu;

// Case folded, NFC and with each run of spaces as one space; every character keeps the span it came from, so a match
// can be cut out of the original text.
function fold(text: string): Folded {
  const folded: Folded = { chars: [], starts: [], ends: [] };
  let at = 0;
  for (const [unit] of text.matchAll(COMPOSED)) {
    const end = at + unit.length;
    if (/^\p{White_Space}$/u.test(unit)) {
      if (folded.chars.at(-1) === ' ') folded.ends[folded.ends.length - 1] = end;
      else {
        folded.chars.push(' ');
        folded.starts.push(at);
        folded.ends.push(end);
      }
    } else
      for (const char of unit.normalize('NFC'))
        for (const part of char.toUpperCase().toLowerCase()) {
          folded.chars.push(part);
          folded.starts.push(at);
          folded.ends.push(end);
        }
    at = end;
  }
  return folded;
}

interface Entry {
  chars: string[];
  wholeWord: boolean;
}

const entries = new Map<string, Entry>();

function entryOf(text: string): Entry {
  const known = entries.get(text);
  if (known) return known;
  const trimmed = text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  const letters = [...trimmed.normalize('NFC')].filter((char) => LETTER.test(char));
  const entry = {
    chars: fold(trimmed).chars,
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

// Up to four letters match as a whole word with an optional final "s"; longer texts match anywhere.
export function listedSpans(text: string, listed: readonly string[]): ListedSpan[] {
  if (!listed.length || !text) return [];
  const { chars, starts, ends } = fold(text);
  const joined = chars.join('');
  const word = (index: number): boolean =>
    index >= 0 && index < chars.length && WORD.test(chars[index]);
  return listed.flatMap((value) => {
    const entry = entryOf(value);
    if (!joined.includes(entry.chars.join(''))) return [];
    const spans: ListedSpan[] = [];
    for (let from = 0; from + entry.chars.length <= chars.length; from += 1) {
      if (!entry.chars.every((char, i) => chars[from + i] === char)) continue;
      let to = from + entry.chars.length;
      if (entry.wholeWord) {
        if (WORD.test(entry.chars[0]) && word(from - 1)) continue;
        if (WORD.test(entry.chars.at(-1)!) && word(to)) {
          if (chars[to] !== 's' || word(to + 1)) continue;
          to += 1;
        }
      }
      spans.push({ start: starts[from], end: ends[to - 1], value });
    }
    return spans;
  });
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
  seen?: { source: 'listed-text'; line: number };
  unread?: { line: number };
}

interface Findings {
  seen?: number;
  unread?: number;
}

// What the reads of a run found, by plan line: in the whole run, since the published clip starts, and on the newest look.
export class ListedTexts {
  private run: Findings = {};
  private window: Findings = {};
  private latest: Findings = {};

  constructor(readonly texts: readonly string[]) {}

  read(screen: Screen, line: number): void {
    const complete = (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete';
    this.latest = {
      ...(textsOnScreen(screen).some((text) => listedSpans(text, this.texts).length)
        ? { seen: line }
        : {}),
      ...(complete ? {} : { unread: line }),
    };
    this.keep();
  }

  failedRead(line: number): void {
    this.latest = { unread: line };
    this.keep();
  }

  // The read around a snapshot may throw it away and take another, so it adds a sighting and nothing else: a broken
  // one is no failed read.
  snapshot(nodes: readonly unknown[], line: number): void {
    if (!snapshotTexts(nodes).some((text) => listedSpans(text, this.texts).length)) return;
    this.latest = { ...this.latest, seen: line };
    this.run = { seen: line, ...this.run };
    this.window = { seen: line, ...this.window };
  }

  private keep(): void {
    this.run = { ...this.latest, ...this.run };
    this.window = { ...this.latest, ...this.window };
  }

  // The clip starts on the newest read, or on a newer snapshot, which still shows.
  startWindow(line: number): void {
    this.window = {
      ...(this.latest.seen === undefined ? {} : { seen: line }),
      ...(this.latest.unread === undefined ? {} : { unread: line }),
    };
  }

  cause(scope: 'run' | 'window'): ListedCause | undefined {
    const { seen, unread } = this[scope];
    if (seen !== undefined) return { reason: 'listed-private', source: 'listed-text', line: seen };
    if (unread !== undefined) return { reason: 'listed-unread', line: unread };
  }

  summary(): ListedSummary {
    const { seen, unread } = this.run;
    return {
      texts: this.texts.length,
      ...(seen === undefined ? {} : { seen: { source: 'listed-text', line: seen } }),
      ...(unread === undefined ? {} : { unread: { line: unread } }),
    };
  }
}
