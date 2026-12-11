// The in-app half of request faults, evaluated in the app's JavaScript runtime through the debugger.
// ES5 only: it runs inside the already-bundled Hermes runtime, like the other injected scripts.
//
// One state object per runtime, __QAREN_REQUEST_FAULTS__, owned by one run (owner). It wraps the global
// fetch and XMLHttpRequest.prototype.open/send once. A fetch implemented over XMLHttpRequest (React
// Native's own fetch) is decided once, at the fetch layer: depth counts the synchronous part of a call
// our wrapper passes on, and any wrapper of ours, or XMLHttpRequest.send, seen inside it passes through.
// Rules apply only while the lease holds, so a run that ends without reaching the app stops shaping on
// its own once the lease runs out.
export const REQUEST_FAULT_GLOBAL = '__QAREN_REQUEST_FAULTS__';

const INSTALL = `function (owner) {
  var G = globalThis;
  var S = G.${REQUEST_FAULT_GLOBAL};
  // True when this runtime held none of this owner's rules: a first install, a restarted runtime or a
  // takeover. The session then sets its unspent rules again, or stops the walk when one was a "next" rule.
  var fresh = false;
  if (!S || S.v !== 1) {
    S = { v: 1, owner: null, rules: [], leaseUntil: 0, lapsed: false, pending: [], depth: 0, seq: 0, orig: {}, wrap: {} };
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
  function drop(entry) {
    for (var i = 0; i < S.pending.length; i++) {
      if (S.pending[i] === entry) { S.pending.splice(i, 1); return; }
    }
  }
  // The earliest rule a request matches, still unspent, while the lease holds. Making or copying the request
  // runs app code, which can abort it, run past the lease or start another matching request that spends this
  // rule, so a request picks again from the values its match read once that code has run, and only the rule
  // picked then is spent: the earliest rule still eligible, or none, and the request goes on unshaped.
  function pick(method, url) {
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
  function spend(rule) {
    rule.matched++;
    if (rule.remaining !== null) rule.remaining--;
  }
  function through(self, fn, args) {
    S.depth++;
    try { return fn.apply(self, args); } finally { S.depth--; }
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
  // native: the body goes to React Native's own send, which reads each file part as FormData.getParts does.
  function copyBody(body, native) {
    if (!body || typeof body !== 'object') return body;
    var AB = G.ArrayBuffer;
    if (AB && body instanceof AB) return body.slice(0);
    if (AB && AB.isView && AB.isView(body)) {
      var bytes = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      return new body.constructor(bytes);
    }
    if (G.URLSearchParams && body instanceof G.URLSearchParams) return new G.URLSearchParams(body.toString());
    // React Native's FormData keeps its entries in _parts; a file entry is a plain { uri, name, type } object.
    if (G.FormData && body instanceof G.FormData && Array.isArray(body._parts)) {
      var form = new G.FormData();
      for (var i = 0; i < body._parts.length; i++) form.append(body._parts[i][0], copyPart(body._parts[i][1], native));
      return form;
    }
    return body;
  }
  function copyPart(value, native) {
    if (!value || typeof value !== 'object' || (G.Blob && value instanceof G.Blob)) return value;
    if (Array.isArray(value)) return value.slice();
    var part = {};
    // React Native names the file part from name and type read by name, even when they are not own fields.
    // Its getParts reads the name, and again to encode it when it is text, then the type the same way, then
    // spreads the part. The copy makes those reads here, so their errors end the call now, and answers the same
    // reads at the send, in the same order, with what they returned here.
    var reads = native ? { name: [], type: [] } : null;
    for (var field in reads) {
      var read = value[field];
      reads[field].push(read);
      if (typeof read !== 'string') continue;
      read = value[field];
      reads[field].push(read);
      if (field === 'name') encodeURIComponent(read.replace(new RegExp('/', 'g'), '_'));
    }
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i++) part[keys[i]] = value[keys[i]];
    // The part may have a field of its own named hasOwnProperty, as any file entry may.
    var own = Object.prototype.hasOwnProperty;
    if (reads) {
      for (var key in reads) {
        var spread = own.call(part, key);
        if (spread) reads[key].push(part[key]);
        else if (reads[key][0] === undefined) continue;
        Object.defineProperty(part, key, { enumerable: spread, configurable: true, get: replay(reads[key]) });
      }
    } else {
      if (!own.call(part, 'name')) { var name = value.name; if (name !== undefined) part.name = name; }
      if (!own.call(part, 'type')) { var type = value.type; if (type !== undefined) part.type = type; }
    }
    // React Native sends a part with headers of its own in place of the part's, so a part's headers that
    // cannot be copied are kept as they are rather than failing a call React Native would send.
    if (part.headers && typeof part.headers === 'object') { try { part.headers = copyHeaders(part.headers); } catch (e) {} }
    return part;
  }
  // Each read gets the next recorded value, and the last one from then on.
  function replay(values) {
    return function () { return values.length > 1 ? values.shift() : values[0]; };
  }
  // The headers React Native's fetch sets from a header object of the app's own as it sends: it reads the object
  // again by own name, over the Request's own headers. A copy of what that read returns, or undefined when the
  // call has no such object. A null object throws here as it does in fetch.
  function dispatchHeaders(headers) {
    if (typeof headers !== 'object' || (typeof G.Headers === 'function' && headers instanceof G.Headers)) return undefined;
    var names = Object.getOwnPropertyNames(headers);
    var list = Array.isArray(headers);
    var copy = list ? [] : {};
    for (var i = 0; i < names.length; i++) {
      if (list && names[i] === 'length') continue;
      // A name-value pair stays a pair, which the Request reads again; any other value is the text fetch sets.
      var value = headers[names[i]];
      value = Array.isArray(value) ? value.slice() : typeof value === 'string' ? value : String(value);
      Object.defineProperty(copy, names[i], { value: value, enumerable: true, writable: true, configurable: true });
    }
    return copy;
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
  // known holds what a match already read from the options (init) and the Request (request), used as read;
  // every other read is kept there too, by where it came from, and the headers' form is named.
  function expoResolve(input, init, known) {
    var isRequest = isRequestLike(input);
    var resolved = { url: input, options: {}, init: known ? known.init : {}, request: known ? known.request : {}, headersForm: null };
    function readOf(source, from, field) {
      if (!Object.prototype.hasOwnProperty.call(source, field)) source[field] = field === 'body' ? expoBody(from) : from[field];
      return source[field];
    }
    if (isRequest) resolved.url = readOf(resolved.request, input, 'url');
    for (var i = 0; i < EXPO_FIELDS.length; i++) {
      var field = EXPO_FIELDS[i];
      var value = init != null ? readOf(resolved.init, init, field) : undefined;
      if (value == null && isRequest) value = readOf(resolved.request, input, field);
      if (value == null) continue;
      if (field === 'headers') {
        resolved.headersForm = Array.isArray(value) ? 'pairs'
          : typeof G.Headers === 'function' && value instanceof G.Headers ? 'headers' : 'record';
        value = expoHeaders(value);
      }
      resolved.options[field] = value;
    }
    return resolved;
  }
  // Header pairs copied back into the form they were given in: pairs stay pairs, repeats included, as Expo's
  // fetch passes them on, and a record holds only the fields Expo's fetch read from it.
  function sameForm(pairs, form) {
    var copy = [];
    for (var i = 0; i < pairs.length; i++) copy.push(Array.isArray(pairs[i]) ? pairs[i].slice() : pairs[i]);
    if (form === 'headers') return new G.Headers(copy);
    if (form !== 'record') return copy;
    var record = {};
    for (var j = 0; j < copy.length; j++) record[copy[j][0]] = copy[j][1];
    return record;
  }
  // A held call to Expo's fetch sends the resolved request with its body and headers copied, to the URL text the
  // match read, so it never reads, converts or uses up the app's Request or URL again. Making a Request instead would take an empty-string body from it and
  // use it up, and React Native's Request keeps no redirect.
  function expoHeld(resolved, url) {
    var options = {};
    for (var k in resolved.options) options[k] = resolved.options[k];
    try { if (options.headers !== undefined) options.headers = sameForm(options.headers, 'pairs'); } catch (e) {}
    try { if (options.body !== undefined) options.body = copyBody(options.body); } catch (e) {}
    return [url, options];
  }
  // A held call to an app's wrapper in front of Expo's fetch keeps the app's own form, with the values the call
  // had: the options are copied with the fields Expo's fetch read from them, and a Request is made afresh from
  // the fields read from it, with its body copied, so the app's Request is never used up, as Expo's fetch never
  // uses it up. A Request or URL is made afresh at the URL text the match read, and a string is passed as given. Null when
  // the call cannot be copied, as for any other Request-like object, which the app could change while it waits.
  function wrapperHeld(input, init, args, resolved, url) {
    try {
      var headers = resolved.options.headers === undefined ? undefined : sameForm(resolved.options.headers, resolved.headersForm);
      var headersFromInit = resolved.init.headers != null;
      var held = [input];
      if (typeof G.URL === 'function' && input instanceof G.URL) held[0] = new G.URL(url);
      else if (input && typeof input === 'object') {
        if (typeof G.Request !== 'function' || !(input instanceof G.Request)) return null;
        var request = resolved.request;
        var field = function (name) {
          if (Object.prototype.hasOwnProperty.call(request, name)) return request[name];
          return name === 'body' ? expoBody(input) : input[name];
        };
        var body = field('body');
        var copy = new G.Request(url, {
          method: field('method'),
          headers: headers !== undefined && !headersFromInit ? headers : copyHeaders(field('headers')),
          body: body == null ? undefined : copyBody(body),
          signal: field('signal'), credentials: field('credentials'), mode: input.mode, referrer: input.referrer
        });
        var redirect = field('redirect');
        if (redirect !== undefined) copy.redirect = redirect;
        held[0] = copy;
      }
      if (args.length > 1) {
        var options = init;
        if (init && typeof init === 'object') {
          options = {};
          for (var k in init) if (EXPO_FIELDS.indexOf(k) < 0) keep(options, init, k);
          for (var i = 0; i < EXPO_FIELDS.length; i++) {
            var value = resolved.init[EXPO_FIELDS[i]];
            if (value !== undefined) options[EXPO_FIELDS[i]] = value;
          }
          if (headersFromInit) options.headers = headers;
          if (options.body != null) options.body = copyBody(options.body);
        }
        held.push(options);
      }
      return held;
    } catch (e) { return null; }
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
  // 2. The headers: a Headers object is copied as the Request read it; any other header object of the app's own is
  //    read again by name as fetch reads it to set each header, so the hold sends those values under those names.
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
    if (opts && typeof G.Headers === 'function' && headers instanceof G.Headers) opts.headers = new G.Headers(headers);
    else if (opts) { var sent = dispatchHeaders(headers); if (sent !== undefined) opts.headers = sent; }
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
  // Expo marks the fetch it installs as global, when the global is first read, as it marks its other
  // built-ins. The mark says what Expo installed, never what a later wrapper in its place forwards to or how
  // that wrapper answers a call. React Native's own fetch carries whatwg-fetch's polyfill flag, so it stays
  // React Native's even after Expo marked its own and the app put React Native's back. A fetch with neither
  // is taken to forward to Expo's installed fetch when Metro's development module registry holds Expo's
  // fetch module with its exported fetch marked: Expo marks it only once it installed it as global, not when
  // the app imports it for its own calls. Otherwise it is React Native's, as when the app opts out of Expo's
  // fetch. The answer is Expo's fetch itself, or null.
  var EXPO_MARK = typeof Symbol === 'function' ? Symbol['for']('expo.builtin') : null;
  var EXPO_FETCH_MODULE = 'expo/src/winter/fetch/fetch.';
  function isExpoFetchModule(name) {
    var at = name.lastIndexOf(EXPO_FETCH_MODULE);
    var rest = at < 0 ? '' : name.slice(at + EXPO_FETCH_MODULE.length);
    return (rest === 'ts' || rest === 'js') && (at === 0 || name.charAt(at - 1) === '/');
  }
  function expoFetchOf(fetch) {
    if (!EXPO_MARK) return null;
    try { if (fetch[EXPO_MARK] === true) return fetch; } catch (e) {}
    try { if (fetch.polyfill === true) return null; } catch (e) {}
    try {
      var modules = G.__r && typeof G.__r.getModules === 'function' ? G.__r.getModules() : null;
      var found = null;
      if (modules && typeof modules.forEach === 'function') {
        modules.forEach(function (mod) {
          if (found || !mod || !mod.isInitialized || !isExpoFetchModule(String(mod.verboseName || ''))) return;
          var exported = mod.publicModule && mod.publicModule.exports;
          var candidate = exported ? exported.fetch : null;
          if (typeof candidate === 'function' && candidate[EXPO_MARK] === true) found = candidate;
        });
      }
      return found;
    } catch (e) { return null; }
  }
  function wrapFetch() {
    var inner = G.fetch;
    if (typeof inner !== 'function' || inner === S.wrap.fetch) return;
    // Expo's fetch never makes a Request, so it may send the same Request again however often it is given; it
    // reads a call's body before its signal, and ends an aborted call with its own error. React Native's own
    // fetch makes a Request at every call and uses up a Request given to it. An app's own wrapper around fetch,
    // such as a mock or a monitoring hook, forwards to whichever fetch was global when it was made, and may
    // answer a call itself: it gets each call no rule shapes exactly as the app made it, a held call in the
    // same form with the values the call had, and never a call of ours.
    var expoFetch = expoFetchOf(inner);
    var expo = !!expoFetch;
    var own = expo && expoFetch === inner;
    var wrapper = function (input, init) {
      var self = this;
      var args = arguments;
      if (S.depth > 0) return inner.apply(self, args);
      if (!(Date.now() < S.leaseUntil)) return through(self, inner, args);
      // React Native's fetch: the match reads the method and signal, each once, and a request no rule shapes
      // goes on to the app's fetch exactly as the app made it. An app's wrapper in front of Expo's fetch: the
      // match reads the URL and method only, and a call no rule shapes goes on as made, its body and headers
      // unread. Expo's fetch itself: the match resolves the whole request once, as Expo's fetch would, and
      // every path sends those values, so a getter that answers differently on a second read cannot change
      // what is matched or sent. A getter that throws there is Expo's own rejection.
      var url = '';
      var method = 'GET';
      var signal = null;
      var read = {};
      var taken = {};
      var resolved = null;
      try {
        if (own) {
          resolved = expoResolve(input, init);
          url = String(resolved.url);
          method = resolved.options.method || 'GET';
          signal = resolved.options.signal || null;
        } else {
          var target = input && typeof input === 'object' ? input : null;
          if (target) taken.url = target.url;
          url = String(typeof input === 'string' ? input : taken.url || String(input));
          if (init && typeof init === 'object') { read.method = init.method; if (!expo) read.signal = init.signal; }
          if (target && !read.method) taken.method = target.method;
          if (target && !expo && !read.signal) taken.signal = target.signal;
          method = read.method || taken.method || 'GET';
          signal = read.signal || taken.signal || null;
        }
      } catch (e) {
        if (own) return new Promise(function (resolve, reject) { reject(e); });
        return through(self, inner, args);
      }
      var unshaped = own ? [resolved.url, resolved.options] : args;
      if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) signal = null;
      // An aborted request ends as the app's own fetch ends it, not as a shaped failure.
      if (signal && signal.aborted) return through(self, inner, unshaped);
      var key = String(method).toUpperCase();
      var rule = pick(key, url);
      if (!rule) return through(self, inner, unshaped);
      // A call matched for an app's wrapper in front of Expo's fetch is then read as Expo's fetch reads it, the
      // body before the signal, reusing what the match read, so an abort by then ends it as Expo's fetch would.
      if (expo && !own) {
        try { resolved = expoResolve(input, init, { init: read, request: taken }); }
        catch (e) { return new Promise(function (resolve, reject) { reject(e); }); }
        signal = resolved.options.signal || null;
        if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) signal = null;
      }
      // An aborted call ends with the fetch's own error, and sends nothing: React Native's rejects it with an
      // AbortError, and Expo's, given only a signal that has aborted, with its own error. That call goes to
      // Expo's fetch itself, never to an app's wrapper, which may answer it without checking the signal.
      function endAborted() {
        var ended = expo ? abortedSignal() : null;
        if (ended) return through(self, expoFetch, [own ? resolved.url : url, { signal: ended }]);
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
      var cannotHold = false;
      for (;;) {
        // Whether this rule can shape the request from what is made so far.
        var ready = true;
        if (rule.action.kind === 'delay') {
          if (!held && !cannotHold) {
            if (own) held = expoHeld(resolved, url);
            else if (!expo) {
              try {
                if (made) held = heldCall(made, sends, url);
                else held = heldCall(input, heldOptions(init, read), url);
              } catch (e) { return new Promise(function (resolve, reject) { reject(e); }); }
            } else {
              held = wrapperHeld(input, init, args, resolved, url);
              cannotHold = !held;
            }
          }
          ready = !!held;
        } else if (!made && !expo && typeof G.Request === 'function' && !(held && held[0] && typeof held[0] === 'object')) {
          // A held Request was made at the call already; a held URL text is made into a Request from the copies,
          // so the app's objects are neither read nor used up again. An object without a URL field of its own,
          // such as a URL, is made into a Request at the URL text the match read, not converted again.
          try {
            if (held) made = new G.Request(held[0], held[1]);
            else {
              made = new G.Request(input && typeof input === 'object' && taken.url ? input : url, requestOptions(init, read.method, read.signal));
              // The headers fetch sets from the app's own header object as it sends go with the made Request.
              if (!(made.signal && made.signal.aborted) && init && typeof init === 'object') {
                var dispatched = dispatchHeaders(init.headers);
                if (dispatched !== undefined) sends = { headers: dispatched };
              }
            }
          } catch (e) { return new Promise(function (resolve, reject) { reject(e); }); }
        }
        if (signal && signal.aborted) return endAborted();
        var now = pick(key, url);
        // A call no rule is left for, or whose rule cannot shape it, as a call that cannot be held as it was,
        // goes on as made.
        if (!now || (now === rule && !ready)) return through(self, inner, held || (made ? (sends ? [made, sends] : [made]) : unshaped));
        if (now === rule) break;
        rule = now;
      }
      spend(rule);
      var action = rule.action;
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
        var entry = { release: pass };
        if (action.kind === 'status') {
          timer = setTimeout(function () {
            settle(function () {
              resolve(new G.Response('{}', { status: action.status, headers: { 'Content-Type': 'application/json' } }));
            });
          }, 0);
        } else if (action.kind === 'network-error') {
          timer = setTimeout(function () {
            settle(function () { reject(new TypeError('Network request failed')); });
          }, 0);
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
    var sendWrapper = function () {
      var xhr = this;
      var args = arguments;
      if (S.depth > 0) return send.apply(xhr, args);
      // A send React Native refuses (not opened, already sent, or held below) is the app's own error to
      // raise. Decided before a rule is picked, it spends no rule and marks nothing sent.
      if (xhr.readyState !== 1 || xhr._sent === true) return through(xhr, send, args);
      // React Native's own open keeps the current method and URL as _method and _url. This hook's marks
      // can be stale: an earlier walk's hook leaves them on a request the app reuses, and an open made
      // between walks never updates them. They stand in only where React Native's fields are absent.
      var target = xhr._url != null ? xhr._url : xhr.__qarenFaultUrl;
      var method = xhr._method != null ? xhr._method : xhr.__qarenFaultMethod;
      var key = String(method || 'GET').toUpperCase();
      var address = String(target || '');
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
          if (ready && rule.action.kind === 'status') {
            if (responds === null) responds = current() && hasHooks(xhr, RESPONSE_HOOKS);
            ready = responds;
          }
        } else {
          ready = true;
        }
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
        if (!now || (now === rule && !ready)) {
          xhr._sent = false;
          return through(xhr, send, held || args);
        }
        if (now === rule) break;
        rule = now;
      }
      spend(rule);
      var action = rule.action;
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
        var timeOut = function () {
          var id = 'qaren-request-fault-' + (++S.seq);
          xhr.__didCreateRequest(id);
          xhr.__didCompleteResponse(id, 'The request timed out.', true);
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
      var id = 'qaren-request-fault-' + (++S.seq);
      setTimeout(function () {
        if (!current()) return;
        xhr.__didCreateRequest(id);
        if (action.kind === 'status') {
          xhr.__didReceiveResponse(id, action.status, { 'Content-Type': 'application/json' }, target);
          var type = xhr.responseType;
          if (!type || type === 'text' || type === 'json') xhr.__didReceiveData(id, '{}');
          xhr.__didCompleteResponse(id, '', false);
        } else {
          xhr.__didCompleteResponse(id, 'Network request failed', false);
        }
      }, 0);
    };
    S.orig.open = open;
    S.orig.send = send;
    S.wrap.open = openWrapper;
    S.wrap.send = sendWrapper;
    P.open = openWrapper;
    P.send = sendWrapper;
  }
  if (S.owner !== owner) {
    S.rules = [];
    S.lapsed = false;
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
  function lapsed() {
    if (!(Date.now() < S.leaseUntil)) {
      for (var i = 0; i < S.rules.length; i++) {
        if (S.rules[i].remaining !== 0) S.lapsed = true;
      }
    }
    return S.lapsed === true;
  }
  function lapse() {
    return { state: 'ok', counts: counts(), lapsed: true };
  }
  function appRule(rule) {
    return { key: rule.key, scope: rule.scope, method: rule.method || null, match: rule.match,
      action: rule.action, matched: rule.matched, remaining: rule.remaining };
  }
  S.add = function (who, rule, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
    var kept = [];
    for (var i = 0; i < S.rules.length; i++) {
      if (S.rules[i].key !== rule.key) kept.push(S.rules[i]);
    }
    kept.push(appRule(rule));
    S.rules = kept;
    S.leaseUntil = Date.now() + leaseMs;
    return { state: 'ok', counts: counts() };
  };
  // Sets the given rules in the given order in one step, so no request sees them half restored. A rule the
  // app still holds keeps its live counts; only a missing "every" rule takes the session's. A missing "next"
  // rule refuses the whole step: its remaining count is unknown, and the run stops rather than guess it. The
  // app's other rules are spent and follow.
  S.restore = function (who, rules, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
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
    return { state: 'ok', added: added, counts: counts() };
  };
  S.renew = function (who, leaseMs) {
    if (who !== S.owner) return { state: 'foreign' };
    if (lapsed()) return lapse();
    S.leaseUntil = Date.now() + leaseMs;
    return { state: 'ok', counts: counts() };
  };
  // Ends shaping once and keeps its answer, which finishExpression returns to a read again without cleaning
  // up again, so an answer lost on the way still reaches the session, lapse included. Once the app is
  // restored, only that answer stays behind under the global, as an inert record a later install replaces.
  S.finish = function (who) {
    if (who !== S.owner) return { state: 'foreign' };
    var out = lapsed() ? lapse() : { state: 'ok', counts: counts() };
    S.rules = [];
    S.lapsed = false;
    S.leaseUntil = 0;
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

export function installExpression(owner: string): string {
  return `(${INSTALL})(${literal(owner)})`;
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
