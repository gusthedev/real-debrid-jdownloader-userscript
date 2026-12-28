const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readFile = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const loaderSource = readFile('real-debrid-jdownloader-loader.user.js');
const compat = readFile('real-debrid-jdownloader-loader.example.user.js');
const SHARED_SCRIPT_URL = 'https://api.github.com/repos/gusthedev/real-debrid-jdownloader-userscript/contents/real-debrid-jdownloader.user.js?ref=main';
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;
const STORAGE = {
  source: 'rdJdLoader.sharedCore.source.v1',
  etag: 'rdJdLoader.sharedCore.etag.v1',
  lastAttempt: 'rdJdLoader.sharedCore.lastAttempt.v1',
  lease: 'rdJdLoader.sharedCore.lease.v1',
  status: 'rdJdLoader.sharedCore.status.v1'
};

function core(version = '7.2.1') {
  return `// ==UserScript==
// @name         Real-Debrid OAuth + JDownloader (Shared Core)
// @namespace    shared.real-debrid.jdownloader
// @version      ${version}
// ${'validated fixture '.repeat(70)}
// ==/UserScript==
globalThis.runs.push({ version: '${version}', config: globalThis.RD_JD_CONFIG });`;
}

const PROFILE = 'rdJdLoader.profile.v1';
const configuredProfile = {
  rdtBase: 'https://rdt.invalid:8181/base/', authorizedHost: 'rdt.invalid', excludedDomains: ['example.com']
};

function runLoader(storageValues = {}, {
  timers, time = NOW, listeners = [], withoutListener = false, configured = true, hostname = 'page.invalid', script = loaderSource
} = {}) {
  const storage = storageValues instanceof Map ? storageValues : new Map(Object.entries(storageValues));
  const requests = [];
  const menus = new Map();
  const alerts = [];
  const events = new EventTarget();
  const document = new EventTarget();
  const context = {
    URL, location: { hostname }, runs: [],
    Date: class extends Date { static now() { return time; } },
    console: { error() {}, info() {}, warn() {} },
    window: {
      document, addEventListener: events.addEventListener.bind(events),
      alert: message => alerts.push(String(message)),
      clearTimeout,
      setTimeout(callback, delay) {
        if (delay === 15000) return setTimeout(callback, delay);
        assert.equal(delay, 100);
        if (timers) timers.push(callback);
        else callback();
      }
    },
    GM_getValue: (key, fallback) => storage.has(key) ? storage.get(key) :
      (configured && key === PROFILE ? configuredProfile : fallback),
    GM_setValue(key, value) {
      storage.set(key, value);
      listeners.filter(l => l.key === key && l.context !== context).forEach(l => l.callback(key, null, value, true));
    },
    GM_addValueChangeListener: (key, callback) => listeners.push({ context, key, callback }),
    GM_deleteValue: key => storage.delete(key),
    GM_registerMenuCommand: (label, callback) => menus.set(label, callback),
    GM_xmlhttpRequest: request => requests.push(request)
  };
  if (withoutListener) delete context.GM_addValueChangeListener;
  vm.runInNewContext(script, context, { filename: 'loader.user.js' });
  return {
    wake(type) {
      (type === 'visibilitychange' ? document : events).dispatchEvent(new Event(type));
    },
    menus, alerts, context, requests, storage, advance: ms => { time += ms; },
    checkManually: () => menus.get('Check for shared-core updates now')(),
    runs: () => context.runs.map(run => run.version)
  };
}

function respond(request, source, responseHeaders = 'ETag: "new-core"\r\n') {
  request.onload({ status: 200, responseText: source, responseHeaders });
}

function assertRequest(request, { manual = false, etag } = {}) {
  assert.equal(request.method, 'GET');
  assert.equal(request.url, manual ? `${SHARED_SCRIPT_URL}&tm_refresh=${NOW}` : SHARED_SCRIPT_URL);
  assert.equal(request.headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(request.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(request.headers['If-None-Match'], etag);
  assert.equal(request.headers['Cache-Control'], manual ? 'no-cache' : undefined);
  assert.equal(request.headers.Pragma, manual ? 'no-cache' : undefined);
  assert.equal(request.timeout, 15_000);
}

test('loader metadata grants the Contents API host', () => {
  assert.match(loaderSource, /^\/\/\s*@connect\s+api\.github\.com\s*$/m);
  assert.doesNotMatch(loaderSource, /^\/\/\s*@connect\s+raw\.githubusercontent\.com\s*$/m);
});

test('configured install fetches current main as raw source, caches, and executes it once', () => {
  const h = runLoader({ [STORAGE.etag]: '"orphaned-etag"' });
  assert.equal(h.requests.length, 1);
  assertRequest(h.requests[0]);
  assert.equal(h.storage.get(STORAGE.lastAttempt), NOW);
  assert.deepEqual(h.runs(), []);
  respond(h.requests[0], core(), 'Content-Type: text/plain\r\neTaG: "core-721"\r\n');
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.get(STORAGE.etag), '"core-721"');
  assert.deepEqual(h.runs(), ['7.2.1']);
  assert.equal(h.context.runs[0].config, h.context.RD_JD_CONFIG);
  assert.equal(h.context.runs[0].config.rdtBase, configuredProfile.rdtBase);
  assert.deepEqual(Array.from(h.context.runs[0].config.excludedDomains), ['example.com']);
  assert.equal(Object.isFrozen(h.context.runs[0].config), true);
  assert.deepEqual(h.alerts, []);
});

test('fresh cache starts synchronously and keeps the hourly update boundary', () => {
  for (const age of [0, HOUR - 1, HOUR]) {
    const h = runLoader({
      [STORAGE.source]: core(), [STORAGE.etag]: '"core-721"', [STORAGE.lastAttempt]: NOW - age
    });
    assert.deepEqual(h.runs(), ['7.2.1']);
    assert.equal(h.requests.length, age === HOUR ? 1 : 0);
    if (h.requests.length) assertRequest(h.requests[0], { etag: '"core-721"' });
  }
});

test('empty cache keeps the five-minute retry boundary', () => {
  for (const age of [0, FIVE_MINUTES - 1, FIVE_MINUTES]) {
    const h = runLoader({ [STORAGE.lastAttempt]: NOW - age });
    assert.deepEqual(h.runs(), []);
    assert.equal(h.requests.length, age === FIVE_MINUTES ? 1 : 0);
  }
});

test('automatic update revalidates its ETag and saves fresh source for the next page', () => {
  const h = runLoader({ [STORAGE.source]: core('7.2.0'), [STORAGE.etag]: '"core-720"' });
  assertRequest(h.requests[0], { etag: '"core-720"' });
  respond(h.requests[0], core());
  assert.deepEqual(h.runs(), ['7.2.0']);
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.get(STORAGE.etag), '"new-core"');
  const nextPage = runLoader(Object.fromEntries(h.storage));
  assert.deepEqual(nextPage.runs(), ['7.2.1']);
  assert.equal(nextPage.requests.length, 0);
});

