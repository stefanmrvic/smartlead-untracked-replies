/**
 * PART 2 — untracked replies (Smartlead's "Untracked" feed).
 *
 * GET /master-inbox/untracked-replies returns every reply that hit the inboxes
 * but was NEVER tied to a campaign lead: prospects replying from a different
 * address, inbound pitches, marketing blasts, and system mail. It is account-
 * wide and newest-first; we page until the window cutoff, scope to the configured
 * clients by account_id (cached map), drop clear system/auto noise
 * deterministically, dedup against a ledger, and emit the plausible-human
 * survivors for the model to judge (genuine positive/neutral vs pitch/junk).
 *
 *   node scripts/scan-untracked.mjs [--days 45] [--max-pages 750]
 *
 * Writes data/candidates-untracked.json and prints a summary. Marks everything
 * it scanned (for configured clients) into ledger-untracked.json so nothing is
 * reported twice.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getClients, getJson, sleep, emailAddr, topReply, noiseReason, ensureDataDir } from './lib.mjs';

const CLIENTS = await getClients();

const argv = process.argv.slice(2);
const getOpt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
// Untracked replies are never auto-triaged, so they pile up unaddressed for
// weeks. A short window misses the backlog, so the default sweeps the whole
// retained feed (~1.5 months); the ledger stops anything being reported twice.
const DAYS = parseInt(getOpt('days', '45'), 10);
const MAX_PAGES = parseInt(getOpt('max-pages', '750'), 10);

const DIR = ensureDataDir();
const MAP_FILE = join(DIR, 'account-client-map.json');
const LEDGER_FILE = join(DIR, 'ledger-untracked.json');
const OUT_FILE = join(DIR, 'candidates-untracked.json');

if (!existsSync(MAP_FILE)) { console.error('Missing account map. Run scripts/build-account-map.mjs first.'); process.exit(1); }
const mapFile = JSON.parse(readFileSync(MAP_FILE, 'utf8'));
const accountMap = mapFile.map;              // account_id -> [slug]
const domainToSlug = {};                     // sending domain -> [slug] (scoping-gap fallback)
for (const [slug, doms] of Object.entries(mapFile.domains || {})) for (const d of doms) (domainToSlug[d] ||= []).push(slug);
const recipDomain = (s) => { const m = String(s).match(/<([^>]+)>/); return (m ? m[1] : String(s)).split('@')[1]?.toLowerCase().replace(/[>\s]/g, '') || ''; };

const ledger = existsSync(LEDGER_FILE) ? JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) : { ids: {}, updated_at: null };
ledger.ids ||= {};

const cutoff = Date.now() - DAYS * 864e5;
const unwrap = (j) => j?.data?.data || {};

// ---- page untracked replies newest-first until we pass the window ----
let off = 0, pages = 0;
const inWindow = [];
let totalCount = null;
while (pages < MAX_PAGES) {
  const d = unwrap(await getJson('/master-inbox/untracked-replies', { offset: off, limit: 100 }));
  if (totalCount == null) totalCount = d.totalCount;
  const reps = d.replies || [];
  if (!reps.length) break;
  for (const r of reps) {
    if (new Date(r.reply_picked_time).getTime() >= cutoff) inWindow.push(r);
  }
  const oldest = new Date(reps[reps.length - 1].reply_picked_time).getTime();
  pages++; off += 100;
  if (oldest < cutoff) break;
  await sleep(120);
}

// ---- scope to configured clients, dedup, noise-filter ----
const candidates = [];
let scopedOut = 0, seen = 0, noise = 0;
const scannedIds = {}; // our-client reply ids seen this run -> date (to mark in ledger)
const perClientNoise = {};
for (const r of inWindow) {
  // scope by the account_id map, falling back to the recipient's sending domain
  // (catches mailboxes that aren't attached to a current campaign)
  let slugs = accountMap[String(r.account_id)];
  if (!slugs || !slugs.length) slugs = domainToSlug[recipDomain(r.recipient_detail)];
  if (!slugs || !slugs.length) { scopedOut++; continue; }   // belongs to another client
  const id = r.id;
  if (ledger.ids[id]) { seen++; continue; }
  scannedIds[id] = r.reply_picked_time;
  const body = topReply(r.visible_text);
  const nr = noiseReason({ from: r.sender_detail, subject: r.subject, body });
  if (nr) { noise++; for (const s of slugs) perClientNoise[s] = (perClientNoise[s] || 0) + 1; continue; }
  candidates.push({
    part: 'untracked',
    clients: slugs.map((s) => CLIENTS[s]?.label || s),
    client_slugs: slugs,
    id,
    message_id: r.message_id,
    reply_picked_time: r.reply_picked_time,
    from: r.sender_detail,
    from_email: emailAddr(r.sender_detail),
    recipient: r.recipient_detail,
    subject: r.subject,
    body: body.slice(0, 700),
    // deep link straight to this reply in Smartlead's Master Inbox Untracked view
    master_inbox_link: `https://app.smartlead.ai/app/master-inbox?action=UNTRACKED_REPLIES&untrackedReplyId=${id}`,
  });
}

candidates.sort((a, b) => new Date(b.reply_picked_time) - new Date(a.reply_picked_time));
writeFileSync(OUT_FILE, JSON.stringify({ generated_at: new Date().toISOString(), window_days: DAYS, total_untracked_all_time: totalCount, candidates }, null, 2));

// ---- commit ledger: mark everything scanned for our clients (incl. noise) ----
for (const [id, dt] of Object.entries(scannedIds)) ledger.ids[id] = dt;
const prune = Date.now() - (DAYS + 21) * 864e5;
for (const [id, dt] of Object.entries(ledger.ids)) { if (new Date(dt).getTime() < prune) delete ledger.ids[id]; }
ledger.updated_at = new Date().toISOString();
writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2));

// ---- report ----
const byClient = {};
for (const c of candidates) for (const s of c.client_slugs) byClient[s] = (byClient[s] || 0) + 1;
console.log(`UNTRACKED scan — last ${DAYS}d (paged ${pages}, ${inWindow.length} in window, ${totalCount} untracked all-time)`);
console.log(`  configured clients: scopedOut(other clients)=${scopedOut}  already-seen=${seen}  noise-dropped=${noise}  NEW CANDIDATES=${candidates.length}`);
for (const [slug, c] of Object.entries(CLIENTS)) {
  console.log(`    ${c.label}: ${byClient[slug] || 0} candidates  (noise ${perClientNoise[slug] || 0})`);
}
console.log(`Candidates written to: ${OUT_FILE}`);
