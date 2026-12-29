'use strict';

const jobResponse = JSON.stringify({torrentId: '84e5f228-4e67-45cd-befb-0e95dbc342c6'});
const versionResponse = JSON.stringify({version: '2.0.147.0'});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const projectRoot = path.resolve(__dirname, '..');
const corePath = path.join(projectRoot, 'real-debrid-jdownloader.user.js');
const coreSource = fs.readFileSync(corePath, 'utf8');

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

async function settle() {
  await tick();
  await tick();
}

// Plain wrappers deliberately have no relationship to the constructors in the VM.
function createElementWrapper(tagName = 'div') {
  return {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    children: [],
    isConnected: true,
    scanCount: 0,
    attributes: new Map(),
    dataset: {},
    style: {},
    listeners: new Map(),
    parentNode: null,
    previousSibling: null,
    nextSibling: null,
    setConnected(connected) {
      this.isConnected = connected;
      this.children.forEach(child => child.setConnected(connected));
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    },
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'href') this.href = String(value);
    },
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === 'href') this.href = '';
    },
    matches(selector) {
      if (selector === 'a') return this.tagName === 'A';
      if (selector.startsWith('a[href]')) return this.tagName === 'A' && this.attributes.has('href');
      if (selector === '[data-rd-jd-controls]') return this.dataset.rdJdControls !== undefined;
      return false;
    },
    querySelectorAll(selector) {
      this.scanCount += 1;
      const collect = element => element.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []),
        ...collect(child)
      ]);
      return collect(this);
    },
    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    },
    append(...children) {
      for (const child of children) {
        child.remove();
        child.parentNode = this;
        child.previousSibling = this.children.at(-1) || null;
        if (child.previousSibling) child.previousSibling.nextSibling = child;
        child.setConnected(this.isConnected);
        this.children.push(child);
      }
    },
    replaceChildren(...children) {
      [...this.children].forEach(child => child.remove());
      this.append(...children);
    },
    focus() {},
    after(node) {
      node.remove();
      node.parentNode = this.parentNode;
      if (this.parentNode) {
        const siblings = this.parentNode.children;
        siblings.splice(siblings.indexOf(this) + 1, 0, node);
      }
      node.nextSibling = this.nextSibling;
      if (node.nextSibling) node.nextSibling.previousSibling = node;
      this.nextSibling = node;
      node.previousSibling = this;
      node.setConnected(this.isConnected);
    },
    remove() {
      if (this.parentNode) {
        const siblings = this.parentNode.children;
        siblings.splice(siblings.indexOf(this), 1);
      }
      if (this.previousSibling) this.previousSibling.nextSibling = this.nextSibling;
      if (this.nextSibling) this.nextSibling.previousSibling = this.previousSibling;
      this.parentNode = this.previousSibling = this.nextSibling = null;
      this.setConnected(false);
    }
  };
}

function createAnchorWrapper(href) {
  const anchor = createElementWrapper('a');
  anchor.href = '';
  if (href !== undefined) anchor.setAttribute('href', href);
  return anchor;
}

function assertControls(link) {
  const container = link.nextSibling;
  assert.ok(container, 'supported anchor should have controls');
  assert.equal(container.tagName, 'SPAN');
  assert.equal(container.dataset.rdJdControls, 'true');
  assert.equal(container.children.length, 2);
  assert.match(container.children[0].attributes.get('aria-label'), /Real-Debrid|unlocked files/);
  assert.match(container.children[1].attributes.get('aria-label'), /RDT/);
  for (const button of container.children) {
    assert.equal(button.type, 'button');
    assert.equal(typeof button.listeners.get('click'), 'function');
  }
  return container;
}

// Simulate Tampermonkey's per-instance listeners, including queued remote events.
const storageEvents = new WeakMap();
function sharedEvents(storage) {
  if (!storageEvents.has(storage)) {
    storageEvents.set(storage, {
      listeners: [], pending: [], paused: false,
      flush(reverse = false) {
        const pending = this.pending.splice(0);
        if (reverse) pending.reverse();
        pending.forEach(deliver => deliver());
      }
    });
  }
  return storageEvents.get(storage);
}

function storedHosts(harness) {
  return harness.storage.get('rdSupportedHostsStateV1')?.hosts || harness.storage.get('rdHosts');
}

function storedHostsUpdated(harness) {
  return harness.storage.get('rdSupportedHostsStateV1')?.updatedAt ?? harness.storage.get('rdHostsUpdated');
}

function hostCacheWrites(harness) {
  return harness.storageWrites.filter(({ key, value }) => key === 'rdSupportedHostsStateV1'
    && value.accepted && value.accepted.clock === value.requested.clock && value.accepted.id === value.requested.id);
}

function createHarness(options = {}) {
  const now = Date.now();
  const storage = options.sharedStorage || new Map(Object.entries({
    rdHosts: ['files.example'],
    rdHostsUpdated: now,
    ...options.storage
  }));
  const events = sharedEvents(storage);
  const instance = {};
  const storageView = options.isolatedStorageView ? new Map(storage) : storage;
  const menuCommands = new Map();
  const alerts = [];
  const confirmations = [];
  const requests = [];
  const popups = [];
  const observations = [];
  const logs = [];
  const storageWrites = [];

  class FakeElement {
    constructor(tagName) {
      Object.assign(this, createElementWrapper(tagName));
    }
  }

  class FakeAnchor extends FakeElement {
    constructor() {
      super('a');
      this.href = '';
    }
  }

  const document = {
    body: new FakeElement(),
    links: options.links || [],
    scanCount: 0,
    createElement(tagName) {
      return tagName === 'a' ? new FakeAnchor() : new FakeElement(tagName);
    },
    querySelectorAll() {
      this.scanCount += 1;
      return this.links;
    }
  };
  const pageUrl = new URL('https://page.example/downloads');
  const window = {
    open() {
      const popup = {
        document: { ...document, body: new FakeElement() },
        location: { href: '' },
        close() { this.closed = true; }
      };
      popups.push(popup);
      return popup;
    },
    alert: message => alerts.push(String(message)),
    confirm: message => {
      confirmations.push(String(message));
      return options.confirmResult !== false;
    },
    clearTimeout,
    setTimeout: options.setTimeout || (options.immediateTimers ? callback => setImmediate(callback) : setTimeout)
  };
  window.self = window;
  window.top = window;

  const context = {
    URL,
    URLSearchParams,
    ...(options.now === undefined ? {} : { Date: class extends Date { static now() { return options.now; } } }),
    ...(options.random === undefined ? {} : { Math: Object.assign(Object.create(Math), { random: () => options.random }) }),
    window,
    document,
    location: { href: pageUrl.href, hostname: pageUrl.hostname },
    Element: FakeElement,
    HTMLAnchorElement: FakeAnchor,
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
      }

      observe(target) {
        observations.push({ target, callback: this.callback });
      }
    },
    console: Object.fromEntries(['error', 'info', 'warn'].map(level => [level, (...args) => logs.push(args.map(String))])),
    RD_JD_CONFIG: {
      rdtBase: 'https://rdt.example.com/',
      excludedDomains: []
    },
    GM_getValue(key, defaultValue) {
      return storageView.has(key) ? storageView.get(key) : defaultValue;
    },
    GM_setValue(key, value) {
      storageWrites.push({ key, value });
      const previous = storage.get(key);
      storage.set(key, value);
      if (storageView !== storage) storageView.set(key, value);
      for (const listener of events.listeners.filter(listener => listener.key === key)) {
        const next = structuredClone(value);
        const old = structuredClone(previous);
        const deliver = () => {
          if (listener.view !== storage && listener.instance !== instance) listener.view.set(key, next);
          listener.callback(key, old, next, listener.instance !== instance);
        };
        if (events.paused) events.pending.push(deliver);
        else setImmediate(deliver);
      }
    },
    GM_deleteValue(key) {
      storage.delete(key);
    },
    ...(options.withoutValueListener ? {} : {
      GM_addValueChangeListener(key, callback) {
        events.listeners.push({ key, callback, instance, view: storageView });
      }
    }),
    GM_registerMenuCommand(label, callback) {
      menuCommands.set(label, callback);
    },
    GM_xmlhttpRequest(request) {
      requests.push(request);
      options.requestHandler?.(request);
    }
  };

  vm.runInNewContext(coreSource, context, { filename: corePath });
  return {
    FakeElement,
    FakeAnchor,
    alerts,
    confirmations,
    document,
    menuCommands,
    logs,
    observations,
    popups,
    requests,
    storage,
    storageWrites,
    storageView,
    events
  };
}

function oauthSession(accessTokenIsCurrent = false) {
  return {
    rdOauthClientId: 'saved-client-id',
    rdOauthClientSecret: 'saved-client-secret',
    rdOauthAccessToken: 'saved-access-token',
    rdOauthRefreshToken: 'saved-refresh-token',
    rdOauthAccessTokenExpiresAt: Date.now() + (accessTokenIsCurrent ? 3_600_000 : -1000)
  };
}

function respondJson(request, status, body) {
  request.onload({ status, responseText: JSON.stringify(body) });
}

const supportedHostFailures = [
  ['network error', request => request.onerror(), /Network error/],
  ['timeout', request => request.ontimeout(), /did not respond in time/],
  ['HTTP 503', request => respondJson(request, 503, { error: 'Service unavailable' }), /Service unavailable/],
  ['invalid JSON', request => request.onload({ status: 200, responseText: '{' }), /invalid response/],
  ['empty host list', request => respondJson(request, 200, []), /empty supported-host list/]
];

test('overlapping startup discovery and manual refresh keep the latest requested hosts', async t => {
  for (const withCache of [false, true]) {
    for (const manualFirst of [false, true]) {
      await t.test(`${withCache ? 'stale cache' : 'no cache'}, ${manualFirst ? 'manual' : 'startup'} responds first`, async () => {
        const oldLink = createAnchorWrapper('https://old.example/file');
        const newLink = createAnchorWrapper('https://new.example/file');
        const h = createHarness({
          storage: { rdHosts: withCache ? ['cached.example'] : [], rdHostsUpdated: 0 },
          links: [oldLink, newLink]
        });
        assert.equal(h.requests.length, 1);
        const manual = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
        assert.equal(h.requests.length, 2);
        h.requests.forEach(request => assert.equal(request.url, 'https://api.real-debrid.com/rest/1.0/hosts/domains'));

        const startupResponse = () => respondJson(h.requests[0], 200, ['old.example']);
        const manualResponse = () => respondJson(h.requests[1], 200, ['new.example']);
        (manualFirst ? manualResponse : startupResponse)();
        await settle();
        if (!manualFirst) {
          assert.equal(hostCacheWrites(h).length, 0, 'superseded startup must not publish while manual refresh is pending');
          assert.equal(oldLink.nextSibling, null);
          assert.deepEqual(h.alerts, []);
        }
        (manualFirst ? startupResponse : manualResponse)();
        await manual;
        await settle();

        assert.deepEqual(Array.from(storedHosts(h)), ['new.example']);
        assert.equal(hostCacheWrites(h).length, 1, 'only the authoritative response publishes an atomic cache snapshot');
        assert.ok(storedHostsUpdated(h) > 0);
        assert.equal(oldLink.nextSibling, null);
        assertControls(newLink);
        assert.deepEqual(h.alerts, ['The supported-host list was refreshed.']);
        assert.equal(h.observations.length, 1);
        assert.equal(h.requests.length, 2);
      });
    }
  }
});

