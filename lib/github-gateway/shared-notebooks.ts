import "server-only";
import { isPersonalNotebook, sameLogin, type NotebookRepository } from "@/lib/notebook-format";
import type { Collaborator, NotebookInvitation, RemoteNotebook } from "@/lib/remote";
import { asRecord, GitHubError, nonEmptyString, type ApiCall } from "./http";

/**
 * The GitHub side of shared notebooks (ADR 0004, research §6): creating them,
 * finding every notebook a member can open, and managing who collaborates.
 * GitHub is the permission system: a collaborator is whoever GitHub says has
 * access, and on a personal account's repository every collaborator can push.
 * Listing a member's notebooks also repairs the description of the shared
 * notebooks they own, which is all an invitation shows of a notebook.
 */

/** The topic that marks a repository as a notebook. GitHub saves topics lowercase. */
export const NOTEBOOK_TOPIC = "gh-notepad-notebook";

/**
 * The description every shared notebook gets when the app creates it. GitHub
 * shows an invitee a repository's description, but not its topics, until they
 * accept (the repository in an invitation is a `minimal-repository`, where
 * `description` is required and `topics` optional and left out), so this is
 * the only sign of a notebook an invitation carries.
 */
const SHARED_NOTEBOOK_DESCRIPTION = "A shared notebook, kept by gh-notepad";

/** Pages of 100 (GitHub's maximum), and a bound so a misbehaving `Link` header can't loop forever. */
const PER_PAGE = 100;
const MAX_PAGES = 50;

export type CreateNotebookOutcome = { status: "created"; notebook: RemoteNotebook } | { status: "name-taken" };

export type InviteOutcome =
  | { status: "invited"; invitation: NotebookInvitation }
  /** They can already open the notebook; GitHub sent no invitation. */
  | { status: "already-collaborator" }
  /** GitHub has no account by that username. */
  | { status: "no-such-user" };

/** Shared-notebook operations on GitHub, acting as one signed-in member. */
export interface SharedNotebooksGitHub {
  /**
   * Every notebook the member owns or collaborates on: repositories tagged with the notebook topic, plus the personal
   * notebook. On the way it gives every shared notebook the member owns the shared-notebook description if it lacks
   * it, so the notebook's pending invitees can tell it is one (ADR 0005); a repair GitHub refuses or can't make is
   * skipped and tried at the next listing, and costs nothing when every description is already right.
   */
  listNotebooks: () => Promise<RemoteNotebook[]>;
  /** The notebook at `owner/repo` if the member can open it and it is one (tagged, or their personal notebook); `null` otherwise. */
  findNotebook: (notebook: NotebookRepository) => Promise<RemoteNotebook | null>;
  /** A private repository in the member's account, with an initial commit, tagged as a notebook. */
  createSharedNotebook: (name: string) => Promise<CreateNotebookOutcome>;
  /** The owner and every collaborator. Any collaborator may ask. */
  listCollaborators: (notebook: NotebookRepository) => Promise<Collaborator[]>;
  /** Invites a GitHub user to collaborate; only the notebook's owner may. GitHub notifies the invitee. */
  inviteCollaborator: (notebook: NotebookRepository, username: string) => Promise<InviteOutcome>;
  /** The notebook's open invitations; only its owner may ask. */
  listInvitations: (notebook: NotebookRepository) => Promise<NotebookInvitation[]>;
  cancelInvitation: (notebook: NotebookRepository, invitationId: number) => Promise<void>;
  /** Open invitations addressed to the member, to any repository: GitHub shows an invitee neither its topics nor its files until they accept. */
  listMyInvitations: () => Promise<NotebookInvitation[]>;
  acceptInvitation: (invitationId: number) => Promise<void>;
  /** Takes away a collaborator's access; only the notebook's owner may. */
  removeCollaborator: (notebook: NotebookRepository, username: string) => Promise<void>;
  /** Removes the member's own access to a notebook someone else owns. */
  leaveNotebook: (notebook: NotebookRepository) => Promise<void>;
}

const segment = encodeURIComponent;

function repoPath({ owner, repo }: NotebookRepository): string {
  return `/repos/${segment(owner)}/${segment(repo)}`;
}

/** The `rel="next"` URL of a `Link` header, if any. */
function nextLink(response: Response): string | undefined {
  const header = response.headers.get("link") ?? "";
  return /<([^>]+)>;\s*rel="next"/.exec(header)?.[1];
}

function invitationFrom(value: unknown): NotebookInvitation {
  const body = asRecord(value);
  const repository = asRecord(body.repository);
  const owner = nonEmptyString(asRecord(repository.owner).login);
  const repo = nonEmptyString(repository.name);
  const invitee = nonEmptyString(asRecord(body.invitee).login);
  const inviter = nonEmptyString(asRecord(body.inviter).login);
  const createdAt = nonEmptyString(body.created_at);
  if (typeof body.id !== "number" || !owner || !repo || !invitee || !inviter || !createdAt) {
    throw new GitHubError("Unexpected repository invitation", 502);
  }
  return {
    id: body.id,
    notebook: { owner, repo },
    invitee,
    inviter,
    createdAt,
    expired: body.expired === true,
    markedAsNotebook: repository.description === SHARED_NOTEBOOK_DESCRIPTION,
  };
}

