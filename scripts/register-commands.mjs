// registers /feedback and /idea as guild commands. run after every change to
// projects.json (the project dropdown is baked into the command definition).
//
// guild commands (not global) because they update instantly and only exist in
// the one server that is allowed to use them anyway.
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

const config = JSON.parse(await readFile(new URL("projects.json", root), "utf8"));

// option/choice values must match the keys in src/config.ts
const STRING_OPTION = 3;
const GUILD_CONTEXT = 0;
const GUILD_INSTALL = 0;
// discord rejects the whole registration if any description or choice name exceeds this
const MAX_TEXT = 100;

// how this reads in the discord client, which is why the text is written as guidance:
// - typing "/" lists each command with its description (the usage line)
// - picking a command lays out every *required* option as a slot to fill in order,
//   so all options are required; optional ones would hide behind "+1 optional"
// - focusing a slot shows the option description plus its choices; arrow keys +
//   tab/enter complete one. static choices are used instead of autocomplete since
//   they give the same tab completion with no round trip to the worker.
const projectNames = Object.values(config.projects).map((p) => p.name);

const commands = [
  {
    name: "feedback",
    description: "Bug or request for an existing mod. Usage: /feedback project:<mod> type:<bug|idea|other>",
    type: 1,
    contexts: [GUILD_CONTEXT],
    integration_types: [GUILD_INSTALL],
    options: [
      {
        type: STRING_OPTION,
        name: "project",
        description: fit(`Which mod is this about? Pick one: ${projectNames.join(", ")}`),
        required: true,
        choices: Object.entries(config.projects).map(([value, p]) => ({ name: p.name, value })),
      },
      {
        type: STRING_OPTION,
        name: "type",
        description: "Pick one: bug (something broke), idea (a change or addition), other (anything else)",
        required: true,
        choices: [
          { name: "Bug: something is broken or not working as expected", value: "bug" },
          { name: "Idea: a change or addition to this mod", value: "idea" },
          { name: "Other: anything else about this mod", value: "other" },
        ],
      },
    ],
  },
];

if (config.ideas) {
  commands.push({
    name: "idea",
    description: "Pitch a new mod, or feedback not about an existing mod. Usage: /idea kind:<new mod|general>",
    type: 1,
    contexts: [GUILD_CONTEXT],
    integration_types: [GUILD_INSTALL],
    options: [
      {
        type: STRING_OPTION,
        name: "kind",
        description: "Pick one: new mod idea (pitch something new), general feedback (not about a specific mod)",
        required: true,
        choices: [
          { name: "New mod idea: pitch a mod that doesn't exist yet", value: "new-mod" },
          { name: "General feedback: anything not about a specific mod", value: "general" },
        ],
      },
    ],
  });
}

// truncates generated text (the project list grows) so it never breaks registration
function fit(text) {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`;
}

// hand-written text is checked rather than truncated: fail here with a clear
// message instead of a vague 400 from discord
for (const c of commands) {
  const texts = [c.description, ...c.options.flatMap((o) => [o.description, ...o.choices.map((ch) => ch.name)])];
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

// put = bulk overwrite: the guild ends up with exactly this command set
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
