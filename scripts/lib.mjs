/**
 * Shared helpers for the Smartlead untracked / mis-categorised reply recovery engine.
 *
 * Two feeds, both on the public Smartlead API (api_key in .env):
 *  - PART 1 (scan-missed.mjs): tracked replies Smartlead tied to a lead but
 *    categorised NON-positive (e.g. "Not Interested", blank) that are actually
 *    genuine (the mis-categorisation catch).
 *  - PART 2 (scan-untracked.mjs): GET /master-inbox/untracked-replies, i.e. replies
 *    that hit the inboxes but were never tied to any lead (prospect replied from
 *    a different address, inbound pitches, marketing). Scoped to the clients you
 *    configure via the cached account->client map (build-account-map.mjs).
 *
 * No IMAP, no mailbox credentials, no browser: Smartlead's own "Untracked" feed.
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE = 'https://server.smartlead.ai/api/v1';

// this file's own directory, so the repo root is found no matter what the
// current working directory is (important when used as a Claude skill)
const HERE = dirname(fileURLToPath(import.meta.url));

// ---- repo root + API key (.env searched upward from the code, then from cwd) ----
export function findUp(filename, start = HERE) {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, filename))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
export const ROOT = (() => {
  const r = findUp('.env') || findUp('.env', process.cwd());
  if (!r) { console.error('ERROR: could not find .env. Copy .env.example to .env (in the repo root) and set SMARTLEAD_API_KEY.'); process.exit(1); }
  return r;
})();
export const API_KEY = (() => {
  for (const l of readFileSync(join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^SMARTLEAD_API_KEY=(.*)$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  console.error('ERROR: SMARTLEAD_API_KEY not found in .env'); process.exit(1);
})();

// ---- config.json (clients to scope to, plus the work_email for the test lead) ----
export function loadConfig() {
  const f = join(ROOT, 'config.json');
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; }
}

// positive-sentiment categories per Smartlead (match the dashboard). A reply in
// one of these is already captured, so PART 1 only re-reads replies NOT in here.
export const POSITIVE_NAMES = new Set(['Interested', 'Meeting Request', 'Information Request']);

// durable data dir (map cache + dedup ledgers live here, under the repo)
export const DATA_DIR = join(ROOT, 'data');
export function ensureDataDir() { mkdirSync(DATA_DIR, { recursive: true }); return DATA_DIR; }

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getJson(path, params = {}, tries = 4) {
  const usp = new URLSearchParams({ ...params, api_key: API_KEY });
  for (let t = 0; t < tries; t++) {
    try {
      const res = await fetch(`${BASE}${path}?${usp}`, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } });
      if (res.status === 429) { await sleep(1500 * (t + 1)); continue; }
      const text = await res.text();
      if (!res.ok) return { _http_error: res.status, _body: text.slice(0, 120) };
      try { return JSON.parse(text); } catch { return {}; }
    } catch (e) { if (t === tries - 1) return { _fetch_error: String(e) }; await sleep(800 * (t + 1)); }
  }
}

// slugify a client name into a stable key
const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'client';

/**
 * The clients to scope the scans to.
 *   - If config.json has a non-empty `clients` array ([{ id, label }]), use it.
 *   - Otherwise fall back to EVERY client on the Smartlead account (GET /client/).
 * Returns an object: { slug: { id, label } }.
 */
export async function getClients() {
  const cfg = loadConfig();
  if (Array.isArray(cfg.clients) && cfg.clients.length) {
    const out = {};
    for (const c of cfg.clients) {
      if (c == null || c.id == null) continue;
      out[c.slug || slugify(c.label || c.name || c.id)] = { id: Number(c.id), label: c.label || c.name || String(c.id) };
    }
    if (Object.keys(out).length) return out;
  }
  // fall back to all clients on the account
  const list = await getJson('/client/');
  const arr = Array.isArray(list) ? list : (list?.data || []);
  const out = {};
  for (const c of arr) {
    if (c?.id == null) continue;
    out[slugify(c.name || c.id)] = { id: Number(c.id), label: c.name || String(c.id) };
  }
  return out;
}

// run async fn over items with bounded concurrency
export async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

// ---- text helpers ----
export function stripHtml(s) {
  return String(s || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[‌​ ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// cut off the quoted thread below a reply so we judge only what they wrote
export function topReply(text) {
  const t = stripHtml(text);
  const markers = [
    /\bOn\b.{0,80}\bwrote:/is,
    /\bFrom:\s.+?\bSent:/is,
    /-{2,}\s*Original Message\s*-{2,}/i,
    /_{5,}/,
    /\bFrom:\s.+?@.+?\b/i,
  ];
  let cut = t.length;
  for (const m of markers) { const r = t.match(m); if (r && r.index != null) cut = Math.min(cut, r.index); }
  return t.slice(0, cut).trim() || t;
}

export function emailAddr(s) {
  const m = String(s || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(s || '')).trim().toLowerCase();
}

// Deterministic noise filter: drop clear system / auto / delivery mail so the
// model only judges plausible human replies. Returns a reason string if noise,
// else null. Marketing/spam PITCHES are intentionally NOT dropped here: those
// need judgement (they look human), so they pass through to the model.
export function noiseReason({ from = '', subject = '', body = '' }) {
  const f = emailAddr(from) + ' ' + String(from).toLowerCase();
  const s = String(subject || '').toLowerCase();
  const b = String(body || '').toLowerCase();
  if (/dmarc|mailer-daemon|postmaster@|no-?reply|noreply|do-?not-?reply|donotreply|abuse@|bounce@|@bounce|notifications?@|mailer@|automated@/.test(f)) return 'system-sender';
  if (/report domain:|dmarc aggregate|submitter:|report-id:/.test(s)) return 'dmarc-report';
  if (/out of office|automatic reply|auto-?reply|automatic response|away from (the )?office|annual leave|on holiday|on leave|maternity leave|currently out of/.test(s)) return 'out-of-office';
  if (/undeliverable|delivery (status notification|has failed|failure)|mail delivery (failed|subsystem)|message blocked|quarantine|returned to sender|address not found/.test(s)) return 'delivery-failure';
  if (/^(read:|accepted:|declined:|tentative:|canceled:|cancelled:|invitation:|updated invitation:)/.test(s)) return 'calendar-receipt';
  if (/out of office|on annual leave|currently out of the office|i am out of office|i'm out of office|away on leave/.test(b) && b.length < 600) return 'out-of-office-body';
  if (/this is an automated message|do not reply to this email|this mailbox is not monitored/.test(b) && b.length < 500) return 'auto-body';
  return null;
}
