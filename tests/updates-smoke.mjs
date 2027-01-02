// tests/updates-smoke.mjs — new versions of the package (lib/updates.mjs): check, question and installation.
// No network nor dialogs: the release is made here. Usage: node tests/updates-smoke.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tar } from "./tar.mjs";

process.env.ABLITERATED_OPTIMIZER_LANG = "en";
delete process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE;
const u = await import("../lib/updates.mjs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "updates-smoke-"));
let total = 0;
let failed = 0;
function check(name, ok, detail = "") {
  total++;
  if (!ok) failed++;
  console.log(ok ? `  ok    ${name}` : `  FAIL ${name}${detail ? `\n        ${detail}` : ""}`);
}
const RECORD = "abliterated-optimizer.version.json";
let n = 0;
/** Config folder with an installation of `version`. */
function config(version, options = []) {
  const dir = path.join(tmp, `config ${++n}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, RECORD), JSON.stringify({ version: 3, packageVersion: version, options }));
  return dir;
}
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

console.log("\n=== versions ===");
for (const [a, b, expected] of [
  ["3.1.0", "3.0.9", true],
  ["v3.10.0", "3.9.9", true],
  ["3.1.0", "3.1.0", false],
  ["3.0.9", "3.1.0", false],
  ["4.0.0-beta.1", "3.1.0", false],
  [null, "3.1.0", false],
  ["3.1.0", null, false],
]) check(`${a} newer than ${b}: ${expected}`, u.isNewer(a, b) === expected);

console.log("\n=== latest release ===");
{
  const answer = (status, body) => ({ request: async () => ({ status, ok: status < 400, json: async () => body }) });
  check("reads the tag", (await u.latestRelease(answer(200, { tag_name: "v3.2.0" }))) === "3.2.0");
  check("without releases: null", (await u.latestRelease(answer(404))) === null);
  check("a tag that is not a version: null", (await u.latestRelease(answer(200, { tag_name: "nightly" }))) === null);
  let error = "";
  await u.latestRelease(answer(403)).catch((e) => (error = e.message));
  check("another HTTP error is reported", error.includes("403"), error);
}

console.log("\n=== question ===");
{
  const dir = config("3.1.0");
  let asked = [];
  let updated = [];
  let notices = [];
  const run = (answer, { version = "3.2.0", fails = false } = {}) =>
    u.askForUpdate({
      dir,
      latest: async () => version,
      ask: (_title, text) => (asked.push(text), answer),
      notify: (_title, text, o) => notices.push([text, o?.error === true]),
      update: async (o) => {
        updated.push(o.version);
        if (fails) throw new Error("broken");
        return { version: o.version, rebuilding: false };
      },
    });
  let r = await run(true, { version: "3.1.0" });
  check("up to date: does not ask", r.done === "nothing" && !asked.length);
  r = await run(true, { version: null });
  check("no releases: does not ask", r.done === "nothing" && !asked.length);
  r = await run(null);
  check("no dialog possible: nothing is installed", r.done === "nothing" && asked.length === 1 && !updated.length);
  r = await run(false);
  check("a question that could not be shown is asked again; «No» does not update", r.done === "rejected" && asked.length === 2 && !updated.length);
  check("the question has both versions and the release page", ["3.2.0", "3.1.0", "/releases/tag/v3.2.0"].every((t) => asked[1].includes(t)), asked[1]);
  r = await run(true);
  check("after «No», that version is not asked again", r.done === "nothing" && asked.length === 2);
  r = await run(true, { version: "3.3.0", fails: true });
  check("the next version is asked; a failure is reported", r.done === "error" && asked.length === 3 && notices.at(-1)[1] && notices.at(-1)[0].includes("broken"), JSON.stringify(notices));
  r = await run(true, { version: "3.3.0" });
  check("after a failure it is offered again, and «Yes» updates", r.done === "updated" && asked.length === 4 && updated.join() === "3.3.0,3.3.0" && !notices.at(-1)[1]);

  const state = path.join(dir, u.UPDATE_STATE);
  const pending = (asked) => fs.writeFileSync(state, JSON.stringify({ version: "3.4.0", asked, pid: process.pid, response: null }));
  pending(new Date().toISOString());
  r = await run(true, { version: "3.4.0" });
  check("with a dialog already open it does not open another", r.done === "nothing" && asked.length === 4);
  pending("2020-01-01T00:00:00Z");
  r = await run(false, { version: "3.4.0" });
  check("an old pending question does not block forever", r.done === "rejected" && asked.length === 5);
}

console.log("\n=== when it is checked ===");
{
  const dir = config("3.1.0");
  const starts = [];
  const at = (now, d = dir) => u.checkUpdatesInBackground(d, { now, start: (...a) => starts.push(a) });
  const t = Date.now();
  check("first time: checks, outside this process", at(t) && starts.length === 1 && starts[0][1] === "askForUpdate" && starts[0][2].dir === dir);
  check("an hour later: no", !at(t + 3600_000) && starts.length === 1);
  check("13 hours later: yes", at(t + 13 * 3600_000) && starts.length === 2);
  check("the clock went back: yes", at(t - 30 * 24 * 3600_000) && starts.length === 3);
  fs.writeFileSync(path.join(dir, "abliterated-optimizer.json"), JSON.stringify({ checkUpdates: false }));
  check("checkUpdates false: never", !at(t) && starts.length === 3);
  const core = await import("../lib/delegations-core.mjs");
  core.saveSettings(dir, { alwaysPlan: true });
  check("saving other settings keeps checkUpdates", core.loadSettings(dir).settings.checkUpdates === false);
  check("an installation that did not record its version: never", !at(t, config(undefined)) && starts.length === 3);
  process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE = "1";
  check("ABLITERATED_OPTIMIZER_NO_T3_NOTICE: never", !at(t, config("3.1.0")) && starts.length === 3);
  delete process.env.ABLITERATED_OPTIMIZER_NO_T3_NOTICE;
}

console.log("\n=== installation of a release ===");
{
  const root = path.join(tmp, "packages");
  // Installer of the made-up release: records its version and how it was called.
  const installer = (recorded) =>
    `import fs from "node:fs"; const a = process.argv.slice(2); const dir = a[a.indexOf("--opencode-dir") + 1];\n` +
    `console.log("installing"); fs.writeFileSync(dir + "/${RECORD}", JSON.stringify({ packageVersion: "${recorded}", options: a }));`;
  const urls = [];
  const release = ({ version = "3.2.0", name = "t3-orchestrator-optimizer", recorded = version } = {}) => async (url, target) => {
    urls.push(url);
    fs.writeFileSync(target, tar([
      { name: "repo-1/", type: "5" },
      { name: "repo-1/package.json", text: JSON.stringify({ name, version, type: "module" }) },
      { name: "repo-1/install.mjs", text: installer(recorded) },
    ]));
  };
  const attempt = async (dir, fetchArchive) => {
    try {
      return await u.updatePackage({ dir, version: "3.2.0", root, fetchArchive, rebuild: async () => true });
    } catch (e) {
      return { error: e.message };
    }
  };
  const dir = config("3.1.0");
  const options = ["--opencode", "--no-env", "--opencode-dir", dir];
  fs.writeFileSync(path.join(dir, RECORD), JSON.stringify({ packageVersion: "3.1.0", options }));
  fs.mkdirSync(path.join(root, "v3.2.0"), { recursive: true });
  fs.writeFileSync(path.join(root, "v3.2.0", "leftover.txt"), "x");
  const r = await attempt(dir, release());
  check("installs the release", r.version === "3.2.0" && r.rebuilding === true && u.installedPackage(dir).version === "3.2.0", JSON.stringify(r));
  check("downloads that tag", urls[0]?.endsWith("/tar.gz/refs/tags/v3.2.0"), urls[0]);
  check("with the options of the last installation", JSON.stringify(json(path.join(dir, RECORD)).options) === JSON.stringify(options));
  check("without leftovers of earlier attempts nor the archive", fs.readdirSync(root).join() === "v3.2.0" && !fs.existsSync(path.join(root, "v3.2.0", "leftover.txt")));
  check("leaves a log", fs.readFileSync(path.join(dir, u.UPDATE_LOG), "utf8").includes("installing"));

  const other = config("3.1.0", ["--opencode-dir", "unused"]);
  const before = fs.readFileSync(path.join(other, RECORD), "utf8");
  for (const [title, fetchArchive] of [
    ["a package.json with another version", release({ version: "3.1.9" })],
    ["another package", release({ name: "other" })],
    ["a failed download", async () => { throw new Error("no network"); }],
  ]) {
    const bad = await attempt(other, fetchArchive);
    check(`${title}: nothing is installed`, Boolean(bad.error) && fs.readFileSync(path.join(other, RECORD), "utf8") === before, JSON.stringify(bad));
  }
  const third = config("3.1.0");
  fs.writeFileSync(path.join(third, RECORD), JSON.stringify({ packageVersion: "3.1.0", options: ["--opencode-dir", third] }));
  const lying = await attempt(third, release({ recorded: "3.1.0" }));
  check("an installer that does not leave that version is a failure", Boolean(lying.error?.includes(u.UPDATE_LOG)), JSON.stringify(lying));
}

console.log("\n=== what the real installer records ===");
{
  const dir = path.join(tmp, "installed");
  const env = { ...process.env, T3CODE_HOME: path.join(tmp, "t3"), ABLITERATED_OPTIMIZER_NO_T3_NOTICE: "1" };
  const args = ["install.mjs", "--offline", "--no-env", "--no-auto", "--no-t3", "--no-opencode-cli", "--opencode-dir", dir];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", windowsHide: true });
  const record = u.installedPackage(dir);
  check("its version", r.status === 0 && record.version === json(path.join(ROOT, "package.json")).version, `${r.status} ${r.stderr?.slice(-400)}`);
  check("its lasting options, not one-off ones", record.options.join(" ") === `--no-auto --no-t3 --no-opencode-cli --no-env --opencode-dir ${dir}`, record.options.join(" "));
  const ours = ["lib/updates.mjs", "lib/archive.mjs"].map((f) => path.join(dir, f));
  check("the modules are installed", ours.every((f) => fs.existsSync(f)));
  const help = spawnSync(process.execPath, [path.join(dir, "delegations.mjs"), "--help"], { env, encoding: "utf8", windowsHide: true });
  check("the CLI explains `update`", /^ {2}update /m.test(help.stdout));
  spawnSync(process.execPath, ["install.mjs", "--uninstall", "--opencode-dir", dir], { cwd: ROOT, env, windowsHide: true });
  check("uninstalling removes them", ours.every((f) => !fs.existsSync(f)));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${total - failed}/${total} tests passed`);
if (failed) {
  console.log(`${failed} FAILED`);
  process.exit(1);
}
