---
description: Pull an Agy conversation's full transcript into Claude Code so Claude can seamlessly continue the work (e.g. after Agy quota runs out)
argument-hint: '[conversation-id|job-id] [--full]'
allowed-tools: Bash(node:*), Read
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" takeover "$ARGUMENTS"
```

After reading the output:
1. If the command returned an Agy conversation transcript, briefly summarize where Agy left off (files already touched, what succeeded, what remains) and seamlessly continue the work directly in Claude Code — do not redo steps Agy already completed.
2. If the transcript was truncated and you need raw command outputs or earlier details, use `Read` on the `Full transcript JSONL` path reported in the output.
3. If no transcript was found, tell the user which conversation/job ID was checked and ask them to pass the Agy conversation ID explicitly.
