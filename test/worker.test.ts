// end-to-end tests of the fetch handler with real ed25519 signatures and a
// stubbed global fetch standing in for github, discord, and the discord cdn.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/config";

const GUILD = "111";
const CHANNEL = "222";
const OTHER_CHANNEL = "333";
// manage server bit; the panel command requires it
const MANAGE_GUILD = String(1 << 5);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let keys: CryptoKeyPair;
let publicKeyHex: string;

const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  publicKeyHex = toHex((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
});

afterEach(() => vi.unstubAllGlobals());

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DISCORD_PUBLIC_KEY: publicKeyHex,
    ALLOWED_GUILD_IDS: GUILD,
    ALLOWED_CHANNEL_IDS: CHANNEL,
    INCLUDE_SUBMITTER: "true",
    ANNOUNCE_IN_CHANNEL: "true",
    GITHUB_TOKEN: "test-token",
    FEEDBACK_LIMITER: { limit: async () => ({ success: true }) } as unknown as RateLimit,
    ...overrides,
  };
}

// collects waitUntil promises so tests can await the deferred work
function makeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} };
  return { ctx: ctx as unknown as ExecutionContext, settle: () => Promise.all(pending) };
}

async function signedRequest(body: unknown, opts: { timestamp?: string; tamper?: boolean } = {}) {
  const raw = JSON.stringify(body);
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(timestamp + raw));
  return new Request("https://worker.example/", {
    method: "POST",
    headers: { "x-signature-ed25519": toHex(sig), "x-signature-timestamp": timestamp },
    body: opts.tamper ? raw.replace("feedback", "feedbacc") : raw,
  });
}

const base = {
  id: "1",
  application_id: "999",
  token: "interaction-token",
  guild_id: GUILD,
  channel_id: CHANNEL,
  member: { user: { id: "42", username: "friend", global_name: "Friend" }, nick: null, permissions: "0" },
};

const command = (name: string, extra: object = {}) => ({ ...base, type: 2, data: { name }, ...extra });

const asAdmin = { member: { ...base.member, permissions: MANAGE_GUILD } };

const click = (customId: string, extra: object = {}) => ({
  ...base,
  type: 3,
  data: { custom_id: customId, component_type: 2 },
  ...extra,
});

interface SubmitOptions {
  // null omits the select entirely
  project?: string | null;
  type?: string | null;
  files?: { id: string; filename: string; size: number; url: string; content_type?: string }[];
  extra?: object;
}

// builds a modal submit in discord's label-wrapped shape: the mod and type
// selects (defaulting to a valid pair; pass null to omit one), text inputs, and
// an optional file upload with resolved attachments
const submit = (customId: string, values: Record<string, string>, opts: SubmitOptions = {}) => {
  const components: unknown[] = Object.entries(values).map(([custom_id, value]) => ({
    type: 18,
    component: { type: 4, custom_id, value },
  }));
  const type = opts.type === undefined ? "bug" : opts.type;
  if (type !== null) components.unshift({ type: 18, component: { type: 3, custom_id: "type", values: [type] } });
  const project = opts.project === undefined ? "spire-qol" : opts.project;
  if (project !== null) components.unshift({ type: 18, component: { type: 3, custom_id: "project", values: [project] } });
  const resolved: Record<string, unknown> = {};
  if (opts.files) {
    components.push({
      type: 18,
      component: { type: 19, custom_id: "screenshots", values: opts.files.map((f) => f.id) },
    });
    for (const f of opts.files) resolved[f.id] = f;
  }
  return {
    ...base,
    type: 5,
    data: { custom_id: customId, components, resolved: { attachments: resolved } },
    ...opts.extra,
  };
};

// routes stubbed fetch calls by host and records them for assertions
function stubFetch(github: (url: string, method: string) => Response, cdn: () => Response = () => new Response(PNG)) {
  const calls: { url: string; method: string; body: any; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(init.body as string) : null, headers: new Headers(init.headers) });
    if (url.startsWith("https://api.github.com")) return github(url, method);
    if (url.startsWith("https://cdn.discordapp.com")) return cdn();
    return new Response("{}", { status: 200 });
  });
  return calls;
}

const created = (url: string, method = "POST") =>
  method === "PATCH"
    ? new Response("{}", { status: 200 })
    : url.includes("/contents/")
    ? new Response(JSON.stringify({ content: { html_url: `https://github.com/o/att/blob/main/${url.split("/contents/")[1]}` } }), {
        status: 201,
      })
    : new Response(JSON.stringify({ number: 7, html_url: "https://github.com/o/r/issues/7" }), { status: 201 });

