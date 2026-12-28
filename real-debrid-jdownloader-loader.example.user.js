// ==UserScript==
// @name         Real-Debrid OAuth + JDownloader Loader
// @namespace    local.real-debrid.jdownloader.loader
// @version      1.4.5
// @updateURL    https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader.example.user.js
// @downloadURL  https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader.example.user.js
// @description  Loads the shared Real-Debrid/RDT-Client script with private local configuration.
// @match        *://*/*
// @exclude      *://mdblist.com/*
// @exclude      *://*.mdblist.com/*
// @exclude      *://imdb.com/*
// @exclude      *://*.imdb.com/*
// @exclude      *://soundcloud.com/*
// @exclude      *://*.soundcloud.com/*
// @exclude      *://mediafire.com/*
// @exclude      *://*.mediafire.com/*
// @exclude      *://google.com/*
// @exclude      *://*.google.com/*
// @exclude      *://real-debrid.com/*
// @exclude      *://*.real-debrid.com/*
// @exclude      *://icloud.com/*
// @exclude      *://*.icloud.com/*
// @exclude      *://apple.com/*
// @exclude      *://*.apple.com/*
// @exclude      *://cnn.com/*
// @exclude      *://*.cnn.com/*
// @exclude      *://facebook.com/*
// @exclude      *://*.facebook.com/*
// @exclude      *://instagram.com/*
// @exclude      *://*.instagram.com/*
// @exclude      *://x.com/*
// @exclude      *://*.x.com/*
// @exclude      *://threads.net/*
// @exclude      *://*.threads.net/*
// @exclude      *://chatgpt.com/*
// @exclude      *://*.chatgpt.com/*
// @exclude      *://youtube.com/*
// @exclude      *://*.youtube.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_saveTab
// @grant        GM_getTabs
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      api.github.com
// @connect      api.real-debrid.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const PROFILE_KEY = 'rdJdLoader.profile.v1';
  const hostname = location.hostname.toLowerCase().replace(/\.+$/, '');

  function domain(value) {
    if (typeof value !== 'string') return '';
    const name = value.trim().toLowerCase().replace(/^\.|\.$/g, '');
    if (name.length > 253 || !name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return '';
    return name;
  }

  function endpoint(input) {
    if (typeof input !== 'string' || !/^https?:\/\/[^/%]+(?:\/|$)/i.test(input) ||
        /[\s\\?#@\x00-\x1f\x7f]/.test(input)) return null;
    try {
      const url = new URL(input);
      const host = url.hostname;
      if (!host || url.username || url.password ||
          (domain(host) !== host && !host.startsWith('[')) ||
          ['api.github.com', 'api.real-debrid.com'].some(d => host === d || host.endsWith('.' + d))) return null;
      return url;
    } catch { return null; }
  }

  function rdtEndpoint(input) {
    const url = endpoint(input);
    if (!url || /\/(?:flash\/add|api(?:\/.*)?)\/*$/i.test(url.pathname)) return null;
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url;
  }

  function readProfile() {
    const saved = GM_getValue(PROFILE_KEY, null);
    if (!Array.isArray(saved?.excludedDomains)) return null;
    const excludedDomains = Object.freeze(saved.excludedDomains.map(domain));
    if (excludedDomains.includes('')) return null;
    // A pre-1.4 address authorizes no RDT requests. Retain its private exclusions.
    const legacy = saved.rdtBase === undefined;
    const address = legacy ? saved.jdownloaderEndpoint : saved.rdtBase;
    if (!legacy && address === '' && saved.authorizedHost === '') {
      return Object.freeze({ rdtBase: '', excludedDomains });
    }
    const url = legacy ? endpoint(address) : rdtEndpoint(address);
    if (!url || url.hostname !== saved.authorizedHost || (legacy && url.pathname === '/')) return null;
    return Object.freeze({ rdtBase: legacy ? '' : url.href, excludedDomains });
  }

  const initial = readProfile();
  const excluded = (config, host = hostname) => config.excludedDomains.some(d => host === d || host.endsWith('.' + d));
  if (initial && excluded(initial)) return;

  function onAdminPage(base) {
    if (!base || !base.startsWith(location.origin + '/')) return false;
    const path = new URL(base).pathname;
    return location.pathname === path.slice(0, -1) || location.pathname.startsWith(path);
  }

  function allowedProfile() {
    const current = readProfile();
    return current && !excluded(current) && !onAdminPage(current.rdtBase) ? current : null;
  }

  // Safari can be signed in at RDT while extension requests are signed out.
  // Open a first-party tab only for an explicit operation. Its fragment carries
  // a random rendezvous ID, never links, credentials or a command.
  const viaTab = typeof navigator !== 'undefined' && /Version\/[\d.]+.*Safari\//.test(navigator.userAgent)
    && !/Chrome\/|Chromium\/|CriOS\/|Edg\//.test(navigator.userAgent);
  const readRoute = 'Api/Settings/Version';
  const writeRoute = 'Api/Torrents/UploadDdlLinks';
  const jobTimeout = 24000;
  const uuid = () => window.crypto.randomUUID();
  // Only a dedicated worker may run on the admin page. It still honors exclusions.
  function currentServer(base) {
    const current = readProfile();
    return current?.rdtBase === base && !excluded(current);
  }
  let activeRelay;

  // Keep ordinary controls and link scanning off the configured RDT admin UI.
  // Exclusions always take precedence, including on the temporary tab.
  if (onAdminPage(initial?.rdtBase)) {
    const id = location.hash.match(/^#rdt-([a-f0-9-]{36})$/)?.[1];
    if (viaTab && id && location.href === initial.rdtBase + '#rdt-' + id &&
        canUseTabs()) serveRDT(initial.rdtBase, id);
    return;
  }

  function canUseTabs() {
    return typeof GM_saveTab === 'function' && typeof GM_getTabs === 'function' &&
      typeof window.crypto?.randomUUID === 'function';
  }

  // Read this script's temporary tab records only during a user request.
  // No persistent messages, change events or save callbacks are required.
  function watchPeer(id, until, visit) {
    let stopped = false;
    function check() {
      if (stopped || Date.now() >= until) return;
      GM_getTabs(tabs => {
        if (stopped || Date.now() >= until) return;
        const peers = Object.values(tabs || {}).filter(tab => tab?.id === id);
        if (!visit(peers)) window.setTimeout(check, 200);
      });
    }
    check();
    return () => { stopped = true; };
  }

  function serveRDT(base, id) {
    const target = uuid();
    GM_saveTab({ id, target, step: 'ready' });
    listen(target, Date.now() + jobTimeout);
    // Each reply supplies a fresh target for the next job. An old send or
    // delayed reply can never match the next exchange, even after a tab wakes.
    function listen(target, until) {
      watchPeer(id, until, peers => {
        const job = peers.find(tab => tab.step === 'send' && tab.target === target);
        if (!job) return false;
        if (job.base === base && job.until > Date.now() && currentServer(base) &&
            location.href === base + '#rdt-' + id) void dispatch(job);
        return true;
      });
    }
    async function dispatch(job) {
      const reply = { id, target: job.target, step: 'done', status: 0 };
      try {
        // No caller-provided URL, method, headers, category or credentials.
        const probe = job.links === null;
        const response = await fetch(base + (probe ? readRoute : writeRoute), {
          method: probe ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin',
          redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          ...(!probe && { headers: { 'Content-Type': 'application/json' }, body: ddlBody(job.links) })
        });
        const text = await response.text();
        if (response.status === 200) {
          const result = JSON.parse(text);
          const value = probe ? result?.version : result?.torrentId;
          if (typeof value === 'string' && /^[a-f\d.-]{1,64}$/i.test(value)) {
            reply.body = JSON.stringify(probe ? { version: value } : { torrentId: value });
          }
        } else if (response.status === 400 && text === 'These links were already added') reply.body = text;
        reply.status = response.status;
      } catch { /* No automatic retry after a possible write. */ }
      if (job.batch && reply.status === 200 && job.until > Date.now()) {
        reply.next = uuid();
        reply.expires = Date.now() + jobTimeout;
      }
      GM_saveTab(reply);
      if (reply.next) listen(reply.next, reply.expires);
    }
  }

  function ddlBody(links) {
    if (typeof links !== 'string' || !links || !links.split('\r\n').every(link => /^https?:\/\/[^\s]+$/i.test(link))) {
      throw new Error('Invalid RDT links');
    }
    return JSON.stringify({ links, torrent: { category: 'manual-ddl', downloadRetryAttempts: 3 } });
  }

  // The core owns the batch lifetime. Open lazily, after the first claim.
  // Older cores and connection tests still get a single-use tab.
  function createRDTBatch() {
    const relay = {};
    return {
      request: (request, stillValid) => coreRequest(request, stillValid, relay),
      close: () => closeRelay(relay)
    };
  }

  function closeRelay(relay) {
    if (relay.closed) return;
    relay.closed = true;
    if (activeRelay === relay) activeRelay = null;
    relay.cancel?.();
    try { if (relay.tab && !relay.tab.closed) relay.tab.close(); } catch { /* Already closed. */ }
  }

  function requestInTab(base, request, stillValid, batch) {
    const reject = () => request.onabort?.();
    const probe = request.method === 'GET';
    const relay = batch || {};
    if ((!probe && typeof stillValid !== 'function') || relay.closed || relay.cancel ||
        (activeRelay && activeRelay !== relay) || typeof GM_openInTab !== 'function' || !canUseTabs()) return reject();
    relay.id ??= uuid();
    const { id } = relay;
    const until = Date.now() + (probe ? 15000 : jobTimeout);
    let timer, target, stop;
    function finish(callback, reply) {
      if (relay.cancel !== cancel) return;
      relay.cancel = null;
      stop?.();
      window.clearTimeout(timer);
      if (target) {
        try { GM_saveTab({}); } catch { closeRelay(relay); }
      }
      if (batch && reply?.next && !relay.closed) {
        relay.previous = reply;
      } else closeRelay(relay);
      callback();
    }
    function cancel() {
      finish(target ? request.onerror : reject);
    }
    activeRelay = relay;
    relay.cancel = cancel;
    timer = window.setTimeout(() => finish(target ? request.ontimeout : reject), until - Date.now());
    try {
      if (!relay.tab) {
        relay.tab = GM_openInTab(base + '#rdt-' + id, { active: false });
        if (!relay.tab) return finish(reject);
        relay.tab.onclose = () => closeRelay(relay);
      }
      stop = watchPeer(id, until, peers => {
        if (!target) {
          const current = allowedProfile();
          // A reload keeps the tab handle and fragment but replaces the listener.
          // Only publish a continuation while its original reply is still present.
          const previous = relay.previous;
          const ready = peers.find(peer => peer.step === 'ready' && peer.target);
          const listening = !previous || (!ready && previous.expires > Date.now() && peers.some(peer =>
            peer.step === 'done' && peer.target === previous.target && peer.next === previous.next &&
            peer.expires === previous.expires && peer.status === 200));
          if (current?.rdtBase !== base || excluded(current, new URL(base).hostname) ||
              relay.tab.closed || !listening) {
            finish(reject);
            return true;
          }
          if (!previous && !ready) return false;
          try {
            const links = probe ? null : JSON.parse(request.data).links;
            if (!probe && (request.data !== ddlBody(links) || !stillValid())) return finish(reject);
            target = previous?.next || ready.target;
            GM_saveTab({ id, target, step: 'send', base, until, links, batch: Boolean(batch) });
          } catch { finish(reject); }
          return false;
        }
        const reply = peers.find(peer => peer.step === 'done' && peer.target === target);
        if (!reply) return false;
        if (!reply.status) finish(request.onerror);
        else finish(() => request.onload({ status: reply.status, responseText: reply.body }), reply);
        return true;
      });
    } catch { cancel(); }
  }

  function configure() {
    const existing = readProfile();
    if (existing && excluded(existing)) return;
    const input = window.prompt('RDT-Client base URL including any subfolder. Leave blank for local downloads only.',
      existing?.rdtBase || '');
    if (input === null) return;
    const url = rdtEndpoint(input.trim());
    if (input.trim() && !url) return notifyManual('Invalid RDT base URL. Nothing saved.');
    const skip = window.prompt('Exclude these domains and their subdomains (comma-separated, optional)',
      existing?.excludedDomains.join(', ') || '');
    if (skip === null) return;
    const excludedDomains = skip.trim() ? [...new Set(skip.split(',').map(domain))] : [];
    if (excludedDomains.includes('')) return notifyManual('Use domain names without URLs or wildcards. Nothing saved.');
    if (!window.confirm(url ? 'Authorize RDT requests to ' + url.href + ' using your browser session?\n' +
        'Allow only ' + url.hostname + ' in Tampermonkey.' +
        (url.protocol === 'http:' ? '\nHTTP is unencrypted. Use only on a trusted network.' : '')
        : 'Use local downloads only?')) return;
    if (JSON.stringify(existing) !== JSON.stringify(readProfile())) {
      return notifyManual('Settings changed in another tab. Reopen configuration to review them.');
    }
    GM_setValue(PROFILE_KEY, { rdtBase: url?.href || '', authorizedHost: url?.hostname || '', excludedDomains });
    if (initial) reconcileProfile();
    notifyManual('Settings saved. Reload after first setup or a change to the RDT address. Exclusions apply to new requests.');
  }
  GM_registerMenuCommand('Configure RDT and exclusions', configure);
  // Missing, corrupt or unapproved profiles never execute cached code or make a request.
  if (!initial) return;

  // Bind RDT to the profile approved at actual startup. An existing operation
  // must never silently move to a newly configured destination.
  let profile;
  let accessChanged;
  let refreshSettings;

  function getAccess() {
    const current = allowedProfile();
    return { allowed: Boolean(current), rdt: Boolean(profile?.rdtBase && current?.rdtBase === profile.rdtBase) };
  }

  function reconcileProfile() {
    if (profile) {
      const { allowed, rdt } = getAccess();
      accessChanged?.(allowed, rdt);
    } else if (allowedProfile()) executeSharedCore(readCachedCore());
  }

  function coreMenu(label, callback, ...options) {
    return GM_registerMenuCommand(label, (...args) => {
      if (allowedProfile()) return callback(...args);
    }, ...options);
  }

  // Also protect older cached cores after a native loader upgrade. Recheck
  // authorization at dispatch, including in tabs open during a profile change.
  function coreRequest(request, stillValid, batch) {
    const current = allowedProfile();
    if (!current) return request.onerror?.();
    const destination = new URL(request.url);
    if (destination.origin === 'https://api.real-debrid.com' && !destination.username && !destination.password) {
      return GM_xmlhttpRequest(request);
    }
    const base = profile.rdtBase;
    const route = request.method === 'POST' ? writeRoute : request.method === 'GET' ? readRoute : '';
    if (!base || current.rdtBase !== base || !route || request.url !== base + route ||
        Object.keys(request.headers || {}).some(name => !['accept', 'content-type'].includes(name.toLowerCase()))) {
      request.onerror?.();
      return;
    }
    if (viaTab) {
      if (excluded(current, new URL(base).hostname)) return request.onabort?.();
      return requestInTab(base, request, stillValid, batch);
    }
    return GM_xmlhttpRequest({ ...request, redirect: 'error', nocache: true });
  }

  // Resolve main through the Contents API instead of the raw-content edge cache.
  const CONTENTS = 'https://api.github.com/repos/gusthedev/real-debrid-jdownloader-userscript/contents/';
  const SHARED_SCRIPT_URL = CONTENTS + 'real-debrid-jdownloader.user.js?ref=main';
  const LOADER_VERSION_URL = CONTENTS + 'loader-version.txt?ref=main';
  const UPDATE_INTERVAL = 60 * 60 * 1000;
  const EMPTY_CACHE_RETRY_INTERVAL = 5 * 60 * 1000;
  const REQUEST_TIMEOUT = 15_000;
  const LEASE_DURATION = REQUEST_TIMEOUT + 5_000;
  const STORAGE = Object.freeze({
    source: 'rdJdLoader.sharedCore.source.v1',
    etag: 'rdJdLoader.sharedCore.etag.v1',
    lastAttempt: 'rdJdLoader.sharedCore.lastAttempt.v1',
    lease: 'rdJdLoader.sharedCore.lease.v1',
    status: 'rdJdLoader.sharedCore.status.v1'
  });

  function getStatus() {
    return GM_getValue(STORAGE.status, null) || {};
  }

  // The core gets one fixed, anonymous metadata lookup, never general GitHub access.
  async function fetchLoaderVersion() {
    if (!profile || !allowedProfile()) return null;
    return new Promise(resolve => {
      // Anonymous requests use fetch, which can ignore the native timeout in Chrome.
      let request;
      const finish = version => {
        window.clearTimeout(timer);
        resolve(version);
      };
      const fail = () => finish(null);
      const timer = window.setTimeout(() => {
        fail();
        try { request?.abort?.(); } catch { /* The request may already have finished. */ }
      }, REQUEST_TIMEOUT);
      try {
        request = GM_xmlhttpRequest({
          method: 'GET', url: LOADER_VERSION_URL, anonymous: true, redirect: 'error', nocache: true,
          headers: { Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
          onload({ status, responseText, finalUrl }) {
            if (status !== 200 || (finalUrl && finalUrl !== LOADER_VERSION_URL) || !allowedProfile() ||
                typeof responseText !== 'string' || responseText.length > 64 ||
                !/^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}(?:\r?\n)?$/.test(responseText)) return fail();
            finish(responseText.trim());
          },
          onerror: fail, onabort: fail, ontimeout: fail
        });
      } catch { fail(); }
    });
  }

  // Retire pre-1.3.2 data in place without touching the offline source or profile.
  for (const key of ['rdJdLoader.sharedCore.backup.v1', 'rdJdLoader.sharedCore.started.v1']) {
    if (GM_getValue(key) !== undefined) GM_deleteValue(key);
  }
  const { failedVersion, ...status } = getStatus();
  if (failedVersion !== undefined) GM_setValue(STORAGE.status, status);

  globalThis.RD_JD_LOADER = Object.freeze({
    getStatus,
    viaTab,
    createRDTBatch: viaTab ? createRDTBatch : undefined,
    fetchLoaderVersion,
    getAccess,
    isAllowed: () => Boolean(allowedProfile()),
    configure,
    canSendToJD: () => false, // Block the retired transport even in a pre-8 offline core.
    canSendToRDT: () => getAccess().rdt,
    onAccessChange(callback) { accessChanged = callback; },
    onStatusChange(callback) { refreshSettings = callback; }
  });

  function validateCore(source) {
    if (typeof source !== 'string' || source.length < 1_000 || source.length > 500_000 ||
        !source.includes('globalThis.RD_JD_CONFIG')) return null;
    const header = source.match(/^\/\/ ==UserScript==\r?\n([\s\S]*?\n)\/\/ ==\/UserScript==[ \t]*(?:\r?\n|$)/)?.[1] || '';
    const field = name => [...header.matchAll(new RegExp('^//[ \\t]*@' + name + '[ \\t]+([^\\r\\n]*)', 'gm'))];
    const names = field('name');
    const namespaces = field('namespace');
    if (names.length !== 1 || names[0][1].trim() !== 'Real-Debrid OAuth + JDownloader (Shared Core)' ||
        namespaces.length !== 1 || namespaces[0][1].trim() !== 'shared.real-debrid.jdownloader') return null;
    const versions = field('version');
    const version = versions[0]?.[1].trim() || '';
    // Match the semantic-version contract enforced by the exact-base PR guard.
    const number = '(?:0|[1-9][0-9]*)';
    const prerelease = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
    const semver = new RegExp(`^${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
    if (versions.length !== 1 || !semver.test(version)) return null;
    try {
      // Parse as a strict script, exactly like runCore. The unconditional
      // first statement prevents any downloaded statement from running.
      // Function bodies would incorrectly accept a top-level return.
      eval('"use strict"; throw null;\n' + source);
    } catch (error) {
      if (error === null) return { source, version };
    }
    return null;
  }

  function cachedSource() {
    const value = GM_getValue(STORAGE.source, '');
    return typeof value === 'string' ? value : null;
  }

  // Only used to recognize an identical failed response, never for trust.
  // Keep a short marker instead of a second copy of the source.
  function buildId(source) {
    let hash = 2166136261;
    for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
    return source.length + '-' + (hash >>> 0);
  }

  function discardCore(source, failed = false) {
    // A peer may already have replaced this build while it was starting.
    if (cachedSource() !== source) return;
    GM_deleteValue(STORAGE.etag);
    GM_deleteValue(STORAGE.source);
    const status = getStatus();
    if (failed || status.available) {
      const next = { ...status, available: '' };
      if (failed) next.blockedBuild = buildId(source);
      GM_setValue(STORAGE.status, next);
    }
  }

  function readCachedCore() {
    const source = cachedSource();
    if (source === '') return null;
    const core = validateCore(source);
    if (!core) {
      console.warn('[RD + RDT loader] Discarded an invalid cached shared core.');
      discardCore(source);
    }
    return core;
  }

  // Direct eval binds the request and menu guards for older cached cores too.
  function runCore(source, GM_xmlhttpRequest, GM_registerMenuCommand) {
    eval(`${source}\n//# sourceURL=real-debrid-jdownloader.user.js`);
  }

  function executeSharedCore(core) {
    if (profile || !core) return;
    const current = allowedProfile();
    if (!current) return;
    // Bind before execution. Even a partial startup may install menus and observers.
    profile = current;
    // A cached 7.x core requires a syntactically valid address even for local downloads.
    globalThis.RD_JD_CONFIG = core.source.includes('loaderConfig.jdownloaderEndpoint')
      ? Object.freeze({ ...profile, jdownloaderEndpoint: 'https://disabled.invalid/' }) : profile;
    try {
      runCore(core.source, coreRequest, coreMenu);
    } catch (error) {
      discardCore(core.source, true);
      console.error('[RD + RDT loader] Could not start the shared script. Check for updates and reload.', error);
      return false;
    }
  }

  function notifyManual(message) {
    window.alert(`[RD + RDT loader] ${message}`);
  }

  function due(core) {
    const lastAttempt = Number(GM_getValue(STORAGE.lastAttempt, 0)) || 0;
    const age = Date.now() - lastAttempt;
    return age < 0 || age >= (core ? UPDATE_INTERVAL : EMPTY_CACHE_RETRY_INTERVAL);
  }

  function activeOwner() {
    const lease = GM_getValue(STORAGE.lease, null);
    const remaining = lease?.until - Date.now();
    return remaining > 0 && remaining <= LEASE_DURATION ? lease.owner : null;
  }

  function checkForSharedCoreUpdate(cached, manual = false) {
    if (activeOwner()) {
      if (manual) notifyManual('An update check is already running.');
      return;
    }

    // GM storage has no atomic lock. Let simultaneous claims propagate, then
    // check both ownership and freshness once. No timers on a fresh warm start.
    const owner = globalThis.crypto?.randomUUID?.() || Math.random().toString(36);
    GM_setValue(STORAGE.lease, { owner, until: Date.now() + LEASE_DURATION });
    window.setTimeout(() => {
      if (activeOwner() !== owner) {
        if (manual) notifyManual('Another tab took over the update check.');
        return;
      }
      if (!allowedProfile()) {
        GM_deleteValue(STORAGE.lease);
        return;
      }
      if ((!manual && !due(cached)) || cachedSource() !== (cached?.source ?? '')) {
        GM_deleteValue(STORAGE.lease);
        if (manual) notifyManual('The cached core changed in another tab. Reload to use it.');
        return;
      }
      requestUpdate(cached, manual, owner);
    }, 100);
  }

  function requestUpdate(cached, manual, owner) {
    const previousSource = cached?.source ?? '';
    GM_setValue(STORAGE.lastAttempt, Date.now());
    const etag = previousSource ? GM_getValue(STORAGE.etag, '') : '';
    const headers = {
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(etag ? { 'If-None-Match': etag } : {})
    };
    if (manual) {
      headers['Cache-Control'] = 'no-cache';
      headers.Pragma = 'no-cache';
    }

    function fail(message, error) {
      if (activeOwner() !== owner) return;
      GM_deleteValue(STORAGE.lease);
      const suffix = cached ? ' The cached core was kept.' : '';
      console.warn(`[RD + RDT loader] ${message}${suffix}`, error || '');
      if (manual) notifyManual(`${message}${suffix}`);
    }

    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: manual ? `${SHARED_SCRIPT_URL}&tm_refresh=${Date.now()}` : SHARED_SCRIPT_URL,
        headers,
        timeout: REQUEST_TIMEOUT,
        onload(response) {
          if (activeOwner() !== owner) return;
          if (cachedSource() !== previousSource) return fail('The cached core changed during the check.');
          const current = response.status === 304 && Boolean(cached);
          if (!current && response.status !== 200) return fail(`GitHub returned HTTP ${response.status}.`);

          const changed = !current && response.responseText !== previousSource;
          const next = changed ? validateCore(response.responseText) : cached;
          if (!next) return fail('GitHub returned an invalid shared core; it was not saved.');

          const { source, version } = next;
          const blocked = getStatus().blockedBuild;
          if (blocked && blocked === buildId(source)) {
            const retry = manual && window.confirm('This exact build failed to start. Retry it on the next page load?');
            if (manual && activeOwner() !== owner) {
              return notifyManual('This check expired or another tab took over. Check for updates again.');
            }
            if (!retry) return fail('The shared core still matches the failed build.');
            if (cachedSource() !== previousSource || !allowedProfile()) {
              return fail('Settings or the cache changed while confirming.');
            }
          }
          if (!current) {
            const nextEtag = response.responseHeaders?.match(/^[ \t]*etag[ \t]*:([^\r\n]*)/im)?.[1].trim();
            if (changed) GM_setValue(STORAGE.source, source);
            if (nextEtag) GM_setValue(STORAGE.etag, nextEtag);
            else GM_deleteValue(STORAGE.etag);
          }
          GM_deleteValue(STORAGE.lease);
          GM_setValue(STORAGE.status, { available: version, lastSuccess: Date.now() });
          refreshSettings?.();
          if (!manual && !cached && cachedSource() === source) executeSharedCore(next);
          if (manual) {
            notifyManual(changed
              ? `Shared core ${version} was saved. Reload the page to use it.`
              : `The shared core is current (${version}).`);
          } else if (changed && previousSource) {
            console.info(`[RD + RDT loader] Shared core ${version} cached for the next page load.`);
          }
        },
        onerror(error) {
          fail('The shared core update check failed.', error);
        },
        onabort() {
          fail('The shared core update was cancelled.');
        },
        ontimeout() {
          fail('The shared core update check timed out.');
        }
      });
    } catch (error) {
      fail('The shared core update could not start.', error);
    }
  }

  GM_registerMenuCommand('Check for shared-core updates now', () => {
    if (allowedProfile()) checkForSharedCoreUpdate(readCachedCore(), true);
  });

  // Notifications can arrive late or be missed while a page is frozen.
  // Always read storage, never apply an event's possibly stale payload.
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(PROFILE_KEY, reconcileProfile);
    GM_addValueChangeListener(STORAGE.status, (_key, _old, _next, remote) => {
      if (!remote) return;
      if (profile) refreshSettings?.();
      else reconcileProfile(); // Another tab populated an empty cache.
    });
  }
  if (viaTab && initial.rdtBase) window.addEventListener('pagehide', () => {
    if (activeRelay) closeRelay(activeRelay);
  });
  window.addEventListener?.('focus', reconcileProfile);
  window.addEventListener?.('pageshow', reconcileProfile);
  window.document?.addEventListener('visibilitychange', () => {
    if (!window.document.hidden) reconcileProfile();
  });

  let cached = readCachedCore();
  if (cached && executeSharedCore(cached) === false) cached = null;
  if (due(cached) && allowedProfile()) checkForSharedCoreUpdate(cached);
})();
