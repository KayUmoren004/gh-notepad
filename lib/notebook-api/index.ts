import "server-only";
import type { NextRequest } from "next/server";
import { authFromEnv, type ActiveSession, type CookieReader, type Session } from "@/lib/auth";
import {
  gatewayFromEnv,
  GitHubError,
  type GitHubGateway,
  type MemberGitHub,
  type SharedNotebooksGitHub,
} from "@/lib/github-gateway";
import {
  ATTACHMENTS_DIR,
  attachmentContentType,
  attachmentLimitBytes,
  imageProblem,
  isAttachmentPath,
  sizeLimitMessage,
} from "@/lib/attachments";
import {
  isAccountName,
  isNotePath,
  isPersonalNotebook,
  isRepositoryName,
  isSafePath,
  notebookId,
  type NotebookRepository,
} from "@/lib/notebook-format";
import { ApiFailure, invalid, jsonBody, pathSegments, reply, routeHandler, type RouteContext } from "@/lib/route-kit";
import { isShareId, shareUrl } from "@/lib/share";
import { carriedShareId, notebookKey, publishShare, takeDownShare, type NotebookKey } from "@/lib/share/server";
import { shareStoreFromEnv, type ShareStore } from "@/lib/share-store";
import {
  BLOBS_PER_REQUEST,
  MAX_CHANGES_PER_COMMIT,
  MAX_COMMIT_MESSAGE,
  type ApiErrorCode,
  type AttachmentBlobResponse,
  type BlobsResponse,
  type CommitResponse,
  type FileAtResponse,
  type FileChange,
  type FilesResponse,
  type HeadResponse,
  type NotebookRef,
  type ShareResponse,
  type TakeDownShareResponse,
  type VersionsResponse,
} from "@/lib/remote";

/**
 * The notebook routes under `/api/notebooks/`: thin adapters between the
 * client-side remote and the GitHub gateway. They read the member's session,
 * check every name and path before it reaches GitHub, and map GitHub's
 * failures to the contract in `lib/remote`.
 *
 *   POST /api/notebooks/personal                     the personal notebook, created if missing
 *   GET  /api/notebooks/:owner/:repo/head            ?branch=&known=  head commit (conditional)
 *   GET  /api/notebooks/:owner/:repo/files           ?commit=         every file at a commit
 *   POST /api/notebooks/:owner/:repo/blobs           { shas }         text of blobs
 *   POST /api/notebooks/:owner/:repo/commits         { branch, base, message, changes }
 *   POST /api/notebooks/:owner/:repo/attachments     <image bytes>    stored as a blob, for a commit to name
 *                                                    (413 `too_large` past the deployment's attachment limit)
 *   GET  /api/notebooks/:owner/:repo/attachments/:name ?branch=&sha=  the attachment's bytes, cacheable
 *   GET  /api/notebooks/:owner/:repo/versions        ?branch=&path=   a note's versions, renames followed
 *   GET  /api/notebooks/:owner/:repo/file            ?commit=&path=   a note's text at a commit
 *   POST /api/notebooks/:owner/:repo/share           { branch, path, id }  publishes the note's share link: { id, url }
 *                                                    (409 `taken_down` if the link was taken down meanwhile,
 *                                                    410 `stopped` once sharing under the id was stopped,
 *                                                    503 `sharing_unavailable` on a deployment without a share store)
 *   DELETE /api/notebooks/:owner/:repo/share         { id, forGood? }  takes a share link down;
 *                                                    `forGood` stops sharing: the id never comes back
 *                                                    (both: 403 `other_notebook` for another notebook's id,
 *                                                    403 `forbidden` for a member who can't push to the notebook)
 *
 * A share link belongs to its notebook by GitHub's repository id, so the
 * share routes ask GitHub for it (ADR 0006).
 */
export interface NotebookApi {
  handle: (request: NextRequest) => Promise<Response>;
}

