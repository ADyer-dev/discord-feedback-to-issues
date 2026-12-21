# Setup and operations

The committed `wrangler.jsonc` and `projects.json` hold the author's own server and repositories. Replace both with yours; the IDs in them are identifiers, not credentials.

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

1. Optional: create an **ideas repo** for suggestions that do not belong to one project.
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
