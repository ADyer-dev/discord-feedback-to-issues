# discord-feedback-to-issues

Friends run `/feedback` or `/idea` in Discord, fill in a short form, and a labelled
GitHub issue appears in the right repo for triage.

```
/feedback project:<mod> type:<bug|idea|other>   -> issue in that mod's repo
/idea kind:<new mod idea|general feedback>      -> issue in the ideas repo
```

Both commands live in one channel. Every option is required and has fixed choices, so
Discord lays the options out as slots to fill, shows the hint text for the focused slot,
and completes a choice with arrow keys + Tab/Enter:

```
/feedback  project [Spire QoL | Event Atlas | Draw the Spire]  type [Bug | Idea | Other]
```

## How it works

```
discord ──signed POST──> cloudflare worker ──> github rest api
                          │ 1. verify ed25519 signature (+ 5 min freshness)
                          │ 2. gate: allowlisted guild, allowlisted channel
                          │ 3. command  -> open modal (project/kind in custom_id)
                          │ 4. submit   -> re-validate, rate limit, defer (3s deadline)
                          │ 5. waitUntil: create issue, edit reply, announce in channel
```

- **No always-on bot.** Discord calls the worker over HTTPS (interactions endpoint), so
  there is no gateway connection, no privileged message-content intent, and the free
  Workers tier covers it.
- **Stateless.** No database/KV. The selected project rides in the modal `custom_id` and
  is re-validated against `projects.json` on submit.
- **Two runtime credentials only.** The Discord public key (not secret) and a GitHub
  fine-grained PAT. The Discord bot token is used only by the local register script.

## Security model

| Threat | Control |
| --- | --- |
| Forged requests to the public URL | Ed25519 verification on the raw body; 401 on any failure |
| Replay of a captured request | Timestamp must be within 5 minutes |
| Someone installs the app in their own server | `ALLOWED_GUILD_IDS` fails closed; commands are guild-scoped |
| Issues filed to arbitrary repos | Repo comes only from `projects.json`; strict `owner/repo` validation |
| Leaked GitHub token | Fine-grained PAT: Issues read/write on allowlisted repos only |
| Spam | Per-user rate limit (3/min), Discord modal length caps |
| `@mention` abuse | GitHub mentions neutralized; Discord replies use `allowed_mentions: none` |
| Lost write-ups | Every failure path echoes the user's text back to them privately |

## Setup

### 1. Discord application

1. <https://discord.com/developers/applications> → **New Application**.
2. **General Information**: copy **Application ID** and **Public Key**.
3. **Bot** → **Reset Token**, copy it (register script only). No intents needed.
4. **Installation**: install context **Guild Install** only, scope `applications.commands`
   only. No `bot` scope or permissions: replies and announcements are interaction followups,
   which need neither. Open the install link and add it to your server.
5. In Discord, enable Developer Mode (Settings → Advanced), then right-click to copy the
   **server ID** and the ID of your feedback channel.

### 2. GitHub

1. The ideas repo already exists: <https://github.com/ADyer-dev/sts2-mod-ideas> (private).
2. Settings → Developer settings → **Fine-grained tokens** → generate:
   - Repository access: **Only select repositories** → every repo in `projects.json`
   - Permissions: **Issues: Read and write** (Metadata: read is added automatically). Nothing else.
   - Set an expiry and a calendar reminder; when it lapses, submissions fail with a logged 401.
3. Edit `projects.json` so it lists exactly the repos you selected.

### 3. Configure and deploy

```bash
npm install
cp .dev.vars.example .dev.vars        # fill in all four values

# set DISCORD_PUBLIC_KEY, ALLOWED_GUILD_IDS, ALLOWED_CHANNEL_IDS in wrangler.jsonc, then:
npx wrangler login
npx wrangler secret put GITHUB_TOKEN
npm run deploy                         # prints https://discord-feedback-to-issues.<you>.workers.dev
npm run register                       # registers /feedback and /idea in your server
                                       # (npm run register -- --print previews the payload)
```

Finally, paste the worker URL into the Discord app's **General Information →
Interactions Endpoint URL** and save. Discord sends a signed ping plus a deliberately
bad signature; saving succeeds only if both are handled correctly.

### 4. Show the commands in one channel only

`ALLOWED_CHANNEL_IDS` makes the worker refuse other channels, but the commands would still
appear in the `/` picker everywhere. Hiding them is a Discord server setting (it cannot be
set with a bot token, only by a server admin):

1. **Server Settings → Integrations →** your app **→ Manage**.
2. Under **Channels**, turn **All Channels** off, then **Add Channel** → your feedback channel.
3. Leave **Roles & Members** on `@everyone` unless you want to limit who can submit.

This applies to both commands at once and survives re-running `npm run register`.

### 5. Try it

Type `/feedback` in the feedback channel, Tab through `project` and `type`, and submit the
form. You should get a private "filed as **Spire QoL #N**" and a public one-liner in the channel.

## Configuration

`projects.json` (re-run `npm run register` and `npm run deploy` after editing):

```jsonc
{
  "projects": {
    // key: a-z 0-9 - (max 32). shareLink: include the issue url in replies (public repos)
    "spire-qol": { "name": "Spire QoL", "repo": "ADyer-dev/sts2-spire-qol", "shareLink": false }
  },
  // optional; remove to disable /idea
  "ideas": { "name": "Mod ideas", "repo": "ADyer-dev/sts2-mod-ideas" }
}
```

`wrangler.jsonc` vars:

| Var | Meaning |
| --- | --- |
| `DISCORD_PUBLIC_KEY` | App public key (hex). Empty = every request is rejected |
| `ALLOWED_GUILD_IDS` | Comma-separated server IDs. Empty = nobody (fail closed) |
| `ALLOWED_CHANNEL_IDS` | Comma-separated channel IDs where both commands work. Empty = any channel |
| `INCLUDE_SUBMITTER` | `"true"` puts the Discord name + id in the issue footer |
| `ANNOUNCE_IN_CHANNEL` | `"true"` posts a public line per filed issue (helps avoid duplicates) |

Labels applied: `discord-feedback`, `needs-triage`, plus `bug` / `enhancement` /
`mod-idea` / `general-feedback`. GitHub creates missing labels on first use.

## Operations

- Logs: `npx wrangler tail`, or the dashboard (observability is enabled). Look for
  `issue_created` / `issue_failed` events; `status: 401|403` means the PAT expired or
  lost access to a repo.
- Rotate the PAT: `npx wrangler secret put GITHUB_TOKEN` (no redeploy needed).

## Development

```bash
npm test          # handler tests with real ed25519 signatures, stubbed github/discord
npm run typecheck
npm run dev       # local worker; needs .dev.vars
```