export interface NotebookApiOptions {
  appUrl: URL;
  activeSession: (cookies: CookieReader) => Promise<ActiveSession | null>;
  github: GitHubGateway;
  /** The largest attachment the route stores; the deployment's limit (`attachmentLimitBytes`) by default. */
  attachmentLimitBytes?: number;
  /**
   * Where share links' published copies go; the store the environment calls
   * for by default. `null` when the deployment has none: publishing answers
   * 503 `sharing_unavailable`.
   */
  shareStore?: ShareStore | null;
}

/** A share id that belongs to another notebook: not this one's to publish under or take down. */
const otherNotebook = () => new ApiFailure<ApiErrorCode>(403, "other_notebook", "That share link belongs to another notebook");

/** Why a deployment can't publish share links, for the member. */
const SHARING_UNAVAILABLE = "Sharing isn't set up on this deployment: it needs Vercel Blob storage (BLOB_READ_WRITE_TOKEN)";

/** The notebook routes configured from the environment, like `authFromEnv`. */
export function notebookApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  /** `shareStore`: `null` for a deployment without one; left out, the one the environment calls for. */
  dependencies: { fetch?: typeof fetch; now?: () => number; shareStore?: ShareStore | null } = {},
): NotebookApi {
  return createNotebookApi({
    appUrl: new URL(env.NEXT_PUBLIC_APP_URL ?? ""),
    activeSession: authFromEnv(env, dependencies).activeSession,
    github: gatewayFromEnv(env, dependencies),
    attachmentLimitBytes: attachmentLimitBytes(env),
    shareStore: dependencies.shareStore === undefined ? shareStoreFromEnv(env) : dependencies.shareStore,
  });
}

const MAX_FILE_CHARS = 1_000_000;
const SHA = /^[0-9a-f]{40}$/;

function isBranch(branch: string): boolean {
  return (
    /^[A-Za-z0-9._/-]{1,255}$/.test(branch) &&
    !branch.includes("..") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock")
  );
}

function readChanges(value: unknown): FileChange[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHANGES_PER_COMMIT) {
    throw invalid(`A commit holds 1 to ${MAX_CHANGES_PER_COMMIT} changes`);
  }
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    const change = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const path = typeof change.path === "string" ? change.path : "";
    if (!isSafePath(path)) throw invalid(`Unsafe path: ${JSON.stringify(path)}`);
    if (seen.has(path)) throw invalid(`Changed twice: ${path}`);
    seen.add(path);
    if (change.delete === true) return { path, delete: true };
    if ("sha" in change) {
      if (typeof change.sha !== "string" || !SHA.test(change.sha)) throw invalid(`Invalid blob for ${path}`);
      return { path, sha: change.sha };
    }
    if (typeof change.content !== "string" || change.content.length > MAX_FILE_CHARS) {
      throw invalid(`Missing or oversized content for ${path}`);
    }
    return { path, content: change.content };
  });
}

