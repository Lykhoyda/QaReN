import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import vm from 'node:vm';
import { parsePlan, planDiagnostics } from '../../../dist/qa/plan.js';
import { recipeMarkdown, serializeBlock } from '../../../dist/qa/blocks.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { parsePrivateRequest, parsePublicRequest } from '../../../dist/qa/wire.js';
import {
  parseRequestFault,
  REQUEST_FAULT_COUNT,
  REQUEST_FAULT_DELAY,
  REQUEST_FAULT_FORM,
  REQUEST_FAULT_LEASE_MS,
  REQUEST_FAULT_METHOD,
  REQUEST_FAULT_STATUS,
  REQUEST_FAULT_TEXT,
  REQUEST_FIXTURE_FORM,
  REQUEST_FIXTURE_HEAD,
  REQUEST_FIXTURE_NAME,
  REQUEST_FIXTURE_STATUS,
  RequestFaultActionUnavailable,
  RequestFaultCountUnknown,
  RequestFaultFetchUnknown,
  RequestFaultLapsed,
  RequestFaultSession,
  RequestFaultUnavailable,
  refuseOnRequestFaultStop,
  requestFaultRefusal,
  type RequestFault,
} from '../../../dist/qa/request-faults.js';
import {
  addExpression,
  finishExpression,
  installExpression,
  renewExpression,
  restoreExpression,
} from '../../../dist/qa/request-fault-runtime.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// ---------------------------------------------------------------- grammar

test('a fault line parses into one rule: scope, count, method, URL text and action', () => {
  assert.deepEqual(parseRequestFault('Fail the next POST request to "/policies" with status 503'), {
    scope: 'next',
    count: 1,
    method: 'POST',
    match: '/policies',
    action: { kind: 'status', status: 503 },
  });
  assert.deepEqual(parseRequestFault('fail next 2 requests to "/home" with a network error'), {
    scope: 'next',
    count: 2,
    match: '/home',
    action: { kind: 'network-error' },
  });
  assert.deepEqual(parseRequestFault('Delay the next PUT request to "/save" by 4 seconds'), {
    scope: 'next',
    count: 1,
    method: 'PUT',
    match: '/save',
    action: { kind: 'delay', ms: 4000 },
  });
  assert.deepEqual(parseRequestFault('Delay every request matching "/cards" by 250 ms'), {
    scope: 'every',
    match: '/cards',
    action: { kind: 'delay', ms: 250 },
  });
  // An ending with after holds the failure that long, with Delay's units and rounding.
  for (const [ending, action] of [
    ['status 500 after 10 seconds', { kind: 'status', status: 500, afterMs: 10_000 }],
    ['an HTTP status code 404 After 1.5 s', { kind: 'status', status: 404, afterMs: 1500 }],
    ['a network error after 250 ms', { kind: 'network-error', afterMs: 250 }],
    ['a network error after 1 millisecond', { kind: 'network-error', afterMs: 1 }],
    ['status 503 after 60 secs', { kind: 'status', status: 503, afterMs: 60_000 }],
  ] as const)
    assert.deepEqual(
      parseRequestFault(`Fail every PATCH request to “/insurer” with ${ending}`),
      { scope: 'every', method: 'PATCH', match: '/insurer', action },
      ending,
    );
  assert.equal(parseRequestFault('Tap "Fail the next request"'), null);
  assert.equal(parseRequestFault('Delay the move'), null);
});

test('a fault line out of bounds refuses with the exact repair', () => {
  const cases: [string, string][] = [
    ['Fail the next 0 requests to "/a" with status 500', REQUEST_FAULT_COUNT],
    ['Fail the next 21 requests to "/a" with status 500', REQUEST_FAULT_COUNT],
    ['Fail the next FETCH request to "/a" with status 500', REQUEST_FAULT_METHOD],
    ['Fail the next request to "" with status 500', REQUEST_FAULT_TEXT],
    [`Fail the next request to "${'x'.repeat(201)}" with status 500`, REQUEST_FAULT_TEXT],
    ['Fail the next request to "/a" with status 399', REQUEST_FAULT_STATUS],
    ['Fail the next request to "/a" with status 600', REQUEST_FAULT_STATUS],
    ['Delay the next request to "/a" by 0 ms', REQUEST_FAULT_DELAY],
    ['Delay the next request to "/a" by 61 seconds', REQUEST_FAULT_DELAY],
    ['Fail the next request to "/a"', REQUEST_FAULT_FORM],
    ['Delay the next request to "/a" with status 500', REQUEST_FAULT_FORM],
    ['Fail requests somewhere', REQUEST_FAULT_FORM],
    ['Fail the next request to "/a" with status 500 after 0 seconds', REQUEST_FAULT_DELAY],
    ['Fail the next request to "/a" with a network error after 60001 ms', REQUEST_FAULT_DELAY],
    ['Fail the next request to "/a" with status 200 after 1 second', REQUEST_FAULT_STATUS],
    ['Fail the next request to "/a" with status 500 after', REQUEST_FAULT_FORM],
    ['Fail the next request to "/a" after 5 seconds', REQUEST_FAULT_FORM],
    ['Fail the next request to "/a" with status 500 after 5 seconds now', REQUEST_FAULT_FORM],
    ['Fail the next request to "/a" with status 500 after 1 s after 2 s', REQUEST_FAULT_FORM],
    ['Delay the next request to "/a" by 3 seconds after 2 seconds', REQUEST_FAULT_FORM],
  ];
  for (const [line, refuse] of cases) assert.deepEqual(parseRequestFault(line), { refuse }, line);
});

// Intent: a review finding that a plan line with a very long run of spaces kept the parser busy for minutes.
// Processor time, so that a busy machine does not count: several seconds of it before the fix, a few milliseconds after.
test('a fault line with a very long run of spaces is refused at once', () => {
  const line = `Fail the next request to "/a" with a network error a${' '.repeat(100_000)}a`;
  const before = process.cpuUsage();
  assert.deepEqual(parseRequestFault(line), { refuse: REQUEST_FAULT_FORM });
  assert.ok(process.cpuUsage(before).user < 1_000_000);
});

test('a plan carries a fault step, and a refused fault line refuses the plan at its line', () => {
  const parsed = parsePlan(
    '1. Fail the next POST request to "/save" with status 503\n2. Tap "Save"',
  );
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  assert.equal(parsed.blocks[0].items[0].kind, 'request-fault');
  assert.equal(parsed.blocks[0].items[1].kind, 'press');
  const refused = parsePlan('1. Tap "Save"\n2. Fail the next request to "/a" with status 200');
  assert.equal(refused.blocks, undefined);
  assert.equal(refused.refused?.[0].line, 2);
  assert.match(refused.refused?.[0].reason ?? '', /status must be from 400 to 599/);
});

test('a block with a fault step is never saved', () => {
  const block = parsePlan(
    '### Save\n1. Fail the next request to "/save" with status 500\n2. Tap "Save"',
  ).blocks![0];
  const rows = block.items.map((item) => ({
    block: block.slug,
    line: item.line,
    outcome: 'pass' as const,
  }));
  assert.deepEqual(serializeBlock(block, rows, { appId: 'com.example', platform: 'ios' }), {
    unsavable: `line ${block.items[0].line}: a request fault step is not saved in a block`,
  });
});

test('fault steps run on an iOS development build only', () => {
  const blocks = parsePlan('1. Fail the next request to "/a" with status 500').blocks!;
  assert.equal(
    requestFaultRefusal(blocks, 'android', undefined)?.code,
    'REQUEST_FAULT_PLATFORM_UNSUPPORTED',
  );
  assert.equal(requestFaultRefusal(blocks, 'ios', 'installed')?.code, 'REQUEST_FAULT_UNAVAILABLE');
  assert.equal(requestFaultRefusal(blocks, 'ios', undefined), undefined);
  assert.equal(
    requestFaultRefusal(parsePlan('1. Tap "A"').blocks!, 'android', 'installed'),
    undefined,
  );
});

test('the stock plan preflight refuses a fault plan on Android or an installed app, and passes it otherwise', () => {
  const walk = fileURLToPath(new URL('../../../dist/qa/walk.js', import.meta.url));
  const plan = '1. Fail the next POST request to "/save" with status 503\n2. Tap "Save"';
  for (const [platform, extra, code] of [
    ['android', {}, 'REQUEST_FAULT_PLATFORM_UNSUPPORTED'],
    ['ios', { quotedOnly: true }, 'REQUEST_FAULT_UNAVAILABLE'],
    ['ios', {}, undefined],
  ] as const) {
    const child = spawnSync(process.execPath, [walk, '--preflight-stdin'], {
      input: `${JSON.stringify({ v: 1, phase: 'plan-preflight', plan, platform, appId: 'com.example', inputProtocol: 1, inputs: {}, ...extra })}\n`,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, QAREN_HOME: process.env.QAREN_HOME },
    });
    const value = JSON.parse(child.stdout);
    if (code) {
      assert.equal(child.status, 4, child.stderr);
      assert.deepEqual(Object.keys(value).sort(), ['code', 'jev', 'message', 'ok']);
      assert.equal(value.code, code);
      assert.equal(JSON.stringify(value).includes('/save'), false);
    } else {
      assert.equal(child.status, 0, child.stderr);
      assert.equal(value.ok, true);
    }
  }
});

// ---------------------------------------------------------------- in-app runtime

interface Sent {
  method: string;
  url: string;
}

// A JavaScript runtime shaped like React Native's: XMLHttpRequest completes through its __did* callbacks,
// and fetch is built over XMLHttpRequest, so a fetch reaches XMLHttpRequest.send synchronously.
interface AppXhr {
  open(m: string, u: string): void;
  send(): void;
  abort(): void;
  onabort: () => void;
  onloadend: () => void;
  readyState: number;
}

// An app's clock stands still once its test ends, so a timer that waits for the app's lease would set itself
// again for ever and keep this file's process open.
const appTimers = new Set<ReturnType<typeof setTimeout>>();
afterEach(() => {
  appTimers.forEach((timer) => clearTimeout(timer));
  appTimers.clear();
});

// Timers that wait for the test to move the app's clock, so a lease ends without real waiting.
function heldTimers(clock: { now: number }) {
  const waiting = new Map<number, { at: number; run: () => void }>();
  let last = 0;
  return {
    waiting,
    set(run: () => void, ms = 0) {
      waiting.set((last += 1), { at: clock.now + ms, run });
      return last;
    },
    clear: (id: number) => void waiting.delete(id),
    pass(ms: number) {
      const end = clock.now + ms;
      for (;;) {
        const [next] = [...waiting]
          .filter(([, one]) => one.at <= end)
          .sort((a, b) => a[1].at - b[1].at);
        if (!next) break;
        waiting.delete(next[0]);
        clock.now = Math.max(clock.now, next[1].at);
        next[1].run();
      }
      clock.now = end;
    },
  };
}

interface LogBoxApp {
  // Whether the app was built for development; true unless given.
  dev?: boolean;
  // Whether the app itself turned the bar off before the run.
  off?: boolean;
  // A runtime whose LogBox QaReN cannot turn off, by what is wrong with it.
  fault?: 'no-module' | 'two-modules' | 'set-throws' | 'set-does-nothing' | 'logs-unreadable';
}

// React Native's LogBox store as Metro's development registry holds it, after React Native 0.85.3's
// Libraries/LogBox/Data/LogBoxData.js: a message equal to the last one raises its count, and turning the bar off
// changes only the flag. Its exports that clear, dismiss or open anything throw.
const LOG_BOX = `(function (setup) {
  var logs = new Set(); var disabled = !!setup.off; var observers = new Set();
  function refuse(name) { return function () { throw new Error('LogBoxData.' + name + ' must not be called'); }; }
  function state() { return { logs: setup.fault === 'logs-unreadable' ? [null] : logs, isDisabled: disabled, selectedLogIndex: -1 }; }
  var LogBoxData = {
    isDisabled: function () { return disabled; },
    setDisabled: function (value) {
      if (setup.fault === 'set-throws' && value) throw new Error('setDisabled failed');
      if (setup.fault !== 'set-does-nothing') disabled = value;
    },
    observe: function (observer) {
      var subscription = { observer: observer };
      observers.add(subscription);
      observer(state());
      return { unsubscribe: function () { observers.delete(subscription); } };
    },
  };
  ['clear', 'clearErrors', 'clearWarnings', 'dismiss', 'setSelectedLog', 'addLog', 'addException'].forEach(function (name) {
    LogBoxData[name] = refuse(name);
  });
  function record(path, exports) { return { isInitialized: true, verboseName: 'node_modules/react-native/Libraries/' + path, publicModule: { exports: exports } }; }
  var modules = new Map([[1, record('LogBox/LogBox.js', {})], [2, record('Components/TextInput/TextInputState.js', {})]]);
  if (setup.fault !== 'no-module') modules.set(3, record('LogBox/Data/LogBoxData.js', LogBoxData));
  if (setup.fault === 'two-modules') modules.set(4, record('LogBox/Data/LogBoxData.js', LogBoxData));
  var reads = 0;
  globalThis.__DEV__ = setup.dev !== false;
  globalThis.__r = { getModules: function () { reads++; return modules; } };
  return {
    isOff: function () { return disabled; },
    appSets: function (value) { disabled = value; },
    store: function (level, content) {
      var last = Array.from(logs).pop();
      if (last && last.category === content) { last.count++; return; }
      logs.add({ level: level, message: { content: content, substitutions: [] }, category: content, count: 1 });
    },
    appClears: function () { logs = new Set(); },
    stored: function () { return Array.from(logs).map(function (log) { return log.message.content + ' x' + log.count; }); },
    observers: function () { return observers.size; },
    registryReads: function () { return reads; },
  };
})`;

interface LogBoxStandIn {
  isOff(): boolean;
  appSets(off: boolean): void;
  store(level: 'warn' | 'error' | 'fatal', content: string): void;
  appClears(): void;
  stored(): string[];
  observers(): number;
  registryReads(): number;
}

function appRuntime(setup: { logBox?: LogBoxApp } = {}) {
  const sent: Sent[] = [];
  const bodies: unknown[] = [];
  const headers: unknown[] = [];
  const redirects: unknown[] = [];
  const timeouts: unknown[] = [];
  // now is the app's elapsed time; wall shifts the app's wall clock from it, as a device clock set back does.
  const clock = { now: 1_000, wall: 0 };
  // How long the network takes to answer; a send whose own timeout is shorter times out instead.
  const network = { latency: 0 };
  const held = heldTimers(clock);
  const context = vm.createContext({
    setTimeout: setup.logBox
      ? held.set
      : (run: () => void, ms?: number) => {
          const timer = setTimeout(run, ms);
          appTimers.add(timer);
          return timer;
        },
    clearTimeout: setup.logBox ? held.clear : clearTimeout,
    AbortController,
    Promise,
    TypeError,
    Error,
    String,
    JSON,
    Date: { now: () => clock.now + clock.wall },
    performance: { now: () => clock.now },
    __sent: sent,
    __bodies: bodies,
    __headers: headers,
    __redirects: redirects,
    __timeouts: timeouts,
    __network: network,
  });
  vm.runInContext(
    `
    function XMLHttpRequest() {
      this.readyState = 0; this.status = 0; this._sent = false; this._aborted = false;
      this._requestId = null; this._response = ''; this._hasError = false; this._responseType = '';
    }
    Object.defineProperty(XMLHttpRequest.prototype, 'responseType', {
      get: function () { return this._responseType; },
      set: function (v) { this._responseType = v; },
    });
    Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {
      get: function () { return this._response; },
    });
    // As React Native's setRequestHeader: a name differing only in case replaces the earlier value.
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      (this._requestHeaders || (this._requestHeaders = {}))[String(name).toLowerCase()] = String(value);
    };
    XMLHttpRequest.prototype.open = function (method, url) {
      if (this.readyState !== 0) throw new Error('Cannot open, already sending');
      this._method = method.toUpperCase(); this._url = url; this._aborted = false;
      this.readyState = 1;
    };
    XMLHttpRequest.prototype.send = function () {
      if (this.readyState !== 1) throw new Error('Request has not been opened');
      if (this._sent) throw new Error('Request has already been sent');
      this._sent = true;
      var xhr = this;
      // As React Native's send: a FormData body is read into its parts before anything is sent.
      if (arguments[0] instanceof FormData) {
        globalThis.__parts = arguments[0].getParts();
        (globalThis.__sentParts || (globalThis.__sentParts = [])).push(globalThis.__parts);
      }
      __sent.push({ method: this._method, url: this._url });
      (globalThis.__requestHeaders || (globalThis.__requestHeaders = [])).push(this._requestHeaders || {});
      __bodies.push(arguments[0]);
      __timeouts.push(this.timeout);
      var id = 'net-' + __sent.length;
      if (this.timeout > 0 && this.timeout < __network.latency) {
        setTimeout(function () {
          if (xhr._aborted) return;
          xhr.__didCreateRequest(id);
          xhr.__didCompleteResponse(id, 'The request timed out.', true);
        }, this.timeout);
        return;
      }
      setTimeout(function () {
        if (xhr._aborted) return;
        xhr.__didCreateRequest(id);
        xhr.__didReceiveResponse(xhr._requestId, 200, {}, xhr._url);
        xhr.__didReceiveData(xhr._requestId, '{"ok":true}');
        xhr.__didCompleteResponse(xhr._requestId, '', false);
      }, __network.latency);
    };
    // As React Native's abort(): only a sent, unfinished request completes, with abort then loadend.
    XMLHttpRequest.prototype.abort = function () {
      this._aborted = true;
      var unsent = this.readyState === 0 || (this.readyState === 1 && !this._sent) || this.readyState === 4;
      this.readyState = 0; this._sent = false; this._requestId = null;
      if (!unsent) {
        this.readyState = 4;
        if (this.onabort) this.onabort();
        if (this.onloadend) this.onloadend();
      }
      this.readyState = 0; this._sent = false; this._requestId = null;
    };
    XMLHttpRequest.prototype.__didCreateRequest = function (id) { this._requestId = id; };
    XMLHttpRequest.prototype.__didReceiveResponse = function (id, status, headers, url) {
      if (id === this._requestId) { this.status = status; this.responseURL = url; this.readyState = 2; }
    };
    XMLHttpRequest.prototype.__didReceiveData = function (id, data) {
      if (id === this._requestId) { this._response = data; this.readyState = 3; }
    };
    XMLHttpRequest.prototype.__didCompleteResponse = function (id, error, timedOut) {
      if (id !== this._requestId) return;
      if (error) { this._response = error; this._hasError = true; }
      this._requestId = null; this.readyState = 4;
      if (this._hasError) { if (timedOut) { if (this.ontimeout) this.ontimeout(); } else if (this.onerror) this.onerror(); }
      else if (this.onload) this.onload();
    };
    function Response(body, init) { this.body = body; this.status = (init && init.status) || 200; this.ok = this.status < 300; }
    var AppResponse = Response;
    function FormData() { this._parts = []; }
    FormData.prototype.append = function (key, value) { this._parts.push([key, value]); };
    // React Native's getParts: a file part's name and type are read by name, and again when they are text, then
    // the part is spread.
    FormData.prototype.getParts = function () {
      return this._parts.map(function (entry) {
        var value = entry[1];
        if (!value || typeof value !== 'object' || Array.isArray(value)) return { string: String(value) };
        var headers = {};
        if (typeof value.name === 'string') headers.filename = encodeURIComponent(value.name.replace(new RegExp('/', 'g'), '_'));
        if (typeof value.type === 'string') headers['content-type'] = value.type;
        var part = Object.assign({}, value);
        part.headers = headers;
        return part;
      });
    };
    // React Native's Request: a Request given as input hands over its body and is used up.
    // A Request's headers: a Headers made from them when the app has one, as React Native's Request makes them,
    // else a record in which name-value pairs are each set.
    function copyHeaders(headers) {
      if (typeof Headers === 'function') return new Headers(headers != null ? headers : undefined);
      var out = {};
      if (Array.isArray(headers)) headers.forEach(function (pair) { out[pair[0]] = String(pair[1]); });
      else for (var k in headers) out[k] = headers[k];
      return out;
    }
    function eachHeader(headers, each) {
      if (typeof headers.forEach === 'function') headers.forEach(each);
      else for (var name in headers) each(headers[name], name);
    }
    function Request(input, options) {
      options = options || {};
      var body = options.body;
      if (input instanceof Request) {
        if (input.bodyUsed) throw new TypeError('Already read');
        this.url = input.url; this.method = input.method; this.signal = input.signal;
        if (!options.headers) this.headers = copyHeaders(input.headers);
        if (!body && input._bodyInit != null) { body = input._bodyInit; input.bodyUsed = true; }
      } else {
        this.url = String(input);
      }
      if (options.headers || !this.headers) this.headers = copyHeaders(options.headers);
      this.method = options.method || this.method || 'GET';
      this.signal = options.signal || this.signal || null;
      if ((this.method === 'GET' || this.method === 'HEAD') && body) throw new TypeError('Body not allowed for GET or HEAD requests');
      this._bodyInit = body;
      this.bodyUsed = false;
    }
    Request.prototype.clone = function () { return new Request(this, { body: this._bodyInit }); };
    function fetch(input, init) {
      return new Promise(function (resolve, reject) {
        var request = new Request(input, init);
        if (request.signal && request.signal.aborted) return reject(new Error('Aborted'));
        var xhr = new XMLHttpRequest();
        xhr.onload = function () { resolve(new AppResponse(xhr.responseText, { status: xhr.status })); };
        xhr.onerror = function () { reject(new TypeError('Network request failed')); };
        xhr.open(request.method, request.url);
        var record = {};
        eachHeader(request.headers, function (value, name) { record[name] = value; });
        __headers.push(record);
        // As React Native's fetch: a header object of the app's own is read again by name and each header set as
        // given, before the Request's headers under other names.
        var raw = init && typeof init.headers === 'object' && !(typeof Headers === 'function' && init.headers instanceof Headers);
        var names = raw ? Object.getOwnPropertyNames(init.headers) : [];
        for (var i = 0; i < names.length; i++) {
          // A name a header cannot have is refused before its value is read.
          if (names[i] === '' || /[^a-z0-9#$%&'*+.^_\`|~!-]/i.test(names[i])) throw new TypeError('Invalid character in header field name: "' + names[i] + '"');
          xhr.setRequestHeader(names[i], String(init.headers[names[i]]));
        }
        var given = names.map(function (name) { return name.toLowerCase(); });
        eachHeader(request.headers, function (value, name) { if (given.indexOf(name.toLowerCase()) < 0) xhr.setRequestHeader(name, value); });
        xhr.send(request._bodyInit);
      });
    }
    fetch.polyfill = true;
    // Expo's fetch, marked as Expo marks its built-ins: it reads each option from the options, else from a
    // Request or any object with a body, in its order, without making a Request, so it never uses one up.
    // After that it checks the signal and ends an aborted call with its own error, before it sends.
    function expoBody(from) {
      if (from != null && from instanceof Request && '_bodyInit' in from) return from._bodyInit;
      var body = from != null ? from.body : null;
      return body != null ? body : null;
    }
    // Expo's fetch reads header values at the call, into pairs; pairs it is given pass on unread.
    function expoHeaders(headers) {
      if (headers == null) return [];
      if (Array.isArray(headers)) return headers;
      return Object.entries(headers);
    }
    // Expo's fetch is an async function: an error while it reads the call is its rejection.
    function expoFetch(input, init) {
      try { return expoCall(input, init); } catch (e) { return Promise.reject(e); }
    }
    function expoCall(input, init) {
      var isRequest = input != null && typeof input === 'object' && ('body' in input || input instanceof Request);
      function option(name) { var value = init != null ? init[name] : undefined; return value != null ? value : isRequest ? input[name] : undefined; }
      var url = isRequest ? input.url : input;
      var body = expoBody(init);
      if (body == null && isRequest) body = expoBody(input);
      var signal = option('signal');
      var redirect = option('redirect');
      var method = option('method');
      option('credentials');
      var headers = expoHeaders(option('headers'));
      return Promise.resolve().then(function () {
        if (signal && signal.aborted) throw new Error('fetch failed: The operation was aborted.');
        return new Promise(function (resolve, reject) {
          var xhr = new XMLHttpRequest();
          xhr.onload = function () { resolve(new AppResponse(xhr.responseText, { status: xhr.status })); };
          xhr.onerror = function () { reject(new TypeError('Network request failed')); };
          xhr.open(method || 'GET', String(url));
          __headers.push(headers);
          __redirects.push(redirect || 'follow');
          xhr.send(body);
        });
      });
    }
    Object.defineProperty(expoFetch, Symbol.for('expo.builtin'), { value: true });
    globalThis.__expoFetch = expoFetch;
    globalThis.XMLHttpRequest = XMLHttpRequest;
    globalThis.Response = Response;
    globalThis.FormData = FormData;
    globalThis.Request = Request;
    globalThis.fetch = fetch;
    globalThis.__originalFetch = fetch;
    globalThis.__originalSend = XMLHttpRequest.prototype.send;
    `,
    context,
  );
  const run = (expression: string): unknown => vm.runInContext(expression, context);
  const logBox = run(
    `${LOG_BOX}(${JSON.stringify(setup.logBox ?? { dev: false })})`,
  ) as LogBoxStandIn;
  if (!setup.logBox) run('delete globalThis.__DEV__; delete globalThis.__r;');
  // Values made in the app's realm compared as plain data.
  const read = (expression: string): unknown =>
    JSON.parse(JSON.stringify(run(expression)) ?? 'null');
  return {
    context,
    sent,
    bodies,
    headers,
    timeouts,
    clock,
    network,
    logBox,
    // Moves the app's clock and runs the timers due by then; only with a logBox setup.
    pass: held.pass,
    timersWaiting: () => held.waiting.size,
    run,
    read,
    evaluate: async (expression: string) => ({ value: read(expression) }),
    fetch: (url: string, init?: Record<string, unknown>) =>
      run(
        `fetch(${JSON.stringify(url)}, ${init ? JSON.stringify(init) : 'undefined'})`,
      ) as Promise<{
        status: number;
        body: string;
      }>,
    xhr(method: string, url: string, responseType = '') {
      return new Promise<{ event: string; status: number; text: string; xhr: unknown }>(
        (resolve) => {
          const xhr = run('new XMLHttpRequest()') as Record<string, unknown> & {
            open(m: string, u: string): void;
            send(): void;
          };
          xhr.responseType = responseType;
          xhr.onload = () =>
            resolve({
              event: 'load',
              status: xhr.status as number,
              text: xhr.responseText as string,
              xhr,
            });
          xhr.onerror = () =>
            resolve({
              event: 'error',
              status: xhr.status as number,
              text: xhr.responseText as string,
              xhr,
            });
          xhr.open(method, url);
          xhr.send();
        },
      );
    },
  };
}

function rule(
  key: string,
  fault: Pick<RequestFault, 'scope' | 'count' | 'method' | 'match' | 'action'>,
) {
  return {
    key,
    scope: fault.scope,
    method: fault.method ?? null,
    match: fault.match,
    action: fault.action,
    matched: 0,
    remaining: fault.scope === 'next' ? (fault.count ?? 1) : null,
  };
}

function arm(app: ReturnType<typeof appRuntime>, ...rules: ReturnType<typeof rule>[]) {
  const caps = app.read(installExpression('run-1')) as Record<string, unknown>;
  delete caps.fresh;
  assert.deepEqual(caps, {
    state: 'ok',
    fetch: true,
    fetchCanFail: true,
    xhr: true,
    xhrCanFail: true,
  });
  for (const one of rules)
    assert.equal(
      (app.read(addExpression('run-1', one, REQUEST_FAULT_LEASE_MS)) as { state: string }).state,
      'ok',
    );
}

const counts = (app: ReturnType<typeof appRuntime>) =>
  (app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)) as { counts: unknown }).counts;

test('a fetch over XMLHttpRequest fails once with the status, and the next one reaches the network', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  const failed = await app.fetch('https://api.example/v1/save', { method: 'POST' });
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  const passed = await app.fetch('https://api.example/v1/save', { method: 'POST' });
  assert.equal(passed.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/v1/save' },
  ]);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a fetch fails with a network error the way the app sees an offline request', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/home', action: { kind: 'network-error' } }));
  await assert.rejects(app.fetch('https://api.example/home'), (error: Error) => {
    assert.equal(error.name, 'TypeError');
    assert.equal(error.message, 'Network request failed');
    return true;
  });
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a shaped fetch failure uses up its Request, so a retry with the same Request fails as after a real failure', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', { scope: 'next', match: '/sync', action: { kind: 'network-error' } }),
  );
  const outcome = (expression: string) =>
    (app.run(expression) as Promise<{ status: number }>).then(
      (response) => `status ${response.status}`,
      (error: Error) => `${error.name}: ${error.message}`,
    );
  app.run(`globalThis.save = new Request('https://api.example/save', { method: 'POST', body: 'write' });
    globalThis.sync = new Request('https://api.example/sync', { method: 'POST', body: 'write' });`);
  assert.equal(await outcome('fetch(save)'), 'status 503');
  assert.equal(app.run('save.bodyUsed'), true);
  assert.equal(await outcome('fetch(save)'), 'TypeError: Already read');
  assert.equal(await outcome('fetch(sync)'), 'TypeError: Network request failed');
  assert.equal(app.run('sync.bodyUsed'), true);
  assert.equal(await outcome('fetch(sync)'), 'TypeError: Already read');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 1, remaining: 0 },
  ]);
});

test('on a fetch that never uses up a Request, such as Expo’s, a shaped failure leaves the Request unused', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      count: 2,
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', { scope: 'next', match: '/sync', action: { kind: 'network-error' } }),
  );
  const outcome = (expression: string) =>
    (app.run(expression) as Promise<{ status: number }>).then(
      (response) => `status ${response.status}`,
      (error: Error) => `${error.name}: ${error.message}`,
    );
  app.run(`globalThis.save = new Request('https://api.example/save', { method: 'POST', body: 'write' });
    globalThis.sync = new Request('https://api.example/sync', { method: 'POST', body: 'write' });`);
  assert.equal(await outcome('fetch(save)'), 'status 503');
  assert.equal(await outcome('fetch(save)'), 'status 503');
  assert.equal(app.run('save.bodyUsed'), false);
  assert.equal(await outcome('fetch(sync)'), 'TypeError: Network request failed');
  assert.equal(app.run('sync.bodyUsed'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.equal(await outcome('fetch(save)'), 'status 200');
  assert.equal(await outcome('fetch(sync)'), 'status 200');
  assert.deepEqual(app.bodies, ['write', 'write']);
});

