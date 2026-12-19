/**
 * Resolve Master Inbox links for PART 1 (tracked) leads.
 *
 * The Master Inbox opens a tracked reply at
 *   https://app.smartlead.ai/app/master-inbox?action=INBOX&leadMap=<campaign_lead_map_id>
 * where campaign_lead_map_id is NOT the global lead_id. It only comes from
 * GET /campaigns/{cid}/leads (which has no email filter), so we page the
 * campaign and match by email. To keep this cheap it is run ONLY for the
 * handful of leads the model KEEPS (not every candidate), and a persistent
 * per-campaign cache means each campaign is paged at most once.
 *
 *   node scripts/resolve-leadmap.mjs --in kept.json [--out out.json]
 *
 * kept.json: [{ "campaign_id": 4171967, "lead_email": "a@b.com", ... }, ...]
 * Output (stdout, or --out): the same objects, each with master_inbox_link
 * added (null + resolve_note when the lead could not be found).
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, sleep, ensureDataDir } from './lib.mjs';

const argv = process.argv.slice(2);
const getOpt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const IN = getOpt('in', null);
const OUT = getOpt('out', null);
if (!IN || !existsSync(IN)) { console.error('Pass --in <kept.json> (array of {campaign_id, lead_email}).'); process.exit(1); }

const items = JSON.parse(readFileSync(IN, 'utf8'));
const CACHE_FILE = join(ensureDataDir(), 'leadmap-cache.json');
const cache = existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {}; // {cid: {email: map_id}}
const INBOX = (map) => `https://app.smartlead.ai/app/master-inbox?action=INBOX&leadMap=${map}`;

// group wanted emails by campaign
const byCamp = {};
for (const it of items) {
  const cid = String(it.campaign_id);
  (byCamp[cid] ||= new Set()).add(String(it.lead_email).toLowerCase());
}

for (const [cid, wanted] of Object.entries(byCamp)) {
  cache[cid] ||= {};
  const missing = [...wanted].filter((e) => !(e in cache[cid]));
  if (!missing.length) continue;                 // all cached
  const need = new Set(missing);
  let off = 0; const limit = 100; let total = Infinity; let pages = 0;
  while (off < total && need.size && pages < 600) {
    const resp = await getJson(`/campaigns/${cid}/leads`, { offset: off, limit });
    if (resp?._http_error) break;
    total = resp.total_leads ?? 0;
    const rows = resp.data || [];
    for (const row of rows) {
      const em = (row.lead?.email || '').toLowerCase();
      if (em && row.campaign_lead_map_id) { cache[cid][em] = String(row.campaign_lead_map_id); need.delete(em); }
    }
    off += limit; pages++;
    if (rows.length < limit) break;
    await sleep(40);
  }
}
writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));

const out = items.map((it) => {
  const map = cache[String(it.campaign_id)]?.[String(it.lead_email).toLowerCase()] || null;
  return { ...it, master_inbox_link: map ? INBOX(map) : null, ...(map ? {} : { resolve_note: 'leadMap not found (lead may be newer than a stale cache, or in a different campaign)' }) };
});
const json = JSON.stringify(out, null, 2);
if (OUT) { writeFileSync(OUT, json); console.error(`Wrote ${OUT}`); } else { console.log(json); }
