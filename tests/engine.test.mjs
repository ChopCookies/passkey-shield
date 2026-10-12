// Passkey Shield - unit tests for the engine guard logic and domain parser.
// Runs in Node with a DOM stub (no browser needed).
// Run: node --test tests/engine.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- minimal DOM stub ----------
class PSDOMException extends Error {
  constructor(msg, name) { super(msg); this.name = name; }
}

function installStub() {
  const calls = [];
  const container = {
    get(options) { calls.push(["get", options]); return Promise.resolve("native-get"); },
    create(options) { calls.push(["create", options]); return Promise.resolve("native-create"); },
    store() { return Promise.resolve("native-store"); },
    preventSilentAccess() { return Promise.resolve(); }
  };
  class NavigatorStub {}
  Object.defineProperty(NavigatorStub.prototype, "credentials", {
    configurable: true,
    enumerable: true,
    get() { return container; }
  });
  globalThis.DOMException = PSDOMException;
  globalThis.Navigator = NavigatorStub;
  globalThis.window = {
    __passkey_shield__: false,
    dispatchEvent: () => true
  };
  return { container, calls, NavigatorStub };
}

function loadPatch(file) {
  const code = readFileSync(join(root, "src", "engine", file), "utf8");
  new Function(code)();
}

// ---------- engine guard matrix ----------
for (const file of ["patch_all.js", "patch_modal.js", "patch_conditional.js",
  "patch_create.js", "patch_modal_conditional.js", "patch_modal_create.js",
  "patch_conditional_create.js"]) {

  test(`engine ${file}: rejection matrix`, async () => {
    const stub = installStub();
    loadPatch(file);

    // Determine targets from the file header constants.
    const m = /const TARGET_MODAL = (true|false)/.exec(codeOf(file))[1] === "true";
    const c = /const TARGET_CONDITIONAL = (true|false)/.exec(codeOf(file))[1] === "true";
    const r = /const TARGET_CREATE = (true|false)/.exec(codeOf(file))[1] === "true";

    const nav = new stub.NavigatorStub();
    const creds = nav.credentials;

    // modal get
    if (m) {
      await assert.rejects(creds.get({ publicKey: {} }), (e) => e.name === "NotAllowedError");
    } else {
      assert.equal(await creds.get({ publicKey: {} }), "native-get");
    }
    // conditional get (autofill)
    if (c) {
      await assert.rejects(creds.get({ publicKey: {}, mediation: "conditional" }),
        (e) => e.name === "NotAllowedError");
    } else {
      assert.equal(await creds.get({ publicKey: {}, mediation: "conditional" }), "native-get");
    }
    // create
    if (r) {
      await assert.rejects(creds.create({ publicKey: {} }), (e) => e.name === "NotAllowedError");
    } else {
      assert.equal(await creds.create({ publicKey: {} }), "native-create");
    }
    // non-WebAuthn credential types always pass through
    assert.equal(await creds.get({ password: true }), "native-get");
    assert.equal(await creds.get({ otp: { code: "123456" } }), "native-get");
    assert.equal(await creds.get({ identity: {} }), "native-get");
    assert.equal(await creds.create({ password: true }), "native-create");
    // plain get with no options: must not throw a guard rejection
    assert.equal(await creds.get(), "native-get");
    // native calls actually reached the container when not blocked
    assert.ok(stub.calls.length > 0);
  });
}

function codeOf(file) {
  return readFileSync(join(root, "src", "engine", file), "utf8");
}

test("engine: prototype marked, double-inject is a no-op", () => {
  installStub();
  loadPatch("patch_all.js");
  const before = Object.getOwnPropertyDescriptor(globalThis.Navigator.prototype, "credentials").get;
  loadPatch("patch_all.js"); // second injection must not re-wrap
  const after = Object.getOwnPropertyDescriptor(globalThis.Navigator.prototype, "credentials").get;
  assert.equal(before, after);
});

test("engine: proxy preserves the container's prototype chain", () => {
  const stub = installStub();
  loadPatch("patch_all.js");
  const creds = new globalThis.Navigator().credentials;
  // The proxy must sit on the same prototype as the native container so
  // `instanceof CredentialsContainer` and method lookups keep working.
  assert.equal(
    Object.getPrototypeOf(creds),
    Object.getPrototypeOf(stub.container)
  );
  // methods resolve through the chain
  assert.equal(typeof creds.get, "function");
  assert.equal(typeof creds.create, "function");
  assert.equal(typeof creds.store, "function");
});

// ---------- domain parser (shared/core.js) ----------
// Load as plain script text and eval in this scope to grab the globals.
const coreCode = readFileSync(join(root, "src", "shared", "core.js"), "utf8");
const coreFn = new Function(coreCode + "\nreturn { psNormalizeHost, psToPattern, psDomainPatterns, psPickPatchFile };");
const { psNormalizeHost, psToPattern, psDomainPatterns, psPickPatchFile } = coreFn();

test("psNormalizeHost: accepts plain domains", () => {
  assert.equal(psNormalizeHost("login.microsoftonline.com"), "login.microsoftonline.com");
  assert.equal(psNormalizeHost("https://login.live.com/path?q=1#f"), "login.live.com");
  assert.equal(psNormalizeHost("  Account.Microsoft.COM "), "account.microsoft.com");
});

test("psNormalizeHost: handles wildcard, port, userinfo, IPv6", () => {
  assert.equal(psNormalizeHost("*.example.com"), "*.example.com");
  assert.equal(psNormalizeHost("example.com:8080"), "example.com");
  assert.equal(psNormalizeHost("user@example.com"), "example.com");
  assert.equal(psNormalizeHost("[2001:db8::1]:443"), "2001:db8::1");
  assert.equal(psNormalizeHost("localhost"), "localhost");
});

test("psNormalizeHost: rejects garbage", () => {
  assert.equal(psNormalizeHost(""), null);
  assert.equal(psNormalizeHost("not a domain"), null);
  assert.equal(psNormalizeHost("-bad-.com"), null);
  assert.equal(psNormalizeHost("exa mple.com"), null);
});

test("psDomainPatterns: dedupes and maps to match patterns", () => {
  const pats = psDomainPatterns(["login.live.com", "https://login.live.com/x", "foo bar"]);
  assert.deepEqual(pats, ["*://login.live.com/*"]);
  assert.deepEqual(psDomainPatterns([]), []);
});

test("psToPattern", () => {
  assert.equal(psToPattern("example.com"), "*://example.com/*");
  assert.equal(psToPattern(null), null);
});

test("psPickPatchFile: all combinations", () => {
  assert.equal(psPickPatchFile({ blockModal: true, blockConditional: true, blockCreate: true }), "engine/patch_all.js");
  assert.equal(psPickPatchFile({ blockModal: true, blockConditional: false, blockCreate: false }), "engine/patch_modal.js");
  assert.equal(psPickPatchFile({ blockModal: false, blockConditional: true, blockCreate: true }), "engine/patch_conditional_create.js");
  assert.equal(psPickPatchFile({ blockModal: false, blockConditional: false, blockCreate: false }), null);
});