test('on a fetch that never uses up a Request, a delayed Request stays unused and is sent with its body', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 1 },
    }),
  );
  app.run(`globalThis.save = new Request('https://api.example/save', { method: 'POST', body: 'write', headers: { 'x-at': 'call' } });
    globalThis.__held = fetch(save);
    save.headers['x-at'] = 'after';`);
  assert.equal(app.run('save.bodyUsed'), false);
  assert.deepEqual(app.bodies, []);
  assert.equal((await (app.run('globalThis.__held') as Promise<{ status: number }>)).status, 200);
  assert.deepEqual(app.read('__headers'), [[['x-at', 'call']]]);
  assert.equal((await (app.run('fetch(save)') as Promise<{ status: number }>)).status, 200);
  assert.equal(app.run('save.bodyUsed'), false);
  assert.deepEqual(app.bodies, ['write', 'write']);
});

test('on a fetch that never uses up a Request, a delayed Request with an empty body stays unused', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 1 },
    }),
  );
  app.run(`globalThis.save = new Request('https://api.example/save', { method: 'POST', body: '' });
    globalThis.__held = fetch(save);`);
  assert.equal(app.run('save.bodyUsed'), false);
  assert.equal((await (app.run('globalThis.__held') as Promise<{ status: number }>)).status, 200);
  assert.equal(app.run('save.bodyUsed'), false);
  assert.deepEqual(app.bodies, ['']);
});

const EXPO_ABORT_RULES = [
  { kind: 'status', status: 503 },
  { kind: 'network-error' },
  { kind: 'delay', ms: 1 },
] as const;

// A call whose getter aborts it: its body getter aborts its signal or puts an aborted signal on the options,
// or its headers getter, or one header's value, read after the signal, aborts that signal.
function abortingCall(
  app: ReturnType<typeof appRuntime>,
  how: 'abort' | 'install' | 'headers' | 'header-value',
) {
  if (how === 'header-value')
    return app.run(`(function () {
      var controller = new AbortController();
      var headers = {};
      Object.defineProperty(headers, 'x-at', { enumerable: true, get: function () { controller.abort(); return 'call'; } });
      return fetch('https://api.example/save', { method: 'POST', body: 'write', signal: controller.signal, headers: headers });
    })()`) as Promise<unknown>;
  const getter = how === 'headers' ? 'headers' : 'body';
  return app.run(`(function () {
    var controller = new AbortController();
    var init = { method: 'POST' };
    ${how === 'install' ? '' : 'init.signal = controller.signal;'}
    ${how === 'headers' ? "init.body = 'write';" : ''}
    Object.defineProperty(init, '${getter}', { enumerable: true, get: function () {
      controller.abort();
      ${how === 'install' ? 'init.signal = controller.signal;' : ''}
      return ${how === 'headers' ? '{}' : "'write'"};
    } });
    return fetch('https://api.example/save', init);
  })()`) as Promise<unknown>;
}

const settled = (promise: Promise<unknown>) =>
  promise.then(
    (response) => `status ${(response as { status: number }).status}`,
    (error: Error) => `${error.name}: ${error.message}`,
  );

test('on Expo’s fetch, a getter that aborts a call ends it as Expo’s fetch does, for every rule', async () => {
  for (const [how, make] of (['abort', 'install', 'headers', 'header-value'] as const).map(
    (how) =>
      [
        how,
        () => {
          const app = appRuntime();
          app.run('globalThis.fetch = __expoFetch');
          return app;
        },
      ] as const,
  )) {
    const plain = make();
    const unshaped = await settled(abortingCall(plain, how));
    assert.equal(unshaped, 'Error: fetch failed: The operation was aborted.');
    assert.deepEqual(JSON.parse(JSON.stringify(plain.sent)), []);
    for (const action of EXPO_ABORT_RULES) {
      const app = make();
      arm(app, rule('a:1', { scope: 'next', match: '/save', action }));
      assert.equal(await settled(abortingCall(app, how)), unshaped, `${how} ${action.kind}`);
      assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [], `${how} ${action.kind}`);
      assert.deepEqual(
        counts(app),
        [{ key: 'a:1', matched: 0, remaining: 1 }],
        `${how} ${action.kind}`,
      );
    }
  }
});

test('on Expo’s fetch, a held request aborted while it waits ends with Expo’s own error and is never sent', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 50 } }));
  const held = app.run(`(function () {
    var controller = new AbortController();
    var call = fetch('https://api.example/save', { method: 'POST', body: 'write', signal: controller.signal });
    controller.abort();
    return call;
  })()`) as Promise<unknown>;
  assert.equal(await settled(held), 'Error: fetch failed: The operation was aborted.');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('on Expo’s fetch, a delayed Request with a public body and a redirect is sent as Expo’s fetch would send it', async () => {
  const call = `(function () {
    globalThis.save = { url: 'https://api.example/save', method: 'POST', body: 'write', redirect: 'manual', headers: { 'x-at': 'call' } };
    globalThis.made = new Request('https://api.example/save', { method: 'POST', body: 'made' });
    made.redirect = 'error';
    var first = fetch(save);
    var second = fetch(made);
    save.body = 'after'; save.redirect = 'follow'; save.headers['x-at'] = 'after';
    made.redirect = 'follow';
    return Promise.all([first, second]);
  })()`;
  const plain = appRuntime();
  plain.run('globalThis.fetch = __expoFetch');
  await (plain.run(call) as Promise<unknown>);
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      count: 2,
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 1 },
    }),
  );
  await (app.run(call) as Promise<unknown>);
  assert.deepEqual(app.bodies, ['write', 'made']);
  assert.deepEqual(app.bodies, plain.bodies);
  assert.deepEqual(app.read('__redirects'), ['manual', 'error']);
  assert.deepEqual(app.read('__redirects'), plain.read('__redirects'));
  assert.deepEqual(app.read('__headers'), [[['x-at', 'call']], []]);
  assert.equal(app.run('made.bodyUsed'), false);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 2, remaining: 0 }]);
});

// Each Expo case runs on stock Expo fetch and under each rule, so the shaped outcome can be held against it.
async function onExpo(
  rules: readonly Parameters<typeof rule>[1][],
  call: string,
): Promise<{ outcome: string; sent: Sent[]; headers: unknown; reads: unknown; counts: unknown }[]> {
  const results = [];
  for (const fault of [null, ...rules]) {
    const app = appRuntime();
    app.run('globalThis.fetch = __expoFetch; globalThis.__reads = 0;');
    if (fault) arm(app, rule('a:1', fault));
    const outcome = await settled(app.run(call) as Promise<unknown>);
    await new Promise((resolve) => setTimeout(resolve, 5));
    results.push({
      outcome,
      sent: JSON.parse(JSON.stringify(app.sent)) as Sent[],
      headers: app.read('__headers'),
      reads: app.run('__reads'),
      counts: fault ? counts(app) : null,
    });
  }
  return results;
}

const EXPO_SAVE_RULES = [
  { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } },
  { scope: 'next', match: '/save', action: { kind: 'network-error' } },
  { scope: 'next', match: '/save', action: { kind: 'delay', ms: 1 } },
  { scope: 'next', match: '/other', action: { kind: 'status', status: 503 } },
] as const;

test('on Expo’s fetch, a signal read once as aborted ends the call even when a second read would not', async () => {
  const results = await onExpo(
    EXPO_SAVE_RULES,
    `(function () {
      var done = new AbortController(); done.abort();
      var live = new AbortController();
      var init = { method: 'POST', body: 'write' };
      Object.defineProperty(init, 'signal', { enumerable: true, get: function () { __reads++; return __reads === 1 ? done.signal : live.signal; } });
      return fetch('https://api.example/save', init);
    })()`,
  );
  for (const [i, result] of results.entries()) {
    assert.equal(result.outcome, 'Error: fetch failed: The operation was aborted.', `case ${i}`);
    assert.deepEqual(result.sent, [], `case ${i}`);
    assert.equal(result.reads, 1, `case ${i}`);
    if (result.counts)
      assert.deepEqual(result.counts, [{ key: 'a:1', matched: 0, remaining: 1 }], `case ${i}`);
  }
});

test('on Expo’s fetch, a Request method read once decides both the match and the method sent', async () => {
  const results = await onExpo(
    [
      ...EXPO_SAVE_RULES.slice(0, 3).map((fault) => ({ ...fault, method: 'POST' })),
      { scope: 'next', method: 'DELETE', match: '/save', action: { kind: 'delay', ms: 1 } },
    ],
    `(function () {
      var save = { url: 'https://api.example/save', body: 'write' };
      Object.defineProperty(save, 'method', { enumerable: true, get: function () { __reads++; return __reads === 1 ? 'POST' : 'DELETE'; } });
      return fetch(save);
    })()`,
  );
  const outcomes = [
    'status 200',
    'status 503',
    'TypeError: Network request failed',
    'status 200',
    'status 200',
  ];
  const sent = [
    [{ method: 'POST', url: 'https://api.example/save' }],
    [],
    [],
    [{ method: 'POST', url: 'https://api.example/save' }],
  ];
  for (const [i, result] of results.entries()) {
    assert.equal(result.outcome, outcomes[i], `case ${i}`);
    assert.deepEqual(result.sent, sent[i] ?? sent[0], `case ${i}`);
    assert.equal(result.reads, 1, `case ${i}`);
  }
  assert.deepEqual(results[4]?.counts, [{ key: 'a:1', matched: 0, remaining: 1 }]);
});

test('on Expo’s fetch, a getter that throws rejects the call with its error and spends no rule', async () => {
  for (const call of [
    `(function () {
      var init = { method: 'POST' };
      Object.defineProperty(init, 'body', { enumerable: true, get: function () { __reads++; throw new Error('boom'); } });
      return fetch('https://api.example/save', init);
    })()`,
    `(function () {
      var save = { url: 'https://api.example/save', method: 'POST', body: 'write' };
      Object.defineProperty(save, 'headers', { enumerable: true, get: function () { __reads++; throw new Error('boom'); } });
      return fetch(save);
    })()`,
    `(function () {
      var headers = {};
      Object.defineProperty(headers, 'x-at', { enumerable: true, get: function () { __reads++; if (__reads === 1) throw new Error('boom'); return 'call'; } });
      return fetch('https://api.example/save', { method: 'POST', body: 'write', headers: headers });
    })()`,
  ]) {
    for (const [i, result] of (await onExpo(EXPO_SAVE_RULES.slice(0, 3), call)).entries()) {
      assert.equal(result.outcome, 'Error: boom', `case ${i}`);
      assert.deepEqual(result.sent, [], `case ${i}`);
      assert.equal(result.reads, 1, `case ${i}`);
      if (result.counts)
        assert.deepEqual(result.counts, [{ key: 'a:1', matched: 0, remaining: 1 }], `case ${i}`);
    }
  }
});

test('on Expo’s fetch, an abort event that leaves the signal unaborted ends a held request without sending', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 50 } }));
  app.run(`globalThis.__controller = new AbortController();
    globalThis.__held = fetch('https://api.example/save', { method: 'POST', body: 'write', signal: __controller.signal });`);
  const signal = app.run('__controller.signal') as AbortSignal;
  signal.dispatchEvent(new Event('abort'));
  assert.equal(signal.aborted, false);
  assert.equal(
    await settled(app.run('__held') as Promise<unknown>),
    'Error: fetch failed: The operation was aborted.',
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('on Expo’s fetch, a header an earlier header getter hides is not sent, matched or held', async () => {
  const results = await onExpo(
    [
      { scope: 'next', match: '/other', action: { kind: 'status', status: 503 } },
      { scope: 'next', match: '/save', action: { kind: 'delay', ms: 1 } },
    ],
    `(function () {
      var headers = {};
      Object.defineProperty(headers, 'x-first', { enumerable: true, configurable: true, get: function () {
        __reads++;
        Object.defineProperty(headers, 'x-hidden', { enumerable: false });
        return 'one';
      } });
      Object.defineProperty(headers, 'x-hidden', { enumerable: true, configurable: true, writable: true, value: 'two' });
      return fetch('https://api.example/save', { method: 'POST', body: 'write', headers: headers });
    })()`,
  );
  for (const [i, result] of results.entries()) {
    assert.equal(result.outcome, 'status 200', `case ${i}`);
    assert.equal(result.reads, 1, `case ${i}`);
    assert.equal(result.sent.length, 1, `case ${i}`);
    assert.deepEqual(result.headers, [[['x-first', 'one']]], `case ${i}`);
  }
});

test('on Expo’s fetch, a held request ended by an abort reaches Expo only with the signal checked as aborted', async () => {
  const app = appRuntime();
  app.run('globalThis.fetch = __expoFetch');
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 50 } }));
  app.run(`globalThis.__controller = new AbortController();
    globalThis.__held = fetch('https://api.example/save', { method: 'POST', body: 'write', signal: __controller.signal });
    var Real = AbortController;
    globalThis.AbortController = function () {
      var done = new Real(); done.abort();
      var live = new Real();
      var reads = 0;
      Object.defineProperty(this, 'signal', { get: function () { reads++; return reads === 1 ? done.signal : live.signal; } });
      this.abort = function () {};
    };
    __controller.abort();`);
  assert.equal(
    await settled(app.run('__held') as Promise<unknown>),
    'Error: fetch failed: The operation was aborted.',
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

const renewed = (app: ReturnType<typeof appRuntime>) =>
  app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)) as Record<string, unknown>;

// An app's own wrapper in place of the global fetch, forwarding to the fetch given, its marks not copied.
function wrappedFetch(forwardTo: string) {
  const app = appRuntime();
  app.run(`globalThis.__forward = ${forwardTo};
    globalThis.fetch = function (input, init) { return __forward(input, init); };`);
  return app;
}

test('a request a rule matches through an app’s wrapper in front of React Native’s fetch goes on unshaped and stops the run, and React Native uses up the Request on its own', async () => {
  for (const action of EXPO_ABORT_RULES) {
    const app = wrappedFetch('__originalFetch');
    arm(app, rule('a:1', { scope: 'next', method: 'POST', match: '/save', action }));
    app.run(
      `globalThis.save = new Request('https://api.example/save', { method: 'POST', body: 'write' });`,
    );
    assert.equal(
      await settled(app.run('fetch(save)') as Promise<unknown>),
      'status 200',
      action.kind,
    );
    assert.equal(app.run('save.bodyUsed'), true, action.kind);
    assert.equal(
      await settled(app.run('fetch(save)') as Promise<unknown>),
      'TypeError: Already read',
      action.kind,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [{ method: 'POST', url: 'https://api.example/save' }],
      action.kind,
    );
    assert.deepEqual(
      renewed(app),
      { state: 'ok', counts: [{ key: 'a:1', matched: 0, remaining: 1 }], unknownFetch: ['a:1'] },
      action.kind,
    );
  }
});

// An app's own mock in front of Expo's installed fetch, as an app's test build has: it answers the like
// route itself from the options it is given, a Request alone being a GET there, and ignores the signal.
function mockedApp() {
  const app = appRuntime();
  app.run(`globalThis.__likes = 0;
    globalThis.__mockCalls = 0;
    globalThis.__seen = [];
    globalThis.fetch = function (input, init) {
      __mockCalls++;
      __seen.push([input, init]);
      var url = typeof input === 'string' ? input : input.url;
      if (url.slice(-5) !== '/like') return __expoFetch(input, init);
      if (((init && init.method) || 'GET') !== 'POST') return Promise.resolve(new Response('{}', { status: 404 }));
      __likes++;
      return Promise.resolve(new Response('{}', { status: 200 }));
    };`);
  return app;
}

test('an app’s own mock in front of Expo’s fetch answers each call it is passed as the app made it', async () => {
  const like = `fetch(new Request('https://api.example/feed/1/like', { method: 'POST', body: 'like' }))`;
  const abortedLike = `(function () {
    var controller = new AbortController();
    controller.abort();
    return fetch(new Request('https://api.example/feed/1/like', { method: 'POST', body: 'like', signal: controller.signal }));
  })()`;
  const cases = [
    {
      call: like,
      fault: { scope: 'next', match: '/other', action: { kind: 'status', status: 503 } },
    },
    {
      call: like,
      fault: { scope: 'next', method: 'POST', match: '/like', action: { kind: 'delay', ms: 1 } },
    },
    {
      call: abortedLike,
      fault: { scope: 'next', match: '/other', action: { kind: 'status', status: 503 } },
    },
  ] as const;
  for (const { call, fault } of cases) {
    const plain = mockedApp();
    const stock = [await settled(plain.run(call) as Promise<unknown>), plain.run('__likes')];
    assert.deepEqual(stock, ['status 404', 0]);
    const app = mockedApp();
    arm(app, rule('a:1', fault));
    const outcome = await settled(app.run(call) as Promise<unknown>);
    assert.deepEqual([outcome, app.run('__likes')], stock, `${fault.match} ${fault.action.kind}`);
  }
});

test('a call no rule shapes through an app’s wrapper in front of Expo’s fetch has its body and headers read only by the app', async () => {
  const call = `(function () {
    globalThis.__bodyReads = 0;
    globalThis.__headerReads = 0;
    var init = { method: 'POST' };
    Object.defineProperty(init, 'body', { enumerable: true, get: function () { __bodyReads++; return __bodyReads === 1 ? 'first' : 'second'; } });
    Object.defineProperty(init, 'headers', { enumerable: true, get: function () { __headerReads++; return {}; } });
    return fetch('https://api.example/save', init);
  })()`;
  for (const fault of [
    null,
    { scope: 'next', match: '/other', action: { kind: 'status', status: 503 } },
  ] as const) {
    const app = wrappedFetch('__expoFetch');
    if (fault) arm(app, rule('a:1', fault));
    assert.equal(await settled(app.run(call) as Promise<unknown>), 'status 200');
    assert.deepEqual(
      [app.run('__bodyReads'), app.run('__headerReads'), app.bodies],
      [1, 1, ['first']],
      fault ? 'unmatched' : 'no rule',
    );
    if (fault) assert.equal('unknownFetch' in renewed(app), false);
  }
});

test('a request a rule matches through an app’s own wrapper in front of Expo’s fetch goes on as the app made it, unshaped and unspent, and each answer names the rule until finish', async () => {
  const like = `(function () {
    globalThis.like = new Request('https://api.example/feed/1/like', { method: 'POST', body: 'like' });
    return fetch(like);
  })()`;
  const plain = mockedApp();
  assert.equal(await settled(plain.run(like) as Promise<unknown>), 'status 404');
  // A delay the wrapper honoured would hold the call for a minute; it goes on at once instead.
  for (const action of [...EXPO_ABORT_RULES.slice(0, 2), { kind: 'delay', ms: 60_000 }] as const) {
    const app = mockedApp();
    arm(app, rule('a:1', { scope: 'next', method: 'POST', match: '/like', action }));
    assert.equal('unknownFetch' in renewed(app), false, action.kind);
    assert.equal(await settled(app.run(like) as Promise<unknown>), 'status 404', action.kind);
    assert.equal(
      app.run('__seen.length === 1 && __seen[0][0] === like && __seen[0][1] === undefined'),
      true,
      action.kind,
    );
    assert.equal(app.run('like.bodyUsed'), false, action.kind);
    const unspent = [{ key: 'a:1', matched: 0, remaining: 1 }];
    assert.deepEqual(
      renewed(app),
      { state: 'ok', counts: unspent, unknownFetch: ['a:1'] },
      action.kind,
    );
    assert.equal(await settled(app.run(like) as Promise<unknown>), 'status 404', action.kind);
    assert.equal(app.run('__mockCalls'), 2, action.kind);
    const finished = { state: 'ok', counts: unspent, unknownFetch: ['a:1'] };
    assert.deepEqual(app.read(finishExpression('run-1')), finished, action.kind);
    assert.deepEqual(app.read(finishExpression('run-1')), finished, action.kind);
    // A later install starts without the earlier run's mark.
    arm(app, rule('a:2', { scope: 'next', match: '/other', action }));
    assert.equal('unknownFetch' in renewed(app), false, action.kind);
  }
  // Expo's own fetch and React Native's carry their own marks, so their matched requests are shaped, with no stop.
  for (const make of [
    () => {
      const app = appRuntime();
      app.run('globalThis.fetch = __expoFetch');
      return app;
    },
    () => appRuntime(),
  ]) {
    const app = make();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
    );
    assert.equal(
      await settled(app.fetch('https://api.example/save', { method: 'POST', body: 'write' })),
      'status 503',
    );
    assert.deepEqual(renewed(app), {
      state: 'ok',
      counts: [{ key: 'a:1', matched: 1, remaining: 0 }],
    });
  }
});

test('once a request through an unknown fetch stops the run, nothing more is shaped: not the call it forwards later, nor a direct XMLHttpRequest', async () => {
  const every = rule('a:1', {
    scope: 'every',
    match: '/save',
    action: { kind: 'status', status: 503 },
  });
  const control = appRuntime();
  arm(control, every);
  assert.equal((await control.xhr('POST', 'https://api.example/save')).status, 503);
  const app = wrappedFetch(
    'function (input, init) { return Promise.resolve().then(function () { return __originalFetch(input, init); }); }',
  );
  const later = rule('a:2', {
    scope: 'next',
    match: '/later',
    action: { kind: 'status', status: 503 },
  });
  arm(app, every, later);
  assert.equal(
    await settled(
      app.run(
        `fetch('https://api.example/save', { method: 'POST', body: 'write' })`,
      ) as Promise<unknown>,
    ),
    'status 200',
  );
  assert.equal((await app.xhr('POST', 'https://api.example/save')).status, 200);
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [
      { key: 'a:1', matched: 0, remaining: null },
      { key: 'a:2', matched: 0, remaining: 1 },
    ],
    unknownFetch: ['a:1'],
  });
  // A request after the stop that only a later rule matches goes out too, and that rule's total is not known.
  assert.equal((await app.xhr('POST', 'https://api.example/later')).status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
    { method: 'POST', url: 'https://api.example/save' },
    { method: 'POST', url: 'https://api.example/later' },
  ]);
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [
      { key: 'a:1', matched: 0, remaining: null },
      { key: 'a:2', matched: 0, remaining: 1 },
    ],
    unknownFetch: ['a:1', 'a:2'],
  });
});

test('a call to an unknown fetch whose method or URL is a getter goes on with the getter unread, as with no rule, and stops the run on each rule its known URL or method leaves possible', async () => {
  const calls = {
    method: `(function () {
      globalThis.__getterReads = 0;
      var init = {};
      Object.defineProperty(init, 'method', { enumerable: true, get: function () { return __getterReads++ === 0 ? 'GET' : 'POST'; } });
      return fetch('https://api.example/feed/1/like', init);
    })()`,
    url: `(function () {
      globalThis.__getterReads = 0;
      var input = {};
      Object.defineProperty(input, 'url', { get: function () { __getterReads++; return 'https://api.example/feed/1/like'; } });
      return fetch(input, { method: 'POST' });
    })()`,
  };
  const outcome = async (app: ReturnType<typeof appRuntime>, call: string) => [
    await settled(app.run(call) as Promise<unknown>),
    app.run('__likes'),
    app.run('__getterReads'),
    app.run('__mockCalls'),
  ];
  for (const [name, call] of Object.entries(calls)) {
    const stock = await outcome(mockedApp(), call);
    assert.deepEqual(stock, name === 'method' ? ['status 404', 0, 1, 1] : ['status 200', 1, 1, 1]);
    const app = mockedApp();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/like',
        action: { kind: 'status', status: 503 },
      }),
      rule('a:2', { scope: 'next', match: '/other', action: { kind: 'delay', ms: 60_000 } }),
    );
    assert.deepEqual(await outcome(app, call), stock, name);
    assert.deepEqual(
      renewed(app),
      {
        state: 'ok',
        counts: [
          { key: 'a:1', matched: 0, remaining: 1 },
          { key: 'a:2', matched: 0, remaining: 1 },
        ],
        // With the method behind a getter, the known /like URL rules out the /other rule. With the URL behind a
        // getter, the known POST rules out neither.
        unknownFetch: name === 'method' ? ['a:1'] : ['a:1', 'a:2'],
      },
      name,
    );
  }
});

test('a call to an unknown fetch that a known URL rules out leaves the run going, and a later direct XMLHttpRequest is shaped', async () => {
  const app = wrappedFetch('__originalFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  assert.equal(
    await settled(
      app.run(`(function () {
        var init = {};
        Object.defineProperty(init, 'method', { enumerable: true, get: function () { return 'GET'; } });
        return fetch('https://api.example/health', init);
      })()`) as Promise<unknown>,
    ),
    'status 200',
  );
  assert.equal('unknownFetch' in renewed(app), false);
  assert.equal((await app.xhr('POST', 'https://api.example/save')).status, 503);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a mock that only inherits a fetch’s mark, shows one through a getter, or carries both marks, is not taken for either fetch', async () => {
  const like = `fetch('https://api.example/feed/1/like', { method: 'POST', body: 'like' })`;
  const failLike = rule('a:1', {
    scope: 'next',
    method: 'POST',
    match: '/like',
    action: { kind: 'status', status: 503 },
  });
  for (const [name, setup] of Object.entries({
    'inherits React Native’s mark': 'Object.setPrototypeOf(fetch, __originalFetch)',
    'inherits Expo’s mark': 'Object.setPrototypeOf(fetch, __expoFetch)',
    'polyfill getter':
      "Object.defineProperty(fetch, 'polyfill', { get: function () { return true; } })",
    'Expo mark getter':
      "Object.defineProperty(fetch, Symbol.for('expo.builtin'), { get: function () { return true; } })",
    'both own marks': "fetch.polyfill = true; fetch[Symbol.for('expo.builtin')] = true",
  })) {
    const app = mockedApp();
    app.run(setup);
    arm(app, failLike);
    assert.equal(await settled(app.run(like) as Promise<unknown>), 'status 200', name);
    assert.equal(app.run('__likes'), 1, name);
    assert.deepEqual(
      renewed(app),
      { state: 'ok', counts: [{ key: 'a:1', matched: 0, remaining: 1 }], unknownFetch: ['a:1'] },
      name,
    );
  }
  for (const fetch of ['__originalFetch', '__expoFetch']) {
    const app = appRuntime();
    app.run(`globalThis.fetch = ${fetch}`);
    arm(app, failLike);
    assert.equal(await settled(app.run(like) as Promise<unknown>), 'status 503', fetch);
    assert.equal('unknownFetch' in renewed(app), false, fetch);
  }
});

test('a matching call an unknown fetch makes to the global fetch while it handles another goes out once, unshaped, and stops the run', async () => {
  const app = appRuntime();
  app.run(`globalThis.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input.url;
    if (url.slice(-7) === '/health') globalThis.fetch('https://api.example/save', { method: 'POST', body: 'write' });
    return __originalFetch(input, init);
  };`);
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  assert.equal(
    await settled(app.run(`fetch('https://api.example/health')`) as Promise<unknown>),
    'status 200',
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
    { method: 'GET', url: 'https://api.example/health' },
  ]);
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [{ key: 'a:1', matched: 0, remaining: 1 }],
    unknownFetch: ['a:1'],
  });
});

test('a call to an unknown fetch whose options have an endless prototype chain ends the lookup and stops the run', async () => {
  const app = wrappedFetch('__originalFetch');
  // POST only: a lookup that ended as if no method were given would read GET and leave this rule out.
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  // The chain ends after BACKSTOP steps, so a lookup with no limit of its own ends the test instead of hanging it.
  const BACKSTOP = 10_000;
  assert.equal(
    await settled(
      app.run(`(function () {
        globalThis.__protoSteps = 0;
        var init = new Proxy({}, { getPrototypeOf: function () {
          return ++__protoSteps < ${BACKSTOP} ? init : null;
        } });
        var sent = fetch('https://api.example/save', init);
        globalThis.__stepsAtCall = __protoSteps;
        return sent;
      })()`) as Promise<unknown>,
    ),
    'status 200',
  );
  const steps = app.run('__stepsAtCall') as number;
  assert.ok(steps > 0 && steps < 100, `${steps} prototype steps`);
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [{ key: 'a:1', matched: 0, remaining: 1 }],
    unknownFetch: ['a:1'],
  });
});

test('a matching request an unknown fetch sends itself while it handles another goes out once, unshaped, and stops the run', async () => {
  const sends = {
    XMLHttpRequest: `var xhr = new XMLHttpRequest();
      xhr.open('POST', 'https://api.example/save');
      xhr.send('write');`,
    'saved React Native fetch': `__originalFetch('https://api.example/save', { method: 'POST', body: 'write' });`,
  };
  for (const [name, send] of Object.entries(sends)) {
    const app = appRuntime();
    app.run(`globalThis.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : input.url;
      if (url.slice(-7) === '/health') { ${send} }
      return __originalFetch(input, init);
    };`);
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
    );
    assert.equal(
      await settled(app.run(`fetch('https://api.example/health')`) as Promise<unknown>),
      'status 200',
      name,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [
        { method: 'POST', url: 'https://api.example/save' },
        { method: 'GET', url: 'https://api.example/health' },
      ],
      name,
    );
    assert.deepEqual(
      renewed(app),
      { state: 'ok', counts: [{ key: 'a:1', matched: 0, remaining: 1 }], unknownFetch: ['a:1'] },
      name,
    );
  }
});