const bodyOf = async (res: Response) => (await res.json()) as any;

describe("request verification", () => {
  it("answers a signed ping with pong", async () => {
    const res = await worker.fetch(await signedRequest({ type: 1 }), makeEnv(), makeCtx().ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  it("rejects a tampered body with 401", async () => {
    const req = await signedRequest(click("panel|feedback"), { tamper: true });
    expect((await worker.fetch(req, makeEnv(), makeCtx().ctx)).status).toBe(401);
  });

  it("rejects missing signature headers with 401", async () => {
    const req = new Request("https://worker.example/", { method: "POST", body: "{}" });
    expect((await worker.fetch(req, makeEnv(), makeCtx().ctx)).status).toBe(401);
  });

  it("rejects a stale timestamp even when the signature is valid", async () => {
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const req = await signedRequest({ type: 1 }, { timestamp: old });
    expect((await worker.fetch(req, makeEnv(), makeCtx().ctx)).status).toBe(401);
  });

  it("rejects everything when the public key is not configured", async () => {
    const req = await signedRequest({ type: 1 });
    expect((await worker.fetch(req, makeEnv({ DISCORD_PUBLIC_KEY: "" }), makeCtx().ctx)).status).toBe(401);
  });

  it("rejects non-post methods", async () => {
    const res = await worker.fetch(new Request("https://worker.example/"), makeEnv(), makeCtx().ctx);
    expect(res.status).toBe(405);
  });
});

describe("/panel command", () => {
  it("posts a public message with a single submit button for a server manager", async () => {
    const body = await bodyOf(await worker.fetch(await signedRequest(command("panel", asAdmin)), makeEnv(), makeCtx().ctx));
    expect(body.type).toBe(4);
    expect(body.data.flags).toBeUndefined();
    expect(body.data.allowed_mentions).toEqual({ parse: [] });
    expect(body.data.components).toHaveLength(1);
    const buttons = body.data.components[0].components;
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatchObject({ type: 2, custom_id: "panel|feedback", label: "Submit feedback" });
  });

  it("refuses members without manage server, or with a malformed permission string", async () => {
    for (const member of [base.member, { ...base.member, permissions: undefined }, { ...base.member, permissions: "abc" }]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(command("panel", { member })), makeEnv(), makeCtx().ctx));
      expect(body.data.flags).toBe(64);
      expect(body.data.content).toContain("server managers");
    }
  });

  it("refuses guilds that are not allowlisted, and fails closed when none are set", async () => {
    for (const env of [makeEnv({ ALLOWED_GUILD_IDS: "555" }), makeEnv({ ALLOWED_GUILD_IDS: "" })]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(command("panel", asAdmin)), env, makeCtx().ctx));
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("isn't enabled");
    }
  });

  it("refuses other channels and unknown commands", async () => {
    const elsewhere = await bodyOf(
      await worker.fetch(await signedRequest(command("panel", { ...asAdmin, channel_id: OTHER_CHANNEL })), makeEnv(), makeCtx().ctx),
    );
    expect(elsewhere.data.content).toContain(`<#${CHANNEL}>`);
    const unknown = await bodyOf(await worker.fetch(await signedRequest(command("feedback", asAdmin)), makeEnv(), makeCtx().ctx));
    expect(unknown.data.flags).toBe(64);
  });
});

describe("panel button", () => {
  it("opens the form with mod and type selects, title, optional details, and screenshots", async () => {
    const body = await bodyOf(await worker.fetch(await signedRequest(click("panel|feedback")), makeEnv(), makeCtx().ctx));
    expect(body.type).toBe(9);
    expect(body.data.custom_id).toBe("feedback");
    const inner = body.data.components.map((c: any) => c.component);
    expect(inner.map((c: any) => c.custom_id)).toEqual(["project", "type", "title", "details", "screenshots"]);
    // friendly names in the dropdown, never repo names; ideas repo is the last option
    expect(inner[0].type).toBe(3);
    expect(inner[0].options).toEqual([
      { label: "Spire QoL", value: "spire-qol" },
      { label: "Event Atlas", value: "event-atlas" },
      { label: "Draw the Spire", value: "draw-the-spire" },
      { label: "Mod ideas", value: "ideas" },
    ]);
    expect(inner[1].type).toBe(3);
    expect(inner[1].options.map((o: any) => o.value)).toEqual(["bug", "idea"]);
    expect(inner[2]).toMatchObject({ type: 4, required: true });
    expect(inner[3]).toMatchObject({ type: 4, required: false, style: 2 });
    expect(inner[4]).toMatchObject({ type: 19, required: false, min_values: 0, max_values: 3 });
    // never more than discord's modal budget
    expect(body.data.components.length).toBeLessThanOrEqual(5);
  });

  it("tells the user the panel is stale for unknown or tampered button ids", async () => {
    for (const id of ["panel|feedback|bug", "panel|feedback|x", "feedback", "panel", ""]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(click(id)), makeEnv(), makeCtx().ctx));
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("out of date");
    }
  });

  it("refuses clicks from other guilds or channels", async () => {
    const guild = await bodyOf(await worker.fetch(await signedRequest(click("panel|feedback")), makeEnv({ ALLOWED_GUILD_IDS: "555" }), makeCtx().ctx));
    expect(guild.data.content).toContain("isn't enabled");
    const channel = await bodyOf(
      await worker.fetch(await signedRequest(click("panel|feedback", { channel_id: OTHER_CHANNEL })), makeEnv(), makeCtx().ctx),
    );
    expect(channel.data.content).toContain(`<#${CHANNEL}>`);
  });
});

