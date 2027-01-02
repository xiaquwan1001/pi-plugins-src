# pi-plugins-ecosystem

A **read-only catalog** of the pi-plugins family. Check tiers, dependencies and missing declarations
with the CLI or `/ecosystem`. If you know which plugin you want, install it directly with Pi.

```bash
pi install npm:pi-plugins-ecosystem
pi-ecosystem list        # every package: tier, install state, one-liner (versions: pi list)
pi-ecosystem status      # what this machine declares vs what is missing (= /ecosystem)
pi-ecosystem add         # preview missing core packages (same as add --tier core)
pi-ecosystem add pi-undo-stack     # preview a specific plugin
pi-ecosystem add --tier optional   # preview missing optional packages
pi-ecosystem add --all             # preview both tiers
pi-ecosystem doctor      # dead local paths, missing required libs
```

## Why this is not a bundle

pi installs a package's **dependencies**, but it does **not** load the extensions, skills
or commands of those dependencies: only resources the installed package itself declares are
loaded. Measured on pi 1.10.0:

| shape | what happens |
|---|---|
| meta package with only `dependencies` | dependencies are installed, **nothing of them loads**; with no resources of its own pi falls back to loading the package root as an extension and reports `Cannot find module` |
| meta package that re-paths `node_modules/<pkg>/extensions/*.ts` in its own `pi` manifest | resources load — `docs/packages.md` explicitly asks for this, and a registry sample of 500 `pi-package` hits shows 3 publishers doing it (`@herbertgao/pi-extensions` 25 paths, `pi-dent-agent` 5, `@oisin-ee/oisinpi` 3). But every path is hand-copied from the dependency's internals, and the same package installed separately loads a second copy (pi de-duplicates by resolved path): commands register twice and state roots split |
| this package: catalog only | no plugin code is loaded by the catalog; Pi owns all installation and activation |

There is no official bundle/umbrella concept (no such section in `docs/packages.md`, no
facet on pi.dev/packages, no upstream issue proposing it), and the two real shapes are
"one package with many resources" or "many packages installed one by one". We keep the
latter and make the entry **a read-only catalog** instead of a bundle: each plugin
stays versioned and released on its own (version lives in git / npm view / pi list), and a partial install stays a valid state.

## Tiers

See [catalog.json](catalog.json) or run `pi-ecosystem list` for current membership and counts.

- **entry**: the directory itself, not a dependency-only library.
- **core**: session coordination and safeguards. **optional**: personal shortcuts, diagnostics and project or service integrations.
- **lib**: dependency-only; **retired**: compatibility records, never recommended.
  Neither is accepted by `add`, including by explicit name.
  Remove old `pi-sudo-gate` declarations from personal and project settings. Hub does not require a replacement.
- Split-out repos (`wechat-gateway-cli`, `mcp-stdio-server`, `web-search-core`,
  `pi-hub-client`, and deprecated `pi-hub-status`) live outside this catalog.

`add` prints suggestions only. Use exact npm names, `--tier` or `--all`, not a mix.
All three skip packages already declared in either scope, including pins. Bulk previews also
skip packages requiring a provider choice. Nothing missing means exit 0 and no output.
Missing settings files are fine; an unreadable file, dangling link or malformed package list
stops the preview with exit 2 before it prints a command.

**Migrating scripts from 0.4.x:** `--run` exits 2. Review the suggestions against `pi list`
and run [Pi's package commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) yourself. For example,
`pi install npm:pi-mailbox` installs personally; `pi install --local npm:pi-mailbox` targets the
current project. Preview flags `--cwd` and `--agent-dir` do not carry over. Choose the same directory
and agent environment, and append `@<version>` if you need a pin. Use `pi remove` in the same scope
to roll back a new install. Never pipe the preview into a shell.

Use `add --all` to preview both tiers. Context readout, undo, pool signals
and local web tools are optional. No existing declaration is removed. Check the installed
version before adding public web tools: only `pi-web-search-local` **1.x** can coexist
with `pi-web-access`. See the [search migration guide](https://github.com/xiaquwan1001/pi-plugins-src/tree/main/web-search#usage).

## Read-only by contract

The CLI and command read
`$PI_CODING_AGENT_DIR/settings.json` (default `~/.pi/agent/settings.json`) and
`<cwd>/.pi/settings.json`. npm declarations match exact package names, local directories match
`package.json` names. Directory aliases and Git repository names do not establish identity.
Check Git sources manually before acting on a preview. Distinct paths or a local and an npm
source for one package stay visible in JSON and fail `doctor`; inspect both scopes before migrating.
An unverifiable local path named like a catalog entry also fails `doctor`. The catalog reads both files
even if Pi has not trusted the project. It does not decide trust or evaluate resource filters.
A declaration does not prove activation.

## Exit codes

`0` ok · `1` `doctor` found a dead declared path (or a failure) · `2` usage error.

## Environment variables

| variable | default | meaning |
| --- | --- | --- |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | agent dir whose `settings.json` is read; `--agent-dir <dir>` overrides it for one CLI run |

`--cwd <dir>` selects a different project directory. The CLI never runs an external installer.

## Limits (what it is not)

- **Not a bundle**: dependencies are installed by pi but their resources are not loaded
  (see "Why this is not a bundle").
- **No upgrade, removal or auto-repair**: `doctor` only reports.
- **Dependency checks are offline**: `doctor` reads manifests from the declaring scope's managed npm tree
  or local package. It checks direct in-family dependency names (including hoisted packages),
  not versions, extension activation, legacy global trees or git checkouts.

## Troubleshooting

- `pi-ecosystem doctor` is the first stop: it names a declared local path that no longer exists
  (`fail`), a `requires` lib without a matching manifest
  reachable from the consumer (`warn`), a retired declaration (`warn`), and a core package that is not installed
  (`warn`); anything unknown is `skip`.
- Exit codes: `0` ok · `1` `doctor` counted at least one fail · `2` usage error (also unknown
  package names and unknown options).
- "I installed it but nothing shows up": `status` prints the settings files it actually read
  (`read: <file>`) or `no settings.json found — nothing of this family is declared yet`; the
  personal file is `<agentDir>/settings.json`, the project one is `<cwd>/.pi/settings.json`.

## Layout

| path | what |
|---|---|
| `catalog.json` | the shipped catalog (single data source for CLI, extension and tests) |
| `src/catalog.mjs` | load + validate the catalog, install specs, npm-name parsing |
| `src/settings.mjs` | read settings files, resolve npm / git / local sources |
| `src/status.mjs` | status, formatted tables, doctor checks |
| `bin/pi-ecosystem.mjs` | the CLI |
| `extensions/` | `/ecosystem` command |
| `skills/pi-plugins-catalog/` | the skill that points a model at the catalog |

The catalog is checked against the monorepo in CI (`scripts/check-catalog.mjs --check`):
every workspace package must appear exactly once (no versions are recorded),
every `requires` entry must be a real dependency of that package, and retirement must match the registry.
Retired entries are metadata only: no workspace, manifest or install targets.

## License

MIT
