// ==UserScript==
// @name         Real-Debrid OAuth + JDownloader (Shared Core)
// @namespace    shared.real-debrid.jdownloader
// @version      7.7.3
// @description  Adds Real-Debrid OAuth and verified JDownloader controls beside supported host links using loader-provided configuration.
// @match        *://*/*
// @exclude      *://mdblist.com/*
// @exclude      *://*.mdblist.com/*
// @exclude      *://imdb.com/*
// @exclude      *://*.imdb.com/*
// @exclude      *://soundcloud.com/*
// @exclude      *://*.soundcloud.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      api.real-debrid.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const CORE_VERSION = '7.7.3';
  const loader = globalThis.RD_JD_LOADER;
  const RD_API_BASE = 'https://api.real-debrid.com/rest/1.0';
  const RD_OAUTH_BASE = 'https://api.real-debrid.com/oauth/v2';
  const RD_PUBLIC_CLIENT_ID = 'X245A4XAIBGVM';
  const RD_DEVICE_GRANT = 'http://oauth.net/grant_type/device/1.0';
  const HOST_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  const TOKEN_EXPIRY_MARGIN = 60 * 1000;
  const REQUEST_TIMEOUT = 20_000;
  const JDOWNLOADER_STATUS_TIMEOUT = 8_000;

  function normalizeHostname(hostname) {
    return String(hostname || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  }

  function isDomainOrSubdomain(hostname, domain) {
    const normalizedDomain = normalizeHostname(domain);
    return Boolean(normalizedDomain) && (hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`));
  }

  function normalizeJDownloaderEndpoint(value) {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('JDownloader endpoint must use HTTP or HTTPS.');
    }
    url.hash = '';
    return url.href;
  }

  const loaderConfig = typeof globalThis.RD_JD_CONFIG === 'object' && globalThis.RD_JD_CONFIG
    ? globalThis.RD_JD_CONFIG
    : null;
  let config;

  try {
    if (!loaderConfig) throw new Error('Install this script through its configured loader.');
    config = Object.freeze({
      jdownloaderEndpoint: normalizeJDownloaderEndpoint(loaderConfig.jdownloaderEndpoint),
      excludedDomains: Array.isArray(loaderConfig.excludedDomains)
        ? loaderConfig.excludedDomains.map(normalizeHostname).filter(Boolean)
        : []
    });
  } catch (error) {
    console.error('[RD + JD] Invalid loader configuration.', error);
    return false;
  }

  const STORAGE = Object.freeze({
    hostsState: 'rdSupportedHostsStateV1',
    hosts: 'rdHosts',
    hostsUpdated: 'rdHostsUpdated',
    oauthClientId: 'rdOauthClientId',
    oauthClientSecret: 'rdOauthClientSecret',
    accessToken: 'rdOauthAccessToken',
    refreshToken: 'rdOauthRefreshToken',
    accessTokenExpiresAt: 'rdOauthAccessTokenExpiresAt',
    oauthGeneration: 'rdOauthSessionGeneration'
  });

  const OAUTH_STORAGE_KEYS = [
    STORAGE.oauthClientId,
    STORAGE.oauthClientSecret,
    STORAGE.accessToken,
    STORAGE.refreshToken,
    STORAGE.accessTokenExpiresAt
  ];

  const PUBLIC_BLACKLIST = [
    'mediafire.com',
    'google.com',
    'real-debrid.com',
    'icloud.com',
    'apple.com',
    'cnn.com',
    'facebook.com',
    'instagram.com',
    'x.com',
    'threads.net',
    'chatgpt.com',
    'youtube.com'
  ];

  const pageHostname = normalizeHostname(location.hostname);
  const excludedDomains = [...PUBLIC_BLACKLIST, ...config.excludedDomains];
  if (window.top !== window.self || excludedDomains.some(domain => isDomainOrSubdomain(pageHostname, domain))) {
    return false;
  }

  let supportedDomains = new Set();
  let supportedHostsState = null;
  let supportedHostsRequest = null;
  let processTimer = null;
  let observer;
  let suspended = false;
  let accessGeneration = 0;

  let oauthConnectionPromise = null;
  let oauthRefreshPromise = null;
  let oauthSessionGeneration = '';
  const pendingRoots = new Set();
  const pendingRemovedLinks = new Set();
  const injectedControls = new WeakMap();

  class RequestError extends Error {
    constructor(message, status = 0, apiCode = null) {
      super(String(message || 'Unknown error'));
      this.name = 'RequestError';
      this.status = status;
      this.apiCode = apiCode;
    }
  }

  // Check storage at actions and dispatch boundaries even if no event arrived.
  // The generation stops a paused operation from resuming after re-enabling.
  function pageAllowed(generation = accessGeneration) {
    if (loader?.isAllowed) setPageAccess(loader.isAllowed());
    return !suspended && generation === accessGeneration;
  }

  function setPageAccess(allowed) {
    const pause = !allowed;
    if (suspended === pause) return;
    suspended = pause;
    if (suspended) {
      accessGeneration++;
      observer?.disconnect();
      window.clearTimeout(processTimer);
      processTimer = null;
      pendingRoots.clear();
      pendingRemovedLinks.clear();
      if (panel?.dialog.open) panel.dialog.close();
    }
    if (panel) panel.root.host.hidden = suspended;
    for (const group of groups.values()) {
      for (const pair of group.pairs) {
        if (!suspended && !currentPair(pair)) processLink(pair.link);
        pair.container.hidden = suspended || display === 'hidden';
      }
    }
    if (allowed) {
      startObserver();
      rescanAllLinks();
    }
  }

  function assertPageAccess(access) {
    if (!pageAllowed(access)) throw new RequestError('Operation cancelled because page settings changed.');
  }

  function delay(milliseconds) {
    return new Promise(resolve => window.setTimeout(resolve, milliseconds));
  }

  function requestJson(url, options = {}) {
    const { method = 'GET', headers = {}, data = null } = options;

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers: { Accept: 'application/json', ...headers },
        data,
        timeout: REQUEST_TIMEOUT,
        onload: response => {
          let body = null;
          if (response.responseText) {
            try {
              body = JSON.parse(response.responseText);
            } catch {
              reject(new RequestError(`Real-Debrid returned an invalid response (HTTP ${response.status}).`, response.status));
              return;
            }
          }
          if (response.status >= 200 && response.status < 300) {
            resolve(body);
            return;
          }
          const apiCode = body?.error_code ?? (typeof body?.error === 'number' ? body.error : null);
          const apiMessage = body?.error_description
            || (typeof body?.error === 'string' ? body.error : '')
            || response.statusText
            || `HTTP ${response.status}`;
          reject(new RequestError(apiMessage, response.status, apiCode));
        },
        onerror: () => reject(new RequestError('Network error while contacting Real-Debrid.')),
        onabort: () => reject(new RequestError('The Real-Debrid request was cancelled.')),
        ontimeout: () => reject(new RequestError('Real-Debrid did not respond in time.'))
      });
    });
  }

  function webUrl(value, base) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value, base);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url;
    } catch { /* Ignore invalid links. */ }
    return null;
  }

  function requestJDownloader(values, options = {}) {
    const {
      allowEmpty = false,
      source = 'Tampermonkey',
      timeout = REQUEST_TIMEOUT
    } = options;
    // Callers have already validated, deduplicated and reserved these absolute URLs.
    const urls = values;
    if (!urls.length && !allowEmpty) {
      return Promise.reject(new RequestError('No valid download links were provided to JDownloader.'));
    }
    const data = new URLSearchParams({ source, urls: urls.join('\r\n') }).toString();

    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: config.jdownloaderEndpoint,
        headers: {
          Accept: 'text/plain, */*',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        },
        data,
        timeout,
        onload: response => {
          const finalUrl = String(response.finalUrl || config.jdownloaderEndpoint);
          let stayedOnEndpoint = false;
          try {
            stayedOnEndpoint = new URL(finalUrl).origin === new URL(config.jdownloaderEndpoint).origin;
          } catch {
            // An invalid final URL cannot be trusted as an accepted request.
          }
          if (!stayedOnEndpoint) {
            reject(new RequestError('The JDownloader request was redirected away from the configured endpoint. Check its authentication or proxy configuration.'));
            return;
          }

          if (response.status >= 200 && response.status < 300) {
            const interfaceResult = String(response.responseText || '').trim().toLowerCase();
            if (interfaceResult !== 'success' && interfaceResult !== 'failed') {
              reject(new RequestError('The endpoint returned an unexpected response instead of JDownloader\'s success/failed result.', response.status));
              return;
            }
            if (!allowEmpty && interfaceResult !== 'success') {
              reject(new RequestError('JDownloader received the request but did not accept the download links.', response.status, 'rejected'));
              return;
            }
            resolve({ status: response.status, finalUrl, interfaceResult });
            return;
          }
          const status = response.status ? `HTTP ${response.status}` : 'an unknown HTTP error';
          const detail = String(response.statusText || '').trim();
          reject(new RequestError(`The JDownloader endpoint returned ${status}${detail ? ` (${detail})` : ''}.`, response.status));
        },
        onerror: () => reject(new RequestError(
          'The JDownloader request failed. Confirm that the endpoint is online and its hostname is allowed by the loader\'s @connect setting.'
        )),
        ontimeout: () => reject(new RequestError('The JDownloader endpoint did not respond in time.')),
        onabort: () => reject(new RequestError('The JDownloader request was cancelled.'))
      });
    });
  }

  function readOAuthSession() {
    return {
      clientId: String(GM_getValue(STORAGE.oauthClientId, '') || ''),
      clientSecret: String(GM_getValue(STORAGE.oauthClientSecret, '') || ''),
      accessToken: String(GM_getValue(STORAGE.accessToken, '') || ''),
      refreshToken: String(GM_getValue(STORAGE.refreshToken, '') || ''),
      expiresAt: Number(GM_getValue(STORAGE.accessTokenExpiresAt, 0)) || 0
    };
  }

  function clearOAuthSession() {
    OAUTH_STORAGE_KEYS.forEach(key => GM_deleteValue(key));
  }

  function currentOAuthGeneration() {
    const generation = String(GM_getValue(STORAGE.oauthGeneration, '') || '');
    if (generation !== oauthSessionGeneration) {
      oauthSessionGeneration = generation;
      oauthConnectionPromise = null;
      oauthRefreshPromise = null;
    }
    return generation;
  }

  function assertCurrentOAuthOperation(generation, session = null) {
    const current = session ? readOAuthSession() : null;
    if (generation !== currentOAuthGeneration()
        || (session && Object.keys(session).some(key => session[key] !== current[key]))) {
      throw new RequestError('The Real-Debrid operation was cancelled because the OAuth session changed. Try again to reconnect.');
    }
  }

  function saveOAuthSession(credentials, tokens) {
    const accessToken = String(tokens?.access_token || '');
    const refreshToken = String(tokens?.refresh_token || credentials.refreshToken || '');
    const expiresIn = Number(tokens?.expires_in) || 0;

    if (!credentials.clientId || !credentials.clientSecret || !accessToken || !refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new RequestError('Real-Debrid returned incomplete OAuth credentials.');
    }

    GM_setValue(STORAGE.oauthClientId, credentials.clientId);
    GM_setValue(STORAGE.oauthClientSecret, credentials.clientSecret);
    GM_setValue(STORAGE.accessToken, accessToken);
    GM_setValue(STORAGE.refreshToken, refreshToken);
    GM_setValue(STORAGE.accessTokenExpiresAt, Date.now() + expiresIn * 1000);
    return accessToken;
  }

  function postOAuthToken(parameters) {
    return requestJson(`${RD_OAUTH_BASE}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      data: new URLSearchParams(parameters).toString()
    });
  }

  function preparePopup(popup, message = 'Real-Debrid is preparing…') {
    try {
      popup.opener = null;
      popup.document.title = 'Real-Debrid';
      popup.document.body.textContent = message;
      popup.document.body.style.cssText = 'font:16px system-ui,sans-serif;padding:32px;color:#222;background:#fff';
    } catch {
      // Safari may restrict blank-tab access; later navigation can still work.
    }
  }

  function renderOAuthInstructions(popup, authorization) {
    const access = accessGeneration;
    const userCode = String(authorization.user_code || '');
    const verificationUrl = new URL(String(authorization.verification_url || ''));
    if (!userCode || verificationUrl.username || verificationUrl.password || verificationUrl.protocol !== 'https:' ||
        !isDomainOrSubdomain(normalizeHostname(verificationUrl.hostname), 'real-debrid.com')) {
      throw new RequestError('Real-Debrid returned invalid device-authorization instructions.');
    }

    if (!popup) {
      // Keep the code out of the host page and leave this tab alive to poll.
      const answer = window.prompt(
        'Copy this code, then choose OK. Open ' + verificationUrl.href +
        ' in another tab and enter the code there. Keep this tab open until connected.', userCode);
      if (answer == null) throw new RequestError('Real-Debrid authorization cancelled.');
      assertPageAccess(access);
      notify('Waiting for approval. Enter the code on Real-Debrid in another tab.');
      return;
    }

    try {
      const doc = popup.document;
      doc.title = 'Connect Real-Debrid';
      doc.body.replaceChildren();
      doc.body.style.cssText = 'font:16px system-ui,sans-serif;max-width:620px;margin:0 auto;padding:48px 28px;color:#202124;background:#fff';

      const heading = doc.createElement('h1');
      heading.textContent = 'Connect Real-Debrid';
      heading.style.cssText = 'font-size:26px;margin:0 0 18px';
      const instructions = doc.createElement('p');
      instructions.textContent = 'Copy this code, then authorize the script on Real-Debrid:';
      const code = doc.createElement('div');
      code.textContent = userCode;
      code.style.cssText = 'font:700 27px ui-monospace,monospace;letter-spacing:2px;padding:18px;margin:20px 0;background:#f1f3f4;border-radius:8px;text-align:center;user-select:all;-webkit-user-select:all';
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = 'Copy code and open Real-Debrid';
      button.style.cssText = 'font:600 16px system-ui,sans-serif;padding:12px 18px;border:0;border-radius:7px;background:#1769e0;color:#fff;cursor:pointer';
      button.addEventListener('click', () => {
        if (!pageAllowed(access)) return;
        try {
          const copyField = doc.createElement('textarea');
          copyField.value = userCode;
          copyField.style.cssText = 'position:fixed;left:-9999px';
          doc.body.appendChild(copyField);
          copyField.select();
          const copied = doc.execCommand('copy');
          copyField.remove();
          if (!copied) throw new Error('Copy unavailable');
        } catch {
          waiting.textContent = 'Select the code above and copy it manually. Then open Real-Debrid.';
          button.textContent = 'Open Real-Debrid';
          if (!button.dataset.manual) {
            button.dataset.manual = 'true';
            return;
          }
        }
        let authorizationTab;
        try { authorizationTab = popup.open(verificationUrl.href, '_blank'); } catch { /* Reuse this tab below. */ }
        if (authorizationTab) {
          try { authorizationTab.opener = null; } catch { /* The tab is still safe to use. */ }
        } else {
          popup.location.href = verificationUrl.href;
        }
      });
      const waiting = doc.createElement('p');
      waiting.textContent = 'Keep this tab open. It will continue automatically after you approve access.';
      waiting.style.cssText = 'margin-top:18px;color:#5f6368';
      const cancel = doc.createElement('button');
      cancel.textContent = 'Cancel';
      cancel.style.cssText = 'margin-left:12px;padding:12px;border:0;border-radius:7px;cursor:pointer;font:inherit';
      cancel.addEventListener('click', () => popup.close());
      doc.body.append(heading, instructions, code, button, cancel, waiting);
      button.focus();
    } catch {
      if (window.prompt('Copy this Real-Debrid authorization code, then continue:', userCode) == null) {
        throw new RequestError('Real-Debrid authorization cancelled.');
      }
      if (pageAllowed(access)) popup.location.href = verificationUrl.href;
    }
  }

  function assertDeviceAuthorizationActive(deadline) {
    if (Date.now() >= deadline) {
      throw new RequestError('Real-Debrid authorization expired before it was completed.');
    }
  }

  async function pollForOAuthCredentials(authorization, generation, popup, access, deadline) {
    const deviceCode = String(authorization.device_code || '');
    let interval = Math.max(Number(authorization.interval) || 5, 2) * 1000;
    let transientFailures = 0;

    while (true) {
      assertDeviceAuthorizationActive(deadline);
      await delay(interval);
      assertDeviceAuthorizationActive(deadline);
      assertPageAccess(access);
      if (popup?.closed) throw new RequestError('Real-Debrid authorization cancelled.');
      assertCurrentOAuthOperation(generation);
      try {
        const credentials = await requestJson(
          `${RD_OAUTH_BASE}/device/credentials?${new URLSearchParams({
            client_id: RD_PUBLIC_CLIENT_ID,
            code: deviceCode
          })}`
        );
        assertCurrentOAuthOperation(generation);
        if (credentials?.client_id && credentials?.client_secret) {
          return { clientId: String(credentials.client_id), clientSecret: String(credentials.client_secret) };
        }
      } catch (error) {
        assertCurrentOAuthOperation(generation);
        if (error.status === 429) {
          interval += 5000;
          continue;
        }
        if ([400, 401, 403, 404].includes(error.status)) continue;
        transientFailures += 1;
        if (transientFailures >= 3) throw error;
      }
    }
  }

  async function runOAuthConnection(popup, generation) {
    const access = accessGeneration;
    const authorization = await requestJson(
      `${RD_OAUTH_BASE}/device/code?${new URLSearchParams({
        client_id: RD_PUBLIC_CLIENT_ID,
        new_credentials: 'yes'
      })}`
    );
    assertCurrentOAuthOperation(generation);
    if (popup?.closed) throw new RequestError('Real-Debrid authorization cancelled.');
    assertPageAccess(access);
    const expiresIn = Number(authorization?.expires_in);
    if (!authorization?.device_code || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new RequestError('Real-Debrid returned incomplete device-authorization data.');
    }
    // Time spent copying the code in a blocking prompt counts toward expiry.
    const deadline = Date.now() + expiresIn * 1000;
    renderOAuthInstructions(popup, authorization);
    const credentials = await pollForOAuthCredentials(authorization, generation, popup, access, deadline);
    assertPageAccess(access);
    assertCurrentOAuthOperation(generation);
    // Either response can arrive after the device code expires, even if the
    // request started in time. Never exchange or persist a late response.
    assertDeviceAuthorizationActive(deadline);
    const tokens = await postOAuthToken({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      code: String(authorization.device_code),
      grant_type: RD_DEVICE_GRANT
    });
    assertCurrentOAuthOperation(generation);
    if (popup?.closed) throw new RequestError('Real-Debrid authorization cancelled.');
    assertPageAccess(access);
    assertDeviceAuthorizationActive(deadline);
    const accessToken = saveOAuthSession(credentials, tokens);
    // Only a completed device login changes identity. Refreshes retain it.
    GM_setValue(STORAGE.oauthGeneration, operationId());
    return { accessToken, generation: currentOAuthGeneration() };
  }

  function connectOAuth(popup) {
    const generation = currentOAuthGeneration();
    if (oauthConnectionPromise) return oauthConnectionPromise;
    const connection = runOAuthConnection(popup, generation)
      .catch(error => {
        assertCurrentOAuthOperation(generation);
        throw error;
      })
      .finally(() => {
        if (oauthConnectionPromise === connection) oauthConnectionPromise = null;
      });
    oauthConnectionPromise = connection;
    return connection;
  }

  function isInvalidOAuthRefresh(error) {
    // Real-Debrid documents numeric code 8 as "Bad token". HTTP status or
    // human-readable text alone cannot establish that refresh rights were revoked.
    return error instanceof RequestError && [400, 401, 403].includes(error.status) && error.apiCode === 8;
  }

  function refreshOAuthAccessToken() {
    const generation = currentOAuthGeneration();
    if (oauthRefreshPromise) return oauthRefreshPromise;
    const session = readOAuthSession();
    if (!session.clientId || !session.clientSecret || !session.refreshToken) {
      return Promise.reject(new RequestError('Real-Debrid is not connected.'));
    }
    const refresh = postOAuthToken({
      client_id: session.clientId,
      client_secret: session.clientSecret,
      code: session.refreshToken,
      grant_type: RD_DEVICE_GRANT
    })
      .then(tokens => {
        assertCurrentOAuthOperation(generation, session);
        return saveOAuthSession(session, tokens);
      })
      .catch(error => {
        assertCurrentOAuthOperation(generation, session);
        if (isInvalidOAuthRefresh(error)) clearOAuthSession();
        throw new RequestError(`The Real-Debrid OAuth session could not be refreshed: ${error.message}`, error.status, error.apiCode);
      })
      .finally(() => {
        if (oauthRefreshPromise === refresh) oauthRefreshPromise = null;
      });
    oauthRefreshPromise = refresh;
    return refresh;
  }

  async function getValidAccessToken(authorizationPopup, access) {
    const generation = currentOAuthGeneration();
    const session = readOAuthSession();
    if (session.accessToken && Date.now() < session.expiresAt - TOKEN_EXPIRY_MARGIN) return { accessToken: session.accessToken, generation };
    if (session.clientId && session.clientSecret && session.refreshToken) {
      try {
        return { accessToken: await refreshOAuthAccessToken(), generation };
      } catch (error) {
        assertCurrentOAuthOperation(generation);
        if (!authorizationPopup || !isInvalidOAuthRefresh(error)) throw error;
      }
    }
    assertPageAccess(access);
    if (authorizationPopup) return connectOAuth(authorizationPopup);
    throw new RequestError('Real-Debrid is not connected.');
  }

  async function requestRealDebrid(url, options = {}, authorizationPopup = null) {
    const access = accessGeneration;
    let { accessToken, generation } = await getValidAccessToken(authorizationPopup, access);
    const send = async token => {
      assertPageAccess(access);
      assertCurrentOAuthOperation(generation);
      const response = await requestJson(url, {
        ...options,
        headers: { ...options.headers, Authorization: `Bearer ${token}` }
      });
      assertCurrentOAuthOperation(generation);
      return { response, generation };
    };
    try {
      return await send(accessToken);
    } catch (error) {
      assertCurrentOAuthOperation(generation);
      if (error.status !== 401 && error.apiCode !== 8) throw error;
      assertPageAccess(access);
      try {
        accessToken = await refreshOAuthAccessToken();
      } catch (refreshError) {
        assertCurrentOAuthOperation(generation);
        if (!authorizationPopup || !isInvalidOAuthRefresh(refreshError)) throw refreshError;
        assertPageAccess(access);
        ({ accessToken, generation } = await connectOAuth(authorizationPopup));
      }
      return send(accessToken);
    }
  }

  async function disconnectOAuth() {
    const { accessToken } = readOAuthSession();
    // Retire pending work before any remote I/O. Old completions must not save
    // credentials, clear a newer session, or release a newer in-flight promise.
    // This non-secret marker survives credential deletion and is shared by tabs
    // using this loader. Randomness distinguishes simultaneous disconnects; it
    // is not an authentication token and does not need cryptographic strength.
    GM_setValue(STORAGE.oauthGeneration, `${Date.now()}:${Math.random()}`);
    currentOAuthGeneration();
    clearOAuthSession();
    try {
      if (accessToken) {
        await requestJson(`${RD_API_BASE}/disable_access_token`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
      }
    } catch {
      console.warn('[RD + JD] Could not disable the previous access token remotely. Local OAuth credentials were cleared.');
    }
  }

  function normalizeHostList(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map(normalizeHostname).filter(Boolean))];
  }

  // A request stamp is a logical clock plus a per-request tie breaker. Incrementing
  // the observed clock orders same-millisecond refreshes and survives clock rollback.
  function compareHostStamps(left, right) {
    if (!left || !right) return left ? 1 : right ? -1 : 0;
    return left.clock - right.clock || (left.id > right.id ? 1 : left.id < right.id ? -1 : 0);
  }

  function validHostStamp(stamp) {
    return stamp && Number.isSafeInteger(stamp.clock) && stamp.clock > 0
      && typeof stamp.id === 'string' && stamp.id.length > 0;
  }

  function readHostState(value) {
    if (!value || !validHostStamp(value.requested)
      || (value.accepted !== null && !validHostStamp(value.accepted))
      || compareHostStamps(value.accepted, value.requested) > 0
      || !Array.isArray(value.hosts) || !Number.isFinite(value.updatedAt) || value.updatedAt < 0) return null;
    const hosts = normalizeHostList(value.hosts);
    if (value.accepted && (!hosts.length || !value.updatedAt)) return null;
    return { requested: value.requested, accepted: value.accepted, hosts, updatedAt: value.updatedAt };
  }

  function mergeHostStates(left, right) {
    if (!left || !right) return left || right;
    // A new request carries its last accepted cache as fallback. Results from a
    // superseded request cannot revive after failure, even via delayed events.
    const order = compareHostStamps(left.requested, right.requested);
    if (order !== 0) return order > 0 ? left : right;
    return compareHostStamps(left.accepted, right.accepted) >= 0 ? left : right;
  }

  function applyHostState(state) {
    supportedHostsState = state;
    const changed = supportedDomains.size !== state.hosts.length
      || state.hosts.some(host => !supportedDomains.has(host));
    if (!changed) return;
    supportedDomains = new Set(state.hosts);
    if (document.body) rescanAllLinks();
  }

  function syncSupportedHosts(incoming = null) {
    const stored = readHostState(GM_getValue(STORAGE.hostsState, null));
    const state = mergeHostStates(mergeHostStates(supportedHostsState, stored), readHostState(incoming));
    if (state) {
      applyHostState(state);
      // GM storage has no compare-and-swap. Merge delayed/concurrent events and
      // repair a losing write, rather than treating notification order as authority.
      if (state.requested && (!stored
        || compareHostStamps(state.requested, stored.requested) !== 0
        || compareHostStamps(state.accepted, stored.accepted) !== 0)) {
        GM_setValue(STORAGE.hostsState, state);
      }
      return state;
    }
    // Import old installations lazily. Once a versioned record exists, old tabs
    // writing legacy keys cannot overwrite it. Never write split cache values.
    const legacy = {
      requested: null, accepted: null,
      hosts: normalizeHostList(GM_getValue(STORAGE.hosts, [])),
      updatedAt: Number(GM_getValue(STORAGE.hostsUpdated, 0)) || 0
    };
    applyHostState(legacy);
    return legacy;
  }

  function publishHostState(state) {
    applyHostState(state);
    GM_setValue(STORAGE.hostsState, state);
  }

  function startSupportedHostsSync() {
    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(STORAGE.hostsState, (_key, _oldValue, newValue, remote) => {
        if (remote) syncSupportedHosts(newValue);
      });
    } else {
      console.warn('[RD + JD] Add @grant GM_addValueChangeListener to your local loader and reload open pages to enable live supported-host synchronization.');
    }
  }

  async function loadSupportedHosts(forceRefresh = false) {
    const state = syncSupportedHosts();
    const cacheIsFresh = Date.now() - state.updatedAt < HOST_CACHE_MAX_AGE;
    if (!forceRefresh && cacheIsFresh && state.hosts.length) return true;
    // Automatic callers share discovery within this page; explicit refreshes
    // publish a new generation before starting network work in any tab.
    if (forceRefresh || !supportedHostsRequest) {
      const generation = {
        clock: Math.max(Date.now(), (state.requested?.clock || 0) + 1),
        id: Math.random().toString(36).slice(2) || '0'
      };
      publishHostState({ ...state, requested: generation });
      const promise = requestJson(`${RD_API_BASE}/hosts/domains`).then(response => {
        const current = syncSupportedHosts();
        if (compareHostStamps(generation, current.requested) !== 0) return false;
        const freshHosts = normalizeHostList(response);
        if (!freshHosts.length) throw new RequestError('Real-Debrid returned an empty supported-host list.');
        publishHostState({ ...current, accepted: generation, hosts: freshHosts, updatedAt: Date.now() });
        return true;
      });
      supportedHostsRequest = { generation, promise };
    }
    const request = supportedHostsRequest;
    try {
      return await request.promise;
    } catch (error) {
      if (compareHostStamps(request.generation, syncSupportedHosts().requested) !== 0) return false;
      // A manual refresh must report the API failure even when cached hosts remain usable.
      if (forceRefresh || !supportedDomains.size) throw error;
      console.warn('[RD + JD] Could not refresh supported hosts; using the cached list.', error);
      return true;
    } finally {
      // An older request must not release a newer in-flight discovery.
      if (supportedHostsRequest === request) supportedHostsRequest = null;
    }
  }

  // Page exclusions alone do not cover YouTube links on other sites.
  const excludedLinkDomains = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];

  function supportedHost(host) {
    let hostname = normalizeHostname(host);
    if (excludedLinkDomains.some(domain => isDomainOrSubdomain(hostname, domain))) return false;
    while (hostname) {
      if (supportedDomains.has(hostname)) return hostname;
      const dot = hostname.indexOf('.');
      if (dot === -1) break;
      hostname = hostname.slice(dot + 1);
    }
    return false;
  }

  function formatDuration(milliseconds) {
    if (!Number.isFinite(milliseconds)) return 'unknown';
    const totalMinutes = Math.max(0, Math.ceil(milliseconds / 60_000));
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;
    if (days) return `${days}d ${hours}h`;
    if (hours) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }

  function describeOAuthStatus(now = Date.now()) {
    const session = readOAuthSession();
    const hasRefreshCredentials = Boolean(session.clientId && session.clientSecret && session.refreshToken);
    const accessTokenIsCurrent = Boolean(session.accessToken && session.expiresAt > now);
    const expiry = session.expiresAt > 0 ? new Date(session.expiresAt).toLocaleString() : 'unknown';

    if (accessTokenIsCurrent && hasRefreshCredentials) {
      return `connected; access token expires ${expiry} (in ${formatDuration(session.expiresAt - now)}); automatic refresh is available`;
    }
    if (hasRefreshCredentials) {
      return `connected; access token ${session.expiresAt > 0 ? `expired ${expiry}` : 'is not currently saved'}; automatic refresh is available`;
    }
    if (accessTokenIsCurrent) {
      return `partially connected; access token expires ${expiry}, but refresh credentials are incomplete`;
    }
    if (session.clientId || session.clientSecret || session.accessToken || session.refreshToken || session.expiresAt) {
      return 'not connected; an incomplete saved OAuth session should be replaced using the reconnect command';
    }
    return 'not connected';
  }

  function describeHostCache(now = Date.now()) {
    const { hosts, updatedAt: lastUpdated } = syncSupportedHosts();
    if (!hosts.length || !lastUpdated) return `empty (${hosts.length} hosts)`;
    const age = Math.max(0, now - lastUpdated);
    const state = age < HOST_CACHE_MAX_AGE ? 'fresh' : 'stale';
    return `${state} (${hosts.length} hosts; updated ${new Date(lastUpdated).toLocaleString()}, ${formatDuration(age)} ago)`;
  }

  function checkEndpoint() {
    return requestJDownloader([], {
      allowEmpty: true, source: 'Tampermonkey status check', timeout: JDOWNLOADER_STATUS_TIMEOUT
    });
  }

  async function showConnectionStatus() {
    const access = accessGeneration;
    if (loader?.canSendToJD?.() === false) return notify('JDownloader settings changed. Reload before testing.');
    const endpointUrl = new URL(config.jdownloaderEndpoint);
    const lines = [
      `Real-Debrid OAuth: ${describeOAuthStatus()}`,
      `Supported-host cache: ${describeHostCache()}`,
      `JDownloader endpoint hostname: ${endpointUrl.host}`,
      'JDownloader check: checking…'
    ];
    lines.push('Core ' + CORE_VERSION + ' · Live host sync ' + (typeof GM_addValueChangeListener === 'function' ? 'enabled' : 'unavailable'));

    try {
      const response = await checkEndpoint();
      lines[3] = `JDownloader check: interface reachable (HTTP ${response.status}; ${response.interfaceResult})`;
    } catch (error) {
      lines[3] = `JDownloader check: failed — ${error.message}`;
    }
    if (pageAllowed(access) && loader?.canSendToJD?.() !== false) window.alert(lines.join('\n'));
  }

  const LEDGER_KEY = 'rdJd.recent.v1';
  const RECENT_MS = 30 * 60_000;
  const BUSY_MS = REQUEST_TIMEOUT + 10_000;
  const groups = new Map();
  const controlsByButton = new WeakMap();
  const owners = new WeakMap();
  const instance = operationId();
  const hasPanel = typeof document.createElement('div').attachShadow === 'function';
  const siteKey = 'rdJd.display.' + pageHostname;
  const canShare = Boolean(globalThis.crypto?.subtle && typeof TextEncoder === 'function');
  let display = readDisplay();
  let recent = canShare ? readRecent() : new Map();
  let expiryTimer;
  let panel;
  let lastPage = location.href;
  const activity = new Map();

  function operationId() {
    return globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random();
  }

  function readDisplay() {
    const mode = GM_getValue(siteKey, 'full');
    return ['full', 'compact', 'hidden'].includes(mode) ? mode : 'full';
  }

  function readRecent(prune = false) {
    const raw = GM_getValue(LEDGER_KEY, []);
    const now = Date.now();
    const result = new Map();
    if (!Array.isArray(raw)) return result;
    for (const entry of raw) {
      if (entry && entry.until > now && entry.until <= now + RECENT_MS &&
          ['sending', 'accepted', 'unknown'].includes(entry.state) &&
          typeof entry.owner === 'string' && /^[a-f0-9]{64}$/.test(entry.key)) {
        // A closed tab may have submitted its POST before disappearing.
        result.set(entry.key, entry.state === 'sending' && entry.busyUntil <= now
          ? { ...entry, state: 'unknown' } : entry);
      }
    }
    if (prune && result.size < raw.length) GM_setValue(LEDGER_KEY, [...result.values()]);
    return result;
  }

  async function fingerprint(url) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }

  function groupFor(url) {
    let group = groups.get(url);
    if (!group) {
      group = { url, pairs: new Set(), rd: '', jd: '', key: '', pending: false };
      groups.set(url, group);
      if (canShare) {
        group.ready = Promise.all([fingerprint(url), fingerprint('local:' + url)]).then(([key, localKey]) => {
          group.key = key;
          group.localKey = localKey;
          if (recent.has(key) || recent.has(localKey)) updateGroup(group);
        }).catch(() => { /* Local duplicate protection still works. */ });
      }
    }
    return group;
  }

  function jdState(group) {
    if (group.pending) return 'sending';
    return recent.get(group.key)?.state || group.jd;
  }

  function syncRecent(prune = false) {
    if (!canShare) return;
    const previous = recent;
    recent = readRecent(prune);
    for (const group of groups.values()) {
      if ([group.key, group.localKey].some(key => previous.has(key) || recent.has(key))) updateGroup(group, false);
    }
    refreshPanel();
    window.clearTimeout(expiryTimer);
    if (recent.size) {
      let next = Infinity;
      for (const entry of recent.values()) {
        next = Math.min(next, entry.state === 'sending' ? entry.busyUntil || entry.until : entry.until);
      }
      expiryTimer = window.setTimeout(() => syncRecent(true), Math.max(1, next - Date.now() + 5));
    }
  }

  // An expiring claim covers the network timeout and a short propagation window.
  // Only fingerprints and transient results are shared, never addresses or file names.
  function writeRecent(batch, owner, state, previous) {
    const values = readRecent();
    for (const group of batch) {
      if (!group.key) continue;
      if (state !== 'sending' && values.get(group.key)?.owner !== owner) continue;
      values.delete(group.key);
      if (state === 'release' && previous?.has(group.key)) {
        values.set(group.key, previous.get(group.key));
      } else if (state !== 'failed' && state !== 'release') {
        values.set(group.key, { key: group.key, owner, state,
          until: Date.now() + RECENT_MS, busyUntil: Date.now() + BUSY_MS });
      }
    }
    const entries = Array.from(values.values());
    const pending = entries.filter(e => e.state === 'sending');
    const finished = entries.filter(e => e.state !== 'sending').slice(-500);
    GM_setValue(LEDGER_KEY, [...finished, ...pending]);
    syncRecent();
  }

  function record(group, action) {
    const key = action + group.url;
    activity.delete(key);
    activity.set(key, { group, action, time: Date.now() });
    if (activity.size > 100) {
      const oldest = activity.keys().next().value;
      const removed = activity.get(oldest);
      activity.delete(oldest);
      releaseGroup(removed.group);
    }
  }

  function releaseGroup(group) {
    if (!group.pairs.size && !group.pending && group.rd !== 'unlocking' &&
        !activity.has('JD' + group.url) && !activity.has('RD' + group.url)) {
      groups.delete(group.url);
    }
  }

  function currentTarget(link) {
    if (!isAnchorNode(link) || !link.isConnected || !link.hasAttribute('href') ||
        (link.getAttribute && !link.getAttribute('href')?.trim())) return '';
    const url = webUrl(link.href, location.href);
    return url && supportedHost(url.hostname) ? url.href : '';
  }

  function currentPair(pair) {
    return injectedControls.get(pair.link) === pair && pair.link.nextSibling === pair.container &&
      pair.container.isConnected && currentTarget(pair.link) === pair.url;
  }

  function visible(link) {
    return !link.closest?.('[hidden],[aria-hidden="true"]') &&
      (!link.getClientRects || (link.getClientRects().length > 0 && window.getComputedStyle(link).visibility === 'visible'));
  }

  function present(group, includeHidden = true) {
    for (const pair of group.pairs) {
      if (currentPair(pair) && (includeHidden || visible(pair.link))) return true;
    }
    return false;
  }

  function pageLinks() {
    return [...groups.values()].filter(group => group.pairs.size && present(group));
  }

  function readyToSend(group) {
    return !['sending', 'accepted', 'unknown'].includes(jdState(group));
  }

  async function sendGroups(batch, { single = null, retry = false, hidden = new Set() } = {}) {
    const access = accessGeneration;
    const canSend = () => pageAllowed(access) && loader?.canSendToJD?.() !== false;
    if (!canSend()) return notify('JDownloader settings changed. Reload before sending.');
    const matches = group => single ? currentPair(single) : present(group, hidden.has(group.url));
    if (!batch.length || batch.some(g => !matches(g) || g.pending || jdState(g) === 'sending')) {
      notify('Links changed or are already being sent. Review the selection.');
      return;
    }
    const prior = jdState(batch[0]);
    const resend = single && ['unknown', 'accepted'].includes(prior);
    const reviewed = resend ? recent : null;
    if (resend && !window.confirm(prior === 'unknown'
        ? 'Delivery is uncertain. Check JDownloader first. Send again anyway?'
        : 'JDownloader already accepted this link. Send it again?')) return;
    if (!resend && batch.some(group => !readyToSend(group) || (retry && jdState(group) !== 'failed'))) return;

    const claim = {};
    let submitted = false;
    for (const group of batch) {
      group.pending = true;
      updateGroup(group, false);
    }
    refreshPanel();
    try {
      if (canShare && !await reserve(batch, false, claim, reviewed)) {
        notify('Another tab has handled a selected link. Review its status.');
        return;
      }
      if (batch.some(group => !matches(group))) {
        notify('A selected link changed. Review the current page links.');
        return;
      }
      if (!canSend()) return notify('JDownloader settings changed. Reload before sending.');
      submitted = true;
      let result;
      try {
        const response = await requestJDownloader(batch.map(group => group.url));
        result = 'accepted';
        notify(batch.length + ' unique supported link' + (batch.length === 1 ? ' was' : 's were') +
          ' accepted by JDownloader (HTTP ' + response.status + '; ' + response.interfaceResult + ').',
          'JDownloader accepted ' + batch.length + (batch.length === 1 ? ' link.' : ' links.'));
      } catch (error) {
        result = error.apiCode === 'rejected' ? 'failed' : 'unknown';
        notify('The links could not be sent to JDownloader.\n\n' + error.message,
          result === 'failed' ? 'JDownloader rejected the request. Retry when ready.' :
            'Delivery unknown. Check JDownloader before resending.', true);
      }
      for (const group of batch) {
        group.jd = result;
        record(group, 'JD');
      }
      finishClaim(claim, result);
    } catch {
      notify(submitted ? 'Check JDownloader before resending.' : 'Could not reserve links. Please retry.', undefined, true);
    } finally {
      if (!submitted) finishClaim(claim, 'release');
      for (const group of batch) {
        group.pending = false;
        updateGroup(group, false);
        releaseGroup(group);
      }
      refreshPanel();
    }
  }

  async function sendPageLinksToJDownloader() {
    const access = accessGeneration;
    try {
      const ready = await loadSupportedHosts();
      if (!pageAllowed(access)) return;
      if (!ready) {
        notify('Supported hosts are still updating. Try again after refresh.');
        return;
      }
    } catch (error) {
      notify('Supported links could not be identified.\n\n' + error.message, 'Unable to refresh supported hosts.', true);
      return;
    }
    if (panel) {
      panel.local = false;
      openPanel('select');
      return;
    }
    const links = pageLinks().filter(group => readyToSend(group) && present(group, false));
    if (!links.length) return notify('No unique Real-Debrid-supported links were found on this page.');
    const caution = pathCaution(organizeLinks(links, false));
    if (window.confirm(caution + 'Send ' + links.length + ' unique supported links to JDownloader?')) await sendGroups(links);
  }

  function downloadFiles(response) {
    const files = new Map();
    for (const item of Array.isArray(response) ? response : [response]) {
      const url = webUrl(item?.download);
      if (!url || files.has(url.href)) continue;
      const name = typeof item.filename === 'string' && item.filename.trim() || 'Download ' + (files.size + 1);
      const size = Number(item.filesize);
      files.set(url.href, { url: url.href, name, size: size > 0 && Number.isFinite(size) ? size : 0 });
    }
    return [...files.values()];
  }

  async function resolveFiles(group, popup, identity, reuse = false) {
    if (identity !== undefined) assertCurrentOAuthOperation(identity);
    if (reuse && group.files && group.identity === currentOAuthGeneration()) {
      return { files: group.files, generation: group.identity };
    }
    const { response, generation } = await requestRealDebrid(RD_API_BASE + '/unrestrict/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      data: new URLSearchParams({ link: group.url }).toString()
    }, popup);
    assertCurrentOAuthOperation(generation);
    if (identity !== undefined && identity !== generation) {
      throw new RequestError('The account changed. Restart this batch.');
    }
    const files = downloadFiles(response);
    if (!files.length) throw new RequestError('No downloadable link was returned.');
    return { files, generation };
  }

  function downloadPage(popup, files, title, failures = []) {
    const doc = popup.document;
    doc.title = 'Real-Debrid downloads';
    const heading = doc.createElement('h1');
    heading.textContent = title;
    heading.style.cssText = 'font-size:24px;letter-spacing:-.5px;margin:0 0 10px';
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.style.cssText = 'font-size:14px;line-height:1.5;margin:0 0 20px';
    const list = doc.createElement('ol');
    const actions = [];
    for (const file of files) {
      const row = doc.createElement('li');
      row.style.cssText = 'padding:14px 6px;border-bottom:1px solid #8885;overflow-wrap:anywhere';
      const link = doc.createElement('a');
      link.href = file.url;
      link.rel = 'noopener noreferrer';
      link.referrerPolicy = 'no-referrer';
      link.download = file.name;
      link.textContent = file.name;
      link.target = '_blank';
      row.appendChild(link);
      if (file.size) row.append(' · ' + (file.size / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' MiB');
      const state = doc.createElement('small');
      state.style.cssText = 'display:block;font-size:13px;margin-top:4px';
      row.append(state);
      list.appendChild(row);
      actions.push({ file, link, state });
    }
    for (const name of failures) {
      const item = doc.createElement('li');
      item.textContent = name + ' — could not unlock. Retry from Page links.';
      item.style.cssText = 'padding:12px 6px;overflow-wrap:anywhere';
      list.appendChild(item);
    }
    doc.body.style.cssText = 'color-scheme:light dark;font:16px system-ui;max-width:680px;margin:32px auto;padding:24px;color:CanvasText;background:Canvas';
    const start = doc.createElement('button');
    start.type = 'button';
    start.style.cssText = 'padding:11px 16px;border:0;border-radius:10px;font:600 15px system-ui;background:#1461cc;color:white;cursor:pointer';
    start.textContent = 'Download all locally';
    start.hidden = !files.length;
    doc.body.replaceChildren(heading, status, start, list);
    return { doc, actions, start, status };
  }

  // Safari can close a script-opened about:blank tab as soon as its first
  // attachment starts. Commit a real document before dispatching any frames.
  // Keep credentials and unlocked links out of the blob.
  async function prepareResultsDocument(popup) {
    const html = '<!doctype html><meta charset="utf-8"><title>Real-Debrid downloads</title><body>Preparing downloads…';
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    try {
      popup.location.replace(url);
      for (let i = 0; i < 100; i++) {
        if (popup.closed) throw new RequestError('Download cancelled.');
        if (popup.document.URL === url && popup.document.body) return;
        await delay(50);
      }
      throw new RequestError('The results tab did not load.');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function showMultipleDownloads(popup, files, {
    auto = false, sent = new Set(), failures = [], identity = currentOAuthGeneration(), valid
  } = {}) {
    const access = accessGeneration;
    if (files.length > 1 && typeof URL.createObjectURL === 'function') await prepareResultsDocument(popup);
    assertCurrentOAuthOperation(identity);
    if (!pageAllowed(access) || popup.closed || !valid()) throw new RequestError('Download cancelled or link changed.');
    const view = downloadPage(popup, files, files.length + ' unlocked ' + (files.length === 1 ? 'file' : 'files'), failures);
    const { doc, actions, start, status } = view;
    for (const { link } of actions) {
      link.addEventListener('click', event => {
        if (!pageAllowed(access)) event.preventDefault();
      });
    }
    let running = false;
    let cancelled = false;
    const run = async () => {
      if (running) {
        cancelled = true;
        return;
      }
      running = true;
      cancelled = false;
      start.textContent = 'Stop remaining requests';
      for (const { file, state } of actions) {
        if (popup.closed || cancelled || identity !== currentOAuthGeneration()) break;
        if (state.textContent) continue;
        // The source page can change during the delay or before a manual start.
        const allowed = pageAllowed(access);
        if (!allowed || !valid()) {
          running = false;
          start.hidden = true;
          for (const action of actions) {
            if (!sent.has(action.file.url)) action.link.removeAttribute('href');
          }
          status.textContent = allowed
            ? 'A source link changed. Remaining requests stopped. Review Page links before continuing.'
            : 'Page settings changed. Remaining requests stopped.';
          return;
        }
        // A separate frame keeps the results tab and manual links available even
        // when the browser declines a download or a host returns a preview.
        const frame = doc.createElement('iframe');
        frame.hidden = true;
        frame.referrerPolicy = 'no-referrer';
        frame.setAttribute('sandbox', 'allow-downloads');
        frame.title = 'Local download ' + (sent.size + 1);
        frame.src = file.url;
        doc.body.appendChild(frame);
        sent.add(file.url);
        state.textContent = 'Requested in browser';
        status.textContent = 'Requesting ' + sent.size + ' of ' + files.length + '…';
        if (sent.size < files.length) await delay(650);
      }
      running = false;
      start.hidden = true;
      status.textContent = (sent.size === files.length ? 'Requests sent.' : 'Requests stopped. Return to Page links to continue.') +
        ' Check your browser’s Downloads. If a file was blocked, use its link below.';
    };
    start.addEventListener('click', event => {
      if (event.isTrusted !== false) void run().catch(() => {
        status.textContent = 'Use the individual file links below to continue.';
      });
    });
    if (auto && files.length) return run();
    else status.textContent = files.length ? 'Download all files or choose an individual file.' : 'No files were unlocked.';
  }

  function localState(group) {
    if (group.rd === 'unlocking') return group.rd;
    const shared = recent.get(group.localKey)?.state;
    return shared === 'sending' ? 'unlocking' : shared === 'accepted' ? 'requested' : shared || group.rd;
  }

  function eligible(group, local) {
    return local ? !['unlocking', 'requested', 'unknown', 'unlocked'].includes(localState(group)) : readyToSend(group);
  }

  function claimKey(group, local) {
    return local ? group.localKey : group.key;
  }

  function sameResult(entry, reviewed) {
    return entry.state !== 'sending' && entry.state === reviewed?.state && entry.owner === reviewed.owner;
  }

  async function reserve(batch, local, claim, reviewed) {
    if (!canShare) return true;
    await Promise.all(batch.map(g => g.ready));
    const entries = batch.map(group => ({ key: claimKey(group, local) })).filter(entry => entry.key);
    if (!entries.length) return true;
    const previous = readRecent();
    // Only repeat the specific results the user reviewed, never a newer or active claim.
    if (entries.some(({ key }) => previous.has(key) && !sameResult(previous.get(key), reviewed?.get(key)))) {
      syncRecent();
      return false;
    }
    Object.assign(claim, { entries, previous, owner: operationId() });
    writeRecent(entries, claim.owner, 'sending');
    await delay(100);
    const check = readRecent();
    return entries.every(({ key }) => check.get(key)?.owner === claim.owner && check.get(key)?.state === 'sending');
  }

  function finishClaim(claim, result, groups = null) {
    if (!claim.entries) return;
    const entries = groups ? groups.map(g => ({ key: g.localKey })) : claim.entries;
    if (!entries.length) return;
    try {
      writeRecent(entries, claim.owner, result, claim.previous);
    } catch {
      notify('Could not share the latest status with other tabs.', undefined, true);
    }
  }

  // A local batch may spend several request timeouts unlocking files in sequence.
  // Renew only reservations we still own. A closed tab stops renewing automatically.
  function keepBatchActive(claim) {
    return window.setInterval(() => {
      try {
        const values = readRecent();
        const now = Date.now();
        let changed = false;
        for (const { key } of claim.entries) {
          const entry = values.get(key);
          if (entry?.owner !== claim.owner || entry.state !== 'sending') continue;
          entry.busyUntil = now + BUSY_MS;
          entry.until = now + RECENT_MS;
          changed = true;
        }
        if (changed) GM_setValue(LEDGER_KEY, [...values.values()]);
      } catch {
        notify('Could not refresh duplicate protection in other tabs.', undefined, true);
      }
    }, BUSY_MS / 2);
  }

  async function openResults(group) {
    const popup = window.open('', '_blank');
    if (!popup) return notify('Allow popups and try opening the results again.', undefined, true);
    preparePopup(popup);
    try {
      await showMultipleDownloads(popup, group.files, { identity: group.identity, valid: () => present(group) });
    } catch {
      popup.close();
      notify('The browser blocked the file list. Try reopening it from this link.', undefined, true);
    }
  }

  // A stopped Download Again restores the previous claim. Only that exact
  // result can be resumed, never a newer request made in another tab.
  function canResume(group) {
    const entry = recent.get(group.localKey);
    return group.rd === 'paused' && group.files && group.identity === currentOAuthGeneration() &&
      (!entry || sameResult(entry, group.pausedPrevious));
  }

  async function downloadLocally(batch, { single = null, hidden = new Set(), reviewed = null, resume = false } = {}) {
    const access = accessGeneration;
    if (!pageAllowed(access)) return;
    const matches = g => single ? currentPair(single) : present(g, hidden.has(g.url));
    if (!batch.length || batch.some(g => !matches(g) || localState(g) === 'unlocking')) {
      return notify('A link changed or is already being unlocked. Review the list.');
    }
    const first = batch[0];
    if (resume) {
      if (!batch.every(canResume)) return notify('The paused downloads changed. Review the list.');
      reviewed = new Map(batch.map(g => [g.localKey, g.pausedPrevious]));
    }
    if (single && first.files && first.identity === currentOAuthGeneration()) return openResults(first);
    if (single && !eligible(first, true)) {
      reviewed = recent;
      if (!window.confirm('This file was already requested or delivery is uncertain. Download again?')) return;
    }
    if (!reviewed && batch.some(g => !eligible(g, true))) return notify('Review the updated local selection.');
    if (!pageAllowed(access)) return;
    const popup = window.open('', '_blank');
    if (!popup) return notify('Allow popups on this site to download the files.', undefined, true);
    preparePopup(popup);
    const files = new Map();
    const failures = [];
    const completed = new Map();
    const failed = [];
    const previousState = new Map(batch.map(group => [group, group.rd]));
    const startedAs = currentOAuthGeneration();
    const claim = {};
    let renewal;
    let identity;
    const sent = new Set();
    const requested = new Set();
    let error;
    for (const g of batch) {
      g.rd = 'unlocking';
      updateGroup(g, false);
    }
    refreshPanel();
    try {
      if (canShare && !await reserve(batch, true, claim, reviewed)) {
        throw new RequestError('Already requested in a different tab.');
      }
      if (claim.entries && batch.length > 1) renewal = keepBatchActive(claim);
      assertCurrentOAuthOperation(startedAs);
      for (const [i, group] of batch.entries()) {
        if (!pageAllowed(access) || popup.closed || !matches(group)) throw new RequestError('Download cancelled or link changed.');
        if (batch.length > 1) preparePopup(popup, 'Unlocking file ' + (i + 1) + ' of ' + batch.length + '…');
        try {
          const reuse = (resume || !reviewed) && previousState.get(group) === 'paused';
          const resolved = await resolveFiles(group, popup, identity, reuse);
          identity = resolved.generation;
          if (!pageAllowed(access) || !matches(group) || popup.closed) throw new RequestError('Download cancelled or link changed.');
          group.files = resolved.files;
          group.identity = identity;
          completed.set(group, resolved.files);
          for (const file of resolved.files) files.set(file.url, file);
        } catch (reason) {
          if (single || popup.closed || /cancelled|account changed/i.test(reason.message) ||
              reason.status === 429 || !readOAuthSession().accessToken) throw reason;
          failures.push(describeLink(group));
          failed.push(group);
        }
      }
      if (identity !== undefined) assertCurrentOAuthOperation(identity);
      const valid = () => [...completed.keys()].every(matches);
      if (!pageAllowed(access) || popup.closed || !valid()) throw new RequestError('Download cancelled or link changed.');
      if (single && files.size === 1) {
        popup.location.href = [...files.keys()][0];
        first.files = null;
        requested.add(first);
      } else {
        await showMultipleDownloads(popup, [...files.values()], {
          auto: !single, sent, failures, identity, valid
        });
      }
      if (failures.length) notify(failures.length + ' could not be unlocked. Retry them from History.', undefined, true);
    } catch (reason) {
      error = reason;
      try { popup.close(); } catch { /* Nothing to close. */ }
      notify('Real-Debrid could not unlock this link.\n\n' + reason.message,
        completed.size ? 'Download interrupted. Return to Page links to continue.' :
          /cancelled|another|different tab/i.test(reason.message) ? 'Download cancelled or already requested.' :
            'Real-Debrid could not unlock this link. Check the connection or retry.', true);
    } finally {
      if (renewal !== undefined) window.clearInterval(renewal);
      const rejected = new Set(failed);
      const generation = currentOAuthGeneration();
      let paused = 0;
      for (const group of batch) {
        const previous = previousState.get(group);
        const resolved = completed.get(group);
        if (resolved) {
          group.rd = 'unlocked';
          const remaining = resolved.filter(file => !sent.has(file.url));
          if (!remaining.length) requested.add(group);
          if (group.identity !== generation || (!single && !group.files)) {
            group.files = null;
            group.rd = '';
          } else if (!single && remaining.length) {
            group.files = remaining;
            group.rd = 'paused';
            group.pausedPrevious = claim.previous?.get(group.localKey);
            paused++;
          }
        } else if ((reviewed && previous) || previous === 'paused') group.rd = previous;
        else group.rd = rejected.has(group) || error ? 'failed' : previous;
        record(group, 'RD');
      }
      finishClaim(claim, 'accepted', [...requested]);
      finishClaim(claim, 'release', batch.filter(g => !requested.has(g)));
      if (paused) notify('Batch paused. Continue the remaining downloads from Page links.');
      for (const group of batch) {
        updateGroup(group, false);
        releaseGroup(group);
      }
      refreshPanel();
    }
  }

  // Page nodes and userscript wrappers need not share this realm's DOM constructors.
  function isElementNode(node) {
    return Boolean(node && node.nodeType === 1
      && typeof node.matches === 'function'
      && typeof node.querySelectorAll === 'function'
      && typeof node.contains === 'function');
  }

  function isAnchorNode(node) {
    return isElementNode(node)
      && typeof node.tagName === 'string' && node.tagName.toLowerCase() === 'a'
      && typeof node.href === 'string'
      && typeof node.hasAttribute === 'function'
      && typeof node.after === 'function';
  }

  const pairSelector = '[data-rd-jd-owner="' + instance + '"]';
  const rdLabels = {
    requested: ['✓ Requested', 'Local download requested. Download again'],
    unknown: ['Check downloads', 'Check local downloads before trying again'],
    unlocking: ['Unlocking…', 'Unlocking with Real-Debrid'],
    unlocked: ['✓ Unlocked', 'Download again with Real-Debrid'],
    failed: ['Retry RD', 'Retry Real-Debrid unlock'],
    files: ['Files', 'Reopen unlocked files']
  };
  const jdLabels = {
    sending: ['Sending…', 'Sending to JDownloader'],
    accepted: ['✓ Accepted', 'Accepted by JDownloader. Send again'],
    failed: ['Retry JD', 'Retry rejected JDownloader request'],
    unknown: ['Check JD', 'Delivery unknown. Check JDownloader before resending']
  };

  const glyphs = {
    RD: 'M12 3v12m-5-5 5 5 5-5M4 16v2a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-2',
    JD: 'M4 4h16v12H4zM8 20h8m-4-4v4M12 7v6m-3-3 3 3 3-3',
    audio: 'M9 17V5l11-2v12M9 17a3 3 0 1 1-3-3h3m11 1a3 3 0 1 1-3-3h3M9 9l11-2',
    file: 'M5 3h10l4 4v14H5zM14 3v6h5M8 13h8m-8 4h6',
    archive: 'M6 3h9l4 4v14H5V3h1m5 0v3m0 3v2m0 3v3h2v-3h-2',
    failed: 'M3 10a9 9 0 1 1 2 8M3 4v6h6',
    unknown: 'M12 8v5m0 4v.1M12 2 1 21h22Z',
    busy: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2'
  };

  function icon(name, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const path = document.createElementNS(ns, 'path');
    for (const [key, value] of Object.entries({
      width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none',
      stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'
    })) svg.setAttribute(key, value);
    path.setAttribute('d', glyphs[name]);
    svg.append(path);
    return svg;
  }

  function labelButton(button, action, group, compact) {
    const rd = action === 'RD';
    const state = rd ? (group.files && group.rd !== 'unlocking' ? 'files' : localState(group)) : jdState(group);
    const [text, label] = (rd ? rdLabels : jdLabels)[state] ||
      [compact ? action : rd ? 'Download' : 'Send to JD', rd ? 'Download locally with Real-Debrid' : 'Send to JDownloader'];
    if (button.textContent === text && button.dataset.status === state) return;
    button.textContent = text;
    if (panel && !compact && !text.startsWith('✓')) {
      const glyph = state === 'sending' || state === 'unlocking' ? 'busy' : glyphs[state] ? state : action;
      button.prepend(icon(glyph, 15));
    }
    button.dataset.status = state;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.disabled = state === 'sending' || state === 'unlocking';
    button.setAttribute('aria-busy', String(button.disabled));
  }

  function renderPair(pair) {
    pair.container.hidden = suspended || display === 'hidden';
    labelButton(pair.rd, 'RD', pair.group, display === 'compact');
    labelButton(pair.jd, 'JD', pair.group, display === 'compact');
  }

  function updateGroup(group, refresh = true) {
    group.pairs.forEach(renderPair);
    if (refresh) refreshPanel();
  }

  function handleClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.isTrusted === false || !pageAllowed()) return;
    const button = event.currentTarget;
    const pair = controlsByButton.get(button);
    if (!pair || button.disabled) return;
    if (!currentPair(pair) || button.parentNode !== pair.container) {
      processLink(pair.link);
      notify('This link changed. Check its destination and click again.');
      return;
    }
    if (button === pair.rd) void downloadLocally([pair.group], { single: pair });
    else void sendGroups([pair.group], { single: pair });
  }

  function actionButton(pair) {
    const button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('click', handleClick);
    controlsByButton.set(button, pair);
    return button;
  }

  function processLink(link) {
    if (suspended || !isAnchorNode(link)) return;
    const url = currentTarget(link);
    const existing = injectedControls.get(link);
    if (existing && existing.url === url && existing.container.children[0] === existing.rd &&
        existing.container.children[1] === existing.jd) {
      if (link.nextSibling !== existing.container) link.after(existing.container);
      return;
    }
    if (existing) {
      owners.delete(existing.container);
      existing.container.remove();
      injectedControls.delete(link);
      existing.group.pairs.delete(existing);
      releaseGroup(existing.group);
    }
    if (!url) return;
    const container = document.createElement('span');
    container.dataset.rdJdControls = 'true';
    container.dataset.rdJdOwner = instance;
    const group = groupFor(url);
    const pair = { container, link, url, group };
    pair.rd = actionButton(pair);
    pair.jd = actionButton(pair);
    group.pairs.add(pair);
    injectedControls.set(link, pair);
    owners.set(container, pair);
    renderPair(pair);
    container.append(pair.rd, pair.jd);
    link.after(container);
  }

  function processRoot(root, links) {
    if (root.matches('a[href]')) links.add(root);
    for (const node of root.querySelectorAll('a[href], ' + pairSelector)) {
      if (node.matches('a[href]')) links.add(node);
      else if (!owners.has(node)) node.remove();
    }
  }

  function flushPendingRoots() {
    processTimer = null;
    const links = new Set(pendingRemovedLinks);
    pendingRemovedLinks.clear();
    for (const root of pendingRoots) {
      if (!root.isConnected) continue;
      let parent = root.parentNode;
      while (parent && !pendingRoots.has(parent)) parent = parent.parentNode;
      if (!parent) processRoot(root, links);
    }
    pendingRoots.clear();
    links.forEach(processLink);
    if (links.size || lastPage !== location.href) refreshPanel();
  }

  function scheduleFlush() {
    if (processTimer === null) processTimer = window.setTimeout(flushPendingRoots, 150);
  }

  function scheduleRoot(root) {
    if (!isElementNode(root)) return;
    if (root.matches('[data-rd-jd-controls]')) {
      if (root.dataset.rdJdOwner === instance && !owners.has(root)) root.remove();
      return;
    }
    pendingRoots.add(root);
    scheduleFlush();
  }

  function scheduleRemovedRoot(root) {
    if (!isElementNode(root)) return;
    if (root.matches('[data-rd-jd-controls]')) {
      const pair = owners.get(root);
      if (pair && !root.isConnected && pair.link.isConnected) {
        // Repair isolated removals, but stop if the site repeatedly rejects the toolbar.
        if (pair.repaired && Date.now() - pair.repaired < 2000) return;
        pair.repaired = Date.now();
        pendingRemovedLinks.add(pair.link);
        scheduleFlush();
      }
      return;
    }
    const collect = link => {
      if (injectedControls.has(link)) pendingRemovedLinks.add(link);
    };
    collect(root);
    root.querySelectorAll('a').forEach(collect);
    if (pendingRemovedLinks.size) scheduleFlush();
  }

  function startObserver() {
    observer ??= new MutationObserver(mutations => {
      let changed = false;
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          processLink(mutation.target);
          changed = true;
          continue;
        }
        if (owners.has(mutation.target)) continue;
        mutation.addedNodes.forEach(scheduleRoot);
        mutation.removedNodes.forEach(scheduleRemovedRoot);
      }
      if (changed) refreshPanel();
    });
    observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['href']
    });
  }

  function rescanAllLinks() {
    if (suspended) return;
    document.querySelectorAll('a[href]').forEach(processLink);
    refreshPanel();
  }


  function installStyles() {
    const style = document.createElement('style');
    style.textContent = `
      ${pairSelector} {
        all:initial;display:inline-flex;vertical-align:middle;gap:0;margin-inline:6px 2px;
        border-radius:9px;isolation:isolate;color-scheme:light dark
      }
      ${pairSelector}[hidden]{display:none!important}
      ${pairSelector} > button {
        all:initial;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;
        background:light-dark(#fff,#22262e);border:1px solid light-dark(#cfd6e0,#525967);
        gap:5px;min-height:29px;padding:4px 9px;font:600 12px/1.2 system-ui,sans-serif;
        color:light-dark(#1556aa,#a5ccff);border-radius:8px 0 0 8px;cursor:pointer;white-space:nowrap
      }
      ${pairSelector} > button > svg{display:block;flex:none;position:static;width:15px;height:15px;pointer-events:none}
      ${pairSelector} > button:first-child{background:light-dark(#eff5ff,#263952)}
      ${pairSelector} > button+button{border-radius:0 8px 8px 0;margin-left:-1px;color:light-dark(#006654,#80e2c8)}
      ${pairSelector} > button:is([data-status=accepted],[data-status=unlocked],[data-status=files]){
        color:light-dark(#006048,#88edcf);background:light-dark(#e7faf3,#123b34)}
      ${pairSelector} > button:is([data-status=failed],[data-status=unknown]){
        color:light-dark(#943c0a,#ffd094);background:light-dark(#fff4e6,#512f16)}
      ${pairSelector} > button:hover{border-color:currentColor;z-index:1}
      ${pairSelector} > button:focus-visible{outline:3px solid #498fed;outline-offset:2px;z-index:2}
      ${pairSelector} > button:disabled{cursor:wait;opacity:.78}
      @media(pointer:coarse){${pairSelector} > button{min-height:44px;min-width:44px}}
    `;
    document.head.append(style);
  }

  const panelCSS = `
    :host{all:initial;color-scheme:light dark;
      --surface:light-dark(#fff,#1c1e22);--soft:light-dark(#f5f6f8,#272a30);
      --ink:light-dark(#17212e,#f0f3f7);--dim:light-dark(#586375,#b6c0cf);
      --edge:light-dark(#dee4eb,#393e46);--blue:light-dark(#1755af,#a3cbff);
      --green:light-dark(#006456,#75dcca);--warn:light-dark(#964300,#ffc17f);
      --shadow:0 10px 42px #091b3630}
    *{box-sizing:border-box}
    :host([hidden]),[hidden]{display:none!important}
    dialog,.dock,.notice{font:14px/1.4 system-ui,sans-serif;color:var(--ink);background:var(--surface);
      border:1px solid var(--edge);border-radius:18px;box-shadow:var(--shadow)}
    dialog{padding:0;width:min(620px,96vw);max-height:88dvh;max-width:none;margin:auto;overflow:hidden}
    dialog[open]{display:flex;flex-direction:column}
    dialog::backdrop{background:#07132166;backdrop-filter:blur(3px)}
    button,select{cursor:pointer;font:550 13px/1.2 system-ui,sans-serif;border:1px solid var(--edge);border-radius:9px;
      background:var(--surface);color:var(--ink);padding:8px 11px;min-height:34px}
    button:disabled{opacity:.54;cursor:default}
    button:hover:enabled{color:var(--blue);border-color:currentColor}
    :focus-visible{outline:3px solid #498fed;outline-offset:2px}
    .dock,.notice{position:fixed;z-index:2147483646;right:16px;bottom:18px}
    .dock{padding:10px 16px;background:var(--ink);color:var(--surface);font-weight:600;border:0;border-radius:22px}
    .dock:hover:enabled,.primary:hover:enabled{background:var(--green);color:var(--surface)}
    .notice{max-width:min(420px,90vw);bottom:76px;padding:14px 18px}
    header,footer,.bar,.row,.actions,nav,label{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    header,footer,.bar,.row{justify-content:space-between;padding:14px 18px}
    header{padding-bottom:12px}
    h2,h3,p{margin:0}
    h2{font-size:19px;font-weight:660;letter-spacing:-.5px}
    .brand{display:flex;gap:12px;align-items:center}
    .mark{display:grid;place-items:center;background:var(--ink);color:var(--surface);border-radius:12px;width:40px;height:40px}
    .sub,.state,small{color:var(--dim);font-size:12px;line-height:1.6}
    .ok{color:var(--green)}.warn{color:var(--warn)}
    .state{font-weight:560}
    nav{padding:3px;gap:2px;background:var(--soft);border-radius:11px;margin:0 18px 14px}
    nav button{background:none;border:0;flex:1;color:var(--dim);padding:7px 8px}
    nav button[aria-pressed=true]{box-shadow:0 1px 4px #0002;background:var(--surface);color:var(--ink)}
    .row,footer,.bar{border-top:1px solid var(--edge)}
    section{overflow:auto;overscroll-behavior:contain}
    footer,.bar{background:var(--soft)}
    footer small{flex:1 1 170px}
    .row .meta{flex:1 1 135px;overflow-wrap:anywhere;min-width:0}
    .meta>.sub{display:block}
    .title{font-weight:600;letter-spacing:-.15px;display:block;unicode-bidi:plaintext}
    .actions{gap:0;margin-left:auto}
    .actions button{display:inline-flex;align-items:center;gap:6px}
    .file{display:grid;place-items:center;width:36px;height:36px;background:light-dark(#eaf1fd,#263952);
      border-radius:10px;color:var(--blue)}
    .file.archive{background:light-dark(#fff1db,#462d16);color:var(--warn)}
    .actions button:first-child{color:var(--blue);background:light-dark(#eff5ff,#263952);border-radius:9px 0 0 9px}
    .actions button+button{color:var(--green);border-radius:0 9px 9px 0;margin-left:-1px}
    .actions button:focus-visible{z-index:1}
    .actions button:is([data-status=failed],[data-status=unknown]){color:var(--warn)}
    .primary{background:var(--ink);color:var(--surface);padding:10px 15px;border:0}
    input{margin:0;accent-color:var(--green);width:17px;height:17px}
    label{cursor:pointer;font-size:13px}
    .bar{font-size:12px;padding-block:10px}
    .bundles{padding:12px 18px;display:grid;gap:8px;border-top:1px solid var(--edge)}
    .bundle{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;
      padding:12px;gap:10px;background:var(--soft);border-radius:12px}
    .bundle.picked{background:light-dark(#e7faf3,#123b34);box-shadow:inset 0 0 0 1px var(--green)}
    .bundle .meta{flex:1 1 180px;overflow-wrap:anywhere}
    .bundle-actions{display:flex;gap:7px;flex-wrap:wrap;margin-left:auto}
    .bundle button{padding:8px 11px;width:auto}
    .destination{justify-content:space-between;padding:0 18px 12px;color:var(--dim)}
    .destination select{font-weight:600;color:var(--blue)}
    .blank{padding:28px 18px;color:var(--dim);text-align:center}
    .inline{margin:0;padding:12px 18px;background:var(--soft);font-size:13px}
    @media(max-width:470px){nav{margin-inline:10px}nav button{font-size:12px;padding-inline:4px;flex:auto}.file{display:none}
      .row,footer,header,.bar{padding:12px}.primary{width:100%}}
    @media(pointer:coarse){button,label,select{min-height:44px;min-width:44px}}
  `;

  function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function command(text, callback, className = '') {
    const button = element('button', className, text);
    button.type = 'button';
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (event.isTrusted !== false && pageAllowed()) callback();
    });
    return button;
  }

  function notify(detail, summary = detail, error = false) {
    if (suspended) return;
    if (!panel) return window.alert(detail);
    const node = panel.dialog.open ? panel.inline : panel.notice;
    node.textContent = summary;
    node.hidden = false;
    node.setAttribute('role', error ? 'alert' : 'status');
    node.classList.toggle('warn', error);
    window.clearTimeout(node.timer);
    node.timer = window.setTimeout(() => { node.hidden = true; }, error ? 9000 : 4500);
  }

  function describeLink(group) {
    const anchor = [...group.pairs].find(currentPair)?.link;
    const url = new URL(group.url);
    let name = anchor?.textContent?.trim().replace(/\s+/g, ' ');
    if (!name || /^https?:/i.test(name)) {
      name = url.pathname.split('/').filter(Boolean).pop() || url.hostname;
      try { name = decodeURIComponent(name); } catch { /* Display original path component. */ }
    }
    return name.replace(/\.html?$/i, '').slice(0, 160);
  }

  function metadata(title, detail) {
    const wrap = element('div', 'meta');
    wrap.append(element('span', 'title', title), element('span', 'sub', detail));
    return wrap;
  }

  function setMode(mode) {
    display = mode;
    for (const group of groups.values()) group.pairs.forEach(renderPair);
    refreshPanel();
  }

  function checkBox(label, checked, change) {
    const box = element('input');
    box.type = 'checkbox';
    box.checked = checked;
    box.setAttribute('aria-label', label);
    box.addEventListener('change', () => change(box.checked));
    return box;
  }

  function preferences(body) {
    const site = element('label', 'row');
    const select = element('select');
    for (const [value, label] of [['full', 'Full labels'], ['compact', 'Compact RD / JD'], ['hidden', 'Hide on page']]) {
      const option = element('option', '', label);
      option.value = value;
      select.append(option);
    }
    select.value = display;
    select.addEventListener('change', () => {
      GM_setValue(siteKey, select.value);
      setMode(select.value);
    });
    site.append(metadata('Buttons on this site', pageHostname), select);
    body.append(site);
    const row = (name, info, action) => {
      const line = element('div', 'row');
      line.append(metadata(name, info));
      if (action) line.append(action);
      body.append(line);
      return line.firstChild;
    };
    panel.connect = command('Connect', startConnection, 'primary');
    row('Real-Debrid', describeOAuthStatus(), panel.connect);
    row('JDownloader', panel.jdReport || 'Not tested this visit', command('Test connection', async () => {
      if (panel.testing) return;
      if (loader?.canSendToJD?.() === false) return notify('JDownloader settings changed. Reload before testing.');
      panel.testing = true;
      panel.jdReport = 'Checking…';
      refreshPanel();
      try {
        await checkEndpoint();
        panel.jdReport = 'Interface reachable · ' + new Date().toLocaleTimeString();
      } catch {
        panel.jdReport = 'Check failed. Verify the server and loader settings.';
      } finally {
        panel.testing = false;
        refreshPanel();
      }
    }));
    row('Supported hosts', describeHostCache(), command('Refresh', refreshHosts));
    const status = loader?.getStatus?.();
    const updates = row('Shared core · Active version ' + CORE_VERSION,
      (typeof GM_addValueChangeListener === 'function' ? 'Live host sync on' : 'Live sync unavailable. Update your loader.') +
      (canShare ? ' · Temporary duplicate checks on' : ' · Duplicate checks in this tab only'));
    const detail = text => updates.append(element('span', 'sub', text));
    if (status) {
      const pending = status.available && status.available !== CORE_VERSION;
      detail('Available version ' + (status.available || 'unknown') + (pending ? ' · Reload to use it' : ''));
      detail('Last successful check ' + (status.lastSuccess ? new Date(status.lastSuccess).toLocaleString() : 'pending'));
      if (status.failedVersion) detail('Rolled back after ' + status.failedVersion + ' failed to start.');
    } else {
      detail('Update your local loader to 1.2.0 or later to see available updates and check times.');
    }
    row('Keyboard shortcuts', 'Option/Alt + Shift + J opens page links. Option/Alt + Shift + S opens selection. Esc closes.');
  }

  function historyEntry(group, local) {
    const action = local ? 'RD' : 'JD';
    const key = claimKey(group, local);
    const result = local ? localState(group) : jdState(group);
    return { group, action, key, result, time: activity.get(action + group.url)?.time,
      busy: result === 'unlocking' || result === 'sending', shared: recent.get(key) };
  }

  function resetHistory(entries, all) {
    const scope = all ? 'Clear History for this page across both destinations?' : resetLabel(entries[0]) + '?';
    const caution = entries.some(entry => entry.result === 'unknown')
      ? 'Some requests have an uncertain outcome. Check for duplicates before retrying.\n\n' : '';
    if (!window.confirm(caution + scope + '\n\nThis removes saved results on this page and shared duplicate protection ' +
        'for these links. Active requests and downloaded files are kept.')) return;

    // Re-read after confirmation so a different tab's new request cannot be erased.
    if (!pageAllowed()) return;
    try {
      const current = canShare ? readRecent() : new Map();
      const before = current.size;
      for (const entry of entries) {
        const latest = current.get(entry.key);
        if (lastPage !== location.href || historyEntry(entry.group, entry.action === 'RD').busy ||
            (latest && !sameResult(latest, entry.shared))) {
          syncRecent();
          return notify('A request changed. Review History and try again.');
        }
        current.delete(entry.key);
      }
      if (current.size !== before) GM_setValue(LEDGER_KEY, [...current.values()]);
    } catch {
      return notify('Could not reset duplicate protection. Please try again.', undefined, true);
    }
    for (const { group, action } of entries) {
      activity.delete(action + group.url);
      if (action === 'RD') {
        group.files = null;
        group.identity = undefined;
        group.rd = '';
      } else group.jd = '';
      if (panel.local === (action === 'RD')) {
        panel.chosen.delete(group.url);
        panel.hidden.delete(group.url);
      }
      updateGroup(group, false);
      releaseGroup(group);
    }
    if (canShare) syncRecent();
    else refreshPanel();
    notify(all ? 'History cleared for this page.' : 'Reset complete. You can select this link again.');
  }

  function resetLabel({ group, action }) {
    return 'Reset ' + (action === 'RD' ? 'local download' : 'JDownloader') +
      ' for ' + describeLink(group) + ' on ' + new URL(group.url).hostname;
  }

  function resetButton(entry) {
    const button = command('Reset', () => resetHistory([entry], false));
    button.setAttribute('aria-label', resetLabel(entry));
    return button;
  }

  function historyView(body) {
    const entries = [...activity.values()].reverse().map(({ group, action }) => historyEntry(group, action === 'RD'))
      .filter(entry => entry.result);
    // The in-memory log may be empty after a reload, while these links are still protected.
    for (const group of pageLinks()) {
      for (const local of [true, false]) {
        const entry = historyEntry(group, local);
        if (entry.result && entry.time === undefined) entries.push(entry);
      }
    }
    const finished = entries.filter(entry => !entry.busy);
    const bar = element('div', 'bar');
    const clear = command('Clear History', () => resetHistory(finished, true));
    clear.disabled = !finished.length;
    bar.append(element('span', 'sub', 'This page · Local downloads and JDownloader'), clear);
    body.append(bar);
    if (!entries.length) body.append(element('p', 'blank', 'No activity on this page yet.'));
    for (const entry of entries) {
      const { group, action, result, time, busy } = entry;
      const row = element('div', 'row');
      const label = action === 'JD' ? 'JDownloader' : 'Real-Debrid';
      const name = describeLink(group);
      const when = time ? new Date(time).toLocaleTimeString() + ' · ' : '';
      row.append(metadata(name, when + new URL(group.url).hostname + ' · ' + label + ' · ' +
        (result === 'unknown' ? 'delivery unknown' : result)));
      if (!busy && present(group)) {
        if (action === 'JD' && result === 'failed' && readyToSend(group)) {
          row.append(command('Retry', () => sendGroups([group], { retry: true, hidden: new Set([group.url]) })));
        }
        if (action === 'RD' && (group.files || result === 'failed')) {
          row.append(command(group.files ? 'Files' : 'Retry', () => runFromPanel(group, 'RD')));
        }
      }
      if (!busy) row.append(resetButton(entry));
      body.append(row);
    }
  }

  function runFromPanel(group, action) {
    const pair = [...group.pairs].find(currentPair);
    if (!pair) return notify('This link changed. Review the page links again.');
    if (action === 'JD') void sendGroups([group], { single: pair });
    else void downloadLocally([group], { single: pair });
  }

  // A URL ending in ".rar.html" and an ordinary ".rar" can describe the same part.
  // Only the display/grouping key is decoded. Keep the submitted URL byte-for-byte.
  function archivePart(group, pathname) {
    const path = pathname.replace(/\/+$/, '');
    const start = path.lastIndexOf('/') + 1;
    let tail = path.slice(start);
    try { tail = decodeURIComponent(tail); } catch { /* Use the encoded name. */ }
    for (const candidate of [tail, describeLink(group)]) {
      const filename = candidate.replace(/\.html?$/i, '').trim();
      const part = /^(.+?)[._ -]+part[._ -]?(\d{1,6})\.(rar|zip|7z)$/i.exec(filename);
      const volume = /^(.+?)\.(zip|7z|rar)\.(\d{3,6})$/i.exec(filename);
      if (!part && !volume) continue;
      const stem = (part || volume)[1];
      const number = Number(part ? part[2] : volume[3]);
      if (!number) continue;
      const suffix = part ? 'part.' + part[3] : volume[2] + '.volume';
      return { stem, key: (stem + '.' + suffix).toLowerCase(), number, parent: path.slice(0, start) };
    }
    return null;
  }

  const PATH_WARNING = 'Parts use different folders or file IDs. Check that they belong to the same archive.';

  function pathCaution(bundles) {
    return bundles.some(b => b.mixedParents) ? PATH_WARNING + '\n\n' : '';
  }

  function organizeLinks(links, local = panel?.local) {
    const hosts = new Map();
    const mirrors = new Map();
    for (const group of links) {
      const { hostname, pathname } = new URL(group.url);
      const host = supportedHost(hostname) || hostname;
      if (!hosts.has(host)) hosts.set(host, new Map());
      const bundles = hosts.get(host);
      const part = archivePart(group, pathname);
      const key = part?.key || '';
      if (!bundles.has(key)) bundles.set(key, { host, name: part?.stem, key, parent: part?.parent, items: [] });
      const bundle = bundles.get(key);
      bundle.items.push({ group, part: part?.number });
      if (part) {
        // Hosts may use a different ID per file. Keep the bundle intact but require explicit selection.
        if (part.parent !== bundle.parent) bundle.mixedParents = true;
        if (!mirrors.has(key)) mirrors.set(key, { highest: 0, bundles: new Set() });
        const mirror = mirrors.get(key);
        mirror.highest = Math.max(mirror.highest, part.number);
        mirror.bundles.add(bundle);
      }
    }
    const bundles = Array.from(hosts.values()).flatMap(byName => [...byName.values()]);
    for (const bundle of bundles) {
      const { items, key } = bundle;
      if (key) {
        items.sort((a, b) => a.part - b.part);
        const { highest, bundles: copies } = mirrors.get(key);
        const numbers = new Set(items.map(item => item.part));
        bundle.mirrored = copies.size > 1;
        bundle.ambiguous = numbers.size !== items.length;
        const missing = [];
        for (let i = 1; i <= highest && missing.length < 5; i++) {
          if (!numbers.has(i)) missing.push(i);
        }
        bundle.warning = [
          missing.length ? 'Missing ' + missing.join(', ') + (highest - numbers.size > missing.length ? '…' : '') : '',
          bundle.ambiguous ? 'Repeated part numbers' : ''
        ].filter(Boolean).join(' · ');
      }
      bundle.links = items.map(item => item.group);
      bundle.available = bundle.links.filter(g => eligible(g, local) && present(g, false));
    }
    return bundles;
  }

  function defaultSelection() {
    const links = organizeLinks(pageLinks())
      .filter(b => !b.mirrored && !b.warning && !b.mixedParents)
      .flatMap(b => b.available);
    return new Map(links.map(group => [group.url, 'auto']));
  }

  function downloadAgain(bundle) {
    const { host, name, links } = bundle;
    const reviewed = recent;
    const uncertain = links.some(g => localState(g) === 'unknown');
    const caution = uncertain ? 'A previous request is uncertain. Check Downloads first.\n\n' : '';
    if (!window.confirm(pathCaution([bundle]) + caution + 'Download all ' + links.length + ' parts of ' + name +
        ' from ' + host + ' locally again?\n\nThis includes previously requested parts and may create duplicate files.')) return;
    const current = organizeLinks(pageLinks(), true).find(b => b.host === host && b.key === bundle.key);
    if (!current || current.warning || current.links.length !== links.length ||
        current.links.some((g, i) => g !== links[i] || !present(g, false))) {
      refreshPanel();
      return notify('Archive links changed. Review the parts and try again.');
    }
    void downloadLocally(links, { reviewed });
  }

  function renderBundles(body, bundles, selecting, selected) {
    const grouped = bundles.filter(b => b.key || (bundles.length > 1 && b.items.length > 1));
    if (!grouped.length) return;
    const overview = element('div', 'bundles');
    for (const bundle of grouped) {
      const { host, name, items, available, warning } = bundle;
      const local = panel.local;
      const line = element('div', 'bundle');
      const total = items.length;
      const label = total + (name ? total === 1 ? ' part' : ' parts' : total === 1 ? ' link' : ' links');
      const info = metadata(host + ' · ' + label, name || 'Other links');
      const warnings = [warning, bundle.mixedParents && PATH_WARNING].filter(Boolean);
      if (warnings.length) info.append(element('div', 'warn state', warnings.join(' · ')));
      const picked = selecting ? bundle.links.filter(group => selected.has(group)).length : 0;
      if (picked) {
        line.classList.add('picked');
        info.append(element('div', 'ok state', '✓ ' + picked + ' selected'));
      }
      const actions = element('div', 'bundle-actions');
      const choose = command('Select only', () => {
        panel.chosen = new Map(available.map(g => [g.url, 'manual']));
        panel.hidden.clear();
        panel.view = 'select';
        refreshPanel();
      });
      choose.disabled = !available.length;
      choose.setAttribute('aria-label', 'Select only ' + host + (name ? ' ' + name : ''));
      actions.append(choose);
      if (!warning) {
        const paused = local ? bundle.links.filter(g => canResume(g) && present(g, false)) : [];
        const resume = paused.length > 0;
        const batch = resume ? paused : available;
        const verb = resume ? 'Resume ' : local ? 'Download ' : 'Send ';
        const send = command(batch.length ? verb + batch.length : 'Skipped', () => {
          if (!window.confirm(pathCaution([bundle]) + verb + batch.length + ' visible, available links from ' + host +
            (name ? ' for ' + name : '') + (local ? ' locally via Real-Debrid?' : ' to JDownloader?'))) return;
          if (local) void downloadLocally(batch, { resume });
          else void sendGroups(batch);
        }, 'primary');
        send.disabled = !batch.length;
        send.setAttribute('aria-label', verb + batch.length + ' from ' + host + (name ? ' for ' + name : ''));
        actions.append(send);
        if (local && name && total > 1 && available.length < total &&
            bundle.links.every(g => present(g, false) && localState(g) !== 'unlocking')) {
          info.append(element('div', 'state', 'Download Again includes all ' + total + ' parts.'));
          const again = command('Download Again', () => downloadAgain(bundle));
          again.setAttribute('aria-label', 'Download Again · All ' + total + ' parts of ' + name + ' from ' + host);
          if (batch.length) actions.append(again);
          else actions.replaceChildren(again);
        }
      }
      line.append(info, actions);
      overview.append(line);
    }
    body.append(overview);
    if (selecting && grouped.some(b => b.mirrored)) panel.hint.textContent = 'Choose one mirror to avoid downloading the same parts twice.';
  }

  function linksView(body, input) {
    const bundles = organizeLinks(input);
    const links = bundles.flatMap(b => b.links);
    const parts = new Map(bundles.flatMap(b => b.items.map(item => [item.group, item.part])));
    const selecting = panel.view === 'select';
    const available = bundles.flatMap(b => b.available);
    // A page can add another part while the panel is open. Only revoke automatic picks.
    for (const bundle of bundles) {
      if (!bundle.mixedParents) continue;
      for (const { url } of bundle.links) {
        if (panel.chosen.get(url) === 'auto') panel.chosen.delete(url);
      }
    }
    const selected = new Set(links.filter(group => eligible(group, panel.local) && panel.chosen.has(group.url) &&
      (present(group, false) || panel.hidden.has(group.url))));
    if (selecting) {
      const bar = element('div', 'bar');
      const label = element('label');
      const count = available.filter(g => panel.chosen.has(g.url)).length;
      const box = checkBox('Select visible links', count > 0 && count === available.length, value => {
        for (const group of available) {
          if (value) panel.chosen.set(group.url, 'manual');
          else panel.chosen.delete(group.url);
        }
        refreshPanel();
      });
      box.indeterminate = count > 0 && count < available.length;
      box.disabled = !available.length;
      label.append(box, 'Select visible links');
      bar.append(label, element('span', 'sub', selected.size + ' selected'));
      body.append(bar);
      panel.submit.hidden = false;
      panel.submit.disabled = !selected.size;
      panel.submit.textContent = panel.local
        ? selected.size ? 'Download ' + selected.size + ' locally' : 'Download selected'
        : selected.size ? 'Send ' + selected.size + ' to JDownloader' : 'Send selected';
      panel.batch = [...selected];
      panel.hint.textContent = panel.local ? 'Files open in one Real-Debrid results tab.' : 'Accepted and uncertain sends are skipped.';
    }
    renderBundles(body, bundles, selecting, selected);
    if (!links.length) body.append(element('p', 'blank', 'No supported links on this page.'));
    for (const group of links) {
      const row = element('div', 'row');
      const title = describeLink(group);
      const hidden = !present(group, false);
      const detail = [new URL(group.url).hostname];
      if (parts.get(group)) detail.push('Part ' + parts.get(group));
      if (group.pairs.size > 1) detail.push(group.pairs.size + ' copies');
      if (hidden) detail.push('Hidden on page');
      const meta = metadata(title, detail.join(' · '));
      const jd = jdState(group);
      const rd = localState(group);
      const state = [rd ? 'Local · ' + rd : '', jd ? 'JD ' + (jd === 'unknown' ? 'delivery unknown' : jd) : ''].filter(Boolean).join(' · ');
      if (state && selecting) meta.append(element('div', 'state ' + (/failed|unknown/.test(state) ? 'warn' : 'ok'), state));
      if (selecting) {
        const label = element('label');
        const box = checkBox('Select ' + title, selected.has(group), value => {
          if (value) {
            panel.chosen.set(group.url, 'manual');
            if (hidden) panel.hidden.add(group.url);
          } else {
            panel.chosen.delete(group.url);
            panel.hidden.delete(group.url);
          }
          refreshPanel();
        });
        box.disabled = !eligible(group, panel.local);
        label.append(box);
        row.append(label, meta);
        if (box.disabled) {
          const entry = historyEntry(group, panel.local);
          if (!entry.busy) row.append(resetButton(entry));
        }
      } else {
        const actions = element('div', 'actions');
        for (const action of ['RD', 'JD']) {
          const button = command('', () => runFromPanel(group, action));
          labelButton(button, action, group, display === 'compact');
          button.setAttribute('aria-label', button.title + ' · ' + title);
          actions.append(button);
        }
        const type = /\.(?:wav|mp3|flac|aiff|m4a|ogg)$/i.test(title) ? 'audio' :
          /\.(?:rar|zip|7z|tar|gz)$/i.test(title) ? 'archive' : 'file';
        const tile = element('span', 'file ' + type);
        tile.append(icon(type, 20));
        row.append(tile, meta, actions);
      }
      body.append(row);
    }
  }

  function refreshPanel() {
    if (suspended || !panel) return;
    if (lastPage !== location.href) {
      lastPage = location.href;
      activity.clear();
      panel.chosen.clear();
      panel.hidden.clear();
      for (const group of groups.values()) {
        group.files = null;
        if (group.rd !== 'unlocking') group.rd = '';
        group.jd = '';
        releaseGroup(group);
        group.pairs.forEach(renderPair);
      }
    }
    const { dialog, body, dock, view, root } = panel;
    let count = 0;
    let copies = 0;
    for (const group of groups.values()) {
      if (group.pairs.size) count++;
      copies += group.pairs.size;
    }
    dock.hidden = !count || display === 'hidden' || dialog.open;
    const caption = count + (count === 1 ? ' link' : ' links');
    if (dock.textContent !== caption) dock.textContent = caption;
    if (!dialog.open) return;
    panel.summary.textContent = caption + (copies > count ? ' · ' + (copies - count) + ' repeated' : '');
    panel.tabs.forEach((button, key) => button.setAttribute('aria-pressed', String(view === key)));
    const controls = () => [...body.querySelectorAll('button,input,select')];
    const active = body.contains(root.activeElement) ? controls().indexOf(root.activeElement) : -1;
    const scroll = body.scrollTop;
    body.replaceChildren();
    panel.submit.hidden = true;
    panel.destination.hidden = !['select','quick'].includes(view);
    panel.target.value = panel.local ? 'local' : 'jd';
    panel.hint.textContent = panel.local ? 'Download uses Real-Debrid and your browser.' : 'Accepted means JDownloader received the request.';
    if (view === 'settings') {
      panel.hint.textContent = 'Settings apply to this browser profile.';
      preferences(body);
    } else if (view === 'history') {
      panel.hint.textContent = 'Reset makes a link available again. Downloads on disk are kept.';
      historyView(body);
    } else linksView(body, pageLinks());
    if (active >= 0) controls()[active]?.focus({ preventScroll: true });
    body.scrollTop = scroll;
  }

  function openPanel(view = 'quick') {
    if (!panel || !pageAllowed()) return;
    panel.view = view;
    if (view === 'select') {
      panel.chosen = defaultSelection();
      panel.hidden.clear();
    }
    panel.notice.hidden = true;
    panel.inline.hidden = true;
    if (!panel.dialog.open) {
      panel.returnTo = panel.root.activeElement || document.activeElement;
      panel.dialog.showModal();
    }
    panel.body.scrollTop = 0;
    refreshPanel();
    panel.tabs.get(view).focus();
  }

  function installPanel() {
    installStyles();
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = element('style', '', panelCSS);
    const dock = command('', () => openPanel(), 'dock');
    dock.hidden = true;
    dock.title = 'Review page links';
    const dialog = element('dialog');
    dialog.setAttribute('aria-label', 'Page links');
    const header = element('header');
    const brand = element('div', 'brand');
    const logo = element('span', 'mark');
    logo.append(icon('RD', 23));
    logo.setAttribute('aria-hidden', 'true');
    const title = element('div');
    const summary = element('p', 'sub');
    title.append(element('h2', '', 'Page links'), summary);
    brand.append(logo, title);
    const close = command('Close', () => dialog.close());
    header.append(brand, close);
    const nav = element('nav');
    const tabs = new Map();
    for (const [key, label] of [['quick', 'Quick actions'], ['select', 'Select links'], ['history', 'History'], ['settings', 'Settings']]) {
      const button = command(label, () => openPanel(key));
      tabs.set(key, button);
      nav.append(button);
    }
    const destination = element('label', 'destination', 'Batch destination');
    const target = element('select');
    for (const [value, text] of [['local', 'Local downloads'], ['jd', 'JDownloader']]) {
      const option = element('option', '', text);
      option.value = value;
      target.append(option);
    }
    target.addEventListener('change', () => {
      panel.local = target.value === 'local';
      if (panel.view === 'select') {
        // Preserve explicit host selection, even when some items become unavailable.
        for (const url of panel.chosen.keys()) {
          if (!groups.has(url) || !eligible(groups.get(url), panel.local)) panel.chosen.delete(url);
        }
      }
      refreshPanel();
    });
    destination.append(target);
    const body = element('section');
    const footer = element('footer');
    const hint = element('small');
    const submit = command('', () => {
      const batch = panel.batch;
      if (!batch.length) return;
      const selected = organizeLinks(batch);
      const mixed = selected.some(b => b.mirrored);
      const caution = pathCaution(selected) + (mixed ? 'Multiple hosts for the same archive are selected. ' : '');
      const hosts = [...new Set(selected.map(bundle => bundle.host))];
      const from = hosts.length === 1 ? ' from ' + hosts[0] : ' from ' + hosts.length + ' hosts';
      const local = panel.local;
      const action = local ? 'Download ' : 'Send ';
      const destination = local ? ' locally via Real-Debrid?' : ' to JDownloader?';
      if (!window.confirm(caution + action + batch.length + ' selected links' + from + destination)) return;
      const options = { hidden: new Set(panel.hidden) };
      if (local) void downloadLocally(batch, options);
      else void sendGroups(batch, options);
    }, 'primary');
    footer.append(hint, submit);
    const notice = element('div', 'notice');
    const inline = element('div', 'inline');
    for (const node of [notice, inline]) {
      node.setAttribute('aria-live', 'polite');
      node.hidden = true;
    }
    dialog.append(header, nav, destination, inline, body, footer);
    root.append(style, dock, dialog, notice);
    document.documentElement.append(host);
    panel = { root, dialog, dock, body, tabs, summary, submit, hint, notice, inline, destination, target, local: true,
      chosen: new Map(), hidden: new Set(), batch: [] };
    dialog.addEventListener('close', () => {
      body.replaceChildren();
      panel.batch = [];
      panel.chosen.clear();
      panel.hidden.clear();
      refreshPanel();
      panel.returnTo?.focus?.({ preventScroll: true });
    });
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.defaultPrevented || !event.altKey || !event.shiftKey ||
          event.metaKey || event.ctrlKey || event.repeat || event.target?.isContentEditable ||
          event.target?.matches?.('input,select,textarea,[role=textbox]')) return;
      if (!['KeyJ', 'KeyS'].includes(event.code) || !pageAllowed()) return;
      event.preventDefault();
      openPanel(event.code === 'KeyS' ? 'select' : 'quick');
    });
    window.addEventListener('pageshow', () => {
      setMode(readDisplay());
      syncRecent();
    });
    window.addEventListener('popstate', refreshPanel);
    window.addEventListener('hashchange', refreshPanel);
    loader?.onStatusChange?.(() => {
      if (dialog.open && panel.view === 'settings') refreshPanel();
    });
    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(STORAGE.oauthGeneration, () => {
        for (const group of groups.values()) {
          if (group.files && group.identity !== currentOAuthGeneration()) {
            group.files = null;
            group.rd = '';
            updateGroup(group, false);
          }
        }
        refreshPanel();
      });
      GM_addValueChangeListener(siteKey, (_k, _old, _new, remote) => { if (remote) setMode(readDisplay()); });
      if (canShare) GM_addValueChangeListener(LEDGER_KEY, (_k, _old, _new, remote) => { if (remote) syncRecent(); });
    }
    syncRecent(true);
  }

  function connectFromMenu() {
    if (!pageAllowed()) return;
    // Extension menu callbacks may lack the browser's user activation. The
    // trusted Connect click opens the tab synchronously, before any await.
    if (!panel) return startConnection();
    openPanel('settings');
    if (!panel.dialog.open) return;
    panel.connect.focus();
    notify('Choose Connect to open Real-Debrid authorization.');
  }

  async function startConnection() {
    if (!pageAllowed()) return;
    currentOAuthGeneration();
    if (oauthConnectionPromise) return notify('Real-Debrid authorization is already in progress.');
    let popup;
    try { popup = window.open('', '_blank'); } catch { /* Use the native prompt below. */ }
    if (popup) preparePopup(popup, 'Preparing Real-Debrid authorization…');
    try {
      const { generation } = await connectOAuth(popup);
      assertCurrentOAuthOperation(generation);
      notify('Real-Debrid OAuth was connected successfully.');
    } catch (error) {
      notify(`Real-Debrid could not be connected.\n\n${error.message}`, 'Connection cancelled or failed. Retry from Settings.', true);
    } finally {
      try { popup?.close(); } catch { /* Nothing to close. */ }
      refreshPanel();
    }
  }

  async function refreshHosts() {
    try {
      if (!await loadSupportedHosts(true)) return;
      notify('The supported-host list was refreshed.');
    } catch (error) {
      const fallback = supportedDomains.size ? '\nThe cached list is still in use.' : '';
      notify(`The supported-host list could not be refreshed.${fallback}\n\n${error.message}`, 'Host refresh failed.' + fallback, true);
    }
    refreshPanel();
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('Review page links', () => openPanel());
    GM_registerMenuCommand('Download selected links locally', () => {
      if (panel) panel.local = true;
      openPanel('select');
    });
    GM_registerMenuCommand('Downloader settings and diagnostics', () => openPanel('settings'));
    GM_registerMenuCommand('Connect or reconnect Real-Debrid (OAuth)', connectFromMenu);
    GM_registerMenuCommand('Disconnect Real-Debrid on this browser', async () => {
      if (!window.confirm('Disconnect Real-Debrid and clear this browser’s saved OAuth session?')) return;
      if (!pageAllowed()) return;
      const disconnect = disconnectOAuth();
      notify('Real-Debrid was disconnected on this browser.');
      await disconnect;
      refreshPanel();
    });
    GM_registerMenuCommand('Refresh Real-Debrid supported hosts', refreshHosts);
    GM_registerMenuCommand('Send all supported page links to JDownloader', sendPageLinksToJDownloader);
    GM_registerMenuCommand('Show status and test JDownloader endpoint', showConnectionStatus);
  }

  // Report synchronous startup failures to the loader. A skipped page or a
  // transient supported-host outage says nothing about the new build.
  registerMenuCommands();
  if (!document.body) return false;
  if (hasPanel) {
    try { installPanel(); } catch {
      console.warn('[RD + JD] Panel unavailable. Using inline controls.');
    }
  }
  startObserver();
  loader?.onAccessChange?.(setPageAccess);
  startSupportedHostsSync();
  loadSupportedHosts().catch(error => console.error('[RD + JD] Initialization failed.', error));
  return true;
})();
