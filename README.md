# Smartlead Untracked Replies

Recover the genuine replies that normal Smartlead reporting never shows you — then
make each one answerable straight from the Master Inbox.

Cold-email replies leak in two ways:

1. **Untracked replies** — a prospect replies from a *different* address than the
   one you emailed (a colleague, a forwarded gatekeeper, a personal gmail), so
   Smartlead never ties the reply to a lead. It lands in the account-wide
   **Untracked** feed and is never triaged, so warm replies sit there for weeks.
2. **Mis-categorised replies** — a reply that *is* tied to a lead but got the wrong
   auto-category: a genuine "yes, let's book a call" filed as **Not Interested** or
   left blank.

This tool sweeps both feeds, drops the obvious system/auto noise deterministically,
and hands you the plausible-human survivors to judge. For the real positives it can
then **associate** an untracked reply to a lead so you can reply from the Master
Inbox as if it had tracked normally.

Everything runs on the **public Smartlead API**. No IMAP, no mailbox passwords, no
browser automation.

---

## Setup

Requires **Node.js 18+** (uses the built-in `fetch`). No `npm install` needed — the
scripts have zero dependencies.

```bash
git clone <this-repo>
cd smartlead-untracked-replies

cp .env.example .env            # then paste your Smartlead API key
cp config.example.json config.json
```

Edit **`.env`**:

```
SMARTLEAD_API_KEY=your_key_here
```

(Get it from Smartlead → Settings → API & Webhooks.)

Edit **`config.json`**:

```json
{
  "work_email": "you@yourcompany.com",
  "clients": [
    { "id": 123456, "label": "Client A" },
    { "id": 234567, "label": "Client B" }
  ]
}
```

- **`clients`** — the Smartlead `client_id`s you want to scope the scans to. Leave
  the array empty to scan **every** client on the account.
- **`work_email`** — only needed for the direct-reply step (see below). It never
  gets hardcoded anywhere; it lives in `config.json`, which is git-ignored.

Both `.env` and `config.json` are git-ignored — your key, email and client list
never get committed.

---

## Usage

```bash
# 1. Build the mailbox -> client map (cached; rebuild weekly with --force)
node scripts/build-account-map.mjs

# 2. Untracked feed (prospects who replied from another address)
node scripts/scan-untracked.mjs --days 45

# 3. Mis-categorised feed (genuine positives filed in the wrong bucket)
node scripts/scan-missed.mjs --days 30
```

Each scan writes its survivors to `data/candidates-*.json` and keeps a ledger so
nothing is ever reported twice across runs. The scripts are **read-only and free**
(no credits spent) — they only ever GET.

Then **judge** the candidates in `data/`: read each reply body and decide
positive / neutral / untracked / junk. Be strict — auto-replies, out-of-office,
left-company redirects, inbound sales pitches and newsletters are the bulk, and
they get dropped. (If you run this inside an AI coding agent, that judging step is
where the model earns its keep.)

Each candidate carries a direct Master Inbox link:

- tracked: `…/master-inbox?action=INBOX&leadMap=<campaign_lead_map_id>`
- untracked: `…/master-inbox?action=UNTRACKED_REPLIES&untrackedReplyId=<id>`

---

## Answering an untracked reply (the direct-reply step)

A tracked reply already threads to a lead, so its Master Inbox link just works. An
**untracked** reply is tied to no lead, so Smartlead won't let you reply until it is
attached to a lead that has already **sent** an email. The flow:

1. Find the lead you already emailed at that prospect's company (match the reply's
   company domain against that client's campaign leads). If one exists, use its
   `campaign_lead_map_id`.
2. If none exists, create a throwaway **test lead** — plus-addressed to your
   `work_email` (e.g. `recover+1@yourcompany.com`) — in an **active** holding
   campaign so it sends one email to you. That gives the lead a sent email. (This is
   the one test email you'll see land in your inbox.)
3. Associate the untracked reply to that lead:

   ```bash
   node scripts/associate-reply.mjs \
     --campaign <campaign_id> \
     --leadmap  <campaign_lead_map_id> \
     --reply    <untrackedReplyId>
   ```

   On success the reply is tied to the lead and you can open and answer it from the
   Master Inbox — your reply goes from your original sending mailbox back to the
   real prospect.

**Caveats** (the script will tell you these too):

- The campaign holding the association must stay **ACTIVE** or the thread won't open.
- Associating to a lead with no sent email fails with "No sent email" — that's
  exactly why the test-lead step exists.
- Only ever associate **genuine** replies. Never attach junk.

---

## Use it as a Claude Code skill

This repo doubles as a [Claude Code](https://claude.com/claude-code) skill — it
ships a `SKILL.md`, so Claude can drive the whole flow (scan → judge each reply →
assign recovered untracked replies) for you in plain language.

Install it as a personal skill:

```bash
git clone git@github.com:stefanmrvic/smartlead-untracked-replies.git \
  ~/.claude/skills/smartlead-untracked-replies

cd ~/.claude/skills/smartlead-untracked-replies
cp .env.example .env            # paste your Smartlead API key
cp config.example.json config.json   # set your client ids (+ work_email)
```

(Or drop the same folder under a project's `.claude/skills/` to scope it to one
repo.) The scripts find `.env`/`config.json` next to the code, so it works from
any directory.

Then just ask Claude things like **"scan my untracked Smartlead replies"**,
**"who replied that I missed?"**, or **"assign this reply so I can answer it."**
Claude reads `SKILL.md`, runs the scans, judges each candidate, and hands back a
per-client report with Master Inbox links. The scans are read-only and spend no
credits.

## How it works

| Script | What it does |
| --- | --- |
| `scripts/build-account-map.mjs` | Maps each mailbox (`account_id`) + sending domain to its client, so the account-wide untracked feed can be scoped to your clients. Cached in `data/`. |
| `scripts/scan-untracked.mjs` | Pages the Untracked feed newest-first within a window, scopes to your clients, drops system/auto noise, dedups, emits candidates. |
| `scripts/scan-missed.mjs` | Re-reads tracked replies in non-positive buckets, pulls the real reply text, emits the ones worth a second look. |
| `scripts/resolve-leadmap.mjs` | Resolves the `campaign_lead_map_id` (for Master Inbox links) for a short list of kept leads. |
| `scripts/associate-reply.mjs` | Attaches one untracked reply to a lead so it can be answered from the Master Inbox. |
| `scripts/lib.mjs` | Shared helpers: API client, client loader, HTML/quote stripping, the noise filter. |

## Notes

- Positive-reply rates read best as a ratio `1:N` (one positive per N contacted),
  not a percentage.
- The API key stays in `.env` and is never printed or committed.
- `data/` holds only generated caches/ledgers and is git-ignored apart from
  `.gitkeep`.

## License

MIT — see [LICENSE](LICENSE).
