# Real-Debrid local downloads and RDT-Client

**Download** is the default. It unlocks the link through Real-Debrid and downloads in the browser. **Send to RDT** queues the original host links on your RDT-Client server. A remote job never prevents a local download. Loader 1.4.0 and shared core 8.0.0 replace the JDownloader transport. The historical Tampermonkey names and repository paths stay the same so existing installations retain their private storage.

## Sending to RDT

Sign in to [RDT-Client 2.0.147 or newer](https://github.com/rogerfar/rdt-client/releases/tag/v2.0.147) in the same browser profile. Configure a supported provider in RDT. Use **Settings → Test connection** to check the protected version endpoint with the browser session. The test neither creates a job nor verifies a particular host or provider. If sign-in is required, open the configured base URL, sign in and test again. Keep authentication enabled.

### Safari and the RDT session

Safari opens **one temporary RDT tab per batch**. It sends one job at a time and waits for RDT to confirm each job before sending the next. Stay signed in to RDT in that Safari profile and leave both tabs open. The temporary tab closes when the batch finishes or stops. A single send or **Test connection** still uses its own temporary tab. Chrome sends requests directly. Local downloads remain the default.

- Allow Tampermonkey on the exact configured RDT site and keep that site out of private exclusions if using the Safari tab. The loader skips its normal buttons, link scanning and core updates on the configured RDT admin pages. Private exclusions still take priority.
- The loader uses `GM_openInTab`, `GM_saveTab` and `GM_getTabs`. The tab address contains a random identifier. Only the current job’s links travel in temporary script tab data, cleared after each reply. Each job has its own identifier and timeout so an earlier reply cannot confirm a later job. No links or messages are written to persistent script storage. No server password or cookie is copied. The tab uses the existing same-origin session and refuses redirects. Use HTTPS.
- If Safari detects that the temporary tab reloaded between jobs, the batch stops before handing over the next links. Earlier accepted jobs stay protected. Review the remaining links and choose **Retry RDT** for the unsent job. If the tab reloads or closes after handoff and the response is lost, **Check RDT** means you should check the queue before resending. The script never retries automatically.

- Each selected multipart archive on one host goes to `POST Api/Torrents/UploadDdlLinks` as one ordered job. Choose a single mirror. Selecting multiple hosts for the same archive deliberately creates separate jobs. Other files each get their own job because RDT treats different hosts within a job as alternatives. Verify names, missing parts and mirrors first. Only send a complete set if you want automatic extraction.
- Keep the page open until RDT accepts the jobs. A successful response must contain a nonempty job ID. **Accepted** means queued. Check completion in RDT. A changed link, exclusion, failed request or uncertain result stops further submissions. Leaving the source page cancels unsent jobs even during the first reservation. A rejected resend preserves protection for the earlier accepted or uncertain job. Review History before continuing. RDT can reject a repeat even if browser history was cleared. Use the existing job in RDT to retry.
- The script sets the category to `manual-ddl` and permits three file download retries. Map that category in the server's download folder before use. RDT manages extraction and can delete successfully extracted archive parts. Keep other extraction watchers away from that folder.
- The script sends no page address or Real-Debrid OAuth credentials in the payload. RDT receives the selected host URLs including query strings and fragments. Treat its queue as private. If RDT's text parser would truncate a URL, use the local action for that link.

## Download controls

YouTube links stay free of download buttons and are excluded from **Page links** and batch actions. This covers `youtube.com`, `youtu.be`, `youtube-nocookie.com` and their subdomains.

Open **Page links** with the link count at the bottom of a page, the Tampermonkey menu or Option/Alt + Shift + J. Option/Alt + Shift + S opens **Select links**. Escape closes the panel. Keyboard shortcuts ignore text fields.

- **Quick actions** groups repeated URLs and shows persistent results alongside each link. Change **Batch destination** from the default **Local downloads** to **RDT** for the other service.
- **Multipart archives** appear by host and archive name. For example, if two mirrors each have five parts, choose **Download 5** on one host to request them in order, or **Select only** to review or edit the selection. Mirrored, incomplete and repeated sets start unchecked. If a new link makes a set ambiguous, automatic checks are removed and your explicit choices stay selected. Shortcuts identify hidden parts they will skip. They recheck the ordered group after confirmation, including names taken from link text. The script recognizes numbered `.part01.rar`, ZIP/7z equivalents, optional trailing `.html`, and numbered volumes such as `.7z.001`. Missing or repeated part numbers disable the group shortcut. A gap beyond the highest visible part on any supported mirror cannot be inferred. Grouping depends on recognizable filenames and the supported-host list.
- **Different folders, file IDs or subdomains** can mean separate archives with the same name. These parts stay grouped but start unchecked. Some hosts give every part its own path, so a valid set can also trigger the warning. Verify the parts before confirming a local download or RDT send. Query strings and fragments do not affect this check and are preserved when sent.
- **Select links** starts with eligible visible links. Hidden links require explicit selection. Review and confirm the destination and count. Check RDT before resending an uncertain job.
- **Local batches** use one results tab. Keep it and the original page open. Confirm **Download 14** once to unlock and request all 14 files in order. If a source link changes or disappears, a reservation lapses, or another tab takes over, the queue stops before the next download. Recheck the list before resuming. Review **Page links** before continuing. Allow downloads if your browser asks. Check the browser’s Downloads list to verify saves. The script can only track requests.
- **Resume** appears on the original page for interrupted groups. If you close the results tab or use **Stop remaining requests**, choose **Resume** beside the host to request just the unlocked files still waiting. This works for ordinary selections as well as complete archives. The links stay in memory until you leave the page and may expire. **Files** reopens available results without another unlock. Using **Download all locally** or choosing individual results in **Files** updates the remaining list and protects a completed source against repeats. After a partial download, use **Resume** in the original tab. Other tabs show **Check downloads** and skip that source by default. An unsent part with no prior request stays available. If the browser blocked a requested file, its direct fallback still works after **Stop** while its source, session and cached results remain valid. Use **Reset** if you need a fresh link.
- **History** shows recent actions on this page (up to 100 timestamped entries) and links still protected against duplicates, including after a reload. **Files** reopens available results held in page memory. **Retry** retries a rejected request.
- **Settings** lets you choose full, compact or hidden controls for this hostname. Reopen hidden controls from the menu. Check the loader and core versions, host synchronization, local OAuth status and RDT connectivity here. The test reads only the server version.

### Downloading again

- **Repeat an archive.** In **Quick actions**, choose **Local downloads** and find the host you want. If you already requested part 1 of 14, **Download 13** requests the remaining parts. **Download Again** requests all 14 in order, including part 1. Check the archive, host and count before confirming. This shortcut requires a complete visible sequence with no repeated numbers or active local requests.
- **Reset one file.** Choose **Reset** in **History** for that file and destination, or beside a protected link in **Select links**. Confirm, then select the file again. Resetting a local download leaves the RDT result intact and vice versa.
- **Start over on the page.** Choose **History → Clear History** to forget finished results for both destinations, including cached file links and temporary duplicate protection. Check any uncertain requests before retrying.

Reset and Clear History keep active requests, downloaded files, settings and account connections intact. Neither starts a transfer or changes the RDT queue. Local history is independent of the configured RDT server. Remote history, duplicate checks and resets apply only to the same RDT base URL, including the protocol, host, port and subfolder. Other tabs keep their own in-memory results. Unrelated URLs retain their protection.

## Privacy model

- The public core contains no personal RDT hostname, password, OAuth token, generated client secret, or account credential.
- The Real-Debrid client ID in the core is the public client ID that Real-Debrid documents for open-source apps.
- Per-user OAuth credentials and tokens are generated during authorization and remain in Tampermonkey storage in the browser.
- The loader stores the endpoint, authorized hostname and private exclusions under `rdJdLoader.profile.v1` in the existing script's Tampermonkey storage. Treat storage and backups as private. The public update URLs contain no settings.

## Upgrade an installed loader in place

Update the existing entry in **each browser profile** with Tampermonkey's update check. Never delete and reinstall the script. Finish active batches before reloading pages. The existing Real-Debrid pairing, display preferences, local download history and private domain exclusions stay in place. Old remote history cannot mark RDT jobs as accepted. The previous server address never authorizes a new destination.

1. If core 8 arrives ahead of the new loader, local downloads remain available. Update the loader to enable RDT. A new loader running the cached 7.x core blocks the retired transport. Choose **Check for shared-core updates now** and reload when online.
2. When upgrading a private, manually edited loader, keep an offline copy and preserve custom match exclusions in Tampermonkey's user excludes. Copy private excluded domains into the configuration prompt. Remove the retired server permission if no longer needed. Never allow all domains.
3. If a manual update is needed, replace the source in the **same editor** with the matching file below. Check the name and namespace first. Do not add a second script.

| Existing name | Namespace | Source to copy |
| --- | --- | --- |
| Real-Debrid OAuth + JDownloader | `https://tampermonkey.net/` | [Standard loader](real-debrid-jdownloader-loader.user.js) |
| Real-Debrid OAuth + JDownloader Loader | `local.real-debrid.jdownloader.loader` | [Original example identity](real-debrid-jdownloader-loader.example.user.js) |

4. Enable **Check for updates** for this script. Clear any old disabled URL override or use the exact raw URL from the matching file's `@downloadURL`.
5. On a trusted, non-excluded page, choose **Configure RDT and exclusions** in Tampermonkey or **Configure RDT** in Settings. Enter the base URL including any subfolder, without an API route, credentials, query or fragment. Use HTTPS. Blank means local only. Review the prefilled exclusions and confirm the exact server. Cancel to leave the saved profile unchanged.
6. Reload, check the loader and core versions in Settings, then **Test connection**. Approve only the configured RDT hostname in Tampermonkey. No Real-Debrid reconnection is required.

Public exclusions remain in the metadata. Private domain exclusions also cover subdomains and stop the loader before it starts the core or checks GitHub. Use Tampermonkey user excludes to prevent injection itself or to retain path-specific rules. A missing or invalid profile leaves only the configuration menu available. The loader checks the saved destination again before dispatch and asks Tampermonkey to reject RDT redirects. Use a current Tampermonkey release and configure the final URL directly.

## New installation

Install the [standard loader](https://raw.githubusercontent.com/gusthedev/real-debrid-jdownloader-userscript/main/real-debrid-jdownloader-loader.user.js) once. Configure it as in steps 4–6, authorize just your RDT hostname and choose **Connect or reconnect Real-Debrid (OAuth)** after reloading. Do not install the core or the compatibility loader alongside it.

## Changes in open tabs

After Tampermonkey updates the existing script and the shared core is cached, reload older tabs once to run **loader 1.4.5 and core 8.0.6** together. Both loader identities keep their existing settings and OAuth sessions. Earlier RDT records lack a server identity and expire without being assigned to a server. Check the RDT queue before repeating a recent send from an older version.

- During a server change, the loader also checks whether the current tab is now an RDT admin page. Normal controls and requests stop there, including during initial startup. Safari’s dedicated worker still requires a matching server, tab identifier and job.
- Adding an exclusion hides the controls and stops new requests on the domain and its subdomains as soon as the change is visible to that tab. A missing or invalid profile also blocks requests. The loader checks storage before starting the core and before sending requests. It rechecks on settings notifications, page restoration, focus and return to a visible tab. There is no polling.
- Downloads already handed to the browser or RDT continue. An outstanding token refresh can save rotated credentials. An update already in flight can populate the shared cache without starting the core on an excluded page. Excluding a page cannot retract links already revealed.
- Removing an exclusion restores controls on a previously running tab. Review remaining parts and resume them yourself. A tab that started excluded or unconfigured needs a reload. If startup was interrupted before a core was cached, reload once the page is allowed.
- Changing the authorized RDT address leaves local downloads available. Old tabs hide remote results and prompt you to reload. Pending sends never switch destinations. Returning to the original server restores its unexpired results.

Settings propagate through Tampermonkey within one installation. A suspended tab checks the latest saved state when it returns. It cannot detect an exclusion that was both added and removed while it missed all notifications.

## Automatic updates and offline startup

Tampermonkey checks the loader's `@updateURL` and downloads higher versions from its matching `@downloadURL` on `main`, on Tampermonkey's schedule. Check for script updates in the dashboard to request an earlier check. A merge alone does not force running tabs to reload. Loader updates replace source edits, so keep private values in the configuration menu.

After the first successful download, the loader starts the cached core immediately, even when GitHub is offline. Pairing, unlocking links and sending to RDT still require access to their respective services. The first eligible page load after **one hour** checks `main` through GitHub's Contents API. Without a cached core, the retry interval is five minutes. Idle tabs never poll. **Check for shared-core updates now** bypasses the interval and revalidates the stored ETag. The repository is a trusted source of executable code. Review changes and protect the GitHub account with strong authentication.

- Tabs in one installation share a short reservation and recheck it after 100 ms before requesting an update. The reservation expires after 20 seconds if a tab disappears. Coordination is best effort because Tampermonkey storage can propagate late. Separate browsers and profiles check independently.
- Press **Option/Alt + Shift + J** and open **Settings** to see the loader and active core running in this tab. The loader version comes from Tampermonkey and shows as **unknown** if unavailable. **Available core** shows the version cached for the next page load. Only a validated download or a 304 with a usable cache advances the last successful check time. A new version never replaces a running tab's controls or interrupts its downloads.
- **Check loader now** looks up the latest public loader version in this tab. Opening Settings also checks automatically at most once an hour per installation. The manual button bypasses that interval. The loader requests only [the version file](loader-version.txt) through GitHub's Contents API without cookies, page details, endpoint settings or OAuth credentials. It never runs the response. The check does not install updates, reload pages or start a background timer to poll GitHub.
- **Available** means a newer version is published on `main`. Use Tampermonkey's script update check if needed. **Installed** means Tampermonkey reported a different loader in this browser profile. After a downgrade, a tab still running the higher version prompts you to reload only if both installation dates confirm the lower version was installed later. Once downloads finish, reload the tab to use the installed version.
- The loader validates metadata, semantic version and syntax before replacing its only cached core. A failed check or invalid response leaves the existing copy intact. A damaged cache requires a fresh download.
- If startup throws, the loader avoids a second start on that page. It removes the failing cached source and ETag if they are still current and saves a short build fingerprint. Automatic checks skip the same failing response. If the reservation expires while you are confirming a manual retry, run the check again. A different valid build can recover on the next eligible check. Until then, offline startup is unavailable. For a one-time retry after a temporary failure, choose **Check for shared-core updates now**, confirm the retry and reload. No backup source is stored.

## Stored values

The core shares the locally observed loader version and Tampermonkey's modification time under `rdJd.loaderRelease.v1`. It compares stable three-part versions numerically. When modification times are missing or tied, the highest observed version wins, so a manual downgrade can leave a stale notice. The separate `rdJd.publishedLoader.v1` record holds a short check reservation, the last attempt time, failure status and last valid public version. A failed check leaves the previous version labeled as the last known release.

The loader keeps one source, its ETag, the last attempt time, a short update reservation and the last successful check's version and timestamp under `rdJdLoader.sharedCore.*.v1`. On an allowed page with a valid profile, loader 1.3.3 removes the old backup, startup marker and failed-version field. The active cache, pairing, private settings and history stay in place.

The current hostname's display mode is stored under `rdJd.display.<hostname>`. On pages with Web Crypto, `rdJd.recent.v1` stores destination-specific SHA-256 fingerprints, operation IDs, timing and states. It contains no URLs, filenames, server addresses, or tokens. Pending actions become uncertain after 30 seconds without a result or renewal. Active local requests renew their protection every 15 seconds while running. Finished entries are capped at 500, expire after 30 minutes and are pruned on use. In-page results can remain for the current page.

The same loader can share state across tabs with the value listener. A short reservation and ownership recheck reduce concurrent duplicates. This is best effort because storage events can be delayed and writes are not transactional. Without Web Crypto, duplicate checks apply within the page. Separate browsers, devices and installations do not share this state.

Tampermonkey stores the supported-host cache and the Real-Debrid OAuth client ID, generated client secret, access token, refresh token, and expiry time. These values are never part of this repository.

Core 7.3.0 stores host domains, their accepted timestamp, and non-secret request-ordering stamps together in `rdSupportedHostsStateV1`. Existing `rdHosts` / `rdHostsUpdated` values provide the initial fallback until the first request publishes this record. They are retained for compatibility but are no longer updated or authoritative once the new record exists. An older tab writing those legacy keys cannot overwrite the upgraded cache. Host synchronization does not read, write, or broadcast OAuth credentials or private loader configuration.

The status command reports only whether the OAuth fields exist and when the access token expires. It never displays their values. The loader allows only GET on `Api/Settings/Version` and POST on `Api/Torrents/UploadDdlLinks` under the authorized RDT base URL. RDT uses browser session cookies. No server password is stored in the userscript.

## Connect Real-Debrid from the Tampermonkey menu

1. On an allowed page, choose **Connect or reconnect Real-Debrid (OAuth)** in Tampermonkey. This opens **Settings** with **Connect** focused. You can also use Option/Alt + Shift + J and choose **Settings**.
2. Click **Connect** or press Enter. The browser can now open the authorization tab directly from your action. Choose **Copy code and open Real-Debrid** and approve the connection there. Keep the original page open.
3. If the browser still blocks the tab, copy the code from the browser prompt, choose **OK** and open the displayed Real-Debrid address in another tab. Enter the code there. **Cancel** stops the attempt and keeps any saved session.

You can leave popup blocking enabled. A successful connection updates the account status in **Settings**. Authorization never starts a download by itself.

## OAuth disconnect and recovery

Closing the authorization popup cancels any pending exchange. Closing a download tab or changing the source during a refresh stops the pending unlock but lets a rotated token finish saving. The device code must still be valid when the script receives credentials and when it saves the token response. If either response arrives at or after expiry, start a new connection. The previous session stays intact. Normal token refreshes use their own expiry rules.

Downloads in the same tab share one refresh. Closing one popup or changing a link cancels only that download. Each remaining download checks its own source and permissions again before unlocking.

Tabs using the same installation coordinate refreshes through `rdOauthRefreshLease`. A waiting tab can reuse a new, unexpired access token from the same login and client. Late replies cannot overwrite that token. If every local caller cancels before submission, `rdOauthUnsentRefresh` records only the random reservation ID. A tab waiting on that exact reservation can then take over. A missing or expired reservation alone never triggers a replay.

Coordination is best effort because Tampermonkey can deliver storage changes separately. A waiting tab allows up to 25 seconds, including a short recheck after release. If the result is still unclear, retry the download. There is no idle polling.

Every completed device authorization replaces the session identity, including a direct reconnect. An older unlock cannot retry against a replacement session. An incomplete device response cannot inherit the old client's refresh token. Only a refresh of the current session can reuse its existing refresh token.

Since shared core **7.2.7**, the script clears local OAuth credentials immediately when you confirm **Disconnect Real-Debrid on this browser**, then attempts to invalidate the previous access token remotely. A failed remote request does not restore local credentials. A new connection can start while that request is still pending.

Pending refresh and device-authorization operations check whether they were superseded before saving credentials, continuing authorization, or reporting success. A non-secret `rdOauthSessionGeneration` marker remains in Tampermonkey storage after disconnect so other tabs using the same loader can detect the disconnect too. Old request cleanup cannot release a newer operation's shared promise, and a refresh for replaced credentials cannot overwrite or clear the newer session.

Transient refresh failures still retain the saved credentials for a later retry. Only a definitive invalid-token response for the current session clears them and permits device authorization. To connect again after an explicit disconnect, use the connect menu or retry a Real-Debrid link. Reload open pages after updating the core so every tab uses the new guards.

## Supported-host refreshes

Shared core **7.3.0** coordinates supported-host refreshes across open tabs using the same installed loader and Tampermonkey storage. This extends PR #13's within-page protection. Two-context regression tests reproduce the previously documented idle-tab controls and stale cross-tab overwrite problems; they are simulated consistency failures, not a report of a production incident.

- **Refresh Real-Debrid supported hosts** bypasses the cache and publishes an ordered request stamp before fetching. Responses check the current shared stamp before saving. A later observed request supersedes earlier discovery or manual refreshes across tabs; obsolete successes and failures stay silent.
- One atomic record carries the latest request, its accepted cache, and timestamp. Starting a refresh preserves the accepted cache as fallback. A failed latest refresh retains that fallback, reports failure in its initiating tab, and cannot revive an older response. Another refresh can start immediately; no shared lock can be stranded by a closed tab.
- Returning to a tab also reconciles missed supported-host changes. [Tampermonkey value-change events](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_values) update idle tabs' in-memory host lists and reconcile controls when the host set changes. Unsupported buttons are removed, newly supported buttons are added, and unchanged buttons retain their identity and in-flight state. Remote changes do not show success/failure alerts or start network requests.
- Request stamps use a logical clock and a random tie breaker. Observing a newer stamp advances the clock even within the same millisecond or after wall-clock rollback. Truly concurrent requests with stale storage views use deterministic stamp ordering. Delayed or reordered notifications merge by request stamp, then by accepted-cache stamp within that request; a losing stored write is repaired. Because Tampermonkey storage has no compare-and-swap, synchronization converges when events are delivered, rather than providing a synchronous cross-tab transaction. A tab suspended before receiving events can temporarily show its previous controls.

Automatic discovery and bulk-send operations use a fresh cache when available and otherwise share the current in-flight request within their page. Independent tabs may still issue separate network requests; their results are ordered and synchronized. There is no permanent polling, retry loop, or additional network call for synchronization. It applies to upgraded tabs of the same script installation, not separate loaders, browser profiles, or devices.

## Dynamic page controls

Removed anchors and their injected buttons are reconciled in the existing 150 ms mutation batch, without a full-page rescan. Controls follow moved anchors and retain in-flight button state. Links reinserted before the batch runs keep their controls; links reinserted after cleanup receive fresh controls. Removing an entire subtree or a link's `href` also clears the affected controls.

## Checks

Development requires Node.js `>=26.13.1`. Use the version pinned in `.node-version` to match CI.

Edit the standard loader first and run `node scripts/compat-loader.cjs` to regenerate the second identity and `loader-version.txt`. Tests check that both loader headers match the published version and that the scripts differ only in identity and update URLs.

Install the locked test dependencies and run the Node suite. jsdom is used only for development. The userscript has no runtime package dependencies.

```sh
npm ci --ignore-scripts
npm test
```

Pull requests that change `real-debrid-jdownloader.user.js` must change its semantic `@version` relative to the PR base and match the runtime `CORE_VERSION`. CI compares the tested PR merge result with its exact base, fetching only that base at depth one; dependency-only (including Dependabot), workflow-only, documentation-only, and loader-only changes do not require a core bump. Only bump a loader version when that loader changes.

To run the same check locally with the base and candidate commits available locally (CI uses the PR merge commit as the candidate):

```sh
node scripts/check-shared-core-version.cjs <base-sha> <candidate-sha> real-debrid-jdownloader.user.js CORE_VERSION
```
