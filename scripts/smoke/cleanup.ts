/**
 * Removes what a run made, and only that: notes and folders whose path carries
 * the run id (in place or in the Trash), the attachments those notes link that
 * weren't in the notebook when the run started, their share links (stopped for
 * good, so none stays public), and the shared notebook `smoke-<runid>` with its
 * collaborators and invitations. Works through the app's own routes with the
 * owner's sign-in, plus GitHub's API (a token) to delete the repository.
 */
import type { APIRequestContext } from "@playwright/test";
import type { GitHubSide } from "./github";
import type { Step } from "./results";
import { brief } from "./world";

export interface CleanupInput {
  api: APIRequestContext;
  github: GitHubSide;
  owner: string;
  branch: string;
  runId: string;
  /** The personal notebook's paths when the run started, or null when unknown (a later `--cleanup`). */
  baseline: Set<string> | null;
  sharedNotebook: string | null;
  invited: string | null;
  /** In the self-test, the fake GitHub can't delete a repository: said, not counted as left. */
  selfTest?: boolean;
}

const notebook = (owner: string, repo: string) => `/api/notebooks/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  if (!response.ok()) throw new Error(`${what} answered ${response.status()}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as T;
}

export async function cleanUp(input: CleanupInput): Promise<Step[]> {
  const steps: Step[] = [];
  const log = (kind: Step["kind"], text: string) => {
    steps.push({ kind, text });
    console.log(`  ${kind}: ${text}`);
  };
  try {
    await cleanPersonalNotebook(input, log);
  } catch (error) {
    log("FAIL", `my-notes: ${brief(error)}; left: every path with "${input.runId}" in it`);
  }
  try {
    await cleanSharedNotebook(input, log);
  } catch (error) {
    log("FAIL", `smoke-${input.runId}: ${brief(error)}`);
  }
  return steps;
}

async function cleanPersonalNotebook({ api, owner, branch, runId, baseline }: CleanupInput, log: (kind: Step["kind"], text: string) => void) {
  const base = notebook(owner, "my-notes");
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await json<{ commit: string }>(await api.get(`${base}/head?${new URLSearchParams({ branch })}`), "head");
    const { files } = await json<{ files: { path: string; sha: string }[] }>(
      await api.get(`${base}/files?${new URLSearchParams({ commit: head.commit })}`),
      "files",
    );
    const mine = files.filter((file) => file.path.includes(runId));
    if (mine.length === 0) {
      log("ok", `my-notes: nothing with "${runId}" left`);
      return;
    }
    const notes = mine.filter((file) => file.path.endsWith(".md"));
    const texts = notes.length
      ? (await json<{ blobs: Record<string, string> }>(await api.post(`${base}/blobs`, { data: { shas: notes.map((note) => note.sha) } }), "blobs")).blobs
      : {};

    // Share links first, stopped for good: deleting the files alone would leave them public.
    const shareIds = new Set<string>();
    const attachments = new Set<string>();
    for (const text of Object.values(texts)) {
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
      const share = /^share:\s*["']?([A-Za-z0-9_-]{22})["']?\s*$/m.exec(frontmatter)?.[1];
      if (share) shareIds.add(share);
      for (const match of text.matchAll(/\]\(\/?(attachments\/[^)\s]+)\)/g)) attachments.add(decodeURIComponent(match[1]));
    }
    for (const id of shareIds) {
      const response = await api.delete(`${base}/share`, { data: { id, forGood: true } });
      log(response.ok() || response.status() === 404 || response.status() === 410 ? "ok" : "FAIL", `share link ${id}: stopped (HTTP ${response.status()})`);
    }

    const present = new Set(files.map((file) => file.path));
    const ownAttachments = [...attachments].filter((path) => present.has(path) && baseline !== null && !baseline.has(path));
    if (baseline === null && attachments.size > 0) log("info", `attachments linked by the run's notes were kept (no record of what was there before): ${[...attachments].join(", ")}`);
    const paths = [...mine.map((file) => file.path), ...ownAttachments];
    const response = await api.post(`${base}/commits`, {
      data: { branch, base: head.commit, message: `Remove smoke test ${runId}`, changes: paths.map((path) => ({ path, delete: true })) },
    });
    if (response.status() === 409) continue;
    await json(response, "commits");
    log("ok", `my-notes: deleted for good ${mine.length} paths with "${runId}" (notes, folders, Trash) and ${ownAttachments.length} attachments, in one commit`);
    return;
  }
  throw new Error("the notebook kept changing under the cleanup");
}

async function cleanSharedNotebook({ api, github, owner, runId, sharedNotebook, invited, selfTest }: CleanupInput, log: (kind: Step["kind"], text: string) => void) {
  const name = sharedNotebook ?? `smoke-${runId}`;
  const listed = await json<{ notebooks: { owner: string; repo: string }[] }>(await api.get("/api/notebooks"), "notebooks");
  const exists = listed.notebooks.some((entry) => entry.owner.toLowerCase() === owner.toLowerCase() && entry.repo === name);
  if (!exists) {
    if (sharedNotebook) log("ok", `${owner}/${name}: already gone`);
    return;
  }
  const base = notebook(owner, name);
  const people = await json<{ collaborators: { login: string; role: string }[] }>(await api.get(`${base}/collaborators`), "collaborators");
  for (const person of people.collaborators.filter((entry) => entry.role !== "owner")) {
    const response = await api.delete(`${base}/collaborators/${encodeURIComponent(person.login)}`);
    log(response.ok() ? "ok" : "FAIL", `${owner}/${name}: removed collaborator ${person.login} (HTTP ${response.status()})`);
  }
  const open = await json<{ invitations: { id: number; invitee: string }[] }>(await api.get(`${base}/invitations`), "invitations");
  for (const invitation of open.invitations) {
    const response = await api.delete(`${base}/invitations/${invitation.id}`);
    log(response.ok() ? "ok" : "FAIL", `${owner}/${name}: cancelled the invitation to ${invitation.invitee} (HTTP ${response.status()})`);
  }
  if (invited && open.invitations.length === 0 && people.collaborators.every((entry) => entry.login !== invited)) {
    log("ok", `${owner}/${name}: ${invited} neither collaborates nor is invited`);
  }
  const deleted = await github.deleteRepo(owner, name);
  if (deleted.deleted) log("ok", `${owner}/${name}: repository deleted`);
  else if (selfTest) log("skip", `${owner}/${name}: deleting the repository is not exercised in the self-test (the fake GitHub has no DELETE /repos/:owner/:repo; ${deleted.detail})`);
  else log("FAIL", `left: the repository ${owner}/${name} (${deleted.detail}); delete it on github.com: Settings → General → Delete this repository`);
}
