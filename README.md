# Passkey Shield

Browser extension that blocks passkey (WebAuthn) prompts: login popups, autofill suggestions, and "create a passkey" nudges. Built for people who are tired of Microsoft accounts (and others) pushing passkeys into every login.

Works on Chrome, Chromium, Opera, Edge, Brave, Vivaldi and Firefox 140+ (desktop) / 142+ (Android).

## Download prebuilt

Grab the ready-to-load zips from the [latest release](https://github.com/ChopCookies/passkey-shield/releases/latest):

- `passkey-shield-firefox.zip` — Firefox (also the file to submit/sign on AMO)
- `passkey-shield-chromium.zip` — Chrome, Edge, Brave, Vivaldi, Chromium
- `passkey-shield-opera.zip` — Opera

The `dist/` folder in this repo contains the same builds unpacked.

## How it works

Every passkey prompt is the browser's response to a JavaScript call from the page: `navigator.credentials.get()` or `navigator.credentials.create()` with a `publicKey` option. Passkey Shield injects a tiny script into every page (MAIN world, `document_start`) that replaces `navigator.credentials` with a guarded proxy. WebAuthn calls are rejected with a `NotAllowedError` before the browser's native dialog ever appears; the page just sees a "user cancelled" failure and falls back to password + MFA. Non-WebAuthn credential types (password, federated, OTP, identity) pass through untouched.

## What is blocked (independently toggleable)

- **Passkey login prompts** — `credentials.get()`, modal (`mediation: "optional"`)
- **Passkey autofill** — `credentials.get()`, `mediation: "conditional"` (passkey entries in username/password fields)
- **Passkey creation nudges** — `credentials.create()`

## Install (unpacked, while private)

### Chrome / Edge / Brave / Vivaldi / Chromium
1. Run `python3 tools/build.py` (or use the prebuilt `dist/chromium/`)
2. Open `chrome://extensions`
3. Enable **Developer mode** (top right)
4. Click **Load unpacked**, select `dist/chromium/`

### Opera
Same as Chrome, but select `dist/opera/` and load via `opera://extensions` (Developer mode).

> **Important:** load the **opera** or **chromium** build in Opera, never the
> firefox zip. Both Chromium-format manifests now also work if you mix them up
> (the Firefox manifest additionally declares a `service_worker`), but the
> dedicated opera build is the tested path.

### Firefox
1. Open `about:debugging#/runtime/this-moment`
2. Click **Load Temporary Add-on**, pick `manifest.json` inside `dist/firefox/`
   (or install `dist/passkey-shield-firefox.zip` via the same dialog)

Temporary add-ons are removed when Firefox closes. For a persistent install, the zip can be signed on [addons.mozilla.org](https://addons.mozilla.org/developers/) (self-distribution signing is free and does not require store listing).

The Firefox manifest declares `data_collection_permissions: required ["none"]` (the extension collects and transmits nothing), as mandatory for AMO submissions since November 2025.

## Usage

Click the toolbar icon:

- **Blocking active** — master switch
- **Block** — the three independent toggles (login / autofill / creation)
- **Scope** — either block everywhere except listed domains (whitelist escape hatch for password-manager passkeys), or block only on listed domains
- **Current site** — one click to add/remove the site you are on
- The badge shows how many passkey attempts have been blocked

Changes apply on **Save** and take effect on the next page load (reload open tabs to apply immediately).

## Recommended setup for Microsoft accounts

Default settings already block everything everywhere. If a site's passkey flow is one you actually want (e.g. your password manager's own passkeys), add that domain to the exception list.

## Development

```
node --test tests/engine.test.mjs          # unit tests (engine + domain parser)
python3 tools/build.py                     # build dist/chromium, dist/opera, dist/firefox
.venv/bin/python tools/browser_test.py     # real-browser verification (needs playwright)
node tools/gen-engine.mjs                  # regenerate engine patch files
python3 tools/make_icons.py                # regenerate icons
```

The browser test loads the built extension into headless Chromium, serves a local test page, and verifies that all three WebAuthn call types are blocked by the extension (rejection message check), that password credentials still reach the native implementation, that the engine is injected in the MAIN world, that the blocked counter increments, and that the popup loads.

## Structure

```
src/
  engine/        7 generated patch files (one per toggle combination)
  background/    service worker / event page: config -> dynamic registration
  content/       ISOLATED-world relay (blocked-call events -> badge counter)
  popup/         UI (button-based, changes apply on Save)
  shared/        domain parsing + patch-file selection (inlined at build)
  manifest.chromium.json / manifest.firefox.json
tools/           build, tests, generators
```

## License

MIT
