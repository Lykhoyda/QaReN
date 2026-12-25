// The in-app half of request faults, evaluated in the app's JavaScript runtime through the debugger.
// ES5 only: it runs inside the already-bundled Hermes runtime, like the other injected scripts.
//
// One state object per runtime, __QAREN_REQUEST_FAULTS__, owned by one run (owner). It wraps the global
// fetch and XMLHttpRequest.prototype.open/send once. A request is decided once: depth counts the synchronous
// part of a call our wrapper shaped or made from what it read, or passes to Expo's fetch, and any wrapper of
// ours, or XMLHttpRequest.send, seen inside it passes through. A call no rule shapes goes on to React Native's
// fetch with no depth raised, and its send is decided at the XMLHttpRequest layer.
// Rules apply only while the lease holds, so a run that ends without reaching the app stops shaping on
// its own once the lease runs out.
export const REQUEST_FAULT_GLOBAL = '__QAREN_REQUEST_FAULTS__';

const INSTALL = `function (owner, needs) {
  var G = globalThis;
  var S = G.${REQUEST_FAULT_GLOBAL};
  // True when this runtime held none of this owner's rules: a first install, a restarted runtime or a
  // takeover. The session then sets its unspent rules again, or stops the walk when one was a "next" rule.
  var fresh = false;
  // Decided before anything changes, so a refused install leaves an earlier run its hooks and held requests.
  if (S && S.v === 1 && !needs.every(function (need) { return able(need, false); })) return { state: 'unsupported' };
  if (!S || S.v !== 1) {
    S = { v: 1, owner: null, rules: [], leaseUntil: 0, lapsed: false, unknownFetch: null, unknownWhy: null, unavailable: null, pending: [], depth: 0, seq: 0, orig: {}, wrap: {} };
    G.${REQUEST_FAULT_GLOBAL} = S;
    fresh = true;
  }
  function releaseAll() {
    var pending = S.pending;
    S.pending = [];
    for (var i = 0; i < pending.length; i++) {
      try { pending[i].release(); } catch (e) {}
    }
  }
  S.caps = S.caps || {};
  // Whether the hooks now in place can do what a rule needs. A hook an earlier QaReN left in the app stays there
  // and would fail a late request at once, so only the hook itself, marked where it was made, counts. all: a
  // transport without a hook of ours fails too; before an install it does not, as the install then hooks it.
  function able(need, all) {
    var X = G.XMLHttpRequest;
    var hooks = { fetch: G.fetch, send: X && X.prototype && X.prototype.send };
    for (var name in hooks) {
      var hook = hooks[name];
      if (typeof hook !== 'function' || (!all && hook !== S.wrap[name])) continue;
      var cap = S.caps && S.caps[name];
      if (!cap || cap.hook !== hook || cap[need] !== true) return false;
    }
    return true;
  }
  // Records the first rule the app could not carry out, until finish; the run stops on it.
  function unavailable(key, reason) {
    if (!S.unavailable) S.unavailable = { key: key, reason: reason };
  }
  // Holds a late failure until ms after since, then delivers it. It never sends the request: a finish, a takeover
  // or a lease that ran out ends it as an abort instead. The timer wakes no later than the lease can end.
  function hold(key, since, ms, current, deliver, cancel) {
    var owner = S.owner;
    var entry = { key: key, current: current, release: function () { drop(entry); cancel(); } };
    function wait() {
      var left = Math.min(ms - (elapsedNow() - since), S.leaseUntil - Date.now());
      entry.timer = setTimeout(wake, Math.max(0, Math.ceil(left)));
    }
    function wake() {
      if (S.owner !== owner || !current()) return entry.release();
      if (!(Date.now() < S.leaseUntil)) {
        lapsed();
        return entry.release();
      }
      if (elapsedNow() - since < ms) return wait();
      drop(entry);
      deliver();
    }
    S.pending.push(entry);
    wait();
    return entry;
  }
  // The first late failure still waiting for a request the app has not ended itself.
  function waiting() {
    for (var i = 0; i < S.pending.length; i++) if (S.pending[i].current && S.pending[i].current()) return S.pending[i];
    return null;
  }
  function drop(entry) {
    clearTimeout(entry.timer);
    for (var i = 0; i < S.pending.length; i++) {
      if (S.pending[i] === entry) { S.pending.splice(i, 1); return; }
    }
  }
  // The earliest rule a request matches, still unspent, while the lease holds. Making or copying the request
  // runs app code, which can abort it, run past the lease or start another matching request that spends this
  // rule, so a request picks again from the values its match read once that code has run, and only the rule
  // picked then is spent: the earliest rule still eligible, or none, and the request goes on unshaped. Once a
  // request went through a fetch that cannot be identified, nothing more is shaped or spent, as the run stops;
  // a rule a later request matches is recorded beside it, since that request too went out without its fault.
  function pick(method, url) {
    if (S.unavailable) return null;
    if (!S.unknownFetch) return candidate(method, url);
    var missed = candidate(method, url);
    if (missed) unknownFetch([missed]);
    return null;
  }
  function candidate(method, url) {
    if (!(Date.now() < S.leaseUntil)) return null;
    for (var i = 0; i < S.rules.length; i++) {
      var rule = S.rules[i];
      if (rule.remaining === 0) continue;
      if (rule.method && rule.method !== method) continue;
      if (url.indexOf(rule.match) < 0) continue;
      return rule;
    }
    return null;
  }
  // Records each rule a request matched, or may have matched, that went out unshaped because how the app's fetch
  // sends it cannot be known: why is 'fetch' when the fetch cannot be identified, 'options' when React Native's
  // fetch got a call whose URL, method or signal is not plain data. The first why stays, as the run stops there.
  function unknownFetch(rules, why) {
    if (!S.unknownFetch) S.unknownFetch = [];
    if (!S.unknownWhy && why) S.unknownWhy = why;
    for (var i = 0; i < rules.length; i++) {
      if (S.unknownFetch.indexOf(rules[i].key) < 0) S.unknownFetch.push(rules[i].key);
    }
  }
  function live() {
    var out = [];
    if (!(Date.now() < S.leaseUntil)) return out;
    for (var i = 0; i < S.rules.length; i++) if (S.rules[i].remaining !== 0) out.push(S.rules[i]);
    return out;
  }
  // A field's value when it is a plain data field, own or inherited, found through property descriptors, so no
  // getter or conversion runs. Undefined when there is none; NOT_PLAIN when a getter stands there, the lookup
  // throws, or it passes PLAIN_DEPTH objects: a Proxy's own traps still run here, and one can make the chain
  // endless.
  var NOT_PLAIN = {};
  var PLAIN_DEPTH = 32;
  function plainField(object, key) {
    try {
      for (var at = object, seen = 0; at; at = Object.getPrototypeOf(at)) {
        if (++seen > PLAIN_DEPTH) return NOT_PLAIN;
        var field = Object.getOwnPropertyDescriptor(at, key);
        if (field) return 'value' in field ? field.value : NOT_PLAIN;
      }
      return undefined;
    } catch (e) { return NOT_PLAIN; }
  }
  // The URL text and method of a call to a fetch that cannot be identified, each null when finding it would
  // run the app's code or depend on how that fetch reads it.
  function plainCall(input, init) {
    var url = null;
    var method;
    if (input !== null && (typeof input === 'object' || typeof input === 'function')) {
      var given = plainField(input, 'url');
      if (typeof given === 'string') url = given;
      method = plainField(input, 'method');
    } else url = String(input);
    if (init !== undefined && init !== null) {
      var own = typeof init === 'object' || typeof init === 'function' ? plainField(init, 'method') : NOT_PLAIN;
      if (own !== undefined) method = own;
    }
    if (method === undefined) method = 'GET';
    return { url: url, method: typeof method === 'string' && method !== '' ? method.toUpperCase() : null };
  }
  // The rules such a call matches, or may match: the one rule it takes when both its URL and method are known,
  // else every live rule the known one does not rule out.
  function possible(call) {
    if (call.url !== null && call.method !== null) {
      var hit = candidate(call.method, call.url);
      return hit ? [hit] : [];
    }
    var rules = live();
    var out = [];
    for (var i = 0; i < rules.length; i++) {
      if (call.method !== null && rules[i].method && rules[i].method !== call.method) continue;
      if (call.url !== null && call.url.indexOf(rules[i].match) < 0) continue;
      out.push(rules[i]);
    }
    return out;
  }
  function spend(rule) {
    rule.matched++;
    if (rule.remaining !== null) rule.remaining--;
    if (rule.remaining === 0) forget(rule);
  }
  // A fixture's text leaves with the last request that needs it: a request already taken keeps its own reference
  // to the action. The rule stays for its count.
  function forget(rule) {
    if (rule.action.kind === 'fixture') rule.action = { kind: 'fixture', status: rule.action.status };
  }
  // React Native's LogBox bar lies over the bottom of the app, so a failure this run forces would hide the app's own
  // error view. The bar stays off while this run's rules are set. Full-screen errors do not read this setting.
  // S.bar: the module and what was counted behind the bar, only while this run holds the bar off.
  // S.held: what every answer reports until finish or a new owner, also once the bar is back.
  function logBoxData() {
    var modules = G.__r && typeof G.__r.getModules === 'function' ? G.__r.getModules() : null;
    if (!modules || typeof modules.values !== 'function') return null;
    var entries = modules.values();
    var match = null;
    for (var i = 0; i <= 20000; i++) {
      var entry = entries.next();
      if (entry.done) {
        var data = match && match.publicModule && match.publicModule.exports;
        return data && typeof data.setDisabled === 'function' && typeof data.isDisabled === 'function' &&
          typeof data.observe === 'function' ? data : null;
      }
      var mod = entry.value;
      if (mod && mod.isInitialized === true && typeof mod.verboseName === 'string' &&
          mod.verboseName.endsWith('/react-native/Libraries/LogBox/Data/LogBoxData.js')) {
        if (match !== null) return null;
        match = mod;
      }
    }
    return null;
  }
  // Numbers only: a message may hold the app's private text, so nothing but React Native's own fixed first words
  // is compared, and no message is kept or returned.
  // Counts into bar what the store gained since the last reading. Each message is counted against its own earlier
  // count, never against the store's total, so an app that clears its messages changes nothing already counted and
  // hides nothing that comes after.
  function countNew(bar) {
    // Counted only after the unsubscribe: observe subscribes before it calls back, so an observer that throws
    // would stay in the app and throw there at every later message.
    var seen = null;
    bar.data.observe(function (now) { seen = now; }).unsubscribe();
    seen.logs.forEach(function (log) {
      if (log.level !== 'error' && log.level !== 'warn') return;
      var text = log.message && log.message.content;
      var gained = log.count - (bar.counted.get(log) || 0);
      bar.counted.set(log, log.count);
      bar.logs += gained;
      if (typeof text === 'string' && text.indexOf('Uncaught (in promise') === 0) bar.rejections += gained;
    });
  }
  function readBar() {
    if (!S.bar) return;
    try { countNew(S.bar); } catch (e) {}
  }
  function hideBar() {
    if (typeof __DEV__ === 'undefined' || !__DEV__) return;
    if (S.held && S.held.state === 'unavailable') return;
    try {
      var data = S.logBox || (S.logBox = logBoxData());
      if (!data) throw new Error('no LogBox');
      if (!S.bar) {
        // The app's own choice, which must outlive the run. The next renewal asks again.
        if (data.isDisabled() === true) return;
        // Weak, so a message the app drops can leave its memory. What is stored already was not held back.
        var bar = { data: data, counted: new WeakMap(), logs: 0, rejections: 0 };
        countNew(bar);
        bar.logs = bar.rejections = 0;
        S.bar = bar;
        if (!S.held) S.held = { state: 'hidden', logs: 0, rejections: 0 };
      }
      if (data.isDisabled() !== true) data.setDisabled(true);
      if (data.isDisabled() !== true) throw new Error('still on');
    } catch (e) {
      showBar();
      S.held = { state: 'unavailable' };
    }
  }
  function showBar() {
    if (!S.bar) return;
    readBar();
    var bar = S.bar;
    S.bar = null;
    if (S.held && S.held.state === 'hidden') {
      S.held.logs += bar.logs;
      S.held.rejections += bar.rejections;
    }
    try { bar.data.setDisabled(false); } catch (e) {}
  }
  // Drops every fixture's text and puts the LogBox bar back once the lease ends, in case the run never reaches the
  // app again. The timer checks the owner, so one left by an earlier run cannot touch a later run's rules.
  function cleanUpAtExpiry() {
    var owner = S.owner;
    clearTimeout(S.expiry);
    S.expiry = null;
    if (!S.bar && !S.rules.some(function (rule) { return rule.action.text !== undefined; })) return;
    S.expiry = setTimeout(function () {
      if (S.owner !== owner) return;
      if (Date.now() < S.leaseUntil) return cleanUpAtExpiry();
      lapsed();
      S.rules.forEach(forget);
      showBar();
    }, Math.max(0, S.leaseUntil - Date.now()));
  }
  function through(self, fn, args) {
    S.depth++;
    try { return fn.apply(self, args); } finally { S.depth--; }
  }
  // A fetch that cannot be identified, called while the lease holds. An XMLHttpRequest it sends before it returns,
  // itself or through React Native's own fetch saved aside, is its own request rather than a known fetch's inner
  // one, so such a send that a rule matches stops the run too. A request it sends after it returns is an ordinary
  // one, and one through Expo's fetch saved aside goes straight to native code, unseen by either hook.
  // S.unknownDepth may be missing on a state an older runtime made.
  function throughUnknown(self, fn, args) {
    S.unknownDepth = (S.unknownDepth || 0) + 1;
    try { return through(self, fn, args); } finally { S.unknownDepth--; }
  }
  // The error React Native's fetch rejects an aborted request with.
  function abortError() {
    try { return new G.DOMException('Aborted', 'AbortError'); } catch (e) {}
    var error = new Error('Aborted');
    error.name = 'AbortError';
    return error;
  }
  // A held request is sent as the app made it, even when the app changes the objects it passed while the
  // request waits: fetch and XMLHttpRequest.send read them at the call, so the hold copies them then.
  var INIT_FIELDS = ['method', 'headers', 'body', 'signal', 'mode', 'credentials', 'cache', 'redirect',
    'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'priority', 'duplex', 'window'];
  // native: the body goes to React Native's own send, which reads each part with FormData.getParts.
  function copyBody(body, native) {
    if (!body || typeof body !== 'object') return body;
    var AB = G.ArrayBuffer;
    if (AB && body instanceof AB) return body.slice(0);
    if (AB && AB.isView && AB.isView(body)) {
      var bytes = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      return new body.constructor(bytes);
    }
    if (G.URLSearchParams && body instanceof G.URLSearchParams) return new G.URLSearchParams(body.toString());
    if (G.FormData && body instanceof G.FormData) {
      // React Native's send takes the parts from the form's getParts, called once, which reads each file's name
      // and type, converts the name and spreads the file. The copy calls it here, as the send would, so an error
      // ends the call now and the send takes only the parts it made, without the app's code running again.
      if (native) {
        var parts = Function.prototype.call.call(body.getParts, body);
        var copy = new G.FormData();
        copy.getParts = function () { return parts; };
        return copy;
      }
      // Other fetches read the entries in _parts; a file entry is a plain { uri, name, type } object.
      if (Array.isArray(body._parts)) {
        var form = new G.FormData();
        for (var i = 0; i < body._parts.length; i++) form.append(body._parts[i][0], copyPart(body._parts[i][1]));
        return form;
      }
    }
    return body;
  }
  function copyPart(value) {
    if (!value || typeof value !== 'object' || (G.Blob && value instanceof G.Blob)) return value;
    if (Array.isArray(value)) return value.slice();
    var part = {};
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i++) part[keys[i]] = value[keys[i]];
    // React Native names the file part from name and type read by name, even when they are not own fields.
    // The part may have a field of its own named hasOwnProperty, as any file entry may.
    var own = Object.prototype.hasOwnProperty;
    if (!own.call(part, 'name')) { var name = value.name; if (name !== undefined) part.name = name; }
    if (!own.call(part, 'type')) { var type = value.type; if (type !== undefined) part.type = type; }
    // React Native sends a part with headers of its own in place of the part's, so a part's headers that
    // cannot be copied are kept as they are rather than failing a call React Native would send.
    if (part.headers && typeof part.headers === 'object') { try { part.headers = copyHeaders(part.headers); } catch (e) {} }
    return part;
  }
  // The headers React Native's fetch sets as it sends, when the call has a header object of the app's own: that
  // object read again by own name as text, then the made Request's own headers under the names that read did not
  // set. Sent again as one record of text, a Request made from it sets these same headers, whatever the app's
  // object answers later. undefined when fetch sends the Request's headers alone; a null object throws here as it
  // does in fetch.
  var HEADER_NAME = new RegExp("[^a-z0-9#$%&'*+.^_\`|~!-]", 'i');
  function sentHeaders(made, headers) {
    if (typeof headers !== 'object' || (typeof G.Headers === 'function' && headers instanceof G.Headers)) return undefined;
    var names = Object.getOwnPropertyNames(headers);
    var sent = {};
    var set = [];
    for (var i = 0; i < names.length; i++) {
      // fetch refuses a name a header cannot have before it reads that header's value.
      if (names[i] === '' || HEADER_NAME.test(names[i])) throw new TypeError('Invalid character in header field name: "' + names[i] + '"');
      var value = headers[names[i]];
      define(sent, names[i], typeof value === 'string' ? value : String(value));
      set.push(names[i].toLowerCase());
    }
    var own = made && made.headers;
    if (own && typeof own.forEach === 'function') own.forEach(function (value, name) { if (set.indexOf(name) < 0) define(sent, name, value); });
    return sent;
  }
  function define(out, key, value) {
    Object.defineProperty(out, key, { value: value, enumerable: true, writable: true, configurable: true });
  }
  function copyHeaders(headers) {
    if (!headers || typeof headers !== 'object') return headers;
    if (typeof G.Headers === 'function') { try { return new G.Headers(headers); } catch (e) {} }
    if (Array.isArray(headers)) {
      var pairs = [];
      for (var i = 0; i < headers.length; i++) pairs.push(Array.isArray(headers[i]) ? headers[i].slice() : headers[i]);
      return pairs;
    }
    var out = {};
    for (var k in headers) out[k] = headers[k];
    return out;
  }
  // A getter that throws keeps throwing on the copy, for whatever reads it when the request goes out.
  function keep(out, from, key) {
    try { var value = from[key]; if (value !== undefined) out[key] = value; }
    catch (e) { Object.defineProperty(out, key, { enumerable: true, configurable: true, get: function () { throw e; } }); }
  }
  // The options a held fetch sends: the fields the match read as it read them, the rest read now, once.
  // heldCall then reads the header and body objects among them as React Native's fetch reads them.
  function heldOptions(init, read) {
    if (!init || typeof init !== 'object') return init;
    var options = {};
    for (var k in init) if (INIT_FIELDS.indexOf(k) < 0) keep(options, init, k);
    for (var i = 0; i < INIT_FIELDS.length; i++) {
      var field = INIT_FIELDS[i];
      if (Object.prototype.hasOwnProperty.call(read, field)) { if (read[field] !== undefined) options[field] = read[field]; }
      else keep(options, init, field);
    }
    return options;
  }
  // The options a shaped failure makes its Request from. The app's fetch reads each option once: the method and
  // signal are the ones the match read, and every other option is read from the app's own options, as their
  // own getters expect, only when the Request reads it.
  function requestOptions(init, method, signal) {
    if (!init || typeof init !== 'object') return init;
    var options = { method: method, signal: signal };
    for (var i = 0; i < INIT_FIELDS.length; i++) {
      if (INIT_FIELDS[i] !== 'method' && INIT_FIELDS[i] !== 'signal') forward(options, init, INIT_FIELDS[i]);
    }
    return options;
  }
  // Expo's fetch reads each option once, at the call and in this order: from the options, else from a Request
  // or any object with a body. It takes React Native's hidden body from React Native's own Request.
  var EXPO_FIELDS = ['body', 'signal', 'redirect', 'method', 'credentials', 'headers'];
  function isRequestLike(input) {
    if (!input || typeof input !== 'object') return false;
    if ('body' in input || (typeof G.Request === 'function' && input instanceof G.Request)) return true;
    return typeof Symbol === 'function' && input[Symbol.toStringTag] === 'Request';
  }
  function expoBody(from) {
    if (from == null) return null;
    if (typeof G.Request === 'function' && from instanceof G.Request && '_bodyInit' in from) {
      return from._noBody !== true ? from._bodyInit : null;
    }
    return from.body;
  }
  // Expo's fetch reads header values at the call, before it checks the signal, into these pairs, and passes
  // pairs it is given on unread.
  function expoHeaders(headers) {
    if (Array.isArray(headers)) return headers;
    var pairs = [];
    if (typeof G.Headers === 'function' && headers instanceof G.Headers) {
      headers.forEach(function (value, key) { pairs.push([key, value]); });
      return pairs;
    }
    return Object.entries(headers);
  }
  // The request Expo's fetch would send for this call, resolved once: matching, a shaped failure, a hold and
  // a call passed on unshaped all use these values, so no getter of the app's runs twice or answers differently.
  function expoResolve(input, init) {
    var isRequest = isRequestLike(input);
    var resolved = { url: input, options: {} };
    if (isRequest) resolved.url = input.url;
    for (var i = 0; i < EXPO_FIELDS.length; i++) {
      var field = EXPO_FIELDS[i];
      var value = init != null ? (field === 'body' ? expoBody(init) : init[field]) : undefined;
      if (value == null && isRequest) value = field === 'body' ? expoBody(input) : input[field];
      if (value == null) continue;
      resolved.options[field] = field === 'headers' ? expoHeaders(value) : value;
    }
    return resolved;
  }
  // Header pairs copied, repeats included, as Expo's fetch passes them on.
  function copyPairs(pairs) {
    var copy = [];
    for (var i = 0; i < pairs.length; i++) copy.push(Array.isArray(pairs[i]) ? pairs[i].slice() : pairs[i]);
    return copy;
  }
  // A held call to Expo's fetch sends the resolved request with its body and headers copied, to the URL text the
  // match read, so it never reads, converts or uses up the app's Request or URL again. Making a Request instead would take an empty-string body from it and
  // use it up, and React Native's Request keeps no redirect.
  function expoHeld(resolved, url) {
    var options = {};
    for (var k in resolved.options) options[k] = resolved.options[k];
    try { if (options.headers !== undefined) options.headers = copyPairs(options.headers); } catch (e) {}
    try { if (options.body !== undefined) options.body = copyBody(options.body); } catch (e) {}
    return [url, options];
  }
  // A signal that has aborted, for Expo's fetch to end a call with its own error: Expo's fetch checks it
  // before it sends, so the call never reaches the network. An abort event alone does not mark the app's
  // signal aborted, so it is never the one passed.
  function abortedSignal() {
    try {
      var controller = new G.AbortController();
      controller.abort();
      var signal = controller.signal;
      if (signal && signal.aborted === true) return signal;
    } catch (e) {}
    return null;
  }
  function forward(options, init, field) {
    Object.defineProperty(options, field, { enumerable: true, get: function () { return init[field]; } });
  }
  // Elapsed time for a held request's timeout: the wall clock can be set back while a request waits, and a
  // deadline measured on it could then send a request whose time ran out.
  function elapsedNow() {
    var P = G.performance;
    return P && typeof P.now === 'function' ? P.now() : Date.now();
  }
  // A held React Native fetch: what React Native's fetch reads at the call, read once each and in its order, so a
  // read that fails ends the call with the error the call would end with, and the hold sends what was read.
  // 1. The Request, made from the call as fetch makes it: a used Request, a header value it cannot read or a body
  //    on a GET is refused here as fetch refuses it. A Request given as input is used up as fetch uses it up;
  //    React Native's Request is known by what it is, never by its clone, which its fetch never reads.
  // 2. The headers: the Request's own, as it read them, and any other header object of the app's own read again by
  //    name as fetch reads it to set each header, so the hold sends those values under those names.
  // 3. The body's parts, read as the request's send reads them. Only a copy that cannot be made into a Request
  //    leaves the Request made from the original.
  // Any other object, such as a URL, is sent as the URL text the match read.
  function heldCall(input, options, url) {
    var opts = options && typeof options === 'object' ? options : undefined;
    var native = typeof G.Request === 'function';
    var request = native && !!input && typeof input === 'object' && input instanceof G.Request;
    var made = native ? new G.Request(request ? input : typeof input === 'string' ? input : url, opts) : null;
    var held = request ? made : !input || typeof input !== 'object' ? input : typeof input.clone !== 'function' ? url : null;
    if (held === null) { try { held = input.clone(); } catch (e) { held = input; } }
    // fetch checks the abort after making the Request; the caller ends an aborted call before anything else.
    if (made && made.signal && made.signal.aborted) return [held, opts];
    var headers = opts && opts.headers;
    var sent = opts ? sentHeaders(made, headers) : undefined;
    if (sent !== undefined) opts.headers = sent;
    else if (opts && typeof G.Headers === 'function' && headers instanceof G.Headers) opts.headers = new G.Headers(made ? made.headers : headers);
    if (request) {
      var body = made._bodyInit;
      if (body && typeof body === 'object') {
        var copy = copyBody(body, true);
        if (opts && opts.body === body) opts.body = copy;
        try { held = new G.Request(made, { body: copy }); } catch (e) {}
      }
    } else if (opts && opts.body !== undefined) opts.body = copyBody(opts.body, true);
    return [held, opts];
  }
  function counts() {
    var out = [];
    for (var i = 0; i < S.rules.length; i++) {
      out.push({ key: S.rules[i].key, matched: S.rules[i].matched, remaining: S.rules[i].remaining });
    }
    return out;
  }
  function xhrCanFail() {
    var X = G.XMLHttpRequest;
    var P = X && X.prototype;
    return !!P && typeof P.__didCreateRequest === 'function' &&
      typeof P.__didReceiveResponse === 'function' && typeof P.__didReceiveData === 'function' &&
      typeof P.__didCompleteResponse === 'function';
  }
  // Whether this request has each named hook of React Native's as a function. The hooks end it without sending
  // it: a timeout or network error needs the two completion hooks, a status also the response and data hooks.
  // A hook the request cannot give, even by throwing, is missing.
  function hasHooks(xhr, names) {
    try {
      for (var i = 0; i < names.length; i++) if (typeof xhr[names[i]] !== 'function') return false;
      return true;
    } catch (e) { return false; }
  }
  var END_HOOKS = ['__didCreateRequest', '__didCompleteResponse'];
  var RESPONSE_HOOKS = ['__didReceiveResponse', '__didReceiveData'];
  // Which fetch the global one is, known only by its own mark, set on the function itself as a plain field:
  // Expo marks the fetch it installs as global, as it marks its other built-ins, and React Native's own fetch
  // carries whatwg-fetch's polyfill flag. A mark inherited or behind a getter does not count: an app's mock made
  // from either fetch carries it without behaving as that fetch. Any other function, such as an app's mock or
  // monitoring wrapper, may forward to either or answer a call itself, and nothing shows which: 'unknown'.
  var EXPO_MARK = typeof Symbol === 'function' ? Symbol['for']('expo.builtin') : null;
  function ownMark(fetch, key) {
    try {
      var field = Object.getOwnPropertyDescriptor(fetch, key);
      return !!field && 'value' in field && field.value === true;
    } catch (e) { return false; }
  }
  // A function carrying both marks is neither for certain.
  function fetchKind(fetch) {
    var expo = !!EXPO_MARK && ownMark(fetch, EXPO_MARK);
    var reactNative = ownMark(fetch, 'polyfill');
    if (expo === reactNative) return 'unknown';
    return expo ? 'expo' : 'react-native';
  }
  function wrapFetch() {
    var inner = G.fetch;
    if (typeof inner !== 'function' || inner === S.wrap.fetch) return;
    // Expo's fetch never makes a Request, so it may send the same Request again however often it is given; it
    // reads a call's body before its signal, and ends an aborted call with its own error. React Native's own
    // fetch makes a Request at every call and uses up a Request given to it. A fetch that cannot be identified
    // gets every call as the app made it, unread but for plain data fields, and a call a rule matches, or may
    // match when its method or URL is not plain data, stops the run rather than be shaped by a guess, since a
    // guess can fail or delay a request in a way the app's own fetch never would. That holds for a call the
    // app's fetch makes to the global fetch while it handles another, so it is checked before the shortcut
    // that lets a known fetch's own inner requests through. Once the lease ends nothing is inspected, so a
    // call goes on as it would with no rule.
    var kind = fetchKind(inner);
    var expo = kind === 'expo';
    // A call no rule shapes goes on to React Native's fetch with no depth raised: app code React Native's fetch
    // runs while it reads the call, such as a getter, may start a request of its own, which a rule may still
    // match, and the call's own send is decided at the XMLHttpRequest layer from what React Native read, as any
    // send is. Only a request a rule shaped, or one made from what QaReN read, goes on with depth raised, so it
    // is not decided twice. Expo's fetch gets the values the match resolved and sends nothing through it.
    function passOn(self, args) {
      return expo ? through(self, inner, args) : inner.apply(self, args);
    }
    var wrapper = function (input, init) {
      var self = this;
      var args = arguments;
      if (!(Date.now() < S.leaseUntil)) return through(self, inner, args);
      if (kind === 'unknown') {
        var hits = possible(plainCall(input, init));
        if (hits.length > 0) unknownFetch(hits, 'fetch');
        return throughUnknown(self, inner, args);
      }
      if (S.depth > 0) return inner.apply(self, args);
      // React Native's fetch: the match reads the URL, method and signal only where they are plain data fields,
      // so no app code runs and React Native's own read sees the same values, and a request no rule shapes goes
      // on to the app's fetch exactly as the app made it. When one of them is not plain data, the URL is not
      // converted either, and when a rule matches the call, or may match it, the call goes on in the same way and
      // the run stops, rather than shape a request whose URL, method or signal React Native's fetch may read
      // differently. Expo's fetch: the match resolves the whole
      // request once, as Expo's fetch would, and every path sends those values, so a getter that answers
      // differently on a second read cannot change what is matched or sent. A getter that throws there is
      // Expo's own rejection.
      var url = '';
      var method = 'GET';
      var signal = null;
      var read = {};
      var taken = {};
      var resolved = null;
      // The URL text an object other than a Request converted to: the call goes on with it, so React Native's
      // fetch does not convert the object again and send to, or spend a rule on, another URL.
      var convertedUrl = null;
      try {
        if (expo) {
          resolved = expoResolve(input, init);
          url = String(resolved.url);
          method = resolved.options.method || 'GET';
          signal = resolved.options.signal || null;
        } else {
          var target = input && typeof input === 'object' ? input : null;
          if (target) taken.url = plainField(target, 'url');
          // A Request's own URL field, the empty text included, marks it as made already: it goes on as the object.
          var hasUrl = typeof taken.url === 'string';
          if (init && typeof init === 'object') { read.method = plainField(init, 'method'); read.signal = plainField(init, 'signal'); }
          if (target && !read.method) taken.method = plainField(target, 'method');
          if (target && !read.signal) taken.signal = plainField(target, 'signal');
          method = read.method || taken.method || 'GET';
          signal = read.signal || taken.signal || null;
          if (method === NOT_PLAIN || typeof method !== 'string') method = null;
          if (taken.url === NOT_PLAIN || method === null || signal === NOT_PLAIN) {
            // Only a URL text given as such is known here: converting an object runs the app's code.
            var known = typeof input === 'string' ? input : hasUrl ? taken.url : null;
            var maybe = possible({ url: known, method: method === null ? null : method.toUpperCase() });
            if (maybe.length > 0) unknownFetch(maybe, 'options');
            return passOn(self, args);
          }
          url = typeof input === 'string' ? input : hasUrl ? taken.url : String(input);
          if (typeof input !== 'string' && !hasUrl) convertedUrl = url;
        }
      } catch (e) {
        if (expo) return new Promise(function (resolve, reject) { reject(e); });
        return passOn(self, args);
      }
      var unshaped = expo ? [resolved.url, resolved.options] : args;
      if (convertedUrl !== null) {
        unshaped = Array.prototype.slice.call(args);
        unshaped[0] = convertedUrl;
      }
      if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) signal = null;
      // An aborted request ends as the app's own fetch ends it, not as a shaped failure.
      if (signal && signal.aborted) return passOn(self, unshaped);
      var key = String(method).toUpperCase();
      var rule = pick(key, url);
      if (!rule) return passOn(self, unshaped);
      var since = elapsedNow();
      // An aborted call ends with the fetch's own error, and sends nothing: React Native's rejects it with an
      // AbortError, and Expo's, given only a signal that has aborted, with its own error.
      function endAborted() {
        var ended = expo ? abortedSignal() : null;
        if (ended) return through(self, inner, [resolved.url, { signal: ended }]);
        return new Promise(function (resolve, reject) { reject(abortError()); });
      }
      // The app's fetch rejects a request aborted at the call, before or while it is made or copied below,
      // which runs app code such as a getter on the options: it is not shaped and spends no rule.
      if (signal && signal.aborted) return endAborted();
      // A shaped failure still makes the Request as React Native's fetch makes it at the call: that validates
      // the call and uses up a Request's body, so a retry with the same Request fails as after a real failure.
      // A call the app's fetch refuses there is the app's own error. A hold copies the call. Either can run app
      // code, so the rule is picked again after it; a rule of the other kind picked then makes what it needs
      // from what was made, never from the app's objects again, as a delay holds a copy of the made Request.
      var made = null;
      // The options a made Request goes on with: the headers fetch sets as it sends, when the call has them.
      var sends;
      var held = null;
      for (;;) {
        if (rule.action.kind === 'delay') {
          if (!held) {
            if (expo) held = expoHeld(resolved, url);
            else {
              try {
                if (made) held = heldCall(made, sends, url);
                else held = heldCall(input, heldOptions(init, read), url);
              } catch (e) { return new Promise(function (resolve, reject) { reject(e); }); }
            }
          }
        } else if (!made && !expo && typeof G.Request === 'function' && !(held && held[0] && typeof held[0] === 'object')) {
          // A held Request was made at the call already; a held URL text is made into a Request from the copies,
          // so the app's objects are neither read nor used up again. An object without a URL field of its own,
          // such as a URL, is made into a Request at the URL text the match read, not converted again.
          try {
            if (held) made = new G.Request(held[0], held[1]);
            else {
              made = new G.Request(input && typeof input === 'object' && hasUrl ? input : url, requestOptions(init, read.method, read.signal));
              // The headers fetch sets from the app's own header object as it sends go with the made Request.
              if (!(made.signal && made.signal.aborted) && init && typeof init === 'object') {
                var dispatched = sentHeaders(made, init.headers);
                if (dispatched !== undefined) sends = { headers: dispatched };
              }
            }
          } catch (e) { return new Promise(function (resolve, reject) { reject(e); }); }
        }
        if (signal && signal.aborted) return endAborted();
        var now = pick(key, url);
        // A call no rule is left for goes on as made.
        if (!now) {
          if (held) return through(self, inner, held);
          return made ? through(self, inner, sends ? [made, sends] : [made]) : passOn(self, unshaped);
        }
        if (now === rule) break;
        rule = now;
      }
      var action = rule.action;
      // An answer to HEAD has no body to give; the request ends here, unspent, rather than be sent.
      if (action.kind === 'fixture' && key === 'HEAD') {
        unavailable(rule.key, 'head');
        return new Promise(function (resolve, reject) { reject(new TypeError('Network request failed')); });
      }
      spend(rule);
      return new Promise(function (resolve, reject) {
        var timer;
        var gone = false;
        function settle(result) {
          if (gone) return;
          gone = true;
          clearTimeout(timer);
          drop(entry);
          if (signal) signal.removeEventListener('abort', aborted);
          try { result(); } catch (e) { reject(e); }
        }
        function pass() { settle(function () { resolve(through(self, inner, held)); }); }
        // The caller may since have replaced the signal on a reused init object, so an abort ends here and
        // never reaches the app's fetch, which could send the request under the new signal.
        function aborted() { settle(function () { resolve(endAborted()); }); }
        function fail() {
          settle(function () {
            if (action.kind === 'network-error') return reject(new TypeError('Network request failed'));
            try { resolve(new G.Response(action.kind === 'fixture' ? action.text : '{}', { status: action.status, headers: { 'Content-Type': 'application/json' } })); }
            catch (e) {
              if (action.afterMs || action.kind === 'fixture') unavailable(rule.key, 'response-failed');
              throw e;
            }
          });
        }
        var entry = { release: pass };
        if (action.afterMs) {
          entry = hold(rule.key, since, action.afterMs, function () { return !(signal && signal.aborted); }, fail, aborted);
        } else if (action.kind !== 'delay') {
          timer = setTimeout(fail, 0);
        } else {
          S.pending.push(entry);
          timer = setTimeout(pass, action.ms);
        }
        if (signal) signal.addEventListener('abort', aborted);
      });
    };
    S.orig.fetch = inner;
    S.wrap.fetch = wrapper;
    G.fetch = wrapper;
    S.caps.fetch = { hook: wrapper, lateFailure: true, requestFixture: true };
  }
  function wrapXhr() {
    var X = G.XMLHttpRequest;
    var P = X && X.prototype;
    if (!P || P.send === S.wrap.send) return;
    var open = P.open;
    var send = P.send;
    var openWrapper = function (method, url) {
      // abort() returns a React Native request to unsent and open() clears its aborted flag, so only an
      // open count tells a held send that its request was reopened. An open that throws reopened
      // nothing, so it keeps the earlier request's count and target.
      var before = [this.__qarenFaultOpened, this.__qarenFaultMethod, this.__qarenFaultUrl];
      this.__qarenFaultOpened = (before[0] || 0) + 1;
      this.__qarenFaultMethod = method;
      this.__qarenFaultUrl = url;
      try {
        return open.apply(this, arguments);
      } catch (e) {
        this.__qarenFaultOpened = before[0];
        this.__qarenFaultMethod = before[1];
        this.__qarenFaultUrl = before[2];
        throw e;
      }
    };
    // React Native's own open keeps the current method and URL as _method and _url. This hook's marks can be
    // stale: an earlier walk's hook leaves them on a request the app reuses, and an open made between walks
    // never updates them. They stand in only where React Native's fields are absent.
    function xhrCall(xhr) {
      var target = xhr._url != null ? xhr._url : xhr.__qarenFaultUrl;
      var method = xhr._method != null ? xhr._method : xhr.__qarenFaultMethod;
      return { method: String(method || 'GET').toUpperCase(), url: String(target || ''), target: target };
    }
    var sendWrapper = function () {
      var xhr = this;
      var args = arguments;
      // A send React Native refuses (not opened, already sent, or held below) is the app's own error to
      // raise. Decided before a rule is picked, it spends no rule and marks nothing sent.
      if (S.depth > 0) {
        if (S.unknownDepth > 0 && Date.now() < S.leaseUntil && xhr.readyState === 1 && xhr._sent !== true) {
          var made = xhrCall(xhr);
          var hit = candidate(made.method, made.url);
          if (hit) unknownFetch([hit], 'fetch');
        }
        return send.apply(xhr, args);
      }
      if (xhr.readyState !== 1 || xhr._sent === true) return through(xhr, send, args);
      var call = xhrCall(xhr);
      var key = call.method;
      var address = call.url;
      var target = call.target;
      var rule = pick(key, address);
      if (!rule) return through(xhr, send, args);
      var opened = xhr.__qarenFaultOpened;
      var current = function () { return xhr.__qarenFaultOpened === opened && xhr.readyState === 1 && !xhr._aborted; };
      // React Native's abort() completes only a sent request, firing abort and loadend; an opened, unsent one
      // ends silently. This send is marked sent before anything below can run app code: a second send on this
      // request is then refused as React Native refuses it, an abort ends it as one on the wire, and an abort and
      // reopen starts a request this send never touches. Only a send still current undoes its own mark.
      xhr._sent = true;
      // The hold counts against the request's own timeout, which React Native reads at send and starts only
      // inside its own send: a request whose timeout ends first times out unsent, and one sent after the hold
      // gets only the time left. Read here, once, before anything below can run app code.
      var asked;
      try { asked = Number(xhr.timeout); }
      // The app's send fails with this error, so it may send again; a reopen in the read already reset it.
      catch (e) {
        if (current()) xhr._sent = false;
        throw e;
      }
      var limit = asked > 0 ? asked : 0;
      var since = elapsedNow();
      var held = null;
      var ends = null;
      var responds = null;
      var textual = null;
      // The hooks run app code, which may abort or reopen the request between two of them.
      var ours = function () { return xhr.__qarenFaultOpened === opened && !xhr._aborted; };
      var complete = function (error, timedOut) {
        var id = 'qaren-request-fault-' + (++S.seq);
        xhr.__didCreateRequest(id);
        if (!error) {
          if (ours()) xhr.__didReceiveResponse(id, action.status, { 'Content-Type': 'application/json' }, target);
          if (ours() && readsText() && ours()) xhr.__didReceiveData(id, action.kind === 'fixture' ? action.text : '{}');
        }
        if (ours()) xhr.__didCompleteResponse(id, error, timedOut);
      };
      function readsText() {
        var type = xhr.responseType;
        return !type || type === 'text' || type === 'json';
      }
      var timeOut = function () { complete('The request timed out.', true); };
      // Ends a request its rule cannot be applied to, as an abort when it lacks the completion hooks.
      var endUnfit = function (canEnd) {
        if (!current()) return;
        if (canEnd) complete('Network request failed', false);
        else xhr.abort();
      };
      // As for fetch: the hooks a shaped request needs and the body copy a hold makes can run app code, which
      // may abort or reopen this request, or send another that spends this rule. A request no longer current
      // is left alone, as the app's new request; otherwise the rule is picked again and only the rule picked
      // then is spent, from the hooks and copy already read. Each hook is read only for a rule that needs it.
      for (;;) {
        if (!current()) return;
        var ready;
        if (rule.action.kind !== 'delay' || limit) {
          if (ends === null) ends = hasHooks(xhr, END_HOOKS);
          ready = ends;
          if (ready && rule.action.kind !== 'network-error' && rule.action.kind !== 'delay') {
            if (responds === null) responds = current() && hasHooks(xhr, RESPONSE_HOOKS);
            ready = responds;
          }
        } else {
          ready = true;
        }
        if (rule.action.kind === 'fixture' && textual === null) textual = current() && readsText();
        // Only this request's own completion hooks can end it at its deadline without sending it; a request
        // with a timeout and without them is not held.
        if (rule.action.kind === 'delay' && ready && !held && current()) {
          held = [];
          try {
            for (var i = 0; i < args.length; i++) held.push(i === 0 ? copyBody(args[0], true) : args[i]);
          } catch (e) {
            if (current()) xhr._sent = false;
            throw e;
          }
        }
        if (!current()) return;
        var now = pick(key, address);
        // A late failure or a fixture answer this request cannot take ends it here, unspent, rather than be sent.
        var fixture = rule.action.kind === 'fixture';
        var unfitting = fixture && key === 'HEAD' ? 'head' : fixture && !textual ? 'response-type' :
          !ready && (fixture || rule.action.afterMs) ? 'missing-hook' : null;
        if (now === rule && unfitting) {
          unavailable(rule.key, unfitting);
          setTimeout(function () { endUnfit(ends); }, 0);
          return;
        }
        if (!now || (now === rule && !ready)) {
          xhr._sent = false;
          return through(xhr, send, held || args);
        }
        if (now === rule) break;
        rule = now;
      }
      var action = rule.action;
      spend(rule);
      if (action.kind === 'delay') {
        var timer;
        var gone = false;
        var end = function () {
          if (gone) return false;
          gone = true;
          clearTimeout(timer);
          drop(entry);
          // An abort or a new open during the delay leaves nothing to send.
          return current();
        };
        // A late delay timer, or a release at walk end before the deadline timer runs, can come after the
        // deadline: the request then times out here and is never sent.
        var go = function () {
          if (!end()) return;
          var left = limit - (elapsedNow() - since);
          if (limit && left <= 0) return timeOut();
          xhr._sent = false;
          // React Native reads the timeout again at its own send, so it gets the one read at the app's send,
          // none included, whatever the app set while the request was held.
          var timeout = xhr.timeout;
          xhr.timeout = limit ? Math.max(1, left) : 0;
          try { through(xhr, send, held); } catch (e) {} finally { xhr.timeout = timeout; }
        };
        var expire = function () {
          if (end()) timeOut();
        };
        var entry = { release: go };
        S.pending.push(entry);
        // A timed request's hold runs from the app's send, so time the body copy took counts against it; a
        // request without a timeout is held the full delay, as before.
        var spent = limit ? elapsedNow() - since : 0;
        timer = limit && limit <= action.ms ? setTimeout(expire, Math.max(0, limit - spent)) : setTimeout(go, Math.max(0, action.ms - spent));
        return;
      }
      var fail = function () { complete(action.kind === 'network-error' ? 'Network request failed' : '', false); };
      var deliver = function () {
        try { fail(); }
        catch (e) {
          unavailable(rule.key, 'response-failed');
          if (ours()) xhr.abort();
        }
      };
      if (!action.afterMs) {
        setTimeout(function () { if (current()) (action.kind === 'fixture' ? deliver : fail)(); }, 0);
        return;
      }
      hold(rule.key, since, limit ? Math.min(limit, action.afterMs) : action.afterMs, current, function () {
        // The request's own timeout wins a tie and a late timer, as it would on the wire.
        var expired = limit && elapsedNow() - since >= limit;
        var canEnd = hasHooks(xhr, END_HOOKS);
        if (!canEnd || (!expired && action.kind === 'status' && !hasHooks(xhr, RESPONSE_HOOKS))) {
          unavailable(rule.key, 'missing-hook');
          return endUnfit(canEnd);
        }
        if (!current()) return;
        if (expired) fail = timeOut;
        deliver();
      }, function () { if (current()) xhr.abort(); });
    };
    S.orig.open = open;
    S.orig.send = send;
    S.wrap.open = openWrapper;
    S.wrap.send = sendWrapper;
    P.open = openWrapper;
    P.send = sendWrapper;
    S.caps.send = { hook: sendWrapper, lateFailure: true, requestFixture: true };
  }
  if (S.owner !== owner) {
    showBar();
    S.held = null;
    S.rules = [];
    S.lapsed = false;
    S.unknownFetch = null;
    S.unknownWhy = null;
    S.unavailable = null;
    S.done = null;
    releaseAll();
    S.owner = owner;
    fresh = true;
  }
  wrapFetch();
  wrapXhr();
  // True once the lease ran out while a rule could still shape a request: a request made then went out
  // without its fault. Every owner call checks first; once lapsed, the rules stay as they were and the lease
  // stays out, so nothing is shaped or recounted after the run must stop, and the mark stays until finish, so
  // an answer the session never got cannot hide it from the next one.
  // A late failure still waiting then is lost too. After a rule could not be carried out, the session stops
  // renewing and nothing more is shaped, so the lease that ends then is no lapse.
  function lapsed() {
    if (!S.unavailable && !(Date.now() < S.leaseUntil)) {
      if (waiting()) S.lapsed = true;
      for (var i = 0; i < S.rules.length; i++) {
        if (S.rules[i].remaining !== 0) S.lapsed = true;
      }
    }
    return S.lapsed === true;
  }
  function lapse() {
    return answer({ state: 'ok', counts: counts(), lapsed: true });
  }
  // Every answer names each rule a request matched, or may have matched, that went out unshaped because how the
  // app's fetch sends it cannot be known, first one first, until finish, so an answer the session never got
  // cannot hide it from the next. It says why only when the first such request was React Native's fetch with
  // options that are not plain data; without it, the fetch could not be identified, as an older runtime says.
  function answer(out) {
    if (S.unknownFetch) out.unknownFetch = S.unknownFetch.slice();
    if (S.unknownFetch && S.unknownWhy === 'options') out.unknownWhy = 'options';
    if (S.unavailable) out.unavailable = S.unavailable;
    else if (waiting()) out.waiting = waiting().key;
    readBar();
    if (S.held) out.bar = S.held.state === 'hidden'
      ? { state: 'hidden', logs: S.held.logs + (S.bar ? S.bar.logs : 0), rejections: S.held.rejections + (S.bar ? S.bar.rejections : 0) }
      : { state: 'unavailable' };
    return out;
  }
  function appRule(rule) {
    return { key: rule.key, scope: rule.scope, method: rule.method || null, match: rule.match,
      action: rule.action, matched: rule.matched, remaining: rule.remaining };
  }
  // True, with the rule named in every later answer, when a given late failure or fixture answer has a hook that
  // cannot carry it out: the app may have replaced one since the install checked them.
  function unfit(rules) {
    for (var i = 0; i < rules.length; i++) {
      var need = rules[i].action.afterMs ? 'lateFailure' : rules[i].action.kind === 'fixture' ? 'requestFixture' : null;
      if (!need || able(need, true)) continue;
      unavailable(rules[i].key, 'unsupported-wrapper');
      return true;
    }
    return false;
  }
  S.add = function (who, rule, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
    if (unfit([rule])) return answer({ state: 'ok', counts: counts() });
    var kept = [];
    for (var i = 0; i < S.rules.length; i++) {
      if (S.rules[i].key !== rule.key) kept.push(S.rules[i]);
    }
    kept.push(appRule(rule));
    S.rules = kept;
    S.leaseUntil = Date.now() + leaseMs;
    hideBar();
    cleanUpAtExpiry();
    return answer({ state: 'ok', counts: counts() });
  };
  // Sets the given rules in the given order in one step, so no request sees them half restored. A rule the
  // app still holds keeps its live counts; only a missing "every" rule takes the session's. A missing "next"
  // rule refuses the whole step: its remaining count is unknown, and the run stops rather than guess it. The
  // app's other rules are spent and follow.
  S.restore = function (who, rules, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
    if (unfit(rules)) return answer({ state: 'ok', counts: counts() });
    var held = {};
    for (var i = 0; i < S.rules.length; i++) held[S.rules[i].key] = S.rules[i];
    for (var m = 0; m < rules.length; m++) {
      if (!held.hasOwnProperty(rules[m].key) && rules[m].remaining !== null) return { state: 'lost', key: rules[m].key };
    }
    var listed = {};
    var next = [];
    var added = 0;
    for (var j = 0; j < rules.length; j++) {
      listed[rules[j].key] = true;
      if (held.hasOwnProperty(rules[j].key)) next.push(held[rules[j].key]);
      else { next.push(appRule(rules[j])); added++; }
    }
    for (var k = 0; k < S.rules.length; k++) {
      if (!listed[S.rules[k].key]) next.push(S.rules[k]);
    }
    S.rules = next;
    S.leaseUntil = Date.now() + leaseMs;
    hideBar();
    cleanUpAtExpiry();
    return answer({ state: 'ok', added: added, counts: counts() });
  };
  S.renew = function (who, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
    S.leaseUntil = Date.now() + leaseMs;
    hideBar();
    cleanUpAtExpiry();
    return answer({ state: 'ok', counts: counts() });
  };
  // Ends shaping once and keeps its answer, which finishExpression returns to a read again without cleaning
  // up again, so an answer lost on the way still reaches the session, lapse included. Once the app is
  // restored, only that answer stays behind under the global, as an inert record a later install replaces.
  S.finish = function (who) {
    if (who !== S.owner) return { state: 'foreign' };
    var expired = lapsed();
    var unfinished = waiting();
    if (unfinished) unavailable(unfinished.key, 'pending-at-finish');
    showBar();
    var out = expired ? lapse() : answer({ state: 'ok', counts: counts() });
    S.rules = [];
    S.lapsed = false;
    S.unknownFetch = null;
    S.unknownWhy = null;
    S.unavailable = null;
    S.leaseUntil = 0;
    S.held = null;
    S.logBox = null;
    clearTimeout(S.expiry);
    releaseAll();
    if (S.wrap.fetch && G.fetch === S.wrap.fetch) G.fetch = S.orig.fetch;
    var P = G.XMLHttpRequest && G.XMLHttpRequest.prototype;
    if (P && S.wrap.send && P.send === S.wrap.send) { P.send = S.orig.send; P.open = S.orig.open; }
    S.done = { owner: who, reply: out };
    if (G.fetch !== S.wrap.fetch && (!P || P.send !== S.wrap.send)) G.${REQUEST_FAULT_GLOBAL} = { v: 0, done: S.done };
    return out;
  };
  return {
    state: 'ok',
    fresh: fresh,
    fetch: typeof G.fetch === 'function' && G.fetch === S.wrap.fetch,
    fetchCanFail: typeof G.Response === 'function',
    xhr: !!(G.XMLHttpRequest && G.XMLHttpRequest.prototype.send === S.wrap.send),
    xhrCanFail: xhrCanFail()
  };
}`;

