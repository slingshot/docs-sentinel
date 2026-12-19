# docs-sentinel bench

Measures **$ per audit** and **audit quality** for (model × harness) pairs by replaying real code
changes through the production auditor path (`engine/run-auditor.sh`).

This directory holds only generic code and **synthetic** test fixtures. Every corpus, run and result
lives in a private `BENCH_HOME` outside this repo; the tooling refuses to write private data in here.

```bash
cd bench && bun install && bun test
```

## Harnesses

`opencode`, the harness production ships, runs through the production engine path itself
(`engine/opencode-setup.sh` and `engine/opencode-auditor.sh`), so a bench run measures exactly what the
workflow runs. Only the endpoint differs: the recording proxy below. `bench/scripts/install-tools.sh`
installs `@opencode/cli@2.6.4` from `config/harnesses.json` (the same build as the workflow's pinned
OpenCode release; `tests/pins.bats` keeps the pins in lockstep). Every other harness runs through
`shims/`. Stage `P` re-runs the production harness and model on the Stage B cases, to check parity
after engine changes.

The benchmark numbers in the root README were measured with GLM 5.3 Flash on OpenCode 1.19.6, before
the default model and the 2.6.4 harness port.

## Trust boundaries

- The auditor under test is treated as hostile. Host-side git calls, including the engine's own
  calls inside `run-auditor.sh`, use a pristine copy of `.git` made before the agent starts, so
  nothing the agent writes under `.git` (config, filters, hooks) is ever read on the host.
- OpenRouter traffic goes through a loopback proxy. Harnesses get a per-run token, never the real
  key, and the proxy relays only `POST` to the completion endpoints.
- **`codex-sub` is the exception.** Codex on subscription billing needs your ChatGPT credentials
  (`~/.codex/auth.json`) inside its container, and Codex runs with a shell and network access. Only
  run `codex-sub` on repos whose content you trust, because a prompt injection in the audited diff
  could read and send that token.
