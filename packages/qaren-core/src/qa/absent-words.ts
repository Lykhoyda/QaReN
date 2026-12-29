// What `✓ "X" is not on screen` asks the injected program to compare in the app. The program holds only the generic
// comparison, because its size is bounded; which props speak, and which leave a view unread, is decided here.
import { INPUT_HOST_TYPES } from './input-host-types.js';

// Characters nobody sees: direction marks, zero-width spaces and joiners, soft hyphens, style selectors. Apps put them
// around names, prices and numbers in translated texts, and a person reads the words without them. They are ranges in
// ASCII because not every Hermes reads Unicode property names. The characters behind the flags of England, Scotland and
// Wales are left out, since they choose the flag, and so are blanks with a width, which a person sees as a gap.
const UNSEEN =
  '[\\xad\\u034f\\u061c\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufe00-\\ufe0f\\ufeff]|\\udb40[\\udd00-\\uddef]';
// Words of nothing else are compared as written: every text holds an empty string.
const unseenBeside = (words: string): string =>
  words.replace(RegExp(UNSEEN, 'g'), '') === '' ? '(?!)' : UNSEEN;

// How a person reads a text, for comparing it with these words of a check. Both sides go through it.
export function readFor(words: string): (text: string) => string {
  const unseen = RegExp(unseenBeside(words), 'g');
  return (text) => text.replace(unseen, '');
}

// The program describes a view as lines: its host type, each `own` prop, each `wrap` prop of every fiber between it
// and its parent view, and, for `unread` alone, the folded words of a text it could not read as styled. A text run
// outside any text adds no words: it may be what a person typed into the field around it.
// For a shown text those folded words are all words of the outermost control around it.
// A prop is its JSON, `[length]` for an object or array, or undefined. JSON escapes line breaks, so a line is one prop.
const OWN = [
  'accessibilityLabel',
  'aria-label',
  'title',
  'backTitle',
  'placeholder',
  'badgeValue',
  'tabBarItemAccessibilityLabel',
  'accessibilityValue.text',
  'tabBarItemTestID',
  'accessibilityValue.now',
  'accessibilityValue.min',
  'accessibilityValue.max',
  'text',
  'value',
  'systemItem',
  'tabRole',
  'headerLeftBarButtonItems',
  'headerRightBarButtonItems',
  'accessibilityLabelledBy',
  'aria-labelledby',
  'animatedProps',
] as const;
type OwnProp = (typeof OWN)[number];
const SPOKEN = OWN.slice(0, 8);
const WRAP = ['animatedProps', 'accessibilityLabel'];
// On iOS a shown view with one of these marks can take what stands behind it out of the phone's list: a view marked as
// modal, a native modal screen or sheet. The program answers 'unread' for it, whatever words it holds.
const FRONT = ['aria-modal', 'accessibilityViewIsModal', 'stackPresentation'];

// Native kinds with words of their own, such as a field's placeholder, a header's title or a switch's spoken value. On
// iOS, beside a view with a testID and no size, the program answers for a shown one as for a hidden one. Nowhere else:
// a field's answer can tell that it is not empty.
export const OWN_WORDS = /TextInput|HeaderConfig|TabsScreen|RefreshControl|Switch/;

const LINE = '(?:[^\\n]*\\n)';
const END = '(?![^\\n])';
const NONE = `(?:undefined|null)${END}`;
// A string's characters up to the asked words, never splitting a JSON escape.
const CHARS = '(?:[^\\\\\\n]|\\\\.)*?';
const at = (prop: OwnProp, pattern: string): string =>
  `${LINE}{${OWN.indexOf(prop) + 1}}${pattern}`;
const any = (patterns: string[]): string => `(?:${patterns.join('|')})`;
const literal = (value: string): string => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// An unread style may change letter case and, in some locales, marks; the program folds the view's words the same way.
const unstyled = (words: string): string =>
  words
    .toLowerCase()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
const folded = (words: string): string => unstyled(words).replace(/\s/g, '');

// How a control's text holds the asked words: as quoted, or as whole words that differ only in letter case, accents
// or spaces, since the drawn style is unknown. Inside a longer word that looser match says nothing: "Me" is not "Home".
// Only a letter or digit beside another one is inside a word: "$5" is found in "US$ 5".
export function drawnWords(drawn: string, words: string): 'match' | 'unread' | undefined {
  const read = readFor(words);
  const asked = [...folded(read(words))].map(literal);
  if (asked.length === 0) return undefined;
  if (read(drawn).includes(read(words))) return 'match';
  const edge = '(?!(?<=[\\p{L}\\p{N}])[\\p{L}\\p{N}])';
  const whole = new RegExp(`${edge}${asked.join('\\s*')}${edge}`, 'u');
  return whole.test(unstyled(read(drawn))) ? 'unread' : undefined;
}

