/**
 * The wire contract between the client-side remote and the route handlers
 * under `/api/notebooks/` and `/api/invitations/`: the notebook routes
 * (`lib/notebook-api`) and the shared-notebook routes
 * (`lib/shared-notebooks-api`). Both sides import these types, and the GitHub
 * gateway answers in them; nothing in it is GitHub's shape.
 */
import type { NotebookRef, NotebookRepository } from "@/lib/notebook-format";

export type { NotebookRef, NotebookRepository };

/** A file in a notebook at some commit. Equal SHAs mean equal content. */
export interface RemoteFile {
  path: string;
  sha: string;
}

/**
 * One file written or deleted by a commit. Text goes inline; binary files
 * (attachments) are stored as blobs first and named by `sha`.
 */
export type FileChange =
  | { path: string; content: string }
  | { path: string; sha: string }
  | { path: string; delete: true };

/** The blob GitHub stored an attachment's bytes under, ready to name in a commit. */
export interface AttachmentBlobResponse {
  sha: string;
}

export interface HeadResponse {
  commit: string;
  /** False when the head is still the commit the device said it knew. */
  changed: boolean;
}

export interface FilesResponse {
  files: RemoteFile[];
}

export interface BlobsRequest {
  shas: string[];
}

export interface BlobsResponse {
  /** Text content by blob SHA. */
  blobs: Record<string, string>;
}

export interface CommitRequest {
  branch: string;
  /** The head commit the changes were made against. */
  base: string;
  message: string;
  changes: FileChange[];
}

export interface CommitResponse {
  commit: string;
  /** Blob SHA of each file written, by path. */
  blobs: Record<string, string>;
}

/**
 * `POST …/share`: publishes the share link of the note at `path`, which
 * carries the share id `id`. A request without `id` (from a tab older than
 * the field) publishes under the id the note carries.
 */
export interface ShareRequest {
  branch: string;
  path: string;
  id?: string;
}

export interface ShareResponse {
  /** The share id, as the note's frontmatter has it. */
  id: string;
  /** The public link. */
  url: string;
}

/**
 * `DELETE …/share`: takes the share link under `id` down: nothing is served
 * there once it answers. `forGood` stops sharing: nothing is published under
 * `id` again (a later `POST` answers 410 `stopped`). Without it the note's
 * notebook may publish under `id` again (a trashed note restored). Both
 * `POST` and `DELETE` answer 403 `other_notebook` for an id of another
 * notebook's, and 403 `forbidden` for a member who can't push to the notebook
 * (or a request from another site).
 */
export interface TakeDownShareRequest {
  id: string;
  forGood?: boolean;
}

export interface TakeDownShareResponse {
  id: string;
}

/** One commit that touched a note's file, wherever the file was at the time. */
export interface RemoteVersion {
  commit: string;
  /** The note's path at that commit. */
  path: string;
  message: string;
  /** ISO 8601, the commit's author date. */
  date: string;
  /** The author's login, or their name when GitHub can't match the commit to an account. */
  author: string;
}

export interface VersionsResponse {
  /** Newest first, following the file back through renames and moves. */
  versions: RemoteVersion[];
}

export interface FileAtResponse {
  /** The file's text at the commit asked for. */
  text: string;
}

export type ApiErrorCode =
  | "signed_out"
  | "forbidden"
  | "not_found"
  | "invalid"
  /** The body is over what this deployment stores (an attachment past its size limit); sending it again won't help. */
  | "too_large"
  | "branch_moved"
  | "rate_limited"
  | "github_unavailable"
  /** The share store failed this time (an outage, or a race lost too often): the device tries again with its next sync. */
  | "share_store_unavailable"
  /** This deployment has no share store: share links can't be published here at all. */
  | "sharing_unavailable"
  /** Sharing under that share id was stopped: it is never published again. */
  | "stopped"
  /** The share link was taken down (its note moved to the Trash) while the publish was on its way: nothing went up. */
  | "taken_down"
  /** The share id belongs to another notebook (a note copied in from it): not this one's to publish under or take down. */
  | "other_notebook";

export interface ApiErrorBody {
  error: ApiErrorCode;
  message?: string;
  /** Seconds to wait, for `rate_limited`. */
  retryAfter?: number;
}

/** Blob SHAs per `blobs` request, keeping each response well under hosting body limits. */
export const BLOBS_PER_REQUEST = 50;

/** Changes one `commits` request may carry; the sync engine splits a larger push into several commits. */
export const MAX_CHANGES_PER_COMMIT = 1000;

/** The longest commit message, in characters, a `commits` request may carry. */
export const MAX_COMMIT_MESSAGE = 1000;

/* ----------------------------------------------------- Shared-notebook routes */

/** A notebook the member can open. */
export interface RemoteNotebook {
  owner: string;
  repo: string;
  /** The branch the app reads and writes: the repository's default branch. */
  branch: string;
  /** `personal` for the member's own `my-notes`; every other notebook is shared. */
  kind: "personal" | "shared";
  /** Whether the member owns the notebook (and manages its collaborators) or collaborates on it. */
  role: "owner" | "collaborator";
}

export interface Collaborator {
  login: string;
  avatarUrl: string;
  role: "owner" | "collaborator";
}

/** An open invitation to collaborate on a notebook, until the invitee accepts it or it is cancelled. */
export interface NotebookInvitation {
  id: number;
  notebook: NotebookRepository;
  invitee: string;
  inviter: string;
  /** ISO 8601, as GitHub sent it. */
  createdAt: string;
  /** GitHub expires pending invitations after 7 days; an expired one can't be accepted. */
  expired: boolean;
  /**
   * Whether the repository carries the description the app gives every shared
   * notebook it creates: the only sign of a notebook GitHub shows an invitee
   * before they accept. The topic decides once they have (`listNotebooks`).
   */
  markedAsNotebook: boolean;
}

export interface NotebooksResponse {
  notebooks: RemoteNotebook[];
}

export interface NotebookResponse {
  notebook: RemoteNotebook;
}

export interface CollaboratorsResponse {
  collaborators: Collaborator[];
}

export interface InvitationsResponse {
  invitations: NotebookInvitation[];
}

export type InviteResponse = { status: "invited"; invitation: NotebookInvitation } | { status: "already-collaborator" };

export type SharedNotebooksErrorCode =
  /** A name, login or id the routes refused before asking GitHub. */
  | "invalid"
  /** No session, or GitHub no longer accepts its token: sign in again. */
  | "signed_out"
  /** GitHub refused: only the notebook's owner may do that, or a cross-site request. */
  | "forbidden"
  | "not_found"
  /** GitHub has no account by that username. */
  | "no_such_user"
  /** The member already has a repository by that name. */
  | "name_taken"
  /** GitHub refused the request as invalid; `message` is GitHub's. */
  | "rejected"
  | "rate_limited"
  | "github_unavailable";

export interface SharedNotebooksErrorBody {
  error: SharedNotebooksErrorCode;
  message: string;
  /** Seconds, for `rate_limited`. */
  retryAfter?: number;
}

export const routes = {
  personalNotebook: "/api/notebooks/personal",
  notebook: ({ owner, repo }: NotebookRepository) =>
    `/api/notebooks/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  /** The shared-notebook routes (`lib/shared-notebooks-api`): the member's notebooks, and their invitations. */
  notebooks: "/api/notebooks",
  invitations: "/api/invitations",
};
