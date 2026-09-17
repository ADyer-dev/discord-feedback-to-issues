// discord interactions endpoint. flow:
//   /feedback or /idea  -> verify signature -> gate guild/channel -> open a modal
//   modal submit        -> verify -> gate again -> rate limit -> defer (3s deadline)
//                          -> create github issue in waitUntil -> patch the reply
// the worker is stateless: the chosen project/kind rides in the modal custom_id,
// which is re-validated against the allowlist on submit.

import {
  BASE_LABELS,
  FEEDBACK_TYPES,
  IDEA_KINDS,
  TARGETS,
  isFeedbackType,
  isIdeaKind,
  parseIdList,
  type Env,
  type Project,
} from "./config";
import {
  InteractionType,
  CallbackType,
  announce,
  deferEphemeral,
  displayName,
  editOriginal,
  ephemeralMessage,
  json,
  modal,
  modalValues,
  type Interaction,
  type ModalField,
} from "./discord";
import { GitHubError, createIssue } from "./github";
import { buildIssueBody, cleanText, cleanTitle, truncate } from "./sanitize";
import { verifyDiscordRequest } from "./verify";

// discord payloads are a few kb; anything larger is not discord
const MAX_BODY_BYTES = 64 * 1024;
const CUSTOM_ID_SEPARATOR = "|";

const FIELD = { TITLE: "title", DETAILS: "details", EXTRA: "extra" } as const;

// everything needed to turn a modal submit into an issue. derived from the
// command options when opening the modal and from the custom_id on submit.
interface Submission {
  customId: string;
  target: Project;
  kindName: string;
  kindLabel: string | null;
  modalTitle: string;
  fields: ModalField[];
  // issue heading for the optional third field, when the modal has one
  extraHeading?: string;
}

const TITLE_FIELD: ModalField = {
  id: FIELD.TITLE,
  label: "Short summary",
  paragraph: false,
  required: true,
  minLength: 5,
  maxLength: 100,
};

function feedbackSubmission(projectKey: unknown, type: unknown): Submission | null {
  if (typeof projectKey !== "string" || !isFeedbackType(type)) return null;
  const target = TARGETS.projects.get(projectKey);
  if (!target) return null;
  const kind = FEEDBACK_TYPES[type];
  const isBug = type === "bug";
  const fields: ModalField[] = [
    TITLE_FIELD,
    {
      id: FIELD.DETAILS,
      label: "Details",
      paragraph: true,
      required: true,
      minLength: 10,
      maxLength: 4000,
      placeholder: isBug ? "what happened, and what did you expect?" : "what would you like to see?",
    },
  ];
  if (isBug) {
    fields.push({
      id: FIELD.EXTRA,
      label: "Steps to reproduce (optional)",
      paragraph: true,
      required: false,
      maxLength: 2000,
      placeholder: "character, act, cards/relics involved, other mods enabled...",
    });
  }
  return {
    customId: ["feedback", projectKey, type].join(CUSTOM_ID_SEPARATOR),
    target,
    kindName: kind.name,
    kindLabel: kind.label,
    modalTitle: `${kind.name}: ${target.name}`,
    fields,
    extraHeading: isBug ? "steps to reproduce" : undefined,
  };
}

function ideaSubmission(kindKey: unknown): Submission | null {
  if (!TARGETS.ideas || !isIdeaKind(kindKey)) return null;
  const kind = IDEA_KINDS[kindKey];
  const isNewMod = kindKey === "new-mod";
  const fields: ModalField[] = [
    { ...TITLE_FIELD, label: isNewMod ? "Name or one-line pitch" : "Short summary" },
    {
      id: FIELD.DETAILS,
      label: isNewMod ? "Describe the idea" : "Details",
      paragraph: true,
      required: true,
      minLength: 10,
      maxLength: 4000,
      placeholder: isNewMod ? "what would the mod add or change? what makes it fun?" : undefined,
    },
  ];
  if (isNewMod) {
    fields.push({
      id: FIELD.EXTRA,
      label: "Inspiration / similar mods (optional)",
      paragraph: true,
      required: false,
      maxLength: 2000,
    });
  }
  return {
    customId: ["idea", kindKey].join(CUSTOM_ID_SEPARATOR),
    target: TARGETS.ideas,
    kindName: kind.name,
    kindLabel: kind.label,
    modalTitle: kind.name,
    fields,
    extraHeading: isNewMod ? "inspiration" : undefined,
  };
}

// rebuilds the submission from a modal custom_id. the id round-trips through the
// client, so every part is re-validated; anything unexpected resolves to null.
function submissionFromCustomId(customId: string | undefined): Submission | null {
  const [command, a, b, ...rest] = (customId ?? "").split(CUSTOM_ID_SEPARATOR);
  if (rest.length > 0) return null;
  if (command === "feedback") return feedbackSubmission(a, b);
  if (command === "idea" && b === undefined) return ideaSubmission(a);
  return null;
}

