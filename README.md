# Real-Debrid OAuth + JDownloader Userscript

This repository contains the shared, endpoint-free core for a Tampermonkey userscript that adds Real-Debrid and JDownloader buttons beside supported host links. JDownloader success is shown only after its configured endpoint returns HTTP 2xx and the Flash interface reports `success`.

## Downloading with shared core 7.7.0

**Download** unlocks the link with Real-Debrid and opens it locally. **Send to JD** sends the original supported URL to JDownloader. Each destination tracks its own results. A JDownloader send never prevents a local download.

YouTube links stay free of download buttons and are excluded from **Page links** and batch actions. This covers `youtube.com`, `youtu.be`, `youtube-nocookie.com` and their subdomains.

Open **Page links** with the link count at the bottom of a page, the Tampermonkey menu or Option/Alt + Shift + J. Option/Alt + Shift + S opens **Select links**. Escape closes the panel. Keyboard shortcuts ignore text fields.

- **Quick actions** groups repeated URLs and shows persistent results alongside each link. Change **Batch destination** from the default **Local downloads** to **JDownloader** for the other service.
- **Multipart archives** appear by host and archive name. For example, if two mirrors each have five parts, choose **Download 5** on one host to request them in order, or **Select only** to review or edit the selection. Mirrored sets start unchecked. The script recognizes numbered `.part01.rar`, ZIP/7z equivalents, optional trailing `.html`, and numbered volumes such as `.7z.001`. Missing or repeated part numbers disable the group shortcut. A gap beyond the highest visible part on any supported mirror cannot be inferred. Grouping depends on recognizable filenames and the supported-host list.
- **Different folders or file IDs** can mean separate archives with the same name. These parts stay grouped but start unchecked. Some hosts give every part its own path, so a valid set can also trigger the warning. Verify the parts before confirming a local download or JDownloader send. Query strings and fragments do not affect this check and are preserved when sent.
- **Select links** starts with eligible visible links. Hidden links require explicit selection. Review and confirm the destination and count. JDownloader receives one request per batch. Only its verified response means **Accepted**. For an uncertain delivery, check JDownloader before deliberately resending.
- **Local batches** use one results tab. Keep it and the original page open. Confirm **Download 14** once to unlock and request all 14 files in order. If a source link changes or disappears, the queue stops before the next request. Review **Page links** before continuing. Allow downloads if your browser asks. Check the browser’s Downloads list to verify saves. The script can only track requests.
- **Resume** appears on the original page for interrupted groups. If you close the results tab or use **Stop remaining requests**, choose **Resume** beside the host to request just the unlocked files still waiting. The links stay in memory until you leave the page and may expire. **Files** reopens available results without another unlock. Use **Reset** if you need a fresh link.
- **History** shows recent actions on this page (up to 100 timestamped entries) and links still protected against duplicates, including after a reload. **Files** reopens available results held in page memory. **Retry** retries a rejected request.
- **Settings** lets you choose full, compact or hidden controls for this hostname. Reopen hidden controls from the menu. Check the active core, host synchronization, local OAuth status and JDownloader connectivity here. The test sends an empty URL list.

### Downloading again

- **Repeat an archive.** In **Quick actions**, choose **Local downloads** and find the host you want. If you already requested part 1 of 14, **Download 13** requests the remaining parts. **Download Again** requests all 14 in order, including part 1. Check the archive, host and count before confirming. This shortcut requires a complete visible sequence with no repeated numbers or active local requests.
- **Reset one file.** Choose **Reset** in **History** for that file and destination, or beside a protected link in **Select links**. Confirm, then select the file again. Resetting a local download leaves the JDownloader result intact and vice versa.
- **Start over on the page.** Choose **History → Clear History** to forget finished results for both destinations, including cached file links and temporary duplicate protection. Check any uncertain requests before retrying.

Reset and Clear History keep active requests, downloaded files, settings and account connections intact. Neither starts a transfer or changes the JDownloader queue. Duplicate protection is shared for identical URLs across tabs using the same loader. Other tabs keep their own in-memory results. Unrelated URLs retain their protection.

## Privacy model

- The public core contains no personal JDownloader hostname, password, OAuth token, generated client secret, or account credential.
- The Real-Debrid client ID in the core is the public client ID that Real-Debrid documents for open-source apps.
- Per-user OAuth credentials and tokens are generated during authorization and remain in Tampermonkey storage in the browser.
- The private JDownloader endpoint stays in a small loader installed locally in Tampermonkey.

