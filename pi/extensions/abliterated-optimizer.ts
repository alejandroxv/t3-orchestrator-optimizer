import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

// t3-orchestrator-optimizer (Pi) — twin of the OpenCode plugin.
//
// If the MAIN session uses a Refuseless model with a configured rule/pair or with the marker
// ("abliterated" by default), it blocks its work tools and forces it to delegate the
// real work through the `subagent` tool:
//
//   - type "agent"  -> to the indicated subagent (or to the default subagent)
//   - type "model"  -> to a subagent that runs with the target model
//   - type "external" -> there is no `delegate_task` in Pi: falls back to the local `fallback`
//
// Subagents are never blocked: the Pi subagent is launched in another `pi` process with
// PI_ABLITERATED_OPTIMIZER_SUBAGENT=1 and this extension disables itself in that process (see below).
//
// Settings (same folder as the extension, i.e. Pi's agent folder):
//   abliterated-optimizer.json  -> { enabled, proveedor, marca, pares, subagenteDefecto,
//                                 permitidas, respetarAgentes }
//   delegations.json         -> per-model rules (same format as in OpenCode; it is
//                                managed by delegations.mjs / the UI)
//
// TODO(api) Per-conversation destination selector: NOT implemented in Pi.
//   OpenCode's selector (`preguntarDestino` + destinations.json) depends on the model being able to
//   ask the user from a block. Pi's contract (pi-coding-agent 1.10.0) exposes no
//   question tool equivalent to `question`/`ask_question`: `tool_call` can only
//   return `{ block, reason, terminate }`, so the block message can ask the
//   question but there is no way to receive the answer or remember it per session. Until
//   the API offers a question channel (or a user-message hook), the selector stays
//   limited to OpenCode and Pi keeps using only rules + pairs + marker.
//
// Both files are re-read automatically when they change (mtime). If delegations.json does not exist or is
// corrupt, this extension behaves exactly like the version without rules
// (pairs + marker). Priority: exact per-model rule (case-insensitive) > pairs > marker.
//
// Host contract (pi-coding-agent 1.10.0, dist/core/extensions/types.d.ts):
//   - `pi.on("before_agent_start", (event, ctx) => ({ systemPrompt }))`; the event carries a
//     read-only `systemPrompt` and the result can replace it.
//   - `pi.on("tool_call", (event, ctx) => ToolCallEventResult)`; `event` is
//     `{ toolName, input, toolCallId }`, `input` is MUTABLE and the hook returns
//     `{ block?: boolean, reason?: string, terminate?: boolean }`. Arguments are changed by
//     mutating `event.input` in place (it is not revalidated afterwards).
//   - `ctx.model` is `{ provider, id, ... }` (Model<any> | undefined).
//   - Pi's subagent tool is called `subagent` and its schema (pi/extensions/subagent/
//     index.ts, SubagentParams) is { agent, task, tasks, chain, agentScope,
//     confirmProjectAgents, cwd }: it does NOT accept `model` per call. The child's model comes from
//     the subagent .md's `agent.model` or, failing that, from the parent's model
//     (`dispatchDefaults.model`).
//
// Debugging: set PI_ABLITERATED_OPTIMIZER_DEBUG=<file path> and decisions will be logged.

type RuleType = "agent" | "model" | "external";

interface RawConfig {
	enabled?: boolean;
	proveedor?: string;
	provider?: string;
	marca?: string;
	mark?: string;
	pares?: Record<string, string>;
	pairs?: Record<string, string>;
	/** Built-in pairs: used when the file does not define `pares`. */
	paresPorDefecto?: Record<string, string>;
	defaultPairs?: Record<string, string>;
	subagenteDefecto?: string;
	defaultSubagent?: string;
	permitidas?: string[];
	allowed?: string[];
	respetarAgentes?: string[];
	respectedAgents?: string[];
}

interface NormalizedConfig {
	enabled: boolean;
	provider: string;
	mark: string;
	pairs: Map<string, string>;
	defaultSubagent: string;
	allowed: Set<string>;
	/** Agents that are not overwritten on rewrite (reviewer, general-fast, ...). */
	respectedAgents: Set<string>;
}

/** Already-normalized delegations.json rule. */
interface Rule {
	id: string;
	/** Lowercase: "provider/model" or the bare model id. */
	model: string;
	type: RuleType;
	destination: string;
	enabled: boolean;
	context: "brief" | "full";
	fallback: string;
}

