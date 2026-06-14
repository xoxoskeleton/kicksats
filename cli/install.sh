#!/bin/sh
# kicksats install.sh - universal, editor-free installer for Claude Code.
#
#   curl -fsSL https://kicksats.com/install.sh | sh
#
# Configures Claude Code DIRECTLY (no VS Code) so the ad surfaces + billing work in
# any terminal running Claude Code (Ghostty, iTerm, Warp, Terminal, Cursor's
# terminal, SSH). It:
#   1) requires node (Claude Code already needs it),
#   2) installs kicksats-statusline.mjs + kicksats-refresh.mjs + kicksats-bill.mjs
#      + kicksats-settings.mjs into ~/.kicksats,
#   3) stores your Lightning address + a stable client_id in ~/.kicksats/config.json,
#   4) wires Claude Code's settings.json (statusLine + spinnerVerbs + SessionStart and
#      Stop hooks) ATOMICALLY, politely (chain-capture / take-if-free), reversibly.
#
# Safe to re-run (idempotent). Never clobbers a foreign statusLine / spinnerVerbs /
# hook. Uninstall with:  curl -fsSL https://kicksats.com/uninstall.sh | sh
#
# POSIX sh only. No bashisms.

set -eu

BASE_URL="${KICKSATS_BASE_URL:-https://kicksats.com}"
KICKSATS_DIR="${HOME}/.kicksats"
CONFIG="${KICKSATS_DIR}/config.json"
SPINNER_MODE="${KICKSATS_SPINNER_MODE:-auto}"

say()  { printf '%s\n' "$*"; }
err()  { printf '%s\n' "$*" >&2; }

# ── 1) node is required ───────────────────────────────────────────────────────
if ! command -v node >/dev/null 2>&1; then
  err "kicksats: 'node' was not found on your PATH."
  err "Claude Code needs Node too, so install Node (https://nodejs.org) and re-run:"
  err "  curl -fsSL ${BASE_URL}/install.sh | sh"
  exit 1
fi

mkdir -p "${KICKSATS_DIR}"

# ── 2) fetch the runtime scripts ──────────────────────────────────────────────
# Single source of truth: the same files served at /cli/<name>.mjs. If this script
# is being run from inside the repo (LOCAL_CLI_DIR set or a sibling file exists),
# copy locally instead of downloading.
SCRIPTS="kicksats-statusline.mjs kicksats-refresh.mjs kicksats-bill.mjs kicksats-settings.mjs"

