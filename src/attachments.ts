// screenshot handling. discord cdn links are signed and expire within a day, so
// linking them from an issue would leave broken images. instead each file is
// downloaded during the interaction, checked to really be an image, and committed
// to the attachments repo under the issue's own folder; the issue body is then
// updated to embed the github url.
//
// every file is handled independently and failures never block the issue: a
// screenshot that cannot be stored becomes a note in the issue body instead.

import { commitFile } from "./github";
import type { DiscordAttachment } from "./discord";

// discord's free upload cap is 10 mb; staying under it keeps memory and the
// base64 encode (cpu bound, and cpu is metered) small per file
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
// modal budget is 5 components; bugs already use 4, so the field is a single
// slot and the count is kept small to bound total work inside one interaction
export const MAX_ATTACHMENTS = 3;
// download and commit each get their own budget; downloads overlap with issue
// creation, and everything must fit in the 30s waitUntil window
const DOWNLOAD_TIMEOUT_MS = 8_000;

// only hosts discord serves attachments from. the url comes from a signed discord
// payload, but the check costs nothing and stops the worker fetching anything else
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

// magic bytes decide the type and file extension; the client-supplied
// content_type and filename are never trusted for what gets committed
const IMAGE_SIGNATURES: { ext: string; test: (b: Uint8Array) => boolean }[] = [
  { ext: "png", test: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { ext: "jpg", test: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { ext: "gif", test: (b) => startsWith(b, [0x47, 0x49, 0x46, 0x38]) },
  { ext: "webp", test: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]) },
];

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((v, i) => bytes[i] === v);
}

// returns the extension for a recognised image, or null for anything else
export function sniffImage(bytes: Uint8Array): string | null {
  return IMAGE_SIGNATURES.find((s) => s.test(bytes))?.ext ?? null;
}

export interface StoredAttachment {
  // markdown-embeddable url on github.com
  url: string;
  filename: string;
}

export interface SkippedAttachment {
  // user supplied; callers must escape it before rendering
  filename: string;
  reason: string;
}

export interface AttachmentOutcome {
  stored: StoredAttachment[];
  // one entry per file that was not stored
  skipped: SkippedAttachment[];
}

// cheap checks on the metadata discord provides, before any download happens
function precheck(a: DiscordAttachment): string | null {
  if (a.size > MAX_ATTACHMENT_BYTES) return `over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`;
  if (a.content_type && !a.content_type.startsWith("image/")) return "not an image";
  let host: string;
  try {
    host = new URL(a.url).hostname;
  } catch {
    return "bad url";
  }
  if (!CDN_HOSTS.has(host)) return "bad url";
  return null;
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`cdn returned ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // discord's reported size is not trusted; the real body is what gets checked
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error("body over size cap");
  return bytes;
}

// a file the worker has fetched and verified, or the reason it was skipped.
// downloads happen before the issue exists so they can overlap with creating it
export type Download =
  | { filename: string; bytes: Uint8Array; ext: string }
  | { filename: string; reason: string };

export interface IssueRef {
  // "owner/repo" the issue was filed in
  repo: string;
  number: number;
}

// <owner>/<repo>/<issue number>/<n>.<ext>: one folder per issue, so pruning
// screenshots for a closed issue is deleting that folder. issue numbers never
// repeat, so no random suffix is needed for uniqueness
export function storagePath(issue: IssueRef, index: number, ext: string): string {
  return `${issue.repo}/${issue.number}/${index + 1}.${ext}`;
}

// detail goes to logs for the operator; the user only learns it failed
function logFailure(stage: "download" | "commit", err: unknown): void {
  const error = err instanceof Error ? err.message : "unknown";
  console.error(JSON.stringify({ event: "attachment_failed", stage, error }));
}

// fetches and verifies up to MAX_ATTACHMENTS files in parallel. never throws;
// every input maps to exactly one Download so the caller can report each file
export async function downloadAttachments(attachments: DiscordAttachment[]): Promise<Download[]> {
  const wanted = attachments.slice(0, MAX_ATTACHMENTS);
  const results = await Promise.allSettled(
    wanted.map(async (a): Promise<Download> => {
      const reason = precheck(a);
      if (reason) return { filename: a.filename, reason };
      const bytes = await download(a.url);
      const ext = sniffImage(bytes);
      return ext ? { filename: a.filename, bytes, ext } : { filename: a.filename, reason: "not an image" };
    }),
  );
  const downloads: Download[] = results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    logFailure("download", r.reason);
    return { filename: wanted[i]!.filename, reason: "upload failed" };
  });
  for (const extra of attachments.slice(MAX_ATTACHMENTS)) {
    downloads.push({ filename: extra.filename, reason: `only ${MAX_ATTACHMENTS} screenshots per report` });
  }
  return downloads;
}

// commits the verified files under the issue's folder. commits run one at a
// time because concurrent writes to the same branch can race on github's side
// and fail with 409. never throws: the issue already exists and the caller
// renders `skipped` into its body.
export async function commitAttachments(
  token: string,
  repo: string,
  downloads: Download[],
  issue: IssueRef,
): Promise<AttachmentOutcome> {
  const outcome: AttachmentOutcome = { stored: [], skipped: [] };
  for (const [i, d] of downloads.entries()) {
    if ("reason" in d) {
      outcome.skipped.push({ filename: d.filename, reason: d.reason });
      continue;
    }
    try {
      const file = await commitFile(token, repo, storagePath(issue, i, d.ext), `screenshot for ${issue.repo}#${issue.number}`, d.bytes);
      outcome.stored.push({ url: file.url, filename: d.filename });
    } catch (err) {
      logFailure("commit", err);
      outcome.skipped.push({ filename: d.filename, reason: "upload failed" });
    }
  }
  return outcome;
}
