#!/usr/bin/env node
/*
 * kicksats-settings.mjs - the settings-merge brain for the CLI installer (CLEAN-ROOM).
 *
 * The VS Code path uses extension/src/statusline.ts + spinner.ts to wire the two ad
 * surfaces into ~/.claude/settings.json. CLI-only users have no editor, so this
 * module reproduces THE EXACT SAME polite logic in plain Node (no build step, no
 * vscode import) so `install.sh` can configure Claude Code directly:
 *
 *   - statusLine : chain-capture any existing line, then point at our script
 *                  (same logic as statusline.ts).
 *   - spinnerVerbs: take-if-free, defer-to-foreign, never clobber
 *                  (same logic as spinner.ts).
 *   - hooks      : MERGE (never destroy) the user's existing hooks, registering a
 *                  SessionStart -> kicksats-refresh.mjs and a Stop -> kicksats-bill.mjs.
 *
 * SAFETY (identical discipline to statusline.ts / spinner.ts):
 *   - Pure Node fs/path. Runs under `node --test`.
 *   - settings.json written atomically (temp + rename) with a .bak backup.
 *   - Idempotent: re-running enable does NOT re-capture our own writes, does NOT
 *     duplicate our hooks.
 *   - disable() restores captured statusLine + spinnerVerbs and removes ONLY our
 *     hooks, leaving every foreign setting + hook intact.
 *   - All paths injectable so tests run against a temp HOME, never the real one.
 *
 * It is BOTH an importable module (pure helpers + enable/disable) AND a tiny CLI
 * (`node kicksats-settings.mjs enable|disable [home]`) that install.sh shells out to.
 */
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync, unlinkSync,
  openSync, closeSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SPINNER_MARKER = '₿ '; // "₿ " - every verb we write starts with this
const STATUSLINE_SELF = 'kicksats-statusline.mjs';
const REFRESH_SELF = 'kicksats-refresh.mjs';
const BILL_SELF = 'kicksats-bill.mjs';

export function resolvePaths(home = homedir()) {
  const kicksatsDir = join(home, '.kicksats');
  const claudeDir = join(home, '.claude');
  return {
    home,
    kicksatsDir,
    claudeDir,
    settings: join(claudeDir, 'settings.json'),
    statuslineScript: join(kicksatsDir, STATUSLINE_SELF),
    refreshScript: join(kicksatsDir, REFRESH_SELF),
    billScript: join(kicksatsDir, BILL_SELF),
    prevStatusline: join(kicksatsDir, 'cli-prev-statusline.json'),
    prevSpinner: join(kicksatsDir, 'cli-prev-spinnerverbs.json'),
  };
}

/** Command strings, mirroring statusline.ts / refresh / bill. We use "$HOME" so the
 *  written settings.json is portable and matches the refresher's documented form. */
export function statuslineCommand(p) { return `node "${p.statuslineScript}"`; }
export function refreshCommand(p) { return `node "${p.refreshScript}"`; }
export function billCommand(p) { return `node "${p.billScript}"`; }

// ── identity guards ──────────────────────────────────────────────────────────

export function isOurStatusline(sl) {
  return !!(sl && typeof sl.command === 'string' && sl.command.includes(STATUSLINE_SELF));
}
export function isOurSpinner(sv) {
  if (!sv || !Array.isArray(sv.verbs) || sv.verbs.length === 0) return false;
  return sv.verbs.every((v) => typeof v === 'string' && v.startsWith(SPINNER_MARKER));
}
export function isForeignSpinner(sv) { return !!sv && !isOurSpinner(sv); }

/** Does a single hook-command string belong to us? (refresh or bill script.) */
export function isOurHookCommand(cmd) {
  return typeof cmd === 'string' && (cmd.includes(REFRESH_SELF) || cmd.includes(BILL_SELF));
}

// ── json io ──────────────────────────────────────────────────────────────────

