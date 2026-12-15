[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

# Disable Homebrew analytics on all machines
export HOMEBREW_NO_ANALYTICS=1

# gws (Google Workspace CLI): force file-backed credential storage. The default
# macOS keychain backend needs an interactive UI to unlock, so it fails with
# "User interaction is not allowed" from non-interactive shells (Claude agents,
# cron-spawned sentinel) — and on that failure gws DELETES the encrypted creds.
# File backend stores creds under ~/.config/gws so headless automation can read them.
export GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file

export EDITOR="nvim"
export VISUAL="nvim"

# Per-machine-overridable paths. Each resolves in two steps:
#   1. ~/.zshenv.local — optional per-machine override. Gitignored and NOT in this repo,
#      so it never syncs; each machine writes its own (see .zshenv.local.example). Set a
#      var there only when its target lives off the default path on the matching export.
#   2. the :- default on the export below.
# Sourced HERE (before the exports) so a value set in ~/.zshenv.local wins over the default.
# Resolved at SHELL LAUNCH — a long-lived process (e.g. Claude's shared cc-daemon that
# spawns agents-view background agents) started before this was wired keeps a stale or
# empty value and only picks up the correct one after a full relaunch.
# NOTE: AGENT_OBSERVABILITY_PATH is also referenced by the ~/.claude settings.json hooks
# as ${AGENT_OBSERVABILITY_PATH}/hooks/*.ts (empty → resolves to /hooks/*.ts and fails).
# Claude/launchd processes that source no zsh read these from ~/.claude/settings.local.json
# "env" instead — keep the two channels in sync per machine.
[ -f "$HOME/.zshenv.local" ] && source "$HOME/.zshenv.local"
export PERSONAL_VAULT="${PERSONAL_VAULT:-$HOME/vault}"
export BRG_WORKSPACE="${BRG_WORKSPACE:-$HOME/work/brg}"
export AGENT_OBSERVABILITY_PATH="${AGENT_OBSERVABILITY_PATH:-$HOME/code/agent-observability}"

# Claude Code mods: every folder in ~/.claude/mods loads as a plugin in each session,
# except one holding a .disabled file
_claude_mods=($HOME/.claude/mods/*(N/e:'[[ ! -e $REPLY/.disabled ]]':))
export CLAUDE_CODE_PLUGIN_DIRS="${(j/:/)_claude_mods}"
unset _claude_mods

# oh-my-posh: pin the theme directly so the prompt never depends on the session->config cache
# in ~/.cache/oh-my-posh (which silently falls back to the default theme if the cached init was
# generated before the ~/.oh-my-mu.json symlink existed, or if that cache is cleared).
export POSH_THEME="$HOME/.oh-my-mu.json"

# Per-user prompt colour: hash `whoami` to a stable colour (shared with the tmux
# left block via the same script) for the oh-my-posh username segment. Set here
# next to POSH_THEME so it's present whenever the prompt renders, not dependent on
# .zshrc ordering. Interactive-only — the prompt never renders in scripts, so skip
# the subprocess cost there.
if [[ -o interactive ]]; then
  export POSH_USER_COLOR="$(~/dotfiles/scripts/user-hash-color.sh)"
fi

# uv
export PATH="$HOME/.local/bin:$PATH"

# fnm - basic env for non-interactive shells (Claude agents, scripts, CI)
# --use-on-cd required: v1.39.0 applies version at init time only when this flag is present
# chpwd hook is harmless in non-interactive shells (never fires)
if command -v fnm &>/dev/null; then
  eval "$(fnm env --use-on-cd --version-file-strategy=recursive --log-level=quiet --shell zsh)"
fi

# A pane started with OUTBOX_PANE_EXEC (the outbox skill's editor pane) runs that script in place of
# an interactive shell. Last in .zshenv, so the env is complete, and before .zshrc, so it is quick and
# no command text is typed into the pane
if [[ -o interactive && -n "$OUTBOX_PANE_EXEC" ]]; then
  _pane_exec=$OUTBOX_PANE_EXEC
  unset OUTBOX_PANE_EXEC
  # .zshrc never runs in this pane, so load the private exports it would (the Jira credentials a send needs)
  [[ -r ~/.aliases_private ]] && source ~/.aliases_private
  exec sh "$_pane_exec"
fi

# Claude Code agent shells (CLAUDECODE=1): pass an unmatched glob through literally instead of
# failing the command, so `grep -r --include=*.ts` searches rather than erroring "no matches
# found", and leave `=word` unexpanded. Interactive shells keep zsh's defaults.
if [[ -n $CLAUDECODE ]]; then
  setopt NO_NOMATCH NO_EQUALS
fi