## Installation

1. Copy `real-debrid-jdownloader-loader.example.user.js` into Tampermonkey.
2. Replace the example JDownloader endpoint with your own endpoint.
3. In the loader metadata, replace the example `@connect` hostname with the exact hostname used by that endpoint. Keep this private value in the local loader; the remotely loaded core cannot grant access to it.
4. Add any private domains on which the script should not run to `excludedDomains`.
5. Save the loader and disable older copies of the full userscript.
6. From Tampermonkey's menu for the loader, run **Connect or reconnect Real-Debrid (OAuth)** once in each browser.

**Upgrading a private loader from 1.1.4** requires one local edit per installation. Set its `@version` to **1.2.0** and replace the code from `// Resolve main through the Contents API` through the end with the matching section of the [example loader](real-debrid-jdownloader-loader.example.user.js). Keep your existing endpoint, `@connect` host and `excludedDomains`. Save and reload. There are no new grants. An automatic core update cannot replace the private loader.

Older loaders need `// @grant GM_addValueChangeListener` (added in 1.1.3) for live updates between tabs, and `// @connect api.github.com` (since 1.1.2) for core updates. Without the value listener the downloader still works, but idle tabs need a reload to pick up changes. Reload older tabs after upgrading.

## Automatic updates and recovery

Loader **1.2.0** starts the cached core immediately. The first eligible page load after **one hour** checks `main` through GitHub's Contents API. Without a cached core, the retry interval is five minutes. Idle tabs never poll. **Check for shared-core updates now** bypasses the interval and revalidates the stored ETag. The repository is a trusted source of executable code. Review changes and protect the GitHub account with strong authentication.

- Tabs in one installation share a short reservation and recheck it after 100 ms before requesting an update. The reservation expires after 20 seconds if a tab disappears. Coordination is best effort because Tampermonkey storage can propagate late. Separate browsers and profiles check independently.
- **Settings** shows the active version in this tab, the available version cached for the next page load, and the local time of the last successful check. Only a validated download or a 304 with a usable cache advances that time. A new version never replaces a running tab's controls or interrupts its downloads.
- The loader validates metadata, semantic version and syntax before saving. It retains one previously started core. If an untried release throws during startup, the loader restores that copy for the next page load and skips the failed version until another release is available. Reload the affected page to resume. Running two cores on a partially initialized page could duplicate controls. A first install has no backup. A host discovery outage or a later download failure does not trigger rollback.

## Stored values

The loader uses `rdJdLoader.sharedCore.*.v1` in Tampermonkey storage for the source, one backup, ETag, startup version, last attempt, update reservation and check status. The status contains only version information and a timestamp.

The current hostname's display mode is stored under `rdJd.display.<hostname>`. On pages with Web Crypto, `rdJd.recent.v1` stores destination-specific SHA-256 fingerprints, operation IDs, timing and states. It contains no URLs, filenames, server addresses, or tokens. Pending actions become uncertain after 30 seconds without a result or renewal. Multi-link local batches renew their protection every 15 seconds while running. Finished entries are capped at 500, expire after 30 minutes and are pruned on use. In-page results can remain for the current page.

The same loader can share state across tabs with the value listener. A short reservation and ownership recheck reduce concurrent duplicates. This is best effort because storage events can be delayed and writes are not transactional. Without Web Crypto, duplicate checks apply within the page. Separate browsers, devices and installations do not share this state.

Tampermonkey stores the supported-host cache and the Real-Debrid OAuth client ID, generated client secret, access token, refresh token, and expiry time. These values are never part of this repository.

Core 7.3.0 stores host domains, their accepted timestamp, and non-secret request-ordering stamps together in `rdSupportedHostsStateV1`. Existing `rdHosts` / `rdHostsUpdated` values provide the initial fallback until the first request publishes this record. They are retained for compatibility but are no longer updated or authoritative once the new record exists. An older tab writing those legacy keys cannot overwrite the upgraded cache. Host synchronization does not read, write, or broadcast OAuth credentials or private loader configuration.

The status command reports only whether the OAuth fields exist and when the access token expires. It never displays their values. Its JDownloader check submits the normal form fields with an empty `urls` value, so it does not add a download; it accepts either documented Flash-interface result as proof that the interface itself is reachable.

