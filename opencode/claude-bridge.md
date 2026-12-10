# OpenCode Bridge (for Claude Code skills & CLAUDE.md)

The global `CLAUDE.md` and `~/.claude/skills/*` are written with Claude Code tool names and conventions. When running in OpenCode, translate them as follows:

## Tool & surface mapping

- `Agent` / `Task` tool → `subagent` tool (`explore`, `general`, or configured custom agents). Never guess model IDs; use OpenCode `provider/model#variant` format (or omit `model` unless the user asks for a specific one).
- `AskUserQuestion` → `question` tool.
- `Bash` → `shell` tool (`background: true` for long-running commands).
- `CronCreate` / `ScheduleWakeup` / `Monitor` → `tools.automation.*` via `execute` (Code Mode), or `/trigger` when persistence across sessions is needed.
- `ToolSearch` / `mcp__<server>__<tool>` → Code Mode `execute` using `search(...)` and `tools.<namespace>.<tool>(...)` (preserve exact bracket notation for hyphenated names like `tools["my-server"]`).
- Slash-invoked skills in skill docs (e.g. "run `/codebase-design`") → call the `skill` tool with `id: "codebase-design"` (users invoke skills manually with `@skill-id`).
- Claude-only browser/desktop tools (`mcp__claude-in-chrome__*`, `mcp__Claude_Browser__*`, `mcp__computer-use__*`) → not available in OpenCode; use `chrome-devtools` MCP (via Code Mode) or `playwright-cli` when browser automation is needed, or tell the user if real-Chrome sign-in is required.
- Worktrees: `tools.opencode.worktree_create` / `tools.opencode.session.move` are available in Code Mode alongside `gw`.