test('automatic 304 preserves the validated cache and ETag without reexecution', () => {
  const h = runLoader({ [STORAGE.source]: core(), [STORAGE.etag]: '"core-721"' });
  assertRequest(h.requests[0], { etag: '"core-721"' });
  h.requests[0].onload({ status: 304, responseText: '', responseHeaders: '' });
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.get(STORAGE.etag), '"core-721"');
  assert.equal(h.storage.get(STORAGE.lastAttempt), NOW);
  assert.deepEqual(h.runs(), ['7.2.1']);
  assert.deepEqual(h.alerts, []);
});

test('manual update bypasses caches despite a fresh cache and reports the new version', () => {
  const h = runLoader({
    [STORAGE.source]: core('7.2.0'), [STORAGE.etag]: '"core-720"', [STORAGE.lastAttempt]: NOW
  });
  assert.equal(h.requests.length, 0);
  h.checkManually();
  assert.equal(h.requests.length, 1);
  assertRequest(h.requests[0], { manual: true, etag: '"core-720"' });
  respond(h.requests[0], core());
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.get(STORAGE.etag), '"new-core"');
  assert.deepEqual(h.runs(), ['7.2.0']);
  assert.equal(h.alerts.at(-1), '[RD + RDT loader] Shared core 7.2.1 was saved. Reload the page to use it.');
});

test('manual 304 reports the cached version and leaves source and ETag intact', () => {
  const h = runLoader({
    [STORAGE.source]: core(), [STORAGE.etag]: '"core-721"', [STORAGE.lastAttempt]: NOW
  });
  h.checkManually();
  assertRequest(h.requests[0], { manual: true, etag: '"core-721"' });
  h.requests[0].onload({ status: 304, responseHeaders: '' });
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.get(STORAGE.etag), '"core-721"');
  assert.deepEqual(h.runs(), ['7.2.1']);
  assert.equal(h.alerts.at(-1), '[RD + RDT loader] The shared core is current (7.2.1).');
});

test('manual unchanged 200 reports current and clears a missing ETag', () => {
  const h = runLoader({
    [STORAGE.source]: core(), [STORAGE.etag]: '"core-721"', [STORAGE.lastAttempt]: NOW
  });
  h.checkManually();
  respond(h.requests[0], core(), 'Content-Type: text/plain\r\n');
  assert.equal(h.storage.get(STORAGE.source), core());
  assert.equal(h.storage.has(STORAGE.etag), false);
  assert.deepEqual(h.runs(), ['7.2.1']);
  assert.equal(h.alerts.at(-1), '[RD + RDT loader] The shared core is current (7.2.1).');
});

test('304 without a valid cache fails instead of claiming an unknown version is current', () => {
  const h = runLoader({ [STORAGE.lastAttempt]: NOW });
  h.checkManually();
  assertRequest(h.requests[0], { manual: true });
  h.requests[0].onload({ status: 304, responseHeaders: '' });
  assert.equal(h.storage.has(STORAGE.source), false);
  assert.deepEqual(h.runs(), []);
  assert.match(h.alerts.at(-1), /GitHub returned HTTP 304/);
  assert.doesNotMatch(h.alerts.at(-1), /current|unknown version/);
  h.checkManually();
  assert.equal(h.requests.length, 2, 'failed request must release the in-flight guard');
});

const invalidCores = [
  ['non-string source', { damaged: true }],
  ['syntax error', core() + '\nif ('],
  ['top-level return', core() + '\nreturn;'],
  ['strict syntax', core() + '\nwith ({}) {}'],
  ['name outside header', core().replace('Real-Debrid OAuth + JDownloader (Shared Core)', 'Other') +
    '\n// @name         Real-Debrid OAuth + JDownloader (Shared Core)'],
  ['duplicate namespace', core().replace('// ==/UserScript==', '// @namespace other\n// ==/UserScript==')],
  ['wrong identity', core().replace('shared.real-debrid.jdownloader', 'other.namespace')],
  ['missing', core().replace('// @version      7.2.1\n', '')],
  ['empty', core('')],
  ['non-version', core('latest')],
  ['partial', core('7.2')],
  ['leading zero', core('07.2.1')],
  ['invalid prerelease', core('7.2.1-01')],
  ['trailing text', core('7.2.1 extra')],
  ['duplicate', core().replace('// @version      7.2.1', '// @version      7.2.1\n// @version      7.2.2')],
  ['outside header', `${core().replace('// @version      7.2.1\n', '')}\n// @version      7.2.1`],
  ['multiline', core().replace('// @version      7.2.1', '// @version\n// 7.2.1')]
];

