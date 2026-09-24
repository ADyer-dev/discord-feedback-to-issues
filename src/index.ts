// discord interactions endpoint. flow:
//   /panel (admin)   -> verify signature -> gate guild/channel -> check manage server
//                       -> post a message with a single "submit feedback" button
//   button click     -> verify -> gate -> open the form (mod + type dropdowns,
//                       required title, optional details, optional screenshots)
//   modal submit     -> verify -> gate again -> re-validate mod + type -> rate limit
//                       -> defer (3s deadline) -> waitUntil: create github issue
//                       (downloading screenshots meanwhile), commit screenshots
//                       under the issue's folder, embed them, patch the reply, announce
// the worker is stateless: the mod and type ride in the select values and are
// re-validated against the allowlist on submit. buttons are used instead of
// slash commands because discord requires send messages to run a command, and
// the feedback channel is meant to be read-only.

import {
  BASE_LABELS,
  FEEDBACK_TYPES,
  IDEAS_KEY,
  IDEAS_LABEL,
  TARGETS,
  isFeedbackType,
  parseIdList,
  type Env,
  type FeedbackType,
  type Project,
} from "./config";
import {
  InteractionType,
  CallbackType,
  MANAGE_GUILD,
  announce,
  deferEphemeral,
  displayName,
  editOriginal,
  ephemeralMessage,
  hasPermission,
  json,
  modal,
  modalAttachments,
  modalValues,
  panelMessage,
  type DiscordAttachment,
  type Interaction,
  type ModalField,
} from "./discord";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, commitAttachments, downloadAttachments, type AttachmentOutcome } from "./attachments";
import { GitHubError, createIssue, updateIssueBody } from "./github";
import { buildIssueBody, cleanText, cleanTitle, inlineCode, truncate } from "./sanitize";
import { verifyDiscordRequest } from "./verify";

// discord payloads are a few kb (resolved attachment metadata included);
// anything larger is not discord
const MAX_BODY_BYTES = 64 * 1024;
// custom ids round-trip through the client, so both are matched exactly
const BUTTON_ID = "panel|feedback";
const MODAL_ID = "feedback";
const MODAL_TITLE = "Mod feedback";
// titles must carry the report on their own since details are optional
const MIN_TITLE = 3;

const FIELD = {
  PROJECT: "project",
  TYPE: "type",
  TITLE: "title",
  DETAILS: "details",
  FILES: "screenshots",
} as const;

// the mod dropdown: every allowlisted project by friendly name, plus the ideas
// repo as a catch-all when configured. built at click time, so editing
// projects.json + redeploying updates the form without reposting the panel
function projectField(): ModalField {
  const options = [...TARGETS.projects].map(([value, p]) => ({ label: p.name, value }));
  if (TARGETS.ideas) options.push({ label: TARGETS.ideas.name, value: IDEAS_KEY });
  return { kind: "select", id: FIELD.PROJECT, label: "Which mod?", placeholder: "pick a mod", options };
}

function typeField(): ModalField {
  return {
    kind: "select",
    id: FIELD.TYPE,
    label: "What kind of feedback?",
    placeholder: "pick a type",
    options: Object.entries(FEEDBACK_TYPES).map(([value, t]) => ({ label: t.name, value })),
  };
}

// modal budget is 5 components: mod + type + title + details + screenshots
function formFields(): ModalField[] {
  const fields: ModalField[] = [
    projectField(),
    typeField(),
    {
      kind: "text",
      id: FIELD.TITLE,
      label: "Title",
      paragraph: false,
      required: true,
      minLength: MIN_TITLE,
      maxLength: 100,
      placeholder: "one line that says what it is",
    },
    {
      kind: "text",
      id: FIELD.DETAILS,
      label: "Details (optional)",
      paragraph: true,
      required: false,
      maxLength: 4000,
      placeholder: "what happened, what you expected, steps to reproduce, anything else",
    },
  ];
  if (TARGETS.attachments) {
    fields.push({
      kind: "files",
      id: FIELD.FILES,
      label: "Screenshots (optional)",
      description: `up to ${MAX_ATTACHMENTS} images, ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB each`,
      maxFiles: MAX_ATTACHMENTS,
    });
  }
  return fields;
}

// the repo a submission goes to. the select value is only trusted if it is a
// listed project key or the reserved ideas key.
function targetFor(value: string | undefined): Project | null {
  if (value === undefined) return null;
  if (value === IDEAS_KEY) return TARGETS.ideas;
  return TARGETS.projects.get(value) ?? null;
}

