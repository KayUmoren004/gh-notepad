/**
 * GitHub's side of the world, as the smoke test reads and changes it: either
 * GitHub's REST API with a token (the owner's, from `gh auth token`, held in
 * memory and never printed or written), or, without one, the app's own
 * notebook routes with the owner's saved sign-in, which reach the same
 * repositories through the app's session.
 *
 * The REST API's base URL is configurable, so the self-test points it at the
 * fake GitHub.
 */
import type { APIRequestContext } from "@playwright/test";

export interface Version {
  commit: string;
  message: string;
}

export type Visibility = "private" | "public" | "missing" | "unknown";

export interface GitHubSide {
  /** How this side reaches GitHub, for the results. */
  readonly via: string;
  /** Whether it is GitHub's REST API with the owner's token. */
  readonly token: boolean;
  /** Every file on the branch: path → blob SHA. */
  files(owner: string, repo: string, branch: string): Promise<Map<string, string>>;
  /** A file's text on the branch, or `null` if there is none. */
  text(owner: string, repo: string, branch: string, path: string): Promise<string | null>;
  /** A file's bytes on the branch (an attachment), or `null`. */
  bytes(owner: string, repo: string, branch: string, path: string): Promise<Uint8Array | null>;
  /** The commits that touched the file, newest first. */
  versions(owner: string, repo: string, branch: string, path: string): Promise<Version[]>;
  /** Whether the repository is private. */
  visibility(owner: string, repo: string, branch: string): Promise<Visibility>;
  /** Writes `text` to `path` in one commit made outside the browser. */
  commitText(owner: string, repo: string, branch: string, path: string, text: string, message: string): Promise<void>;
  /** Deletes the repository: `deleted`, or why not. */
  deleteRepo(owner: string, repo: string): Promise<{ deleted: boolean; detail: string }>;
}

