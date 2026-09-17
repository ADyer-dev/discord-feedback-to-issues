// end-to-end tests of the fetch handler with real ed25519 signatures and a
// stubbed global fetch standing in for github and discord.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/config";

const GUILD = "111";
const CHANNEL = "222";
const OTHER_CHANNEL = "333";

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
  member: { user: { id: "42", username: "friend", global_name: "Friend" }, nick: null },
};

const command = (name: string, options: Record<string, string>, extra: object = {}) => ({
  ...base,
  type: 2,
  data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) },
  ...extra,
});

const submit = (customId: string, values: Record<string, string>, extra: object = {}) => ({
  ...base,
  type: 5,
  data: {
    custom_id: customId,
    components: Object.entries(values).map(([custom_id, value]) => ({
      type: 18,
      component: { type: 4, custom_id, value },
    })),
  },
  ...extra,
});

// routes stubbed fetch calls by host and records them for assertions
function stubFetch(github: () => Response) {
  const calls: { url: string; method: string; body: any; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      body: JSON.parse(init.body as string),
      headers: new Headers(init.headers),
    });
    return url.startsWith("https://api.github.com") ? github() : new Response("{}", { status: 200 });
  });
  return calls;
}

const created = () =>
  new Response(JSON.stringify({ number: 7, html_url: "https://github.com/o/r/issues/7" }), { status: 201 });

describe("request verification", () => {
  it("answers a signed ping with pong", async () => {
    const res = await worker.fetch(await signedRequest({ type: 1 }), makeEnv(), makeCtx().ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  it("rejects a tampered body with 401", async () => {
    const req = await signedRequest(command("feedback", { project: "spire-qol", type: "bug" }), { tamper: true });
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

describe("/feedback command", () => {
  it("opens a modal carrying project and type in the custom_id", async () => {
    const req = await signedRequest(command("feedback", { project: "spire-qol", type: "bug" }));
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.type).toBe(9);
    expect(body.data.custom_id).toBe("feedback|spire-qol|bug");
    // bugs get the optional repro field
    expect(body.data.components.map((c: any) => c.component.custom_id)).toEqual(["title", "details", "extra"]);
  });

  it("refuses a project that is not on the allowlist", async () => {
    const req = await signedRequest(command("feedback", { project: "not-a-project", type: "bug" }));
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
  });

  it("refuses guilds that are not allowlisted, and fails closed when none are set", async () => {
    for (const env of [makeEnv({ ALLOWED_GUILD_IDS: "555" }), makeEnv({ ALLOWED_GUILD_IDS: "" })]) {
      const req = await signedRequest(command("feedback", { project: "spire-qol", type: "bug" }));
      const body = (await (await worker.fetch(req, env, makeCtx().ctx)).json()) as any;
      expect(body.type).toBe(4);
      expect(body.data.content).toContain("isn't enabled");
    }
  });

  it("points users at the right channel", async () => {
    const req = await signedRequest(
      command("feedback", { project: "spire-qol", type: "bug" }, { channel_id: OTHER_CHANNEL }),
    );
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.data.content).toContain(`<#${CHANNEL}>`);
  });
});

describe("/idea command", () => {
  it("opens the idea modal for a chosen kind", async () => {
    const req = await signedRequest(command("idea", { kind: "general" }));
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.type).toBe(9);
    expect(body.data.custom_id).toBe("idea|general");
  });

  it("refuses a missing kind (required option, so this means a stale command definition)", async () => {
    const req = await signedRequest(command("idea", {}));
    expect(((await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any).type).toBe(4);
  });

  it("shares the single channel allowlist with /feedback", async () => {
    const req = await signedRequest(command("idea", { kind: "new-mod" }, { channel_id: OTHER_CHANNEL }));
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.data.content).toContain(`<#${CHANNEL}>`);
  });
});

describe("modal submit", () => {
  const values = { title: "Needle card crashes @everyone", details: "Playing Stitch with @octocat crashes the run." };

  it("defers, files the issue, confirms privately, and announces publicly", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("feedback|spire-qol|bug", { ...values, extra: "1. play stitch" }));
    const body = (await (await worker.fetch(req, makeEnv(), ctx)).json()) as any;
    expect(body).toEqual({ type: 5, data: { flags: 64 } });
    await settle();

    const [gh, edit, post] = calls;
    expect(gh!.url).toBe("https://api.github.com/repos/ADyer-dev/sts2-spire-qol/issues");
    expect(gh!.headers.get("authorization")).toBe("Bearer test-token");
    expect(gh!.body.labels).toEqual(["discord-feedback", "needs-triage", "bug"]);
    // mentions are neutralized so github notifies nobody
    expect(gh!.body.title).not.toContain("@everyone");
    expect(gh!.body.body).not.toContain("@octocat");
    expect(gh!.body.body).toContain("### steps to reproduce");
    expect(gh!.body.body).toContain("`Friend`");

    expect(edit!.method).toBe("PATCH");
    expect(edit!.url).toContain("/webhooks/999/interaction-token/messages/@original");
    expect(edit!.body.content).toContain("Spire QoL #7");
    // private repo: no link that would 404 for friends
    expect(edit!.body.content).not.toContain("github.com");

    expect(post!.method).toBe("POST");
    expect(post!.body.allowed_mentions).toEqual({ parse: [] });
  });

  it("routes ideas to the ideas repo with the kind label", async () => {
    const calls = stubFetch(created);
    const { ctx, settle } = makeCtx();
    const req = await signedRequest(submit("idea|new-mod", values));
    await worker.fetch(req, makeEnv({ ANNOUNCE_IN_CHANNEL: "false", INCLUDE_SUBMITTER: "false" }), ctx);
    await settle();

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/ADyer-dev/sts2-mod-ideas/issues");
    expect(calls[0]!.body.labels).toContain("mod-idea");
    expect(calls[0]!.body.body).not.toContain("Friend");
  });

  it("rejects a forged custom_id without calling github", async () => {
    const calls = stubFetch(created);
    for (const id of ["feedback|evil/repo|bug", "feedback|spire-qol|bug|x", "idea|new-mod|x", "nope"]) {
      const req = await signedRequest(submit(id, values));
      const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
      expect(body.type).toBe(4);
    }
    expect(calls).toHaveLength(0);
  });

  it("returns the user's text when rate limited", async () => {
    const calls = stubFetch(created);
    const env = makeEnv({ FEEDBACK_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit });
    const req = await signedRequest(submit("feedback|spire-qol|bug", values));
    const body = (await (await worker.fetch(req, env, makeCtx().ctx)).json()) as any;
    expect(body.data.content).toContain("Playing Stitch");
    expect(calls).toHaveLength(0);
  });

  it("rejects whitespace-only input", async () => {
    const calls = stubFetch(created);
    const req = await signedRequest(submit("feedback|spire-qol|bug", { title: "      ", details: "            " }));
    const body = (await (await worker.fetch(req, makeEnv(), makeCtx().ctx)).json()) as any;
    expect(body.type).toBe(4);
    expect(calls).toHaveLength(0);
  });

  it("tells the user and echoes their text when github fails", async () => {
    const calls = stubFetch(() => new Response('{"message":"Bad credentials"}', { status: 401 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, settle } = makeCtx();
    await worker.fetch(await signedRequest(submit("feedback|spire-qol|bug", values)), makeEnv(), ctx);
    await settle();

    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.content).toContain("couldn't be filed");
    expect(calls[1]!.body.content).toContain("Playing Stitch");
    // the token must never reach logs
    expect(JSON.stringify(errors.mock.calls)).not.toContain("test-token");
    errors.mockRestore();
  });
});
