# Changelog

## 1.1.0

- **Native `--output-format json` envelope parsing**: captures exact
  `conversation_id` (fixing concurrent background job ID collisions),
  `duration_seconds`, `num_turns`, and token `usage` telemetry, with fallback
  for older `agy` CLI versions.
- **Native `--json-schema` enforcement** for `/agy:adversarial-review` using
  `structured_output` directly from `agy`.
- **New `/agy:usage` command** and `usage` companion subcommand showing live
  Gemini 5-hour & weekly quota, reset times, available models, and auto-selected
  recommendations.
- **Quota-aware Gemini auto-selection** (`--model auto`, default): dynamically
  inspects `agy usage --json` and `agy models` to pick the best Gemini tier
  (`high`/`medium`/`low`) per workflow (`adversarial-review`, `review`, `task`,
  `stop-gate`) and warns when quota drops to ≤ 10%.
- **Automatic Quota-Exhausted Handoff + new `/agy:takeover` command**:
  when Agy hits a Gemini quota limit (pre-flight at `0%` or mid-turn), the
  companion automatically reads Agy's local `transcript.jsonl`, touched files,
  and artifacts and emits a structured handoff so Claude Code can seamlessly
  continue the conversation without losing progress. `/agy:takeover [id]` lets
  you pull any Agy conversation into Claude Code on demand.
- **Full `--model` and `--effort` support** across `/agy:review`,
  `/agy:adversarial-review`, and `/agy:rescue`.
- **Live auth verification** in `/agy:setup` via `agy usage --json` (supports OS
  keyring auth in addition to `~/.gemini/oauth_creds.json`) plus real `agy --version`
  reporting.
- **Safer CLI invocation**: uses `--print=<prompt>` and `--disable-slash-commands`
  so diffs starting with `-` or `/` cannot collide with flags or slash commands;
  forwards `timeout` in `runCommand`.
- **Bug fixes**: fixed `renderNativeReviewResult` treating completed empty runs
  as failed (`status === "completed"` vs `0`), and corrected README marketplace
  install command (`agy@juanipis-agy`).

## 1.0.7

- Real Agy CLI integration: recover actual per-workspace conversation IDs from
  Agy's cache (powers status, result, resume, and transfer).
- Pin the workspace with `--add-dir <cwd>` so `/agy:rescue --write` actually
  edits the repo instead of Agy's scratch directory.
- Map sandbox to real flags (`--sandbox` for read-only and write; `--mode
  accept-edits` for writes) so autonomous runs can't shell out freely.
- Cap prompts at ~120 KB to avoid `E2BIG` crashes on large diffs.
- Fix `/agy:cancel` crash and correct job status reporting.
- Real Google-OAuth auth detection in `/agy:setup`.
- Tolerant, schema-drift-resistant rendering for `/agy:adversarial-review`.
- Tolerant, fail-open stop-review gate that preserves multiline BLOCK reasons.
- Remove dead app-server/broker code and Codex-era leftovers; add a real test
  suite (19 tests) and simplified CI.

## 1.0.0

- Initial version of the Agy plugin for Claude Code
