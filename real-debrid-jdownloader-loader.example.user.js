// ==UserScript==
// @name         Real-Debrid OAuth + JDownloader Loader
// @namespace    local.real-debrid.jdownloader.loader
// @version      1.2.0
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
// @connect      jdownloader.example.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // Keep your real endpoint and private domains in your locally installed copy.
  globalThis.RD_JD_CONFIG = Object.freeze({
    jdownloaderEndpoint: 'https://jdownloader.example.com/flash/add',
    excludedDomains: ['example.com']
  });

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

  // Callers validate source when reading the cache or receiving an update.
  function executeSharedCore(source) {
    if (executionAttempted) return source;
    executionAttempted = true;
    try {
      // New cores return false for excluded pages. Legacy cores return undefined.
      if (eval(`${source}\n//# sourceURL=real-debrid-jdownloader.user.js`) === false) return source;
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
    checkForSharedCoreUpdate(readCachedSource(), true);
  });

  let cachedSource = readCachedSource();
  if (cachedSource) {
    cachedSource = executeSharedCore(cachedSource);
  } else if (typeof GM_addValueChangeListener === 'function') {
    // Other first-install tabs can use the winner's response without a reload.
    GM_addValueChangeListener(STORAGE.status, (_key, _old, _next, remote) => {
      if (!remote || executionAttempted) return;
      const shared = readCachedSource();
      if (shared) executeSharedCore(shared);
    });
  }
  if (due(cachedSource)) checkForSharedCoreUpdate(cachedSource);
})();
