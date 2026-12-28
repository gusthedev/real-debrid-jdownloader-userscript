'use strict';
const { test } = require('node:test');
const jobResponse = JSON.stringify({torrentId: '84e5f228-4e67-45cd-befb-0e95dbc342c6'});
const versionResponse = JSON.stringify({version: '2.0.147.0'});
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash, webcrypto } = require('node:crypto');
const source = readFileSync(join(__dirname, '..', 'real-debrid-jdownloader.user.js'), 'utf8');
const loader = readFileSync(join(__dirname, '..', 'real-debrid-jdownloader-loader.user.js'), 'utf8');
const version = source.match(/^\/\/ @version\s+(\S+)$/m)[1];
const sample = '<p><a href="https://files.example/item?t=opaque#part">North Pier.wav</a></p>';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => new Promise(resolve => setImmediate(resolve));
const controls = '[data-rd-jd-controls]';
const storage = () => ({
  data: new Map([['rdHosts', ['files.example']], ['rdHostsUpdated', Date.now()]]),
  listeners: []
});

async function waitUntil(ready) {
  const deadline = Date.now() + 2000;
  while (!ready() && Date.now() < deadline) await wait(10);
  assert.ok(ready(), 'Timed out waiting for ' + ready);
}

function holdDelay(h, delay) {
  const timeout = h.w.setTimeout.bind(h.w);
  let resume;
  h.w.setTimeout = (fn, ms, ...args) => ms === delay ? (resume = fn) : timeout(fn, ms, ...args);
  return async () => {
    assert.ok(resume);
    const step = resume;
    resume = null;
    step();
    await tick();
  };
}

async function page(t, markup = sample, shared = storage(), { crypto = webcrypto, script = source, info, url = 'https://page.example/library', prepare } = {}) {
  const dom = new JSDOM('<main>' + markup + '</main>', {
    url, runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  const d = w.document;
  const requests = [], prompts = [], menus = new Map(), popups = [], errors = [];
  let root;
  const shadow = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (options) {
    assert.equal(options.mode, 'closed');
    return (root = shadow.call(this, options));
  };
  w.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}]; };
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
  // jsdom only dispatches synthetic events. Simulate trusted input at the listener boundary.
  const handlers = new WeakMap();
  function captureInput(win) {
    const prototype = win.EventTarget.prototype;
    const listen = prototype.addEventListener;
    prototype.addEventListener = function (kind, listener, options) {
      if (kind === 'click' || (kind === 'keydown' && this === w)) handlers.set(this, listener);
      return listen.call(this, kind, listener, options);
    };
  }
  captureInput(w);
  const click = button => {
    assert.ok(button && !button.disabled, 'expected an enabled button');
    assert.ok(handlers.has(button), 'expected an interactive control');
    handlers.get(button)({isTrusted:true, currentTarget:button, stopPropagation(){}, preventDefault(){}});
  };
  const prevented = link => {
    let blocked = false;
    handlers.get(link)({ isTrusted: true, currentTarget: link, preventDefault() { blocked = true; } });
    return blocked;
  };
  const key = (code, target = d.body) => handlers.get(w)({
    isTrusted:true, target, code, altKey:true, shiftKey:true, preventDefault(){}
  });
  Object.defineProperty(w, 'crypto', { value:crypto });
  Object.assign(w, {
    TextEncoder,
    RD_JD_CONFIG: { rdtBase: 'https://rdt.example/', excludedDomains: [] },
    GM_getValue: (key, fallback) => shared.data.has(key) ? structuredClone(shared.data.get(key)) : fallback,
    GM_deleteValue: key => shared.data.delete(key),
    GM_setValue(key, value) {
      shared.data.set(key, structuredClone(value));
      shared.listeners.filter(l => l.key === key && l.w !== w).forEach(l => l.callback(key, null, value, true));
    },
    GM_registerMenuCommand: (name, handler) => menus.set(name, handler),
    GM_addValueChangeListener: (key, callback) => shared.listeners.push({w,key,callback}),
    GM_xmlhttpRequest: request => requests.push(request),
    confirm(text) { prompts.push(text); return true; },
    alert(text) { errors.push(text); },
    open() {
      const popup = new JSDOM('').window;
      captureInput(popup);
      popups.push(popup);
      return popup;
    }
  });
  w.addEventListener('error', event => errors.push(event.message));
  t.after(() => {
    popups.forEach(p => p.close());
    w.close();
    assert.deepEqual(errors, []);
  });
  if (info) w.GM_info = info;
  prepare?.(w);
  w.eval(script);
  await tick();
  const get = s => root.querySelector(s);
  const action = text => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  const useRDT = () => menus.get('Send all supported page links to RDT')();
  const rdt = () => d.querySelector(controls + ' button + button');
  const rd = () => d.querySelector(controls + ' button:first-child');
  const respond = (request, responseText = jobResponse) => request.onload({ status:200, responseText, finalUrl:request.url });
  return { w, d, prevented, requests, prompts, menus, popups, root, get, action, click, key, rdt, rd, respond, shared, useRDT };
}

test('copied rows, detached controls, moves, and unsupported substitutions reconcile without orphan buttons', async t => {
  const {d, click, requests, rdt, rd} = await page(t);
  const p = d.querySelector('p');
  const copy = p.cloneNode(true);
  p.after(copy);
  await wait(200);
  assert.equal(copy.querySelectorAll('button').length, 2);
  assert.equal(copy.querySelector('button').textContent, 'Download');
  const original = rdt();
  original.parentNode.remove();
  await wait(200);
  assert.equal(rdt(), original);
  const link = p.querySelector('a');
  link.removeAttribute('href');
  click(rdt());
  assert.equal(p.querySelector(controls), null);
  copy.querySelector('a').href = 'https://unsupported.example/';
  click(rd());
  assert.equal(requests.length, 0);
  assert.equal(d.querySelector(controls), null);
});

test('YouTube destinations have no inline or batch actions even when advertised as supported', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['youtube.com', 'music.youtube.com', 'youtu.be', 'youtube-nocookie.com', 'files.example']);
  const urls = [
    'https://youtube.com/watch?v=example', 'https://www.YouTube.com./shorts/example',
    'https://music.youtube.com/watch?v=example', 'https://m.youtube.com/live/example',
    'https://youtu.be/example?t=2', 'https://www.youtube-nocookie.com/embed/example'
  ];
  const other = 'https://youtube.com.files.example/file?ref=youtu.be#youtube.com';
  const h = await page(t, [...urls, other].map(url => '<p><a href="' + url + '">Video</a></p>').join(''), shared);
  assert.equal(h.d.querySelectorAll(controls).length, 1);
  assert.equal(h.d.querySelector(controls).previousElementSibling.href, other);
  assert.equal(h.get('.dock').textContent, '1 link');
  h.key('KeyS');
  assert.equal(h.get('footer .primary').textContent, 'Download 1 locally');
  await h.useRDT();
  assert.equal(h.get('footer .primary').textContent, 'Send 1 to RDT');
  assert.equal(h.requests.length, 0);
});

test('changing an existing link to YouTube removes stale controls and keeps the video link usable', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['files.example', 'youtube.com']);
  const h = await page(t, sample, shared);
  const link = h.d.querySelector('a');
  link.href = 'https://www.youtube.com/watch?v=example';
  await wait(200);
  assert.equal(h.d.querySelector(controls), null);
  assert.equal(h.get('.dock').hidden, true);
  assert.equal(link.href, 'https://www.youtube.com/watch?v=example');
  link.href = 'https://files.example/again';
  await wait(200);
  assert.equal(h.d.querySelectorAll(controls + ' button').length, 2);
});

test('inline send coordinates with repeated links and other tabs, retaining only URL digests', async t => {
  const shared = storage();
  const a = await page(t, sample.repeat(2), shared);
  const b = await page(t, sample, shared);
  a.rdt().click();
  assert.equal(a.requests.length, 0, 'scripts cannot trigger privileged sends');
  a.click(a.rdt());
  assert.ok([...a.d.querySelectorAll(controls + ' button:last-child')].every(x => x.disabled));
  await waitUntil(() => a.requests.length > 0);
  assert.equal(a.requests.length, 1);
  assert.equal(b.rdt().disabled, true);
  a.respond(a.requests[0]);
  await tick();
  assert.equal(a.rdt().textContent, '✓ Accepted');
  assert.equal(b.rdt().textContent, '✓ Accepted');
  const ledger = shared.data.get('rdJd.recent.v1');
  assert.equal(ledger.length, 1);
  assert.match(ledger[0].key, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(ledger), /files.example|opaque|North Pier/);
  await b.useRDT();
  assert.equal(b.get('.primary').disabled, true);
  assert.equal(b.requests.length, 0);
  b.w.confirm = () => false;
  b.click(b.rdt());
  assert.equal(b.requests.length, 0);
});

test('selection excludes hidden rows, groups duplicates and rechecks before sending', async t => {
  const h = await page(t, sample.repeat(2) + '<a href="https://files.example/b">Notes</a><a hidden href="https://files.example/c">Hidden</a>');
  await h.useRDT();
  const boxes = h.root.querySelectorAll('.row input');
  assert.deepEqual([...boxes].map(c => c.checked), [true,true,false]);
  boxes[1].click();
  assert.equal(h.get('.primary').textContent, 'Send 1 to RDT');
  h.click(h.get('.primary'));
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  assert.equal(JSON.parse(h.requests[0].data).links, 'https://files.example/item?t=opaque#part');
  h.respond(h.requests[0]);
  await tick();
  await h.useRDT();
  h.click(h.get('.primary'));
  h.d.querySelector('a[href$="/b"]').href = 'https://files.example/changed';
  await wait(155);
  assert.equal(h.requests.length, 1);
  assert.equal(h.prompts.length, 2);
  h.click(h.action('History'));
  assert.match(h.get('section').textContent, /North Pier.*accepted/);
});

test('timeouts are uncertain, rejected requests are retryable, and failures never imply success', async t => {
  const h = await page(t);
  h.click(h.rdt());
  await waitUntil(() => h.requests.length > 0);
  h.requests[0].onload({status:403});
  await tick();
  assert.equal(h.rdt().textContent, 'Retry RDT');
  h.click(h.rdt());
  await waitUntil(() => h.requests.length > 1);
  h.requests[1].ontimeout();
  await tick();
  assert.equal(h.rdt().textContent, 'Check RDT');
  await h.useRDT();
  assert.equal(h.get('.primary').disabled, true);
  h.w.confirm = () => false;
  h.click(h.rdt());
  assert.equal(h.requests.length, 2);
});

const loaderKey = 'rdJd.loaderRelease.v1';
const publishedKey = 'rdJd.publishedLoader.v1';
const loaderInfo = (version, lastModified) => ({ version: '5.4.0', script: { version, lastModified } });

test('Settings keeps each tab’s loader and active core separate from shared updates', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, { version: '1.3.3', lastAttempt: Date.now() });
  const prefix = 'rdJdLoader.sharedCore.';
  const a = await page(t, sample, shared, { script: loader, info: loaderInfo('1.3.2') });
  const b = await page(t, sample, shared, { script: loader, info: loaderInfo('1.3.3') });
  for (const tab of [a, b]) {
    tab.key('KeyJ');
    tab.click(tab.action('Settings'));
    assert.match(tab.get('section').textContent, /Available core unknown/);
    assert.match(tab.get('section').textContent, /Last successful core check pending/);
    assert.equal(tab.requests.length, 0);
  }
  // Trigger the hourly check in a third page. No live repository or network.
  shared.data.set(prefix + 'lastAttempt.v1', 0);
  const c = await page(t, sample, shared, { script: loader });
  await waitUntil(() => c.requests.length > 0);
  assert.equal(c.requests.length, 1);
  assert.match(c.requests[0].url, /^https:\/\/api\.github\.com\//);
  c.key('KeyJ');
  c.click(c.action('Settings'));
  const update = '9.9.9';
  c.respond(c.requests[0], source.replaceAll(version, update));
  for (const [tab, running] of [[a, '1.3.2'], [b, '1.3.3'], [c, 'unknown']]) {
    const text = tab.get('section').textContent;
    assert.ok(text.includes('Loader ' + running + ' · Active core ' + version));
    assert.equal(text.includes('Loader 1.3.3 installed · Reload this tab'), tab === a);
    assert.ok(text.includes('Available core ' + update + ' · Reload to use it'));
    assert.ok(text.includes('Last successful core check ' + new Date(shared.data.get(prefix + 'status.v1').lastSuccess).toLocaleString()));
    assert.equal(tab.d.querySelectorAll(controls).length, 1);
  }
  const next = await page(t, sample, shared, { script: loader, info: loaderInfo('1.3.3') });
  next.key('KeyJ');
  next.click(next.action('Settings'));
  assert.ok(next.get('section').textContent.includes('Loader 1.3.3 · Active core ' + update));
  assert.doesNotMatch(next.get('section').textContent, /Reload/);
  assert.equal(next.d.querySelectorAll(controls).length, 1);
  assert.equal(next.requests.length, 0);
});

function loaderPage(t, shared = liveStorage()) {
  return page(t, sample, shared, { script: loader, info: loaderInfo('1.3.4', 100) });
}

test('one tab finds a published loader in Settings and only reports installation with local evidence', async t => {
  const h = await loaderPage(t);
  h.key('KeyJ');
  assert.equal(h.requests.length, 0);
  h.click(h.action('Settings'));
  const field = h.get('section select');
  field.focus();
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].url, /\/loader-version\.txt\?ref=main$/);
  h.respond(h.requests[0], '1.3.10\n');
  await tick();
  const text = () => h.get('section').textContent;
  assert.match(text(), /Loader 1\.3\.10 available/);
  assert.doesNotMatch(text(), /installed|Reload this tab/);
  assert.equal(h.root.activeElement, field);
  assert.equal(h.shared.data.get(loaderKey).version, '1.3.4');
  h.click(h.action('Quick actions'));
  h.click(h.action('Settings'));
  assert.match(text(), /Loader 1\.3\.10 available/);
  h.w.GM_info.script.version = '1.3.10';
  h.w.GM_info.script.lastModified = 200;
  h.w.dispatchEvent(new h.w.Event('focus'));
  assert.match(text(), /Loader 1\.3\.4 · Active core/);
  assert.match(text(), /Loader 1\.3\.10 installed · Reload this tab/);
  assert.doesNotMatch(text(), /1\.3\.10 available/);
  assert.equal(h.popups.length, 0);
  assert.equal(h.requests.length, 1);
});

test('Settings shares hourly checks, allows a manual refresh, and retains the last result offline', async t => {
  const shared = liveStorage();
  const a = await loaderPage(t, shared);
  const b = await loaderPage(t, shared);
  const settings = tab => tab.menus.get('Downloader settings and diagnostics')();
  settings(a);
  settings(b);
  await waitUntil(() => a.requests.length + b.requests.length > 0);
  assert.equal(a.requests.length + b.requests.length, 1);
  const first = a.requests[0] || b.requests[0];
  a.respond(first, '1.3.4');
  await tick();
  for (const tab of [a,b]) {
    assert.match(tab.get('section').textContent, /Published loader 1\.3\.4/);
    assert.doesNotMatch(tab.get('section').textContent, /available ·|Reload this tab/);
    settings(tab);
  }
  await wait(140);
  assert.equal(a.requests.length + b.requests.length, 1);
  a.click(a.action('Check loader now'));
  assert.ok(a.action('Check loader now').disabled);
  await waitUntil(() => a.requests.length + b.requests.length === 2);
  a.respond(a.requests.at(-1), '1.4.0');
  await tick();
  assert.match(b.get('section').textContent, /Loader 1\.4\.0 available/);
  shared.data.get(publishedKey).lastAttempt -= 3600_000;
  settings(b);
  await waitUntil(() => a.requests.length + b.requests.length === 3);
  assert.equal(a.requests.length + b.requests.length, 3);
  b.requests.at(-1).onerror();
  await tick();
  assert.match(b.get('section').textContent, /check failed/i);
  assert.match(b.get('section').textContent, /1\.4\.0/);
  assert.doesNotMatch(b.get('section').textContent, /installed|Reload this tab/);
  settings(a);
  await wait(140);
  assert.equal(a.requests.length + b.requests.length, 3);
  assert.equal(shared.data.get('rdJdLoader.sharedCore.source.v1'), source);
});

test('loader checks respect a new exclusion and ignore stale responses after another tab takes over', async t => {
  const shared = liveStorage();
  const h = await loaderPage(t, shared);
  const open = () => h.menus.get('Downloader settings and diagnostics')();
  open();
  shared.data.set(profileKey, blocked);
  await wait(140);
  assert.equal(h.requests.length, 0);
  shared.data.set(profileKey, approved);
  h.w.dispatchEvent(new h.w.Event('focus'));
  open();
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  h.w.GM_setValue(publishedKey, { version:'2.0.0', lastAttempt:Date.now() });
  h.respond(h.requests[0], '1.3.5');
  await tick();
  assert.equal(shared.data.get(publishedKey).version, '2.0.0');
  assert.match(h.get('section').textContent, /Loader 2\.0\.0 available/);
});

