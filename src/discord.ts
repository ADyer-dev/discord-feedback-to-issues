// discord interaction wire types, response builders, and followup calls.
// only the slice of the api this worker touches is modelled.

const DISCORD_API = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 5_000;

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
} as const;

export const CallbackType = {
  PONG: 1,
  CHANNEL_MESSAGE: 4,
  DEFERRED_CHANNEL_MESSAGE: 5,
  MODAL: 9,
} as const;

export const ComponentType = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_INPUT: 4,
  LABEL: 18,
  FILE_UPLOAD: 19,
} as const;
const TextInputStyle = { SHORT: 1, PARAGRAPH: 2 } as const;
const ButtonStyle = { PRIMARY: 1, SECONDARY: 2 } as const;

// message flag: only the invoking user sees the message
export const EPHEMERAL = 1 << 6;

// permission bit checked before posting the panel; discord's own command
// permissions hide /panel from members but can be overridden by server admins
export const MANAGE_GUILD = 1n << 5n;

// never let echoed user text ping anyone, even @everyone
const NO_MENTIONS = { parse: [] as string[] };

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
}

// a file the user attached through a modal file upload field. the url is a
// signed cdn link that expires, so it is only good for the immediate download.
export interface DiscordAttachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  content_type?: string;
}

interface ModalComponent {
  type: number;
  custom_id?: string;
  // text input
  value?: string;
  // string select (chosen option values) and file upload (attachment ids)
  values?: string[];
  // label (type 18) wraps a single child
  component?: ModalComponent;
  // legacy action row (type 1) wraps a list
  components?: ModalComponent[];
}

export interface Interaction {
  type: number;
  id: string;
  application_id: string;
  token: string;
  guild_id?: string;
  channel_id?: string;
  // present in guilds; `user` is only set for dm interactions, which are rejected.
  // permissions is the member's effective permission bitset in the channel, as a string
  member?: { user: DiscordUser; nick?: string | null; permissions?: string };
  user?: DiscordUser;
  data?: {
    name?: string;
    custom_id?: string;
    component_type?: number;
    options?: { name: string; value: string | number | boolean }[];
    components?: ModalComponent[];
    resolved?: { attachments?: Record<string, DiscordAttachment> };
  };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function ephemeralMessage(content: string): Response {
  return json({
    type: CallbackType.CHANNEL_MESSAGE,
    data: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS },
  });
}

// acks within discord's 3s deadline; the real result is patched in afterwards
export function deferEphemeral(): Response {
  return json({ type: CallbackType.DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL } });
}

export interface TextField {
  kind: "text";
  id: string;
  label: string;
  paragraph: boolean;
  required: boolean;
  minLength?: number;
  maxLength: number;
  placeholder?: string;
}

// single-choice dropdown inside the modal. values round-trip through the client,
// so the caller must re-validate the submitted value against `options`
export interface SelectField {
  kind: "select";
  id: string;
  label: string;
  options: { label: string; value: string }[];
  placeholder?: string;
}

// optional file picker. discord hands back attachment ids on submit; the files
// themselves are fetched from the cdn by the caller
export interface FilesField {
  kind: "files";
  id: string;
  label: string;
  description?: string;
  maxFiles: number;
}

export type ModalField = TextField | SelectField | FilesField;

function modalComponent(field: ModalField): Record<string, unknown> {
  switch (field.kind) {
    case "text":
      return {
        type: ComponentType.TEXT_INPUT,
        custom_id: field.id,
        style: field.paragraph ? TextInputStyle.PARAGRAPH : TextInputStyle.SHORT,
        required: field.required,
        min_length: field.minLength,
        max_length: field.maxLength,
        placeholder: field.placeholder?.slice(0, 100),
      };
    case "select":
      return {
        type: ComponentType.STRING_SELECT,
        custom_id: field.id,
        // discord caps select options at 25; config enforces the same cap on projects
        options: field.options.slice(0, 25).map((o) => ({ label: o.label.slice(0, 100), value: o.value })),
        placeholder: field.placeholder?.slice(0, 150),
        min_values: 1,
        max_values: 1,
        required: true,
      };
    case "files":
      return {
        type: ComponentType.FILE_UPLOAD,
        custom_id: field.id,
        min_values: 0,
        max_values: Math.min(Math.max(field.maxFiles, 1), 10),
        required: false,
      };
  }
}

