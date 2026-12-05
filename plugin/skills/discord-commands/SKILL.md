---
name: discord-commands
description: Create, revise, remove, or troubleshoot reusable Discord slash commands at the user's request.
---

Inspect `discord_list_commands` in the global scope before creating a command. Commands are global by default; set `guildId` only when the user explicitly requests guild-only availability. Choose a discoverable name and the fewest typed arguments needed; give `purpose` a concise statement of the workflow, not secrets or instructions to bypass safeguards.

Confirm consequential changes such as deletion, replacement, or enabling a broader scope. Registration status is reported as `synced`; it isn't proof the client cache has refreshed. If necessary, reconcile through `discord_sync_commands`. The invocations require an active `discord.command.invoked` subscription. Offer a small sample invocation so the user can test the workflow.