test('a newer loader updates open Settings without redrawing controls or making a request', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, { version:'1.3.10', lastAttempt:Date.now() });
  const open = v => page(t, sample, shared, { script: loader, info: loaderInfo(v) });
  const old = await open('1.3.9');
  old.menus.get('Downloader settings and diagnostics')();
  const select = old.get('section select');
  select.focus();
  assert.doesNotMatch(old.get('section').textContent, /installed|Reload/);
  const current = await open('1.3.10');
  assert.match(old.get('section').textContent, /Loader 1\.3\.10 installed · Reload this tab/);
  assert.equal(old.root.activeElement, select);
  current.menus.get('Downloader settings and diagnostics')();
  assert.doesNotMatch(current.get('section').textContent, /installed|Reload/);
  const release = shared.data.get(loaderKey);
  await open('1.3.9');
  await open('1.3.10');
  await wait(130);
  assert.equal(shared.data.get(loaderKey), release, 'old or identical observations never rewrite storage');
  assert.equal(old.requests.length + current.requests.length + old.popups.length, 0);
});

test('OAuth menu and wakeups never start GitHub checks, and an abandoned check expires without polling', async t => {
  const shared = liveStorage();
  const tab = await loaderPage(t, shared);
  tab.menus.get('Connect or reconnect Real-Debrid (OAuth)')();
  assert.equal(tab.root.activeElement, tab.action('Connect'));
  tab.w.dispatchEvent(new tab.w.Event('focus'));
  tab.d.dispatchEvent(new tab.w.Event('visibilitychange'));
  await wait(135);
  assert.equal(tab.requests.length, 0);
  assert.equal(shared.data.has(publishedKey), false);
  // The fixture only sends change events to other tabs.
  const peer = await loaderPage(t, shared);
  peer.w.GM_setValue(publishedKey, { owner:'gone', until:Date.now() + 55 });
  assert.ok(tab.action('Check loader now').disabled);
  await wait(100);
  assert.equal(tab.action('Check loader now').disabled, false);
  assert.match(tab.get('section').textContent, /Loader check failed/);
  assert.equal(tab.requests.length, 0);
});

test('an old loader without the lookup API keeps its existing reload notice and needs no new permission', async t => {
  const shared = liveStorage();
  const legacy = loader.replace('    fetchLoaderVersion,', '');
  const h = await page(t, sample, shared, { script:legacy, info:loaderInfo('1.3.3') });
  h.menus.get('Downloader settings and diagnostics')();
  assert.match(h.get('section').textContent, /Same-tab checks require loader 1\.3\.4/);
  assert.equal(h.action('Check loader now'), undefined);
  await loaderPage(t, shared);
  assert.match(h.get('section').textContent, /Loader 1\.3\.4 installed · Reload/);
  assert.doesNotMatch(h.get('section').textContent, /Same-tab checks require/);
  assert.equal(h.requests.length, 0);
});

test('a verified downgrade moves the reload notice to the tab still running the higher version', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, {version: '1.3.3', lastAttempt: Date.now()});
  const start = (v, stamp) => page(t, sample, shared, { script: loader, info: loaderInfo(v, stamp) });
  const old = await start('1.3.2', 100);
  old.menus.get('Downloader settings and diagnostics')();
  const higher = await start('1.3.3', 200);
  higher.menus.get('Downloader settings and diagnostics')();
  const field = higher.get('section select');
  field.focus();
  const outdated = shared.data.get(loaderKey);
  assert.match(old.get('section').textContent, /Loader 1\.3\.3 installed/);
  const restored = await start('1.3.2', 300);
  restored.menus.get('Downloader settings and diagnostics')();
  const text = () => higher.get('section').textContent;
  assert.match(text(), /Loader 1\.3\.3 · Active core/);
  assert.match(text(), /Loader 1\.3\.2 installed · Reload this tab/);
  assert.doesNotMatch(text(), /1\.3\.3 available/);
  assert.equal(higher.root.activeElement, field);
  await start('1.3.3', 200);
  for (const listener of shared.listeners.filter(l => l.key === loaderKey)) {
    listener.callback(loaderKey, null, outdated, true);
  }
  for (const tab of [restored, old]) {
    assert.doesNotMatch(tab.get('section').textContent, /installed|Reload/);
    assert.match(tab.get('section').textContent, /Loader 1\.3\.3 available/);
  }
  assert.match(text(), /Loader 1\.3\.2 installed · Reload this tab/);
  assert.deepEqual(shared.data.get(loaderKey), { version: '1.3.2', lastModified: 300 });
  await start('1.3.3', 400);
  assert.doesNotMatch(text(), /installed|Reload/);
  assert.equal(higher.requests.length + old.requests.length + restored.requests.length, 0);
});

test('live Tampermonkey metadata can verify a downgrade even when a manual release check fails', async t => {
  const h = await loaderPage(t);
  h.menus.get('Downloader settings and diagnostics')();
  await waitUntil(() => h.requests.length === 1);
  h.respond(h.requests[0], '1.3.3');
  await tick();
  const text = () => h.get('section').textContent;
  assert.match(text(), /Published loader 1\.3\.3/);
  assert.doesNotMatch(text(), /installed|Reload/);
  for (const lastModified of [undefined, 0, 90, 100, 200]) {
    h.w.GM_info.script = { version:'1.3.3', lastModified };
    h.w.dispatchEvent(new h.w.Event('focus'));
    assert.equal(text().includes('Loader 1.3.3 installed · Reload this tab'), lastModified === 200);
  }
  h.click(h.action('Check loader now'));
  await waitUntil(() => h.requests.length === 2);
  h.requests[1].onerror();
  await tick();
  assert.match(text(), /Loader check failed/);
  assert.match(text(), /Loader 1\.3\.4 · Active core/);
  assert.match(text(), /Loader 1\.3\.3 installed · Reload this tab/);
  assert.equal(h.requests.length, 2);
});

test('a lower saved loader requires two valid installation dates and a later install', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, { version:'1.4.4', lastAttempt:Date.now() });
  const open = stamp => page(t, sample, shared, { script:loader, info:loaderInfo('1.4.4', stamp) });
  const dated = await open(200);
  const undated = await open();
  for (const tab of [dated, undated]) tab.menus.get('Downloader settings and diagnostics')();
  for (const lastModified of [undefined, -1, '300', 100, 200, 300]) {
    shared.data.set(loaderKey, {version:'1.4.3', lastModified});
    for (const tab of [dated, undated]) {
      tab.d.dispatchEvent(new tab.w.Event('visibilitychange'));
      assert.equal(tab.get('section').textContent.includes('Reload this tab'), tab === dated && lastModified === 300);
    }
  }
  assert.equal(dated.requests.length + undated.requests.length, 0);
});

test('Settings rechecks missed loader changes on resume and ignores unusable release data', async t => {
  const shared = liveStorage();
  const tab = await page(t, sample, shared, { script: loader, info: loaderInfo('1.3.3') });
  tab.menus.get('Downloader settings and diagnostics')();
  for (const event of ['focus', 'visibilitychange', 'pageshow']) {
    const target = event === 'visibilitychange' ? tab.d : tab.w;
    shared.data.set(loaderKey, { version: '1.4.0' });
    target.dispatchEvent(new tab.w.Event(event));
    assert.match(tab.get('section').textContent, /Loader 1\.4\.0 installed/);
    shared.data.set(loaderKey, { version: 'invalid' });
    target.dispatchEvent(new tab.w.Event(event));
    assert.doesNotMatch(tab.get('section').textContent, /installed|Reload|invalid/);
  }
  assert.equal(tab.requests.length, 0);
});

test('loader notices are local to the installation and optional when version sharing fails', async t => {
  const shared = liveStorage();
  const start = (store, v) => page(t, sample, store, { script: loader, info: loaderInfo(v) });
  const tab = await start(shared, '1.3.3');
  tab.menus.get('Downloader settings and diagnostics')();
  await start(liveStorage(), '1.4.0');
  await start(shared, '1.4.0-beta.1');
  assert.doesNotMatch(tab.get('section').textContent, /installed|Reload/);
  const set = shared.data.set.bind(shared.data);
  shared.data.set = (key, value) => {
    if (key === loaderKey) throw new Error('write unavailable');
    return set(key, value);
  };
  const next = await start(shared, '1.4.0');
  assert.equal(next.d.querySelectorAll(controls).length, 1);
  const get = shared.data.get.bind(shared.data);
  shared.data.get = key => {
    if (key === loaderKey) throw new Error('read unavailable');
    return get(key);
  };
  next.menus.get('Downloader settings and diagnostics')();
  assert.match(next.get('section').textContent, /Loader 1\.4\.0 · Active core/);
  assert.doesNotMatch(next.get('section').textContent, /installed|Reload/);
  assert.equal(next.requests.length, 0);
});

test('the native loader routes the core connection probe only to the approved private endpoint', async t => {
  const shared = storage();
  const rdtBase = 'https://private.invalid:8123/base/';
  shared.data.set('rdJdLoader.profile.v1', { rdtBase, authorizedHost: 'private.invalid', excludedDomains: [] });
  shared.data.set('rdJdLoader.sharedCore.source.v1', source);
  shared.data.set('rdJdLoader.sharedCore.lastAttempt.v1', Date.now());
  shared.data.set('rdOauthAccessToken', 'synthetic-token');
  const h = await page(t, sample, shared, { script: loader });
  h.key('KeyJ');
  h.click(h.action('Settings'));
  h.click(h.action('Test connection'));
  assert.equal(h.requests.length, 1);
  const [probe] = h.requests;
  assert.equal(probe.url, rdtBase + 'Api/Settings/Version');
  assert.equal(probe.method, 'GET');
  assert.equal(probe.redirect, 'error');
  assert.equal(probe.data, undefined);
  assert.doesNotMatch(JSON.stringify(probe), /synthetic-token/);
  h.respond(probe, versionResponse);
  await tick();
  assert.match(h.get('section').textContent, /Connected · 2\.0\.147\.0/);
  assert.doesNotMatch(h.root.textContent, /private\.invalid/);
});

test('excluded pages and a host discovery outage do not reject an update', async t => {
  const shared = storage();
  shared.data.clear();
  shared.data.set('rdJdLoader.sharedCore.source.v1', source);
  shared.data.set('rdJdLoader.sharedCore.lastAttempt.v1', Date.now());
  const profile = {rdtBase:'https://rdt.example/', authorizedHost:'rdt.example', excludedDomains:['page.example']};
  shared.data.set('rdJdLoader.profile.v1', profile);
  const excluded = await page(t, sample, shared, { script: loader });
  assert.equal(excluded.root, undefined);
  shared.data.set('rdJdLoader.profile.v1', {...profile, excludedDomains:[]});
  const h = await page(t, sample, shared, { script: loader });
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].url, /hosts\/domains/);
  h.requests[0].onerror({});
  await tick();
  assert.equal(shared.data.get('rdJdLoader.sharedCore.source.v1'), source);
  assert.equal(shared.data.has('rdJdLoader.sharedCore.status.v1'), false);
});

test('keyboard navigation, display preferences, diagnostics and focus return', async t => {
  const h = await page(t);
  h.key('KeyJ', h.d.createElement('input'));
  assert.equal(h.get('dialog').open, false);
  h.get('.dock').focus();
  h.key('KeyJ');
  assert.equal(h.get('dialog').open, true);
  h.click(h.action('Settings'));
  assert.ok(h.get('section').textContent.includes('Loader unknown · Active core ' + version));
  assert.match(h.get('section').textContent, /local loader to 1\.2\.0/);
  const setMode = mode => {
    const select = h.get('section select');
    select.value = mode;
    select.dispatchEvent(new h.w.Event('change'));
  };
  setMode('compact');
  assert.equal(h.rdt().textContent, 'RDT');
  assert.match(h.rdt().getAttribute('aria-label'), /RDT/);
  setMode('hidden');
  assert.equal(h.rdt().parentNode.hidden, true);
  assert.equal(h.shared.data.get('rdJd.display.page.example'), 'hidden');
  setMode('full');
  h.click(h.action('Test connection'));
  assert.equal(h.requests[0].data, undefined);
  h.respond(h.requests[0], versionResponse);
  await tick();
  assert.match(h.get('section').textContent, /Connected · 2\.0\.147\.0/);
  assert.doesNotMatch(h.root.textContent, /rdt.example/);
  h.click(h.action('Close'));
  assert.equal(h.root.activeElement, h.get('.dock'));
});

test('multiple results retain filenames, size and safe destinations and can be reopened without unlocking twice', async t => {
  const shared = localStorageFixture();
  const h = await page(t, sample, shared);
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  h.popups[0].document.body.replaceChildren = () => { throw new Error('popup unavailable'); };
  h.respond(h.requests[0], JSON.stringify([
    {download:'https://files.example/1',filename:'<b>Track</b>',filesize:1048576},
    {download:'https://files.example/1'},
    {download:'https://files.example/2'},
    {download:'invalid'}
  ]));
  await tick();
  assert.equal(h.rd().textContent, 'Files');
  h.click(h.rd());
  assert.equal(h.requests.length, 1);
  const result = h.popups[1].document;
  assert.equal(result.querySelectorAll('a').length, 2);
  assert.equal(result.querySelector('b'), null);
  assert.match(result.body.textContent, /<b>Track<\/b> · 1 MiB/);
  assert.match(result.body.textContent, /Download 2/);
});

test('two near-simultaneous clicks in different tabs produce one POST with shared storage', async t => {
  const shared = storage();
  const a = await page(t, sample, shared);
  const b = await page(t, sample, shared);
  a.click(a.rdt());
  b.click(b.rdt());
  await waitUntil(() => a.requests.length + b.requests.length > 0);
  const submitted = [...a.requests, ...b.requests];
  assert.equal(submitted.length, 1);
  a.respond(submitted[0]);
  await tick();
  assert.equal(a.rdt().textContent, '✓ Accepted');
  assert.equal(b.rdt().textContent, '✓ Accepted');
});

test('abandoned sends become uncertain, then expire, without an automatic retry', async t => {
  const shared = storage();
  const a = await page(t, sample, shared);
  a.click(a.rdt());
  await waitUntil(() => a.requests.length > 0);
  const claim = shared.data.get('rdJd.recent.v1')[0];
  assert.equal(claim.state, 'sending');
  claim.busyUntil = Date.now() - 1;
  const b = await page(t, sample, shared);
  await wait(30);
  assert.equal(b.rdt().textContent, 'Check RDT');
  await b.useRDT();
  assert.equal(b.get('.primary').disabled, true);
  claim.until = Date.now() - 1;
  const c = await page(t, sample, shared);
  assert.equal(c.rdt().textContent, 'Send to RDT');
  assert.deepEqual(shared.data.get('rdJd.recent.v1'), []);
  assert.equal(b.requests.length + c.requests.length, 0);
});

test('independent files become separate jobs preserving distinct signatures and fragments', async t => {
  const h = await page(t, sample.repeat(2) + sample.replace('opaque#part', 'other#part') + sample.replace('#part', '#different'));
  await h.useRDT();
  h.click(h.get('.primary'));
  for (const [n, tail] of ['opaque#part', 'other#part', 'opaque#different'].entries()) {
    await waitUntil(() => h.requests.length > n);
    assert.equal(h.requests.length, n + 1);
    assert.equal(JSON.parse(h.requests[n].data).links, 'https://files.example/item?t=' + tail);
    h.respond(h.requests[n]);
  }
  await tick();
  assert.equal(h.get('.primary').disabled, true);
});

function archive(host, parts, suffix, title = 'Studio.Session') {
  return parts.map(part => {
    const url = 'https://' + host + '/file/id/' + title + '.part' + part + '.rar' + suffix;
    return '<a href="' + url + '">' + url + '</a>';
  }).join('');
}

test('archive paths: unrelated folders stay unchecked for both destinations and warn before manual submission', async t => {
  const h = await page(t, '<a href="https://files.example/folder-A/Archive.part1.rar">One</a>' +
    '<a href="https://files.example/folder-B/Archive.part2.rar">Two</a>' + sample);
  h.w.confirm = message => { h.prompts.push(message); return false; };
  for (const local of [true, false]) {
    if (local) h.key('KeyS');
    else await h.useRDT();
    const checked = [...h.root.querySelectorAll('.row input:checked')];
    assert.equal(checked.length, 1, 'only the unrelated standalone file should be selected');
    assert.match(checked[0].closest('.row').textContent, /North Pier/);
    assert.match(h.get('.bundle .warn').textContent, /different folders/i);
    h.click(h.get('footer .primary'));
    assert.doesNotMatch(h.prompts.at(-1), /different folders/i);
    h.click(h.get('.bundle .primary'));
    assert.match(h.prompts.at(-1), /different folders/i);
    assert.match(h.prompts.at(-1), local ? /locally/ : /RDT/);
    h.click(h.get('.bundle button'));
    assert.equal(h.root.querySelectorAll('.row input:checked').length, 2);
    h.click(h.get('footer .primary'));
    assert.match(h.prompts.at(-1), /different folders/i);
    assert.match(h.prompts.at(-1), local ? /locally/ : /RDT/);
  }
  assert.equal(h.requests.length, 0);
  assert.equal(h.popups.length, 0);
});

