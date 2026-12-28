import type { Item } from './plan.js';
import type { Screen } from './screen.js';

/**
 * The Open link line: which links it takes, how its refusals read, and the one form of the line QaReN may
 * write. A link can carry a token, so everything after its scheme stays in the plan file. Pure.
 */

const WEB_LINK = /^https?:\/\/\S*$/i;
const CUSTOM_LINK = /^(?!https?:)[A-Za-z][A-Za-z0-9+.-]*:\/\//i;
const UNQUOTED_CUSTOM_LINK = /(?<![A-Za-z0-9+.-])(?!https?:)[A-Za-z][A-Za-z0-9+.-]*:\/\//i;
const MAX_LINK_LENGTH = 2_048;

// A custom scheme and :// make a link whatever follows. A web address needs to be one word, because a label
// such as "https://example.com opens" is text on a control.
export const isLinkTarget = (quoted: string | undefined): boolean =>
  quoted !== undefined && (WEB_LINK.test(quoted.trim()) || CUSTOM_LINK.test(quoted.trim()));

export const isWebLink = (quoted: string): boolean => WEB_LINK.test(quoted.trim());

// One- and two-character values, such as a page number, stand in ordinary text everywhere.
const MIN_VALUE_LENGTH = 3;
const unescaped = (text: string): string[] =>
  [text, text.replaceAll('+', ' ')].flatMap((form) => {
    try {
      return [form, decodeURIComponent(form)];
    } catch {
      return [form];
    }
  });

/**
 * What a link carries beyond the screen it names, so the app may show it and QaReN hides it like typed text: every
 * value after an = sign, and each other part that is more than letters and hyphens. A part such as `orders` usually
 * names a screen, and hiding it would hide that word everywhere.
 */
