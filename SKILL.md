---
name: smartlead-untracked-replies
description: >-
  Recover genuine cold-email replies that slip past Smartlead reporting, then
  make each one answerable from the Master Inbox. Two feeds, both pure public
  Smartlead API (no IMAP, no mailbox passwords, no browser): Untracked replies
  (a prospect replied from a different address, so it was never tied to a lead)
  and mis-categorised tracked replies (a real "wants a call" filed as Not
  Interested or left blank). The skill scans both feeds, drops the obvious
  system/auto noise, and hands you plausible-human candidates to judge as
  positive / neutral / untracked / junk; then it can assign a recovered untracked
  reply to a lead so you can answer it from the Master Inbox. Use when the user
  says "find my missed replies", "scan untracked", "recover Smartlead replies",
  "who replied that I missed", or "assign this reply so I can answer it".
---

# Smartlead untracked + mis-categorised reply recovery

Find the genuine replies normal Smartlead reporting never shows, judge them, then
make each one answerable from the Master Inbox. Everything runs on the public
Smartlead API key (`SMARTLEAD_API_KEY` in `.env`). No IMAP, no mailbox passwords,
no browser.

Scripts live in this skill's own `scripts/` folder and find `.env` / `config.json`
relative to the code, so they work from any working directory.

## One-time setup (do this before the first scan)

1. Confirm `.env` exists in the repo root with `SMARTLEAD_API_KEY=...`
   (copy `.env.example` → `.env` if not). Get the key from Smartlead →
   Settings → API & Webhooks.
2. Confirm `config.json` exists (copy `config.example.json` → `config.json`):
   - `clients`: the Smartlead `client_id`s to scope to. Empty array = all clients.
   - `work_email`: where the one test email lands (only needed for the
     direct-reply step below).
3. Never print or commit the API key or the work email; both are git-ignored.

If `.env` or `config.json` is missing, tell the user exactly which, and how to
create it, before scanning.

## The two feeds

**Untracked** (`scripts/scan-untracked.mjs`). `GET /master-inbox/untracked-replies`
returns every reply that hit the inboxes but was never tied to a lead: prospects
who replied from a different address, plus inbound pitches and marketing. It's
account-wide, so it is scoped to the configured clients by the mailbox the reply
landed in (`scripts/build-account-map.mjs` builds that map).

**Mis-categorised** (`scripts/scan-missed.mjs`). Every reply Smartlead ties to a
lead gets an auto-category. Genuine positives sometimes land in a non-positive
bucket (a CEO who offered a call filed as **Not Interested**). This re-reads
replies that are NOT already positive and emits them to judge.

## Run a scan

```
node scripts/build-account-map.mjs        # mailbox→client map (cached; --force to rebuild)
node scripts/scan-untracked.mjs --days 45 # untracked feed
node scripts/scan-missed.mjs --days 30    # mis-categorised feed
```

The scripts are deterministic and **free** (read-only API — no credits). They drop
obvious system mail (bounces, OOO, auto-replies) and write survivors to
`data/candidates-untracked.json` and `data/candidates-missed.json`. A per-run
ledger means nothing is ever reported twice.

## Judge every candidate (you, the model, do this)

For each candidate read the reply body and label it:

- **positive** — genuine interest: wants a call, asks pricing, "yes send me more".
- **neutral** — soft/future ("not right now, try next quarter"), a referral,
  "keep me in mind", a plain gatekeeper forward with no interest shown.
- **untracked** — a genuine reply from the untracked feed (real prospect, often a
  forwarded colleague, asking to learn more or book a call).
- **junk** — drop it. Auto-replies, OOO, left-company redirects, inbound sales
  pitches, newsletters, phishing. Be strict: these are the bulk.

## Build the report, grouped by client

For each client show **Positives, Neutral, Untracked**, only sections that have at
least one lead. Give the name, email, a short reply snippet, and the direct Master
Inbox link:

- tracked: `https://app.smartlead.ai/app/master-inbox?action=INBOX&leadMap=<campaign_lead_map_id>`
- untracked: `https://app.smartlead.ai/app/master-inbox?action=UNTRACKED_REPLIES&untrackedReplyId=<id>`

Resolve `campaign_lead_map_id` for kept tracked leads with
`node scripts/resolve-leadmap.mjs --in kept.json`.

## Assign an untracked reply so it can be answered

A tracked reply already threads to a lead. An **untracked** reply is tied to no
lead, so Smartlead won't let you answer it until it's attached to a lead that has
already **sent** an email.

1. Find the lead you already emailed at that prospect's company (match the reply's
   company domain against that client's campaign leads). If one exists, use its
   `campaign_lead_map_id`.
2. If none exists, create a throwaway test lead plus-addressed to `work_email`
   (e.g. `recover+1@yourcompany.com`) in an ACTIVE holding campaign so it sends one
   email — that gives the lead a sent email. (This is the one test email the user
   should expect.)
3. Associate:

   ```
   node scripts/associate-reply.mjs --campaign <id> --leadmap <map_id> --reply <untrackedReplyId>
   ```

   Success returns `{ "sucess": true, ... }` (their typo). The reply is now tied to
   the lead and answerable from the Master Inbox; the reply goes from your original
   sending mailbox back to the real prospect.

Caveats to say plainly:
- The campaign holding the association must stay ACTIVE or the thread won't open.
- Associating to a lead with no sent email fails with "No sent email" — that's why
  the test-lead step exists.
- Only associate genuine replies. Never attach junk.

## House rules

- Positive-reply rates are written as `1:N`, never a percentage.
- Give links as plain clickable links, never code blocks.
- Never print or commit the API key; it stays in `.env`.
- Only spend-free, read-only calls here. Stop and ask only if genuinely blocked.