# Resolve a possible local source dir (repo checkout) so the installer also works offline.
LOCAL_CLI_DIR="${KICKSATS_LOCAL_CLI_DIR:-}"
if [ -z "${LOCAL_CLI_DIR}" ]; then
  SELF="$0"
  case "${SELF}" in
    */*) CAND_DIR=$(CDPATH= cd -- "$(dirname -- "${SELF}")" && pwd) ;;
    *)   CAND_DIR="" ;;
  esac
  if [ -n "${CAND_DIR}" ] && [ -f "${CAND_DIR}/kicksats-statusline.mjs" ]; then
    LOCAL_CLI_DIR="${CAND_DIR}"
  fi
fi

fetch_one() {
  name="$1"
  dest="${KICKSATS_DIR}/${name}"
  if [ -n "${LOCAL_CLI_DIR}" ] && [ -f "${LOCAL_CLI_DIR}/${name}" ]; then
    cp "${LOCAL_CLI_DIR}/${name}" "${dest}"
    return 0
  fi
  tmp="${dest}.download.$$"
  if command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL "${BASE_URL}/cli/${name}" -o "${tmp}"; then
      err "kicksats: failed to download ${name} from ${BASE_URL}/cli/${name}"
      rm -f "${tmp}"
      return 1
    fi
  elif command -v wget >/dev/null 2>&1; then
    if ! wget -qO "${tmp}" "${BASE_URL}/cli/${name}"; then
      err "kicksats: failed to download ${name} from ${BASE_URL}/cli/${name}"
      rm -f "${tmp}"
      return 1
    fi
  else
    err "kicksats: neither curl nor wget found to download ${name}."
    return 1
  fi
  # sanity: a real .mjs starts with #! or import/an ascii char, never an HTML doc.
  if head -c 64 "${tmp}" | grep -qi '<!doctype\|<html'; then
    err "kicksats: ${name} download looked like HTML (wrong path / 404). Aborting."
    rm -f "${tmp}"
    return 1
  fi
  mv "${tmp}" "${dest}"
}

for s in ${SCRIPTS}; do
  fetch_one "${s}" || { err "kicksats: install aborted."; exit 1; }
done

# ── 3) config.json: Lightning address + stable client_id ──────────────────────
# Generate/persist a stable client_id once (server credit-gate keys on it).
CLIENT_ID=""
if [ -f "${CONFIG}" ]; then
  CLIENT_ID=$(node -e 'try{const c=require(process.argv[1]);process.stdout.write(typeof c.client_id==="string"?c.client_id:"")}catch(e){}' "${CONFIG}" 2>/dev/null || true)
fi
if [ -z "${CLIENT_ID}" ]; then
  CLIENT_ID="c_$(node -e 'process.stdout.write(require("crypto").randomUUID())')"
fi

# Lightning address: env wins; else reuse existing; else prompt (skip if non-interactive).
LN="${KICKSATS_LN:-}"
if [ -z "${LN}" ] && [ -f "${CONFIG}" ]; then
  LN=$(node -e 'try{const c=require(process.argv[1]);process.stdout.write(typeof c.lightningAddress==="string"?c.lightningAddress:"")}catch(e){}' "${CONFIG}" 2>/dev/null || true)
fi
if [ -z "${LN}" ]; then
  if [ -t 0 ]; then
    printf 'Your Lightning address (e.g. you@getalby.com) to receive sats: '
    IFS= read -r LN || LN=""
  else
    say "kicksats: no Lightning address yet (set KICKSATS_LN or edit ${CONFIG} later)."
    say "          You can add it now with:  echo and re-run, or:"
    say "          node -e '...'  - or just re-run install with KICKSATS_LN=you@wallet."
  fi
fi

API_URL="${KICKSATS_API_URL:-https://kicksats.pages.dev/api}"

# Write config.json atomically via node (proper JSON escaping, no sed quoting traps).
CFG_TMP="${CONFIG}.tmp.$$"
KS_CLIENT_ID="${CLIENT_ID}" KS_LN="${LN}" KS_API="${API_URL}" node -e '
  const fs=require("fs");
  const out=JSON.stringify({
    client_id: process.env.KS_CLIENT_ID,
    lightningAddress: process.env.KS_LN || "",
    apiUrl: process.env.KS_API,
  }, null, 2)+"\n";
  fs.writeFileSync(process.argv[1], out);
' "${CFG_TMP}"
mv "${CFG_TMP}" "${CONFIG}"

# ── 4) wire ~/.claude/settings.json (delegated to kicksats-settings.mjs) ───────
# Atomic temp+rename, .bak backup, chain-capture statusLine, take-if-free spinner,
# non-destructive hook merge - all inside the node helper so logic == VS Code path.
MERGE_OUT=$(KICKSATS_SPINNER_MODE="${SPINNER_MODE}" node "${KICKSATS_DIR}/kicksats-settings.mjs" enable "${HOME}" 2>&1) || {
  err "kicksats: settings merge failed:"
  err "${MERGE_OUT}"
  exit 1
}

# ── 5) success summary ────────────────────────────────────────────────────────
say ""
say "  ✓ Kicksats installed (no editor required)."
say ""
say "  Scripts:   ${KICKSATS_DIR}/"
say "  Config:    ${CONFIG}"
if [ -n "${LN}" ]; then
  say "  Pay to:    ${LN}"
else
  say "  Pay to:    (not set - re-run with KICKSATS_LN=you@wallet, or edit ${CONFIG})"
fi
say "  Settings:  ${HOME}/.claude/settings.json  (backup: settings.json.bak)"
say ""
say "  What's now live in Claude Code:"
say "    - statusLine : the ad beneath your input box (stacks below anyone else's)"
say "    - spinner    : your 'thinking' words become the premium ad (only if free)"
say "    - SessionStart hook -> refreshes the ad each session"
say "    - Stop hook         -> bills one impression per agent turn (you keep 50%)"
say ""
say "  Open a NEW Claude Code session to pick up the hooks."
say ""
say "  Uninstall any time (restores your prior settings exactly):"
say "    curl -fsSL ${BASE_URL}/uninstall.sh | sh"
say ""
