#!/usr/bin/env node
/*
 * kicksats-bill.mjs - the CLI billing hook for Claude Code (no editor needed).
 *
 * Wired to Claude Code's `Stop` hook, which fires once when an agent TURN ends
 * (the agent finished thinking/acting and is handing back to the user). That turn
 * IS the CLI impression unit: a thinking-moment during which the Kicksats ad was
 * displayed on the spinner + statusLine. This script bills exactly that moment.
 *
 * It emits ONE `view_threshold_met` event to <apiUrl>/metrics with the SAME shape
 * the server already expects (see extension/src/metrics.ts + functions/api/metrics.js),
 * so the server's nonce dedup + (client_id, ad_id, session_token) credit-gate make
 * the CLI path and the VS Code path equivalent and non-inflatable:
 *   - One agent SESSION earns from a given ad at most once (credit-gate by session_token).
 *   - Replays are deduped by nonce (5-min TTL).
 *   - The dev is paid only from advertiser budget for real campaigns; the budget
 *     debit can't outrun the money in.
 *
 * Inputs:
 *   stdin           : the hook JSON Claude Code pipes in. We read `session_id` from it
 *                     and derive a STABLE per-session token, so every turn in one
 *                     Claude session shares a token (=> server bills that ad once per
 *                     session, not once per turn - turns are not separately billable).
 *   ~/.kicksats/cli-ad.json    : the ad currently displayed { campaignId, ... }.
 *   ~/.kicksats/config.json    : { client_id, lightningAddress, apiUrl }.
 *
 * PRIME DIRECTIVE: never throw, never block Claude. Bounded timeout, best-effort
 * fire-and-forget, always exit 0. A network blip or missing config is a silent no-op.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const KICKSATS_DIR = join(homedir(), '.kicksats');
const AD_CACHE = join(KICKSATS_DIR, 'cli-ad.json');
const BALANCE_CACHE = join(KICKSATS_DIR, 'cli-balance.json'); // counter source for the statusline
const PAYOUT_THRESHOLD = 21; // mirror MIN_PAYOUT_SATS; display only
const CONFIG = join(KICKSATS_DIR, 'config.json');
const CLAUDE_SETTINGS = join(homedir(), '.claude', 'settings.json');
const DEFAULT_API = 'https://kicksats.pages.dev/api';
const TIMEOUT_MS = 4000;

// Display==billing markers (mirrors extension/src/{spinner,statusline}.ts). The cached
// ad is shown only on a surface we own: the spinnerVerbs slot (every verb prefixed with
// the ₿ marker) and/or the statusLine (command runs our script). Both are last-writer-
// wins keys a competitor can re-claim, dropping us. We bill ONLY when we still own one.
const OUR_SPINNER_MARKER = '₿ '; // "₿ "
const STATUSLINE_SELF_MARKER = 'kicksats-statusline.mjs';

export function isOurSpinner(sv) {
  return !!sv && Array.isArray(sv.verbs) && sv.verbs.length > 0
    && sv.verbs.every((v) => typeof v === 'string' && v.startsWith(OUR_SPINNER_MARKER));
}
export function isOurStatusline(sl) {
  return !!(sl && typeof sl.command === 'string' && sl.command.includes(STATUSLINE_SELF_MARKER));
}
/** True iff our ad is on at least one surface we own in this settings snapshot. */
export function adIsDisplayed(settings) {
  if (!settings || typeof settings !== 'object') return false;
  return isOurSpinner(settings.spinnerVerbs) || isOurStatusline(settings.statusLine);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** Read the hook JSON Claude Code pipes on stdin (has session_id). Never throws. */
function readStdin() {
  try {
    if (process.stdin.isTTY) return '';
    return readFileSync(0, 'utf8');
  } catch { return ''; }
}

/** Pull Claude Code's session id from the piped hook JSON, if any. */
export function sessionIdFromStdin(raw) {
  try {
    const o = JSON.parse(raw);
    const id = o && (o.session_id || o.sessionId);
    return typeof id === 'string' && id ? id : '';
  } catch { return ''; }
}

/**
 * Pick the most stable session-identifying string from the hook payload.
 * Preference order (all CONSTANT within one Claude session, NONE per-invocation):
 *   1) session_id / sessionId      - the real session id, ideal.
 *   2) transcript_path             - one transcript file per session.
 *   3) cwd                         - constant for the session's working dir.
 *   4) per-day-per-host constant   - last resort; still NOT random, so all turns in
 *                                    a day on a host share one token (collapses to a
 *                                    single billable session rather than per-turn).
 * Returning a stable value (never random) is what keeps the once-per-session
 * credit-gate intact: a fresh random token per Stop hook would make every turn look
 * like a new session and inflate demo bills.
 */
export function sessionSeedFromPayload(raw, env = process.env, host = hostname()) {
  let o = null;
  try { o = JSON.parse(raw); } catch { o = null; }
  if (o && typeof o === 'object') {
    const id = o.session_id || o.sessionId;
    if (typeof id === 'string' && id) return id;
    if (typeof o.transcript_path === 'string' && o.transcript_path) return 'tp:' + o.transcript_path;
    if (typeof o.cwd === 'string' && o.cwd) return 'cwd:' + o.cwd;
  }
  // Last resort: stable per-day-per-host (NOT random). One UTC day on one host =>
  // one token. Avoids per-turn inflation when the payload carries no session fields.
  const day = new Date().toISOString().slice(0, 10);
  return `dh:${host}:${day}`;
}

/**
 * Derive a STABLE per-session token. We hash a stable session seed + client_id so
 * the token is the same for every turn in one Claude session (=> the server bills
 * the displayed ad once per session, the same unit the VS Code path bills), but
 * differs across sessions and across clients (so the gate keys don't collide).
 *
 * `seed` may be the raw session id (legacy callers) OR any stable per-session string
 * from sessionSeedFromPayload (transcript_path / cwd / per-day-per-host fallback).
 * It is NEVER a per-invocation random value: a random fallback would defeat the
 * once-per-session credit-gate and per-turn-inflate demo bills.
 */
export function deriveSessionToken(seed, clientId) {
  const s = (typeof seed === 'string' && seed) ? seed
    : sessionSeedFromPayload(''); // empty raw -> per-day-per-host stable fallback
  return 's_' + createHash('sha256').update(`${clientId || ''}:${s}`).digest('hex').slice(0, 32);
}

/** Build the exact metrics event the server expects. */
export function buildBillEvent(adId, clientId, sessionToken, ln, token, now = Date.now()) {
  return {
    event_type: 'view_threshold_met',
    ad_id: adId,
    client_id: clientId,
    session_token: sessionToken,
    ts: now,
    nonce: randomUUID(),
    visible_ms: 15000,   // CLI turn = a full thinking window; mirror the VS Code threshold
    view_pct: 100,
    ln: ln || undefined,
    // Server-issued bill token for the displayed ad (from cli-ad.json). Required by
    // /api/metrics to credit this impression; a missing/expired token => not billed.
    token: token || null,
  };
}

function loadConfig() {
  const c = readJson(CONFIG) || {};
  return {
    clientId: typeof c.client_id === 'string' ? c.client_id : '',
    ln: process.env.KICKSATS_LN || (typeof c.lightningAddress === 'string' ? c.lightningAddress : ''),
    apiUrl: process.env.KICKSATS_API_URL || (typeof c.apiUrl === 'string' ? c.apiUrl : '') || DEFAULT_API,
  };
}

/**
 * Fetch a fresh, single-use auction token bound to (client_id, current top ad) for THIS
 * thinking window — the server burns it on bill, so each window needs its own. Returns
 * { adId, token } or null (auction unreachable / no funded ad / no secret on server).
 * Bounded timeout; never throws — billing degrades to the cached token on any failure.
 */
async function fetchWindowToken(apiUrl, clientId, ln) {
  const base = apiUrl.replace(/\/$/, '');
  const qs = new URLSearchParams({ client_id: clientId });
  if (ln) qs.set('ln', ln);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/auction?${qs.toString()}`, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    const j = await res.json();
    const adId = Math.floor(Number(j && j.campaign_id));
    const token = j && typeof j.token === 'string' ? j.token : null;
    if (Number.isFinite(adId) && adId > 0 && token) {
      // Also build a fresh ad-cache object so the caller can keep the statusLine ad LIVE
      // each turn (clickable, beside the spinner) instead of letting it go stale at 10 min.
      const ad = j.ad_line ? {
        adText: j.ad_line, brand: j.brand_name || '', clickUrl: j.destination_url || '',
        campaignId: adId, bidPer1kSats: j.bid_per_1k_sats || 0,
        ts: Date.now(), token, tokenExp: typeof j.token_exp === 'number' ? j.token_exp : undefined,
      } : null;
      return { adId, token, ad };
    }
    return null;
  } catch { return null; }
  finally { clearTimeout(t); }
}

async function postMetric(apiUrl, event) {
  const url = `${apiUrl.replace(/\/$/, '')}/metrics`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
    });
    try { return await res.json(); } catch { return null; }
  } catch { return null; /* fire-and-forget: a billing blip must never surface to Claude */ }
  finally { clearTimeout(t); }
}

/**
 * Persist the authoritative balance the server returned, so the statusLine counter
 * (kicksats-statusline.mjs) can render the live tally instantly with no network call
 * on every render. We keep TWO numbers:
 *   - sats:     server-authoritative PENDING balance (resets to <threshold on payout).
 *   - lifetime: total ever earned on this machine — we accumulate the per-bill increment
 *               (dev_sats) so it keeps climbing past payouts (the "total sats" headline).
 * Best-effort: a write failure must never break the Stop hook.
 */
function writeBalanceCache(resp) {
  try {
    if (!resp || typeof resp.balance_sats !== 'number') return;
    const prev = readJson(BALANCE_CACHE) || {};
    // Prefer the server's authoritative monotonic lifetime; fall back to local
    // accumulation only for older backends that don't return lifetime_sats yet.
    const serverLifetime = Number(resp.lifetime_sats);
    const lifetime = Number.isFinite(serverLifetime)
      ? serverLifetime
      : (Number(prev.lifetime) || 0) + (Number(resp.dev_sats) > 0 ? Number(resp.dev_sats) : 0);
    const threshold = Number(resp.min_payout_sats) > 0 ? Number(resp.min_payout_sats) : PAYOUT_THRESHOLD;
    // "Today" = sats earned this UTC day; resets when the date rolls. Accumulates the
    // per-bill increment (server is authoritative for lifetime, but doesn't slice by day).
    const day = new Date().toISOString().slice(0, 10);
    const inc = Number(resp.dev_sats) > 0 ? Number(resp.dev_sats) : 0;
    const today = (prev.todayDate === day ? (Number(prev.today) || 0) : 0) + inc;
    const out = JSON.stringify({
      sats: resp.balance_sats,
      lifetime,
      today,
      todayDate: day,
      threshold,
      ts: Date.now(),
    });
    writeFileSync(BALANCE_CACHE, out);
  } catch { /* never break a Stop hook */ }
}

async function main() {
  try {
    const raw = readStdin();
    const { clientId, ln, apiUrl } = loadConfig();
    if (!clientId) { process.exit(0); return; } // not configured -> no-op

    const ad = readJson(AD_CACHE);
    const cachedAdId = ad && Number(ad.campaignId);
    if (!Number.isFinite(cachedAdId) || cachedAdId <= 0) { process.exit(0); return; } // no cached ad -> nothing to bill

    // Billing integrity (display == billing): only bill if our ad is actually on a
    // surface we own right now. If a competitor re-claimed both the spinner and the
    // statusLine, this turn showed our ad NOWHERE -> never charge the advertiser for it.
    if (!adIsDisplayed(readJson(CLAUDE_SETTINGS))) { process.exit(0); return; }

    // Per-window billing: fetch a FRESH single-use auction token for THIS thinking
    // window so every window bills (not just the first of a session), while the
    // server's single-use token security stays intact. If the auction is unreachable,
    // fall back to the cached token (a stale/burned token just no-ops server-side).
    let adId = cachedAdId;
    let billToken = ad && typeof ad.token === 'string' ? ad.token : null;
    const fresh = await fetchWindowToken(apiUrl, clientId, ln);
    if (fresh) {
      adId = fresh.adId; billToken = fresh.token;
      // Keep the statusLine ad fresh every turn so it never goes stale (and the spinner ad
      // always has its clickable reference sitting by the prompt). Best-effort, never throws.
      if (fresh.ad) { try { writeFileSync(AD_CACHE, JSON.stringify(fresh.ad)); } catch { /* ignore */ } }
    }

    // Stable per-session seed retained for telemetry, but the credit-gate is now
    // per-window (server keys on the unique nonce), so it no longer collapses turns.
    const sessionToken = deriveSessionToken(sessionSeedFromPayload(raw), clientId);
    const event = buildBillEvent(adId, clientId, sessionToken, ln, billToken);
    const resp = await postMetric(apiUrl, event);
    writeBalanceCache(resp); // feed the statusLine earnings counter
  } catch { /* never break a Stop hook */ }
  process.exit(0);
}

const SELF_MARKER = 'kicksats-bill.mjs';
const invokedDirectly = process.argv[1] && process.argv[1].includes(SELF_MARKER);
if (invokedDirectly) void main();