/** Final resolution: how this session must delegate. */
interface Delegation {
	type: RuleType;
	destination: string;
	/** Local subagent that is forced, or null if none applies. */
	subagent: string | null;
	/**
	 * `brief` / `completo` of the rule. Kept so the format matches
	 * OpenCode, but unused in Pi: there is no real external delegation here, so the
	 * local subagent always receives the full task.
	 */
	context: "brief" | "full";
	fallback: string;
	modelID: string;
	ruleId: string;
	/** true if it comes from a rule (always forced); false for pairs/marker. */
	forced: boolean;
}

const DEFAULT_PAIRS: Record<string, string> = {
	"deepseek-v4.1-flash-1017-abliterated": "executor-deepseek",
	"deepseek-v4.1-flash-abliterated-fast": "executor-deepseek",
	"qwen4-35b-abliterated": "executor-qwen4",
	"kimi-k3.1-pro-abliterated": "executor-kimi",
};

const DEFAULT_ALLOWED = ["subagent", "task", "todowrite", "todoread", "todo", "question", "ask_question"];

const RULE_TYPES = new Set<RuleType>(["agent", "model", "external"]);

// Name of Pi's per-project config folder (CONFIG_DIR_NAME).
const PI_CONFIG_DIR_NAME = ".pi";

const DEBUG = process.env.PI_ABLITERATED_OPTIMIZER_DEBUG;
function log(tag: string, value: unknown): void {
	if (!DEBUG) return;
	try {
		fs.appendFileSync(DEBUG, `${new Date().toISOString()} ${tag} ${JSON.stringify(value).slice(0, 1500)}\n`);
	} catch {
		// Debugging must never break the extension.
	}
}

function normalizeConfig(raw: RawConfig): NormalizedConfig {
	const pares = new Map<string, string>();
	// Single source of truth: `pares`; if missing, `paresPorDefecto`; if that is missing too, DEFAULT_PAIRS.
	const sourcePairs =
		[raw.pairs, raw["pares"], raw.defaultPairs, raw["paresPorDefecto"]].find(
			(p): p is Record<string, string> => !!p && typeof p === "object" && !Array.isArray(p),
		) ?? DEFAULT_PAIRS;
	for (const [k, v] of Object.entries(sourcePairs)) {
		if (typeof v === "string" && v.trim()) {
			pares.set(k.toLowerCase(), v.trim());
		}
	}

	const rawAllowed = Array.isArray(raw.allowed) ? raw.allowed : Array.isArray(raw["permitidas"]) ? raw["permitidas"] : DEFAULT_ALLOWED;
	const permitidas = new Set(
		rawAllowed.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase()),
	);

	const rawRespect = Array.isArray(raw.respectedAgents)
		? raw.respectedAgents
		: Array.isArray(raw["respetarAgentes"])
			? raw["respetarAgentes"]
			: [];
	const respetarAgentes = new Set(
		rawRespect.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase()).filter(Boolean),
	);

	return {
		enabled: raw.enabled !== false,
		provider: String(raw.provider ?? raw["proveedor"] ?? "refuseless").trim().toLowerCase(),
		mark: String(raw.mark ?? raw["marca"] ?? "abliterated").trim().toLowerCase(),
		pairs: pares,
		defaultSubagent: String(raw.defaultSubagent ?? raw["subagenteDefecto"] ?? "executor").trim() || "executor",
		allowed: permitidas,
		respectedAgents: respetarAgentes,
	};
}

const DEFAULTS = normalizeConfig({});

/**
 * Config folder: the parent folder of `extensions/`, same as in OpenCode
 * (`dirname(dirname(extension))`). When installed in ~/.pi/agent/extensions/... it is the
 * agent folder itself; if `import.meta.url` were unavailable, `getAgentDir()` is used.
 */
function configDir(): string {
	try {
		const url = import.meta.url;
		if (typeof url === "string" && url.startsWith("file:")) {
			return path.dirname(path.dirname(fileURLToPath(url)));
		}
	} catch {
		// No usable import.meta: fall back to the agent folder.
	}
	return getAgentDir();
}

const CONFIG_DIR = configDir();
const SETTINGS_PATH = path.join(getAgentDir(), "abliterated-optimizer.json");
const RULES_PATH = path.join(CONFIG_DIR, "delegations.json");

