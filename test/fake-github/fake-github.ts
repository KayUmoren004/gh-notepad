import { collaboratorRoutes } from "./endpoints/collaborators";
import { fakeOnlyRoutes } from "./endpoints/fake-only";
import { gitDataRoutes } from "./endpoints/git-data";
import { invitationRoutes } from "./endpoints/invitations";
import { oauthRoutes } from "./endpoints/oauth";
import { repoRoutes } from "./endpoints/repos";
import { userRoutes } from "./endpoints/users";
import { apiError, matchPath, type FakeRoute } from "./router";
import {
  accessTokensFor,
  addOAuthApp,
  addRepo,
  addUser,
  authenticate,
  commitFiles,
  renameRepo,
  commitLog,
  createState,
  findRepo,
  findUser,
  invitationsTo,
  inviteCollaborator,
  issueAccessToken,
  readFileBytes,
  readFiles,
  revokeAccessTokens,
  type FakeCommitSummary,
  type FakeInvitation,
  type FakeOAuthApp,
  type FakeRepo,
  type FakeRequest,
  type FakeState,
  type FakeUser,
  type RepoSeed,
  type UserSeed,
} from "./state";

/** Every endpoint the fake answers. Add new endpoint modules here. */
const routes: FakeRoute[] = [
  ...oauthRoutes,
  ...userRoutes,
  ...repoRoutes,
  ...gitDataRoutes,
  ...collaboratorRoutes,
  ...invitationRoutes,
  ...fakeOnlyRoutes,
];

export interface FakeGitHubOptions {
  /** Clock for token and code expiry, in epoch milliseconds. */
  now?: () => number;
}

/**
 * An in-memory GitHub: the subset of github.com OAuth and the REST API that
 * the app's GitHub gateway uses, answering `Request`s with `Response`s.
 */
export interface FakeGitHub {
  /** Answers one request the way GitHub would. */
  handle: (request: Request) => Promise<Response>;
  /** `handle` in the shape of `fetch`, to inject wherever code under test takes one. */
  fetch: typeof fetch;

  /** Seeds a GitHub account. Adding a login that exists returns the existing user. */
  addUser: (user: UserSeed) => FakeUser;
  /** Registers an OAuth App; omitted credentials are generated. */
  addOAuthApp: (app?: Partial<FakeOAuthApp>) => FakeOAuthApp;

  /**
   * Plays the person on GitHub's authorize screen: approves `authorizeUrl` as
   * `login` (or cancels) and returns the URL GitHub sends the browser to: the
   * app's callback with `code` and `state`, or with `error`.
   */
  authorize: (authorizeUrl: string | URL, as: { login: string } | "deny") => Promise<URL>;
  /** Every access token issued to `login`, oldest first. */
  accessTokensFor: (login: string) => string[];
  /** Issues a token for `login` without the OAuth dance, for tests that start signed in. */
  issueAccessToken: (login: string, scopes?: string[]) => string;
  /** Plays `login` revoking the app on github.com: every token issued to them stops working. */
  revokeAccessTokens: (login: string) => void;

  /**
   * Seeds a repository (and its owner). With `files` it has an initial commit
   * holding them; without, it is empty. Adding one that exists returns it.
   */
  addRepo: (repo: RepoSeed) => FakeRepo;
  /** The repository `owner/name`, or `undefined`. */
  repo: (owner: string, name: string) => FakeRepo | undefined;
  /** Plays the owner renaming `owner/name` to `owner/newName` on github.com: same repository id, history and collaborators. */
  renameRepo: (owner: string, name: string, newName: string) => FakeRepo;
  /**
   * Plays an edit made outside the app (on github.com, or pushed from another
   * editor): commits `files` to the default branch, where `null` deletes a
   * path, dated `date` (ISO 8601) or now. Returns the new commit's SHA.
   */
  commitFiles: (
    owner: string,
    name: string,
    change: { message: string; files: Record<string, string | null>; date?: string },
  ) => string;
  /** Every file on the default branch, as text, by path. */
  files: (owner: string, name: string) => Record<string, string>;
  /** One file on the default branch as bytes (an attachment), or `undefined` if there is none. */
  fileBytes: (owner: string, name: string, path: string) => Buffer | undefined;
  /** The default branch's history, newest first, with the paths each commit changed. */
  commits: (owner: string, name: string) => FakeCommitSummary[];
  /** Every GitHub request answered so far (control routes under `/_fake/` aside), oldest first. */
  requests: () => FakeRequest[];

