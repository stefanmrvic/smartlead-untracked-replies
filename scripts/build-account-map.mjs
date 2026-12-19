/**
 * Build/refresh the account_id -> client map used to scope PART 2 (untracked
 * replies) to your configured clients. The untracked endpoint is account-wide
 * (tens of thousands of replies across EVERY client on the account); the only
 * way to tell which belong to yours is the email account (mailbox) the reply
 * landed in.
 *
 *   for each client -> its campaigns -> /campaigns/{id}/email-accounts
 *     -> account_id belongs to that client
 *
 * Cached to data/account-client-map.json. Refresh weekly (new mailboxes /
 * campaigns get added). Usage:
 *   node scripts/build-account-map.mjs            # build if missing/stale (>7d)
 *   node scripts/build-account-map.mjs --force    # always rebuild
 */
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClients, getJson, mapPool, ensureDataDir, sleep } from './lib.mjs';

const CLIENTS = await getClients();
if (!Object.keys(CLIENTS).length) { console.error('No clients resolved. Add a `clients` array to config.json or check the API key.'); process.exit(1); }

const FORCE = process.argv.includes('--force');
const OUT = join(ensureDataDir(), 'account-client-map.json');
const STALE_MS = 7 * 864e5;

if (!FORCE && existsSync(OUT)) {
  try {
    const prev = JSON.parse(readFileSync(OUT, 'utf8'));
    if (prev.built_at && Date.now() - Date.parse(prev.built_at) < STALE_MS) {
      console.log(`Map is fresh (built ${prev.built_at}); ${Object.keys(prev.map).length} accounts. Use --force to rebuild.`);
      process.exit(0);
    }
  } catch { /* fall through to rebuild */ }
}

const all = await getJson('/campaigns');
if (!Array.isArray(all)) { console.error('Failed to list campaigns:', all); process.exit(1); }

const map = {}; // account_id -> [client slug,...]
let totalCamps = 0;
for (const [slug, c] of Object.entries(CLIENTS)) {
  const camps = all.filter((x) => x.client_id === c.id);
  totalCamps += camps.length;
  process.stderr.write(`${c.label}: ${camps.length} campaigns ... `);
  await mapPool(camps, 8, async (camp) => {
    await sleep(40);
    const ea = await getJson(`/campaigns/${camp.id}/email-accounts`);
    if (Array.isArray(ea)) {
      for (const a of ea) {
        const id = String(a.id);
        (map[id] ||= []);
        if (!map[id].includes(slug)) map[id].push(slug);
      }
    }
  });
  process.stderr.write(`done (${Object.keys(map).length} accounts so far)\n`);
}

// Collect each client's sending domains from the global email-accounts list, so
// untracked replies can be scoped by recipient domain too. This catches client
// mailboxes that are NOT attached to a current campaign (a scoping gap that can
// otherwise drop a chunk of untracked replies): the mailbox id is unknown to the
// campaign-derived map, but its domain is a known client domain.
process.stderr.write('Collecting client sending domains ...\n');
const acctDomain = {};
let eaoff = 0;
while (true) {
  const ea = await getJson('/email-accounts', { offset: eaoff, limit: 100 });
  if (!Array.isArray(ea) || !ea.length) break;
  for (const a of ea) { const d = String(a.from_email || '').split('@')[1]?.toLowerCase(); if (d) acctDomain[String(a.id)] = d; }
  if (ea.length < 100) break;
  eaoff += 100;
}
const domainSets = {};
for (const [id, slugs] of Object.entries(map)) {
  const d = acctDomain[id];
  if (!d) continue;
  for (const s of slugs) (domainSets[s] ||= new Set()).add(d);
}
// drop any domain shared by >1 client (ambiguous) so domain scoping never cross-tags
const domainOwners = {};
for (const [s, set] of Object.entries(domainSets)) for (const d of set) (domainOwners[d] ||= new Set()).add(s);
const domains = {};
for (const [s, set] of Object.entries(domainSets)) domains[s] = [...set].filter((d) => domainOwners[d].size === 1).sort();

writeFileSync(OUT, JSON.stringify({ built_at: new Date().toISOString(), clients: CLIENTS, campaigns_scanned: totalCamps, map, domains }, null, 2));
const domCount = Object.values(domains).reduce((n, a) => n + a.length, 0);
console.log(`Wrote ${OUT}\n  ${Object.keys(map).length} mailboxes across ${totalCamps} campaigns, ${domCount} sending domains, for ${Object.keys(CLIENTS).length} clients.`);