function submissionFromCommand(interaction: Interaction): Submission | null {
  const options = new Map((interaction.data?.options ?? []).map((o) => [o.name, o.value]));
  if (interaction.data?.name === "feedback") {
    return feedbackSubmission(options.get("project"), options.get("type"));
  }
  if (interaction.data?.name === "idea") {
    return ideaSubmission(options.get("kind"));
  }
  return null;
}

// returns a user-facing refusal, or null when the interaction may proceed.
// guild allowlist fails closed (empty = nobody) because the endpoint url is
// public and anyone can install a discord app into their own server.
// the channel allowlist fails open (empty = any channel) as it is a tidiness
// control, not a security boundary. discord's per-channel command permissions
// hide the commands elsewhere; this check backs that up server side.
function gate(interaction: Interaction, env: Env): string | null {
  const guilds = parseIdList(env.ALLOWED_GUILD_IDS);
  if (!interaction.guild_id || !interaction.member || !guilds.has(interaction.guild_id)) {
    return "this command isn't enabled here.";
  }
  const channels = parseIdList(env.ALLOWED_CHANNEL_IDS);
  if (channels.size > 0 && (!interaction.channel_id || !channels.has(interaction.channel_id))) {
    const where = [...channels].map((id) => `<#${id}>`).join(" or ");
    return `please use this command in ${where}.`;
  }
  return null;
}

// gives the user their text back on any failure so a long write-up is never lost
function echo(title: string, details: string): string {
  return `\n\nyour text, so you can resubmit:\n>>> **${truncate(title, 100)}**\n${truncate(details, 1500)}`;
}

function handleCommand(interaction: Interaction, env: Env): Response {
  const submission = submissionFromCommand(interaction);
  if (!submission) return ephemeralMessage("that option isn't available. try the command again.");
  const refusal = gate(interaction, env);
  if (refusal) return ephemeralMessage(refusal);
  return modal(submission.customId, submission.modalTitle, submission.fields);
}

async function handleModalSubmit(interaction: Interaction, env: Env, ctx: ExecutionContext): Promise<Response> {
  const submission = submissionFromCustomId(interaction.data?.custom_id);
  if (!submission) return ephemeralMessage("this form is out of date. run the command again.");
  const refusal = gate(interaction, env);
  if (refusal) return ephemeralMessage(refusal);

  const values = modalValues(interaction.data?.components);
  const title = cleanTitle(values[FIELD.TITLE] ?? "");
  const details = cleanText(values[FIELD.DETAILS] ?? "");
  // discord enforces min lengths client side; re-check since whitespace passes there
  if (title.length < 5 || details.length < 10) {
    return ephemeralMessage(`please add a bit more detail and resubmit.${echo(title, details)}`);
  }

  // gate() guarantees member is set
  const user = interaction.member!.user;
  const { success } = await env.FEEDBACK_LIMITER.limit({ key: `${interaction.guild_id}:${user.id}` });
  if (!success) {
    return ephemeralMessage(`you're submitting quickly. wait a minute and try again.${echo(title, details)}`);
  }

  ctx.waitUntil(fileIssue(interaction, env, submission, title, details, values[FIELD.EXTRA] ?? ""));
  return deferEphemeral();
}

// runs after the deferred ack. always ends by editing the ephemeral reply, so the
// submitter learns the outcome either way.
async function fileIssue(
  interaction: Interaction,
  env: Env,
  submission: Submission,
  title: string,
  details: string,
  extra: string,
): Promise<void> {
  const { target } = submission;
  const user = interaction.member!.user;
  try {
    const issue = await createIssue(env.GITHUB_TOKEN, target.repo, {
      title,
      body: buildIssueBody({
        sections: [
          { heading: "details", text: details },
          { heading: submission.extraHeading ?? "more", text: extra },
        ],
        typeName: submission.kindName,
        submitter: env.INCLUDE_SUBMITTER === "true" ? { name: displayName(interaction), id: user.id } : undefined,
        channelId: interaction.channel_id,
      }),
      labels: [...BASE_LABELS, ...(submission.kindLabel ? [submission.kindLabel] : [])],
    });
    console.log(JSON.stringify({ event: "issue_created", repo: target.repo, number: issue.number, user: user.id }));

    const ref = `**${target.name} #${issue.number}**`;
    const link = target.shareLink ? `\n${issue.url}` : "";
    await editOriginal(interaction, `thanks! filed as ${ref}.${link}`);
    if (env.ANNOUNCE_IN_CHANNEL === "true") {
      await announce(
        interaction,
        `📝 **${displayName(interaction)}** filed ${submission.kindName.toLowerCase()} → ${ref}: ${title}${link}`,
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
      case InteractionType.MODAL_SUBMIT:
        return handleModalSubmit(interaction, env, ctx);
      default:
        return new Response("unsupported interaction type", { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;
