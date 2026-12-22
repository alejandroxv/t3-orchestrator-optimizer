#!/usr/bin/env node
// tests/ui-smoke.mjs — smoke tests for the web interface and its API, installing NOTHING.
//
// Starts ui/server.mjs on a temporary folder (--dir) and exercises the API with native `fetch`:
// status, create, duplicate, validation, switch, edit, delete,
// import/export, settings, token and Origin. It also checks the file on disk and the
// estado persistente de puerto+token (delegations-ui.json): persistencia entre arranques,
// regeneration, --no-token, busy port and idempotency.
//
// Uso:  node tests/ui-smoke.mjs

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let testCount = 0;
let failures = 0;

function check(title, condition, detail) {
  testCount++;
  if (condition) console.log(`  ok    ${title}`);
  else {
    failures++;
    console.log(`  FAIL ${title}${detail ? `\n        -> ${detail}` : ""}`);
  }
}

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `delegar-${label}-`));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Fake config folder with a minimal opencode.json. */
function createConfig() {
  const dir = tmpDir("ui");
  fs.writeFileSync(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      provider: {
        refuseless: { models: { "glm-5.3-abliterated": {}, "deepseek-v4.1-flash-fast": {} } },
      },
    }),
  );
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agents", "executor-qwen4.md"),
    "---\ndescription: x\nmode: subagent\nmodel: refuseless/qwen4-35b\ntools:\n  bash: true\n---\n\nCuerpo.\n",
  );
  return dir;
}

// The server must not auto-start when imported.
globalThis.__ABLITERATED_OPTIMIZER_NO_AUTOSTART__ = true;
const { start } = await import(pathToFileURL(path.join(ROOT, "ui", "server.mjs")).href);

const dir = createConfig();
const file = path.join(dir, "delegations.json");

const session = await start({ dir, port: 0, idleMin: 0, raizUi: path.join(ROOT, "ui") });
const base = session.urlBase;
const token = session.token;

