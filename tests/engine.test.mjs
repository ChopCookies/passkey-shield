// Passkey Shield - unit tests for the engine guard logic and domain parser.
// Runs in Node with a DOM stub (no browser needed).
// Run: node --test tests/engine.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";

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
const coreFn = new Function(coreCode + "\nreturn { psNormalizeHost, psToPattern, psDomainPatterns, psPickPatchFile, psSiteOverrides, psHostInScope, psValidateDomains }; ");
const { psNormalizeHost, psToPattern, psDomainPatterns, psPickPatchFile,
  psSiteOverrides, psHostInScope, psValidateDomains } = coreFn();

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

for (const [raw, expected] of [
  ["[::1]", "::1"],
  ["[2001:db8::1]", "2001:db8::1"],
  ["2001:0DB8:0:0:0:0:0:1", "2001:db8::1"],
  ["[::ffff:192.0.2.1]:443", "::ffff:c000:201"],
  ["[::::]", null], ["::::", null], ["[::1]junk", null],
  ["[2001:db8::1]:443junk", null], ["[::1]:65536", null],
  ["[::1", null], ["[example.com]", null], ["[1:2:3:4:5:6:7:8:9]", null]
]) {
  test("IPv6 validation: " + raw, () => {
    assert.equal(psNormalizeHost(raw), expected);
    assert.equal(psToPattern(raw), expected ? "*://[" + expected + "]/*" : null);
    if (expected) { assert.equal(psNormalizeHost(expected), expected); }
  });
}

test("canonical hosts: trailing dots, case and IPv6 round trips", () => {
  assert.equal(psNormalizeHost("Example.COM."), "example.com");
  assert.equal(psNormalizeHost("https://Example.COM.:443/path"), "example.com");
  assert.equal(psNormalizeHost("*.Example.COM."), "*.example.com");
  assert.equal(psToPattern("example.com."), "*://example.com/*");
  assert.equal(psNormalizeHost("example.com.."), null);
  assert.equal(psNormalizeHost("999.999.999.999"), null);
  assert.equal(psNormalizeHost("example.com:bad"), null);
  assert.equal(psNormalizeHost(null), null);
});

test("domain edits: validate the entire list before persistence/apply", () => {
  assert.deepEqual(psValidateDomains(["Example.COM.", "example.com", "[::1]"]), ["example.com", "::1"]);
  assert.throws(() => psValidateDomains(["example.com", "[::::]"]), /Invalid domain/);
  assert.throws(() => psValidateDomains([null]), /Invalid domain/);
  assert.throws(() => psValidateDomains("example.com"), /Invalid domain list/);
});

test("overrides: null/malformed values and invalid host keys are discarded", () => {
  const raw = {
    "example.com": null, "array.com": [], "string.com": "yes",
    "empty.com": {}, "wrong.com": { blockModal: "false" },
    "[::::]": { blockModal: false }, "[::1]junk": { blockCreate: true },
    "*.example.com": { blockModal: false }, "https://example.com": { blockModal: false },
    "example.com:443": { blockModal: false },
    "Good.COM.": { blockModal: false, blockConditional: 1, unknown: true },
    "[2001:0db8::1]": { blockCreate: true }, "::1": { blockConditional: false }
  };
  const clean = psSiteOverrides(raw);
  assert.deepEqual(Object.keys(clean).sort(), ["2001:db8::1", "::1", "good.com"]);
  assert.deepEqual(clean["good.com"], { blockModal: false });
  assert.deepEqual(clean["2001:db8::1"], { blockCreate: true });
  assert.deepEqual(psSiteOverrides(clean), clean);
  for (const bad of [null, [], 42, "bad"]) {
    assert.equal(Object.keys(psSiteOverrides(bad)).length, 0);
  }
});

test("scope: wildcard apex/subdomain boundaries and both modes", () => {
  for (const mode of ["custom", "everywhere"]) {
    const cfg = { mode, domains: ["*.example.com.", "[::1]"] };
    for (const host of ["example.com", "login.example.com", "deep.login.example.com", "Example.COM.", "::1", "[::1]"]) {
      assert.equal(psHostInScope(host, cfg), mode === "custom", host);
    }
    for (const host of ["badexample.com", "example.com.evil", "other.com", "2001:db8::1"]) {
      assert.equal(psHostInScope(host, cfg), mode !== "custom", host);
    }
    assert.equal(psHostInScope("[::::]", cfg), false);
  }
  assert.equal(psHostInScope("sub.example.com", { mode: "custom", domains: ["example.com"] }), false);
});

