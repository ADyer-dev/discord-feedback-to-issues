// minimal github rest client: one call, create an issue. the token is a
// fine-grained pat limited to issues read/write on the allowlisted repos, so a
// leaked token cannot touch code, settings, or any other repo.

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

// creates an issue in `repo` ("owner/repo", already validated by config).
// labels that do not exist yet are created by github on first use.
// throws GitHubError on any non-201; never logs or returns the token.
export async function createIssue(token: string, repo: string, issue: NewIssue): Promise<CreatedIssue> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        // github rejects requests without a user agent
        "user-agent": "discord-feedback-to-issues",
      },
      body: JSON.stringify(issue),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GitHubError(0, `github request failed: ${err instanceof Error ? err.message : "unknown"}`);
  }

  if (response.status !== 201) {
    // github error bodies are small json; cap anyway so logs stay bounded
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    throw new GitHubError(response.status, `github returned ${response.status}: ${detail}`);
  }

  const created = (await response.json()) as { number: number; html_url: string };
  return { number: created.number, url: created.html_url };
}
