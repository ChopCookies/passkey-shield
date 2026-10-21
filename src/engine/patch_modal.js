(() => {
  "use strict";
  if (window.__passkey_shield__) { return; }
  window.__passkey_shield__ = true;

  const TARGET_MODAL = true;
  const TARGET_CONDITIONAL = false;
  const TARGET_CREATE = false;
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
