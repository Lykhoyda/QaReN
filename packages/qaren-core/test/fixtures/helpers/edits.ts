import type { EditList } from '../../unit/helpers/program-edits.ts';

// Check C: the edits that turn the base fixture's program (baseline.txt) into
// the current one, with the runtime fragment standing at its marker.
export const RUNTIME_ALIASES = [
  'qaData',
  'descriptorValue',
  'QA_POINTER_EVENTS',
  'qaStyleFact',
  'qaHostType',
  'imageSourcePlaceholderFacts',
  'HOST_KIND_LOOKUP',
  'isHostFiber',
  'hostKind',
];

// Version 109: `layout` counts as an animation only in the shapes Reanimated builds.
const REANIMATED_LAYOUT_VALUE =
  "    // React Navigation also names a navigator's render prop layout. Reanimated builds a layout value only\n" +
  '    // through a callable build (builder class, builder or Keyframe) and otherwise requires a worklet, so any\n' +
  '    // other value animates nothing. Descriptors are read directly because ownData answers undefined for a\n' +
  "    // function. A dev build turns a mounted worklet's __workletHash into an accessor; descriptorValue throws\n" +
  "    // on it, as on any getter other than RN's dev-freeze shape, into the caller's fail-closed answer. A\n" +
  '    // prototype chain of 8 or more counts as animated.\n' +
  '    function reanimatedLayoutValue(value) {\n' +
  "      if (typeof value !== 'object' && typeof value !== 'function') return false;\n" +
  "      if (typeof value === 'function') {\n" +
  "        var hash = Object.getOwnPropertyDescriptor(value, '__workletHash');\n" +
  '        if (hash && descriptorValue(value, hash)) return true;\n' +
  '      }\n' +
  '      var owner = value;\n' +
  '      for (var depth = 0; owner; depth++, owner = Object.getPrototypeOf(owner)) {\n' +
  '        if (depth >= 8) return true;\n' +
  "        var build = Object.getOwnPropertyDescriptor(owner, 'build');\n" +
  "        if (build) return typeof descriptorValue(owner, build) === 'function';\n" +
  '      }\n' +
  '      return false;\n' +
  '    }\n' +
  '\n';

export const DECLARED_EDITS: EditList = {
  removals: [
    { name: 'descriptorValue' },
    { name: 'qaData' },
    { name: 'QA_POINTER_EVENTS', keepComment: true },
    { name: 'qaStyleFact' },
    { name: 'qaHostType' },
    { name: 'imageSourcePlaceholderFacts' },
    { name: 'HOST_KIND_NAMES' },
    { name: 'HOST_KIND_LOOKUP' },
    { name: 'isHostFiber' },
    { name: 'hostKind' },
  ],
  replacements: [
    { from: '__HELPERS_VERSION__ = 107;', to: '__HELPERS_VERSION__ = 110;', count: 1 },
    {
      from: '    function animatedTypographyOwner(fiber) {\n',
      to: REANIMATED_LAYOUT_VALUE + '    function animatedTypographyOwner(fiber) {\n',
      count: 1,
    },
    {
      from: "        var layoutFields = ['entering', 'exiting', 'layout'];\n",
      to: "        var layoutFields = ['entering', 'exiting'];\n",
      count: 1,
    },
    {
      from:
        '          if (configuration != null && configuration !== false) return true;\n' +
        '        }\n',
      to:
        '          if (configuration != null && configuration !== false) return true;\n' +
        '        }\n' +
        "        var layout = ownData(props, 'layout');\n" +
        '        if (layout != null && reanimatedLayoutValue(layout)) return true;\n',
      count: 1,
    },
    // Version 110: during QA capture only, a text input whose own React TextInput holds its controlled value as ''
    // reports a value-free emptiness fact; any other value merged into the same entry withdraws it.
    {
      from: '      var digestPropsCache = new WeakMap();\n',
      to:
        '      var digestPropsCache = new WeakMap();\n' +
        '      // Value-free and read only through data-only QA props: a native read equal to the placeholder is that placeholder\n' +
        "      // only when the field's own React TextInput holds its controlled value as ''. Any other value on the merged chain,\n" +
        '      // or that TextInput holding none, withdraws the fact for good.\n' +
        '      var inputEmptiness = new WeakMap();\n' +
        '      function noteInputEmptiness(target, fiber, props) {\n' +
        "        var own = getName(fiber) === 'TextInput';\n" +
        '        var fact = inputEmptiness.get(target) || { proven: false, contradicted: false };\n' +
        "        if (own && props.value === '') fact.proven = true;\n" +
        "        if ((props.value !== undefined && props.value !== '') || (own && props.value !== '')) fact.contradicted = true;\n" +
        '        inputEmptiness.set(target, fact);\n' +
        '        if (fact.proven && !fact.contradicted) target.empty = true;\n' +
        '        else delete target.empty;\n' +
        '      }\n',
      count: 1,
    },
    {
      from: '            forwarded.capabilities.fill = forwarded.capabilities.fill || entry.capabilities.fill;\n',
      to:
        '            forwarded.capabilities.fill = forwarded.capabilities.fill || entry.capabilities.fill;\n' +
        "            if (typography && entry.role === 'textinput') noteInputEmptiness(forwarded, ifiber, iprops);\n",
      count: 1,
    },
    {
      from: '            salient.push(entry);\n',
      to:
        "            if (typography && entry.role === 'textinput') noteInputEmptiness(entry, ifiber, iprops);\n" +
        '            salient.push(entry);\n',
      count: 1,
    },
  ],
  insertion: {
    after: '  if (globalThis.__QAREN) delete globalThis.__QAREN;\n',
    text:
      '\n  // Typed modules from src/runtime, compiled here by scripts/build-injected-helpers.ts.\n' +
      '  var __rt;\n' +
      '@@QAREN_RUNTIME@@\n' +
      RUNTIME_ALIASES.map((name) => `  var ${name} = __rt.${name};\n`).join(''),
  },
};
