// ==UserScript==
// @name         Real-Debrid OAuth + JDownloader Loader
// @namespace    local.real-debrid.jdownloader.loader
// @version      1.3.1
// @updateURL    https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader.example.user.js
// @downloadURL  https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader.example.user.js
// @description  Loads the shared Real-Debrid/JDownloader script with private local configuration.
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
    if (typeof input !== 'string' || !/^https?:\/\/[^/%]+\//i.test(input) ||
        /[\s\\?#@\x00-\x1f\x7f]/.test(input)) return null;
    try {
      const url = new URL(input);
      const host = url.hostname;
      if (!host || url.username || url.password || url.pathname === '/' ||
          (domain(host) !== host && !host.startsWith('[')) ||
          host === 'jdownloader.example.com' ||
          ['api.github.com', 'api.real-debrid.com'].some(d => host === d || host.endsWith('.' + d))) return null;
      return url;
    } catch { return null; }
  }

  function readProfile() {
    const saved = GM_getValue(PROFILE_KEY, null);
    const url = endpoint(saved?.jdownloaderEndpoint);
    if (!url || url.hostname !== saved.authorizedHost || !Array.isArray(saved.excludedDomains)) return null;
    const excludedDomains = saved.excludedDomains.map(domain);
    if (excludedDomains.includes('')) return null;
    return Object.freeze({ jdownloaderEndpoint: url.href, excludedDomains: Object.freeze(excludedDomains) });
  }

  const initial = readProfile();
  const excluded = config => config.excludedDomains.some(d => hostname === d || hostname.endsWith('.' + d));
  if (initial && excluded(initial)) return;

  function allowedProfile() {
    const current = readProfile();
    return current && !excluded(current) ? current : null;
  }

  GM_registerMenuCommand('Configure JDownloader and exclusions', () => {
    const existing = readProfile();
    if (existing && excluded(existing)) return;
    const input = window.prompt('Full JDownloader HTTP(S) address including the add path. No credentials, query or fragment.',
      existing?.jdownloaderEndpoint || '');
    if (input === null) return;
    const url = endpoint(input.trim());
    if (!url) return notifyManual('Invalid JDownloader endpoint. Nothing saved.');
    const skip = window.prompt('Exclude these domains and their subdomains (comma-separated, optional)',
      existing?.excludedDomains.join(', ') || '');
    if (skip === null) return;
    const excludedDomains = skip.trim() ? [...new Set(skip.split(',').map(domain))] : [];
    if (excludedDomains.includes('')) return notifyManual('Use domain names without URLs or wildcards. Nothing saved.');
    if (!window.confirm('Authorize JDownloader submissions to ' + url.href + '?\n' +
        'Allow only ' + url.hostname + ' in Tampermonkey.')) return;
    if (JSON.stringify(existing) !== JSON.stringify(readProfile())) {
      return notifyManual('Settings changed in another tab. Reopen configuration to review them.');
    }
    GM_setValue(PROFILE_KEY, { jdownloaderEndpoint: url.href, authorizedHost: url.hostname, excludedDomains });
    if (initial) reconcileProfile();
    notifyManual('Settings saved. Reload after first setup or a change to the JDownloader address. Exclusions apply to new requests.');
  });
  // Missing, corrupt or unapproved profiles never execute cached code or make a request.
  if (!initial) return;

  // Bind JD to the profile approved at actual startup. An existing operation
  // must never silently move to a newly configured destination.
  let profile = initial;
  globalThis.RD_JD_CONFIG = initial;
  let accessChanged;
  function reconcileProfile() {
    const current = allowedProfile();
    if (executionAttempted) accessChanged?.(Boolean(current));
    else if (current) {
      const source = readCachedSource();
      if (source) executeSharedCore(source);
    }
  }

  function coreMenu(label, callback, ...options) {
    return GM_registerMenuCommand(label, (...args) => {
      if (allowedProfile()) return callback(...args);
    }, ...options);
  }

  // Also protect older cached cores after a native loader upgrade. Recheck
  // authorization at dispatch, including in tabs open during a profile change.
  function coreRequest(request) {
    const current = allowedProfile();
    if (!current) return request.onerror?.();
    const destination = new URL(request.url);
    if (destination.origin === 'https://api.real-debrid.com' && !destination.username && !destination.password) {
      return GM_xmlhttpRequest(request);
    }
    if (request.method !== 'POST' || request.url !== profile.jdownloaderEndpoint ||
        current.jdownloaderEndpoint !== request.url ||
        Object.keys(request.headers || {}).some(name => name.toLowerCase() === 'authorization')) {
      request.onerror?.();
      return;
    }
    return GM_xmlhttpRequest({ ...request, redirect: 'error' });
  }

  // Resolve main through the Contents API instead of the raw-content edge cache.
  const SHARED_SCRIPT_URL = 'https://api.github.com/repos/gusthedev/real-debrid-jdownloader-userscript/contents/real-debrid-jdownloader.user.js?ref=main';
  const UPDATE_INTERVAL = 60 * 60 * 1000;
  const EMPTY_CACHE_RETRY_INTERVAL = 5 * 60 * 1000;
  const REQUEST_TIMEOUT = 15_000;
  const LEASE_DURATION = REQUEST_TIMEOUT + 5_000;
  const STORAGE = Object.freeze({
    source: 'rdJdLoader.sharedCore.source.v1',
    etag: 'rdJdLoader.sharedCore.etag.v1',
    lastAttempt: 'rdJdLoader.sharedCore.lastAttempt.v1',
    lease: 'rdJdLoader.sharedCore.lease.v1',
    status: 'rdJdLoader.sharedCore.status.v1',
    started: 'rdJdLoader.sharedCore.started.v1',
    backup: 'rdJdLoader.sharedCore.backup.v1'
  });

  let executionAttempted = false;
  let refreshSettings;

  function getStatus() {
    return GM_getValue(STORAGE.status, null) || {};
  }

  function saveStatus(status) {
    GM_setValue(STORAGE.status, status);
    refreshSettings?.();
  }

  globalThis.RD_JD_LOADER = Object.freeze({
    getStatus,
    isAllowed: () => Boolean(allowedProfile()),
    canSendToJD: () => allowedProfile()?.jdownloaderEndpoint === profile.jdownloaderEndpoint,
    onAccessChange(callback) { accessChanged = callback; },
    onStatusChange(callback) {
      refreshSettings = callback;
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(STORAGE.status, (_key, _old, _next, remote) => {
          if (remote) callback();
        });
      }
    }
  });

  function sharedCoreVersion(source) {
    const header = String(source || '').match(/^\/\/ ==UserScript==\r?\n([\s\S]*?)^\/\/ ==\/UserScript==[ \t]*\r?$/m)?.[1] || '';
    const versions = [...header.matchAll(/^\/\/[ \t]*@version[ \t]+([^\r\n]*)/gm)];
    const value = versions[0]?.[1].trim() || '';
    // Match the semantic-version contract enforced by the exact-base PR guard.
    const number = '(?:0|[1-9][0-9]*)';
    const prerelease = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
    const semver = new RegExp(`^${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
    return versions.length === 1 && semver.test(value) ? value : '';
  }

  function isValidSharedCore(source) {
    if (typeof source !== 'string' || source.length < 1_000 || source.length > 500_000) return false;
    if (!source.includes('// @name         Real-Debrid OAuth + JDownloader (Shared Core)')) return false;
    if (!source.includes('// @namespace    shared.real-debrid.jdownloader')) return false;
    if (!sharedCoreVersion(source)) return false;
    if (!source.includes('globalThis.RD_JD_CONFIG')) return false;

    try {
      new Function(source);
      return true;
    } catch {
      return false;
    }
  }

  function restoreBackup(source, failedVersion = '') {
    if (GM_getValue(STORAGE.source, '') !== source) return '';
    const backup = GM_getValue(STORAGE.backup, '');
    const recovered = backup !== source && isValidSharedCore(backup) ? sharedCoreVersion(backup) : '';
    GM_deleteValue(STORAGE.etag);
    if (recovered) {
      GM_setValue(STORAGE.started, recovered);
      GM_setValue(STORAGE.source, backup);
    } else {
      GM_deleteValue(STORAGE.source);
      GM_deleteValue(STORAGE.started);
    }
    GM_deleteValue(STORAGE.backup);
    // Only quarantine a release when we have a working alternative.
    saveStatus({ ...getStatus(), available: recovered, failedVersion: recovered ? failedVersion : '' });
    return recovered ? backup : '';
  }

  function readCachedSource() {
    const source = GM_getValue(STORAGE.source, '');
    if (isValidSharedCore(source)) return source;
    if (source) {
      console.warn('[RD + JD loader] Discarded an invalid cached shared core.');
      return restoreBackup(source);
    }
    return '';
  }

  // Bind the request guard for both current and rollback builds. The core
  // remains trusted executable code, not an untrusted sandbox guest.
  function runCore(source, GM_xmlhttpRequest, GM_registerMenuCommand) {
    return eval(`${source}\n//# sourceURL=real-debrid-jdownloader.user.js`);
  }

  // Callers validate source when reading the cache or receiving an update.
  function executeSharedCore(source) {
    if (executionAttempted) return source;
    const current = allowedProfile();
    if (!current) return source;
    profile = current;
    globalThis.RD_JD_CONFIG = profile;
    executionAttempted = true;
    try {
      // New cores return false for excluded pages. Legacy cores return undefined.
      if (runCore(source, coreRequest, coreMenu) === false) return source;
    } catch (error) {
      console.error('[RD + JD loader] Could not start the shared script.', error);
      // A partial startup may already have installed menus and observers.
      // Restore the cache now, but never inject a second core into this page.
      const version = sharedCoreVersion(source);
      if (GM_getValue(STORAGE.started, '') !== version) return restoreBackup(source, version);
      return source;
    }
    const version = sharedCoreVersion(source);
    if (GM_getValue(STORAGE.started, '') !== version && GM_getValue(STORAGE.source, '') === source) {
      GM_setValue(STORAGE.started, version);
    }
    return source;
  }

  function responseHeader(response, headerName) {
    const target = headerName.toLowerCase();
    for (const line of String(response.responseHeaders || '').split(/\r?\n/)) {
      const separator = line.indexOf(':');
      if (separator < 0 || line.slice(0, separator).trim().toLowerCase() !== target) continue;
      return line.slice(separator + 1).trim();
    }
    return '';
  }

  function notifyManual(message) {
    window.alert(`[RD + JD loader] ${message}`);
  }

  function due(source) {
    const lastAttempt = Number(GM_getValue(STORAGE.lastAttempt, 0)) || 0;
    const age = Date.now() - lastAttempt;
    return age < 0 || age >= (source ? UPDATE_INTERVAL : EMPTY_CACHE_RETRY_INTERVAL);
  }

  function activeOwner() {
    const lease = GM_getValue(STORAGE.lease, null);
    const remaining = lease?.until - Date.now();
    return remaining > 0 && remaining <= LEASE_DURATION ? lease.owner : null;
  }

  function checkForSharedCoreUpdate(previousSource, manual = false) {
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
      if ((!manual && !due(previousSource)) || GM_getValue(STORAGE.source, '') !== previousSource) {
        GM_deleteValue(STORAGE.lease);
        if (manual) notifyManual('The cached core changed in another tab. Reload to use it.');
        return;
      }
      requestUpdate(previousSource, manual, owner);
    }, 100);
  }

  function requestUpdate(previousSource, manual, owner) {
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
      const suffix = previousSource ? ' The cached core remains active.' : '';
      console.warn(`[RD + JD loader] ${message}${suffix}`, error || '');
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
          if (GM_getValue(STORAGE.source, '') !== previousSource) return fail('The cached core changed during the check.');
          const current = response.status === 304 && Boolean(previousSource);
          if (!current && response.status !== 200) return fail(`GitHub returned HTTP ${response.status}.`);

          const nextSource = current ? previousSource : response.responseText;
          if (!current && !isValidSharedCore(nextSource)) {
            return fail('GitHub returned an invalid shared core; it was not saved.');
          }

          const version = sharedCoreVersion(nextSource);
          if (getStatus().failedVersion === version && previousSource) {
            return fail(`Shared core ${version} failed to start previously. Waiting for a newer release.`);
          }
          const changed = nextSource !== previousSource;
          if (changed) {
            // A second check before reload must never promote an untried build.
            if (previousSource && GM_getValue(STORAGE.started, '') === sharedCoreVersion(previousSource)) {
              GM_setValue(STORAGE.backup, previousSource);
            }
            GM_deleteValue(STORAGE.started);
            GM_deleteValue(STORAGE.etag);
            GM_setValue(STORAGE.source, nextSource);
          }
          if (!current) {
            const nextEtag = responseHeader(response, 'etag');
            if (nextEtag) GM_setValue(STORAGE.etag, nextEtag);
            else GM_deleteValue(STORAGE.etag);
          }
          GM_deleteValue(STORAGE.lease);
          saveStatus({ available: version, lastSuccess: Date.now() });
          if (!manual && !previousSource) executeSharedCore(nextSource);
          if (manual) {
            notifyManual(changed
              ? `Shared core ${version} was saved. Reload the page to use it.`
              : `The shared core is current (${version}).`);
          } else if (changed && previousSource) {
            console.info(`[RD + JD loader] Shared core ${version} cached for the next page load.`);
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
    if (allowedProfile()) checkForSharedCoreUpdate(readCachedSource(), true);
  });

  // Notifications can arrive late or be missed while a page is frozen.
  // Always read storage, never apply an event's possibly stale payload.
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(PROFILE_KEY, reconcileProfile);
  }
  window.addEventListener?.('focus', reconcileProfile);
  window.addEventListener?.('pageshow', reconcileProfile);
  window.document?.addEventListener('visibilitychange', () => {
    if (!window.document.hidden) reconcileProfile();
  });

  let cachedSource = readCachedSource();
  if (cachedSource) {
    cachedSource = executeSharedCore(cachedSource);
  } else if (typeof GM_addValueChangeListener === 'function') {
    // Other first-install tabs can use the winner's response without a reload.
    GM_addValueChangeListener(STORAGE.status, (_key, _old, _next, remote) => {
      if (remote && !executionAttempted) reconcileProfile();
    });
  }
  if (due(cachedSource) && allowedProfile()) checkForSharedCoreUpdate(cachedSource);
})();
