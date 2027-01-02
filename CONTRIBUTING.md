# How to contribute

Thanks for wanting to improve `t3-orchestrator-optimizer`! The code, the developer docs, the
prompts sent to the models and the full reference ([REFERENCE.md](REFERENCE.md)) are in English.
The user interface (web UI, T3 panel, CLI, installer, chat notices) is bilingual: it follows T3
Code's language (Spanish or English). The README exists in both languages
([README.md](README.md) in English, [README.es.md](README.es.md) in Spanish): update both. Issues
and pull requests are welcome in English or Spanish.

## Before you start

- **Requirements:** Node.js **22.5+** (the tests use `node:sqlite`). There are no dependencies to
  install: no `npm install` needed.
- **Bugs and proposals:** open an issue with your Node version, your OpenCode / Pi / T3 Code
  version, your operating system and the output of `node install.mjs --status`. **Never paste your
  API key** or the interface token (`?t=…`).
- **Vulnerabilities:** don't open a public issue; follow [SECURITY.md](SECURITY.md).

## Workflow

```bash
git clone https://github.com/alejandroxv/t3-orchestrator-optimizer.git
cd t3-orchestrator-optimizer
git switch -c my-change

# ... changes ...

npm run test:all        # all 14 suites must pass
```

The suites work in temporary folders and never touch your real configuration. To try the
installer without writing anything:

```bash
node install.mjs --opencode --opencode-dir "$TMPDIR/oc-test" --dry-run --no-auto
```

To try the interface against an isolated folder:

```bash
node delegations-ui.mjs --dir "$TMPDIR/oc-test"
```

## Publishing a version

Installed copies look at the latest GitHub release and offer to install it, so a release is an update
for everyone:

1. Set the version in `package.json` and in the top heading of `CHANGELOG.md`, and merge it into `main`.
2. Publish a GitHub release on `main` with the tag `vX.Y.Z`, the **same** version as `package.json`
   (if they differ, it is refused). Drafts and prereleases are not offered.

## Guidelines

- **No npm dependencies** at runtime: Node modules only. This is a design decision (the package is
  copied as-is to any PC).
- **Compatibility:** the runtime must work with Node 18+; anything that needs `node:sqlite` has to
  degrade with a clear warning if it isn't available.
- **Don't overwrite user data:** any write to an existing file is done with a `.bak-<date>` copy
  and an atomic write (temp file + rename), as in `lib/delegations-core.mjs`.
- **One concern per commit**, with a message that says what changes and why
  (`fix(plan): …`, `feat(ui): …`, `docs: …`).
- **Tests:** every behavior change comes with its test in the matching suite under `tests/`.
- **Interface:** if you touch `ui/public/`, check light/dark and narrow widths (320–420 px): the
  interface must not scroll horizontally. If you change what is shown, update the screenshots in
  `docs/screenshots/` **with demo data**, never with your own conversations or real paths.
- **Language:** text a person reads goes through `L(en, es)` (or the native panel's `TEXTS_EN` /
  `TEXTS_ES` maps, or the web UI's `data-i18n` keys and `I18N_ES`), with both versions written;
  text a model reads (prompts, tool descriptions and results, agent `.md` files, skills) is
  English only; identifiers, comments, log event names and test names are in English. Spanish
  outside `L()` is only allowed for legacy aliases kept for compatibility. The language is picked
  by `uiLanguage()` in `lib/delegations-core.mjs` (override: `ABLITERATED_OPTIMIZER_LANG=es|en`).
- **Documentation:** the README is the entry point (short); the detail goes in
  [REFERENCE.md](REFERENCE.md).

## If you work with agents in the same folder

This repository has been developed with several AI agents working at the same time on the same
copy. If you do the same, follow this protocol so they don't step on each other:

1. **Before touching anything**, `git status --short` must be empty. If there are changes that
   aren't yours, don't discard them: commit them as `wip: inherited state before <your pass>`
   or stop and flag it.
2. **Note the starting point** (`git log -1 --oneline`) so you can compare later with
   `git diff <hash>..HEAD -- <path>`.
3. **Claim the paths before writing** with the per-path lock (mandatory in `lib/`, `ui/`,
   `tests/` and `README.md`):

   ```bash
   node coordination.mjs claim lib ui tests README.md --agent <name> --ttl 1800
   # ... work and commit ...
   node coordination.mjs release lib ui tests README.md --agent <name>
   ```

   If it blocks you: `node coordination.mjs status`, retry with `--wait SEC`, or work in
   another area. The full protocol is in [COORDINATION.md](COORDINATION.md).
4. **When you finish**, always commit (even if just `wip: …`) so you don't leave the tree dirty
   for the next one.
5. **Never** run `git checkout -- .`, `git reset --hard` or `git clean -fd` without first checking
   that there is no uncommitted work from others.
6. **Don't kill OpenCode processes by name** (`taskkill /IM opencode.exe`, `pkill opencode`…): you
   can kill your own session or another agent's. Close only the PID you know is yours.

## License

By contributing you agree that your contribution is published under the project's
[MIT license](LICENSE).
