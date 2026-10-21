# Passkey Shield v0.2.0: pre-release review

Reviewed HEAD `a9673b413ef0d1545ac7bb076b1656c80735d02d`, the source changes in that commit, and the requested current source files. No builds, commits, or browser-profile creation. Only this report was written.

Verification: `node --test tests/engine.test.mjs` passed **15/15**. Read-only Node probes confirmed generator/source parity for **all seven variants**, correct file selection for **all eight toggle combinations**, and the host-parser cases below. Larger in-memory mock probes were blocked by the execution security scanner, so registration failures and popup races below are static code findings, not claimed browser reproductions. The existing Chromium harness was inspected, not executed; Firefox and Opera behavior remains unverified.

Recommendation: fix Q1/Q2 and the failure recovery in M1 before relying on this release for blocking. The normal toggle matrix and override scope composition look sound.

## Quick wins

### Q1. Malformed IPv6 can poison the entire registration batch [high]

- **Symptom:** entering `[::::]` in the domain list is accepted. A stored override keyed by `[::::]` is also accepted and becomes host `::::`. The live probe confirmed both, while the URL parser rejects that address. The resulting `*://[::::]/*` is not a valid IPv6 match pattern. Because all registrations are submitted together, one malformed host can prevent blocking everywhere, not just on that host.
- **Change:** validate the complete bracketed address with a real IP/URL parser; reject invalid literals and trailing junk rather than merely checking for hex characters and colons. Validate before persisting/applying and surface invalid list entries instead of silently ignoring them. Include this case in the override sanitizer tests.
- **File:line:** `src/shared/core.js:11-17,24-27,49-60`; `src/background/sw.js:47-49,69-73,84-88`.
- **Win:** one bad entry cannot invalidate the registration plan. Pair with M1 so other browser registration failures are also recoverable.

### Q2. Save is usable before asynchronous initialization finishes [high]

- **Symptom:** the HTML checkboxes start unchecked, but Save's handler is installed before `init()` has awaited storage. Clicking Save during a slow initial read writes those unchecked values, including `enabled: false`, and the still-empty domain list. An initialization failure also leaves these controls usable.
- **Change:** ship mutation buttons disabled; enable them only after configuration and active-host initialization succeeds. Keep them disabled on initialization failure and offer retry. Enforce the readiness check in handlers as well.
- **File:line:** `src/popup/popup.html:12,18-24,32-33,54`; `src/popup/popup.js:52-59,79-99,162-164`.
- **Win:** opening the popup cannot accidentally overwrite the saved policy with uninitialized controls.

### Q3. Popup does not share the background's override validation [medium]

- **Symptom:** with `siteOverrides: {"example.com": null}`, the background ignores the entry, but opening the popup on that host throws at `override[key]`. Initialization stops before `showCounts()`. Other malformed entries can produce a misleading “Site override saved” status even though the worker discarded them.
- **Change:** use the same sanitized configuration representation in popup and background; distinguish a valid override from mere ownership of the raw key.
- **File:line:** `src/shared/core.js:49-62`; `src/popup/popup.js:43-49,65-71`.
- **Win:** malformed or synced settings cannot break the popup or make it disagree with the engine.

### Q4. Host normalization still has valid-host and round-trip gaps [low]

- **Symptom:** the probe confirmed that valid URL host `example.com.` normalizes to `null`; the popup can nevertheless save an override for that active hostname and report success, while the worker drops it. Also, normalizing `[2001:db8::1]` returns `2001:db8::1`, but normalizing that result returns `2001`. These parser limitations predate the new bracket-emission fix; that fix does not resolve them.
- **Change:** define one canonical host representation, handle trailing-dot hosts consistently, and make IPv6 parsing distinguish bare addresses from host/port strings. Use that representation for UI keys, scope comparisons, and patterns.
- **File:line:** `src/shared/core.js:11-28,53-55`; `src/popup/popup.js:20-24,123-129`.
- **Win:** a saved exact-host override corresponds to the host actually being visited, and normalization is safe to reuse.