describe("modal submit", () => {
  const values = { title: "Needle card crashes @everyone", details: "Playing Stitch with @octocat crashes the run." };

  it("defers, files the issue, confirms privately, and announces publicly", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback", values, { project: "spire-qol", type: "bug" }));
    const body = await bodyOf(await worker.fetch(req, makeEnv(), ctx));
    expect(body).toEqual({ type: 5, data: { flags: 64 } });
    await settle();

    const [gh, edit, post] = calls;
    expect(gh!.url).toBe("https://api.github.com/repos/ADyer-dev/sts2-spire-qol/issues");
    expect(gh!.headers.get("authorization")).toBe("Bearer test-token");
    expect(gh!.body.labels).toEqual(["discord-feedback", "needs-triage", "bug"]);
    // mentions are neutralized so github notifies nobody
    expect(gh!.body.title).not.toContain("@everyone");
    expect(gh!.body.body).not.toContain("@octocat");
    expect(gh!.body.body).toContain("### details");
    expect(gh!.body.body).not.toContain("### screenshots");
    expect(gh!.body.body).toContain("`Friend`");
    expect(gh!.body.body).toContain("type: bug");

    expect(edit!.method).toBe("PATCH");
    expect(edit!.url).toContain("/webhooks/999/interaction-token/messages/@original");
    expect(edit!.body.content).toContain("Spire QoL #7");
    // private repo: no link that would 404 for friends
    expect(edit!.body.content).not.toContain("github.com");

    expect(post!.method).toBe("POST");
    expect(post!.body.content).toContain("filed bug");
    expect(post!.body.allowed_mentions).toEqual({ parse: [] });
  });

  it("routes each mod to its own repo with the type label", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback", values, { project: "draw-the-spire", type: "idea" }));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    expect(calls[0]!.url).toBe("https://api.github.com/repos/ADyer-dev/sts2-draw-the-spire/issues");
    expect(calls[0]!.body.labels).toEqual(["discord-feedback", "needs-triage", "enhancement"]);
  });

  it("routes the ideas option to the ideas repo with the mod-idea label", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback", values, { project: "ideas", type: "idea" }));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false", INCLUDE_SUBMITTER: "false" }), ctx);
    await settle();

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/ADyer-dev/sts2-mod-ideas/issues");
    expect(calls[0]!.body.labels).toEqual(["discord-feedback", "needs-triage", "enhancement", "mod-idea"]);
    expect(calls[0]!.body.body).not.toContain("Friend");
  });

  it("files a title-only submission with no details section", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    for (const details of [undefined, "", "   "]) {
      const vals: Record<string, string> = { title: "Relic tooltip overlaps" };
      if (details !== undefined) vals.details = details;
      await worker.fetch(await signedRequest(submit("feedback", vals)), makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    }
    await settle();

    const issues = calls.filter((c) => c.url.endsWith("/issues"));
    expect(issues).toHaveLength(3);
    for (const issue of issues) {
      expect(issue.body.title).toBe("Relic tooltip overlaps");
      expect(issue.body.body).not.toContain("### details");
      expect(issue.body.body).toContain("submitted via discord");
    }
  });

  it("rejects a forged custom_id without calling github", async () => {
    const calls = stubFetch(created);
    for (const id of ["feedback|bug", "panel|feedback", "idea", "nope", ""]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(submit(id, values)), makeEnv(), makeCtx().ctx));
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("out of date");
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects a mod select value off the allowlist, or missing, without calling github", async () => {
    const calls = stubFetch(created);
    for (const project of ["evil/repo", "not-a-project", "ADyer-dev/sts2-spire-qol", "", null]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(submit("feedback", values, { project })), makeEnv(), makeCtx().ctx));
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("mod isn't available");
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing feedback type without calling github", async () => {
    const calls = stubFetch(created);
    for (const type of ["other", "security", "constructor", "", null]) {
      const body = await bodyOf(await worker.fetch(await signedRequest(submit("feedback", values, { type })), makeEnv(), makeCtx().ctx));
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("type isn't available");
    }
    expect(calls).toHaveLength(0);
  });

  it("returns the user's text when rate limited", async () => {
    const calls = stubFetch(created);
    const env = makeEnv({ FEEDBACK_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit });
    const req = await signedRequest(submit("feedback", values));
    const body = await bodyOf(await worker.fetch(req, env, makeCtx().ctx));
    expect(body.data.content).toContain("Playing Stitch");
    expect(calls).toHaveLength(0);
  });

  it("rejects a whitespace-only title", async () => {
    const calls = stubFetch(created);
    const req = await signedRequest(submit("feedback", { title: "      ", details: "real details here" }));
    const body = await bodyOf(await worker.fetch(req, makeEnv(), makeCtx().ctx));
    expect(body.type).toBe(4);
    expect(body.data.content).toContain("title");
    expect(calls).toHaveLength(0);
  });

  it("tells the user and echoes their text when github fails", async () => {
    const calls = stubFetch(() => new Response('{"message":"Bad credentials"}', { status: 401 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, settle } = makeCtx();
    await worker.fetch(await signedRequest(submit("feedback", values)), makeEnv(), ctx);
    await settle();

    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.content).toContain("couldn't be filed");
    expect(calls[1]!.body.content).toContain("Playing Stitch");
    // the token must never reach logs
    expect(JSON.stringify(errors.mock.calls)).not.toContain("test-token");
    errors.mockRestore();
  });
});