test('consecutive manual supported-host refreshes reconcile controls using only the newest response', async t => {
  for (const newestFirst of [false, true]) {
    await t.test(newestFirst ? 'newest responds first' : 'oldest responds first', async () => {
      const savedSession = oauthSession(true);
      const removed = createAnchorWrapper('https://files.example/existing');
      const retained = createAnchorWrapper('https://keep.example/existing');
      const added = createAnchorWrapper('https://new.example/existing');
      const obsolete = createAnchorWrapper('https://old.example/existing');
      const timers = [];
      const h = createHarness({
        storage: { ...savedSession, rdHosts: ['files.example', 'keep.example'] },
        links: [removed, retained, added, obsolete],
        setTimeout(callback, milliseconds) { timers.push({ callback, milliseconds }); }
      });
      await settle();
      const removedControls = assertControls(removed);
      const retainedControls = assertControls(retained);
      const refresh = h.menuCommands.get('Refresh Real-Debrid supported hosts');
      const first = refresh();
      const second = refresh();
      assert.equal(h.requests.length, 2);
      const oldResponse = () => respondJson(h.requests[0], 200, ['old.example']);
      const newResponse = () => respondJson(h.requests[1], 200, ['new.example', 'keep.example']);
      (newestFirst ? newResponse : oldResponse)();
      await settle();
      if (!newestFirst) {
        assert.deepEqual(h.alerts, [], 'an ignored success must not claim that hosts were refreshed');
        assert.equal(hostCacheWrites(h).length, 0);
        assert.equal(removed.nextSibling, removedControls);
      }
      (newestFirst ? oldResponse : newResponse)();
      await Promise.all([first, second]);
      const addedControls = assertControls(added);
      assert.equal(removed.nextSibling, null);
      assert.equal(removedControls.isConnected, false);
      assert.equal(obsolete.nextSibling, null);
      assert.equal(retained.nextSibling, retainedControls);
      assert.deepEqual(Array.from(storedHosts(h)), ['new.example', 'keep.example']);
      assert.equal(hostCacheWrites(h).length, 1);
      assert.deepEqual(h.alerts, ['The supported-host list was refreshed.']);

      // A later independent refresh still works after both overlapping calls settle.
      const third = refresh();
      assert.equal(h.requests.length, 3);
      respondJson(h.requests[2], 200, ['new.example', 'keep.example']);
      await third;
      assert.equal(added.nextSibling, addedControls, 'unchanged controls must be reused');
      assert.equal(retained.nextSibling, retainedControls);
      assert.equal(hostCacheWrites(h).length, 2);

      const newDynamic = createAnchorWrapper('https://new.example/dynamic');
      const oldDynamic = createAnchorWrapper('https://files.example/dynamic');
      h.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [newDynamic, oldDynamic] }]);
      assert.equal(timers.length, 1);
      assert.equal(timers[0].milliseconds, 150);
      timers.shift().callback();
      assertControls(newDynamic);
      assert.equal(oldDynamic.nextSibling, null);
      oldDynamic.setAttribute('href', 'https://new.example/changed');
      h.observations[0].callback([{ type: 'attributes', attributeName: 'href', target: oldDynamic }]);
      assertControls(oldDynamic);
      assert.equal(h.observations.length, 1);
      assert.equal(timers.length, 0, 'host discovery must not install a polling timer');
      for (const [key, value] of Object.entries(savedSession)) assert.equal(h.storage.get(key), value, key);
    });
  }
});

test('superseded supported-host failures cannot disturb a newer successful manual refresh', async t => {
  for (const automatic of [true, false]) {
    for (const [name, fail] of supportedHostFailures) {
      await t.test(`${automatic ? 'startup' : 'manual'} ${name}`, async () => {
        const link = createAnchorWrapper('https://new.example/file');
        const h = createHarness({
          storage: { rdHosts: ['cached.example'], rdHostsUpdated: automatic ? 0 : Date.now() },
          links: [link]
        });
        await settle();
        const refresh = h.menuCommands.get('Refresh Real-Debrid supported hosts');
        const stale = automatic ? null : refresh();
        const current = refresh();
        assert.equal(h.requests.length, 2);
        respondJson(h.requests[1], 200, ['new.example']);
        await current;
        const hosts = storedHosts(h);
        const updated = storedHostsUpdated(h);
        const controls = assertControls(link);
        fail(h.requests[0]);
        await stale;
        await settle();
        assert.equal(storedHosts(h), hosts);
        assert.equal(storedHostsUpdated(h), updated);
        assert.equal(hostCacheWrites(h).length, 1);
        assert.equal(link.nextSibling, controls);
        assert.deepEqual(h.alerts, ['The supported-host list was refreshed.']);
        assert.deepEqual(h.logs, [], 'obsolete failures should not report a current discovery outage');
        assert.equal(h.requests.length, 2);
      });
    }
  }
});

test('a failed newest supported-host refresh retains the accepted cache without reviving older responses', async t => {
  for (const withCache of [false, true]) {
    for (const failureFirst of [false, true]) {
      await t.test(`${withCache ? 'stale cache' : 'no cache'}, ${failureFirst ? 'failure' : 'stale success'} first`, async () => {
        const cachedHosts = withCache ? ['cached.example'] : [];
        const cached = createAnchorWrapper('https://cached.example/file');
        const old = createAnchorWrapper('https://old.example/file');
        const current = createAnchorWrapper('https://new.example/file');
        const h = createHarness({
          storage: { rdHosts: cachedHosts, rdHostsUpdated: 0 },
          links: [cached, old, current]
        });
        const refresh = h.menuCommands.get('Refresh Real-Debrid supported hosts');
        const manual = refresh();
        const fail = () => h.requests[1].onerror();
        const succeed = () => respondJson(h.requests[0], 200, ['old.example']);
        (failureFirst ? fail : succeed)();
        await settle();
        (failureFirst ? succeed : fail)();
        await manual;
        await settle();
        assert.deepEqual(Array.from(storedHosts(h)), cachedHosts);
        assert.equal(storedHostsUpdated(h), 0);
        assert.equal(hostCacheWrites(h).length, 0);
        assert.equal(old.nextSibling, null);
        if (withCache) assertControls(cached);
        else assert.equal(cached.nextSibling, null);
        assert.equal(h.alerts.length, 1);
        assert.match(h.alerts[0], /could not be refreshed.*\n[\s\S]*Network error/);
        assert.equal(/cached list/.test(h.alerts[0]), withCache);
        assert.doesNotMatch(h.alerts[0], /was refreshed/);

        const retry = refresh();
        assert.equal(h.requests.length, 3);
        respondJson(h.requests[2], 200, ['new.example']);
        await retry;
        assertControls(current);
        assert.equal(cached.nextSibling, null);
        assert.deepEqual(Array.from(storedHosts(h)), ['new.example']);
        assert.equal(h.alerts.at(-1), 'The supported-host list was refreshed.');
      });
    }
  }
});

test('automatic supported-host callers share pending discovery and stale cleanup preserves the newer request', async t => {
  for (const staleFails of [false, true]) {
    await t.test(staleFails ? 'stale failure' : 'stale success', async () => {
      const h = createHarness({
        storage: { rdHosts: [], rdHostsUpdated: 0 }, confirmResult: false,
        links: [createAnchorWrapper('https://new.example/file')]
      });
      const sendAll = h.menuCommands.get('Send all supported page links to RDT');
      sendAll();
      await settle();
      assert.equal(h.requests.length, 1, 'bulk send should share startup discovery');
      const manual = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
      assert.equal(h.requests.length, 2, 'explicit refresh must start a newer request');
      if (staleFails) h.requests[0].onerror();
      else respondJson(h.requests[0], 200, ['old.example']);
      await settle();
      sendAll();
      await settle();
      assert.equal(h.requests.length, 2, 'stale completion must not release the newer shared request');
      respondJson(h.requests[1], 200, ['new.example']);
      await manual;
      await settle();
      assert.equal(hostCacheWrites(h).length, 1, 'shared callers should publish the list only once');
      assert.deepEqual(Array.from(storedHosts(h)), ['new.example']);
      sendAll();
      await settle();
      assert.equal(h.requests.length, 2, 'fresh cache should avoid another automatic request');
    });
  }
});

test('manual supported-host refresh reports failures while retaining cached hosts, then succeeds on retry', async t => {
  for (const [name, fail, message] of supportedHostFailures) {
    await t.test(name, async () => {
      const savedSession = oauthSession(true);
      const cachedHosts = ['files.example'];
      const cachedAt = Date.now() - 1000;
      const existing = createAnchorWrapper('https://files.example/existing');
      const newlySupported = createAnchorWrapper('https://new.example/existing');
      const harness = createHarness({
        storage: { ...savedSession, rdHosts: cachedHosts, rdHostsUpdated: cachedAt },
        links: [existing, newlySupported], immediateTimers: true,
        requestHandler(request) {
          assert.equal(request.url, 'https://api.real-debrid.com/rest/1.0/hosts/domains');
          if (harness.requests.length === 1) fail(request);
          else respondJson(request, 200, ['files.example', 'new.example']);
        }
      });
      await settle();
      const originalControls = assertControls(existing);
      assert.equal(harness.requests.length, 0, 'fresh cache should avoid an automatic request');
      const refresh = harness.menuCommands.get('Refresh Real-Debrid supported hosts');

      await refresh();
      assert.equal(harness.requests.length, 1, 'manual refresh must bypass even a fresh cache');
      assert.match(harness.alerts.at(-1), /could not be refreshed/);
      assert.match(harness.alerts.at(-1), message);
      assert.match(harness.alerts.at(-1), /cached list/i);
      assert.doesNotMatch(harness.alerts.at(-1), /was refreshed/);
      assert.deepEqual(Array.from(storedHosts(harness)), cachedHosts);
      assert.equal(storedHostsUpdated(harness), cachedAt);
      assert.equal(existing.nextSibling, originalControls);
      assert.equal(newlySupported.nextSibling, null);

      const dynamic = createAnchorWrapper('https://files.example/dynamic');
      harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [dynamic] }]);
      await settle();
      assertControls(dynamic);

      await refresh();
      assert.equal(harness.requests.length, 2);
      assert.equal(harness.alerts.at(-1), 'The supported-host list was refreshed.');
      assert.deepEqual(Array.from(storedHosts(harness)), ['files.example', 'new.example']);
      assert.ok(storedHostsUpdated(harness) > cachedAt);
      assertControls(newlySupported);
      assert.equal(existing.nextSibling, originalControls, 'rescan must not duplicate controls');
      assert.equal(harness.observations.length, 1, 'refresh must not add another observer');
      for (const [key, value] of Object.entries(savedSession)) assert.equal(harness.storage.get(key), value, key);
    });
  }
});

test('automatic supported-host discovery falls back to a stale cache during an outage', async () => {
  const cachedHosts = ['files.example'];
  const cachedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const existing = createAnchorWrapper('https://files.example/existing');
  const harness = createHarness({
    storage: { rdHosts: cachedHosts, rdHostsUpdated: cachedAt },
    links: [existing], immediateTimers: true,
    requestHandler(request) { request.onerror(); }
  });
  await settle();

  assert.equal(harness.requests.length, 1);
  assertControls(existing);
  assert.deepEqual(Array.from(storedHosts(harness)), cachedHosts);
  assert.equal(storedHostsUpdated(harness), cachedAt);
  assert.deepEqual(harness.alerts, []);
  const dynamic = createAnchorWrapper('https://files.example/dynamic');
  harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [dynamic] }]);
  await settle();
  assertControls(dynamic);
  assert.equal(harness.observations.length, 1);
});

