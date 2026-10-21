// Generates the 7 engine patch files (one per toggle combination) from a
// single template. Config is baked into the file choice because
// scripting.registerContentScripts only injects static files.
// Run: node tools/gen-engine.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src", "engine");
mkdirSync(outDir, { recursive: true });

const TEMPLATE = `(() => {
  "use strict";
  if (window.__passkey_shield__) { return; }
  window.__passkey_shield__ = true;

  const TARGET_MODAL = __MODAL__;
  const TARGET_CONDITIONAL = __CONDITIONAL__;
  const TARGET_CREATE = __CREATE__;
  // The optional synchronous MAIN bootstrap selects this orthogonal boolean via
  // registration file order, avoiding 14 variants or a storage/message race.
  const TARGET_HIDE = window.__ps_hide__ === true;

  const report = () => {
    try { window.dispatchEvent(new CustomEvent("passkey-shield-blocked")); } catch (_) {}
  };

  const hitsGet = (options) =>
    options && options.mediation === "conditional" ? TARGET_CONDITIONAL : TARGET_MODAL;

  const guard = (call, hits) => function (options) {
    if (options && options.publicKey && hits(options)) {
      report();
      return Promise.reject(new DOMException("Passkey blocked by Passkey Shield", "NotAllowedError"));
    }
    return call.call(this, options);
  };

  // Feature hiding cannot stop sites that ignore detection or saved native API
  // references. Keep the rejection guards as a separate best-effort backstop.
  if (TARGET_HIDE) {
    try {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true, writable: true, value: undefined
      });
    } catch (_) {}
  }

  try {
    const containerProto = globalThis.CredentialsContainer && globalThis.CredentialsContainer.prototype;
    if (containerProto) {
      for (const [name, hits] of [["get", hitsGet], ["create", () => TARGET_CREATE]]) {
        const slot = Object.getOwnPropertyDescriptor(containerProto, name);
        if (slot && typeof slot.value === "function") {
          Object.defineProperty(containerProto, name, {
            ...slot, value: guard(slot.value, hits)
          });
        }
      }
    }
  } catch (_) {}

  try {
    const navProto = globalThis.Navigator && globalThis.Navigator.prototype;
    if (!navProto || navProto.__ps_watched__) { return; }
    const slot = Object.getOwnPropertyDescriptor(navProto, "credentials");
    if (!slot || !slot.configurable || typeof slot.get !== "function") { return; }

    const nativeGetter = slot.get;
    const proxies = new WeakMap();

    const wrap = (container) => {
      if (!container) { return container; }
      const cached = proxies.get(container);
      if (cached) { return cached; }
      const proxy = Object.create(Object.getPrototypeOf(container));
      const set = (name, value) => Object.defineProperty(proxy, name, {
        value: value, configurable: true, writable: true, enumerable: false
      });
      set("get", guard(container.get.bind(container), hitsGet));
      set("create", guard(container.create.bind(container), () => TARGET_CREATE));
      for (const method of ["store", "preventSilentAccess", "isAutoSaved"]) {
        if (typeof container[method] === "function") { set(method, container[method].bind(container)); }
      }
      proxies.set(container, proxy);
      return proxy;
    };

    Object.defineProperty(navProto, "credentials", {
      configurable: true,
      enumerable: slot.enumerable,
      get() { return TARGET_HIDE ? null : wrap(nativeGetter.call(this)); }
    });
    navProto.__ps_watched__ = true;
  } catch (_) {}
})();
`;

const combos = [
  { file: "patch_all.js", m: true, c: true, r: true },
  { file: "patch_modal_conditional.js", m: true, c: true, r: false },
  { file: "patch_modal_create.js", m: true, c: false, r: true },
  { file: "patch_conditional_create.js", m: false, c: true, r: true },
  { file: "patch_modal.js", m: true, c: false, r: false },
  { file: "patch_conditional.js", m: false, c: true, r: false },
  { file: "patch_create.js", m: false, c: false, r: true }
];

for (const combo of combos) {
  const code = TEMPLATE
    .replace("__MODAL__", String(combo.m))
    .replace("__CONDITIONAL__", String(combo.c))
    .replace("__CREATE__", String(combo.r));
  writeFileSync(join(outDir, combo.file), code);
  console.log("wrote src/engine/" + combo.file);
}
console.log("done: 7 engine files");