test('archive paths: a late collision clears automatic picks but leaves deliberate choices alone', async t => {
  const h = await page(t, '<a href="https://files.example/a/Archive.part1.rar">One</a>' + sample);
  h.key('KeyS');
  const checked = () => h.root.querySelectorAll('.row input:checked').length;
  assert.equal(checked(), 2);
  h.d.querySelector('main').insertAdjacentHTML('beforeend',
    '<a href="https://files.example/b/Archive.part2.rar">Two</a>');
  await wait(200);
  assert.match(h.get('.bundle .warn').textContent, /different folders/i);
  assert.equal(checked(), 1);
  h.get('.row input').click();
  assert.equal(checked(), 2);
  h.click(h.get('.bundle button'));
  assert.equal(checked(), 2);
  const target = h.get('.destination select');
  target.value = 'rdt';
  target.dispatchEvent(new h.w.Event('change'));
  assert.equal(checked(), 2);
});

test('archive paths: matching parents ignore query and fragment differences and preserve signed URLs', async t => {
  const urls = [1, 2].map(n => 'https://files.example/set%2Fone/Archive.part' + n + '.rar?sig=A%2BB&n=' + n + '#v' + n);
  const h = await page(t, [urls[1], urls[0], urls[0]].map(url => '<a href="' + url + '">File</a>').join(''));
  await h.useRDT();
  assert.equal(h.get('.bundle .warn'), null);
  assert.equal(h.root.querySelectorAll('.row input:checked').length, 2);
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(JSON.parse(h.requests[0].data).links.split('\r\n'), urls);
  h.respond(h.requests[0]);
  await tick();
});

test('archive paths: per-file IDs keep one ordered bundle per mirror and a confirmed host action', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['one.example', 'two.example']);
  const path = (host, n) => host === 'one'
    ? 'https://one.example/file/' + String(n).repeat(32) + '/Mix.part' + n + '.rar.html'
    : 'https://two.example/view/X7AH48R31D9B' + n + '/Mix.part' + n + '.rar';
  const h = await page(t, ['one', 'two'].flatMap(host => [2, 1].map(n =>
    '<a href="' + path(host, n) + '">Mirror</a>')).join(''), shared);
  await h.useRDT();
  assert.equal(h.root.querySelectorAll('.bundle').length, 2);
  assert.equal(h.root.querySelectorAll('.row input:checked').length, 0);
  h.get('.bar input').click();
  h.w.confirm = message => { h.prompts.push(message); return false; };
  h.click(h.get('footer .primary'));
  assert.match(h.prompts.at(-1), /different folders/i);
  assert.match(h.prompts.at(-1), /Multiple hosts/);
  h.w.confirm = message => { h.prompts.push(message); return true; };
  const first = h.get('.bundle');
  assert.match(first.textContent, /one.example · 2 parts/);
  h.click(first.querySelector('.primary'));
  assert.match(h.prompts.at(-1), /different folders/i);
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(JSON.parse(h.requests[0].data).links.split('\r\n'), [path('one', 1), path('one', 2)]);
  h.respond(h.requests[0]);
  await tick();
});

test('archive paths: confirmed local downloads keep per-file IDs, signed URLs and part order', async t => {
  const shared = storage();
  shared.data.set('rdOauthAccessToken', 'local-test');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  const urls = [1, 2].map(n => 'https://files.example/file/id-' + n + '/Pack.part' + n + '.zip?sig=a%2Fb&n=' + n + '#x');
  const h = await page(t, [urls[1], urls[0]].map(url => '<a href="' + url + '">Part</a>').join(''), shared);
  h.key('KeyS');
  assert.equal(h.root.querySelectorAll('.bundle').length, 1);
  assert.equal(h.get('footer .primary').disabled, true);
  h.click(h.get('.bundle button'));
  h.click(h.get('footer .primary'));
  assert.match(h.prompts[0], /different folders/i);
  assert.doesNotMatch(h.prompts[0], /sig=|id-/);
  assert.equal(h.popups.length, 1);
  await waitUntil(() => h.requests.length > 0);
  for (const [index, url] of urls.entries()) {
    const request = h.requests[index];
    assert.equal(new URLSearchParams(request.data).get('link'), url);
    h.respond(request, JSON.stringify({ download: 'https://direct.example/item' + index }));
    await tick();
  }
  assert.equal(h.requests.length, 2);
});

test('archive paths: comparison preserves case and encoded separators alongside existing part warnings', async t => {
  const h = await page(t, '<a href="https://files.example/set%2Fone/Session.7z.001">A</a>' +
    '<a href="https://files.example/set/one/Session.7z.003">B</a>' +
    '<a href="https://files.example/set/one/Session.7z.003?copy=2">C</a>' +
    '<a href="https://files.example/Set/Files.7z.001">D</a>' +
    '<a href="https://files.example/set/Files.7z.002">E</a>');
  h.key('KeyS');
  assert.equal(h.root.querySelectorAll('.bundle .warn').length, 2);
  const warning = h.get('.bundle .warn').textContent;
  assert.match(warning, /different folders/i);
  assert.match(warning, /Missing 2/);
  assert.match(warning, /Repeated part numbers/);
  assert.equal(h.get('.bundle').querySelector('.primary'), null);
  assert.equal(h.get('footer .primary').disabled, true);
});

test('one-click host batch orders only its five parts across mirrored .rar.html and .rar links', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['one.example', 'two.example']);
  const h = await page(t, archive('one.example', [5,2,1,3,4,1], '.html') +
    archive('two.example', [1,2,3,4,5], ''), shared);
  await h.useRDT();
  assert.equal(h.root.querySelectorAll('.bundle').length, 2);
  assert.equal(h.get('footer .primary').disabled, true, 'mirrors are opt-in');
  const [one, two] = h.root.querySelectorAll('.bundle');
  assert.match(one.textContent, /one.example · 5 parts/);
  assert.match(two.textContent, /two.example · 5 parts/);
  h.click(two.querySelector('button'));
  assert.equal(h.get('footer .primary').textContent, 'Send 5 to RDT');
  assert.ok([...h.root.querySelectorAll('.row input:checked')].every(input => input.closest('.row').textContent.includes('two.example')));
  h.click(h.get('.bundle .primary'));
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  assert.match(h.prompts[0], /one.example/);
  const urls = JSON.parse(h.requests[0].data).links.split('\r\n');
  assert.deepEqual(urls, [1,2,3,4,5].map(n => 'https://one.example/file/id/Studio.Session.part' + n + '.rar.html'));
  h.respond(h.requests[0]);
  await tick();
  assert.equal(h.get('.bundle .primary').disabled, true);
});

test('gaps, repeated part numbers and unrelated archives stay separate on the same host', async t => {
  const h = await page(t, archive('files.example', ['01','02','10'], '') +
    archive('files.example', [1,2], '', 'Other') +
    archive('files.example', [1,'01'], '', 'Ambiguous'));
  await h.useRDT();
  const [partial, complete, ambiguous] = h.root.querySelectorAll('.bundle');
  assert.match(partial.textContent, /Missing 3, 4, 5/);
  assert.equal(partial.querySelector('.primary'), null);
  assert.match(ambiguous.textContent, /Repeated part numbers/);
  assert.equal(ambiguous.querySelector('.primary'), null);
  assert.match(complete.textContent, /Other/);
  h.click(complete.querySelector('.primary'));
  await waitUntil(() => h.requests.length > 0);
  const values = JSON.parse(h.requests[0].data).links;
  assert.match(values, /Other.part1.rar\r\n.*Other.part2.rar/);
  assert.doesNotMatch(values, /Studio|Ambiguous/);
  h.respond(h.requests[0]);
  await tick();
});

test('volume groups skip hidden links and warn when another mirror has more parts', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['one.example', 'two.example']);
  const h = await page(t, ['one','two'].map(host =>
    [1,2,3].slice(0,host === 'one' ? 3 : 2).map(i =>
      '<a ' + (i === 2 ? 'hidden ' : '') + 'href="https://' + host + '.example/a.7z.00' + i + '">File</a>'
    ).join('')).join(''), shared);
  await h.useRDT();
  const [a,b] = h.root.querySelectorAll('.bundle');
  assert.equal(a.querySelector('.primary').textContent, 'Send 2');
  assert.match(a.textContent, /Shortcuts skip hidden parts 2/);
  assert.match(b.textContent, /Missing 3/);
  h.w.confirm = () => false;
  h.click(a.querySelector('.primary'));
  assert.equal(h.requests.length, 0);
});

test('local is the default and a single mirror uses one tab, ordered files and zero RDT requests', async t => {
  const shared = localStorageFixture(['one.example','two.example']);
  const h = await page(t, archive('one.example', [3,1,2], '.html') + archive('two.example', [1,2,3], ''), shared);
  const advance = holdDelay(h, 650);
  h.key('KeyJ');
  assert.equal(h.get('.destination select').value, 'local');
  assert.equal(h.get('.bundle .primary').textContent, 'Download 3');
  h.click(h.get('.bundle .primary'));
  assert.equal(h.popups.length, 1);
  await waitUntil(() => h.requests.length > 0);
  for (let n = 1; n <= 3; n++) {
    const request = h.requests[n-1];
    assert.equal(new URL(request.url).pathname, '/rest/1.0/unrestrict/link');
    assert.equal(new URLSearchParams(request.data).get('link'),
      'https://one.example/file/id/Studio.Session.part' + n + '.rar.html');
    if (n === 2) request.onload({ status:404, responseText:'{"error":"unavailable"}' });
    else h.respond(request, JSON.stringify({ download:'https://direct.example/item' + n, filename:'Part '+n }));
    await tick();
  }
  await advance();
  const doc = h.popups[0].document;
  assert.equal(h.requests.length, 3);
  assert.equal(h.popups.length, 1);
  assert.equal(doc.querySelectorAll('a').length, 2);
  assert.match(doc.body.textContent, /part2.rar.*could not unlock/);
  assert.deepEqual([...doc.querySelectorAll('iframe')].map(node => node.src),
    ['https://direct.example/item1', 'https://direct.example/item3']);
  assert.equal(h.get('.bundle .primary').textContent, 'Download 1');
  assert.doesNotMatch(JSON.stringify([...h.shared.data]), /direct.example/);
  h.click(h.get('.bundle .primary'));
  await waitUntil(() => h.requests.length === 4);
  assert.match(new URLSearchParams(h.requests.at(-1).data).get('link'), /part2\.rar/);
  h.respond(h.requests.at(-1), JSON.stringify({ download:'https://direct.example/item2' }));
  await tick();
  assert.equal(h.get('.bundle').querySelector('.primary'), null, 'no ordinary download action for a completed set');
  assert.equal(h.get('.bundle-actions').textContent, 'Download Again');
  assert.equal(h.get('.bundle:last-child .primary').textContent, 'Download 3');
  await h.useRDT();
  assert.equal(h.get('.bundle .primary').textContent, 'Send 3');
});

test('switching destinations keeps the selected mirror and does not mix delivery states', async t => {
  const h = await page(t);
  h.click(h.rdt());
  await waitUntil(() => h.requests.length > 0);
  h.respond(h.requests[0]);
  await tick();
  h.key('KeyS');
  assert.equal(h.get('footer .primary').textContent, 'Download 1 locally');
  const select = h.get('.destination select');
  select.value = 'rdt';
  select.dispatchEvent(new h.w.Event('change'));
  assert.equal(h.get('footer .primary').disabled, true);
});

test('closing local results stops remaining requests and releases unrequested parts for another tab', async t => {
  const shared = storage();
  shared.data.set('rdOauthAccessToken', 'local-test');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  const links = archive('files.example', [1,2], '');
  const h = await page(t, links, shared);
  const advance = holdDelay(h, 650);
  h.key('KeyS');
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length > 0);
  for (const i of [1,2]) {
    h.respond(h.requests[i-1], JSON.stringify({ download: 'https://direct.example/item' + i }));
    await tick();
  }
  const popup = h.popups[0];
  assert.equal(popup.document.querySelectorAll('iframe').length, 1);
  popup.closed = true;
  await advance();
  assert.equal(popup.document.querySelectorAll('iframe').length, 1);
  const other = await page(t, links, shared);
  await wait(30);
  other.key('KeyS');
  assert.equal(other.get('footer .primary').textContent, 'Download 1 locally');
  assert.match(other.get('.row input:checked').closest('.row').textContent, /part2/);
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.equal(h.requests.length, 2, 'reuse the original unlock');
  assert.deepEqual([...h.popups[1].document.querySelectorAll('iframe')].map(frame => frame.src),
    ['https://direct.example/item2']);
  assert.equal(other.get('footer .primary').disabled, true);
  assert.equal(h.action('Resume 1'), undefined);
});

test('the account cannot change during local reservation or while unlocking the next part', async t => {
  const h = await page(t, archive('files.example', [1,2,3], ''));
  h.shared.data.set('rdOauthAccessToken', 'test');
  h.shared.data.set('rdOauthAccessTokenExpiresAt', Date.now()+600000);
  h.key('KeyJ');
  h.click(h.get('.bundle .primary'));
  h.shared.data.set('rdOauthSessionGeneration', 'new-sign-in');
  await wait(175);
  assert.equal(h.requests.length, 0);
  h.click(h.get('.bundle .primary'));
  await waitUntil(() => h.requests.length > 0);
  h.respond(h.requests[0], JSON.stringify({ download: 'https://direct.example/item1' }));
  await tick();
  h.shared.data.set('rdOauthSessionGeneration', 'second-sign-in');
  h.respond(h.requests[1], JSON.stringify({ download: 'https://direct.example/item2' }));
  await tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.shared.data.get('rdJd.recent.v1').length, 0);
});

const ledgerKey = 'rdJd.recent.v1';
function localStorageFixture(hosts = ['files.example']) {
  const shared = storage();
  shared.data.set('rdHosts', hosts);
  shared.data.set('rdOauthAccessToken', 'local-test');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  return shared;
}

function protect(shared, url, { local = true, state = 'accepted', owner = 'previous' } = {}) {
  const base = shared.data.get(profileKey)?.rdtBase ?? 'https://rdt.example/';
  const key = createHash('sha256').update((local ? 'local:' : 'rdt:' + base + '\n') + url).digest('hex');
  const entry = { key, state, owner, until: Date.now() + 600000, busyUntil: Date.now() + 30000 };
  shared.data.set(ledgerKey, [...(shared.data.get(ledgerKey) || []).filter(e => e.key !== key), entry]);
  return entry;
}

async function withHistory(t, markup, shared) {
  const h = await page(t, markup, shared);
  await wait(30); // Allow Web Crypto to match stored fingerprints.
  h.key('KeyJ');
  h.click(h.action('History'));
  return h;
}

// Model the transition from Safari's disposable about:blank to a committed
// document. jsdom has no object URLs or window navigation of its own.
function resultsNavigation(h) {
  const url = 'blob:https://page.example/synthetic';
  const committed = new JSDOM('', { url }).window;
  const pending = new JSDOM('').window;
  const revoked = [];
  let blob, target;
  h.w.URL.createObjectURL = value => { blob = value; return url; };
  h.w.URL.revokeObjectURL = value => revoked.push(value);
  const popup = {
    document: pending.document, location: { replace(value) { target = value; } },
    close() { this.closed = true; pending.close(); committed.close(); }
  };
  h.w.open = () => { h.popups.push(popup); return popup; };
  return {
    popup, revoked, url,
    commit() {
      assert.equal(target, url);
      assert.equal(blob.type, 'text/html');
      assert.equal(pending.document.querySelectorAll('iframe,a').length, 0);
      popup.document = committed.document;
    }
  };
}

async function unlockPair(h, action = 'Download 2') {
  h.key('KeyJ');
  h.click(h.action(action));
  await waitUntil(() => h.requests.length > 0);
  for (const n of [1,2]) {
    h.respond(h.requests[n-1], JSON.stringify({download: 'https://direct.example/' + n + '?sig=abc#part'}));
    await tick();
  }
}

test('Safari batch waits for the new document, revokes its URL and dispatches both files in order', async t => {
  const h = await page(t, archive('files.example', [2,1], ''), localStorageFixture());
  const advance = holdDelay(h, 650);
  const nav = resultsNavigation(h);
  await unlockPair(h);
  assert.deepEqual(nav.revoked, []);
  nav.commit();
  await waitUntil(() => nav.popup.document.querySelector('iframe'));
  await advance();
  assert.deepEqual(nav.revoked, [nav.url]);
  assert.deepEqual([...nav.popup.document.querySelectorAll('iframe')].map(frame => frame.src),
    ['https://direct.example/1?sig=abc#part', 'https://direct.example/2?sig=abc#part']);
  assert.equal(h.shared.data.get(ledgerKey).filter(entry => entry.state === 'accepted').length, 2);
  assert.doesNotMatch(h.d.documentElement.outerHTML, /direct\.example/);
  assert.doesNotMatch(JSON.stringify([...h.shared.data]), /direct\.example/);
});