test('manual supported-host refresh recovers existing and dynamic links after initial discovery fails without a cache', async () => {
  const savedSession = oauthSession(true);
  const existing = createAnchorWrapper('https://files.example/existing');
  let attempts = 0;
  const harness = createHarness({
    storage: { ...savedSession, rdHosts: [], rdHostsUpdated: 0 },
    links: [existing], immediateTimers: true,
    requestHandler(request) {
      assert.equal(request.url, 'https://api.real-debrid.com/rest/1.0/hosts/domains');
      if (++attempts <= 2) request.onerror();
      else respondJson(request, 200, ['files.example']);
    }
  });
  await settle();
  assert.equal(attempts, 1);
  assert.equal(existing.nextSibling, null);
  const refresh = harness.menuCommands.get('Refresh Real-Debrid supported hosts');
  await refresh();
  assert.match(harness.alerts.at(-1), /could not be refreshed/);
  assert.doesNotMatch(harness.alerts.at(-1), /cached list|was refreshed/i);
  assert.equal(storedHostsUpdated(harness), 0);

  const addedDuringOutage = createAnchorWrapper('https://files.example/during-outage');
  harness.document.links.push(addedDuringOutage);
  await refresh();
  assert.equal(harness.alerts.at(-1), 'The supported-host list was refreshed.');
  assertControls(existing);
  assertControls(addedDuringOutage);
  assert.deepEqual(Array.from(storedHosts(harness)), ['files.example']);
  assert.ok(storedHostsUpdated(harness) > 0);
  assert.equal(harness.observations.length, 1, 'recovery must leave one active observer');
  assert.equal(harness.observations[0].target, harness.document.body);

  const dynamic = createAnchorWrapper('https://files.example/dynamic');
  const changed = createAnchorWrapper('https://unsupported.example/link');
  harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [dynamic, changed] }]);
  await settle();
  assertControls(dynamic);
  assert.equal(changed.nextSibling, null);
  changed.setAttribute('href', 'https://files.example/changed');
  harness.observations[0].callback([{ type: 'attributes', attributeName: 'href', target: changed }]);
  assertControls(changed);

  const observerCallback = harness.observations[0].callback;
  const originalControls = assertControls(existing);
  await refresh();
  assert.equal(attempts, 4);
  assert.equal(harness.observations.length, 1);
  assert.equal(harness.observations[0].callback, observerCallback);
  assert.equal(existing.nextSibling, originalControls);
  for (const [key, value] of Object.entries(savedSession)) assert.equal(harness.storage.get(key), value, key);
});

function click(button) {
  button.listeners.get('click')({ isTrusted: true, currentTarget: button, preventDefault() {}, stopPropagation() {} });
}

async function clickRealDebrid(link) {
  click(assertControls(link).children[0]);
  await settle();
}

function respondToDeviceAuthorization(request) {
  const url = new URL(request.url);
  if (url.pathname.endsWith('/device/code')) {
    respondJson(request, 200, {
      device_code: 'new-device-code', user_code: 'USERCODE',
      verification_url: 'https://real-debrid.com/device', expires_in: 600, interval: 2
    });
  } else if (url.pathname.endsWith('/device/credentials')) {
    respondJson(request, 200, { client_id: 'new-client-id', client_secret: 'new-client-secret' });
  } else if (url.pathname.endsWith('/token')) {
    assert.equal(new URLSearchParams(request.data).get('code'), 'new-device-code');
    respondJson(request, 200, { access_token: 'new-access-token', refresh_token: 'new-refresh-token', expires_in: 3600 });
  } else {
    assert.equal(url.pathname, '/rest/1.0/unrestrict/link');
    assert.equal(request.headers.Authorization, 'Bearer new-access-token');
    respondJson(request, 200, { download: 'https://files.example/download' });
  }
}

test('refresh failures retain the entire session and allow a later retry without device authorization', async t => {
  const failures = [
    ['network error', request => request.onerror()],
    ['timeout', request => request.ontimeout()],
    ...[408, 429, 500, 502, 503, 504].map(status => [
      `HTTP ${status}`, request => respondJson(request, status, { error: 'Temporary failure', error_code: status === 429 ? 34 : 25 })
    ]),
    ...[408, 429, 503].map(status => [
      `HTTP ${status} with misleading bad-token code`, request => respondJson(request, status, { error_code: 8 })
    ]),
    ...[400, 401, 403].map(status => [
      `ambiguous HTTP ${status}`, request => respondJson(request, status, { error: 'Bad token' })
    ]),
    ['permission denied', request => respondJson(request, 403, { error: 'Permission denied', error_code: 9 })],
    ['account locked', request => respondJson(request, 403, { error: 'Account locked', error_code: 14 })],
    ['slow down', request => respondJson(request, 400, { error: 'Slow down', error_code: 5 })],
    ['non-JSON response', request => request.onload({ status: 502, responseText: '<html>Bad Gateway</html>' })],
    ['malformed success', request => request.onload({ status: 200, responseText: '{' })],
    ['incomplete success', request => respondJson(request, 200, { access_token: 'incomplete-token' })]
  ];

  for (const accessTokenIsCurrent of [false, true]) {
    for (const [name, fail] of failures) {
      await t.test(`${accessTokenIsCurrent ? 'after API 401' : 'expired access token'}: ${name}`, async () => {
        const saved = oauthSession(accessTokenIsCurrent);
        const link = createAnchorWrapper('https://files.example/a');
        let refreshAttempts = 0;
        const harness = createHarness({
          storage: saved, links: [link], immediateTimers: true,
          requestHandler(request) {
            if (request.url.endsWith('/unrestrict/link')) {
              if (request.headers.Authorization === 'Bearer saved-access-token') {
                respondJson(request, 401, { error: 'Bad token', error_code: 8 });
              } else {
                assert.equal(request.headers.Authorization, 'Bearer refreshed-access-token');
                respondJson(request, 200, { download: 'https://files.example/download' });
              }
              return;
            }
            assert.equal(request.url, 'https://api.real-debrid.com/oauth/v2/token');
            const parameters = new URLSearchParams(request.data);
            assert.equal(parameters.get('client_id'), saved.rdOauthClientId);
            assert.equal(parameters.get('client_secret'), saved.rdOauthClientSecret);
            assert.equal(parameters.get('code'), saved.rdOauthRefreshToken);
            assert.equal(parameters.get('grant_type'), 'http://oauth.net/grant_type/device/1.0');
            if (++refreshAttempts === 1) fail(request);
            else respondJson(request, 200, { access_token: 'refreshed-access-token', expires_in: 3600 });
          }
        });
        await settle();

        await clickRealDebrid(link);
        for (const [key, value] of Object.entries(saved)) assert.equal(harness.storage.get(key), value, key);
        assert.equal(refreshAttempts, 1, 'failure must not immediately retry');
        assert.equal(harness.popups[0].closed, true);
        assert.match(harness.alerts.at(-1), /OAuth session could not be refreshed/);
        assert.equal(harness.requests.some(request => request.url.includes('/device/')), false);

        await clickRealDebrid(link);
        assert.equal(refreshAttempts, 2, 'a rejected refresh promise must not block later attempts');
        assert.equal(harness.storage.get('rdOauthClientId'), saved.rdOauthClientId);
        assert.equal(harness.storage.get('rdOauthClientSecret'), saved.rdOauthClientSecret);
        assert.equal(harness.storage.get('rdOauthRefreshToken'), saved.rdOauthRefreshToken);
        assert.equal(harness.storage.get('rdOauthAccessToken'), 'refreshed-access-token');
        assert.ok(harness.storage.get('rdOauthAccessTokenExpiresAt') > Date.now());
        assert.equal(harness.popups[1].location.href, 'https://files.example/download');
        assert.equal(harness.alerts.length, 1);
      });
    }
  }
});

test('a definitive bad refresh token clears all OAuth values and permits device authorization', async t => {
  for (const accessTokenIsCurrent of [false, true]) {
    for (const status of [400, 401, 403]) {
      for (const errorBody of [{ error: 'Bad token', error_code: 8 }, { error: 8, error_description: 'Bad token' }]) {
        await t.test(`${accessTokenIsCurrent ? 'after API 401' : 'expired token'}: HTTP ${status}, ${JSON.stringify(errorBody)}`, async () => {
          const saved = oauthSession(accessTokenIsCurrent);
          const link = createAnchorWrapper('https://files.example/a');
          let deviceRequests = 0;
          const harness = createHarness({
            storage: saved, links: [link], immediateTimers: true,
            requestHandler(request) {
              if (request.headers.Authorization === 'Bearer saved-access-token') {
                respondJson(request, 401, { error_code: 8 });
              } else if (new URLSearchParams(request.data).get('code') === saved.rdOauthRefreshToken) {
                respondJson(request, status, errorBody);
              } else {
                if (request.url.includes('/device/code')) {
                  deviceRequests++;
                  for (const key of Object.keys(saved)) assert.equal(harness.storage.has(key), false, key);
                  assert.deepEqual(storedHosts(harness), ['files.example']);
                }
                respondToDeviceAuthorization(request);
              }
            }
          });
          await settle();

          await clickRealDebrid(link);
          // The refresh reservation and device polling each yield to a timer.
          await tick();
          assert.equal(deviceRequests, 1);
          assert.equal(harness.storage.get('rdOauthClientId'), 'new-client-id');
          assert.equal(harness.storage.get('rdOauthClientSecret'), 'new-client-secret');
          assert.equal(harness.storage.get('rdOauthAccessToken'), 'new-access-token');
          assert.equal(harness.storage.get('rdOauthRefreshToken'), 'new-refresh-token');
          assert.ok(harness.storage.get('rdOauthAccessTokenExpiresAt') > Date.now());
          assert.equal(harness.popups[0].location.href, 'https://files.example/download');
          assert.deepEqual(harness.alerts, []);
        });
      }
    }
  }
});

test('explicit reconnect replaces a saved session through device authorization', async () => {
  const harness = createHarness({
    storage: oauthSession(true), immediateTimers: true,
    requestHandler: respondToDeviceAuthorization
  });
  await harness.menuCommands.get('Connect or reconnect Real-Debrid (OAuth)')();
  assert.ok(harness.requests[0].url.includes('/device/code'));
  assert.equal(harness.storage.get('rdOauthRefreshToken'), 'new-refresh-token');
  assert.equal(harness.popups[0].closed, true);
  assert.match(harness.alerts.at(-1), /connected successfully/);
});

test('explicit disconnect clears all OAuth values even when remote invalidation fails', async () => {
  const saved = oauthSession(true);
  const harness = createHarness({
    storage: saved,
    requestHandler(request) {
      assert.equal(request.url, 'https://api.real-debrid.com/rest/1.0/disable_access_token');
      assert.equal(request.headers.Authorization, 'Bearer saved-access-token');
      request.onerror();
    }
  });
  await harness.menuCommands.get('Disconnect Real-Debrid on this browser')();
  for (const key of Object.keys(saved)) assert.equal(harness.storage.has(key), false, key);
  assert.deepEqual(storedHosts(harness), ['files.example']);
  assert.match(harness.alerts.at(-1), /disconnected/);
});

test('cancelling explicit disconnect preserves the session without making a request', async () => {
  const saved = oauthSession(true);
  const harness = createHarness({ storage: saved, confirmResult: false });
  await harness.menuCommands.get('Disconnect Real-Debrid on this browser')();
  for (const [key, value] of Object.entries(saved)) assert.equal(harness.storage.get(key), value, key);
  assert.equal(harness.requests.length, 0);
});

const connectCommand = 'Connect or reconnect Real-Debrid (OAuth)';
const disconnectCommand = 'Disconnect Real-Debrid on this browser';

function assertDisconnected(harness) {
  for (const key of Object.keys(oauthSession())) assert.equal(harness.storage.has(key), false, key);
  assert.deepEqual(storedHosts(harness), ['files.example']);
}

async function pendingRequest(harness, suffix, index = 0) {
  await settle();
  const request = harness.requests.filter(item => new URL(item.url).pathname.endsWith(suffix))[index];
  assert.ok(request, `expected ${suffix} request ${index + 1}`);
  return request;
}

async function finishAuthorization(harness, codeIndex = 0, credentialsIndex = 0, tokenIndex = 0) {
  respondToDeviceAuthorization(await pendingRequest(harness, '/device/code', codeIndex));
  respondToDeviceAuthorization(await pendingRequest(harness, '/device/credentials', credentialsIndex));
  respondToDeviceAuthorization(await pendingRequest(harness, '/token', tokenIndex));
}

