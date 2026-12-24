---
description: Play a saved station by number (usage — /play-favorite 1)
argument-hint: "<number>"
allowed-tools: Bash(node:*)
---
```!
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" radio_play_favorite --stdin=number <<'PIRATE_RADIO_ARGS'
$ARGUMENTS
PIRATE_RADIO_ARGS
```