test('once the lease ran out, a call to an unknown fetch goes on with nothing about it read', async () => {
  const app = wrappedFetch('__originalFetch');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal(
    await settled(
      app.run(`(function () {
        globalThis.__traps = [];
        var init = new Proxy({ method: 'POST', body: 'write' }, {
          getOwnPropertyDescriptor: function (target, key) {
            __traps.push(String(key));
            return Object.getOwnPropertyDescriptor(target, key);
          },
          getPrototypeOf: function (target) {
            __traps.push('prototype');
            return Object.getPrototypeOf(target);
          },
        });
        var sent = fetch('https://api.example/save', init);
        globalThis.__trapsAtCall = __traps.slice();
        return sent;
      })()`) as Promise<unknown>,
    ),
    'status 200',
  );
  assert.equal(app.run('__trapsAtCall.join()'), '');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
  const reply = renewed(app) as Record<string, unknown>;
  assert.equal('unknownFetch' in reply, false);
  assert.equal(reply.lapsed, true);
});

test('a save a getter starts while its own aborted save is made takes the next rule, and nothing reaches the server', async () => {
  const apps = {
    'React Native': () => appRuntime(),
    Expo: () => {
      const app = appRuntime();
      app.run('globalThis.fetch = __expoFetch');
      return app;
    },
  };
  for (const [name, make] of Object.entries(apps)) {
    const app = make();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
    );
    app.run(`(function () {
      var controller = new AbortController();
      var init = { method: 'POST', signal: controller.signal };
      Object.defineProperty(init, 'body', { enumerable: true, get: function () {
        if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
        controller.abort();
        return 'outer';
      } });
      globalThis.__outer = fetch('https://api.example/save', init);
    })()`);
    const outer = await settled(app.run('__outer') as Promise<unknown>);
    assert.ok(!outer.startsWith('status'), `${name}: ${outer}`);
    assert.equal(await settled(app.run('__inner') as Promise<unknown>), 'status 503', name);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [], name);
    assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }], name);
  }
});

test('an upload a held XMLHttpRequest’s body copy starts takes the next rule, and the request that ran out goes out at once', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/upload', action: { kind: 'delay', ms: 50 } }));
  app.run(`(function () {
    var file = { uri: 'file:///photo.jpg', type: 'image/jpeg' };
    Object.defineProperty(file, 'name', { enumerable: true, get: function () {
      if (!globalThis.__nested) {
        globalThis.__nested = new XMLHttpRequest();
        __nested.open('POST', 'https://api.example/upload');
        __nested.send('nested');
      }
      return 'photo.jpg';
    } });
    var form = new FormData();
    form.append('photo', file);
    var xhr = new XMLHttpRequest();
    xhr.open('POST', 'https://api.example/upload');
    xhr.send(form);
  })()`);
  assert.equal(app.sent.length, 1);
  assert.notEqual(app.bodies[0], 'nested');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(app.bodies.slice(1), ['nested']);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a held fetch of a URL object is sent to the address the URL had at the call', async () => {
  const apps = {
    'React Native': () => appRuntime(),
    Expo: () => {
      const app = appRuntime();
      app.run('globalThis.fetch = __expoFetch');
      return app;
    },
  };
  for (const [name, make] of Object.entries(apps)) {
    const app = make();
    app.run(`globalThis.URL = function (text) { this.href = String(text); };
      URL.prototype.toString = function () { return this.href; };`);
    arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }));
    const response = app.run(`(function () {
      var address = new URL('https://api.example/save');
      var call = fetch(address, { method: 'POST', body: 'write' });
      address.href = 'https://api.example/elsewhere';
      return call;
    })()`) as Promise<unknown>;
    assert.equal(await settled(response), 'status 200', name);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [{ method: 'POST', url: 'https://api.example/save' }],
      name,
    );
  }
});

// Every fetch a rule shapes: React Native's own and Expo's installed fetch.
const EVERY_FETCH = {
  'React Native': () => appRuntime(),
  Expo: () => {
    const app = appRuntime();
    app.run('globalThis.fetch = __expoFetch');
    return app;
  },
};

test('a held fetch is sent to the URL text its match read, though the URL converts to another later', async () => {
  for (const [name, make] of Object.entries(EVERY_FETCH)) {
    const app = make();
    app.run(`globalThis.URL = function (text) { this.href = String(text); this.reads = 0; };
      URL.prototype.toString = function () { return this.reads++ === 0 ? this.href : 'https://api.example/elsewhere'; };`);
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'delay', ms: 20 },
      }),
    );
    const response = app.run(
      `fetch(new URL('https://api.example/save'), { method: 'POST', body: 'write' })`,
    ) as Promise<unknown>;
    assert.equal(await settled(response), 'status 200', name);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [{ method: 'POST', url: 'https://api.example/save' }],
      name,
    );
  }
});

test('on React Native’s fetch, a URL object no rule matches at its first conversion goes to that URL, and a rule on the URL it would convert to next stays unspent', async () => {
  const call = `(function () {
    globalThis.URL = function (text) { this.href = String(text); this.reads = 0; };
    URL.prototype.toString = function () { return this.reads++ === 0 ? this.href : 'https://api.example/elsewhere'; };
    globalThis.__target = new URL('https://api.example/save');
    return fetch(__target, { method: 'POST', body: 'write' });
  })()`;
  const stock = appRuntime();
  assert.equal(await settled(stock.run(call) as Promise<unknown>), 'status 200');
  assert.equal(stock.run('__target.reads'), 1);
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/elsewhere',
      action: { kind: 'status', status: 503 },
    }),
  );
  assert.equal(await settled(app.run(call) as Promise<unknown>), 'status 200');
  assert.equal(app.run('__target.reads'), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), JSON.parse(JSON.stringify(stock.sent)));
  assert.deepEqual(app.bodies, ['write']);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }]);
});

test('on React Native’s fetch, a Request whose URL is empty goes on as the app made it when no rule matches it', async () => {
  const calls = {
    aborted: `(function () {
      var done = new AbortController(); done.abort();
      globalThis.__request = new Request('', { method: 'POST', body: 'write', signal: done.signal });
      return fetch(__request);
    })()`,
    live: `(function () {
      globalThis.__request = new Request('', { method: 'POST', body: 'write' });
      return fetch(__request);
    })()`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const outcome = async (on: ReturnType<typeof appRuntime>) => [
      await settled(on.run(call) as Promise<unknown>),
      on.run('__request.bodyUsed'),
      JSON.parse(JSON.stringify(on.sent)),
      on.bodies.slice(),
    ];
    const stock = await outcome(appRuntime());
    const app = appRuntime();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
    );
    assert.deepEqual(await outcome(app), stock, name);
    assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }], name);
  }
});

test('a lease that runs out while a matched request is made leaves it unshaped and its rule unspent, and the next read reports the lapse', async () => {
  const lapsedOnce = {
    state: 'ok',
    counts: [{ key: 'a:1', matched: 0, remaining: 1 }],
    lapsed: true,
  };
  const apps = {
    'React Native': EVERY_FETCH['React Native'],
    Expo: EVERY_FETCH.Expo,
  };
  for (const [name, make] of Object.entries(apps)) {
    for (const action of [
      { kind: 'status', status: 503 },
      { kind: 'delay', ms: 20 },
    ] as const) {
      const when = `${name}, ${action.kind}`;
      const app = make();
      (app.context as Record<string, unknown>).__lapse = () => {
        app.clock.now += REQUEST_FAULT_LEASE_MS;
      };
      arm(app, rule('a:1', { scope: 'next', method: 'POST', match: '/save', action }));
      const response = app.run(`(function () {
        var init = { method: 'POST' };
        Object.defineProperty(init, 'body', { enumerable: true, get: function () { __lapse(); return 'write'; } });
        return fetch('https://api.example/save', init);
      })()`) as Promise<unknown>;
      assert.equal(await settled(response), 'status 200', when);
      assert.deepEqual(app.bodies, ['write'], when);
      assert.deepEqual(
        app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)),
        lapsedOnce,
        when,
      );
    }
  }
  const app = appRuntime();
  (app.context as Record<string, unknown>).__lapse = () => {
    app.clock.now += REQUEST_FAULT_LEASE_MS;
  };
  arm(app, rule('a:1', { scope: 'next', match: '/upload', action: { kind: 'delay', ms: 50 } }));
  app.run(`(function () {
    var file = { uri: 'file:///photo.jpg', type: 'image/jpeg' };
    Object.defineProperty(file, 'name', { enumerable: true, get: function () { __lapse(); return 'photo.jpg'; } });
    var form = new FormData();
    form.append('photo', file);
    var xhr = new XMLHttpRequest();
    xhr.open('POST', 'https://api.example/upload');
    xhr.send(form);
  })()`);
  assert.equal(app.sent.length, 1, 'XMLHttpRequest');
  assert.deepEqual(
    app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)),
    lapsedOnce,
    'XMLHttpRequest',
  );
});

test('a save a getter starts while a matched save is made takes the first rule, and the save itself the next, of either kind', async () => {
  const second = {
    status: [{ kind: 'status', status: 500 }, 'status 500', []],
    delay: [{ kind: 'delay', ms: 20 }, 'status 200', ['outer']],
  } as const;
  for (const [name, make] of Object.entries(EVERY_FETCH)) {
    for (const [kind, [action, outcome, bodies]] of Object.entries(second)) {
      const when = `${name}, then ${kind}`;
      const app = make();
      arm(
        app,
        rule('a:1', {
          scope: 'next',
          method: 'POST',
          match: '/save',
          action: { kind: 'status', status: 503 },
        }),
        rule('a:2', { scope: 'next', method: 'POST', match: '/save', action }),
      );
      app.run(`(function () {
        var init = { method: 'POST' };
        Object.defineProperty(init, 'body', { enumerable: true, get: function () {
          if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
          return 'outer';
        } });
        globalThis.__outer = fetch('https://api.example/save', init);
      })()`);
      assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [], when);
      assert.equal(await settled(app.run('__inner') as Promise<unknown>), 'status 503', when);
      assert.equal(await settled(app.run('__outer') as Promise<unknown>), outcome, when);
      assert.deepEqual(app.bodies, bodies, when);
      assert.deepEqual(
        counts(app),
        [
          { key: 'a:1', matched: 1, remaining: 0 },
          { key: 'a:2', matched: 1, remaining: 0 },
        ],
        when,
      );
    }
  }
});

test('an upload a held XMLHttpRequest’s body copy starts takes the first rule, and the request itself the next, of either kind', async () => {
  const second = {
    delay: [{ kind: 'delay', ms: 50 }, 200, ['nested', 'outer']],
    status: [{ kind: 'status', status: 503 }, 503, ['nested']],
  } as const;
  for (const [kind, [action, status, bodies]] of Object.entries(second)) {
    const app = appRuntime();
    arm(
      app,
      rule('a:1', { scope: 'next', match: '/upload', action: { kind: 'delay', ms: 50 } }),
      rule('a:2', { scope: 'next', match: '/upload', action }),
    );
    app.run(`(function () {
      var file = { uri: 'file:///photo.jpg', type: 'image/jpeg' };
      Object.defineProperty(file, 'name', { enumerable: true, get: function () {
        if (!globalThis.__nested) {
          globalThis.__nested = new XMLHttpRequest();
          __nested.open('POST', 'https://api.example/upload');
          __nested.send('nested');
        }
        return 'photo.jpg';
      } });
      var form = new FormData();
      form.append('photo', file);
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { globalThis.__status = xhr.status; };
      xhr.open('POST', 'https://api.example/upload');
      xhr.send(form);
    })()`);
    assert.equal(app.sent.length, 0, kind);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(app.run('__status'), status, kind);
    assert.deepEqual(
      app.bodies.map((body) => (typeof body === 'string' ? body : 'outer')),
      bodies,
      kind,
    );
    assert.deepEqual(
      counts(app),
      [
        { key: 'a:1', matched: 1, remaining: 0 },
        { key: 'a:2', matched: 1, remaining: 0 },
      ],
      kind,
    );
  }
});

test('a held XMLHttpRequest that changed rule keeps the timeout clock it started at send', async () => {
  // The first rule's response hook takes 250 ms to read and starts another request that spends that rule,
  // so this request is held by the second rule instead, with 50 ms of its 300 ms timeout left.
  const cases = {
    'delay past the timeout': [400, ['timeout'], []],
    'delay within the timeout': [100, ['load'], [50]],
  } as const;
  for (const [name, [ms, events, timeouts]] of Object.entries(cases)) {
    const app = appRuntime();
    (app.context as Record<string, unknown>).__advance = (by: number) => {
      app.clock.now += by;
    };
    arm(
      app,
      rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
      rule('a:2', { scope: 'next', match: '/save', action: { kind: 'delay', ms } }),
    );
    app.run(`(function () {
      globalThis.__events = [];
      var xhr = new XMLHttpRequest();
      var read = false;
      Object.defineProperty(xhr, '__didReceiveResponse', { configurable: true, get: function () {
        if (!read) {
          read = true;
          __advance(250);
          var nested = new XMLHttpRequest();
          nested.open('POST', 'https://api.example/save');
          nested.send('nested');
        }
        return XMLHttpRequest.prototype.__didReceiveResponse;
      } });
      xhr.timeout = 300;
      xhr.onload = function () { __events.push('load'); };
      xhr.ontimeout = function () { __events.push('timeout'); };
      xhr.open('POST', 'https://api.example/save');
      xhr.send('outer');
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(app.read('__events'), events, name);
    assert.deepEqual(app.timeouts, timeouts, name);
    assert.deepEqual(
      counts(app),
      [
        { key: 'a:1', matched: 1, remaining: 0 },
        { key: 'a:2', matched: 1, remaining: 0 },
      ],
      name,
    );
  }
});

test('an XMLHttpRequest the app reopens while its changed rule is checked is left to the app, sent once by its retry', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/upload', action: { kind: 'delay', ms: 30 } }),
    rule('a:2', { scope: 'next', match: '/upload', action: { kind: 'status', status: 503 } }),
  );
  app.run(`(function () {
    var file = { uri: 'file:///photo.jpg', type: 'image/jpeg' };
    Object.defineProperty(file, 'name', { enumerable: true, get: function () {
      if (!globalThis.__nested) {
        globalThis.__nested = new XMLHttpRequest();
        __nested.open('POST', 'https://api.example/upload');
        __nested.send('nested');
      }
      return 'photo.jpg';
    } });
    var form = new FormData();
    form.append('photo', file);
    var xhr = globalThis.__outer = new XMLHttpRequest();
    var reopened = false;
    Object.defineProperty(xhr, '__didReceiveResponse', { configurable: true, get: function () {
      if (!reopened) {
        reopened = true;
        xhr.abort();
        xhr.open('POST', 'https://api.example/other');
      }
      return XMLHttpRequest.prototype.__didReceiveResponse;
    } });
    xhr.open('POST', 'https://api.example/upload');
    xhr.send(form);
  })()`);
  assert.deepEqual(app.read('[__outer.readyState, __outer._sent]'), [1, false]);
  assert.deepEqual(app.sent.length, 0);
  app.run(`__outer.send('retry')`);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/other' },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(app.bodies, ['retry', 'nested']);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 0, remaining: 1 },
  ]);
});

test('a React Native fetch of a URL that changed rule while made is held at the URL text its match read', async () => {
  const app = appRuntime();
  app.run(`globalThis.URL = function (text) { this.href = String(text); this.reads = 0; };
    URL.prototype.toString = function () { return this.reads++ === 0 ? this.href : 'https://api.example/elsewhere'; };`);
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 20 },
    }),
  );
  const response = app.run(`(function () {
    var init = { method: 'POST' };
    Object.defineProperty(init, 'body', { enumerable: true, get: function () {
      if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
      return 'outer';
    } });
    return fetch(new URL('https://api.example/save'), init);
  })()`) as Promise<unknown>;
  assert.equal(await settled(app.run('__inner') as Promise<unknown>), 'status 503');
  assert.equal(await settled(response), 'status 200');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

test('a held empty React Native Request that changed rule stays sendable when the lease runs out before it is shaped', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 20 },
    }),
    rule('a:2', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  // The lease runs out between the two rule picks the request makes once its options are read.
  let calls = 0;
  let expireAt = Infinity;
  const context = app.context as Record<string, unknown>;
  context.Date = {
    now: () => (++calls >= expireAt ? app.clock.now + 10 * REQUEST_FAULT_LEASE_MS : app.clock.now),
  };
  context.__expireAfter = (picks: number) => {
    expireAt = calls + picks;
  };
  const response = app.run(`(function () {
    globalThis.save = new Request('https://api.example/save', { method: 'POST', body: '' });
    var init = {};
    Object.defineProperty(init, 'headers', { enumerable: true, get: function () {
      if (!globalThis.__inner) {
        globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
        __expireAfter(2);
      }
      return { 'X-Try': '1' };
    } });
    return fetch(save, init);
  })()`) as Promise<unknown>;
  assert.equal(await settled(response), 'status 200');
  assert.equal(app.bodies[0], '');
  assert.deepEqual(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)), {
    state: 'ok',
    counts: [
      { key: 'a:1', matched: 1, remaining: 0 },
      { key: 'a:2', matched: 0, remaining: 1 },
    ],
    lapsed: true,
  });
});

test('a request a rule cannot shape, once another request spent that rule, takes the next rule it can take', async () => {
  // XMLHttpRequest: the response hook a status needs starts the other save and turns out missing; a network
  // error needs only the completion hooks already read.
  const xhrApp = appRuntime();
  arm(
    xhrApp,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/save', action: { kind: 'network-error' } }),
  );
  xhrApp.run(`(function () {
    globalThis.__events = [];
    var nested = new XMLHttpRequest();
    nested.onload = function () { __events.push('nested ' + nested.status); };
    var xhr = new XMLHttpRequest();
    Object.defineProperty(xhr, '__didReceiveResponse', { configurable: true, get: function () {
      if (nested.readyState === 0) {
        nested.open('POST', 'https://api.example/save');
        nested.send('nested');
      }
      return undefined;
    } });
    xhr.onload = function () { __events.push('outer load'); };
    xhr.onerror = function () { __events.push('outer error'); };
    xhr.open('POST', 'https://api.example/save');
    xhr.send('outer');
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(xhrApp.sent)), [], 'XMLHttpRequest');
  assert.deepEqual(
    [...(xhrApp.read('__events') as string[])].sort(),
    ['nested 503', 'outer error'],
    'XMLHttpRequest',
  );
  assert.deepEqual(counts(xhrApp), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 1, remaining: 0 },
  ]);
});

test('a second send the app makes on a held XMLHttpRequest while its hooks are read is refused, and one body goes out', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }),
    rule('a:2', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }),
  );
  app.run(`(function () {
    globalThis.__events = [];
    var xhr = new XMLHttpRequest();
    var again = false;
    Object.defineProperty(xhr, '__didCompleteResponse', { configurable: true, get: function () {
      if (!again) {
        again = true;
        try { xhr.send('second'); } catch (e) { __events.push(e.message); }
      }
      return XMLHttpRequest.prototype.__didCompleteResponse;
    } });
    xhr.timeout = 300;
    xhr.onload = function () { __events.push('load'); };
    xhr.open('POST', 'https://api.example/save');
    xhr.send('first');
  })()`);
  assert.deepEqual(app.read('__events'), ['Request has already been sent']);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(app.read('__events'), ['Request has already been sent', 'load']);
  assert.deepEqual(app.bodies, ['first']);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 0, remaining: 1 },
  ]);
});

test('a timed hold and a network error read only the completion hooks they use, so a throwing status hook does not stop them', async () => {
  const cases = {
    'timed delay': [{ kind: 'delay', ms: 20 }, ['load'], ['x']],
    'network error': [{ kind: 'network-error' }, ['error'], []],
  } as const;
  for (const [name, [action, events, bodies]] of Object.entries(cases)) {
    const app = appRuntime();
    arm(app, rule('a:1', { scope: 'next', match: '/save', action }));
    app.run(`(function () {
      globalThis.__events = [];
      var xhr = new XMLHttpRequest();
      // The response hook throws only while the app's send runs; the network's answer later reads it as usual.
      var sending = true;
      Object.defineProperty(xhr, '__didReceiveResponse', { configurable: true, get: function () {
        if (sending) throw new Error('status hook read');
        return XMLHttpRequest.prototype.__didReceiveResponse;
      } });
      xhr.timeout = 300;
      xhr.onload = function () { __events.push('load'); };
      xhr.onerror = function () { __events.push('error'); };
      xhr.open('POST', 'https://api.example/save');
      xhr.send('x');
      sending = false;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(app.read('__events'), events, name);
    assert.deepEqual(app.bodies, bodies, name);
    assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }], name);
  }
});

test('a used React Native Request that changed rule while held is refused as React Native refuses it, and spends no rule', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 20 },
    }),
    rule('a:2', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  const response = app.run(`(function () {
    var save = new Request('https://api.example/save', { method: 'POST', body: 'outer' });
    new Request(save);
    var init = {};
    Object.defineProperty(init, 'headers', { enumerable: true, get: function () {
      if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
      return { 'X-Try': '1' };
    } });
    return fetch(save, init);
  })()`) as Promise<unknown>;
  assert.equal(await settled(response), 'TypeError: Already read');
  assert.equal(await settled(app.run('__inner') as Promise<unknown>), 'status 200');
  assert.deepEqual(app.bodies, ['inner']);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 0, remaining: 1 },
  ]);
});

test('an XMLHttpRequest whose timeout read throws at its send can be sent again, and that send takes the rule once', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }));
  app.run(`(function () {
    globalThis.__events = [];
    var xhr = new XMLHttpRequest();
    var reads = 0;
    Object.defineProperty(xhr, 'timeout', { configurable: true, get: function () {
      reads++;
      if (reads === 1) throw new Error('timeout read');
      return 0;
    } });
    xhr.onload = function () { __events.push('load ' + xhr.status); };
    xhr.open('POST', 'https://api.example/save');
    try { xhr.send('first'); } catch (e) { __events.push(e.message); }
    xhr.send('again');
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(app.read('__events'), ['timeout read', 'load 503']);
  assert.deepEqual(app.bodies, []);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a held React Native Request with its clone hidden is still held as the POST it is, and a used one is refused unspent', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 20 },
    }),
  );
  const response = app.run(`(function () {
    globalThis.__save = new Request('https://api.example/save', { method: 'POST', body: 'outer' });
    __save.clone = undefined;
    return fetch(__save);
  })()`) as Promise<unknown>;
  assert.equal(await settled(response), 'status 200');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
  assert.deepEqual(app.bodies, ['outer']);
  assert.equal(app.read('__save.bodyUsed'), true);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);

  const used = appRuntime();
  arm(
    used,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'delay', ms: 20 },
    }),
  );
  const refused = used.run(`(function () {
    var save = new Request('https://api.example/save', { method: 'POST', body: 'outer' });
    new Request(save);
    save.clone = undefined;
    return fetch(save);
  })()`) as Promise<unknown>;
  assert.equal(await settled(refused), 'TypeError: Already read');
  assert.deepEqual(used.bodies, []);
  assert.deepEqual(counts(used), [{ key: 'a:1', matched: 0, remaining: 1 }]);
});

test('a held React Native Request keeps a file part with its own hasOwnProperty field as given', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/upload',
      action: { kind: 'delay', ms: 20 },
    }),
  );
  const response = app.run(`(function () {
    var form = new FormData();
    var file = { uri: 'file:///photo-a.jpg', name: 'photo-a.jpg', type: 'image/jpeg', hasOwnProperty: 'yes' };
    form.append('photo', file);
    globalThis.__upload = new Request('https://api.example/upload', { method: 'POST', body: form });
    var call = fetch(__upload);
    // Renaming the file after the call shows the held copy went out, not the app's own part.
    file.name = 'photo-b.jpg';
    return call;
  })()`) as Promise<unknown>;
  assert.equal(await settled(response), 'status 200');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/upload' },
  ]);
  assert.equal(app.bodies.length, 1);
  assert.deepEqual(sentParts(app), [
    [
      {
        uri: 'file:///photo-a.jpg',
        name: 'photo-a.jpg',
        type: 'image/jpeg',
        hasOwnProperty: 'yes',
        headers: { filename: 'photo-a.jpg', 'content-type': 'image/jpeg' },
      },
    ],
  ]);
  assert.equal(app.read('__upload.bodyUsed'), true);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a held React Native upload whose file part fails its first read ends as the unshaped call does, unsent and unspent', async () => {
  // React Native reads each file part as it sends, so a first read that throws ends the call before it goes out.
  const calls = {
    'a Request': `fetch(new Request('https://api.example/upload', { method: 'POST', body: form }))`,
    'a URL with options': `fetch('https://api.example/upload', { method: 'POST', body: form })`,
  };
  for (const [name, call] of Object.entries(calls))
    for (const armed of [false, true]) {
      const label = `${name}, ${armed ? 'delayed' : 'unshaped'}`;
      const app = appRuntime();
      if (armed)
        arm(
          app,
          rule('a:1', {
            scope: 'next',
            method: 'POST',
            match: '/upload',
            action: { kind: 'delay', ms: 20 },
          }),
        );
      const response = app.run(`(function () {
        var reads = 0;
        var file = { name: 'photo-a.jpg', type: 'image/jpeg' };
        Object.defineProperty(file, 'uri', { enumerable: true, get: function () {
          reads++;
          if (reads === 1) throw new Error('part read');
          return 'file:///photo-a.jpg';
        } });
        var form = new FormData();
        form.append('photo', file);
        return ${call};
      })()`) as Promise<unknown>;
      assert.equal(await settled(response), 'Error: part read', label);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(app.sent, [], label);
      if (armed) assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }], label);
    }
});

test('a held React Native fetch whose header fails its first read ends as the unshaped call does, unsent and unspent', async () => {
  for (const armed of [false, true]) {
    const label = armed ? 'delayed' : 'unshaped';
    const app = appRuntime();
    if (armed)
      arm(
        app,
        rule('a:1', {
          scope: 'next',
          method: 'POST',
          match: '/save',
          action: { kind: 'delay', ms: 20 },
        }),
      );
    const response = app.run(`(function () {
      var reads = 0;
      var headers = {};
      Object.defineProperty(headers, 'X-Try', { enumerable: true, get: function () {
        reads++;
        if (reads === 1) throw new Error('header read');
        return '1';
      } });
      return fetch('https://api.example/save', { method: 'POST', headers: headers, body: 'x' });
    })()`) as Promise<unknown>;
    assert.equal(await settled(response), 'Error: header read', label);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(app.sent, [], label);
    if (armed) assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }], label);
  }
});

test('a held React Native upload goes out though its file part’s own headers cannot be read, as React Native never reads them', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/upload',
      action: { kind: 'delay', ms: 20 },
    }),
  );
  const response = app.run(`(function () {
    var headers = {};
    Object.defineProperty(headers, 'X-Part', { enumerable: true, get: function () { throw new Error('part header read'); } });
    var form = new FormData();
    form.append('photo', { uri: 'file:///photo-a.jpg', name: 'photo-a.jpg', type: 'image/jpeg', headers: headers });
    return fetch('https://api.example/upload', { method: 'POST', body: form });
  })()`) as Promise<unknown>;
  assert.equal(await settled(response), 'status 200');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/upload' },
  ]);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

// The same call run unshaped and under a delay rule, for what the app sees and what reaches the network.
async function unshapedAndDelayed(
  call: string,
  options: { method?: string; match?: string; setup?: string; read?: string } = {},
) {
  const outcomes = [];
  for (const armed of [false, true]) {
    const app = appRuntime();
    if (options.setup) app.run(options.setup);
    if (armed)
      arm(
        app,
        rule('a:1', {
          scope: 'next',
          method: options.method ?? 'POST',
          match: options.match ?? '/save',
          action: { kind: 'delay', ms: 20 },
        }),
      );
    const outcome = await settled(app.run(call) as Promise<unknown>);
    await new Promise((resolve) => setTimeout(resolve, 40));
    outcomes.push({
      outcome,
      sent: JSON.parse(JSON.stringify(app.sent)),
      headers: JSON.parse(JSON.stringify(app.read('globalThis.__requestHeaders || []'))),
      parts: JSON.parse(JSON.stringify(app.read('globalThis.__parts || null'))),
      counts: armed ? counts(app) : undefined,
      read: options.read ? app.read(options.read) : undefined,
    });
  }
  return outcomes;
}

test('a held React Native fetch with header objects of its own sends and refuses as the unshaped call does', async () => {
  // React Native's Headers names a header in lower case and joins a repeated name.
  const headersClass = `globalThis.Headers = function (init) {
    var map = this._map = {};
    function add(name, value) { name = name.toLowerCase(); map[name] = map[name] === undefined ? String(value) : map[name] + ', ' + value; }
    if (init instanceof Headers) init.forEach(function (value, name) { add(name, value); });
    else if (init) Object.getOwnPropertyNames(init).forEach(function (name) { add(name, init[name]); });
  };
  Headers.prototype.forEach = function (each) { for (var name in this._map) if (Object.prototype.hasOwnProperty.call(this._map, name)) each(this._map[name], name); };`;
  const calls = {
    'null headers, a URL': `fetch('https://api.example/save', { method: 'POST', headers: null, body: 'x' })`,
    'null headers, a Request': `fetch(new Request('https://api.example/save', { method: 'POST', body: 'x' }), { headers: null })`,
    'names differing in case, a URL': `fetch('https://api.example/save', { method: 'POST', headers: { 'X-Try': '1', 'x-try': '2' }, body: 'x' })`,
    'names differing in case, a Request': `fetch(new Request('https://api.example/save', { method: 'POST', body: 'x' }), { headers: { 'X-Try': '1', 'x-try': '2' } })`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { setup: headersClass });
    const refused = name.startsWith('null');
    assert.equal(unshaped.outcome === 'status 200', !refused, name);
    assert.equal(delayed.outcome, unshaped.outcome, name);
    assert.deepEqual(delayed.sent, unshaped.sent, name);
    assert.deepEqual(delayed.headers, unshaped.headers, name);
    if (!refused) assert.deepEqual(unshaped.headers, [{ 'x-try': '2' }], name);
    assert.deepEqual(
      delayed.counts,
      [{ key: 'a:1', matched: refused ? 0 : 1, remaining: refused ? 1 : 0 }],
      name,
    );
  }
});