test('changing a source URL between local download requests stops the batch and protects only the sent part', async t => {
  const h = await page(t, archive('files.example', [1,2], ''), localStorageFixture());
  const [first, second] = h.d.querySelectorAll('main a');
  const original = second.href;
  // Hold only the gap between dispatches so the edit cannot race a timer.
  const next = holdDelay(h, 650);
  await unlockPair(h);
  const doc = h.popups[0].document;
  const dispatched = () => [...doc.querySelectorAll('iframe')].map(frame => frame.src);
  assert.deepEqual(dispatched(), ['https://direct.example/1?sig=abc#part']);

  second.href += '?signature=changed';
  await next();

  assert.deepEqual(dispatched(), ['https://direct.example/1?sig=abc#part']);
  assert.match(doc.querySelector('[role="status"]').textContent, /source link changed/i);
  assert.deepEqual([...doc.querySelectorAll('a[href]')].map(link => link.href), dispatched());
  assert.equal(h.requests.length, 2, 'the replacement URL was never unlocked');
  assert.deepEqual(h.shared.data.get(ledgerKey).map(({key, state}) => ({key, state})), [
    {key: createHash('sha256').update('local:' + first.href).digest('hex'), state: 'accepted'}
  ]);
  assert.equal(h.action('Resume 1'), undefined, 'the replacement cannot resume the old file');
  second.href = original;
  await tick();
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.equal(h.requests.length, 2);
  assert.deepEqual([...h.popups[1].document.querySelectorAll('iframe')].map(frame => frame.src),
    ['https://direct.example/2?sig=abc#part']);
});

test('closing the results tab before navigation releases all claims and offers Resume', async t => {
  const h = await page(t, archive('files.example', [1,2], ''), localStorageFixture());
  const nav = resultsNavigation(h);
  await unlockPair(h);
  nav.popup.closed = true;
  await wait(90);
  assert.deepEqual(nav.revoked, [nav.url]);
  assert.deepEqual(h.shared.data.get(ledgerKey), []);
  assert.ok(h.action('Resume 2'));
});

test('an account change while the results tab loads prevents dispatch or reuse of old links', async t => {
  const h = await page(t, archive('files.example', [1,2], ''), localStorageFixture());
  const nav = resultsNavigation(h);
  await unlockPair(h);
  h.shared.data.set('rdOauthSessionGeneration', 'another');
  nav.commit();
  await wait(90);
  assert.deepEqual(nav.revoked, [nav.url]);
  assert.equal(nav.popup.document.querySelector('iframe,a'), null);
  assert.deepEqual(h.shared.data.get(ledgerKey), []);
  assert.equal(h.action('Resume 2'), undefined);
  assert.ok(h.action('Download 2'));
});

test('an interrupted Download Again can resume without repeating the first file or unlocking twice', async t => {
  const shared = localStorageFixture();
  const second = protect(shared, 'https://files.example/file/id/Studio.Session.part2.rar');
  const h = await page(t, archive('files.example', [1,2], ''), shared);
  const advance = holdDelay(h, 650);
  await wait(30);
  await unlockPair(h, 'Download Again');
  h.popups[0].closed = true;
  await advance();
  assert.deepEqual(shared.data.get(ledgerKey).find(entry => entry.key === second.key), second);
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.equal(h.requests.length, 2);
  assert.deepEqual([...h.popups[1].document.querySelectorAll('iframe')].map(frame => frame.src),
    ['https://direct.example/2?sig=abc#part']);
  assert.equal(h.action('Resume 1'), undefined);
  assert.notEqual(shared.data.get(ledgerKey).find(entry => entry.key === second.key).owner, second.owner);
});

test('Resume protects a newer request from a different tab even if the panel is stale', async t => {
  const shared = localStorageFixture();
  const h = await page(t, archive('files.example', [1,2], ''), shared);
  const advance = holdDelay(h, 650);
  await unlockPair(h);
  h.popups[0].closed = true;
  await advance();
  const newer = protect(shared, 'https://files.example/file/id/Studio.Session.part2.rar', {owner:'newer'});
  h.click(h.action('Resume 1'));
  await tick();
  assert.equal(h.action('Resume 1'), undefined);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(shared.data.get(ledgerKey).find(entry => entry.key === newer.key), newer);
});

test('resuming a multi-file source skips sent URLs even if another source returned the same file', async t => {
  const h = await page(t, archive('files.example', [2,1], ''), localStorageFixture());
  const advance = holdDelay(h, 650);
  h.key('KeyJ');
  h.click(h.action('Download 2'));
  await waitUntil(() => h.requests.length > 0);
  const files = [1,2].map(n => ({download:'https://direct.example/' + n}));
  h.respond(h.requests[0], JSON.stringify(files));
  await tick();
  h.respond(h.requests[1], JSON.stringify(files[0]));
  await tick();
  const first = h.popups[0];
  assert.equal(first.document.querySelector('iframe').src, files[0].download);
  first.closed = true;
  await advance();
  assert.deepEqual(h.shared.data.get(ledgerKey).map(e => e.state).sort(), ['accepted', 'unknown']);
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.deepEqual([...h.popups[1].document.querySelectorAll('iframe')].map(frame => frame.src), [files[1].download]);
  assert.equal(h.requests.length, 2);
  assert.equal(h.shared.data.get(ledgerKey).length, 2);
});

test('changing the archive during results navigation cancels dispatch and hides an incomplete shortcut', async t => {
  const h = await page(t, archive('files.example', [1,2], ''), localStorageFixture());
  const nav = resultsNavigation(h);
  await unlockPair(h);
  h.d.querySelector('main a').remove();
  nav.commit();
  await wait(90);
  assert.deepEqual(nav.revoked, [nav.url]);
  assert.equal(nav.popup.document.querySelector('iframe,a'), null);
  assert.deepEqual(h.shared.data.get(ledgerKey), []);
  assert.equal(h.action('Resume 1'), undefined);
  assert.equal(h.action('Resume 2'), undefined);
  assert.match(h.get('.bundle').textContent, /Missing 1/);
});

test('Clear History after reload clears both destinations for page links only, preserving active requests and settings', async t => {
  const shared = localStorageFixture();
  const url = 'https://files.example/item?t=opaque#part';
  protect(shared, url);
  protect(shared, url, { local: false, state: 'unknown' });
  const active = protect(shared, 'https://files.example/live', { state: 'sending' });
  const unrelated = protect(shared, url + '-other');
  const h = await withHistory(t, sample.repeat(2) + '<a href="https://files.example/live">Active</a>', shared);
  const stored = structuredClone(shared.data);
  assert.equal(h.root.querySelectorAll('.row').length, 3);
  assert.equal(h.root.querySelectorAll('[aria-label^="Reset "]').length, 2);
  const confirm = h.w.confirm;
  h.w.confirm = () => false;
  h.click(h.action('Clear History'));
  assert.deepEqual(shared.data, stored);
  h.w.confirm = confirm;
  h.click(h.action('Clear History'));
  assert.match(h.prompts.at(-1), /uncertain/i);
  stored.set(ledgerKey, [active, unrelated]);
  assert.deepEqual(shared.data, stored);
  assert.equal(h.action('Clear History').disabled, true);
  assert.match(h.get('.row').textContent, /Active.*unlocking/);
  assert.equal(h.rd().textContent, 'Download');
  assert.equal(h.rdt().textContent, 'Send to RDT');
  assert.equal(h.requests.length + h.popups.length, 0);
});

test('Reset restores one part in Select links, keeping the other parts, mirror and destination protected', async t => {
  const shared = localStorageFixture(['files.example', 'other.example']);
  const part = 'https://files.example/file/id/Studio.Session.part1.rar';
  protect(shared, part);
  const keep = [
    protect(shared, part, { local: false }),
    protect(shared, part.replace('part1', 'part2')),
    protect(shared, part.replace('files.', 'other.'))
  ];
  const markup = ['files.example', 'other.example'].map(host => archive(host, [1,2], '')).join('');
  const h = await withHistory(t, markup, shared);
  h.click(h.action('Select links'));
  const reset = h.get('.row [aria-label^="Reset local"]');
  assert.equal(h.get('.row input').disabled, true);
  reset.click();
  assert.equal(h.prompts.length, 0, 'synthetic clicks cannot reset');
  h.click(reset);
  assert.match(h.prompts[0], /local download.*part1\.rar.*files\.example/i);
  assert.deepEqual(shared.data.get(ledgerKey), keep);
  assert.deepEqual([...h.root.querySelectorAll('.row input')].map(box => [box.checked, box.disabled]),
    [[false,false], [false,true], [false,true], [false,false]]);
  assert.equal(h.get('.bundle .primary').textContent, 'Download 1');
  assert.equal(h.rdt().textContent, '✓ Accepted');
  h.click(h.action('History'));
  h.click(h.get('[aria-label^="Reset RDT"]'));
  assert.equal(h.rdt().textContent, 'Send to RDT');
  assert.deepEqual(shared.data.get(ledgerKey), keep.slice(1));
  assert.equal(h.requests.length, 0);
});

test('History clears in-page file results and releases a batch immediately without deleting unrelated records', async t => {
  const shared = localStorageFixture();
  const other = protect(shared, 'https://files.example/other');
  const h = await page(t, archive('files.example', [1,2], ''), shared);
  h.key('KeyJ');
  h.click(h.get('.bundle .primary'));
  await waitUntil(() => h.requests.length > 0);
  h.click(h.action('History'));
  assert.equal(h.action('Clear History').disabled, true);
  assert.equal(h.action('Reset'), undefined);
  h.respond(h.requests[0], JSON.stringify({download:'https://direct.example/first'}));
  await tick();
  h.requests[1].onload({status:404, responseText:'{"error":"unavailable"}'});
  await tick();
  assert.ok(h.action('Files'));
  assert.ok(h.action('Retry'));
  h.click(h.action('Clear History'));
  assert.equal(h.action('Files'), undefined);
  assert.equal(h.action('Retry'), undefined);
  assert.equal(h.action('Clear History').disabled, true);
  assert.equal(h.rd().textContent, 'Download');
  assert.deepEqual(shared.data.get(ledgerKey), [other]);
  h.click(h.action('Quick actions'));
  assert.equal(h.get('.bundle .primary').textContent, 'Download 2');
  assert.equal(h.requests.length, 2);
});

test('History refuses stale confirmations and failed storage writes without losing results', async t => {
  const shared = storage();
  const h = await page(t, sample, shared);
  h.click(h.rdt());
  await waitUntil(() => h.requests.length > 0);
  h.respond(h.requests[0]);
  await tick();
  h.key('KeyJ');
  h.click(h.action('History'));
  const save = h.w.GM_setValue;
  h.w.GM_setValue = () => { throw new Error('storage failed'); };
  h.click(h.action('Reset'));
  assert.match(h.get('.inline').textContent, /could not reset/i);
  assert.equal(h.rdt().textContent, '✓ Accepted');
  assert.ok(h.action('Reset'));
  h.w.GM_setValue = save;
  h.w.confirm = () => {
    protect(shared, 'https://files.example/item?t=opaque#part', { local:false, owner:'newer' });
    return true;
  };
  h.click(h.action('Clear History'));
  assert.match(h.get('.inline').textContent, /request changed/i);
  assert.equal(shared.data.get(ledgerKey)[0].owner, 'newer');
  assert.equal(h.rdt().textContent, '✓ Accepted');
});

test('Reset works without Web Crypto and skips a pending request for the other destination', async t => {
  const h = await page(t, sample, storage(), { crypto: null });
  h.click(h.rdt());
  h.respond(h.requests[0]);
  await tick();
  h.click(h.rd());
  h.key('KeyJ');
  h.click(h.action('History'));
  h.click(h.action('Clear History'));
  assert.equal(h.rdt().textContent, 'Send to RDT');
  assert.equal(h.rd().disabled, true);
  assert.equal(h.shared.data.has(ledgerKey), false);
  assert.equal(h.action('Clear History').disabled, true);
  assert.equal(h.popups.length, 1);
});

test('Download Again repeats all 14 parts of one mirror in order, including the requested part, with one confirmation', async t => {
  const hosts = ['one.example', 'two.example'];
  const shared = localStorageFixture(hosts);
  const urls = host => Array.from({ length:14 }, (_, i) =>
    'https://' + host + '/file/id-' + i + '/Archive.part' + String(i+1).padStart(2, '0') +
    '.rar' + (host === hosts[0] ? '.html' : '') + '?sig=a%2Fb&n=' + i + '#x');
  const first = urls(hosts[0]);
  protect(shared, first[0]);
  const other = protect(shared, first[0], { local: false });
  const markup = [...first.toReversed(), ...urls(hosts[1]), first[1]].map(url => '<a href="' + url + '">' + url + '</a>').join('');
  const h = await withHistory(t, markup, shared);
  h.click(h.action('Quick actions'));
  assert.equal(h.get('.bundle .primary').textContent, 'Download 13');
  assert.match(h.get('.bundle').textContent, /Download Again includes all 14 parts/);
  assert.doesNotMatch(h.get('.bundle:last-child').textContent, /Download Again/);
  const before = structuredClone(shared.data);
  const confirm = h.w.confirm;
  h.w.confirm = () => false;
  h.click(h.action('Download Again'));
  assert.deepEqual(shared.data, before);
  assert.equal(h.popups.length, 0);
  h.w.confirm = confirm;
  // Shorten only the spacing between synthetic browser downloads.
  const timeout = h.w.setTimeout.bind(h.w);
  h.w.setTimeout = (fn, ms) => timeout(fn, ms === 650 ? 0 : ms);
  h.click(h.action('Download Again'));
  assert.equal(h.prompts.length, 1);
  assert.match(h.prompts[0], /different folders.*\n\nDownload all 14 parts.*one\.example.*locally/i);
  assert.doesNotMatch(h.prompts[0], /sig=|id-|two\.example/);
  assert.equal(h.popups.length, 1);
  assert.equal(h.action('Download Again'), undefined, 'cannot repeat while in flight');
  await waitUntil(() => h.requests.length > 0);
  for (const [i, url] of first.entries()) {
    const request = h.requests[i];
    assert.equal(new URL(request.url).pathname, '/rest/1.0/unrestrict/link');
    assert.equal(new URLSearchParams(request.data).get('link'), url);
    h.respond(request, JSON.stringify({download: 'https://direct.example/' + i}));
    await tick();
  }
  await waitUntil(() => h.action('Download Again'));
  assert.equal(h.requests.length, 14);
  assert.equal(h.popups.length, 1);
  assert.deepEqual([...h.popups[0].document.querySelectorAll('iframe')].map(x => x.src),
    first.map((_, i) => 'https://direct.example/' + i));
  assert.deepEqual(shared.data.get(ledgerKey).find(e => e.key === other.key), other);
  assert.equal(shared.data.get(ledgerKey).length, 15);
  assert.ok(h.action('Download Again'), 'all parts already requested can be repeated together');
  assert.doesNotMatch(JSON.stringify([...shared.data]), /sig=|direct\.example/);
  await h.useRDT();
  assert.equal(h.action('Download Again'), undefined);
  assert.equal(h.get('.bundle .primary').textContent, 'Send 13');
});

test('Download Again stays off for gaps, hidden, repeated and active parts, and detects a link change during review', async t => {
  const shared = localStorageFixture();
  const make = (name, parts) => archive('files.example', parts, '', name);
  const url = name => 'https://files.example/file/id/' + name + '.part1.rar';
  for (const name of ['Gaps','Hidden','Repeated','Busy','Ready']) protect(shared, url(name));
  protect(shared, url('Busy').replace('part1', 'part2'), { state:'sending' });
  const markup = make('Gaps',[1,3]) + make('Hidden',[1]) + '<div hidden>' + make('Hidden',[2]) + '</div>' +
    make('Repeated',[1,2]) + archive('files.example',[2], '?v=2','Repeated') +
    make('Busy',[1,2]) + make('Ready',[1,2]);
  const h = await withHistory(t, markup, shared);
  h.click(h.action('Quick actions'));
  assert.deepEqual([...h.root.querySelectorAll('.bundle')].map(row => /Download Again/.test(row.textContent)),
    [false,false,false,false,true]);
  h.w.confirm = () => {
    h.d.querySelector('[href$="Ready.part2.rar"]').hidden = true;
    return true;
  };
  h.click(h.action('Download Again'));
  assert.match(h.get('.inline').textContent, /links changed/);
  assert.equal(h.popups.length + h.requests.length, 0);
});

test('Download Again cannot override a newer result from another tab while reviewing an uncertain download', async t => {
  const shared = localStorageFixture();
  const url = 'https://files.example/file/id/Studio.Session.part1.rar';
  protect(shared, url, {state:'unknown'});
  const h = await withHistory(t, archive('files.example',[1,2],''), shared);
  h.click(h.action('Quick actions'));
  h.w.confirm = message => {
    assert.match(message, /uncertain/i);
    protect(shared, url, {state:'unknown', owner:'another'});
    return true;
  };
  h.click(h.action('Download Again'));
  await wait(160);
  assert.equal(h.requests.length, 0);
  assert.equal(shared.data.get(ledgerKey).length, 1);
  assert.equal(shared.data.get(ledgerKey)[0].owner, 'another');
});