## Moderate

### M1. Serialized replacement is not failure-safe, and every save creates a registration gap [high]

`psChain` correctly prevents overlapping unregister/register operations. However, `psApplyCfg()` unregisters the working set before asking the browser to validate/register its replacement. A rejected batch leaves no Passkey Shield registrations for future documents. Existing documents retain their previously injected patches; this is not an immediate unpatch of open tabs. The popup reports failure, but the invalid configuration has already been committed to sync storage and there is no rollback.

Even successful replacements have a no-registration interval. A normal popup write also schedules replacement twice: once through `storage.onChanged`, once through `applyConfig`. Worker startup causes another unconditional replacement.

Change: retain a last-known-good plan and restore it on rejection; validate before teardown where possible. Use stable host-based IDs and update/stage registrations where feasible, removing obsolete registrations only after replacement succeeds. Coalesce duplicate schedules and make the acknowledgement refer to the requested configuration revision. Rollback alone does not eliminate the successful-update gap.

References: `src/background/sw.js:37-44,71-73,84-88,112-122,149`; `src/popup/popup.js:91-100,127-128,137-138`.

### M2. Origin-fallback frames can be blocked without being counted [medium]

Chromium engine registrations set `matchOriginAsFallback: true`; the isolated relay registration does not. An eligible `about:blank`/`srcdoc`/`blob:` frame can therefore receive the blocker without its event relay. Simply adding the flag to the relay is insufficient: counter attribution uses `new URL(sender.url).hostname`, which is empty for these URLs and causes the increment to be discarded.

Change: align engine/relay frame matching and derive a validated effective origin for fallback-frame attribution, using sender-origin metadata where available. Specify whether “this site” means the calling frame's host or the top-level host. Currently third-party iframe attempts count against the frame host, while the popup displays only the active tab's host.

References: `src/background/sw.js:59-64,75-81,132-140`; `src/popup/popup.js:20-24,36-40,62-63`.

### M3. Configuration writes are not serialized with each other [medium]

The popup disables only the clicked button. Save, Save for this site, Clear override, and list edits can overlap. More importantly, separate popup instances/windows read and replace the entire `siteOverrides` map: two edits based on the same snapshot can lose one another. Worker registration serialization cannot repair an already-lost storage update. `applyConfig()` reads whatever configuration exists when its queued task runs, not necessarily the snapshot associated with the requesting action.

Change: disable conflicting controls while a mutation is pending; route read/modify/write operations through a single worker-owned mutation queue with explicit revisions. Treat remote sync conflicts separately. A single-popup button lock alone does not solve cross-window lost updates.

References: `src/popup/popup.js:79-85,108-139`; `src/background/sw.js:23-24,37-44,120-122`.

## Architectural notes

- **Counters are advisory, not authenticated evidence.** Any page can dispatch `passkey-shield-blocked`. The relay runs on all URLs while the extension is enabled, even outside the configured blocking scope, and the worker increments without checking effective scope. Sender-ID validation authenticates the relay, not the page event's meaning. Document this limitation; rate-limit/coalesce events and bound retained hosts so a page cannot cause unlimited queued full-map writes. References: `src/content/relay.js:24-27`; `src/background/sw.js:75-81,119,128-141`.
- **Storage placement is sensible, but growth is unbounded.** Settings live in sync storage and browsing counters remain local. All overrides occupy one sync item, and every counter increment rewrites the full local host map. Plan for per-item quota failures and pruning/grouping as the host count grows; raw API failures currently reach the popup without a recovery policy. References: `src/popup/popup.js:123-139`; `src/background/sw.js:135-141`.
- **toString detection is not stealth-hardened.** Prototype methods are now guarded too, so choosing `CredentialsContainer.prototype.get` after detecting a wrapped instance method no longer avoids blocking. But `Function.prototype.toString.call(CredentialsContainer.prototype.get)` still exposes the JavaScript guard; public mutable injection flags are also detectable/tamperable. Do not describe the extension as undetectable or a security boundary. Avoid global toString spoofing merely to conceal it. References: `src/engine/patch_all.js:3-4,20-25,38-49,78-83`; corresponding template `tools/gen-engine.mjs:15-16,32-37,50-61`.