test('invalid core code or metadata is neither cached nor executed nor reported as current', async t => {
  for (const [label, invalid] of invalidCores) {
    await t.test(label, () => {
      const cold = runLoader();
      respond(cold.requests[0], invalid);
      assert.equal(cold.storage.has(STORAGE.source), false);
      assert.equal(cold.storage.has(STORAGE.etag), false);
      assert.deepEqual(cold.runs(), []);

      const warm = runLoader({
        [STORAGE.source]: core(), [STORAGE.etag]: '"good"', [STORAGE.lastAttempt]: NOW
      });
      warm.checkManually();
      respond(warm.requests[0], invalid, 'ETag: "bad"\r\n');
      assert.equal(warm.storage.get(STORAGE.source), core());
      assert.equal(warm.storage.get(STORAGE.etag), '"good"');
      assert.deepEqual(warm.runs(), ['7.2.1']);
      assert.match(warm.alerts.at(-1), /invalid shared core; it was not saved/);

      const cached = runLoader({
        [STORAGE.source]: invalid, [STORAGE.etag]: '"bad"',
        [STORAGE.status]: { available: '7.2.1', lastSuccess: NOW - HOUR }
      });
      assert.deepEqual(cached.runs(), []);
      assert.equal(cached.storage.has(STORAGE.source), false);
      assert.equal(cached.storage.has(STORAGE.etag), false);
      assert.equal(cached.storage.get(STORAGE.status).available, '');
      assert.equal(cached.storage.get(STORAGE.status).lastSuccess, NOW - HOUR);
      assertRequest(cached.requests[0]);
      respond(cached.requests[0], core());
      assert.deepEqual(cached.runs(), ['7.2.1']);
    });
  }
});

test('valid semantic prerelease/build metadata and CRLF headers are reported accurately', () => {
  const version = '7.2.1-rc.1+build.001';
  const source = core(version).replaceAll('\n', '\r\n');
  const h = runLoader({ [STORAGE.lastAttempt]: NOW });
  h.checkManually();
  respond(h.requests[0], source);
  assert.equal(h.storage.get(STORAGE.source), source);
  assert.match(h.alerts.at(-1), /Shared core 7\.2\.1-rc\.1\+build\.001 was saved/);
});

test('concurrent manual checks do not issue duplicate requests', () => {
  const h = runLoader();
  h.checkManually();
  assert.equal(h.requests.length, 1);
  assert.match(h.alerts.at(-1), /already running/);
  respond(h.requests[0], core());
  h.checkManually();
  assert.equal(h.requests.length, 2);
  assertRequest(h.requests[1], { manual: true, etag: '"new-core"' });
});

test('failed manual checks preserve the active cache and allow another check', () => {
  for (const fail of [
    request => request.onerror(new Error('offline')),
    request => request.onabort(),
    request => request.ontimeout(),
    request => request.onload({ status: 403, responseText: '{"message":"rate limit"}' })
  ]) {
    const h = runLoader({
      [STORAGE.source]: core(), [STORAGE.etag]: '"good"', [STORAGE.lastAttempt]: NOW
    });
    h.checkManually();
    fail(h.requests[0]);
    assert.equal(h.storage.get(STORAGE.source), core());
    assert.equal(h.storage.get(STORAGE.etag), '"good"');
    assert.deepEqual(h.runs(), ['7.2.1']);
    assert.match(h.alerts.at(-1), /The cached core was kept/);
    h.checkManually();
    assert.equal(h.requests.length, 2);
  }
});

test('offline startup keeps the cached core usable across a failed background check and reload', () => {
  const h = runLoader({ [STORAGE.source]: core(), [STORAGE.etag]: '"offline"' });
  assert.deepEqual(h.runs(), ['7.2.1']);
  h.requests[0].onerror();
  assert.deepEqual(h.alerts, []);
  assert.equal(h.storage.get(STORAGE.etag), '"offline"');
  const next = runLoader(h.storage);
  assert.deepEqual(next.runs(), ['7.2.1']);
  assert.equal(next.requests.length, 0);
});

test('loader grants every privileged API required by the shared core', () => {
  const coreSource = readFile('real-debrid-jdownloader.user.js');
  const grants = source => [...source.matchAll(/^\/\/\s*@grant\s+(\S+)/gm)].map(match => match[1]);
  const loaderGrants = new Set(grants(loaderSource));
  for (const grant of grants(coreSource)) assert.ok(loaderGrants.has(grant), `loader must grant ${grant}`);
  assert.ok(loaderGrants.has('GM_addValueChangeListener'));
});

test('a burst of due tabs shares one check, with no timer or new core injection on warm hits', () => {
  const timers = [];
  const storage = new Map([[STORAGE.source, core()], [STORAGE.lastAttempt, NOW - HOUR]]);
  const tabs = Array.from({ length: 12 }, () => runLoader(storage, { timers }));
  assert.equal(timers.length, 1);
  tabs[1].checkManually();
  assert.match(tabs[1].alerts[0], /already running/);
  timers.shift()();
  assert.equal(tabs.flatMap(t => t.requests).length, 1);
  respond(tabs[0].requests[0], core('7.3.0'));
  for (const tab of tabs) assert.deepEqual(tab.runs(), ['7.2.1']);
  assert.deepEqual(runLoader(storage, { timers }).runs(), ['7.3.0']);
  assert.equal(timers.length, 0);
  assert.equal(storage.has(STORAGE.lease), false);
});

