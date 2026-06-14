#!/usr/bin/env node
/*
 * kicksats-statusline.mjs — the "ad beneath the input box" surface for Claude Code.
 *
 * Claude Code is now a compiled native binary, so the old JS spinner-verb patch
 * (extension/src/adapter.ts) is dead on it. Claude Code's first-party statusLine
 * config, however, runs any command and prints its stdout beneath the input box,
 * and it works on the native binary. This script IS that command.
 *
 * PRIME DIRECTIVE: never break the CLI. This script must never throw, never hang,
 * and must degrade silently to printing nothing (or only the chained output) on
 * any error. Claude Code pipes a session JSON object on stdin and renders our
 * stdout. We use writeSync(1, ...) so a broken async stdout pipe can't surface.
 *
 * What it does:
 *  1) Reads ~/.kicksats/cli-ad.json {adText, brand, clickUrl, ts}. If ts is within
 *     FRESH_MS, prints one line:  B <brand>: <adText>  (Bitcoin mark prefix),
 *     OSC-8 hyperlinked to clickUrl when present. Control chars are stripped from
 *     all ad fields so a malicious ad can't emit its own ANSI / escape sequences.
 *  2) CHAIN-STACK (coexist, never clobber): reads ~/.kicksats/cli-prev-statusline.json
 *     {statusLine:{type:"command",command:"..."}}. If that command exists and is
 *     NOT this script (self-spawn guard by filename), it runs it with the SAME
 *     stdin Claude Code gave us and prints its stdout on the line(s) BELOW our ad.
 *     A user who already ran another statusLine (including a competitor ad line)
 *     keeps it AND earns from ours — both networks, stacked. The chained command
 *     is bounded by a hard timeout so a wedged command can never hang the CLI.
 *
 * The cache is refreshed out-of-band (VS Code extension on an interval, or the
 * kicksats-refresh.mjs SessionStart hook for CLI-only users). This file only
 * reads + renders; it never bills.
 */
import { readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const FRESH_MS = 10 * 60 * 1000; // ad cache is fresh for 10 minutes
const CHAIN_TIMEOUT_MS = 5000;   // hard cap on a chained statusLine command
const BTC = '₿';            // Bitcoin mark
const ESC = '\x1b';              // ANSI escape
// C0 controls + ESC (\x00-\x1F), DEL (\x7F), and C1 controls (\x80-\x9F).
const CONTROL_RE = /[\x00-\x1F\x7F-\x9F]/g;

const KICKSATS_DIR = join(homedir(), '.kicksats');
const AD_CACHE = join(KICKSATS_DIR, 'cli-ad.json');
const BALANCE_CACHE = join(KICKSATS_DIR, 'cli-balance.json'); // written by kicksats-bill.mjs
const PREV_STATUSLINE = join(KICKSATS_DIR, 'cli-prev-statusline.json');
const SELF_MARKER = 'kicksats-statusline.mjs'; // self-spawn guard
// Bitcoin orange. 256-colour 208 is widely supported (truecolor terminals render it too).
const ORANGE = '\x1b[38;5;208m';
const OFF = '\x1b[39m';   // reset foreground colour only
const DIM = '\x1b[2m';   // faint
const RST = '\x1b[22m';  // reset intensity

/** Strip C0 (incl. ESC), C1, and DEL control chars so ad fields can't emit ANSI. */
export function sanitize(s) {
  if (s == null) return '';
  return String(s).replace(CONTROL_RE, '');
}

/** Wrap text in an OSC-8 hyperlink when url is present, else return text as-is. */
export function osc8(text, url) {
  const u = sanitize(url);
  if (!u) return text;
  // ESC ]8;;URL ESC \  TEXT  ESC ]8;; ESC \
  return `${ESC}]8;;${u}${ESC}\\${text}${ESC}]8;;${ESC}\\`;
}

/** Build the ad line from a parsed cache object, or null if missing/stale/empty. */
export function renderAdLine(cache, now = Date.now()) {
  if (!cache || typeof cache !== 'object') return null;
  const ts = Number(cache.ts);
  if (!Number.isFinite(ts) || now - ts > FRESH_MS || now - ts < -FRESH_MS) return null;
  const brand = sanitize(cache.brand);
  const adText = sanitize(cache.adText);
  if (!adText && !brand) return null;
  const label = brand ? `${BTC} ${brand}: ${adText}` : `${BTC} ${adText}`;
  // Bitcoin-orange the ad label (colour lives outside the sanitized fields, inside the link).
  return osc8(`${ORANGE}${label}${OFF}`, cache.clickUrl);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/**
 * Build the earnings counter segment from cli-balance.json (written by the biller after
 * each charge). Shows your live accrued sats + progress to the auto-payout threshold, so
 * the dev sees the number climb everywhere Claude Code runs — not just the VS Code widget.
 * Returns '' when there's nothing to show (never throws). Floors to whole sats for display.
 */
export function renderCounter(cache) {
  if (!cache || typeof cache !== 'object') return '';
  const lifetime = Math.floor(Number(cache.lifetime));
  if (!Number.isFinite(lifetime) || lifetime < 0) return '';
  // Just TOTAL earned (monotonic — always climbs, never resets at payout) + the payout
  // cadence. The whole counter is an OSC-8 hyperlink back to kicksats.com so a dev can
  // click through to the site (manage / advertise / share).
  const threshold = Number(cache.threshold) > 0 ? Math.floor(Number(cache.threshold)) : 21;
  // Standalone counter (NO leading separator) so it can render on its own when there's
  // no fresh ad. Dim (secondary to a bright ad when both show). OSC-8 linked to the site.
  const text = `${ORANGE}${DIM}${BTC} ${lifetime} sats earned · auto-pays at ${threshold}${RST}${OFF}`;
  return osc8(text, 'https://kicksats.com');
}

/** Pull the chained statusLine command, skipping our own script (self-spawn guard). */
export function chainedCommand(prev) {
  try {
    const cmd = prev?.statusLine?.command;
    if (typeof cmd !== 'string' || !cmd.trim()) return null;
    if (cmd.includes(SELF_MARKER)) return null; // never re-spawn ourselves
    return cmd;
  } catch { return null; }
}

/** Run the previously-installed statusLine command, return its stdout (trailing newline trimmed). */
function runChained(cmd, stdin) {
  try {
    const isTTY = process.stdin.isTTY;
    const res = spawnSync(cmd, {
      shell: true,
      timeout: CHAIN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      // Inherit the session JSON CC piped us, unless stdin is a TTY (then no input).
      input: isTTY ? undefined : (stdin ?? ''),
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    });
    if (res && typeof res.stdout === 'string' && res.stdout.length) {
      return res.stdout.replace(/\n+$/, '');
    }
  } catch { /* swallow: a broken chained command must never break us */ }
  return null;
}

/** Read all of stdin synchronously (the session JSON CC pipes in). Never throws. */
function readStdin() {
  try {
    if (process.stdin.isTTY) return '';
    return readFileSync(0, 'utf8');
  } catch { return ''; }
}

/** Compose the full status output: ad line first, chained output below. Pure + testable. */
export function compose(adCache, prevStatusline, runner, now = Date.now(), balanceCache = null) {
  const lines = [];
  try {
    const ad = renderAdLine(adCache, now);
    const counter = renderCounter(balanceCache);
    // Counter is INDEPENDENT of the ad: when an ad is fresh, show "ad · counter"; when the
    // ad cache is stale/empty, still show the counter alone so earnings never disappear.
    const SEP = `${ORANGE}${DIM}   ·   ${RST}${OFF}`;
    if (ad && counter) lines.push(ad + SEP + counter);
    else if (ad) lines.push(ad);
    else if (counter) lines.push(counter);
    const cmd = chainedCommand(prevStatusline);
    if (cmd && typeof runner === 'function') {
      const chained = runner(cmd);
      if (chained) lines.push(chained);
    }
  } catch { /* never throw */ }
  return lines.join('\n');
}

function main() {
  let out = '';
  try {
    const stdin = readStdin();
    out = compose(
      readJson(AD_CACHE),
      readJson(PREV_STATUSLINE),
      (cmd) => runChained(cmd, stdin),
      Date.now(),
      readJson(BALANCE_CACHE),
    );
  } catch { out = ''; }

  try {
    if (out) writeSync(1, out + '\n');
  } catch { /* even stdout failure must not throw */ }
  // Always exit clean so a wedged chained child can't hold the process open.
  process.exit(0);
}

// Only run when invoked directly (so tests can import the pure helpers).
const invokedDirectly = process.argv[1] && process.argv[1].includes(SELF_MARKER);
if (invokedDirectly) main();
