import { notebookId, type NotebookRepository } from "@/lib/notebook-format";
import type { NotebookRef, Remote, RemoteFile, RemoteNotebook, RemoteVersion } from "@/lib/remote";
import type { FixtureNotebook, UiState } from "./ui-states";

/** One commit of the fixture's in-memory notebook: the whole tree, by path, as blob SHAs. */
interface Commit {
  sha: string;
  message: string;
  date: string;
  author: string;
  tree: ReadonlyMap<string, string>;
}

interface NotebookHistory {
  notebook: FixtureNotebook;
  branch: string;
  /** Oldest first. */
  commits: Commit[];
}

/** A stand-in for a git object id: 40 hex characters derived from the content, so equal content means an equal SHA. */
export function fixtureSha(content: string): string {
  let out = "";
  for (let seed = 0; seed < 5; seed++) {
    let hash = (0x811c9dc5 ^ (seed * 0x9e3779b9)) >>> 0;
    for (let i = 0; i < content.length; i++) {
      hash ^= content.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}

const key = ({ owner, repo }: NotebookRepository) => notebookId(owner, repo);

/**
 * A `Remote` that answers from a fixture state held in memory, for the
 * development-only data toggle: the sync engine pulls the fixture into the
 * device store through its normal path, so the UI sees fixture data exactly
 * as it sees real data. What the device pushes is kept (until the page
 * reloads) and shows in the note's history like any other version.
 * Nothing here touches the network.
 */
export function createFixtureRemote(state: UiState): Remote {
  const blobs = new Map<string, string>();
  const notebooks = new Map<string, NotebookHistory>();

  function commitOnto(history: NotebookHistory, seed: { message: string; date: string; author: string; files: Record<string, string | null> }) {
    const tree = new Map(history.commits.at(-1)?.tree ?? []);
    for (const [path, content] of Object.entries(seed.files)) {
      if (content === null) {
        tree.delete(path);
        continue;
      }
      const sha = fixtureSha(content);
      blobs.set(sha, content);
      tree.set(path, sha);
    }
    const sha = fixtureSha(`${history.commits.at(-1)?.sha ?? ""}\n${seed.date}\n${seed.message}\n${[...tree].join("\n")}`);
    history.commits.push({ sha, message: seed.message, date: seed.date, author: seed.author, tree });
    return history.commits.at(-1)!;
  }

  for (const notebook of state.notebooks) {
    const history: NotebookHistory = { notebook, branch: "main", commits: [] };
    // A notebook always has a first commit, as a repository created by the app does.
    commitOnto(history, { message: "Create notebook", date: notebook.created, author: notebook.owner, files: {} });
    for (const seed of notebook.history) commitOnto(history, seed);
    notebooks.set(key(notebook), history);
  }

  function find(ref: NotebookRepository): NotebookHistory {
    const history = notebooks.get(key(ref));
    if (!history) throw new Error(`The fixture has no notebook ${ref.owner}/${ref.repo}`);
    return history;
  }
  const head = (history: NotebookHistory) => history.commits.at(-1)!;
  const asRemoteNotebook = ({ notebook, branch }: NotebookHistory): RemoteNotebook => ({
    owner: notebook.owner,
    repo: notebook.repo,
    branch,
    kind: notebook.kind,
    role: notebook.role,
  });
  const personal = () => [...notebooks.values()].find((history) => history.notebook.kind === "personal")!;
  const ref = (history: NotebookHistory): NotebookRef => ({ owner: history.notebook.owner, repo: history.notebook.repo, branch: history.branch });

  return {
    personalNotebook: async () => ref(personal()),
    head: async (notebook, known) => {
      const commit = head(find(notebook)).sha;
      return { commit, changed: commit !== known };
    },
    files: async (notebook, commitSha): Promise<RemoteFile[]> => {
      const commit = find(notebook).commits.find((candidate) => candidate.sha === commitSha);
      if (!commit) throw new Error(`The fixture has no commit ${commitSha}`);
      return [...commit.tree].map(([path, sha]) => ({ path, sha }));
    },
    blobs: async (_notebook, shas) => new Map(shas.map((sha) => [sha, blobs.get(sha) ?? ""])),
    commit: async (notebook, { base, message, changes }) => {
      const history = find(notebook);
      if (head(history).sha !== base) return { status: "branch-moved" };
      const files: Record<string, string | null> = {};
      const named: Record<string, string> = {};
      for (const change of changes) {
        if ("delete" in change) files[change.path] = null;
        else if ("content" in change) files[change.path] = change.content;
        else named[change.path] = change.sha;
      }
      const commit = commitOnto(history, { message, date: new Date().toISOString(), author: state.member, files });
      const tree = new Map(commit.tree);
      for (const [path, sha] of Object.entries(named)) tree.set(path, sha);
      history.commits[history.commits.length - 1] = { ...commit, tree };
      const written: Record<string, string> = {};
      for (const change of changes) if (!("delete" in change)) written[change.path] = tree.get(change.path)!;
      return { status: "committed", commit: commit.sha, blobs: written };
    },
    storeAttachment: async (_notebook, { bytes }) => fixtureSha(`attachment ${bytes.size} ${Math.random()}`),
    publishShare: async (_notebook, path) => {
      const id = fixtureSha(path).slice(0, 22);
      return { id, url: new URL(`/dev/share`, globalThis.location?.origin ?? "http://localhost").toString() };
    },
    revokeShare: async () => {},

    listNotebooks: async () => [...notebooks.values()].map(asRemoteNotebook),
    createNotebook: async (name) => {
      const notebook: FixtureNotebook = {
        owner: state.member,
        repo: name,
        kind: "shared",
        role: "owner",
        created: new Date().toISOString(),
        history: [],
      };
      const history: NotebookHistory = { notebook, branch: "main", commits: [] };
      commitOnto(history, { message: "Create notebook", date: notebook.created, author: state.member, files: {} });
      notebooks.set(key(notebook), history);
      return asRemoteNotebook(history);
    },
    listCollaborators: async (notebook) => find(notebook).notebook.collaborators ?? [],
    removeCollaborator: async () => {},
    listInvitations: async (notebook) => find(notebook).notebook.invitations ?? [],
    invite: async (notebook, username) => ({
      status: "invited",
      invitation: { id: Date.now(), notebook, invitee: username, inviter: state.member, createdAt: new Date().toISOString(), expired: false, markedAsNotebook: true },
    }),
    cancelInvitation: async () => {},
    leaveNotebook: async (notebook) => {
      notebooks.delete(key(notebook));
    },
    myInvitations: async () => state.invitations,
    acceptInvitation: async () => {},

    versions: async (notebook, path): Promise<RemoteVersion[]> => {
      const { commits } = find(notebook);
      const versions: RemoteVersion[] = [];
      for (let index = commits.length - 1; index >= 0; index--) {
        const sha = commits[index].tree.get(path);
        if (sha === undefined) continue;
        if (index > 0 && commits[index - 1].tree.get(path) === sha) continue;
        const { sha: commit, message, date, author } = commits[index];
        versions.push({ commit, path, message, date, author });
      }
      return versions;
    },
    fileAt: async (notebook, commitSha, path) => {
      const commit = find(notebook).commits.find((candidate) => candidate.sha === commitSha);
      const sha = commit?.tree.get(path);
      return sha === undefined ? null : (blobs.get(sha) ?? null);
    },
  };
}