test('Download Again preserves previous protection on blocked popups, interrupted unlocks and failed parts', async t => {
  const shared = localStorageFixture();
  const original = protect(shared, 'https://files.example/file/id/Studio.Session.part1.rar');
  const h = await withHistory(t, archive('files.example',[1,2],''), shared);
  h.click(h.action('Quick actions'));
  const open = h.w.open;
  h.w.open = () => null;
  h.click(h.action('Download Again'));
  assert.deepEqual(shared.data.get(ledgerKey), [original]);
  h.w.open = open;
  h.click(h.action('Download Again'));
  await waitUntil(() => h.requests.length > 0);
  h.popups[0].closed = true;
  h.respond(h.requests[0], JSON.stringify({download:'https://direct.example/first'}));
  await tick();
  assert.deepEqual(shared.data.get(ledgerKey), [original]);
  h.click(h.action('Download Again'));
  await waitUntil(() => h.requests.length > 1);
  h.requests[1].onload({status:404, responseText:'{"error":"unavailable"}'});
  await tick();
  h.respond(h.requests[2], JSON.stringify({download:'https://direct.example/second'}));
  await tick();
  assert.deepEqual(shared.data.get(ledgerKey).find(e => e.key === original.key), original);
  assert.equal(h.popups[1].document.querySelectorAll('iframe').length, 1);
});

test('a long local batch renews only its own active reservations and clears the timer on exit', async t => {
  const shared = localStorageFixture();
  const links = archive('files.example', [1,2], '');
  const a = await page(t, links, shared);
  const b = await page(t, links, shared);
  let renew;
  a.w.setInterval = (callback, ms) => {
    assert.ok(ms > 0 && ms < 30000);
    renew = callback;
    return 123;
  };
  a.w.clearInterval = token => {
    assert.equal(token, 123);
    renew = null;
  };
  a.key('KeyJ');
  a.click(a.get('.bundle .primary'));
  await waitUntil(() => a.requests.length > 0);
  const now = Date.now();
  const before = shared.data.get(ledgerKey)[0].busyUntil;
  const other = protect(shared, 'https://files.example/file/id/Studio.Session.part2.rar', {owner:'other'});
  a.w.Date.now = () => now + 15000;
  renew();
  assert.ok(shared.data.get(ledgerKey)[0].busyUntil > before);
  assert.deepEqual(shared.data.get(ledgerKey)[1], other);
  b.w.Date.now = () => now + 31000;
  b.w.dispatchEvent(new b.w.Event('pageshow'));
  b.key('KeyJ');
  assert.equal(b.action('Download Again'), undefined);
  b.click(b.action('History'));
  assert.match(b.get('section').textContent, /unlocking/);
  b.click(b.action('Clear History'));
  assert.equal(shared.data.get(ledgerKey).length, 1);
  assert.equal(shared.data.get(ledgerKey)[0].state, 'sending');
  a.popups[0].closed = true;
  a.respond(a.requests[0], JSON.stringify({download:'https://direct.example/1'}));
  await tick();
  assert.equal(renew, null);
  assert.deepEqual(shared.data.get(ledgerKey), []);
});

const profileKey = 'rdJdLoader.profile.v1';
const approved = { rdtBase: 'https://rdt.invalid/', authorizedHost: 'rdt.invalid', excludedDomains: [] };
const blocked = { ...approved, excludedDomains: ['page.example'] };

function liveStorage() {
  const shared = localStorageFixture();
  shared.data.set(profileKey, approved);
  shared.data.set('rdJdLoader.sharedCore.source.v1', source);
  shared.data.set('rdJdLoader.sharedCore.lastAttempt.v1', Date.now());
  return shared;
}

test('live exclusions close the panel, stop controls and guard menus across tabs until allowed again', async t => {
  const shared = liveStorage();
  const a = await page(t, sample, shared, { script: loader });
  const b = await page(t, sample, shared, { script: loader });
  const oldButton = b.rd();
  b.key('KeyJ');
  const answers = [approved.rdtBase, 'page.example'];
  a.w.prompt = () => answers.shift();
  a.w.alert = () => {};
  a.menus.get('Configure RDT and exclusions')();
  for (const h of [a, b]) {
    assert.equal(h.get('dialog').open, false);
    assert.ok(!h.rd() || h.rd().parentNode.hidden);
    assert.ok(h.root.host.hidden || !h.root.host.isConnected);
    h.key('KeyJ');
    h.menus.get('Review page links')();
    await h.menus.get('Disconnect Real-Debrid on this browser')();
    assert.equal(h.get('dialog').open, false);
    assert.equal(h.requests.length, 0);
  }
  b.click(oldButton);
  assert.equal(b.popups.length, 0);
  assert.equal(shared.data.get('rdOauthAccessToken'), 'local-test');
  b.d.querySelector('main').insertAdjacentHTML('beforeend', sample);
  await wait(175);
  assert.ok([...b.d.querySelectorAll(controls)].every(node => node.hidden));
  b.w.GM_setValue(profileKey, approved);
  a.w.dispatchEvent(new a.w.Event('pageshow'));
  assert.equal(a.d.querySelectorAll(controls).length, 1);
  assert.equal(a.rd().parentNode.hidden, false);
  assert.equal(a.root.host.hidden, false);
  assert.equal(a.requests.length, 0);
});

test('live profile wakeups reconcile missed changes without reinjection, requests or automatic replay', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  const listeners = shared.listeners.length;
  for (const event of ['pageshow', 'focus', 'visibilitychange']) {
    const target = event === 'visibilitychange' ? h.d : h.w;
    shared.data.delete(profileKey);
    target.dispatchEvent(new h.w.Event(event));
    assert.ok(!h.rd() || h.rd().parentNode.hidden);
    h.key('KeyJ');
    assert.equal(h.get('dialog').open, false);
    const link = h.d.querySelector('main a');
    h.d.querySelector('main').append(link);
    shared.data.set(profileKey, approved);
    target.dispatchEvent(new h.w.Event(event));
    assert.equal(link.nextSibling, h.rd().parentNode);
    assert.equal(h.rd().parentNode.hidden, false);
    assert.equal(h.d.querySelectorAll(controls).length, 1);
  }
  assert.equal(shared.listeners.length, listeners);
  assert.equal(h.requests.length + h.popups.length, 0);
});

test('live exclusions between browser dispatches preserve the first file and release unsent parts', async t => {
  const h = await page(t, archive('files.example', [1,2], ''), liveStorage(), { script: loader });
  const next = holdDelay(h, 650);
  await unlockPair(h);
  const doc = h.popups[0].document;
  const first = doc.querySelector('iframe');
  assert.equal(first.src, 'https://direct.example/1?sig=abc#part');
  h.shared.data.set(profileKey, blocked); // No event before the timer.
  await next();
  assert.deepEqual([...doc.querySelectorAll('iframe')], [first]);
  assert.equal(doc.querySelectorAll('a[href]').length, 1);
  assert.match(doc.querySelector('[role=status]').textContent, /settings|excluded/i);
  assert.deepEqual(h.shared.data.get(ledgerKey).map(e => e.state), ['accepted']);
  assert.equal(h.requests.length, 2);
});

test('live exclusion during OAuth refresh keeps rotated credentials but prevents the pending unlock', async t => {
  const shared = refreshingStorage();
  const h = await page(t, sample, shared, { script: loader });
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  assert.match(h.requests[0].url, /oauth\/v2\/token/);
  shared.data.set(profileKey, blocked);
  h.respond(h.requests[0], JSON.stringify({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
  await tick();
  assert.equal(shared.data.get('rdOauthRefreshToken'), 'rotated');
  assert.equal(shared.data.get('rdOauthAccessToken'), 'fresh');
  assert.equal(h.requests.length, 1);
  assert.equal(shared.data.get(ledgerKey).length, 0);
});

test('live endpoint change during reservation never reroutes a RDT send or marks it uncertain', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  h.click(h.rdt());
  shared.data.set(profileKey, { ...approved, rdtBase: 'https://rdt.invalid/changed/' });
  await wait(170);
  assert.equal(h.requests.length, 0);
  assert.equal(shared.data.get(ledgerKey)?.length || 0, 0);
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  assert.match(h.requests[0].url, /unrestrict\/link/);
  h.respond(h.requests[0], JSON.stringify([{download:'https://direct.example/a'}, {download:'https://direct.example/b'}]));
  await tick();
  assert.equal(h.popups[0].document.querySelectorAll('a').length, 2);
});

test('RDT history follows the approved base URL while local protection survives server changes', async t => {
  const shared = liveStorage();
  const open = () => page(t, sample, shared, { script: loader });
  const local = protect(shared, 'https://files.example/item?t=opaque#part');
  const a = await open();
  a.click(a.rdt());
  await waitUntil(() => a.requests.length === 1);
  a.respond(a.requests[0]);
  await tick();
  const original = shared.data.get(ledgerKey).find(entry => entry.key !== local.key);
  assert.equal(original.state, 'accepted');
  for (const rdtBase of ['https://rdt.invalid/other/', 'https://rdt.invalid:8181/', 'https://new.invalid/']) {
    shared.data.set(profileKey, { ...approved, rdtBase, authorizedHost: new URL(rdtBase).hostname });
    const b = await open();
    await waitUntil(() => b.rd().textContent === '✓ Requested');
    assert.equal(b.rdt().textContent, 'Send to RDT', rdtBase);
    b.key('KeyJ');
    b.click(b.action('History'));
    assert.equal(b.root.querySelectorAll('.row').length, 1);
    assert.ok(b.get('[aria-label^="Reset local"]'));
    b.click(b.rdt());
    await waitUntil(() => b.requests.length === 1);
    assert.equal(b.requests[0].url, rdtBase + 'Api/Torrents/UploadDdlLinks');
    b.respond(b.requests[0]);
    await tick();
    assert.doesNotMatch(JSON.stringify(shared.data.get(ledgerKey)), /rdt\.invalid|new\.invalid|other|opaque|files\.example/);
    b.click(b.get('[aria-label^="Reset RDT"]'));
    assert.deepEqual(shared.data.get(ledgerKey), [local, original]);
  }
  shared.data.set(profileKey, { ...approved, rdtBase:'https://RDT.invalid:443' });
  const same = await open();
  await waitUntil(() => same.rd().textContent === '✓ Requested');
  assert.equal(same.rdt().textContent, '✓ Accepted');
  assert.equal(same.requests.length, 0);
});

test('unscoped RDT history expires without being attributed to a server or changing local results', async t => {
  const shared = liveStorage();
  const url = 'https://files.example/item?t=opaque#part';
  const local = protect(shared, url);
  const old = { ...local, key:createHash('sha256').update('rdt:' + url).digest('hex') };
  shared.data.set(ledgerKey, [local, old]);
  const h = await page(t, sample, shared, {script:loader});
  await waitUntil(() => h.rd().textContent === '✓ Requested');
  await h.useRDT();
  assert.equal(h.get('footer .primary').textContent, 'Send 1 to RDT');
  assert.equal(h.rdt().textContent, 'Send to RDT');
  assert.deepEqual(shared.data.get(ledgerKey), [local, old]);
  old.until = Date.now() - 1;
  await page(t, sample, shared, {script:loader});
  assert.deepEqual(shared.data.get(ledgerKey), [local]);
  assert.equal(h.requests.length, 0);
});

test('a changed server during Clear History preserves the original result until the server is restored', async t => {
  const shared = liveStorage();
  const entry = protect(shared, 'https://files.example/item?t=opaque#part', {local:false});
  const h = await page(t, sample, shared, {script:loader});
  await waitUntil(() => h.rdt().textContent === '✓ Accepted');
  h.key('KeyJ');
  h.click(h.action('History'));
  h.w.confirm = () => {
    shared.data.set(profileKey, {...approved, rdtBase:'', authorizedHost:''});
    return true;
  };
  h.click(h.action('Clear History'));
  assert.equal(h.rdt().disabled, true);
  assert.equal(h.rd().disabled, false);
  assert.equal(h.action('Reset'), undefined);
  assert.deepEqual(shared.data.get(ledgerKey), [entry]);
  shared.data.set(profileKey, approved);
  h.w.dispatchEvent(new h.w.Event('focus'));
  assert.equal(h.rdt().textContent, '✓ Accepted');
  assert.equal(h.requests.length, 0);
});

test('a late response stays with the original server and stale tabs hide its results', async t => {
  const shared = liveStorage();
  const a = await page(t, sample, shared, {script:loader});
  a.click(a.rdt());
  await waitUntil(() => a.requests.length === 1);
  const other = { ...approved, rdtBase:'https://rdt.invalid/two/' };
  shared.data.set(profileKey, other);
  a.w.dispatchEvent(new a.w.Event('pageshow'));
  const b = await page(t, sample, shared, {script:loader});
  a.respond(a.requests[0]);
  await tick();
  a.key('KeyJ');
  a.click(a.action('History'));
  assert.equal(a.rdt().textContent, 'Reload tab');
  assert.equal(a.action('Reset'), undefined);
  assert.match(a.root.textContent, /Reload this tab/);
  await b.useRDT();
  assert.equal(b.get('footer .primary').textContent, 'Send 1 to RDT');
  b.click(b.get('footer .primary'));
  await waitUntil(() => b.requests.length === 1);
  b.requests[0].ontimeout();
  await tick();
  assert.equal(b.rdt().textContent, 'Check RDT');
  b.w.GM_setValue(profileKey, approved);
  assert.equal(a.rdt().textContent, '✓ Accepted');
  const c = await page(t, sample, shared, {script:loader});
  await waitUntil(() => c.rdt().textContent === '✓ Accepted');
  assert.deepEqual(shared.data.get(ledgerKey).map(e => e.state), ['accepted','unknown']);
  assert.equal(a.requests.length, 1);
});

test('live exclusion after RDT dispatch keeps the actual delivery result and does not retry', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  h.click(h.rdt());
  await waitUntil(() => h.requests.length > 0);
  assert.equal(h.requests.length, 1);
  shared.data.set(profileKey, blocked);
  h.w.dispatchEvent(new h.w.Event('pageshow'));
  h.respond(h.requests[0]);
  await tick();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(shared.data.get(ledgerKey).map(e => e.state), ['accepted']);
  assert.ok(!h.rdt() || h.rdt().parentNode.hidden);
});

test('live re-enable during refresh cannot revive the original unlock', async t => {
  const shared = refreshingStorage();
  const h = await page(t, sample, shared, { script: loader });
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  assert.match(h.requests[0].url, /oauth\/v2\/token/);
  for (const value of [blocked, approved]) {
    shared.data.set(profileKey, value);
    h.w.dispatchEvent(new h.w.Event('focus'));
  }
  h.respond(h.requests[0], JSON.stringify({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
  await tick();
  assert.equal(h.requests.length, 1);
  assert.equal(shared.data.get('rdOauthRefreshToken'), 'rotated');
  assert.equal(shared.data.get(ledgerKey).length, 0);
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 1);
  assert.equal(h.requests[1].headers.Authorization, 'Bearer fresh');
  h.requests[1].onerror();
  await tick();
});

test('live re-enable cannot restart a pending device authorization or replace the saved session', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  const poll = holdDelay(h, 2000);
  h.menus.get(oauthMenu)();
  h.click(h.action('Connect'));
  h.respond(h.requests[0], JSON.stringify({
    user_code:'synthetic', verification_url:'https://real-debrid.com/device', device_code:'fixture', expires_in:90, interval:2
  }));
  await tick();
  for (const value of [blocked, approved]) {
    shared.data.set(profileKey, value);
    h.w.dispatchEvent(new h.w.Event('pageshow'));
  }
  await poll();
  assert.equal(h.requests.length, 1);
  assert.equal(h.popups[0].document, undefined, 'cancelled authorization closes the popup');
  assert.equal(shared.data.get('rdOauthAccessToken'), 'local-test');
});

test('live endpoint edits and unrelated exclusions leave a local batch in progress', async t => {
  const shared = liveStorage();
  const h = await page(t, archive('files.example', [1,2], ''), shared, { script: loader });
  const timeout = h.w.setTimeout.bind(h.w);
  h.w.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 650 ? 0 : ms, ...args);
  h.key('KeyJ');
  h.click(h.action('Download 2'));
  await waitUntil(() => h.requests.length > 0);
  shared.data.set(profileKey, { ...approved, rdtBase: 'https://rdt.invalid/new/', excludedDomains: ['another.example'] });
  h.w.dispatchEvent(new h.w.Event('focus'));
  for (const n of [1, 2]) {
    h.respond(h.requests[n-1], JSON.stringify({download: 'https://direct.example/' + n}));
    await tick();
  }
  await wait(30);
  assert.deepEqual([...h.popups[0].document.querySelectorAll('iframe')].map(el => el.src),
    ['https://direct.example/1', 'https://direct.example/2']);
  assert.deepEqual(shared.data.get(ledgerKey).map(e => e.state), ['accepted', 'accepted']);
  assert.equal(h.requests.length, 2);
});

test('live exclusion suppresses a late status alert containing the private hostname', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  const status = h.menus.get('Show status and test RDT endpoint');
  const pending = status();
  assert.equal(h.requests.length, 1);
  shared.data.set(profileKey, blocked);
  h.respond(h.requests[0]);
  await pending;
  // The fixture treats any alert as a failure, including after an endpoint edit.
  shared.data.set(profileKey, { ...approved, rdtBase: 'https://rdt.invalid/other/' });
  await status();
  assert.equal(h.requests.length, 1);
});

const oauthMenu = 'Connect or reconnect Real-Debrid (OAuth)';
const deviceReply = {
  user_code: 'SYNTHETIC-CODE', device_code: 'fixture-device',
  verification_url: 'https://real-debrid.com/device', expires_in: 90, interval: 2
};