const encodePath = (value: string) => value.split("/").map(encodeURIComponent).join("/");

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GitHub's REST API with a token. */
export function tokenGitHub(apiBase: string, token: string): GitHubSide & { login(): Promise<string> } {
  const base = apiBase.replace(/\/$/, "");
  async function call(method: string, path: string, init: { body?: unknown; accept?: string } = {}): Promise<Response> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: init.accept ?? "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "gh-notepad-smoke-test",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return response;
  }
  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await call(method, path, { body });
    if (!response.ok) throw new HttpError(response.status, `GitHub ${method} ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return (await response.json()) as T;
  }
  const repoPath = (owner: string, repo: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  async function raw(owner: string, repo: string, branch: string, path: string): Promise<Uint8Array | null> {
    const response = await call("GET", `${repoPath(owner, repo)}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, {
      accept: "application/vnd.github.raw+json",
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new HttpError(response.status, `GitHub contents ${path} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  return {
    via: `GitHub's REST API at ${base} with the owner's token`,
    token: true,
    login: async () => (await json<{ login: string }>("GET", "/user")).login,
    files: async (owner, repo, branch) => {
      const tree = await json<{ tree: { path: string; type: string; sha: string }[] }>(
        "GET",
        `${repoPath(owner, repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      );
      return new Map(tree.tree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.sha]));
    },
    text: async (owner, repo, branch, path) => {
      const bytes = await raw(owner, repo, branch, path);
      return bytes && new TextDecoder().decode(bytes);
    },
    bytes: raw,
    versions: async (owner, repo, branch, path) => {
      const commits = await json<{ sha: string; commit: { message: string } }[]>(
        "GET",
        `${repoPath(owner, repo)}/commits?${new URLSearchParams({ sha: branch, path, per_page: "100" })}`,
      );
      return commits.map((commit) => ({ commit: commit.sha, message: commit.commit.message }));
    },
    visibility: async (owner, repo) => {
      const response = await call("GET", repoPath(owner, repo));
      if (response.status === 404) return "missing";
      if (!response.ok) return "unknown";
      return ((await response.json()) as { private: boolean }).private ? "private" : "public";
    },
    commitText: async (owner, repo, branch, path, text, message) => {
      for (let attempt = 0; ; attempt++) {
        const ref = await json<{ object: { sha: string } }>("GET", `${repoPath(owner, repo)}/git/ref/heads/${encodeURIComponent(branch)}`);
        const parent = await json<{ tree: { sha: string } }>("GET", `${repoPath(owner, repo)}/git/commits/${ref.object.sha}`);
        const tree = await json<{ sha: string }>("POST", `${repoPath(owner, repo)}/git/trees`, {
          base_tree: parent.tree.sha,
          tree: [{ path, mode: "100644", type: "blob", content: text }],
        });
        const commit = await json<{ sha: string }>("POST", `${repoPath(owner, repo)}/git/commits`, {
          message,
          tree: tree.sha,
          parents: [ref.object.sha],
        });
        try {
          await json("PATCH", `${repoPath(owner, repo)}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: commit.sha });
          return;
        } catch (error) {
          // The app synced meanwhile: start again from the new head.
          if (!(error instanceof HttpError && error.status === 422) || attempt >= 2) throw error;
        }
      }
    },
    deleteRepo: async (owner, repo) => {
      const response = await call("DELETE", repoPath(owner, repo));
      if (response.status === 204) return { deleted: true, detail: "deleted" };
      if (response.status === 403) {
        return { deleted: false, detail: "GitHub refused (403): the token lacks the delete_repo scope; run `gh auth refresh -s delete_repo` before the next run" };
      }
      return { deleted: false, detail: `GitHub answered ${response.status}` };
    },
  };
}

/**
 * The app's own notebook routes, with the owner's session: everything the
 * owner's devices can read, and commits like theirs. `anonymousApi` is GitHub's
 * REST API base, asked without credentials whether a repository is public.
 */
export function appRoutesGitHub(api: APIRequestContext, anonymousApi: string): GitHubSide {
  const notebook = (owner: string, repo: string) => `/api/notebooks/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
    if (!response.ok()) throw new HttpError(response.status(), `The app's ${what} route answered ${response.status()}: ${(await response.text()).slice(0, 200)}`);
    return (await response.json()) as T;
  }
  async function head(owner: string, repo: string, branch: string): Promise<string> {
    const answer = await json<{ commit: string }>(await api.get(`${notebook(owner, repo)}/head?${new URLSearchParams({ branch })}`), "head");
    return answer.commit;
  }
  async function files(owner: string, repo: string, branch: string): Promise<Map<string, string>> {
    const commit = await head(owner, repo, branch);
    const answer = await json<{ files: { path: string; sha: string }[] }>(
      await api.get(`${notebook(owner, repo)}/files?${new URLSearchParams({ commit })}`),
      "files",
    );
    return new Map(answer.files.map((file) => [file.path, file.sha]));
  }

  return {
    via: "the app's own notebook routes with the owner's saved sign-in (no GitHub CLI token)",
    token: false,
    files,
    text: async (owner, repo, branch, path) => {
      const sha = (await files(owner, repo, branch)).get(path);
      if (!sha) return null;
      const answer = await json<{ blobs: Record<string, string> }>(await api.post(`${notebook(owner, repo)}/blobs`, { data: { shas: [sha] } }), "blobs");
      return answer.blobs[sha] ?? null;
    },
    bytes: async (owner, repo, branch, path) => {
      if (!path.startsWith("attachments/")) throw new Error("The app serves only attachments as bytes");
      const response = await api.get(`${notebook(owner, repo)}/${encodePath(path)}?${new URLSearchParams({ branch })}`);
      if (response.status() === 404) return null;
      if (!response.ok()) throw new HttpError(response.status(), `The app's attachment route answered ${response.status()}`);
      return new Uint8Array(await response.body());
    },
    versions: async (owner, repo, branch, path) => {
      const answer = await json<{ versions: { commit: string; message: string }[] }>(
        await api.get(`${notebook(owner, repo)}/versions?${new URLSearchParams({ branch, path })}`),
        "versions",
      );
      return answer.versions.map(({ commit, message }) => ({ commit, message }));
    },
    visibility: async (owner, repo, branch) => {
      try {
        await head(owner, repo, branch);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return "missing";
        return "unknown";
      }
      // The app can read it; GitHub without credentials can't see a private repository.
      const anonymous = await fetch(`${anonymousApi.replace(/\/$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "gh-notepad-smoke-test" },
      }).catch(() => null);
      if (!anonymous) return "unknown";
      if (anonymous.status === 404) return "private";
      if (anonymous.ok) return ((await anonymous.json()) as { private?: boolean }).private ? "private" : "public";
      return "unknown";
    },
    commitText: async (owner, repo, branch, path, text, message) => {
      for (let attempt = 0; ; attempt++) {
        const base = await head(owner, repo, branch);
        const response = await api.post(`${notebook(owner, repo)}/commits`, {
          data: { branch, base, message, changes: [{ path, content: text }] },
        });
        if (response.status() === 409 && attempt < 2) continue;
        await json(response, "commits");
        return;
      }
    },
    deleteRepo: async () => ({ deleted: false, detail: "needs the GitHub CLI signed in as the owner (with the delete_repo scope)" }),
  };
}
