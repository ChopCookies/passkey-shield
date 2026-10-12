# Passkey Blocker Extension — Plan

**Goal:** Stop browsers and websites (especially Microsoft accounts) from pushing passkey prompts, autofill suggestions, and "create a passkey" nags — via a browser extension that blocks WebAuthn requests.

**Status:** Planning only. No code written yet.

---

## 1. Research findings

### How passkey prompts actually work

Everything the browser shows (Windows Hello dialog, Chrome's passkey sheet, passkey autofill) is triggered by exactly two JavaScript calls from the page:

| Prompt type | API call | Notes |
|---|---|---|
| Passkey login (modal) | `navigator.credentials.get({ publicKey })` | The big popup/dialog |
| Passkey autofill | `navigator.credentials.get({ publicKey, mediation: 'conditional' })` | Suggests passkeys in username/password fields |
| Passkey creation | `navigator.credentials.create({ publicKey })` | The "create a passkey" nag |

Key insight: **blocking the JS call prevents the native OS dialog entirely.** The Windows Hello popup is not something the site draws — it is the browser's response to the WebAuthn call. Kill the call, kill the dialog.

### Why ad-hoc approaches fail (and what works)

- `chrome://flags` passkey toggles: removed in current Chrome versions.
- `--disable-features=WebAuth,WebAuthentication,WebAuthN` launch flag: works but brittle (feature names change, breaks per-site control, must be maintained per browser shortcut).
- Firefox `about:config` → `security.webauth.webauthn_enable = false`: all-or-nothing, Firefox-only.
- Blocking the Windows Credential Manager service: does not stop the popup.
- **What works: a content script injected at `document_start` in the `MAIN` world that redefines `navigator.credentials`** so `get()`/`create()` reject with a `NotAllowedError` DOMException before the browser's native handler runs. The page sees a normal "user cancelled" failure and falls back to password/other MFA. This is the approach used by the reference implementation below.

### Existing prior art (important decision point)

**TheConfax/Disable-Passkeys** — https://github.com/TheConfax/Disable-Passkeys
- MIT licensed, active (last push 2026-09-30), ~36 stars, published on Chrome Web Store + Firefox Add-ons.
- Does exactly this: independently blocks modal get / conditional autofill get / create, per-site whitelist/blacklist, counters, i18n, light/dark UI.
- Architecture (verified from source):
  - MV3, permissions `storage` + `scripting`, host `<all_urls>`.
  - Background service worker dynamically registers ONE content script via `chrome.scripting.registerContentScripts` with `world: "MAIN"`, `runAt: "document_start"`, `allFrames: true`, and `excludeMatches` for allowlisted domains. Re-registers on every config change (7 prebuilt patch files, one per toggle combination).
  - Engine: redefines the `credentials` getter on `Navigator.prototype`, wraps the `CredentialsContainer` in a proxy, guards `get`/`create` based on `options.publicKey` + `options.mediation`, rejects with `DOMException("WebAuthn disabled", "NotAllowedError")`.
- Also handles the password-manager conflict: blocking native WebAuthn disables native passkey autofill, which on Chrome/Firefox can also disable third-party password managers' passkeys — solved via per-domain whitelisting.

### Microsoft-specific behavior

- `login.live.com` / `account.microsoft.com` nag pages ("Create a passkey", "Go passwordless") are ordinary pages that call `navigator.credentials.create()`/`get()`. Blocking `create()` stops the creation nag; blocking `get()` stops passkey login prompts. Microsoft then falls back to password + existing MFA.
- Microsoft's push is escalating: automatic passkey rollout for Entra/M365 tenants started 2026-09-01 (registration campaign nudges after MFA). Tenant admins can opt out temporarily via Graph (`passkeyDynamicMigration`), but that is server-side and irrelevant to a browser-level fix.
- Non-extension mitigations worth knowing (complementary, not replacements): registry `HKLM\...\Authentication\LogonUI\DisablePasswordless = 1`, Entra registration campaign disable. These do NOT stop website-initiated WebAuthn calls.

---

## 2. Decision point: use existing vs build our own

**Option A — Install and configure Disable-Passkeys (recommended first step).**
Zero code. Install from CWS/AMO or load from source. Configure: block modal + create globally, blacklist-mode, whitelist domains where a password manager passkey is actually wanted. Solved in an afternoon.

**Option B — Build our own minimal extension.**
Reasons to still do this: full control, no third-party update risk, no Ko-fi/promo pages, tailored UX (e.g. one-click "block Microsoft" preset), can be published under Studio Chop, learning value. The core is genuinely small (~150 lines for the engine + manifest + tiny popup).

**Recommendation:** Do A now for immediate relief; build B as the project if we want ownership. The plan below covers B, with A as the fallback at any time.

---

## 3. Proposed architecture (Option B)

**Name (working):** `passkey-shield` (or `block-passkeys`).

**Stack:** Vanilla JS, WebExtension Manifest V3, no build step, no dependencies. One codebase, two manifests (Chrome `manifest.chrome.json`, Firefox `manifest.firefox.json` with `browser_specific_settings.gecko`).

**Components:**

```
passkey-shield/
├── manifest.chrome.json
├── manifest.firefox.json
├── background/
│   └── sw.js              # config store, dynamic content-script registration, badge
├── engine/
│   └── patch.js           # MAIN-world WebAuthn blocker (single file, config via URL/messaging)
├── content/
│   └── relay.js           # ISOLATED-world bridge: forwards blocked-call events to background
├── popup/
│   ├── popup.html / popup.css / popup.js
├── options/               # (phase 2) domain list editor
└── icons/
```

**Blocking engine (the heart):**
- Redefine `Navigator.prototype`'s `credentials` getter; wrap `CredentialsContainer` in a proxy (same technique as the reference impl).
- Guard `get()`: reject when `options.publicKey` present (distinguish `mediation === 'conditional'` for autofill vs modal).
- Guard `create()`: reject when `options.publicKey` present.
- Reject with `new DOMException("Passkey blocked", "NotAllowedError")` — pages treat it like a user cancel and fall back gracefully.
- Non-WebAuthn credential types (password, federated, otp, identity) must pass through untouched.
- Must survive page's own re-wrapping attempts; keep prototype untouched otherwise.

**Per-site control:** background computes match patterns from the domain list and re-registers the content script with `matches`/`excludeMatches` on every settings change (no runtime messaging needed for the block decision itself — the injection pattern IS the config).

**Config (chrome.storage.sync):** `{ enabled, blockModal, blockConditional, blockCreate, mode: 'block'|'allow', domains: [] }`.

**Popup UI:** three toggles (login / autofill / create), on/off switch, current-domain quick allow/block. No emojis in UI copy (house style).

---

## 4. Step-by-step plan

### Task 1: Scaffold extension skeleton
- Create `~/Documents/passkey-shield/` with both manifests, empty `background/sw.js`, placeholder popup.
- Chrome manifest: MV3, `permissions: ["storage", "scripting"]`, `host_permissions: ["<all_urls>"]`, action popup, service worker.
- Firefox manifest: same + `browser_specific_settings`, `background.scripts` (MV3 in FF uses event page semantics).
- Verify: load unpacked in Chrome (`chrome://extensions`), no errors.

### Task 2: Blocking engine (TDD where testable)
- Write `engine/patch.js` implementing the `navigator.credentials` proxy/guard.
- Unit-test the guard logic in Node with a DOM stub (pattern we already use for vanilla JS tools): stub `Navigator.prototype`, `CredentialsContainer`, `DOMException`; assert get/create rejection matrix (modal/conditional/create × publicKey present/absent) and pass-through of non-publicKey credentials.
- Verify in browser: on https://webauthn.io/ attempt registration/login → must fail silently like a cancel; on a page using `navigator.credentials.get({password:...})` → must still work.

### Task 3: Background registration + config
- `sw.js`: default config, `chrome.storage.onChanged` → re-register content script (`world: MAIN`, `runAt: document_start`, `allFrames: true`, `excludeMatches` from domain list). Serialize re-registrations through a promise chain (concurrent unregister/register race).
- Domain-to-match-pattern helper: accept raw input (`login.microsoft.com`, `*.example.com`, URLs) → `https://*/*.example.com/*` style patterns; handle localhost/IP.
- Verify: toggle config → inspect `chrome.scripting.getRegisteredContentScripts()`.

### Task 4: Content relay + badge counter
- `relay.js` (ISOLATED world): listen for the engine's `disable-passkeys-intervention`-style CustomEvent, message background, increment per-day counter in `storage.local`, set action badge ("!" flash or count).
- Verify: blocked call on webauthn.io → badge increments.

### Task 5: Popup UI
- Three toggles + master switch + current-site quick action. Plain copy, no emojis, light/dark via `prefers-color-scheme`.
- Verify: manual click-through; config changes take effect on next navigation (and on soft reload via re-injection where possible).

### Task 6: Microsoft preset + real-world verification
- Ship a one-click preset that adds `login.microsoftonline.com`, `login.live.com`, `account.microsoft.com` to the block list (they are the worst offenders; blocking globally covers them anyway, preset is for allowlist mode users).
- Live test matrix on real accounts:
  - `login.live.com` password login → no passkey nag, no autofill passkey entries.
  - `account.microsoft.com` security page → no create-passkey interstitial.
  - Google account, GitHub (with password manager passkey whitelisted) → still usable there if whitelisted.
  - webauthn.io → blocked when enabled.
- Cross-browser: Chrome + Firefox (and one Chromium derivative, e.g. Brave/Edge).

### Task 7: Packaging + (optional) publishing
- Zip for CWS; `web-ext lint` + sign/build for AMO. Decide publish vs GitHub-only install later.

---

## 5. Tests / validation

- Node unit tests for the engine guard matrix and domain-pattern parser (`node --test`, DOM stub, no browser needed).
- Manual browser matrix (Task 6) is the real acceptance test — passkey prompts are UI behavior.
- Regression check: password autofill and normal `credentials.get({password})` / `credentials.store()` must be untouched.

## 6. Risks / tradeoffs / open questions

- **Password-manager passkeys:** blocking native WebAuthn can also block 1Password/Bitwarden passkey flows on some browsers (Chrome with conflicting extensions, Firefox). Mitigation: per-domain whitelist. Open question: does Dan use passkeys in a password manager anywhere? (Determines default mode: block-all vs block-with-whitelist.)
- **Firefox MV3 differences:** `world: "MAIN"` support and dynamic `scripting.registerContentScripts` differ from Chrome; may need the engine injected as a regular content script with `wrappedJSObject` export or a manifest-declared MAIN-world script. Budget extra time for FF.
- **Site breakage:** a few sites hard-fail when WebAuthn rejects unexpectedly (rare; most treat NotAllowedError as cancel). Whitelist is the escape hatch.
- **Arms race:** Microsoft could detect the patched `credentials` object (e.g. `toString` checks). Low risk; the reference impl has operated through multiple Chrome versions.
- **Update churn:** browser API changes (like the flags removal) can break assumptions; keep the engine tiny and isolated.
- **Scope creep:** resist building a full passkey vault (FenkoHQ territory). YAGNI — this tool only blocks.

## 7. Immediate next actions (when we pick this up)

1. (5 min) Option A today: install Disable-Passkeys from CWS/AMO, block modal + create globally → instant relief.
2. Decide Option B go/no-go.
3. If go: scaffold repo, Task 1–2 first (engine is the only hard part).