  /**
   * Plays the owner of `owner/name` inviting `invitee` (seeded if new) to
   * collaborate, as on github.com. Returns the open invitation.
   */
  invite: (owner: string, name: string, invitee: string) => FakeInvitation;
  /** Logins with collaborator access to `owner/name` (the owner aside), in the order they joined. */
  collaborators: (owner: string, name: string) => string[];
  /** Open invitations to `owner/name`, oldest first. */
  invitations: (owner: string, name: string) => FakeInvitation[];
}

export function createFakeGitHub(options: FakeGitHubOptions = {}): FakeGitHub {
  const state = createState(options);
  const handle = (request: Request) => route(state, request);

  return {
    handle,
    fetch: (input, init) => handle(new Request(input, init)),
    addUser: (user) => addUser(state, user),
    addOAuthApp: (app) => addOAuthApp(state, app),
    accessTokensFor: (login) => accessTokensFor(state, login),
    issueAccessToken: (login, scopes) => issueAccessToken(state, login, scopes),
    revokeAccessTokens: (login) => revokeAccessTokens(state, login),
    addRepo: (repo) => addRepo(state, repo),
    repo: (owner, name) => findRepo(state, owner, name),
    renameRepo: (owner, name, newName) => renameRepo(state, requireRepo(state, owner, name), newName),
    commitFiles: (owner, name, change) => commitFiles(state, requireRepo(state, owner, name), change),
    files: (owner, name) => readFiles(requireRepo(state, owner, name)),
    fileBytes: (owner, name, path) => readFileBytes(requireRepo(state, owner, name), path),
    commits: (owner, name) => commitLog(requireRepo(state, owner, name)),
    requests: () => [...state.requests],
    invite: (owner, name, invitee) => {
      const repo = requireRepo(state, owner, name);
      const invitation = inviteCollaborator(state, repo, findUser(state, invitee) ?? addUser(state, { login: invitee }));
      if (!invitation) throw new Error(`${invitee} already collaborates on ${owner}/${name}`);
      return invitation;
    },
    collaborators: (owner, name) => [...requireRepo(state, owner, name).collaborators.values()].map((user) => user.login),
    invitations: (owner, name) => invitationsTo(state, requireRepo(state, owner, name)),

    authorize: async (authorizeUrl, as) => {
      const url = new URL(authorizeUrl);
      const form = new URLSearchParams(url.searchParams);
      if (as === "deny") form.set("deny", "1");
      else form.set("login", as.login);
      const response = await handle(
        new Request(new URL("/login/oauth/authorize", url), {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form,
        }),
      );
      const location = response.headers.get("location");
      if (response.status !== 302 || !location) {
        throw new Error(`Fake GitHub refused to authorize (${response.status}): ${await response.text()}`);
      }
      return new URL(location);
    },
  };
}

function requireRepo(state: FakeState, owner: string, name: string): FakeRepo {
  const repo = findRepo(state, owner, name);
  if (!repo) throw new Error(`Fake GitHub has no repository ${owner}/${name}`);
  return repo;
}

async function route(state: FakeState, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const response = await dispatch(state, request, url);
  if (!url.pathname.startsWith("/_fake/")) {
    state.requests.push({ method: request.method, path: url.pathname + url.search, status: response.status });
  }
  return response;
}

async function dispatch(state: FakeState, request: Request, url: URL): Promise<Response> {
  // A token GitHub doesn't know (revoked, expired) fails every REST request, whatever it asks for.
  if (
    /^(?:bearer|token)\s/i.test(request.headers.get("authorization") ?? "") &&
    !url.pathname.startsWith("/login/") &&
    !url.pathname.startsWith("/_fake/") &&
    !authenticate(state, request)
  ) {
    return apiError(401, "Bad credentials");
  }
  for (const candidate of routes) {
    if (candidate.method !== request.method) continue;
    const params = matchPath(candidate.path, url.pathname);
    if (params) return candidate.handle({ request, url, params, state });
  }
  return apiError(404, "Not Found");
}