test('a held React Native fetch is refused as React Native refuses its Request before any header or upload is read', async () => {
  const calls = {
    'a used Request with a header that cannot be read': [
      `(function () {
        var save = new Request('https://api.example/save', { method: 'POST', body: 'x' });
        new Request(save);
        var headers = {};
        Object.defineProperty(headers, 'X-Try', { enumerable: true, get: function () { throw new Error('header read'); } });
        return fetch(save, { headers: headers });
      })()`,
      'POST',
      'TypeError: Already read',
    ],
    'a GET with an upload that cannot be read': [
      `(function () {
        var file = { name: 'photo-a.jpg' };
        Object.defineProperty(file, 'uri', { enumerable: true, get: function () { throw new Error('part read'); } });
        var form = new FormData();
        form.append('photo', file);
        return fetch('https://api.example/save', { method: 'GET', body: form });
      })()`,
      'GET',
      'TypeError: Body not allowed for GET or HEAD requests',
    ],
  } as const;
  for (const [name, [call, method, error]] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { method });
    assert.equal(unshaped.outcome, error, name);
    assert.equal(delayed.outcome, error, name);
    assert.deepEqual(delayed.sent, [], name);
    assert.deepEqual(delayed.counts, [{ key: 'a:1', matched: 0, remaining: 1 }], name);
  }
});

test('a held React Native upload reads each file part in the order React Native’s send reads it, by fetch and XMLHttpRequest', async () => {
  // Reading the name removes a field that cannot be read, so a spread made first would fail.
  const file = `(function () {
    var file = { uri: 'file:///photo-a.jpg', type: 'image/jpeg' };
    Object.defineProperty(file, 'extra', { enumerable: true, configurable: true, get: function () { throw new Error('extra read'); } });
    Object.defineProperty(file, 'name', { enumerable: false, get: function () { delete file.extra; return 'photo-a.jpg'; } });
    return file;
  })()`;
  const calls = {
    fetch: `(function () {
      var form = new FormData();
      form.append('photo', ${file});
      return fetch('https://api.example/save', { method: 'POST', body: form });
    })()`,
    'a Request': `(function () {
      var form = new FormData();
      form.append('photo', ${file});
      return fetch(new Request('https://api.example/save', { method: 'POST', body: form }));
    })()`,
    XMLHttpRequest: `new Promise(function (resolve, reject) {
      var form = new FormData();
      form.append('photo', ${file});
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { resolve({ status: xhr.status }); };
      xhr.open('POST', 'https://api.example/save');
      try { xhr.send(form); } catch (e) { reject(e); }
    })`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call);
    assert.equal(unshaped.outcome, 'status 200', name);
    assert.equal(delayed.outcome, unshaped.outcome, name);
    assert.deepEqual(delayed.sent, unshaped.sent, name);
    assert.deepEqual(delayed.parts, unshaped.parts, name);
    assert.deepEqual(
      unshaped.parts,
      [
        {
          uri: 'file:///photo-a.jpg',
          type: 'image/jpeg',
          headers: { filename: 'photo-a.jpg', 'content-type': 'image/jpeg' },
        },
      ],
      name,
    );
    assert.deepEqual(delayed.counts, [{ key: 'a:1', matched: 1, remaining: 0 }], name);
  }
});

// React Native's Headers: it names a header in lower case, joins a repeated name, and can be changed later.
const NATIVE_HEADERS = `globalThis.Headers = function (init) {
  var map = this._map = {};
  function add(name, value) { name = name.toLowerCase(); map[name] = map[name] === undefined ? String(value) : map[name] + ', ' + value; }
  if (init instanceof Headers) init.forEach(function (value, name) { add(name, value); });
  else if (Array.isArray(init)) init.forEach(function (pair) { add(pair[0], pair[1]); });
  else if (init) Object.getOwnPropertyNames(init).forEach(function (name) { add(name, init[name]); });
};
Headers.prototype.set = function (name, value) { this._map[name.toLowerCase()] = String(value); };
Headers.prototype.forEach = function (each) { for (var name in this._map) if (Object.prototype.hasOwnProperty.call(this._map, name)) each(this._map[name], name); };`;

test('a held React Native fetch sends the headers of a Headers object as they were at the call', async () => {
  const calls = {
    'a URL': `(function () {
      var headers = new Headers({ 'X-Try': '1' });
      var call = fetch('https://api.example/save', { method: 'POST', headers: headers, body: 'x' });
      headers.set('X-Try', '2');
      return call;
    })()`,
    'a Request': `(function () {
      var headers = new Headers({ 'X-Try': '1' });
      var call = fetch(new Request('https://api.example/save', { method: 'POST', body: 'x' }), { headers: headers });
      headers.set('X-Try', '2');
      return call;
    })()`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { setup: NATIVE_HEADERS });
    assert.equal(delayed.outcome, 'status 200', name);
    assert.deepEqual(unshaped.headers, [{ 'x-try': '1' }], name);
    assert.deepEqual(delayed.headers, unshaped.headers, name);
  }
});

test('a held React Native fetch with header pairs sends the headers its fetch sets from them and from its Request', async () => {
  const calls = {
    'a URL': `fetch('https://api.example/save', { method: 'POST', headers: [['X-Try', '1']], body: 'x' })`,
    'a Request': `fetch(new Request('https://api.example/save', { method: 'POST', body: 'x' }), { headers: [['X-Try', '1']] })`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { setup: NATIVE_HEADERS });
    assert.equal(delayed.outcome, 'status 200', name);
    assert.equal((unshaped.headers as Record<string, string>[])[0]['x-try'], '1', name);
    assert.deepEqual(delayed.headers, unshaped.headers, name);
  }
});

test('a React Native fetch whose failure rule was taken while it was made keeps the headers its fetch sets, held or not', async () => {
  // Reading the body starts a second save, which takes the failure rule; the first save then gets the delay
  // rule when there is one, and otherwise goes on as made.
  const call = (headers: string) => `(function () {
    var started = false;
    var init = { method: 'POST', headers: ${headers} };
    Object.defineProperty(init, 'body', { enumerable: true, get: function () {
      if (!started) { started = true; globalThis.__second = fetch('https://api.example/save', { method: 'POST', body: 'second' }); }
      return 'first';
    } });
    return fetch('https://api.example/save', init);
  })()`;
  const cases = {
    'names differing in case': [`{ 'X-Try': '1', 'x-try': '2' }`, 'status 200'],
    'null headers': ['null', 'TypeError: Cannot convert undefined or null to object'],
  } as const;
  for (const [name, [headers, outcome]] of Object.entries(cases))
    for (const delay of [true, false]) {
      const label = `${name}, ${delay ? 'held' : 'not held'}`;
      const app = appRuntime();
      app.run(NATIVE_HEADERS);
      const rules = [
        rule('a:1', {
          scope: 'next',
          method: 'POST',
          match: '/save',
          action: { kind: 'status', status: 503 },
        }),
      ];
      if (delay)
        rules.push(
          rule('a:2', {
            scope: 'next',
            method: 'POST',
            match: '/save',
            action: { kind: 'delay', ms: 20 },
          }),
        );
      arm(app, ...rules);
      assert.equal(await settled(app.run(call(headers)) as Promise<unknown>), outcome, label);
      assert.equal(await settled(app.run('__second') as Promise<unknown>), 'status 503', label);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const sent = outcome === 'status 200';
      assert.deepEqual(app.bodies, sent ? ['first'] : [], label);
      if (sent)
        assert.deepEqual(
          JSON.parse(JSON.stringify(app.read('__requestHeaders'))),
          [{ 'x-try': '2' }],
          label,
        );
      assert.deepEqual(
        counts(app),
        [
          { key: 'a:1', matched: 1, remaining: 0 },
          ...(delay ? [{ key: 'a:2', matched: sent ? 1 : 0, remaining: sent ? 0 : 1 }] : []),
        ],
        label,
      );
    }
});

test('a React Native fetch sends the headers its Request read and those its send read again, held, switched or not held', async () => {
  // A header pair whose name answers X-First to the Request and X-Second when fetch reads the pair again as text.
  // A body getter can start a second save that takes a failure rule while the first save is made.
  const call = (input: 'a URL' | 'a Request', nested: boolean) => `(function () {
    var reads = 0;
    var pair = [undefined, '1'];
    Object.defineProperty(pair, 0, { enumerable: true, get: function () { return ++reads === 1 ? 'X-First' : 'X-Second'; } });
    var started = ${!nested};
    var init = { headers: [pair] };
    Object.defineProperty(init, 'body', { enumerable: true, get: function () {
      if (!started) { started = true; globalThis.__second = fetch('https://api.example/save', { method: 'POST', body: 'second' }); }
      return 'first';
    } });
    ${input === 'a URL' ? "init.method = 'POST'; return fetch('https://api.example/save', init);" : "return fetch(new Request('https://api.example/save', { method: 'POST' }), init);"}
  })()`;
  const status = rule('a:1', {
    scope: 'next',
    method: 'POST',
    match: '/save',
    action: { kind: 'status', status: 503 },
  });
  const delay = (key: string) =>
    rule(key, { scope: 'next', method: 'POST', match: '/save', action: { kind: 'delay', ms: 20 } });
  const modes = {
    unshaped: { nested: false, rules: [] },
    delayed: { nested: false, rules: [delay('a:1')] },
    'switched to a delay': { nested: true, rules: [status, delay('a:2')] },
    'not held after its rule was taken': { nested: true, rules: [status] },
  };
  for (const input of ['a URL', 'a Request'] as const)
    for (const [mode, { nested, rules }] of Object.entries(modes)) {
      const label = `${input}, ${mode}`;
      const app = appRuntime();
      app.run(NATIVE_HEADERS);
      if (rules.length) arm(app, ...rules);
      assert.equal(
        await settled(app.run(call(input, nested)) as Promise<unknown>),
        'status 200',
        label,
      );
      if (nested)
        assert.equal(await settled(app.run('__second') as Promise<unknown>), 'status 503', label);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(app.bodies, ['first'], label);
      assert.deepEqual(
        JSON.parse(JSON.stringify(app.read('__requestHeaders'))),
        [{ '0': 'X-Second,1', length: '1', 'x-first': '1' }],
        label,
      );
    }
});

test('a held React Native upload reads a file name and type again as React Native’s send does, by fetch and XMLHttpRequest', async () => {
  // A file name read twice: the first read is text, and the second either changes it or fails.
  const file = (second: string) => `(function () {
    var reads = 0;
    var file = { uri: 'file:///photo.jpg', type: 'image/jpeg' };
    Object.defineProperty(file, 'name', { enumerable: false, get: function () {
      reads++;
      if (reads === 1) return 'photo-a.jpg';
      ${second}
    } });
    return file;
  })()`;
  const send = (part: string) => ({
    fetch: `(function () {
      var form = new FormData();
      form.append('photo', ${part});
      return fetch('https://api.example/save', { method: 'POST', body: form });
    })()`,
    XMLHttpRequest: `new Promise(function (resolve, reject) {
      var form = new FormData();
      form.append('photo', ${part});
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { resolve({ status: xhr.status }); };
      xhr.open('POST', 'https://api.example/save');
      try { xhr.send(form); } catch (e) { reject(e); }
    })`,
  });
  const cases = {
    'a name that changes': [`return 'photo-b.jpg';`, 'status 200'],
    'a name that fails': [`throw new Error('name read');`, 'Error: name read'],
  } as const;
  for (const [name, [second, outcome]] of Object.entries(cases))
    for (const [by, call] of Object.entries(send(file(second)))) {
      const label = `${name}, ${by}`;
      const [unshaped, delayed] = await unshapedAndDelayed(call);
      assert.equal(unshaped.outcome, outcome, label);
      assert.equal(delayed.outcome, outcome, label);
      assert.deepEqual(delayed.sent, unshaped.sent, label);
      assert.deepEqual(delayed.parts, unshaped.parts, label);
      const sent = outcome === 'status 200';
      if (sent)
        assert.deepEqual(
          (unshaped.parts as { headers: Record<string, string> }[])[0].headers,
          { filename: 'photo-b.jpg', 'content-type': 'image/jpeg' },
          label,
        );
      assert.deepEqual(
        delayed.counts,
        [{ key: 'a:1', matched: sent ? 1 : 0, remaining: sent ? 0 : 1 }],
        label,
      );
    }
});

test('a held React Native upload converts its file name once, as its send does, by fetch and XMLHttpRequest', async () => {
  // A conversion of the file name that answers once and fails when it runs again.
  const setup = `(function () {
    var text = Object.getPrototypeOf('');
    var replace = text.replace;
    globalThis.__conversions = 0;
    text.replace = function () {
      if (String(this) === 'photo/a.jpg' && ++globalThis.__conversions > 1) throw new Error('converted again');
      return replace.apply(this, arguments);
    };
  })()`;
  const calls = {
    fetch: `(function () {
      var form = new FormData();
      form.append('photo', { uri: 'file:///photo.jpg', name: 'photo/a.jpg', type: 'image/jpeg' });
      return fetch('https://api.example/save', { method: 'POST', body: form });
    })()`,
    XMLHttpRequest: `new Promise(function (resolve, reject) {
      var form = new FormData();
      form.append('photo', { uri: 'file:///photo.jpg', name: 'photo/a.jpg', type: 'image/jpeg' });
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { resolve({ status: xhr.status }); };
      xhr.open('POST', 'https://api.example/save');
      try { xhr.send(form); } catch (e) { reject(e); }
    })`,
  };
  for (const [by, call] of Object.entries(calls)) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { setup, read: '__conversions' });
    for (const one of [unshaped, delayed]) {
      assert.equal(one.outcome, 'status 200', by);
      assert.equal(one.read, 1, by);
      assert.equal(one.sent.length, 1, by);
      assert.deepEqual(
        (one.parts as { headers: Record<string, string> }[])[0].headers,
        { filename: 'photo_a.jpg', 'content-type': 'image/jpeg' },
        by,
      );
    }
    assert.deepEqual(delayed.counts, [{ key: 'a:1', matched: 1, remaining: 0 }], by);
  }
});

test('a held React Native upload looks up and calls its form’s getParts once, and is refused as its send refuses a form without one', async () => {
  const send = (form: string) => ({
    fetch: `(function () {
      var form = ${form};
      return fetch('https://api.example/save', { method: 'POST', body: form });
    })()`,
    XMLHttpRequest: `new Promise(function (resolve, reject) {
      var form = ${form};
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { resolve({ status: xhr.status }); };
      xhr.open('POST', 'https://api.example/save');
      try { xhr.send(form); } catch (e) { reject(e); }
    })`,
  });
  // A form whose getParts counts each look-up and each call.
  const counted = `(function () {
    var form = new FormData();
    form.append('photo', { uri: 'file:///photo.jpg', name: 'photo.jpg', type: 'image/jpeg' });
    globalThis.__getParts = { lookups: 0, calls: 0 };
    Object.defineProperty(form, 'getParts', { get: function () {
      __getParts.lookups++;
      return function () { __getParts.calls++; return FormData.prototype.getParts.call(this); };
    } });
    return form;
  })()`;
  for (const [by, call] of Object.entries(send(counted))) {
    const [unshaped, delayed] = await unshapedAndDelayed(call, { read: '__getParts' });
    for (const one of [unshaped, delayed]) {
      assert.equal(one.outcome, 'status 200', by);
      assert.deepEqual(JSON.parse(JSON.stringify(one.read)), { lookups: 1, calls: 1 }, by);
      assert.equal(one.sent.length, 1, by);
    }
    assert.deepEqual(delayed.parts, unshaped.parts, by);
    assert.deepEqual(delayed.counts, [{ key: 'a:1', matched: 1, remaining: 0 }], by);
  }
  const uncallable = `(function () {
    var form = new FormData();
    form.append('photo', { uri: 'file:///photo.jpg', name: 'photo.jpg', type: 'image/jpeg' });
    form.getParts = 'none';
    return form;
  })()`;
  for (const [by, call] of Object.entries(send(uncallable))) {
    const [unshaped, delayed] = await unshapedAndDelayed(call);
    for (const one of [unshaped, delayed]) {
      assert.match(String(one.outcome), /^TypeError: /, by);
      assert.deepEqual(one.sent, [], by);
    }
    assert.deepEqual(delayed.counts, [{ key: 'a:1', matched: 0, remaining: 1 }], by);
  }
});

test('a React Native fetch refuses a header name its send cannot set before reading its value, shaped or not', async () => {
  // Reading X-Try as the Request is made adds a header whose name a header cannot have; fetch refuses it as it
  // sends, before it reads that header's value.
  const call = (input: 'a URL' | 'a Request') => `(function () {
    globalThis.__badReads = 0;
    var headers = {};
    Object.defineProperty(headers, 'X-Try', { enumerable: true, get: function () {
      Object.defineProperty(headers, 'bad name', { enumerable: true, configurable: true, get: function () { __badReads++; return '1'; } });
      return '1';
    } });
    ${input === 'a URL' ? "return fetch('https://api.example/save', { method: 'POST', headers: headers, body: 'x' });" : "return fetch(new Request('https://api.example/save', { method: 'POST', body: 'x' }), { headers: headers });"}
  })()`;
  const actions = {
    unshaped: undefined,
    delay: { kind: 'delay', ms: 20 },
    status: { kind: 'status', status: 503 },
    'network error': { kind: 'network-error' },
  } as const;
  for (const input of ['a URL', 'a Request'] as const)
    for (const [name, action] of Object.entries(actions)) {
      const label = `${input}, ${name}`;
      const app = appRuntime();
      app.run(NATIVE_HEADERS);
      if (action) arm(app, rule('a:1', { scope: 'next', method: 'POST', match: '/save', action }));
      assert.equal(
        await settled(app.run(call(input)) as Promise<unknown>),
        'TypeError: Invalid character in header field name: "bad name"',
        label,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(app.read('__badReads'), 0, label);
      assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [], label);
      if (action) assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }], label);
    }
});

test('React Native’s own fetch uses up a shaped Request as it would', async () => {
  const shaped: Record<string, string> = {
    status: 'status 503',
    'network-error': 'TypeError: Network request failed',
    delay: 'status 200',
  };
  for (const action of EXPO_ABORT_RULES) {
    const app = appRuntime();
    arm(app, rule('a:1', { scope: 'next', method: 'POST', match: '/save', action }));
    app.run(
      `globalThis.save = new Request('https://api.example/save', { method: 'POST', body: 'write' });`,
    );
    assert.equal(
      await settled(app.run('fetch(save)') as Promise<unknown>),
      shaped[action.kind],
      action.kind,
    );
    assert.equal(app.run('save.bodyUsed'), true, action.kind);
    assert.equal(
      await settled(app.run('fetch(save)') as Promise<unknown>),
      'TypeError: Already read',
      action.kind,
    );
  }
});

test('a fetch the app’s own fetch refuses at the call is refused the same way and spends no rule', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }));
  const refused = app.run(
    `fetch(new Request('https://api.example/save', { method: 'POST', body: 'write' }), { method: 'GET' })`,
  ) as Promise<unknown>;
  await assert.rejects(refused, (error: Error) => {
    assert.equal(error.name, 'TypeError');
    assert.equal(error.message, 'Body not allowed for GET or HEAD requests');
    return true;
  });
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }]);
  const failed = await app.fetch('https://api.example/save', { method: 'POST' });
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a delayed fetch reaches the network once, after the delay, not delayed again at XMLHttpRequest', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'every', match: '/save', action: { kind: 'delay', ms: 60 } }));
  const started = Date.now();
  const response = await app.fetch('https://api.example/save', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started >= 55, `delayed ${Date.now() - started} ms`);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: null }]);
});

test('XMLHttpRequest fails through its own completion callbacks: status with a body, or an error event', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'PUT',
      match: '/policy',
      action: { kind: 'status', status: 500 },
    }),
    rule('a:2', { scope: 'next', match: '/cards', action: { kind: 'network-error' } }),
  );
  const status = await app.xhr('PUT', 'https://api.example/policy/7');
  assert.deepEqual([status.event, status.status, status.text], ['load', 500, '{}']);
  const offline = await app.xhr('GET', 'https://api.example/cards');
  assert.deepEqual([offline.event, offline.status], ['error', 0]);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  const blob = await (async () => {
    arm(
      app,
      rule('a:3', { scope: 'next', match: '/file', action: { kind: 'status', status: 404 } }),
    );
    return app.xhr('GET', 'https://api.example/file', 'blob');
  })();
  assert.deepEqual([blob.event, blob.status, blob.text], ['load', 404, '']);
});

test('an XMLHttpRequest aborted during its delay ends with abort and loadend, and is never sent', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 30 } }));
  const xhr = app.run('new XMLHttpRequest()') as AppXhr;
  const events: string[] = [];
  xhr.onabort = () => events.push('abort');
  xhr.onloadend = () => events.push('loadend');
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  xhr.abort();
  assert.deepEqual(events, ['abort', 'loadend']);
  assert.equal(xhr.readyState, 0);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual(events, ['abort', 'loadend']);
});

test('a delayed XMLHttpRequest whose own timeout ends first times out through its timeout event and is never sent', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 200 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const events: string[] = [];
  const started = Date.now();
  let timedOutAfter = 0;
  xhr.ontimeout = () => {
    timedOutAfter = Date.now() - started;
    events.push('timeout');
  };
  xhr.onload = () => events.push('load');
  xhr.onerror = () => events.push('error');
  xhr.timeout = 30;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(events, ['timeout']);
  assert.ok(timedOutAfter >= 25 && timedOutAfter < 150, `timed out after ${timedOutAfter} ms`);
  assert.equal(xhr.readyState, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('a delayed XMLHttpRequest whose own timeout outlasts the delay goes out with only the time left', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 40 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const done = new Promise<string>((resolve) => {
    xhr.onload = () => resolve('load');
    xhr.ontimeout = () => resolve('timeout');
  });
  xhr.timeout = 500;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  // The app's clock, which the hold reads, moves only when the test moves it.
  app.clock.now += 40;
  assert.equal(await done, 'load');
  assert.deepEqual(app.timeouts, [460]);
  assert.equal(xhr.timeout, 500);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

test('a delayed XMLHttpRequest with a timeout, released when the walk ends, goes out with the time left and never times out', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 5_000 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  xhr.timeout = 1_000;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  await new Promise((resolve) => setTimeout(resolve, 20));
  app.clock.now += 20;
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  assert.deepEqual(app.timeouts, [980]);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.deepEqual(events, ['load']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

test('a delayed XMLHttpRequest goes out with only the time left, so an answer slower than that times out at the original deadline', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 40 } }));
  // Slower than the 160 ms left after the hold, faster than a fresh 200 ms timeout.
  app.network.latency = 180;
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  xhr.timeout = 200;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  app.clock.now += 40;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(app.timeouts, [160]);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

// A held request with its own timeout, opened and sent; the events it ends with.
function heldWithTimeout(app: ReturnType<typeof appRuntime>, timeout: number) {
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  xhr.timeout = timeout;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  return events;
}

test('a held XMLHttpRequest whose delay timer runs only after its own timeout passed times out and is never sent', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }));
  const events = heldWithTimeout(app, 500);
  app.clock.now += 600;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a held XMLHttpRequest whose own timeout passed when the walk ends times out once and is never sent', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 5_000 } }));
  const events = heldWithTimeout(app, 200);
  // The walk ends before the timer set for the timeout has run.
  app.clock.now += 250;
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual(events, ['timeout']);
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(app.timeouts, []);
});

// A request made before the app replaced its XMLHttpRequest constructor with one that has no React Native
// hooks; the request keeps its own.
function heldAfterConstructorSwap(
  app: ReturnType<typeof appRuntime>,
  delay: number,
  timeout: number,
) {
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: delay } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  app.run('globalThis.XMLHttpRequest = function XMLHttpRequest() {}');
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  xhr.timeout = timeout;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  return events;
}

test('a held XMLHttpRequest whose delay timer runs late times out by its own hooks after the app replaced its constructor', async () => {
  const app = appRuntime();
  const events = heldAfterConstructorSwap(app, 20, 500);
  app.clock.now += 600;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a held XMLHttpRequest released after its timeout times out by its own hooks after the app replaced its constructor', async () => {
  const app = appRuntime();
  const events = heldAfterConstructorSwap(app, 5_000, 100);
  app.clock.now += 150;
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('an XMLHttpRequest made before the app replaced its constructor still fails by its own hooks', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  app.run('globalThis.XMLHttpRequest = function XMLHttpRequest() {}');
  const done = new Promise<string>((resolve) => {
    xhr.onload = () => resolve(`load ${String(xhr.status)}`);
  });
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  assert.equal(await done, 'load 503');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('an XMLHttpRequest with a timeout but without completion hooks of its own is sent at once, unheld, and spends no rule', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 5_000 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  xhr.__didCompleteResponse = undefined;
  xhr.timeout = 100;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
  assert.deepEqual(app.timeouts, [100]);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }]);
  // The network's answer completes through the hook, so it comes back before that answer.
  delete xhr.__didCompleteResponse;
  await new Promise((resolve) => setTimeout(resolve, 10));
});

// A held request whose upload copy runs app code: reading its file part takes the given time on the app's
// clock and runs the given change.
function heldWithSlowCopy(
  app: ReturnType<typeof appRuntime>,
  timeout: number,
  copyMs: number,
  change: (xhr: Record<string, unknown>) => void,
) {
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> &
    AppXhr & {
      send(body: unknown): void;
    };
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  const part: Record<string, unknown> = {};
  Object.defineProperty(part, 'uri', {
    enumerable: true,
    get() {
      app.clock.now += copyMs;
      change(xhr);
      return 'file:///photo.jpg';
    },
  });
  const form = app.run('new FormData()') as { append(key: string, value: unknown): void };
  form.append('photo', part);
  xhr.timeout = timeout;
  xhr.open('POST', 'https://api.example/save');
  xhr.send(form);
  return { xhr, events };
}

test('a held XMLHttpRequest times out at the deadline set when the app sent it, after a slow body copy', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 5_000 } }));
  const { events } = heldWithSlowCopy(app, 400, 300, () => {});
  // 100 ms were left after the copy; a timer started after it would wait the full 400.
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

// A held request whose timeout getter gives the budget at send and nothing on any later read.
function heldWithFadingTimeout(app: ReturnType<typeof appRuntime>, delay: number, timeout: number) {
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: delay } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const events: string[] = [];
  xhr.onload = () => events.push('load');
  xhr.ontimeout = () => events.push('timeout');
  let reads = 0;
  Object.defineProperty(xhr, 'timeout', {
    configurable: true,
    get: () => (++reads === 1 ? timeout : 0),
    set: () => {},
  });
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  return events;
}

test('a held XMLHttpRequest times out at the budget its timeout gave at send, though a later read gives none', async () => {
  const app = appRuntime();
  const events = heldWithFadingTimeout(app, 5_000, 100);
  app.clock.now += 100;
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a held XMLHttpRequest released after the budget its timeout gave at send is never sent, though a later read gives none', async () => {
  const app = appRuntime();
  const events = heldWithFadingTimeout(app, 5_000, 300);
  app.clock.now += 350;
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a held XMLHttpRequest without a timeout is held the full delay, after a slow body copy', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 60 } }));
  heldWithSlowCopy(app, 0, 100, () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

test('a held XMLHttpRequest whose time ran out is never sent, though the device clock was set back', async () => {
  const late = appRuntime();
  arm(late, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }));
  const lateEvents = heldWithTimeout(late, 500);
  late.clock.now += 600;
  late.clock.wall -= 10_000;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(lateEvents, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(late.sent)), []);
});

test('a held XMLHttpRequest released after its time ran out is never sent, though the device clock was set back', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 5_000 } }));
  const events = heldWithTimeout(app, 100);
  app.clock.now += 150;
  app.clock.wall -= 1_000;
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(events, ['timeout']);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a held XMLHttpRequest sent without a timeout goes out without one, though the app set one while it was held', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 30 } }));
  const { xhr, events } = heldWithSlowCopy(app, 0, 0, (request) => {
    request.timeout = 50;
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(events, ['load']);
  assert.deepEqual(app.timeouts, [0]);
  assert.equal(xhr.timeout, 50);
});

test('a held XMLHttpRequest counts its body copy against the timeout it had when sent', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 30 } }));
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> &
    AppXhr & {
      send(body: unknown): void;
    };
  const done = new Promise<string>((resolve) => {
    xhr.onload = () => resolve('load');
    xhr.ontimeout = () => resolve('timeout');
  });
  // Copying the upload reads its file part, which takes 100 ms and changes the timeout.
  const part: Record<string, unknown> = {};
  Object.defineProperty(part, 'uri', {
    enumerable: true,
    get() {
      app.clock.now += 100;
      xhr.timeout = 10_000;
      return 'file:///photo.jpg';
    },
  });
  const form = app.run('new FormData()') as { append(key: string, value: unknown): void };
  form.append('photo', part);
  xhr.timeout = 300;
  xhr.open('POST', 'https://api.example/save');
  xhr.send(form);
  app.clock.now += 30;
  assert.equal(await done, 'load');
  assert.deepEqual(app.timeouts, [170]);
});

test('an XMLHttpRequest opened before the first fault step and sent after it is shaped by its own method and URL', async () => {
  const app = appRuntime();
  const opened = () => {
    const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
    const done = new Promise<{ event: string; status: number }>((resolve) => {
      xhr.onload = () => resolve({ event: 'load', status: xhr.status as number });
      xhr.onerror = () => resolve({ event: 'error', status: xhr.status as number });
    });
    return { xhr, done };
  };
  const failed = opened();
  failed.xhr.open('POST', 'https://api.example/save');
  const offline = opened();
  offline.xhr.open('GET', 'https://api.example/cards');
  const held = opened();
  held.xhr.open('PUT', 'https://api.example/policy');
  const other = opened();
  other.xhr.open('GET', 'https://api.example/save');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', { scope: 'next', match: '/cards', action: { kind: 'network-error' } }),
    rule('a:3', { scope: 'next', match: '/policy', action: { kind: 'delay', ms: 30 } }),
  );
  other.xhr.send();
  failed.xhr.send();
  offline.xhr.send();
  held.xhr.send();
  assert.deepEqual(await failed.done, { event: 'load', status: 503 });
  assert.deepEqual(await offline.done, { event: 'error', status: 0 });
  assert.deepEqual(await other.done, { event: 'load', status: 200 });
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'GET', url: 'https://api.example/save' },
  ]);
  assert.deepEqual(await held.done, { event: 'load', status: 200 });
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'GET', url: 'https://api.example/save' },
    { method: 'PUT', url: 'https://api.example/policy' },
  ]);
  assert.deepEqual(
    (counts(app) as { key: string; matched: number }[]).map(({ key, matched }) => [key, matched]),
    [
      ['a:1', 1],
      ['a:2', 1],
      ['a:3', 1],
    ],
  );
});