// returns a user-facing refusal, or null when the interaction may proceed.
// guild allowlist fails closed (empty = nobody) because the endpoint url is
// public and anyone can install a discord app into their own server.
// the channel allowlist fails open (empty = any channel) as it is a tidiness
// control, not a security boundary: the panel is only posted in the feedback
// channel, but an old panel message could be copied elsewhere.
function gate(interaction: Interaction, env: Env): string | null {
  const guilds = parseIdList(env.ALLOWED_GUILD_IDS);
  if (!interaction.guild_id || !interaction.member || !guilds.has(interaction.guild_id)) {
    return "this isn't enabled here.";
  }
  const channels = parseIdList(env.ALLOWED_CHANNEL_IDS);
  if (channels.size > 0 && (!interaction.channel_id || !channels.has(interaction.channel_id))) {
    const where = [...channels].map((id) => `<#${id}>`).join(" or ");
    return `please use the feedback panel in ${where}.`;
  }
  return null;
}

// gives the user their text back on any failure so a long write-up is never lost
function echo(title: string, details: string): string {
  const body = details ? `\n${truncate(details, 1500)}` : "";
  return `\n\nyour text, so you can resubmit:\n>>> **${truncate(title, 100)}**${body}`;
}

// /panel: posts the button panel as a normal message. this is the only slash
// command, and the only path that produces a non-ephemeral interaction response.
function handleCommand(interaction: Interaction, env: Env): Response {
  if (interaction.data?.name !== "panel") return ephemeralMessage("that command isn't available.");
  const refusal = gate(interaction, env);
  if (refusal) return ephemeralMessage(refusal);
  // the command is registered admin-only, but that can be overridden in server
  // settings, so the permission bit is re-checked here
  if (!hasPermission(interaction, MANAGE_GUILD)) {
    return ephemeralMessage("only server managers can post the panel.");
  }

  const lines = [
    "**Mod feedback**",
    "Found a bug, have an idea, or want to say something about a mod? Click below, pick the mod and the kind of feedback, give it a title, and it becomes a GitHub issue for the mod author.",
  ];
  if (TARGETS.attachments) lines.push(`You can attach up to ${MAX_ATTACHMENTS} screenshots.`);
  return panelMessage(lines.join("\n"), [[{ customId: BUTTON_ID, label: "Submit feedback", emoji: "📝", primary: true }]]);
}

// button click: open the form. unknown ids come from a panel posted by an older
// version, so the reply tells an admin what to do.
function handleComponent(interaction: Interaction, env: Env): Response {
  if (interaction.data?.custom_id !== BUTTON_ID) {
    return ephemeralMessage("this panel is out of date. ask a server manager to run /panel again.");
  }
  const refusal = gate(interaction, env);
  if (refusal) return ephemeralMessage(refusal);
  return modal(MODAL_ID, MODAL_TITLE, formFields());
}

async function handleModalSubmit(interaction: Interaction, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (interaction.data?.custom_id !== MODAL_ID) {
    return ephemeralMessage("this form is out of date. click the panel button again.");
  }
  const refusal = gate(interaction, env);
  if (refusal) return ephemeralMessage(refusal);

  const values = modalValues(interaction.data?.components);
  const target = targetFor(values[FIELD.PROJECT]);
  if (!target) return ephemeralMessage("that mod isn't available. click the panel button again.");
  const type = values[FIELD.TYPE];
  if (!isFeedbackType(type)) return ephemeralMessage("that feedback type isn't available. click the panel button again.");

  const title = cleanTitle(values[FIELD.TITLE] ?? "");
  // details are optional; blank simply means the issue has no details section
  const details = cleanText(values[FIELD.DETAILS] ?? "");
  // discord enforces min length client side; re-check since whitespace passes there
  if (title.length < MIN_TITLE) {
    return ephemeralMessage(`please give it a title and resubmit.${echo(title, details)}`);
  }

  // gate() guarantees member is set
  const user = interaction.member!.user;
  const { success } = await env.FEEDBACK_LIMITER.limit({ key: `${interaction.guild_id}:${user.id}` });
  if (!success) {
    return ephemeralMessage(`you're submitting quickly. wait a minute and try again.${echo(title, details)}`);
  }

  // files are ignored entirely when no attachments repo is configured, even if a
  // crafted payload includes them
  const attachments = TARGETS.attachments ? modalAttachments(interaction.data, FIELD.FILES) : [];
  ctx.waitUntil(fileIssue(interaction, env, { target, type, title, details, attachments }));
  return deferEphemeral();
}

// renders the screenshot section: embedded images for stored files, a short note
// per skipped one. filenames are user text and go through inlineCode.
function screenshotSection(stored: { url: string }[], skipped: { filename: string; reason: string }[]): string {
  const lines = stored.map((s, i) => `![screenshot ${i + 1}](${s.url}?raw=true)`);
  for (const s of skipped) lines.push(`- ${inlineCode(s.filename)} was not attached: ${s.reason}`);
  return lines.join("\n");
}

interface Submission {
  target: Project;
  type: FeedbackType;
  title: string;
  details: string;
  attachments: DiscordAttachment[];
}