// Hermes refuses a debugger expression that holds a character past U+FFFF, such as an emoji, as invalid UTF-8, and
// JSON leaves the two line separators raw. Escaped to ASCII, each string stays one literal in every engine.
const scriptLiteral = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[\u0080-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

// Whether a text, blanks left out, ends with a start of the words, starts with their end, or stands inside them.
function partOf(words: string): string {
  const joined = words.replace(/\s+/g, '');
  const patterns = Array.from({ length: joined.length - 1 }, (_, i) => {
    return `^(?:${literal(joined.slice(i + 1))})|(?:${literal(joined.slice(0, i + 1))})$`;
  });
  return `(function(p,w){return function(t){return t!==''&&(w.indexOf(t)!==-1||p.test(t))}})(RegExp(${scriptLiteral(patterns.join('|') || '(?!)')}),${scriptLiteral(joined)})`;
}

// A script expression, not data: the app builds each pattern once per read, not once per hidden view.
export function absentWordsRequest(quoted: string, platform?: string): string {
  const words = readFor(quoted)(quoted);
  const asked = literal(JSON.stringify(words).slice(1, -1));
  // Numbers are spoken without letters, so words that hold a letter cannot be one.
  const number = words.toLowerCase() === words.toUpperCase() ? '' : '[-\\d]|';
  // An animation can set words natively, past what React holds: on the view or on a wrapper around it.
  const animated = any([
    at('animatedProps', `(?!${NONE})`),
    at('accessibilityLabel', `(?!"|${NONE})`),
    // Two lines per wrapper, in the order of WRAP, each ended by a line break: the folded words that come last are not.
    `${LINE}{${OWN.length + 1}}(?:${LINE}{2})*?(?:(?!${NONE})${LINE}{2}|${LINE}(?!"|${NONE})${LINE})`,
  ]);
  const input = `(?:${INPUT_HOST_TYPES.join('|')})\\n`;
  const unread = [
    // A typed value is never compared, only found empty.
    `(?=${input})${any([animated, at('text', `(?!""${END})`), at('value', `(?!""${END})`)])}`,
    `(?=RCT(?:Virtual)?Text\\n)${animated}`,
    `(?=${any(
      (['accessibilityLabel', 'aria-label'] as const).map((prop) =>
        at(prop, `(?!""${END}|${NONE})`),
      ),
    )})${animated}`,
    at('accessibilityValue.text', `(?!"|${NONE})`),
    ...(['now', 'min', 'max'] as const).map((key) =>
      at(`accessibilityValue.${key}`, `(?!${number}${NONE})`),
    ),
    // An untitled tab shows the system's word.
    ...(['systemItem', 'tabRole'] as const).map(
      (prop) => `(?=${at('title', NONE)})${at(prop, `(?!(?:""|"none"|false)${END}|${NONE})`)}`,
    ),
    ...(['headerLeftBarButtonItems', 'headerRightBarButtonItems'] as const).map((prop) =>
      at(prop, `(?!(?:\\[0\\]|false)${END}|${NONE})`),
    ),
    ...(['accessibilityLabelledBy', 'aria-labelledby'] as const).map((prop) =>
      at(prop, `(?!${NONE})`),
    ),
    // The last line is found before its words: looking for them on every line takes quadratic time on a long label.
    `[^]*\\n(?=[^\\n]*$)[^\\n]*${literal(folded(words))}`,
  ];
  const match = [
    ...SPOKEN.map((prop) => at(prop, `"${CHARS}${asked}`)),
    at('tabBarItemTestID', `"${asked}"${END}`),
  ];
  const fields = {
    words: scriptLiteral(words),
    unseen: `RegExp(${scriptLiteral(unseenBeside(quoted))},'g')`,
    own: scriptLiteral(OWN.map((prop) => prop.split('.'))),
    wrap: scriptLiteral(WRAP.map((prop) => [prop])),
    front: scriptLiteral(FRONT),
    over: '/true|modal|sheet/i',
    kinds: String(platform === 'ios' ? OWN_WORDS : /(?!)/),
    // Matched against text kind and host type. A nested text's words are its owner's.
    shown: String(platform === 'ios' ? /^(?!.*VirtualText|u.*TT)/ : /(?!)/),
    part: platform === 'ios' ? partOf(words) : 'null',
    match: `RegExp(${scriptLiteral(`^${any(match)}`)})`,
    unread: `RegExp(${scriptLiteral(`^${any(unread)}`)})`,
  };
  return `{${Object.entries(fields)
    .map(([key, value]) => `${key}:${value}`)
    .join(',')}}`;
}