// ---------- isolated background API stub ----------
async function workerHarness(initial = {}, registered = []) {
  let cfg = structuredClone(initial);
  let scripts = structuredClone(registered);
  const operations = [];
  const listeners = {};
  const failures = { register: false, partialRegister: false, teardown: false };
  const event = (name) => ({ addListener(fn) { listeners[name] = fn; } });
  const chrome = {
    storage: {
      sync: {
        async get(defaults) { return structuredClone(Object.assign({}, defaults, cfg)); },
        async set(values) { Object.assign(cfg, structuredClone(values)); }
      },
      local: { async get(defaults) { return defaults; } },
      onChanged: event("changed")
    },
    scripting: {
      async getRegisteredContentScripts() { return structuredClone(scripts); },
      async registerContentScripts(batch) {
        operations.push(["register", scripts.length]);
        if (failures.register) {
          failures.register = false;
          if (failures.partialRegister) { scripts.push(structuredClone(batch[0])); }
          throw new Error("Rejected batch");
        }
        assert.ok(batch.every((s) => !scripts.some((r) => r.id === s.id)), "no duplicate IDs");
        scripts.push(...structuredClone(batch));
      },
      async unregisterContentScripts({ ids }) {
        operations.push(["unregister", scripts.length]);
        if (failures.teardown) {
          failures.teardown = false;
          scripts = scripts.filter((s) => s.id !== ids[0]);
          throw new Error("Partial teardown");
        }
        scripts = scripts.filter((s) => !ids.includes(s.id));
        operations.push(["remaining", scripts.length]);
      }
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    runtime: {
      id: "test", getURL: (path) => "chrome-extension://test/" + path,
      onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message")
    }
  };
  const context = createContext({ chrome, URL, console: { error() {} } });
  runInContext(coreCode + "\n" + readFileSync(join(root, "src/background/sw.js"), "utf8") +
    "\nglobalThis.worker = { schedule: psSchedule, settled: () => psChain };", context);
  await new Promise(setImmediate);
  await context.worker.settled();
  return {
    ...context.worker, operations, failures, listeners,
    scripts: () => structuredClone(scripts),
    set(values) { Object.assign(cfg, structuredClone(values)); }
  };
}

test("worker: malformed domain aborts before teardown; invalid overrides cannot poison batch", async () => {
  const worker = await workerHarness();
  const good = worker.scripts();
  worker.operations.length = 0;
  worker.set({ domains: ["[::::]"] });
  await assert.rejects(worker.schedule(), /Invalid domain/);
  assert.deepEqual(worker.scripts(), good);
  assert.equal(worker.operations.length, 0);
  worker.set({ domains: [], siteOverrides: { "[::::]": { blockModal: false }, "example.com": null } });
  await worker.schedule();
  assert.deepEqual(worker.scripts(), good);
});

test("worker: rejected replacement retains last-known-good, then queue recovers", async () => {
  const worker = await workerHarness();
  const good = worker.scripts();
  worker.set({ blockCreate: false });
  worker.failures.register = true;
  await assert.rejects(worker.schedule(), /Rejected batch/);
  assert.deepEqual(worker.scripts(), good);
  await worker.schedule();
  assert.ok(worker.scripts().some((s) => s.js.includes("engine/patch_modal_conditional.js")));
  assert.ok(worker.operations.filter(([op]) => op === "remaining").every(([, n]) => n > 0));
});

test("worker: partial registration and partial teardown restore last-known-good", async () => {
  for (const kind of ["partialRegister", "teardown"]) {
    const worker = await workerHarness();
    const good = worker.scripts();
    worker.set({ blockModal: false });
    worker.failures[kind] = true;
    worker.failures.register = kind === "partialRegister";
    await assert.rejects(worker.schedule(), /Rejected batch|Partial teardown/);
    assert.deepEqual(worker.scripts().sort((a, b) => a.id.localeCompare(b.id)),
      good.sort((a, b) => a.id.localeCompare(b.id)));
    await worker.schedule();
    assert.equal(worker.scripts().length, good.length);
  }
});

test("worker: storage notification + explicit apply coalesce; repeated applies are no-ops", async () => {
  const worker = await workerHarness();
  worker.operations.length = 0;
  worker.set({ blockConditional: false });
  worker.listeners.changed({ blockConditional: {} }, "sync");
  const reply = new Promise((resolve) => {
    worker.listeners.message({ type: "applyConfig" }, { id: "test" }, resolve);
  });
  await worker.schedule();
  assert.equal((await reply).ok, true);
  assert.equal(worker.operations.filter(([op]) => op === "register").length, 1);
  assert.equal(worker.operations.filter(([op]) => op === "unregister").length, 1);
  await worker.schedule();
  assert.equal(worker.operations.filter(([op]) => op === "register").length, 1);
});

test("worker: startup reuses persisted plan and leaves unrelated registrations alone", async () => {
  const first = await workerHarness();
  const unrelated = { id: "other-extension", matches: ["<all_urls>"], js: ["other.js"] };
  const second = await workerHarness({}, [...first.scripts(), unrelated]);
  assert.equal(second.operations.length, 0);
  second.set({ enabled: false });
  await second.schedule();
  assert.deepEqual(second.scripts(), [unrelated]);
});

// ---------- popup initialization/validation stub ----------
function popupHarness({ storageGate, tabsGate, failStorage = false, failTabs = false, cfg = {}, url = "https://example.com/" } = {}) {
  const html = readFileSync(join(root, "src/popup/popup.html"), "utf8");
  const elements = Object.create(null);
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    elements[match[1]] = { disabled: /\bdisabled\b/.test(match[0]), hidden: /\bhidden\b/.test(match[0]),
      checked: false, value: "", textContent: "" };
  }
  let stored = structuredClone(cfg);
  const writes = [];
  const radios = { everywhere: { checked: false, value: "everywhere" }, custom: { checked: false, value: "custom" } };
  const document = {
    getElementById: (id) => elements[id],
    querySelector(selector) {
      if (selector.endsWith(":checked")) { return Object.values(radios).find((r) => r.checked); }
      return radios[/value="([^"]+)"/.exec(selector)?.[1]] || null;
    },
    querySelectorAll() { return []; },
    addEventListener() {}
  };
  const chrome = {
    storage: {
      sync: {
        async get(defaults) {
          if (storageGate) { await storageGate; }
          if (failStorage) { throw new Error("Storage failed"); }
          return structuredClone(Object.assign({}, defaults, stored));
        },
        async set(value) { writes.push(structuredClone(value)); Object.assign(stored, structuredClone(value)); }
      },
      local: { async get(defaults) { return defaults; } },
      onChanged: { addListener() {} }
    },
    tabs: { async query() {
      if (tabsGate) { await tabsGate; }
      if (failTabs) { throw new Error("Tabs failed"); }
      return [{ url }];
    } },
    runtime: { async sendMessage() { return { ok: true }; } }
  };
  const context = createContext({ chrome, document, URL });
  runInContext(coreCode + "\n" + readFileSync(join(root, "src/popup/popup.js"), "utf8") +
    "\nglobalThis.popup = { init, hostOf, showSite };", context);
  return { ...context.popup, elements, writes };
}

