// lib/setup.mjs — initial setup in the terminal: OpenCode provider and its API key.
//
// install.mjs runs it when there is a terminal and no key yet. The native T3 panel and the web
// interface have their own version with the same two steps.

import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { L } from "./delegations-core.mjs";

/** OpenCode providers this package is prepared for. */
export const SETUP_PROVIDERS = [{ id: "refuseless", name: "Refuseless" }];
const KEY_ATTEMPTS = 3;

/** Asks one line. With `secret` what is typed is not shown. null if the input is closed (Ctrl+D, Ctrl+C). */
export async function askLine(question, { secret = false, input = process.stdin, output = process.stdout } = {}) {
  output.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input, output: secret ? silent : output, terminal: secret || undefined });
  try {
    return await new Promise((resolve) => {
      rl.once("close", () => resolve(null));
      rl.once("SIGINT", () => rl.close());
      rl.once("line", resolve);
    });
  } finally {
    rl.close();
    if (secret) output.write("\n");
  }
}

/**
 * Asks for the provider and its key. `verify(key)` is verifyApiKey; `save(key)` stores it.
 * Returns {provider, saved}. Without a key (Enter) the setup is left for later.
 */
export async function initialSetup({ verify, save, ask = askLine, log = console.log, providers = SETUP_PROVIDERS }) {
  log(L("\n=== Initial setup ===", "\n=== Configuración inicial ==="));
  log(L("  OpenCode provider:", "  Proveedor de OpenCode:"));
  providers.forEach((p, i) => log(`    ${i + 1}) ${p.name}`));
  let provider = null;
  while (!provider) {
    const answer = await ask(L("  Choose one [1]: ", "  Elige uno [1]: "));
    if (answer === null) return { provider: null, saved: false };
    const wanted = answer.trim().toLowerCase() || "1";
    provider = providers.find((p, i) => [String(i + 1), p.id, p.name.toLowerCase()].includes(wanted)) ?? null;
    if (!provider) log(L("  That is not on the list.", "  Eso no está en la lista."));
  }
  for (let attempt = 1; attempt <= KEY_ATTEMPTS; attempt++) {
    const key = (
      (await ask(L(`  ${provider.name} API key (it is not shown; Enter to do it later): `, `  Clave de la API de ${provider.name} (no se muestra; Intro para dejarlo para luego): `), {
        secret: true,
      })) ?? ""
    ).trim();
    if (!key) break;
    const result = await verify(key);
    if (!result.rejected) return { provider: provider.id, saved: await save(key) };
    log(`  ${result.error}`);
  }
  log(
    L(
      "  Without a key the models will not work. You can enter it later in Delegations, or with: node install.mjs --set-key YOUR_KEY",
      "  Sin clave los modelos no funcionarán. Puedes ponerla luego en Delegaciones, o con: node install.mjs --set-key TU_CLAVE",
    ),
  );
  return { provider: provider.id, saved: false };
}
