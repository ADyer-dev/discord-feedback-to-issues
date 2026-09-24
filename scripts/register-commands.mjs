// registers /panel as a guild command. members never run commands: they click
// buttons on the panel message that /panel posts, so this is admin-only.
//
// guild commands (not global) because they update instantly and only exist in
// the one server that is allowed to use them anyway. projects.json is not baked
// into the command any more (the project list lives in the form), so this only
// needs re-running when the command definition itself changes.
//
// reads DISCORD_APP_ID, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID from the environment,
// falling back to .dev.vars. the bot token is only used here, never by the worker.

import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);

// minimal KEY=value parser; enough for .dev.vars, avoids a dotenv dependency
async function readDevVars() {
  try {
    const text = await readFile(new URL(".dev.vars", root), "utf8");
    return Object.fromEntries(
      text
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.trim().startsWith("#") && line.includes("="))
        .map((line) => {
          const i = line.indexOf("=");
          return [line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
        }),
    );
  } catch {
    return {};
  }
}

const fileVars = await readDevVars();
const need = (name) => {
  const value = process.env[name] || fileVars[name];
  if (!value) {
    console.error(`missing ${name} (set it in the environment or .dev.vars)`);
    process.exit(1);
  }
  return value;
};

const CHAT_INPUT = 1;
const GUILD_CONTEXT = 0;
const GUILD_INSTALL = 0;
// manage server. hides the command from everyone else in the "/" picker; the
// worker re-checks the bit because admins can override this in server settings
const MANAGE_GUILD = "32";
// discord rejects the whole registration if a description exceeds this
const MAX_TEXT = 100;

const commands = [
  {
    name: "panel",
    description: "Post the feedback button panel in this channel (admins only). Pin the message afterwards.",
    type: CHAT_INPUT,
    contexts: [GUILD_CONTEXT],
    integration_types: [GUILD_INSTALL],
    default_member_permissions: MANAGE_GUILD,
  },
];

// hand-written text is checked rather than truncated: fail here with a clear
// message instead of a vague 400 from discord
for (const c of commands) {
  const texts = [c.description, ...(c.options ?? []).flatMap((o) => [o.description, ...(o.choices ?? []).map((ch) => ch.name)])];
  const tooLong = texts.filter((t) => t.length > MAX_TEXT);
  if (tooLong.length > 0) {
    console.error(`/${c.name}: text over ${MAX_TEXT} chars:\n${tooLong.join("\n")}`);
    process.exit(1);
  }
}

// --print shows the payload without calling discord
if (process.argv.includes("--print")) {
  console.log(JSON.stringify(commands, null, 2));
  process.exit(0);
}

// read credentials only once they are needed, so --print works without them
const appId = need("DISCORD_APP_ID");
const botToken = need("DISCORD_BOT_TOKEN");
const guildId = need("DISCORD_GUILD_ID");

// put = bulk overwrite: the guild ends up with exactly this command set, which
// also removes the old /feedback and /idea commands from earlier versions
const res = await fetch(`https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`, {
  method: "PUT",
  headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
  body: JSON.stringify(commands),
});

if (!res.ok) {
  console.error(`registration failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
const registered = await res.json();
console.log(`registered ${registered.map((c) => `/${c.name}`).join(", ")} in guild ${guildId}`);