test('disconnect prevents a shared pending refresh from restoring credentials or unlocking links', async () => {
  const links = [createAnchorWrapper('https://files.example/a'), createAnchorWrapper('https://files.example/b')];
  const harness = createHarness({ storage: oauthSession(), links, immediateTimers: true });
  await settle();
  await Promise.all(links.map(clickRealDebrid));
  const refresh = await pendingRequest(harness, '/token');
  assert.equal(harness.requests.length, 1, 'overlapping callers share one refresh');

  const disconnect = harness.menuCommands.get(disconnectCommand)();
  respondJson(await pendingRequest(harness, '/disable_access_token'), 204, null);
  await disconnect;
  assertDisconnected(harness);
  respondJson(refresh, 200, { access_token: 'late-access-token', refresh_token: 'late-refresh-token', expires_in: 3600 });
  await settle();
  assertDisconnected(harness);
  assert.equal(harness.requests.length, 2, 'no downstream API calls or automatic authorization');
  assert.ok(harness.popups.every(popup => popup.closed && !popup.location.href));
  assert.equal(harness.alerts.filter(message => /cancelled/.test(message)).length, 2);
});

test('disconnect clears immediately and late remote invalidation cannot erase a reconnection', async t => {
  for (const fails of [false, true]) {
    await t.test(fails ? 'remote failure' : 'remote success', async () => {
      const harness = createHarness({ storage: oauthSession(true), immediateTimers: true });
      const disconnect = harness.menuCommands.get(disconnectCommand)();
      const invalidation = await pendingRequest(harness, '/disable_access_token');
      assertDisconnected(harness);
      assert.equal(invalidation.headers.Authorization, 'Bearer saved-access-token');

      const reconnect = harness.menuCommands.get(connectCommand)();
      await finishAuthorization(harness);
      await reconnect;
      const reconnected = new Map(harness.storage);
      if (fails) respondJson(invalidation, 503, { error: 'saved-access-token saved-client-secret' });
      else respondJson(invalidation, 204, null);
      await disconnect;
      assert.deepEqual(harness.storage, reconnected);
      assert.match(harness.alerts.at(-1), /connected successfully/, 'old disconnect must not report over a new connection');
      assert.doesNotMatch(JSON.stringify([harness.alerts, harness.logs]), /saved-access-token|saved-client-secret/);
    });
  }
});

test('disconnect cancels every pending device-authorization stage and allows a fresh connection', async t => {
  for (const stage of ['/device/code', '/device/credentials', '/token']) {
    await t.test(stage, async () => {
      const harness = createHarness({ immediateTimers: true });
      const connection = harness.menuCommands.get(connectCommand)();
      if (stage !== '/device/code') respondToDeviceAuthorization(await pendingRequest(harness, '/device/code'));
      if (stage === '/token') respondToDeviceAuthorization(await pendingRequest(harness, '/device/credentials'));
      const pending = await pendingRequest(harness, stage);
      await harness.menuCommands.get(disconnectCommand)();
      const count = harness.requests.length;
      respondToDeviceAuthorization(pending);
      await settle();
      assert.equal(harness.requests.length, count, 'cancelled authorization must not advance to another request');
      await connection;
      assertDisconnected(harness);
      assert.equal(harness.popups[0].closed, true);
      assert.ok(harness.alerts.every(message => !message.includes('connected successfully')));
      assert.match(harness.alerts.at(-1), /cancelled/);

      const reconnect = harness.menuCommands.get(connectCommand)();
      await finishAuthorization(harness, 1, stage === '/device/code' ? 0 : 1, stage === '/token' ? 1 : 0);
      await reconnect;
      assert.equal(harness.storage.get('rdOauthAccessToken'), 'new-access-token');
      assert.match(harness.alerts.at(-1), /connected successfully/);
    });
  }
});

test('disconnect during the authorization polling delay prevents another poll', async () => {
  const timers = [];
  const harness = createHarness({ setTimeout: callback => timers.push(callback) });
  const connection = harness.menuCommands.get(connectCommand)();
  respondToDeviceAuthorization(await pendingRequest(harness, '/device/code'));
  await settle();
  assert.equal(timers.length, 1);
  await harness.menuCommands.get(disconnectCommand)();
  timers.shift()();
  await settle();
  assert.equal(harness.requests.length, 1);
  await connection;
  assertDisconnected(harness);
  assert.match(harness.alerts.at(-1), /cancelled/);
});

test('a late cancelled authorization cannot release the newer connection promise', async () => {
  const harness = createHarness({ immediateTimers: true });
  const oldConnection = harness.menuCommands.get(connectCommand)();
  respondToDeviceAuthorization(await pendingRequest(harness, '/device/code'));
  respondToDeviceAuthorization(await pendingRequest(harness, '/device/credentials'));
  const oldToken = await pendingRequest(harness, '/token');
  await harness.menuCommands.get(disconnectCommand)();
  const newConnection = harness.menuCommands.get(connectCommand)();
  await pendingRequest(harness, '/device/code', 1);
  respondToDeviceAuthorization(oldToken);
  await oldConnection;
  assertDisconnected(harness);
  const sharedConnection = harness.menuCommands.get(connectCommand)();
  await settle();
  assert.equal(harness.requests.filter(request => request.url.includes('/device/code')).length, 2);
  await finishAuthorization(harness, 1, 1, 1);
  await Promise.all([newConnection, sharedConnection]);
  assert.equal(harness.storage.get('rdOauthAccessToken'), 'new-access-token');
  assert.equal(harness.popups.length, 2, 'a repeated command must not open a third, empty tab');
  assert.equal(harness.alerts.filter(message => message.includes('connected successfully')).length, 1);
  assert.ok(harness.alerts.some(message => message.includes('already in progress')));
});

test('late refresh outcomes cannot mutate a reconnected session or release its pending refresh', async t => {
  const outcomes = [
    ['success', request => respondJson(request, 200, { access_token: 'stale-token', refresh_token: 'stale-refresh', expires_in: 3600 })],
    ['bad token', request => respondJson(request, 401, { error_code: 8, error: 'stale-refresh' })],
    ['network error', request => request.onerror()]
  ];
  for (const [name, complete] of outcomes) {
    await t.test(name, async () => {
      const links = ['a', 'b', 'c'].map(name => createAnchorWrapper(`https://files.example/${name}`));
      const harness = createHarness({ storage: oauthSession(), links, immediateTimers: true });
      await settle();
      await clickRealDebrid(links[0]);
      const oldRefresh = await pendingRequest(harness, '/token');
      const disconnect = harness.menuCommands.get(disconnectCommand)();
      respondJson(await pendingRequest(harness, '/disable_access_token'), 204, null);
      await disconnect;
      const reconnect = harness.menuCommands.get(connectCommand)();
      await finishAuthorization(harness, 0, 0, 1);
      await reconnect;
      harness.storage.set('rdOauthAccessTokenExpiresAt', 0);
      await clickRealDebrid(links[1]);
      const newRefresh = await pendingRequest(harness, '/token', 2);
      assert.equal(new URLSearchParams(newRefresh.data).get('code'), 'new-refresh-token');
      const saved = new Map(harness.storage);
      complete(oldRefresh);
      await settle();
      assert.deepEqual(harness.storage, saved);
      await clickRealDebrid(links[2]);
      assert.equal(harness.requests.filter(request => request.url.endsWith('/token')).length, 3);
      respondJson(newRefresh, 200, { access_token: 'current-token', expires_in: 3600 });
      await settle();
      const unlocks = harness.requests.filter(request => request.url.endsWith('/unrestrict/link'));
      assert.equal(unlocks.length, 2);
      for (const request of unlocks) {
        assert.equal(request.headers.Authorization, 'Bearer current-token');
        respondJson(request, 200, { download: 'https://files.example/download' });
      }
      await settle();
      assert.equal(harness.storage.get('rdOauthRefreshToken'), 'new-refresh-token');
      assert.equal(harness.storage.get('rdOauthAccessToken'), 'current-token');
      assert.doesNotMatch(JSON.stringify([harness.alerts, harness.logs]), /stale-refresh|current-token|new-refresh-token/);
    });
  }
});

test('an API response arriving after disconnect cannot trigger refresh, authorization, or download success', async t => {
  for (const status of [200, 401]) {
    await t.test(`HTTP ${status}`, async () => {
      const link = createAnchorWrapper('https://files.example/a');
      const harness = createHarness({ storage: oauthSession(true), links: [link] });
      await settle();
      await clickRealDebrid(link);
      const api = await pendingRequest(harness, '/unrestrict/link');
      const disconnect = harness.menuCommands.get(disconnectCommand)();
      respondJson(await pendingRequest(harness, '/disable_access_token'), 204, null);
      await disconnect;
      respondJson(api, status, status === 200 ? { download: 'https://files.example/download' } : { error_code: 8 });
      await settle();
      assert.equal(harness.requests.length, 2);
      assertDisconnected(harness);
      assert.equal(harness.popups[0].closed, true);
      assert.equal(harness.popups[0].location.href, '');
      assert.match(harness.alerts.at(-1), /cancelled/);
    });
  }
});

test('disconnect in another tab supersedes pending authorization and permits a new connection', async () => {
  const first = createHarness({ immediateTimers: true });
  const second = createHarness({ sharedStorage: first.storage, immediateTimers: true });
  const oldConnection = first.menuCommands.get(connectCommand)();
  respondToDeviceAuthorization(await pendingRequest(first, '/device/code'));
  respondToDeviceAuthorization(await pendingRequest(first, '/device/credentials'));
  const oldToken = await pendingRequest(first, '/token');
  await second.menuCommands.get(disconnectCommand)();

  // Starting again in the first tab must stop sharing its obsolete promise,
  // even though that tab did not execute the disconnect command itself.
  const reconnect = first.menuCommands.get(connectCommand)();
  await finishAuthorization(first, 1, 1, 1);
  await reconnect;
  const saved = new Map(first.storage);
  respondJson(oldToken, 200, { access_token: 'late-token', refresh_token: 'late-refresh', expires_in: 3600 });
  await oldConnection;
  assert.deepEqual(first.storage, saved);
  assert.equal(first.alerts.filter(message => message.includes('connected successfully')).length, 1);
  assert.match(first.alerts.at(-1), /cancelled/);
});

test('late API 401 reuses a newer token from the same session without another refresh', async () => {
  const link = createAnchorWrapper('https://files.example/a');
  const h = createHarness({ storage: oauthSession(true), links: [link], immediateTimers: true });
  await clickRealDebrid(link);
  const original = await pendingRequest(h, '/unrestrict/link');
  h.storage.set('rdOauthAccessToken', 'new-token');
  h.storage.set('rdOauthRefreshToken', 'rotated');
  respondJson(original, 401, { error_code: 8 });
  const retry = await pendingRequest(h, '/unrestrict/link', 1);
  assert.equal(h.requests.length, 2);
  assert.equal(retry.headers.Authorization, 'Bearer new-token');
  respondJson(retry, 200, { download: 'https://files.example/download' });
  await settle();
  assert.equal(h.storage.get('rdOauthRefreshToken'), 'rotated');
});