test("popup: HTML and handlers prevent saving before/during config and active-host initialization", async () => {
  let releaseStorage, releaseTabs;
  const storageGate = new Promise((resolve) => { releaseStorage = resolve; });
  const tabsGate = new Promise((resolve) => { releaseTabs = resolve; });
  const popup = popupHarness({ storageGate, tabsGate });
  for (const id of ["save", "siteBtn", "saveSite", "clearSite", "reset"]) {
    assert.equal(popup.elements[id].disabled, true, id);
    await popup.elements[id].onclick();
  }
  assert.equal(popup.writes.length, 0);
  const initializing = popup.init();
  await popup.elements.save.onclick();
  releaseStorage();
  await new Promise(setImmediate);
  assert.equal(popup.elements.enabled.checked, true);
  assert.equal(popup.elements.save.disabled, true);
  await popup.elements.save.onclick();
  assert.equal(popup.writes.length, 0);
  releaseTabs();
  await initializing;
  assert.equal(popup.elements.save.disabled, false);
  await popup.elements.save.onclick();
  assert.equal(popup.writes.length, 1);
  assert.equal(popup.writes[0].enabled, true);
});

test("popup: initialization failures retain disabled mutation buttons and offer retry", async () => {
  for (const failure of ["failStorage", "failTabs"]) {
    const popup = popupHarness({ [failure]: true });
    await popup.init();
    for (const id of ["save", "siteBtn", "saveSite", "clearSite", "reset"]) {
      assert.equal(popup.elements[id].disabled, true);
      await popup.elements[id].onclick();
    }
    assert.equal(popup.writes.length, 0);
    assert.equal(popup.elements.retry.hidden, false);
  }
});

test("popup: malformed domains are surfaced before persistence", async () => {
  const popup = popupHarness();
  await popup.init();
  popup.elements.domains.value = "example.com\n[::::]";
  await popup.elements.save.onclick();
  assert.equal(popup.writes.length, 0);
  assert.match(popup.elements.status.textContent, /Invalid domain/);
});

test("popup: overrides share sanitizer and active hosts use canonical keys", async () => {
  for (const entry of [null, [], "bad", {}, { blockModal: "false" }]) {
    const popup = popupHarness({ cfg: { siteOverrides: { "example.com": entry } } });
    await popup.init();
    assert.equal(popup.elements.save.disabled, false);
    assert.equal(popup.elements.siteStatus.textContent, "Using global settings");
    assert.equal(popup.elements.siteModal.checked, true);
  }
  for (const [url, host] of [["https://Example.COM./", "example.com"], ["https://[2001:db8::1]/", "2001:db8::1"]]) {
    const popup = popupHarness({ url });
    await popup.init();
    assert.equal(popup.hostOf(url), host);
    popup.elements.siteModal.checked = false;
    await popup.elements.saveSite.onclick();
    assert.equal(popup.writes[0].siteOverrides[host].blockModal, false);
    assert.equal(popup.elements.siteStatus.textContent, "Site override saved");
  }
});