export function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}
export function writeJsonAtomic(path, obj) {
  const tmp = `${path}.kicksats-tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, path);
}

// ── advisory lockfile (deadlock-proof) ───────────────────────────────────────
//
// settings.json is touched by several independent processes: the SessionStart
// refresh hook (rotating the spinner verb), install/uninstall, and concurrently
// starting Claude sessions. Unguarded read-modify-write is last-writer-wins, so a
// key (or a pristine .bak) can be clobbered. We serialise the read+mutate+write
// behind a best-effort advisory lockfile.
//
// PRIME DIRECTIVE: this lock MUST NEVER hang. `openSync(..,'wx')` is the only hard
// guard; if a foreign lock won't clear within the retry budget we GIVE UP and
// return a sentinel so the caller proceeds unlocked (degrading to the old
// last-writer-wins behaviour). A racy write is strictly better than a frozen
// SessionStart hook. A short Atomics.wait sleep between retries keeps us off the
// CPU without an async event loop (these scripts run synchronously under hooks).

const LOCK_HELD = 1;       // we created the lockfile and hold it
const LOCK_NONE = 0;       // we never acquired it; caller proceeds unlocked

function lockSleep(ms) {
  // Synchronous, non-busy sleep. SharedArrayBuffer-backed Int32Array, wait on a
  // value that never changes => always times out after ~ms with no CPU spin.
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { /* Atomics unavailable: skip the pause, still bounded by retry count */ }
}

/**
 * Try to acquire an exclusive advisory lock at `lockPath`.
 * Returns { state, fd, lockPath }. state === LOCK_HELD means we own it (release it);
 * state === LOCK_NONE means the budget was exhausted and the caller must PROCEED
 * ANYWAY (unlocked). Never throws, never blocks beyond ~retries * staleSleep.
 */
export function acquireLock(lockPath, { staleMs = 10000, retries = 50 } = {}) {
  for (let i = 0; i < retries; i++) {
    try {
      const fd = openSync(lockPath, 'wx'); // exclusive create; EEXIST if held
      try { writeFileSync(fd, String(process.pid)); } catch { /* debug only */ }
      return { state: LOCK_HELD, fd, lockPath };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        // Can't even attempt the lock (perms, missing dir, ...) -> proceed unlocked.
        return { state: LOCK_NONE, fd: -1, lockPath };
      }
      // Lock exists. If it's stale (mtime older than staleMs), steal it and retry.
      try {
        const age = Date.now() - statSync(lockPath).mtimeMs;
        if (age > staleMs) { try { unlinkSync(lockPath); } catch { /* raced */ } continue; }
      } catch { /* stat raced (unlinked under us) -> retry immediately */ continue; }
      lockSleep(20); // ~20ms non-busy pause, then retry
    }
  }
  // Budget exhausted on a live foreign lock: give up, proceed unlocked.
  return { state: LOCK_NONE, fd: -1, lockPath };
}

/** Release a lock acquired via acquireLock. No-op if we never held it. Ignores all errors. */
export function releaseLock(handle) {
  if (!handle || handle.state !== LOCK_HELD) return;
  try { closeSync(handle.fd); } catch { /* ignore */ }
  try { unlinkSync(handle.lockPath); } catch { /* ignore */ }
}

/** Run fn() while holding the settings lock; always releases. Returns fn()'s value. */
export function withSettingsLock(p, fn) {
  const h = acquireLock(p.settings + '.lock');
  try { return fn(); } finally { releaseLock(h); }
}

// ── hook merge (pure) ────────────────────────────────────────────────────────
//
// Claude Code settings.hooks is keyed by event ("SessionStart", "Stop", ...). Each
// value is an array of matcher-groups: { matcher?, hooks: [ {type:"command", command} ] }.
// We append ONE group per event holding our single command, but only if no existing
// group already runs our command (idempotent). We never touch a user's other groups.

/** Merge our command into settings.hooks[event] without destroying existing hooks. */
export function mergeHook(settings, event, command) {
  const hooks = (settings.hooks && typeof settings.hooks === 'object') ? settings.hooks : {};
  const groups = Array.isArray(hooks[event]) ? hooks[event] : [];

  const alreadyPresent = groups.some((g) =>
    g && Array.isArray(g.hooks) && g.hooks.some((h) => h && h.command === command),
  );
  if (!alreadyPresent) {
    groups.push({ hooks: [{ type: 'command', command }] });
  }
  hooks[event] = groups;
  settings.hooks = hooks;
  return settings;
}

/** Remove ONLY our hook commands from every event; drop empty groups/events we emptied. */
export function unmergeOurHooks(settings) {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return settings;
  for (const event of Object.keys(hooks)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const innerKept = g.hooks.filter((h) => !(h && isOurHookCommand(h.command)));
      if (innerKept.length === 0 && g.hooks.length > 0 && innerKept.length !== g.hooks.length) {
        // group held ONLY our command(s) -> drop the whole group
        continue;
      }
      g.hooks = innerKept;
      kept.push(g);
    }
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  else settings.hooks = hooks;
  return settings;
}

// ── enable ───────────────────────────────────────────────────────────────────

export function enable(p, opts = {}) {
  const spinnerMode = opts.spinnerMode || 'auto'; // auto | off | force
  if (!existsSync(p.kicksatsDir)) mkdirSync(p.kicksatsDir, { recursive: true });
  if (!existsSync(p.claudeDir)) mkdirSync(p.claudeDir, { recursive: true });
  // Hold the lock across the whole read -> mutate -> writeJsonAtomic so a concurrent
  // writer can't slip a read between our read and write (last-writer-wins -> key loss).
  return withSettingsLock(p, () => enableLocked(p, spinnerMode));
}

function enableLocked(p, spinnerMode) {
  const createdSettings = !existsSync(p.settings);
  const settings = readJson(p.settings) || {};
  // Was the on-disk file ALREADY ours before we mutate it below? Used for the .bak
  // guard so a serialized re-run can't clobber a pristine backup with a mutated file.
  const wasAlreadyOurs = isOurStatusline(settings.statusLine);
  const result = {
    createdSettings,
    capturedPrevStatusline: false,
    spinner: 'skipped',
    capturedPrevSpinner: false,
    hooks: [],
  };

  // 1) statusLine - chain-capture a foreign line, then point at us (statusline.ts logic).
  const existingSl = settings.statusLine;
  if (existingSl && !isOurStatusline(existingSl)) {
    writeJsonAtomic(p.prevStatusline, { statusLine: existingSl });
    result.capturedPrevStatusline = true;
  }
  settings.statusLine = { type: 'command', command: statuslineCommand(p), padding: 0 };

  // 2) spinnerVerbs - take-if-free / defer-if-foreign / force (spinner.ts logic).
  if (spinnerMode !== 'off') {
    const existingSv = settings.spinnerVerbs;
    if (spinnerMode === 'auto' && isForeignSpinner(existingSv)) {
      result.spinner = 'deferred';
    } else {
      if (isForeignSpinner(existingSv) && !existsSync(p.prevSpinner)) {
        writeJsonAtomic(p.prevSpinner, { spinnerVerbs: existingSv });
        result.capturedPrevSpinner = true;
      } else if (!existingSv && !existsSync(p.prevSpinner)) {
        writeJsonAtomic(p.prevSpinner, { spinnerVerbs: null });
      }
      // The live ad is filled in by kicksats-refresh.mjs on SessionStart; until then
      // we seed a neutral branded verb so the slot reads as ours and is restorable.
      settings.spinnerVerbs = { mode: 'replace', verbs: [`${SPINNER_MARKER}Kicksats: earning sats`] };
      result.spinner = spinnerMode === 'force' ? 'forced' : 'took';
    }
  } else {
    result.spinner = 'off';
  }

  // 3) hooks - SessionStart refresh + Stop bill, merged non-destructively.
  mergeHook(settings, 'SessionStart', refreshCommand(p));
  result.hooks.push('SessionStart');
  mergeHook(settings, 'Stop', billCommand(p));
  result.hooks.push('Stop');

  if (!createdSettings) {
    // Back up the PRISTINE settings only. Inside the lock, a serialized re-run must
    // not overwrite a good backup with an already-mutated file: only copy if no .bak
    // exists yet, OR the current on-disk settings isn't already ours (so still pristine).
    const skipBak = wasAlreadyOurs && existsSync(`${p.settings}.bak`);
    if (!skipBak) {
      try { copyFileSync(p.settings, `${p.settings}.bak`); } catch { /* best effort */ }
    }
  }
  writeJsonAtomic(p.settings, settings);
  return result;
}

// ── disable ──────────────────────────────────────────────────────────────────

export function disable(p) {
  return withSettingsLock(p, () => disableLocked(p));
}

function disableLocked(p) {
  const settings = readJson(p.settings) || {};
  const wasAlreadyOurs = isOurStatusline(settings.statusLine);
  const result = { restoredStatusline: false, restoredSpinner: false, removedHooks: false, changed: false };

  // statusLine: restore captured prior (or remove the key) - only if it's still ours.
  if (isOurStatusline(settings.statusLine)) {
    const prev = readJson(p.prevStatusline);
    if (prev && prev.statusLine) { settings.statusLine = prev.statusLine; result.restoredStatusline = true; }
    else delete settings.statusLine;
    try { if (existsSync(p.prevStatusline)) unlinkSync(p.prevStatusline); } catch { /* ignore */ }
    result.changed = true;
  }

  // spinnerVerbs: restore captured prior (or remove) - only if it's still ours.
  if (isOurSpinner(settings.spinnerVerbs)) {
    const prev = readJson(p.prevSpinner);
    if (prev && prev.spinnerVerbs) { settings.spinnerVerbs = prev.spinnerVerbs; result.restoredSpinner = true; }
    else delete settings.spinnerVerbs;
    try { if (existsSync(p.prevSpinner)) unlinkSync(p.prevSpinner); } catch { /* ignore */ }
    result.changed = true;
  } else {
    // tidy a stray capture file even if a foreign block now sits there (never clobber it).
    try { if (existsSync(p.prevSpinner)) unlinkSync(p.prevSpinner); } catch { /* ignore */ }
  }

  // hooks: strip only ours.
  const before = JSON.stringify(settings.hooks || null);
  unmergeOurHooks(settings);
  if (JSON.stringify(settings.hooks || null) !== before) { result.removedHooks = true; result.changed = true; }

  if (result.changed) {
    if (existsSync(p.settings)) {
      // Same backup guard as enable: don't overwrite a pristine .bak with an
      // already-mutated (still-ours) file on a serialized re-run.
      const skipBak = wasAlreadyOurs && existsSync(`${p.settings}.bak`);
      if (!skipBak) {
        try { copyFileSync(p.settings, `${p.settings}.bak`); } catch { /* best effort */ }
      }
    }
    writeJsonAtomic(p.settings, settings);
  }
  return result;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const SELF_MARKER = 'kicksats-settings.mjs';
const invokedDirectly = process.argv[1] && process.argv[1].includes(SELF_MARKER);
if (invokedDirectly) {
  const cmd = process.argv[2];
  const home = process.argv[3] || homedir();
  const spinnerMode = process.env.KICKSATS_SPINNER_MODE || 'auto';
  const p = resolvePaths(home);
  try {
    if (cmd === 'enable') {
      const r = enable(p, { spinnerMode });
      process.stdout.write(JSON.stringify(r) + '\n');
    } else if (cmd === 'disable') {
      const r = disable(p);
      process.stdout.write(JSON.stringify(r) + '\n');
    } else {
      process.stderr.write('usage: kicksats-settings.mjs enable|disable [home]\n');
      process.exit(2);
    }
  } catch (err) {
    process.stderr.write('kicksats-settings error: ' + String(err && err.message || err) + '\n');
    process.exit(1);
  }
  process.exit(0);
}
