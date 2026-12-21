#!/usr/bin/env node
/**
 * Attach an untracked reply to a lead so it can be answered from the Master Inbox.
 * The lead must already have a SENT email (see the README: the test-lead step).
 *
 *   node scripts/associate-reply.mjs --campaign <id> --leadmap <id> --reply <untrackedReplyId>
 *
 * Reads SMARTLEAD_API_KEY from .env. Prints the API result and, on success, the
 * tracked Master Inbox link for that lead.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
function findUp(file, start = HERE) {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, file))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
const root = findUp('.env') || findUp('.env', process.cwd());
if (!root) { console.error('Could not find .env (copy .env.example to .env in the repo root).'); process.exit(1); }
const key = (() => {
  for (const l of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^SMARTLEAD_API_KEY=(.*)$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  console.error('SMARTLEAD_API_KEY not found in .env'); process.exit(1);
})();

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : null; };
const emailCampaignId = Number(opt('campaign'));
const leadMapId = Number(opt('leadmap'));
const untrackedReplyId = opt('reply');
if (!emailCampaignId || !leadMapId || !untrackedReplyId) {
  console.error('Usage: node scripts/associate-reply.mjs --campaign <id> --leadmap <id> --reply <untrackedReplyId>');
  process.exit(1);
}

const url = `https://server.smartlead.ai/api/v1/master-inbox/untracked-replies/associate-to-lead?api_key=${key}`;
const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ emailCampaignId, leadMapId, untrackedReplyId }),
});
const text = await res.text();
let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
console.log(JSON.stringify(json, null, 2));
if (json && (json.sucess === true || json.success === true)) {
  console.log(`\nReply in Master Inbox: https://app.smartlead.ai/app/master-inbox?action=INBOX&leadMap=${leadMapId}`);
  console.log('Note: the campaign holding this lead must be ACTIVE for the thread to open.');
} else {
  console.error('\nAssociation did not succeed. If the message is "No sent email", the lead has never sent, so create the test lead first (see the README).');
  process.exit(2);
}
