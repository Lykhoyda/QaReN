import type { EditList } from '../../unit/helpers/program-edits.ts';

// Check C: the edits that turn the base fixture's program (baseline.txt) into
// the current one, with the runtime fragment standing at its marker.
export const SCAN_ALIASES = [
  'MAX_RENDERER_IDS',
  'EARLY_EXIT_EMPTY_STREAK',
  'scanState',
  'rootScanCoverage',
  'findActiveRenderer',
  'forEachRootFiber',
  'findAllRootFibers',
  'extractFiberFromInstance',
  'evidenceJson',
];

export const RUNTIME_ALIASES = [
  'qaData',
  'descriptorValue',
  'QA_POINTER_EVENTS',
  'qaStyleFact',
  'qaDrawFacts',
  'qaFade',
  'qaHostType',
  'imageSourcePlaceholderFacts',
  'HOST_KIND_LOOKUP',
  'isHostFiber',
  ...SCAN_ALIASES,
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

// Version 118: no shipped program reached these declarations, nor getTree's two branches without interactiveOnly.
const UNREACHED_DECLARATIONS = [
  'NAV_SHELL_SCAN_MAX',
  'NAV_SHELL_WRAPPERS',
  'navIsShellComposite',
  'navRootWithoutAppContent',
  'navAllRootsWithoutAppContent',
  'NAV_MODULE_SCAN_MAX',
  'navFrameworkFromModuleName',
  'navDetectBundledFramework',
  'getNavState',
  'findNavRef',
  'textInputDesignationInteractivity',
  'activeTextInputDesignation',
  'textInputDesignationSequence',
  'retainTextInputDesignation',
  'consumeTextInputDesignation',
  'designateTextInputPress',
  'releaseInputDesignation',
  'isSameDesignatedInput',
  'resolveTextInputDesignation',
  'executeTypeTextTransaction',
  'interact',
  '__collectAnchors',
  '__deepestOnly',
  '__resolveLadderFiber',
  'resolveLadder',
  '__ariaLabelledByIds',
  '__findByNativeID',
  '__refTextContent',
  '__ariaLabel',
  '__joinNameParts',
  '__accessibleName',
  '__hidden',
  'eligibilitySameSelector',
  'eligibilityEvaluate',
  'eligibilityDisabled',
  'eligibilityHiddenVerdict',
  'eligibilityVerdict',
  'isTestIdFrontmost',
  'safeStringify',
  'sanitizeForSerialization',
  'walkSubtree',
];

// isTestIdFrontmost, the eighth key, closes the object, so its replacement also takes the comma before it.
const UNREACHED_KEYS = [
  'getNavState',
  'releaseInputDesignation',
  'interact',
  'resolveLadder',
  '__collectAnchors',
  '__hidden',
  '__accessibleName',
];

const GET_TREE_FILTER_AND_FULL_BRANCHES = `
    // For filtered queries: BFS to find matches, then build compact subtrees.
    // B143: seed the BFS queue from EVERY renderer's root — not just the
    // first one findActiveRenderer picked. Apps with multiple React
    // renderers (LogBox + main Fabric, or main + Reanimated worklet) have
    // their user components spread across renderer IDs; walking only the
    // first found renderer misses the bulk of testIDs.
    if (filter) {
      var f = String(filter).toLowerCase();
      var matchFibers = [];
      var matchFiberSet = new WeakSet();
      var allRoots = findAllRootFibers();
      // Codex review (conf 82): scale the scan budget with the number of
      // seeded roots so later renderers aren't starved by earlier (typically
      // LogBox) ones. Hard cap at 5000 to stay under the 3s wall-clock
      // budget on Hermes.
      var scanBudget = Math.min(5000, 2000 * Math.max(1, allRoots.length));
      var queue = [];
      for (var qi = 0; qi < allRoots.length; qi++) queue.push(allRoots[qi].fiber);
      var seen = new WeakSet();
      var scanned = 0;
      var bfsStart = Date.now();
      function hasMatchedAncestor(f2) {
        var cur = f2.return;
        while (cur) {
          if (matchFiberSet.has(cur)) return true;
          cur = cur.return;
        }
        return false;
      }
      while (queue.length > 0 && scanned < scanBudget && (Date.now() - bfsStart) < 3000) {
        var fiber = queue.shift();
        if (!fiber || seen.has(fiber)) continue;
        seen.add(fiber);
        scanned++;
        var fname = getName(fiber);
        var ftid = fiber.memoizedProps && (fiber.memoizedProps.testID || fiber.memoizedProps.nativeID);
        var flabel = fiber.memoizedProps && fiber.memoizedProps.accessibilityLabel;
        var matchesName = fname && fname.toLowerCase().indexOf(f) >= 0;
        var matchesTestID = ftid && String(ftid).toLowerCase().indexOf(f) >= 0;
        var matchesLabel = flabel && String(flabel).toLowerCase().indexOf(f) >= 0;
        if ((matchesName || matchesTestID || matchesLabel) && !hasMatchedAncestor(fiber)) {
          matchFibers.push(fiber);
          matchFiberSet.add(fiber);
        }
        var ch = fiber.child;
        while (ch) {
          queue.push(ch);
          ch = ch.sibling;
        }
      }

      // Codex review (conf 80): field renamed from renderersScanned to
      // rootsSeeded to match actual semantic (roots pushed into the BFS
      // queue, not renderers walked 1..5).
      // A no-match verdict distinguishes "scanned everything, truly absent"
      // from "budget ran out mid-scan" — the sparse-vs-empty ambiguity #409
      // exists to kill.
      var filterBudgetHit = queue.length > 0;
      if (matchFibers.length === 0) {
        return JSON.stringify({
          tree: null,
          totalNodes: scanned,
          rootsSeeded: allRoots.length,
          verdict: buildVerdict('filter', {
            rootsSeeded: allRoots.length,
            scannedNodes: scanned,
            scanBudgetExhausted: filterBudgetHit
          })
        });
      }

      var matches = [];
      for (var mi = 0; mi < matchFibers.length && mi < 10; mi++) {
        var subtreeVis = new WeakSet();
        var subtree = walkSubtree(matchFibers[mi], 0, maxDepth, subtreeVis);
        if (subtree) matches.push(subtree);
      }
      totalNodes = scanned;
      var filterVerdictOpts = {
        rootsSeeded: allRoots.length,
        scannedNodes: scanned,
        scanBudgetExhausted: filterBudgetHit
      };
      var tree = matches.length === 1 ? matches[0] : { matches: matches };
      var output = safeStringify({ tree: tree, totalNodes: totalNodes, rootsSeeded: allRoots.length, verdict: buildVerdict('filter', filterVerdictOpts) }, 999999);
      if (output.length > 50000) {
        filterVerdictOpts.outputTruncated = true;
        return safeStringify({ tree: matches[0] || null, totalNodes: totalNodes, rootsSeeded: allRoots.length, truncated: true, verdict: buildVerdict('filter', filterVerdictOpts) });
      }
      return output;
    }

    // Unfiltered: walk EVERY renderer's root, not just the first renderer's
    // first root. findActiveRenderer() typically returns the LogBox shell on
    // Bridgeless + Reanimated apps, so the prior single-root walk returned the
    // shell instead of the app tree. Mirror the filtered branch's
    // findAllRootFibers() seeding (B143/B145); empty roots (e.g. LogBox) walk to
    // null and drop out, so the usual result is just the app tree.
    var allRootsU = findAllRootFibers();
    var trees = [];
    for (var ri = 0; ri < allRootsU.length; ri++) {
      var sub = walkSubtree(allRootsU[ri].fiber, 0, maxDepth, visited);
      if (sub) trees.push(sub);
    }
    var fullVerdictOpts = { rootsSeeded: allRootsU.length, scannedNodes: totalNodes };
    var tree = trees.length === 1 ? trees[0] : (trees.length === 0 ? null : { _wrapper: true, children: trees });
    var output = safeStringify({ tree: tree, totalNodes: totalNodes, rootsSeeded: allRootsU.length, verdict: buildVerdict('full', fullVerdictOpts) }, 999999);
    if (output.length > 50000) {
      fullVerdictOpts.failed = true;
      fullVerdictOpts.outputTruncated = true;
      return safeStringify({ error: 'Tree too large (' + output.length + ' chars). Use a filter parameter to scope the query.', verdict: buildVerdict('full', fullVerdictOpts) });
    }
    return output;
`;

// Version 126: the root scan and the capture's JSON run from the typed modules.
export const SCAN_DECLARATIONS = [
  'MAX_RENDERER_IDS',
  'MAX_REGISTERED_RENDERER_IDS',
  'EARLY_EXIT_EMPTY_STREAK',
  'lastRootScan',
  'scanError',
  'rootScanCoverage',
  'getRegisteredRendererIds',
  'findActiveRenderer',
  'iterateAllRoots',
  'forEachRootFiber',
  'findAllRootFibers',
  'extractFiberFromInstance',
  'evidenceJson',
];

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
    ...UNREACHED_DECLARATIONS.map((name) => ({ name })),
    ...SCAN_DECLARATIONS.map((name) => ({ name })),
  ],
  replacements: [
    { from: '__HELPERS_VERSION__ = 107;', to: '__HELPERS_VERSION__ = 126;', count: 1 },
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
    // Version 114: a check for absent words compares them inside the app and answers only codes.
    {
      from: '  function beginQaCapture(typography) {\n',
      to: '  function beginQaCapture(typography, absent) {\n',
      count: 1,
    },
    {
      from: 'inputs, typography === true);\n',
      to: 'inputs, typography === true, absent);\n',
      count: 1,
    },
    {
      from: '  function createTypographyCapture(start, privateInputs, measureTypography) {\n',
      to: '  function createTypographyCapture(start, privateInputs, measureTypography, asked) {\n',
      count: 1,
    },
    {
      from: '    var textVisits = 0;\n',
      to: '    var textVisits = 0;\n' + '    var plain, flat, own, read = [];\n',
      count: 1,
    },
    {
      from: '    function textStyle(props, inherited) {\n',
      to: '    function textStyle(props, inherited) {\n' + '      if (plain) return inherited;\n',
      count: 1,
    },
    // A transform moves a text and cannot change its words, so the retry for them reads past it.
    {
      from: '        || (flattened.transform != null && (!Array.isArray(flattened.transform) || flattened.transform.length !== 0))) return null;\n',
      to: '        || (!own && flattened.transform != null && (!Array.isArray(flattened.transform) || flattened.transform.length !== 0))) return null;\n',
      count: 1,
    },
    {
      from:
        '    function blockText(owner) {\n' +
        "      if (owner.animated) return { kind: 'unsupported' };\n",
      to:
        '    // With `own` set, only an animation of the text itself counts: on it, or on a wrapper up to the view around it.\n' +
        '    function moves(record) {\n' +
        "      for (var f = record.fiber; own && f && (f === record.fiber || !isHostFiber(f) || f.type === 'RCTText'); f = f.return) if (animatedTypographyOwner(f) || ownData(f.memoizedProps, 'animatedProps') != null) return true;\n" +
        '      return !own && record.animated;\n' +
        '    }\n' +
        '\n' +
        '    function blockText(owner, all) {\n' +
        "      var unread = { kind: 'unsupported' };\n" +
        '      if (!plain && moves(owner)) return unread;\n',
      count: 1,
    },
    {
      from: "      if (!base) return { kind: 'unsupported' };\n",
      to: '      if (!base) return unread;\n',
      count: 1,
    },
    {
      from: "        if (++visits > 256 || ++textVisits > 5000 || Date.now() >= deadline) return { kind: 'unsupported' };\n",
      to: '        if (++visits > 256 || ++textVisits > 5000 || Date.now() >= deadline) return unread;\n',
      count: 1,
    },
    {
      from: "        if (!record || record.animated || seen.has(entry.fiber) || record.rootIndex !== owner.rootIndex) return { kind: 'unsupported' };\n",
      to: '        if (!record || !plain && moves(record) || seen.has(entry.fiber) || record.rootIndex !== owner.rootIndex) return unread;\n',
      count: 1,
    },
    {
      from: "          if (typeof record.props !== 'string' || record.child) return { kind: 'unsupported' };\n",
      to: "          if (typeof record.props !== 'string' || record.child) return unread;\n",
      count: 1,
    },
    {
      from: " return { kind: 'unsupported' };\n" + '          if (record.props.length) {\n',
      to: ' return unread;\n' + '          if (record.props.length) {\n',
      count: 1,
    },
    {
      from: "              if (runs.length >= 128) return { kind: 'unsupported' };\n",
      to: '              if (runs.length >= 128) return unread;\n',
      count: 1,
    },
    {
      from: "            if (record.hostType !== 'RCTVirtualText') return { kind: 'unsupported' };\n",
      to: "            if (record.hostType !== 'RCTVirtualText' && !all) return unread;\n",
      count: 1,
    },
    {
      from: "            if (!style || style.allowFontScaling !== base.allowFontScaling || style.maxFontSizeMultiplier !== base.maxFontSizeMultiplier) return { kind: 'unsupported' };\n",
      to: '            if (!style || style.allowFontScaling !== base.allowFontScaling || style.maxFontSizeMultiplier !== base.maxFontSizeMultiplier) return unread;\n',
      count: 1,
    },
    {
      from: "          } else if (record.tag === 4 || (record.tag === 22 && record.fiber.memoizedState != null)) return { kind: 'unsupported' };\n",
      to: '          } else if (record.tag === 4 || (record.tag === 22 && record.fiber.memoizedState != null)) return unread;\n',
      count: 1,
    },
    {
      from: '    function findRendererExport() {\n',
      to:
        '    // Whether texts may show the words together: the end of one, whole ones, then the start of another.\n' +
        '    function spread(apart) {\n' +
        "      var bare = function(t) { return t.replace(asked.unseen, '').replace(/\\s+/g, ''); };\n" +
        '      var words = bare(asked.words), ends = [];\n' +
        "      var parts = apart.concat(hostRecords.map(function(r) { return r.node.text; })).map(function(t) { return bare(t.content || ''); }).filter(Boolean);\n" +
        '      // Out of time, the split is not ruled out: both scans then answer that a part matches.\n' +
        '      for (var at = 1; at < words.length; at++)\n' +
        '        if (parts.some(function(p) { return Date.now() >= deadline || p.endsWith(words.slice(0, at)) || ends.some(function(f) { return words.slice(f, at) === p; }); })) ends.push(at);\n' +
        '      return parts.some(function(p) { return Date.now() >= deadline || ends.some(function(at) { return p.startsWith(words.slice(at)); }); });\n' +
        '    }\n' +
        '\n' +
        '    // Only a code leaves.\n' +
        '    function compare(record, index) {\n' +
        '      var host = this[index], said = record.hostType, fiber = record.fiber, paths = asked.own, control, plainView, grouped, path = {};\n' +
        "      host.words = 'unread';\n" +
        '      var apart;\n' +
        '      try {\n' +
        '        if (!host.hidden && asked.over.test(asked.front.map(ownData.bind(null, record.props)))) return;\n' +
        '        var inSight = !(host.hidden || record.flat || flat && asked.kinds.test(said));\n' +
        '        if (inSight && /^u.*TT/.test(record.node.text.kind + said)) for (var at = index, r; r = hostRecords[at]; at = r.node.parentHostIndex) if (path[at] = 1, this[at].capabilities.press) control = r;\n' +
        '        // An animated view around a text, such as an animated scroll view, moves it and cannot change its words.\n' +
        '        if ((inSight || host.hidden) && flat && asked.join && record.animated && /^u.*TT/.test(record.node.text.kind + said)) {\n' +
        '          plain = false;\n' +
        '          own = 1;\n' +
        '          totalChars = 0;\n' +
        '          try { apart = blockText(record); } catch (_) {}\n' +
        '          own = 0;\n' +
        "          if (apart && apart.kind === 'block') plainView = inSight && !control; else apart = null;\n" +
        '        }\n' +
        '        // iOS folds a field inside an accessible view into that view, so only the app can say the field is empty.\n' +
        "        if (inSight && !record.child && asked.field.test(said)) for (var at = record.node.parentHostIndex, r; r = hostRecords[at]; at = r.node.parentHostIndex) if (r.node.accessibility && r.node.accessibility.accessible === 'true') grouped = 1;\n" +
        '        if (inSight && !apart && !control && !grouped && !(plainView = flat && asked.shown.test(record.node.text.kind + said))) return delete host.words;\n' +
        '        do {\n' +
        '          paths.forEach(function(path) {\n' +
        '            var v = path.reduce(ownData, fiber.memoizedProps);\n' +
        "            said += '\\n' + JSON.stringify(Object(v) === v ? [ownData(v, 'length')] : v);\n" +
        '          });\n' +
        '          paths = asked.wrap;\n' +
        "        } while ((fiber = fiber.return) && (!isHostFiber(fiber) || fiber.type === 'RCTText'));\n" +
        '        plain = true;\n' +
        '        totalChars = 0;\n' +
        '        var text = (control ? (control.all = control.all || blockText(control, 1)).content : apart ? apart.content\n' +
        "          : /^i|^u.*TT/.test(record.node.text.kind + said) ? blockText(record).content : '').replace(asked.unseen, '');\n" +
        "        host.words = asked.match.test(said.replace(asked.unseen, '')) || text.indexOf(asked.words) !== -1 ? 'match'\n" +
        "          : asked.unread.test(said + '\\n' + text.toLowerCase().toUpperCase().normalize('NFD').replace(/[\\u0300-\\u036f\\s]/g, '')) ? 'unread' : 'clear';\n" +
        "        // Behind a window, 'clear' on a shown text React does not hold as plain says the app read that text's own content.\n" +
        '        if (apart) read.push({ content: apart.content, host: host });\n' +
        '        // A window in front, as the evidence reads one: shown, not around this text, and a closed sheet holds no view.\n' +
        "        else if (flat && asked.join && !host.hidden && !record.flat && /^u.*TT/.test(record.node.text.kind + said) && host.words === 'clear' && (!control || hostRecords.some(function(r, at) {\n" +
        "          return !path[at] && !this[at].hidden && asked.windows.test(r.hostType) && (r.hostType !== 'TrueSheetView' || hostRecords.some(function(c) { return c.node.parentHostIndex === at; }));\n" +
        '        }, this))) delete host.words;\n' +
        '      } catch (_) {}\n' +
        "      // A plain view is asked about only for a code: what the app could not read gets no answer, not 'unread'.\n" +
        "      if (plainView && host.words === 'unread') delete host.words;\n" +
        '    }\n' +
        '\n' +
        '    function findRendererExport() {\n',
      count: 1,
    },
    {
      from:
        '          roots = [];\n' +
        '          tasks = [];\n' +
        '          if (privateInputs) capture.accepted',
      to:
        '          if (asked) hostRecords.forEach(compare, out.hostEvidence.hosts);\n' +
        '          // QaReN cannot join a text it has no content of to the others, so the app does it once.\n' +
        "          if (read.length && spread(read)) read.forEach(function(t) { if (t.host.words === 'clear') delete t.host.words; });\n" +
        '          roots = [];\n' +
        '          tasks = [];\n' +
        '          if (privateInputs) capture.accepted',
      count: 1,
    },
    // Version 119: the app takes a view with a testID and no size as measured. Version 124: a text without a size too.
    {
      from: '              if (measured.requiredMeasurement && (width === 0 || height === 0)) evidence.complete = false;\n',
      to: "              if ((measured.flat = measured.requiredMeasurement && !(width && height)) && measured.hostType !== 'RCTText') flat = 1;\n",
      count: 1,
    },
    {
      from: '  }\n' + '\n' + '  var qaCaptureSlot = null;\n',
      to:
        '  }\n' +
        '\n' +
        "  // React Native's ScrollView takes the first touch while the keyboard is open, for everything it contains,\n" +
        "  // a Modal's content too, unless keyboardShouldPersistTaps keeps the keyboard.\n" +
        '  function qaScrollTakesFirstTouch(fiber) {\n' +
        "    var props = qaData(fiber, 'memoizedProps', true);\n" +
        "    var mode = qaData(props, 'keyboardShouldPersistTaps', true);\n" +
        "    return typeof qaData(props, 'onScrollShouldSetResponder', true) === 'function'\n" +
        "      && qaData(props, 'disableScrollViewPanResponder', true) !== true && (!mode || mode === 'never');\n" +
        '  }\n' +
        '\n' +
        '  // Only a JavaScript press can lose its touch: a gesture-handler button presses natively.\n' +
        '  function qaFirstTouch(fiber, press) {\n' +
        '    try {\n' +
        '      for (var f = fiber, depth = 0; press && f && depth < 32; depth++, f = f.child) {\n' +
        "        if (isHostFiber(f)) return String(qaHostType(f)).indexOf('RNGestureHandler') === 0 ? 'unknown' : 'scroll-view';\n" +
        '      }\n' +
        '    } catch (_) {}\n' +
        "    return 'unknown';\n" +
        '  }\n' +
        '\n' +
        '  var qaCaptureSlot = null;\n',
      count: 1,
    },
    {
      from: '        var itid = iprops.testID || iprops.nativeID;\n',
      to:
        '        var firstTouch = iframe.firstTouch;\n' +
        '        var childFirstTouch = firstTouch;\n' +
        "        if (privateCapture && firstTouch !== 'scroll-view' && isHostFiber(ifiber)) {\n" +
        "          try { if (qaScrollTakesFirstTouch(ifiber)) childFirstTouch = 'scroll-view'; }\n" +
        "          catch (_) { childFirstTouch = 'unknown'; }\n" +
        '        }\n' +
        '        var itid = iprops.testID || iprops.nativeID;\n',
      count: 1,
    },
    {
      from: '          if (iprops.testID) entry.testID = iprops.testID;\n',
      to:
        "          if (firstTouch) entry.firstTouch = firstTouch === 'unknown' ? firstTouch : qaFirstTouch(ifiber, entry.capabilities.press);\n" +
        '          if (iprops.testID) entry.testID = iprops.testID;\n',
      count: 1,
    },
    {
      from: '            if (hostIndex !== null && forwarded.hostIndex === undefined && !beyondPortal.has(forwarded)) forwarded.hostIndex = hostIndex;\n',
      to:
        "            if (entry.firstTouch && forwarded.firstTouch !== 'scroll-view') forwarded.firstTouch = entry.firstTouch;\n" +
        '            if (hostIndex !== null && forwarded.hostIndex === undefined && !beyondPortal.has(forwarded)) forwarded.hostIndex = hostIndex;\n',
      count: 1,
    },
    {
      from: '          iQueue.push({ fiber: ich, forwarded: nextForwarded, wrapperCandidate: wrapperCandidate, inputAncestors: inputAncestors, parentFiber: ifiber, parentHostIndex: parentHostIndex, textOwnerHostIndex: textOwnerHostIndex, portalCut: ifiber.tag === 4 ? inputAncestors.length : iframe.portalCut, rootIndex: iframe.rootIndex, animatedTypography: typographyRecord && typographyRecord.animated, hidden: hidden, orderPath: childOrderBase ? childOrderBase.concat([childOrdinal++]) : null });\n',
      to: '          iQueue.push({ fiber: ich, forwarded: nextForwarded, wrapperCandidate: wrapperCandidate, inputAncestors: inputAncestors, parentFiber: ifiber, parentHostIndex: parentHostIndex, textOwnerHostIndex: textOwnerHostIndex, portalCut: ifiber.tag === 4 ? inputAncestors.length : iframe.portalCut, rootIndex: iframe.rootIndex, animatedTypography: typographyRecord && typographyRecord.animated, hidden: hidden, firstTouch: childFirstTouch, orderPath: childOrderBase ? childOrderBase.concat([childOrdinal++]) : null });\n',
      count: 1,
    },
    // Version 117: a host says when it cuts off what it holds at its own frame.
    {
      from: '          if (touchKnown && touch.draw.ownLayer) host.ownLayer = true;\n',
      to:
        '          if (touchKnown && touch.draw.ownLayer) host.ownLayer = true;\n' +
        '          if (touchKnown && touch.draw.clips) host.clips = true;\n',
      count: 1,
    },
    // Version 124: a host says when it is faded out, or when Reanimated may have faded it.
    {
      from: '          if (touchKnown && touch.draw.clips) host.clips = true;\n',
      to:
        '          if (touchKnown && touch.draw.clips) host.clips = true;\n' +
        '          var fade = fadeBudget && touchKnown && qaFade(fiber, fadeBudget);\n' +
        '          if (fade) host.fade = fade;\n',
      count: 1,
    },
    {
      from: '      var iStart = Date.now();\n',
      to:
        '      var iStart = Date.now();\n' +
        '      var fadeBudget = opts.typographyEvidence === true && typography ? { visits: 16384, until: typography.deadline } : null;\n',
      count: 1,
    },
    // Version 118: the code only the unreached entry points ran.
    { from: GET_TREE_FILTER_AND_FULL_BRANCHES, to: '', count: 1 },
    {
      from: '    var filter = opts.filter || opts.testID || opts.type || null;\n',
      to: '',
      count: 1,
    },
    {
      from: '    var visited = new WeakSet();\n    var totalNodes = 0;\n\n    // Records the first fixed site',
      to: '    // Records the first fixed site',
      count: 1,
    },
    {
      from: 'cap leaves the queue non-empty). Mirrors the filter branch\'s truncated\n      // flag — a clean-looking partial list would mislead the agent into\n      // "nothing more to tap here."\n',
      to: 'cap leaves the queue non-empty): a clean-looking partial list would\n      // mislead the agent into "nothing more to tap here."\n',
      count: 1,
    },
    {
      from: '  // NOT here. Kept deliberately separate from norm() (line ~1114) which DOES\n  // lowercase for the legacy interact() label tiers.\n',
      to: '  // NOT here.\n',
      count: 1,
    },
    {
      from: '  // ── Task 4: accessible-name computation (port of RNTL accessibility.ts:152-318) ──\n  // Whitespace normalizer that preserves case (distinct from norm() at the\n  // interact() tier matcher which lowercases). Trim + collapse ws runs to one.\n',
      to: '  // Whitespace normalizer that preserves case. Trim + collapse ws runs to one.\n',
      count: 1,
    },
    {
      from: "keep the deepest (press's match-deepest-only rule).\n",
      to: 'keep the deepest.\n',
      count: 1,
    },
    ...UNREACHED_KEYS.map((name) => ({ from: `    ${name}: ${name},\n`, to: '', count: 1 })),
    {
      from: '    __role: __role,\n    isTestIdFrontmost: isTestIdFrontmost\n',
      to: '    __role: __role\n',
      count: 1,
    },
    // After every other replacement, so it also reaches reads that an earlier one added.
    { from: 'lastRootScan.', to: 'scanState.scan.', count: 3 },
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