test('simultaneous first installs start once in each tab from one successful response', () => {
  const storage = new Map();
  const options = { timers: [], listeners: [] };
  const first = runLoader(storage, options);
  const second = runLoader(storage, options);
  options.timers.shift()();
  const third = runLoader(storage, options);
  respond(first.requests[0], core());
  assert.equal(second.requests.length + third.requests.length, 0);
  for (const tab of [first, second, third]) assert.deepEqual(tab.runs(), ['7.2.1']);
  first.checkManually();
  options.timers.shift()();
  respond(first.requests[1], core('7.3.0'));
  for (const tab of [first, second, third]) assert.deepEqual(tab.runs(), ['7.2.1']);
});

test('competing claims and an intervening successful check are rechecked before dispatch', () => {
  const timers = [];
  const a = runLoader({}, { timers });
  a.storage.delete(STORAGE.lease); // Second tab has not seen the other write yet.
  const b = runLoader(a.storage, { timers });
  timers.shift()();
  assert.equal(a.requests.length, 0);
  assert.equal(a.storage.has(STORAGE.lastAttempt), false);
  timers.shift()();
  assert.equal(b.requests.length, 1);
  const c = runLoader({}, { timers });
  c.storage.set(STORAGE.lastAttempt, NOW);
  timers.shift()();
  assert.equal(c.requests.length, 0);
  assert.equal(c.storage.has(STORAGE.lease), false);
});

test('a closed tab cannot strand the reservation or overwrite a later owner', () => {
  const timers = [];
  const abandoned = runLoader({}, { timers });
  const a = runLoader(abandoned.storage, { time: NOW + 21_000 });
  assert.equal(a.requests.length, 1);
  timers.shift()();
  assert.equal(abandoned.requests.length, 0);
  const b = runLoader(a.storage, { time: NOW + 21_000 + FIVE_MINUTES });
  assert.equal(b.requests.length, 1);
  const lease = b.storage.get(STORAGE.lease);
  a.advance(FIVE_MINUTES);
  a.requests[0].ontimeout();
  assert.equal(b.storage.get(STORAGE.lease), lease);
  respond(b.requests[0], core('7.3.0'));
  respond(a.requests[0], core());
  assert.equal(b.storage.get(STORAGE.source), core('7.3.0'));
  assert.equal(b.storage.get(STORAGE.status).available, '7.3.0');
  assert.deepEqual(a.runs(), []);
});

test('an outdated response cannot undo a cache replacement made during a request', () => {
  const h = runLoader({ [STORAGE.source]: core() });
  h.storage.set(STORAGE.source, core('7.4.0'));
  h.storage.set(STORAGE.etag, '"later"');
  respond(h.requests[0], core('7.3.0'));
  assert.equal(h.storage.get(STORAGE.source), core('7.4.0'));
  assert.equal(h.storage.get(STORAGE.etag), '"later"');
  assert.equal(h.storage.has(STORAGE.lease), false);
  assert.equal(h.storage.has(STORAGE.status), false);
});

test('check time changes only on validated 200 and cached 304, including manual checks', () => {
  const h = runLoader({ [STORAGE.source]: core() });
  const status = h.context.RD_JD_LOADER.getStatus;
  assert.equal(status().lastSuccess, undefined);
  h.advance(500);
  respond(h.requests[0], core('7.3.0'));
  assert.equal(status().lastSuccess, NOW + 500);
  assert.equal(status().available, '7.3.0');
  h.advance(1000);
  h.checkManually();
  h.requests[1].ontimeout();
  h.checkManually();
  respond(h.requests[2], 'invalid');
  assert.equal(status().lastSuccess, NOW + 500);
  assert.equal(status().available, '7.3.0');
  h.checkManually();
  h.requests[3].onload({ status: 304 });
  assert.equal(status().lastSuccess, NOW + 1500);
  assert.equal(status().available, '7.3.0');
});

test('a partial startup cannot inject a second core on wake or prevent an update', () => {
  const h = runLoader({ [STORAGE.source]: core() + '\nthrow Error("partial startup");' });
  h.wake('focus');
  respond(h.requests[0], core('7.3.0'));
  h.wake('pageshow');
  assert.deepEqual(h.runs(), ['7.2.1']);
  const next = runLoader(h.storage);
  assert.deepEqual(next.runs(), ['7.3.0']);
  assert.equal(next.requests.length, 0);
});

const setup = 'Configure RDT and exclusions';
function configure(h, answers, approve = true) {
  let confirmation;
  h.context.window.prompt = () => answers.shift() ?? null;
  h.context.window.confirm = message => {
    confirmation = message;
    return approve;
  };
  h.menus.get(setup)();
  return confirmation;
}