### Tests missing before release

The current Node suite does not expose `psSiteOverrides` or `psHostInScope`, has no background/popup tests, and its stub omits `CredentialsContainer`, so the newly added prototype guards are never exercised. Matrix expectations are read from the generated file itself, so an incorrectly generated flag would not fail that matrix. References: `tests/engine.test.mjs:17-37,54-57,125-126,160-164`.

Add focused coverage for:

1. Malformed/valid IPv6 patterns, parser round trips, trailing dots, invalid override entries, wildcard apex/subdomain boundaries, and both scope modes.
2. Concurrent config notifications, duplicate scheduling, rejection after unregister, queue recovery, and preservation of last-known-good registrations.
3. Delayed/rejected popup initialization; storage/message errors; concurrent save/clear and cross-window map mutations.
4. Realistic branded `CredentialsContainer` prototype methods: direct prototype calls, permitted WebAuthn calls, password/OTP/FedCM pass-through, repeated injection, non-configurable descriptors, and exact blocked-event counts.
5. Real-browser reloads for hide-only, overrides, fallback frames, and reset interleaved with increments, including Firefox and Opera.

Do not overlook existing coverage: `tools/browser_test.py:151-164,168-231` already exercises Chromium burst/reset/badge behavior, all eight site combinations, partial inheritance, wildcard scope, hide at the first inline script, a direct prototype guard call, hide-only, and master-off. Extend it with failure/concurrency/frame cases rather than duplicating its happy paths. It was not run in this review because it creates browser-profile files.

## Already good

- Seven generated source patches are byte-identical to the current template substitutions. All seven nonempty toggle combinations select the expected filename; all-off selects no patch. No current generator drift found. Add a non-writing parity check to CI because the build copies existing patches rather than regenerating them. References: `tools/gen-engine.mjs:100-116`; `src/shared/core.js:79-88`; `tools/build.py:24-30,43-46`.
- Override composition excludes override hosts from the global engine, gates exact-host engines through saved scope, and merges partial overrides over global settings. An all-off override intentionally leaves its host without an engine when hiding is off. Scope wins over overrides in both modes. References: `src/background/sw.js:50-74`; `src/shared/core.js:65-76`.
- Wildcard scope matching includes the apex and uses a dot boundary, avoiding suffix matches such as `badexample.com` for `*.example.com`. References: `src/shared/core.js:69-76`.
- The tested rejection matrix passes, ordinary non-WebAuthn options pass through, and repeated injection is a no-op. References: `src/engine/patch_all.js:3-4,17-25`; `tests/engine.test.mjs:45-104`.
- Counter increments and reset share one queue; reset is restricted to the popup extension URL. Popup handlers await worker responses and expose errors instead of blindly claiming success. References: `src/background/sw.js:116-146`; `src/popup/popup.js:31-34,79-85,142-146`.
- Hide support is off by default, ordered synchronously before the engine, and works without selecting a blocking variant. The UI explicitly warns that password APIs are hidden too. References: `src/background/sw.js:15,51-54`; `src/content/relay.js:6-20`; `src/popup/popup.html:24-25`.

## What I'd do first

1. Reject malformed IPv6 and invalid override hosts before applying anything (Q1).
2. Preserve/restore the last-known-good registrations on failure and coalesce duplicate applies (M1).
3. Gate popup mutations on successful initialization and share override validation (Q2/Q3).
4. Serialize configuration mutations, not just registration operations (M3).
5. Add the failure/concurrency tests above, then run the existing Chromium harness plus Firefox/Opera smoke tests and fallback-frame counter checks (M2).