for (const unauthorized of [false, true]) {
  test('refresh handoff keeps the second download when the first closes during ' +
      (unauthorized ? '401 recovery' : 'expiry recovery'), async () => {
    const links = ['a', 'b'].map(name => createAnchorWrapper('https://files.example/' + name));
    const timers = [];
    const h = createHarness({ storage: oauthSession(unauthorized), links, setTimeout: fn => timers.push(fn) });
    await Promise.all(links.map(clickRealDebrid));
    if (unauthorized) {
      assert.equal(h.requests.length, 2);
      for (const request of h.requests) respondJson(request, 401, { error_code: 8 });
      await settle();
    }
    assert.equal(timers.length, 1, 'both callers share one pending refresh');
    h.popups[0].closed = true;
    timers.shift()();
    const refresh = await pendingRequest(h, '/token');
    respondJson(refresh, 200, { access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 });
    const unlock = await pendingRequest(h, '/unrestrict/link', unauthorized ? 2 : 0);
    assert.equal(h.requests.length, unauthorized ? 4 : 2);
    assert.equal(unlock.headers.Authorization, 'Bearer fresh');
    assert.equal(new URLSearchParams(unlock.data).get('link'), links[1].href);
    respondJson(unlock, 200, { download: 'https://files.example/result' });
    await settle();
    assert.equal(h.popups[0].location.href, '');
    assert.equal(h.popups[1].location.href, 'https://files.example/result');
    assert.equal(h.storage.get('rdOauthRefreshToken'), 'rotated');
    assert.equal(h.storage.has('rdOauthRefreshLease'), false);
  });
}

test('a refresh claim cannot outlive its source, block recovery or expose credentials', async () => {
  const link = createAnchorWrapper('https://files.example/a');
  const timers = [];
  const h = createHarness({ storage: oauthSession(), links: [link], setTimeout: callback => timers.push(callback) });
  await clickRealDebrid(link);
  const key = 'rdOauthRefreshLease';
  const lease = h.storage.get(key);
  assert.deepEqual(Object.keys(lease).sort(), ['generation', 'owner', 'until']);
  assert.doesNotMatch(JSON.stringify(lease), /saved-|files\.example/);
  h.popups[0].closed = true;
  timers.shift()();
  await settle();
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.has(key), false);
  h.storage.set(key, { ...lease, until: Date.now() - 1 });
  await clickRealDebrid(link);
  timers.shift()();
  const refresh = await pendingRequest(h, '/token');
  refresh.onerror();
  await settle();
  assert.equal(h.storage.has(key), false);
});

test('a tab waiting for a refresh stops on disconnect or expiry without reusing the old token', async t => {
  for (const disconnect of [true, false]) await t.test(disconnect ? 'disconnect' : 'expiry', async () => {
    const link = createAnchorWrapper('https://files.example/a');
    const timers = [];
    const options = { storage: oauthSession(), now: Date.now(), links: [link], setTimeout: fn => timers.push(fn) };
    const h = createHarness(options);
    const key = 'rdOauthRefreshLease';
    h.storage.set(key, { generation: '', owner: 'peer', until: options.now + 24000 });
    await clickRealDebrid(link);
    assert.equal(h.requests.length, 0);
    if (disconnect) {
      const logout = h.menuCommands.get(disconnectCommand)();
      respondJson(await pendingRequest(h, '/disable_access_token'), 204, null);
      await logout;
    } else options.now += 26000;
    timers.shift()();
    await settle();
    assert.equal(timers.length, 0);
    assert.equal(h.requests.length, disconnect ? 1 : 0);
    assert.equal(h.storage.get(key).owner, 'peer');
    assert.equal(h.popups[0].closed, true);
    if (disconnect) assertDisconnected(h);
    else assert.equal(h.storage.get('rdOauthRefreshToken'), 'saved-refresh-token');
  });
});

test('refresh handoff lets a waiting tab take over an explicitly unsent refresh', async () => {
  const first = createAnchorWrapper('https://files.example/a');
  const second = createAnchorWrapper('https://files.example/b');
  const timers = [];
  const setTimeout = fn => timers.push(fn);
  const a = createHarness({ storage: oauthSession(), links: [first], setTimeout });
  const b = createHarness({ sharedStorage: a.storage, links: [second], setTimeout });
  await clickRealDebrid(first);
  await clickRealDebrid(second);
  a.popups[0].closed = true;
  for (let i = 0; i < 4 && timers.length; i++) {
    timers.shift()();
    await settle();
  }
  assert.equal(a.requests.length, 0);
  const refresh = await pendingRequest(b, '/token');
  assert.equal(new URLSearchParams(refresh.data).get('code'), 'saved-refresh-token');
  respondJson(refresh, 200, { access_token: 'winner', refresh_token: 'rotated', expires_in: 3600 });
  const unlock = await pendingRequest(b, '/unrestrict/link');
  assert.equal(unlock.headers.Authorization, 'Bearer winner');
  assert.equal(b.requests.length, 2);
  respondJson(unlock, 200, { download: second.href });
  await settle();
  assert.equal(b.popups[0].location.href, second.href);
  assert.equal(b.storage.has('rdOauthRefreshLease'), false);
});

test('refresh handoff never replays a refresh after an ambiguous failure', async () => {
  const link = createAnchorWrapper('https://files.example/a');
  const timers = [];
  const key = 'rdOauthRefreshLease';
  const h = createHarness({ storage: oauthSession(), links: [link], setTimeout: fn => timers.push(fn) });
  h.storage.set(key, { generation: '', owner: 'peer', until: Date.now() + 20000 });
  h.storage.set('rdOauthUnsentRefresh', 'unrelated-owner');
  await clickRealDebrid(link);
  h.storage.delete(key);
  for (let i = 0; i < 3 && timers.length; i++) {
    timers.shift()();
    await settle();
  }
  assert.equal(timers.length, 0);
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.get('rdOauthRefreshToken'), 'saved-refresh-token');
  assert.equal(h.popups[0].closed, true);
});

for (const earlyToken of [false, true]) {
  test('refresh handoff tolerates lease release before ' + (earlyToken ? 'expiry' : 'credentials'), async () => {
    const link = createAnchorWrapper('https://files.example/a');
    const timers = [];
    const key = 'rdOauthRefreshLease';
    const h = createHarness({ storage: oauthSession(), links: [link], setTimeout: fn => timers.push(fn) });
    h.storage.set(key, { generation: '', owner: 'peer', until: Date.now() + 20000 });
    await clickRealDebrid(link);
    h.storage.delete(key);
    if (earlyToken) h.storage.set('rdOauthAccessToken', 'peer-token');
    timers.shift()();
    await settle();
    assert.equal(h.requests.length, 0);
    assert.equal(timers.length, 1);
    h.storage.set('rdOauthAccessToken', 'peer-token');
    h.storage.set('rdOauthAccessTokenExpiresAt', Date.now() + 3600000);
    timers.shift()();
    const unlock = await pendingRequest(h, '/unrestrict/link');
    assert.equal(unlock.headers.Authorization, 'Bearer peer-token');
    assert.equal(h.requests.length, 1);
    respondJson(unlock, 200, { download: link.href });
    await settle();
    assert.equal(h.popups[0].location.href, link.href);
  });
}

test('refresh handoff uses a new token during the claim delay without sending a stale refresh', async () => {
  const link = createAnchorWrapper('https://files.example/a');
  const timers = [];
  const h = createHarness({ storage: oauthSession(), links: [link], setTimeout: fn => timers.push(fn) });
  await clickRealDebrid(link);
  h.storage.set('rdOauthAccessToken', 'peer-token');
  h.storage.set('rdOauthAccessTokenExpiresAt', Date.now() + 3600000);
  timers.shift()();
  const unlock = await pendingRequest(h, '/unrestrict/link');
  assert.equal(unlock.headers.Authorization, 'Bearer peer-token');
  assert.equal(h.requests.length, 1);
  respondJson(unlock, 200, { download: link.href });
  await settle();
  assert.equal(h.popups[0].location.href, link.href);
  assert.equal(h.storage.has('rdOauthRefreshLease'), false);
});

for (const change of ['generation', 'client', 'secret', 'expiry', 'refresh only', 'closed popup', 'changed link']) {
  test('refresh handoff refuses a late result after ' + change, async () => {
    const link = createAnchorWrapper('https://files.example/a');
    const h = createHarness({ storage: oauthSession(), links: [link], immediateTimers: true });
    await clickRealDebrid(link);
    const pending = await pendingRequest(h, '/token');
    if (change !== 'refresh only') h.storage.set('rdOauthAccessToken', 'peer-token');
    if (change !== 'expiry') h.storage.set('rdOauthAccessTokenExpiresAt', Date.now() + 3600000);
    h.storage.set('rdOauthRefreshToken', 'peer-refresh');
    if (change === 'generation') h.storage.set('rdOauthSessionGeneration', 'reconnected');
    if (change === 'client') h.storage.set('rdOauthClientId', 'other-client');
    if (change === 'secret') h.storage.set('rdOauthClientSecret', 'other-secret');
    if (change === 'closed popup') h.popups[0].closed = true;
    if (change === 'changed link') link.setAttribute('href', 'https://files.example/changed');
    respondJson(pending, 401, { error_code: 8 });
    await settle();
    assert.equal(h.requests.length, 1);
    assert.equal(h.popups[0].closed, true);
    assert.equal(h.storage.get('rdOauthRefreshToken'), 'peer-refresh');
    assert.equal(h.storage.has('rdOauthRefreshLease'), false);
  });
}

test('refresh handoff waits for the winning tab after an early bad-token response', async () => {
  const link = createAnchorWrapper('https://files.example/a');
  const timers = [];
  const h = createHarness({ storage: oauthSession(), links: [link], setTimeout: fn => timers.push(fn) });
  await clickRealDebrid(link);
  timers.shift()();
  const request = await pendingRequest(h, '/token');
  const key = 'rdOauthRefreshLease';
  const peer = { ...h.storage.get(key), owner: 'peer' };
  h.storage.set(key, peer);
  respondJson(request, 401, { error_code: 8 });
  await settle();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.storage.get(key), peer);
  assert.equal(h.storage.get('rdOauthRefreshToken'), 'saved-refresh-token');
  h.storage.set('rdOauthAccessToken', 'winner');
  h.storage.set('rdOauthRefreshToken', 'rotated');
  h.storage.set('rdOauthAccessTokenExpiresAt', Date.now() + 3600000);
  h.storage.delete(key);
  assert.equal(timers.length, 1);
  timers.shift()();
  const unlock = await pendingRequest(h, '/unrestrict/link');
  assert.equal(unlock.headers.Authorization, 'Bearer winner');
  assert.equal(h.requests.length, 2);
  respondJson(unlock, 200, { download: 'https://files.example/a' });
  await settle();
  assert.equal(h.storage.get('rdOauthRefreshToken'), 'rotated');
});

test('overlapping refreshes in different tabs cannot overwrite or invalidate a newer session', async t => {
  for (const invalid of [false, true]) {
    await t.test(invalid ? 'late bad-token response' : 'late success', async () => {
      const firstLink = createAnchorWrapper('https://files.example/a');
      const secondLink = createAnchorWrapper('https://files.example/b');
      const first = createHarness({ storage: oauthSession(), links: [firstLink], immediateTimers: true });
      const second = createHarness({ sharedStorage: first.storage, links: [secondLink], immediateTimers: true });
      await settle();
      await clickRealDebrid(firstLink);
      // Model delayed storage propagation, so both refresh requests get out.
      assert.ok(first.storage.delete('rdOauthRefreshLease'));
      await clickRealDebrid(secondLink);
      respondJson(await pendingRequest(first, '/token'), 200, {
        access_token: 'current-token', refresh_token: 'current-refresh', expires_in: 3600
      });
      await settle();
      const saved = new Map(first.storage);
      assert.ok(saved.delete('rdOauthRefreshLease'));
      const late = await pendingRequest(second, '/token');
      if (invalid) respondJson(late, 401, { error_code: 8 });
      else respondJson(late, 200, { access_token: 'stale-token', refresh_token: 'stale-refresh', expires_in: 3600 });
      await settle();
      assert.deepEqual(first.storage, saved);
      for (const h of [first, second]) {
        assert.equal(h.requests.length, 2, 'use the winner without another refresh or authorization');
        const unlock = await pendingRequest(h, '/unrestrict/link');
        assert.equal(unlock.headers.Authorization, 'Bearer current-token');
        respondJson(unlock, 200, { download: 'https://files.example/download' });
      }
      await settle();
      assert.deepEqual(second.alerts, []);
      assert.equal(second.popups[0].location.href, 'https://files.example/download');
    });
  }
});