describe("screenshots", () => {
  const values = { title: "Relic icon missing", details: "The icon for Burning Blood is blank." };
  const shot = (id: string, over: Partial<SubmitOptions["files"] extends (infer T)[] | undefined ? T : never> = {}) => ({
    id,
    filename: `shot-${id}.png`,
    size: PNG.length,
    url: `https://cdn.discordapp.com/ephemeral-attachments/1/${id}/shot.png?ex=1&is=2&hm=3`,
    content_type: "image/png",
    ...over,
  });

  it("downloads each image, commits it to the attachments repo, and embeds it in the issue", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback", values, { files: [shot("a"), shot("b")] }));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    const cdn = calls.filter((c) => c.url.startsWith("https://cdn.discordapp.com"));
    const commits = calls.filter((c) => c.url.includes("/contents/"));
    const issue = calls.find((c) => c.url.endsWith("/issues"))!;
    const update = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))!;
    expect(cdn).toHaveLength(2);
    expect(commits).toHaveLength(2);
    // files live under <owner>/<repo>/<issue number>/<n>.<ext> so a closed issue's
    // screenshots can be pruned by deleting one folder
    expect(commits.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/ADyer-dev/sts2-feedback-attachments/contents/ADyer-dev/sts2-spire-qol/7/1.png",
      "https://api.github.com/repos/ADyer-dev/sts2-feedback-attachments/contents/ADyer-dev/sts2-spire-qol/7/2.png",
    ]);
    for (const c of commits) {
      expect(c.method).toBe("PUT");
      expect(c.body.message).toBe("screenshot for ADyer-dev/sts2-spire-qol#7");
      expect(c.headers.get("authorization")).toBe("Bearer test-token");
      expect(atob(c.body.content)).toBe(String.fromCharCode(...PNG));
    }
    // the issue is created first (its number names the folder), then the files
    // are committed, then the body is updated to embed them
    expect(calls.indexOf(issue)).toBeLessThan(calls.indexOf(commits[0]!));
    expect(calls.indexOf(commits[1]!)).toBeLessThan(calls.indexOf(update));
    expect(issue.body.body).not.toContain("### screenshots");
    expect(update.body).toEqual({ body: expect.stringContaining("### screenshots") });
    expect(update.body.body).toMatch(/!\[screenshot 1\]\(https:\/\/github\.com\/o\/att\/blob\/main\/.*\.png\?raw=true\)/);
    expect(update.body.body).toContain("![screenshot 2]");
    expect(update.body.body).not.toContain("was not attached");
    // the update keeps everything else in the body
    expect(update.body.body).toContain("### details");
    expect(update.body.body).toContain("`Friend`");
    const edit = calls.find((c) => c.method === "PATCH" && c.url.includes("/webhooks/"))!;
    expect(edit.body.content).toContain("with 2 screenshots");
  });

  it("still files the issue, with a note, when a file is not an image, too big, or fails to upload", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = stubFetch((url, method) =>
      url.includes("/contents/") ? new Response('{"message":"nope"}', { status: 403 }) : created(url, method),
    );
    const { ctx, settle } = makeCtx();
    const files = [
      shot("ok"),
      shot("big", { size: 100 * 1024 * 1024 }),
      shot("doc", { filename: "notes`.pdf", content_type: "application/pdf" }),
    ];
    const req = await signedRequest(submit("feedback", values, { files }));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    // the big and non-image files are never downloaded
    expect(calls.filter((c) => c.url.startsWith("https://cdn.discordapp.com"))).toHaveLength(1);
    expect(calls.find((c) => c.url.endsWith("/issues"))).toBeDefined();
    const update = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))!;
    expect(update.body.body).toContain("### screenshots");
    expect(update.body.body).toContain("`shot-ok.png` was not attached: upload failed");
    expect(update.body.body).toContain("`shot-big.png` was not attached: over 8 MB");
    // the filename is escaped so it cannot break out of the code span
    expect(update.body.body).toContain("`notes'.pdf` was not attached: not an image");
    expect(update.body.body).not.toContain("![screenshot");
    const edit = calls.find((c) => c.method === "PATCH" && c.url.includes("/webhooks/"))!;
    expect(edit.body.content).toContain("3 screenshots couldn't be attached");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("test-token");
    errors.mockRestore();
  });

  it("rejects files whose bytes are not an image even when discord says image/png", async () => {
    const calls = stubFetch(created, () => new Response("<html>not a png</html>"));
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback", values, { files: [shot("x")] }));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    expect(calls.filter((c) => c.url.includes("/contents/"))).toHaveLength(0);
    expect(calls.find((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))!.body.body).toContain("was not attached: not an image");
  });

  it("files the issue without a body update when no screenshots were attached", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    await worker.fetch(await signedRequest(submit("feedback", values)), makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    expect(calls.filter((c) => c.url.includes("/issues/7"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/contents/"))).toHaveLength(0);
  });

  it("keeps the issue and tells the user when embedding the screenshots fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = stubFetch((url, method) =>
      method === "PATCH" ? new Response('{"message":"locked"}', { status: 403 }) : created(url, method),
    );
    const { ctx, settle } = makeCtx();
    await worker.fetch(await signedRequest(submit("feedback", values, { files: [shot("a")] })), makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    // the file was stored under the issue folder even though the embed failed
    expect(calls.filter((c) => c.url.includes("/contents/ADyer-dev/sts2-spire-qol/7/"))).toHaveLength(1);
    const edit = calls.find((c) => c.method === "PATCH" && c.url.includes("/webhooks/"))!;
    expect(edit.body.content).toContain("Spire QoL #7");
    expect(edit.body.content).toContain("1 screenshot couldn't be attached: couldn't be added to the issue");
    expect(errors.mock.calls.flat().join(" ")).toContain('"stage":"embed"');
    errors.mockRestore();
  });

  it("ignores attachment ids that discord did not resolve and urls off the discord cdn", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const payload = submit("feedback", values, { files: [shot("evil", { url: "https://evil.example/steal" })] });
    // an id in the field with no matching resolved entry
    (payload.data.components.at(-1) as any).component.values.push("ghost");
    await worker.fetch(await signedRequest(payload), makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    expect(calls.some((c) => c.url.startsWith("https://evil.example"))).toBe(false);
    expect(calls.filter((c) => c.url.includes("/contents/"))).toHaveLength(0);
    const update = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))!;
    expect(update.body.body).toContain("`shot-evil.png` was not attached: bad url");
    expect(update.body.body).not.toContain("ghost");
  });

  it("caps the number of screenshots per report", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const files = ["1", "2", "3", "4"].map((id) => shot(id));
    await worker.fetch(await signedRequest(submit("feedback", values, { project: "ideas", files })), makeEnv({ ANNOUNCE_IN_CHANNEL: "false" }), ctx);
    await settle();

    const commits = calls.filter((c) => c.url.includes("/contents/"));
    expect(commits).toHaveLength(3);
    expect(commits.every((c) => c.url.includes("/contents/ADyer-dev/sts2-mod-ideas/7/"))).toBe(true);
    expect(calls.find((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))!.body.body).toContain("`shot-4.png` was not attached: only 3 screenshots");
  });
});
