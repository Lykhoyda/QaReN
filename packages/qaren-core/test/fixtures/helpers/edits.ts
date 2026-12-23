import type { EditList } from '../../unit/helpers/program-edits.ts';

// Check C: the edits that turn the base fixture's program (baseline.txt) into
// the current one, with the runtime fragment standing at its marker.
export const RUNTIME_ALIASES = [
  'qaData',
  'descriptorValue',
  'QA_POINTER_EVENTS',
  'qaStyleFact',
  'qaDrawFacts',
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
    { from: '__HELPERS_VERSION__ = 107;', to: '__HELPERS_VERSION__ = 113;', count: 1 },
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
    // Version 110: in a private QA capture only, a text input whose own React TextInput holds its controlled value as ''
    // and whose one native input host holds its text as '' reports a value-free emptiness fact.
    {
      from: '      var digestPropsCache = new WeakMap();\n',
      to: "      var digestPropsCache = new WeakMap();\n      // Private QA capture only, value-free: a native read equal to the placeholder is that placeholder only when the\n      // field's own React TextInput holds its controlled value as '' and the one native input host it renders holds its\n      // text as ''. Any other value on the merged chain, that TextInput holding none, or host text other than '' (or\n      // unreadable) withdraws the fact; neither value is sent.\n      var inputEmptiness = new WeakMap();\n      var hostTextEmpty = [];\n      // Private QA capture only, value-free: a secure field's native label is its authored name, not its text, only when\n      // the field's own React TextInput names it with an accessibilityLabel while holding a controlled value other than\n      // that label, every layer on the merged chain that names it agrees and holds no value equal to it, and the one\n      // native input host it renders carries the same label while holding text other than it. Missing, unreadable or\n      // contradictory evidence withdraws the fact; neither the value nor the host text is sent.\n      var inputLabels = new WeakMap();\n      var hostOwnLabel = [];\n      function trimmed(value) { return typeof value === 'string' ? value.trim() : null; }\n      function noteInputEmptiness(target, fiber, props) {\n        var own = getName(fiber) === 'TextInput';\n        var fact = inputEmptiness.get(target) || { proven: false, contradicted: false };\n        if (own && props.value === '') fact.proven = true;\n        if ((props.value !== undefined && props.value !== '') || (own && props.value !== '')) fact.contradicted = true;\n        inputEmptiness.set(target, fact);\n        var named = inputLabels.get(target) || { own: false, labels: [], values: [], contradicted: false };\n        var label = trimmed(props.accessibilityLabel);\n        if (props.accessibilityLabel !== undefined && !label) named.contradicted = true;\n        if (label) named.labels.push(label);\n        if (props.value !== undefined) {\n          if (typeof props.value !== 'string') named.contradicted = true;\n          else named.values.push(props.value.trim());\n        }\n        if (own) {\n          if (label && typeof props.value === 'string') named.own = true;\n          else named.contradicted = true;\n        }\n        inputLabels.set(target, named);\n      }\n      function noteHostText(index, fiber) {\n        var text;\n        var label;\n        try {\n          var hostProps = qaData(fiber, 'memoizedProps');\n          text = qaData(hostProps, 'text');\n          label = qaData(hostProps, 'accessibilityLabel');\n        } catch (_) { text = null; label = null; }\n        hostTextEmpty[index] = text === '';\n        var hostLabel = trimmed(label);\n        hostOwnLabel[index] = hostLabel && typeof text === 'string' && text.trim() !== hostLabel ? hostLabel : null;\n      }\n      function provenOwnLabel(entry) {\n        var named = inputLabels.get(entry);\n        var hosts = entry.inputHostIndices;\n        if (!named || !named.own || named.contradicted || !hosts || hosts.length !== 1) return false;\n        var label = named.labels[0];\n        for (var li = 0; li < named.labels.length; li++) if (named.labels[li] !== label) return false;\n        for (var vi = 0; vi < named.values.length; vi++) if (named.values[vi] === label) return false;\n        return hostOwnLabel[hosts[0]] === label && trimmed(entry.label) === label;\n      }\n",
      count: 1,
    },
    {
      from: '          for (var ai = 0; ai < inputAncestors.length; ai++) {\n',
      to: '          if (privateCapture) noteHostText(hostIndex, ifiber);\n          for (var ai = 0; ai < inputAncestors.length; ai++) {\n',
      count: 1,
    },
    {
      from: '            forwarded.capabilities.fill = forwarded.capabilities.fill || entry.capabilities.fill;\n',
      to: "            forwarded.capabilities.fill = forwarded.capabilities.fill || entry.capabilities.fill;\n            if (privateCapture && entry.role === 'textinput') noteInputEmptiness(forwarded, ifiber, iprops);\n",
      count: 1,
    },
    {
      from: '            salient.push(entry);\n',
      to: "            if (privateCapture && entry.role === 'textinput') noteInputEmptiness(entry, ifiber, iprops);\n            salient.push(entry);\n",
      count: 1,
    },
    {
      from: '      var iOut = { interactive: salient, totalNodes: iScanned, rootsSeeded: iRoots.length };\n',
      to: "      if (privateCapture) {\n        for (var ei = 0; ei < salient.length; ei++) {\n          var emptiness = inputEmptiness.get(salient[ei]);\n          var ownHosts = salient[ei].inputHostIndices;\n          if (emptiness && emptiness.proven && !emptiness.contradicted && ownHosts && ownHosts.length === 1 && hostTextEmpty[ownHosts[0]] === true) salient[ei].empty = true;\n          if (salient[ei].role === 'textinput' && provenOwnLabel(salient[ei])) salient[ei].labelOwn = true;\n        }\n      }\n      var iOut = { interactive: salient, totalNodes: iScanned, rootsSeeded: iRoots.length };\n",
      count: 1,
    },
    // Version 113: one typed reader answers where React Native draws a host: its zIndex, a static position and whether
    // it keeps its views in a layer of its own.
    {
      from:
        '  // unknown or invalid value as auto (a cover); zIndexKnown false leaves the host without an order.\n' +
        '  function qaTouchFacts(fiber) {\n' +
        "    var props = qaData(fiber, 'memoizedProps', true);\n" +
        '    var pointerEvents = null;\n' +
        '    try {\n',
      to:
        '  // unknown or invalid value as auto (a cover); without readable draw facts the host has no order.\n' +
        '  function qaTouchFacts(fiber) {\n' +
        '    var pointerEvents = null;\n' +
        '    try {\n' +
        "      var props = qaData(fiber, 'memoizedProps', true);\n",
      count: 1,
    },
    {
      from:
        '    var zIndex = null;\n' +
        '    var zIndexKnown = true;\n' +
        '    try {\n' +
        "      zIndex = qaStyleFact(qaData(props, 'style', true), 'zIndex', 0);\n" +
        '      if (zIndex == null) zIndex = null;\n' +
        "      else if (typeof zIndex !== 'number' || !isFinite(zIndex)) zIndexKnown = false;\n" +
        '    } catch (_) { zIndexKnown = false; }\n' +
        '    return { pointerEvents: pointerEvents, zIndex: zIndexKnown ? zIndex : null, zIndexKnown: zIndexKnown };\n',
      to:
        '    var draw = null;\n' +
        '    try { draw = qaDrawFacts(fiber); } catch (_) {}\n' +
        '    return { pointerEvents: pointerEvents, draw: draw };\n',
      count: 1,
    },
    {
      from: '        // An unreadable zIndex (a registered style id, say) leaves this host without an order: the core\n',
      to: '        // An unreadable draw fact (a registered style id, say) leaves this host without an order: the core\n',
      count: 1,
    },
    {
      from:
        '          if (touch.zIndex !== null) host.zIndex = touch.zIndex;\n' +
        '          touchKnown = touch.zIndexKnown;\n',
      to:
        '          touchKnown = touch.draw !== null;\n' +
        '          if (touchKnown && touch.draw.zIndex !== null) host.zIndex = touch.draw.zIndex;\n' +
        '          if (touchKnown && touch.draw.positionStatic) host.positionStatic = true;\n' +
        '          if (touchKnown && touch.draw.ownLayer) host.ownLayer = true;\n',
      count: 1,
    },
    // Version 113: a check for absent words compares them inside the app and answers only codes.
    {
      from: '  function beginQaCapture(typography) {\n',
      to:
        "  // absent: an absence check's words; only codes leave.\n" +
        '  function beginQaCapture(typography, absent) {\n',
      count: 1,
    },
    {
      from: '      slot.capture = createTypographyCapture(start, inputs, typography === true);\n',
      to: '      slot.capture = createTypographyCapture(start, inputs, typography === true, absent);\n',
      count: 1,
    },
    {
      from: '  function createTypographyCapture(start, privateInputs, measureTypography) {\n',
      to: '  function createTypographyCapture(start, privateInputs, measureTypography, asked) {\n',
      count: 1,
    },
    {
      from: '    function observe(fiber, frame, hostIndex) {\n',
      to:
        '    // An animation can set words natively, past what React holds.\n' +
        '    function animatedPropsOwner(fiber) {\n' +
        '      try {\n' +
        "        var label = ownData(fiber.memoizedProps, 'accessibilityLabel');\n" +
        "        return ownData(fiber.memoizedProps, 'animatedProps') != null || (label != null && typeof label !== 'string');\n" +
        '      } catch (_) { return true; }\n' +
        '    }\n' +
        '\n' +
        '    function observe(fiber, frame, hostIndex) {\n',
      count: 1,
    },
    {
      from: '        canonical: fiber.stateNode && fiber.stateNode.canonical\n',
      to:
        '        animatedProps: asked && (frame.animatedProps || animatedPropsOwner(fiber)),\n' +
        '        canonical: fiber.stateNode && fiber.stateNode.canonical\n',
      count: 1,
    },
    {
      from:
        '    function blockText(owner) {\n' +
        "      if (owner.animated) return { kind: 'unsupported' };\n",
      to:
        '    // plain: words only, any style. Runs after all styled reads, so it may restart the total.\n' +
        '    function blockText(owner, plain) {\n' +
        "      if (owner.animated && !plain) return { kind: 'unsupported' };\n" +
        '      if (plain) totalChars = 0;\n',
      count: 1,
    },
    {
      from: '      var base = textStyle(owner.props || {}, { fontSize: 14, allowFontScaling: true, maxFontSizeMultiplier: 0 });\n',
      to: '      var base = plain ? {} : textStyle(owner.props || {}, { fontSize: 14, allowFontScaling: true, maxFontSizeMultiplier: 0 });\n',
      count: 1,
    },
    {
      from: "        if (!record || record.animated || seen.has(entry.fiber) || record.rootIndex !== owner.rootIndex) return { kind: 'unsupported' };\n",
      to: "        if (!record || (record.animated && !plain) || seen.has(entry.fiber) || record.rootIndex !== owner.rootIndex) return { kind: 'unsupported' };\n",
      count: 1,
    },
    {
      from: '            style = textStyle(record.props || {}, style);\n',
      to: '            if (!plain) style = textStyle(record.props || {}, style);\n',
      count: 1,
    },
    {
      from: '    }\n' + '\n' + '    function findRendererExport() {\n',
      to:
        '    }\n' +
        '\n' +
        "    function carries(value) { return typeof value === 'string' && value.indexOf(asked) !== -1; }\n" +
        '\n' +
        '    // An unread style may change letter case and, in some locales, marks.\n' +
        "    function folded(words) { return words.toLowerCase().toUpperCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/\\s+/g, ' '); }\n" +
        '\n' +
        '    function ownedText(owner) {\n' +
        '      if (owner.absentText) return owner.absentText;\n' +
        "      var known = owner.node.text.kind === 'block';\n" +
        '      var words = (known ? owner.node.text : blockText(owner, true)).content;\n' +
        "      return (owner.absentText = words == null ? 'unread' : carries(words) ? 'match'\n" +
        "        : owner.animatedProps || (!known && folded(words).indexOf(folded(asked)) !== -1) ? 'unread' : 'clear');\n" +
        '    }\n' +
        '\n' +
        '    function hiddenWords(record, hosts) {\n' +
        '      function own(key) { return ownData(record.props, key); }\n' +
        '      var text = record.node.text;\n' +
        "      if (record.hostType === 'RCTVirtualText') return text.kind !== 'inline' ? 'unread'\n" +
        "        : hosts[text.ownerHostIndex].hidden ? 'clear' : ownedText(hostRecords[text.ownerHostIndex]);\n" +
        "      var answer = record.hostType === 'RCTText' ? ownedText(record) : 'clear';\n" +
        "      var spoken = ['text', 'now', 'min', 'max'].map(function(key) { return ownData(own('accessibilityValue'), key); });\n" +
        "      if (answer === 'match' || own('tabBarItemTestID') === asked || carries(spoken[0])\n" +
        "        || ['accessibilityLabel', 'aria-label', 'title', 'backTitle', 'placeholder', 'badgeValue', 'tabBarItemAccessibilityLabel'].map(own).some(carries)) return 'match';\n" +
        '      var label = record.node.accessibility.authoredLabel;\n' +
        '      // A typed value is never compared, only found empty.\n' +
        "      return (HOST_KIND_LOOKUP[record.hostType] === 'textinput' && (record.animatedProps || own('text') !== '' || own('value') !== ''))\n" +
        '        // Numbers are spoken without letters.\n' +
        "        || spoken.some(function(value, i) { return value != null && (typeof value !== (i ? 'number' : 'string') || (i && asked.toLowerCase() === asked.toUpperCase())); })\n" +
        "        // An untitled tab shows the system's word.\n" +
        "        || (own('title') == null && ['systemItem', 'tabRole'].map(own).some(function(value) { return (value || 'none') !== 'none'; }))\n" +
        "        || [].concat(own('headerLeftBarButtonItems') || [], own('headerRightBarButtonItems') || []).length\n" +
        "        || (record.animatedProps && label !== 'absent')\n" +
        "        || label === 'unknown' || own('accessibilityLabelledBy') != null || own('aria-labelledby') != null ? 'unread' : answer;\n" +
        '    }\n' +
        '\n' +
        '    function findRendererExport() {\n',
      count: 1,
    },
    {
      from: '      record = null;\n',
      to:
        '      var hosts = out.hostEvidence.hosts;\n' +
        '      function compare(index) {\n' +
        "        try { hosts[index].words = hiddenWords(hostRecords[index], hosts); } catch (_) { hosts[index].words = 'unread'; }\n" +
        '      }\n' +
        '      if (asked) hosts.forEach(function(host, index) { if (host.hidden) compare(index); });\n' +
        '      record = null;\n',
      count: 1,
    },
    {
      from: '        var timer;\n',
      to: '        var flat = false;\n' + '        var timer;\n',
      count: 1,
    },
    {
      from: '          resolve(evidenceJson(out));\n',
      to:
        '          if (flat && evidence.complete) evidence.complete = !(evidence.zeroSizeOnly = true);\n' +
        '          resolve(evidenceJson(out));\n',
      count: 1,
    },
    {
      from: '              if (measured.requiredMeasurement && (width === 0 || height === 0)) evidence.complete = false;\n',
      to:
        '              if (measured.requiredMeasurement && (width === 0 || height === 0)) {\n' +
        "                if (asked && measured.hostType === 'RCTText') { flat = true; compare(measurementIndex); }\n" +
        '                else evidence.complete = false;\n' +
        '              }\n',
      count: 1,
    },
    {
      from: '          iQueue.push({ fiber: ich, forwarded: nextForwarded, wrapperCandidate: wrapperCandidate, inputAncestors: inputAncestors, parentFiber: ifiber, parentHostIndex: parentHostIndex, textOwnerHostIndex: textOwnerHostIndex, portalCut: ifiber.tag === 4 ? inputAncestors.length : iframe.portalCut, rootIndex: iframe.rootIndex, animatedTypography: typographyRecord && typographyRecord.animated, hidden: hidden, orderPath: childOrderBase ? childOrderBase.concat([childOrdinal++]) : null });\n',
      to: '          iQueue.push({ fiber: ich, forwarded: nextForwarded, wrapperCandidate: wrapperCandidate, inputAncestors: inputAncestors, parentFiber: ifiber, parentHostIndex: parentHostIndex, textOwnerHostIndex: textOwnerHostIndex, portalCut: ifiber.tag === 4 ? inputAncestors.length : iframe.portalCut, rootIndex: iframe.rootIndex, animatedTypography: typographyRecord && typographyRecord.animated, animatedProps: hostIndex === null && typographyRecord && typographyRecord.animatedProps, hidden: hidden, orderPath: childOrderBase ? childOrderBase.concat([childOrdinal++]) : null });\n',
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
