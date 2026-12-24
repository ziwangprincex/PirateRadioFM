---
description: Move Spotify playback by device ID, full name, or unique partial name (usage — /spotify-device <name-or-id>)
argument-hint: "<name-or-id>"
allowed-tools: Bash(node:*)
---
```!
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" spotify_transfer --stdin=device <<'PIRATE_RADIO_ARGS'
$ARGUMENTS
PIRATE_RADIO_ARGS
```
