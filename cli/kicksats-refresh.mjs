#!/usr/bin/env node
/*
 * kicksats-refresh.mjs — refresh the CLI ad cache for Claude-Code-only users.
 *
 * The statusline script (kicksats-statusline.mjs) only READS ~/.kicksats/cli-ad.json.
 * VS Code users get that cache refreshed by the extension on an interval. Users who
 * run Claude Code without VS Code have no such refresher, so this standalone script
 * does the same fetch+write and is meant to be wired to a Claude Code `SessionStart`
 * hook (runs once per session start — cheap, and the statusline treats a >10min-old
 * cache as stale anyway).
 *
 * It GETs <apiUrl>/auction?ln=<lightningAddress> and writes the cache as
 *   { adText, brand, clickUrl, ts }
 * It NEVER bills (the statusline is a display surface; billing flows through the
 * extension's metrics path during real agent windows). It never throws and exits 0
 * regardless, so a Claude Code hook can't be broken by a network blip.
 *
 * Config resolution (first found wins):
 *   1) env KICKSATS_LN / KICKSATS_API_URL
 *   2) ~/.kicksats/config.json  { lightningAddress, apiUrl }
 *
 * Wire it (do NOT run this for someone else's settings) by adding to ~/.claude/settings.json:
 *   "hooks": {
 *     "SessionStart": [
 *       { "hooks": [ { "type": "command",
 *         "command": "node \"$HOME/.kicksats/kicksats-refresh.mjs\"" } ] }
 *     ]
 *   }
 * and create ~/.kicksats/config.json with your lightningAddress (or export KICKSATS_LN).
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  resolvePaths, withSettingsLock, readJson, writeJsonAtomic, isOurSpinner, isForeignSpinner,
  SPINNER_MARKER,
} from './kicksats-settings.mjs';

const KICKSATS_DIR = join(homedir(), '.kicksats');
const AD_CACHE = join(KICKSATS_DIR, 'cli-ad.json');
const BALANCE_CACHE = join(KICKSATS_DIR, 'cli-balance.json'); // counter source for the statusline
const CONFIG = join(KICKSATS_DIR, 'config.json');
const DEFAULT_API = 'https://kicksats.pages.dev/api';
const TIMEOUT_MS = 4000;

function loadConfig() {
  let ln = process.env.KICKSATS_LN || '';
  let apiUrl = process.env.KICKSATS_API_URL || '';
  let clientId = '';
  try {
    const c = JSON.parse(readFileSync(CONFIG, 'utf8'));
    if (!ln && typeof c.lightningAddress === 'string') ln = c.lightningAddress;
    if (!apiUrl && typeof c.apiUrl === 'string') apiUrl = c.apiUrl;
    if (typeof c.client_id === 'string') clientId = c.client_id;
  } catch { /* no config file is fine */ }
  return { ln, apiUrl: apiUrl || DEFAULT_API, clientId };
}

/** Map an /auction response onto the shared cache shape, or null if it carries no ad. */
export function adToCache(data, now = Date.now()) {
  if (!data || typeof data !== 'object' || !data.ad_line) return null;
  return {
    adText: data.ad_line,
    brand: data.brand_name || '',
    clickUrl: data.destination_url || '',
    campaignId: typeof data.campaign_id === 'number' ? data.campaign_id : 0,
    bidPer1kSats: data.bid_per_1k_sats || 0,
    ts: now,
    // Carry the server-issued bill token so kicksats-bill.mjs can present it.
    token: typeof data.token === 'string' ? data.token : null,
    tokenExp: typeof data.token_exp === 'number' ? data.token_exp : undefined,
  };
}

/**
 * Atomically write the ad cache (tmp + rename), same discipline as
 * kicksats-settings.writeJsonAtomic. A concurrent statusline read must never see a
 * half-written/truncated cli-ad.json; rename is atomic on the same filesystem.
 */
export function writeCacheAtomic(path, obj) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj));
  renameSync(tmp, path);
}