test('both existing identities use matching native release URLs and equivalent loader logic', () => {
  assert.equal(compat, require('../scripts/compat-loader.cjs')(loaderSource));
  const published = readFile('loader-version.txt').trim();
  assert.match(published, /^\d+\.\d+\.\d+$/);
  for (const [source, suffix, name, namespace] of [
    [loaderSource, '', 'Real-Debrid OAuth + JDownloader', 'https://tampermonkey.net/'],
    [compat, '.example', 'Real-Debrid OAuth + JDownloader Loader', 'local.real-debrid.jdownloader.loader']
  ]) {
    const header = source.slice(0, source.indexOf('// ==/UserScript=='));
    const fields = Map.groupBy(header.matchAll(/^\/\/ @(\w+)[ \t]+(.+)$/gm), match => match[1]);
    const values = key => (fields.get(key) ?? []).map(match => match[2].trim());
    const url = 'https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader' + suffix + '.user.js';
    assert.deepEqual(values('name'), [name]);
    assert.deepEqual(values('namespace'), [namespace]);
    assert.deepEqual(values('version'), [published]);
    assert.deepEqual(values('updateURL'), [url]);
    assert.deepEqual(values('downloadURL'), [url]);
    assert.deepEqual(values('connect'), ['api.github.com', 'api.real-debrid.com']);
    assert.deepEqual(values('match'), ['*://*/*']);
    assert.match(source, /^\/\/ @noframes$/m);
    assert.doesNotMatch(source, /@require|@updateURL\s+none|(?:rdtBase|jdownloaderEndpoint):\s*['"]https?:\/\/(?!disabled\.invalid\/)/);
    const exclusions = new Set(values('exclude'));
    for (const d of ['mdblist.com','imdb.com','soundcloud.com','mediafire.com','google.com','real-debrid.com',
      'icloud.com','apple.com','cnn.com','facebook.com','instagram.com','x.com','threads.net','chatgpt.com','youtube.com']) {
      for (const pattern of ['*://' + d + '/*', '*://*.' + d + '/*']) assert.ok(exclusions.has(pattern));
    }
  }
});

test('unconfigured or invalid profiles leave cached code, OAuth and network idle', () => {
  for (const value of [null, false, {}, [], 'text', { ...configuredProfile, authorizedHost:'*' },
    { ...configuredProfile, authorizedHost:'invalid' }, { ...configuredProfile, excludedDomains:'oops' },
    { ...configuredProfile, excludedDomains:[null] }, { ...configuredProfile, excludedDomains:['a..b'] },
    { ...configuredProfile, rdtBase:'https://user:pass@rdt.invalid/add' }]) {
    const data = { [PROFILE]:value, [STORAGE.source]:core(), rdOauthAccessToken:'fixture' };
    const h = runLoader(data, { configured:false });
    assert.deepEqual([...h.menus.keys()], [setup]);
    assert.equal(h.context.RD_JD_CONFIG, undefined);
    assert.deepEqual(Object.fromEntries(h.storage), data);
    assert.deepEqual(h.runs(), []);
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.alerts, []);
  }
});

test('explicit configuration survives replacement and normalizes domain boundaries before any work', () => {
  const h = runLoader({}, {configured:false});
  const confirmation = configure(h, ['https://RDT.invalid:8181/base/', ' .EXAMPLE.com.,example.com ']);
  assert.match(confirmation, /rdt\.invalid:8181\/base\//);
  assert.deepEqual(structuredClone(h.storage.get(PROFILE)), configuredProfile);
  assert.equal(h.storage.size, 1);
  assert.equal(h.requests.length, 0);
  for (const hostname of ['EXAMPLE.com.', 'deep.a.example.com']) {
    const tab = runLoader(h.storage, { configured:false, hostname });
    assert.equal(tab.menus.size, 0);
    assert.equal(tab.requests.length, 0);
    assert.equal(tab.context.RD_JD_CONFIG, undefined);
  }
  const script = loaderSource.replace(/^(\/\/ @version[ \t]+\d+\.\d+\.)(\d+)$/m,
    (_, prefix, patch) => prefix + (Number(patch) + 1));
  assert.notEqual(script, loaderSource);
  const updated = runLoader(h.storage, {configured:false, hostname:'notexample.com', script});
  assertRequest(updated.requests[0]);
  respond(updated.requests[0], core());
  assert.equal(updated.context.RD_JD_CONFIG.rdtBase, configuredProfile.rdtBase);
  assert.ok(Object.isFrozen(updated.context.RD_JD_CONFIG.excludedDomains));
  const requests = JSON.stringify(updated.requests);
  assert.ok(!requests.includes('rdt.invalid'));
  assert.ok(!requests.includes('example.com'));
});

test('cancellation, refusal, invalid endpoints and invalid exclusions never partially write settings', () => {
  const h = runLoader({[PROFILE]:configuredProfile,[STORAGE.lastAttempt]:NOW});
  const url = 'http://localhost:9000';
  for (const bad of ['javascript:alert(1)', 'file:///path','https://user:pass@rdt.invalid/add',
    'https://rdt.invalid/add?token=x', 'https://rdt.invalid/add#', 'https://rdt.invalid/flash/add', 'https://*.invalid/add',
    'https://test.api.github.com/add', 'https://%61.invalid/add',
    'https://api.real-debrid.com/add','https://api.github.com/add','https://rdt.invalid/Api/Torrents/UploadDdlLinks']) {
    configure(h,[bad,'']);
    assert.equal(h.storage.get(PROFILE),configuredProfile);
  }
  for (const answers of [[null],[url,null],[url,'*.invalid'],[url,'a,,b'],[url,'http://domain.invalid'],[url,'-bad.invalid']]) {
    configure(h,answers);
    assert.equal(h.storage.get(PROFILE),configuredProfile);
  }
  configure(h,[url,''],false);
  assert.equal(h.storage.get(PROFILE),configuredProfile);
  configure(h,[url,'']);
  assert.equal(h.storage.get(PROFILE).authorizedHost,'localhost');
  assert.deepEqual(Array.from(h.storage.get(PROFILE).excludedDomains),[]);
  assert.equal(h.requests.length,0);
});

test('in-place migration keeps the offline core, OAuth, settings, history and update metadata', () => {
  const values = {
    rdOauthAccessToken:'synthetic-access', rdOauthRefreshToken:'synthetic-refresh', rdOauthClientId:'id',
    rdOauthClientSecret:'synthetic-secret', rdOauthAccessTokenExpiresAt:NOW+HOUR, rdOauthSessionGeneration:'generation',
    'rdJd.recent.v1':{fixture:true}, 'rdJd.display.site.invalid':'compact',
    [STORAGE.source]:core('7.7.0'),
    [STORAGE.lastAttempt]:NOW,[STORAGE.etag]:'cached',[STORAGE.status]:{available:'7.7.0',lastSuccess:NOW}
  };
  const h = runLoader({
    ...values,
    'rdJdLoader.sharedCore.started.v1':'7.7.0',
    'rdJdLoader.sharedCore.backup.v1':'retired',
    [STORAGE.status]:{...values[STORAGE.status], failedVersion:'7.7.1'}
  }, {configured:false});
  configure(h,[configuredProfile.rdtBase,'example.com']);
  const after = runLoader(h.storage,{configured:false});
  assert.deepEqual(after.runs(),['7.7.0']);
  assert.deepEqual(after.requests,[]);
  assert.deepEqual(structuredClone(Object.fromEntries(after.storage)), { ...values, [PROFILE]:configuredProfile });
  assert.doesNotMatch(JSON.stringify(h.alerts),/synthetic-|rdt\.invalid/);
});

test('cached builds cannot accidentally redirect RDT, pass OAuth to RDT or submit to stale destinations', () => {
  const src = core() + '\nglobalThis.send = GM_xmlhttpRequest;';
  const h = runLoader({[PROFILE]:configuredProfile,[STORAGE.lastAttempt]:NOW,[STORAGE.source]:src});
  let blocked = 0;
  const submit = (url,headers={}) => h.context.send({method:'POST',url,headers,onerror(){blocked++;}});
  const url = configuredProfile.rdtBase + 'Api/Torrents/UploadDdlLinks';
  submit(url);
  assert.equal(h.requests[0].redirect,'error');
  submit('https://other.rdt.invalid/flash/add');
  submit(url + '/different');
  submit(url, {authorization:'Bearer fixture'});
  submit('https://api.real-debrid.com.evil.invalid/');
  h.storage.set(PROFILE,{...configuredProfile,authorizedHost:'another.invalid'});
  submit(url);
  h.storage.set(PROFILE,{...configuredProfile,excludedDomains:['page.invalid']});
  submit(url);
  assert.equal(blocked,6);
  assert.equal(h.requests.length,1);
  const discovery = { method:'GET', url:'https://api.real-debrid.com/rest/1.0/hosts/domains', onerror(){ blocked++; } };
  h.context.send(discovery);
  assert.equal(blocked, 7);
  assert.equal(h.requests.length, 1);
  h.storage.set(PROFILE, configuredProfile);
  h.context.send(discovery);
  assert.equal(h.requests.length, 2);
});

const excludedProfile = { ...configuredProfile, excludedDomains: ['page.invalid'] };
const movedProfile = { ...configuredProfile, authorizedHost: 'new.invalid', rdtBase: 'https://new.invalid/add/' };

test('loader checks only the public version file and cannot forward profile data or run a response', async () => {
  const h = runLoader({ [PROFILE]: configuredProfile, [STORAGE.source]: core(), [STORAGE.lastAttempt]: NOW,
    rdOauthAccessToken: 'synthetic-token' });
  const check = h.context.RD_JD_LOADER.fetchLoaderVersion;
  const url = SHARED_SCRIPT_URL.replace('real-debrid-jdownloader.user.js', 'loader-version.txt');
  const before = new Map(h.storage);
  const result = check({ url: configuredProfile.rdtBase, headers: { Authorization: 'synthetic-token' } });
  const [req] = h.requests;
  assert.equal(req.url, url);
  assert.equal(req.method, 'GET');
  assert.equal(req.redirect, 'error');
  assert.equal(req.anonymous, true);
  assert.equal(req.nocache, true);
  assert.equal(req.headers.Accept, 'application/vnd.github.raw+json');
  assert.doesNotMatch(JSON.stringify(req), /rdt\.invalid|page\.invalid|synthetic-token|Authorization/);
  respond(req, '1.3.10\n');
  assert.equal(await result, '1.3.10');
  for (const response of [
    { status: 404 }, { finalUrl: 'https://other.example/' }, { responseText: 'globalThis.runs.push(1)' },
    { responseText: '1.3.10\n2.0.0' }, { responseText: ' '.repeat(5000) + '1.3.10' }, { responseText: '1.03.10' }
  ]) {
    const promise = check();
    h.requests.at(-1).onload({status:200, responseText:'1.3.10', ...response});
    assert.equal(await promise, null);
  }
  const pending = check();
  h.storage.set(PROFILE, excludedProfile);
  respond(h.requests.at(-1), '1.3.11');
  assert.equal(await pending, null);
  const count = h.requests.length;
  assert.equal(await check(), null);
  assert.equal(h.requests.length, count);
  h.storage.set(PROFILE, configuredProfile);
  assert.deepEqual(h.storage, before);
  assert.deepEqual(h.runs(), ['7.2.1']);
});

test('a stalled version lookup ends even if the request ignores the browser timeout', async () => {
  const h = runLoader({ [STORAGE.source]: core(), [STORAGE.lastAttempt]: NOW });
  let expire, aborted = false;
  h.context.window.setTimeout = (fn, ms) => { assert.equal(ms, 15000); expire = fn; };
  h.context.GM_xmlhttpRequest = req => {
    h.requests.push(req);
    return { abort() { aborted = true; } };
  };
  const result = h.context.RD_JD_LOADER.fetchLoaderVersion();
  expire();
  assert.equal(aborted, true);
  respond(h.requests[0], '2.0.0');
  assert.equal(await result, null);
});

test('live profile blocks all new API calls and old core menus even without a storage event', () => {
  const source = core() + `
    globalThis.send = GM_xmlhttpRequest;
    GM_registerMenuCommand('fixture', () => { globalThis.used = true; });`;
  const h = runLoader({ [PROFILE]: configuredProfile, [STORAGE.lastAttempt]: NOW, [STORAGE.source]: source },
    { configured: false, hostname: 'child.page.invalid.' });
  let rejected = 0;
  const send = url => h.context.send({ method: 'POST', url, onerror() { rejected++; } });
  for (const value of [excludedProfile, null, { ...configuredProfile, authorizedHost: '*' }]) {
    h.storage.set(PROFILE, value);
    h.menus.get('fixture')();
    h.checkManually();
    send('https://api.real-debrid.com/oauth/v2/token');
    send('https://api.real-debrid.com/rest/1.0/unrestrict/link');
    send(configuredProfile.rdtBase + 'Api/Torrents/UploadDdlLinks');
  }
  assert.equal(h.context.used, undefined);
  assert.equal(h.requests.length, 0);
  assert.equal(rejected, 9);
  h.storage.set(PROFILE, movedProfile);
  send(configuredProfile.rdtBase + 'Api/Torrents/UploadDdlLinks');
  send(movedProfile.rdtBase + 'Api/Torrents/UploadDdlLinks');
  send('https://api.real-debrid.com/rest/1.0/unrestrict/link');
  assert.equal(rejected, 11);
  assert.equal(h.requests.length, 1);
  assert.equal(new URL(h.requests[0].url).hostname, 'api.real-debrid.com');
});

test('exclusion during the lease delay cancels the check without advancing the retry clock', () => {
  const timers = [];
  const h = runLoader({ [PROFILE]: configuredProfile }, { timers });
  h.storage.set(PROFILE, excludedProfile);
  timers.shift()();
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.has(STORAGE.lastAttempt), false);
  assert.equal(h.storage.has(STORAGE.lease), false);
  assertRequest(runLoader(h.storage, { hostname: 'other.invalid' }).requests[0]);
});

test('a cold response can populate the shared cache but cannot start a core on an excluded or unconfigured page', () => {
  const listeners = [];
  const owner = runLoader({ [PROFILE]: configuredProfile }, { listeners });
  const peer = runLoader(owner.storage, { listeners, hostname: 'other.invalid' });
  owner.storage.set(PROFILE, excludedProfile);
  respond(owner.requests[0], core());
  assert.deepEqual(owner.runs(), []);
  assert.deepEqual(peer.runs(), ['7.2.1']);
  assert.equal(owner.storage.has(STORAGE.lease), false);
  const cold = runLoader({ [PROFILE]: configuredProfile });
  cold.storage.set(PROFILE, null);
  respond(cold.requests[0], core('7.4.1'));
  assert.deepEqual(cold.runs(), []);
});

test('initial download and waiting peers use the last approved profile at execution', () => {
  const listeners = [];
  const a = runLoader({ [PROFILE]: configuredProfile }, { listeners });
  const b = runLoader(a.storage, { listeners });
  const c = runLoader(a.storage, { listeners, hostname: 'example.com' });
  a.storage.set(PROFILE, movedProfile);
  respond(a.requests[0], core());
  for (const h of [a, b]) {
    assert.deepEqual(h.runs(), ['7.2.1']);
    assert.equal(h.context.runs[0].config.rdtBase, movedProfile.rdtBase);
  }
  assert.deepEqual(c.runs(), [], 'an initially excluded page never opts itself in');
});

test('cold waiters recheck the current profile on status and recover a missed startup once on return', () => {
  for (const event of ['focus', 'pageshow', 'visibilitychange']) {
    const listeners = [];
    const owner = runLoader({ [PROFILE]: configuredProfile }, { listeners, hostname: 'other.invalid' });
    const waiting = runLoader(owner.storage, { listeners });
    owner.storage.set(PROFILE, excludedProfile);
    respond(owner.requests[0], core());
    assert.deepEqual(waiting.runs(), []);
    owner.storage.set(PROFILE, movedProfile);
    waiting.context.window.document.hidden = true;
    waiting.wake('visibilitychange');
    assert.deepEqual(waiting.runs(), []);
    waiting.context.window.document.hidden = false;
    waiting.wake(event);
    waiting.wake('pageshow');
    assert.deepEqual(waiting.runs(), ['7.2.1']);
    assert.equal(waiting.context.runs[0].config.rdtBase, movedProfile.rdtBase);
    assert.equal(waiting.requests.length, 0);
  }
});

test('an older open configuration dialog cannot undo a newer exclusion', () => {
  const h = runLoader({ [PROFILE]: configuredProfile, [STORAGE.lastAttempt]: NOW });
  h.context.window.prompt = (_text, initial) => initial;
  h.context.window.confirm = () => { h.storage.set(PROFILE, excludedProfile); return true; };
  h.menus.get(setup)();
  assert.equal(h.storage.get(PROFILE), excludedProfile);
  assert.match(h.alerts.at(-1), /changed/i);
});

test('live startup recovers a missed cache fill once for both identities without a value listener', () => {
  for (const script of [loaderSource, compat]) {
    const h = runLoader({ [PROFILE]: configuredProfile, [STORAGE.lastAttempt]: NOW }, { script, withoutListener: true });
    h.storage.set(STORAGE.source, core());
    h.storage.set(PROFILE, excludedProfile);
    h.wake('pageshow');
    assert.deepEqual(h.runs(), []);
    h.storage.set(PROFILE, movedProfile);
    h.wake('focus');
    h.wake('pageshow');
    assert.deepEqual(h.runs(), ['7.2.1']);
    assert.equal(h.context.runs[0].config.rdtBase, movedProfile.rdtBase);
    assert.equal(h.requests.length, 0);
  }
});

test('a throwing core is removed once and an identical automatic download cannot re-arm it', () => {
  const failed = core() + '\nthrow Error("partial");';
  const h = runLoader({ [STORAGE.source]: failed, [STORAGE.etag]: '"bad"', [STORAGE.lastAttempt]: NOW });
  assert.deepEqual(h.runs(), ['7.2.1']);
  for (const key of [STORAGE.source, STORAGE.etag]) assert.equal(h.storage.has(key), false);
  assert.equal(h.storage.get(STORAGE.status).available, '');
  assert.equal(h.requests.length, 0);
  const fresh = runLoader(h.storage, {time:NOW + FIVE_MINUTES});
  assert.deepEqual(fresh.runs(), []);
  assertRequest(fresh.requests[0]);
  respond(fresh.requests[0], failed);
  fresh.wake('focus');
  assert.deepEqual(fresh.runs(), []);
  assert.equal(h.storage.has(STORAGE.source), false);
  const next = runLoader(h.storage, {time:NOW + FIVE_MINUTES * 2});
  respond(next.requests[0], core());
  assert.deepEqual(next.runs(), ['7.2.1'], 'changed bytes recover even with the same version');
  assert.equal(h.storage.get(STORAGE.status).blockedBuild, undefined);
});

test('cold startup failure requires explicit consent to retry the same build manually', () => {
  const failed = core() + '\nthrow Error("partial");';
  const h = runLoader();
  respond(h.requests[0], failed);
  assert.equal(h.storage.has(STORAGE.source), false);
  for (const allow of [false, true]) {
    h.context.window.confirm = () => allow;
    h.checkManually();
    respond(h.requests.at(-1), failed);
    assert.equal(h.storage.has(STORAGE.source), allow);
    assert.deepEqual(h.runs(), ['7.2.1']);
  }
});

test('startup failure cannot discard a replacement installed during execution', () => {
  const replacement = core('8.0.1');
  const failed = core() + '\nGM_setValue(' + JSON.stringify(STORAGE.source) + ',' +
    JSON.stringify(replacement) + '); throw Error("partial");';
  const h = runLoader({[STORAGE.source]:failed, [STORAGE.lastAttempt]:NOW});
  assert.equal(h.storage.get(STORAGE.source), replacement);
  assert.deepEqual(runLoader(h.storage).runs(), ['8.0.1']);
});


test('local-only profiles keep exclusions, require no host and block all remote jobs', () => {
  const h = runLoader({}, { configured: false });
  configure(h, ['', 'example.com']);
  assert.deepEqual(structuredClone(h.storage.get(PROFILE)), { rdtBase: '', authorizedHost: '', excludedDomains: ['example.com'] });
  h.storage.set(STORAGE.source, core() + '\nglobalThis.send = GM_xmlhttpRequest;');
  h.storage.set(STORAGE.lastAttempt, NOW);
  const tab = runLoader(h.storage);
  assert.equal(tab.context.RD_JD_LOADER.canSendToRDT(), false);
  tab.context.send({ method: 'POST', url: 'https://rdt.invalid/Api/Torrents/UploadDdlLinks' });
  assert.equal(tab.requests.length, 0);
  assert.deepEqual(runLoader(h.storage, { hostname: 'sub.example.com' }).runs(), []);
});

test('cached 7.x can still run locally during migration but cannot send to the retired destination', () => {
  const legacy = { jdownloaderEndpoint: 'https://old.invalid/flash/add', authorizedHost: 'old.invalid', excludedDomains: ['example.com'] };
  const src = core('7.7.9') + `
    const loaderConfig = globalThis.RD_JD_CONFIG;
    globalThis.legacyUrl = new URL(loaderConfig.jdownloaderEndpoint);
    globalThis.send = GM_xmlhttpRequest;`;
  const h = runLoader({ [PROFILE]: legacy, [STORAGE.source]: src, [STORAGE.lastAttempt]: NOW });
  assert.equal(h.context.legacyUrl.hostname, 'disabled.invalid');
  assert.equal(h.context.RD_JD_LOADER.canSendToJD(), false);
  h.context.send({ method: 'POST', url: legacy.jdownloaderEndpoint });
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.get(PROFILE), legacy);
  configure(h, ['https://rdt.invalid:8181/base', 'example.com']);
  assert.deepEqual(structuredClone(h.storage.get(PROFILE)), configuredProfile);
  assert.equal(h.context.RD_JD_LOADER.canSendToRDT(), false);
  assert.equal(runLoader(h.storage).context.RD_JD_LOADER.canSendToRDT(), true);
});

