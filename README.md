# discord-feedback-to-issues

[![test](https://github.com/ADyer-dev/discord-feedback-to-issues/actions/workflows/test.yml/badge.svg)](https://github.com/ADyer-dev/discord-feedback-to-issues/actions/workflows/test.yml)

Turns a button click in Discord into a labelled GitHub issue. Members fill in a short form, attach screenshots if they want, and the report lands in the right repository. They need no GitHub account, and there is no bot to keep running.

```
  Mod feedback
  Found a bug, have an idea, or want to say something about a mod?
  [ Submit feedback ]

      +- Mod feedback -----------------------------+
      | Which mod?              [ Spire QoL    v ] |
      | What kind of feedback?  [ Bug          v ] |
      | Title                   [________________] |
      | Details (optional)      [                ] |
      | Screenshots (optional)  [ + add files    ] |
      +--------------------------------------------+
```

Only the title is required. A one-line report is a fine report; a required details box just gets filled with "idk".

## How it works

```mermaid
sequenceDiagram
  actor Member
  participant Discord
  participant Worker as Cloudflare Worker
  participant GitHub
  Member->>Discord: clicks Submit feedback
  Discord->>Worker: signed request
  Worker->>Worker: verify signature, server and channel
  Worker-->>Discord: open the form
  Member->>Discord: submits the form
  Discord->>Worker: signed request with the answers
  Worker->>Worker: re-check the answers, rate limit
  Worker-->>Discord: "working on it" (3 second deadline)
  Worker->>GitHub: create the issue
  Worker->>GitHub: store and embed the screenshots
  Worker-->>Member: private confirmation
```

## Design decisions

| Decision | Why |
| --- | --- |
| HTTP interactions instead of a gateway bot | Discord calls the worker when something happens. No process has to stay online, and no permission to read messages is needed. |
| Buttons and forms instead of slash commands | Slash commands need permission to send messages. Buttons do not, so the feedback channel can stay read-only. |
| No database | The form carries its own state, and every value is checked again on submit. The pinned panel never expires, and there is no stored data to leak. |
| Answer first, work second | Discord drops a request after 3 seconds. The worker replies at once and finishes the GitHub calls in the background. |
| Screenshots are copied, not linked | Discord image links expire. Each file is checked to be a real image and committed to a separate repository, so issues keep their pictures. |
| Failures give the text back | If GitHub is down, the member privately gets their own write-up back instead of losing it. |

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

## Tests

```bash
npm test
npm run typecheck
```

The handler tests send requests with real Ed25519 signatures and stub only the outside services. They cover forged and expired requests, tampered form values, rate limits, fake images and GitHub failures. They run on GitHub for every pull request.

## Run your own

You need a Discord application, a GitHub token and a free Cloudflare account. [docs/setup.md](docs/setup.md) walks through every step, the settings and day-to-day operation. The committed `wrangler.jsonc` and `projects.json` are the author's; replace both with your own values.

## Tech

TypeScript (strict), Cloudflare Workers, Web Crypto, the Discord and GitHub REST APIs, Vitest. No runtime dependencies.

## License

[MIT](LICENSE)
