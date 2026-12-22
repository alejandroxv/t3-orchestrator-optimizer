# How to contribute

Thanks for wanting to improve `t3-orchestrator-optimizer`! The code and the developer docs are in
English; the user interface, the prompts injected into the models and the full reference
([REFERENCIA.md](REFERENCIA.md)) are in Spanish. The README exists in both languages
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
git switch -c mi-cambio

# ... changes ...

npm run test:all        # all 12 suites must pass
```

The suites work in temporary folders and never touch your real configuration. To try the
installer without writing anything:

```bash
node install.mjs --opencode --opencode-dir "$TMPDIR/oc-prueba" --dry-run --no-auto
```

To try the interface against an isolated folder:

```bash
node delegations-ui.mjs --dir "$TMPDIR/oc-prueba"
```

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
- **Documentation:** the README is the entry point (short); the detail goes in
  [REFERENCIA.md](REFERENCIA.md).

## If you work with agents in the same folder

This repository has been developed with several AI agents working at the same time on the same
copy. If you do the same, follow this protocol so they don't step on each other:

1. **Before touching anything**, `git status --short` must be empty. If there are changes that
   aren't yours, don't discard them: commit them as `wip: estado heredado antes de <tu pasada>`
   ("inherited state before <your pass>") or stop and flag it.
2. **Note the starting point** (`git log -1 --oneline`) so you can compare later with
   `git diff <hash>..HEAD -- <path>`.
3. **Claim the paths before writing** with the per-path lock (mandatory in `lib/`, `ui/`,
   `tests/` and `README.md`):

   ```bash
   node coordination.mjs reclamar lib ui tests README.md --agente <nombre> --ttl 1800
   # ... work and commit ...
   node coordination.mjs liberar lib ui tests README.md --agente <nombre>
   ```

   If it blocks you: `node coordination.mjs estado`, retry with `--espera SEC`, or work in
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
