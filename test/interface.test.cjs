'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const source = readFileSync(join(__dirname, '..', 'real-debrid-jdownloader.user.js'), 'utf8');
const sample = '<p><a href="https://files.example/item?t=opaque#part">North Pier.wav</a></p>';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => new Promise(resolve => setImmediate(resolve));
const controls = '[data-rd-jd-controls]';
const storage = () => ({
  data: new Map([['rdHosts', ['files.example']], ['rdHostsUpdated', Date.now()]]),
  listeners: []
});

async function page(t, markup = sample, shared = storage()) {
  const dom = new JSDOM('<main>' + markup + '</main>', {
    url: 'https://page.example/library', runScripts: 'outside-only', pretendToBeVisual: true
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
  const listen = w.EventTarget.prototype.addEventListener;
  const clicks = new WeakMap();
  w.EventTarget.prototype.addEventListener = function (kind, listener, options) {
    if (kind === 'click' || kind === 'keydown') clicks.set(this, listener);
    return listen.call(this, kind, listener, options);
  };
  const click = button => {
    assert.ok(button && !button.disabled, 'expected an enabled button');
    assert.ok(clicks.has(button), 'expected an interactive control');
    clicks.get(button)({isTrusted:true, currentTarget:button, stopPropagation(){}, preventDefault(){}});
  };
  const key = (code, target = d.body) => clicks.get(w)({
    isTrusted:true, target, code, altKey:true, shiftKey:true, preventDefault(){}
  });
  Object.defineProperty(w, 'crypto', { value:webcrypto });
  Object.assign(w, {
    TextEncoder,
    RD_JD_CONFIG: { jdownloaderEndpoint: 'https://jd.example/add', excludedDomains: [] },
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
  w.eval(source);
  await tick();
  const get = s => root.querySelector(s);
  const action = text => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  const useJD = () => menus.get('Send all supported page links to JDownloader')();
  const jd = () => d.querySelector(controls + ' button:last-child');
  const rd = () => d.querySelector(controls + ' button:first-child');
  const respond = (request, responseText = 'success') => request.onload({ status:200, responseText, finalUrl:request.url });
  return { w, d, requests, prompts, menus, popups, root, get, action, click, key, jd, rd, respond, shared, useJD };
}

test('copied rows, detached controls, moves, and unsupported substitutions reconcile without orphan buttons', async t => {
  const {d, click, requests, jd, rd} = await page(t);
  const p = d.querySelector('p');
  const copy = p.cloneNode(true);
  p.after(copy);
  await wait(200);
  assert.equal(copy.querySelectorAll('button').length, 2);
  assert.equal(copy.querySelector('button').textContent, 'Download');
  const original = jd();
  original.parentNode.remove();
  await wait(200);
  assert.equal(jd(), original);
  const link = p.querySelector('a');
  link.removeAttribute('href');
  click(jd());
  assert.equal(p.querySelector(controls), null);
  copy.querySelector('a').href = 'https://unsupported.example/';
  click(rd());
  assert.equal(requests.length, 0);
  assert.equal(d.querySelector(controls), null);
});

test('inline send coordinates with repeated links and other tabs, retaining only URL digests', async t => {
  const shared = storage();
  const a = await page(t, sample.repeat(2), shared);
  const b = await page(t, sample, shared);
  a.jd().click();
  assert.equal(a.requests.length, 0, 'scripts cannot trigger privileged sends');
  a.click(a.jd());
  assert.ok([...a.d.querySelectorAll(controls + ' button:last-child')].every(x => x.disabled));
  await wait(160);
  assert.equal(a.requests.length, 1);
  assert.equal(b.jd().disabled, true);
  a.respond(a.requests[0]);
  await tick();
  assert.equal(a.jd().textContent, '✓ Accepted');
  assert.equal(b.jd().textContent, '✓ Accepted');
  const ledger = shared.data.get('rdJd.recent.v1');
  assert.equal(ledger.length, 1);
  assert.match(ledger[0].key, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(ledger), /files.example|opaque|North Pier/);
  await b.useJD();
  assert.equal(b.get('.primary').disabled, true);
  assert.equal(b.requests.length, 0);
  b.w.confirm = () => false;
  b.click(b.jd());
  assert.equal(b.requests.length, 0);
});

test('selection excludes hidden rows, groups duplicates and rechecks before sending', async t => {
  const h = await page(t, sample.repeat(2) + '<a href="https://files.example/b">Notes</a><a hidden href="https://files.example/c">Hidden</a>');
  await h.useJD();
  const boxes = h.root.querySelectorAll('.row input');
  assert.deepEqual([...boxes].map(c => c.checked), [true,true,false]);
  boxes[1].click();
  assert.equal(h.get('.primary').textContent, 'Send 1 to JDownloader');
  h.click(h.get('.primary'));
  await wait(155);
  assert.equal(h.requests.length, 1);
  assert.equal(new URLSearchParams(h.requests[0].data).get('urls'), 'https://files.example/item?t=opaque#part');
  h.respond(h.requests[0]);
  await tick();
  await h.useJD();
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
  h.click(h.jd());
  await wait(160);
  h.respond(h.requests[0], 'failed');
  await tick();
  assert.equal(h.jd().textContent, 'Retry JD');
  h.click(h.jd());
  await wait(160);
  h.requests[1].ontimeout();
  await tick();
  assert.equal(h.jd().textContent, 'Check JD');
  await h.useJD();
  assert.equal(h.get('.primary').disabled, true);
  h.w.confirm = () => false;
  h.click(h.jd());
  assert.equal(h.requests.length, 2);
});

test('keyboard navigation, display preferences, diagnostics and focus return', async t => {
  const h = await page(t);
  h.key('KeyJ', h.d.createElement('input'));
  assert.equal(h.get('dialog').open, false);
  h.get('.dock').focus();
  h.key('KeyJ');
  assert.equal(h.get('dialog').open, true);
  h.click(h.action('Settings'));
  assert.match(h.get('section').textContent, /Shared core 7\.5\.1/);
  const setMode = mode => {
    const select = h.get('section select');
    select.value = mode;
    select.dispatchEvent(new h.w.Event('change'));
  };
  setMode('compact');
  assert.equal(h.jd().textContent, 'JD');
  assert.match(h.jd().getAttribute('aria-label'), /JDownloader/);
  setMode('hidden');
  assert.equal(h.jd().parentNode.hidden, true);
  assert.equal(h.shared.data.get('rdJd.display.page.example'), 'hidden');
  setMode('full');
  h.click(h.action('Test connection'));
  assert.equal(new URLSearchParams(h.requests[0].data).get('urls'), '');
  h.respond(h.requests[0], 'failed');
  await tick();
  assert.match(h.get('section').textContent, /Interface reachable/);
  assert.doesNotMatch(h.root.textContent, /jd.example/);
  h.click(h.action('Close'));
  assert.equal(h.root.activeElement, h.get('.dock'));
});

test('multiple results retain filenames, size and safe destinations and can be reopened without unlocking twice', async t => {
  const shared = storage();
  shared.data.set('rdOauthAccessToken', 'test-only');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now()+600000);
  const h = await page(t, sample, shared);
  h.click(h.rd());
  await wait(180);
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
  a.click(a.jd());
  b.click(b.jd());
  await wait(180);
  const submitted = [...a.requests, ...b.requests];
  assert.equal(submitted.length, 1);
  a.respond(submitted[0]);
  await tick();
  assert.equal(a.jd().textContent, '✓ Accepted');
  assert.equal(b.jd().textContent, '✓ Accepted');
});

test('abandoned sends become uncertain, then expire, without an automatic retry', async t => {
  const shared = storage();
  const a = await page(t, sample, shared);
  a.click(a.jd());
  await wait(160);
  const claim = shared.data.get('rdJd.recent.v1')[0];
  assert.equal(claim.state, 'sending');
  claim.busyUntil = Date.now() - 1;
  const b = await page(t, sample, shared);
  await wait(30);
  assert.equal(b.jd().textContent, 'Check JD');
  await b.useJD();
  assert.equal(b.get('.primary').disabled, true);
  claim.until = Date.now() - 1;
  const c = await page(t, sample, shared);
  assert.equal(c.jd().textContent, 'Send to JD');
  assert.deepEqual(shared.data.get('rdJd.recent.v1'), []);
  assert.equal(b.requests.length + c.requests.length, 0);
});

test('one batch sends only selected URLs and preserves distinct signatures and fragments', async t => {
  const h = await page(t, sample.repeat(2) + sample.replace('opaque#part', 'other#part') + sample.replace('#part', '#different'));
  await h.useJD();
  h.click(h.get('.primary'));
  await wait(160);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(new URLSearchParams(h.requests[0].data).get('urls').split('\r\n'), [
    'https://files.example/item?t=opaque#part',
    'https://files.example/item?t=other#part',
    'https://files.example/item?t=opaque#different'
  ]);
  h.respond(h.requests[0]);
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
    else await h.useJD();
    const checked = [...h.root.querySelectorAll('.row input:checked')];
    assert.equal(checked.length, 1, 'only the unrelated standalone file should be selected');
    assert.match(checked[0].closest('.row').textContent, /North Pier/);
    assert.match(h.get('.bundle .warn').textContent, /different folders/i);
    h.click(h.get('footer .primary'));
    assert.doesNotMatch(h.prompts.at(-1), /different folders/i);
    h.click(h.get('.bundle .primary'));
    assert.match(h.prompts.at(-1), /different folders/i);
    assert.match(h.prompts.at(-1), local ? /locally/ : /JDownloader/);
    h.click(h.get('.bundle button'));
    assert.equal(h.root.querySelectorAll('.row input:checked').length, 2);
    h.click(h.get('footer .primary'));
    assert.match(h.prompts.at(-1), /different folders/i);
    assert.match(h.prompts.at(-1), local ? /locally/ : /JDownloader/);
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
  target.value = 'jd';
  target.dispatchEvent(new h.w.Event('change'));
  assert.equal(checked(), 2);
});

test('archive paths: matching parents ignore query and fragment differences and preserve signed URLs', async t => {
  const urls = [1, 2].map(n => 'https://files.example/set%2Fone/Archive.part' + n + '.rar?sig=A%2BB&n=' + n + '#v' + n);
  const h = await page(t, [urls[1], urls[0], urls[0]].map(url => '<a href="' + url + '">File</a>').join(''));
  await h.useJD();
  assert.equal(h.get('.bundle .warn'), null);
  assert.equal(h.root.querySelectorAll('.row input:checked').length, 2);
  h.click(h.get('footer .primary'));
  await wait(180);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(new URLSearchParams(h.requests[0].data).get('urls').split('\r\n'), urls);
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
  await h.useJD();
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
  await wait(180);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(new URLSearchParams(h.requests[0].data).get('urls').split('\r\n'), [path('one', 1), path('one', 2)]);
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
  await wait(180);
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
  await h.useJD();
  assert.equal(h.root.querySelectorAll('.bundle').length, 2);
  assert.equal(h.get('footer .primary').disabled, true, 'mirrors are opt-in');
  const [one, two] = h.root.querySelectorAll('.bundle');
  assert.match(one.textContent, /one.example · 5 parts/);
  assert.match(two.textContent, /two.example · 5 parts/);
  h.click(two.querySelector('button'));
  assert.equal(h.get('footer .primary').textContent, 'Send 5 to JDownloader');
  assert.ok([...h.root.querySelectorAll('.row input:checked')].every(input => input.closest('.row').textContent.includes('two.example')));
  h.click(h.get('.bundle .primary'));
  await wait(180);
  assert.equal(h.requests.length, 1);
  assert.match(h.prompts[0], /one.example/);
  const urls = new URLSearchParams(h.requests[0].data).get('urls').split('\r\n');
  assert.deepEqual(urls, [1,2,3,4,5].map(n => 'https://one.example/file/id/Studio.Session.part' + n + '.rar.html'));
  h.respond(h.requests[0]);
  await tick();
  assert.equal(h.get('.bundle .primary').disabled, true);
});

test('gaps, repeated part numbers and unrelated archives stay separate on the same host', async t => {
  const h = await page(t, archive('files.example', ['01','02','10'], '') +
    archive('files.example', [1,2], '', 'Other') +
    archive('files.example', [1,'01'], '', 'Ambiguous'));
  await h.useJD();
  const [partial, complete, ambiguous] = h.root.querySelectorAll('.bundle');
  assert.match(partial.textContent, /Missing 3, 4, 5/);
  assert.equal(partial.querySelector('.primary'), null);
  assert.match(ambiguous.textContent, /Repeated part numbers/);
  assert.equal(ambiguous.querySelector('.primary'), null);
  assert.match(complete.textContent, /Other/);
  h.click(complete.querySelector('.primary'));
  await wait(170);
  const values = new URLSearchParams(h.requests[0].data).get('urls');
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
  await h.useJD();
  const [a,b] = h.root.querySelectorAll('.bundle');
  assert.equal(a.querySelector('.primary').textContent, 'Send 2');
  assert.match(b.textContent, /Missing 3/);
  h.w.confirm = () => false;
  h.click(a.querySelector('.primary'));
  assert.equal(h.requests.length, 0);
});

test('local is the default and a single mirror uses one tab, ordered files and zero JD requests', async t => {
  const shared = storage();
  shared.data.set('rdHosts', ['one.example', 'two.example']);
  shared.data.set('rdOauthAccessToken', 'local-test');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  const h = await page(t, archive('one.example', [3,1,2], '.html') + archive('two.example', [1,2,3], ''), shared);
  h.key('KeyJ');
  assert.equal(h.get('.destination select').value, 'local');
  assert.equal(h.get('.bundle .primary').textContent, 'Download 3');
  h.click(h.get('.bundle .primary'));
  assert.equal(h.popups.length, 1);
  await wait(180);
  for (let n = 1; n <= 3; n++) {
    const request = h.requests[n-1];
    assert.equal(new URL(request.url).pathname, '/rest/1.0/unrestrict/link');
    assert.equal(new URLSearchParams(request.data).get('link'),
      'https://one.example/file/id/Studio.Session.part' + n + '.rar.html');
    if (n === 2) request.onload({ status:404, responseText:'{"error":"unavailable"}' });
    else h.respond(request, JSON.stringify({ download:'https://direct.example/item' + n, filename:'Part '+n }));
    await tick();
  }
  await wait(720);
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
  await wait(180);
  assert.match(new URLSearchParams(h.requests.at(-1).data).get('link'), /part2\.rar/);
  h.respond(h.requests.at(-1), JSON.stringify({ download:'https://direct.example/item2' }));
  await tick();
  assert.equal(h.get('.bundle .primary').disabled, true);
  await h.useJD();
  assert.equal(h.get('.bundle .primary').textContent, 'Send 3');
});

test('switching destinations keeps the selected mirror and does not mix delivery states', async t => {
  const h = await page(t);
  h.click(h.jd());
  await wait(165);
  h.respond(h.requests[0]);
  await tick();
  h.key('KeyS');
  assert.equal(h.get('footer .primary').textContent, 'Download 1 locally');
  const select = h.get('.destination select');
  select.value = 'jd';
  select.dispatchEvent(new h.w.Event('change'));
  assert.equal(h.get('footer .primary').disabled, true);
});

test('closing local results stops remaining requests and releases unrequested parts for another tab', async t => {
  const shared = storage();
  shared.data.set('rdOauthAccessToken', 'local-test');
  shared.data.set('rdOauthAccessTokenExpiresAt', Date.now() + 600000);
  const links = archive('files.example', [1,2], '');
  const h = await page(t, links, shared);
  h.key('KeyS');
  h.click(h.get('footer .primary'));
  await wait(175);
  for (const i of [1,2]) {
    h.respond(h.requests[i-1], JSON.stringify({ download: 'https://direct.example/item' + i }));
    await tick();
  }
  const popup = h.popups[0];
  assert.equal(popup.document.querySelectorAll('iframe').length, 1);
  Object.defineProperty(popup, 'closed', { value: true });
  await wait(700);
  assert.equal(popup.document.querySelectorAll('iframe').length, 1);
  const other = await page(t, links, shared);
  await wait(30);
  other.key('KeyS');
  assert.equal(other.get('footer .primary').textContent, 'Download 1 locally');
  assert.match(other.get('.row input:checked').closest('.row').textContent, /part2/);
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
  await wait(175);
  h.respond(h.requests[0], JSON.stringify({ download: 'https://direct.example/item1' }));
  await tick();
  h.shared.data.set('rdOauthSessionGeneration', 'second-sign-in');
  h.respond(h.requests[1], JSON.stringify({ download: 'https://direct.example/item2' }));
  await tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.shared.data.get('rdJd.recent.v1').length, 0);
});
