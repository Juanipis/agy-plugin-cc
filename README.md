# Agy Plugin for Claude Code

This plugin integrates the [Google Antigravity CLI (agy)](https://antigravity.google) directly into [Claude Code](https://github.com/anthropics/claude-code), giving you an independent, **quota-aware Gemini second reviewer** and background task delegation right inside Claude Code.

This project is inspired by and derived from [codex-plugin-cc](https://github.com/openai/codex-plugin-cc) by OpenAI, adapted to drive the official Google Antigravity CLI (`agy`).

## What You Get

- **`/agy:review`**: Run a read-only Gemini code review against your uncommitted changes or branch diffs.
- **`/agy:adversarial-review`**: Run a critical, schema-enforced adversarial review (`--json-schema`) challenging design choices, edge cases, and assumptions.
- **`/agy:usage`**: Inspect live Gemini 5-hour and weekly quota limits, reset times, available models, and current auto-selection recommendations.
- **`/agy:rescue`**: Delegate a complex investigation or coding task to an autonomous Agy subagent.
- **`/agy:transfer`**: Transfer the current Claude Code context to an Agy session and get a direct `agy --conversation <id>` command.
- **`/agy:takeover`**: Pull an Agy conversation's full local transcript (`transcript.jsonl`, touched files, artifacts) straight into Claude Code so Claude can seamlessly continue where Agy left off — also triggered **automatically** if Agy hits a quota limit!
- **Quota-Aware Gemini Auto-Selection**: Automatically checks `agy usage` and `agy models` before each run and picks the best **Gemini** tier (`high` / `medium` / `low`) for the task and remaining quota, while keeping true model-family diversity alongside Claude.
- **Background Jobs**: Execute long-running Agy tasks in the background with `/agy:status`, `/agy:result`, and `/agy:cancel`.

## Requirements

1. **Antigravity CLI**: `agy` installed and available on your `PATH`.
   - Install via `curl -fsSL https://antigravity.google/cli/install.sh | bash`
2. **Authentication**: Local `agy` installation authenticated with your Google account (run `agy` once interactively).
3. **Claude Code**: The official Claude Code CLI installed globally.

> **Terms of Service Note:** This plugin invokes the **unmodified official `agy` binary** in headless mode (`agy -p`) as a subagent tool — it never extracts OAuth tokens, proxies raw model endpoints, or shares credentials. Under Section 6 of Google Antigravity's updated Additional Terms of Service, invoking the unmodified Antigravity harness via supported CLI interfaces from other orchestrators such as Claude Code is explicitly permitted for individual use.

## Install

Add the plugin to your Claude Code workspace:

```bash
/plugin marketplace add juanipis/agy-plugin-cc
/plugin install agy@juanipis-agy
/reload-plugins
/agy:setup
```

## Usage

### `/agy:usage`
Checks live account quota (`agy usage --json`) and available models (`agy models`), and shows which Gemini model tier will be auto-selected for each workflow right now.
- Usage: `/agy:usage [--json]`

### `/agy:review`
Runs an independent, read-only Gemini code review against your local Git state.
- Usage: `/agy:review [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <id|auto>] [--effort <low|medium|high|xhigh|max>]`
- Note: Read-only (`--sandbox`); will not edit files.

### `/agy:adversarial-review`
Runs a skeptical, adversarial review enforced by `--json-schema` that actively challenges the chosen implementation, failure modes, and architectural assumptions.
- Usage: `/agy:adversarial-review [--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <id|auto>] [--effort <low|medium|high|xhigh|max>] [focus text]`

### `/agy:rescue`
Delegates a task to the `agy:agy-rescue` subagent.
- Usage: `/agy:rescue [--background|--wait] [--resume|--fresh] [--model <id|auto>] [--effort <low|medium|high|xhigh|max>] [prompt]`

### `/agy:transfer`
Exports your current Claude Code transcript into a fresh Agy conversation and prints the exact `agy --conversation <id>` command to continue there.
- Usage: `/agy:transfer`

### `/agy:takeover`
Reads an Agy conversation's full local transcript (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`), touched files, and artifacts directly into Claude Code so Claude can continue seamlessly without losing progress.
- Usage: `/agy:takeover [conversation-id|job-id] [--full]`
- Defaults to the latest Agy conversation in the current workspace if no ID is provided.
- Also triggers **automatically** whenever Agy runs out of Gemini quota (either pre-flight at `0%` or mid-turn).

### `/agy:status`
Lists active and recent Agy jobs launched by the plugin.
- Usage: `/agy:status [job-id]`

### `/agy:result`
Fetches the final rendered output and Agy session ID of a completed job.
- Usage: `/agy:result [job-id]`

### `/agy:cancel`
Cancels a running Agy background job.
- Usage: `/agy:cancel [job-id]`

### `/agy:setup`
Verifies Node, `agy` CLI version, live Google authentication (via `agy usage`), Gemini quota, and lets you toggle the stop-review gate.
- Usage: `/agy:setup [--enable-review-gate | --disable-review-gate]`

## Smart Quota-Aware Model Selection

When `--model` is omitted (or set to `--model auto`), the companion inspects `agy usage --json` and `agy models` and selects a **Gemini** model automatically:

| Workflow | Healthy quota (weekly > 30% & 5h > 25%) | Moderate quota | Tight quota (< 15%) |
| --- | --- | --- | --- |
| `/agy:adversarial-review` | Top reasoning Gemini `high` | Gemini `medium` | Gemini `low` |
| `/agy:review` / `/agy:rescue` | Balanced Gemini `medium` | Gemini `medium` / `low` | Gemini `low` |
| Stop-time review gate | Gemini `medium` (weekly > 35% & 5h > 25%) | Gemini `low` | Gemini `low` |

If Gemini quota drops to **≤ 10%**, a visible quota warning is included in the progress log and output header; if it hits **0%** (or runs out mid-turn), the companion automatically emits a **Claude Code Takeover handoff** containing Agy's complete conversation transcript, touched files, artifacts, and the exact `transcript.jsonl` path so Claude Code can seamlessly continue the work right where Agy stopped. You can always override per command with `--model <id>` (run `/agy:usage` or `agy models` to see exact IDs such as `gemini-4-hydrogen-high` or `gemini-4-neon-medium`) and `--effort <low|medium|high|xhigh|max>` (which also steers auto-selection).

## Typical Flows

**1. Second-Opinion Adversarial Review**
```
/agy:adversarial-review --wait focus on race conditions and error recovery
```
Returns verdict, severity-ranked findings (`file:line`), model used, duration, and token usage.

**2. Background Delegation**
```
/agy:rescue --background Please refactor the database module to use connection pooling.
```
Continue working in Claude Code, check `/agy:status`, and fetch output with `/agy:result`.

**3. Stop Gate Review**
If you enable `/agy:setup --enable-review-gate`, ending a Claude Code turn automatically runs a lightweight (`low`-tier Gemini) stop-time review so broken edits don't slip through without burning weekly quota.

## Implementation Notes

1. **Native JSON Envelope (`--output-format json`)**: Every `agy` invocation requests `--output-format json` and parses the exact `conversation_id`, `status`, `response`, `structured_output`, `duration_seconds`, and `usage` telemetry directly from stdout — eliminating the old `last_conversations.json` race condition for concurrent background jobs while keeping a graceful fallback for older `agy` binaries.
2. **Native Schema Enforcement (`--json-schema`)**: `/agy:adversarial-review` passes `schemas/review-output.schema.json` directly to `agy --json-schema` and consumes `structured_output`, falling back to tolerant JSON extraction if needed.
3. **Safe Argument Passing**: Prompts are passed via `--print=<prompt>` with `--disable-slash-commands` so unified diffs starting with `-` or lines starting with `/` can never be misparsed as flags or slash commands.
4. **Sandbox Mapping**: Reviews and read-only tasks run with `--sandbox --dangerously-skip-permissions`. Write tasks (`--write`) add `--mode accept-edits`.
5. **Live Auth & Quota Verification**: `/agy:setup` and `/agy:usage` verify live auth through `agy usage --json` (working with both OS keyring auth and `~/.gemini/oauth_creds.json`).

## Known Limitations

- **Large diffs are truncated in the inline prompt, not chunked.** Because `agy --print=<prompt>` passes the prompt via argv, inline diffs are capped at ~120 KB to avoid `E2BIG`. Agy still has full read access to the repository via `--add-dir <repo>` and can read remaining files directly when needed.

## Contributing

Issues and pull requests are welcome. The test suite runs with `npm test` (Node's built-in test runner, zero external dependencies).

## License

Licensed under the [Apache License 2.0](./LICENSE).

This project is a derivative of [`codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) by OpenAI (also Apache-2.0), adapted to drive the Google Antigravity CLI (`agy`). Original and derivative attributions are preserved in [`NOTICE`](./NOTICE).

---

Made by [Juanipis](https://github.com/Juanipis) · [juanipis.xyz](https://juanipis.xyz)