test('RDT transport permits exactly one read and one write route and rejects injected headers', () => {
  const h = runLoader({ [STORAGE.source]: core() + '\nglobalThis.send = GM_xmlhttpRequest;', [STORAGE.lastAttempt]: NOW });
  const send = (method, route, headers) => h.context.send({method, url: configuredProfile.rdtBase + route, headers});
  const read = 'Api/Settings/Version', write = 'Api/Torrents/UploadDdlLinks';
  send('POST', read);
  send('GET', write);
  send('GET', 'Api/Settings');
  send('POST', 'Api/Authentication/Login');
  send('POST', write + '?secret');
  send('POST', write, { Cookie: 'private' });
  send('POST', write, { Authorization: 'private' });
  assert.equal(h.requests.length, 0);
  send('GET', read);
  send('POST', write);
  assert.equal(h.requests.length, 2);
  assert.ok(h.requests.every(r => r.redirect === 'error'));
});

test('Review: slow manual retry confirmation never silently loses the request', () => {
  const h = runLoader();
  const failed = core() + '\nthrow Error("partial");';
  respond(h.requests[0], failed);
  const alerts = h.alerts.length;
  h.context.window.confirm = () => { h.advance(21000); return true; };
  h.checkManually();
  respond(h.requests.at(-1), failed);
  assert.equal(h.storage.has(STORAGE.source), false);
  assert.equal(h.alerts.length, alerts + 1);
  assert.match(h.alerts.at(-1), /expired.*check for updates again/i);
});
