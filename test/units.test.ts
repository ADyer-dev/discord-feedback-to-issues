import { describe, expect, it } from "vitest";
import { loadTargets, parseIdList } from "../src/config";
import { modalValues } from "../src/discord";
import { buildIssueBody, cleanText, cleanTitle, inlineCode, neutralizeMentions } from "../src/sanitize";
import { hexToBytes } from "../src/verify";

describe("loadTargets", () => {
  const ok = { projects: { a: { name: "A", repo: "owner/repo" } } };

  it("accepts a valid allowlist and treats ideas as optional", () => {
    const targets = loadTargets(ok);
    expect(targets.projects.get("a")).toEqual({ name: "A", repo: "owner/repo", shareLink: false });
    expect(targets.ideas).toBeNull();
  });

  it.each([
    ["path traversal repo", { projects: { a: { name: "A", repo: "owner/../x" } } }],
    ["extra path segment", { projects: { a: { name: "A", repo: "owner/repo/issues" } } }],
    ["key with separator", { projects: { "a|b": { name: "A", repo: "owner/repo" } } }],
    ["empty projects", { projects: {} }],
    ["bad ideas repo", { ...ok, ideas: { name: "I", repo: "nope" } }],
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

  it("reads values from both label and legacy action row shapes", () => {
    expect(
      modalValues([
        { type: 18, component: { type: 4, custom_id: "title", value: "t" } },
        { type: 1, components: [{ type: 4, custom_id: "details", value: "d" }] },
      ]),
    ).toEqual({ title: "t", details: "d" });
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