test('an XMLHttpRequest opened before the first fault step and held, then reopened, leaves the new request untouched', async () => {
  const app = appRuntime();
  const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
  const done = new Promise<string>((resolve) => {
    xhr.onload = () => resolve('load');
    xhr.onerror = () => resolve('error');
  });
  xhr.open('POST', 'https://api.example/save');
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 30 } }));
  xhr.send();
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  xhr.abort();
  xhr.open('POST', 'https://api.example/other');
  // The hold ends while the reopened request is opened and unsent, the one state where only the open
  // count tells the two requests apart.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(xhr.readyState, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  xhr.send();
  assert.equal(await done, 'load');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/other' },
  ]);
});

test('an XMLHttpRequest reused across walks and reopened between them is matched by its current method and URL', async () => {
  const app = appRuntime();
  const reused = () => {
    const xhr = app.run('new XMLHttpRequest()') as Record<string, unknown> & AppXhr;
    const done = new Promise<{ event: string; status: number; url: unknown }>((resolve) => {
      xhr.onload = () =>
        resolve({ event: 'load', status: xhr.status as number, url: xhr.responseURL });
      xhr.onerror = () => resolve({ event: 'error', status: 0, url: xhr.responseURL });
    });
    return { xhr, done };
  };
  arm(app);
  const save = reused();
  save.xhr.open('GET', 'https://api.example/cards');
  save.xhr.abort();
  const other = reused();
  other.xhr.open('POST', 'https://api.example/old');
  other.xhr.abort();
  assert.equal((app.read(finishExpression('run-1')) as { state: string }).state, 'ok');
  save.xhr.open('POST', 'https://api.example/save');
  other.xhr.open('PUT', 'https://api.example/other');
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', { scope: 'next', match: '/old', action: { kind: 'network-error' } }),
  );
  save.xhr.send();
  other.xhr.send();
  assert.deepEqual(await save.done, {
    event: 'load',
    status: 503,
    url: 'https://api.example/save',
  });
  assert.deepEqual(await other.done, {
    event: 'load',
    status: 200,
    url: 'https://api.example/other',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'PUT', url: 'https://api.example/other' },
  ]);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 0, remaining: 1 },
  ]);
});

test('a send the app’s XMLHttpRequest refuses spends no rule and leaves the next open and send working', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', count: 2, match: '/save', action: { kind: 'delay', ms: 30 } }),
  );
  const xhr = app.run('new XMLHttpRequest()') as AppXhr;
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  assert.throws(() => xhr.send(), /already been sent/);
  xhr.abort();
  assert.throws(() => xhr.send(), /has not been opened/);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 1 }]);
  xhr.open('POST', 'https://api.example/save');
  xhr.send();
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 2, remaining: 0 }]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/save' },
  ]);
});

test('an aborted fetch ends as the app’s own fetch ends it, never as the shaped failure', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
  );
  const before = app.run(
    `(function () { var c = new AbortController(); c.abort(); return fetch('https://api.example/save', { method: 'POST', signal: c.signal }); })()`,
  ) as Promise<unknown>;
  await assert.rejects(before, (error: Error) => error.message === 'Aborted');
  const during = app.run(
    `(function () { var c = new AbortController(); var p = fetch('https://api.example/home', { signal: c.signal }); c.abort(); return p; })()`,
  ) as Promise<unknown>;
  await assert.rejects(during, (error: Error) => error.message === 'Aborted');
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 0, remaining: 1 },
    { key: 'a:2', matched: 1, remaining: 0 },
  ]);
});

test('a fetch the app aborts while its own fetch makes the request ends aborted, unshaped, and spends no rule', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
    rule('a:3', { scope: 'next', match: '/later', action: { kind: 'delay', ms: 20 } }),
  );
  // Reading the body, as making the request does, aborts the request.
  const aborting = (url: string) =>
    app.run(
      `(function () {
        var c = new AbortController();
        var init = { method: 'POST', signal: c.signal };
        Object.defineProperty(init, 'body', { enumerable: true, get: function () { c.abort(); return 'write'; } });
        return fetch(${JSON.stringify(url)}, init);
      })()`,
    ) as Promise<unknown>;
  for (const url of [
    'https://api.example/save',
    'https://api.example/home',
    'https://api.example/later',
  ])
    await assert.rejects(aborting(url), (error: Error) => error.message === 'Aborted');
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 0, remaining: 1 },
    { key: 'a:2', matched: 0, remaining: 1 },
    { key: 'a:3', matched: 0, remaining: 1 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  const failed = await app.fetch('https://api.example/save', { method: 'POST' });
  assert.equal(failed.status, 503);
});

// React Native's fetch reads a call's method and signal itself, so QaReN reads neither through a getter: a
// second read could answer differently, here a GET with a body, which the app's fetch refuses, or an aborted
// signal.
const VARYING_OPTIONS = (url: string, fields: string) => `(function () {
  var reads = { method: 0, signal: 0 };
  var first = new AbortController();
  var init = { body: 'write' };
  if (${JSON.stringify(fields)}.indexOf('method') >= 0) Object.defineProperty(init, 'method', { enumerable: true, get: function () {
    reads.method++;
    return reads.method === 1 ? 'POST' : 'GET';
  } });
  else init.method = 'POST';
  if (${JSON.stringify(fields)}.indexOf('signal') >= 0) Object.defineProperty(init, 'signal', { enumerable: true, get: function () {
    reads.signal++;
    if (reads.signal === 1) return first.signal;
    var then = new AbortController();
    then.abort();
    return then.signal;
  } });
  globalThis.reads = reads;
  return fetch(${JSON.stringify(url)}, init).then(
    function (response) { return 'status ' + response.status; },
    function (error) { return error.name + ': ' + error.message; });
})()`;

test('on React Native’s fetch, a call a rule may match whose method or signal is a getter goes on as the app made it and stops the run', async () => {
  for (const fields of ['method', 'signal', 'method signal']) {
    const app = appRuntime();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
      rule('a:2', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
    );
    assert.equal(
      await app.run(VARYING_OPTIONS('https://api.example/save', fields)),
      'status 200',
      fields,
    );
    // Only the app's fetch read each getter, once.
    assert.deepEqual(
      app.read('reads'),
      { method: fields.includes('method') ? 1 : 0, signal: fields.includes('signal') ? 1 : 0 },
      fields,
    );
    // After the stop nothing more is shaped, and a later matching request is recorded beside the first.
    assert.equal(
      (await app.fetch('https://api.example/home', { method: 'GET' })).status,
      200,
      fields,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [
        { method: 'POST', url: 'https://api.example/save' },
        { method: 'GET', url: 'https://api.example/home' },
      ],
      fields,
    );
    assert.deepEqual(
      renewed(app),
      {
        state: 'ok',
        counts: [
          { key: 'a:1', matched: 0, remaining: 1 },
          { key: 'a:2', matched: 0, remaining: 1 },
        ],
        unknownFetch: ['a:1', 'a:2'],
        unknownWhy: 'options',
      },
      fields,
    );
  }
});

test('on React Native’s fetch, a getter-valued call no rule can match goes on as the app made it and the run goes on', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
  );
  // The /home URL rules out the only rule, whatever the method getter answers.
  assert.equal(
    await app.run(VARYING_OPTIONS('https://api.example/home', 'method signal')),
    'status 200',
  );
  assert.deepEqual(app.read('reads'), { method: 1, signal: 1 });
  // A plain GET to /save rules it out too, though its signal is a getter.
  assert.equal(
    await settled(
      app.run(`(function () {
        var init = { method: 'GET' };
        Object.defineProperty(init, 'signal', { enumerable: true, get: function () { return undefined; } });
        return fetch('https://api.example/save', init);
      })()`) as Promise<unknown>,
    ),
    'status 200',
  );
  assert.equal('unknownFetch' in renewed(app), false);
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
});

test('on React Native’s fetch, an input object whose URL is a getter is not read, and stops the run on each rule its method leaves possible', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', {
      scope: 'next',
      method: 'DELETE',
      match: '/item',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:3', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
  );
  const call = `(function () {
    globalThis.__urlReads = 0;
    var input = { method: 'POST' };
    Object.defineProperty(input, 'url', { get: function () { __urlReads++; return 'https://api.example/save'; } });
    return fetch(input, { method: 'POST', body: 'write' });
  })()`;
  const outcome = async (on: ReturnType<typeof appRuntime>) => [
    await settled(on.run(call) as Promise<unknown>),
    on.run('__urlReads'),
    JSON.parse(JSON.stringify(on.sent)),
  ];
  // The call goes on exactly as it does with no rule armed.
  assert.deepEqual(await outcome(app), await outcome(appRuntime()));
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [
      { key: 'a:1', matched: 0, remaining: 1 },
      { key: 'a:2', matched: 0, remaining: 1 },
      { key: 'a:3', matched: 0, remaining: 1 },
    ],
    // POST rules out the DELETE rule; with the URL unknown, the POST rule and the any-method rule stay possible.
    unknownFetch: ['a:1', 'a:3'],
    unknownWhy: 'options',
  });
});

test('a shaped fetch reads the app’s options as their own getters expect', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
  );
  // A RequestInit class whose body getter reads a private field works only on its own instance.
  const outcome = (url: string) =>
    app.run(
      `(function () {
        class Init {
          #body = 'write';
          method = 'POST';
          get body() { return this.#body; }
        }
        return fetch(${JSON.stringify(url)}, new Init()).then(
          function (response) { return 'status ' + response.status; },
          function (error) { return error.name + ': ' + error.message; });
      })()`,
    ) as Promise<string>;
  assert.equal(await outcome('https://api.example/save'), 'status 503');
  assert.equal(await outcome('https://api.example/home'), 'TypeError: Network request failed');
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 1, remaining: 0 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

test('a shaped fetch leaves an option the app’s Request never reads unread', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/home', action: { kind: 'network-error' } }),
  );
  // Reading this option would abort the request; the app's Request never reads it.
  const outcome = (url: string) =>
    app.run(
      `(function () {
        var c = new AbortController();
        globalThis.priorityReads = 0;
        var init = { method: 'POST', signal: c.signal };
        Object.defineProperty(init, 'priority', { enumerable: true, get: function () {
          globalThis.priorityReads++;
          c.abort();
          return 'high';
        } });
        return fetch(${JSON.stringify(url)}, init).then(
          function (response) { return 'status ' + response.status; },
          function (error) { return error.name + ': ' + error.message; });
      })()`,
    ) as Promise<string>;
  assert.equal(await outcome('https://api.example/save'), 'status 503');
  assert.equal(app.run('priorityReads'), 0);
  assert.equal(await outcome('https://api.example/home'), 'TypeError: Network request failed');
  assert.equal(app.run('priorityReads'), 0);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 1, remaining: 0 },
    { key: 'a:2', matched: 1, remaining: 0 },
  ]);
});

test('an XMLHttpRequest reopened while its send is held or failing keeps the new request untouched', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/old', action: { kind: 'delay', ms: 30 } }),
    rule('a:2', { scope: 'next', match: '/gone', action: { kind: 'status', status: 500 } }),
  );
  const held = app.run('new XMLHttpRequest()') as {
    open(m: string, u: string): void;
    send(): void;
    abort(): void;
  };
  held.open('POST', 'https://api.example/old');
  held.send();
  held.abort();
  held.open('POST', 'https://api.example/new');
  const failing = app.run('new XMLHttpRequest()') as {
    open(m: string, u: string): void;
    send(): void;
    abort(): void;
    readyState: number;
    status: number;
  };
  failing.open('GET', 'https://api.example/gone');
  failing.send();
  failing.abort();
  failing.open('GET', 'https://api.example/next');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.deepEqual([failing.readyState, failing.status], [1, 0]);
  held.send();
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/new' },
  ]);
});

test('an abort during a shaped fetch sends nothing, even after the app reuses its options with a new signal', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      count: 2,
      match: '/fail',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', {
      scope: 'next',
      match: '/offline',
      action: { kind: 'network-error' },
    }),
    rule('a:3', {
      scope: 'next',
      match: '/slow',
      action: { kind: 'delay', ms: 30 },
    }),
  );
  for (const path of ['/fail', '/offline', '/slow']) {
    const reused = app.run(
      `(function () {
        var first = new AbortController();
        var init = { method: 'POST', signal: first.signal };
        var p = fetch('https://api.example${path}', init);
        init.signal = new AbortController().signal;
        first.abort();
        return p;
      })()`,
    ) as Promise<unknown>;
    await assert.rejects(reused, (error: Error) => error.name === 'AbortError');
  }
  const request = app.run(
    `(function () {
      var c = new AbortController();
      var p = fetch({ url: 'https://api.example/fail', method: 'POST', signal: c.signal });
      c.abort();
      return p;
    })()`,
  ) as Promise<unknown>;
  await assert.rejects(request, (error: Error) => error.name === 'AbortError');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
});

// The parts each upload's send took, as React Native's send takes them from getParts.
function sentParts(app: { read(expression: string): unknown }): unknown {
  return JSON.parse(JSON.stringify(app.read('globalThis.__sentParts || []')));
}

const HELD_APPS = [() => appRuntime()];

test('a held fetch is sent with the options the app gave when it called fetch', async () => {
  for (const make of HELD_APPS) {
    const app = make();
    arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }));
    const response = app.run(
      `(function () {
        var init = { method: 'POST', body: 'original' };
        var p = fetch('https://api.example/save', init);
        init.method = 'DELETE';
        init.body = 'changed';
        return p;
      })()`,
    ) as Promise<{ status: number }>;
    assert.equal((await response).status, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
      { method: 'POST', url: 'https://api.example/save' },
    ]);
    assert.deepEqual(app.bodies, ['original']);
  }
});

test('a held request keeps the options fetch read and the bytes it was given, on the timer and at walk end', async () => {
  for (const make of HELD_APPS) {
    for (const release of ['timer', 'walk end'] as const) {
      const app = make();
      arm(
        app,
        rule('a:1', {
          scope: 'next',
          method: 'DELETE',
          match: '/item',
          action: { kind: 'delay', ms: release === 'timer' ? 20 : 60_000 },
        }),
      );
      const response = app.run(
        `(function () {
          var init = { body: new Uint8Array([1, 2, 3]) };
          Object.defineProperty(init, 'method', { value: 'DELETE', enumerable: false });
          var p = fetch('https://api.example/item', init);
          init.body[0] = 9;
          return p;
        })()`,
      ) as Promise<{ status: number }>;
      if (release === 'walk end') {
        await new Promise((resolve) => setTimeout(resolve, 0));
        app.run(finishExpression('run-1'));
      }
      assert.equal((await response).status, 200, release);
      assert.deepEqual(
        JSON.parse(JSON.stringify(app.sent)),
        [{ method: 'DELETE', url: 'https://api.example/item' }],
        release,
      );
      assert.deepEqual(Array.from(app.bodies[0] as Uint8Array), [1, 2, 3], release);
    }
  }
});

test('a held XMLHttpRequest sends the bytes it was given, even when the app changes them while it waits', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/upload', action: { kind: 'delay', ms: 20 } }));
  app.run(
    `(function () {
      var bytes = new Uint8Array([1, 2, 3]);
      var xhr = new XMLHttpRequest();
      xhr.open('POST', 'https://api.example/upload');
      xhr.send(bytes);
      bytes[0] = 9;
    })()`,
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(app.sent.length, 1);
  assert.deepEqual(Array.from(app.bodies[0] as Uint8Array), [1, 2, 3]);
});

test('a held upload keeps each file part as given, through fetch and XMLHttpRequest', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', count: 2, match: '/upload', action: { kind: 'delay', ms: 20 } }),
  );
  app.run(
    `(function () {
      function upload() {
        var file = { uri: 'file:///photo-a.jpg', name: 'photo-a.jpg', type: 'image/jpeg' };
        var form = new FormData();
        form.append('photo', file);
        return { file: file, form: form };
      }
      var first = upload();
      fetch('https://api.example/upload', { method: 'POST', body: first.form });
      var second = upload();
      var xhr = new XMLHttpRequest();
      xhr.open('POST', 'https://api.example/upload');
      xhr.send(second.form);
      [first.file, second.file].forEach(function (file) {
        file.uri = 'file:///photo-b.jpg';
        file.name = 'photo-b.jpg';
        file.type = 'image/png';
      });
    })()`,
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(app.bodies.length, 2);
  assert.equal((sentParts(app) as unknown[]).length, 2);
  for (const parts of sentParts(app) as unknown[])
    assert.deepEqual(parts, [
      {
        uri: 'file:///photo-a.jpg',
        name: 'photo-a.jpg',
        type: 'image/jpeg',
        headers: { filename: 'photo-a.jpg', 'content-type': 'image/jpeg' },
      },
    ]);
});

test('on React Native’s fetch, a URL object beside a getter-valued method is not converted, so it goes to the URL React Native converts it to', async () => {
  const call = `(function () {
    globalThis.URL = function (text) { this.href = String(text); this.reads = 0; };
    URL.prototype.toString = function () { return this.reads++ === 0 ? this.href : 'https://api.example/elsewhere'; };
    globalThis.__methodReads = 0;
    var init = { body: 'write' };
    Object.defineProperty(init, 'method', { enumerable: true, get: function () { __methodReads++; return 'POST'; } });
    globalThis.__target = new URL('https://api.example/save');
    return fetch(__target, init);
  })()`;
  const outcome = async (on: ReturnType<typeof appRuntime>) => [
    await settled(on.run(call) as Promise<unknown>),
    on.run('__target.reads'),
    on.run('__methodReads'),
    JSON.parse(JSON.stringify(on.sent)),
  ];
  const stock = await outcome(appRuntime());
  assert.deepEqual(stock, [
    'status 200',
    1,
    1,
    [{ method: 'POST', url: 'https://api.example/save' }],
  ]);
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/save',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', { scope: 'next', match: '/elsewhere', action: { kind: 'network-error' } }),
  );
  assert.deepEqual(await outcome(app), stock);
  assert.deepEqual(renewed(app), {
    state: 'ok',
    counts: [
      { key: 'a:1', matched: 0, remaining: 1 },
      { key: 'a:2', matched: 0, remaining: 1 },
    ],
    unknownFetch: ['a:1', 'a:2'],
    unknownWhy: 'options',
  });
});

test('on React Native’s fetch, a request a getter starts while an unrelated call is read is matched like any other', async () => {
  const starts = {
    // A getter-valued method on a call no rule can match, starting a fetch.
    'method getter, fetch': `(function () {
      var init = {};
      Object.defineProperty(init, 'method', { enumerable: true, get: function () {
        if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
        return 'GET';
      } });
      return fetch('https://api.example/home', init);
    })()`,
    // The same, starting an XMLHttpRequest.
    'method getter, XMLHttpRequest': `(function () {
      var init = {};
      Object.defineProperty(init, 'method', { enumerable: true, get: function () {
        if (!globalThis.__inner) {
          var xhr = new XMLHttpRequest();
          globalThis.__inner = new Promise(function (resolve) {
            xhr.onload = function () { resolve({ status: xhr.status }); };
            xhr.onerror = function () { resolve({ status: 'error' }); };
          });
          xhr.open('POST', 'https://api.example/save');
          xhr.send('inner');
        }
        return 'GET';
      } });
      return fetch('https://api.example/home', init);
    })()`,
    // A body getter on a plain call no rule matches, starting a fetch.
    'body getter, fetch': `(function () {
      var init = { method: 'POST' };
      Object.defineProperty(init, 'body', { enumerable: true, get: function () {
        if (!globalThis.__inner) globalThis.__inner = fetch('https://api.example/save', { method: 'POST', body: 'inner' });
        return 'outer';
      } });
      return fetch('https://api.example/home', init);
    })()`,
  };
  for (const [name, call] of Object.entries(starts)) {
    const app = appRuntime();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'status', status: 503 },
      }),
    );
    assert.equal(await settled(app.run(call) as Promise<unknown>), 'status 200', name);
    const inner = await (app.run('__inner') as Promise<{ status: number | string }>);
    assert.equal(inner.status, 503, name);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)).map((one: { url: string }) => one.url),
      ['https://api.example/home'],
      name,
    );
    assert.equal('unknownFetch' in renewed(app), false, name);
    assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }], name);
  }
});

test('a fetch a delay rule matches by a getter-valued method is not held: it goes on as the app made it and stops the run', async () => {
  for (const make of HELD_APPS) {
    const app = make();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'DELETE',
        match: '/item',
        action: { kind: 'delay', ms: 5_000 },
      }),
    );
    const reads = app.run(
      `(function () {
        var reads = { count: 0 };
        var init = {};
        Object.defineProperty(init, 'method', {
          enumerable: true,
          get: function () { reads.count++; return reads.count === 1 ? 'DELETE' : 'GET'; },
        });
        globalThis.__held = fetch('https://api.example/item', init);
        return reads;
      })()`,
    ) as { count: number };
    // Sent at the call, before anything is awaited: a hold would send nothing yet.
    assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
      { method: 'DELETE', url: 'https://api.example/item' },
    ]);
    assert.equal((await (app.run('globalThis.__held') as Promise<{ status: number }>)).status, 200);
    assert.equal(app.sent.length, 1);
    assert.equal(reads.count, 1);
    assert.deepEqual(renewed(app), {
      state: 'ok',
      counts: [{ key: 'a:1', matched: 0, remaining: 1 }],
      unknownFetch: ['a:1'],
      unknownWhy: 'options',
    });
  }
});

test('a fetch no rule shapes reaches the app’s fetch as the app made it, and uses up its Request', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }));
  const outcome = (await app.run(
    `(function () {
      var other = new Request('https://api.example/other', { method: 'POST', body: 'write' });
      var controller = new AbortController();
      controller.abort();
      var aborted = new Request('https://api.example/save', { method: 'POST', body: 'write', signal: controller.signal });
      return Promise.all([
        fetch(other).then(function (r) { return r.status; }),
        fetch(aborted).then(function () { return 'sent'; }, function (e) { return e.message; }),
      ]).then(function (results) {
        return fetch(other).then(function () { return 'sent again'; }, function (e) { return e.message; })
          .then(function (again) { return { results: results, used: [other.bodyUsed, aborted.bodyUsed], again: again }; });
      });
    })()`,
  )) as { results: unknown[]; used: boolean[]; again: string };
  assert.deepEqual(JSON.parse(JSON.stringify(outcome)), {
    results: [200, 'Aborted'],
    used: [true, true],
    again: 'Already read',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/other' },
  ]);
  assert.deepEqual(app.bodies, ['write']);
});

test('an option fetch never reads cannot carry a request a rule fails to the network', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
    rule('a:2', { scope: 'next', match: '/later', action: { kind: 'delay', ms: 20 } }),
  );
  const make = (url: string) =>
    app.run(
      `(function () {
        var init = { method: 'POST', body: 'write' };
        Object.defineProperty(init, 'trace', { enumerable: true, get: function () { throw new Error('trace'); } });
        return fetch(${JSON.stringify(url)}, init);
      })()`,
    ) as Promise<{ status: number }>;
  assert.equal((await make('https://api.example/save')).status, 503);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  const later = make('https://api.example/later');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), []);
  assert.equal((await later).status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/later' },
  ]);
});

test('a held Request and a held upload keep their own body and each file name and type', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', count: 2, match: '/upload', action: { kind: 'delay', ms: 20 } }),
  );
  const used = app.run(
    `(function () {
      function upload() {
        var file = { uri: 'file:///photo-a.jpg' };
        Object.defineProperty(file, 'name', { value: 'photo-a.jpg', writable: true, enumerable: false });
        Object.defineProperty(file, 'type', { value: 'image/jpeg', writable: true, enumerable: false });
        var form = new FormData();
        form.append('photo', file);
        return { file: file, form: form };
      }
      var first = upload();
      var request = new Request('https://api.example/upload', { method: 'POST', body: first.form });
      fetch(request);
      var second = upload();
      var xhr = new XMLHttpRequest();
      xhr.open('POST', 'https://api.example/upload');
      xhr.send(second.form);
      [first, second].forEach(function (one) {
        one.file.uri = 'file:///photo-b.jpg';
        one.file.name = 'photo-b.jpg';
        one.file.type = 'image/png';
        one.form.append('extra', 'added later');
      });
      return request.bodyUsed;
    })()`,
  );
  assert.equal(used, true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(app.bodies.length, 2);
  // React Native reads a file part's name and type by name, whether or not they are its own fields.
  assert.equal((sentParts(app) as unknown[]).length, 2);
  for (const parts of sentParts(app) as unknown[])
    assert.deepEqual(parts, [
      {
        uri: 'file:///photo-a.jpg',
        headers: { filename: 'photo-a.jpg', 'content-type': 'image/jpeg' },
      },
    ]);
});

test('a held fetch with its own body leaves the Request it was given unused, as fetch does', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'next', match: '/save', action: { kind: 'delay', ms: 20 } }));
  const outcome = (await app.run(
    `(function () {
      var request = new Request('https://api.example/save', { method: 'POST', body: 'from request' });
      return fetch(request, { body: 'from options' }).then(function () {
        var used = request.bodyUsed;
        return fetch(request).then(function (r) { return { used: used, again: r.status }; },
          function (e) { return { used: used, again: e.message }; });
      });
    })()`,
  )) as { used: boolean; again: unknown };
  assert.deepEqual(JSON.parse(JSON.stringify(outcome)), { used: false, again: 200 });
  assert.deepEqual(app.bodies, ['from options', 'from request']);
});

test('a held fetch that turns a GET Request into a save sends the headers and method of the call', async () => {
  for (const release of ['timer', 'walk end'] as const) {
    const app = appRuntime();
    arm(
      app,
      rule('a:1', {
        scope: 'next',
        method: 'POST',
        match: '/save',
        action: { kind: 'delay', ms: release === 'timer' ? 20 : 60_000 },
      }),
    );
    const response = app.run(
      `(function () {
        var request = new Request('https://api.example/save', { headers: { 'X-Token': 'a' } });
        var p = fetch(request, { method: 'POST', body: 'save' });
        request.headers['X-Token'] = 'b';
        globalThis.__request = request;
        return p;
      })()`,
    ) as Promise<{ status: number }>;
    if (release === 'walk end') {
      await new Promise((resolve) => setTimeout(resolve, 0));
      app.run(finishExpression('run-1'));
    }
    assert.equal((await response).status, 200, release);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.sent)),
      [{ method: 'POST', url: 'https://api.example/save' }],
      release,
    );
    assert.deepEqual(JSON.parse(JSON.stringify(app.headers)), [{ 'X-Token': 'a' }], release);
    assert.deepEqual(app.bodies, ['save'], release);
    assert.equal(app.run('globalThis.__request.bodyUsed'), false, release);
  }
});

test('a shaped fetch leaves no listener on a signal the app keeps reusing', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      match: '/fail',
      action: { kind: 'status', status: 503 },
    }),
    rule('a:2', {
      scope: 'next',
      match: '/slow',
      action: { kind: 'delay', ms: 10 },
    }),
  );
  app.run(`globalThis.__signal = {
    aborted: false,
    listeners: [],
    addEventListener: function (type, listener) { this.listeners.push(listener); },
    removeEventListener: function (type, listener) {
      var at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    },
  }`);
  const failed = (await app.run(`fetch('https://api.example/fail', { signal: __signal })`)) as {
    status: number;
  };
  assert.equal(failed.status, 503);
  const slow = (await app.run(`fetch('https://api.example/slow', { signal: __signal })`)) as {
    status: number;
  };
  assert.equal(slow.status, 200);
  assert.equal(app.run('__signal.listeners.length'), 0);
});

test('an open the app makes on a request still in flight throws and leaves that request shaped', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      match: '/slow',
      action: { kind: 'delay', ms: 30 },
    }),
    rule('a:2', {
      scope: 'next',
      match: '/fail',
      action: { kind: 'status', status: 500 },
    }),
  );
  const held = app.run('new XMLHttpRequest()') as {
    open(m: string, u: string): void;
    send(): void;
  };
  held.open('POST', 'https://api.example/slow');
  held.send();
  assert.throws(() => held.open('POST', 'https://api.example/other'), /already sending/);
  const failing = app.run('new XMLHttpRequest()') as Record<string, unknown> & {
    open(m: string, u: string): void;
    send(): void;
  };
  const failed = new Promise<number>((resolve) => {
    failing.onload = () => resolve(failing.status as number);
  });
  failing.open('GET', 'https://api.example/fail');
  failing.send();
  assert.throws(() => failing.open('GET', 'https://api.example/other'), /already sending/);
  const settled = await Promise.race([
    failed,
    new Promise<string>((resolve) => setTimeout(() => resolve('never completed'), 60)),
  ]);
  assert.equal(settled, 500);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(JSON.parse(JSON.stringify(app.sent)), [
    { method: 'POST', url: 'https://api.example/slow' },
  ]);
});

test('a method or URL text that does not match passes the request through untouched', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      method: 'POST',
      match: '/Save',
      action: { kind: 'status', status: 503 },
    }),
  );
  assert.equal((await app.fetch('https://api.example/Save')).status, 200);
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 200);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 0, remaining: 1 }]);
});

test('the next N scope stops after N, and every scope shapes each request', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', {
      scope: 'next',
      count: 2,
      match: '/two',
      action: { kind: 'status', status: 502 },
    }),
    rule('a:2', { scope: 'every', match: '/all', action: { kind: 'status', status: 429 } }),
  );
  const two = [];
  for (let i = 0; i < 3; i++) two.push((await app.fetch('https://api.example/two')).status);
  const all = [];
  for (let i = 0; i < 3; i++) all.push((await app.fetch('https://api.example/all')).status);
  assert.deepEqual(two, [502, 502, 200]);
  assert.deepEqual(all, [429, 429, 429]);
  assert.deepEqual(counts(app), [
    { key: 'a:1', matched: 2, remaining: 0 },
    { key: 'a:2', matched: 3, remaining: null },
  ]);
});

