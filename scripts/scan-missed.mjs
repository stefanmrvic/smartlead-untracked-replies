/**
 * PART 1 — mis-categorised tracked replies.
 *
 * Every reply Smartlead ties to a lead gets an auto-category. Genuine positives
 * sometimes land in a NON-positive bucket — e.g. a prospect who offered a call
 * filed as "Not Interested". This re-reads replies that are NOT already positive,
 * in the buckets where hidden positives actually turn up, and emits them for the
 * model to judge. Pure public API: no credentials.
 *
 *   client campaigns -> statistics?email_status=replied (paged)
 *     -> keep rows in window whose category is in REJUDGE (blank / Not Interested)
 *     -> /leads/?email= -> lead_id -> message-history -> real reply text
 *     -> drop auto noise -> candidate
 *
 *   node scripts/scan-missed.mjs [--days 7] [--rejudge "Not Interested,,Do Not Contact"]
 *
 * Writes data/candidates-missed.json and marks a ledger so nothing repeats.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getClients, POSITIVE_NAMES, getJson, mapPool, sleep, emailAddr, topReply, noiseReason, ensureDataDir } from './lib.mjs';

const CLIENTS = await getClients();

const argv = process.argv.slice(2);
const getOpt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DAYS = parseInt(getOpt('days', '7'), 10);
// categories to re-read. '' = blank/untriaged. Default targets where hidden
// positives actually appear; OOO / bounced are reliably auto so they're excluded.
const REJUDGE = new Set(getOpt('rejudge', 'Not Interested,').split(',').map((s) => s.trim()));
const STATUS = new Set(getOpt('status', 'ACTIVE,PAUSED,COMPLETED').split(',').map((s) => s.trim().toUpperCase()));

const DIR = ensureDataDir();
const LEDGER_FILE = join(DIR, 'ledger-missed.json');
const OUT_FILE = join(DIR, 'candidates-missed.json');
const ledger = existsSync(LEDGER_FILE) ? JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) : { ids: {}, updated_at: null };
ledger.ids ||= {};

const windowStart = Date.now() - DAYS * 864e5;

async function repliedRows(cid) {
  const out = []; let offset = 0; const limit = 100; let total = Infinity;
  while (offset < total) {
    const p = await getJson(`/campaigns/${cid}/statistics`, { offset, limit, email_status: 'replied' });
    if (!p || p._http_error) break;
    total = parseInt(p.total_stats ?? '0', 10) || 0;
    const d = p.data ?? [];
    out.push(...d);
    offset += limit;
    if (d.length < limit) break;
    await sleep(60);
  }
  return out;
}

const all = await getJson('/campaigns');
if (!Array.isArray(all)) { console.error('Failed to list campaigns:', all); process.exit(1); }

const candidates = [];
const scannedIds = {};
let totalReplied = 0, inBucket = 0, seen = 0, noise = 0, noText = 0;

for (const [slug, client] of Object.entries(CLIENTS)) {
  const camps = all.filter((c) => c.client_id === client.id && STATUS.has(String(c.status).toUpperCase()));
  process.stderr.write(`${client.label}: ${camps.length} campaigns ...\n`);

  // 1) gather candidate rows (non-positive, in REJUDGE bucket, in window) across campaigns
  const rowsPerCamp = await mapPool(camps, 6, async (c) => {
    const rows = await repliedRows(c.id);
    const hits = [];
    for (const r of rows) {
      if (!r.reply_time) continue;
      totalReplied++;
      const cat = r.lead_category || '';
      if (POSITIVE_NAMES.has(cat)) continue;         // already captured
      if (!REJUDGE.has(cat)) continue;               // not a bucket we re-judge
      const t = new Date(r.reply_time).getTime();
      if (t < windowStart) continue;
      inBucket++;
      const key = `${c.id}:${emailAddr(r.lead_email)}:${r.reply_time}`;
      if (ledger.ids[key]) { seen++; continue; }
      hits.push({ row: r, campaign: c, key });
    }
    return hits;
  });
  const hits = rowsPerCamp.flat();

  // 2) fetch real reply text for each candidate (lead lookup -> message-history)
  await mapPool(hits, 5, async ({ row, campaign, key }) => {
    scannedIds[key] = row.reply_time;
    const le = await getJson('/leads/', { email: row.lead_email });
    const leadId = le?.id;
    if (!leadId) { noText++; return; }
    const mh = await getJson(`/campaigns/${campaign.id}/leads/${leadId}/message-history`);
    const hist = mh?.history || [];
    const le_lc = String(row.lead_email).toLowerCase();
    const replies = hist.filter((h) => String(h.type).toUpperCase() === 'REPLY' || (h.from && h.from.toLowerCase().includes(le_lc)));
    const rep = replies[replies.length - 1] || hist[hist.length - 1];
    const body = topReply(rep?.email_body);
    if (!body) { noText++; return; }
    const nr = noiseReason({ from: row.lead_email, subject: rep?.subject, body });
    if (nr) { noise++; return; }
    candidates.push({
      part: 'miscategorized',
      client: client.label,
      client_slug: slug,
      current_category: row.lead_category || '(blank)',
      campaign: campaign.name,
      campaign_id: campaign.id,
      lead_name: row.lead_name,
      lead_email: row.lead_email,
      lead_id: leadId,
      reply_time: row.reply_time,
      subject: rep?.subject || '',
      body: body.slice(0, 700),
      key,
    });
  });
}

candidates.sort((a, b) => new Date(b.reply_time) - new Date(a.reply_time));
writeFileSync(OUT_FILE, JSON.stringify({ generated_at: new Date().toISOString(), window_days: DAYS, rejudge_categories: [...REJUDGE], candidates }, null, 2));

// commit ledger
for (const [k, dt] of Object.entries(scannedIds)) ledger.ids[k] = dt;
const prune = Date.now() - (DAYS + 21) * 864e5;
for (const [k, dt] of Object.entries(ledger.ids)) { if (new Date(dt).getTime() < prune) delete ledger.ids[k]; }
ledger.updated_at = new Date().toISOString();
writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2));

const byClient = {};
for (const c of candidates) byClient[c.client_slug] = (byClient[c.client_slug] || 0) + 1;
console.log(`MISCATEGORIZED scan — last ${DAYS}d, re-judging categories [${[...REJUDGE].map((x) => x || '(blank)').join(', ')}]`);
console.log(`  replied rows scanned=${totalReplied}  in-bucket=${inBucket}  already-seen=${seen}  no-text=${noText}  noise=${noise}  NEW CANDIDATES=${candidates.length}`);
for (const [slug, c] of Object.entries(CLIENTS)) console.log(`    ${c.label}: ${byClient[slug] || 0}`);
console.log(`Candidates written to: ${OUT_FILE}`);