export function linkValues(url: string): string[] {
  const values = new Set<string>();
  // The forms of a value are often the same text, and each further = sign in it would multiply the reads.
  const read = new Set<string>();
  const collect = (text: string): void => {
    if (read.has(text)) return;
    read.add(text);
    const body = text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
    // Each part, and whether it stood after an = sign.
    const parts = new Map<string, boolean>();
    for (const part of body.split(/[/?#&;]/)) {
      const at = part.indexOf('=');
      const value = part.slice(at + 1);
      parts.set(value, at >= 0 || parts.get(value) === true);
    }
    // A slash, question mark or semicolon may stand in a query value unescaped, so the whole value counts too.
    for (const part of body.split(/[#&]/)) {
      const at = part.indexOf('=');
      if (at >= 0) parts.set(part.slice(at + 1), true);
    }
    for (const [value, afterSign] of parts) {
      for (const form of unescaped(value)) {
        if ([...form.trim()].length < MIN_VALUE_LENGTH) continue;
        if (afterSign || !/^[\p{L}\p{M}-]+$/u.test(form)) values.add(form.trim());
        // A value can be a link or a query of its own, and the app may show one part of it.
        if (form !== text && /[/?#&;=]/.test(form)) collect(form);
      }
    }
  };
  collect(url);
  return [...values];
}

const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

// A scheme of two or more characters, a colon and, with no space or double quote between, a slash or question mark.
// "Note: open", "Q:What is this?" and "myapp:path" hold none.
const LINK_WITHOUT_SLASHES = /(?<![\w+.-])[A-Za-z][\w+.-]+:[^\s"”/?]*[/?]/;

// An Open link line that holds a link in a spelling Open link does not take. Read as a Tap instead, it would be
// printed whole.
export function misspeltLink(text: string): string | undefined {
  // Markdown marks, as in **Open link**, are not words of the line. Words before a double quote can be anything:
  // with the model on, "Then open link" is a Tap too. Inside double quotes, Open link is the text of a control.
  const words = text
    .replace(UNSEEN, '')
    .replace(/[*_`~]/g, '')
    .normalize('NFKC');
  const rest = /^[^"“]*?\bopen\s+(?:the\s+)?link\b(.*)$/is.exec(words)?.[1];
  if (rest === undefined) return undefined;
  if (rest.includes('://')) {
    const url = /["“]([^"”]*)["”]/.exec(text)?.[1].trim();
    // The link itself is right, so what stands around the step is the cause.
    return isLinkTarget(url) ? (linkLineRefusal({ url: url! }) ?? LINK_ALONE) : LINK_START;
  }
  return LINK_WITHOUT_SLASHES.test(rest) ? LINK_SLASHES : undefined;
}

export const namesUnquotedLink = (text: string): boolean =>
  UNQUOTED_CUSTOM_LINK.test(text.replace(/"[^"]*"|“[^”]*”/g, '""'));

export const LINK_TARGET =
  'a Tap or Wait on a quoted link only looks for that text on screen; it does not open the link';
export const WEB_LINK_TARGET =
  'QaReN has no step that opens a web link; a Tap or Wait on a quoted web link only looks for that text on screen';
export const LINK_UNQUOTED = 'an app link in a step must stand in quotes';
export const LINK_REPEATED =
  'this text repeats the whole link of an Open link line, and QaReN prints it';
const LINK_WEB = "Open link opens only the app's own link scheme, never http or https";
const LINK_DEV_CLIENT = 'Open link does not send links that control the development build';
const LINK_LENGTH = `Open link takes a link of at most ${MAX_LINK_LENGTH} characters`;
const LINK_CHARACTERS =
  'Open link takes a link without white space, control characters or quotation marks';
const LINK_UNSEEN = 'Open link takes a link without characters that do not show';
const LINK_SLASHES = 'Open link takes a link with :// after its scheme';
const LINK_START = 'Open link takes nothing but the link itself between the quotes';
const LINK_ALONE = 'Open link must stand alone on its line, without marks or other words';
const LINK_CLOSED = 'this version opens a link only with the app open';

const TAPS_REPAIR =
  'remove the link line and reach that screen with the taps a user makes in the app; to tap a control that shows the link, quote its testID';

export const LINK_REPAIRS: Readonly<Record<string, string>> = {
  [LINK_TARGET]:
    'to open the link, write Open link "<link>" on a line of its own; to tap a control that shows the link, quote its testID',
  [WEB_LINK_TARGET]: TAPS_REPAIR,
  [LINK_UNQUOTED]: 'write Open link "<link>" on a line of its own, with the whole link in quotes',
  [LINK_REPEATED]: 'quote only the part of the link that the screen shows',
  [LINK_WEB]:
    "use a link with the app's own scheme, or reach that screen with the taps a user makes in the app",
  [LINK_DEV_CLIENT]: 'use a link that opens a screen of the app',
  [LINK_LENGTH]: 'shorten the link to the parts this case tests',
  [LINK_CHARACTERS]:
    'percent-encode the character, such as %20 for a space, %27 for a single quote or %22 for a double quote',
  [LINK_UNSEEN]:
    'type the link again by hand; a copied link can bring a character that does not show',
  [LINK_START]:
    'type the link again by hand, so that its scheme follows the opening quote; a copied link can bring an angle bracket or a character that does not show; to tap a control that shows this text, quote its testID',
  [LINK_SLASHES]:
    'write the link as <scheme>://<path>; to tap a control that shows this text, quote its testID',
  [LINK_ALONE]: 'write Open link "<link>" on a line of its own',
  [LINK_CLOSED]:
    'use Open link "<link>" while the app is open, or test the start from a link by hand',
};

// Expo's launcher reads these itself: they load another bundle or change its settings, not the app's screen.
function controlsDevClient(url: string): boolean {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    /* A malformed escape is the app's to judge; the raw text is still read. */
  }
  return [url, decoded].some(
    (text) =>
      /^[^:]+:\/\/(?:[^/?#@]*@)?expo-development-client(?=[:/?#]|$)/i.test(text) ||
      /[?&]__expo_/i.test(text),
  );
}

export function linkLineRefusal(step: { url: string; closed?: true }): string | undefined {
  if (step.closed) return LINK_CLOSED;
  if (isWebLink(step.url)) return LINK_WEB;
  if (step.url.length > MAX_LINK_LENGTH) return LINK_LENGTH;
  if (step.url.search(UNSEEN) >= 0) return LINK_UNSEEN;
  // The Android send puts the link in single quotes for the device's shell, and cutLink ends at the first double
  // quote of either style, so a link that holds one would be printed from there on. No valid link holds any other
  // quotation mark either: those come from an editor or a copy.
  if (/[\s\p{Cc}\p{Quotation_Mark}]/u.test(step.url)) return LINK_CHARACTERS;
  return controlsDevClient(step.url) ? LINK_DEV_CLIENT : undefined;
}

// Reasons decided from the plan's words alone, so a line with one of them is refused before any model question.
export const isLinkRefusal = (reason: string): boolean => Object.hasOwn(LINK_REPAIRS, reason);

export function repeatsLink(text: string, links: readonly string[]): boolean {
  return links.some((url) => !url.endsWith('://') && text.includes(url));
}

export const linkScheme = (url: string): string => url.slice(0, url.indexOf('://'));

const cutLink = (raw: string): string =>
  raw.replace(/(["“]\s*[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^"”]*/, '$1…');

// The line as QaReN may write it anywhere: rows, reports, diagnostics and model questions.
export const planLineText = (item: Pick<Item, 'kind' | 'raw'>): string =>
  item.kind === 'link' ? cutLink(item.raw) : item.raw;

// A line that passes only when it found something in the app proves that the app has drawn in this run. A person's
// line, an absence, a request fault, typed-value declarations and another link line prove nothing of the kind.
export function findsTarget(item: Item): boolean {
  switch (item.kind) {
    case 'press':
    case 'fill':
    case 'field':
      return true;
    case 'wait':
      return item.person === undefined;
    case 'scroll':
      return item.until !== undefined;
    case 'check':
      return item.absent !== true;
    default:
      return false;
  }
}

// Text proves that the app has drawn. Android accepts a link for an app that is still blank and the app drops it.
export function linkScreenRefusal(
  screen: Screen,
): 'not-in-front' | 'incomplete' | 'no-text' | undefined {
  if (screen.front !== 'app') return 'not-in-front';
  if ((screen.captureCoverage?.native ?? screen.coverage?.native) !== 'complete')
    return 'incomplete';
  return screen.visibleText.length + (screen.labelText?.length ?? 0) > 0 ? undefined : 'no-text';
}

// iOS's English title for a link sent from outside an app, as QaReN sends it. When an app opens another one the
// title is “First” wants to open “Second” instead, so that question is never the link's.
export const linkQuestion = (appName: string): string => `Open in “${appName}”?`;
export const isLinkQuestion = (title: string): boolean => /^Open in “.*”\?$/s.test(title);

export const LINK_NOT_DELIVERED = 'LINK_NOT_DELIVERED';

const SENT_ONCE = 'QaReN sent the link once and does not send it again';

export const LINK_NOT_SENT =
  'the app was in front but showed no text for 15 s, so QaReN did not send the link; the app may be blank, or this screen has no text';
// The CLI picks its next step by the words of LINK_NOT_SENT, so this one starts with them.
export const LINK_NOT_SENT_SINCE_RESTART = `${LINK_NOT_SENT}. Lines before the app restarted do not count: put a line that finds something, such as Wait for "<testID>", between the restart line and the link line`;
export const LINK_COMMAND_FAILED =
  'QaReN ran the command that opens the link once, and it did not succeed; QaReN does not know whether the app received the link and does not send it again';
export const LINK_PROMPT_OPEN = `the system still asked whether to open the link in the app, and QaReN could not answer it; ${SENT_ONCE}`;
export const LINK_PROMPT_OTHER_APP = `the system asked whether to open the link in an app with another name than the app under test, and QaReN left that question alone; ${SENT_ONCE}`;
// The CLI picks its next step by these words too.
export const linkAskedLate = (line: number): string =>
  `the system asked whether to open a link in an app only after the Open link line ${line} had passed, and QaReN did not allow it; ${SENT_ONCE}`;
export const LINK_UNAVAILABLE = 'QaReN cannot open a link on this device; nothing was sent';

// front: fixed words for what the last read showed over the app, or none when nothing named it.
export const linkFrontMessage = (front?: string): string =>
  `${front ?? 'the app was not in front'} after the link was sent; ${SENT_ONCE}`;