export function createNotebookApi({
  appUrl,
  activeSession,
  github,
  attachmentLimitBytes: attachmentLimit = attachmentLimitBytes({}),
  shareStore = shareStoreFromEnv(),
}: NotebookApiOptions): NotebookApi {
  /** Past the deployment's limit: the device is told so for good, not asked to try again. */
  const tooLarge = () => new ApiFailure(413, "too_large", sizeLimitMessage(attachmentLimit));

  /** The member and their GitHub, or a 401 when the session is missing or expired. */
  async function signedIn(
    context: RouteContext,
  ): Promise<{ session: Session; gitHub: MemberGitHub & SharedNotebooksGitHub }> {
    const session = await context.session();
    return {
      session,
      gitHub: github.forMember({ login: session.member.login, accessToken: session.github.accessToken }),
    };
  }

  /** Shared notebooks already confirmed as such for a member (`login\0owner/repo`, lowercased), so one request asks GitHub once. */
  const confirmed = new Set<string>();

  /**
   * The notebook a route names: the member's personal notebook, which costs
   * GitHub nothing, or a repository tagged as a notebook that the member can
   * open, which GitHub is asked about (ADR 0004: GitHub is the permission
   * system). Anything else is 404, whether or not the repository exists.
   */
  async function notebookOf(
    { session, gitHub }: { session: Session; gitHub: SharedNotebooksGitHub },
    owner: string,
    repo: string,
  ): Promise<NotebookRepository> {
    if (!isAccountName(owner) || !isRepositoryName(repo)) throw invalid("Invalid notebook");
    if (isPersonalNotebook({ owner, repo }, session.member.login)) return { owner, repo };
    const key = `${session.member.login.toLowerCase()}\u0000${notebookId(owner, repo)}`;
    if (confirmed.has(key)) return { owner, repo };
    const notebook = await gitHub.findNotebook({ owner, repo });
    if (!notebook) throw new ApiFailure(404, "not_found", "No such notebook");
    confirmed.add(key);
    return { owner: notebook.owner, repo: notebook.repo };
  }

  async function notebookRefOf(
    member: { session: Session; gitHub: SharedNotebooksGitHub },
    owner: string,
    repo: string,
    branch: unknown,
  ): Promise<NotebookRef> {
    if (typeof branch !== "string" || !isBranch(branch)) throw invalid("Invalid branch");
    const notebook = await notebookOf(member, owner, repo);
    return { ...notebook, branch };
  }

  async function route(request: NextRequest, context: RouteContext): Promise<Response> {
    const url = request.nextUrl;
    const segments = pathSegments(request, /^\/api\/notebooks\/?/);

    if (segments.length === 1 && segments[0] === "personal" && request.method === "POST") {
      const { gitHub } = await signedIn(context);
      const notebook: NotebookRef = await gitHub.ensurePersonalNotebook();
      return reply(notebook);
    }

    if (segments.length === 4 && segments[2] === ATTACHMENTS_DIR && request.method === "GET") {
      const member = await signedIn(context);
      const notebook = await notebookRefOf(member, segments[0], segments[1], url.searchParams.get("branch"));
      return serveAttachment(request, member.gitHub, notebook, segments[3]);
    }

    if (segments.length !== 3) throw new ApiFailure(404, "not_found", "No such route");
    const [owner, repo, action] = segments;
    const member = await signedIn(context);
    const { gitHub } = member;

    if (action === ATTACHMENTS_DIR && request.method === "POST") {
      const notebook = await notebookOf(member, owner, repo);
      const type = request.headers.get("content-type")?.split(";")[0].trim() ?? "";
      const declared = Number(request.headers.get("content-length"));
      const size = Number.isFinite(declared) && declared > 0 ? declared : 1;
      if (size > attachmentLimit) throw tooLarge();
      const problem = imageProblem({ type, size }, attachmentLimit);
      if (problem) throw invalid(problem);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > attachmentLimit) throw tooLarge();
      const late = imageProblem({ type, size: bytes.length }, attachmentLimit);
      if (late) throw invalid(late);
      const stored: AttachmentBlobResponse = { sha: await gitHub.storeBlob(notebook, bytes) };
      return reply(stored, 201);
    }

    if (action === "head" && request.method === "GET") {
      const notebook = await notebookRefOf(member, owner, repo, url.searchParams.get("branch"));
      const known = url.searchParams.get("known");
      if (known !== null && !SHA.test(known)) throw invalid("Invalid commit");
      const head: HeadResponse = await gitHub.getHead(notebook, known);
      return reply(head);
    }

    if (action === "files" && request.method === "GET") {
      const notebook = await notebookOf(member, owner, repo);
      const commit = url.searchParams.get("commit") ?? "";
      if (!SHA.test(commit)) throw invalid("Invalid commit");
      const files: FilesResponse = { files: await gitHub.listFiles(notebook, commit) };
      return reply(files);
    }

    if (action === "blobs" && request.method === "POST") {
      const notebook = await notebookOf(member, owner, repo);
      const { shas } = await jsonBody(request);
      if (!Array.isArray(shas) || shas.length > BLOBS_PER_REQUEST || !shas.every((sha) => typeof sha === "string" && SHA.test(sha))) {
        throw invalid(`Ask for up to ${BLOBS_PER_REQUEST} blob SHAs`);
      }
      const blobs: BlobsResponse = { blobs: await gitHub.readTextBlobs(notebook, shas as string[]) };
      return reply(blobs);
    }

    if (action === "versions" && request.method === "GET") {
      const notebook = await notebookRefOf(member, owner, repo, url.searchParams.get("branch"));
      const path = url.searchParams.get("path") ?? "";
      if (!isSafePath(path)) throw invalid("Unsafe path");
      const versions: VersionsResponse = { versions: await gitHub.listVersions(notebook, path) };
      return reply(versions);
    }

    if (action === "file" && request.method === "GET") {
      const notebook = await notebookOf(member, owner, repo);
      const commit = url.searchParams.get("commit") ?? "";
      const path = url.searchParams.get("path") ?? "";
      if (!SHA.test(commit)) throw invalid("Invalid commit");
      if (!isSafePath(path)) throw invalid("Unsafe path");
      const text = await gitHub.readFileAt(notebook, commit, path);
      if (text === null) throw new ApiFailure(404, "not_found", "That version has no such note");
      const file: FileAtResponse = { text };
      return reply(file);
    }

    if (action === "commits" && request.method === "POST") {
      const body = await jsonBody(request);
      const notebook = await notebookRefOf(member, owner, repo, body.branch);
      const base = typeof body.base === "string" ? body.base : "";
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!SHA.test(base)) throw invalid("Invalid base commit");
      if (!message || message.length > MAX_COMMIT_MESSAGE) throw invalid("A commit needs a message");
      const outcome = await gitHub.commitChanges(notebook, { base, message, changes: readChanges(body.changes) });
      if (outcome.status === "branch-moved") {
        throw new ApiFailure(409, "branch_moved", "The notebook changed since the device last pulled");
      }
      const created: CommitResponse = { commit: outcome.commit, blobs: outcome.blobs };
      return reply(created, 201);
    }

    if (action === "share" && request.method === "POST") {
      const body = await jsonBody(request);
      const notebook = await notebookRefOf(member, owner, repo, body.branch);
      const path = typeof body.path === "string" ? body.path : "";
      if (!isSafePath(path) || !isNotePath(path)) throw invalid("Not a note");
      if (body.id !== undefined && !(typeof body.id === "string" && isShareId(body.id))) throw invalid("Invalid share id");
      if (!shareStore) throw new ApiFailure<ApiErrorCode>(503, "sharing_unavailable", SHARING_UNAVAILABLE);
      const key = await shareKeyOf(gitHub, notebook);
      // A tab from before the device named the id sends none: the id the note carries is meant.
      const id = typeof body.id === "string" ? body.id : await carriedShareId(gitHub, notebook, path);
      if (id === null) throw invalid("The note isn't shared");
      const outcome = await inShareStore(() => publishShare({ gitHub, notebook, notebookKey: key, path, id, store: shareStore }));
      if (outcome.status === "no-such-note") throw new ApiFailure<ApiErrorCode>(404, "not_found", "The notebook has no such note");
      if (outcome.status === "taken-down") throw new ApiFailure<ApiErrorCode>(409, "taken_down", "The share link was taken down meanwhile");
      if (outcome.status === "not-shared") throw invalid("The note isn't shared");
      if (outcome.status === "other-notebook") throw otherNotebook();
      if (outcome.status === "stopped") throw new ApiFailure<ApiErrorCode>(410, "stopped", "Sharing was stopped for that link");
      const published: ShareResponse = { id: outcome.id, url: shareUrl(appUrl, outcome.id) };
      return reply(published, 201);
    }

    if (action === "share" && request.method === "DELETE") {
      const body = await jsonBody(request);
      const notebook = await notebookOf(member, owner, repo);
      const id = typeof body.id === "string" ? body.id : "";
      if (!isShareId(id)) throw invalid("Invalid share id");
      const forGood = body.forGood === true;
      // Without a share store nothing was ever published here: there is nothing to take down.
      if (!shareStore) return reply({ id } satisfies TakeDownShareResponse);
      const key = await shareKeyOf(gitHub, notebook);
      const outcome = await inShareStore(() => takeDownShare({ notebookKey: key, id, store: shareStore, forGood }));
      if (outcome.status === "other-notebook") throw otherNotebook();
      const takenDown: TakeDownShareResponse = { id };
      return reply(takenDown);
    }

    throw new ApiFailure(404, "not_found", "No such route");
  }

  /**
   * The key share links of `notebook` belong to (its repository id), if the
   * member may change them: only a member who can push to the notebook may.
   */
  async function shareKeyOf(gitHub: MemberGitHub, notebook: NotebookRepository): Promise<NotebookKey> {
    const { id, canPush } = await gitHub.repository(notebook);
    if (!canPush) throw new ApiFailure<ApiErrorCode>(403, "forbidden", "Only a member who can change this notebook can change its share links");
    return notebookKey(id);
  }

  /** A share store that can't be reached is reported as such, not as a crash; the device retries with its next sync. */
  async function inShareStore<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof GitHubError) throw error;
      // Logged without anything from the note.
      console.error(`Share store request failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ApiFailure<ApiErrorCode>(502, "share_store_unavailable", "The share link couldn't be updated; it will be retried");
    }
  }

  /**
   * An attachment's bytes, for the member's own browser cache: for good when
   * the request names the blob (a blob never changes), otherwise for an hour
   * and then revalidated by ETag. Sandboxed and never sniffed, so an SVG opened
   * on its own can't run scripts against the app.
   */
  async function serveAttachment(
    request: NextRequest,
    gitHub: MemberGitHub,
    notebook: NotebookRef,
    name: string,
  ): Promise<Response> {
    const path = `${ATTACHMENTS_DIR}/${name}`;
    if (!isAttachmentPath(path)) throw invalid("Not an attachment");
    const wanted = request.nextUrl.searchParams.get("sha");
    if (wanted !== null && !SHA.test(wanted)) throw invalid("Invalid blob");

    const blob = await gitHub.readBlob(notebook, path, wanted);
    if (!blob) throw new ApiFailure(404, "not_found", "The notebook has no such attachment");
    const etag = `"${blob.sha}"`;
    const headers = {
      etag,
      "cache-control": wanted ? "private, max-age=31536000, immutable" : "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    };
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(new Uint8Array(blob.bytes), {
      headers: {
        ...headers,
        "content-type": attachmentContentType(path),
        "content-length": String(blob.bytes.length),
        "content-disposition": `inline; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      },
    });
  }

  return {
    handle: routeHandler({ appUrl, activeSession, signedOutMessage: "Sign in again to sync", fromGitHub }, route),
  };
}

function fromGitHub(error: GitHubError): ApiFailure<ApiErrorCode> {
  if (error.status === 401) return new ApiFailure(401, "signed_out", "GitHub no longer accepts this session");
  if (error.code === "rate_limited") {
    return new ApiFailure(429, "rate_limited", "GitHub asked us to slow down", error.retryAfterSeconds);
  }
  if (error.status === 404) return new ApiFailure(404, "not_found", "GitHub has no such notebook");
  // Logged without anything from the request: no tokens, no note content.
  console.error(`GitHub request failed: ${error.status} ${error.message}`);
  return new ApiFailure(502, "github_unavailable", "GitHub couldn't be reached");
}
