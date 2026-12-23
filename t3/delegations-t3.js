// delegations-t3.js — «Delegations» inside T3 Code.
//
// Loaded by the custom T3 frontend prepared by t3/frontend-t3.mjs (View -> Use Custom
// Frontend…). t3/frontend-t3.mjs substitutes the UI port and token when copying it.
//
// What it does:
//   * Adds «Delegations» to the surface launcher of T3's right panel («Open a
//     surface»), with its key, just like Browser, Files or Side chat.
//   * When chosen, the full delegations interface (rules, settings, models,
//     conversations, destinations) fills that panel. The interface is the same loopback web as
//     ever, served by delegations-ui on 127.0.0.1, in an iframe that only T3 can
//     embed (frame-ancestors t3code:).
//   * Ctrl+Alt+D opens or closes it from anywhere (docked on the right).
//   * Passes T3's theme colors to the interface and passes them again if they change.
//   * Its labels follow T3's language (Spanish or English).
//
// It does not touch the React tree except to add a row to the launcher; the panel is its own
// overlaid element that follows the launcher's position and hides when T3 removes it.
(() => {
  "use strict";
  if (window.__delegationsT3) return;
  window.__delegationsT3 = true;
  // Desktop app only: from another device, 127.0.0.1 is not this machine.
  if (!window.desktopBridge) return;

  const PORT = Number("__ABLITERATED_OPTIMIZER_PORT__");
  const TOKEN = "__ABLITERATED_OPTIMIZER_TOKEN__";
  const UI_ORIGIN = `http://127.0.0.1:${PORT}`;
  const URL_UI = `${UI_ORIGIN}/?t=${encodeURIComponent(TOKEN)}&embed=1`;
  const BROWSER_URL = `${UI_ORIGIN}/?t=${encodeURIComponent(TOKEN)}`;
  const SHORTCUT = { ctrlKey: true, altKey: true, key: "d" };
  const PREFERRED_LETTERS = ["G", "Y", "Q", "Z", "J", "K"];
  // Open T3 dialogs, menus and popovers: with any of them open, the launcher keys do nothing.
  const T3_POPUPS = [
    "dialog-popup", "alert-dialog-popup", "command-dialog-popup", "menu-popup", "select-popup",
    "popover-popup", "combobox-popup", "autocomplete-popup",
  ].map((s) => `[data-slot="${s}"]:is([data-open],[data-ending-style])`).concat('[data-context-menu="true"]').join(",");

  // T3 color variables (shadcn) -> delegations interface variables.
  const THEME_MAP = {
    background: "--background",
    surface: "--card",
    "surface-2": "--muted",
    "row-hover": "--accent",
    border: "--border",
    text: "--foreground",
    "text-muted": "--muted-foreground",
    accent: "--primary",
    "accent-text": "--primary-foreground",
    "font-sans": "--font-sans",
  };

  // Language of the labels: T3's (<html lang>), else the browser's.
  // Same rules as pickLanguage() in lib/delegations-core.mjs.
  const pickLanguage = (locale) => (/^(?:es|ca|eu|gl)(?:[-_]|$)/i.test(String(locale ?? "").trim()) ? "es" : "en");
  const uiLanguage = () => pickLanguage(document.documentElement.lang || navigator.language);
  const L = (en, es) => (uiLanguage() === "es" ? es : en);

  const ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/>' +
    '<path d="M6 8.5v1.5a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8.5"/><path d="M12 12v3.5"/></svg>';

  // ---------------------------------------------------------------- styles

  const styleEl = document.createElement("style");
  styleEl.id = "delegations-t3-styles";
  styleEl.textContent = `
#delegations-t3{position:fixed;z-index:35;display:none;flex-direction:column;overflow:hidden;
  background:var(--background,#fff);color:var(--foreground,#222);font-family:var(--font-sans,system-ui)}
#delegations-t3[data-expanded="1"]{display:flex}
#delegations-t3[data-hidden="1"]{visibility:hidden}
#delegations-t3[data-mode="drawer"]{top:0;right:0;bottom:0;width:min(760px,62vw);
  border-left:1px solid var(--border,#ddd);box-shadow:-12px 0 32px rgb(0 0 0 / .18)}
#delegations-t3 .dt3-header{display:flex;align-items:center;gap:8px;height:36px;flex:none;
  padding:0 6px 0 12px;border-bottom:1px solid var(--border,#ddd);font-size:13px;font-weight:500}
#delegations-t3 .dt3-title{display:flex;align-items:center;gap:8px;flex:1;min-width:0}
#delegations-t3 .dt3-title svg,#delegations-t3 button svg{width:16px;height:16px;flex:none}
#delegations-t3 button{display:inline-grid;place-items:center;width:26px;height:26px;padding:0;border:0;
  border-radius:6px;background:transparent;color:var(--muted-foreground,#666);cursor:pointer}
#delegations-t3 button:hover{background:var(--accent,#eee);color:var(--foreground,#222)}
#delegations-t3 button:focus-visible{outline:2px solid var(--ring,#888);outline-offset:1px}
#delegations-t3 .dt3-body{position:relative;flex:1;min-height:0}
#delegations-t3 iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent}
#delegations-t3 .dt3-notice{position:absolute;inset:0;display:none;place-content:center;gap:12px;
  padding:24px;text-align:center;font-size:13px;color:var(--muted-foreground,#666)}
#delegations-t3[data-down="1"] .dt3-notice{display:grid}
#delegations-t3[data-down="1"] iframe{visibility:hidden}
#delegations-t3 .dt3-notice code{font-family:ui-monospace,Consolas,monospace;font-size:12px}
#delegations-t3 .dt3-notice button{width:auto;height:30px;padding:0 12px;margin:0 auto;
  border:1px solid var(--border,#ccc);color:var(--foreground,#222)}
[data-delegations-row] button span:first-child svg{width:16px;height:16px}
`;
  document.head.appendChild(styleEl);

  // ---------------------------------------------------------------- panel

  const panel = document.createElement("section");
  panel.id = "delegations-t3";
  const NAME = L("Delegations", "Delegaciones");
  panel.setAttribute("aria-label", NAME);
  panel.innerHTML =
    '<div class="dt3-header">' +
    `<span class="dt3-title">${ICON}<span>${NAME}</span></span>` +
    `<button type="button" data-action="reload" title="${L("Reload the interface", "Recargar la interfaz")}" aria-label="${L("Reload", "Recargar")}">` +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg></button>' +
    `<button type="button" data-action="browser" title="${L("Open in the browser", "Abrir en el navegador")}" aria-label="${L("Open in the browser", "Abrir en el navegador")}">` +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button>' +
    `<button type="button" data-action="close" title="${L("Close (Ctrl+Alt+D)", "Cerrar (Ctrl+Alt+D)")}" aria-label="${L("Close", "Cerrar")}">` +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
    "</div>" +
    '<div class="dt3-body">' +
    `<iframe title="${NAME}" referrerpolicy="no-referrer"></iframe>` +
    `<div class="dt3-notice" role="status"><p>${L("The delegations interface is not responding on ", "La interfaz de delegaciones no responde en ")}` +
    `<code>127.0.0.1:${PORT}</code>.</p><p>` +
    L(
      "It starts by itself with the OpenCode service when T3 opens (and is checked again every few minutes). Retrying automatically…",
      "Se arranca sola con el servicio de OpenCode al abrir T3 (y se vuelve a comprobar cada pocos minutos). Reintento automático…",
    ) +
    "</p>" +
    `<button type="button" data-action="retry">${L("Retry now", "Reintentar ahora")}</button></div>` +
    "</div>";
  const iframe = panel.querySelector("iframe");
  (document.body ? Promise.resolve() : new Promise((r) => addEventListener("DOMContentLoaded", r, { once: true }))).then(
    () => document.body.appendChild(panel),
  );

  let mode = null; // "anchor" | "drawer"
  let anchor = null; // surface launcher it docks onto
  let loaded = false;
  let frameReady = false; // the iframe already has the UI (not about:blank): it can be written to
  let retry = null;
  let loop = 0;

  function isOpen() {
    return panel.dataset.expanded === "1";
  }

  /** Does the UI respond? fetch no-cors: resolves (opaque) if there is a server, fails if not. */
  async function uiResponds() {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      await fetch(`${UI_ORIGIN}/favicon.ico`, { mode: "no-cors", cache: "no-store", signal: ctrl.signal });
      clearTimeout(t);
      return true;
    } catch {
      return false;
    }
  }

  async function load(force = false) {
    clearTimeout(retry);
    if (await uiResponds()) {
      panel.dataset.down = "0";
      if (!loaded || force) {
        loaded = true;
        frameReady = false;
        iframe.src = URL_UI;
      }
      return;
    }
    panel.dataset.down = "1";
    loaded = false;
    if (isOpen()) retry = setTimeout(() => load(), 3000);
  }

  function place() {
    if (mode !== "anchor") return;
    if (!anchor || !anchor.isConnected) return closePanel();
    const r = anchor.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) {
      panel.dataset.hidden = "1"; // right panel tab hidden: it is kept open
      return;
    }
    panel.dataset.hidden = "0";
    const s = panel.style;
    const v = [`${r.left}px`, `${r.top}px`, `${r.width}px`, `${r.height}px`];
    if (s.left !== v[0] || s.top !== v[1] || s.width !== v[2] || s.height !== v[3]) {
      s.left = v[0];
      s.top = v[1];
      s.width = v[2];
      s.height = v[3];
    }
  }

  function follow() {
    cancelAnimationFrame(loop);
    const step = () => {
      if (!isOpen() || mode !== "anchor") return;
      place();
      loop = requestAnimationFrame(step);
    };
    loop = requestAnimationFrame(step);
  }

  function openPanel(newMode, newAnchor = null) {
    mode = newMode;
    anchor = newAnchor;
    panel.dataset.mode = mode;
    panel.dataset.expanded = "1";
    panel.dataset.hidden = "0";
    if (mode === "drawer") {
      for (const p of ["left", "top", "width", "height"]) panel.style.removeProperty(p);
    } else {
      place();
      follow();
    }
    load();
    sendTheme();
  }

  function closePanel() {
    panel.dataset.expanded = "0";
    mode = null;
    anchor = null;
    cancelAnimationFrame(loop);
    clearTimeout(retry);
  }

  panel.addEventListener("click", (e) => {
    const action = e.target.closest?.("[data-action]")?.dataset.action;
    if (action === "close") closePanel();
    else if (action === "reload") load(true);
    else if (action === "retry") load(true);
    else if (action === "browser") window.open(BROWSER_URL, "_blank", "noopener");
  });

  // Periodic check while the panel is open: if the server dies (crash or
  // OS kill), the outage notice appears on its own and, when the plugin relaunches it, the iframe
  // reloads without intervention (port and token are persistent: the same URL becomes
  // valid again). With the UI down, the 3 s loop of `load` takes over; here it is only
  // checked when there is no retry already in progress.
  setInterval(() => {
    if (isOpen() && panel.dataset.down !== "1") load();
  }, 10000);

  // ---------------------------------------------------------------- theme

  function theme() {
    const cs = getComputedStyle(document.documentElement);
    const colors = {};
    for (const [ours, fromT3] of Object.entries(THEME_MAP)) {
      const v = cs.getPropertyValue(fromT3).trim();
      if (v) colors[ours] = v;
    }
    const dark = document.documentElement.classList.contains("dark");
    return { type: "delegations:theme", mode: dark ? "dark" : "light", colors: colors };
  }

  function sendTheme() {
    if (!frameReady) return;
    try {
      iframe.contentWindow?.postMessage(theme(), UI_ORIGIN);
    } catch {}
  }

  window.addEventListener("message", (e) => {
    if (e.origin !== UI_ORIGIN || e.source !== iframe.contentWindow) return;
    // "delegaciones:listo" is the legacy name of the message (older web UI).
    if (e.data?.type === "delegations:ready" || e.data?.type === "delegaciones:listo") {
      frameReady = true; // the message comes from the UI already loaded in the iframe
      sendTheme();
    }
  });
  iframe.addEventListener("load", () => {
    frameReady = !!iframe.src;
    sendTheme();
  });
  new MutationObserver(sendTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme-id"],
  });

  // ---------------------------------------------------------------- launcher

  let letter = "G";

  function pickLetter(launcher) {
    const used = String(launcher.dataset.surfaceLauncherKeys ?? "").toUpperCase();
    return PREFERRED_LETTERS.find((l) => !used.includes(l)) ?? null;
  }

  function injectIntoLauncher(launcher) {
    if (launcher.querySelector("[data-delegations-row]")) return;
    const list = launcher.querySelector(":scope > div > div.flex.flex-col");
    const model = list && Array.from(list.children).find((c) => c.querySelector(":scope > button"));
    if (!model) return;
    const row = model.cloneNode(true);
    row.setAttribute("data-delegations-row", "");
    const button = row.querySelector(":scope > button");
    for (const child of Array.from(row.children)) if (child !== button) child.remove();
    button.classList.remove("bg-accent/60");
    button.removeAttribute("aria-describedby");
    const [icon, label, key] = button.children;
    if (icon) icon.innerHTML = ICON;
    if (label) {
      label.textContent = L("Delegations", "Delegaciones");
      label.className = "min-w-0 flex-1 truncate";
    }
    letter = pickLetter(launcher);
    if (key) {
      if (letter) key.textContent = letter;
      else key.remove();
    }
    button.title = L(
      "Delegation rules, settings, models, conversations and destinations",
      "Reglas, ajustes, modelos, conversaciones y destinos de la delegación",
    );
    button.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPanel("anchor", launcher);
    });
    list.appendChild(row);
  }

  function launchers() {
    return document.querySelectorAll("[data-surface-launcher-keys]");
  }

  let pending = false;
  new MutationObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const l of launchers()) injectIntoLauncher(l);
    });
  }).observe(document.documentElement, { childList: true, subtree: true });

  function typing(el) {
    return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey === SHORTCUT.ctrlKey && e.altKey === SHORTCUT.altKey && !e.shiftKey && !e.metaKey &&
          e.key.toLowerCase() === SHORTCUT.key) {
        e.preventDefault();
        e.stopPropagation();
        if (isOpen()) closePanel();
        else openPanel("drawer");
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented || !letter) return;
      const destination = e.composedPath?.()[0] ?? e.target;
      if (e.key.toUpperCase() !== letter || typing(destination)) return;
      // Same conditions as T3's keys: launcher visible and no dialog or menu open.
      if (document.querySelector(T3_POPUPS)) return;
      const visible = Array.from(launchers()).find((l) => {
        const r = l.getBoundingClientRect();
        return r.width > 40 && r.height > 40;
      });
      if (!visible) return;
      e.preventDefault();
      e.stopPropagation();
      openPanel("anchor", visible);
    },
    true,
  );
})();