let cache: { mtime: number; cfg: NormalizedConfig } = { mtime: -1, cfg: DEFAULTS };

function getConfig(): NormalizedConfig {
	let mtime = 0;
	try {
		mtime = fs.statSync(SETTINGS_PATH).mtimeMs;
	} catch {
		return DEFAULTS;
	}
	if (mtime === cache.mtime) return cache.cfg;
	try {
		const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")) as RawConfig;
		const cfg = normalizeConfig(raw);
		cache = { mtime, cfg };
		log("ajustes", { ...cfg, pairs: Object.fromEntries(cfg.pairs), respectedAgents: [...cfg.respectedAgents] });
	} catch (e) {
		// Keep last valid configuration if the file is temporarily invalid while being edited.
		log("ajustes.error", String(e));
		cache.mtime = mtime;
	}
	return cache.cfg;
}

// ------------------------------------------------------------------ rules

function normalizeRule(r: unknown): Rule | null {
	if (!r || typeof r !== "object" || Array.isArray(r)) return null;
	const obj = r as Record<string, unknown>;
	const model = String(obj.model ?? obj["model"] ?? "").trim().toLowerCase();
	const rawType = String(obj.type ?? obj["tipo"] ?? "").trim().toLowerCase();
	// Canonical types (English) with the legacy Spanish ones as aliases.
	const type = (rawType === "agente" ? "agent" : rawType === "modelo" ? "model" : rawType === "externo" ? "external" : rawType) as RuleType;
	const destination = String(obj.destination ?? obj["destino"] ?? "").trim();
	if (!model || !destination || !RULE_TYPES.has(type)) return null;
	const context = obj.context ?? obj["contexto"];
	return {
		id: String(obj.id ?? ""),
		model,
		type,
		destination,
		enabled: (obj.enabled ?? obj["habilitada"]) !== false,
		context: context === "full" || context === "completo" ? "full" : "brief",
		fallback: typeof (obj.fallback ?? obj["respaldo"]) === "string" ? String(obj.fallback ?? obj["respaldo"]).trim() : "",
	};
}

let rulesCache: { mtime: number; rules: Rule[] } = { mtime: -1, rules: [] };

/**
 * Rules from delegations.json, cached by mtime. If the file does not exist an empty
 * list is returned (classic behavior); if it is corrupt the last valid list is kept
 * so behavior does not change halfway through an edit.
 */
function getRules(): Rule[] {
	let mtime = 0;
	try {
		mtime = fs.statSync(RULES_PATH).mtimeMs;
	} catch {
		rulesCache = { mtime: -1, rules: [] };
		return rulesCache.rules;
	}
	if (mtime === rulesCache.mtime) return rulesCache.rules;
	try {
		const raw = JSON.parse(fs.readFileSync(RULES_PATH, "utf8")) as { rules?: unknown };
		const list = Array.isArray(raw?.rules) ? raw.rules : [];
		const normalized = list.map(normalizeRule).filter((r): r is Rule => r !== null);
		rulesCache = { mtime, rules: normalized };
		log("reglas", { total: normalized.length, ids: normalized.map((r) => r.id) });
	} catch (e) {
		// Corrupt or unreadable file: carry on as if there were no rules (pairs + marker).
		log("reglas.error", String(e));
		rulesCache.mtime = mtime;
	}
	return rulesCache.rules;
}

/** Exact rule for the session's model: compares "provider/model" and the bare id. */
function ruleFor(info: { providerID: string; modelID: string }, list: Rule[]): Rule | null {
	const full = `${info.providerID}/${info.modelID}`.toLowerCase();
	const bare = info.modelID.toLowerCase();
	for (const r of list) {
		if (!r.enabled) continue;
		if (r.model === full || r.model === bare) return r;
	}
	return null;
}

