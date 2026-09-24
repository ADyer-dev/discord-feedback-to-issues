import { describe, expect, it } from "vitest";
import { sniffImage, storagePath } from "../src/attachments";
import { loadTargets, parseIdList } from "../src/config";
import { MANAGE_GUILD, hasPermission, modalAttachments, modalValues, type Interaction } from "../src/discord";
import { toBase64 } from "../src/github";
import { buildIssueBody, cleanText, cleanTitle, inlineCode, neutralizeMentions } from "../src/sanitize";
import { hexToBytes } from "../src/verify";

describe("loadTargets", () => {
  const ok = { projects: { a: { name: "A", repo: "owner/repo" } } };

  it("accepts a valid allowlist and treats ideas and attachments as optional", () => {
    const targets = loadTargets(ok);
    expect(targets.projects.get("a")).toEqual({ name: "A", repo: "owner/repo", shareLink: false });
    expect(targets.ideas).toBeNull();
    expect(targets.attachments).toBeNull();
    expect(loadTargets({ ...ok, attachments: { repo: "owner/shots" } }).attachments).toEqual({ repo: "owner/shots" });
  });

  it.each([
    ["path traversal repo", { projects: { a: { name: "A", repo: "owner/../x" } } }],
    ["extra path segment", { projects: { a: { name: "A", repo: "owner/repo/issues" } } }],
    ["key with separator", { projects: { "a|b": { name: "A", repo: "owner/repo" } } }],
    ["empty projects", { projects: {} }],
    ["bad ideas repo", { ...ok, ideas: { name: "I", repo: "nope" } }],
    // "ideas" is the reserved select value for the ideas repo
    ["project key that shadows the ideas option", { projects: { ideas: { name: "A", repo: "owner/repo" } } }],
    ["bad attachments repo", { ...ok, attachments: { repo: "owner/../x" } }],
    ["attachments without a repo", { ...ok, attachments: {} }],
  ])("rejects %s", (_, raw) => {
    expect(() => loadTargets(raw)).toThrow();
  });
});

describe("helpers", () => {
  it("parses id lists, ignoring blanks", () => {
    expect([...parseIdList(" 1, 2 ,,")]).toEqual(["1", "2"]);
    expect(parseIdList(undefined).size).toBe(0);
  });

  it("rejects malformed hex", () => {
    expect(hexToBytes("zz", 1)).toBeNull();
    expect(hexToBytes("abcd", 1)).toBeNull();
    expect(hexToBytes("0aff", 2)).toEqual(new Uint8Array([10, 255]));
  });

  it("reads text and select values from both label and legacy action row shapes", () => {
    expect(
      modalValues([
        { type: 18, component: { type: 4, custom_id: "title", value: "t" } },
        { type: 1, components: [{ type: 4, custom_id: "details", value: "d" }] },
        { type: 18, component: { type: 3, custom_id: "project", values: ["p"] } },
        { type: 1, components: [{ type: 3, custom_id: "legacy", values: ["l", "ignored"] }] },
        // file uploads are not values; an empty select yields nothing
        { type: 18, component: { type: 19, custom_id: "files", values: ["1"] } },
        { type: 18, component: { type: 3, custom_id: "none", values: [] } },
      ]),
    ).toEqual({ title: "t", details: "d", project: "p", legacy: "l" });
  });

  it("resolves file upload ids to attachments and drops unresolved or malformed ones", () => {
    const data: Interaction["data"] = {
      components: [
        { type: 18, component: { type: 19, custom_id: "files", values: ["1", "2", "3"] } },
        { type: 18, component: { type: 19, custom_id: "other", values: ["9"] } },
      ],
      resolved: {
        attachments: {
          "1": { id: "1", filename: "a.png", size: 10, url: "https://cdn.discordapp.com/a" },
          "3": { id: "3", filename: "c.png", size: "10" as unknown as number, url: "https://cdn.discordapp.com/c" },
          "9": { id: "9", filename: "z.png", size: 10, url: "https://cdn.discordapp.com/z" },
        },
      },
    };
    expect(modalAttachments(data, "files").map((a) => a.id)).toEqual(["1"]);
    expect(modalAttachments(undefined, "files")).toEqual([]);
  });

  it("checks permission bits and fails closed on junk", () => {
    const at = (permissions: string | undefined) =>
      ({ member: { user: { id: "1", username: "u" }, permissions } }) as unknown as Interaction;
    expect(hasPermission(at("32"), MANAGE_GUILD)).toBe(true);
    // administrator (bit 3) alone does not set the manage guild bit
    expect(hasPermission(at("8"), MANAGE_GUILD)).toBe(false);
    expect(hasPermission(at(String((1n << 40n) | 32n)), MANAGE_GUILD)).toBe(true);
    expect(hasPermission(at(undefined), MANAGE_GUILD)).toBe(false);
    expect(hasPermission(at("-32"), MANAGE_GUILD)).toBe(false);
    expect(hasPermission(at("x"), MANAGE_GUILD)).toBe(false);
  });

  it("identifies images by magic bytes only", () => {
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("png");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpg");
    expect(sniffImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("gif");
    expect(sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("webp");
    // riff that is not webp (e.g. wav)
    expect(sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(sniffImage(new Uint8Array([]))).toBeNull();
  });

  it("names screenshots after the issue they belong to", () => {
    expect(storagePath({ repo: "ADyer-dev/sts2-spire-qol", number: 42 }, 0, "png")).toBe("ADyer-dev/sts2-spire-qol/42/1.png");
    expect(storagePath({ repo: "o/r", number: 3 }, 2, "webp")).toBe("o/r/3/3.webp");
  });

  it("base64 encodes across chunk boundaries", () => {
    const bytes = new Uint8Array(0x8000 * 2 + 7).map((_, i) => i % 251);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(toBase64(new Uint8Array([]))).toBe("");
  });
});

describe("sanitize", () => {
  it("breaks mentions without removing the text", () => {
    expect(neutralizeMentions("hi @octocat")).toBe(`hi @${String.fromCharCode(0x200b)}octocat`);
  });

  it("strips control chars but keeps tabs and newlines", () => {
    // built from char codes so no invisible characters live in this file
    const dirty = `a${String.fromCharCode(0)}b${String.fromCharCode(7)}c${String.fromCharCode(127)}\td\r\ne`;
    expect(cleanText(dirty)).toBe("abc\td\ne");
  });

  it("flattens and caps titles", () => {
    expect(cleanTitle("  a\n\nb  ")).toBe("a b");
    expect(cleanTitle("x".repeat(400)).length).toBe(250);
  });

  it("keeps hostile display names inside the code span", () => {
    expect(inlineCode("ev`il\n# name")).toBe("`ev'il # name`");
  });

  it("skips blank sections and omits the submitter when not provided", () => {
    const body = buildIssueBody({
      sections: [
        { heading: "details", text: "it broke" },
        { heading: "steps to reproduce", text: "   " },
      ],
      typeName: "Bug",
    });
    expect(body).toContain("### details\n\nit broke");
    expect(body).not.toContain("steps to reproduce");
    expect(body).toContain("submitted via discord · type: bug");
  });
});
