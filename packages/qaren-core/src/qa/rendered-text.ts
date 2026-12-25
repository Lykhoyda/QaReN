import { literalTextProjection } from './evidence.js';
import { hostPath } from './host-association.js';
import {
  applicationFrame,
  contributesLiteralText,
  elementFrame,
  elementViewport,
  elementWindowOrigin,
  type Element,
  type NativeNode,
  type Screen,
} from './screen.js';
import type { PixelCrop } from './tap-pixels.js';
import type { ReadLine } from './text-reader.js';

type Rect = NonNullable<NativeNode['rect']>;

export const DRAWN_NOT_RUN = [
  'platform',
  'installed-app',
  'reader-missing',
  'reader-not-ready',
  'reader-unavailable',
  'screenshot-withheld',
  'no-scale',
  'no-carrier',
  'private-element',
  'private-literal',
] as const;
export const DRAWN_UNREAD = [
  'not-read',
  'too-many-carriers',
  'no-text-facts',
  'partly-off-screen',
  'covered',
  'screen-changed',
  'budget',
  'reader-timeout',
  'reader-failed',
  'not-a-cut',
] as const;
export type DrawnNotRun = (typeof DRAWN_NOT_RUN)[number];
export type DrawnUnread = (typeof DRAWN_UNREAD)[number];
export type DrawnCause = DrawnNotRun | DrawnUnread;

export type FirstRead = 'whole' | 'suspect' | 'unread';
export type DrawnCut = {
  outcome: 'cut';
  shape: 'ellipsis-end' | 'ellipsis-start' | 'ellipsis-middle';
  // Non-space characters of the literal: drawn, and in all.
  drawn: number;
  of: number;
  // Characters of the whole Text that are drawn; two reads of one resting cut agree on it.
  shown: number;
};
export type Drawn = { outcome: 'whole' } | DrawnCut | { outcome: 'unread' };

export interface TextHost {
  host: number;
  content: string;
  // Native points.
  rect: Rect;
}

export const MAX_CARRIERS = 4;
const CROP_PAD = 8;
const CONFIDENT = 0.5;
// How far one color channel moves between neighbouring pixels at a letter's edge.
const EDGE = 24;
// The typography pass stops itself at this age, leaving later hosts unmeasured.
const MEASURING_DEADLINE_MS = 1000;

const normal = (text: string): string =>
  text.normalize('NFC').replaceAll('…', '...').replaceAll('‥', '..').replace(/\s/gu, '');
const core = (text: string): string => normal(text).replace(/^\.+|\.+$/g, '');
const dotted = (line: ReadLine): boolean => normal(line.text).includes('..');
const letters = (text: string): number => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

