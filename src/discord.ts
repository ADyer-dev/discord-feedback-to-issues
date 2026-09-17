// discord interaction wire types, response builders, and followup calls.
// only the slice of the api this worker touches is modelled.

const DISCORD_API = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 5_000;

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MODAL_SUBMIT: 5,
} as const;

export const CallbackType = {
  PONG: 1,
  CHANNEL_MESSAGE: 4,
  DEFERRED_CHANNEL_MESSAGE: 5,
  MODAL: 9,
} as const;

const ComponentType = { ACTION_ROW: 1, TEXT_INPUT: 4, LABEL: 18 } as const;
const TextInputStyle = { SHORT: 1, PARAGRAPH: 2 } as const;

// message flag: only the invoking user sees the message
export const EPHEMERAL = 1 << 6;

// never let echoed user text ping anyone, even @everyone
const NO_MENTIONS = { parse: [] as string[] };

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
}

interface ModalComponent {
  type: number;
  custom_id?: string;
  value?: string;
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
  // present in guilds; `user` is only set for dm interactions, which are rejected
  member?: { user: DiscordUser; nick?: string | null };
  user?: DiscordUser;
  data?: {
    name?: string;
    custom_id?: string;
    options?: { name: string; value: string | number | boolean }[];
    components?: ModalComponent[];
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

export interface ModalField {
  id: string;
  label: string;
  paragraph: boolean;
  required: boolean;
  minLength?: number;
  maxLength: number;
  placeholder?: string;
}

// builds a modal from label-wrapped text inputs (action rows in modals are deprecated).
// discord limits: title 45 chars, label 45 chars, placeholder 100, 5 inputs.
export function modal(customId: string, title: string, fields: ModalField[]): Response {
  return json({
    type: CallbackType.MODAL,
    data: {
      custom_id: customId,
      title: title.slice(0, 45),
      components: fields.map((f) => ({
        type: ComponentType.LABEL,
        label: f.label.slice(0, 45),
        component: {
          type: ComponentType.TEXT_INPUT,
          custom_id: f.id,
          style: f.paragraph ? TextInputStyle.PARAGRAPH : TextInputStyle.SHORT,
          required: f.required,
          min_length: f.minLength,
          max_length: f.maxLength,
          placeholder: f.placeholder?.slice(0, 100),
        },
      })),
    },
  });
}

// flattens submitted modal values to { custom_id: value }. walks both the label
// shape and the legacy action row shape so a discord-side change does not drop input.
export function modalValues(components: ModalComponent[] | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  const walk = (list: ModalComponent[]): void => {
    for (const c of list) {
      if (c.type === ComponentType.TEXT_INPUT && c.custom_id && typeof c.value === "string") {
        values[c.custom_id] = c.value;
      }
      if (c.component) walk([c.component]);
      if (c.components) walk(c.components);
    }
  };
  walk(components ?? []);
  return values;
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
