# pi-plugins-ecosystem

The **entry point** to the pi-plugins family (30 workspace packages): one catalog, a read-only
`list` / `status` / `doctor` CLI, a `/ecosystem` command and a skill, so a machine that
installed only some of the packages can still see everything that exists and add the rest.

```bash
pi install npm:pi-plugins-ecosystem
pi-ecosystem list        # every package: tier, install state, one-liner (versions: pi list)
pi-ecosystem status      # what this machine declares vs what is missing (= /ecosystem)
pi-ecosystem add --tier core        # print the pi install lines; --run executes them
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

- **core** (17): work with no external service — mailbox, auto family, handoff, context
  readout, write guard, session integrity, reload queue, undo, web search, pool signal,
  bash timeout guard and astra training guard.
- **optional** (3): only meaningful with something else running or a project setup —
  `pi-peer-agent` needs a reachable pi-hub; `pi-taskboard` and `pi-project-rules` attach
  to project workflows.
- **lib** (11): `pi-plugin-kit`, `pi-auto-core`, `pi-auto-boot`, `pi-auto-lease`,
  `pi-bash-guard`, `pi-session-inject`, `pi-session-registry`, `pi-presence-contract`,
  `pi-session-jsonl`, `pi-source-gate`, `pi-notify-core` arrive as dependencies. Installing one by hand creates a second copy,
  so `pi-ecosystem add` refuses them.
- Split-out repos (`wechat-gateway-cli`, `mcp-stdio-server`, `web-search-core`,
  `pi-hub-client`, and deprecated `pi-hub-status`) live outside this catalog.

## Read-only by contract

`list`, `status`, `doctor` and `json` write nothing: they read
`$PI_CODING_AGENT_DIR/settings.json` (default `~/.pi/agent/settings.json`) and
`<cwd>/.pi/settings.json`, then compare by package name. Only an explicit
`pi-ecosystem add --run` executes `pi install`. A local path is identified by the `name`
inside that directory's `package.json`; an unreadable directory is reported as missing and
by `doctor` as a failure — never guessed.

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
- **`lib` tier is refused by `add`** (`pi-plugin-kit`, `pi-auto-core`, `pi-auto-boot`, `pi-auto-lease`, `pi-bash-guard`, `pi-session-inject`, `pi-session-registry`, `pi-presence-contract`, `pi-session-jsonl`, `pi-source-gate`, `pi-notify-core`): installing one by hand creates a second copy.
- **Identity is never guessed**: an unreadable local directory is reported as missing, and an
  unreadable local package is reported, never guessed `ok`.

## Troubleshooting

- `pi-ecosystem doctor` is the first stop: it names a declared local path that no longer exists
  (`fail`), a `requires` lib that is neither
  declared nor resolvable next to the package (`warn`), and a core package that is not installed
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
and every `requires` entry must be a real dependency of that package.

## License

MIT