export function intersection(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

const area = (rect: Rect): number => rect.width * rect.height;
const within = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

// The reader misses letters that touch the crop's edge; `countedLines` drops what the padding lets in.
export function paddedRect(rect: Rect): Rect {
  return {
    x: rect.x - CROP_PAD,
    y: rect.y - CROP_PAD,
    width: rect.width + 2 * CROP_PAD,
    height: rect.height + 2 * CROP_PAD,
  };
}

// A line of a text's rectangle; `followed` when the text goes on under it, read or not.
export type CountedLine = ReadLine & { followed?: true };

export function countedLines(
  lines: readonly ReadLine[],
  crop: Omit<PixelCrop, 'imageWidth' | 'imageHeight'>,
  rect: Rect,
): CountedLine[] {
  const counted = lines.filter(({ box }) => {
    const x = (crop.x + (box.x + box.width / 2) * crop.width) / crop.scale;
    const y = (crop.y + (box.y + box.height / 2) * crop.height) / crop.scale;
    return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
  });
  return counted.map((line) =>
    dotted(line) && drawnUnder(line, counted, crop, rect) ? { ...line, followed: true } : line,
  );
}

// Whether the picture holds anything under `line` where the text's next line would be.
function drawnUnder(
  { box }: ReadLine,
  lines: readonly ReadLine[],
  crop: Omit<PixelCrop, 'imageWidth' | 'imageHeight'>,
  rect: Rect,
): boolean {
  const top = rect.y * crop.scale - crop.y;
  const bottom = (rect.y + rect.height) * crop.scale - crop.y;
  // The room over the first line is padding, and as much of it lies under the last: a badge's corners are there.
  const padding = Math.max(0, Math.min(...lines.map((line) => line.box.y)) * crop.height - top);
  const left = Math.min(...lines.map((line) => line.box.x)) * crop.width;
  const right = Math.max(...lines.map((line) => line.box.x + line.box.width)) * crop.width;
  // Tails such as a "g" and an underline can reach a little under the line's own box.
  const from = Math.ceil((box.y + 1.4 * box.height) * crop.height);
  for (let y = from; y < Math.min(crop.height, bottom - padding); y += 1)
    for (let x = Math.max(1, Math.floor(left)); x < Math.min(crop.width, right); x += 1) {
      const at = (y * crop.width + x) * 3;
      for (let channel = at; channel < at + 3; channel += 1)
        if (Math.abs(crop.rgb[channel] - crop.rgb[channel - 3]) > EDGE) return true;
    }
  return false;
}

function readingOrder<Line extends ReadLine>(lines: readonly Line[]): Line[] {
  const middle = ({ box }: ReadLine) => box.y + box.height / 2;
  const rows: Line[][] = [];
  for (const line of [...lines].sort((a, b) => middle(a) - middle(b))) {
    const first = rows.at(-1)?.[0];
    if (first && middle(line) <= first.box.y + first.box.height) rows.at(-1)!.push(line);
    else rows.push([line]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.box.x - b.box.x));
}

const confident = <Line extends ReadLine>(lines: readonly Line[]): Line[] =>
  readingOrder(lines).filter((line) => line.confidence >= CONFIDENT);
const joined = (lines: readonly ReadLine[]): string =>
  normal(
    confident(lines)
      .map((line) => line.text)
      .join(''),
  );

export function literalCarriers(screen: Screen, literal: string): Element[] {
  return literalTextProjection(screen).elements.filter((element) => {
    if (!contributesLiteralText(element)) return false;
    const line =
      element.kind === 'input' && element.value !== undefined
        ? `${element.label ?? element.placeholder ?? element.testID ?? 'input'}: ${element.value}`
        : element.label;
    return !!line?.includes(literal);
  });
}

export function firstRead(lines: readonly ReadLine[], literal: string): FirstRead {
  const wanted = core(literal);
  if (!wanted) return 'unread';
  if (core(joined(lines)).includes(wanted)) return 'whole';
  return confident(lines).some(dotted) ? 'suspect' : 'unread';
}

// React's own text blocks drawn over the carrier; empty when the read cannot vouch for the literal's block.
export function textHosts(screen: Screen, carrier: Element, literal: string): TextHost[] {
  const evidence = screen.reactHostEvidence;
  const snapshot = evidence?.typography;
  const wanted = core(literal);
  const frame = elementFrame(carrier);
  const origin = elementWindowOrigin(carrier);
  if (
    !wanted ||
    !frame ||
    !origin ||
    !evidence?.complete ||
    snapshot?.coordinateSpace !== 'window-points' ||
    snapshot.durationMs >= MEASURING_DEADLINE_MS
  )
    return [];
  const hosts: TextHost[] = [];
  // `snapshot.complete` is not asked: a zero-size Text anywhere on the screen clears it.
  for (const [host, { text, rect }] of snapshot.nodes.entries()) {
    if (text.kind !== 'block' || !core(text.content).includes(wanted)) continue;
    if (!rect || !(rect.width > 0 && rect.height > 0)) return [];
    const path = hostPath(snapshot, host);
    if (!path || path.some((index) => evidence.hosts[index]?.hidden)) continue;
    const native = { ...rect, x: rect.x + origin.x, y: rect.y + origin.y };
    const shared = intersection(native, frame);
    if (shared && area(shared) >= Math.min(area(native), area(frame)) / 4)
      hosts.push({ host, content: text.content, rect: native });
  }
  return hosts;
}

// Where a text host is read: its own rectangle, and the part of it inside the carrier.
export function hostReads(
  screen: Screen,
  carrier: Element,
  host: TextHost,
): { whole: Rect; inside: Rect } | { unread: 'partly-off-screen' | 'covered' } {
  const bounds = applicationFrame(screen);
  const viewport = elementViewport(carrier);
  const frame = elementFrame(carrier);
  const visible = bounds && frame && intersection(frame, bounds);
  const inside = visible && intersection(host.rect, visible);
  if (
    !bounds ||
    !inside ||
    !within(host.rect, bounds) ||
    (viewport && !within(host.rect, viewport))
  )
    return { unread: 'partly-off-screen' };
  const keyboard = screen.keyboardFrame;
  const drawnTop = screen.keyboardDrawnTop ?? keyboard?.y;
  // iOS draws the keyboard from above the frame it reports to below it, down to the screen's edge.
  if (
    keyboard &&
    drawnTop !== undefined &&
    intersection(inside, { ...keyboard, y: drawnTop, height: bounds.y + bounds.height - drawnTop })
  )
    return { unread: 'covered' };
  return { whole: host.rect, inside };
}

// How much of `content` the read draws around its dots: its first `head` and last `tail` characters.
function cutShape(
  read: string,
  content: string,
): { shape: DrawnCut['shape']; head: number; tail: number } | undefined {
  const beginning = (part: string) =>
    [...part].length >= 2 && part.length < content.length && content.startsWith(part);
  const end = (part: string) =>
    [...part].length >= 2 && part.length < content.length && content.endsWith(part);
  const [leading] = /^\.{2,}/.exec(read) ?? [];
  const [trailing] = /\.{2,}$/.exec(read) ?? [];
  if (trailing) {
    const head = read.slice(0, -trailing.length);
    if (beginning(head)) return { shape: 'ellipsis-end', head: head.length, tail: 0 };
  }
  if (leading) {
    const tail = read.slice(leading.length);
    if (end(tail)) return { shape: 'ellipsis-start', head: 0, tail: tail.length };
  }
  for (const dots of read.matchAll(/\.{2,}/g)) {
    const head = read.slice(0, dots.index);
    const tail = read.slice(dots.index + dots[0].length);
    if (beginning(head) && end(tail) && head.length + tail.length < content.length)
      return { shape: 'ellipsis-middle', head: head.length, tail: tail.length };
  }
  return undefined;
}

// iOS puts its ellipsis on the text's last line, against the last word it draws, in place of letters.
// Dots anywhere else are the app's: a menu icon beside the text, or dots it wrote.
function systemEllipsis(
  shape: DrawnCut['shape'],
  undrawn: string,
  hostLines: readonly CountedLine[],
  insideLines: readonly CountedLine[],
): boolean {
  for (const lines of [hostLines, insideLines])
    if (confident(lines).filter(dotted).at(-1)?.followed) return false;
  const read = confident(insideLines);
  if (shape === 'ellipsis-end' && !/[^\s.…‥](?:\.{2,}|[…‥])$/.test(read.at(-1)!.text.trim()))
    return false;
  if (shape === 'ellipsis-start' && !/^(?:\.{2,}|[…‥])[^\s.…‥]/.test(read[0].text.trim()))
    return false;
  // The reader can miss what stands beside the app's own dots, such as an emoji, and read bullets as full stops.
  const own = undrawn.replaceAll('⋯', '...');
  return letters(own) > 0 && !/^[.•·‧∙⋅・●]{2}|[.•·‧∙⋅・●]{2}$/.test(own);
}

// The literal's non-space characters, drawn at the occurrence of it that shows the most of them.
function drawnOf(literal: string, content: string, head: number, tail: number) {
  const wanted = core(literal);
  const lead = normal(literal).indexOf(wanted);
  const characters = [...literal.normalize('NFC')].filter((char) => normal(char));
  let drawn = 0;
  for (let at = content.indexOf(wanted); at >= 0; at = content.indexOf(wanted, at + 1)) {
    let offset = at - lead;
    let count = 0;
    for (const char of characters) {
      const next = offset + normal(char).length;
      if (
        offset >= 0 &&
        (next <= head || (offset >= content.length - tail && next <= content.length))
      )
        count += 1;
      offset = next;
    }
    drawn = Math.max(drawn, count);
  }
  return { drawn, of: characters.length };
}

export function judgeDrawn(input: {
  content: string;
  literal: string;
  // The read of the text host's rectangle, and of its part inside the carrier.
  hostLines: readonly CountedLine[];
  insideLines: readonly CountedLine[];
}): Drawn {
  const wanted = core(input.literal);
  const content = core(input.content);
  if (!wanted) return { outcome: 'unread' };
  if (core(joined(input.hostLines)).includes(wanted)) return { outcome: 'whole' };
  if (input.insideLines.some((line) => line.confidence < CONFIDENT)) return { outcome: 'unread' };
  const cut = cutShape(joined(input.insideLines), content);
  if (!cut) return { outcome: 'unread' };
  const { shape, head, tail } = cut;
  const undrawn = content.slice(head, content.length - tail);
  if (
    !systemEllipsis(shape, undrawn, input.hostLines, input.insideLines) ||
    content.slice(0, head).includes(wanted) ||
    content.slice(content.length - tail).includes(wanted)
  )
    return { outcome: 'unread' };
  return {
    outcome: 'cut',
    shape,
    ...drawnOf(input.literal, content, head, tail),
    shown: head + tail,
  };
}

export function cutWords(
  literal: string,
  cut: DrawnCut,
  quoteDrawn = true,
): { reason: string; suggestion: string } {
  const ending = cut.shape === 'ellipsis-end' ? ', ending in an ellipsis' : '';
  let left = cut.drawn;
  let beginning = '';
  for (const char of literal.normalize('NFC')) {
    if (left === 0) break;
    beginning += char;
    if (normal(char)) left -= 1;
  }
  return {
    reason: `TEXT_CUT: "${literal}" is on screen but drawn cut off: ${cut.drawn} of its ${cut.of} characters are drawn${ending}`,
    suggestion:
      quoteDrawn && cut.shape === 'ellipsis-end' && cut.drawn >= 2
        ? `If the app cuts this text on purpose, check the part it draws: ✓ "${beginning.trim()}"`
        : 'If the app cuts this text on purpose, check a part the screen draws in full.',
  };
}
