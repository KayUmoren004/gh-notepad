/**
 * The wire contract between the client-side remote and the notebook route
 * handlers under `/api/notebooks/`. Both sides import these types; nothing in
 * it is GitHub's shape.
 */

/** Where a notebook lives: a repository and the branch the app reads and writes. */
export interface NotebookRef {
  owner: string;
  repo: string;
  branch: string;
}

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

/** `POST …/share`: publishes the share link copy of the note at `path`, which carries the share id. */
export interface ShareRequest {
  branch: string;
  path: string;
}

export interface ShareResponse {
  /** The share id, as the note's frontmatter has it. */
  id: string;
  /** The public link. */
  url: string;
}

/**
 * `DELETE …/share`: removes the published copy under `id`. `forGood` when the
 * member stops sharing: nothing is published under `id` again (a later
 * `POST` answers 410 `revoked`).
 */
export interface RevokeShareRequest {
  id: string;
  forGood?: boolean;
}

export interface RevokeShareResponse {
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
  | "share_store_unavailable";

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

export const routes = {
  personalNotebook: "/api/notebooks/personal",
  notebook: ({ owner, repo }: { owner: string; repo: string }) =>
    `/api/notebooks/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  /** The shared-notebook routes (`lib/shared-notebooks-api`): the member's notebooks, and their invitations. */
  notebooks: "/api/notebooks",
  invitations: "/api/invitations",
};