/** Resolves how this session must delegate, or null if nothing needs to be forced. */
function resolveDelegation(ctx: ExtensionContext, cfg: NormalizedConfig, list: Rule[]): Delegation | null {
	if (!cfg.enabled || !ctx.model) return null;
	const info = {
		providerID: String(ctx.model.provider ?? ""),
		modelID: String(ctx.model.id ?? ""),
	};

	// 1) Exact per-model rule (beats pairs and marker).
	const rule = ruleFor(info, list);
	if (rule) {
		return {
			type: rule.type,
			destination: rule.destination,
			subagent: rule.type === "agent" ? rule.destination : null,
			context: rule.context,
			fallback: rule.fallback,
			modelID: info.modelID,
			ruleId: rule.id,
			forced: true,
		};
	}

	// 2) From here on, only models of the configured provider (classic behavior).
	if (cfg.provider && info.providerID && info.providerID.toLowerCase() !== cfg.provider) return null;
	const modelIdLower = info.modelID.toLowerCase();

	// 3) Explicit pairs.
	const paired = cfg.pairs.get(modelIdLower);
	if (paired) {
		return {
			type: "agent",
			destination: paired,
			subagent: paired,
			context: "full",
			fallback: "",
			modelID: info.modelID,
			ruleId: "",
			forced: false,
		};
	}

	// 4) Marker in the model id.
	if (cfg.mark && modelIdLower.includes(cfg.mark)) {
		return {
			type: "agent",
			destination: cfg.defaultSubagent,
			subagent: cfg.defaultSubagent,
			context: "full",
			fallback: "",
			modelID: info.modelID,
			ruleId: "",
			forced: false,
		};
	}
	return null;
}

// ------------------------------------------------------------------ Pi agents

/** Project agents folder: the nearest `.pi/agents` walking up from `cwd`. */
function findProjectAgentsFolder(cwd: string): string | null {
	let current = path.resolve(cwd || ".");
	for (;;) {
		const candidate = path.join(current, PI_CONFIG_DIR_NAME, "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Does not exist here: keep walking up.
		}
		const parentDir = path.dirname(current);
		if (parentDir === current) return null;
		current = parentDir;
	}
}