test('public core contains only intended public hostname literals', () => {
  const literalHosts = [...new Set(
    [...coreSource.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(match => match[1].toLowerCase())
  )].sort();
  // The SVG namespace identifies local icons and is never a network destination.
  assert.deepEqual(literalHosts, ['api.real-debrid.com', 'oauth.net', 'www.w3.org']);
  assert.equal(coreSource.match(/www\.w3\.org/g).length, 1);
  assert.match(coreSource, /const ns = 'http:\/\/www\.w3\.org\/2000\/svg';/);
});

test('bulk command without the panel warns about parts from different folders before sending', async () => {
  const harness = createHarness({ confirmResult: false, links: [
    createAnchorWrapper('https://files.example/a/Archive.part1.rar'),
    createAnchorWrapper('https://files.example/b/Archive.part2.rar')
  ] });
  await settle();
  harness.menuCommands.get('Send all supported page links to RDT')();
  await settle();
  assert.match(harness.confirmations[0], /different folders/i);
  assert.equal(harness.requests.length, 0);
});

test('bulk command deduplicates supported links and sends them in one POST', async () => {
  const harness = createHarness({ links: [
    createAnchorWrapper('https://files.example/a'),
    createAnchorWrapper('https://files.example/a'),
    createAnchorWrapper('https://unsupported.example/b')
  ] });
  await settle();

  harness.menuCommands.get('Send all supported page links to RDT')();
  const request = await pendingRequest(harness, '/Api/Torrents/UploadDdlLinks');

  assert.equal(harness.confirmations.length, 1);
  assert.match(harness.confirmations[0], /1 unique supported link/);
  assert.equal(harness.requests.length, 1);
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.data), {
    links: 'https://files.example/a', torrent: { category: 'manual-ddl', downloadRetryAttempts: 3 }
  });
  request.onload({ status: 200, statusText: 'OK', responseText: jobResponse, finalUrl: request.url });
  await settle();
  assert.match(harness.alerts.at(-1), /RDT accepted 1 link/i);
});

for (const [name, response, expectedError] of [
  ['RDT HTTP failures are reported instead of showing success',
    { status: 503, statusText: 'Service Unavailable', responseText: '' }, /HTTP 503/],
  ['RDT interface-level failure is rejected even with HTTP 200',
    { status: 200, statusText: 'OK', responseText: 'failed' }, /did not confirm/i],
  ['cross-origin authentication redirects are not treated as RDT success',
    { status: 200, statusText: 'OK', responseText: '<html>Sign in</html>', finalUrl: 'https://login.example.com/' }, /redirected/i]
]) {
  test(name, async () => {
    const harness = createHarness();
    await settle();
    const link = createAnchorWrapper('https://files.example/a');
    harness.document.links = [link];
    harness.observations[0].callback([{ type: 'attributes', target: link }]);

    harness.menuCommands.get('Send all supported page links to RDT')();
    const request = await pendingRequest(harness, '/Api/Torrents/UploadDdlLinks');
    request.onload({ finalUrl: request.url, ...response });
    await settle();

    assert.match(harness.alerts.at(-1), expectedError);
    assert.doesNotMatch(harness.alerts.at(-1), /accepted/i);
  });
}

test('status command reports state without revealing stored OAuth values', async () => {
  const secret = 'generated-client-secret-value';
  const token = 'access-token-value';
  const harness = createHarness({
    storage: {
      rdOauthClientId: 'generated-client-id',
      rdOauthClientSecret: secret,
      rdOauthAccessToken: token,
      rdOauthRefreshToken: 'refresh-token-value',
      rdOauthAccessTokenExpiresAt: Date.now() + 60 * 60 * 1000
    }
  });
  await settle();

  harness.menuCommands.get('Show status and test RDT endpoint')();
  const request = await pendingRequest(harness, '/Api/Settings/Version');
  request.onload({status: 200, responseText: versionResponse, finalUrl: request.url});
  await settle();

  const report = harness.alerts.at(-1);
  assert.match(report, /Real-Debrid OAuth: connected/);
  assert.match(report, /Supported-host cache: fresh \(1 hosts/);
  assert.match(report, /RDT connected · 2\.0\.147\.0/);
  assert.doesNotMatch(report, /rdt\.example\.com/);
  assert.doesNotMatch(report, new RegExp(secret));
  assert.doesNotMatch(report, new RegExp(token));
  assert.equal(request.method, 'GET');
  assert.equal(request.data, undefined);
});

test('mutation batching prunes a pending child when its parent is also pending', async () => {
  const harness = createHarness();
  await settle();
  const child = new harness.FakeElement();
  const parent = new harness.FakeElement();
  parent.append(child);

  harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [child, parent] }]);
  await new Promise(resolve => setTimeout(resolve, 180));

  assert.equal(parent.scanCount, 1);
  assert.equal(child.scanCount, 0);
});

test('initial scan processes wrapped anchors while preserving anchor and supported-host filtering', async () => {
  const supported = createAnchorWrapper('https://files.example/a');
  const subdomain = createAnchorWrapper('https://cdn.files.example/b');
  const ordinaryElement = createElementWrapper();
  ordinaryElement.setAttribute('href', supported.href);
  const rejected = [
    ordinaryElement,
    createAnchorWrapper(),
    createAnchorWrapper('  '),
    createAnchorWrapper('https://unsupported.example/a'),
    createAnchorWrapper('https://notfiles.example/a'),
    createAnchorWrapper('https://files.example.evil.example/a'),
    createAnchorWrapper('ftp://files.example/a'),
    Object.assign(createAnchorWrapper(supported.href), { nodeType: 3 }),
    Object.assign(createAnchorWrapper(supported.href), { href: { baseVal: supported.href } })
  ];
  const harness = createHarness({ links: [supported, subdomain, ...rejected] });
  assert.equal(supported instanceof harness.FakeElement, false);
  assert.equal(supported instanceof harness.FakeAnchor, false);
  const sameRealmAnchor = new harness.FakeAnchor();
  sameRealmAnchor.setAttribute('href', 'https://files.example/same-realm');
  harness.document.links.push(sameRealmAnchor);
  harness.observations[0].callback([{type:'attributes', target:sameRealmAnchor}]);
  await settle();

  [supported, subdomain, sameRealmAnchor].forEach(assertControls);
  rejected.forEach(node => assert.equal(node.nextSibling, null));
  assert.equal(harness.requests.length, 0);
});

test('mutation-added wrapped roots process anchors and skip non-elements and injected controls', async () => {
  const harness = createHarness();
  await settle();
  const direct = createAnchorWrapper('https://files.example/direct');
  const nested = createAnchorWrapper('https://files.example/nested');
  const root = createElementWrapper();
  root.append(nested);
  const injected = createElementWrapper('span');
  injected.dataset.rdJdControls = 'true';
  const injectedLink = createAnchorWrapper('https://files.example/injected');
  injected.append(injectedLink);
  const disconnected = createAnchorWrapper('https://files.example/disconnected');
  disconnected.isConnected = false;
  const nonElements = [3, 9, 11].map(nodeType => Object.assign(createElementWrapper(), { nodeType }));
  assert.equal(root instanceof harness.FakeElement, false);
  assert.equal(direct instanceof harness.FakeAnchor, false);

  harness.observations[0].callback([{
    type: 'childList',
    removedNodes: [],
    addedNodes: [direct, nested, root, injected, disconnected, ...nonElements, null, {}, { nodeType: 1 }]
  }]);
  await new Promise(resolve => setTimeout(resolve, 180));

  const directControls = assertControls(direct);
  assertControls(nested);
  assert.equal(root.scanCount, 1);
  assert.equal(nested.scanCount, 0, 'pending parent should subsume the nested anchor scan');
  assert.equal(injected.scanCount, 0);
  assert.equal(injectedLink.nextSibling, null);
  assert.equal(disconnected.nextSibling, null);
  nonElements.forEach(node => assert.equal(node.scanCount, 0));

  harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [direct, directControls] }]);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(direct.nextSibling, directControls, 'rescanning must not duplicate controls');
  assert.equal(directControls.scanCount, 0);
});

test('href mutations on wrapped anchors add, retain, replace, and remove controls', async () => {
  const link = createAnchorWrapper('https://unsupported.example/a');
  const harness = createHarness({ links: [link] });
  await settle();
  assert.equal(link instanceof harness.FakeAnchor, false);
  assert.equal(link.nextSibling, null);
  const mutateHref = () => harness.observations[0].callback([{
    type: 'attributes', attributeName: 'href', target: link
  }]);

  link.setAttribute('href', 'https://files.example/a');
  mutateHref();
  const originalControls = assertControls(link);
  mutateHref();
  assert.equal(link.nextSibling, originalControls);

  link.setAttribute('href', 'https://files.example/b');
  mutateHref();
  const replacementControls = assertControls(link);
  assert.notEqual(replacementControls, originalControls);
  assert.equal(originalControls.isConnected, false);

  link.setAttribute('href', 'https://unsupported.example/b');
  mutateHref();
  assert.equal(link.nextSibling, null);
  assert.equal(replacementControls.isConnected, false);

  const ordinaryElement = createElementWrapper();
  ordinaryElement.setAttribute('href', 'https://files.example/not-an-anchor');
  harness.observations[0].callback([{
    type: 'attributes', attributeName: 'href', target: ordinaryElement
  }]);
  assert.equal(ordinaryElement.nextSibling, null);
  assert.equal(harness.requests.length, 0);
});

test('a burst of sibling roots is deduplicated once before scanning', async () => {
  const harness = createHarness();
  await settle();
  let comparisons = 0;
  const roots = Array.from({ length: 40 }, () => {
    const root = createElementWrapper();
    root.contains = candidate => { comparisons++; return candidate === root; };
    return root;
  });
  harness.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: roots }]);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert(roots.every(root => root.scanCount === 1));
  assert.equal(comparisons, 0, 'no pairwise sibling comparisons');
});

// Drive the existing 150 ms batch deterministically, without wall-clock sleeps.
async function createMutationHarness() {
  const timers = [];
  const link = createAnchorWrapper('https://files.example/original');
  const parent = createElementWrapper();
  parent.append(link);
  const harness = createHarness({
    links: [link],
    setTimeout: (callback, milliseconds) => { timers.push({ callback, milliseconds }); }
  });
  harness.document.body.append(parent);
  await settle();
  return {
    ...harness, link, parent, timers,
    childList(addedNodes = [], removedNodes = []) {
      harness.observations[0].callback([{ type: 'childList', addedNodes, removedNodes }]);
    },
    flush() {
      const timer = timers.shift();
      if (!timer) return;
      assert.equal(timer.milliseconds, 150);
      timer.callback();
    }
  };
}

test('removing an anchor cleans its surviving sibling controls without a page rescan', async () => {
  const h = await createMutationHarness();
  const controls = assertControls(h.link);
  const scans = h.document.scanCount;

  h.link.remove();
  assert.equal(controls.isConnected, true, 'the orphaned controls remain on the page');
  assert.deepEqual(h.parent.children, [controls]);
  h.childList([], [h.link]);
  h.flush();

  assert.equal(controls.isConnected, false);
  assert.deepEqual(h.parent.children, []);
  assert.equal(h.document.scanCount, scans);
  assert.equal(h.requests.length, 0);
});

