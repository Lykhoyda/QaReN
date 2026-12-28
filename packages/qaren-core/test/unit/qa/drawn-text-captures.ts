import { readFileSync } from 'node:fs';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import {
  join,
  type NativeNode,
  type ReactHostEvidence,
  type Screen,
} from '../../../dist/qa/screen.js';
import { cropImage, decodePng, type PixelCrop } from '../../../dist/qa/tap-pixels.js';
import type { ReadLine } from '../../../dist/qa/text-reader.js';

// Device reads of the public Test App's cut-text screen on an iPhone 17 Pro simulator: the join() arguments,
// the screenshot, and what the shipped reader returned for each rectangle the rule reads. `wide` is the same
// screen after its button grew to fit; `zero-size-text` has a Text measured at zero size beside that button.
export type DrawnCapture = 'narrow' | 'wide' | 'zero-size-text';

export interface JoinArgs {
  nodes: NativeNode[];
  digest: { testID?: string }[];
  reactHostEvidence: ReactHostEvidence;
}

const file = (name: string): Buffer =>
  readFileSync(new URL(`../../fixtures/drawn-text/${name}`, import.meta.url));

// `edit` changes the device's join arguments before the join, as a changed screen would.
export function drawnCapture(name: DrawnCapture, edit?: (args: JoinArgs) => void): Screen {
  const { joinArgs: a } = JSON.parse(file(`${name}.json`).toString('utf8'));
  edit?.(a);
  return applyNativePrivateInputs(
    {
      ...join(
        a.nodes,
        a.digest,
        a.front,
        a.coverage,
        a.reactHostEvidence,
        a.nativePresence,
        a.nativeAcquisition,
      ),
      captureCoverage: { native: a.nativeAcquisition, react: a.coverage.react },
    },
    a.nodes,
  );
}

// What iOS lists while its keyboard is open, recorded on an iPhone 17 simulator: the keyboard's window and the one it
// docks in, and not the app's own.
const KEYBOARD_ROWS: NativeNode[] = JSON.parse(
  readFileSync(new URL('../../fixtures/keyboard-cover/ios-profile.json', import.meta.url), 'utf8'),
)
  .wait.slice(1, 45)
  .map(
    ([parentIndex, type, identifier, label, [x, y, width, height], hittable]: [
      number,
      string,
      string | null,
      string | null,
      [number, number, number, number],
      boolean,
    ]) => ({
      parentIndex,
      type,
      ...(identifier ? { identifier } : {}),
      ...(label ? { label } : {}),
      rect: { x, y, width, height },
      hittable,
    }),
  );

// The device's read with that keyboard open, drawn from y 566 and reported from y 583.
export function withKeyboard({ nodes }: JoinArgs): void {
  const [application, window, ...rest] = nodes.splice(0);
  if (window.type !== 'Window' || rest.some(({ parentIndex }) => parentIndex === 1))
    throw new Error('the recording lists its window second, without children');
  const moved = KEYBOARD_ROWS.length - 1;
  nodes.push(
    application,
    ...structuredClone(KEYBOARD_ROWS),
    ...rest.map((node) => ({
      ...node,
      parentIndex: node.parentIndex! > 1 ? node.parentIndex! + moved : node.parentIndex,
    })),
  );
  nodes.forEach((node, index) => Object.assign(node, { index, ref: `@e${index}` }));
}

export const drawnScreenshot = (name: DrawnCapture): Uint8Array => file(`${name}.png`);

interface RecordedLine {
  text: string;
  confidence: number;
  box: [number, number, number, number];
}
const readLines = (lines: RecordedLine[]): ReadLine[] =>
  lines.map(({ text, confidence, box: [x, y, width, height] }) => ({
    text,
    confidence,
    box: { x, y, width, height },
  }));

const recorded = new Map<string, ReadLine[]>(
  JSON.parse(file('reads.json').toString('utf8')).map(
    (read: { crop: number[]; lines: RecordedLine[] }) => [read.crop.join(), readLines(read.lines)],
  ),
);

// What the shipped reader returned for texts with dots of their own, and for one with a menu icon beside it.
// All are drawn whole except the simulator's "Loading… your documents" row, which the system cut. The macOS rows
// are drawn text, not a device's.
export const ownDotsReads: { text: string; lines: ReadLine[] }[] = JSON.parse(
  file('own-dots.json').toString('utf8'),
).map(({ text, lines }: { text: string; lines: RecordedLine[] }) => ({
  text,
  lines: readLines(lines),
}));

// Pictures of one text's padded rectangle with what the shipped reader returned for them: whole texts with a
// menu icon's dots beside their first line, and texts the system cut.
export const underTheDots: {
  text: string;
  drawn: 'whole' | 'cut';
  rect: { x: number; y: number; width: number; height: number };
  crop: PixelCrop;
  lines: ReadLine[];
}[] = JSON.parse(file('under-the-dots.json').toString('utf8')).map(
  (row: {
    picture: string;
    text: string;
    drawn: 'whole' | 'cut';
    rect: number[];
    lines: RecordedLine[];
  }) => {
    const image = decodePng(file(row.picture))!;
    const [x, y, width, height] = row.rect;
    const all = { x: 0, y: 0, width: image.width / 3, height: image.height / 3 };
    return {
      text: row.text,
      drawn: row.drawn,
      rect: { x, y, width, height },
      crop: cropImage(image, all, 3)!,
      lines: readLines(row.lines),
    };
  },
);

// The recorded read of one crop; a rectangle nobody recorded is a changed rule, not an empty read.
export function recordedRead(crop: Pick<PixelCrop, 'x' | 'y' | 'width' | 'height'>): ReadLine[] {
  const key = [crop.x, crop.y, crop.width, crop.height].join();
  const lines = recorded.get(key);
  if (!lines) throw new Error(`no recorded read for crop ${key}`);
  return lines;
}