/**
 * Update settings.json's spinnerVerbs to the fresh ad line, but ONLY if the slot is
 * still ours (or free). Foreign spinnerVerbs are never clobbered. Runs entirely
 * inside the settings lock (re-read -> mutate spinnerVerbs only -> writeJsonAtomic)
 * so it can't race the installer or a concurrent session. Best-effort, never throws.
 */
export function refreshSpinnerVerb(home, verb) {
  if (!verb) return false;
  try {
    const p = resolvePaths(home);
    return withSettingsLock(p, () => {
      const settings = readJson(p.settings);
      if (!settings || typeof settings !== 'object') return false; // no settings to touch
      const sv = settings.spinnerVerbs;
      // Take-if-free / keep-if-ours; defer to any foreign spinner.
      if (isForeignSpinner(sv) || (sv && !isOurSpinner(sv))) return false;
      settings.spinnerVerbs = { mode: 'replace', verbs: [`${SPINNER_MARKER}${verb}`] };
      writeJsonAtomic(p.settings, settings);
      return true;
    });
  } catch { return false; }
}

async function fetchAuction(apiUrl, ln, clientId) {
  const cid = clientId ? `&client_id=${encodeURIComponent(clientId)}` : '';
  const url = `${apiUrl.replace(/\/$/, '')}/auction?ln=${encodeURIComponent(ln)}${cid}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'accept': 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
  finally { clearTimeout(t); }
}

/**
 * Pull the dev's authoritative balance (server-side, monotonic lifetime + current
 * accruing) and write the counter cache. This is what keeps the statusLine counter
 * from going stale: a payout that fires server-side (or a bill from another machine)
 * resets/changes the real balance, and a SessionStart refresh reconciles the local
 * display to truth instead of showing a frozen number. Never throws; returns nothing.
 */
async function syncBalance(apiUrl, clientId) {
  if (!clientId) return;
  const url = `${apiUrl.replace(/\/$/, '')}/payout?client_id=${encodeURIComponent(clientId)}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return;
    const j = await res.json();
    if (typeof j.balance_sats !== 'number') return;
    const lifetime = Number.isFinite(Number(j.lifetime_sats)) ? Number(j.lifetime_sats) : j.balance_sats;
    const threshold = Number(j.min_payout_sats) > 0 ? Number(j.min_payout_sats) : 21;
    // Preserve today's running total across a refresh; reset it when the UTC date rolls.
    const day = new Date().toISOString().slice(0, 10);
    const prev = readJson(BALANCE_CACHE) || {};
    const today = prev.todayDate === day ? (Number(prev.today) || 0) : 0;
    try { mkdirSync(KICKSATS_DIR, { recursive: true }); } catch { /* ignore */ }
    writeCacheAtomic(BALANCE_CACHE, { sats: j.balance_sats, lifetime, today, todayDate: day, threshold, ts: Date.now() });
  } catch { /* never break a session-start hook */ }
  finally { clearTimeout(t); }
}

async function main() {
  try {
    const { ln, apiUrl, clientId } = loadConfig();
    if (!ln) { process.exit(0); return; }
    // Sync the earnings counter to server truth (fixes a stale/frozen counter after a payout).
    await syncBalance(apiUrl, clientId);
    const data = await fetchAuction(apiUrl, ln, clientId);
    const cache = adToCache(data);
    if (cache) {
      try { mkdirSync(KICKSATS_DIR, { recursive: true }); } catch { /* ignore */ }
      writeCacheAtomic(AD_CACHE, cache); // tmp+rename: never leave a truncated cache (M2)
      // Rotate the spinner verb to the fresh ad line, guarded by the settings lock
      // so we don't race the installer / concurrent sessions (take-if-free / still-ours).
      try { refreshSpinnerVerb(homedir(), cache.adText); } catch { /* never break the hook */ }
    }
  } catch { /* never break a session-start hook */ }
  process.exit(0);
}

const SELF_MARKER = 'kicksats-refresh.mjs';
const invokedDirectly = process.argv[1] && process.argv[1].includes(SELF_MARKER);
if (invokedDirectly) void main();
