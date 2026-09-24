// minimal github rest client: create an issue, and commit a file for screenshots.
// the token is a fine-grained pat limited to the allowlisted repos with issues
// read/write plus contents read/write (only ever used on the attachments repo),
// so a leaked token cannot touch settings or any other repo.

const GITHUB_API = "https://api.github.com";
// worst case must finish well inside the worker's 30s waitUntil budget
const REQUEST_TIMEOUT_MS = 10_000;

export interface NewIssue {
  title: string;
  body: string;
  labels: string[];
}

export interface CreatedIssue {
  number: number;
  url: string;
}

// carries the http status so callers can tell auth problems (expired pat) from
// transient ones without parsing message text. status 0 = network/timeout.
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

// one authenticated call. `expected` is the success status (github uses 201 for
// issue and file creation, 200 for updates). throws GitHubError otherwise; never
// logs the token.
async function githubCall<T>(
  token: string,
  method: "POST" | "PUT" | "PATCH",
  path: string,
  body: unknown,
  expected: number,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        // github rejects requests without a user agent
        "user-agent": "discord-feedback-to-issues",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GitHubError(0, `github request failed: ${err instanceof Error ? err.message : "unknown"}`);
  }

  if (response.status !== expected) {
    // github error bodies are small json; cap anyway so logs stay bounded
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    throw new GitHubError(response.status, `github returned ${response.status}: ${detail}`);
  }
  return (await response.json()) as T;
}

// creates an issue in `repo` ("owner/repo", already validated by config).
// labels that do not exist yet are created by github on first use.
export async function createIssue(token: string, repo: string, issue: NewIssue): Promise<CreatedIssue> {
  const created = await githubCall<{ number: number; html_url: string }>(
    token,
    "POST",
    `/repos/${repo}/issues`,
    issue,
    201,
  );
  return { number: created.number, url: created.html_url };
}

// replaces the body of an existing issue. used to embed screenshots after the
// issue number is known, since the files are stored under that number.
export async function updateIssueBody(token: string, repo: string, number: number, body: string): Promise<void> {
  await githubCall<unknown>(token, "PATCH", `/repos/${repo}/issues/${number}`, { body }, 200);
}

export interface CommittedFile {
  // github.com/<repo>/blob/<branch>/<path>; add ?raw=true to embed as an image
  url: string;
}

// commits `bytes` to `path` on the default branch of `repo` via the contents api.
// the path must be new (no sha is sent), so a collision fails with 422 rather
// than overwriting; callers pick unique names. base64 is built in chunks since
// String.fromCharCode cannot take a multi-mb array as arguments.
export async function commitFile(
  token: string,
  repo: string,
  path: string,
  message: string,
  bytes: Uint8Array,
): Promise<CommittedFile> {
  const created = await githubCall<{ content: { html_url: string } }>(
    token,
    "PUT",
    `/repos/${repo}/contents/${path}`,
    { message, content: toBase64(bytes) },
    201,
  );
  return { url: created.content.html_url };
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
