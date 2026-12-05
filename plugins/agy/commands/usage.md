---
description: Check live Agy Gemini quota (5-hour and weekly limits), available models, and auto-selected reviewer recommendations
argument-hint: '[--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" usage "$ARGUMENTS"
```

Return the stdout verbatim to the user. Do not paraphrase or add commentary unless the command reports an error or critically low quota.