test('a renewal in time keeps rules shaping; once the lease runs out, a renewal does not resume them', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'every', match: '/save', action: { kind: 'status', status: 503 } }),
  );
  app.clock.now += REQUEST_FAULT_LEASE_MS - 1;
  counts(app);
  app.clock.now += REQUEST_FAULT_LEASE_MS - 1;
  assert.equal((await app.fetch('https://api.example/save')).status, 503);
  app.clock.now += 1;
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  counts(app);
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
});

const lapsedIn = (reply: unknown) => (reply as { lapsed?: unknown }).lapsed === true;

test('a lease that ran out with a rule still able to shape is reported by each later answer until finish', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'every', match: '/save', action: { kind: 'status', status: 503 } }),
  );
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), false);
  app.clock.now += REQUEST_FAULT_LEASE_MS - 1;
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), false);
  assert.equal((await app.fetch('https://api.example/save')).status, 503);
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  // The renewal that finds the lapse, every later renewal, a rule change and the end all say so, so a lost
  // answer cannot hide it; none of them sets the lease again, adds a rule or changes a count.
  const lapse = {
    state: 'ok',
    counts: [{ key: 'a:1', matched: 1, remaining: null }],
    lapsed: true,
  };
  assert.deepEqual(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)), lapse);
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  assert.deepEqual(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)), lapse);
  const b = rule('b:2', { scope: 'every', match: '/b', action: { kind: 'status', status: 500 } });
  assert.deepEqual(app.read(addExpression('run-1', b, REQUEST_FAULT_LEASE_MS)), lapse);
  const again = {
    ...rule('a:1', { scope: 'every', match: '/save', action: { kind: 'status', status: 503 } }),
  };
  assert.deepEqual(app.read(addExpression('run-1', again, REQUEST_FAULT_LEASE_MS)), lapse);
  assert.deepEqual(app.read(restoreExpression('run-1', [b], REQUEST_FAULT_LEASE_MS)), lapse);
  assert.equal((await app.fetch('https://api.example/b')).status, 200);
  assert.deepEqual(app.read(finishExpression('run-1')), lapse);
  arm(app, rule('c:3', { scope: 'every', match: '/c', action: { kind: 'status', status: 500 } }));
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), false);
});

test('a lease that runs out with only spent rules, or before any rule, is no lapse', () => {
  const app = appRuntime();
  app.run(installExpression('run-1'));
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), false);
  arm(app, {
    ...rule('a:1', { scope: 'next', match: '/a', action: { kind: 'delay', ms: 1 } }),
    remaining: 0,
  });
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), false);
  assert.equal(lapsedIn(app.read(finishExpression('run-1'))), false);
});

test('another run taking the app over starts without the earlier run’s lapse', () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'every', match: '/a', action: { kind: 'status', status: 500 } }));
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal(lapsedIn(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS))), true);
  app.run(installExpression('run-2'));
  const b = rule('b:2', { scope: 'every', match: '/b', action: { kind: 'status', status: 500 } });
  assert.equal(lapsedIn(app.read(addExpression('run-2', b, REQUEST_FAULT_LEASE_MS))), false);
});

// After finish, only its kept answer stays under the global: no wrapper, rule or function.
function assertFinished(app: ReturnType<typeof appRuntime>, owner = 'run-1') {
  assert.equal(app.run('globalThis.fetch === globalThis.__originalFetch'), true);
  assert.equal(app.run('XMLHttpRequest.prototype.send === globalThis.__originalSend'), true);
  const kept = app.read('globalThis.__QAREN_REQUEST_FAULTS__') as {
    v: number;
    done: { owner: string };
  };
  assert.deepEqual(Object.keys(kept), ['v', 'done']);
  assert.equal(kept.v, 0);
  assert.equal(kept.done.owner, owner);
}

test('a finish read again returns its kept answer without cleaning up again, lapse included', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'every', match: '/save', action: { kind: 'status', status: 503 } }),
  );
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  const first = app.read(finishExpression('run-1'));
  assert.deepEqual(first, {
    state: 'ok',
    counts: [{ key: 'a:1', matched: 0, remaining: null }],
    lapsed: true,
  });
  assertFinished(app);
  assert.deepEqual(app.read(finishExpression('run-1')), first);
  assert.deepEqual(app.read(finishExpression('run-2')), { state: 'missing' });
  assert.deepEqual(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)), {
    state: 'missing',
  });
  // A later run installs over the kept answer.
  arm(
    app,
    rule('b:2', { scope: 'every', match: '/save', action: { kind: 'status', status: 500 } }),
  );
  assert.equal((await app.fetch('https://api.example/save')).status, 500);
  assert.equal(lapsedIn(app.read(finishExpression('run-1'))), false);
});

test('finishing returns the counts, releases held requests and restores the app', async () => {
  const app = appRuntime();
  arm(app, rule('a:1', { scope: 'every', match: '/save', action: { kind: 'delay', ms: 60_000 } }));
  const held = app.fetch('https://api.example/save');
  const reply = app.read(finishExpression('run-1')) as { state: string; counts: unknown };
  assert.deepEqual(reply, { state: 'ok', counts: [{ key: 'a:1', matched: 1, remaining: null }] });
  assert.equal((await held).status, 200);
  assertFinished(app);
});

test('another run taking the app over drops the earlier run’s rules and refuses its writes', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'every', match: '/save', action: { kind: 'status', status: 503 } }),
  );
  app.run(installExpression('run-2'));
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  assert.deepEqual(app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)), {
    state: 'foreign',
  });
  assert.deepEqual(app.read(finishExpression('run-1')), { state: 'foreign' });
});

test('installing twice wraps once', () => {
  const app = appRuntime();
  app.run(installExpression('run-1'));
  const wrapped = app.run('globalThis.fetch');
  app.run(installExpression('run-1'));
  assert.equal(app.run('globalThis.fetch'), wrapped);
  app.run(finishExpression('run-1'));
  assert.equal(app.run('globalThis.fetch === globalThis.__originalFetch'), true);
});

// ---------------------------------------------------------------- session

function manualTimers() {
  const ticks: (() => void)[] = [];
  return {
    ticks,
    timers: {
      every(_ms: number, tick: () => void) {
        ticks.push(tick);
        return () => {
          ticks.splice(ticks.indexOf(tick), 1);
        };
      },
    },
  };
}

const failNext: RequestFault = {
  scope: 'next',
  count: 1,
  method: 'POST',
  match: '/save',
  action: { kind: 'status', status: 503 },
};

// Matches the stop for a lost "next" rule by its code and line, not by its class.
function countUnknown(line: number) {
  return (error: unknown) =>
    error instanceof RequestFaultUnavailable &&
    error.code === 'REQUEST_FAULT_COUNT_UNKNOWN' &&
    error.message.includes(`rule at line ${line} shaped is unknown`);
}

test('a session arms a rule, renews it, and settles with counts and cleared cleanup', async () => {
  const app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(app.evaluate, 'run-1', timers);
  await session.arm('qa:3', 3, failNext);
  assert.equal(ticks.length, 1);
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
    ],
    cleanup: 'cleared',
  });
  assert.equal(ticks.length, 0);
  assert.equal(app.run('globalThis.fetch === globalThis.__originalFetch'), true);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
    ],
    cleanup: 'cleared',
  });
});

test('a session with nothing armed settles to nothing', async () => {
  const app = appRuntime();
  assert.equal(
    await new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers).settle(),
    undefined,
  );
});

test('after the app’s JavaScript restarts, a renewal sets an every rule again, and its total becomes unknown', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, scope: 'every', count: undefined });
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  app = appRuntime();
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  assert.deepEqual(await session.settle(), {
    // A request may have used the rule between the last renewal and the restart.
    rules: [{ line: 3, action: 'status', status: 503, method: 'POST', scope: 'every' }],
    cleanup: 'cleared',
    rearmed: 1,
  });
});

test('after the app’s JavaScript restarts, arming another rule sets the earlier unspent rules again', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/first', scope: 'every' });
  assert.equal((await app.fetch('https://api.example/first')).status, 503);
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  app = appRuntime();
  await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/second' });
  assert.equal((await app.fetch('https://api.example/first')).status, 503);
  assert.equal((await app.fetch('https://api.example/second')).status, 503);
  assert.deepEqual(await session.settle(), {
    rules: [
      { line: 3, action: 'status', status: 503, scope: 'every' },
      { line: 4, action: 'status', status: 503, scope: 'next', count: 1, matched: 1 },
    ],
    cleanup: 'cleared',
    rearmed: 1,
  });
});

test('an arm after a restart passes only once the app took the earlier rules back, and a renewal retries them', async () => {
  let app = appRuntime();
  let refuseAdds = false;
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    (e) =>
      refuseAdds && (e.includes('S.add(') || e.includes('S.restore('))
        ? Promise.resolve({ error: 'timed out' })
        : app.evaluate(e),
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/first', scope: 'every' });
  app = appRuntime();
  refuseAdds = true;
  await assert.rejects(
    session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/second' }),
    RequestFaultUnavailable,
  );
  refuseAdds = false;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await app.fetch('https://api.example/first')).status, 503);
  assert.equal((await app.fetch('https://api.example/second')).status, 200);
});

test('a restart sets overlapping rules back in the order the app applied them, a walked-again line last', async () => {
  for (const restoredBy of ['arm', 'renewal'] as const) {
    let app = appRuntime();
    const { ticks, timers } = manualTimers();
    const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
    const every = { ...failNext, method: undefined, match: '/x', scope: 'every' as const };
    await session.arm('qa:3', 3, { ...every, action: { kind: 'status', status: 503 } });
    await session.arm('qa:4', 4, { ...every, action: { kind: 'status', status: 500 } });
    await session.arm('qa:3', 3, { ...every, action: { kind: 'status', status: 503 } });
    assert.equal((await app.fetch('https://api.example/x')).status, 500, restoredBy);
    ticks[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    app = appRuntime();
    if (restoredBy === 'arm')
      await session.arm('qa:5', 5, { ...failNext, method: undefined, match: '/other' });
    else {
      ticks[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal((await app.fetch('https://api.example/x')).status, 500, restoredBy);
  }
});

test('a renewal that retries a restore first checks the app can still fail requests', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, scope: 'every' });
  app = appRuntime();
  app.run('globalThis.Response = undefined');
  for (let i = 0; i < 2; i++) {
    ticks[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 200);
  assert.deepEqual(app.read('globalThis.__QAREN_REQUEST_FAULTS__.rules'), []);
});

test('a retried restore keeps the counts the app still holds, so a request it already shaped is not shaped again', async () => {
  const app = appRuntime();
  let mode: 'pass' | 'unacknowledged' | 'interleave' = 'pass';
  const statuses: number[] = [];
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    async (e) => {
      const restoring = e.includes('S.restore(');
      if (restoring && mode === 'unacknowledged') {
        mode = 'pass';
        await app.evaluate(e);
        return { error: 'timed out' };
      }
      if (restoring && mode === 'interleave') {
        mode = 'pass';
        statuses.push((await app.fetch('https://api.example/a')).status);
      }
      return app.evaluate(e);
    },
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a', count: 2 });
  await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/b', scope: 'every' });
  statuses.push((await app.fetch('https://api.example/a')).status);
  // The app lost only the every rule; the next rule it still holds goes back with its live count.
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:4"; })',
  );
  mode = 'unacknowledged';
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  mode = 'interleave';
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(mode, 'pass');
  statuses.push((await app.fetch('https://api.example/a')).status);
  assert.deepEqual(statuses, [503, 503, 200]);
  assert.equal((await app.fetch('https://api.example/b')).status, 503);
  assert.equal(session.stopped, undefined);
});

for (const noticedBy of ['renewal', 'arm', 'end'] as const) {
  test(`a restart while a next rule is unspent stops the walk instead of setting the rule again (${noticedBy})`, async () => {
    let app = appRuntime();
    const { ticks, timers } = manualTimers();
    const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
    await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/save' });
    await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/x', scope: 'every' });
    ticks[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    app = appRuntime();
    if (noticedBy === 'renewal') {
      ticks[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } else if (noticedBy === 'arm')
      await assert.rejects(
        session.arm('qa:5', 5, { ...failNext, method: undefined, match: '/other' }),
        countUnknown(3),
        noticedBy,
      );
    else await session.settle();
    assert.ok(countUnknown(3)(session.stopped), noticedBy);
    assert.throws(() => session.check(), countUnknown(3), noticedBy);
    assert.equal((await app.fetch('https://api.example/save')).status, 200, noticedBy);
    assert.equal((await app.fetch('https://api.example/x')).status, 200, noticedBy);
    // The refused arm had already reached the restarted runtime, so the end clears it there. Neither rule
    // carries a total: the restart lost both counts.
    assert.deepEqual(
      await session.settle(),
      {
        rules: [
          { line: 3, action: 'status', status: 503, scope: 'next', count: 1 },
          { line: 4, action: 'status', status: 503, scope: 'every' },
        ],
        cleanup: noticedBy === 'arm' ? 'cleared' : 'reloaded',
      },
      noticedBy,
    );
    // The final read names itself only when no read during the walk found the loss first.
    assert.equal(session.stoppedBy, noticedBy === 'end' ? 'end' : 'walk', noticedBy);
  });
}

test('the app refuses to set a lost next rule again and keeps its own rules unchanged', async () => {
  const app = appRuntime();
  app.run(installExpression('run-1'));
  const next = {
    key: 'qa:3',
    scope: 'next',
    method: null,
    match: '/a',
    action: { kind: 'status', status: 503 },
    matched: 0,
    remaining: 1,
  };
  const every = { ...next, key: 'qa:4', scope: 'every', match: '/b', remaining: null };
  app.run(addExpression('run-1', every, REQUEST_FAULT_LEASE_MS));
  const before = app.read('JSON.stringify(globalThis.__QAREN_REQUEST_FAULTS__.rules)');
  assert.deepEqual(app.read(restoreExpression('run-1', [every, next], REQUEST_FAULT_LEASE_MS)), {
    state: 'lost',
    key: 'qa:3',
  });
  assert.equal(app.read('JSON.stringify(globalThis.__QAREN_REQUEST_FAULTS__.rules)'), before);
  assert.equal((await app.fetch('https://api.example/a')).status, 200);
  // A held "next" rule and a missing "every" rule still go back together.
  app.run(addExpression('run-1', next, REQUEST_FAULT_LEASE_MS));
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:4"; })',
  );
  assert.equal(
    app.read(restoreExpression('run-1', [every, next], REQUEST_FAULT_LEASE_MS)).state,
    'ok',
  );
  assert.equal((await app.fetch('https://api.example/b')).status, 503);
  assert.equal((await app.fetch('https://api.example/a')).status, 503);
});

test('a restart while the session sets rules again stops the walk when a next rule is unspent', async () => {
  let app = appRuntime();
  let restartOnInstall = false;
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    async (e) => {
      if (restartOnInstall && e.startsWith('(function (owner')) {
        restartOnInstall = false;
        app = appRuntime();
      }
      return app.evaluate(e);
    },
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a', count: 2 });
  await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/b', scope: 'every' });
  // The app still holds the next rule but lost the every rule, so the renewal sets it again, and the
  // app's JavaScript restarts just before that restore checks it can.
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:4"; })',
  );
  restartOnInstall = true;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(restartOnInstall, false);
  assert.ok(countUnknown(3)(session.stopped));
  assert.equal((await app.fetch('https://api.example/a')).status, 200);
  assert.equal((await app.fetch('https://api.example/b')).status, 200);
});

test('a line walked again after a restart stops the walk when its next rule was unspent', async () => {
  let app = appRuntime();
  const { timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a' });
  app = appRuntime();
  await assert.rejects(
    session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a' }),
    countUnknown(3),
  );
  assert.ok(countUnknown(3)(session.stopped));
  assert.equal((await app.fetch('https://api.example/a')).status, 200);
  assert.deepEqual((await session.settle())?.rules, [
    { line: 3, action: 'status', status: 503, scope: 'next', count: 1 },
  ]);
});

test('a spent rule is not set again after a restart, and the end reports the restart', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, failNext);
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  app = appRuntime();
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 200);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
    ],
    cleanup: 'reloaded',
  });
});

test('an app the session cannot reach refuses to arm, and an unreachable end lapses', async () => {
  const unreachable = new RequestFaultSession(
    async () => ({ error: 'Runtime.evaluate timed out' }),
    'run-1',
    manualTimers().timers,
  );
  await assert.rejects(unreachable.arm('qa:3', 3, failNext), (error: unknown) => {
    assert.ok(error instanceof RequestFaultUnavailable);
    assert.equal(error.code, 'REQUEST_FAULT_UNAVAILABLE');
    assert.match(error.message, /could not be reached: Runtime.evaluate timed out/);
    return true;
  });

  const app = appRuntime();
  let reachable = true;
  const session = new RequestFaultSession(
    async (e) => (reachable ? app.evaluate(e) : { error: 'socket closed' }),
    'run-1',
    manualTimers().timers,
  );
  await session.arm('qa:3', 3, failNext);
  reachable = false;
  // The end reads twice; a "next" rule the app may have used meanwhile has no known total.
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, method: 'POST', scope: 'next', count: 1 }],
    cleanup: 'lapsed',
  });
  assert.ok(countUnknown(3)(session.stopped));
  assert.match(session.stopped?.message ?? '', /gave no answer to the walk's final read/);
  assert.doesNotMatch(session.stopped?.message ?? '', /restarted/);
  await assert.rejects(session.arm('qa:4', 4, failNext), RequestFaultUnavailable);
});

test('an end read that fails once is read again; when the end lapses, only a spent rule keeps its total', async () => {
  const app = appRuntime();
  let finishFailures = 1;
  const session = new RequestFaultSession(
    async (e) =>
      e.includes('S.finish(') && finishFailures-- > 0
        ? { error: 'socket closed' }
        : app.evaluate(e),
    'run-1',
    manualTimers().timers,
  );
  await session.arm('qa:3', 3, failNext);
  assert.equal((await app.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
    ],
    cleanup: 'cleared',
  });
  assert.equal(session.stopped, undefined);

  const lapsing = appRuntime();
  const { ticks, timers } = manualTimers();
  let reachable = true;
  const spent = new RequestFaultSession(
    async (e) => (reachable ? lapsing.evaluate(e) : { error: 'socket closed' }),
    'run-1',
    timers,
  );
  await spent.arm('qa:3', 3, failNext);
  await spent.arm('qa:4', 4, { ...failNext, method: undefined, match: '/x', scope: 'every' });
  assert.equal((await lapsing.fetch('https://api.example/save', { method: 'POST' })).status, 503);
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  reachable = false;
  assert.deepEqual(await spent.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
      // A request may have used the every rule after the last renewal, so it says no total and no
      // unmatched hint can follow.
      { line: 4, action: 'status', status: 503, scope: 'every' },
    ],
    cleanup: 'lapsed',
  });
  assert.equal(spent.stopped, undefined);
});

test('a final read that ran but lost its answer is read again and gets the same answer', async () => {
  const app = appRuntime();
  let dropFinish = true;
  const session = new RequestFaultSession(
    async (e) => {
      if (e.includes('S.finish(') && dropFinish) {
        dropFinish = false;
        await app.evaluate(e);
        return { error: 'socket closed' };
      }
      return app.evaluate(e);
    },
    'run-1',
    manualTimers().timers,
  );
  await session.arm('qa:3', 3, failNext);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 503,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 0,
      },
    ],
    cleanup: 'cleared',
  });
  assert.equal(session.stopped, undefined);
  assertFinished(app);
});

test('a final answer without an unspent next rule stops the walk instead of keeping its last total', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a' });
  await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/b', scope: 'every' });
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:3"; })',
  );
  assert.deepEqual(await session.settle(), {
    rules: [
      { line: 3, action: 'status', status: 503, scope: 'next', count: 1 },
      { line: 4, action: 'status', status: 503, scope: 'every', matched: 0 },
    ],
    cleanup: 'cleared',
  });
  assert.ok(countUnknown(3)(session.stopped));
  assertDropped(session.stopped);
});

// This run's hook answered without the rule: the count is gone, but nothing showed the app restarted.
function assertDropped(lost: Error | undefined) {
  assert.match(lost?.message ?? '', /^the app answered a count read without the rule, so /);
  assert.doesNotMatch(lost?.message ?? '', /restarted/);
}

test('a renewal answered without an unspent next rule stops the walk without claiming a restart', async () => {
  const app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a' });
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:3"; })',
  );
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(countUnknown(3)(session.stopped));
  assertDropped(session.stopped);
  assert.equal(session.stoppedBy, undefined);
  await session.settle();
  assert.equal(session.stoppedBy, 'walk');
});

test('a restore answered without an unspent next rule stops the walk without claiming a restart', async () => {
  const app = appRuntime();
  let refuseRestore = false;
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    async (e) =>
      refuseRestore && e.includes('S.restore(') ? { error: 'timed out' } : app.evaluate(e),
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a', count: 2 });
  await session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/b', scope: 'every' });
  // The every rule goes missing and its restore is not acknowledged, so the next arm restores again; by
  // then this run's hook has also stopped holding the next rule.
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:4"; })',
  );
  refuseRestore = true;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(session.stopped, undefined);
  refuseRestore = false;
  app.run(
    'var S = globalThis.__QAREN_REQUEST_FAULTS__; S.rules = S.rules.filter(function (r) { return r.key !== "qa:3"; })',
  );
  await assert.rejects(
    session.arm('qa:5', 5, { ...failNext, method: undefined, match: '/c' }),
    countUnknown(3),
  );
  assertDropped(session.stopped);
});

function assertLapsed(stop: Error | undefined) {
  assert.ok(stop instanceof RequestFaultLapsed);
  assert.equal(stop.code, 'REQUEST_FAULT_LAPSED');
  assert.match(stop.message, /did not renew the request fault rules within 8 seconds/);
}

test('a renewal that finds the rules lapsed in the app stops the walk, and the totals stay exact', async () => {
  const app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, {
    ...failNext,
    scope: 'every',
    count: undefined,
    method: undefined,
  });
  assert.equal((await app.fetch('https://api.example/save')).status, 503);
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertLapsed(session.stopped);
  assert.throws(
    () => session.check(),
    (error) => error === session.stopped,
  );
  await assert.rejects(
    session.arm('qa:4', 4, { ...failNext, match: '/b' }),
    (error) => error === session.stopped,
  );
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, scope: 'every', matched: 1 }],
    cleanup: 'cleared',
    leaseExpired: true,
  });
  assert.equal(session.stoppedBy, 'walk');
});

test('a final read that finds the rules lapsed still stops the verdict when its first answer is lost', async () => {
  const app = appRuntime();
  let dropFinish = true;
  const session = new RequestFaultSession(
    async (e) => {
      const reply = await app.evaluate(e);
      if (e.includes('S.finish(') && dropFinish) {
        dropFinish = false;
        return { error: 'socket closed' };
      }
      return reply;
    },
    'run-1',
    manualTimers().timers,
  );
  await session.arm('qa:3', 3, {
    ...failNext,
    scope: 'every',
    count: undefined,
    method: undefined,
  });
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, scope: 'every', matched: 0 }],
    cleanup: 'cleared',
    leaseExpired: true,
  });
  assertLapsed(session.stopped);
  assert.equal(session.stoppedBy, 'end');
  assertFinished(app);
});

test('once a renewal finds the lapse, the session stops renewing and the app shapes nothing more', async () => {
  const app = appRuntime();
  const { ticks, timers } = manualTimers();
  const seen: string[] = [];
  const session = new RequestFaultSession(
    (e) => {
      seen.push(e);
      return app.evaluate(e);
    },
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, {
    ...failNext,
    scope: 'every',
    count: undefined,
    method: undefined,
  });
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertLapsed(session.stopped);
  assert.equal(ticks.length, 0);
  assert.equal((await app.fetch('https://api.example/save')).status, 200);
  const renewals = seen.filter((e) => e.includes('S.renew(')).length;
  assert.equal(renewals, 1);
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, scope: 'every', matched: 0 }],
    cleanup: 'cleared',
    leaseExpired: true,
  });
});

test('a lapse whose renewal answer was lost is still found by the next renewal', async () => {
  const app = appRuntime();
  let drop = false;
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    async (e) => {
      const reply = await app.evaluate(e);
      return drop && e.includes('S.renew(') ? { error: 'timed out' } : reply;
    },
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, method: undefined });
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  drop = true;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(session.stopped, undefined);
  drop = false;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertLapsed(session.stopped);
});

test('arming a rule after the rules lapsed refuses the step with the lapse', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined });
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  await assert.rejects(session.arm('qa:4', 4, { ...failNext, match: '/b' }), (error) => {
    assertLapsed(error as Error);
    return true;
  });
  await session.settle();
  assert.equal(session.stoppedBy, 'walk');
});

test('a final read that finds the rules lapsed stops the verdict, found at the end', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, count: 2 });
  assert.equal((await app.fetch('https://api.example/save')).status, 503);
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, scope: 'next', count: 2, matched: 1 }],
    cleanup: 'cleared',
    leaseExpired: true,
  });
  assertLapsed(session.stopped);
  assert.equal(session.stoppedBy, 'end');
});

test('a first add that ran but lost its answer still lets the final read find the lapse', async () => {
  for (const expired of [true, false]) {
    const app = appRuntime();
    let dropAdd = true;
    const session = new RequestFaultSession(
      async (e) => {
        const reply = await app.evaluate(e);
        if (e.includes('S.add(') && dropAdd) {
          dropAdd = false;
          return { error: 'socket closed' };
        }
        return reply;
      },
      'run-1',
      manualTimers().timers,
    );
    await assert.rejects(session.arm('qa:3', 3, { ...failNext, method: undefined }), (error) => {
      assert.ok(error instanceof RequestFaultUnavailable);
      assert.equal(error.code, 'REQUEST_FAULT_UNAVAILABLE');
      return true;
    });
    assert.equal(session.armed, false);
    if (expired) app.clock.now += REQUEST_FAULT_LEASE_MS;
    assert.equal(await session.settle(), undefined);
    assertFinished(app);
    const refused = refuseOnRequestFaultStop(
      {
        verdict: 'REFUSED',
        code: 'REQUEST_FAULT_UNAVAILABLE',
        message: 'the app did not accept the rule',
        lease: 'L',
      } as never,
      session.stopped,
      'L',
    ) as unknown as Record<string, unknown>;
    if (expired) {
      assertLapsed(session.stopped);
      assert.equal(session.stoppedBy, 'end');
      assert.equal(refused.code, 'REQUEST_FAULT_LAPSED');
    } else {
      assert.equal(session.stopped, undefined);
      assert.equal(refused.code, 'REQUEST_FAULT_UNAVAILABLE');
    }
  }
});

test('counts a lapsed app confirmed stay exact when the final reads get no answer or drop the rule', async () => {
  for (const end of ['unanswered', 'dropped'] as const) {
    const app = appRuntime();
    let ending = false;
    const { ticks, timers } = manualTimers();
    const session = new RequestFaultSession(
      async (e) => {
        if (!ending || !e.includes('S.finish(')) return app.evaluate(e);
        if (end === 'unanswered') return { error: 'socket closed' };
        const reply = (await app.evaluate(e)) as { value?: { counts?: unknown[] } };
        return { value: { ...reply.value, counts: [] } };
      },
      'run-1',
      timers,
    );
    await session.arm('qa:3', 3, { ...failNext, method: undefined, count: 2 });
    await session.arm('qa:4', 4, { ...failNext, method: undefined, scope: 'every', match: '/b' });
    assert.equal((await app.fetch('https://api.example/save')).status, 503);
    assert.equal((await app.fetch('https://api.example/b')).status, 503);
    app.clock.now += REQUEST_FAULT_LEASE_MS;
    ticks[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertLapsed(session.stopped);
    ending = true;
    assert.deepEqual(
      await session.settle(),
      {
        rules: [
          { line: 3, action: 'status', status: 503, scope: 'next', count: 2, matched: 1 },
          { line: 4, action: 'status', status: 503, scope: 'every', matched: 1 },
        ],
        cleanup: end === 'unanswered' ? 'lapsed' : 'cleared',
        leaseExpired: true,
      },
      end,
    );
    assertLapsed(session.stopped);
    assert.equal(session.stoppedBy, 'walk');
  }
});

test('a total already unknown before a lapse stays unknown, though the lapsed app reports a count', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, {
    ...failNext,
    method: undefined,
    scope: 'every',
    count: undefined,
  });
  app = appRuntime();
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(session.stopped, undefined);
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertLapsed(session.stopped);
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'status', status: 503, scope: 'every' }],
    cleanup: 'cleared',
    rearmed: 1,
    leaseExpired: true,
  });
});

test('rules held past their lease after a rule was spent, but with every rule spent, end without a lapse', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined });
  assert.equal((await app.fetch('https://api.example/save')).status, 503);
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  await session.settle();
  assert.equal(session.stopped, undefined);
  assert.equal(session.stoppedBy, undefined);
});

test('a confirmed stop replaces a fault step’s generic refusal, but never a cancellation or another refusal', () => {
  const lapsed = new RequestFaultLapsed('the rules lapsed');
  const refusal = (code: string) =>
    refuseOnRequestFaultStop(
      { verdict: 'REFUSED', code, message: 'm', lease: 'lease-1' } as never,
      lapsed,
      'lease-1',
    ) as unknown as Record<string, unknown>;
  assert.deepEqual(
    [refusal('REQUEST_FAULT_UNAVAILABLE').code, refusal('REQUEST_FAULT_UNAVAILABLE').message],
    ['REQUEST_FAULT_LAPSED', 'the rules lapsed'],
  );
  for (const code of ['RUN_CANCELLED', 'CORE_REFUSED', 'DEV_REDBOX_REPEATED'])
    assert.equal(refusal(code).code, code);
});