test('moving an anchor reuses its active controls and preserves request completion', async () => {
  const h = await createMutationHarness();
  const controls = assertControls(h.link);
  const button = controls.children[1];
  click(button);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Sending…');
  assert.equal(h.requests.length, 1);

  const destination = createElementWrapper();
  h.document.body.append(destination);
  destination.append(h.link);
  h.childList([h.link], [h.link]);
  h.flush();

  assert.equal(h.link.nextSibling, controls);
  assert.equal(controls.children[1], button);
  assert.deepEqual(h.parent.children, []);
  assert.deepEqual(destination.children, [h.link, controls]);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Sending…');

  h.requests[0].onload({ status: 200, responseText: jobResponse, finalUrl: h.requests[0].url });
  await settle();
  assert.equal(button.textContent, '✓ Accepted');
  assert.equal(h.timers.length, 0, 'the accepted status stays visible');
  assert.equal(button.disabled, false);
  assert.match(button.title, /Send again/);
});

test('reinserting an anchor before cleanup preserves its controls across observer deliveries', async t => {
  for (const reinsertBeforeDelivery of [true, false]) {
    await t.test(reinsertBeforeDelivery ? 'before delivery' : 'after delivery, before flush', async () => {
      const h = await createMutationHarness();
      const controls = assertControls(h.link);
      h.link.remove();
      if (reinsertBeforeDelivery) h.parent.append(h.link);
      h.childList([], [h.link]);
      if (!reinsertBeforeDelivery) h.parent.append(h.link);
      h.childList([h.link]);
      assert.equal(h.timers.length, 1, 'removals and additions share one batch');
      h.flush();
      assert.equal(h.link.nextSibling, controls);
      assert.deepEqual(h.parent.children, [h.link, controls]);
      assert.equal(controls.isConnected, true);
    });
  }
});

test('removal and later reinsertion repeatedly create exactly one fresh pair of controls', async () => {
  const h = await createMutationHarness();
  const scans = h.document.scanCount;
  for (let iteration = 0; iteration < 3; iteration++) {
    const previous = assertControls(h.link);
    h.link.remove();
    h.childList([], [h.link, h.link]);
    h.childList([], [h.link]);
    assert.equal(h.timers.length, 1);
    h.flush();
    assert.equal(previous.isConnected, false);
    assert.deepEqual(h.parent.children, []);
    // Removing our own controls must not cause another cleanup batch.
    h.childList([], [previous]);
    assert.equal(h.timers.length, 0);

    h.parent.append(h.link);
    h.childList([h.link, h.link]);
    h.flush();
    const current = assertControls(h.link);
    assert.notEqual(current, previous);
    assert.deepEqual(h.parent.children, [h.link, current]);
  }
  assert.equal(h.document.scanCount, scans);
});

test('moving a whole subtree preserves adjacent controls without duplicates', async () => {
  const h = await createMutationHarness();
  const controls = assertControls(h.link);
  const destination = createElementWrapper();
  h.document.body.append(destination);
  destination.append(h.parent);
  h.childList([h.parent], [h.parent]);
  h.flush();
  assert.equal(h.link.nextSibling, controls);
  assert.equal(controls.isConnected, true);
  assert.deepEqual(h.parent.children, [h.link, controls]);
});

test('subtree removal snapshots tracked anchors even without href or later ancestry', async () => {
  const h = await createMutationHarness();
  const controls = assertControls(h.link);
  const nestedRoot = createElementWrapper();
  const nested = createAnchorWrapper('https://files.example/nested');
  nestedRoot.append(nested);
  h.parent.append(nestedRoot);
  h.childList([nestedRoot]);
  h.flush();
  const nestedControls = assertControls(nested);
  const scans = h.document.scanCount;

  h.parent.remove();
  h.link.removeAttribute('href');
  h.childList([], [h.parent]);
  // Changes after removal delivery are no longer observed on the detached tree.
  h.link.remove();
  nestedRoot.remove();
  h.flush();
  assert.equal(controls.isConnected, false);
  assert.equal(nestedControls.isConnected, false);
  assert.equal(h.link.nextSibling, null);
  assert.equal(nested.nextSibling, null);
  assert.equal(h.document.scanCount, scans);

  h.parent.append(nestedRoot);
  h.document.body.append(h.parent);
  h.childList([h.parent]);
  h.flush();
  assert.notEqual(assertControls(nested), nestedControls);
  assert.deepEqual(nestedRoot.children, [nested, nested.nextSibling]);
});

test('pending removal uses current URL and controls after href changes', async () => {
  const h = await createMutationHarness();
  const original = assertControls(h.link);
  h.link.remove();
  h.childList([], [h.link]);
  h.parent.append(h.link);
  h.link.setAttribute('href', 'https://files.example/changed');
  h.observations[0].callback([{ type: 'attributes', attributeName: 'href', target: h.link }]);
  const replacement = assertControls(h.link);
  assert.notEqual(replacement, original);
  assert.equal(original.isConnected, false);
  h.childList([h.link]);
  h.flush();
  assert.equal(h.link.nextSibling, replacement, 'old cleanup must not remove current controls');
  click(replacement.children[1]);
  assert.equal(JSON.parse(h.requests[0].data).links, h.link.href);

  h.link.remove();
  h.childList([], [h.link]);
  h.link.setAttribute('href', 'https://unsupported.example/changed');
  h.parent.append(h.link);
  h.childList([h.link]);
  h.flush();
  assert.equal(replacement.isConnected, false);
  assert.equal(h.link.nextSibling, null);
});

test('href removal cleans controls and detached href changes cannot inject new controls', async () => {
  const h = await createMutationHarness();
  const original = assertControls(h.link);
  const mutateHref = () => h.observations[0].callback([{
    type: 'attributes', attributeName: 'href', target: h.link
  }]);
  h.link.removeAttribute('href');
  mutateHref();
  assert.equal(original.isConnected, false);
  assert.equal(h.link.nextSibling, null);

  h.link.remove();
  h.link.setAttribute('href', 'https://files.example/new');
  mutateHref();
  assert.equal(h.link.nextSibling, null);
  h.parent.append(h.link);
  h.childList([h.link]);
  h.flush();
  assertControls(h.link);
});

test('removal cleanup ignores untracked nodes, text, and injected controls', async () => {
  const h = await createMutationHarness();
  const controls = assertControls(h.link);
  const unrelated = createElementWrapper();
  unrelated.append(createAnchorWrapper('https://unsupported.example/no-controls'));
  h.childList([], [unrelated, controls, { nodeType: 3 }, null, {}, { nodeType: 1 }]);
  assert.equal(h.timers.length, 0);
  assert.equal(controls.scanCount, 0);
  assert.equal(h.link.nextSibling, controls);
  assert.equal(controls.isConnected, true);
});


test('cross-tab refresh reconciles idle controls and dynamic links without another request', async () => {
  const first = createHarness();
  const removed = createAnchorWrapper('https://files.example/old');
  const added = createAnchorWrapper('https://new.example/new');
  const second = createHarness({ sharedStorage: first.storage, links: [removed, added], immediateTimers: true });
  await settle();
  const original = assertControls(removed);
  const refresh = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(first.requests[0], 200, ['new.example']);
  await refresh;
  await settle();
  assert.equal(removed.nextSibling, null);
  assert.equal(original.isConnected, false);
  assertControls(added);
  const dynamic = createAnchorWrapper('https://new.example/dynamic');
  second.observations[0].callback([{ type: 'childList', removedNodes: [], addedNodes: [dynamic] }]);
  await settle();
  assertControls(dynamic);
  assert.equal(second.requests.length, 0);
  assert.deepEqual(second.alerts, []);
});

test('cross-tab older response cannot overwrite a newer successful refresh', async () => {
  const first = createHarness();
  const second = createHarness({ sharedStorage: first.storage });
  await settle();
  const older = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  const newer = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(second.requests[0], 200, ['new.example']);
  await newer;
  respondJson(first.requests[0], 200, ['old.example']);
  await older;
  await settle();
  assert.deepEqual(Array.from(storedHosts(first)), ['new.example']);
  assert.deepEqual(first.alerts, []);
});


function drainStorageEvents(events, reverse = false) {
  for (let round = 0; events.pending.length && round < 20; round++) events.flush(reverse);
  assert.equal(events.pending.length, 0, 'storage repair must converge without a notification loop');
}

test('cross-tab request ordering rejects stale successes and failures in either completion order', async t => {
  for (const newestFirst of [false, true]) {
    for (const [name, completeOld] of [['success', request => respondJson(request, 200, ['old.example'])], ...supportedHostFailures]) {
      await t.test(`${name}; ${newestFirst ? 'newer' : 'older'} finishes first`, async () => {
        const first = createHarness();
        const second = createHarness({ sharedStorage: first.storage });
        await settle();
        const older = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
        const newer = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
        const completeNew = () => respondJson(second.requests[0], 200, ['new.example']);
        (newestFirst ? completeNew : () => completeOld(first.requests[0]))();
        await settle();
        if (!newestFirst) assert.deepEqual(Array.from(storedHosts(first)), ['files.example']);
        (newestFirst ? () => completeOld(first.requests[0]) : completeNew)();
        await Promise.all([older, newer]);
        await settle();
        assert.deepEqual(Array.from(storedHosts(first)), ['new.example']);
        assert.deepEqual(first.alerts, []);
        assert.deepEqual(first.logs, []);
        assert.deepEqual(second.alerts, ['The supported-host list was refreshed.']);
        assert.equal(first.requests.length + second.requests.length, 2);
      });
    }
  }
});

test('cross-tab newest failure preserves cache and permits recovery without reviving old responses', async t => {
  for (const withCache of [false, true]) {
    for (const [name, fail] of supportedHostFailures) {
      await t.test(`${withCache ? 'cached' : 'empty'}: ${name}`, async () => {
        const savedSession = oauthSession(true);
        const first = createHarness({ storage: { ...savedSession, rdHosts: withCache ? ['files.example'] : [], rdHostsUpdated: 0 } });
        const link = createAnchorWrapper('https://new.example/file');
        const second = createHarness({ sharedStorage: first.storage, links: [link] });
        const manual = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
        assert.equal(first.requests.length, 1);
        assert.equal(second.requests.length, 2);
        fail(second.requests[1]);
        await manual;
        respondJson(first.requests[0], 200, ['old.example']);
        respondJson(second.requests[0], 200, ['old.example']);
        await settle();
        assert.deepEqual(Array.from(storedHosts(first)), withCache ? ['files.example'] : []);
        assert.equal(storedHostsUpdated(first), 0);
        assert.equal(second.alerts.length, 1);
        assert.match(second.alerts[0], /could not be refreshed/);
        assert.equal(first.alerts.length, 0);
        const retry = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
        respondJson(first.requests[1], 200, ['new.example']);
        await retry;
        await settle();
        assertControls(link);
        assert.deepEqual(Array.from(storedHosts(first)), ['new.example']);
        for (const [key, value] of Object.entries(savedSession)) assert.equal(first.storage.get(key), value, key);
      });
    }
  }
});

test('simultaneous same-clock requests converge after stale storage reads and reordered events', async t => {
  for (const reverse of [false, true]) {
    for (const newestFails of [false, true]) {
      await t.test(`${reverse ? 'reversed' : 'ordered'} events, newest ${newestFails ? 'fails' : 'succeeds'}`, async () => {
        const now = Date.now();
        const first = createHarness({ now, random: 0.1, isolatedStorageView: true });
        const secondLink = createAnchorWrapper('https://new.example/file');
        const second = createHarness({ now, random: 0.9, isolatedStorageView: true, sharedStorage: first.storage, links: [secondLink] });
        await settle();
        first.events.paused = true;
        const older = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
        const newer = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
        const requested = first.storage.get('rdSupportedHostsStateV1').requested;
        if (newestFails) second.requests[0].onerror();
        else respondJson(second.requests[0], 200, ['new.example']);
        await newer;
        const authoritative = structuredClone(first.storage.get('rdSupportedHostsStateV1'));
        // This writer has not received any remote events: its old cache write lands last.
        respondJson(first.requests[0], 200, ['old.example']);
        await older;
        drainStorageEvents(first.events, reverse);
        assert.deepEqual(structuredClone(first.storage.get('rdSupportedHostsStateV1')), authoritative);
        assert.deepEqual(structuredClone(first.storageView.get('rdSupportedHostsStateV1')), authoritative);
        assert.deepEqual(structuredClone(second.storageView.get('rdSupportedHostsStateV1')), authoritative);
        assert.deepEqual(first.storage.get('rdSupportedHostsStateV1').requested, requested);
        assert.deepEqual(Array.from(storedHosts(first)), newestFails ? ['files.example'] : ['new.example']);
        if (newestFails) assert.equal(secondLink.nextSibling, null);
        else assertControls(secondLink);
        assert.equal(first.requests.length + second.requests.length, 2);
      });
    }
  }
});

