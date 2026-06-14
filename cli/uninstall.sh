#!/bin/sh
# kicksats uninstall.sh - reverse the editor-free install.
#
#   curl -fsSL https://kicksats.com/uninstall.sh | sh
#
# Restores your prior statusLine + spinnerVerbs from the captured backups, removes
# ONLY our SessionStart/Stop hooks, and leaves every other Claude Code setting + hook
# intact. Atomic write + .bak backup, same discipline as install. POSIX sh only.

set -eu

KICKSATS_DIR="${HOME}/.kicksats"
SETTINGS_HELPER="${KICKSATS_DIR}/kicksats-settings.mjs"

say() { printf '%s\n' "$*"; }
err() { printf '%s\n' "$*" >&2; }

if ! command -v node >/dev/null 2>&1; then
  err "kicksats: 'node' not found; cannot safely edit settings.json. Aborting."
  exit 1
fi

if [ ! -f "${SETTINGS_HELPER}" ]; then
  err "kicksats: ${SETTINGS_HELPER} not found - nothing to uninstall (already removed?)."
  exit 0
fi

OUT=$(node "${SETTINGS_HELPER}" disable "${HOME}" 2>&1) || {
  err "kicksats: settings restore failed:"
  err "${OUT}"
  exit 1
}

say ""
say "  ✓ Kicksats removed from Claude Code settings."
say "    - statusLine + spinnerVerbs restored to their prior values (or removed if none)"
say "    - our SessionStart + Stop hooks removed; your other hooks untouched"
say "    Backup left at ${HOME}/.claude/settings.json.bak"
say ""
say "  The scripts + your config are left in ${KICKSATS_DIR}/ (delete that dir to fully remove)."
say "  Re-enable any time:  curl -fsSL https://kicksats.com/install.sh | sh"
say ""