// JSON is a JavaScript literal except for these two separators in older engines.
const literal = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

// needs: what the run's rules require of the app's hooks: lateFailure or requestFixture.
export function installExpression(owner: string, needs: readonly string[] = []): string {
  return `(${INSTALL})(${literal(owner)}, ${literal(needs)})`;
}

export function addExpression(owner: string, rule: unknown, leaseMs: number): string {
  return `(function () { var S = globalThis.${REQUEST_FAULT_GLOBAL}; return S && S.add ? S.add(${literal(owner)}, ${literal(rule)}, ${leaseMs}) : { state: 'missing' }; })()`;
}

export function restoreExpression(owner: string, rules: unknown[], leaseMs: number): string {
  return `(function () { var S = globalThis.${REQUEST_FAULT_GLOBAL}; return S && S.restore ? S.restore(${literal(owner)}, ${literal(rules)}, ${leaseMs}) : { state: 'missing' }; })()`;
}

export function renewExpression(owner: string, leaseMs: number): string {
  return `(function () { var S = globalThis.${REQUEST_FAULT_GLOBAL}; return S && S.renew ? S.renew(${literal(owner)}, ${leaseMs}) : { state: 'missing' }; })()`;
}

export function finishExpression(owner: string): string {
  return `(function () { var S = globalThis.${REQUEST_FAULT_GLOBAL}; var who = ${literal(owner)}; if (S && S.done && S.done.owner === who) return S.done.reply; return S && S.finish ? S.finish(who) : { state: 'missing' }; })()`;
}
