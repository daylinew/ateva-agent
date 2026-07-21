# ATEVA Pi thin fork

This directory contains the ATEVA-maintained thin fork of
`@earendil-works/pi-coding-agent` 0.80.10.

- Source baseline: `D:\Developer\opensource\pi`
- Baseline tag: `v0.80.10`
- Reference commit: `8dc78834cde4e329284cf505f9e3f99763df5529` (`v0.80.10`)
- Vendored package version: `0.80.10-ateva.1`

The fork keeps Pi's AgentSession runtime, InteractiveMode, TUI, model registry,
session management, tools, and terminal behavior. Maintained deltas are kept
small:

1. ATEVA package/config branding and shell-safe branded environment variables.
2. Removal of `/login`, `/logout`, `/share`, and `/changelog` from the
   public interactive command surface.
3. Removal of the temporary `--api-key` CLI option.
4. ATEVA-safe credential guidance through approved environment variables and
   `models.json`.
5. Disabled upstream version checks, install telemetry, sharing, and product
   attribution in the ATEVA entry path.
6. Strict `models.json` allowlisting: only models explicitly declared in a
   provider's `models` array or `modelOverrides` map are visible and resolvable.
   Pi 0.80.10's new `ModelRuntime`/`provider-composer` paths enforce the
   same allowlist.
   Missing, empty, invalid, or schema-incompatible configuration never falls
   back to Pi's built-in catalog; provider-level connection settings alone do
   not add models. Refreshing the native `/model` selector reloads this
   allowlist in the active session.

Agent Profiles, Subagent, Workflow, controlled project context, and persistence
of the selected default model live outside this fork in ATEVA's inline Pi
extension. That extension also repairs a stale persisted default to the model
actually selected from the current allowlist.

`upstream.json` is the machine-readable source of truth for the upstream
baseline and maintained file boundary. `ateva.patch` is the complete replayable
ATEVA delta. Use `npm run pi:sync -- --version <version>` for a no-write dry-run,
or use `--source <built-pi-repository> --commit <commit>` with a local checkout.
After review, use `npm run pi:update -- --version <version>`, then run
`npm install && npm run check`. The sync
command rebuilds this thin package, checks that the patch applies before any
workspace write, validates the removed/strict surfaces, and regenerates the
patch against the new baseline. See `docs/pi-upstream-sync.md` for the full
upgrade procedure.
