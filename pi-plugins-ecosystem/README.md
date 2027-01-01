# pi-plugins-ecosystem

The **entry point** to the pi-plugins family: one catalog, a read-only
`list` / `status` / `doctor` CLI, a `/ecosystem` command and a skill, so a machine that
installed only some of the packages can still see everything that exists and add the rest.

```bash
pi install npm:pi-plugins-ecosystem
pi-ecosystem list        # every package: tier, install state, one-liner (versions: pi list)
pi-ecosystem status      # what this machine declares vs what is missing (= /ecosystem)
pi-ecosystem add         # preview missing core packages (same as add --tier core)
pi-ecosystem add --run   # install only the missing core packages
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
| this package: catalog + installer | nothing is loaded twice, nothing is silently pinned by proxy; the user always sees and owns the real `pi install` lines |

There is no official bundle/umbrella concept (no such section in `docs/packages.md`, no
facet on pi.dev/packages, no upstream issue proposing it), and the two real shapes are
"one package with many resources" or "many packages installed one by one". We keep the
latter and make the entry **a catalog plus an installer** instead of a bundle: each plugin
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

Bulk `add` skips packages declared in either personal or project settings and packages
that require a provider choice. If nothing is missing, it exits successfully without
running any commands. Use names instead of `--tier` or `--all` to request specific packages,
even if already declared. Add `--run` to execute the previewed commands. Missing settings files
are fine. If an existing file cannot be read or its package list is malformed, `add` exits 2
before printing or executing install commands. Fix the file and preview again.

**Upgrading from 0.4.x:** use `add --all` for both tiers. Context readout, undo, pool signals
and local web tools are optional. No existing declaration is removed. Check the installed
version before adding public web tools: only `pi-web-search-local` **1.x** can coexist
with `pi-web-access`. See the [search migration guide](https://github.com/xiaquwan1001/pi-plugins-src/tree/main/web-search#usage).

## Read-only by contract

`list`, `status`, `doctor` and `json` write nothing: they read
`$PI_CODING_AGENT_DIR/settings.json` (default `~/.pi/agent/settings.json`) and
`<cwd>/.pi/settings.json`, then compare by package name. Only an explicit
`pi-ecosystem add --run` executes `pi install`. A local path is identified by the `name`
inside that directory's `package.json`; if the directory name matches a catalog entry but its manifest cannot be verified,
`doctor` reports a failure. A declaration alone does not prove a plugin loaded.

## Exit codes

`0` ok · `1` `doctor` found a dead declared path (or a failure) · `2` usage error.

## Environment variables

| variable | default | meaning |
| --- | --- | --- |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | agent dir whose `settings.json` is read; `--agent-dir <dir>` overrides it for one CLI run |

That is the only variable this package reads. The project layer `<cwd>/.pi/settings.json` depends on
the process cwd (`--cwd <dir>` picks another). There is no on/off switch and nothing else is
configurable: the catalog is shipped in `catalog.json`, and the only external process this package
ever runs is `pi install` itself, further narrowed to `pi-ecosystem add --run`.

## Limits (what it is not)

- **Not a bundle**: dependencies are installed by pi but their resources are not loaded
  (see "Why this is not a bundle").
- **Read-only by contract**: `list` / `status` / `doctor` / `json` write nothing and change no
  settings; only `add --run` executes `pi install`.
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
- Package identity: npm sources compare by npm package name, local sources by the `name` inside
  that directory's `package.json`.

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