test('OAuth menu focuses Connect without opening a popup or requesting a device code', async t => {
  const h = await page(t, '', liveStorage(), { script: loader });
  const menu = h.menus.get(oauthMenu);
  menu();
  menu();
  assert.equal(h.popups.length, 0);
  assert.equal(h.requests.length, 0);
  assert.ok(h.get('dialog').open);
  assert.equal(h.root.activeElement, h.action('Connect'));
  h.action('Connect').click(); // An untrusted script click must do nothing.
  assert.equal(h.popups.length + h.requests.length, 0);
  h.click(h.action('Close'));
  assert.equal(h.requests.length, 0);
  menu();
  h.click(h.action('Connect'));
  assert.equal(h.popups.length, 1, 'open synchronously on the real click');
  assert.match(h.requests[0].url, /device\/code/);
  h.respond(h.requests[0], JSON.stringify(deviceReply));
  await tick();
  assert.match(h.popups[0].document.body.textContent, /SYNTHETIC-CODE/);
  assert.doesNotMatch(h.root.textContent, /SYNTHETIC-CODE/);
});

test('OAuth menu cannot start a connection from stale controls after an exclusion', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  h.menus.get(oauthMenu)();
  const button = h.action('Connect');
  shared.data.set(profileKey, blocked);
  h.click(button);
  assert.equal(h.get('dialog').open, false);
  assert.equal(h.popups.length + h.requests.length, 0);
  assert.equal(shared.data.get('rdOauthAccessToken'), 'local-test');
});

test('OAuth with blocked popups completes through a native code prompt, including when window.open throws', async t => {
  for (const throws of [false, true]) {
    const shared = liveStorage();
    const h = await page(t, sample, shared, { script: loader });
    const poll = holdDelay(h, 2000);
    h.w.open = () => { if (throws) throw new Error('blocked'); return null; };
    const prompts = [];
    h.w.prompt = (msg, code) => { prompts.push([msg, code]); return code; };
    h.key('KeyJ');
    h.click(h.action('Settings'));
    h.click(h.action('Connect'));
    assert.equal(h.requests.length, 1);
    h.respond(h.requests[0], JSON.stringify(deviceReply));
    await tick();
    assert.equal(prompts.length, 1);
    assert.match(prompts[0][0], /https:\/\/real-debrid\.com\/device/);
    assert.equal(prompts[0][1], deviceReply.user_code);
    assert.doesNotMatch(h.root.textContent + h.d.body.textContent, /SYNTHETIC-CODE|fixture-device/);
    assert.equal(h.w.location.hostname, 'page.example');
    await poll();
    assert.match(h.requests[1].url, /device\/credentials/);
    h.respond(h.requests[1], JSON.stringify({ client_id: 'fixture-id', client_secret: 'fixture-secret' }));
    await tick();
    assert.match(h.requests[2].url, /oauth\/v2\/token/);
    h.respond(h.requests[2], JSON.stringify({ access_token: 'replacement', refresh_token: 'refresh', expires_in: 3600 }));
    await tick();
    assert.equal(shared.data.get('rdOauthAccessToken'), 'replacement');
    assert.deepEqual(shared.data.get(profileKey), approved);
    assert.equal(h.requests.length, 3);
  }
});

test('OAuth with blocked popups preserves the session on cancel, invalid URL, expiry or exclusion during the prompt', async t => {
  for (const mode of ['cancel', 'invalid', 'expired', 'excluded']) {
    const shared = liveStorage();
    const h = await page(t, sample, shared, { script: loader });
    h.w.open = () => null;
    let prompted = 0;
    const now = Date.now();
    h.w.Date.now = () => now;
    h.w.prompt = () => {
      prompted++;
      if (mode === 'excluded') shared.data.set(profileKey, blocked);
      if (mode === 'expired') h.w.Date.now = () => now + 100_000;
      return mode === 'cancel' ? null : 'OK';
    };
    h.key('KeyJ');
    h.click(h.action('Settings'));
    h.click(h.action('Connect'));
    const response = { ...deviceReply };
    if (mode === 'invalid') response.verification_url = 'https://real-debrid.com.evil.invalid/device';
    h.respond(h.requests[0], JSON.stringify(response));
    await tick();
    assert.equal(prompted, mode === 'invalid' ? 0 : 1);
    assert.equal(h.requests.length, 1);
    assert.equal(shared.data.get('rdOauthAccessToken'), 'local-test');
    assert.equal(h.get('dialog').open, mode !== 'excluded');
    if (mode !== 'excluded') assert.equal(h.get('.inline').getAttribute('role'), 'alert');
  }
});

test('device expiry: late token after a blocked popup leaves the original session intact', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  let now = Date.now();
  h.w.Date.now = () => now;
  const poll = holdDelay(h, 2000);
  h.w.open = () => null;
  h.w.prompt = () => 'OK';
  h.menus.get(oauthMenu)();
  h.click(h.action('Connect'));
  h.respond(h.requests[0], JSON.stringify(deviceReply));
  await tick();
  now += deviceReply.expires_in * 1000 - 500;
  await poll();
  h.respond(h.requests[1], JSON.stringify({ client_id: 'fixture-id', client_secret: 'fixture-secret' }));
  await tick();
  assert.match(h.requests[2].url, /oauth\/v2\/token/);
  now += 501;
  h.respond(h.requests[2], JSON.stringify({ access_token: 'late', refresh_token: 'late-refresh', expires_in: 3600 }));
  await tick();
  assert.equal(shared.data.get('rdOauthAccessToken'), 'local-test');
  assert.equal(shared.data.has('rdOauthClientSecret'), false);
  assert.equal(h.get('.inline').getAttribute('role'), 'alert');
  assert.equal(h.requests.length, 3);
});

for (const [scenario, extra, warning] of [
  ['gap', archive('files.example',[3],''), /Missing 2/],
  ['repeated number', archive('files.example',[1],'?dup'), /Repeated part numbers/],
  ['mirror', archive('other.example',[1],''), null],
  ['sibling host', archive('other.files.example',[2],''), /server names/]
]) {
  test('late ' + scenario + ' withdraws automatic picks and keeps explicit choices', async t => {
    const shared = localStorageFixture(['files.example','other.example']);
    const h = await page(t, archive('files.example',[1],'') + sample, shared);
    h.key('KeyS');
    h.get('.row input').click();
    h.get('.row input').click();
    h.d.querySelector('main').insertAdjacentHTML('beforeend', extra);
    await wait(200);
    assert.equal(h.root.querySelectorAll('.row input:checked').length, 2);
    h.w.confirm = text => { h.prompts.push(text); return false; };
    h.click(h.get('footer .primary'));
    if (warning) assert.match(h.prompts[0], warning);
    h.key('KeyS');
    assert.equal(h.root.querySelectorAll('.row input:checked').length, 1);
    assert.match(h.get('.row input:checked').closest('.row').textContent, /North Pier/);
  });
}

test('late mirror removes an untouched automatic choice without reopening the panel', async t => {
  const h = await page(t, archive('files.example',[1],''), localStorageFixture(['files.example','other.example']));
  h.key('KeyS');
  assert.equal(h.get('.row input').checked, true);
  h.d.querySelector('main').insertAdjacentHTML('beforeend', archive('other.example',[1],''));
  await wait(200);
  assert.equal(h.get('footer .primary').disabled, true);
});

test('resuming a frozen results tab cannot repeat a part claimed by another tab', async t => {
  const shared = localStorageFixture();
  const h = await page(t, archive('files.example',[1,2],''), shared);
  const next = holdDelay(h, 650);
  await unlockPair(h);
  shared.data.get(ledgerKey)[1].busyUntil = Date.now() - 1;
  const b = await page(t, archive('files.example',[2],''), shared);
  await wait(30);
  b.key('KeyJ');
  b.click(b.action('History'));
  b.click(b.action('Reset'));
  b.key('KeyS');
  b.get('.row input').click(); // Only part 2 is present here.
  b.click(b.get('footer .primary'));
  await waitUntil(() => b.requests.length > 0);
  b.respond(b.requests[0], JSON.stringify({download:'https://direct.example/2?sig=abc#part'}));
  await tick();
  const dispatched = tab => [...tab.popups[0].document.querySelectorAll('iframe')].map(f => f.src);
  assert.deepEqual(dispatched(b), ['https://direct.example/2?sig=abc#part']);
  await next();
  assert.deepEqual(dispatched(h), ['https://direct.example/1?sig=abc#part']);
  assert.deepEqual(shared.data.get(ledgerKey).map(e => e.state), ['accepted', 'accepted']);
  assert.equal(h.action('Resume 1'), undefined);
});

test('Files completes the paused claim without leaving Resume available', async t => {
  const shared = localStorageFixture();
  const h = await page(t, archive('files.example',[1,2],''), shared);
  const next = holdDelay(h, 650);
  await unlockPair(h);
  h.popups[0].closed = true;
  await next();
  assert.ok(h.action('Resume 1'));
  h.click(h.root.querySelectorAll('.row .actions button:first-child')[1]);
  await tick();
  const results = h.popups[1].document;
  h.click(results.querySelector('button'));
  await waitUntil(() => results.querySelector('iframe'));
  assert.equal(results.querySelector('iframe').src, 'https://direct.example/2?sig=abc#part');
  assert.equal(h.action('Resume 1'), undefined);
  assert.deepEqual(shared.data.get(ledgerKey).map(e => e.state), ['accepted', 'accepted']);
  assert.equal(h.requests.length, 2);
});

async function manualResults(t) {
  const h = await page(t, sample, liveStorage(), { script: loader });
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  h.respond(h.requests[0], JSON.stringify([1,2].map(n => ({download:'https://direct.example/' + n}))));
  await tick();
  return h;
}

test('manual results protect individual requests and Download remaining across tabs', async t => {
  const h = await manualResults(t);
  const doc = h.popups[0].document;
  h.click(doc.querySelector('a'));
  await waitUntil(() => doc.querySelector('iframe'));
  h.click(doc.querySelector('button'));
  await waitUntil(() => doc.querySelectorAll('iframe').length === 2);
  assert.deepEqual([...doc.querySelectorAll('iframe')].map(f => f.src), ['https://direct.example/1','https://direct.example/2']);
  assert.deepEqual(h.shared.data.get(ledgerKey).map(e => e.state), ['accepted']);
  const other = await page(t, sample, h.shared);
  await wait(30);
  other.key('KeyS');
  assert.equal(other.get('footer .primary').disabled, true);
});

for (const change of ['account', 'source', 'reset', 'exclusion']) {
  test('a stale results tab cannot dispatch via button or link after ' + change, async t => {
    const h = await manualResults(t);
    const doc = h.popups[0].document;
    if (change === 'account') h.shared.data.set('rdOauthSessionGeneration', 'switched');
    if (change === 'source') h.d.querySelector('a').href += '?changed';
    if (change === 'exclusion') h.shared.data.set(profileKey, blocked);
    if (change === 'reset') {
      h.key('KeyJ');
      h.click(h.action('History'));
      h.click(h.action('Clear History'));
    }
    h.click(doc.querySelector('a'));
    h.click(doc.querySelector('button'));
    await wait(150);
    assert.equal(doc.querySelector('iframe,a[href]'), null);
    assert.equal(h.shared.data.get(ledgerKey).length, 0);
  });
}

test('ordinary files have a Resume action after a stopped selection', async t => {
  const h = await page(t, sample + '<a href="https://files.example/second">second</a>', localStorageFixture());
  const next = holdDelay(h, 650);
  h.key('KeyS');
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length > 0);
  for (const n of [1,2]) {
    h.respond(h.requests[n-1], JSON.stringify({download:'https://direct.example/' + n}));
    await tick();
  }
  h.popups[0].closed = true;
  await next();
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.equal(h.popups[1].document.querySelector('iframe').src, 'https://direct.example/2');
  assert.equal(h.requests.length, 2);
});

test('focus follows the same source and destination when a row and its shortcut disappear', async t => {
  const h = await page(t, archive('files.example',[1,2,3],''), localStorageFixture());
  h.key('KeyJ');
  const buttons = () => h.root.querySelectorAll('.row .actions button:first-child');
  buttons()[1].focus();
  h.d.querySelector('main a').remove();
  await wait(200);
  assert.equal(h.root.activeElement, buttons()[0]);
  assert.match(h.root.activeElement.getAttribute('aria-label'), /locally.*part2/);
  h.d.querySelector('main a').remove();
  await wait(200);
  assert.equal(h.root.activeElement, h.action('Quick actions'));
});

test('wake refreshes the list once and an unrelated history change does not rebuild it', async t => {
  const h = await page(t);
  h.key('KeyS');
  let renders = 0;
  const body = h.get('section'), replace = body.replaceChildren;
  body.replaceChildren = function (...args) { renders++; return replace.apply(this,args); };
  h.w.dispatchEvent(new h.w.Event('pageshow'));
  assert.equal(renders, 1);
  protect(h.shared, 'https://files.example/unrelated');
  h.shared.listeners.find(l => l.key === ledgerKey).callback(ledgerKey, null, [], true);
  assert.equal(renders, 1);
});

function refreshingStorage() {
  const shared = liveStorage();
  shared.data.set('rdOauthAccessTokenExpiresAt', 0);
  shared.data.set('rdOauthClientId', 'fixture');
  shared.data.set('rdOauthClientSecret', 'fixture-secret');
  shared.data.set('rdOauthRefreshToken', 'fixture-refresh');
  return shared;
}

for (const change of ['closed popup','changed source','lost claim']) {
  test('no new unlock after ' + change + ' during a token refresh', async t => {
    const shared = refreshingStorage();
    const h = await page(t, sample, shared, { script: loader });
    h.click(h.rd());
    await waitUntil(() => h.requests.length > 0);
    assert.match(h.requests[0].url, /oauth\/v2\/token/);
    if (change === 'closed popup') h.popups[0].closed = true;
    if (change === 'changed source') h.d.querySelector('a').href += '?changed';
    if (change === 'lost claim') protect(shared, h.d.querySelector('a').href);
    h.respond(h.requests[0], JSON.stringify({ access_token:'fresh', refresh_token:'rotated', expires_in:3600 }));
    await tick();
    assert.equal(h.requests.length, 1);
    assert.equal(shared.data.get('rdOauthRefreshToken'), 'rotated');
    if (change === 'lost claim') assert.equal(shared.data.get(ledgerKey)[0].owner, 'previous');
  });
}

test('a rejected refresh cannot silently move the next archive part to another login', async t => {
  const shared = refreshingStorage();
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  const h = await page(t, archive('files.example',[1,2],''), shared);
  h.key('KeyJ');
  h.click(h.action('Download 2'));
  await waitUntil(() => h.requests.length > 0);
  h.respond(h.requests[0], JSON.stringify({ download:'https://direct.example/1' }));
  await tick();
  for (const i of [1,2]) {
    await waitUntil(() => h.requests.length > i);
    h.requests[i].onload({ status:401, responseText:'{"error_code":8}' });
    await tick();
  }
  assert.match(h.requests[2].url, /oauth\/v2\/token/);
  assert.equal(h.requests.length, 3);
  assert.equal(shared.data.get(ledgerKey).length, 0);
});

test('cancel while polling suppresses the token exchange and failed clipboard copies leave no hidden fields', async t => {
  const h = await page(t, '', liveStorage(), { script: loader });
  const poll = holdDelay(h, 2000);
  h.menus.get(oauthMenu)();
  h.click(h.action('Connect'));
  h.respond(h.requests[0], JSON.stringify(deviceReply));
  await tick();
  const popup = h.popups[0];
  popup.document.execCommand = () => { throw Error('clipboard unavailable'); };
  popup.document.querySelector('button').click();
  assert.equal(popup.document.querySelector('textarea'), null);
  await poll();
  popup.closed = true;
  h.respond(h.requests[1], JSON.stringify({client_id:'fixture', client_secret:'fixture-secret'}));
  await tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.shared.data.get('rdOauthAccessToken'), 'local-test');
});

test('a burst of protected links schedules a single list rebuild', async t => {
  const shared = localStorageFixture();
  const parts = Array.from({length:30}, (_,i) => i + 1);
  const pending = [];
  for (const n of parts) protect(shared,'https://files.example/file/id/Studio.Session.part' + n + '.rar');
  const crypto = {subtle:{digest: (_, data) => new Promise(resolve => {
    pending.push(() => resolve(createHash('sha256').update(data).digest()));
  })}};
  const h = await page(t, archive('files.example',parts,''), shared, {crypto});
  h.key('KeyS');
  const body = h.get('section'), replace = body.replaceChildren;
  let renders = 0;
  body.replaceChildren = function (...args) { renders++; return replace.apply(this,args); };
  pending.forEach(resolve => resolve());
  await wait(40);
  assert.equal(renders, 1);
  assert.equal(h.get('footer .primary').disabled, true);
});

