# discord-feedback-to-issues

Friends click one button on a pinned panel in Discord, fill in a short form, and a labelled
GitHub issue appears in the right repo for triage.

```
  Mod feedback
  Found a bug, have an idea, or want to say something about a mod? Click below, pick the
  mod and the kind of feedback, give it a title, and it becomes a GitHub issue.
  You can attach up to 3 screenshots.

  [ 📝 Submit feedback ]

      ┌─ Mod feedback ──────────────────────────┐
      │ Which mod?            [ Spire QoL     ▾ ] │  <- friendly names from projects.json,
      │ What kind of feedback? [ Bug          ▾ ] │     plus "Mod ideas" for the ideas repo
      │ Title                 [______________]   │  <- required
      │ Details (optional)    [              ]   │
      │ Screenshots (optional) [ + add files ]   │
      └──────────────────────────────────────────┘
```

Only the title is required. A one-line report is a fine report; a required details box just
gets filled with "the summary" and "idk".

The feedback channel is read-only: members cannot type in it, only click. Discord requires
**Send Messages** to run a slash command, so commands cannot give you a locked channel
([discord-api-docs #5097](https://github.com/discord/discord-api-docs/discussions/5097));
buttons and modals have no such requirement. The only slash command is `/panel`, which an
admin runs once to post the panel.

## How it works

```
discord ──signed POST──> cloudflare worker ──> github rest api
                          │ 1. verify ed25519 signature (+ 5 min freshness)
                          │ 2. gate: allowlisted guild, allowlisted channel
                          │ 3. /panel  -> check manage server, post the one-button panel
                          │ 4. button  -> open the modal (mod + type dropdowns, title, details, files)
                          │ 5. submit  -> re-validate mod + type, rate limit, defer (3s deadline)
                          │ 6. waitUntil: create issue, commit screenshots under its number,
                          │    embed them, edit reply, announce
```

- **No always-on bot.** Discord calls the worker over HTTPS (interactions endpoint), so
  there is no gateway connection, no privileged message-content intent, and the free
  Workers tier covers it.
- **Stateless.** No database/KV. The mod and feedback type ride in the dropdown values and
  are re-validated against `projects.json` on submit. The panel message stores nothing, so
  it never expires.
- **Two runtime credentials only.** The Discord public key (not secret) and a GitHub
  fine-grained PAT. The Discord bot token is used only by the local register script.
- **Screenshots survive.** Discord CDN links are signed and expire, so each image is
  downloaded during the interaction, checked to really be an image, committed to a
  dedicated attachments repo, and embedded in the issue from there.

## Security model

| Threat | Control |
| --- | --- |
| Forged requests to the public URL | Ed25519 verification on the raw body; 401 on any failure |
| Replay of a captured request | Timestamp must be within 5 minutes |
| Someone installs the app in their own server | `ALLOWED_GUILD_IDS` fails closed; `/panel` is guild-scoped |
| Members posting the panel / running `/panel` | Registered admin-only, and the worker re-checks the Manage Server bit |
| Issues filed to arbitrary repos | Repo comes only from `projects.json`; a tampered custom id or dropdown value is refused before any GitHub call |
| Leaked GitHub token | Fine-grained PAT limited to the allowlisted repos: Issues read/write, plus Contents read/write (used only on the attachments repo) |
| Hostile uploads | Only Discord CDN hosts are fetched; type and extension come from magic bytes (png/jpg/gif/webp), never the client; 8 MB cap, 3 files per report |
| Spam | Per-user rate limit (3/min), Discord modal length caps |
| `@mention` abuse | GitHub mentions neutralized; Discord replies use `allowed_mentions: none` |
| Lost write-ups | Every failure path echoes the user's text back to them privately |

## Setup

### 1. Discord application

1. <https://discord.com/developers/applications> → **New Application**.
2. **General Information**: copy **Application ID** and **Public Key**.
3. **Bot** → **Reset Token**, copy it (register script only). No intents needed.
4. **Installation**: install context **Guild Install** only, scope `applications.commands`
   only. No `bot` scope or permissions: the panel, replies, and announcements are interaction
   responses and followups, which need neither. Open the install link and add it to your server.
5. In Discord, enable Developer Mode (Settings → Advanced), then right-click to copy the
   **server ID** and the ID of your feedback channel.

### 2. GitHub

1. The ideas repo already exists: <https://github.com/ADyer-dev/sts2-mod-ideas> (private).
2. Create an empty **attachments repo** for screenshots (for example
   `ADyer-dev/sts2-feedback-attachments`) with one initial commit so it has a default branch.
   Private is fine: GitHub renders the embedded images for anyone who can see that repo, which
   for a private repo is you and its collaborators. Make it public if the mod repos are public
   and you want screenshots visible to everyone who can read the issues.
3. Settings → Developer settings → **Fine-grained tokens** → generate:
   - Repository access: **Only select repositories** → every repo in `projects.json`,
     including the attachments repo
   - Permissions: **Issues: Read and write** and **Contents: Read and write** (Metadata: read
     is added automatically). Nothing else. Contents write is only used on the attachments
     repo, but a fine-grained PAT applies one permission set to every selected repo, so it
     also covers the mod repos. Branch protection on the mod repos' default branches limits
     what a leaked token could do there; omit `attachments` from `projects.json` and drop
     Contents write if you would rather not widen the token at all.
   - Set an expiry and a calendar reminder; when it lapses, submissions fail with a logged 401.
4. Edit `projects.json` so it lists exactly the repos you selected.

### 3. Configure and deploy

```bash
npm install
cp .dev.vars.example .dev.vars        # fill in all four values

# set DISCORD_PUBLIC_KEY, ALLOWED_GUILD_IDS, ALLOWED_CHANNEL_IDS in wrangler.jsonc, then:
npx wrangler login
npx wrangler secret put GITHUB_TOKEN
npm run deploy                         # prints https://discord-feedback-to-issues.<you>.workers.dev
npm run register                       # registers /panel in your server (and removes the
                                       # old /feedback and /idea if you had an earlier version)
                                       # (npm run register -- --print previews the payload)
```

Finally, paste the worker URL into the Discord app's **General Information →
Interactions Endpoint URL** and save. Discord sends a signed ping plus a deliberately
bad signature; saving succeeds only if both are handled correctly.

### 4. Read-only channel with a button panel

1. In the feedback channel, run `/panel` as a server admin. A message with the **Submit
   feedback** button appears. **Pin it.**
2. Channel permissions for `@everyone`: deny **Send Messages**, **Send Messages in Threads**,
   **Create Public Threads**, **Create Private Threads**, and optionally **Add Reactions**.
   Keep **View Channel** and **Read Message History** allowed. Admins bypass the deny, which
   is why `/panel` still works there for you.
3. If you had an AutoMod "block everything" rule as a stopgap, remove it.
4. Optional tidiness: **Server Settings → Integrations →** your app **→ Manage** → restrict
   `/panel` to the feedback channel so it does not show up in the `/` picker elsewhere.
   `ALLOWED_CHANNEL_IDS` already makes the worker refuse other channels.

Editing `projects.json` and redeploying updates the mod dropdown without reposting the
panel; only `/panel` itself needs `npm run register` again if its definition changes.

### 5. Try it (with a non-admin account)

Click **Submit feedback**, pick a mod and a type, give it a title, attach a screenshot, submit.
You should get a private "filed as **Spire QoL #N** with 1 screenshot" and a public one-liner
in the channel, and the issue should show the image inline. Things to confirm once on a live
server:

- A member without Send Messages can click the button and submit the form.
- The public announcement still posts in the locked channel. Discord documents followups as
  needing no permissions, but if it turns out to be blocked, set `ANNOUNCE_IN_CHANNEL` to
  `"false"`; the private confirmation is unaffected.
- Both dropdowns render inside the modal on desktop, web, and mobile clients.

## Configuration

`projects.json` (`npm run deploy` after editing):

```jsonc
{
  "projects": {
    // key: a-z 0-9 - (max 32, 24 projects max; "ideas" is reserved). name: shown in the
    // dropdown. shareLink: include the issue url in replies (public repos)
    "spire-qol": { "name": "Spire QoL", "repo": "ADyer-dev/sts2-spire-qol", "shareLink": false }
  },
  // optional; adds a last dropdown entry (shown under `name`) for ideas not tied to a listed
  // mod. remove to drop it
  "ideas": { "name": "Mod ideas", "repo": "ADyer-dev/sts2-mod-ideas" },
  // optional; remove to drop the screenshot field from every form
  "attachments": { "repo": "ADyer-dev/sts2-feedback-attachments" }
}
```

`wrangler.jsonc` vars:

| Var | Meaning |
| --- | --- |
| `DISCORD_PUBLIC_KEY` | App public key (hex). Empty = every request is rejected |
| `ALLOWED_GUILD_IDS` | Comma-separated server IDs. Empty = nobody (fail closed) |
| `ALLOWED_CHANNEL_IDS` | Comma-separated channel IDs where the panel and forms work. Empty = any channel |
| `INCLUDE_SUBMITTER` | `"true"` puts the Discord name + id in the issue footer |
| `ANNOUNCE_IN_CHANNEL` | `"true"` posts a public line per filed issue (helps avoid duplicates) |

Labels applied: `discord-feedback`, `needs-triage`, plus `bug` (Bug) or `enhancement`
(Idea / request). Anything filed to the ideas repo also gets `mod-idea`. GitHub creates missing labels on first use.

Screenshots are committed to the attachments repo as `<owner>/<repo>/<issue number>/<n>.<ext>`
(for example `ADyer-dev/sts2-spire-qol/42/1.png`) and embedded in a **screenshots** section of
the issue. A file that is too big, not an image, or fails to upload becomes a one-line note in
that section instead; the issue is filed either way. Because the folder is named after the
issue, pruning is deleting that folder once the issue is closed; the images in the closed issue
then 404, which is fine.

## Operations

- Logs: `npx wrangler tail`, or the dashboard (observability is enabled). Look for
  `issue_created` / `issue_failed` / `attachment_failed` events; `status: 401|403` means the
  PAT expired or lost access to a repo.
- Rotate the PAT: `npx wrangler secret put GITHUB_TOKEN` (no redeploy needed).
- Prune screenshots: in the attachments repo, delete the `<owner>/<repo>/<issue number>`
  folders of closed issues. Deleting only removes them from the tree, not from git history;
  recreate the repo if it ever gets heavy.
- Repost the panel (after changing its wording): run `/panel` again, pin the new message,
  delete the old one. Buttons from an older panel version answer with an "out of date" notice.

## Development

```bash
npm test          # handler tests with real ed25519 signatures, stubbed github/discord/cdn
npm run typecheck
npm run dev       # local worker; needs .dev.vars
```