// builds a modal from label-wrapped components (action rows in modals are deprecated).
// discord limits: title 45 chars, label 45 chars, description 100, 5 components.
export function modal(customId: string, title: string, fields: ModalField[]): Response {
  return json({
    type: CallbackType.MODAL,
    data: {
      custom_id: customId,
      title: title.slice(0, 45),
      components: fields.slice(0, 5).map((f) => ({
        type: ComponentType.LABEL,
        label: f.label.slice(0, 45),
        description: f.kind === "files" ? f.description?.slice(0, 100) : undefined,
        component: modalComponent(f),
      })),
    },
  });
}

// flattens submitted modal values to { custom_id: value }. text inputs give their
// text; string selects give their first chosen value. walks both the label shape
// and the legacy action row shape so a discord-side change does not drop input.
export function modalValues(components: ModalComponent[] | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  const walk = (list: ModalComponent[]): void => {
    for (const c of list) {
      if (c.custom_id) {
        if (c.type === ComponentType.TEXT_INPUT && typeof c.value === "string") values[c.custom_id] = c.value;
        if (c.type === ComponentType.STRING_SELECT && typeof c.values?.[0] === "string") {
          values[c.custom_id] = c.values[0];
        }
      }
      if (c.component) walk([c.component]);
      if (c.components) walk(c.components);
    }
  };
  walk(components ?? []);
  return values;
}

// resolves the files chosen in one file upload field. ids that discord did not
// resolve are dropped rather than trusted; nothing here is validated beyond shape
export function modalAttachments(data: Interaction["data"], fieldId: string): DiscordAttachment[] {
  const resolved = data?.resolved?.attachments ?? {};
  const ids: string[] = [];
  const walk = (list: ModalComponent[]): void => {
    for (const c of list) {
      if (c.type === ComponentType.FILE_UPLOAD && c.custom_id === fieldId && Array.isArray(c.values)) {
        ids.push(...c.values.filter((v): v is string => typeof v === "string"));
      }
      if (c.component) walk([c.component]);
      if (c.components) walk(c.components);
    }
  };
  walk(data?.components ?? []);
  return ids.flatMap((id) => {
    const a = resolved[id];
    return a && typeof a.url === "string" && typeof a.size === "number" ? [a] : [];
  });
}

export interface PanelButton {
  customId: string;
  label: string;
  emoji?: string;
  primary?: boolean;
}

// a normal (non-ephemeral) message carrying rows of buttons. each click is its
// own interaction with its own token, so the message never goes stale and
// nothing about it needs to be stored.
export function panelMessage(content: string, rows: PanelButton[][]): Response {
  return json({
    type: CallbackType.CHANNEL_MESSAGE,
    data: {
      content: content.slice(0, 2000),
      allowed_mentions: NO_MENTIONS,
      // discord limits: 5 rows, 5 buttons per row, label 80 chars
      components: rows.slice(0, 5).map((row) => ({
        type: ComponentType.ACTION_ROW,
        components: row.slice(0, 5).map((b) => ({
          type: ComponentType.BUTTON,
          style: b.primary ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          label: b.label.slice(0, 80),
          custom_id: b.customId,
          emoji: b.emoji ? { name: b.emoji } : undefined,
        })),
      })),
    },
  });
}

// true when the invoking member holds the given permission bit. missing or
// malformed permission strings count as "no", so this fails closed.
export function hasPermission(interaction: Interaction, bit: bigint): boolean {
  const raw = interaction.member?.permissions;
  if (typeof raw !== "string" || !/^\d{1,30}$/.test(raw)) return false;
  return (BigInt(raw) & bit) !== 0n;
}

// best display name available: server nickname, then global name, then username
export function displayName(interaction: Interaction): string {
  const user = interaction.member?.user;
  return interaction.member?.nick || user?.global_name || user?.username || "unknown";
}

// followups authenticate with the interaction token (valid 15 min), so no bot
// token is needed. failures are logged, not thrown: by this point the issue
// outcome is already decided and there is nobody left to report to.
async function webhookCall(method: "PATCH" | "POST", path: string, body: unknown): Promise<void> {
  try {
    const res = await fetch(`${DISCORD_API}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) console.error(`discord followup ${method} failed: ${res.status}`);
  } catch (err) {
    console.error(`discord followup ${method} failed: ${err instanceof Error ? err.message : "unknown"}`);
  }
}

// replaces the deferred "thinking..." placeholder. stays ephemeral.
export function editOriginal(interaction: Interaction, content: string): Promise<void> {
  return webhookCall("PATCH", `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
    content: content.slice(0, 2000),
    allowed_mentions: NO_MENTIONS,
  });
}

// posts a new message visible to the whole channel
export function announce(interaction: Interaction, content: string): Promise<void> {
  return webhookCall("POST", `/webhooks/${interaction.application_id}/${interaction.token}`, {
    content: content.slice(0, 2000),
    allowed_mentions: NO_MENTIONS,
  });
}