## OAuth disconnect and recovery

Every completed device authorization replaces the session identity, including a direct reconnect. An older unlock cannot retry against a replacement session. An incomplete device response cannot inherit the old client's refresh token. Only a refresh of the current session can reuse its existing refresh token.

Since shared core **7.2.7**, the script clears local OAuth credentials immediately when you confirm **Disconnect Real-Debrid on this browser**, then attempts to invalidate the previous access token remotely. A failed remote request does not restore local credentials. A new connection can start while that request is still pending.

Pending refresh and device-authorization operations check whether they were superseded before saving credentials, continuing authorization, or reporting success. A non-secret `rdOauthSessionGeneration` marker remains in Tampermonkey storage after disconnect so other tabs using the same loader can detect the disconnect too. Old request cleanup cannot release a newer operation's shared promise, and a refresh for replaced credentials cannot overwrite or clear the newer session.

Transient refresh failures still retain the saved credentials for a later retry. Only a definitive invalid-token response for the current session clears them and permits device authorization. To connect again after an explicit disconnect, use the connect menu or retry a Real-Debrid link. Reload open pages after updating the core so every tab uses the new guards.

## Supported-host refreshes

Shared core **7.3.0** coordinates supported-host refreshes across open tabs using the same installed loader and Tampermonkey storage. This extends PR #13's within-page protection. Two-context regression tests reproduce the previously documented idle-tab controls and stale cross-tab overwrite problems; they are simulated consistency failures, not a report of a production incident.

- **Refresh Real-Debrid supported hosts** bypasses the cache and publishes an ordered request stamp before fetching. Responses check the current shared stamp before saving. A later observed request supersedes earlier discovery or manual refreshes across tabs; obsolete successes and failures stay silent.
- One atomic record carries the latest request, its accepted cache, and timestamp. Starting a refresh preserves the accepted cache as fallback. A failed latest refresh retains that fallback, reports failure in its initiating tab, and cannot revive an older response. Another refresh can start immediately; no shared lock can be stranded by a closed tab.
- [Tampermonkey value-change events](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_values) update idle tabs' in-memory host lists and reconcile controls when the host set changes. Unsupported buttons are removed, newly supported buttons are added, and unchanged buttons retain their identity and in-flight state. Remote changes do not show success/failure alerts or start network requests.
- Request stamps use a logical clock and a random tie breaker. Observing a newer stamp advances the clock even within the same millisecond or after wall-clock rollback. Truly concurrent requests with stale storage views use deterministic stamp ordering. Delayed or reordered notifications merge by request stamp, then by accepted-cache stamp within that request; a losing stored write is repaired. Because Tampermonkey storage has no compare-and-swap, synchronization converges when events are delivered, rather than providing a synchronous cross-tab transaction. A tab suspended before receiving events can temporarily show its previous controls.

Automatic discovery and bulk-send operations use a fresh cache when available and otherwise share the current in-flight request within their page. Independent tabs may still issue separate network requests; their results are ordered and synchronized. There is no permanent polling, retry loop, or additional network call for synchronization. It applies to upgraded tabs of the same script installation, not separate loaders, browser profiles, or devices.

## Dynamic page controls

Removed anchors and their injected buttons are reconciled in the existing 150 ms mutation batch, without a full-page rescan. Controls follow moved anchors and retain in-flight button state. Links reinserted before the batch runs keep their controls; links reinserted after cleanup receive fresh controls. Removing an entire subtree or a link's `href` also clears the affected controls.

## Checks

Development requires Node.js `>=26.13.1`. Use the version pinned in `.node-version` to match CI.

Install the locked test dependencies and run the Node suite. jsdom is used only for development. The userscript has no runtime package dependencies.

```sh
npm ci --ignore-scripts
npm test
```

Pull requests that change `real-debrid-jdownloader.user.js` must change its semantic `@version` relative to the PR base. CI compares the tested PR merge result with its exact base, fetching only that base at depth one; dependency-only (including Dependabot), workflow-only, documentation-only, and loader-only changes do not require a core bump. Only bump a loader version when that loader changes.

To run the same check locally with the base and candidate commits available locally (CI uses the PR merge commit as the candidate):

```sh
node scripts/check-shared-core-version.cjs <base-sha> <candidate-sha> real-debrid-jdownloader.user.js
```