test('a request through a fetch wrapper the app cannot identify stops the walk at the next read, and its rule’s total is left out', async () => {
  for (const foundBy of ['walk', 'end'] as const) {
    const app = mockedApp();
    const { ticks, timers } = manualTimers();
    const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
    await session.arm('qa:3', 3, { ...failNext, match: '/like' });
    await session.arm('qa:4', 4, { ...failNext, match: '/other' });
    assert.equal(
      await settled(
        app.run(
          `fetch('https://api.example/feed/1/like', { method: 'POST', body: 'like' })`,
        ) as Promise<unknown>,
      ),
      'status 200',
      foundBy,
    );
    assert.equal(app.run('__likes'), 1, foundBy);
    assert.equal(session.stopped, undefined, foundBy);
    if (foundBy === 'walk') {
      ticks[0]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.throws(
        () => session.check(),
        (error) => error === session.stopped,
      );
      assert.equal(ticks.length, 0);
    }
    assert.deepEqual(
      await session.settle(),
      {
        rules: [
          { line: 3, action: 'status', status: 503, method: 'POST', scope: 'next', count: 1 },
          {
            line: 4,
            action: 'status',
            status: 503,
            method: 'POST',
            scope: 'next',
            count: 1,
            matched: 0,
          },
        ],
        cleanup: 'cleared',
      },
      foundBy,
    );
    const stop = session.stopped;
    assert.ok(stop instanceof RequestFaultFetchUnknown, foundBy);
    assert.equal(stop.code, 'REQUEST_FAULT_FETCH_UNKNOWN');
    assert.equal(stop.cause, 'fetch');
    assert.match(
      stop.message,
      /the rule at line 3 matched, or may have matched, went through a fetch function QaReN cannot identify/,
    );
    assert.match(stop.message, /without its fault and stopped instead of guessing/);
    assert.equal(session.stoppedBy, foundBy);
    const refused = refuseOnRequestFaultStop(
      { verdict: 'PASS', steps: [] } as never,
      stop,
      'lease-1',
    ) as unknown as Record<string, unknown>;
    assert.deepEqual([refused.verdict, refused.code], ['REFUSED', 'REQUEST_FAULT_FETCH_UNKNOWN']);
  }
});

test('requests two rules matched in one turn through an unknown fetch leave out both totals, and a rule nothing reached keeps its 0', async () => {
  const app = mockedApp();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:1', 1, { ...failNext, match: '/like' });
  await session.arm('qa:2', 2, { ...failNext, match: '/save' });
  await session.arm('qa:3', 3, { ...failNext, match: '/other' });
  const calls = app.run(`[
    fetch('https://api.example/feed/1/like', { method: 'POST', body: 'like' }),
    fetch('https://api.example/save', { method: 'POST', body: 'write' }),
  ]`) as Promise<unknown>[];
  assert.deepEqual(await Promise.all(calls.map(settled)), ['status 200', 'status 200']);
  const failed = {
    action: 'status',
    status: 503,
    method: 'POST',
    scope: 'next',
    count: 1,
  } as const;
  assert.deepEqual(await session.settle(), {
    rules: [
      { line: 1, ...failed },
      { line: 2, ...failed },
      { line: 3, ...failed, matched: 0 },
    ],
    cleanup: 'cleared',
  });
  assert.ok(session.stopped instanceof RequestFaultFetchUnknown);
  assert.match(session.stopped.message, /the rule at line 1 matched/);
});

test('a matching request on React Native’s fetch whose method is a getter stops the walk with its own reason and leaves out its total', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, match: '/save' });
  await session.arm('qa:4', 4, { ...failNext, match: '/other' });
  assert.equal(await app.run(VARYING_OPTIONS('https://api.example/save', 'method')), 'status 200');
  const failed = {
    action: 'status',
    status: 503,
    method: 'POST',
    scope: 'next',
    count: 1,
  } as const;
  assert.deepEqual(await session.settle(), {
    rules: [
      { line: 3, ...failed },
      { line: 4, ...failed, matched: 0 },
    ],
    cleanup: 'cleared',
  });
  const stop = session.stopped;
  assert.ok(stop instanceof RequestFaultFetchUnknown);
  assert.equal(stop.code, 'REQUEST_FAULT_FETCH_UNKNOWN');
  assert.equal(stop.cause, 'options');
  assert.match(
    stop.message,
    /the rule at line 3 matched, or may have matched, gave React Native's fetch its URL, method or abort signal through a getter or another field that is not plain data/,
  );
  assert.doesNotMatch(stop.message, /cannot identify/);
});

test('a lease that ran out after a request through an unknown fetch stays in the summary beside that stop', async () => {
  const app = mockedApp();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, match: '/like' });
  await session.arm('qa:4', 4, { ...failNext, match: '/other' });
  await settled(
    app.run(
      `fetch('https://api.example/feed/1/like', { method: 'POST', body: 'like' })`,
    ) as Promise<unknown>,
  );
  app.clock.now += REQUEST_FAULT_LEASE_MS;
  ticks[0]!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(session.stopped instanceof RequestFaultFetchUnknown);
  const failed = {
    action: 'status',
    status: 503,
    method: 'POST',
    scope: 'next',
    count: 1,
  } as const;
  assert.deepEqual(await session.settle(), {
    rules: [
      { line: 3, ...failed },
      { line: 4, ...failed, matched: 0 },
    ],
    cleanup: 'cleared',
    leaseExpired: true,
  });
  assert.ok(session.stopped instanceof RequestFaultFetchUnknown);
});

test('a pass reached after the rules lapsed is refused with the lapse', () => {
  const lapsed = new RequestFaultLapsed('the rules lapsed');
  const refused = refuseOnRequestFaultStop(
    { verdict: 'PASS', steps: [] } as never,
    lapsed,
    'lease-1',
  ) as unknown as Record<string, unknown>;
  assert.deepEqual(
    [refused.verdict, refused.code, refused.message],
    ['REFUSED', 'REQUEST_FAULT_LAPSED', 'the rules lapsed'],
  );
});

test('a step that failed after the count was lost keeps where the walk stopped but not its plan advice', () => {
  const lost = new RequestFaultCountUnknown(
    "the app's JavaScript restarted during the walk, so how many requests the rule at line 15 shaped is unknown",
  );
  const shown = screen([element('@save', 'Save')]);
  const refused = refuseOnRequestFaultStop(
    {
      verdict: 'FAIL',
      steps: [],
      failure: {
        step: 16,
        seen: 'never-on-screen was not visible',
        screenshot: 'screenshots/16.png',
        kind: 'step',
        screen: shown,
        suggestion: 'insert the missing step before line 16',
        subreason: 'absent',
        cause: 'keyboard_hide',
      },
    } as never,
    lost,
    'lease-1',
  ) as unknown as Record<string, unknown>;
  assert.equal(refused.verdict, 'REFUSED');
  assert.equal(refused.code, 'REQUEST_FAULT_COUNT_UNKNOWN');
  assert.equal(refused.message, lost.message);
  assert.equal(refused.lease, 'lease-1');
  assert.deepEqual(refused.failure, {
    step: 16,
    seen: 'never-on-screen was not visible',
    screenshot: 'screenshots/16.png',
    screen: shown,
  });
});

test('a restarted runtime that then refuses the new rule still stops the walk for the lost next rule', async () => {
  let app = appRuntime();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', manualTimers().timers);
  await session.arm('qa:3', 3, { ...failNext, method: undefined, match: '/a' });
  app = appRuntime();
  app.run('globalThis.Response = undefined');
  await assert.rejects(
    session.arm('qa:4', 4, { ...failNext, method: undefined, match: '/b' }),
    countUnknown(3),
  );
  assert.ok(countUnknown(3)(session.stopped));
  assert.deepEqual((await session.settle())?.rules, [
    { line: 3, action: 'status', status: 503, scope: 'next', count: 1 },
  ]);
});

test('a refused arm leaves nothing behind: the end restores the app', async () => {
  const app = appRuntime();
  app.run('globalThis.Response = undefined');
  const session = new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers);
  await assert.rejects(session.arm('qa:3', 3, failNext), RequestFaultUnavailable);
  assert.equal(app.run('globalThis.fetch === globalThis.__originalFetch'), false);
  assert.equal(await session.settle(), undefined);
  assertFinished(app);
});

test('an app without Response cannot fail a fetch, but can still delay one', async () => {
  const app = appRuntime();
  app.run('globalThis.Response = undefined');
  const session = new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers);
  await assert.rejects(session.arm('qa:3', 3, failNext), /no Response to build a failed fetch/);
  await session.arm('qa:4', 4, {
    scope: 'next',
    count: 1,
    match: '/save',
    action: { kind: 'delay', ms: 1 },
  });
  assert.equal((await session.settle())?.cleanup, 'cleared');
});

// ---------------------------------------------------------------- late failures
// Intent for this section: `Fail the next POST request to "/save" with status 500 after 10 seconds` holds the
// request, never sends it, and fails it once when it is due, so a pending save can fail after Back.

const SAVE = 'https://api.example/save';
const LATE_500 = { kind: 'status', status: 500, afterMs: 10_000 } as const;
const LATE_OFFLINE = { kind: 'network-error', afterMs: 10_000 } as const;
const lateRule = (action: RequestFault['action'], key = 'a:1') =>
  rule(key, { scope: 'next', method: 'POST', match: '/save', action });
const turn = () => new Promise((resolve) => setImmediate(resolve));

// The app's timers run on its own clock, so a test stands exactly before, at or after a deadline.
function clocked(prepare = '') {
  const app = appRuntime();
  let timers: { id: number; at: number; run: () => void }[] = [];
  let ids = 0;
  Object.assign(app.context, {
    setTimeout(run: () => void, ms = 0) {
      timers.push({ id: ++ids, at: app.clock.now + ms, run });
      return ids;
    },
    clearTimeout(id: number) {
      timers = timers.filter((timer) => timer.id !== id);
    },
  });
  app.run(prepare);
  // blocked: the time is gone before any timer runs, as in a JavaScript loop that hung.
  async function pass(ms: number, blocked = false) {
    const until = app.clock.now + ms;
    if (blocked) app.clock.now = until;
    for (;;) {
      const next = timers.sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      timers.shift();
      app.clock.now = Math.max(app.clock.now, next.at);
      next.run();
      await turn();
    }
    app.clock.now = until;
    await turn();
  }
  return {
    ...app,
    pass,
    waiting: () => timers.length,
    // Passes the time while the session renews the lease as it does during a walk.
    async renewing(ms: number) {
      for (let left = ms; left > 0; left -= 2_000) {
        await pass(Math.min(left, 2_000));
        renewed(app);
      }
    },
  };
}
type Clocked = ReturnType<typeof clocked>;

const FETCH_SAVE = `__stop = new AbortController();
  return fetch('${SAVE}', { method: 'POST', body: 'x', signal: __stop.signal });`;
const TRANSPORTS: { name: string; prepare?: string; save: string; aborted: string[] }[] = [
  { name: 'React Native fetch', save: FETCH_SAVE, aborted: ['AbortError: Aborted'] },
  {
    name: 'Expo fetch',
    prepare: 'globalThis.fetch = __expoFetch;',
    save: FETCH_SAVE,
    aborted: ['Error: fetch failed: The operation was aborted.'],
  },
  {
    name: 'XMLHttpRequest',
    save: `var xhr = __stop = new XMLHttpRequest();
      xhr.onload = function () { __seen.push(String(xhr.status)); };
      xhr.onerror = function () { __seen.push('TypeError: Network request failed'); };
      xhr.onabort = function () { __seen.push('abort'); };
      xhr.ontimeout = function () { __seen.push('timeout'); };
      xhr.onloadend = function () { __seen.push('loadend'); };
      xhr.timeout = globalThis.__limit || 0;
      xhr.open('POST', '${SAVE}');
      xhr.send('x');`,
    aborted: ['abort', 'loadend'],
  },
];
const XHR = TRANSPORTS[2];

// Starts the save and records every outcome the app sees, in order.
function save(app: Clocked, transport: (typeof TRANSPORTS)[number]) {
  app.run(`globalThis.__seen = globalThis.__seen || [];
    (function () {
      var answer = (function () { ${transport.save} })();
      if (answer) answer.then(function (r) { __seen.push(String(r.status)); }, function (e) { __seen.push(String(e)); });
    })();`);
}
const seen = (app: Clocked) => app.read('__seen');
function held(transport: (typeof TRANSPORTS)[number], afterMs = 10_000) {
  const app = clocked(transport.prepare);
  arm(app, lateRule({ ...LATE_500, afterMs }));
  save(app, transport);
  return app;
}

for (const transport of TRANSPORTS) {
  test(`a late failure on ${transport.name} ends the save once, when due, past several leases, and never sends it`, async () => {
    for (const [action, outcome] of [
      [LATE_500, '500'],
      [LATE_OFFLINE, 'TypeError: Network request failed'],
    ] as const) {
      const app = clocked(transport.prepare);
      arm(app, lateRule(action));
      // The wait starts at the send, not when the rule is armed.
      await app.renewing(4_000);
      save(app, transport);
      await app.renewing(9_998);
      await app.pass(1);
      assert.deepEqual(seen(app), []);
      assert.deepEqual(counts(app), [{ key: 'a:1', matched: 1, remaining: 0 }]);
      await app.pass(1);
      assert.deepEqual(seen(app), [outcome]);
      assert.deepEqual(app.read(finishExpression('run-1')), {
        state: 'ok',
        counts: [{ key: 'a:1', matched: 1, remaining: 0 }],
      });
      await app.pass(60_000);
      assert.deepEqual(seen(app), [outcome]);
      assert.deepEqual(app.read('__sent'), []);
      assert.equal(app.waiting(), 0);
    }
  });

  for (const [end, act, owner, unavailable] of [
    ['the app aborts it', '__stop.abort()', 'run-1'],
    ['the walk ends', '', 'run-1', { key: 'a:1', reason: 'pending-at-finish' }],
    ['another run takes the app over', installExpression('run-2', ['lateFailure']), 'run-2'],
  ] as const) {
    test(`a late failure held on ${transport.name} when ${end} ends as an abort, unsent, and is reported only if the walk cut it short`, async () => {
      const app = held(transport);
      await app.pass(3_000);
      app.run(act);
      await app.pass(0);
      assert.deepEqual(seen(app), act ? transport.aborted : []);
      const reply = app.read(finishExpression(owner));
      assert.deepEqual(reply, {
        state: 'ok',
        counts: owner === 'run-1' ? [{ key: 'a:1', matched: 1, remaining: 0 }] : [],
        ...(unavailable ? { unavailable } : {}),
      });
      assert.deepEqual(app.read(finishExpression(owner)), reply);
      await app.pass(60_000);
      assert.deepEqual(seen(app), transport.aborted);
      assert.deepEqual(app.read('__sent'), []);
      assert.equal(app.waiting(), 0);
    });
  }

  test(`a late failure on ${transport.name} whose lease ran out is cancelled, not sent or failed, and reported as a lapse`, async () => {
    for (const first of ['timer', 'blocked timer', 'renewal']) {
      const app = held(transport);
      if (first === 'renewal') app.clock.now += REQUEST_FAULT_LEASE_MS;
      else await app.pass(first === 'timer' ? REQUEST_FAULT_LEASE_MS : 11_000, first !== 'timer');
      assert.deepEqual(seen(app), first === 'renewal' ? [] : transport.aborted, first);
      const reply = renewed(app);
      assert.deepEqual(
        [reply.lapsed, reply.counts],
        [true, [{ key: 'a:1', matched: 1, remaining: 0 }]],
      );
      await app.pass(20_000);
      assert.deepEqual(seen(app), transport.aborted, first);
      assert.deepEqual(app.read('__sent'), []);
    }
  });
}

test('an XMLHttpRequest’s own timeout wins over a late failure at the same moment or after a blocked loop', async () => {
  for (const [limit, blocked, outcome] of [
    [5_000, false, 'timeout'],
    [7_000, false, 'timeout'],
    [7_001, false, '500'],
    [7_500, true, 'timeout'],
  ] as const) {
    const app = clocked(`globalThis.__limit = ${limit};`);
    arm(app, lateRule({ ...LATE_500, afterMs: 7_000 }));
    save(app, XHR);
    await app.pass(7_600, blocked);
    assert.deepEqual(seen(app), [outcome], `timeout ${limit}`);
    assert.deepEqual(app.read('__sent'), []);
  }
});

test('an XMLHttpRequest reused after an abort keeps its new request untouched by the old late failure', async () => {
  const app = held(XHR);
  await app.pass(3_000);
  app.network.latency = 7_200;
  app.run(`__stop.abort(); __stop.open('POST', '${SAVE}?again'); __stop.send('y');`);
  await app.renewing(7_500);
  assert.deepEqual(seen(app), ['abort', 'loadend', '200']);
  assert.deepEqual(app.read('__sent'), [{ method: 'POST', url: `${SAVE}?again` }]);
});

test('an app that reopens its XMLHttpRequest while a late status arrives gets no more of that status', async () => {
  const app = held(XHR, 1_000);
  app.run(`(function (receive) {
    __stop.__didReceiveResponse = function () {
      receive.apply(this, arguments);
      this.abort(); this.open('POST', '${SAVE}?again');
    };
  })(__stop.__didReceiveResponse);
  __stop.__didReceiveData = function () { __seen.push('stale data'); };
  __stop.__didCompleteResponse = function () { __seen.push('stale end'); };`);
  await app.pass(1_000);
  assert.deepEqual(seen(app), ['abort', 'loadend']);
  assert.equal(app.run('__stop.readyState'), 1);
});

// An earlier QaReN's hook left in the app fails a request at once, whatever the rule says.
for (const hook of ['fetch', 'send'] as const) {
  test(`a ${hook} hook left by an earlier QaReN refuses a late failure before it changes anything, and still takes an ordinary one`, async () => {
    const app = clocked();
    app.run(installExpression('old-run'));
    app.read(addExpression('old-run', lateRule({ kind: 'delay', ms: 5_000 }), 8_000));
    save(app, XHR);
    app.run(`delete __QAREN_REQUEST_FAULTS__.caps.${hook};`);
    assert.deepEqual(app.read(installExpression('run-1', ['lateFailure'])), {
      state: 'unsupported',
    });
    const session = new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers);
    await assert.rejects(
      session.arm('qa:3', 3, { ...failNext, action: LATE_500 }),
      (error: Error) =>
        error instanceof RequestFaultActionUnavailable &&
        error.code === 'REQUEST_FAULT_UNAVAILABLE' &&
        error.reason === 'unsupported-wrapper',
    );
    assert.deepEqual(app.read('__sent'), []);
    // The earlier run still owns its hooks and its held request.
    assert.deepEqual(app.read(finishExpression('old-run')), {
      state: 'ok',
      counts: [{ key: 'a:1', matched: 1, remaining: 0 }],
    });
    assert.equal((app.read('__sent') as unknown[]).length, 1);
    arm(app, lateRule({ kind: 'status', status: 503 }));
  });
}

test('a hook replaced between the check and the rule refuses the late failure by its own rule, unarmed', async () => {
  for (const replace of [
    'globalThis.fetch = __originalFetch;',
    'XMLHttpRequest.prototype.send = __originalSend;',
  ]) {
    const app = clocked();
    const session = new RequestFaultSession(
      async (expression) => {
        if (expression.includes('S.add(')) app.run(replace);
        return app.evaluate(expression);
      },
      'run-1',
      manualTimers().timers,
    );
    await assert.rejects(
      session.arm('qa:3', 3, { ...failNext, action: LATE_500 }),
      /reload the development app/i,
    );
    assert.deepEqual(app.read('__QAREN_REQUEST_FAULTS__.rules'), []);
    assert.equal(await session.settle(), undefined);
  }
});

test('a late failure the app cannot be given ends the save locally and is named in every later answer', async () => {
  const cases = [
    // The hooks were never there: the rule is not spent.
    ['abort', 'missing-hook', 0, `XMLHttpRequest.prototype.__didCompleteResponse = null;`, ''],
    ['error', 'missing-hook', 0, `XMLHttpRequest.prototype.__didReceiveData = null;`, ''],
    // They went away while the save waited: it stays spent.
    ['abort', 'missing-hook', 1, '', `__stop.__didCompleteResponse = null;`],
    ['error', 'missing-hook', 1, '', `__stop.__didReceiveData = null;`],
    ['abort', 'response-failed', 1, '', `__stop.__didReceiveResponse = function () { throw 1; };`],
  ] as const;
  for (const [end, reason, matched, before, during] of cases) {
    const app = clocked();
    arm(app, lateRule({ ...LATE_500, afterMs: 1_000 }));
    app.run(before);
    save(app, XHR);
    app.run(during);
    await app.pass(1_000);
    const label = `${reason} ${before}${during}`;
    assert.deepEqual(
      seen(app),
      end === 'abort' ? ['abort', 'loadend'] : ['TypeError: Network request failed'],
      label,
    );
    const expected = {
      state: 'ok',
      counts: [{ key: 'a:1', matched, remaining: 1 - matched }],
      unavailable: { key: 'a:1', reason },
    };
    assert.deepEqual(renewed(app), expected, label);
    // Nothing is shaped once the run must stop, and a lease that then ends is no lapse of its own.
    await app.pass(20_000);
    assert.deepEqual(app.read(finishExpression('run-1')), expected, label);
    assert.deepEqual(app.read('__sent'), []);
  }
  const app = held(TRANSPORTS[0], 1_000);
  app.run(`globalThis.Response = function () { throw new TypeError('no Response'); };`);
  await app.pass(1_000);
  assert.deepEqual(seen(app), ['TypeError: no Response']);
  assert.deepEqual(renewed(app).unavailable, { key: 'a:1', reason: 'response-failed' });
});

const lateSession = (evaluate: ConstructorParameters<typeof RequestFaultSession>[0]) =>
  new RequestFaultSession(evaluate, 'run-1', manualTimers().timers);
const passed = { verdict: 'PASS', steps: [] } as never;
const failed = { verdict: 'FAIL', steps: [], failure: { step: 4, seen: 'no banner' } } as never;

test('a walk that ends before its late failure is due refuses an apparent pass, but not a failed step', async () => {
  const app = clocked();
  const session = lateSession(app.evaluate);
  await session.arm('qa:3', 3, { ...failNext, action: LATE_500 });
  save(app, XHR);
  assert.deepEqual(await session.settle(), {
    rules: [
      {
        line: 3,
        action: 'status',
        status: 500,
        afterMs: 10_000,
        method: 'POST',
        scope: 'next',
        count: 1,
        matched: 1,
      },
    ],
    cleanup: 'cleared',
  });
  assert.equal(session.stoppedBy, 'end');
  const refused = refuseOnRequestFaultStop(passed, session.stopped, 'lease-1') as unknown as Record<
    string,
    unknown
  >;
  assert.deepEqual([refused.verdict, refused.code], ['REFUSED', 'REQUEST_FAULT_UNAVAILABLE']);
  assert.match(String(refused.message), /failure from line 3 was still waiting/);
  assert.equal(refuseOnRequestFaultStop(failed, session.stopped, 'lease-1'), failed);
});

test('a late failure lost with the app while held stops the walk, and a next one the app got first still passes', async () => {
  for (const scope of ['next', 'every'] as const)
    for (const loss of ['restart', 'takeover'])
      for (const read of ['renewal', 'arm', 'final read'])
        for (const got of [false, true]) {
          // An every rule may hold a request the renewals never saw, so it stops whatever they saw.
          const code = got && scope === 'next' ? undefined : 'REQUEST_FAULT_UNAVAILABLE';
          let app = clocked();
          const { ticks, timers } = manualTimers();
          const session = new RequestFaultSession((sent) => app.evaluate(sent), 'run-1', timers);
          await session.arm('qa:3', 3, { ...failNext, scope, action: LATE_500 });
          save(app, XHR);
          for (const ms of got ? [7_000, 3_000] : [7_000]) {
            await app.pass(ms);
            ticks[0]();
            await turn();
          }
          if (loss === 'restart') app = clocked();
          else app.run(installExpression('run-2'));
          if (read === 'renewal') ticks[0]();
          await turn();
          if (read === 'arm') await session.arm('qa:5', 5, failNext).catch(() => {});
          await session.settle();
          assert.equal(session.stopped?.code, code, `${scope} ${loss} ${read} ${got}`);
          if (code) assert.match(session.stopped!.message, /line 3 was held/);
          for (const end of code ? [passed, failed] : [])
            assert.equal(refuseOnRequestFaultStop(end, session.stopped, 'l').verdict, 'REFUSED');
        }
});

// Intent: the review finding that a reload before the next renewal lost a held failure and the run still passed.
test('an every late failure is never set again after the app restarts, whether or not a request was held', async () => {
  for (const loss of ['restart', 'takeover'])
    for (const read of ['renewal', 'final read'])
      for (const used of [true, false]) {
        let app = clocked();
        const { ticks, timers } = manualTimers();
        const session = new RequestFaultSession((sent) => app.evaluate(sent), 'run-1', timers);
        await session.arm('qa:3', 3, { ...failNext, scope: 'every', action: LATE_500 });
        ticks[0]();
        await turn();
        if (used) save(app, XHR);
        if (loss === 'restart') app = clocked();
        else app.run(installExpression('run-2'));
        if (read === 'renewal') ticks[0]();
        await turn();
        const summary = await session.settle();
        const refused = refuseOnRequestFaultStop(passed, session.stopped, 'l') as { code?: string };
        const which = `${loss} ${read} ${used}`;
        assert.equal(summary?.rearmed, undefined, which);
        assert.equal(refused.code, 'REQUEST_FAULT_UNAVAILABLE', which);
        assert.equal(summary?.rules[0].matched, undefined, which);
      }
});

test('a late failure whose end the app never confirmed in words QaReN knows is not claimed as a pass', async () => {
  for (const extra of [
    undefined,
    { unavailable: { key: 'other:9', reason: 'missing-hook' } },
    { unavailable: { key: 'qa:3', reason: 'private-text' } },
    { unavailable: { key: 'qa:3', reason: 'missing-hook', body: 'private-text' } },
    { waiting: 'private-text' },
  ]) {
    const app = clocked();
    const end = extra
      ? { value: { state: 'ok', counts: [{ key: 'qa:3', matched: 1, remaining: 0 }], ...extra } }
      : { error: 'socket closed' };
    const session = lateSession(async (expression) => {
      if (expression.includes('S.finish(')) return end;
      return app.evaluate(expression);
    });
    await session.arm('qa:3', 3, { ...failNext, scope: 'every', action: LATE_500 });
    assert.equal((await session.settle())?.cleanup, 'lapsed');
    const refused = refuseOnRequestFaultStop(passed, session.stopped, 'l') as { code?: string };
    assert.equal(refused.code, 'REQUEST_FAULT_UNAVAILABLE');
    assert.equal(JSON.stringify(refused).includes('private-text'), false);
    assert.equal(refuseOnRequestFaultStop(failed, session.stopped, 'l'), failed);
  }
});

test('a late failure the app could not be given stops the walk, and an earlier known stop outranks it', async () => {
  const unavailable = { key: 'qa:3', reason: 'missing-hook' };
  const counted = [{ key: 'qa:3', matched: 1, remaining: 0 }];
  for (const [extra, code] of [
    [{}, 'REQUEST_FAULT_UNAVAILABLE'],
    [{ lapsed: true }, 'REQUEST_FAULT_LAPSED'],
    [{ unknownFetch: ['qa:3'] }, 'REQUEST_FAULT_FETCH_UNKNOWN'],
  ] as const) {
    const app = clocked();
    let renewal: unknown;
    const { ticks, timers } = manualTimers();
    const session = new RequestFaultSession(
      async (expression) =>
        expression.includes('S.renew(') || (renewal && expression.includes('S.finish('))
          ? {
              value: expression.includes('S.finish(')
                ? { ...(renewal as object), ...extra }
                : renewal,
            }
          : app.evaluate(expression),
      'run-1',
      timers,
    );
    await session.arm('qa:3', 3, { ...failNext, action: LATE_500 });
    renewal = { state: 'ok', counts: counted, unavailable };
    ticks[0]();
    await turn();
    assert.ok(session.stopped instanceof RequestFaultActionUnavailable);
    assert.throws(() => session.check(), RequestFaultActionUnavailable);
    assert.equal(ticks.length, 0);
    await session.settle();
    assert.equal(session.stopped?.code, code);
    const refused = refuseOnRequestFaultStop(failed, session.stopped, 'l') as { code?: string };
    assert.equal(refused.code, code);
  }
});

// ---------------------------------------------------------------- walker

test('the walker arms a fault step, records it value-free, and walks on', async () => {
  const blocks = parsePlan('1. Fail the next POST request to "/save" with status 503').blocks!;
  const f = walker(
    [],
    scriptedJudge(() => ({})),
  );
  const armed: [string, number, RequestFault][] = [];
  f.deps.requestFaults = {
    async arm(key, line, fault) {
      armed.push([key, line, fault]);
    },
  };
  const result = await runPlan(blocks, f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(armed, [
    [
      `${blocks[0].slug}:1`,
      1,
      blocks[0].items[0].kind === 'request-fault' && blocks[0].items[0].fault,
    ],
  ]);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].outcome, 'pass');
  assert.deepEqual(result.steps[0].requestFault, {
    line: 1,
    action: 'status',
    status: 503,
    method: 'POST',
    scope: 'next',
    count: 1,
  });
  assert.equal(JSON.stringify(result.steps[0].requestFault).includes('/save'), false);
});

