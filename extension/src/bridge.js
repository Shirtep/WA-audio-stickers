// Puente (mundo aislado de la extensión):
// - guarda el registro en chrome.storage.local (sobrevive a recargas, se ve en la página de registro);
// - pasa a la página la orden de abrir el panel (botón de la extensión) y avisa al fondo.
(() => {
  const MAX_ENTRIES = 5000;
  const LANGS = ["es", "en", "pt"]; // mismos idiomas que SUPPORTED en i18n.js
  let queue = [];
  let timer = null;
  let writing = Promise.resolve();

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    const batch = queue;
    queue = [];
    if (!batch.length) return writing;
    writing = writing.then(() => new Promise((resolve) => {
      chrome.storage.local.get({ log: [] }, (res) => {
        let log = (res.log || []).concat(batch);
        if (log.length > MAX_ENTRIES) log = log.slice(log.length - MAX_ENTRIES);
        chrome.storage.local.set({ log }, resolve);
      });
    }));
    return writing;
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.__waas === "log" && d.entry) {
      queue.push(d.entry);
      if (!timer) timer = setTimeout(flush, 400);
    } else if (d.__waas === "getLog") {
      flush().then(() => {
        chrome.storage.local.get({ log: [] }, (res) => {
          window.postMessage({ __waas: "logResponse", reqId: d.reqId, log: res.log || [] }, location.origin);
        });
      });
    } else if (d.__waas === "clearLog") {
      queue = [];
      writing = writing.then(() => new Promise((r) => chrome.storage.local.set({ log: [] }, r)));
    } else if (d.__waas === "openLog") {
      chrome.runtime.sendMessage({ waas: "openLog" }).catch(() => {});
    } else if (d.__waas === "uiReady") {
      chrome.runtime.sendMessage({ waas: "pageReady" }).catch(() => {});
    } else if (d.__waas === "setLang" && LANGS.includes(d.lang)) {
      chrome.storage.local.set({ lang: d.lang });
    } else if (d.__waas === "getLang") {
      // El panel pregunta al arrancar: el idioma elegido en la página de registro manda.
      chrome.storage.local.get({ lang: null }, (res) => {
        if (LANGS.includes(res.lang)) window.postMessage({ __waas: "langChanged", lang: res.lang }, location.origin);
      });
    }
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.lang && LANGS.includes(changes.lang.newValue)) {
      window.postMessage({ __waas: "langChanged", lang: changes.lang.newValue }, location.origin);
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.waas === "togglePanel") window.postMessage({ __waas: "togglePanel" }, location.origin);
  });

  window.addEventListener("pagehide", () => { flush(); });
})();

// El enlace se introduce en un diálogo del navegador desde el mundo aislado.
// Un postMessage de la página nunca puede iniciar una descarga.
(() => {
  let active = false;
  window.addEventListener("click", (event) => {
    const button = event.composedPath()[0];
    const target = button.dataset?.waasVideo;
    if (!event.isTrusted || !target || active || button.disabled ||
        button.getRootNode().host?.id !== "waas-root") return;
    const url = window.prompt(button.title)?.trim();
    if (!url) return;
    active = true;
    const post = (data) => window.postMessage({ __waas: "video", target, ...data }, location.origin);
    post({ start: true });
    const chunks = [];
    let port;
    const cancel = (ev) => {
      if (ev.source === window && ev.data?.__waas === "cancelVideo") finish({ error: "cancel" });
    };
    const timer = setTimeout(() => finish({ error: "timeout" }), 330000);
    let ended = false;
    function finish(data) {
      if (ended) return;
      ended = true;
      active = false;
      clearTimeout(timer);
      window.removeEventListener("message", cancel);
      port?.disconnect();
      post(data);
    }
    window.addEventListener("message", cancel);
    try {
      port = chrome.runtime.connect({ name: "video" });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish({ error: "host" });
      });
      port.onMessage.addListener(({ chunk, done, name, error }) => {
        if (error) return finish({ error });
        if (chunk) chunks.push(Uint8Array.fromBase64(chunk));
        if (done) finish({ file: new File(chunks, name, { type: "video/mp4" }) });
      });
      port.postMessage({ url });
    } catch { finish({ error: "host" }); }
  }, true);
})();