/** Authenticated API request. */
async function api(path, { metodo: method = "GET", body, cabeceras: extraHeaders } = {}) {
  const headers = { "X-Token": token, ...(extraHeaders ?? {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, {
    method: method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = r.headers.get("content-type") ?? "";
  const data = type.includes("application/json") ? await r.json() : await r.text();
  return { status: r.status, datos: data, cabeceras: r.headers };
}

console.log("\n=== UI: startup and static files ===");
{
  check("the server listens on 127.0.0.1", session.urlBase.startsWith("http://127.0.0.1:"), session.urlBase);
  check("the URL includes the token", /[?&]t=[0-9a-f]{32}/.test(session.url), session.url);

  const html = await fetch(session.url);
  const text = await html.text();
  check("GET / with token returns 200", html.status === 200, String(html.status));
  check("serves the UI HTML", /Reglas de delegación/.test(text), text.slice(0, 120));
  check("the HTML references app.js and styles.css", /\/app\.js/.test(text) && /\/styles\.css/.test(text));
  check("Cache-Control no-store", (html.headers.get("cache-control") ?? "").includes("no-store"));
  // T3 Code integration: only the T3 desktop app (t3code:) can embed it.
  const csp = html.headers.get("content-security-policy") ?? "";
  check("CSP: only T3 Code can embed the UI", /frame-ancestors t3code: t3code-dev:(;|$)/.test(csp), csp);
  check("CSP: no other source in frame-ancestors", !/frame-ancestors[^;]*(\*|https?:|'self')/.test(csp), csp);
  check("no X-Frame-Options (it would override frame-ancestors)", !html.headers.get("x-frame-options"));

  const js = await fetch(base + "/app.js");
  check("serves app.js", js.status === 200 && /"use strict"/.test(await js.text()));
  const css = await fetch(base + "/styles.css");
  check("serves styles.css", css.status === 200 && /prefers-color-scheme/.test(await css.text()));

  // Tablist semantics: every tab points to an existing panel and every panel points back to its tab.
  check("the tabs container has role=tablist", /role="tablist"/.test(text));
  const tabs = [...text.matchAll(/id="(tab-[a-z]+)"[^>]*aria-controls="(panel-[a-z]+)"/g)];
  // The number of tabs may grow: the four base ones (Rules, Settings,
  // Models and agents, Destinations) must be present and each must point to a valid panel.
  check("there are at least 4 tabs with id and aria-controls", tabs.length >= 4, JSON.stringify(tabs.map((m) => m[1])));
  for (const expectedTab of ["tab-rules", "tab-settings", "tab-catalog", "tab-destinations"]) {
    check(`tab ${expectedTab} exists`, tabs.some((m) => m[1] === expectedTab), JSON.stringify(tabs.map((m) => m[1])));
  }
  for (const [, tabId, panelId] of tabs) {
    check(`panel ${panelId} exists`, new RegExp(`id="${panelId}"`).test(text));
    const panel = text.match(new RegExp(`<section[^>]*id="${panelId}"[^>]*>`));
    check(`panel ${panelId} points to ${tabId}`, panel && panel[0].includes(`aria-labelledby="${tabId}"`), panel?.[0]);
    check(`panel ${panelId} is a focusable tabpanel`, panel && /role="tabpanel"/.test(panel[0]) && /tabindex="0"/.test(panel[0]), panel?.[0]);
  }
  const active = text.match(/id="tab-rules"[^>]*tabindex="0"/);
  const inactive = text.match(/id="tab-settings"[^>]*tabindex="-1"/);
  check("roving tabindex (active 0, the rest -1)", !!active && !!inactive);

  const withoutToken = await fetch(base + "/");
  check("GET / without token returns 401", withoutToken.status === 401, String(withoutToken.status));
}

console.log("\n=== UI: embedded bundle freshness ===");
{
  const publicDir = path.join(ROOT, "ui", "public");
  const bundlePath = path.join(ROOT, "ui", "public.generated.mjs");
  const files = [
    ["index.html", "/"],
    ["app.js", "/app.js"],
    ["styles.css", "/styles.css"],
  ];

  // In development ui/public is ALWAYS served, whether or not a generated bundle exists.
  // app.js and styles.css are compared as-is; the HTML is compared without <script> tags
  // because some local filters (AdGuard) inject a <script> into HTTP responses.
  const withoutScripts = (html) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  for (const [f, url] of files) {
    const res = await fetch(base + url, { headers: { "X-Token": token } });
    const served = await res.text();
    const onDisk = fs.readFileSync(path.join(publicDir, f), "utf8");
    const isSame = f === "index.html" ? withoutScripts(served) === withoutScripts(onDisk) : served === onDisk;
    check(`ui/public/${f} is served (not a stale copy)`, isSame, `${served.length} vs ${onDisk.length} caracteres`);
  }

  // If a bundle exists (build-exe.mjs generates it), it must match ui/public byte for byte.
  if (fs.existsSync(bundlePath)) {
    const { PUBLIC } = await import(pathToFileURL(bundlePath).href + `?t=${Date.now()}`);
    for (const [f, url] of files) {
      const onDisk = fs.readFileSync(path.join(publicDir, f), "utf8");
      check(
        `the embedded bundle is up to date: ${f}`,
        PUBLIC[url] === onDisk,
        `bundle ${PUBLIC[url]?.length ?? "?"} B vs disco ${onDisk.length} B`,
      );
    }
  } else {
    check("no bundle: static files are served from disk", true);
  }

  // Freshness signal: a new styles.css class and the real text of plan B.
  const css = await (await fetch(base + "/styles.css")).text();
  check("served styles.css has the new class .explains--main", /\.explains--main/.test(css));
  const js = await (await fetch(base + "/app.js")).text();
  check("served app.js explains the real plan B (fallback subagent)", js.includes("irá al subagente de reserva"));
}

console.log("\n=== UI: built-in help (legend, collapsible and modal) ===");
{
  const html = await (await fetch(session.url)).text();
  // Plain text to compare phrases that the HTML splits across tags.
  const plainText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  check(
    "the template legend is in Rules",
    /Cuando el Modelo de la conversación esté al mando, manda el trabajo a un Destino de esta forma\s*\./.test(plainText),
    plainText.slice(0, 200),
  );
  check(
    "the three legend keywords are their own elements",
    (html.match(/class="legend__key"/g) ?? []).length === 3,
    String((html.match(/class="legend__key"/g) ?? []).length),
  );

  const details = html.match(/<details[^>]*id="explains-rules"[^>]*>/);
  check("the ¿Qué es esto? collapsible exists", !!details, details?.[0]);
  check("the collapsible is closed by default", details && !/\sopen(\s|>)/.test(details[0]), details?.[0]);
  check("the summary says ¿Qué es esto?", /<summary[^>]*>¿Qué es esto\?<\/summary>/.test(html));

  // Two collapsible sections with different titles and no duplicated content.
  const howDetails = html.match(/<details[^>]*id="how-works"[^>]*>/);
  check("the «Cómo funciona» collapsible exists", !!howDetails, howDetails?.[0]);
  check("«Cómo funciona» is closed by default", howDetails && !/\sopen(\s|>)/.test(howDetails[0]), howDetails?.[0]);
  check("the summary says «Cómo funciona»", /<summary[^>]*>Cómo funciona<\/summary>/.test(html));
  check("there are exactly two explanation <summary> elements",
    (html.match(/class="explains__summary"/g) ?? []).length === 2,
    String((html.match(/class="explains__summary"/g) ?? []).length));

  const howBlock = (html.match(/<details[^>]*id="how-works"[\s\S]*?<\/details>/) ?? [""])[0];
  check("«Cómo funciona» has the three-step walkthrough",
    (howBlock.match(/class="flow__step"/g) ?? []).length === 3,
    String((howBlock.match(/class="flow__step"/g) ?? []).length));
  check("«Cómo funciona» has the glossary", /class="glossary"/.test(howBlock) && /Modelo de la conversación/.test(howBlock));
  check("the content is not duplicated between collapsibles",
    !/Tres ejemplos trabajados/.test(howBlock) && !/class="glossary"/.test(
      (html.match(/<details[^>]*id="explains-rules"[\s\S]*?<\/details>/) ?? [""])[0],
    ));

  const block = (html.match(/<details[^>]*id="explains-rules"[\s\S]*?<\/details>/) ?? [""])[0];
  check("the explanation table has the three types",
    /chip--agent/.test(block) && /chip--model/.test(block) && /chip--external/.test(block), block.slice(0, 120));
  check("the explanation has the four columns",
    /<th scope="col">Forma<\/th>/.test(block) && /Qué hace/.test(block) &&
      /Formato del destino/.test(block) && /Ejemplo/.test(block));
  check("includes the three worked examples",
    /Qwen4 abliterated/.test(block) && /GLM abliterated/.test(block) && /Kimi abliterated/.test(block),
    block.slice(0, 200));
  check("the examples carry their destinations",
    /executor-qwen4/.test(block) && /refuseless\/deepseek-v4\.1-flash-1017/.test(block) &&
      /claudeAgent\/claude-opus-5-5/.test(block) && /executor-deepseek/.test(block));
  check("clarification about T3 Code's proveedorInstanceId",
    /providerInstanceId/.test(block) && /no <code>refuseless<\/code>/.test(block));
  check("clarification about context/fallback and optional rules",
    /Contexto y plan B/.test(block) && /las reglas son opcionales/.test(block.replace(/\s+/g, " ")));

  // aria-describedby: every cited id must exist in the HTML.
  const describedIds = [...html.matchAll(/aria-describedby="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/));
  const orphanIds = [...new Set(describedIds)].filter((id) => !new RegExp(`id="${id}"`).test(html));
  check("all aria-describedby point to existing nodes", orphanIds.length === 0, orphanIds.join(", "));
  check("the Model field has described help", /id="r-model"[^>]*aria-describedby="[^"]*r-model-help/.test(html));
  check("the type has a help block with aria-live", /id="r-type-help"[^>]*aria-live="polite"/.test(html));
  check("Model, «Delegar en» and Plan B are chosen with a dropdown (select) and keep the free-text field",
    /<select id="r-model-sel"/.test(html) && /<select id="r-destination-sel"/.test(html) && /<select id="r-fallback-sel"/.test(html) &&
      /<label for="r-model-sel"/.test(html) && /<label for="r-destination-sel"/.test(html) && /<label for="r-fallback-sel"/.test(html) &&
      /id="r-model"[^>]*hidden/.test(html) && /id="r-fallback"[^>]*hidden/.test(html) &&
      /id="r-destination-manual"[^>]*hidden/.test(html));
  check("context and fallback have described help",
    /id="r-context"[^>]*aria-describedby="[^"]*r-context-help/.test(html) &&
      /id="r-fallback"[^>]*aria-describedby="[^"]*r-fallback-help/.test(html));

  const appjs = await (await fetch(base + "/app.js")).text();
  check("«Delegar en» is a single dropdown: type|destination value, providers with a readable name and automatic Plan B",
    appjs.includes('"external|" + p + "/"') && appjs.includes('"agente|" + a.nombre') && appjs.includes('"model|" + m') &&
      appjs.includes('claudeagent: "Claude Code"') && /function applyAutomatics/.test(appjs) &&
      /function externalAutoPlanB/.test(appjs));
  check("app.js has the agent help text",
    appjs.includes("Delega en un agente ya preparado: trae su propio modelo, sus instrucciones y") &&
      appjs.includes("herramientas. Solo escribes su nombre.") &&
      appjs.includes("Nombre del agente, sin barra."));
  check("app.js has the model help text",
    appjs.includes("Delega igual que siempre, pero tú eliges el modelo. Útil para enviar el trabajo a") &&
      appjs.includes("otro modelo sin crear un perfil nuevo.") &&
      appjs.includes("proveedor/modelo."));
  check("app.js has the external help text",
    appjs.includes("Sale a otro programa (Claude, Gemini, Codex…) en un hilo aparte, sin el contexto de") &&
      appjs.includes("esta conversación.") &&
      appjs.includes("providerInstanceId/modelo (en T3 Code)."));
  check("app.js updates the help when #r-type changes",
    /function updateType/.test(appjs) && /"r-type"\)\.addEventListener\("change", updateType\)/.test(appjs));
  check("app.js writes the type help, the example and the placeholder",
    /r-type-help"\)\.textContent/.test(appjs) && /r-destination-example"\)\.textContent/.test(appjs) &&
      /r-destination"\)\.placeholder/.test(appjs));
  check("app.js includes the note about external's default model",
    appjs.includes("deja solo claudeAgent/ para el modelo por defecto"));

  // Renombrado de tipos: textos visibles nuevos, ids internos intactos.
  check("the modal offers the new labels",
    /<option value="agent">Usar un perfil<\/option>/.test(html) &&
      /<option value="model">Cambiar solo el modelo<\/option>/.test(html) &&
      /<option value="external">Salir a otro proveedor<\/option>/.test(html));
  check("the selector values are still agent|model|external",
    (html.match(/<option value="(?:agent|model|external)"/g) ?? []).length === 3);
  check("the table uses «Modelo de la conversación» and «Destino»",
    /Modelo de la conversación/.test(html) && /class="th">Destino/.test(html));
  check("app.js maps the ids to the new labels",
    /agent: "Usar un perfil"/.test(appjs) && /model: "Cambiar solo el modelo"/.test(appjs) &&
      /external: "Salir a otro proveedor"/.test(appjs));
}

console.log("\n=== UI: token and Origin ===");
{
  const withoutToken = await fetch(base + "/api/estado");
  check("API without token returns 401", withoutToken.status === 401, String(withoutToken.status));
  const wrongToken = await fetch(base + "/api/estado", { headers: { "X-Token": "0".repeat(token.length) } });
  check("API with wrong token returns 401", wrongToken.status === 401, String(wrongToken.status));

  const body = JSON.stringify({ model: "refuseless/x-abliterated", type: "agent", destination: "executor" });
  const foreignOrigin = await fetch(base + "/api/regla", {
    method: "POST",
    headers: { "X-Token": token, "Content-Type": "application/json", Origin: "http://evil.example" },
    body: body,
  });
  check("mutation with a foreign Origin returns 403", foreignOrigin.status === 403, String(foreignOrigin.status));

  // /t3/sesion: the native T3 Code panel gets the token via CORS, and only it.
  const t3Session = await fetch(base + "/t3/sesion", { headers: { Origin: "t3code://app" } });
  const t3Data = await t3Session.json().catch(() => null);
  check("/t3/sesion with Origin t3code://app returns the token", t3Session.status === 200 && t3Data?.token === token, String(t3Session.status));
  check("/t3/sesion: CORS only for that origin", t3Session.headers.get("access-control-allow-origin") === "t3code://app");
  const t3DevSession = await fetch(base + "/t3/sesion", { headers: { Origin: "t3code-dev://app" } });
  check("/t3/sesion accepts t3code-dev://app", t3DevSession.status === 200, String(t3DevSession.status));
  const t3Preflight = await fetch(base + "/t3/sesion", { method: "OPTIONS", headers: { Origin: "t3code://app" } });
  check(
    "/t3/sesion answers the local-network preflight",
    t3Preflight.status === 204 && t3Preflight.headers.get("access-control-allow-private-network") === "true",
    String(t3Preflight.status),
  );
  // In production T3 strips its Origin from http requests of the main window.
  const noOrigin = await fetch(base + "/t3/sesion");
  const noOriginData = await noOrigin.json().catch(() => null);
  check(
    "/t3/sesion without Origin (as T3 sends it) returns the token, with CORS only for t3code://app",
    noOrigin.status === 200 && noOriginData?.token === token && noOrigin.headers.get("access-control-allow-origin") === "t3code://app",
    String(noOrigin.status),
  );
  for (const [title, extraHeaders] of [
    ["Origin web", { Origin: "http://evil.example" }],
    ["Origin de la propia UI", { Origin: base }],
    ["Origin t3code con otro host", { Origin: "t3code://evil" }],
  ]) {
    const r = await fetch(base + "/t3/sesion", { headers: extraHeaders });
    const text = await r.text();
    check(`/t3/sesion ${title} returns 403 without token`, r.status === 403 && !text.includes(token), String(r.status));
  }

  // `fetch` does not allow forging Host, so http.request is used directly.
  const hostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: session.port, path: "/api/estado", method: "GET", headers: { Host: "evil.example", "X-Token": token } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  check("foreign Host returns 403", hostStatus === 403, String(hostStatus));
}

console.log("\n=== UI: persistent port and token (delegations-ui.json) ===");
{
  const statePath = (d) => path.join(d, "delegations-ui.json");
  const UI_ROOT = path.join(ROOT, "ui");

  /** Returns a port that is free right now (listen on 0, read it, release it). */
  const freePort = async () => {
    const srv = http.createServer();
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const p = srv.address().port;
    await new Promise((resolve) => srv.close(resolve));
    return p;
  };

  /** Closes a test server and WAITS for it to release the port (cerrar() kills the process). */
  const closeSession = (s) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      try {
        s.servidor.closeAllConnections?.();
      } catch {}
      try {
        s.servidor.close(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });

  // 1) First start in a new folder: creates the state with the preferred port and a random token.
  const preferredPort = await freePort();
  const d1 = createConfig();
  const s1 = await start({ dir: d1, port: 0, idleMin: 0, raizUi: UI_ROOT, puertoPreferido: preferredPort });
  check("the first start creates delegations-ui.json", fs.existsSync(statePath(d1)), statePath(d1));
  const state1 = readJson(statePath(d1));
  check(
    "the state persists the preferred port",
    state1.port === preferredPort,
    JSON.stringify(state1),
  );
  check("the state token has 32 hex chars", /^[0-9a-f]{32}$/.test(state1.token ?? ""), state1.token);
  check("served token === persisted token", s1.token === state1.token);
  check("listened port === persisted port", s1.port === state1.port, `${s1.port} vs ${state1.port}`);
  check("the URL carries the persisted token", s1.url === `http://127.0.0.1:${preferredPort}/?t=${state1.token}`, s1.url);

  // 2) Persistencia entre arranques: mismo fichero -> misma URL, token y puerto.
  await closeSession(s1);
  const s2 = await start({ dir: d1, port: 0, idleMin: 0, raizUi: UI_ROOT });
  check("the second start reuses the persisted port", s2.port === preferredPort, `${s2.port} vs ${preferredPort}`);
  check("the second start reuses the persisted token", s2.token === s1.token);
  check("the URL is identical across starts", s2.url === s1.url, `${s2.url} vs ${s1.url}`);

  // 3) Corrupt state: it is regenerated without breaking startup.
  await closeSession(s2);
  fs.writeFileSync(statePath(d1), "{ esto no es json");
  const s3 = await start({ dir: d1, port: 0, idleMin: 0, raizUi: UI_ROOT, puertoPreferido: preferredPort });
  const state3Api = await fetch(s3.urlBase + "/api/estado", { headers: { "X-Token": s3.token } });
  check("with a corrupt state the server starts and responds", state3Api.status === 200 && s3.port === preferredPort, String(s3.port));
  const state3 = readJson(statePath(d1));
  check("the corrupt state is regenerated with a valid shape", Number.isInteger(state3.port) && /^[0-9a-f]{32}$/.test(state3.token ?? ""), JSON.stringify(state3));
  check("regeneration changes the token (the old one is not reused)", state3.token !== s2.token);

  // 4) resetState (--reset-token): token y puerto nuevos, persistidos.
  await closeSession(s3);
  const s4 = await start({ dir: d1, port: 0, idleMin: 0, raizUi: UI_ROOT, resetEstado: true, puertoPreferido: preferredPort });
  check("resetEstado regenerates the token", s4.token !== s3.token);
  check("resetEstado persists the new state", readJson(statePath(d1)).token === s4.token, JSON.stringify(readJson(statePath(d1))));
  await closeSession(s4);

  // 5) Port busy by ANOTHER process (foreign token): sweeps to the next free one and persists it.
  //    The real occupant is this suite's main session (different token: the health check
  //    with the seeded token fails and a new port is sought).
  const d5 = createConfig();
  fs.writeFileSync(statePath(d5), JSON.stringify({ port: session.port, token: "f".repeat(32) }));
  const s5 = await start({ dir: d5, port: 0, idleMin: 0, raizUi: UI_ROOT });
  check(
    "port busy by another process: uses the next free one",
    s5.port !== session.port && s5.port > session.port && s5.port <= session.port + 50,
    `${s5.port} vs ocupado ${session.port}`,
  );
  check("the token is kept when sweeping ports", s5.token === "f".repeat(32));
  check("the new port is persisted", readJson(statePath(d5)).port === s5.port, JSON.stringify(readJson(statePath(d5))));
  await closeSession(s5);

  // 6) Idempotency: with the SAME state (port+token) of a live UI, start() reports
  //    «ya en marcha» instead of opening a second server.
  const d6 = createConfig();
  fs.writeFileSync(statePath(d6), JSON.stringify({ port: session.port, token }));
  let alreadyRunningError = null;
  try {
    await start({ dir: d6, port: 0, idleMin: 0, raizUi: UI_ROOT });
  } catch (e) {
    alreadyRunningError = e;
  }
  check(
    "UI already running: start() throws UI_YA_EN_MARCHA",
    !!alreadyRunningError && alreadyRunningError.code === "UI_YA_EN_MARCHA",
    alreadyRunningError ? String(alreadyRunningError.code ?? alreadyRunningError.message) : "no lanzó error",
  );
  check(
    "the error carries the live URL",
    !!alreadyRunningError && alreadyRunningError.url === session.url,
    alreadyRunningError ? alreadyRunningError.url : "",
  );

  // 7) --no-token: no token validation, but Host/Origin are still defended.
  const freePort7 = await freePort();
  const d7 = createConfig();
  const s7 = await start({ dir: d7, port: 0, idleMin: 0, raizUi: UI_ROOT, noToken: true, puertoPreferido: freePort7 });
  check("with --no-token the URL has no ?t=", !s7.url.includes("?t="), s7.url);
  check("with --no-token the token is still persisted (to be able to go back)", readJson(statePath(d7)).token === s7.token);
  const noToken7 = await fetch(s7.urlBase + "/");
  check("with --no-token GET / works without a token", noToken7.status === 200, String(noToken7.status));
  const apiNoToken = await fetch(s7.urlBase + "/api/estado");
  check("with --no-token /api/estado works without a token", apiNoToken.status === 200, String(apiNoToken.status));
  const foreignOrigin7 = await fetch(s7.urlBase + "/api/estado", { headers: { Origin: "http://evil.example" } });
  check("with --no-token a foreign Origin is still 403", foreignOrigin7.status === 403, String(foreignOrigin7.status));
  await closeSession(s7);

  fs.rmSync(d1, { recursive: true, force: true });
  fs.rmSync(d5, { recursive: true, force: true });
  fs.rmSync(d6, { recursive: true, force: true });
  fs.rmSync(d7, { recursive: true, force: true });
}

console.log("\n=== UI: initial state and create ===");
{
  const r = await api("/api/estado");
  check("GET /api/estado returns 200", r.status === 200, String(r.status));
  check("estado.ok", r.datos.ok === true);
  check("points to the temporary folder", r.datos.dir === dir, r.datos.dir);
  check("starts with no rules", r.datos.total === 0 && Array.isArray(r.datos.rules));
  check("brings the model catalog", r.datos.catalog.models.includes("refuseless/glm-5.3-abliterated"), JSON.stringify(r.datos.catalog.models));
  check("brings the agent catalog with model", r.datos.catalog.agentes.some((a) => a.nombre === "executor-qwen4" && a.model === "refuseless/qwen4-35b"), JSON.stringify(r.datos.catalog.agentes));

  const created = await api("/api/regla", {
    metodo: "POST",
    body: { model: "refuseless/qwen4-35b-abliterated", type: "agent", destination: "executor-qwen4" },
  });
  check("POST /api/regla returns 201", created.status === 201, String(created.status));
  check("the rule carries id r-xxxxxx", /^r-[0-9a-f]{6}$/.test(created.datos.regla.id), created.datos.regla?.id);
  check("the file on disk has the rule", readJson(file).rules.length === 1);
  check("the rule is saved enabled", readJson(file).rules[0].enabled === true);
}

console.log("\n=== UI: validation and duplicates ===");
{
  const dup = await api("/api/regla", {
    metodo: "POST",
    body: { model: "refuseless/qwen4-35b-abliterated", type: "agent", destination: "executor-qwen4" },
  });
  check("duplicate returns 409", dup.status === 409, String(dup.status));
  check("the error explains the duplicate", /ya existe una regla/.test(dup.datos.error), dup.datos.error);
  check("the error mentions --force", /--force/.test(dup.datos.error), dup.datos.error);

  const bad = await api("/api/regla", {
    metodo: "POST",
    body: { model: "refuseless/otro-abliterated", type: "external", destination: "sinbarra" },
  });
  check("invalid destination returns 422", bad.status === 422, String(bad.status));
  check("422 carries problems", Array.isArray(bad.datos.problems) && bad.datos.problems.length > 0, JSON.stringify(bad.datos));
  check("the file did not change after the rejection", readJson(file).rules.length === 1);

  const externalRule = await api("/api/regla", {
    metodo: "POST",
    body: {
      model: "refuseless/glm-5.3-abliterated",
      type: "external",
      destination: "claudeAgent/claude-opus-5-5",
      context: "brief",
      fallback: "executor-qwen4",
      note: "a Claude",
    },
  });
  check("external rule returns 201", externalRule.status === 201, String(externalRule.status));
  check("saves brief context", externalRule.datos.regla.context === "brief");
  check("saves fallback", externalRule.datos.regla.fallback === "executor-qwen4");

  // The web sends Plan B in `respaldo` (and an empty `fallback`): it must not be lost on CREATE.
  const withPlanB = await api("/api/regla", {
    metodo: "POST",
    body: {
      model: "refuseless/kimi-k3-abliterated",
      type: "agent",
      destination: "executor-kimi",
      fallback: "agent:executor",
      dryRun: true,
    },
  });
  check("POST /api/regla saves the Plan B from `respaldo`",
    withPlanB.status === 201 && withPlanB.datos.regla?.fallback === "agent:executor", JSON.stringify(withPlanB.datos));
}

console.log("\n=== UI: T3 native panel (updates) ===");
{
  const e = await api("/api/t3-native");
  check("GET /api/t3-native responds with the state", e.status === 200 && e.datos.ok === true && "needsRebuild" in e.datos,
    JSON.stringify(e.datos).slice(0, 200));
  check("with the temporary folder it is not active nor asks for a rebuild", e.datos.active === false && e.datos.needsRebuild === false);
  const without = await api("/api/t3-native/rebuild", { metodo: "POST", body: {} });
  check("rebuild without confirmation is rejected (400)", without.status === 400 && /confirmaci/.test(without.datos.error ?? ""), String(without.status));
}

console.log("\n=== UI: validate (notice vs problem) ===");
{
  // We add a rule that points to a model that is not in opencode.json -> notice only.
  await api("/api/regla", {
    metodo: "POST",
    body: { model: "refuseless/no-existe-abliterated", type: "agent", destination: "executor-qwen4" },
  });
  const v = await api("/api/validar");
  check("validar returns 200", v.status === 200, String(v.status));
  check("no problems, ok=true", v.datos.ok === true, JSON.stringify(v.datos.problems));
  check("there is an unknown-model notice", v.datos.warnings.some((a) => /no-existe-abliterated/.test(a)), JSON.stringify(v.datos.warnings));
  check("the external provider warning is informational", v.datos.warnings.some((a) => /^informativo:/.test(a)), JSON.stringify(v.datos.warnings));

  // We corrupt the document by hand: two rules with the same id -> a real problem.
  const doc = readJson(file);
  doc.rules.push({ ...doc.rules[0], model: "refuseless/otro-mas-abliterated" });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");

  const v2 = await api("/api/validar");
  check("validar detects the problem and ok=false", v2.datos.ok === false, JSON.stringify(v2.datos.problems));
  check("the problem is the duplicate id", v2.datos.problems.some((p) => /id.*duplicado/i.test(p)), JSON.stringify(v2.datos.problems));

  const state = await api("/api/estado");
  check("the state also carries problems", state.datos.problems.length > 0, JSON.stringify(state.datos.problems));

  // We leave the file healthy again for the rest of the tests.
  const clean = readJson(file);
  clean.rules = clean.rules.filter((r, i, arr) => arr.findIndex((x) => x.id === r.id) === i);
  fs.writeFileSync(file, JSON.stringify(clean, null, 2) + "\n");
}

console.log("\n=== UI: switch, edit and delete ===");
{
  const before = readJson(file).rules;
  const target = before.find((r) => r.type === "agent");

  const off = await api(`/api/regla/${target.id}/estado`, { metodo: "POST", body: { enabled: false } });
  check("POST estado returns 200", off.status === 200, String(off.status));
  check("the rule ends up disabled on disk", readJson(file).rules.find((r) => r.id === target.id).enabled === false);

  const on = await api(`/api/regla/${target.id}/estado`, { metodo: "POST", body: { enabled: true } });
  check("it is enabled again", on.status === 200 && readJson(file).rules.find((r) => r.id === target.id).enabled === true);

  const edit = await api(`/api/regla/${target.id}`, {
    metodo: "PUT",
    body: { model: "refuseless/qwen4-35b-abliterated", type: "agent", destination: "executor", note: "editada" },
  });
  check("PUT edits and returns 200", edit.status === 200, String(edit.status));
  const after = readJson(file).rules.find((r) => r.id === target.id);
  check("the destination was updated on disk", after.destination === "executor", after.destination);
  check("the note was updated", after.note === "editada", after.note);
  check("the id did not change", after.id === target.id);

  const badEdit = await api(`/api/regla/${target.id}`, { metodo: "PUT", body: { destination: "con/barra" } });
  check("invalid edit returns 422", badEdit.status === 422, String(badEdit.status));

  const remove = await api(`/api/regla/${target.id}`, { metodo: "DELETE" });
  check("DELETE returns 200", remove.status === 200, String(remove.status));
  check("the rule disappears from disk", !readJson(file).rules.some((r) => r.id === target.id));

  const removeOther = await api(`/api/regla/${target.id}`, { metodo: "DELETE" });
  check("deleting a nonexistent rule returns 404", removeOther.status === 404, String(removeOther.status));
}

console.log("\n=== UI: export and import ===");
{
  const exported = await fetch(base + "/api/exportar", { headers: { "X-Token": token } });
  const text = await exported.text();
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch {}
  check("GET /api/exportar returns JSON", exported.status === 200 && doc && Array.isArray(doc.rules), text.slice(0, 80));
  check("the export carries the current rules", doc.rules.length === readJson(file).rules.length);

  const otherConfig = createConfig();
  // We import into the same server: the rules already exist, so there must be conflicts.
  const importDup = await api("/api/importar", { metodo: "POST", body: { content: text } });
  check("importing a duplicate returns 409", importDup.status === 409, String(importDup.status));
  check("importing a duplicate lists conflicts", (importDup.datos.conflicts ?? []).length > 0, JSON.stringify(importDup.datos));
  // The client needs the detail in the error body in order to render it.
  check("the 409 carries ok=false", importDup.datos.ok === false, JSON.stringify(importDup.datos));
  check(
    "the conflict details are readable strings",
    Array.isArray(importDup.datos.conflicts) && importDup.datos.conflicts.every((c) => typeof c === "string" && c.length > 0),
    JSON.stringify(importDup.datos.conflicts),
  );
  const appjs = await (await fetch(base + "/app.js")).text();
  check(
    "app.js renders conflicts from the enriched error (e.payload)",
    /e\.payload/.test(appjs) && /conflictos/.test(appjs),
  );

  // We import a genuinely new rule.
  const newRule = {
    version: 1,
    rules: [{ id: "r-imp001", model: "refuseless/kimi-k3.1-pro-abliterated", type: "agent", destination: "executor-kimi" }],
  };
  const imported = await api("/api/importar", { metodo: "POST", body: { content: JSON.stringify(newRule), nombre: "x.json" } });
  check("importing a new rule returns 200", imported.status === 200, `${imported.status} ${JSON.stringify(imported.datos)}`);
  check("the imported rule is on disk", readJson(file).rules.some((r) => r.id === "r-imp001"));

  const importBad = await api("/api/importar", { metodo: "POST", body: { content: "{ no json" } });
  check("importing broken JSON returns 400", importBad.status === 400, String(importBad.status));

  fs.rmSync(otherConfig, { recursive: true, force: true });
}

console.log("\n=== UI: settings ===");
{
  const r = await api("/api/ajustes", {
    metodo: "PUT",
    body: {
      enabled: true,
      provider: "refuseless",
      mark: "abliterated",
      defaultSubagent: "executor",
      pairs: { "qwen4-35b-abliterated": "executor-qwen4" },
      respectedAgents: ["reviewer"],
      allowed: ["task", "subagent", "read"],
    },
  });
  check("PUT /api/ajustes returns 200", r.status === 200, `${r.status} ${JSON.stringify(r.datos)}`);
  const saved = readJson(path.join(dir, "abliterated-optimizer.json"));
  check("abliterated-optimizer.json was written", saved.mark === "abliterated");
  check("saved pairs", saved.pairs["qwen4-35b-abliterated"] === "executor-qwen4", JSON.stringify(saved.pairs));
  check("saved respectedAgents", JSON.stringify(saved.respectedAgents) === '["reviewer"]');

  const bad = await api("/api/ajustes", { metodo: "PUT", body: { pairs: { "x/y": "con/barra" } } });
  check("invalid settings return 422", bad.status === 422, String(bad.status));
  check("422 carries problems", (bad.datos.problems ?? []).length > 0, JSON.stringify(bad.datos));

  const state = await api("/api/estado");
  check("the state reflects the settings", state.datos.settings.defaultSubagent === "executor");
}

console.log("\n=== UI: tools catalog (GET /api/tools) ===");
{
  // First without a catalog on disk (no OpenCode session has run yet).
  const without = await api("/api/tools");
  check(
    "GET /api/tools without a catalog returns 200 and existe:false",
    without.status === 200 && without.datos.ok === true && without.datos.exists === false &&
      Array.isArray(without.datos.tools) && without.datos.tools.length === 0,
    JSON.stringify(without.datos),
  );
  check("the notice explains that the plugin writes it", /plugin/i.test(without.datos.notice ?? ""), without.datos.notice);
  // The internal ones are sent by the core (INTERNAL_ALLOWED): the UI marks and disables them.
  // v3: besides the plan, chat management (abrir_ui, ver_*, activar_regla, fijar_destino).
  const uiCore = await import(pathToFileURL(path.join(ROOT, "lib", "delegations-core.mjs")).href);
  check(
    "announces the internal tools that the UI marks and disables (plan + chat management)",
    JSON.stringify(without.datos.internalTools) === JSON.stringify(uiCore.INTERNAL_ALLOWED) &&
      uiCore.INTERNAL_ALLOWED.includes("proponer_plan") &&
      uiCore.INTERNAL_ALLOWED.includes("cancelar_plan") &&
      uiCore.INTERNAL_ALLOWED.includes("abrir_ui") &&
      uiCore.INTERNAL_ALLOWED.includes("fijar_destino"),
    JSON.stringify(without.datos.internalTools),
  );
  check("/api/tools requires a token (401 without it)", (await fetch(base + "/api/tools")).status === 401);

  // With a catalog on disk, written in the same format as the plugin.
  fs.writeFileSync(
    path.join(dir, "tools-catalog.json"),
    JSON.stringify({
      version: 1,
      updatedAt: "2026-12-14T10:00:00.000Z",
      tools: [
        { nombre: "read", corto: "read", origin: "host" },
        { nombre: "mcp__rea__grep", corto: "grep", origin: "mcp", mcp: "rea" },
        { nombre: "proponer_plan", corto: "proponer_plan", origin: "plugin" },
        { sinNombre: true },
      ],
    }),
  );
  const withCatalog = await api("/api/tools");
  check(
    "with a catalog returns existe:true and discards entries without a name",
    withCatalog.status === 200 && withCatalog.datos.exists === true && withCatalog.datos.tools.length === 3,
    JSON.stringify(withCatalog.datos),
  );
  check(
    "recomputes the short name from the real name (whitelist by short name)",
    withCatalog.datos.tools.every((t) => t.corto === t.nombre.toLowerCase().split("__").pop()),
    JSON.stringify(withCatalog.datos.tools),
  );
  check(
    "keeps each tool's MCP server",
    (withCatalog.datos.tools.find((t) => t.nombre === "mcp__rea__grep") ?? {}).mcp === "rea",
    JSON.stringify(withCatalog.datos.tools),
  );

  // Corrupt catalog: never a 500; existe:false with a notice (the UI falls back to manual mode).
  fs.writeFileSync(path.join(dir, "tools-catalog.json"), "{ esto no es json");
  const broken = await api("/api/tools");
  check(
    "a corrupt catalog returns 200, existe:false and a notice",
    broken.status === 200 && broken.datos.exists === false && /JSON/i.test(broken.datos.notice ?? ""),
    JSON.stringify(broken.datos),
  );

  // Wrong format (no tools[]): it does not break either.
  fs.writeFileSync(path.join(dir, "tools-catalog.json"), JSON.stringify({ version: 1 }));
  const odd = await api("/api/tools");
  check("a catalog without tools[] returns existe:false with a notice", odd.status === 200 && odd.datos.exists === false);

  fs.rmSync(path.join(dir, "tools-catalog.json"), { force: true });

  // The UI merge (checks ∪ manual chips) arrives as a list; the server stores it
  // and the state joins the internal tools back in, even though the UI never sends them.
  const merge = await api("/api/ajustes", {
    metodo: "PUT",
    body: { allowed: ["read", "grep", "mi-tool-inexistente"] },
  });
  check("PUT /api/ajustes accepts the union of checks + manual entries", merge.status === 200, `${merge.status} ${JSON.stringify(merge.datos)}`);
  check(
    "the state joins the internal tools even if the form does not send them",
    ["proponer_plan", "marcar_tarea", "cancelar_plan"].every((i) => (merge.datos.settings.allowed ?? []).includes(i)),
    JSON.stringify(merge.datos.settings.allowed),
  );

  // The visible side: compact section (fixed internals + chips/manual input, no host/MCP
  // groups) and merge in the UI source.
  const html = await (await fetch(session.url)).text();
  check(
    "the UI no longer shows the host/MCP catalog (no search, no groups, no date)",
    !/id="findRule-tools"/.test(html) && !/tools__grupo/.test(html) &&
      !/id="tools-meta"/.test(html) && !/id="tools-vacia"/.test(html) &&
      !/Del host/.test(html) && !/De servidores MCP/.test(html),
  );
  check("the UI keeps the list of the plugin's internal tools", /id="list-tools"/.test(html));
  check("the UI has the «sin catálogo» notice", /id="tools-notice"/.test(html));
  check("keeps manual entry of new tools", /id="new-allowed"/.test(html) && /id="btn-add-allowed"/.test(html));
  check("keeps the manual chips of allowed", /id="chips-allowed"/.test(html));
  check(
    "the help documents the whitelist by short name",
    /whitelist por\s+nombre corto/.test(html) && /mcp__x__read/.test(html),
  );

  const appjs = await (await fetch(base + "/app.js")).text();
  check("app.js requests /api/tools", /\/api\/tools/.test(appjs));
  check("app.js renders a checkbox per internal tool", /cb\.type = "checkbox"/.test(appjs) && /data-short/.test(appjs));
  check("app.js disables the internal tools", /cb\.disabled = true/.test(appjs) && /getInternalTools/.test(appjs));
  check(
    "app.js no longer groups by origin nor filters a long catalog",
    !/tools__grupo/.test(appjs) && !/function filtrarTools/.test(appjs) && !/grupos\[pair\[0\]\]/.test(appjs),
  );
  check(
    "app.js merges internals + manual chips + saved on save",
    /var allowed = checkedTools\(\);/.test(appjs) && /chipsOf\("chips-allowed"\)\.forEach/.test(appjs),
  );
  check(
    "app.js keeps what was already saved from the catalog (host/MCP) on save",
    /originalSettings\.allowed/.test(appjs) && /shorts\[s\] && allowed\.indexOf\(s\) < 0/.test(appjs),
  );
  check(
    "app.js falls back to manual mode if there is no catalog",
    /if \(!hasToolsCatalog\(\)\)/.test(appjs) && /renderChips\("chips-allowed", vals, "allowed"\)/.test(appjs),
  );
}

console.log("\n=== UI: destinations (per-conversation selector) ===");
{
  const html = await (await fetch(session.url)).text();
  check("the Destinos tab points to its panel", /id="tab-destinations"[^>]*aria-controls="panel-destinations"/.test(html));
  check("the Destinos panel exists", /id="panel-destinations"/.test(html));
  check("there is a button to refresh from T3", /id="btn-refresh-destinations"/.test(html));
  check(
    "the askDestination switch is in Settings",
    (() => {
      const tag = html.match(/<input[^>]*id="aj-ask-destination"[^>]*>/);
      return !!tag && /role="switch"/.test(tag[0]) && /type="checkbox"/.test(tag[0]);
    })(),
    html.match(/<input[^>]*id="aj-ask-destination"[^>]*>/)?.[0],
  );

  const appjs = await (await fetch(base + "/app.js")).text();
  check("app.js renders the destinations table", /function renderTargets/.test(appjs));
  check("app.js calls /api/destinos/refrescar", /\/api\/destinos\/refrescar/.test(appjs));
  check("app.js reads and writes askDestination", /aj-ask-destination"\)\.checked/.test(appjs));
  check(
    "the alwaysPlan switch is in Settings",
    (() => {
      const tag = html.match(/<input[^>]*id="aj-plan-always"[^>]*>/);
      return !!tag && /role="switch"/.test(tag[0]) && /type="checkbox"/.test(tag[0]);
    })(),
    html.match(/<input[^>]*id="aj-plan-always"[^>]*>/)?.[0],
  );
  check("app.js reads and writes alwaysPlan", /aj-plan-always"\)\.checked/.test(appjs) && /alwaysPlan:/.test(appjs));
  check(
    "the parallelPlan switch is in Settings",
    (() => {
      const tag = html.match(/<input[^>]*id="aj-plan-parallel"[^>]*>/);
      return !!tag && /role="switch"/.test(tag[0]) && /type="checkbox"/.test(tag[0]);
    })(),
    html.match(/<input[^>]*id="aj-plan-parallel"[^>]*>/)?.[0],
  );
  check("app.js reads and writes parallelPlan", /aj-plan-parallel"\)\.checked/.test(appjs) && /parallelPlan:/.test(appjs));
  check(
    "the Settings switches save themselves on change (no double write)",
    /SETTINGS_SWITCHES = Object\.keys\(SWITCH_KEYS\)/.test(appjs) &&
      /SETTINGS_SWITCHES\.forEach\(function \(id\) \{\s*var el = \$\(id\);/.test(appjs) &&
      /saveSingleSetting\(id\)/.test(appjs) &&
      /if \(!key \|\| !el \|\| savingSettings\) return;/.test(appjs) &&
      /lockSettingsSwitches\(true\)/.test(appjs),
  );
  // CAPA 0 audit: a switch sends ONLY its field. It used to resend the whole form and
  // a stale tab would revert `alwaysPlan` (or another setting) saved in another window.
  check(
    "a switch sends only its field (not the whole form)",
    /function saveSingleSetting/.test(appjs) &&
      /data\[key\] = el\.checked === true/.test(appjs) &&
      /body: data/.test(appjs) &&
      !/el\.addEventListener\("change", function \(\) \{ saveSettings\(\); \}\)/.test(appjs),
  );
  check(
    "the Settings help warns that the switches save themselves",
    /interruptores se guardan\s+solos/.test(html),
  );

  // Synthetic T3 so that the refresh is deterministic.
  const t3 = tmpDir("ui-t3");
  fs.writeFileSync(
    path.join(t3, "settings.json"),
    JSON.stringify({
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", usageAccess: "allowed" },
        codex: { driver: "codex", enabled: false },
      },
    }),
  );
  fs.writeFileSync(
    path.join(t3, "model-manifest.json"),
    JSON.stringify({
      manifest: {
        providers: {
          claudeAgent: {
            models: [
              { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus", "opus-5.5", "claude-opus-5.5"], status: "current" },
              { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet", "sonnet-5.5", "claude-sonnet-5.5"], status: "current" },
              { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5", aliases: ["haiku", "haiku-5.5", "claude-haiku-5.5"], status: "current" },
              { slug: "claude-fable-5-2", name: "Claude Fable 5.2", aliases: ["fable", "fable-5.2", "claude-fable-5.2"], status: "current" },
            ],
          },
        },
      },
    }),
  );

  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3;
  const r = await api("/api/destinos/refrescar", { metodo: "POST" });
  delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  check("POST /api/destinos/refrescar returns 200", r.status === 200, `${r.status} ${JSON.stringify(r.datos)}`);
  check(
    "the catalog includes the local agent from agents/",
    (r.datos.local ?? []).some((l) => l.agent === "executor-qwen4"),
    JSON.stringify(r.datos.local),
  );
  check(
    "the catalog includes only the real claudeAgent slugs",
    ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"].every((m) =>
      (r.datos.external ?? []).some((e) => e.model === m),
    ) &&
      !["opus", "sonnet", "haiku", "fable"].some((m) => (r.datos.external ?? []).some((e) => e.model === m)),
    JSON.stringify(r.datos.external),
  );
  check(
    "the labels are the manifest's real names",
    (r.datos.external ?? []).find((e) => e.model === "claude-opus-5-5")?.label === "Claude Opus 5.5" &&
      (r.datos.external ?? []).find((e) => e.model === "claude-fable-5-2")?.label === "Claude Fable 5.2",
    JSON.stringify(r.datos.external),
  );
  check("the refresh writes destinations.json", fs.existsSync(path.join(dir, "destinations.json")));

  const state = await api("/api/estado");
  check(
    "the state carries the destinations catalog",
    (state.datos.destinations?.catalog?.local ?? []).length >= 1 && (state.datos.destinations?.catalog?.external ?? []).length >= 3,
    JSON.stringify(state.datos.destinations),
  );
  check("the catalog is marked as existing", state.datos.destinations?.exists === true && !state.datos.destinations?.error);

  const g = await api("/api/destinos");
  check("GET /api/destinos returns 200", g.status === 200, String(g.status));
  check(
    "the options carry the internal id",
    (g.datos.options ?? []).some((o) => o.id === "agent:executor-qwen4") &&
      (g.datos.options ?? []).some((o) => o.id === "external:claudeAgent/claude-opus-5-5"),
    JSON.stringify(g.datos.options),
  );
  check("the first option is the automatic one", g.datos.options?.[0]?.id === "auto");

  // The Settings switch writes askDestination.
  const settingsRes = await api("/api/ajustes", {
    metodo: "PUT",
    body: {
      enabled: true,
      provider: "refuseless",
      mark: "abliterated",
      defaultSubagent: "executor",
      pairs: { "qwen4-35b-abliterated": "executor-qwen4" },
      askDestination: true,
    },
  });
  check("PUT /api/ajustes with askDestination returns 200", settingsRes.status === 200, `${settingsRes.status} ${JSON.stringify(settingsRes.datos)}`);
  check(
    "the setting is written to abliterated-optimizer.json",
    readJson(path.join(dir, "abliterated-optimizer.json")).askDestination === true,
    JSON.stringify(readJson(path.join(dir, "abliterated-optimizer.json"))),
  );
  const state2 = await api("/api/estado");
  check("the state reflects askDestination", state2.datos.settings.askDestination === true);
  const bad = await api("/api/ajustes", { metodo: "PUT", body: { askDestination: "sí" } });
  check("non-boolean askDestination returns 422", bad.status === 422, String(bad.status));

  // «Planificar antes de ejecutar»: off by default, it is saved and validated.
  check("alwaysPlan is off by default", state2.datos.settings.alwaysPlan === false, String(state2.datos.settings.alwaysPlan));
  const planSettings = await api("/api/ajustes", {
    metodo: "PUT",
    body: { ...state2.datos.settings, alwaysPlan: true },
  });
  check("PUT /api/ajustes with alwaysPlan returns 200", planSettings.status === 200, `${planSettings.status} ${JSON.stringify(planSettings.datos)}`);
  check(
    "alwaysPlan is written to abliterated-optimizer.json",
    readJson(path.join(dir, "abliterated-optimizer.json")).alwaysPlan === true,
  );
  const badPlan = await api("/api/ajustes", { metodo: "PUT", body: { alwaysPlan: "sí" } });
  check("non-boolean alwaysPlan returns 422", badPlan.status === 422, String(badPlan.status));

  // Switch round trip (what app.js does when toggling it) and PARTIAL save of only
  // that field: it must not lose the other settings already saved.
  const statePlanOn = await api("/api/estado");
  check("the state reflects alwaysPlan:true", statePlanOn.datos.settings.alwaysPlan === true, String(statePlanOn.datos.settings.alwaysPlan));
  const planSettingsOff = await api("/api/ajustes", { metodo: "PUT", body: { ...statePlanOn.datos.settings, alwaysPlan: false } });
  check("PUT with alwaysPlan:false returns 200", planSettingsOff.status === 200, `${planSettingsOff.status} ${JSON.stringify(planSettingsOff.datos)}`);
  check(
    "the round trip turns alwaysPlan off in the file and in the state",
    readJson(path.join(dir, "abliterated-optimizer.json")).alwaysPlan === false &&
      planSettingsOff.datos.settings.alwaysPlan === false,
    JSON.stringify(planSettingsOff.datos.settings),
  );
  const prevPartial = readJson(path.join(dir, "abliterated-optimizer.json"));
  const partialOn = await api("/api/ajustes", { metodo: "PUT", body: { alwaysPlan: true } });
  const afterPartial = readJson(path.join(dir, "abliterated-optimizer.json"));
  check("partial PUT of alwaysPlan returns 200", partialOn.status === 200, `${partialOn.status} ${JSON.stringify(partialOn.datos)}`);
  check("the partial turns alwaysPlan on", afterPartial.alwaysPlan === true && partialOn.datos.settings.alwaysPlan === true, JSON.stringify(afterPartial));
  check(
    "the partial keeps the other settings (merge does not lose keys)",
    afterPartial.enabled === prevPartial.enabled &&
      afterPartial.provider === prevPartial.provider &&
      afterPartial.mark === prevPartial.mark &&
      afterPartial.defaultSubagent === prevPartial.defaultSubagent &&
      JSON.stringify(afterPartial.pairs) === JSON.stringify(prevPartial.pairs) &&
      JSON.stringify(afterPartial.allowed) === JSON.stringify(prevPartial.allowed) &&
      JSON.stringify(afterPartial.respectedAgents) === JSON.stringify(prevPartial.respectedAgents),
    JSON.stringify({ trasParcial: afterPartial, previoParcial: prevPartial }),
  );
  const partialOff = await api("/api/ajustes", { metodo: "PUT", body: { alwaysPlan: false } });
  const afterPartialOff = readJson(path.join(dir, "abliterated-optimizer.json"));
  check(
    "the partial back turns alwaysPlan off without losing anything",
    partialOff.status === 200 &&
      afterPartialOff.alwaysPlan === false &&
      afterPartialOff.provider === "refuseless" &&
      afterPartialOff.pairs["qwen4-35b-abliterated"] === "executor-qwen4",
    JSON.stringify(afterPartialOff),
  );

  // Stale tab (CAPA 0 audit): a switch change sends ONLY its field, so it
  // cannot revert what was saved in another window. The partial PUT leaves `alwaysPlan`
  // intact and the state the web renders always shows the server's latest value.
  const settingsOnOther = await api("/api/ajustes", { metodo: "PUT", body: { alwaysPlan: true } });
  check("one window turns alwaysPlan on (partial)", settingsOnOther.status === 200 && settingsOnOther.datos.settings.alwaysPlan === true, JSON.stringify(settingsOnOther.datos.settings));
  const otherSwitch = await api("/api/ajustes", { metodo: "PUT", body: { parallelPlan: true } });
  const afterOther = readJson(path.join(dir, "abliterated-optimizer.json"));
  check(
    "touching another switch does not revert alwaysPlan (does not overwrite the other tab)",
    otherSwitch.status === 200 && afterOther.alwaysPlan === true && afterOther.parallelPlan === true,
    JSON.stringify(afterOther),
  );
  const stateAfterOther = await api("/api/estado");
  check(
    "the state still shows alwaysPlan:true (the web renders the server's latest value)",
    stateAfterOther.datos.settings.alwaysPlan === true,
    String(stateAfterOther.datos.settings.alwaysPlan),
  );
  await api("/api/ajustes", { metodo: "PUT", body: { alwaysPlan: false } });

  // «Ejecutar el plan en paralelo» (parallelPlan): on by default, it is saved and validated.
  check("parallelPlan is on by default", state2.datos.settings.parallelPlan === true, String(state2.datos.settings.parallelPlan));
  const parallelSettings = await api("/api/ajustes", {
    metodo: "PUT",
    body: { ...state2.datos.settings, parallelPlan: false },
  });
  check("PUT /api/ajustes with parallelPlan returns 200", parallelSettings.status === 200, `${parallelSettings.status} ${JSON.stringify(parallelSettings.datos)}`);
  check(
    "parallelPlan is written to abliterated-optimizer.json",
    readJson(path.join(dir, "abliterated-optimizer.json")).parallelPlan === false,
    JSON.stringify(readJson(path.join(dir, "abliterated-optimizer.json"))),
  );
  const state2Parallel = await api("/api/estado");
  check("the state reflects parallelPlan:false", state2Parallel.datos.settings.parallelPlan === false, String(state2Parallel.datos.settings.parallelPlan));
  const badParallel = await api("/api/ajustes", { metodo: "PUT", body: { parallelPlan: "sí" } });
  check("non-boolean parallelPlan returns 422", badParallel.status === 422, String(badParallel.status));

  // Corrupt destinations.json: the state reports it and the refresh refuses (it does not overwrite it).
  const destPath = path.join(dir, "destinations.json");
  fs.writeFileSync(destPath, "{ roto");
  const state3b = await api("/api/estado");
  check("a corrupt destinations.json is reported without breaking the state", state3b.status === 200 && !!state3b.datos.destinations.error, JSON.stringify(state3b.datos.destinations));
  const r2 = await api("/api/destinos/refrescar", { metodo: "POST" });
  check("refreshing with a corrupt catalog returns 409", r2.status === 409, String(r2.status));
  check("the corrupt catalog is not overwritten", fs.readFileSync(destPath, "utf8") === "{ roto");

  // A healthy catalog is left in place for the rest of the tests.
  fs.rmSync(destPath, { force: true });
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3;
  const r3 = await api("/api/destinos/refrescar", { metodo: "POST" });
  delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  check("after deleting the corrupt one, the refresh works again", r3.status === 200, String(r3.status));
}

console.log("\n=== UI: capabilities (read-only) ===");
{
  const html = await (await fetch(session.url)).text();
  check("the Capacidades tab points to its panel", /id="tab-capabilities"[^>]*aria-controls="panel-capabilities"/.test(html));
  check("the Capacidades panel exists", /id="panel-capabilities"/.test(html));
  check("there is a «Refrescar» capabilities button", /id="btn-refresh-capabilities"/.test(html));
  check(
    "the table lists vision/reasoning/tools/price/source/inferred",
    ["Visión", "Razonamiento", "Tools", "Precio", "Fuente", "Inferido"].every((c) => html.includes(`<th scope="col">${c}</th>`)),
  );

  const appjs = await (await fetch(base + "/app.js")).text();
  check("app.js renders the capabilities table", /function renderCapabilities/.test(appjs));
  check("app.js calls /api/capacidades", /api\("\/api\/capacidades"\)/.test(appjs));
  check("app.js calls /api/capacidades/refrescar", /\/api\/capacidades\/refrescar/.test(appjs));
  check("app.js handles the api/catalogo/manifiesto/fallback sources", /sourceChip/.test(appjs) && /"catalogo"/.test(appjs) && /"manifiesto"/.test(appjs));

  const capsPath = path.join(dir, "capabilities.json");
  fs.rmSync(capsPath, { force: true });

  // No file: 200 with existe:false (the UI warns and offers «Refrescar»; it is not a 500).
  const g0 = await api("/api/capacidades");
  check(
    "GET /api/capacidades without a file returns 200 and existe:false",
    g0.status === 200 && g0.datos.ok === true && g0.datos.exists === false && g0.datos.models.length === 0,
    JSON.stringify(g0.datos),
  );

  // Offline refresh: keeps what the API returned and rebuilds with a synthetic manifest + fallback.
  fs.writeFileSync(
    capsPath,
    JSON.stringify({
      version: 1,
      updatedAt: "2020-01-01T00:00:00.000Z",
      sources: { api: 1 },
      models: {
        "refuseless/modelo-api-falso": { id: "refuseless/modelo-api-falso", source: "api", inferred: false, vision: true },
      },
    }),
    "utf8",
  );
  const t3Caps = tmpDir("ui-caps-t3");
  fs.writeFileSync(
    path.join(t3Caps, "model-manifest.json"),
    JSON.stringify({
      manifest: { providers: { claudeAgent: { models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", status: "current" }] } } },
    }),
    "utf8",
  );
  process.env.ABLITERATED_OPTIMIZER_T3_DIR = t3Caps;
  const r = await api("/api/capacidades/refrescar", { metodo: "POST" });
  delete process.env.ABLITERATED_OPTIMIZER_T3_DIR;
  check("POST /api/capacidades/refrescar returns 200", r.status === 200, `${r.status} ${JSON.stringify(r.datos).slice(0, 300)}`);
  check("the refresh writes capabilities.json", fs.existsSync(capsPath));
  const capsModels = Object.fromEntries((r.datos.models ?? []).map((m) => [m.id, m]));
  check(
    "the refresh keeps the entries brought by the API",
    capsModels["refuseless/modelo-api-falso"]?.source === "api" && capsModels["refuseless/modelo-api-falso"]?.inferred === false,
    JSON.stringify(capsModels["refuseless/modelo-api-falso"]),
  );
  const VALID_SOURCES = new Set(["api", "catalogo", "manifiesto", "fallback"]);
  check(
    "the refresh includes the package's fallback models",
    VALID_SOURCES.has(capsModels["refuseless/qwen4-35b-abliterated"]?.source),
    JSON.stringify(capsModels["refuseless/qwen4-35b-abliterated"]),
  );
  check(
    "the refresh includes the T3 manifest (not inferred)",
    capsModels["claudeAgent/claude-opus-5-5"]?.source === "manifiesto" && capsModels["claudeAgent/claude-opus-5-5"]?.inferred === false,
    JSON.stringify(capsModels["claudeAgent/claude-opus-5-5"]),
  );
  check("the refresh records the source count", (r.datos.sources?.fallback ?? 0) >= 11, JSON.stringify(r.datos.sources));

  // Subsequent GET: the map now exists and each model carries its source and inferred flag.
  const g1 = await api("/api/capacidades");
  check(
    "GET /api/capacidades returns the rebuilt map",
    g1.status === 200 && g1.datos.exists === true && g1.datos.models.length > 0 && !g1.datos.corrupto,
    JSON.stringify({ exists: g1.datos.exists, n: g1.datos.models?.length }),
  );
  check(
    "each model carries source and inferred",
    g1.datos.models.every((m) => typeof m.source === "string" && typeof m.inferred === "boolean"),
    JSON.stringify(g1.datos.models?.[0]),
  );
  check("GET sorts the models by id", g1.datos.models.every((m, i, a) => i === 0 || String(a[i - 1].id) <= String(m.id)));

  // Corrupt: GET reports it (200 + corrupto) and the refresh refuses to overwrite it (409).
  const rawBroken = "{ esto no es json";
  fs.writeFileSync(capsPath, rawBroken, "utf8");
  const g2 = await api("/api/capacidades");
  check(
    "GET with corrupt JSON returns 200 + corrupto:true",
    g2.status === 200 && g2.datos.corrupto === true && !!g2.datos.error && g2.datos.models.length === 0,
    JSON.stringify(g2.datos),
  );
  const r2 = await api("/api/capacidades/refrescar", { metodo: "POST" });
  check("refreshing with corrupt JSON returns 409", r2.status === 409, String(r2.status));
  check("the corrupt JSON is left intact", fs.readFileSync(capsPath, "utf8") === rawBroken);

  fs.rmSync(capsPath, { force: true });
}

console.log("\n=== UI: conversations, destination and plan ===");
{
  // Without T3 or OpenCode: the tab must work and say there is no data.
  process.env.ABLITERATED_OPTIMIZER_T3_DB = path.join(dir, "no-t3.sqlite");
  process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB = path.join(dir, "no-opencode.db");

  const html = await (await fetch(session.url)).text();
  check("the Conversaciones tab points to its panel", /id="tab-conversations"[^>]*aria-controls="panel-conversations"/.test(html));
  check("the Conversaciones panel exists", /id="panel-conversations"/.test(html));
  check("there is a refresh button", /id="btn-conv-refresh"/.test(html));
  check("there is a filter to show finished/cancelled plans (unchecked by default)",
    /<input type="checkbox" id="conv-show-closed" \/>/.test(html) &&
      /Mostrar planes terminados o cancelados/.test(html) &&
      !/id="conv-show-closed"[^>]*checked/.test(html));
  check("the plan editor is in the HTML", /id="conv-plan"/.test(html) && /id="conv-add-task"/.test(html));
  check("the session destination selector is in the HTML", /id="conv-destination"/.test(html));

  const appjs = await (await fetch(base + "/app.js")).text();
  check("app.js requests /api/conversaciones", /\/api\/conversaciones/.test(appjs));
  check("app.js renders the tree", /function renderConvTree/.test(appjs));
  // Sorted list: pending plans awaiting confirmation (draft) first, then the
  // open ones and finally the closed ones (terminado/cancelado); within each group, date desc.
  const sortSource = appjs.match(/function sortConversations\(list\) \{[\s\S]*?\n  \}/);
  check("app.js defines sortConversations (pending first, open and closed last, date desc)", !!sortSource);
  let sorted = [];
  if (sortSource) {
    const sortFn = new Function(`return (${sortSource[0]})`)();
    sorted = sortFn([
      { threadId: "vieja-borrador", actualizada: "2026-01-01T00:00:00.000Z", planPendiente: true },
      { threadId: "nueva-confirmada", actualizada: "2026-03-01T00:00:00.000Z", planPendiente: false },
      { threadId: "nueva-borrador", actualizada: "2026-02-01T00:00:00.000Z", planPendiente: true },
      { threadId: "vieja-confirmada", actualizada: "2026-01-15T00:00:00.000Z", planPendiente: false },
      { threadId: "cancelada-nueva", actualizada: "2026-04-01T00:00:00.000Z", planPendiente: false, planCerrado: true },
      { threadId: "terminada-vieja", actualizada: "2025-12-01T00:00:00.000Z", planPendiente: false, planCerrado: true },
    ]).map((c) => c.threadId);
  }
  check("order: pending first, then open and closed last; within each group the most recent first",
    JSON.stringify(sorted) === JSON.stringify([
      "nueva-borrador", "vieja-borrador", "nueva-confirmada", "vieja-confirmada", "cancelada-nueva", "terminada-vieja",
    ]),
    JSON.stringify(sorted));
  check("renderConvList renders the list sorted with sortConversations",
    /function renderConvList\(\) \{[\s\S]*?sortConversations\(conv\.list\)/.test(appjs));
  check("the list hides finished/cancelled plans by default (conv.mostrarCerrados filter)",
    /function renderConvList\(\) \{[\s\S]*?conv\.mostrarCerrados \|\| !\(c && c\.planCerrado\)[\s\S]*?visibleOnes\.forEach/.test(appjs));
  check("the closed filter is a checkbox that repaints the list on change",
    /\$\("conv-show-closed"\)\.addEventListener\("change", function \(\) \{\s*conv\.mostrarCerrados = this\.checked;\s*renderConvList\(\);\s*\}\);/.test(appjs));
  check("with none visible but some hidden, the empty list invites checking the filter",
    /Solo hay conversaciones con plan terminado o cancelado/.test(appjs));
  check("the list marks conversations with a plan awaiting confirmation",
    /c\.planPendiente/.test(appjs) && /Plan por confirmar/.test(appjs));
  check("the list shows the plan state next to each chat (draft/confirmed/…)",
    /c\.planStatus/.test(appjs) && /PLAN_LABELS\[c\.planStatus\]/.test(appjs) &&
      /planChip\.setAttribute\("data-state"/.test(appjs));
  check("app.js polls every 5 s", /5000/.test(appjs) && /visibilityState/.test(appjs));
  check("app.js saves with PUT /api/sesion", /"PUT", body: body/.test(appjs) || /metodo: "PUT"/.test(appjs));

  const list = await api("/api/conversaciones");
  check("GET /api/conversaciones returns 200", list.status === 200, `${list.status} ${JSON.stringify(list.datos)}`);
  check("without T3 it warns that it does not exist", list.datos.exists === false, JSON.stringify(list.datos));
  check("and returns empty lists", Array.isArray(list.datos.conversaciones) && list.datos.conversaciones.length === 0, JSON.stringify(list.datos.conversaciones));
  check("brings the (empty) project list", Array.isArray(list.datos.proyectos) && list.datos.proyectos.length === 0);

  const filtered = await api("/api/conversaciones?proyecto=p1&limite=5");
  check("accepts project and limit", filtered.status === 200, String(filtered.status));

  const tree = await api("/api/conversaciones/no-existe");
  check("a nonexistent conversation returns 404", tree.status === 404, String(tree.status));

  const badSession = await api("/api/sesion/no-es-una-sesion");
  check("an invalid session id returns 400", badSession.status === 400, String(badSession.status));

  const unknownSession = await api("/api/sesion/ses_nada000");
  check("an unknown session returns 404", unknownSession.status === 404, String(unknownSession.status));

  // PUT: destination and plan are saved in session-context.json.
  const plan = [
    { id: "t1", tarea: "Leer el PDF y extraer tablas", destination: "external:claudeAgent/claude-opus-5-5", status: "pending" },
    { id: "t2", tarea: "Redactar el resumen", destination: "auto", status: "pending" },
  ];
  const put = await api("/api/sesion/ses_prueba01", {
    metodo: "PUT",
    body: { destination: "agent:executor-qwen4", note: "prueba", plan },
  });
  check("PUT /api/sesion returns 200", put.status === 200, `${put.status} ${JSON.stringify(put.datos)}`);
  const ctxFile = path.join(dir, "session-context.json");
  check("writes session-context.json", fs.existsSync(ctxFile));
  const ctx = readJson(ctxFile);
  check("saves the destination", ctx.sessions.ses_prueba01.destination === "agent:executor-qwen4", JSON.stringify(ctx.sessions));
  check("saves the plan with its destinations", ctx.sessions.ses_prueba01.plan.length === 2 && ctx.sessions.ses_prueba01.plan[0].destination === "external:claudeAgent/claude-opus-5-5", JSON.stringify(ctx.sessions.ses_prueba01.plan));
  check("saves the note", ctx.sessions.ses_prueba01.note === "prueba");
  check("stamps the date", typeof ctx.sessions.ses_prueba01.updatedAt === "string");

  const get = await api("/api/sesion/ses_prueba01");
  check("GET /api/sesion returns 200 even without T3", get.status === 200, `${get.status} ${JSON.stringify(get.datos)}`);
  check("returns the saved context", get.datos.context?.destination === "agent:executor-qwen4", JSON.stringify(get.datos.context));
  check("without OpenCode there is no detail", get.datos.sesion === null, JSON.stringify(get.datos.sesion));

  const putBad = await api("/api/sesion/ses_prueba01", { metodo: "PUT", body: { destination: "esto-no-vale" } });
  check("an invalid destination returns 422", putBad.status === 422, String(putBad.status));
  check("and explains which format to use", (putBad.datos.problems ?? []).some((p) => /auto \| agent:/.test(p)), JSON.stringify(putBad.datos));

  const putBadPlan = await api("/api/sesion/ses_prueba01", { metodo: "PUT", body: { plan: [{ id: "t1", tarea: "", destination: "auto" }] } });
  check("a task without text is not saved", putBadPlan.status === 422, String(putBadPlan.status));

  // What was saved is not lost when saving something else (partial merge).
  const putNote = await api("/api/sesion/ses_prueba01", { metodo: "PUT", body: { note: "otra" } });
  check("a partial change keeps the destination", putNote.status === 200 && putNote.datos.context.destination === "agent:executor-qwen4", JSON.stringify(putNote.datos.context));
  check("and keeps the plan", putNote.datos.context.plan.length === 2, JSON.stringify(putNote.datos.context.plan));

  // ---- plan in .md: files, manual editing and states ------------------------------
  const putPlan = await api("/api/sesion/ses_prueba01/plan", {
    metodo: "PUT",
    body: {
      summary: "Plan de prueba",
      tasks: [
        { title: "Leer el PDF", prompt: "Lee el PDF y saca las tablas.", destination: "external:claudeAgent/claude-opus-5-5" },
        { title: "Redactar resumen", prompt: "Redacta un resumen de dos párrafos.", destination: "auto" },
      ],
    },
  });
  check("PUT /api/sesion/:id/plan returns 200", putPlan.status === 200, `${putPlan.status} ${JSON.stringify(putPlan.datos)}`);
  const planMd = putPlan.datos.plan || {};
  check("the plan starts as a draft", planMd.status === "draft", planMd.status);
  check("with two tasks", (planMd.tasks || []).length === 2, JSON.stringify(planMd.tasks));
  const planFolder = path.join(dir, "plans", "prueba01");
  const mdFiles = fs.existsSync(planFolder) ? fs.readdirSync(planFolder).filter((f) => f.endsWith(".md")) : [];
  check("writes one .md per task", mdFiles.length === 2, mdFiles.join(", "));
  check("and the plan.json manifest", fs.existsSync(path.join(planFolder, "plan.json")));
  const md1 = path.join(planFolder, mdFiles.sort()[0]);
  const mdText = fs.readFileSync(md1, "utf8");
  check("the .md carries frontmatter with id, destination and state",
    /^---\n/.test(mdText) && /^id: t1$/m.test(mdText) && /^destination: external:claudeAgent\/claude-opus-5-5$/m.test(mdText) && /^status: draft$/m.test(mdText));
  check("the .md body is the prompt", /Lee el PDF y saca las tablas\./.test(mdText));

  // Editing the .md by hand is reflected in the API (the file is the source of truth).
  fs.writeFileSync(md1, mdText.replace("Lee el PDF y saca las tablas.", "Lee el PDF, saca tablas y gráficos."), "utf8");
  const getPlan = await api("/api/sesion/ses_prueba01/plan");
  const t1 = (getPlan.datos.plan.tasks || []).find((t) => t.id === "t1");
  check("GET /api/sesion/:id/plan reads the hand-edited .md", t1 && /gráficos/.test(t1.prompt), JSON.stringify(t1));

  // Reported bug: the draft must be VISIBLE and confirmable/cancellable from the web.
  // The index (session-context.json) exposes the plan state and a partial save
  // (destino/note) does NOT delete it (lib/context.mjs keeps it).
  const getDraft = await api("/api/sesion/ses_prueba01");
  check("GET /api/sesion exposes the draft plan", getDraft.datos.plan?.status === "draft", JSON.stringify(getDraft.datos.plan?.status));
  check("the session context exposes planStatus=borrador", getDraft.datos.context?.planStatus === "draft", JSON.stringify(getDraft.datos.context));
  const putPartial = await api("/api/sesion/ses_prueba01", { metodo: "PUT", body: { note: "y otra" } });
  check("a partial save keeps the destination", putPartial.status === 200 && putPartial.datos.context?.destination === "agent:executor-qwen4", JSON.stringify(putPartial.datos.context));
  check("a partial save does NOT delete the draft from the index", putPartial.datos.context?.planStatus === "draft", JSON.stringify(putPartial.datos.context));
  const getDraftPlan = await api("/api/sesion/ses_prueba01/plan");
  check("the plan is still a draft after the partial save", getDraftPlan.datos.plan?.status === "draft", getDraftPlan.datos.plan?.status);

  // Audit: a partial save (destino/note) must not lose the index's link fields
  // with the .md files (file, order, title, watchdog stamp and retries).
  const plansModule = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  plansModule.markTask(dir, "ses_prueba01", "t1", "running", { ahora: "2026-01-01T00:00:00.000Z", retries: 1 });
  const putPartial2 = await api("/api/sesion/ses_prueba01", { metodo: "PUT", body: { note: "tras marcar" } });
  const ctxAfterPartial = readJson(ctxFile);
  const t1Index = (ctxAfterPartial.sessions.ses_prueba01.plan || []).find((t) => t.id === "t1");
  check(
    "a partial save keeps archivo/orden/título/enCursoDesde/retries in the index",
    putPartial2.status === 200 && !!t1Index && !!t1Index.file && t1Index.order === 1 &&
      t1Index.title === "Leer el PDF" && t1Index.enCursoDesde === "2026-01-01T00:00:00.000Z" &&
      t1Index.retries === 1,
    JSON.stringify(t1Index),
  );
  plansModule.markTask(dir, "ses_prueba01", "t1", "pending"); // restores the state for the rest of the tests

  // Plan states: confirm -> pending; cancel; reopen -> draft.
  const confirmed = await api("/api/sesion/ses_prueba01/plan/confirmar", { metodo: "PUT", body: {} });
  check("confirming leaves the plan confirmed", confirmed.status === 200 && confirmed.datos.plan.status === "confirmed", JSON.stringify(confirmed.datos.plan?.status));
  check("and the tasks become pending", confirmed.datos.plan.tasks.every((t) => t.status === "pending"), JSON.stringify(confirmed.datos.plan.tasks.map((t) => t.status)));
  const cancelled = await api("/api/sesion/ses_prueba01/plan/cancelar", { metodo: "PUT", body: {} });
  check("cancelling leaves the plan cancelled", cancelled.datos.plan.status === "cancelled", cancelled.datos.plan?.status);
  const reopened = await api("/api/sesion/ses_prueba01/plan/reabrir", { metodo: "PUT", body: {} });
  check("reopening goes back to draft", reopened.datos.plan.status === "draft", reopened.datos.plan?.status);

  // Per-task editing and add/remove.
  const editTask = await api("/api/sesion/ses_prueba01/tarea/t2", {
    metodo: "PUT",
    body: { title: "Redactar el resumen final", prompt: "Resume en tres bullets." },
  });
  check("PUT /api/sesion/:id/tarea/:tid updates the task",
    editTask.status === 200 && /final/.test(editTask.datos.tarea.title), JSON.stringify(editTask.datos.tarea));
  const newRule = await api("/api/sesion/ses_prueba01/plan", {
    metodo: "POST",
    body: { title: "Revisar", prompt: "Revisa el resultado." },
  });
  check("POST /api/sesion/:id/plan adds a task", newRule.status === 200 && newRule.datos.plan.tasks.length === 3, JSON.stringify(newRule.datos.plan?.tasks?.length));
  const deleted = await api("/api/sesion/ses_prueba01/tarea/t3", { metodo: "DELETE" });
  check("DELETE /api/sesion/:id/tarea/:tid deletes the task and its .md",
    deleted.status === 200 && deleted.datos.plan.tasks.length === 2, JSON.stringify(deleted.datos.plan?.tasks?.length));

  // «Quitar tarea» on the web: the button removes the row locally and «Guardar plan» sends the
  // full plan without that task to PUT /plan. The server must delete the missing one (and its .md).
  const mdT2 = (deleted.datos.plan.tasks || []).find((t) => t.id === "t2")?.file;
  const putRemove = await api("/api/sesion/ses_prueba01/plan", {
    metodo: "PUT",
    body: { tasks: [{ id: "t1", title: "Leer el PDF", prompt: "Lee el PDF, saca tablas y gráficos.", destination: "auto" }] },
  });
  check("PUT /api/sesion/:id/plan (web «Quitar tarea») deletes the missing task",
    putRemove.status === 200 && putRemove.datos.plan.tasks.length === 1 &&
      putRemove.datos.plan.tasks[0].id === "t1" && !putRemove.datos.plan.tasks.some((t) => t.id === "t2"),
    JSON.stringify(putRemove.datos.plan?.tasks?.map((t) => t.id)));
  check("and deletes its .md",
    !!mdT2 && !fs.existsSync(path.join(dir, mdT2)),
    String(mdT2));
  // t2 is restored for the rest of the suite.
  const putRestore = await api("/api/sesion/ses_prueba01/plan", {
    metodo: "PUT",
    body: {
      tasks: [
        { id: "t1", title: "Leer el PDF", prompt: "Lee el PDF, saca tablas y gráficos.", destination: "auto" },
        { title: "Redactar el resumen final", prompt: "Resume en tres bullets.", destination: "auto" },
      ],
    },
  });
  check("restoring the task creates it again", putRestore.status === 200 && putRestore.datos.plan.tasks.length === 2,
    JSON.stringify(putRestore.datos.plan?.tasks?.length));

  // The UI has the plan's controls and warnings.
  const convHtml = await (await fetch(session.url)).text();
  const appjsPlan = await (await fetch(base + "/app.js")).text();
  check("the UI has the plan's confirm/cancel/reopen",
    /id="conv-confirm-plan"/.test(convHtml) && /id="conv-cancel-plan"/.test(convHtml) && /id="conv-reopen-plan"/.test(convHtml));
  check("the UI shows the plan state", /id="conv-plan-status"/.test(convHtml));
  check("app.js renders the plan's five states",
    ["Borrador", "Confirmado", "Ejecutando", "Terminado", "Cancelado"].every((e) => appjsPlan.includes(`"${e}"`)));
  check("app.js warns that it starts on its own on confirm",
    appjsPlan.includes("El plugin arranca la sesión solo en unos segundos"));
  check("app.js shows the warning if the start fails", /conv-plan-notice/.test(appjsPlan) && /planError/.test(appjsPlan));
  check("app.js edits title, prompt, destination and plan B per task",
    /plan-row__title/.test(appjsPlan) && /plan-fila__prompt/.test(appjsPlan) &&
      /plan-fila__destino/.test(appjsPlan) && /plan-fila__respaldo/.test(appjsPlan));
  check("app.js shows the .md path", /plan-row__path/.test(appjsPlan));
  // The draft is confirmable/cancellable from the web: confirm is enabled on a draft
  // (canRunPlan only excludes it if already confirmed/running) and cancel is visible.
  check("the web confirms a draft (canRunPlan allows it)",
    /function canRunPlan\(\) \{[\s\S]*?status !== "confirmed" && status !== "running"/.test(appjsPlan) &&
      /\$\("conv-confirm-plan"\)\.disabled = !canRunPlan\(\);/.test(appjsPlan));
  check("the web offers to cancel the draft", /\$\("conv-cancel-plan"\)\.hidden = !conv\.plan\.length \|\| status === "cancelled";/.test(appjsPlan));

  // Reported bug: polling (every 5 s) re-rendered the plan and wiped the form of the
  // tasks being edited. This suite starts the server and tests the API + the app.js source
  // with regex; it does NOT run a DOM (dependency-free project, no jsdom), so it cannot
  // really render. What can be verified is that the fix's protection is present
  // in the source: the editing flag, the guard in applyPlan and the resets on save/switch.
  check("app.js marks the plan as edited when typing title or prompt",
    /function markPlanEdited\(\) \{ conv\.planEditado = true; renderPlanHeader\(\); \}/.test(appjsPlan) &&
      /markPlanEdited\(\); t\.title = title\.value;/.test(appjsPlan) &&
      /markPlanEdited\(\); t\.prompt = prompt\.value;/.test(appjsPlan));
  check("app.js separates the plan header from its rows (renderPlanHeader + renderPlan)",
    /function renderPlanHeader/.test(appjsPlan) && /function renderPlan/.test(appjsPlan));
  check("app.js: polling does not overwrite the plan being edited (guard in applyPlan)",
    /if \(conv\.planEditado\) \{\s*renderPlanHeader\(\);\s*return;\s*\}/.test(appjsPlan));
  check("app.js: with pending edits, the new task joins the local edit (protected from polling)",
    /function addTaskUI\(\) \{[\s\S]*?if \(conv\.planEditado\) \{[\s\S]*?conv\.plan\.push\([\s\S]*?markPlanEdited\(\);/.test(appjsPlan));
  check("app.js resets the local edit on save, confirm and conversation change",
    (appjsPlan.match(/conv\.planEditado = false;/g) ?? []).length >= 3);

  // Unsaved changes: the user is warned before losing them when switching conversation and the
  // plan header shows a persistent indicator while conv.planEditado is true.
  check("app.js warns before losing unsaved changes when switching conversation",
    /function convSelect\(threadId\) \{[\s\S]*?threadId !== conv\.seleccion && !canDiscardPlan\("cambias de conversación"\)\) return Promise\.resolve\(false\);[\s\S]*?conv\.seleccion = threadId;/.test(appjsPlan) &&
      /function canDiscardPlan\(reason\) \{\s*if \(!conv\.planEditado\) return true;\s*return window\.confirm\(/.test(appjsPlan));
  check("the warning says there are unsaved changes, that they will be lost and offers to cancel",
    /cambios sin guardar en el plan de tareas/.test(appjsPlan) &&
      /se perderán/.test(appjsPlan) &&
      /cancela para seguir editando/.test(appjsPlan));
  check("the plan header has the «sin guardar» indicator (hidden by default)",
    /<span class="pill" id="conv-plan-without-save" data-state="notice" hidden/.test(convHtml) &&
      /Cambios sin guardar/.test(convHtml));
  check("app.js renders the indicator only while there are unsaved edits",
    /\$\("conv-plan-without-save"\)\.hidden = !conv\.planEditado;/.test(appjsPlan));
  check("the indicator lives in renderPlanHeader (refreshed on polling and when rendering the plan)",
    /function renderPlanHeader\(\) \{[\s\S]*?\$\("conv-plan-without-save"\)\.hidden = !conv\.planEditado;/.test(appjsPlan));

  // Steps (fits in T3's narrow panel) and cancellable new tasks.
  check("the tab works in steps: conversation, what to do and the action",
    ["conv-step-list", "conv-step-actions", "conv-step-plan", "conv-step-destination", "conv-step-detail"]
      .every((id) => new RegExp(`id="${id}"`).test(convHtml)) && /function convGo\(step, action\)/.test(appjsPlan));
  {
    // Regressions of the id/class renames: the lookups built by concatenation must find their element.
    const ids = new Set([...convHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const block = (name) => (appjsPlan.match(new RegExp("var " + name + " = \\{([^}]*)\\}")) || [])[1] || "";
    const values = (name) => [...block(name).matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((v) => v.includes("-"));
    const panels = [...convHtml.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]);
    check("every tab (data-panel) maps to an existing panel id",
      panels.length >= 6 && values("PANEL_IDS").length === panels.length && values("PANEL_IDS").every((id) => ids.has(id)),
      values("PANEL_IDS").filter((id) => !ids.has(id)).join(", "));
    check("every step-3 action maps to an existing element",
      values("CONV_STEP_IDS").length === 3 && values("CONV_STEP_IDS").every((id) => ids.has(id)) && !/"conv-paso-" \+/.test(appjsPlan));
    check("the action titles and descriptions use the action ids (plan, destino, detalle)",
      /ACTION_TITLES = \{ plan: [^}]*destino: [^}]*detalle: /.test(appjsPlan) && /\n\s+destino: targetLabel\(ctx\.destination\),/.test(appjsPlan));
    check("notices and messages use the classes that styles.css defines",
      !/aviso-caja|mensaje--/.test(appjsPlan) && /"notice-box notice-box--" \+ type/.test(appjsPlan) && /"message message--"/.test(appjsPlan));
    check("task and plan states are shown in Spanish (values are English)",
      /\["pending", "pendiente"\]/.test(appjsPlan) && /\["done", "hecha"\]/.test(appjsPlan) && /\["cancelled", "cancelada"\]/.test(appjsPlan) &&
        /PLAN_LABELS = \{\s*draft: "Borrador",\s*confirmed: "Confirmado",\s*running: "Ejecutando",\s*finished: "Terminado",\s*cancelled: "Cancelado"/.test(appjsPlan));
    check("the context selector sends the canonical value (full), not the legacy one",
      /<option value="full">/.test(convHtml) && !/<option value="completo">/.test(convHtml));
  }
  check("step 2 offers plan, add task, run, destination and cost",
    ["Plan de tareas", "Añadir una tarea", "Ejecutar el plan", "Destino de la sesión", "Coste y mensajes"].every((t) => appjsPlan.includes(`title: "${t}"`)));
  check("choosing a conversation no longer jumps to step 2 by itself (no auto-selection)",
    !/convSelect\(conv\.list\[0\]\.threadId\)/.test(appjsPlan));
  check("new task in a form with «Cancelar» (leaves no empty rows)",
    /<form class="new-task" id="conv-new-task" hidden>/.test(convHtml) && /id="conv-nt-cancel"/.test(convHtml) &&
      /\$\("conv-nt-cancel"\)\.addEventListener\("click", closeNewTask\)/.test(appjsPlan) &&
      /ev\.key === "Escape"[\s\S]*?closeNewTask\(\);/.test(appjsPlan) &&
      !/conv\.plan\.push\(\{ id: "", title: "", prompt: ""/.test(appjsPlan));
  check("with no pending edits, the new task is saved immediately (POST)",
    /function addTaskUI[\s\S]*?metodo: "POST", body: task/.test(appjsPlan));
  check("«Cancelar plan» is distinguished from cancelling a task",
    />Cancelar plan</.test(convHtml) && !/id="conv-cancel-plan">Cancelar</.test(convHtml));
  check("there is «Descartar cambios» which goes back to the saved plan",
    /id="conv-discard-plan"/.test(convHtml) &&
      /function discardPlan\(\) \{\s*conv\.planEditado = false;\s*applyPlan\(conv\.detalle && conv\.detalle\.plan\);/.test(appjsPlan));
  check("«Ejecutar plan» first saves the pending edits",
    /conv\.planEditado \? savePlan\(true\) : Promise\.resolve\(true\)[\s\S]*?changePlanStateUI\("confirmar"\)/.test(appjsPlan));
  check("switching branch with the plan unsaved also warns", /canDiscardPlan\("cambias de rama"\)/.test(appjsPlan));

  delete process.env.ABLITERATED_OPTIMIZER_T3_DB;
  delete process.env.ABLITERATED_OPTIMIZER_OPENCODE_DB;
}

console.log("\n=== UI: tasks run by child session (parallel path) ===");
{
  // The parallel watchdog leaves «en_curso + childSession» per task. The plan status API must
  // expose it (so the web and the native panel can render it) and the web must show it.
  const ses = "ses_hijaweb01";
  const plansModule = await import(pathToFileURL(path.join(ROOT, "lib", "plans.mjs")).href);
  plansModule.createPlan(dir, ses, {
    tasks: [
      { title: "Refactorizar alpha", prompt: "Refactoriza src/alpha.ts." },
      { title: "Documentar beta", prompt: "Escribe docs/beta.md." },
    ],
  });
  plansModule.changePlanStatus(dir, ses, "running");
  plansModule.markTask(dir, ses, "t1", "running", { childSession: "ses_hijo_web1" });

  const getChild = await api(`/api/sesion/${ses}/plan`);
  const t1Child = (getChild.datos.plan.tasks || []).find((t) => t.id === "t1");
  const t2Child = (getChild.datos.plan.tasks || []).find((t) => t.id === "t2");
  check(
    "GET /api/sesion/:id/plan exposes childSession and viaChild per task",
    getChild.status === 200 && t1Child?.childSession === "ses_hijo_web1" && t1Child?.viaChild === true,
    JSON.stringify(t1Child),
  );
  check(
    "a task without a child has no childSession (null) and viaChild false",
    t2Child && t2Child.childSession === null && t2Child.viaChild === false,
    JSON.stringify(t2Child),
  );
  check("the plan stays in ejecutando with the child running", getChild.datos.plan.status === "running", getChild.datos.plan.status);

  // The manifest and the .md carry it (the web and the panel read all three).
  const manifest = fs.existsSync(path.join(dir, "plans", "hijaweb01", "plan.json"))
    ? readJson(path.join(dir, "plans", "hijaweb01", "plan.json"))
    : null;
  check(
    "plan.json stores childSession/viaChild",
    manifest?.tasks?.find((t) => t.id === "t1")?.childSession === "ses_hijo_web1" &&
      manifest?.tasks?.find((t) => t.id === "t1")?.viaChild === true,
    JSON.stringify(manifest?.tasks),
  );
  const childMd = t1Child?.file ? fs.readFileSync(path.join(dir, t1Child.file), "utf8") : "";
  check("the task's .md carries childSession/viaChild", /^childSession: ses_hijo_web1$/m.test(childMd) && /^viaChild: true$/m.test(childMd), childMd.slice(0, 300));

  // GET /api/sesion/:id (session state) also returns it: it is the one the web uses.
  const getSession = await api(`/api/sesion/${ses}`);
  const t1Session = (getSession.datos.plan?.tasks || []).find((t) => t.id === "t1");
  check("GET /api/sesion/:id also exposes childSession", t1Session?.childSession === "ses_hijo_web1", JSON.stringify(t1Session));

  // When finished, who did it is kept (trace) and the API keeps showing it.
  plansModule.markTask(dir, ses, "t1", "done");
  const getDone = await api(`/api/sesion/${ses}/plan`);
  const t1Final = (getDone.datos.plan.tasks || []).find((t) => t.id === "t1");
  check(
    "done keeps the child session that ran it",
    t1Final?.status === "done" && t1Final?.childSession === "ses_hijo_web1" && t1Final?.viaChild === true,
    JSON.stringify(t1Final),
  );

  // And the web renders it: a label per task with the short id of the child session.
  const childAppjs = await (await fetch(base + "/app.js")).text();
  check("app.js stores childSession/viaChild when applying the plan",
    /childSession: t\.childSession \|\| ""/.test(childAppjs) && /viaChild: t\.viaChild === true/.test(childAppjs));
  check("app.js renders «Ejecutando por sesión hija» with the short id",
    /plan-row__child/.test(childAppjs) &&
      /"Ejecutando por sesión hija " \+ shortSession\(t\.childSession\)/.test(childAppjs) &&
      /function shortSession\(sessionId\)/.test(childAppjs));
  check("app.js warns not to delegate the running task by hand",
    /No delegues esta tarea a mano/.test(childAppjs));
  const childCss = await (await fetch(base + "/styles.css")).text();
  check("styles.css has the child session line style", /\.plan-row__child\s*\{/.test(childCss));
}

console.log("\n=== UI: sorted conversation list (draft first) ===");
{
  // Synthetic T3 with three threads: two with a draft plan (one older than the other) and
  // one with a more recent confirmed plan. The API must mark planPendiente and sort
  // the drafts first (by date desc) and then the rest (by date desc).
  const { DatabaseSync } = await import("node:sqlite");
  const t3db = path.join(dir, "listado-t3.sqlite");
  const db = new DatabaseSync(t3db);
  db.exec(`
    create table projection_projects (project_id text primary key, title text, workspace_root text, updated_at text, deleted_at text);
    create table orchestration_v2_projection_threads (
      thread_id text primary key, project_id text not null, title text not null, default_provider text not null,
      active_provider_thread_id text, created_at text not null, updated_at text not null, archived_at text,
      deleted_at text, payload_json text not null, provider_instance_id text
    );
  `);
  db.prepare("insert into projection_projects values (?,?,?,?,?)")
    .run("p1", "Proyecto Uno", "C:/p1", "2026-01-02T00:00:00.000Z", null);
  const insertRow = db.prepare(
    "insert into orchestration_v2_projection_threads values (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const thread = (id, title, updatedAt, sessionId) =>
    insertRow.run(id, "p1", title, "opencode", sessionId, "2026-01-01T00:00:00.000Z", updatedAt, null, null,
      JSON.stringify({ modelSelection: { model: "refuseless/x" }, lineage: { parentThreadId: null } }), "opencode");
  thread("hilo-borrador-viejo", "Borrador viejo", "2026-01-01T00:00:00.000Z", "ses_prueba01");
  thread("hilo-confirmado-nuevo", "Confirmado nuevo", "2026-03-01T00:00:00.000Z", "ses_otro0001");
  thread("hilo-borrador-medio", "Borrador medium", "2026-02-01T00:00:00.000Z", "ses_tercero01");
  thread("hilo-cancelado-nuevo", "Cancelado nuevo", "2026-04-01T00:00:00.000Z", "ses_cuarto01");
  thread("hilo-terminado-viejo", "Terminado viejo", "2025-12-01T00:00:00.000Z", "ses_quinto01");
  db.close();

  // Plans: ses_prueba01 already has a draft from the previous block. The others are created,
  // one is confirmed and two are closed (cancelado and terminado): those two end up last
  // and are marked with isPlanClosed so that the UI hides them by default.
  for (const ses of ["ses_otro0001", "ses_tercero01", "ses_cuarto01", "ses_quinto01"]) {
    await api(`/api/sesion/${ses}/plan`, {
      metodo: "PUT",
      body: { summary: "Plan de prueba", tasks: [{ title: "Tarea", prompt: "Haz algo." }] },
    });
  }
  await api("/api/sesion/ses_otro0001/plan/confirmar", { metodo: "PUT", body: {} });
  await api("/api/sesion/ses_cuarto01/plan/estado", { metodo: "PUT", body: { status: "cancelled" } });
  await api("/api/sesion/ses_quinto01/plan/estado", { metodo: "PUT", body: { status: "finished" } });

  process.env.ABLITERATED_OPTIMIZER_T3_DB = t3db;
  const r = await api("/api/conversaciones?limite=80");
  delete process.env.ABLITERATED_OPTIMIZER_T3_DB;

  const convs = r.datos.conversaciones || [];
  check("the API returns the five conversations", r.status === 200 && convs.length === 5, JSON.stringify(convs.map((c) => c.threadId)));
  const byId = Object.fromEntries(convs.map((c) => [c.threadId, c]));
  check("marks planPendiente on draft plans",
    byId["hilo-borrador-viejo"]?.planPendiente === true && byId["hilo-borrador-medio"]?.planPendiente === true &&
      byId["hilo-borrador-medio"]?.planStatus === "draft",
    JSON.stringify(convs.map((c) => [c.threadId, c.planPendiente, c.planStatus])));
  check("does not mark planPendiente on a confirmed plan",
    byId["hilo-confirmado-nuevo"]?.planPendiente === false && byId["hilo-confirmado-nuevo"]?.planStatus === "confirmed",
    JSON.stringify(byId["hilo-confirmado-nuevo"]));
  check("marks planCerrado on finished and cancelled plans (and not on open ones)",
    byId["hilo-cancelado-nuevo"]?.planCerrado === true && byId["hilo-terminado-viejo"]?.planCerrado === true &&
      byId["hilo-confirmado-nuevo"]?.planCerrado === false && byId["hilo-borrador-medio"]?.planCerrado === false,
    JSON.stringify(convs.map((c) => [c.threadId, c.planStatus, c.planCerrado])));
  check("order: drafts first, then open and closed last; within each group date desc",
    JSON.stringify(convs.map((c) => c.threadId)) ===
      JSON.stringify([
        "hilo-borrador-medio", "hilo-borrador-viejo", "hilo-confirmado-nuevo",
        "hilo-cancelado-nuevo", "hilo-terminado-viejo",
      ]),
    JSON.stringify(convs.map((c) => c.threadId)));
}

console.log("\n=== UI: Settings — unsaved changes ===");
{
  // Analogous to the plan indicator: the Settings header carries a «Cambios sin
  // guardar» pill while the form differs from the loaded state, and leaving the tab or
  // closing the web with pending changes asks before losing them.
  const settingsHtml = await (await fetch(session.url)).text();
  const settingsAppjs = await (await fetch(base + "/app.js")).text();

  // Persistent indicator in the Settings header (same pattern as conv-plan-without-save).
  check("the Settings header has the «sin guardar» indicator (hidden by default)",
    /<span class="pill" id="settings-without-save" data-state="notice" hidden/.test(settingsHtml) &&
      /Cambios sin guardar/.test(settingsHtml));
  check("the indicator lives in the Settings form header",
    /<h2>Ajustes del plugin\s*<span class="pill" id="settings-without-save"/.test(settingsHtml));

  // Dirty detection: the form is compared, key by key, with the loaded state.
  check("app.js detects dirtiness by comparing the form with the loaded state",
    /function settingsDirty\(\) \{[\s\S]*?originalSettings[\s\S]*?readSettingsForm\(\)/.test(settingsAppjs) &&
      /originalSettings = JSON\.parse\(JSON\.stringify\(a\)\);/.test(settingsAppjs));
  check("the comparison uses the form's default values and sorts the lists",
    /function normalizeForCompare\(a\) \{[\s\S]*?enabled: a\.enabled !== false[\s\S]*?parallelPlan: a\.parallelPlan !== false[\s\S]*?allowed: \(a\.allowed \|\| \[\]\)\.slice\(\)\.sort\(\)/.test(settingsAppjs));

  // The indicator appears when dirtied and hides on save or undo (renderSettings repaints).
  check("app.js renders the indicator according to settingsDirty()",
    /function renderUnsavedSettings\(\) \{\s*\$\("settings-without-save"\)\.hidden = !settingsDirty\(\);\s*\}/.test(settingsAppjs));
  check("the indicator refreshes on typing, changing or pressing something in the form",
    /\["input", "change", "click"\]\.forEach\(function \(ev\) \{\s*\$\("form-settings"\)\.addEventListener\(ev, renderUnsavedSettings\);\s*\}\);/.test(settingsAppjs));
  check("renderSettings repaints the indicator (save and undo hide it)",
    /function renderSettings\(\) \{[\s\S]*?originalSettings = JSON\.parse\(JSON\.stringify\(a\)\);\s*renderUnsavedSettings\(\);\s*\}/.test(settingsAppjs));
  check("save and undo go through renderSettings (clean indicator after the operation)",
    /if \(status\) status\.settings = r\.settings;\s*renderSettings\(\);/.test(settingsAppjs) &&
      /if \(originalSettings\) \{\s*renderSettings\(\);/.test(settingsAppjs));

  // Leave warning: switching tab asks with confirm; closing the web, with beforeunload.
  check("leaving Settings with unsaved changes warns before losing them",
    /function canLeaveSettings\(reason\) \{\s*if \(!settingsDirty\(\)\) return true;\s*return window\.confirm\(/.test(settingsAppjs) &&
      /var leavingSettings = activePanelName\(\) === "ajustes" && itemName !== "ajustes";\s*if \(leavingSettings && !canLeaveSettings\("cambias de pestaña"\)\) return;/.test(settingsAppjs));
  check("accepting the warning when switching tab discards the local edit (back to the saved state)",
    /if \(leavingSettings && originalSettings\) renderSettings\(\);/.test(settingsAppjs));
  check("the Settings warning says there are unsaved changes, that they will be lost and offers to cancel",
    /Tienes cambios sin guardar en Ajustes/.test(settingsAppjs) &&
      /se perderán/.test(settingsAppjs) &&
      /cancela para seguir editando/.test(settingsAppjs));
  check("closing the page with dirty Settings triggers the browser warning (beforeunload)",
    /window\.addEventListener\("beforeunload", function \(e\) \{\s*if \(!settingsDirty\(\)\) return;\s*e\.preventDefault\(\);\s*e\.returnValue = "";\s*\}\);/.test(settingsAppjs));
  check("a state reload does not overwrite Settings being edited",
    /if \(settingsDirty\(\)\) renderUnsavedSettings\(\);\s*else renderSettings\(\);/.test(settingsAppjs));
}

console.log("\n=== UI: catalog with agent/ and agents/ ===");
{
  // OpenCode supports `agent/` (singular) and `agents/` (plural). The UI catalog must read
  // both, without duplicating if both exist, and with `agents/` winning in that case.
  const variant = (subs) => {
    const d = tmpDir("ui-agentdirs");
    fs.writeFileSync(
      path.join(d, "opencode.json"),
      JSON.stringify({ provider: { refuseless: { models: { "glm-5.3-abliterated": {} } } } }),
    );
    for (const sub of subs) {
      fs.mkdirSync(path.join(d, sub), { recursive: true });
      const model = sub === "agents" ? "refuseless/qwen4-35b" : "refuseless/qwen4-35b-abliterated";
      fs.writeFileSync(
        path.join(d, sub, "executor-qwen4.md"),
        `---\ndescription: x\nmode: subagent\nmodel: ${model}\n---\n\nCuerpo.\n`,
      );
    }
    return d;
  };

  const openServer = async (d) => start({ dir: d, port: 0, idleMin: 0, raizUi: path.join(ROOT, "ui") });
  // Note: `sesion.cerrar()` kills the process (process.exit); here only the server is closed.
  const closeServer = (s) => {
    try {
      s.servidor.closeAllConnections?.();
    } catch {}
    try {
      s.servidor.close();
    } catch {}
  };
  const agentsOf = async (s) => {
    const r = await fetch(s.urlBase + "/api/estado", { headers: { "X-Token": s.token } });
    const data = await r.json();
    return data.catalog?.agentes ?? [];
  };

  const s1 = await openServer(variant(["agent"]));
  const agents1 = await agentsOf(s1);
  closeServer(s1);
  check(
    "with only agent/ the catalog includes the agent",
    agents1.some((a) => a.nombre === "executor-qwen4" && a.model === "refuseless/qwen4-35b-abliterated"),
    JSON.stringify(agents1),
  );

  const s2 = await openServer(variant(["agents"]));
  const agents2 = await agentsOf(s2);
  closeServer(s2);
  check(
    "with only agents/ the catalog includes the agent",
    agents2.some((a) => a.nombre === "executor-qwen4" && a.model === "refuseless/qwen4-35b"),
    JSON.stringify(agents2),
  );

  const s3 = await openServer(variant(["agent", "agents"]));
  const agents3 = await agentsOf(s3);
  closeServer(s3);
  const duplicates = agents3.filter((a) => a.nombre === "executor-qwen4");
  check("with both folders the agent appears only once", duplicates.length === 1, JSON.stringify(agents3));
  check(
    "with both folders agents/ wins (a single entry, its own)",
    duplicates[0]?.model === "refuseless/qwen4-35b",
    JSON.stringify(duplicates),
  );
}

console.log("\n=== UI: remote shutdown (POST /api/apagar) ===");
{
  // The plugin requests this shutdown in its plugin-unload cleanup (graceful shutdown of
  // OpenCode). exitOnClose:false so as not to kill the suite's process: it just stops listening.
  const dA = createConfig();
  const sA = await start({ dir: dA, port: 0, idleMin: 0, raizUi: path.join(ROOT, "ui"), exitOnClose: false });
  const noTokenRes = await fetch(sA.urlBase + "/api/apagar", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  check("POST /api/apagar without token responds 401", noTokenRes.status === 401, String(noTokenRes.status));
  const shutdownRes = await fetch(sA.urlBase + "/api/apagar", {
    method: "POST",
    headers: { "X-Token": sA.token, "content-type": "application/json" },
    body: "{}",
  });
  let shutdownData = null;
  try {
    shutdownData = await shutdownRes.json();
  } catch {}
  check(
    "POST /api/apagar with token responds 200 {ok:true}",
    shutdownRes.status === 200 && shutdownData?.ok === true,
    `${shutdownRes.status} ${JSON.stringify(shutdownData)}`,
  );
  let dropped = false;
  try {
    await fetch(sA.urlBase + "/api/estado", { headers: { "X-Token": sA.token } });
  } catch {
    dropped = true;
  }
  check("after /api/apagar the server stops listening", dropped);
}

console.log("\n=== UI: --vigilar-padre launcher (reverse watchdog) ===");
{
  const { spawn } = await import("node:child_process");
  const launcher = path.join(ROOT, "delegations-ui.mjs");
  const localFreePort = async () => {
    const srv = http.createServer();
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const p = srv.address().port;
    await new Promise((resolve) => srv.close(resolve));
    return p;
  };

  // a) The owning OpenCode server is DEAD: the launcher must shut itself down
  //    (short margin with the test variable: ~5 s polling + 1.5 s margin).
  const dL = createConfig();
  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await new Promise((resolve) => deadChild.on("exit", resolve));
  fs.writeFileSync(
    path.join(dL, "delegations-ui-parent.json"),
    JSON.stringify({ pid: deadChild.pid, ts: Date.now() }),
  );
  const pL = await localFreePort();
  const proc = spawn(
    process.execPath,
    [launcher, "--vigilar-padre", "--no-open", "--port", String(pL), "--dir", dL],
    { stdio: "ignore", env: { ...process.env, ABLITERATED_OPTIMIZER_WATCHDOG_MARGIN_MS: "1500" } },
  );
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => resolve("timeout"), 30000);
    proc.on("exit", (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  check("with the parent dead, the launcher shuts the interface down by itself", code === 0, String(code));

  // b) The owning server is ALIVE (this test process): the launcher survives
  //    longer than a full polling cycle and the port responds.
  const dB = createConfig();
  fs.writeFileSync(
    path.join(dB, "delegations-ui-parent.json"),
    JSON.stringify({ pid: process.pid, ts: Date.now() }),
  );
  const pB = await localFreePort();
  const proc2 = spawn(
    process.execPath,
    [launcher, "--vigilar-padre", "--no-open", "--port", String(pB), "--dir", dB],
    { stdio: "ignore", env: { ...process.env, ABLITERATED_OPTIMIZER_WATCHDOG_MARGIN_MS: "1500" } },
  );
  // Wait until it is listening (up to ~5 s).
  let listening = false;
  for (let i = 0; i < 20 && !listening; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      await fetch(`http://127.0.0.1:${pB}/api/estado`); // 401 also proves it is listening
      listening = true;
    } catch {}
  }
  await new Promise((r) => setTimeout(r, 7000)); // > one polling cycle + margin
  const stillAlive = proc2.exitCode === null && proc2.signalCode === null;
  check("with the parent alive, the launcher does not shut down", listening && stillAlive, `escuchando=${listening} vivo=${stillAlive}`);
  try {
    proc2.kill();
  } catch {}
}

// ---- hot static files: editing ui/public is served instantly ---------------------
// The server caches in memory; with the signature (mtime + size) the cache invalidates itself,
// so a change in app.js/styles.css shows up without restarting (development mode).
{
  const probe = path.join(os.tmpdir(), `ui-caliente-${process.pid}`);
  fs.mkdirSync(path.join(probe, "public"), { recursive: true });
  for (const f of ["index.html", "app.js", "styles.css"]) {
    fs.writeFileSync(path.join(probe, "public", f), `${f}:version-1`);
  }
  const hot = await start({
    dir: createConfig(),
    port: 0,
    idleMin: 0,
    noOpen: true,
    noToken: true,
    raizUi: probe,
  });
  const base2 = hot.urlBase;
  const before = await (await fetch(base2 + "/app.js")).text();
  fs.writeFileSync(path.join(probe, "public", "app.js"), "app.js:version-2");
  const later = await (await fetch(base2 + "/app.js")).text();
  check("static files are invalidated by mtime (without restarting the server)", before === "app.js:version-1" && later === "app.js:version-2", `${before} -> ${later}`);
  hot.cerrar();
  fs.rmSync(probe, { recursive: true, force: true });
}

console.log("\n=== UI: final file integrity ===");
{
  const doc = readJson(file);
  check("version 1", doc.version === 1);
  check("all rules have a unique id", new Set(doc.rules.map((r) => r.id)).size === doc.rules.length);
  check("all have model, type and destination", doc.rules.every((r) => r.model && r.type && r.destination));
  check("no .tmp-* temporaries remain", fs.readdirSync(dir).filter((f) => f.includes(".tmp-")).length === 0);
  check(".bak-* backups were created", fs.readdirSync(dir).some((f) => f.includes(".bak-")));
}

session.cerrar();

console.log(`\n${testCount - failures}/${testCount} tests passed`);
if (failures) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
console.log("all OK");
