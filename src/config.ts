import rawConfig from "../projects.json";

// worker bindings. vars come from wrangler.jsonc, GITHUB_TOKEN from `wrangler secret put`.
// the discord bot token is deliberately absent: followups authenticate with the
// per-interaction token, so the worker never holds a long-lived discord credential.
export interface Env {
  DISCORD_PUBLIC_KEY: string;
  ALLOWED_GUILD_IDS: string;
  ALLOWED_CHANNEL_IDS: string;
  INCLUDE_SUBMITTER: string;
  ANNOUNCE_IN_CHANNEL: string;
  GITHUB_TOKEN: string;
  FEEDBACK_LIMITER: RateLimit;
}

export interface Project {
  // display name shown in the discord dropdown and replies
  name: string;
  // "owner/repo" that receives the issue
  repo: string;
  // include the issue url in discord replies. leave false for private repos,
  // where the link would 404 for friends who are not collaborators
  shareLink: boolean;
}

// where screenshots are committed. a repo of its own so mod repos never carry
// binary blobs and every screenshot has one predictable home
export interface AttachmentTarget {
  // "owner/repo" that receives the files
  repo: string;
}

export interface Targets {
  // allowlist behind the mod dropdown in the form
  projects: ReadonlyMap<string, Project>;
  // catch-all for ideas not tied to a listed mod; shown as the last dropdown
  // option, null hides it
  ideas: Project | null;
  // null hides the screenshot field
  attachments: AttachmentTarget | null;
}

// keys travel inside modal select values, so keep them short and delimiter-free
const KEY_PATTERN = /^[a-z0-9-]{1,32}$/;
// strict owner/repo shape; blocks path tricks like "a/b/../../user" in the api url
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
// discord caps string select options at 25; one slot is kept for the ideas entry
const MAX_PROJECTS = 24;
// select value that routes to the ideas repo; reserved so a project key can
// never shadow it (loadTargets rejects it)
export const IDEAS_KEY = "ideas";
// extra label on everything filed to the ideas repo
export const IDEAS_LABEL = "mod-idea";

function parseProject(where: string, value: unknown): Project {
  const p = value as Partial<Project> | null;
  if (!p || typeof p !== "object") throw new Error(`${where}: must be an object`);
  if (typeof p.name !== "string" || p.name.length === 0 || p.name.length > 100) {
    throw new Error(`${where}: name must be 1-100 chars`);
  }
  if (typeof p.repo !== "string" || !REPO_PATTERN.test(p.repo) || p.repo.includes("..")) {
    throw new Error(`${where}: repo must be "owner/repo"`);
  }
  return { name: p.name, repo: p.repo, shareLink: p.shareLink === true };
}

function parseAttachments(value: unknown): AttachmentTarget {
  const a = value as Partial<AttachmentTarget> | null;
  if (!a || typeof a !== "object") throw new Error("attachments: must be an object");
  if (typeof a.repo !== "string" || !REPO_PATTERN.test(a.repo) || a.repo.includes("..")) {
    throw new Error('attachments: repo must be "owner/repo"');
  }
  return { repo: a.repo };
}

// validates the allowlist once at module load so a bad projects.json fails the
// deploy/first request loudly instead of misrouting issues later
export function loadTargets(raw: unknown): Targets {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("projects.json must be an object");
  }
  const {
    projects: rawProjects,
    ideas: rawIdeas,
    attachments: rawAttachments,
  } = raw as { projects?: unknown; ideas?: unknown; attachments?: unknown };
  if (typeof rawProjects !== "object" || rawProjects === null || Array.isArray(rawProjects)) {
    throw new Error('projects.json: "projects" must be an object keyed by project key');
  }
  const entries = Object.entries(rawProjects);
  if (entries.length === 0 || entries.length > MAX_PROJECTS) {
    throw new Error(`projects.json must define 1-${MAX_PROJECTS} projects`);
  }
  const projects = new Map<string, Project>();
  for (const [key, value] of entries) {
    if (!KEY_PATTERN.test(key)) throw new Error(`invalid project key: ${key}`);
    if (key === IDEAS_KEY) throw new Error(`project key "${IDEAS_KEY}" is reserved for the ideas repo`);
    projects.set(key, parseProject(`project ${key}`, value));
  }
  const ideas = rawIdeas === undefined || rawIdeas === null ? null : parseProject("ideas", rawIdeas);
  const attachments =
    rawAttachments === undefined || rawAttachments === null ? null : parseAttachments(rawAttachments);
  return { projects, ideas, attachments };
}

export const TARGETS = loadTargets(rawConfig);

interface Kind {
  // human readable kind, shown in the type dropdown, modal title and issue footer
  name: string;
  // github label for this kind
  label: string;
}

// feedback types offered in the form's second dropdown. keys travel inside the
// select value and are re-validated on submit.
export const FEEDBACK_TYPES = {
  bug: { name: "Bug", label: "bug" },
  idea: { name: "Idea / request", label: "enhancement" },
} as const satisfies Record<string, Kind>;

export type FeedbackType = keyof typeof FEEDBACK_TYPES;

export function isFeedbackType(value: unknown): value is FeedbackType {
  return typeof value === "string" && Object.hasOwn(FEEDBACK_TYPES, value);
}

// labels on every issue so triage can filter on source and state
export const BASE_LABELS = ["discord-feedback", "needs-triage"] as const;

// parses a comma separated id list var into a set; blanks are ignored
export function parseIdList(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}
