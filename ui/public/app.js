/* app.js — delegations interface (vanilla, no dependencies).
 *
 * Talks to ui/server.mjs. The session token comes in the URL (?t=...) and is sent in the
 * X-Token header on every request to /api/*.
 */
(function () {
  "use strict";

  // ---------------------------------------------------------------- state

  var TOKEN = new URLSearchParams(window.location.search).get("t") || "";
  var status = null;
  var toolsCatalog = null; // response of /api/tools (catalog dumped by the plugin)
  var originalSettings = null;
  var editingId = null;

  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- inside T3 Code
  //
  // t3/delegations-t3.js opens this page in an iframe of T3's right panel with
  // ?embed=1 and sends it its theme colors via postMessage. Only messages from the
  // parent frame and with the origin of the T3 desktop app (t3code://app) are accepted.

  var EMBEDDED = new URLSearchParams(window.location.search).get("embed") === "1" && window.parent !== window;
  var THEME_VARIABLES = ["bg", "surface", "surface-2", "row-hover", "border", "text",
    "text-soft", "accent", "accent-text", "f-sans"];

  function safeCssValue(v) {
    return typeof v === "string" && v.length > 0 && v.length <= 300 && !/[;{}<>]/.test(v);
  }

  function applyT3Theme(data) {
    var root = document.documentElement;
    root.setAttribute("data-theme", data.modo === "oscuro" ? "oscuro" : "claro");
    var colors = data.colores && typeof data.colores === "object" ? data.colores : {};
    THEME_VARIABLES.forEach(function (itemName) {
      if (safeCssValue(colors[itemName])) root.style.setProperty("--" + itemName, colors[itemName]);
      else root.style.removeProperty("--" + itemName);
    });
    // Derived from the accent so buttons and chips follow T3's palette.
    if (safeCssValue(colors.accent)) {
      var base = safeCssValue(colors.text) ? colors.text : "currentColor";
      root.style.setProperty("--accent-hover", "color-mix(in srgb, " + colors.accent + " 85%, " + base + ")");
      root.style.setProperty("--accent-soft", "color-mix(in srgb, " + colors.accent + " 16%, transparent)");
      root.style.setProperty("--accent-soft-text", colors.accent);
    }
  }

  if (EMBEDDED) {
    document.documentElement.classList.add("embedded");
    window.addEventListener("message", function (ev) {
      if (ev.source !== window.parent) return;
      if (!/^t3code(-dev)?:\/\/app$/.test(String(ev.origin))) return;
      var data = ev.data;
      if (!data || data.type !== "delegaciones:tema") return;
      applyT3Theme(data);
    });
    // Notice without data: the parent replies with the theme (T3's origin is not an http URL).
    window.parent.postMessage({ type: "delegaciones:listo" }, "*");
  }

  // ---------------------------------------------------------------- network

  // CONNECTION drops (fetch rejects: server dead or restarting) are retried
  // a few times. HTTP errors (401, 422…) already carry `status` and are the
  // server's decision: they are not retried. Port and token are persistent, so if the plugin
  // relaunches the server within these seconds the same URL is valid again: a «Guardar ajustes»
  // recovers on its own, without reloading the page.
  var CONNECTION_RETRIES = 3;
  var RETRY_DELAY_MS = 700;

  function api(path, options) {
    var opt = options || {};
    var headers = { "X-Token": TOKEN };
    if (opt.body !== undefined) headers["Content-Type"] = "application/json";
    var body = opt.body !== undefined ? JSON.stringify(opt.body) : undefined;

    function attempt(retries) {
      return fetch(path, {
        method: opt.metodo || "GET",
        headers: headers,
        body: body,
        cache: "no-store",
      }).catch(function (e) {
        // We only get here if fetch REJECTED (no response): connection problem.
        if (retries <= 0) throw e;
        return new Promise(function (resolve) {
          window.setTimeout(function () { resolve(null); }, RETRY_DELAY_MS);
        }).then(function () {
          return attempt(retries - 1);
        });
      }).then(function (r) {
        var type = r.headers.get("content-type") || "";
        var promise = type.indexOf("application/json") >= 0 ? r.json() : r.text();
        return promise.then(function (data) {
          if (!r.ok) {
            var err = new Error((data && data.error) || "Error " + r.status);
            err.status = r.status;
            err.datos = data;
            err.payload = data;
            throw err;
          }
          return data;
        });
      });
    }

    return attempt(CONNECTION_RETRIES);
  }

  /**
   * Translates an error into a sentence that says what to do, not just what failed.
   * Server texts are kept when they are already clear (422 with problems, etc.).
   */
  function explainError(e) {
    if (!e || e.status === undefined) {
      return "No hay conexión con el servidor local y no responde tras reintentarlo varias " +
        "veces. Puede que se haya cerrado o bloqueado: pide en el chat «abre la interfaz de " +
        "delegaciones» para que la relance, o ejecuta «delegaciones» de nuevo. La URL con " +
        "?t=… no cambia: puerto y token son persistentes.";
    }
    if (e.status === 401) {
      return "La sesión ha caducado o falta el token. Abre de nuevo la dirección que imprime el " +
        "servidor (la que termina en ?t=…).";
    }
    if (e.status === 403) {
      return "El servidor ha rechazado la petición por seguridad. Abre la interfaz desde la " +
        "dirección 127.0.0.1 que imprime el servidor, no desde otra pestaña o dominio.";
    }
    if (e.status === 404) {
      return "Esa regla ya no existe (quizá se cambió el fichero a mano). Pulsa «Releer ficheros».";
    }
    if (e.status === 409) {
      return "Ya hay una regla para ese modelo. Edita la que existe (botón Editar en la tabla) " +
        "o bórrala antes de crear otra.";
    }
    if (e.status >= 500) {
      return "El servidor no ha podido completar la operación (" + e.message + "). Revisa que " +
        "los ficheros de la carpeta no estén abiertos en otro programa y vuelve a intentarlo.";
    }
    return e.message;
  }

  // ---------------------------------------------------------------- utilities

  function create(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** Appends to `padre` a list of pieces: strings (text) or [tag, class, text]. */
  function compose(parentEl, chunks) {
    chunks.forEach(function (t) {
      if (typeof t === "string") parentEl.appendChild(document.createTextNode(t));
      else parentEl.appendChild(create(t[0], t[1], t[2]));
    });
    return parentEl;
  }

  function notify(type, title, list) {
    var box = create("div", "notice-box notice-box--" + type);
    box.appendChild(create("strong", null, title));
    if (list && list.length) {
      var ul = create("ul");
      list.forEach(function (t) { ul.appendChild(create("li", null, t)); });
      box.appendChild(ul);
    }
    $("messages").appendChild(box);
    if (type === "ok") {
      window.setTimeout(function () {
        if (box.parentNode) box.parentNode.removeChild(box);
      }, 4000);
    }
  }

  function clearMessages() { clear($("messages")); }

  /** Pluralization: plural(n, "notice", "avisos") -> "1 notice" / "2 avisos". */
  function count(n, singular, plural_) {
    return n + " " + (n === 1 ? singular : plural_);
  }

  /** "1 notice informativo" / "2 avisos informativos" (informational notices). */
  function countInfo(n) {
    return count(n, "notice informativo", "avisos informativos");
  }

  /** "Importada 1 regla." / "Importadas 2 reglas." (imported rules message). */
  function importedPhrase(n) {
    return (n === 1 ? "Importada " : "Importadas ") + count(n, "regla", "reglas") + ".";
  }

  /** List of problems the server sent in the error body (or null if there are none). */
  function problemsOf(e) {
    var body = e && (e.payload || e.datos);
    var list = body && body.problems;
    return Array.isArray(list) && list.length ? list : null;
  }

  function pill(text, pillState, hint) {
    var p = $("pill");
    p.textContent = text;
    if (pillState) p.setAttribute("data-state", pillState);
    else p.removeAttribute("data-state");
    if (hint) p.title = hint;
    else p.removeAttribute("title");
  }

  /** Pill according to problems/warnings (same logic on load and on check). */
  function pillByResult(problems, warnings) {
    if (problems.length) {
      pill(count(problems.length, "problema", "problemas"), "error",
        "Pulsa «Comprobar reglas» para ver qué corregir.");
    } else if (warnings.length) {
      pill(count(warnings.length, "notice", "avisos"), "notice",
        "Son informativos: no impiden nada. Pulsa «Comprobar reglas» para leerlos.");
    } else {
      pill("Todo en orden", "ok");
    }
  }

  function catalog() {
    return (status && status.catalog) || { models: [], agentes: [] };
  }

  function currentSettings() {
    return (status && status.settings) || {};
  }

  function agentByName(itemName) {
    var n = String(itemName || "").toLowerCase();
    var list = catalog().agentes || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].nombre).toLowerCase() === n) return list[i];
    }
    return null;
  }

  // ---------------------------------------------------------------- plan B

  /** Normalizes a Plan B to agente:X | model:prov/model | external:prov/model. */
  function normalizePlanB(value) {
    var v = String(value || "").trim();
    if (!v) return "";
    var m = v.match(/^(agente|model|external):(.+)$/i);
    if (m) return m[1].toLowerCase() + ":" + m[2].trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? "agente:" + v : v;
  }

  /** Abliterated twin of a model, only if it is in the catalog. */
  function abliteratedTwin(model, models) {
    var full = String(model || "").trim();
    if (!full || /-abliterated/i.test(full)) return null;
    var slash = full.indexOf("/");
    var prov = slash >= 0 ? full.slice(0, slash) : "";
    var id = slash >= 0 ? full.slice(slash + 1) : full;
    if (!id) return null;
    var candidates = [];
    var fast = id.match(/^(.*)-fast$/i);
    if (fast) candidates.push(fast[1] + "-abliterated-fast");
    candidates.push(id + "-abliterated");
    var list = models || [];
    for (var i = 0; i < candidates.length; i++) {
      var fullCandidate = (prov ? prov + "/" : "") + candidates[i];
      for (var j = 0; j < list.length; j++) {
        if (String(list[j]).toLowerCase() === fullCandidate.toLowerCase()) return fullCandidate;
      }
    }
    return null;
  }

  /** Model involved in a target (`agente:X`, `model:...`, `external:...` or name). */
  function modelOfTarget(type, destination) {
    var d = String(destination || "").trim();
    if (!d || d === "auto") return null;
    if (d.indexOf("model:") === 0) return d.slice(7).trim() || null;
    if (d.indexOf("external:") === 0) return d.slice(8).trim() || null;
    if (d.indexOf("agente:") === 0) d = d.slice(7).trim();
    if (type === "agent" || d.indexOf("/") < 0) {
      var ag = agentByName(d);
      return ag && ag.model ? ag.model : null;
    }
    return d;
  }

  /** Effective Plan B: explicit (respaldo/fallback) or the abliterated twin of the target. */
  function planBOf(type, destination, fallback) {
    var written = String(fallback || "").trim();
    if (written) return { valor: normalizePlanB(written), origin: "explicito" };
    var model = modelOfTarget(type, destination);
    if (model) {
      var twin = abliteratedTwin(model, catalog().models || []);
      if (twin) return { valor: "model:" + twin, origin: "auto" };
    }
    return { valor: "", origin: "ninguno" };
  }

  /** Cell of the «Plan B» column; the automatic one looks different («auto» chip). */
  function planBCell(planB) {
    if (!planB || !planB.valor) return notApplicableCell("mono col-fallback");
    var td = create("td", "mono col-fallback" + (planB.origin === "auto" ? " planb--auto" : ""));
    td.appendChild(document.createTextNode(planB.valor));
    td.title = planB.origin === "auto"
      ? "Automático: es el gemelo abliterado del destino"
      : "Plan B de la regla";
    if (planB.origin === "auto") {
      var chip = create("span", "chip chip--auto", "auto");
      chip.title = "Sugerido automáticamente: gemelo abliterado del destino";
      td.appendChild(chip);
    }
    return td;
  }

  // Expandable details row (presentation only). In narrow windows styles.css hides the
  // secondary columns (ID, Context, Plan B and Note); this button shows an extra row
  // with that same data. At full width the button and the row are not visible (display:none).
  var DETAIL_FIELDS = [[1, "ID"], [5, "Contexto"], [6, "Plan B"], [7, "Nota"]];
  var detailCount = 0;

  function appendWithDetail(body, tr, actionsContainer, itemName) {
    var detailId = "fila-detalle-" + (++detailCount);
    var detailRow = create("tr", "row-detail");
    detailRow.id = detailId;
    detailRow.hidden = true;
    var td = create("td");
    td.colSpan = 9;
    var dl = create("dl", "row-detail__list");
    DETAIL_FIELDS.forEach(function (c) {
      var cell = tr.children[c[0]];
      if (!cell) return;
      var item = create("div", "row-detail__item");
      item.appendChild(create("dt", null, c[1]));
      var dd = create("dd");
      Array.prototype.forEach.call(cell.childNodes, function (n) { dd.appendChild(n.cloneNode(true)); });
      item.appendChild(dd);
      dl.appendChild(item);
    });
    td.appendChild(dl);
    detailRow.appendChild(td);

    var b = create("button", "btn row-expand", "Detalles");
    b.type = "button";
    b.setAttribute("aria-expanded", "false");
    b.setAttribute("aria-controls", detailId);
    b.setAttribute("aria-label", "Detalles de " + itemName);
    b.addEventListener("click", function () {
      var willOpen = detailRow.hidden;
      detailRow.hidden = !willOpen;
      b.setAttribute("aria-expanded", willOpen ? "true" : "false");
      tr.classList.toggle("row--open", willOpen);
    });
    actionsContainer.insertBefore(b, actionsContainer.firstChild);

    body.appendChild(tr);
    body.appendChild(detailRow);
  }

  // ---------------------------------------------------------------- tabs

  var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
  // data-panel keeps the internal (Spanish) tab names; the panel ids are English.
  var PANEL_IDS = {
    reglas: "panel-rules",
    ajustes: "panel-settings",
    catalogo: "panel-catalog",
    conversaciones: "panel-conversations",
    destinos: "panel-destinations",
    capacidades: "panel-capabilities",
  };

  /** Name of the active panel (the one of the tab with the «active» class). */
  function activePanelName() {
    var current = tabs.filter(function (p) { return p.classList.contains("active"); })[0];
    return current ? current.getAttribute("data-panel") : null;
  }

  // Roving tabindex: only the active tab enters the tab order.
  function activatePanel(itemName, shouldFocus) {
    // Leaving Settings with unsaved changes warns before they are lost (same as the plan).
    var leavingSettings = activePanelName() === "ajustes" && itemName !== "ajustes";
    if (leavingSettings && !canLeaveSettings("cambias de pestaña")) return;
    // Warning accepted: the local edit is discarded, same as when switching conversation.
    if (leavingSettings && originalSettings) renderSettings();
    tabs.forEach(function (p) {
      var active = p.getAttribute("data-panel") === itemName;
      p.classList.toggle("active", active);
      p.setAttribute("aria-selected", active ? "true" : "false");
      p.setAttribute("tabindex", active ? "0" : "-1");
      var panel = $(PANEL_IDS[p.getAttribute("data-panel")] || "panel-" + p.getAttribute("data-panel"));
      if (panel) panel.classList.toggle("active", active);
      if (active && shouldFocus) p.focus();
    });
    hideTip();
    // The Conversations tab is loaded and polled only while it is open.
    if (typeof convOnShow === "function") {
      if (itemName === "conversaciones") convOnShow();
      else convStop();
    }
  }

  tabs.forEach(function (p, i) {
    p.addEventListener("click", function () { activatePanel(p.getAttribute("data-panel")); });
    p.addEventListener("keydown", function (e) {
      var destination = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") destination = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") destination = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") destination = 0;
      else if (e.key === "End") destination = tabs.length - 1;
      else return;
      e.preventDefault();
      activatePanel(tabs[destination].getAttribute("data-panel"), true);
    });
  });

  // ---------------------------------------------------------------- pop-up helps

  // Each header «?» has aria-describedby pointing to a hidden <p> with the text (that is what
  // the screen reader announces). The visible bubble is a copy with position:fixed, so
  // the table's overflow does not clip it. It opens with mouse, focus or touch; Escape closes it.
  var bubble = $("bubble");
  var activeTip = null;

  function showTip(btn) {
    var source = $(btn.getAttribute("aria-describedby"));
    if (!source) return;
    activeTip = btn;
    bubble.textContent = source.textContent;
    bubble.hidden = false;
    var r = btn.getBoundingClientRect();
    var width = bubble.offsetWidth;
    var height = bubble.offsetHeight;
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    var leftPos = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), vw - width - 8);
    var topPos = r.bottom + 8;
    if (topPos + height > vh - 8) topPos = Math.max(8, r.top - height - 8);
    bubble.style.left = Math.round(leftPos) + "px";
    bubble.style.top = Math.round(topPos) + "px";
  }

  function hideTip() {
    activeTip = null;
    if (bubble) bubble.hidden = true;
  }

  Array.prototype.forEach.call(document.querySelectorAll(".tip"), function (b) {
    b.addEventListener("mouseenter", function () { showTip(b); });
    b.addEventListener("mouseleave", function () { if (document.activeElement !== b) hideTip(); });
    b.addEventListener("focus", function () { showTip(b); });
    b.addEventListener("blur", hideTip);
    b.addEventListener("click", function () {
      if (activeTip === b && !bubble.hidden) hideTip();
      else showTip(b);
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && activeTip) hideTip();
  });
  // On scroll (including the one caused by the focus itself) the bubble is repositioned, not closed.
  function repositionTip() { if (activeTip && !bubble.hidden) showTip(activeTip); }
  window.addEventListener("scroll", repositionTip, true);
  window.addEventListener("resize", repositionTip);

  // ---------------------------------------------------------------- render: rules

  function contextText(r) { return r.type === "external" ? (r.context || "brief") : null; }

  /** «Not applicable» cell: visible dash, clear text for the screen reader. */
  function notApplicableCell(className) {
    var td = create("td", className);
    var dash = create("span", null, "—");
    dash.setAttribute("aria-hidden", "true");
    td.appendChild(dash);
    td.appendChild(create("span", "hidden", "no aplica"));
    return td;
  }

  function textCell(className, value) {
    if (!value) return notApplicableCell(className);
    var td = create("td", className, value);
    td.title = value;
    return td;
  }

  function renderRules() {
    var body = $("body-rules");
    clear(body);
    var rules = (status && status.rules) || [];

    $("count-rules").textContent = String(rules.length);
    $("rules-empty").hidden = rules.length > 0;

    rules.forEach(function (r) {
      var tr = create("tr");
      if (r.enabled === false) tr.className = "inactive";

      // status
      var tdStatus = create("td");
      var toggleInput = create("input", "switch");
      toggleInput.type = "checkbox";
      toggleInput.checked = r.enabled !== false;
      toggleInput.setAttribute("role", "switch");
      toggleInput.setAttribute("aria-label", "Regla " + r.id + " active (" + (r.model || "") + ")");
      toggleInput.addEventListener("change", function () { toggle(r, toggleInput); });
      tdStatus.appendChild(toggleInput);
      tr.appendChild(tdStatus);

      tr.appendChild(create("td", "mono col-id", r.id || ""));
      tr.appendChild(textCell("mono cut", r.model || ""));
      tr.appendChild(textCell("mono cut", r.destination || ""));

      var tdType = create("td");
      var typeChip = create("span", "chip chip--" + (r.type || "otro"), typeLabel(r.type));
      typeChip.title = "tipo interno: " + (r.type || "");
      tdType.appendChild(typeChip);
      tr.appendChild(tdType);

      var ctx = contextText(r);
      tr.appendChild(ctx ? create("td", "col-context", ctx) : notApplicableCell("col-context"));
      var planB = planBOf(r.type, r.destination, r.fallback || r["respaldo"]);
      tr.appendChild(planBCell(planB));
      tr.appendChild(create("td", "note", r.note || ""));

      var tdActions = create("td");
      var container = create("div", "actions-row");
      var editButton = create("button", "btn", "Editar");
      editButton.type = "button";
      editButton.setAttribute("aria-label", "Editar regla " + r.id);
      editButton.addEventListener("click", function () { openModal(r); });
      var deleteButton = create("button", "btn danger", "Borrar");
      deleteButton.type = "button";
      deleteButton.setAttribute("aria-label", "Borrar regla " + r.id);
      deleteButton.addEventListener("click", function () { deleteRule(r); });
      container.appendChild(editButton);
      container.appendChild(deleteButton);
      tdActions.appendChild(container);
      tr.appendChild(tdActions);

      appendWithDetail(body, tr, container, "la regla " + r.id);
    });

    renderDefaults();
  }

  /** Active user rule that wins over a default row (same comparison as the plugin). */
  function overridingRule(provider, modelId) {
    var rules = (status && status.rules) || [];
    var full = (provider ? provider + "/" : "") + modelId;
    full = full.toLowerCase();
    var bareModel = String(modelId).toLowerCase();
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      if (r.enabled === false) continue;
      var m = String(r.model || "").toLowerCase();
      if (m === full || m === bareModel) return r;
    }
    return null;
  }

  /** Note of a default row; warns if the target subagent does not exist in agents/. */
  function agentNote(itemName, text) {
    if ((catalog().agentes || []).length && !agentByName(itemName)) {
      return text + " Ojo: no existe agents/" + itemName + ".md; créalo o no habrá a dónde delegar.";
    }
    return text;
  }

  /** «Va a» cell of a default row; the title says which model the subagent works with. */
  function agentCell(itemName) {
    var td = textCell("mono cut", itemName);
    var ag = agentByName(itemName);
    if (ag && ag.model) td.title = itemName + " trabaja con " + ag.model;
    return td;
  }

  /** Rows dimmed with the implicit behavior: pairs and mark → fallback subagent. */
  function renderDefaults() {
    var body = $("body-default");
    clear(body);
    var a = currentSettings();
    var provider = String(a.provider || "").trim();
    var mark = String(a.mark || "").trim();
    var fallbackAgent = String(a.defaultSubagent || "executor").trim();
    var off = a.enabled === false;

    $("notice-off").hidden = !off;
    $("default-sub").textContent = off
      ? "apagado ahora mismo · se enciende en Ajustes"
      : "lo que pasa sin reglas" + (provider ? ", solo con modelos de " + provider : "") +
        " · no se edita aquí, sale de Ajustes";

    var rows = [];
    Object.keys(a.pairs || {}).forEach(function (modelId) {
      rows.push({
        model: (provider ? provider + "/" : "") + modelId,
        mono: true,
        destination: a.pairs[modelId],
        note: agentNote(a.pairs[modelId], "Su pareja."),
        sustituta: overridingRule(provider, modelId),
      });
    });
    if (mark) {
      rows.push({
        model: "Cualquier otro modelo " + (provider ? "de " + provider + " " : "") +
          "con «" + mark + "» en el nombre",
        mono: false,
        destination: fallbackAgent,
        note: agentNote(fallbackAgent, "Reserva genérica, para quien no tiene pareja."),
        sustituta: null,
      });
    }

    rows.forEach(function (f) {
      var tr = create("tr", "default" + (f.sustituta ? " replaced" : "") + (off ? " off" : ""));

      var tdStatus = create("td");
      tdStatus.appendChild(create("span", "label-default", "por defecto"));
      tr.appendChild(tdStatus);

      tr.appendChild(notApplicableCell("col-id"));
      tr.appendChild(textCell(f.mono ? "mono cut" : "cut cut--text", f.model));
      tr.appendChild(agentCell(f.destination));

      var tdType = create("td");
      tdType.appendChild(create("span", "chip chip--agent", typeLabel("agent")));
      tr.appendChild(tdType);

      tr.appendChild(notApplicableCell("col-context"));
      tr.appendChild(planBCell(planBOf("agent", f.destination, "")));

      var tdNote = create("td", "note");
      if (f.sustituta) {
        compose(tdNote, [["strong", null, "Sustituida por tu regla " + f.sustituta.id + "."]]);
      }
      else tdNote.appendChild(document.createTextNode(f.note));
      tr.appendChild(tdNote);

      var tdActionsD = create("td");
      var containerD = create("div", "actions-row");
      tdActionsD.appendChild(containerD);
      tr.appendChild(tdActionsD);
      appendWithDetail(body, tr, containerD, "la fila por defecto de " + f.model);
    });

    if (!rows.length) {
      var tr = create("tr", "default");
      var td = create("td", "empty-cell",
        "No hay comportamiento por defecto: sin marca ni parejas en Ajustes, solo se delega lo que digan tus reglas.");
      td.colSpan = 9;
      tr.appendChild(td);
      body.appendChild(tr);
    }
  }

  function toggle(rule, control) {
    api("/api/regla/" + encodeURIComponent(rule.id) + "/estado", {
      metodo: "POST",
      body: { enabled: control.checked },
    })
      .then(function () {
        notify("ok", "Regla " + rule.id + (control.checked ? " activada." : " desactivada: vuelve a valer lo de por defecto."));
        return reload(true);
      })
      .catch(function (e) {
        control.checked = !control.checked;
        notify("error", "No se pudo cambiar la regla " + rule.id + ".", [explainError(e)]);
      });
  }

  function deleteRule(rule) {
    var ok = window.confirm(
      "¿Borrar la regla " + rule.id + "?\n\n" +
      "Ahora: " + rule.model + " → " + rule.destination + " (" + typeLabel(rule.type) + ").\n" +
      "Después, cuando uses " + rule.model + " volverá a aplicarse el comportamiento por defecto.",
    );
    if (!ok) return;
    api("/api/regla/" + encodeURIComponent(rule.id), { metodo: "DELETE" })
      .then(function () {
        notify("ok", "Regla " + rule.id + " borrada.");
        return reload(true);
      })
      .catch(function (e) { notify("error", "No se pudo borrar la regla " + rule.id + ".", [explainError(e)]); });
  }

  // ---------------------------------------------------------------- modal

  // Visible labels of the types. The internal ids (agente | model | external) do not change:
  // they are the ones delegations.json stores and the plugin understands.
  var TYPE_LABELS = {
    agent: "Usar un perfil",
    model: "Cambiar solo el modelo",
    external: "Salir a otro proveedor",
  };

  function typeLabel(type) {
    return TYPE_LABELS[type] || String(type || "");
  }

  // Help texts per type. The target changes format depending on the type, so the help
  // of the Type block and of the Target field come from here (a single source of truth).
  var TYPE_HELP = {
    agent: {
      type: "Delega en un agente ya preparado: trae su propio modelo, sus instrucciones y sus " +
        "herramientas. Solo escribes su nombre.",
      destination: "Nombre del agente, sin barra.",
      ejemplo: "executor-qwen4",
      note: "",
      frase: "usando un perfil (un agente ya preparado, con su propio modelo y herramientas)",
    },
    model: {
      type: "Delega igual que siempre, pero tú eliges el modelo. Útil para enviar el trabajo a " +
        "otro modelo sin crear un perfil nuevo.",
      destination: "proveedor/modelo.",
      ejemplo: "refuseless/deepseek-v4.1-flash-1017",
      note: "",
      frase: "cambiando solo el modelo",
    },
    external: {
      type: "Sale a otro programa (Claude, Gemini, Codex…) en un hilo aparte, sin el contexto de " +
        "esta conversación.",
      destination: "providerInstanceId/modelo (en T3 Code).",
      ejemplo: "claudeAgent/claude-opus-5-5",
      note: "deja solo claudeAgent/ para el modelo por defecto; los alias legacy (opus, sonnet, haiku, fable) se resuelven al slug del manifiesto",
      frase: "saliendo a otro proveedor (un hilo aparte que no ve el historial)",
    },
  };

  function typeHelp(type) {
    return TYPE_HELP[type] || TYPE_HELP.agent;
  }

  // Pairs known by model name. If Settings has an exact pair, that one wins.
  var PAIRS_BY_NAME = [
    { trozo: "qwen4", agent: "executor-qwen4", nombre: "Qwen4" },
    { trozo: "kimi", agent: "executor-kimi", nombre: "Kimi" },
    { trozo: "deepseek", agent: "executor-deepseek", nombre: "DeepSeek" },
  ];

  /**
   * Subagent that corresponds to a model, with the reason. null if there is no model.
   * Order: exact pair from Settings → pair by name → fallback subagent.
   */
  function suggestedAgent(model) {
    var m = String(model || "").trim().toLowerCase();
    if (!m) return null;
    var a = currentSettings();
    var bareModel = m.indexOf("/") >= 0 ? m.slice(m.indexOf("/") + 1) : m;
    var pairs = a.pairs || {};
    var keys = Object.keys(pairs);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === bareModel) {
        return { valor: pairs[keys[i]], porque: "es la pareja de este modelo en Ajustes" };
      }
    }
    for (var j = 0; j < PAIRS_BY_NAME.length; j++) {
      var p = PAIRS_BY_NAME[j];
      if (m.indexOf(p.trozo) >= 0) {
        return { valor: p.agent, porque: "es la pareja de " + p.nombre + ": el mismo modelo sin abliterated" };
      }
    }
    var fallbackAgent = a.defaultSubagent || "executor";
    if (m.indexOf("glm") >= 0) {
      return { valor: fallbackAgent, porque: "GLM no tiene pareja propia; " + fallbackAgent + " es el subagente genérico de reserva" };
    }
    return { valor: fallbackAgent, porque: "este modelo no tiene pareja conocida; " + fallbackAgent + " es el subagente genérico de reserva" };
  }

  /** Suggestion for the Target field according to type and model, or null. */
  function targetSuggestion(type, model) {
    if (type === "external") {
      return { valor: "claudeAgent/claude-opus-5-5", porque: "es el slug real de T3 Code; cambia claudeAgent por el providerInstanceId que uses" };
    }
    var ag = suggestedAgent(model);
    if (!ag) return null;
    if (type === "agent") return ag;
    // model type: the model that pair works with, if the catalog knows it.
    var info = agentByName(ag.valor);
    if (info && info.model) {
      return { valor: info.model, porque: "es el modelo que usa " + ag.valor + ", la pareja sugerida" };
    }
    return null;
  }

  /** Suggestion for the Plan B field: the abliterated twin of the target, with its reason. */
  function planBSuggestion(type, destination, model) {
    if (destination) {
      var p = planBOf(type, destination, "");
      if (p.origin === "auto") return { valor: p.valor, porque: "es el gemelo abliterado del destino" };
      return null;
    }
    if (model) {
      var g = abliteratedTwin(model, catalog().models || []);
      if (g) return { valor: "model:" + g, porque: "es el gemelo abliterado de ese modelo" };
    }
    return null;
  }

  /**
   * Renders a suggestion under a field: the value, the reason and a button to apply it.
   * If the field already has that value, it confirms it instead of proposing it.
   */
  function renderSuggestion(fieldId, boxId, sug, empty) {
    var box = $(boxId);
    clear(box);
    box.className = "suggestion";
    var current = $(fieldId).value.trim();
    if (!sug) {
      if (empty) compose(box, [empty]);
      return;
    }
    if (current === sug.valor) {
      box.classList.add("suggestion--ok");
      compose(box, ["Coincide con la sugerencia: ", sug.porque, "."]);
      return;
    }
    compose(box, ["Sugerencia: ", ["code", null, sug.valor], " — ", sug.porque, ". "]);
    var b = create("button", "btn btn--link", "Usar " + sug.valor);
    b.type = "button";
    b.addEventListener("click", function () {
      $(fieldId).value = sug.valor;
      var sel = $(fieldId + "-sel");
      if (sel) {
        sel.dataset.manual = "";
        syncDropdown(fieldId);
      }
      checkField(fieldId);
      updatePreview();
      ($(fieldId).hidden && sel ? sel : $(fieldId)).focus();
    });
    box.appendChild(b);
  }

  /** Non-blocking warning if the target agent does not exist in agents/. */
  function missingAgentNotice(itemName) {
    if (!itemName || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(itemName)) return "";
    if (!(catalog().agentes || []).length || agentByName(itemName)) return "";
    return "No existe agents/" + itemName + ".md: créalo, o el trabajo no tendrá a dónde ir.";
  }

  // ---------------------------------------------------------------- modal dropdowns
  // Model, «Delegar en» and Plan B are chosen with a <select>. The <input>s (r-model, r-destination,
  // r-fallback) remain the source of truth: validation, preview and saving read them.
  // «Delegar en» is a SINGLE one for the three forms: its value is "type|target" and on choosing
  // r-type and r-destination are filled in (the form is deduced; «Otro…» opens manual mode).

  var OTHER = "__otro__";

  // Readable names of T3 Code's providerInstanceId values.
  var PROVIDER_NAMES = {
    claudeagent: "Claude Code",
    codex: "Codex",
    antigravity: "Antigravity",
    gemini: "Gemini",
    cursor: "Cursor",
    opencode: "OpenCode",
  };

  function providerName(id) {
    var clean = String(id || "").trim();
    return PROVIDER_NAMES[clean.toLowerCase()] || clean;
  }

  /** Externals from the target catalog (T3 Code's), only those that have a provider. */
  function catalogExternals() {
    return (targetsState().catalog.external || []).filter(function (e) {
      return e && String(e.providerInstanceId || "").trim();
    });
  }

  /** Groups of «Delegar en»: [{titulo, opciones:[{valor:"tipo|destino", etiqueta}]}]. */
  function targetGroups() {
    var cat = catalog();
    var groups = [];
    // Other providers first, one per provider: «Claude Code · Claude Opus 5.5».
    var byProvider = {};
    var order = [];
    catalogExternals().forEach(function (e) {
      var p = String(e.providerInstanceId).trim();
      if (!byProvider[p]) {
        byProvider[p] = [];
        order.push(p);
      }
      byProvider[p].push({
        valor: "external|" + p + "/" + (e.model || ""),
        label: providerName(p) + " · " + (e.label || e.model || ""),
      });
    });
    order.forEach(function (p) {
      byProvider[p].push({ valor: "external|" + p + "/", label: providerName(p) + " · su modelo por defecto" });
      groups.push({ title: providerName(p) + " (otro proveedor, hilo aparte en T3)", options: byProvider[p] });
    });
    groups.push({ title: "Perfiles de OpenCode (subagentes)", options: (cat.agentes || []).map(function (a) {
      return { valor: "agente|" + a.nombre, label: a.model ? a.nombre + " · " + a.model : a.nombre };
    }) });
    groups.push({ title: "Otro modelo con el mismo agente", options: (cat.models || []).map(function (m) {
      return { valor: "model|" + m, label: m };
    }) });
    return groups;
  }

  /** Groups of the conversation's model: the abliterated ones (those that delegate) first. */
  function modelGroups() {
    var models = catalog().models || [];
    var abl = models.filter(function (m) { return /abliterated/i.test(m); });
    var rest = models.filter(function (m) { return !/abliterated/i.test(m); });
    function op(m) { return { valor: m, label: m }; }
    return [
      { title: "Abliterated (los que delegan)", options: abl.map(op) },
      { title: "Otros modelos", options: rest.map(op) },
    ];
  }

  /** Plan B option groups: profiles, models and externals, already with their prefix. */
  function planBGroups() {
    var cat = catalog();
    return [
      { title: "Perfiles (agente:)", options: (cat.agentes || []).map(function (a) {
        return { valor: "agente:" + a.nombre, label: a.model ? a.nombre + " · " + a.model : a.nombre };
      }) },
      { title: "Modelos (model:)", options: (cat.models || []).map(function (m) {
        return { valor: "model:" + m, label: m };
      }) },
      { title: "Otros proveedores (external:)", options: catalogExternals().map(function (e) {
        var p = String(e.providerInstanceId).trim();
        return { valor: "external:" + p + "/" + (e.model || ""), label: providerName(p) + " · " + (e.label || e.model || "") };
      }) },
    ];
  }

  function simpleOption(value, label) {
    var o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  }

  /** Fills a dropdown: first (empty) option, catalog groups and «Otro…» at the end. */
  function fillDropdown(sel, first, groups) {
    clear(sel);
    sel.appendChild(simpleOption("", first));
    var total = 0;
    groups.forEach(function (g) {
      if (!g.options.length) return;
      total += g.options.length;
      var destination = sel;
      if (g.title) {
        destination = document.createElement("optgroup");
        destination.label = g.title;
        sel.appendChild(destination);
      }
      g.options.forEach(function (o) { destination.appendChild(simpleOption(o.valor, o.label)); });
    });
    sel.appendChild(simpleOption(OTHER, "Otro (escribir a mano)…"));
    sel.dataset.empty = total ? "" : "1";
    return total;
  }

  /** Rebuilds the modal's dropdowns with the current catalog. */
  function fillRuleDropdowns() {
    if (!fillDropdown($("r-model-sel"), "— Elige el modelo —", modelGroups())) {
      $("r-model-sel").options[0].textContent = "— No hay modelos en opencode.json: usa «Otro» —";
    }
    if (!fillDropdown($("r-destination-sel"), "— Elige adónde delegar —", targetGroups())) {
      $("r-destination-sel").options[0].textContent = "— El catálogo está vacío: usa «Otro» —";
    }
    fillDropdown($("r-fallback-sel"), "Automático (gemelo abliterado o subagente de reserva)", planBGroups());
    // The free Plan B field suggests the values already prefixed.
    var list = $("list-planb");
    clear(list);
    planBGroups().forEach(function (g) {
      g.options.forEach(function (o) { list.appendChild(simpleOption(o.valor, o.label)); });
    });
  }

  /** Does the dropdown have this option (not counting the empty one or «Otro»)? */
  function dropdownHas(sel, value) {
    if (!value || value === OTHER) return false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === value) return true;
    }
    return false;
  }

  /** «Delegar en» value for the current form and target. */
  function targetKey() {
    return $("r-type").value + "|" + $("r-destination").value.trim();
  }

  /**
   * Syncs the dropdown with its field: the catalog option if it exists; otherwise (or if the
   * user chose «Otro»), «Otro…» and manual mode (for the target) or the visible free field.
   */
  function syncDropdown(fieldId) {
    var sel = $(fieldId + "-sel");
    var input = $(fieldId);
    var isTarget = fieldId === "r-destination";
    var v = input.value.trim();
    var wanted = isTarget ? targetKey() : fieldId === "r-fallback" && v ? normalizePlanB(v) : v;
    var manual = sel.dataset.manual === "1";
    var visible;
    if (!manual && !v && !(fieldId !== "r-fallback" && sel.dataset.empty === "1")) {
      sel.value = "";
      visible = false;
    } else if (!manual && dropdownHas(sel, wanted)) {
      sel.value = wanted;
      visible = false;
    } else {
      sel.value = OTHER;
      visible = true;
    }
    if (isTarget) $("r-destination-manual").hidden = !visible;
    else input.hidden = !visible;
  }

  /** Plan B that is set automatically when choosing another provider: the model's paired profile. */
  function externalAutoPlanB() {
    var ag = suggestedAgent($("r-model").value.trim());
    return ag ? "agente:" + ag.valor : "";
  }

  /**
   * Fills in what is deduced from the target: with another provider (which has no abliterated twin) the
   * Plan B becomes the model's paired profile, if the user did not choose another. If afterwards it changes
   * to a profile or a model, that automatic Plan B is removed (there the abliterated twin applies).
   */
  function applyAutomatics() {
    var fb = $("r-fallback");
    var fbSel = $("r-fallback-sel");
    var placed = fb.dataset.auto || "";
    var untouched = !fb.value.trim() || (placed && fb.value.trim() === placed);
    if (!untouched || fbSel.dataset.manual === "1") {
      fb.dataset.auto = "";
      return;
    }
    var newValue = $("r-type").value === "external" ? externalAutoPlanB() : "";
    fb.value = newValue;
    fb.dataset.auto = newValue;
    syncDropdown("r-fallback");
  }

  /** The user chooses in a dropdown: copies the value to the field, or opens the free field. */
  function chooseFromDropdown(fieldId) {
    var sel = $(fieldId + "-sel");
    var input = $(fieldId);
    if (sel.value === OTHER) {
      sel.dataset.manual = "1";
      if (fieldId === "r-destination") $("r-destination-manual").hidden = false;
      else input.hidden = false;
      input.focus();
    } else {
      sel.dataset.manual = "";
      if (fieldId === "r-destination") {
        var cut = sel.value.indexOf("|");
        if (cut > 0) {
          $("r-type").value = sel.value.slice(0, cut);
          input.value = sel.value.slice(cut + 1);
        } else {
          input.value = "";
        }
        $("r-destination-manual").hidden = true;
      } else {
        input.value = sel.value;
        input.hidden = true;
      }
      if (fieldId === "r-fallback") $("r-fallback").dataset.auto = "";
    }
    if (fieldId === "r-destination") {
      updateType();
      if (input.value.trim() || sel.value === OTHER) checkField("r-destination");
    } else {
      checkField(fieldId);
    }
    if (fieldId !== "r-fallback") applyAutomatics();
    updatePreview();
  }

  /** Readable text of the chosen target («Claude Code · Claude Opus 5.5»), or the value as is. */
  function chosenTargetLabel() {
    var sel = $("r-destination-sel");
    var key = targetKey();
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === key) return sel.options[i].textContent;
    }
    return $("r-destination").value.trim();
  }

  /** Natural-language preview, up to date with every form change. */
  function updatePreview() {
    var model = $("r-model").value.trim();
    var type = $("r-type").value;
    var destination = $("r-destination").value.trim();
    var t = typeHelp(type);
    var view = $("r-view");
    clear(view);

    compose(view, [
      "Cuando uses ",
      model ? ["strong", "mono", model] : ["em", null, "(elige el modelo de la conversación)"],
      ", el trabajo irá a ",
      destination ? ["strong", null, chosenTargetLabel()] : ["em", null, "(elige el destino)"],
      " ",
      ["strong", null, t.frase],
      ".",
    ]);
    if (type === "external") {
      compose(view, [" Recibe el encargo en modo ", ["strong", null, $("r-context").value], "."]);
    }
    var planB = $("r-fallback").value.trim()
      ? normalizePlanB($("r-fallback").value.trim())
      : planBOf(type, destination, "").valor;
    if (planB) {
      compose(view, [
        " Si ",
        type === "external"
          ? "ese proveedor no está disponible"
          : "el destino no está disponible o rechaza la tarea",
        ", irá a ",
        ["strong", "mono", planB],
        ".",
      ]);
    } else if (type === "external") {
      var fallbackAgent = currentSettings().defaultSubagent || "executor";
      compose(view, [
        " Sin plan B: si ese proveedor no está disponible, irá al subagente de reserva ",
        ["strong", "mono", fallbackAgent],
        ".",
      ]);
    }
    if (!$("r-enabled").checked) {
      compose(view, [" ", ["strong", null, "Está apagada:"], " se guarda, pero mientras tanto vale lo de por defecto."]);
    }

    // Suggestions (target and plan B).
    // With a target already chosen from the list the suggestion is redundant: only with the field empty or manual.
    var chosenFromList = destination && $("r-destination-sel").value !== OTHER && $("r-destination-sel").value !== "";
    renderSuggestion("r-destination", "r-destination-suggestion", chosenFromList ? null : targetSuggestion(type, model),
      model ? "" : "Elige primero el modelo de la conversación y te sugeriremos un destino.");
    var notice = type === "external" ? "" : missingAgentNotice(type === "agent" ? destination : "");
    if (notice) $("r-destination-suggestion").appendChild(create("span", "suggestion__notice", notice));
    renderSuggestion("r-fallback", "r-fallback-suggestion", planBSuggestion(type, destination, model), "");
  }

  function markField(field, message) {
    var input = $(field);
    var err = $(field + "-error");
    if (err) err.textContent = message || "";
    var sel = $(field + "-sel");
    [input, sel].forEach(function (el) {
      if (!el) return;
      if (message) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
    });
  }

  /** Clears messages and aria-invalid without validating (when opening the modal). */
  function clearValidation() {
    markField("r-model", "");
    markField("r-destination", "");
    markField("r-fallback", "");
    $("errors-rule").textContent = "";
  }

  // Messages that say what to do. Used by validation while typing and by the submit one.
  var MSG = {
    modeloFalta: "Escribe el modelo de la conversación, p. ej. refuseless/qwen4-35b-abliterated.",
    modeloEspacios: "Quita los espacios del modelo: se escribe como proveedor/modelo.",
    destinoFalta: "Elige el destino en la lista (o «Otro» para escribirlo) o pulsa «Usar» en la sugerencia.",
    destinoAgente: "Para «Usar un perfil» escribe solo el nombre del subagente, sin «/» (p. ej. executor-qwen4). " +
      "Si quieres forzar un modelo, cambia la forma a «Cambiar solo el modelo».",
    destinoModelo: "Para «Cambiar solo el modelo» escribe proveedor/modelo, p. ej. refuseless/deepseek-v4.1-flash-fast.",
    destinoExterno: "Para «Salir a otro proveedor» escribe providerInstanceId/modelo (p. ej. claudeAgent/claude-opus-5-5) " +
      "o solo claudeAgent/ para su modelo por defecto. Los alias legacy se resuelven al slug del manifiesto.",
    fallbackFormato: "El Plan B se escribe como agent:NOMBRE, model:proveedor/modelo o " +
      "external:proveedor/modelo (también vale el nombre del subagente a secas).",
  };

  /** Is the text a valid Plan B? */
  function isValidPlanB(value) {
    var v = String(value || "").trim();
    if (!v) return true;
    if (/^(agente|model|external):.+$/i.test(v)) return true;
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
  }

  /** Validates a single field and renders its message. Used while typing, not on open. */
  function checkField(field) {
    var model = $("r-model").value.trim();
    var type = $("r-type").value;
    var destination = $("r-destination").value.trim();
    var fallback = $("r-fallback").value.trim();
    var message = "";

    if (field === "r-model") {
      if (!model) message = MSG.modeloFalta;
      else if (/\s/.test(model)) message = MSG.modeloEspacios;
    } else if (field === "r-destination") {
      if (!destination) message = MSG.destinoFalta;
      else if (type === "agent" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(destination)) {
        message = MSG.destinoAgente;
      } else if (type === "model" && !/^[^/\s]+\/[^/\s]+$/.test(destination)) {
        message = MSG.destinoModelo;
      } else if (type === "external" && !/^[^/\s]+\/[^/\s]*$/.test(destination)) {
        message = MSG.destinoExterno;
      }
    } else if (field === "r-fallback") {
      if (!isValidPlanB(fallback)) message = MSG.fallbackFormato;
    }
    markField(field, message);
  }

  function validateForm() {
    var type = $("r-type").value;
    var problems = [];

    ["r-model", "r-destination", "r-fallback"].forEach(function (c) {
      checkField(c);
      var err = $(c + "-error");
      if (err && err.textContent) problems.push(err.textContent);
    });
    return problems;
  }

  function openModal(rule) {
    editingId = rule ? rule.id : null;
    $("modal-title").textContent = rule ? "Editar regla " + rule.id : "Nueva regla";
    $("btn-save-rule").textContent = rule ? "Guardar cambios" : "Crear regla";
    $("r-id").value = rule ? rule.id : "";
    $("r-model").value = rule ? rule.model || "" : "";
    $("r-type").value = rule ? rule.type || "agent" : "agent";
    // The target is NOT preloaded: the suggestion (with its reason) appears under the field.
    $("r-destination").value = rule ? rule.destination || "" : "";
    $("r-context").value = rule && (rule.context === "full" || rule.context === "completo") ? "full" : "brief";
    $("r-fallback").value = rule ? rule.fallback || rule["respaldo"] || "" : "";
    $("r-note").value = rule && rule.note ? rule.note : "";
    $("r-enabled").checked = !rule || rule.enabled !== false;
    $("r-model-sel").dataset.manual = "";
    $("r-destination-sel").dataset.manual = "";
    $("r-fallback-sel").dataset.manual = "";
    $("r-fallback").dataset.auto = "";
    updateType();
    // Do not validate on open: empty fields must not be marked red before the
    // user types. When editing, existing values are shown without error.
    clearValidation();
    var dlg = $("modal-rule");
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    ($("r-model").hidden ? $("r-model-sel") : $("r-model")).focus();
  }

  function closeModal() {
    var dlg = $("modal-rule");
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
    editingId = null;
  }

  /** Fills in the help and the dropdowns according to the form. */
  function updateType() {
    var type = $("r-type").value;
    var t = typeHelp(type);
    $("row-external").style.display = type === "external" ? "" : "none";
    // Target help: format, example and (if there is one) note. The placeholder follows the example.
    $("r-destination-help-text").textContent = t.destination;
    $("r-destination-example").textContent = t.ejemplo;
    $("r-destination-note").textContent = t.note ? "(" + t.note + ")" : "";
    $("r-destination").placeholder = "p. ej. " + t.ejemplo;
    // Target suggestions according to the type.
    var list = $("list-destinations");
    clear(list);
    var cat = catalog();
    var options = type === "agent" ? cat.agentes.map(function (a) { return a.nombre; }) : cat.models;
    options.forEach(function (v) {
      var o = document.createElement("option");
      o.value = v;
      list.appendChild(o);
    });
    // Dropdowns (model, «Delegar en» and Plan B) with the current catalog.
    fillRuleDropdowns();
    syncDropdown("r-model");
    syncDropdown("r-destination");
    syncDropdown("r-fallback");
    // The form is deduced from the chosen target: it says which one it is and what it does.
    if (!$("r-destination").value.trim() && $("r-destination-sel").value !== OTHER) {
      $("r-type-help").textContent = "Elige un proveedor (Claude Code, Codex…), un perfil o un modelo: " +
        "la forma de delegar se deduce de lo que elijas.";
    } else {
      $("r-type-help").textContent = typeLabel(type) + ": " + t.type;
    }
    // If there was already an error on the target, it is re-evaluated with the new type's format.
    if ($("r-destination").getAttribute("aria-invalid") === "true") checkField("r-destination");
    updatePreview();
  }

  function saveRule(ev) {
    ev.preventDefault();
    var problems = validateForm();
    if (problems.length) {
      showRuleErrors(problems);
      return;
    }
    var data = {
      model: $("r-model").value.trim(),
      type: $("r-type").value,
      destination: $("r-destination").value.trim(),
      enabled: $("r-enabled").checked,
    };
    // `note` and `respaldo` are ALWAYS sent (even if empty): otherwise, when editing a
    // rule and clearing the text or the Plan B, the core's `editar` kept the previous value.
    data.note = $("r-note").value.trim();
    var planB = $("r-fallback").value.trim();
    data.fallback = planB ? normalizePlanB(planB) : "";
    // If the rule carried the old `fallback` field, it is cleared at the same time: otherwise, when emptying the
    // Plan B the old `fallback` would resurface (the core uses it as an alias of `respaldo`).
    data.fallback = "";
    if (data.type === "external") {
      data.context = $("r-context").value;
    }

    var wasEdit = !!editingId;
    var request = wasEdit
      ? api("/api/regla/" + encodeURIComponent(editingId), { metodo: "PUT", body: data })
      : api("/api/regla", { metodo: "POST", body: data });

    request
      .then(function () {
        closeModal();
        var title = wasEdit ? "Regla actualizada." : "Regla creada.";
        notify("ok", data.enabled
          ? title + " Se aplica la próxima vez que " + data.model + " delegue."
          : title + " Está apagada: actívala en la tabla cuando quieras usarla.");
        return reload(true);
      })
      .catch(function (e) {
        showRuleErrors(problemsOf(e) || [explainError(e)]);
      });
  }

  function showRuleErrors(list) {
    var box = $("errors-rule");
    clear(box);
    if (!list.length) return;
    box.appendChild(create("strong", null, "No se ha guardado. Corrige esto y vuelve a pulsar Guardar:"));
    var ul = create("ul");
    list.forEach(function (t) { ul.appendChild(create("li", null, t)); });
    box.appendChild(ul);
  }

  // ---------------------------------------------------------------- render: settings

  function renderSettings() {
    var a = currentSettings();
    $("path-settings").textContent = (status && status.ajustesArchivo) || "abliterated-optimizer.json";
    $("aj-enabled").checked = a.enabled !== false;
    $("aj-ask-destination").checked = a.askDestination === true;
    $("aj-plan-always").checked = a.alwaysPlan === true;
    // On by default (same as the plugin): only an explicit `false` turns it off.
    $("aj-plan-parallel").checked = a.parallelPlan !== false;
    $("aj-plan-threads-t3").checked = a.planT3Threads !== false;
    $("aj-fallback-refusal").value = a.refusalFallback || "auto";
    $("aj-mark").value = a.mark || "";
    $("aj-subagent").value = a.defaultSubagent || "";
    $("aj-provider").value = a.provider || "";
    renderPairs(a.pairs || {});
    renderChips("chips-respect", a.respectedAgents || [], "respectedAgents");
    renderTools(a.allowed || []);
    originalSettings = JSON.parse(JSON.stringify(a));
    renderUnsavedSettings();
  }

  /** Normalizes the settings to compare them: applies the same defaults that the
   *  form renders and sorts the lists (the plugin merges by short name, the order
   *  of allowed/respetar does not matter). */
  function normalizeForCompare(a) {
    return {
      enabled: a.enabled !== false,
      askDestination: a.askDestination === true,
      alwaysPlan: a.alwaysPlan === true,
      parallelPlan: a.parallelPlan !== false,
      planT3Threads: a.planT3Threads !== false,
      refusalFallback: a.refusalFallback || "auto",
      provider: a.provider || "",
      mark: a.mark || "",
      defaultSubagent: a.defaultSubagent || "",
      pairs: a.pairs || {},
      respectedAgents: (a.respectedAgents || []).slice().sort(),
      allowed: (a.allowed || []).slice().sort(),
    };
  }

  /** Does the form differ from the loaded state in any key? The base is originalSettings,
   *  the copy of estado.ajustes that renderSettings() fixed on load or save (comparing against
   *  the raw estado.ajustes would give false «dirty» results because of the form's default values). */
  function settingsDirty() {
    if (!originalSettings) return false;
    return JSON.stringify(normalizeForCompare(originalSettings)) !==
      JSON.stringify(normalizeForCompare(readSettingsForm()));
  }

  /** Persistent unsaved-changes indicator: visible while the form differs. */
  function renderUnsavedSettings() {
    $("settings-without-save").hidden = !settingsDirty();
  }

  /** With unsaved Settings changes, asks permission before losing them. true = continue. */
  function canLeaveSettings(reason) {
    if (!settingsDirty()) return true;
    return window.confirm(
      "Tienes cambios sin guardar en Ajustes.\n\n" +
      "Si " + reason + " ahora se perderán. Guárdalos antes con «Guardar ajustes» " +
      "o cancela para seguir editando.",
    );
  }

  function renderPairs(pairs) {
    var container = $("pairs");
    clear(container);
    var entries = Object.entries(pairs);
    if (!entries.length) {
      container.appendChild(create("p", "help",
        "Sin parejas: todo modelo con la marca irá al subagente de reserva. Añade una para darle a un modelo su propio subagente."));
      return;
    }
    entries.forEach(function (pair) {
      container.appendChild(pairRow(pair[0], pair[1]));
    });
  }

  function pairRow(model, agent) {
    var row = create("div", "pair");
    var modelInput = document.createElement("input");
    modelInput.type = "text";
    modelInput.value = model || "";
    modelInput.placeholder = "qwen4-35b-abliterated";
    modelInput.setAttribute("list", "list-models");
    modelInput.setAttribute("aria-label", "Modelo abliterated de la pareja (sin proveedor)");
    var agentInput = document.createElement("input");
    agentInput.type = "text";
    agentInput.value = agent || "";
    agentInput.placeholder = "executor-qwen4";
    agentInput.setAttribute("list", "list-agents");
    agentInput.setAttribute("aria-label", "Subagente que hace de pareja");
    var b = create("button", "btn danger", "Quitar");
    b.type = "button";
    b.setAttribute("aria-label", "Quitar pareja " + (model || "nueva"));
    b.addEventListener("click", function () { row.parentNode.removeChild(row); });
    row.appendChild(modelInput);
    row.appendChild(agentInput);
    row.appendChild(b);
    return row;
  }

  function renderChips(id, values, field) {
    var container = $(id);
    clear(container);
    values.forEach(function (v) {
      var chip = create("span", "chip", v);
      var b = create("button", null, "×");
      b.type = "button";
      b.setAttribute("aria-label", "Quitar " + v);
      b.addEventListener("click", function () { removeChip(field, v); });
      chip.appendChild(b);
      container.appendChild(chip);
    });
  }

  /**
   * Values of a chip container. CONTRACT (see styles.css): the first child node of
   * .chip is the value's text; the button's "×" comes after.
   */
  function chipsOf(id) {
    return Array.prototype.map.call(document.querySelectorAll("#" + id + " .chip"), function (c) {
      // The chip's text includes the button's "×": the first text node is taken.
      return (c.firstChild && c.firstChild.nodeValue ? c.firstChild.nodeValue : c.textContent).trim();
    });
  }

  function removeChip(field, value) {
    if (field === "allowed") {
      // The allowed chips hold ONLY the manual entries (those not in the
      // catalog): that chip is removed without touching the checkboxes, which never live in a chip.
      var remaining = chipsOf("chips-allowed").filter(function (v) { return v !== value; });
      renderChips("chips-allowed", remaining, "allowed");
      return;
    }
    var a = readSettingsForm();
    a[field] = (a[field] || []).filter(function (v) { return v !== value; });
    renderChips("chips-respect", a.respectedAgents, "respectedAgents");
  }

  // ---------------------------------------------------------------- settings: tools catalog

  /** Fallback internal tools (if the server does not send `internas`): always checked.
   *  Must match INTERNAL_ALLOWED of the plugin/core (v3: plan + management from the chat). */
  var INTERNAL_TOOLS_FALLBACK = [
    "proponer_plan",
    "marcar_tarea",
    "cancelar_plan",
    "abrir_ui",
    "ver_reglas",
    "ver_destinos",
    "ver_plan",
    "ver_capacidades",
    "activar_regla",
    "fijar_destino",
  ];

  /** Short name of a tool: same logic as the plugin and the core (mcp__x__read -> read). */
  function shortOf(itemName) {
    var t = String(itemName || "");
    var i = t.lastIndexOf("__");
    if (i >= 0) return t.slice(i + 2).toLowerCase();
    var j = t.lastIndexOf(":");
    if (j >= 0) return t.slice(j + 1).toLowerCase();
    return t.toLowerCase();
  }

  /** Reads /api/tools (catalog the plugin dumps into tools-catalog.json). Never throws. */
  function loadTools() {
    return api("/api/tools")
      .then(function (r) { toolsCatalog = r || null; })
      .catch(function () { toolsCatalog = null; });
  }

  /** true if there is a usable catalog (it exists and has at least one tool). */
  function hasToolsCatalog() {
    return !!(toolsCatalog && toolsCatalog.exists && (toolsCatalog.tools || []).length);
  }

  /** Tools the plugin always merges into `allowed` (they are checked and disabled). */
  function getInternalTools() {
    var v = toolsCatalog && Array.isArray(toolsCatalog.internalTools)
      ? toolsCatalog.internalTools
      : INTERNAL_TOOLS_FALLBACK;
    return v.map(String);
  }

  /** Map short -> true with the catalog's short names: separates checks from manual chips. */
  function catalogShorts() {
    var set = {};
    ((toolsCatalog && toolsCatalog.tools) || []).forEach(function (t) {
      set[String(t.corto)] = true;
    });
    return set;
  }

  /**
   * Renders the compact allowed section: only the plugin's internal tools (checked and
   * disabled; the plugin always merges them into `allowed`) and the manual chips for the
   * allowed values that are not in the catalog. The long (host/MCP) catalog is no longer
   * listed: to manage it, edit abliterated-optimizer.json. Without a catalog (or empty) it falls back to
   * the usual manual mode: all values as chips and a notice that explains why.
   */
  function renderTools(allowed) {
    var box = $("tools-box");
    var notice = $("tools-notice");
    var vals = allowed || [];

    if (!hasToolsCatalog()) {
      box.hidden = true;
      notice.hidden = false;
      notice.textContent = (toolsCatalog && toolsCatalog.notice) ||
        "No se pudo leer el catálogo de tools; añade a mano las que quieras permitir con la entrada de abajo.";
      renderChips("chips-allowed", vals, "allowed");
      return;
    }

    notice.hidden = true;
    box.hidden = false;

    // Only the internal ones, fixed: checked and disabled (no host/MCP groups).
    var internalTools = getInternalTools();
    var list = $("list-tools");
    clear(list);
    internalTools.forEach(function (short) { list.appendChild(internalToolRow(short)); });

    // Manual chips: only the values that are NOT in the catalog (and not internal, which
    // are always active). On save they are merged with the internal ones and with what was already saved
    // from the catalog (readSettingsForm).
    var shorts = catalogShorts();
    var manualEntries = vals.filter(function (p) {
      var v = String(p);
      return !shorts[v] && internalTools.indexOf(v) < 0;
    });
    renderChips("chips-allowed", manualEntries, "allowed");
  }

  /**
   * Fixed row of a plugin internal tool: checked and disabled checkbox (the plugin
   * always merges it into `allowed`, it cannot be removed).
   */
  function internalToolRow(short) {
    var row = create("label", "tools__row");
    row.setAttribute("data-short", String(short));
    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "tools__check";
    cb.checked = true;
    cb.disabled = true;
    cb.title = "Tool interna del plugin: siempre permitida (no se puede quitar)";
    row.appendChild(cb);
    row.appendChild(create("span", "tools__name", String(short)));
    return row;
  }

  /** Short names of the tools checked with a checkbox (the internal ones; empty if there is no catalog). */
  function checkedTools() {
    return Array.prototype.map.call(
      document.querySelectorAll('#list-tools input[type="checkbox"]:checked'),
      function (c) { return c.getAttribute("data-short"); },
    ).filter(Boolean);
  }

  function readSettingsForm() {
    var pairs = {};
    var rows = document.querySelectorAll("#pairs .pair");
    for (var i = 0; i < rows.length; i++) {
      var inputs = rows[i].querySelectorAll("input");
      var m = inputs[0].value.trim();
      var a = inputs[1].value.trim();
      if (m && a) pairs[m] = a;
    }
    // allowed = checked internals ∪ manual chips ∪ what was already saved from the catalog.
    // The panel no longer renders the catalog (host/MCP): what was saved is kept
    // as is on save (it is not deleted from here; the JSON is edited by hand). Without a catalog, the
    // chips already carry all the values and the union reduces to the old behavior.
    // The plugin normalizes by short name and merges the internal ones, so the order does not matter.
    var allowed = checkedTools();
    chipsOf("chips-allowed").forEach(function (v) {
      if (allowed.indexOf(v) < 0) allowed.push(v);
    });
    if (originalSettings && hasToolsCatalog()) {
      var shorts = catalogShorts();
      (originalSettings.allowed || []).forEach(function (v) {
        var s = String(v);
        if (shorts[s] && allowed.indexOf(s) < 0) allowed.push(s);
      });
    }
    return {
      enabled: $("aj-enabled").checked,
      askDestination: $("aj-ask-destination").checked,
      alwaysPlan: $("aj-plan-always").checked,
      parallelPlan: $("aj-plan-parallel").checked,
      planT3Threads: $("aj-plan-threads-t3").checked,
      refusalFallback: $("aj-fallback-refusal").value,
      provider: $("aj-provider").value.trim(),
      mark: $("aj-mark").value.trim(),
      defaultSubagent: $("aj-subagent").value.trim(),
      pairs: pairs,
      respectedAgents: chipsOf("chips-respect"),
      allowed: allowed,
    };
  }

  // Only one Settings write at a time: if a switch is pressed while the previous
  // PUT is still in flight, it is ignored (the switches stay disabled until it
  // finishes) to avoid chaining writes that overwrite each other.
  var savingSettings = false;
  // Switch -> key in the settings file. Switches are saved ALONE and send only
  // their field (see saveSingleSetting).
  var SWITCH_KEYS = {
    "aj-enabled": "enabled",
    "aj-ask-destination": "askDestination",
    "aj-plan-always": "alwaysPlan",
    "aj-plan-parallel": "parallelPlan",
    "aj-plan-threads-t3": "planT3Threads",
  };
  var SETTINGS_SWITCHES = Object.keys(SWITCH_KEYS);

  function lockSettingsSwitches(lock) {
    SETTINGS_SWITCHES.forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = !!lock;
    });
  }

  /** Value that renderSettings renders for a switch key (with its default values). */
  function switchValue(a, key) {
    if (key === "enabled") return a.enabled !== false;
    if (key === "parallelPlan") return a.parallelPlan !== false;
    return a[key] === true;
  }

  /**
   * Saves ONE Settings switch sending ONLY that field. The PUT accepts partial keys
   * (lib/delegations-core.mjs merges with the file), so a tab with a stale form
   * can no longer revert what was saved in another window: before, the ENTIRE form was resent and,
   * e.g., `alwaysPlan` went back to that tab's old value.
   * The form is not re-rendered (unsaved texts/pairs would be lost): only the switch and
   * the comparison base are updated.
   */
  function saveSingleSetting(id) {
    var key = SWITCH_KEYS[id];
    var el = $(id);
    if (!key || !el || savingSettings) return;
    var data = {};
    data[key] = el.checked === true;
    savingSettings = true;
    lockSettingsSwitches(true);
    api("/api/ajustes", { metodo: "PUT", body: data })
      .then(function (r) {
        if (status) status.settings = r.settings;
        if (r && r.settings) originalSettings = JSON.parse(JSON.stringify(r.settings));
        notify("ok", "Ajustes guardados. El plugin los usará en la próxima delegación.");
        return reload(true);
      })
      .catch(function (e) {
        // Back to what is in the file: what looks on is what is applied.
        el.checked = switchValue(originalSettings || currentSettings(), key);
        notify("error", "No se ha guardado el interruptor. Corrige esto y vuelve a intentarlo:",
          problemsOf(e) || [explainError(e)]);
      })
      .then(function () {
        savingSettings = false;
        lockSettingsSwitches(false);
        renderUnsavedSettings();
      });
  }

  function saveSettings(ev) {
    if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
    if (savingSettings) return;
    savingSettings = true;
    lockSettingsSwitches(true);
    var data = readSettingsForm();
    api("/api/ajustes", { metodo: "PUT", body: data })
      .then(function (r) {
        notify("ok", "Ajustes guardados. El plugin los usará en la próxima delegación.");
        if (status) status.settings = r.settings;
        renderSettings();
        return reload(true);
      })
      .catch(function (e) {
        notify("error", "No se han guardado los ajustes. Corrige esto y vuelve a pulsar «Guardar ajustes»:",
          problemsOf(e) || [explainError(e)]);
      })
      .then(function () {
        savingSettings = false;
        lockSettingsSwitches(false);
      });
  }

  // ---------------------------------------------------------------- catalog

  function renderCatalog() {
    var cat = catalog();

    var modelsContainer = $("cat-models");
    if (modelsContainer) {
      clear(modelsContainer);
      cat.models.forEach(function (m) {
        var li = create("li");
        li.appendChild(create("span", null, m));
        modelsContainer.appendChild(li);
      });
      $("count-models").textContent = String(cat.models.length);
    }

    var agentsContainer = $("cat-agents");
    if (agentsContainer) {
      clear(agentsContainer);
      cat.agentes.forEach(function (a) {
        var li = create("li");
        li.appendChild(document.createTextNode(a.nombre));
        li.appendChild(create("span", null, a.model || a.modo || ""));
        agentsContainer.appendChild(li);
      });
      $("count-agents").textContent = String(cat.agentes.length);
    }

    // datalists
    var modelsDatalist = $("list-models");
    if (modelsDatalist) {
      clear(modelsDatalist);
      cat.models.forEach(function (m) {
        var o = document.createElement("option");
        o.value = m;
        modelsDatalist.appendChild(o);
      });
    }
    var agentsDatalist = $("list-agents");
    if (agentsDatalist) {
      clear(agentsDatalist);
      cat.agentes.forEach(function (a) {
        var o = document.createElement("option");
        o.value = a.nombre;
        if (a.model) o.label = a.model;
        agentsDatalist.appendChild(o);
      });
    }
    updateType();
  }

  // ---------------------------------------------------------------- targets

  /** Target catalog as the server sends it ({existe, archivo, catalogo, error}). */
  function targetsState() {
    var d = status && status.destinations;
    if (!d || typeof d !== "object") return { exists: false, file: "", error: null, catalog: { local: [], external: [] } };
    return {
      exists: d.exists === true,
      file: d.file || "",
      error: d.error || null,
      catalog: d.catalog || { local: [], external: [] },
    };
  }

  /** Origin chip: "manual" (yours) or "T3" (read from T3 Code). */
  function originChip(manual) {
    return create("span", "chip" + (manual ? " chip--manual" : ""), manual ? "manual" : "T3");
  }

  function renderTargets() {
    var body = $("body-destinations");
    if (!body) return;
    clear(body);

    var d = targetsState();
    var local = d.catalog.local || [];
    var external = d.catalog.external || [];
    var total = local.length + external.length;

    $("count-destinations").textContent = String(total);
    $("destinations-empty").hidden = total > 0;
    $("path-destinations").textContent = d.file || "destinations.json";

    var notice = $("notice-destinations");
    if (d.error) {
      notice.hidden = false;
      notice.textContent = "No se puede leer el catálogo: " + d.error + " Mientras tanto mandan las reglas.";
    } else if (!d.exists) {
      notice.hidden = false;
      notice.textContent = "Todavía no hay catálogo (destinations.json). Pulsa «Refrescar desde T3» para generarlo; " +
        "hasta entonces el selector no se ofrece y mandan las reglas.";
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    var updatedAt = (status && status.destinations && status.destinations.catalog && status.destinations.catalog.updatedAt) || "";
    $("destinations-updated").textContent = updatedAt
      ? "Actualizado: " + updatedAt + " · se lee de T3 Code y de agents/; tus entradas «manual» no se borran."
      : "";

    var n = 0;
    function row(destination, model, label, manual) {
      n++;
      var tr = create("tr");
      tr.appendChild(create("td", "mono", String(n)));
      tr.appendChild(textCell("mono cut", destination));
      tr.appendChild(model ? textCell("mono cut", model) : notApplicableCell("mono"));
      tr.appendChild(label ? create("td", "note", label) : notApplicableCell("note"));
      var tdOrigin = create("td");
      tdOrigin.appendChild(originChip(manual));
      tr.appendChild(tdOrigin);
      body.appendChild(tr);
    }

    local.forEach(function (l) {
      row(l.agent, l.model || "", l.label || "", l.manual === true);
    });
    external.forEach(function (e) {
      row(e.providerInstanceId, e.model || "", e.label || "", e.manual === true);
    });
  }

  // ---------------------------------------------------------------- capabilities

  // Response of /api/capacidades (null = not loaded yet). Read-only: the map is written by
  // the plugin (first launch), refresh-models.mjs (API, 6 h task) and the «Refrescar» button
  // (local sources). Nothing is edited here.
  var capabilities = null;

  /** Requests /api/capacidades. Never throws: a failure is stored as {ok:false, error}. */
  function loadCapabilities() {
    return api("/api/capacidades")
      .then(function (r) { capabilities = r || null; })
      .catch(function (e) { capabilities = { ok: false, error: explainError(e) }; });
  }

  /** "sí" / "no" / "sin datos" for boolean capabilities (undefined = unknown). */
  function yesNoText(v) {
    return v === true ? "sí" : v === false ? "no" : "sin datos";
  }

  /**
   * Readable price. Supports the map's two formats: the Refuseless API one
   * (input_per_m, snake_case) and the models.dev catalog one (inputPerM, camelCase).
   */
  function capabilityPrice(p) {
    if (!p || typeof p !== "object") return "sin datos";
    function n(v) {
      if (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) return null;
      return Number(v);
    }
    function pick() {
      for (var i = 0; i < arguments.length; i++) {
        var x = n(arguments[i]);
        if (x !== null) return x;
      }
      return null;
    }
    var priceIn = pick(p.inputPerM, p.input_per_m, p.input);
    var priceOut = pick(p.outputPerM, p.output_per_m, p.output);
    var cache = pick(p.cachedInputPerM, p.cached_input_per_m, p.cache && p.cache.read);
    var currency = typeof p.currency === "string" && p.currency ? p.currency : "USD";
    var parts = [];
    if (priceIn !== null) parts.push("entrada " + priceIn + "/" + currency + " por M");
    if (priceOut !== null) parts.push("salida " + priceOut + "/" + currency + " por M");
    if (cache !== null) parts.push("cache " + cache + "/" + currency + " por M");
    return parts.length ? parts.join(" · ") : "sin datos";
  }

  /** Source chip: api (accent), catalog (notice: it is inferred), manifest, fallback. */
  function sourceChip(source) {
    var className = source === "api" ? "chip--agent"
      : source === "catalogo" ? "chip--manual"
      : source === "manifiesto" ? "chip--model"
      : "chip--auto";
    return create("span", "chip " + className, source || "?");
  }

  function renderCapabilities() {
    var body = $("body-capabilities");
    if (!body) return;
    clear(body);

    var c = capabilities || {};
    var models = Array.isArray(c.models) ? c.models : [];

    $("count-capabilities").textContent = String(models.length);
    $("capabilities-empty").hidden = models.length > 0 || !!c.error;

    var notice = $("notice-capabilities");
    if (c.error) {
      notice.hidden = false;
      notice.textContent = c.corrupto
        ? "capabilities.json está corrupto y no se pisa: " + c.error +
          " Corrígelo o bórralo y pulsa «Refrescar» para reconstruirlo."
        : "No se pueden leer las capacidades: " + c.error;
    } else if (!c.exists) {
      notice.hidden = false;
      notice.textContent = "Todavía no hay capacidades (capabilities.json). Pulsa «Refrescar» para " +
        "reconstruirlas con las fuentes locales (catálogo, manifiesto de T3 y fallback); el refresco " +
        "con la API de Refuseless lo hace la tarea de 6 h (refresh-models.mjs).";
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    $("capabilities-updated").textContent = c.updatedAt
      ? "Actualizado: " + c.updatedAt + " · fuente de cada fila en la columna «Fuente»; " +
        "lo del catálogo está inferido (models.dev, sin confirmar por la API)."
      : "";

    models.forEach(function (m) {
      var tr = create("tr");
      tr.appendChild(textCell("mono cut", m.id || m.model || ""));
      tr.appendChild(create("td", null, yesNoText(m.vision)));

      var reasonText = yesNoText(m.reasoning);
      if (m.reasoning === true && Array.isArray(m.efforts) && m.efforts.length) {
        reasonText += " (" + m.efforts.join("/") + ")";
      }
      tr.appendChild(create("td", null, reasonText));
      tr.appendChild(create("td", null, yesNoText(m.tools)));
      tr.appendChild(textCell("note", capabilityPrice(m.pricing)));

      var tdSource = create("td");
      tdSource.appendChild(sourceChip(m.source));
      tr.appendChild(tdSource);
      tr.appendChild(create("td", null, m.inferred === true ? "sí" : "no"));
      body.appendChild(tr);
    });
  }

  // ---------------------------------------------------------------- conversations

  // State of the «Conversaciones» tab. Loaded when opened and refreshed on its own every 5 s
  // only while visible (no websockets: they are two read-only queries).
  var conv = {
    proyectos: [],
    list: [],
    seleccion: null, // threadId of the open conversation
    arbol: null,
    nodo: null, // selected node within the tree
    detalle: null, // { sesion, contexto } of the selected node
    options: null, // target catalog (once)
    plan: [], // editable copy of the node's plan
    planStatus: "draft", // borrador | confirmado | ejecutando | terminado | cancelado
    planRuta: "", // folder of the plan's .md files
    planAviso: "", // plan notice (e.g. if session.prompt failed)
    planEditado: false, // there are unsaved local edits: polling must not overwrite them
    mostrarCerrados: false, // show conversations with a finished/cancelled plan (hidden by default)
    paso: "list", // list | acciones | accion
    accion: null, // plan | destino | detalle (paso 3)
    timer: null,
    cargando: false,
  };

  var ACTION_TITLES = { plan: "Plan de tareas", destino: "Destino", detalle: "Coste y mensajes" };
  // Element of each step-3 action (the action ids stay as they are; the element ids are English).
  var CONV_STEP_IDS = { plan: "conv-step-plan", destino: "conv-step-destination", detalle: "conv-step-detail" };

  /** Shows a step (1 list, 2 what to do, 3 the chosen action) and adjusts the steps bar. */
  function convGo(step, action) {
    if (step === "accion" && !action) action = conv.accion;
    if (step === "accion" && !action) step = "acciones";
    if (step !== "list" && !conv.seleccion) step = "list";
    conv.paso = step;
    if (step === "accion") conv.accion = action;
    if (step !== "accion" || action !== "plan") closeNewTask();

    $("conv-step-list").hidden = step !== "list";
    $("conv-step-actions").hidden = step !== "acciones";
    ["plan", "destino", "detalle"].forEach(function (a) {
      $(CONV_STEP_IDS[a]).hidden = !(step === "accion" && conv.accion === a);
    });

    $("conv-go-actions").disabled = !conv.seleccion;
    $("conv-go-action").disabled = !conv.seleccion || !conv.accion;
    $("conv-paso3-text").textContent = ACTION_TITLES[conv.accion] || "Acción";
    [["list", "conv-go-list"], ["acciones", "conv-go-actions"], ["accion", "conv-go-action"]].forEach(function (p) {
      if (p[0] === step) $(p[1]).setAttribute("aria-current", "step");
      else $(p[1]).removeAttribute("aria-current");
    });

    var nav = document.querySelector(".steps");
    if (nav && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: "start" });
  }

  /** With unsaved plan edits, asks permission before losing them. true = continue. */
  function canDiscardPlan(reason) {
    if (!conv.planEditado) return true;
    return window.confirm(
      "Tienes cambios sin guardar en el plan de tareas.\n\n" +
      "Si " + reason + " ahora se perderán. Guárdalos antes con «Guardar plan» " +
      "o cancela para seguir editando.",
    );
  }

  function canRunPlan() {
    var status = conv.planStatus || "draft";
    return !!(conv.nodo && conv.nodo.sesId) && conv.plan.length > 0 && status !== "confirmed" && status !== "running";
  }

  // Step 2 cards. They are created once and polling only updates their text (does not steal focus).
  var CONV_ACTIONS = [
    { id: "plan", title: "Plan de tareas", ir: function () { convGo("accion", "plan"); } },
    { id: "anadir", title: "Añadir una tarea", ir: function () { convGo("accion", "plan"); openNewTask(); } },
    { id: "ejecutar", title: "Ejecutar el plan", ir: function () { runPlan(true); } },
    { id: "destino", title: "Destino de la sesión", ir: function () { convGo("accion", "destino"); } },
    { id: "detalle", title: "Coste y mensajes", ir: function () { convGo("accion", "detalle"); } },
  ];

  function createActionCards() {
    var container = $("conv-actions");
    CONV_ACTIONS.forEach(function (a) {
      var b = create("button", "action-card");
      b.type = "button";
      b.id = "conv-accion-" + a.id;
      b.setAttribute("role", "listitem");
      var texts = create("span", "action-card__texts");
      texts.appendChild(create("span", "action-card__title", a.title));
      texts.appendChild(create("span", "action-card__desc"));
      b.appendChild(texts);
      b.appendChild(create("span", "action-card__arrow", "›"));
      b.addEventListener("click", a.ir);
      container.appendChild(b);
    });
  }

  function targetLabel(id) {
    if (!id || id === "auto") return "Automático (según las reglas)";
    var o = (conv.options || []).filter(function (x) { return x.id === id; })[0];
    return o ? o.label : id;
  }

  function renderActions() {
    var hasSession = !!(conv.nodo && conv.nodo.sesId);
    var detailRow = conv.detalle || {};
    var session = detailRow.sesion || null;
    var ctx = detailRow.context || {};
    var status = conv.planStatus || "draft";
    var pending = conv.plan.filter(function (t) { return t.status !== "done" && t.status !== "cancelled"; }).length;
    var description = {
      plan: conv.plan.length
        ? count(conv.plan.length, "tarea", "tareas") + " · " + (PLAN_LABELS[status] || status) + (conv.planEditado ? " · sin guardar" : "")
        : "Sin plan todavía",
      anadir: status === "draft" || !conv.plan.length ? "Al final del plan" : "Al final del plan (vuelve a borrador)",
      ejecutar: !conv.plan.length
        ? "Primero añade alguna tarea"
        : status === "confirmed" || status === "running"
          ? "Ya está en marcha"
          : count(pending, "tarea pendiente", "tareas pendientes") + " · el plugin empieza en unos segundos",
      destino: targetLabel(ctx.destination),
      detalle: session
        ? Number(session.coste || 0).toFixed(4) + " USD · " + count(((session.messages) || []).length, "mensaje", "mensajes")
        : "Sin datos de sesión",
    };
    CONV_ACTIONS.forEach(function (a) {
      var b = $("conv-accion-" + a.id);
      b.querySelector(".action-card__desc").textContent = description[a.id];
      b.disabled = a.id === "detalle" ? false : a.id === "ejecutar" ? !canRunPlan() : !hasSession;
    });
    $("conv-without-session").hidden = !conv.nodo || hasSession;
  }

  var TASK_STATES = [
    ["pending", "pendiente"],
    ["running", "en curso"],
    ["done", "hecha"],
    ["error", "error"],
    ["cancelled", "cancelada"],
  ];

  /** Short, readable id of a session: `ses_abc123def` -> `abc123def` (max 10). */
  /**
   * Readable id of a T3 subagent: child threads (`thread:delegated-task:…%3A<uuid>`)
   * are cut to the first 8 characters of their final uuid; the rest (`task_3`, `lanzando`…)
   * is shown as is.
   */
  function shortT3Id(id) {
    var s = String(id || "");
    var m = s.match(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    return m && s.indexOf("thread:") === 0 ? m[1] : s;
  }

  function shortSession(sessionId) {
    var s = String(sessionId || "").replace(/^ses_/, "");
    return s.length > 10 ? s.slice(0, 10) : s;
  }

  function shortDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var today = new Date();
    var sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    var hh = String(d.getHours());
    var mm = String(d.getMinutes());
    if (hh.length < 2) hh = "0" + hh;
    if (mm.length < 2) mm = "0" + mm;
    return sameDay ? hh + ":" + mm : d.getDate() + "/" + (d.getMonth() + 1) + " " + hh + ":" + mm;
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString("es-ES");
  }

  function duration(ms) {
    var s = Math.round(Number(ms || 0) / 1000);
    if (s < 60) return s + " s";
    var m = Math.round(s / 60);
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60);
    return h + " h " + (m % 60) + " min";
  }

  /** All the selector's options: catalog + the current value if it is not there (e.g. model:). */
  function targetOptions(current) {
    var list = (conv.options || []).map(function (o) { return { value: o.id, label: o.label }; });
    if (current && !list.some(function (o) { return o.value === current; })) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }

  function fillSelect(sel, list, current) {
    clear(sel);
    list.forEach(function (o) {
      var op = document.createElement("option");
      op.value = o.value;
      op.textContent = o.label;
      if (o.value === current) op.selected = true;
      sel.appendChild(op);
    });
  }

  function findNode(node, threadId) {
    if (!node) return null;
    if (node.threadId === threadId) return node;
    for (var i = 0; i < (node.hijos || []).length; i++) {
      var r = findNode(node.hijos[i], threadId);
      if (r) return r;
    }
    return null;
  }

  function countNodes(node) {
    if (!node) return 0;
    return 1 + (node.hijos || []).reduce(function (n, h) { return n + countNodes(h); }, 0);
  }

  function convLoadTargets() {
    if (conv.options) return Promise.resolve();
    return api("/api/destinos")
      .then(function (r) { conv.options = r.options || []; })
      .catch(function () { conv.options = []; });
  }

  function renderConvProjects() {
    var sel = $("conv-project");
    var current = sel.value;
    clear(sel);
    var all = document.createElement("option");
    all.value = "";
    all.textContent = "Todos los proyectos";
    sel.appendChild(all);
    conv.proyectos.forEach(function (p) {
      var op = document.createElement("option");
      op.value = p.id;
      op.textContent = p.title + (p.conversaciones ? " (" + p.conversaciones + ")" : "");
      sel.appendChild(op);
    });
    if (current) sel.value = current;
  }

  /** Sorts the listing: plans pending confirmation (draft) on top, then the
   *  open ones and finally the closed ones (finished/cancelled); within each group, the
   *  most recent conversations first. Does not mutate the original list. */
  function sortConversations(list) {
    function group(c) {
      if (!c) return 0;
      if (c.planPendiente) return 0;
      return c.planCerrado ? 2 : 1;
    }
    return (list || []).slice().sort(function (a, b) {
      var ga = group(a);
      var gb = group(b);
      if (ga !== gb) return ga - gb;
      var fa = Date.parse((a && a.actualizada) || "") || 0;
      var fb = Date.parse((b && b.actualizada) || "") || 0;
      return fb - fa;
    });
  }

  function renderConvList() {
    var container = $("conv-list");
    clear(container);
    // Finished/cancelled plans stay hidden unless «Mostrar…» is checked.
    var visibleOnes = sortConversations(conv.list).filter(function (c) {
      return conv.mostrarCerrados || !(c && c.planCerrado);
    });
    var hiddenOnes = conv.list.length - visibleOnes.length;
    $("conv-list-empty").hidden = visibleOnes.length > 0;
    if (visibleOnes.length === 0) {
      $("conv-list-empty").textContent = hiddenOnes > 0
        ? "Solo hay conversaciones con plan terminado o cancelado. Marca «Mostrar planes terminados o cancelados» para verlas."
        : "No hay conversaciones que mostrar. Abre una en T3 Code y pulsa «Actualizar».";
    }
    $("conv-account").textContent = visibleOnes.length
      ? count(visibleOnes.length, "conversación", "conversaciones") +
        (hiddenOnes > 0 ? " · " + hiddenOnes + " con plan terminado/cancelado oculta" + (hiddenOnes === 1 ? "" : "s") : "")
      : "";

    visibleOnes.forEach(function (c) {
      var li = create("li", "conv__item" + (conv.seleccion === c.threadId ? " conv__item--sel" : ""));
      var b = create("button", "conv__btn");
      b.type = "button";
      b.setAttribute("aria-pressed", conv.seleccion === c.threadId ? "true" : "false");

      var header = create("span", "conv__item-cab");
      header.appendChild(create("span", "conv__item-title", c.title || "(sin título)"));
      if (c.status === "active") {
        var dotEl = create("span", "conv__dot");
        dotEl.setAttribute("aria-label", "active");
        dotEl.title = "Activa (sin archivar)";
        header.appendChild(dotEl);
      }
      // Plan state next to the chat: drafts pending confirmation are flagged more
      // strongly (besides going on top of the list). PLAN_LABELS is further down but it is
      // hoisted: by render time it already exists.
      if (c.planStatus) {
        var planChip = create("span", "pill conv__item-plan",
          c.planPendiente ? "Plan por confirmar" : (PLAN_LABELS[c.planStatus] || c.planStatus));
        planChip.setAttribute("data-state",
          c.planStatus === "cancelled" ? "error" : c.planStatus === "draft" ? "notice" : "ok");
        planChip.title = "Plan: " + (PLAN_LABELS[c.planStatus] || c.planStatus) +
          (c.planPendiente ? " — pendiente de confirmar" : "");
        header.appendChild(planChip);
      }
      b.appendChild(header);

      var footerEl = [];
      if (c.model) footerEl.push(c.model);
      footerEl.push(shortDate(c.actualizada));
      if (c.hijos) footerEl.push(count(c.hijos, "rama", "ramas"));
      b.appendChild(create("span", "conv__item-footer", footerEl.join(" · ")));

      b.addEventListener("click", function () {
        convSelect(c.threadId).then(function (changed) { if (changed) convGo("acciones"); });
      });
      li.appendChild(b);
      container.appendChild(li);
    });
  }

  /** Branch selector: the main conversation and its subagents, on a single line. */
  function renderConvTree() {
    var sel = $("conv-branch");
    $("conv-branches").hidden = countNodes(conv.arbol) < 2;
    // Open or focused, polling does not rebuild it (it would close the dropped-down list).
    if (document.activeElement === sel) return;
    clear(sel);
    if (!conv.arbol) return;
    (function paint(n, level) {
      var op = document.createElement("option");
      op.value = n.threadId;
      var parts = [n.title || "(sin título)"];
      if (n.model) parts.push(n.model);
      if (n.status && n.status !== "active") parts.push(n.status);
      op.textContent = (level ? "\u00a0\u00a0".repeat(level - 1) + "└ " : "") + parts.join(" · ");
      if (conv.nodo && conv.nodo.threadId === n.threadId) op.selected = true;
      sel.appendChild(op);
      (n.hijos || []).forEach(function (h) { paint(h, level + 1); });
    })(conv.arbol, 0);
  }

  var PLAN_LABELS = {
    draft: "Borrador",
    confirmed: "Confirmado",
    running: "Ejecutando",
    finished: "Terminado",
    cancelled: "Cancelado",
    // legacy values
    borrador: "Borrador",
    confirmado: "Confirmado",
    ejecutando: "Ejecutando",
    terminado: "Terminado",
    cancelado: "Cancelado",
  };

  /** Marks the plan as hand-edited: polling will not overwrite it until it is saved.
   *  Repaints the header so the «sin guardar» indicator shows up right away. */
  function markPlanEdited() { conv.planEditado = true; renderPlanHeader(); }

  /** Plan header: state, .md path, notice and buttons. Does not touch the rows. */
  function renderPlanHeader() {
    $("conv-plan-empty").hidden = conv.plan.length > 0;

    var status = conv.planStatus || "draft";
    var chip = $("conv-plan-status");
    chip.textContent = PLAN_LABELS[status] || status;
    chip.setAttribute("data-state", status === "cancelled" ? "error" : status === "draft" ? "notice" : "ok");
    $("conv-plan-path").textContent = conv.planRuta ? "Ficheros del plan: " + conv.planRuta : "";

    var notice = $("conv-plan-notice");
    if (conv.planAviso) {
      notice.hidden = false;
      notice.textContent = conv.planAviso;
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    // Persistent unsaved-changes indicator: visible while conv.planEditado
    // is true; it disappears on save or discard (switching conversation).
    $("conv-plan-without-save").hidden = !conv.planEditado;
    $("conv-barra-changes").hidden = !conv.planEditado;

    var hasSession = !!(conv.nodo && conv.nodo.sesId);
    $("conv-confirm-plan").disabled = !canRunPlan();
    // Only shown when they apply: an empty or draft plan is neither reopened nor cancelled.
    $("conv-cancel-plan").hidden = !conv.plan.length || status === "cancelled";
    $("conv-reopen-plan").hidden = status === "draft";
    $("conv-cancel-plan").disabled = !hasSession;
    $("conv-reopen-plan").disabled = !hasSession;
    $("conv-add-task").disabled = !hasSession || !$("conv-new-task").hidden;
    renderActions();
  }

  function renderPlan() {
    var container = $("conv-plan");
    clear(container);
    renderPlanHeader();

    conv.plan.forEach(function (t, i) {
      var box = create("div", "plan-row");
      var header = create("div", "plan-row__cab");
      header.appendChild(create("span", "plan-row__num", String(i + 1)));
      if (t.id) header.appendChild(create("span", "chip plan-row__id", t.id));

      var title = document.createElement("input");
      title.type = "text";
      title.className = "plan-row__title";
      title.value = t.title || "";
      title.placeholder = "Título de la tarea";
      title.setAttribute("aria-label", "Título de la tarea " + (i + 1));
      title.addEventListener("input", function () { markPlanEdited(); t.title = title.value; });
      header.appendChild(title);

      var actions = create("div", "plan-row__actions");
      actions.appendChild(planButton("↑", "Subir tarea " + (i + 1), function () { moveTask(i, -1); }));
      actions.appendChild(planButton("↓", "Bajar tarea " + (i + 1), function () { moveTask(i, 1); }));
      actions.appendChild(planButton("×", "Quitar tarea " + (i + 1), function () {
        markPlanEdited();
        conv.plan.splice(i, 1);
        renderPlan();
      }));
      header.appendChild(actions);
      box.appendChild(header);

      var prompt = document.createElement("textarea");
      prompt.className = "plan-fila__prompt";
      prompt.rows = 3;
      prompt.value = t.prompt || t.tarea || "";
      prompt.placeholder = "Instrucciones completas de la tarea (es el cuerpo del .md)";
      prompt.setAttribute("aria-label", "Prompt de la tarea " + (i + 1));
      prompt.addEventListener("input", function () { markPlanEdited(); t.prompt = prompt.value; });
      box.appendChild(prompt);

      var line = create("div", "plan-row__options");

      var destination = document.createElement("select");
      destination.className = "plan-fila__destino";
      destination.setAttribute("aria-label", "Destino de la tarea " + (i + 1));
      fillSelect(destination, targetOptions(t.destination), t.destination);
      destination.addEventListener("change", function () { markPlanEdited(); t.destination = destination.value; });
      line.appendChild(destination);

      // Task's Plan B: empty = automatic (the target's abliterated twin).
      var fallback = document.createElement("select");
      fallback.className = "plan-fila__respaldo";
      fallback.setAttribute("aria-label", "Plan B de la tarea " + (i + 1));
      fallback.title = "Adónde reintentar si el destino rechaza la tarea. Vacío = automático (gemelo abliterado).";
      var planBList = [{ value: "", label: "Plan B: automático" }].concat(targetOptions(t.fallback || ""));
      fillSelect(fallback, planBList, t.fallback || "");
      fallback.addEventListener("change", function () { markPlanEdited(); t.fallback = fallback.value; });
      line.appendChild(fallback);

      var taskState = document.createElement("select");
      taskState.className = "plan-fila__estado";
      taskState.setAttribute("aria-label", "Estado de la tarea " + (i + 1));
      fillSelect(taskState, TASK_STATES.map(function (e) { return { value: e[0], label: e[1] }; }), t.status);
      taskState.addEventListener("change", function () { markPlanEdited(); t.status = taskState.value; });
      line.appendChild(taskState);

      box.appendChild(line);

      // Parallel path: who is executing the task right now. Without this the plan looks «stalled»
      // (t1 en_curso, t2 pendiente) and the parent orchestrator tends to delegate the same thing by hand.
      if (t.childSession) {
        // «t3:<taskId>»: T3 subagent (Subagents panel); «t3:lanzando»: still starting.
        var fromT3 = String(t.childSession).indexOf("t3:") === 0;
        var t3Id = fromT3 ? shortT3Id(String(t.childSession).slice(3)) : "";
        var childSession = create(
          "p",
          "help plan-row__child",
          fromT3
            ? (t3Id === "lanzando"
              ? "Lanzándose como subagente de T3…"
              : (t.status === "running" ? "Ejecutando en el subagente de T3 " : "Ejecutada por el subagente de T3 ") + t3Id)
            : t.status === "running"
              ? "Ejecutando por sesión hija " + shortSession(t.childSession)
              : "Ejecutada por la sesión hija " + shortSession(t.childSession),
        );
        childSession.title = fromT3
          ? "Subagente de T3 " + t3Id + " (lanzado por el vigía del plan; míralo en el panel Subagents). " +
            "No delegues esta tarea a mano: el trabajo ya está en marcha."
          : "Sesión hija " + t.childSession + " (lanzada por el vigía del plan). " +
            "No delegues esta tarea a mano: el trabajo ya está en marcha.";
        box.appendChild(childSession);
      }

      if (t.file) {
        var path = create("p", "help plan-row__path", t.file);
        path.title = "Fichero de esta tarea (editable a mano)";
        box.appendChild(path);
      }

      container.appendChild(box);
    });
  }

  function planButton(text, label, action) {
    var b = create("button", "btn btn--icon", text);
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.title = label;
    b.addEventListener("click", action);
    return b;
  }

  function moveTask(i, delta) {
    var j = i + delta;
    if (j < 0 || j >= conv.plan.length) return;
    markPlanEdited();
    var tmp = conv.plan[i];
    conv.plan[i] = conv.plan[j];
    conv.plan[j] = tmp;
    renderPlan();
  }

  function renderConvNode() {
    var node = conv.nodo;
    if (!node) return;
    var detailRow = conv.detalle || {};
    var session = detailRow.sesion || null;
    var ctx = detailRow.context || { destination: "auto", note: "", plan: [] };

    var meta = $("conv-node-meta");
    clear(meta);
    meta.appendChild(create("p", "conv__node-title", node.title || "(sin título)"));
    var pieces = [];
    if (node.model) pieces.push(node.model);
    if (node.status) pieces.push("estado: " + node.status);
    if (session) {
      pieces.push("coste: " + Number(session.coste || 0).toFixed(4) + " USD");
      pieces.push("tokens: " + formatNumber(session.tokens.total) + " (" + formatNumber(session.tokens.input) + " entrada · " + formatNumber(session.tokens.output) + " salida)");
      if (session.duracionMs !== null && session.duracionMs !== undefined) pieces.push("duración: " + duration(session.duracionMs));
    }
    if (node.sesId) pieces.push("sesión: " + node.sesId);
    meta.appendChild(create("p", "help", pieces.join(" · ")));

    var hasSession = !!node.sesId;
    var sel = $("conv-destination");
    fillSelect(sel, targetOptions(ctx.destination), ctx.destination);
    sel.disabled = !hasSession;
    $("conv-note").value = ctx.note || "";
    $("conv-note").disabled = !hasSession;
    $("conv-save-destination").disabled = !hasSession;
    $("conv-save-plan").disabled = !hasSession;

    applyPlan(detailRow.plan);
    renderActions();

    var msgs = $("conv-messages");
    clear(msgs);
    var list = (session && session.messages) || [];
    if (!list.length) {
      msgs.appendChild(create("p", "help", hasSession
        ? "Sin mensajes guardados para esta sesión."
        : "Este nodo no tiene sesión de OpenCode asociada: no hay mensajes ni coste que enseñar."));
      return;
    }
    list.forEach(function (m) {
      var box = create("div", "message message--" + (m.rol === "user" ? "user" : "model"));
      box.appendChild(create("span", "message__role", m.rol === "user" ? "tú" : "model"));
      var txt = create("p", "message__text", m.text || "");
      if (m.fecha) txt.title = shortDate(m.fecha);
      box.appendChild(txt);
      msgs.appendChild(box);
    });
  }

  /** Copies the server's plan into the editable state and repaints the section. */
  function applyPlan(plan) {
    if (plan && conv.detalle) conv.detalle.plan = plan; // last saved version (for «Descartar»)
    var p = plan || { exists: false, status: "draft", carpeta: "", tasks: [], planError: "" };
    conv.planStatus = p.status || "draft";
    conv.planRuta = p.carpeta || "";
    conv.planAviso = p.planError || "";
    // With unsaved local edits, polling does not overwrite them: it keeps the editable copy
    // (and its DOM nodes, with focus where it is) and only refreshes the header.
    if (conv.planEditado) {
      renderPlanHeader();
      return;
    }
    conv.plan = (p.tasks || []).map(function (t) {
      return {
        id: t.id,
        title: t.title || "",
        prompt: t.prompt || t.tarea || "",
        destination: t.destination || "auto",
        fallback: t.fallback || "",
        status: t.status || "pending",
        file: t.file || "",
        // Parallel path: the watchdog launched this task in its own child session. It is rendered so
        // it is visible that work is in progress and the same thing is not delegated by hand.
        childSession: t.childSession || "",
        viaChild: t.viaChild === true,
      };
    });
    renderPlan();
  }

  /**
   * Selects a tree node and loads its detail. `pre` allows reusing the response
   * of /api/conversaciones/:threadId for the root node (one request fewer).
   */
  function convSelectedNode(node, pre) {
    conv.nodo = node;
    renderConvTree();
    if (!node.sesId) {
      conv.detalle = null;
      renderConvNode();
      return Promise.resolve();
    }
    if (pre) {
      conv.detalle = pre;
      renderConvNode();
      return Promise.resolve();
    }
    return api("/api/sesion/" + encodeURIComponent(node.sesId))
      .then(function (r) {
        conv.detalle = { sesion: r.sesion || null, context: r.context || null, plan: r.plan || null };
        renderConvNode();
      })
      .catch(function (e) {
        conv.detalle = null;
        renderConvNode();
        notify("error", "No se pudo leer el detalle de la sesión.", [explainError(e)]);
      });
  }

  function convSelect(threadId) {
    // With unsaved local edits, switching conversation loses them: a warning is shown
    // first (same mechanism as when deleting a rule). Re-selecting the already
    // selected conversation loses nothing: applyPlan does not overwrite edits in progress.
    if (threadId !== conv.seleccion && !canDiscardPlan("cambias de conversación")) return Promise.resolve(false);
    if (threadId !== conv.seleccion) {
      conv.planEditado = false; // when switching conversation the previous local edit is discarded
      conv.accion = null;
      closeNewTask();
    }
    conv.seleccion = threadId;
    renderConvList();
    return api("/api/conversaciones/" + encodeURIComponent(threadId))
      .then(function (r) {
        conv.arbol = r.arbol || null;
        $("conv-title").textContent = (r.arbol && r.arbol.title) || "(sin título)";
        var footerEl = [];
        if (r.arbol && r.arbol.model) footerEl.push(r.arbol.model);
        if (r.arbol && r.arbol.provider) footerEl.push(r.arbol.provider);
        if (r.arbol) footerEl.push(count(countNodes(r.arbol), "nodo", "nodos"));
        $("conv-meta").textContent = footerEl.join(" · ");
        if (r.arbol) {
          convSelectedNode(r.arbol, { sesion: r.sesion || null, context: r.context || null, plan: r.plan || null });
        } else {
          renderConvTree();
        }
        return true;
      })
      .catch(function (e) {
        notify("error", "No se pudo abrir la conversación.", [explainError(e)]);
        return false;
      });
  }

  function convLoadList(quiet) {
    var project = $("conv-project").value;
    var path = "/api/conversaciones?limite=80" + (project ? "&proyecto=" + encodeURIComponent(project) : "");
    return api(path)
      .then(function (r) {
        conv.proyectos = r.proyectos || [];
        conv.list = r.conversaciones || [];
        renderConvProjects();
        renderConvList();
        var notice = $("conv-notice");
        if (r.error) {
          notice.hidden = false;
          notice.textContent = r.error;
        } else {
          notice.hidden = true;
          notice.textContent = "";
        }
      })
      .catch(function (e) {
        if (!quiet) notify("error", "No se pudieron cargar las conversaciones.", [explainError(e)]);
      });
  }

  /** Reloads everything keeping the selection. `silencioso` avoids notices during polling. */
  function convRefresh(quiet) {
    if (conv.cargando) return Promise.resolve();
    conv.cargando = true;
    return convLoadTargets()
      .then(function () { return convLoadList(quiet); })
      .then(function () {
        if (!conv.seleccion) return null;
        return api("/api/conversaciones/" + encodeURIComponent(conv.seleccion)).then(function (r) {
          conv.arbol = r.arbol || null;
          if (!conv.arbol) return;
          var id = conv.nodo && conv.nodo.threadId;
          var found = id ? findNode(conv.arbol, id) : null;
          if (found) {
            var pre = found.threadId === conv.arbol.threadId
              ? { sesion: r.sesion || null, context: r.context || null, plan: r.plan || null }
              : null;
            convSelectedNode(found, pre);
          } else {
            convSelectedNode(conv.arbol, { sesion: r.sesion || null, context: r.context || null, plan: r.plan || null });
          }
        });
      })
      .catch(function (e) {
        if (!quiet) notify("error", "No se pudieron actualizar las conversaciones.", [explainError(e)]);
      })
      .then(function () { conv.cargando = false; });
  }

  function saveSession() {
    if (!conv.nodo || !conv.nodo.sesId) return;
    var body = {
      destination: $("conv-destination").value,
      note: $("conv-note").value.trim(),
    };
    api("/api/sesion/" + encodeURIComponent(conv.nodo.sesId), { metodo: "PUT", body: body })
      .then(function (r) {
        notify("ok", "Guardado. Se aplicará en la siguiente delegación de esta conversación.");
        conv.detalle = { sesion: (conv.detalle && conv.detalle.sesion) || null, context: r.context || null, plan: r.plan || null };
        renderConvNode();
      })
      .catch(function (e) {
        notify("error", "No se pudo guardar.", problemsOf(e) || [explainError(e)]);
      });
  }

  /** Saves the whole plan (title, prompt, target and Plan B of each task). Promise: saved? */
  function savePlan(quiet) {
    if (!conv.nodo || !conv.nodo.sesId) return Promise.resolve(false);
    var tasks = conv.plan
      .filter(function (t) { return String(t.title || t.prompt || "").trim(); })
      .map(function (t) {
        var item = { title: t.title, prompt: t.prompt || t.title, destination: t.destination, status: t.status };
        if (t.id) item.id = t.id;
        if (t.fallback) item.fallback = t.fallback;
        return item;
      });
    return api("/api/sesion/" + encodeURIComponent(conv.nodo.sesId) + "/plan", { metodo: "PUT", body: { tasks: tasks } })
      .then(function (r) {
        if (!quiet) notify("ok", "Plan guardado. Cada tarea es un .md editable a mano.");
        conv.planEditado = false; // already saved: the server is the source of truth again
        applyPlan(r.plan);
        return true;
      })
      .catch(function (e) {
        notify("error", "No se pudo guardar el plan.", problemsOf(e) || [explainError(e)]);
        return false;
      });
  }

  /** Goes back to the last saved version of the plan. */
  function discardPlan() {
    conv.planEditado = false;
    applyPlan(conv.detalle && conv.detalle.plan);
    notify("ok", "Cambios descartados: el plan vuelve a como estaba guardado.");
  }

  /** «Ejecutar plan»: first saves pending edits and then confirms it. */
  function runPlan(ask) {
    if (!canRunPlan()) return;
    if (ask && !window.confirm(
      "¿Ejecutar el plan de «" + ($("conv-title").textContent || "esta conversación") + "»?\n\n" +
      count(conv.plan.length, "tarea", "tareas") + ". El plugin enviará la primera a la sesión en unos segundos.",
    )) return;
    var before = conv.planEditado ? savePlan(true) : Promise.resolve(true);
    before.then(function (ok) { if (ok) changePlanStateUI("confirmar"); });
  }

  // ---- «Nueva tarea» form: it can be cancelled without leaving a trace in the plan.

  function openNewTask() {
    if (!conv.nodo || !conv.nodo.sesId) return;
    var form = $("conv-new-task");
    form.reset();
    fillSelect($("conv-nt-destination"), targetOptions("auto"), "auto");
    $("conv-nt-notice").hidden = (conv.planStatus || "draft") === "draft" || !conv.plan.length;
    form.hidden = false;
    $("conv-add-task").disabled = true;
    $("conv-nt-title").focus();
  }

  function closeNewTask() {
    var form = $("conv-new-task");
    if (!form || form.hidden) return;
    form.hidden = true;
    form.reset();
    $("conv-add-task").disabled = !(conv.nodo && conv.nodo.sesId);
  }

  /** With no pending edits it is saved immediately (POST); with them, it joins the local edit. */
  function addTaskUI() {
    var title = $("conv-nt-title").value.trim();
    if (!title) {
      $("conv-nt-title").focus();
      return;
    }
    var task = { title: title, prompt: $("conv-nt-prompt").value.trim(), destination: $("conv-nt-destination").value || "auto" };
    if (conv.planEditado) {
      conv.plan.push({ id: "", title: task.title, prompt: task.prompt, destination: task.destination, fallback: "", status: "pending", file: "" });
      closeNewTask();
      markPlanEdited();
      renderPlan();
      return;
    }
    var btn = $("conv-nt-add");
    btn.disabled = true;
    api("/api/sesion/" + encodeURIComponent(conv.nodo.sesId) + "/plan", { metodo: "POST", body: task })
      .then(function (r) {
        closeNewTask();
        applyPlan(r.plan);
        notify("ok", "Tarea añadida y guardada.", (r.plan && r.plan.status === "draft" && conv.plan.length > 1)
          ? ["Pulsa «Ejecutar plan» cuando quieras que empiece."]
          : []);
      })
      .catch(function (e) {
        notify("error", "No se pudo añadir la tarea.", problemsOf(e) || [explainError(e)]);
      })
      .then(function () { btn.disabled = false; });
  }

  /** Confirms / cancels / reopens the plan and refreshes its state. */
  function changePlanStateUI(action) {
    if (!conv.nodo || !conv.nodo.sesId) return;
    var path = "/api/sesion/" + encodeURIComponent(conv.nodo.sesId) + "/plan/" + action;
    api(path, { metodo: "PUT", body: {} })
      .then(function (r) {
        conv.planEditado = false; // explicit action: reloads the plan from the server
        applyPlan(r.plan);
        if (action === "confirmar") {
          notify("ok", "Plan confirmado. El plugin arranca la sesión solo en unos segundos.", [
            "No hace falta escribir nada: en cuanto el plugin lo detecte, enviará la primera tarea.",
          ]);
        } else if (action === "cancelar") {
          notify("ok", "Plan cancelado: no se ejecutará.");
        } else {
          notify("ok", "Plan reabierto en borrador: edítalo y vuelve a confirmarlo.");
        }
      })
      .catch(function (e) {
        notify("error", "No se pudo cambiar el estado del plan.", problemsOf(e) || [explainError(e)]);
      });
  }

  /** Soft polling: only with the tab open and the window visible. */
  function convSchedule() {
    convStop();
    conv.timer = window.setInterval(function () {
      if (document.visibilityState !== "visible") return;
      var panel = $("panel-conversations");
      if (!panel || !panel.classList.contains("active")) return;
      convRefresh(true);
    }, 5000);
  }

  function convStop() {
    if (conv.timer) {
      window.clearInterval(conv.timer);
      conv.timer = null;
    }
  }

  function convOnShow() {
    if (!conv.options || !conv.list.length) convRefresh(true);
    convSchedule();
  }

  // ---------------------------------------------------------------- global state

  function renderState() {
    if (!status) return;
    $("path").textContent = status.dir || "";
    $("path").title = "Carpeta de configuración: " + (status.dir || "");
    renderRules();
    // With Settings being edited, a state reload does not overwrite the form (same as the
    // plan being edited): only the «sin guardar» indicator is refreshed.
    if (settingsDirty()) renderUnsavedSettings();
    else renderSettings();
    renderCatalog();
    renderTargets();
    renderCapabilities();

    pillByResult(status.problems || [], status.warnings || []);
    if (status.ajustesError) {
      notify("error", "No se pueden leer los ajustes, así que el plugin está desactivado.", [
        status.ajustesError,
        "Corrige el JSON del fichero a mano o guarda los ajustes desde la pestaña «Ajustes del plugin» para reescribirlo.",
      ]);
    }
  }

  // ---------------------------------------------------------------- native T3 panel
  // Warns when T3 Code updates and the compiled Delegaciones panel is left on the
  // previous version. Rebuilding ALWAYS goes through a confirm(); while it compiles, the state is polled.

  var t3Native = { temporizador: null };

  function loadT3Native() {
    return api("/api/t3-native")
      .then(function (e) { renderT3Native(e); })
      .catch(function () { $("t3-native").hidden = true; });
  }

  function renderT3Native(e) {
    var box = $("t3-native");
    var btn = $("btn-t3-rebuild");
    var log = $("t3-native-log");
    var job = e.trabajo || null;
    var running = job && job.status === "running";
    // The last job only counts if it is later than the installed build.
    var recent = job && job.fin && (!e.compilado || job.fin >= e.compilado);
    var failure = !running && recent && job.status === "error";
    var finished = !running && job && job.status === "ok" && job.fin &&
      Date.now() - Date.parse(job.fin) < 10 * 60 * 1000;

    window.clearTimeout(t3Native.temporizador);
    if (running) t3Native.temporizador = window.setTimeout(loadT3Native, 4000);

    if (!e.active || !e.exists || (!running && !failure && !finished && !e.needsRebuild)) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.className = "notice-box notice-t3 notice-box--" + (failure ? "error" : finished && !e.needsRebuild ? "ok" : "notice");
    btn.disabled = !!running || !e.puedeReconstruir;
    btn.hidden = !!finished && !e.needsRebuild;
    btn.textContent = failure ? "Reintentar la reconstrucción…" : "Reconstruir el panel…";

    var text;
    if (running) {
      text = "Reconstruyendo el panel para T3 Code v" + (job.versionT3 || e.versionT3 || "?") +
        "… Tarda uno o dos minutos; al terminar, T3 recarga la ventana sola.";
    } else if (failure) {
      text = "No se pudo reconstruir: " + (job.pista || job.error || "error desconocido") +
        " El panel anterior sigue instalado. Si T3 falla con él: Ctrl+K → Custom frontend → Restore bundled frontend.";
    } else if (finished && !e.needsRebuild) {
      text = "Panel reconstruido para T3 Code v" + (job.versionT3 || e.versionT3) + ".";
    } else {
      text = e.motivo + (e.puedeReconstruir ? "" :
        " No encuentro el paquete t3-orchestrator-optimizer para reconstruirlo: vuelve a instalarlo.");
    }
    $("t3-native-reason").textContent = text;
    log.hidden = !(running || failure) || !e.log;
    log.textContent = (e.log || "").split("\n").slice(running ? -6 : -12).join("\n");
  }

  function rebuildT3Native() {
    var ok = window.confirm(
      "¿Reconstruir el panel Delegaciones de T3 Code?\n\n" +
      "Se descarga el código de tu versión de T3, se le añade el panel y se compila (uno o dos minutos). " +
      "Al terminar se copia a la carpeta que usa T3 y T3 recarga la ventana.\n\n" +
      "Si algo falla, el panel actual se queda como está.");
    if (!ok) return;
    $("btn-t3-rebuild").disabled = true;
    api("/api/t3-native/rebuild", { metodo: "POST", body: { confirmar: true } })
      .then(function () { return loadT3Native(); })
      .catch(function (e) {
        notify("error", "No se pudo empezar la reconstrucción.", problemsOf(e) || [explainError(e)]);
        return loadT3Native();
      });
  }

  function reload(quiet) {
    // The tools catalog is read in parallel: renderState() -> renderSettings() -> renderTools()
    // already has it available. loadTools() never rejects (without a catalog: manual mode).
    // loadCapabilities() does not either: without a map, the Capabilities tab warns and offers «Refrescar».
    return Promise.all([api("/api/estado"), loadTools(), loadCapabilities()])
      .then(function (results) {
        status = results[0];
        renderState();
        loadT3Native();
        if (!quiet) notify("ok", "Ficheros releídos.");
      })
      .catch(function (e) {
        pill("Sin conexión", "error", "No se pudo leer el estado del servidor.");
        notify("error", "No se pudo cargar el estado.", [explainError(e)]);
      });
  }

  // ---------------------------------------------------------------- toolbar actions

  $("btn-validate").addEventListener("click", function () {
    clearMessages();
    api("/api/validar")
      .then(function (r) {
        var problems = r.problems || [];
        var warnings = r.warnings || [];
        if (problems.length) {
          notify("error", count(problems.length, "problema", "problemas") +
            " que corregir (edita la regla con el botón Editar o el fichero a mano):", problems);
        } else {
          notify("ok", "Todo correcto: las reglas se pueden aplicar.");
        }
        if (warnings.length) {
          notify("notice", countInfo(warnings.length) + " (no impiden nada):", warnings);
        }
        pillByResult(problems, warnings);
      })
      .catch(function (e) { notify("error", "No se pudo comprobar.", [explainError(e)]); });
  });

  $("btn-reload").addEventListener("click", function () { clearMessages(); reload(false); });

  $("btn-export").addEventListener("click", function () {
    var a = document.createElement("a");
    a.href = "/api/exportar?t=" + encodeURIComponent(TOKEN);
    a.download = "delegations.json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  });

  $("btn-import").addEventListener("click", function () { $("file-import").click(); });

  $("file-import").addEventListener("change", function (ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      api("/api/importar", { metodo: "POST", body: { content: String(reader.result), nombre: file.name } })
        .then(function (r) {
          var detail = (r.conflicts || []).slice(0, 20);
          if (r.ok) notify("ok", importedPhrase(r.added.length), detail);
          else notify("notice", "No se importó nada: estas reglas chocan con las que ya tienes. Bórralas o edítalas y vuelve a importar.", detail);
          return reload(true);
        })
        .catch(function (e) {
          // The server sends 409 with {ok:false, conflictos:[...]}. api() throws an enriched
          // Error (e.payload/e.datos), so the detail can be rendered here.
          var body = e.payload || e.datos || {};
          var conflicts = (body.conflicts || []).slice(0, 20);
          if (conflicts.length) {
            notify("notice", "No se importó nada: estas reglas chocan con las que ya tienes. Bórralas o edítalas y vuelve a importar.", conflicts);
          } else if (e.status === 400) {
            notify("error", "Ese fichero no se puede importar.", [
              e.message,
              "Elige un .json creado con «Exportar» (formato { \"version\": 1, \"reglas\": [...] }).",
            ]);
          } else {
            notify("error", "No se pudo importar.", [explainError(e)]);
          }
          return reload(true);
        });
    };
    reader.onerror = function () {
      notify("error", "No se pudo leer el fichero.", ["Comprueba que existe y que tienes permiso para abrirlo."]);
    };
    reader.readAsText(file);
    ev.target.value = "";
  });

  $("btn-folder").addEventListener("click", function () {
    api("/api/abrir-carpeta", { metodo: "POST" }).catch(function (e) {
      notify("error", "No se pudo abrir la carpeta.", [
        explainError(e),
        "La ruta está bajo el título: puedes copiarla y abrirla a mano.",
      ]);
    });
  });

  $("btn-new").addEventListener("click", function () { openModal(null); });
  $("btn-t3-rebuild").addEventListener("click", rebuildT3Native);
  $("btn-go-settings").addEventListener("click", function () { activatePanel("ajustes", true); });
  $("btn-refresh-destinations").addEventListener("click", function () {
    clearMessages();
    api("/api/destinos/refrescar", { metodo: "POST" })
      .then(function (r) {
        notify(
          "ok",
          "Catálogo actualizado: " + count(r.local.length, "destino local", "destinos locales") + " y " +
            count(r.external.length, "external", "externos") + ".",
          r.warnings || [],
        );
        return reload(true);
      })
      .catch(function (e) {
        notify("error", "No se pudo refrescar el catálogo de destinos.", problemsOf(e) || [explainError(e)]);
      });
  });
  $("btn-refresh-capabilities").addEventListener("click", function () {
    clearMessages();
    var b = $("btn-refresh-capabilities");
    b.disabled = true;
    api("/api/capacidades/refrescar", { metodo: "POST" })
      .then(function (r) {
        capabilities = r;
        renderCapabilities();
        notify(
          "ok",
          "Capacidades reconstruidas con las fuentes locales: " + count((r.models || []).length, "model", "modelos") + ".",
          [
            r.cambiado
              ? "Escrito " + (r.file || "capabilities.json") + (r.backup ? " (copia " + r.backup + ")" : "") + "."
              : "Sin cambios: el mapa ya estaba al día.",
            "Se conservó lo que trajo la API; el refresco con la API de Refuseless lo hace la tarea de 6 h (refresh-models.mjs).",
          ],
        );
      })
      .catch(function (e) {
        notify("error", "No se pudieron refrescar las capacidades.", problemsOf(e) || [explainError(e)]);
      })
      .then(function () { b.disabled = false; });
  });
  $("btn-cancel-rule").addEventListener("click", closeModal);
  $("form-rule").addEventListener("submit", saveRule);
  $("r-type").addEventListener("change", updateType);
  ["r-model", "r-destination", "r-fallback"].forEach(function (id) {
    $(id).addEventListener("input", function () { checkField(id); updatePreview(); });
  });
  ["r-model", "r-destination", "r-fallback"].forEach(function (id) {
    $(id + "-sel").addEventListener("change", function () { chooseFromDropdown(id); });
  });
  // Model typed by hand or form changed in manual mode: recompute the automatic Plan B.
  $("r-model").addEventListener("input", applyAutomatics);
  $("r-type").addEventListener("change", function () { applyAutomatics(); updatePreview(); });
  ["r-context", "r-enabled"].forEach(function (id) {
    $(id).addEventListener("change", updatePreview);
  });

  $("form-settings").addEventListener("submit", saveSettings);
  // The Settings switches are saved on their own when changed: that way what looks on or
  // off is exactly what the plugin will apply, without depending on pressing «Guardar ajustes»
  // (which is still needed for the text fields, the pairs and the chip lists).
  SETTINGS_SWITCHES.forEach(function (id) {
    var el = $(id);
    // Only the switch's field (never the whole form: it would overwrite another window's settings).
    if (el) el.addEventListener("change", function () { saveSingleSetting(id); });
  });
  // The «sin guardar» indicator is repainted on every keystroke, change or form button
  // (chips and pairs change with clicks, not with input/change events).
  ["input", "change", "click"].forEach(function (ev) {
    $("form-settings").addEventListener(ev, renderUnsavedSettings);
  });
  // When closing the page (or the T3 panel that embeds it) with dirty Settings, a warning is shown before
  // they are lost. Browsers ignore window.confirm() inside beforeunload and show
  // their own confirmation box when there is preventDefault/returnValue: that is the warning
  // for this exit; if the user stays, the page does not close.
  window.addEventListener("beforeunload", function (e) {
    if (!settingsDirty()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  $("btn-discard").addEventListener("click", function () {
    if (originalSettings) {
      renderSettings();
      notify("ok", "Cambios sin guardar deshechos.");
    }
  });
  $("btn-pair").addEventListener("click", function () {
    var container = $("pairs");
    var empty = container.querySelector(".help");
    if (empty) clear(container);
    var row = pairRow("", "");
    container.appendChild(row);
    row.querySelector("input").focus();
  });
  $("btn-add-respect").addEventListener("click", function () {
    var v = $("new-respect").value.trim();
    if (!v) return;
    var a = readSettingsForm();
    if (a.respectedAgents.indexOf(v) < 0) a.respectedAgents.push(v);
    renderChips("chips-respect", a.respectedAgents, "respectedAgents");
    $("new-respect").value = "";
  });
  $("btn-add-allowed").addEventListener("click", function () {
    var v = $("new-allowed").value.trim();
    if (!v) return;
    // Manual entry (chip), merged on save with the internal ones and what was already saved.
    var manualEntries = chipsOf("chips-allowed");
    if (manualEntries.indexOf(v) < 0) {
      renderChips("chips-allowed", manualEntries.concat([v]), "allowed");
    }
    if (hasToolsCatalog() && catalogShorts()[shortOf(v)]) {
      // Catalog tool: it is no longer checked in the panel; it is saved in `allowed` and the
      // plugin honors it, but it is not listed again (it is managed in the JSON).
      notify("ok", "«" + v + "» es del catálogo de tools: se guarda en permitidas y el plugin la " +
        "honra, pero ya no se lista en el panel. Para ver o quitar todas, edita el JSON.");
    }
    $("new-allowed").value = "";
  });
  ["new-respect", "new-allowed"].forEach(function (id) {
    $(id).addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        $(id === "new-respect" ? "btn-add-respect" : "btn-add-allowed").click();
      }
    });
  });

  // Closing the modal with Escape is already done by <dialog>; the state is cleaned up on close.
  $("modal-rule").addEventListener("close", function () { editingId = null; });

  // ---------------------------------------------------------------- conversations (actions)

  $("btn-conv-refresh").addEventListener("click", function () { convRefresh(false); });
  $("conv-show-closed").addEventListener("change", function () {
    conv.mostrarCerrados = this.checked;
    renderConvList();
  });
  $("conv-project").addEventListener("change", function () {
    if (!canDiscardPlan("cambias de proyecto")) {
      this.value = conv.proyecto || "";
      return;
    }
    conv.proyecto = this.value;
    conv.planEditado = false;
    conv.seleccion = null;
    conv.arbol = null;
    conv.nodo = null;
    conv.accion = null;
    convGo("list");
    convLoadList(false);
  });
  $("conv-branch").addEventListener("change", function () {
    var n = findNode(conv.arbol, this.value);
    if (!n || (conv.nodo && conv.nodo.threadId === n.threadId)) return;
    if (!canDiscardPlan("cambias de rama")) {
      this.value = conv.nodo ? conv.nodo.threadId : "";
      return;
    }
    conv.planEditado = false;
    closeNewTask();
    convSelectedNode(n);
  });
  $("conv-go-list").addEventListener("click", function () { convGo("list"); });
  $("conv-go-actions").addEventListener("click", function () { convGo("acciones"); });
  $("conv-go-action").addEventListener("click", function () { convGo("accion"); });
  createActionCards();
  convGo("list");
  $("conv-save-destination").addEventListener("click", saveSession);
  $("conv-save-plan").addEventListener("click", function () { savePlan(false); });
  $("conv-discard-plan").addEventListener("click", discardPlan);
  $("conv-confirm-plan").addEventListener("click", function () { runPlan(false); });
  $("conv-cancel-plan").addEventListener("click", function () { changePlanStateUI("cancelar"); });
  $("conv-reopen-plan").addEventListener("click", function () { changePlanStateUI("reabrir"); });
  $("conv-add-task").addEventListener("click", openNewTask);
  $("conv-nt-cancel").addEventListener("click", closeNewTask);
  $("conv-new-task").addEventListener("submit", function (ev) {
    ev.preventDefault();
    addTaskUI();
  });
  $("conv-new-task").addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeNewTask();
      $("conv-add-task").focus();
    }
  });
  // Polling stops when the browser tab is hidden and resumes when it comes back.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") convOnShow();
  });

  // ---------------------------------------------------------------- startup

  updateType();
  if (!TOKEN) {
    pill("Sin token", "error");
    notify("error", "Falta el token en la URL.", [
      "Abre la dirección que imprime el servidor al arrancar (la que termina en ?t=…).",
    ]);
  } else {
    reload(true);
  }
})();
