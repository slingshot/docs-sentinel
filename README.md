<div align="center">

# 🛰️ Docs Sentinel

**CI that keeps your docs telling the truth.**

*An AI documentation auditor wrapped in a mechanical guardrail it cannot talk its way past —*
*shipped as a single reusable GitHub Actions workflow.*

[![CI](https://github.com/slingshot/docs-sentinel/actions/workflows/ci.yml/badge.svg)](https://github.com/slingshot/docs-sentinel/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/v/tag/slingshot/docs-sentinel?label=version&sort=semver&color=6f42c1)](https://github.com/slingshot/docs-sentinel/tags)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quickstart](#quickstart) · [Inputs](#inputs) · [How it works](#how-it-works) · [Degradation modes](#degradation-modes) · [FAQ](#faq)

</div>

---

On every pull request and push to your default branch, an AI auditor reads the code diff, finds
any documentation the change made inaccurate, and fixes it — surgically.

- 🔧 **On a PR** — doc fixes are committed straight to the PR branch, and one sticky status comment
  reports the result: drift found and fixed, or "no drift" (never silence, never comment spam).
- 🔁 **On a push to your default branch** — it maintains a single rolling **docs-sync PR**
  (dependabot-style: one fixed branch, always rebased, accumulates un-merged fixes).
- 🚦 **A gate runs first** — you never pay for model calls on docs-only, test-only, or
  lockfile-only changes.
- 🛡️ **A guardrail runs after** — the auditor's edits must stay inside YOUR doc allowlist and under
  a churn budget (default 15 files / 800 lines), or every edit is reverted and the job fails.
- 🧾 **Receipts included** — commit messages and PR bodies are built from the auditor's own summary
  plus the actual doc diff, so you always see exactly what changed and why.
- ✍️ **Convention-aware commits** — the auditor detects your commit rules (commitlint config, commit
  templates, commitizen/cocogitto/gitlint) and shapes the sync commit's subject and body to match;
  `commit-body-line-length` (default 100) is the fallback wrap for repos with no convention.

## Quickstart

> **🤖 Setting up with an AI agent?** Paste this into Claude Code, Cursor, or any coding agent
> with access to your repo, and skip straight to [step 3 (secrets)](#3-add-secrets):
>
> ```text
> Set up docs-sentinel (an AI docs-drift auditor that runs in GitHub Actions CI) in this
> repository. Fetch https://raw.githubusercontent.com/slingshot/docs-sentinel/v2/AGENT_SETUP.md
> and follow it exactly: survey this repo's documentation layout, create the caller workflow
> and policy file tailored to it, then tell me which secrets to add and how to verify the
> first run.
> ```
>
> The full agent-facing guide lives at [`AGENT_SETUP.md`](AGENT_SETUP.md) — it always matches
> the workflow version served by the `v2` tag.

### 1. Add the caller workflow

Copy [`examples/caller-workflow.yml`](examples/caller-workflow.yml) to
`.github/workflows/docs-sentinel.yml`:

```yaml
name: Docs Sentinel
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    branches: [main]
  push:
    branches: [main]
permissions:          # a called workflow can only downgrade these — you must grant them
  contents: write
  pull-requests: write
jobs:
  docs-sentinel:
    uses: slingshot/docs-sentinel/.github/workflows/audit.yml@v2
    secrets:
      MODEL_API_KEY: ${{ secrets.MODEL_API_KEY }}
      SYNC_PR_TOKEN: ${{ secrets.SYNC_PR_TOKEN }}
    with:
      allowlist-regex: '^(README\.md|docs/.*)$'
```

### 2. Write your policy file

Create `.github/docs-sentinel/policy.md` — the repo-specific half of the auditor's prompt: the
documentation rule you enforce, the exact docs in scope, and what to cross-check. Start from
[`examples/policy.md`](examples/policy.md).

### 3. Add secrets

| Secret | Required | What it is |
|---|---|---|
| `MODEL_API_KEY` | Yes* | An [OpenRouter](https://openrouter.ai) API key, or a [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) API key with `provider: vercel`. *Until set, the workflow no-ops gracefully — safe to merge the caller first. |
| `SYNC_PR_TOKEN` | Recommended | A PAT or GitHub App token used to open the rolling docs-sync PR so your CI runs on it. Without it, the PR opens via `GITHUB_TOKEN` and its checks won't auto-trigger. |

That's it. Open a PR that changes code a doc describes, and watch the sticky comment appear.

## Inputs

All inputs are optional.

| Input | Default | Purpose |
|---|---|---|
| `policy-file` | `.github/docs-sentinel/policy.md` | Repo-specific auditor policy (the job fails with a clear error if the file is missing) |
| `allowlist-regex` | `^(AGENTS\.md\|CLAUDE\.md\|README\.md\|docs/.*\|.*/CLAUDE\.md\|.*/AGENTS\.md\|.*/README\.md\|\.claude/skills/.*)$` | Anchored ERE — the ONLY paths the auditor may edit |
| `denylist-regex` | `(^\|/)CHANGELOG\.md$` | Forbidden even if allowlisted |
| `file-budget` | `15` | Max files the auditor may change |
| `line-budget` | `800` | Max total changed lines |
| `commit-body-line-length` | `100` | Fallback max chars per commit-body line when the repo has no detectable commit convention (the auditor matches the repo's own `body-max-line-length` when it finds one) |
| `skip-if-only-regex` | docs/tests + common lockfiles | Gate skips (no model call) when EVERY changed file matches |
| `diff-exclude` | common lockfiles | File patterns excluded from the diff text shown to the auditor |
| `sync-branch` | `docs/sync` | Fixed branch for the rolling docs-sync PR |
| `runner` | `ubuntu-latest` | Runner label for all jobs |
| `opencode-version` | `2.6.4` | Exact OpenCode release version the auditor runs on (from the [anomalyco/opencode](https://github.com/anomalyco/opencode) GitHub release; `@opencode/cli` on npm is the same build) |
| `provider` | `openrouter` | Where model calls go: `openrouter`, or `vercel` for the Vercel AI Gateway |
| `model` | DeepSeek V4.1 Flash 1214 | The provider's model slug; must be in the pinned OpenCode's catalog for that provider. Empty means `deepseek/deepseek-v4.1-flash-1214` on either provider |
| `effort` | `high` | Reasoning effort, as a variant the model declares in the pinned OpenCode (DeepSeek V4.1 Flash 1214: `none`\|`low`\|`high`\|`max`); empty = the model's default |

The default model is pinned to a dated snapshot rather than a floating `~…-latest` alias, so a
given workflow SHA always audits with the same model and an upstream rebuild cannot change the
auditor's behaviour under you.

OpenCode's model catalog ships inside the pinned binary (the engine disables model-list fetching, so
it is never fetched at run time), and each model declares the effort values it supports.
docs-sentinel checks `model` and `effort` against that catalog before the audit and fails the job
with the valid values listed. To use a model released after the pinned OpenCode, raise
`opencode-version` too. The default model is in OpenCode 2.6.4's catalog. Anthropic models work
through either provider like any other (for example `anthropic/claude-haiku-5.5`).

### Using the Vercel AI Gateway

Set `provider: vercel` and store an AI Gateway API key as `MODEL_API_KEY`:

```yaml
    uses: slingshot/docs-sentinel/.github/workflows/audit.yml@v2
    secrets:
      MODEL_API_KEY: ${{ secrets.AI_GATEWAY_API_KEY }}
    with:
      provider: vercel
```

Gateway model slugs follow the gateway's own naming, which is not always OpenRouter's (GLM 5.3 Flash
is `z-ai/glm-5.3-flash` on OpenRouter but `zai/glm-5.3-flash` on the gateway). The default model has
the same slug on both. The usage line in the step summary is
OpenCode's estimate from the list prices in its catalog; your gateway dashboard has the billed amount.
The benchmark numbers below were measured through OpenRouter with GLM 5.3 Flash on OpenCode 1.19.6.

## Why OpenCode

v1 ran the auditor on the Claude Code CLI with GLM 5.3 Flash. v2 runs it on
[OpenCode](https://opencode.ai) 2.x. The decision came from [`bench/`](bench/), which replays real code changes through
this repo's engine and scores the doc fixes. On 15 changes from a production repository, with GLM
5.3 Flash on OpenCode 1.19.6 held fixed:

| GLM 5.3 Flash on… | Quality (F1) | Recall | Precision | $/audit | Crashed |
|---|---|---|---|---|---|
| **OpenCode 1.19.6** | **0.94** | 0.90 | 0.99 | $0.020 | 0 of 20 |
| Claude Code (v1) | 0.81 | 0.73 | 0.96 | $0.042 | 1 of 35 |

In that benchmark (OpenCode 1.19.6), Claude Code crashed on context overflow in 9 of 165 runs.
OpenCode never did, and it used about half the input tokens per audit. v2's default model, DeepSeek
V4.1 Flash 1214, came out after this benchmark and is not in it; to keep the benchmarked setup, set
`model: z-ai/glm-5.3-flash` (`zai/glm-5.3-flash` with `provider: vercel`).

## Upgrading from v1

Change `@v1` to `@v2`. Then remove `claude-code-version`, `anthropic-base-url`, `small-model`,
`model-capabilities` and `use-bearer-auth` from your `with:` block; v2 rejects them as unknown
inputs. `MODEL_API_KEY` must be an OpenRouter key, or a Vercel AI Gateway key with
`provider: vercel`: there is no Anthropic-native path in v2. If you
set `effort: xhigh`, change it to `high`: neither the new default model nor GLM 5.3 Flash has an
`xhigh` variant in OpenCode 2.6.4. v1's default model was GLM 5.3 Flash; v2's is DeepSeek V4.1 Flash 1214.
The `v1` tag keeps the Claude Code auditor and is not changed.

## How it works

```
                    ┌─────────────────────────────────────────────┐
 PR / push ───────▶ │ gate: skip forks, drafts, [skip docs-       │
                    │ sentinel] commits, docs/tests/lockfile-only │
                    │ diffs; compute the diff range               │
                    └───────────────┬─────────────────────────────┘
                                    │ run=true
              ┌─────────────────────┴──────────────────────┐
              ▼ (pull_request)                             ▼ (push)
   ┌────────────────────────┐                  ┌────────────────────────┐
   │ audit-pr               │                  │ audit-main             │
   │ diff context → auditor │                  │ same audit …           │
   │ → guardrail → commit   │                  │ → rolling              │
   │ to PR branch + sticky  │                  │ docs-sync PR (one      │
   │ status comment         │                  │ branch, always rebased)│
   └────────────────────────┘                  └────────────────────────┘
```

The auditor is [OpenCode](https://opencode.ai) 2.x, pinned to an exact version and run
non-interactively with only its file tools (`read`, `glob`, `grep`, `edit`, `write`). It has no
shell, no web access, no subagents and no access outside the repository, and it may not touch
`.git`. The repository being audited is treated as untrusted. Its own OpenCode config, plugins, MCP
servers, skills, `AGENTS.md` and `CLAUDE.md` are never loaded as instructions, and formatters and
language servers are off ([`engine/opencode-env.sh`](engine/opencode-env.sh),
[`engine/opencode-setup.sh`](engine/opencode-setup.sh)). The prompt is a generic skeleton
([`engine/prompt-skeleton.md`](engine/prompt-skeleton.md)) concatenated with your policy file.

Mechanical checks back these settings up rather than trusting them:

- A run counts as complete only if OpenCode exits cleanly, reports no error, and its last step
  finished normally. A response cut off at the output limit counts as a failed run, so its edits
  are discarded.
- The file tools check the path they are given, not where a symlink points. So before any model
  call, [`engine/run-auditor.sh`](engine/run-auditor.sh) refuses to run if a symlink in the
  repository points outside it, into `.git`, or nowhere. Links within the repository, such as
  `CLAUDE.md` → `AGENTS.md`, are fine. It also refuses a nested git repository (a `.git` anywhere
  below the top level), because git runs a nested repository's own config on the next `git diff`.
- `run-auditor.sh` refuses to start if the repository's local git config, or a file it includes,
  holds credentials (an `http.*.extraheader` key, a `credential.*` helper, or a remote/`url.*` URL
  with userinfo). The workflow's checkouts do not persist credentials; the PR job's push
  authenticates for that one command only. `grep` and `glob` are kept out of `.git` by a small
  plugin shipped with the engine ([`engine/git-guard`](engine/git-guard/index.ts)), because
  OpenCode applies their permission rules to the search pattern rather than the path.
- `run-auditor.sh` also fingerprints `.git` before each attempt and checks for new nested ones. If the
  auditor changed git metadata, `.git` is restored before any git command reads it, and the job
  fails.
- [`engine/guardrail.sh`](engine/guardrail.sh) enforces your allowlist and churn budgets, and
  rejects any new file. A misbehaving model gets its edits reverted, not merged.

## Degradation modes

| Situation | What you get |
|---|---|
| Drift found and fixed | Doc fixes committed, sticky comment with the doc diff |
| No drift | Sticky comment: "no documentation drift detected" |
| Change touches no source files | Sticky comment: skipped |
| Auditor ran but its summary was unusable | Sticky comment: **inconclusive**. Any doc edits still land — they passed the guardrail — but the change was not confirmed drift-free. Retried once before reporting. |
| Auditor did not complete (crash, timeout, provider error, output cut off at the length limit) | Sticky comment: **inconclusive**. All edits are discarded, because a half-finished edit set can pass the guardrail while making no sense. |
| Auditor edited files outside the allowlist or exceeded the churn budget | Sticky comment: **inconclusive**. Every edit is reverted; the job also fails so the PR can't merge unreviewed. |
| Doc fixes were produced but could not be committed to the branch | Sticky comment: **inconclusive**. Nothing was pushed, so review the run log directly. |
| Setup failed before the audit (including a `model` or `effort` the pinned OpenCode does not support) | Sticky comment: could not run |
| A symlink in the repository points outside it or into `.git`, the repository contains a nested git repository, or its local git config holds credentials | Sticky comment: could not run. No model call is made. |
| Auditor modified git metadata | Sticky comment: could not run. `.git` is restored, every edit is discarded, and the job fails. |

docs-sentinel never reports "no drift" unless the audit actually completed and produced a summary
that agrees with what it changed.

- **No `MODEL_API_KEY`:** the gate no-ops with a log line. Merge the caller first, add the key later.
- **No `SYNC_PR_TOKEN`:** the docs-sync PR opens via `GITHUB_TOKEN` with a warning; its CI checks
  won't auto-trigger until you provide a PAT/App token.
- **Missing policy file:** the audit job fails fast, naming the expected path.
- **Guardrail violation:** all auditor edits are reverted and the job fails loudly — and still posts
  a sticky inconclusive comment, so the PR shows the failure without you having to open the run log.
- **Fork PRs and drafts:** skipped at the gate.

## FAQ

**Why does the sync PR need a PAT?** GitHub suppresses `workflow` events for pushes made with the
default `GITHUB_TOKEN` (to prevent recursive workflows), so a sync PR opened with it never runs
your CI. A fine-grained PAT (contents + pull-requests: write) or a GitHub App token fixes that.

**Will it loop on its own commits?** No — its commits carry `[skip docs-sentinel]`, and the gate
also skips any diff that touches no source files.

**What if the same fact lives in five docs?** That's the point: the policy tells the auditor to
update every place a fact appears, and the sticky comment/PR body lists each file with the reason.

## License

[MIT](LICENSE)
