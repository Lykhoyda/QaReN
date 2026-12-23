import { readFileSync } from 'node:fs';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import {
  join,
  type NativeNode,
  type ReactHostEvidence,
  type Screen,
} from '../../../dist/qa/screen.js';
import type { PixelCrop } from '../../../dist/qa/tap-pixels.js';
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

// What the shipped reader returned for texts with dots of their own. All are drawn whole except the last
// simulator row, which the system cut. The macOS rows are drawn text, not a device's.
export const ownDotsReads: { text: string; lines: ReadLine[] }[] = JSON.parse(
  file('own-dots.json').toString('utf8'),
).map(({ text, lines }: { text: string; lines: RecordedLine[] }) => ({
  text,
  lines: readLines(lines),
}));

// The recorded read of one crop; a rectangle nobody recorded is a changed rule, not an empty read.
export function recordedRead(crop: Pick<PixelCrop, 'x' | 'y' | 'width' | 'height'>): ReadLine[] {
  const key = [crop.x, crop.y, crop.width, crop.height].join();
  const lines = recorded.get(key);
  if (!lines) throw new Error(`no recorded read for crop ${key}`);
  return lines;
}