test('delayed cache notifications do not roll back newer controls or trigger needless rescans', async () => {
  const first = createHarness();
  const removed = createAnchorWrapper('https://files.example/old');
  const retained = createAnchorWrapper('https://keep.example/file');
  const added = createAnchorWrapper('https://new.example/file');
  const timers = [];
  const second = createHarness({ sharedStorage: first.storage, links: [removed, retained, added], setTimeout: (...args) => timers.push(args) });
  await settle();
  first.events.paused = true;
  let refresh = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(first.requests[0], 200, ['files.example', 'keep.example']);
  await refresh;
  drainStorageEvents(first.events);
  const controls = assertControls(retained);
  const button = controls.children[1];
  button.disabled = true;
  button.textContent = 'Sending…';
  refresh = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(first.requests[1], 200, ['keep.example', 'new.example']);
  await refresh;
  drainStorageEvents(first.events, true);
  assert.equal(removed.nextSibling, null);
  assertControls(added);
  assert.equal(retained.nextSibling, controls);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Sending…');
  const scans = second.document.scanCount;
  refresh = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(first.requests[2], 200, ['new.example', 'keep.example']);
  await refresh;
  drainStorageEvents(first.events, true);
  assert.equal(second.document.scanCount, scans, 'same host set should preserve controls without rescanning');
  assert.equal(timers.length, 0, 'host synchronization installs no polling/retry timers');
  assert.equal(second.events.listeners.filter(listener => listener.key === 'rdSupportedHostsStateV1').length, 2);
});

test('new tabs consume the atomic cache and a pending or abandoned tab cannot block recovery', async () => {
  const first = createHarness();
  await settle();
  const accepted = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(first.requests[0], 200, ['new.example']);
  await accepted;
  const snapshot = structuredClone(first.storage.get('rdSupportedHostsStateV1'));
  // A legacy tab may continue writing split values; upgraded tabs ignore them.
  first.storage.set('rdHosts', ['legacy.example']);
  first.storage.set('rdHostsUpdated', Date.now() + 1_000_000);
  const link = createAnchorWrapper('https://new.example/file');
  const second = createHarness({ sharedStorage: first.storage, links: [link], confirmResult: false });
  await settle();
  assertControls(link);
  assert.equal(second.requests.length, 0);
  second.menuCommands.get('Send all supported page links to RDT')();
  await settle();
  assert.match(second.confirmations.at(-1), /1 unique supported link/);
  // Leave one tab's request pending indefinitely, as if the tab closed.
  const abandoned = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  const retry = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(second.requests[0], 200, ['recovered.example']);
  await retry;
  await settle();
  assert.deepEqual(Array.from(storedHosts(first)), ['recovered.example']);
  assert.equal(link.nextSibling, null);
  assert.notDeepEqual(first.storage.get('rdSupportedHostsStateV1'), snapshot);
  first.requests[1].ontimeout();
  await abandoned;
  assert.equal(first.alerts.length, 1, 'late abandoned failure stays silent');
});

test('logical request clock advances even when wall clock moves backward', async () => {
  const first = createHarness({ now: Date.now() + 100_000 });
  const old = first.menuCommands.get('Refresh Real-Debrid supported hosts')();
  const clock = first.storage.get('rdSupportedHostsStateV1').requested.clock;
  const second = createHarness({ now: Date.now(), sharedStorage: first.storage });
  const current = second.menuCommands.get('Refresh Real-Debrid supported hosts')();
  assert.equal(first.storage.get('rdSupportedHostsStateV1').requested.clock, clock + 1);
  respondJson(second.requests[0], 200, ['new.example']);
  await current;
  respondJson(first.requests[0], 200, ['old.example']);
  await old;
  assert.deepEqual(Array.from(storedHosts(first)), ['new.example']);
});

test('loader without the new grant remains usable and explains how to enable live sync', async () => {
  const h = createHarness({ withoutValueListener: true });
  await settle();
  assert.match(h.logs[0].join(' '), /@grant GM_addValueChangeListener/);
  const old = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
  const current = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(h.requests[1], 200, ['new.example']);
  await current;
  respondJson(h.requests[0], 200, ['old.example']);
  await old;
  assert.deepEqual(Array.from(storedHosts(h)), ['new.example']);
  assert.deepEqual(h.alerts, ['The supported-host list was refreshed.']);
});

test('malformed shared cache falls back to legacy data and is replaced on refresh', async () => {
  const h = createHarness({ storage: { rdSupportedHostsStateV1: { requested: 'invalid', hosts: ['bad.example'] } } });
  await settle();
  const current = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(h.requests[0], 200, ['new.example']);
  await current;
  assert.deepEqual(Array.from(storedHosts(h)), ['new.example']);
  const state = h.storage.get('rdSupportedHostsStateV1');
  assert.equal(state.accepted, state.requested);
  assert.ok(state.updatedAt > 0);
});

test('warm and cold startup each scan the document once', async () => {
  for (const warm of [false, true]) {
    const link = createAnchorWrapper('https://files.example/a');
    const h = createHarness({ links: [link], storage: warm ? {} : { rdHosts: [], rdHostsUpdated: 0 },
      requestHandler(req) { respondJson(req, 200, ['files.example']); } });
    await settle();
    assertControls(link);
    assert.equal(h.document.scanCount, 1);
  }
});

test('a direct reconnect retires prior unlocks even without explicit disconnect', async t => {
  for (const status of [200, 401]) await t.test(String(status), async () => {
    const link = createAnchorWrapper('https://files.example/a');
    const h = createHarness({ links: [link], immediateTimers: true, storage: oauthSession(true) });
    await settle();
    await clickRealDebrid(link);
    const original = await pendingRequest(h, '/unrestrict/link');
    const connection = h.menuCommands.get(connectCommand)();
    await finishAuthorization(h);
    await connection;
    const saved = new Map(h.storage);
    respondJson(original, status, status === 401 ? { error_code: 8 } : { download: 'https://files.example/result' });
    await settle();
    assert.equal(h.requests.length, 4);
    assert.equal(h.popups[0].location.href, '');
    assert.equal(h.popups[0].closed, true);
    assert.deepEqual(h.storage, saved);
    assert.match(h.alerts.at(-1), /cancelled/);
  });
});

test('device login cannot inherit a prior refresh token on incomplete authorization', async () => {
  const h = createHarness({ storage: oauthSession(true), immediateTimers: true });
  const saved = new Map(h.storage);
  const connection = h.menuCommands.get(connectCommand)();
  respondToDeviceAuthorization(await pendingRequest(h, '/device/code'));
  respondToDeviceAuthorization(await pendingRequest(h, '/device/credentials'));
  respondJson(await pendingRequest(h, '/token'), 200, { access_token: 'different', expires_in: 3600 });
  await connection;
  assert.deepEqual(h.storage, saved);
  assert.match(h.alerts.at(-1), /incomplete/);
});

test('an aborted request releases the shared host request and permits recovery', async () => {
  const h = createHarness({ storage: { rdHosts: [], rdHostsUpdated: 0 } });
  h.requests[0].onabort();
  await settle();
  const refresh = h.menuCommands.get('Refresh Real-Debrid supported hosts')();
  respondJson(h.requests[1], 200, ['files.example']);
  await refresh;
  assert.deepEqual(Array.from(storedHosts(h)), ['files.example']);
});

// The device fixture grants 600 seconds. Move only the VM clock, with each
// in-flight response less than a second after its request. No real waits.
function expiryFixture(extra) {
  const timers = [];
  const options = { now: Date.now(), setTimeout: fn => timers.push(fn), ...extra };
  const deadline = options.now + 600_000;
  const h = createHarness(options);
  const at = offset => { options.now = deadline + offset; };
  const runPoll = async offset => {
    at(offset);
    assert.equal(timers.length, 1);
    timers.shift()();
    await settle();
  };
  return { h, at, runPoll };
}

for (const stage of ['poll timer', 'credentials', 'token']) {
  for (const offset of [-1, 0, 1]) {
    test(`device expiry: ${stage} at deadline ${offset} ms`, async () => {
      const { h, at, runPoll } = expiryFixture({
        storage: { ...oauthSession(true), rdOauthSessionGeneration: 'saved-generation' }
      });
      const saved = new Map(h.storage);
      const connection = h.menuCommands.get(connectCommand)();
      respondToDeviceAuthorization(await pendingRequest(h, '/device/code'));
      await settle();
      await runPoll(stage === 'poll timer' ? offset : -800);
      const valid = offset < 0;
      if (stage !== 'poll timer' || valid) {
        const credentials = await pendingRequest(h, '/device/credentials');
        at(stage === 'token' ? -400 : offset);
        respondToDeviceAuthorization(credentials);
        await settle();
      }
      if (stage === 'token' || valid) {
        const token = await pendingRequest(h, '/token');
        at(offset);
        respondToDeviceAuthorization(token);
      }
      const expectedRequests = valid ? 3 : { 'poll timer': 1, credentials: 2, token: 3 }[stage];
      assert.equal(h.requests.length, expectedRequests, 'expired authorization must not advance');
      await connection;
      assert.equal(h.popups[0].closed, true);
      if (valid) {
        assert.equal(h.storage.get('rdOauthAccessToken'), 'new-access-token');
        assert.notEqual(h.storage.get('rdOauthSessionGeneration'), 'saved-generation');
        assert.match(h.alerts.at(-1), /connected successfully/);
      } else {
        assert.deepEqual(h.storage, saved, 'expired authorization must not replace the prior session');
        assert.equal(h.storageWrites.filter(({ key }) => key.startsWith('rdOauth')).length, 0);
        assert.match(h.alerts.at(-1), /expired/i);
        assert.ok(!h.alerts.some(message => message.includes('connected successfully')));
      }
    });
  }
}

test('device expiry: late token cannot unlock a file or prevent a fresh login', async () => {
  const link = createAnchorWrapper('https://files.example/item');
  const { h, at, runPoll } = expiryFixture({ links: [link] });
  await settle();
  await clickRealDebrid(link);
  respondToDeviceAuthorization(await pendingRequest(h, '/device/code'));
  await settle();
  await runPoll(-800);
  respondToDeviceAuthorization(await pendingRequest(h, '/device/credentials'));
  const late = await pendingRequest(h, '/token');
  at(1);
  respondToDeviceAuthorization(late);
  await settle();
  assert.equal(h.requests.some(r => r.url.includes('/unrestrict/link')), false);
  assertDisconnected(h);
  assert.equal(h.storage.has('rdOauthSessionGeneration'), false);
  assert.equal(h.popups[0].closed, true);
  const retry = h.menuCommands.get(connectCommand)();
  respondToDeviceAuthorization(await pendingRequest(h, '/device/code', 1));
  await settle();
  await runPoll(2001);
  respondToDeviceAuthorization(await pendingRequest(h, '/device/credentials', 1));
  respondToDeviceAuthorization(await pendingRequest(h, '/token', 1));
  await retry;
  assert.equal(h.storage.get('rdOauthAccessToken'), 'new-access-token');
});