test('a legacy profile keeps local downloads and exclusions without trusting its retired URL', async t => {
  const shared = liveStorage();
  const legacy = { jdownloaderEndpoint: 'https://old.invalid/flash/add', authorizedHost: 'old.invalid', excludedDomains: ['blocked.invalid'] };
  shared.data.set(profileKey, legacy);
  const h = await page(t, sample, shared, { script: loader });
  assert.equal(h.d.querySelectorAll(controls + ' button').length, 1);
  assert.equal(h.menus.has('Send all supported page links to RDT'), false);
  h.key('KeyJ');
  h.click(h.action('Settings'));
  assert.match(h.root.textContent, /Local downloads only/);
  const defaults = [];
  h.w.alert = () => {};
  h.w.prompt = (label, current) => {
    defaults.push(current);
    return defaults.length === 1 ? 'https://rdt.invalid' : current;
  };
  h.click(h.action('Configure RDT'));
  assert.deepEqual(defaults, ['', 'blocked.invalid']);
  assert.deepEqual(shared.data.get(profileKey), { ...approved, excludedDomains: legacy.excludedDomains });
  assert.equal(h.requests.length, 0);
  h.click(h.rd());
  await waitUntil(() => h.requests.length > 0);
  assert.match(h.requests[0].url, /unrestrict\/link/);
  const next = await page(t, sample, shared, { script: loader });
  assert.equal(next.rdt().hidden, false);
  assert.equal(next.rdt().textContent, 'Send to RDT');
  assert.equal(next.requests.length, 0);
});

test('a changed second release cannot be submitted after the first was accepted', async t => {
  const h = await page(t, archive('files.example', [2,1], '') + sample);
  await h.useRDT();
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length > 0);
  assert.equal(JSON.parse(h.requests[0].data).links.split('\r\n').length, 2);
  h.d.querySelector('a[href*="opaque"]').href = 'https://files.example/changed';
  h.respond(h.requests[0]);
  await wait(200);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.shared.data.get(ledgerKey).map(e => e.state), ['accepted', 'accepted']);
});

test('two selected hosts create independent jobs and a rejection stops remaining work', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['files.example', 'two.example', 'third.example']);
  const h = await page(t, sample + sample.replace('files.', 'two.') + sample.replace('files.', 'third.'), shared);
  await h.useRDT();
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length > 0);
  assert.equal(JSON.parse(h.requests[0].data).links, 'https://files.example/item?t=opaque#part');
  h.respond(h.requests[0]);
  await waitUntil(() => h.requests.length > 1);
  assert.equal(JSON.parse(h.requests[1].data).links, 'https://two.example/item?t=opaque#part');
  h.requests[1].onload({ status: 403, responseText: 'private-error' });
  await wait(160);
  assert.equal(h.requests.length, 2);
  assert.deepEqual([...h.d.querySelectorAll(controls + ' button:last-child')].map(b => b.textContent),
    ['✓ Accepted', 'Retry RDT', 'Send to RDT']);
  assert.doesNotMatch(h.root.textContent, /private-error/);
});

test('a stale or signed-out version probe cannot imply RDT is ready', async t => {
  const h = await page(t);
  h.key('KeyJ');
  h.click(h.action('Settings'));
  for (const [status, responseText, expected] of [
    [200, '{"version":"2.0.146.0"}', /require RDT/],
    [200, '<html>sign in</html>', /Unexpected/],
    [403, 'secret', /Sign in to RDT/]
  ]) {
    h.click(h.action('Test connection'));
    const request = h.requests.at(-1);
    assert.equal(request.method, 'GET');
    assert.equal(request.data, undefined);
    request.onload({status, responseText});
    await tick();
    assert.match(h.get('section').textContent, expected);
    assert.doesNotMatch(h.get('section').textContent, /secret|Connected ·/);
  }
});

test('ambiguous replies including duplicate jobs are protected against silent resubmission', async t => {
  for (const reply of [
    {status: 200, responseText: 'success'},
    {status: 200, responseText: '{"torrentId":"00000000-0000-0000-0000-000000000000"}'},
    {status: 200, responseText: jobResponse, finalUrl: 'https://rdt.example/login'},
    {status: 400, responseText: 'These links were already added'},
    {status: 400, responseText: 'private server error'}
  ]) {
    const h = await page(t, sample, storage(), {crypto: null});
    h.click(h.rdt());
    h.requests[0].onload(reply);
    await tick();
    assert.equal(h.rdt().textContent, 'Check RDT');
    assert.doesNotMatch(h.root.textContent, /private server error/);
  }
});

test('URLs the RDT text parser would silently truncate are never posted', async t => {
  for (const suffix of ["'name", ')', ']', '.', ';', ',']) {
    const h = await page(t, sample.replace('#part', '#part' + suffix), storage(), {crypto: null});
    h.click(h.rdt());
    await tick();
    assert.equal(h.requests.length, 0);
    assert.match(h.root.textContent, /would change/);
  }
});

function safariRelay(t, { reply, markup = sample } = {}) {
  const shared = liveStorage();
  const windows = [], saved = new Map(), calls = [];
  const options = { script: loader, prepare(w) {
    Object.defineProperty(w.navigator, 'userAgent', { value: 'Version/26.1 Safari/605.1.15' });
    w.GM_openInTab = (url, opts) => {
      assert.equal(opts.active, false);
      const tab = { url, close() { this.closed = true; this.onclose?.(); } };
      windows.push(tab);
      return tab;
    };
    // Safari may not invoke save callbacks or send a storage change event.
    w.GM_saveTab = data => saved.set(w, structuredClone(data));
    w.GM_getTabs = cb => queueMicrotask(() => cb(Object.fromEntries([...saved.values()].entries())));
    const timeout = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 200 ? 8 : ms, ...args);
    w.fetch = async (url, init) => {
      calls.push({ url, init });
      if (typeof reply === 'function') return reply(calls.length);
      return reply ?? { status: 200, text: async () => init.method === 'GET' ? versionResponse : jobResponse };
    };
  }};
  const open = url => page(t, url ? sample : markup, shared, { ...options, url });
  return { shared, windows, saved, calls, open, async batch() {
    const h = await open();
    await h.useRDT();
    h.click(h.get('footer .primary'));
    await waitUntil(() => windows.length > 0);
    return h;
  }, async visit() {
    const worker = await open(windows.at(-1).url);
    await wait(55);
    return worker;
  }};
}

test('Safari uses a private one-shot tab for protected version and delivery without exposing the links', async t => {
  const r = safariRelay(t);
  const h = await r.open();
  h.key('KeyJ');
  h.click(h.action('Settings'));
  assert.match(h.root.textContent, /Safari tab/);
  assert.equal(r.windows.length, 0);
  h.click(h.action('Test connection'));
  assert.match(r.windows[0].url, /^https:\/\/rdt\.invalid\/#rdt-[a-f0-9-]{36}$/);
  const worker = await r.visit();
  assert.equal(worker.root, undefined);
  assert.equal(worker.menus.size, 0);
  assert.equal(r.calls[0].url, approved.rdtBase + 'Api/Settings/Version');
  assert.equal(r.calls[0].init.method, 'GET');
  assert.equal(r.calls[0].init.body, undefined);
  assert.equal(r.windows[0].closed, true);
  assert.match(h.root.textContent, /Connected · 2\.0\.147\.0/);
  h.click(h.rdt());
  await waitUntil(() => r.windows.length === 2);
  assert.equal(r.windows.length, 2);
  assert.notEqual(r.windows[1].url, r.windows[0].url);
  await r.visit();
  const {url, init} = r.calls[1];
  assert.equal(url, approved.rdtBase + 'Api/Torrents/UploadDdlLinks');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.deepEqual(JSON.parse(init.body), {
    links: 'https://files.example/item?t=opaque#part', torrent: {category:'manual-ddl',downloadRetryAttempts:3}
  });
  assert.equal(r.windows[1].closed, true);
  assert.deepEqual(r.saved.get(h.w) ?? {}, {});
  assert.doesNotMatch(JSON.stringify(r.windows), /opaque|files\.example|oauth/i);
  assert.ok(![...r.shared.data.keys()].some(key => key.includes('rdtSignal')));
  assert.equal(h.rdt().textContent, '✓ Accepted');
  assert.equal(h.requests.length, 0);
  await r.visit();
  assert.equal(r.calls.length, 2, 'reopening the fragment cannot replay a submission');
});

test('Safari cancels a changed link, exclusion or server while the background tab is opening', async t => {
  for (const action of ['link', 'server', 'excluded', 'pagehide']) {
    const r = safariRelay(t);
    const h = await r.open();
    h.click(h.rdt());
    await waitUntil(() => r.windows.length > 0);
    if (action === 'link') h.d.querySelector('a').href = 'https://files.example/changed';
    if (action === 'server') r.shared.data.set(profileKey, {...approved, rdtBase:'https://rdt.invalid/new/'});
    if (action === 'excluded') r.shared.data.set(profileKey, blocked);
    if (action === 'pagehide') h.w.dispatchEvent(new h.w.Event('pagehide'));
    await r.visit();
    await tick();
    assert.equal(r.calls.length, 0);
    assert.equal(r.windows[0].closed, true);
    assert.deepEqual(r.saved.get(h.w) ?? {}, {});
  }
});

test('Safari ignores unrelated tabs and untrusted messages and handles a closed tab without sending', async t => {
  const r = safariRelay(t);
  const h = await r.open();
  h.click(h.rdt());
  await waitUntil(() => r.windows.length > 0);
  const tab = r.windows[0];
  for (const address of [approved.rdtBase, approved.rdtBase + 'add' + new URL(tab.url).hash,
    approved.rdtBase + '?other' + new URL(tab.url).hash]) {
    const admin = await r.open(address);
    assert.equal(admin.menus.size, 0);
    assert.equal(admin.rd(), null);
  }
  h.w.dispatchEvent(new h.w.MessageEvent('message', {data:{step:'ready',id:tab.url.split('#rdt-')[1]}}));
  assert.equal(r.saved.size, 0);
  r.shared.data.set(profileKey, {...approved, excludedDomains:['rdt.invalid']});
  await r.visit();
  assert.equal(r.calls.length, 0);
  tab.close();
  await tick();
  assert.equal(h.rdt().textContent, 'Retry RDT');
  assert.equal(h.requests.length, 0);
});

test('Safari keeps ambiguous writes protected and redacts RDT errors', async t => {
  const r = safariRelay(t, {reply: {status: 500, text:async () => 'private server message'}});
  const h = await r.open();
  h.click(h.rdt());
  await waitUntil(() => r.windows.length > 0);
  await r.visit();
  assert.equal(h.rdt().textContent, 'Check RDT');
  assert.equal(r.calls.length, 1);
  assert.doesNotMatch(h.root.textContent + JSON.stringify([...r.saved.values()]), /private server message/);
});

const safariBatchLinks = archive('files.example', [2, 1], '?sig=a%2Bb#part') + sample + sample.replace('opaque', 'last');
const safariAccepted = { status: 200, text: async () => jobResponse };

test('Safari reuses one background tab for a complete batch with separate, ordered RDT jobs', async t => {
  const r = safariRelay(t, { markup:safariBatchLinks });
  const h = await r.batch();
  await r.visit();
  await waitUntil(() => r.windows[0].closed);
  assert.equal(r.windows.length, 1);
  assert.deepEqual(r.calls.map(c => JSON.parse(c.init.body).links), [
    [1,2].map(n => 'https://files.example/file/id/Studio.Session.part' + n + '.rar?sig=a%2Bb#part').join('\r\n'),
    'https://files.example/item?t=opaque#part', 'https://files.example/item?t=last#part'
  ]);
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), Array(4).fill('accepted'));
  assert.deepEqual(r.saved.get(h.w), {});
  assert.equal(h.requests.length, 0);
});

test('Safari waits for each matching reply, ignores stale records and stops on rejection', async t => {
  const second = Promise.withResolvers();
  const r = safariRelay(t, { markup:safariBatchLinks, reply: n => n === 2 ? second.promise : safariAccepted });
  const h = await r.batch();
  const worker = await r.visit();
  await waitUntil(() => r.calls.length === 2);
  const lastReply = r.saved.get(worker.w);
  const pending = r.saved.get(h.w);
  assert.equal(lastReply.id, pending.id);
  assert.notEqual(lastReply.target, pending.target);
  assert.equal(lastReply.next, pending.target);
  // The last successful reply stays visible while the second request is pending.
  await wait(150);
  assert.equal(r.calls.length, 2);
  assert.equal(r.windows.length, 1);
  assert.ok(!r.windows[0].closed);
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted','sending']);
  second.resolve({ status:403, text:async () => 'private error' });
  await waitUntil(() => r.windows[0].closed);
  assert.deepEqual(r.saved.get(h.w), {});
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted']);
  assert.deepEqual([...h.d.querySelectorAll(controls + ' button:last-child')].map(b => b.textContent),
    ['✓ Accepted','✓ Accepted','Retry RDT','Send to RDT']);
  assert.doesNotMatch(h.root.textContent, /private error/);
});

test('Safari releases its batch tab when a later link, endpoint, exclusion or duplicate claim changes', async t => {
  for (const change of ['link','server','exclude','duplicate']) {
    const first = Promise.withResolvers();
    const r = safariRelay(t, { markup:safariBatchLinks, reply: () => first.promise });
    const h = await r.batch();
    await r.visit();
    await waitUntil(() => r.calls.length === 1);
    const link = h.d.querySelector('a[href*="opaque"]');
    if (change === 'link') link.href = 'https://files.example/substituted';
    if (change === 'server') r.shared.data.set(profileKey, {...approved, rdtBase:'https://rdt.invalid/new/'});
    if (change === 'exclude') r.shared.data.set(profileKey, {...approved, excludedDomains:['rdt.invalid']});
    if (change === 'duplicate') protect(r.shared, link.href, {local:false});
    first.resolve(safariAccepted);
    await waitUntil(() => r.windows[0].closed);
    assert.equal(r.calls.length, 1, change);
    assert.equal(r.windows.length, 1, change);
    assert.deepEqual(r.saved.get(h.w), {});
    const records = r.shared.data.get(ledgerKey);
    assert.equal(records.filter(e => e.owner !== 'previous' && e.state === 'accepted').length, 2);
    assert.ok(!records.some(e => e.state === 'sending'));
  }
});

test('Safari stops when either tab closes or the background listener expires between jobs', async t => {
  for (const owner of ['source','worker','expired']) {
    const first = Promise.withResolvers();
    const r = safariRelay(t, { markup:safariBatchLinks, reply: () => first.promise });
    const h = await r.batch();
    await r.visit();
    await waitUntil(() => r.calls.length === 1);
    const resume = holdDelay(h, 100);
    first.resolve(safariAccepted);
    await waitUntil(() => r.shared.data.get(ledgerKey).length === 3);
    if (owner === 'source') h.w.dispatchEvent(new h.w.Event('pagehide'));
    else if (owner === 'worker') r.windows[0].close();
    else {
      const now = Date.now();
      h.w.Date.now = () => now + 25000;
    }
    await resume();
    await waitUntil(() => r.windows[0].closed);
    assert.equal(r.windows.length, 1);
    assert.equal(r.calls.length, 1);
    assert.deepEqual(r.saved.get(h.w), {});
    assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted']);
  }
});

test('Safari stops before publishing another job if the background tab reloads between jobs', async t => {
  const first = Promise.withResolvers();
  const r = safariRelay(t, { markup:safariBatchLinks, reply: () => first.promise });
  const h = await r.batch();
  const worker = await r.visit();
  await waitUntil(() => r.calls.length === 1);
  const resume = holdDelay(h, 100);
  first.resolve(safariAccepted);
  await waitUntil(() => r.shared.data.get(ledgerKey).length === 3);
  // A reload keeps the same tab handle and fragment, but replaces its listener and tab data.
  worker.w.close();
  r.saved.delete(worker.w);
  const replacement = await r.open(r.windows[0].url);
  assert.equal(r.saved.get(replacement.w).step, 'ready');
  const expire = holdDelay(h, 24000);
  await resume();
  const unsent = r.saved.get(h.w)?.step;
  if (!r.windows[0].closed) await expire();
  await tick();
  assert.equal(r.windows.length, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.windows[0].closed, true);
  assert.deepEqual(r.saved.get(h.w), {});
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted']);
  assert.notEqual(unsent, 'send');
  assert.deepEqual([...h.d.querySelectorAll(controls + ' button:last-child')].map(b => b.textContent),
    ['✓ Accepted','✓ Accepted','Retry RDT','Send to RDT']);
});

test('Safari keeps uncertainty if the background tab reloads after the second handoff', async t => {
  const second = Promise.withResolvers();
  const r = safariRelay(t, { markup:safariBatchLinks, reply: n => n === 2 ? second.promise : safariAccepted });
  const h = await r.batch();
  const expire = holdDelay(h, 24000);
  const worker = await r.visit();
  await waitUntil(() => r.calls.length === 2);
  worker.w.close();
  r.saved.delete(worker.w);
  await r.visit();
  await expire();
  assert.equal(r.calls.length, 2);
  assert.equal(r.windows.length, 1);
  assert.equal(r.windows[0].closed, true);
  assert.deepEqual(r.saved.get(h.w), {});
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted','unknown']);
  assert.match(h.root.textContent, /Check RDT/);
});

test('Safari protects an interrupted second job and ignores its late response', async t => {
  const second = Promise.withResolvers();
  const r = safariRelay(t, { markup:safariBatchLinks, reply: n => n === 2 ? second.promise : safariAccepted });
  const h = await r.batch();
  await r.visit();
  await waitUntil(() => r.calls.length === 2);
  r.windows[0].close();
  second.resolve(safariAccepted);
  await tick();
  assert.equal(r.windows.length, 1);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), ['accepted','accepted','unknown']);
  assert.deepEqual(r.saved.get(h.w), {});
  assert.match(h.root.textContent, /Check RDT/);
});