/** Minimal frontmatter extract: only top-level `name` and `model`. */
function readFrontmatter(text: string): { name: string; model: string } {
	const data = { name: "", model: "" };
	const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!m) return data;
	for (const line of m[1].split(/\r?\n/)) {
		const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
		if (!kv) continue;
		const key = kv[1].toLowerCase();
		const value = kv[2].trim().replace(/^["']|["']$/g, "");
		if (!value) continue;
		if (key === "name") data.name = value;
		else if (key === "model") data.model = value;
	}
	return data;
}

/**
 * Agents known to Pi: lowercase name -> frontmatter model ("" if it does not set one).
 * Returns null if no agents folder could be read (nothing must be assumed).
 *
 * TODO(api): the `tool_call` hook does not receive Pi's agent list and this extension cannot
 * import `subagent/agents.ts` (it is installed separately and may be absent). So the list
 * is rebuilt by reading from disk the same folders as `discoverAgents`
 * (getAgentDir()/agents and the `.pi/agents` nearest to cwd).
 */
function listAgents(cwd: string): Map<string, string> | null {
	const folders = [path.join(getAgentDir(), "agents")];
	const project = findProjectAgentsFolder(cwd);
	if (project) folders.push(project);

	const agentMap = new Map<string, string>();
	let parsed = false;
	for (const dir of folders) {
		let dirEntries: fs.Dirent[];
		try {
			dirEntries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (e) {
			if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			log("agentes.error", { dir, error: String(e) });
			continue;
		}
		parsed = true;
		for (const entry of dirEntries) {
			if (!entry.name.toLowerCase().endsWith(".md")) continue;
			let text: string;
			try {
				text = fs.readFileSync(path.join(dir, entry.name), "utf8");
			} catch (e) {
				log("agentes.ficha.error", { dir, file: entry.name, error: String(e) });
				continue;
			}
			const fm = readFrontmatter(text);
			const agentName = fm.name || path.basename(entry.name, path.extname(entry.name));
			const key = agentName.toLowerCase();
			if (!agentMap.has(key)) agentMap.set(key, fm.model);
		}
	}
	// With no readable folder nothing can be checked: null = "unknown", not "empty".
	if (!parsed) return null;
	return agentMap;
}

/** Finds an agent that already runs with the requested model (its .md has `model:`). */
function agentWithModel(agentList: Map<string, string>, model: string): string | null {
	const wanted = model.trim().toLowerCase();
	if (!wanted) return null;
	for (const [agentName, ownModel] of agentList) {
		if (ownModel && ownModel.trim().toLowerCase() === wanted) return agentName;
	}
	return null;
}

/**
 * Local subagent that can be forced in the call:
 *   - type "agent"  -> the rule's / pair's target.
 *   - type "model"  -> the `fallback`, or an agent whose frontmatter sets that model.
 *   - type "external" -> the `fallback`, or an agent with that "provider/model".
 * KNOWN LIMIT (Pi): the `subagent` tool does not accept `model` per call, so the target
 * model can only be obtained with a subagent whose .md has `model:` in its frontmatter.
 * If there is none, the call is not rewritten (no APIs are invented) and the block message
 * explains how to create that subagent.
 */
function resolveSubagent(
	d: Delegation,
	agentList: Map<string, string> | null,
	cfg: NormalizedConfig,
): string | null {
	if (d.type === "agent") return d.destination;
	if (d.fallback) return d.fallback;
	// External in Pi: there is no external provider, so the work goes to the fallback subagent.
	// (If it were not rewritten, the model would be left without a valid route.)
	if (d.type === "external") return cfg.defaultSubagent;
	if (agentList) {
		const found = agentWithModel(agentList, d.destination);
		if (found) return found;
	}
	return null;
}

/**
 * List of agents only when needed (model/external type). If reading it fails,
 * null is returned and the extension keeps working (with `fallback` or without rewriting): a read
 * failure must never block the session.
 */
function agentsFor(d: Delegation, ctx: ExtensionContext): Map<string, string> | null {
	if (d.type === "agent") return null;
	try {
		return listAgents(ctx.cwd ?? process.cwd());
	} catch (e) {
		log("agentes.error", { error: String(e), action: "sin lista (no se bloquea)" });
		return null;
	}
}

// ------------------------------------------------------------------ rewriting

/** Classic policy (pairs/marker): only executor* agents other than the target are overwritten. */
function shouldRewriteAgent(name: unknown, targetAgent: string): boolean {
	return (
		typeof name === "string" &&
		(name === "executor" || name.startsWith("executor-")) &&
		name !== targetAgent
	);
}

/** Must the requested agent be replaced by the target? */
function mustRewrite(value: unknown, destination: string, d: Delegation, cfg: NormalizedConfig): boolean {
	if (typeof value !== "string") return false;
	const requested = value.trim();
	if (!requested || requested === destination) return false;
	if (cfg.respectedAgents.has(requested.toLowerCase())) return false;
	return d.forced ? true : shouldRewriteAgent(requested, destination);
}

/** Applies the target to `agent`, `tasks[].agent` and `chain[].agent` of the `subagent` input. */
function rewriteInput(
	input: Record<string, unknown>,
	destination: string,
	d: Delegation,
	cfg: NormalizedConfig,
): string[] {
	const changes: string[] = [];
	if (mustRewrite(input.agent, destination, d, cfg)) {
		changes.push(`${String(input.agent)} -> agent`);
		input.agent = destination;
	}
	for (const key of ["tasks", "chain"]) {
		const list = input[key];
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const obj = item as Record<string, unknown>;
			if (mustRewrite(obj.agent, destination, d, cfg)) {
				changes.push(`${String(obj.agent)} -> ${key}[].agent`);
				obj.agent = destination;
			}
		}
	}
	return changes;
}

// ------------------------------------------------------------------ messages

/**
 * Message when a work tool is blocked (same style as in OpenCode).
 *
 * TODO(api): OpenCode's per-conversation destination selector (`preguntarDestino`) cannot be
 * ported as is: see the header note. Here there are only rules.
 */
function blockMessage(toolName: string, d: Delegation): string {
	const base = `Herramienta "${toolName}" bloqueada: esta sesión usa el modelo "${d.modelID}", que solo orquesta.`;

	if (d.type === "external") {
		const localTarget = `en "${d.subagent ?? d.fallback ?? "un subagente local"}"`;
		const plan = d.fallback
			? ` Plan B: usa \`subagent\` con agent "${d.fallback}".`
			: " Sin fallback configurado: se usa el subagente de reserva.";
		return (
			`${base} El destino externo "${d.destination}" no existe en Pi (no hay \`delegate_task\`): ` +
			`delega este trabajo con la herramienta \`subagent\` ${localTarget}, pasándole una descripción completa de la tarea.${plan}`
		);
	}

	if (d.type === "model") {
		const localTarget = d.subagent
			? `en el subagente "${d.subagent}"`
			: `en un subagente cuyo .md lleve \`model: "${d.destination}"\` en el frontmatter`;
		return (
			`${base} Delega este trabajo con la herramienta \`subagent\` ${localTarget}, para que se ejecute con el ` +
			`modelo "${d.destination}". En Pi el modelo de un subagente se fija en su .md, no por llamada. ` +
			`Pásale una descripción completa de la tarea.`
		);
	}

	// type "agent": same text as the version without rules, so nothing breaks.
	const agent = d.subagent ?? d.destination;
	return (
		`${base} Delega este trabajo con la herramienta \`subagent\` en "${agent}", ` +
		`pasándole una descripción completa de la tarea.`
	);
}

/** Extra instruction for the system prompt of the session that only orchestrates. */
function systemInstruction(d: Delegation): string {
	if (d.type === "external") {
		const plan = d.fallback
			? ` (plan B: agent "${d.fallback}")`
			: d.subagent
				? ` (subagente de reserva: "${d.subagent}")`
				: "";
		return (
			`Delega toda la investigación, lectura, edición y ejecución de comandos usando la herramienta ` +
			`\`subagent\`, que aquí no puede apuntar al proveedor externo "${d.destination}"${plan}: usa un ` +
			`subagente local equivalente.`
		);
	}
	if (d.type === "model") {
		const localTarget = d.subagent ? `agent: "${d.subagent}"` : "un subagente cuyo .md fije ese modelo";
		return (
			`Delega toda la investigación, lectura, edición y ejecución de comandos usando la herramienta ` +
			`\`subagent\` (${localTarget}) para que se ejecute con el modelo "${d.destination}".`
		);
	}
	return (
		`Delega toda la investigación, lectura, edición y ejecución de comandos usando la herramienta ` +
		`\`subagent\` con \`agent: "${d.subagent ?? d.destination}"\` (modos single, parallel o chain), ` +
		`pasando instrucciones completas y claras.`
	);
}

// ------------------------------------------------------------------ extension

/**
 * Forces primary Refuseless abliterated sessions to delegate work tools to their paired normal subagent.
 */
export default function delegateAbliteratedExtension(pi: ExtensionAPI) {
	// Pi's subagent is launched in another `pi` process with this variable: nothing is applied there.
	if (process.env.PI_ABLITERATED_OPTIMIZER_SUBAGENT === "1") return;

	pi.on("before_agent_start", (event, ctx) => {
		const cfg = getConfig();
		const delegation = resolveDelegation(ctx, cfg, getRules());
		if (!delegation) return;
		delegation.subagent = resolveSubagent(delegation, agentsFor(delegation, ctx), cfg);

		return {
			systemPrompt: `${event.systemPrompt}\n\n[Delegación automática activa]\nEsta sesión usa "${delegation.modelID}" (solo orquesta). Todas las herramientas directas de lectura, edición, bash y MCP están bloqueadas. ${systemInstruction(delegation)}`,
		};
	});

	pi.on("tool_call", (event, ctx) => {
		const cfg = getConfig();
		const delegation = resolveDelegation(ctx, cfg, getRules());
		if (!delegation) return;

		const agentList = agentsFor(delegation, ctx);
		const destination = resolveSubagent(delegation, agentList, cfg);
		delegation.subagent = destination;

		const toolName = String(event.toolName ?? "").toLowerCase();
		if (toolName === "subagent" || toolName === "task") {
			const input = event.input as Record<string, unknown> | undefined;
			if (input && typeof input === "object") {
				if (!destination) {
					// No applicable subagent (model type with no fallback and no agent with that model):
					// the call is left as is and noted for debugging.
					log("subagente.sin.destino", {
						type: delegation.type,
						destination: delegation.destination,
						agents: agentList ? agentList.size : null,
					});
					return;
				}
				if (agentList && !agentList.has(destination.toLowerCase())) {
					log("subagente.desconocido", { destination, agents: [...agentList.keys()] });
				}
				const changes = rewriteInput(input, destination, delegation, cfg);
				if (changes.length) {
					log("reescrito", { destination, changes: changes, rule: delegation.ruleId, forced: delegation.forced });
				}
			}
			return;
		}

		if (cfg.allowed.has(toolName)) return;

		log("bloqueado", {
			tool: event.toolName,
			model: delegation.modelID,
			type: delegation.type,
			target: delegation.destination,
			rule: delegation.ruleId,
		});
		return {
			block: true,
			reason: blockMessage(String(event.toolName), delegation),
		};
	});
}
