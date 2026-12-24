---
description: Remove a saved station by number (usage — /unfavorite 1)
argument-hint: "<number>"
allowed-tools: Bash(node:*)
---
```!
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" radio_unfavorite --stdin=number <<'PIRATE_RADIO_ARGS'
$ARGUMENTS
PIRATE_RADIO_ARGS
```