test('Safari starts a fresh deadline for every job and does not share the tab with a connection check', async t => {
  let elapsed = 0;
  const r = safariRelay(t, { markup:safariBatchLinks, reply: () => {
    elapsed += 10000;
    return safariAccepted;
  }});
  const h = await r.batch();
  const now = Date.now();
  h.w.Date.now = () => now + elapsed;
  const worker = await r.open(r.windows[0].url);
  worker.w.Date.now = () => now + elapsed;
  await waitUntil(() => r.calls.length === 1 && !r.saved.get(h.w)?.links);
  h.click(h.action('Settings'));
  h.click(h.action('Test connection'));
  await waitUntil(() => r.windows[0].closed);
  assert.equal(elapsed, 30000);
  assert.equal(r.windows.length, 1);
  assert.deepEqual(r.calls.map(c => c.init.method), ['POST','POST','POST']);
  assert.deepEqual(r.shared.data.get(ledgerKey).map(e => e.state), Array(4).fill('accepted'));
  h.click(h.action('Test connection'));
  assert.equal(r.windows.length, 2);
  assert.notEqual(r.windows[0].url, r.windows[1].url);
  r.windows[1].close();
  await tick();
});

test('Review: partial Files progress prevents silent re-selection in a second tab', async t => {
  const a = await manualResults(t);
  const doc = a.popups[0].document;
  a.click(doc.querySelector('a'));
  await waitUntil(() => doc.querySelectorAll('iframe').length === 1);
  assert.equal(doc.querySelector('iframe').src, 'https://direct.example/1');
  const b = await page(t, sample, a.shared, { script: loader });
  await wait(35);
  b.key('KeyS');
  assert.equal(b.get('footer .primary').disabled, true,
    'A second tab must not select an entire source that already sent one file');
});

test('Review: Stop keeps the direct fallback usable for a requested part only', async t => {
  const h = await page(t, archive('files.example', [1, 2], ''), localStorageFixture());
  const advance = holdDelay(h, 650);
  await unlockPair(h);
  const doc = h.popups[0].document;
  h.click(doc.querySelector('button'));
  await advance();
  assert.ok(h.action('Resume 1'));
  assert.equal(doc.querySelectorAll('iframe').length, 1);
  const [sent, unsent] = doc.querySelectorAll('a');
  assert.equal(sent.href, doc.querySelector('iframe').src);
  assert.ok(sent.hasAttribute('href'));
  assert.equal(h.prevented(sent), false,
    'Explicit fallback click on the already requested part should be allowed');
  assert.ok(!unsent.hasAttribute('href') || h.prevented(unsent));
});

test('Review: stopping on a rate limit does not log untouched parts as failed', async t => {
  const h = await page(t, archive('files.example', [1, 2, 3], ''), localStorageFixture());
  h.key('KeyJ');
  h.click(h.action('Download 3'));
  await waitUntil(() => h.requests.length > 0);
  h.requests[0].onload({ status: 429, responseText: '{}' });
  await tick();
  assert.equal(h.requests.length, 1);
  h.click(h.action('History'));
  assert.equal(h.root.querySelectorAll('section .row').length, 1, 'Only part 1 was attempted');
});

for (const local of [true, false]) {
  test('Review: ' + (local ? 'local' : 'RDT') + ' shortcut rechecks label-derived archive parts', async t => {
    const links = [1, 2].map(n => '<a href="https://files.example/' + n + '">Set.part' + n + '.rar</a>').join('');
    const h = await page(t, links, liveStorage(), { script: loader });
    if (local) h.key('KeyJ');
    else await h.useRDT();
    const name = local ? 'Download 2' : 'Send 2';
    assert.ok(h.action(name));
    h.d.querySelectorAll('main a')[1].textContent = 'Set.part1.rar';
    await wait(190);
    const action = h.action(name);
    if (action && !action.disabled) h.click(action);
    await wait(170);
    assert.equal(h.requests.length, 0, 'The shortcut must not submit repeated parts');
    assert.match(h.get('section').textContent, /Repeated part numbers/);
  });
}

test('RDT progress updates without rebuilding the selection for every claim and reply', async t => {
  const h = await page(t, sample + sample.replace('opaque', 'second'));
  await h.useRDT();
  const advance = holdDelay(h, 100);
  h.click(h.get('footer .primary'));
  const row = h.get('section .row');
  for (let n = 1; n <= 2; n++) {
    await waitUntil(() => h.shared.data.get(ledgerKey)?.length === n);
    await advance();
    assert.equal(h.requests.length, n);
    assert.equal(h.get('section .row'), row);
    if (n === 2) assert.match(h.get('footer').textContent, /1 of 2 links accepted/);
    h.respond(h.requests[n - 1]);
  }
  await tick();
  assert.equal(h.get('footer .primary').disabled, true);
  assert.equal(h.root.querySelectorAll('section .row .state').length, 2);
  assert.ok([...h.root.querySelectorAll('section .row .state')].every(el => el.textContent.includes('accepted')));
});

test('restoring a page during a direct RDT send preserves the reply but cancels the remaining jobs', async t => {
  const h = await page(t, sample + sample.replace('opaque', 'second'));
  await h.useRDT();
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length === 1);
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', { persisted: true }));
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', { persisted: true }));
  h.respond(h.requests[0]);
  await tick();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.shared.data.get(ledgerKey).map(e => e.state), ['accepted']);
  assert.equal(h.get('footer .primary').textContent, 'Send 1 to RDT');
});

for (const state of ['accepted', 'unknown']) {
  test('Review: rejected RDT resend preserves earlier ' + state + ' protection', async t => {
    const shared = liveStorage();
    const a = await page(t, sample, shared, { script: loader });
    const b = await page(t, sample, shared, { script: loader });
    a.click(a.rdt());
    await waitUntil(() => a.requests.length === 1);
    if (state === 'accepted') a.respond(a.requests[0]);
    else a.requests[0].ontimeout();
    await tick();
    const original = structuredClone(shared.data.get(ledgerKey));
    assert.equal(original[0].state, state);
    a.click(a.rdt());
    await waitUntil(() => a.requests.length === 2);
    a.requests[1].onload({ status: 403, responseText: '' });
    await tick();
    await b.useRDT();
    assert.equal(b.get('footer .primary').disabled, true, 'Peer can silently resend this link');
    assert.deepEqual(shared.data.get(ledgerKey), original);
  });
}

test('Review: a missed host update is reconciled when the page returns', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader });
  assert.ok(h.rd());
  const stamp = { clock: Date.now(), id: 'refresh' };
  shared.data.set('rdSupportedHostsStateV1', {
    requested: stamp, accepted: stamp, hosts: ['other.example'], updatedAt: Date.now()
  });
  h.w.dispatchEvent(new h.w.Event('pageshow'));
  h.w.dispatchEvent(new h.w.Event('focus'));
  h.d.dispatchEvent(new h.w.Event('visibilitychange'));
  if (h.rd() && !h.rd().disabled && !h.rd().parentNode.hidden) h.click(h.rd());
  await wait(175);
  assert.equal(h.requests.length, 0, 'Removed host is still usable');
  assert.equal(h.rd(), null);
});

test('Review: discovering a different host list in Settings creates one refresh control', async t => {
  const h = await loaderPage(t);
  const stamp = { clock: Date.now(), id: 'refresh' };
  h.shared.data.set('rdSupportedHostsStateV1', {
    requested: stamp, accepted: stamp, hosts: ['other.example'], updatedAt: Date.now()
  });
  h.menus.get('Downloader settings and diagnostics')();
  const names = [...h.root.querySelectorAll('section button')].map(b => b.textContent);
  for (const label of ['Refresh', 'Check loader now']) {
    assert.equal(names.filter(name => name === label).length, 1, label);
  }
});

test('Review: changing the RDT base deactivates controls on the new admin page', async t => {
  const shared = liveStorage();
  const h = await page(t, sample, shared, { script: loader, url: 'https://new.invalid/ui/page' });
  assert.ok(h.rd());
  shared.data.set(profileKey, { ...approved, rdtBase: 'https://new.invalid/ui/', authorizedHost: 'new.invalid' });
  h.w.dispatchEvent(new h.w.Event('focus'));
  assert.ok(!h.rd() || h.rd().parentNode.hidden, 'The new RDT admin tab still has active controls');
});

test('Review: an undated peer cannot suppress a locally confirmed downgrade', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, { version: '1.4.4', lastAttempt: Date.now() });
  const start = (v, stamp) => page(t, sample, shared, { script: loader, info: loaderInfo(v, stamp) });
  const h = await start('1.4.4', 100);
  h.menus.get('Downloader settings and diagnostics')();
  h.w.GM_info.script = loaderInfo('1.4.2', 200).script;
  await start('1.4.2', 200);
  const expected = /Loader 1\.4\.2 installed · Reload this tab/;
  assert.match(h.get('section').textContent, expected);
  await start('1.4.3', undefined);
  assert.match(h.get('section').textContent, expected);
});

test('Review: local-only mode hides the RDT quick action', async t => {
  const shared = liveStorage();
  shared.data.set(profileKey, { ...approved, rdtBase: '', authorizedHost: '' });
  const h = await page(t, sample, shared, { script: loader });
  h.key('KeyJ');
  const remote = h.action('Send to RDT');
  assert.equal(remote, undefined);
  assert.equal(h.rdt(), null);
});

test('Review: a spacer after a link does not make it disappear from selection', async t => {
  const h = await page(t);
  h.d.querySelector('main a').after(' ');
  await waitUntil(() => h.d.querySelector('main a').nextSibling === h.rd().parentNode);
  h.key('KeyS');
  assert.equal(h.get('footer .primary').textContent, 'Download 1 locally');
});

test('Review: two tabs refreshing one expired session retain a successful rotation', async t => {
  const shared = refreshingStorage();
  const a = await page(t, sample, shared, { script: loader });
  const b = await page(t, sample.replace('opaque', 'second'), shared, { script: loader });
  a.click(a.rd());
  b.click(b.rd());
  const refreshes = () => [...a.requests, ...b.requests].filter(r => r.url.endsWith('/token'));
  await waitUntil(() => refreshes().length > 0);
  assert.equal(refreshes().length, 1);
  a.respond(refreshes()[0], JSON.stringify({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
  const unlocks = () => [...a.requests, ...b.requests].filter(r => r.url.endsWith('/unrestrict/link'));
  await waitUntil(() => unlocks().length === 2);
  assert.equal(refreshes().length, 1);
  assert.equal(shared.data.has('rdOauthRefreshLease'), false);
  for (const request of unlocks()) {
    assert.equal(request.headers.Authorization, 'Bearer fresh');
    request.onerror();
  }
  await tick();
  assert.equal(shared.data.get('rdOauthRefreshToken'), 'rotated', 'A valid rotation was discarded');
  assert.ok(![...a.requests, ...b.requests].some(r => r.url.includes('/device/code')));
});

test('Review: a page restored during the first Safari reservation cannot start a new handoff', async t => {
  const r = safariRelay(t, { markup: safariBatchLinks });
  const h = await r.open();
  await h.useRDT();
  const advance = holdDelay(h, 100);
  h.click(h.get('footer .primary'));
  await waitUntil(() => r.shared.data.get(ledgerKey)?.length === 2);
  assert.equal(r.windows.length, 0);
  for (const type of ['pagehide', 'pageshow']) {
    h.w.dispatchEvent(new h.w.PageTransitionEvent(type, { persisted: true }));
  }
  await advance();
  if (r.windows.length) await r.visit();
  assert.equal(r.calls.length, 0, 'A restored request sent a job before a new user action');
  assert.equal(r.windows.length, 0);
});

test('partial local protection follows only the remaining files through Resume and expires on Reset', async t => {
  const h = await manualResults(t);
  const doc = h.popups[0].document;
  const [first, second] = doc.querySelectorAll('a');
  h.click(first);
  await waitUntil(() => doc.querySelector('iframe'));
  assert.equal(h.shared.data.get(ledgerKey)[0].state, 'unknown');
  assert.equal(h.prevented(first), false);
  h.key('KeyJ');
  h.click(h.action('Resume 1'));
  await waitUntil(() => h.popups[1]?.document.querySelector('iframe'));
  assert.deepEqual([...h.popups[1].document.querySelectorAll('iframe')].map(f => f.src), [second.href]);
  assert.equal(h.requests.length, 1, 'Resume reuses the remaining file');
  assert.equal(h.shared.data.get(ledgerKey)[0].state, 'accepted');
  assert.equal(h.action('Resume 1'), undefined);
  h.click(h.action('History'));
  h.click(h.action('Reset'));
  assert.equal(h.prevented(first), true);
  assert.equal(h.prevented(second), true);
  assert.equal(h.shared.data.get(ledgerKey).length, 0);
});

test('Stop protects a partially sent source and its fallback still requires its own live source', async t => {
  const h = await page(t, sample, localStorageFixture());
  const advance = holdDelay(h, 650);
  h.key('KeyS');
  h.click(h.get('footer .primary'));
  await waitUntil(() => h.requests.length);
  h.respond(h.requests[0], JSON.stringify([1, 2].map(n => ({ download: 'https://direct.example/' + n }))));
  await tick();
  const doc = h.popups[0].document;
  h.click(doc.querySelector('button'));
  await advance();
  assert.equal(h.shared.data.get(ledgerKey)[0].state, 'unknown');
  assert.equal(h.prevented(doc.querySelector('a')), false);
  assert.ok(h.action('Resume 1'));
  h.d.querySelector('a').href += '#changed';
  assert.equal(h.prevented(doc.querySelector('a')), true);
});

test('a closed popup during reservation leaves untouched sources out of history', async t => {
  const h = await page(t, archive('files.example', [1, 2], ''), localStorageFixture());
  const advance = holdDelay(h, 100);
  h.key('KeyJ');
  h.click(h.action('Download 2'));
  await waitUntil(() => h.shared.data.get(ledgerKey)?.length === 2);
  h.popups[0].closed = true;
  await advance();
  h.click(h.action('History'));
  assert.equal(h.requests.length, 0);
  assert.equal(h.root.querySelectorAll('section .row').length, 0);
  assert.deepEqual(h.shared.data.get(ledgerKey), []);
});

test('a thrown popup error gives local download guidance without changing history', async t => {
  for (const h of [await page(t, sample, localStorageFixture()), await manualResults(t)]) {
    const before = h.requests.length;
    h.w.open = () => { throw new h.w.DOMException('Blocked'); };
    h.click(h.rd());
    await tick();
    assert.match(h.get('.notice').textContent, /Allow popups/);
    assert.equal(h.requests.length, before);
    assert.deepEqual(h.shared.data.get(ledgerKey) || [], []);
  }
});

test('only the exact RDT admin path is skipped if the endpoint changes during cold startup', async t => {
  for (const path of ['/ui', '/ui/detail', '/ui-other']) {
    const shared = liveStorage();
    for (const key of ['source', 'lastAttempt']) shared.data.delete('rdJdLoader.sharedCore.' + key + '.v1');
    const h = await page(t, sample, shared, { script: loader, url: 'https://new.invalid' + path });
    await waitUntil(() => h.requests.length === 1);
    shared.data.set(profileKey, { ...approved, rdtBase: 'https://new.invalid/ui/', authorizedHost: 'new.invalid' });
    h.respond(h.requests[0], source);
    h.w.dispatchEvent(new h.w.Event('focus'));
    assert.equal(Boolean(h.rd()), path === '/ui-other');
    assert.equal(h.requests.length, 1);
    assert.equal(shared.data.get('rdJdLoader.sharedCore.source.v1'), source);
  }
});

test('Settings recovers a missed core update on focus without extra requests', async t => {
  const shared = liveStorage();
  shared.data.set(publishedKey, { version: '1.4.5', lastAttempt: Date.now() });
  const h = await loaderPage(t, shared);
  h.menus.get('Downloader settings and diagnostics')();
  shared.data.set('rdJdLoader.sharedCore.status.v1', { available: '9.9.9', lastSuccess: Date.now() });
  h.w.dispatchEvent(new h.w.Event('focus'));
  assert.match(h.get('section').textContent, /Available core 9\.9\.9 · Reload/);
  assert.equal(h.requests.length, 0);
});

test('archive labels are still checked after reservation and before dispatch', async t => {
  for (const local of [true, false]) {
    const links = [1,2].map(n => '<a href="https://files.example/' + n + '">Set.part' + n + '.rar</a>').join('');
    const h = await page(t, links, liveStorage(), { script: loader });
    if (local) h.key('KeyJ');
    else await h.useRDT();
    const advance = holdDelay(h, 100);
    h.click(h.action(local ? 'Download 2' : 'Send 2'));
    await waitUntil(() => h.shared.data.get(ledgerKey)?.length === 2);
    h.d.querySelector('main a').textContent = 'Set.part2.rar';
    await advance();
    assert.equal(h.requests.length, 0);
    assert.deepEqual(h.shared.data.get(ledgerKey), []);
  }
});
