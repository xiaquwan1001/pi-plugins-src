# Development CI and optional offline audit

Push, pull request and the default manual run of [ci.yml](../../../.github/workflows/ci.yml) test the checkout, not a release. No pre-seeded cache or repository variable is required. These jobs cannot publish packages. They may fetch Node, npm dependencies, development tools and external packages.

- The selector uses Git and Node. Other jobs run a normal workspace install without lifecycle scripts or a repository lockfile. A standalone checkout reports missing sibling contract checks as skips, not passes. Contract failures still stop the job.
- The consumer job always runs, independently of the workspace matrix. It and the Mailbox integration test run [consumer preparation](../registry/README.md), then install **the checkout SHA's packages** into temporary Pi roots. A missing candidate cannot be replaced with a published version. The CLI is from the installed development dependencies. A failed or unexecuted consumer check fails CI.
- For a full network audit, run the workflow manually with `offline_audit` checked. This mode never falls back to online jobs. Its archive is optional for development, mandatory only for that audit. The following provisioning and evidence sections apply **only** to this mode.

## C18: installed WeChat MCP interoperability

From the workspace root, with dependencies already installed, run `npm run contract`. [C18](../../../tests/contracts/contract-c18.mjs) resolves the public Pi MCP package and looks for the installed `wechat-gateway` bin in the workspace and then PATH, **not** in sibling sources. It never installs anything. For a packed candidate installed in a separate npm prefix, pin both trusted entry points:

```bash
WECHAT_MCP_TEST_BIN="$candidate/node_modules/.bin/wechat-gateway" \
PI_MCP_TEST_ENTRY="$pi/node_modules/@earendil-works/pi-mcp/dist/index.js" \
npm run contract
```

Use absolute prefixes. Invalid overrides and failed handshakes fail the gate, without fallback. Require `PASS C18` for the expected CLI version: default negotiation and four explicit revisions each list tools, reject an empty send and pull one synthetic message in a fresh HOME with systemd disabled. This does not test stateless discovery.

Missing installations are `SKIP` (exit 77). The offline audit's [0.14.8 sample](deps.mjs) is only extracted source. [That job](job.sh) allows a lone missing CLI (`--allow-missing-wechat-bin`); C18 stays visibly skipped and **unverified**. Other skips still block the audit.

## Offline audit provisioning (trusted maintainer operation)

Use a clean disposable Linux x64 glibc environment matching the runner image. Supply `pi-ci.tar` in the runner temp directory via a **default-branch, externally seeded**, exact Actions cache entry. Use the path and key in [action.yml](action.yml) with the SHA-256 of the final uncompressed tar as repository variable `PI_CI_BUNDLE_SHA256`. Seed with the same cache implementation, path and compression platform (part of Actions' cache version). No restore prefixes, save, automatic bootstrap or new package fetches in this workflow. Rotate the digest/key for any material or tool change. Eviction requires a trusted reseed. No archive, registry credentials or production state belong in Git.

The archive root contains only these relocatable trees:

* `node/`: stock Node 26.13.1 distribution with npm 12.2.3; `pi/`: standalone clean tool installation of `@earendil-works/pi-coding-agent@1.12.0` with `node_modules/.bin/pi` (not a user's Pi installation). Resolve executable links **within** their respective trees.
* `b2/`: [prepared registry tools](../registry/README.md) in `verdaccio-6.11.6/` and `materials/{package-lock.json,packages/*.tgz}`. Do not include the preparation client's npm cache. The material lock SHA-256 and four additional npm tarball pins are in [deps.mjs](deps.mjs); `extra/0.tgz` through `extra/3.tgz` use that exact order. The first two are contract inputs; the last two are TypeScript and its native Linux x64 build.

Before approving the archive, review provenance and integrity of **all** tool installations and binaries, lock files, links, paths, platform and tarballs. The externally approved archive digest covers executable trees too: B2's manifest/version checks alone cannot authenticate installed tool code. Publish only non-sensitive dependencies suitable for PR readers. Ordinary code jobs only restore, verify the entire byte stream before extraction and bind inputs read-only. A PR-local shadow cache cannot change the trusted digest or default-branch entry. Protect the default branch, workflow and provisioning permissions independently; CI code from a PR cannot itself be a trust authority. Never use `pull_request_target`, privileged runners or a write credential for these checks.

Runner prerequisites include working unprivileged `bwrap` namespaces, `strace` with seccomp support, `jq`, Bash, Python 3, GNU tar/coreutils, git and tmux. Checkout, Actions and trusted archive transport are separate infrastructure traffic. [isolate.sh](isolate.sh) projects only the selector event SHAs and copies the checkout into tmpfs; no host HOME or network interface other than loopback. Do not run the inner [job.sh](job.sh) directly on the host. A new platform, unavailable isolation or an unprepared matrix `apt` row must be provisioned separately, never fixed by a PR-controlled install.

## Evidence

* `ROOT` / `FILE` report offline `npm ci` from a throwaway file-only lock, empty client cache, verified tarball SRI and actual workspace links. `latest` is pinned only in staging copies. `CONTRACT-SAMPLE` is an extracted sibling fixture, not proof of an install. No large development tools are uploaded to Verdaccio.
* `consumer` uses B1 at the checkout SHA without installing the workspace. B3's `PASS local` receipts are the installation evidence: separate empty roots, actual GETs and resolved lock URLs, SRI and load checks. The Mailbox matrix row additionally selects its existing real-install regression path via `PI_CLEAN_AGENT_SNAPSHOT`, never the extract/link fallback. No other row runs that integration.
* `AUDIT` counts IPv4/IPv6 connect destinations including subprocesses, not HTTP requests. It supplements the isolated network, offline npm settings, file provenance and B3 receipts; it does not inspect headers, payloads or secrets. Non-loopback attempts fail. The private network is the containment boundary, not a claim that tracing can authenticate arbitrary hostile code.