test('a request fault count the app lost stops the walk before its next step', async () => {
  const blocks = parsePlan(
    '1. Fail the next request to "/save" with status 503\n2. Tap "Save"',
  ).blocks!;
  const saveScreen = screen([element('@save', 'Save')]);
  // Control: with the count known, the same fixture reaches the tap.
  const control = walker(
    [saveScreen],
    scriptedJudge(() => ({})),
  );
  control.deps.requestFaults = { async arm() {}, check() {} };
  await runPlan(blocks, control.deps);
  assert.deepEqual(control.actions, ['press @save']);
  const f = walker(
    [saveScreen],
    scriptedJudge(() => ({})),
  );
  class CountUnknown extends RequestFaultUnavailable {
    override readonly code: string = 'REQUEST_FAULT_COUNT_UNKNOWN';
  }
  let lost: CountUnknown | undefined;
  f.deps.requestFaults = {
    async arm() {
      lost = new CountUnknown(
        "the app's JavaScript restarted during the walk, so how many requests the rule at line 1 shaped is unknown",
      );
    },
    check() {
      if (lost) throw lost;
    },
  };
  const result = await runPlan(blocks, f.deps);
  assert.deepEqual(
    [result.verdict, result.code, result.message],
    ['REFUSED', 'REQUEST_FAULT_COUNT_UNKNOWN', lost?.message],
  );
  assert.deepEqual(f.actions, []);
});

test('a fault step without a reachable app refuses the walk with REQUEST_FAULT_UNAVAILABLE', async () => {
  const blocks = parsePlan(
    '1. Fail the next request to "/save" with status 503\n2. Tap "Save"',
  ).blocks!;
  const f = walker(
    [],
    scriptedJudge(() => ({})),
  );
  const unarmed = await runPlan(blocks, f.deps);
  assert.equal(unarmed.verdict, 'REFUSED');
  assert.equal(unarmed.code, 'REQUEST_FAULT_UNAVAILABLE');
  assert.deepEqual(f.actions, []);
  f.deps.requestFaults = {
    async arm() {
      throw new RequestFaultUnavailable('the app did not accept the rule');
    },
  };
  const refused = await runPlan(blocks, f.deps);
  assert.deepEqual(
    [refused.verdict, refused.code, refused.message],
    ['REFUSED', 'REQUEST_FAULT_UNAVAILABLE', 'the app did not accept the rule'],
  );
  assert.deepEqual(f.actions, []);
});

// ---------------------------------------------------------------- request fixtures

// Intent for this section: the ask that a plan line answers matching requests with a JSON file of the app's
// .qaren/fixtures, leaves every other request real, and never lets the file's content out of the run.

const FIXTURE_TEXT = '{"items":[{"title":"PRIVATE-MARKER-ALPHA"}]}';
const answered = (status = 200) =>
  ({ kind: 'fixture', status, text: FIXTURE_TEXT }) as unknown as RequestFault['action'];

test('an Answer line parses into a rule that names its fixture file and status', () => {
  assert.deepEqual(
    parseRequestFault('Answer the next GET request to "/policies" with fixture "held-three.json"'),
    {
      scope: 'next',
      count: 1,
      method: 'GET',
      match: '/policies',
      action: { kind: 'fixture', fixtureFile: 'held-three.json', status: 200 },
    },
  );
  assert.deepEqual(
    parseRequestFault(
      'answer every request matching “/cards” with fixture “a_1.json” with an HTTP status 422',
    ),
    {
      scope: 'every',
      match: '/cards',
      action: { kind: 'fixture', fixtureFile: 'a_1.json', status: 422 },
    },
  );
});

test('an Answer line out of bounds refuses with the exact repair and never repeats its words', () => {
  const line = (file: string, tail = '') =>
    `Answer the next request to "/a" with fixture "${file}"${tail}`;
  const cases: [string, string][] = [
    [line('../a.json'), REQUEST_FIXTURE_NAME],
    [line('.a.json'), REQUEST_FIXTURE_NAME],
    [line('a b.json'), REQUEST_FIXTURE_NAME],
    [line('a.JSON'), REQUEST_FIXTURE_NAME],
    [line(`${'a'.repeat(92)}.json`), REQUEST_FIXTURE_NAME],
    [line('a.json', ' with status 199'), REQUEST_FIXTURE_STATUS],
    [line('a.json', ' with status 204'), REQUEST_FIXTURE_STATUS],
    [line('a.json', ' with status 205'), REQUEST_FIXTURE_STATUS],
    [line('a.json', ' with status 304'), REQUEST_FIXTURE_STATUS],
    [line('a.json', ' with status 600'), REQUEST_FIXTURE_STATUS],
    [line('a.json', ' after 2 seconds'), REQUEST_FIXTURE_FORM],
    [line('a.json', ' now'), REQUEST_FIXTURE_FORM],
    ['Answer the next HEAD request to "/a" with fixture "a.json"', REQUEST_FIXTURE_HEAD],
    ['Answer the next 21 requests to "/a" with fixture "a.json"', REQUEST_FAULT_COUNT],
    ['Answer the next FETCH request to "/a" with fixture "a.json"', REQUEST_FAULT_METHOD],
    ['Answer with fixture "a.json"', REQUEST_FIXTURE_FORM],
    ['Answer GET requests to "/a" with status 200', REQUEST_FIXTURE_FORM],
    ['Answer requests to "/a"', REQUEST_FIXTURE_FORM],
  ];
  for (const [text, refuse] of cases) {
    assert.deepEqual(parseRequestFault(text), { refuse }, text);
    const { refused } = parsePlan(`1. ${text}`);
    const [diagnostic] = planDiagnostics(refused!);
    assert.equal(diagnostic.reason, refuse, text);
    assert.notEqual(diagnostic.nextAction, '');
  }
});

test('a prompt that only sounds like an Answer line stays a phrase', () => {
  for (const text of [
    'Answer the friend request from Bob',
    'Answer the next friend request from Bob',
    'Answer the question about a fixture',
    'Tap "Answer the next request"',
  ])
    assert.equal(parseRequestFault(text), null, text);
});

test('a plan with an Answer line refuses each line that needs the model before the model is asked', () => {
  const walk = fileURLToPath(new URL('../../../dist/qa/walk.js', import.meta.url));
  const answer = '1. Answer the next request to "/a" with fixture "a.json"';
  for (const [plan, lines] of [
    [`${answer}\n2. Tap the blue button\n✓ the list looks right`, [2, 3]],
    [`${answer}\n2. Tap "Save"\n✓ "Saved"`, undefined],
  ] as const) {
    const child = spawnSync(process.execPath, [walk, '--preflight-stdin'], {
      input: `${JSON.stringify({ v: 1, phase: 'plan-preflight', plan, platform: 'ios', appId: 'com.example', inputProtocol: 1, inputs: {} })}\n`,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    const value = JSON.parse(child.stdout);
    if (!lines) {
      assert.equal(value.ok, true, child.stdout);
      continue;
    }
    assert.equal(value.code, 'PLAN_UNPARSEABLE');
    assert.deepEqual(
      value.refused.map((entry: { line: number }) => entry.line),
      lines,
    );
    assert.match(value.refused[0].reason, /a plan with an Answer step runs quoted lines only/);
  }
});

// Intent: the plan's words that ordinary and late rules keep their defaults, so only a plan that needs a fixture file
// gives no recipe, while a protected value keeps its own, stricter refusal.
test('a passed plan gives no recipe when a step answers from a fixture, and still gives one for a failed or delayed request', () => {
  const recipe = (step: string, values: Parameters<typeof recipeMarkdown>[2]['values'] = []) =>
    recipeMarkdown('Plan', parsePlan(`### One\n1. Tap "Save"\n### Two\n1. ${step}`).blocks!, {
      values,
    });
  for (const step of [
    'Fail the next request to "/a" with status 500',
    'Fail the next request to "/a" with a network error after 2 seconds',
    'Delay the next request to "/a" by 1 second',
  ])
    assert.deepEqual(recipe(step), {
      slug: 'plan',
      markdown: `# Plan\n\n## QA\n\n### One\n1. Tap "Save"\n\n### Two\n1. ${step}\n`,
    });
  const answer = 'Answer the next request to "/a" with fixture "a.json"';
  assert.deepEqual(recipe(answer), { unsavable: 'contains an Answer step' });
  assert.deepEqual(recipe(answer, [{ text: 'Plan', provenance: 'input' }]), {
    unsavable: 'contains a protected plan-typed value',
  });
});

test('a matching fetch and XMLHttpRequest get the fixture and its status, and every other request stays real', async () => {
  const app = appRuntime();
  arm(
    app,
    rule('a:1', { scope: 'next', count: 3, method: 'GET', match: '/items', action: answered(203) }),
  );
  const fetched = await app.fetch('https://api.example/items');
  assert.deepEqual([fetched.status, fetched.body], [203, FIXTURE_TEXT]);
  const loaded = await app.xhr('GET', 'https://api.example/items');
  assert.deepEqual([loaded.event, loaded.status, loaded.text], ['load', 203, FIXTURE_TEXT]);
  assert.equal((await app.xhr('GET', 'https://api.example/items', 'json')).text, FIXTURE_TEXT);
  assert.deepEqual(app.sent, []);
  await app.fetch('https://api.example/other');
  await app.xhr('POST', 'https://api.example/items');
  assert.equal((await app.fetch('https://api.example/items')).body, '{"ok":true}');
  assert.equal(app.sent.length, 3);
  assert.deepEqual(counts(app), [{ key: 'a:1', matched: 3, remaining: 0 }]);
});

test('a request a fixture cannot answer fails locally, unsent and unspent, and names why', async () => {
  for (const [reason, send] of [
    [
      'head',
      (app) => app.fetch('https://api.example/items', { method: 'HEAD' }).catch(() => 'failed'),
    ],
    ['head', async (app) => (await app.xhr('HEAD', 'https://api.example/items')).event],
    [
      'response-type',
      async (app) => (await app.xhr('GET', 'https://api.example/items', 'blob')).event,
    ],
  ] as [string, (app: ReturnType<typeof appRuntime>) => Promise<unknown>][]) {
    const app = appRuntime();
    arm(app, rule('a:1', { scope: 'next', match: '/items', action: answered() }));
    assert.match(String(await send(app)), /^(failed|error)$/, reason);
    assert.deepEqual(app.sent, []);
    const reply = app.read(renewExpression('run-1', REQUEST_FAULT_LEASE_MS)) as Record<
      string,
      unknown
    >;
    assert.deepEqual(reply.unavailable, { key: 'a:1', reason });
    assert.deepEqual(reply.counts, [{ key: 'a:1', matched: 0, remaining: 1 }]);
  }
});

const holdsText = (app: ReturnType<typeof appRuntime>) =>
  JSON.stringify(app.read('__QAREN_REQUEST_FAULTS__.rules')).includes('PRIVATE-MARKER');

test('a fixture’s text leaves the app with its last request, at the end, and when the lease runs out', async () => {
  const spent = appRuntime();
  arm(spent, rule('a:1', { scope: 'next', match: '/items', action: answered() }));
  assert.equal(holdsText(spent), true);
  const pending = spent.fetch('https://api.example/items');
  assert.equal(holdsText(spent), false);
  assert.equal((await pending).body, FIXTURE_TEXT);

  const ended = appRuntime();
  arm(ended, rule('a:1', { scope: 'every', match: '/items', action: answered() }));
  ended.read(finishExpression('run-1'));
  assert.equal(
    JSON.stringify(ended.read('globalThis.__QAREN_REQUEST_FAULTS__')).includes('MARKER'),
    false,
  );

  // The run never reaches the app again: the app's own timer drops the text, after a renewal only once that ends.
  const lost = appRuntime();
  lost.read(installExpression('run-1'));
  lost.read(
    addExpression(
      'run-1',
      rule('a:1', { scope: 'every', match: '/items', action: answered() }),
      20,
    ),
  );
  lost.read(renewExpression('run-1', 60));
  lost.clock.now += 30;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(holdsText(lost), true);
  lost.clock.now += 40;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(holdsText(lost), false);
});

const answerItems: RequestFault = {
  scope: 'every',
  match: '/items',
  action: { kind: 'fixture', fixtureFile: 'a.json', status: 200 },
};
const table = new Map([['a.json', FIXTURE_TEXT]]);

test('a session answers from its fixture, sets it again after a restart, and names only the file', async () => {
  let app = appRuntime();
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers, table);
  await session.arm('qa:3', 3, answerItems);
  assert.equal((await app.fetch('https://api.example/items')).body, FIXTURE_TEXT);
  app = appRuntime();
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await app.fetch('https://api.example/items')).body, FIXTURE_TEXT);
  assert.deepEqual(await session.settle(), {
    rules: [{ line: 3, action: 'fixture', status: 200, fixtureFile: 'a.json', scope: 'every' }],
    cleanup: 'cleared',
    rearmed: 1,
  });
});

test('no error of a run with fixtures repeats what the app or the debugger said, returned or thrown', async () => {
  const good = appRuntime();
  for (const broken of ['S.add(', 'function (owner, needs)'])
    for (const thrown of [true, false]) {
      const session = new RequestFaultSession(
        async (expression) => {
          if (
            !expression.includes(broken) ||
            (broken !== 'S.add(' && expression.includes('S.add('))
          )
            return good.evaluate(expression);
          if (thrown) throw new Error(`failed at ${expression} ${FIXTURE_TEXT}`);
          return { error: `failed at ${expression} ${FIXTURE_TEXT}` };
        },
        'run-1',
        manualTimers().timers,
        table,
      );
      await assert.rejects(session.arm('qa:3', 3, answerItems), (error: Error) => {
        assert.ok(error instanceof RequestFaultUnavailable);
        assert.match(error.message, /details withheld: request fixtures/);
        assert.equal(error.message.includes('MARKER'), false);
        return true;
      });
    }
});

test('a request a fixture cannot answer stops the walk and names the line and the fixture, not a late failure', async () => {
  const app = appRuntime();
  const session = new RequestFaultSession(app.evaluate, 'run-1', manualTimers().timers, table);
  await session.arm('qa:3', 3, answerItems);
  await app.fetch('https://api.example/items', { method: 'HEAD' }).catch(() => undefined);
  await session.settle();
  assert.ok(session.stopped instanceof RequestFaultActionUnavailable);
  assert.equal(
    session.stopped.message,
    'a request could not be given the request fixture from line 3: it was a HEAD request, whose answer has no body; the request ended in the app, unsent',
  );
});

function requestLine(plan: string, extra: Record<string, unknown>) {
  const payload = {
    runId: 'r',
    t0: 1,
    walkBudgetMs: 1000,
    attachBudgetMs: 1000,
    plan,
    platform: 'ios',
    appId: 'com.example',
    appRoot: '/synthetic',
    runDir: '/synthetic',
    lease: 'l',
    target: {
      deviceId: 'd',
      deviceName: 'Phone',
      metroPort: 8081,
      metroUrlForDevice: 'http://127.0.0.1:8081',
      worktree: '/synthetic',
    },
    ...extra,
  };
  return JSON.stringify({ v: 1, runId: 'r', seq: 1, type: 'request', payload });
}

test('the private request takes exactly the fixtures its plan names, withholds every screen, and the public one never has them', () => {
  const answer = (n: number, file: string) =>
    `${n}. Answer the next request to "/a" with fixture "${file}"`;
  const plan = answer(1, 'a.json');
  const good = requestLine(plan, { requestFixtures: { 'a.json': FIXTURE_TEXT } });
  const { request, privacy } = parsePrivateRequest(good);
  assert.deepEqual([...request.requestFixtures!], [['a.json', FIXTURE_TEXT]]);
  assert.equal(privacy.canScreenshot(), false);
  assert.deepEqual(privacy.screenText(screen([element('@row', 'PRIVATE-MARKER-ALPHA')])), [
    '[screen text withheld: request fixtures]',
  ]);
  assert.equal(privacy.learnedPrivate, true);
  assert.equal(JSON.stringify(parsePublicRequest(good)).includes('MARKER'), false);
  // A continued run's inherited history keeps its own, wider cause.
  privacy.inheritHistory();
  assert.equal(privacy.screenshotLatch()?.reason, 'continued-private');

  const big = JSON.stringify('x'.repeat(64 * 1024 - 2));
  const five = ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}.json`);
  const all = (names: string[], text: string) =>
    Object.fromEntries(names.map((name) => [name, text]));
  const four = five.slice(0, 4);
  assert.ok(
    parsePrivateRequest(
      requestLine(four.map((file, i) => answer(i + 1, file)).join('\n'), {
        requestFixtures: all(four, big),
      }),
    ).request.requestFixtures,
  );
  const refusedTables: [string, unknown][] = [
    [plan, undefined],
    [plan, { 'b.json': '{}' }],
    [plan, { 'a.json': '{}', 'b.json': '{}' }],
    [plan, { 'a.json': '{"secret":"PRIVATE-MARKER-ALPHA"' }],
    [plan, { 'a.json': `\uFEFF{}` }],
    [plan, { 'a.json': {} }],
    [plan, { 'a.json': JSON.stringify('x'.repeat(64 * 1024 - 1)) }],
    [plan, []],
    ['1. Tap "Save"', { 'a.json': '{}' }],
    [five.map((file, i) => answer(i + 1, file)).join('\n'), all(five, big)],
    // Repeats count toward the total and the number of references.
    [five.map((_, i) => answer(i + 1, 'a.json')).join('\n'), { 'a.json': big }],
    [Array.from({ length: 17 }, (_, i) => answer(i + 1, 'a.json')).join('\n'), { 'a.json': '{}' }],
  ];
  for (const [source, requestFixtures] of refusedTables)
    assert.throws(
      () => parsePrivateRequest(requestLine(source, { requestFixtures })),
      { message: 'request fixtures are invalid' },
      source,
    );
});

test('a walk with an Answer line saves no block and no recipe, though its other blocks passed', async () => {
  const f = walker(
    [screen([element('@save', 'Save')])],
    scriptedJudge(() => ({})),
  );
  f.deps.requestFaults = { async arm() {}, check() {} };
  const { blocks } = parsePlan(
    '### Set up\n1. Answer the next request to "/a" with fixture "a.json"\n### Save\n1. Tap "Save"',
  );
  const result = await runPlan(blocks!, f.deps, [], {
    appRoot: '/nonexistent-qaren-test-root',
    platform: 'ios',
    appId: 'com.example',
  });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.blocksWritten, undefined);
  assert.deepEqual(result.recipe, { unsavable: 'contains an Answer step' });
});

// ---------------------------------------------------------------- React Native's LogBox bar

// Intent of this section: a bug report said that a forced failure left React Native's LogBox bar over the app's own
// error view. A run with request rules keeps the bar off, puts the app's own setting back on every ending, and
// reports how many messages it held back, never their text.

const REJECTION = 'Uncaught (in promise, id: 0): "Error: LOGBOX_CANARY"';
const failEvery = rule('a:1', {
  scope: 'every',
  match: '/save',
  action: { kind: 'status', status: 503 },
});
const usedUp = {
  ...rule('a:1', { scope: 'next', match: '/save', action: { kind: 'status', status: 503 } }),
  matched: 1,
  remaining: 0,
};
type LogBoxAppRuntime = ReturnType<typeof appRuntime>;
const add = (app: LogBoxAppRuntime, one: unknown, owner = 'run-1') =>
  app.read(addExpression(owner, one, REQUEST_FAULT_LEASE_MS)) as { state: string; bar?: unknown };
const renew = (app: LogBoxAppRuntime, owner = 'run-1') =>
  app.read(renewExpression(owner, REQUEST_FAULT_LEASE_MS)) as { lapsed?: true; bar?: unknown };
// A shaped request answers from a timer of the app's, which these apps run only when the test lets time pass.
async function saveStatus(app: LogBoxAppRuntime, init?: Record<string, unknown>, after = 0) {
  const response = app.fetch('https://api.example/save', init);
  await new Promise((resolve) => setTimeout(resolve, 0));
  app.pass(after);
  return (await response).status;
}
const finish = (app: LogBoxAppRuntime, owner = 'run-1') =>
  app.read(finishExpression(owner)) as { state: string; bar?: unknown };

for (const [line, action, status] of [
  ['Fail', failEvery.action, 503],
  ['Delay', { kind: 'delay', ms: 250 }, 200],
  ['Answer', { ...answered(), status: 500 }, 500],
] as const)
  test(`under ${line}, the LogBox bar goes off before a request can fail, and the end puts it back`, async () => {
    const app = appRuntime({ logBox: {} });
    app.logBox.store('error', 'before the rule');
    app.read(installExpression('run-1'));
    assert.equal(app.logBox.isOff(), false);
    assert.equal(add(app, { ...failEvery, action }).state, 'ok');
    assert.equal(app.logBox.isOff(), true);
    assert.equal(await saveStatus(app, undefined, 250), status);
    app.logBox.store('error', 'save failed');
    assert.equal(finish(app).state, 'ok');
    assert.equal(app.logBox.isOff(), false);
    assert.deepEqual([...app.logBox.stored()], ['before the rule x1', 'save failed x1']);
    assert.equal(app.logBox.observers(), 0);
    assert.equal(app.timersWaiting(), 0);
  });

test('a LogBox bar the app turns on again during the walk is off after the next renewal', () => {
  const app = appRuntime({ logBox: {} });
  app.read(installExpression('run-1'));
  add(app, failEvery);
  app.logBox.appSets(false);
  renew(app);
  assert.equal(app.logBox.isOff(), true);
});

test('when the run dies, the app itself puts the LogBox bar back once the last renewed lease ends', () => {
  const app = appRuntime({ logBox: {} });
  app.read(installExpression('run-1'));
  add(app, failEvery);
  app.pass(2_000);
  renew(app);
  app.pass(REQUEST_FAULT_LEASE_MS - 1);
  assert.equal(app.logBox.isOff(), true);
  app.pass(1);
  assert.equal(app.logBox.isOff(), false);
  assert.equal(app.timersWaiting(), 0);
});

test('a renewal after a lease that ended with only spent rules hides the LogBox bar again, keeps the count, and still puts it back', () => {
  const app = appRuntime({ logBox: {} });
  app.read(installExpression('run-1'));
  add(app, usedUp);
  app.logBox.store('error', 'one');
  app.pass(REQUEST_FAULT_LEASE_MS + 1_000);
  assert.equal(app.logBox.isOff(), false);
  assert.equal(renew(app).lapsed, undefined);
  assert.equal(app.logBox.isOff(), true);
  app.logBox.store('error', 'two');
  app.pass(REQUEST_FAULT_LEASE_MS);
  assert.equal(app.logBox.isOff(), false);
  assert.deepEqual(finish(app).bar, { state: 'hidden', logs: 2, rejections: 0 });
});

test('a LogBox bar the app turns on only after the rule was set goes off at the next renewal and comes back when the lease ends', () => {
  const app = appRuntime({ logBox: { off: true } });
  app.read(installExpression('run-1'));
  add(app, usedUp);
  app.logBox.appSets(false);
  renew(app);
  assert.equal(app.logBox.isOff(), true);
  app.pass(REQUEST_FAULT_LEASE_MS);
  assert.equal(app.logBox.isOff(), false);
});

test('a run that takes the app over starts its own LogBox count and leaves the bar on at its end', () => {
  const app = appRuntime({ logBox: {} });
  app.read(installExpression('run-1'));
  add(app, failEvery);
  app.logBox.store('error', 'for run 1');
  app.read(installExpression('run-2'));
  assert.equal(app.logBox.isOff(), false);
  add(app, failEvery, 'run-2');
  assert.equal(app.logBox.isOff(), true);
  assert.deepEqual(finish(app, 'run-2').bar, { state: 'hidden', logs: 0, rejections: 0 });
  assert.equal(app.logBox.isOff(), false);
});

test('the app counts the messages held behind the LogBox bar, unhandled rejections apart, and never returns their text', () => {
  const app = appRuntime({ logBox: {} });
  app.logBox.store('error', 'LOGBOX_CANARY earlier');
  app.logBox.store('error', REJECTION);
  app.read(installExpression('run-1'));
  const replies: unknown[] = [add(app, failEvery)];
  app.logBox.store('error', 'LOGBOX_CANARY one');
  app.logBox.store('error', 'LOGBOX_CANARY two');
  app.logBox.store('error', 'LOGBOX_CANARY two');
  app.logBox.store('error', REJECTION);
  app.logBox.store('fatal', 'LOGBOX_CANARY crash');
  replies.push(renew(app));
  // An app that clears its own messages does not lower the count.
  app.logBox.appClears();
  const last = finish(app);
  assert.deepEqual(last.bar, { state: 'hidden', logs: 4, rejections: 1 });
  assert.deepEqual(finish(app), last);
  assert.equal(JSON.stringify([...replies, last]).includes('LOGBOX_CANARY'), false);
});

// A pull request review found it: the count came from how many messages were stored before the first rule, so an app
// that cleared them left a later unhandled rejection out of the report.
test('messages held behind the LogBox bar after the app cleared its earlier ones are still counted', () => {
  const app = appRuntime({ logBox: {} });
  app.logBox.store('warn', 'before the rule');
  app.read(installExpression('run-1'));
  add(app, failEvery);
  app.logBox.appClears();
  app.logBox.store('error', REJECTION);
  assert.deepEqual(renew(app).bar, { state: 'hidden', logs: 1, rejections: 1 });
  app.logBox.store('error', 'one');
  assert.deepEqual(renew(app).bar, { state: 'hidden', logs: 2, rejections: 1 });
  app.logBox.appClears();
  app.logBox.store('error', 'one');
  assert.deepEqual(finish(app).bar, { state: 'hidden', logs: 3, rejections: 1 });
});

test('an app that keeps its LogBox bar off itself is left alone, and nothing is reported about the bar', () => {
  const app = appRuntime({ logBox: { off: true } });
  app.read(installExpression('run-1'));
  add(app, failEvery);
  renew(app);
  assert.equal('bar' in finish(app), false);
  assert.equal(app.logBox.isOff(), true);
});

for (const fault of [
  'no-module',
  'two-modules',
  'set-throws',
  'set-does-nothing',
  'logs-unreadable',
] as const)
  test(`a LogBox bar that cannot be turned off (${fault}) is reported, and the rule still works`, async () => {
    const app = appRuntime({ logBox: { fault } });
    app.read(installExpression('run-1'));
    assert.deepEqual(add(app, failEvery).bar, { state: 'unavailable' });
    assert.equal(await saveStatus(app), 503);
    renew(app);
    assert.deepEqual(finish(app).bar, { state: 'unavailable' });
    assert.equal(app.logBox.isOff(), false);
    assert.equal(app.logBox.observers(), 0);
  });

test('an app without development mode has no LogBox, so its modules are not searched and nothing is reported', () => {
  const app = appRuntime({ logBox: { dev: false } });
  app.read(installExpression('run-1'));
  assert.equal(add(app, failEvery).state, 'ok');
  assert.equal('bar' in finish(app), false);
  assert.equal(app.logBox.registryReads(), 0);
  assert.equal(app.logBox.isOff(), false);
});

const logBoxOf = (summary: unknown) => (summary as { logBox?: unknown }).logBox;
const tick = async (ticks: (() => void)[]) => {
  ticks[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

test('a session hides the LogBox bar again after a restart and adds up what both runtimes held back', async () => {
  let app = appRuntime({ logBox: {} });
  const replies: string[] = [];
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession(
    async (e) => {
      const reply = await app.evaluate(e);
      replies.push(JSON.stringify(reply));
      return reply;
    },
    'run-1',
    timers,
  );
  await session.arm('qa:3', 3, { ...failNext, scope: 'every', count: undefined });
  app.logBox.store('error', 'LOGBOX_CANARY one');
  await tick(ticks);
  app = appRuntime({ logBox: {} });
  await tick(ticks);
  assert.equal(app.logBox.isOff(), true);
  app.logBox.store('error', 'LOGBOX_CANARY two');
  app.logBox.store('error', REJECTION);
  const summary = await session.settle();
  assert.deepEqual(logBoxOf(summary), { bar: 'hidden', hiddenLogs: 3, unhandledRejections: 1 });
  assert.equal([...replies, JSON.stringify(summary)].join().includes('LOGBOX_CANARY'), false);
});

test('a session that could not turn the LogBox bar off in one runtime never reports it as kept off', async () => {
  let app = appRuntime({ logBox: {} });
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, { ...failNext, scope: 'every', count: undefined });
  app = appRuntime({ logBox: { fault: 'no-module' } });
  await tick(ticks);
  app = appRuntime({ logBox: {} });
  await tick(ticks);
  assert.deepEqual(logBoxOf(await session.settle()), { bar: 'unavailable' });
});

test('after a restart that left no rule to set again, a session keeps the last LogBox reading beside the restart', async () => {
  let app = appRuntime({ logBox: {} });
  const { ticks, timers } = manualTimers();
  const session = new RequestFaultSession((e) => app.evaluate(e), 'run-1', timers);
  await session.arm('qa:3', 3, failNext);
  assert.equal(await saveStatus(app, { method: 'POST' }), 503);
  app.logBox.store('error', 'save failed');
  await tick(ticks);
  app = appRuntime({ logBox: {} });
  await tick(ticks);
  const summary = await session.settle();
  assert.equal(summary?.cleanup, 'reloaded');
  assert.deepEqual(logBoxOf(summary), { bar: 'hidden', hiddenLogs: 1, unhandledRejections: 0 });
});

test('a LogBox reading QaReN does not know is dropped without losing the rules’ counts, and a flood is capped', async () => {
  const settled = async (bar: unknown) => {
    const app = appRuntime({ logBox: {} });
    const session = new RequestFaultSession(
      async (e) => {
        const { value } = await app.evaluate(e);
        const reply = value as { bar?: unknown };
        return { value: reply.bar === undefined ? reply : { ...reply, bar } };
      },
      'run-1',
      manualTimers().timers,
    );
    await session.arm('qa:3', 3, { ...failNext, scope: 'every', count: undefined });
    const summary = await session.settle();
    assert.equal(summary?.cleanup, 'cleared');
    assert.equal(summary?.rules[0].matched, 0);
    return logBoxOf(summary);
  };
  for (const bar of [
    'hidden',
    { state: 'shown' },
    { state: 'hidden', logs: 1 },
    { state: 'hidden', logs: -1, rejections: 0 },
    { state: 'hidden', logs: 1.5, rejections: 0 },
    { state: 'hidden', logs: 1, rejections: 2 },
  ])
    assert.equal(await settled(bar), undefined, JSON.stringify(bar));
  assert.deepEqual(await settled({ state: 'hidden', logs: 20_000, rejections: 10_000 }), {
    bar: 'hidden',
    hiddenLogs: 9_999,
    unhandledRejections: 9_999,
  });
});