// runs after the deferred ack. always ends by editing the ephemeral reply, so the
// submitter learns the outcome either way.
async function fileIssue(interaction: Interaction, env: Env, sub: Submission): Promise<void> {
  const { target, title, details, attachments } = sub;
  const kind = FEEDBACK_TYPES[sub.type];
  const user = interaction.member!.user;
  // the body is rendered twice: once to create the issue, once more with the
  // screenshot section after the files are stored under the issue number
  const body = (files: AttachmentOutcome): string =>
    buildIssueBody({
      sections: [
        { heading: "details", text: details },
        { heading: "screenshots", text: screenshotSection(files.stored, files.skipped) },
      ],
      typeName: kind.name,
      submitter: env.INCLUDE_SUBMITTER === "true" ? { name: displayName(interaction), id: user.id } : undefined,
      channelId: interaction.channel_id,
    });
  const noFiles: AttachmentOutcome = { stored: [], skipped: [] };

  try {
    // the type label always applies; the ideas repo gets its own label on top
    const labels: string[] = [...BASE_LABELS, kind.label];
    if (target === TARGETS.ideas) labels.push(IDEAS_LABEL);

    // screenshots are stored under the issue number, so the issue is created
    // first; the downloads run alongside it to stay inside the time budget
    const [issue, downloads] = await Promise.all([
      createIssue(env.GITHUB_TOKEN, target.repo, { title, body: body(noFiles), labels }),
      TARGETS.attachments && attachments.length > 0 ? downloadAttachments(attachments) : Promise.resolve([]),
    ]);

    // a failed upload only adds a note to the body and never unfiles the issue.
    // if the body update itself fails the files are stored but not embedded;
    // the user is told and the paths are predictable from the log line
    let files = noFiles;
    if (TARGETS.attachments && downloads.length > 0) {
      const ref = { repo: target.repo, number: issue.number };
      files = await commitAttachments(env.GITHUB_TOKEN, TARGETS.attachments.repo, downloads, ref);
      try {
        await updateIssueBody(env.GITHUB_TOKEN, target.repo, issue.number, body(files));
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "attachment_failed",
            stage: "embed",
            repo: target.repo,
            number: issue.number,
            error: err instanceof Error ? err.message : "unknown",
          }),
        );
        files = { stored: [], skipped: downloads.map((d) => ({ filename: d.filename, reason: "couldn't be added to the issue" })) };
      }
    }
    console.log(
      JSON.stringify({
        event: "issue_created",
        repo: target.repo,
        number: issue.number,
        user: user.id,
        screenshots: files.stored.length,
      }),
    );

    const ref = `**${target.name} #${issue.number}**`;
    const link = target.shareLink ? `\n${issue.url}` : "";
    const shots = files.stored.length > 0 ? ` with ${files.stored.length} screenshot${files.stored.length === 1 ? "" : "s"}` : "";
    const missed =
      files.skipped.length > 0
        ? `\n${files.skipped.length} screenshot${files.skipped.length === 1 ? "" : "s"} couldn't be attached: ${files.skipped.map((s) => s.reason).join(", ")}.`
        : "";
    await editOriginal(interaction, `thanks! filed as ${ref}${shots}.${missed}${link}`);
    if (env.ANNOUNCE_IN_CHANNEL === "true") {
      await announce(
        interaction,
        `📝 **${displayName(interaction)}** filed ${kind.name.toLowerCase()} → ${ref}: ${title}${link}`,
      );
    }
  } catch (err) {
    const status = err instanceof GitHubError ? err.status : -1;
    // 401/403 usually means the pat expired or lost access to the repo
    console.error(
      JSON.stringify({
        event: "issue_failed",
        repo: target.repo,
        status,
        user: user.id,
        error: err instanceof Error ? err.message : "unknown",
      }),
    );
    await editOriginal(interaction, `sorry, that couldn't be filed right now. let the mod author know.${echo(title, details)}`);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) return new Response("payload too large", { status: 413 });

    // must run against the raw bytes before any parsing; discord requires 401 on failure
    const verified = await verifyDiscordRequest(
      rawBody,
      request.headers.get("x-signature-ed25519"),
      request.headers.get("x-signature-timestamp"),
      env.DISCORD_PUBLIC_KEY,
    );
    if (!verified) return new Response("invalid request signature", { status: 401 });

    let interaction: Interaction;
    try {
      interaction = JSON.parse(rawBody) as Interaction;
    } catch {
      return new Response("bad request", { status: 400 });
    }

    switch (interaction.type) {
      case InteractionType.PING:
        return json({ type: CallbackType.PONG });
      case InteractionType.APPLICATION_COMMAND:
        return handleCommand(interaction, env);
      case InteractionType.MESSAGE_COMPONENT:
        return handleComponent(interaction, env);
      case InteractionType.MODAL_SUBMIT:
        return handleModalSubmit(interaction, env, ctx);
      default:
        return new Response("unsupported interaction type", { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;