export function sharedNotebooksGitHub(api: ApiCall, login: string): SharedNotebooksGitHub {
  /**
   * Every item of a paginated list. Each next page is fetched by its path and
   * query only, so a `Link` header can never send the member's token elsewhere.
   */
  async function all(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}`;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const response = await api(next);
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new GitHubError(`Unexpected response from ${path}`, 502);
      items.push(...body);
      const link = nextLink(response);
      next = link ? new URL(link).pathname + new URL(link).search : undefined;
    }
    return items;
  }

  function notebookFrom(value: unknown): RemoteNotebook | null {
    const body = asRecord(value);
    const owner = nonEmptyString(asRecord(body.owner).login);
    const repo = nonEmptyString(body.name);
    const branch = nonEmptyString(body.default_branch);
    if (!owner || !repo || !branch) throw new GitHubError("Unexpected repository response", 502);
    const topics = Array.isArray(body.topics) ? body.topics : [];
    const owned = sameLogin(owner, login);
    // The personal notebook is a notebook whether or not it carries the topic.
    const personal = isPersonalNotebook({ owner, repo }, login);
    if (!personal && !topics.includes(NOTEBOOK_TOPIC)) return null;
    return { owner, repo, branch, kind: personal ? "personal" : "shared", role: owned ? "owner" : "collaborator" };
  }

  /**
   * Whether `repo` is a shared notebook the member owns and administers whose
   * description isn't the one the app gives shared notebooks (tagged by hand on
   * github.com, or its description changed), so its pending invitees can't tell
   * it is a notebook (ADR 0005). Never someone else's, nor the personal notebook.
   */
  function lacksSharedDescription(notebook: RemoteNotebook, repo: unknown): boolean {
    const body = asRecord(repo);
    return (
      notebook.kind === "shared" &&
      sameLogin(notebook.owner, login) &&
      asRecord(body.permissions).admin === true &&
      body.description !== SHARED_NOTEBOOK_DESCRIPTION
    );
  }

  /** Sets the shared-notebook description. A refusal or failure is skipped: the next listing tries again. */
  async function giveSharedDescription(notebook: NotebookRepository): Promise<void> {
    try {
      await api(repoPath(notebook), { method: "PATCH", body: { description: SHARED_NOTEBOOK_DESCRIPTION } });
    } catch {
      // Lost rights, a deleted repository, rate limiting or the network: the listing stands without the repair.
    }
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await api(path);
      return true;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }

  return {
    listNotebooks: async () => {
      const repos = await all("/user/repos?affiliation=owner,collaborator");
      const notebooks: RemoteNotebook[] = [];
      const repairs: Promise<void>[] = [];
      for (const repo of repos) {
        const notebook = notebookFrom(repo);
        if (!notebook) continue;
        notebooks.push(notebook);
        if (lacksSharedDescription(notebook, repo)) repairs.push(giveSharedDescription(notebook));
      }
      await Promise.all(repairs);
      return notebooks;
    },

    findNotebook: async (notebook) => {
      try {
        // A private repository the member can't open answers 404, as on GitHub: no difference from one that doesn't exist.
        return notebookFrom(await (await api(repoPath(notebook))).json());
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null;
        throw error;
      }
    },

    createSharedNotebook: async (name) => {
      let created: Record<string, unknown>;
      try {
        // `auto_init` gives the repository its first commit: the Git Data API refuses empty repositories.
        const response = await api("/user/repos", {
          method: "POST",
          body: { name, description: SHARED_NOTEBOOK_DESCRIPTION, private: true, auto_init: true },
        });
        created = asRecord(await response.json());
      } catch (error) {
        // GitHub's 422 doesn't say which rule failed; a repository already there by that name does.
        if (error instanceof GitHubError && error.status === 422 && (await exists(repoPath({ owner: login, repo: name })))) {
          return { status: "name-taken" };
        }
        throw error;
      }
      const notebook = notebookFrom({ ...created, topics: [NOTEBOOK_TOPIC] });
      if (!notebook) throw new GitHubError("Unexpected repository response", 502);
      await api(`${repoPath(notebook)}/topics`, { method: "PUT", body: { names: [NOTEBOOK_TOPIC] } });
      return { status: "created", notebook };
    },

    listCollaborators: async (notebook) => {
      const people = await all(`${repoPath(notebook)}/collaborators`);
      return people.map((value) => {
        const body = asRecord(value);
        const person = nonEmptyString(body.login);
        if (!person) throw new GitHubError("Unexpected collaborator", 502);
        const role = sameLogin(person, notebook.owner) ? "owner" : "collaborator";
        return { login: person, avatarUrl: nonEmptyString(body.avatar_url) ?? "", role };
      });
    },

    inviteCollaborator: async (notebook, username) => {
      let response: Response;
      try {
        response = await api(`${repoPath(notebook)}/collaborators/${segment(username)}`, { method: "PUT" });
      } catch (error) {
        // A 404 means the notebook or the user; only the user's absence is worth telling apart.
        if (error instanceof GitHubError && error.status === 404 && !(await exists(`/users/${segment(username)}`))) {
          return { status: "no-such-user" };
        }
        throw error;
      }
      if (response.status === 204) return { status: "already-collaborator" };
      return { status: "invited", invitation: invitationFrom(await response.json()) };
    },

    listInvitations: async (notebook) => (await all(`${repoPath(notebook)}/invitations`)).map(invitationFrom),

    cancelInvitation: async (notebook, invitationId) => {
      await api(`${repoPath(notebook)}/invitations/${invitationId}`, { method: "DELETE" });
    },

    listMyInvitations: async () => (await all("/user/repository_invitations")).map(invitationFrom),

    acceptInvitation: async (invitationId) => {
      await api(`/user/repository_invitations/${invitationId}`, { method: "PATCH" });
    },

    removeCollaborator: async (notebook, username) => {
      await api(`${repoPath(notebook)}/collaborators/${segment(username)}`, { method: "DELETE" });
    },

    leaveNotebook: async (notebook) => {
      // GitHub lets a collaborator remove themselves, which is all leaving is.
      await api(`${repoPath(notebook)}/collaborators/${segment(login)}`, { method: "DELETE" });
    },
  };
}
