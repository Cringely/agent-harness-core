// A GitHub with several repositories and pull requests, as the hub (#146) reads it: the App, its
// installations, the tokens it mints and everything candidate selection asks. Not a test file.

import { fakeListings } from "./pr-review-ci-fixtures";
import { BOT_USER_ID, json } from "./pr-review-phase-fixtures";

export const shaOf = (pr: number): string => pr.toString(16).padStart(40, "a");

export interface FakePull {
  number: number;
  // Fields that replace those of the pull request GitHub answers with.
  pull?: Record<string, unknown>;
  // Of its one CI job. Null is a job that is still running.
  conclusion?: string | null;
  events?: unknown[];
  reviews?: unknown[];
}

export const appReview = (pr: number, overrides: Record<string, unknown> = {}) => ({
  id: 800 + pr,
  user: { id: BOT_USER_ID, login: "reviewer[bot]", type: "Bot" },
  state: "COMMENTED",
  commit_id: shaOf(pr),
  ...overrides,
});

// `answer` replaces the answer to a request it returns one for. `log` gets one line per minted token.
export function fakeHubGitHub(
  repos: Record<string, FakePull[]>,
  answer: (method: string, path: string) => Response | undefined = () => undefined,
  log: string[] = [],
) {
  const requests: Array<{ method: string; path: string; search: string; authorization: string; redirect: RequestRedirect | undefined }> = [];
  const profileOf = new Map<string, string>();
  const names = Object.keys(repos);

  const pullOf = (repoId: number, fake: FakePull) => ({
    id: 500 + fake.number,
    number: fake.number,
    state: "open",
    draft: false,
    head: { sha: shaOf(fake.number), ref: `feat/${fake.number}`, repo: { id: repoId } },
    base: { ref: "main" },
    ...fake.pull,
  });

  async function ofRepository(repoId: number, pulls: FakePull[], url: URL, rest: string): Promise<Response> {
    const listed = pulls.map((fake) => pullOf(repoId, fake));
    if (rest === "") return json({ id: repoId, full_name: names[repoId - 1], private: true, default_branch: "main" });
    const number = Number(/^\/(?:pulls|issues)\/(\d+)/.exec(rest)?.[1]);
    const fake = pulls.find((candidate) => candidate.number === number);
    if (rest === `/pulls/${number}`) return fake === undefined ? json({ message: "Not Found" }, 404) : json(pullOf(repoId, fake));
    const page = <T>(items: T[]) => {
      const size = Number(url.searchParams.get("per_page") ?? "30");
      const at = (Number(url.searchParams.get("page") ?? "1") - 1) * size;
      return items.slice(at, at + size);
    };
    if (rest === `/pulls/${number}/reviews`) return json(page(fake?.reviews ?? []));
    if (rest === "/pulls" && url.searchParams.get("state") === "open") return json(page(listed.filter((pull) => pull.state === "open")));
    const onCommit = pulls.filter(({ number: n }) => rest === `/commits/${shaOf(n)}/check-runs`);
    const ended = ({ conclusion = "success" }: FakePull) => ({ status: conclusion === null ? "in_progress" : "completed", conclusion });
    const listings = fakeListings({
      runs: pulls.map((candidate) => ({
        id: 100 + candidate.number,
        event: "pull_request",
        path: ".github/workflows/ci.yml",
        head_sha: shaOf(candidate.number),
        head_branch: `feat/${candidate.number}`,
        head_repository: { id: repoId },
        created_at: "2026-12-25T01:00:00Z",
        run_attempt: 1,
        status: ended(candidate).status,
        pull_requests: [{ number: candidate.number, base: { ref: "main" } }],
      })),
      jobs: Object.fromEntries(
        pulls.map((candidate) => [
          100 + candidate.number,
          [
            {
              id: 200 + candidate.number,
              run_id: 100 + candidate.number,
              run_attempt: 1,
              check_run_url: `https://api.example.test/check-runs/${300 + candidate.number}`,
              name: "build",
              ...ended(candidate),
              runner_id: 7,
              steps: [{}],
            },
          ],
        ]),
      ),
      checkRuns: onCommit.map((candidate) => ({
        id: 300 + candidate.number,
        name: "build",
        app: { slug: "github-actions" },
        head_sha: shaOf(candidate.number),
        ...ended(candidate),
      })),
      pulls: listed,
      events: fake?.events ?? [],
    });
    return json(await listings.get(`${url.pathname}${url.search}`));
  }

  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const authorization = new Headers(init.headers).get("Authorization") ?? "";
    requests.push({ method, path: url.pathname, search: url.search, authorization, redirect: init.redirect });
    const replaced = answer(method, url.pathname);
    if (replaced !== undefined) return replaced;
    if (url.pathname === "/app") return json({ permissions: { pull_requests: "write", contents: "write", metadata: "read", checks: "read", issues: "read", actions: "read" } });
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      const { permissions } = JSON.parse(String(init.body)) as { permissions: Record<string, string> };
      const profile = permissions.pull_requests === "write" ? "post" : "read";
      const token = `fixtureTOKEN_${profile}_${String(profileOf.size + 1).padStart(6, "0")}`;
      profileOf.set(token, profile);
      log.push(`mint ${profile}`);
      return json({ token, expires_at: "2026-12-28T13:00:00Z", permissions, repository_selection: "selected" }, 201);
    }
    const [, repo, rest] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url.pathname) ?? [];
    const index = names.indexOf(repo ?? "");
    if (index === -1) return json({ message: "Not Found" }, 404);
    if (rest === "/installation") return json({ id: 40 + index, repository_selection: "selected" });
    return ofRepository(index + 1, repos[repo!]!, url, rest!);
  }) as unknown as typeof fetch;

  return { impl, requests, profileOf };
}
