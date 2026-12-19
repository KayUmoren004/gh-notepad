import "server-only";
import { apiCaller, errorMessage, GitHubError, record, text } from "./http";
import { memberGitHub, type MemberGitHub } from "./notebooks";
import { sharedNotebooksGitHub, type SharedNotebooksGitHub } from "./shared-notebooks";

/**
 * The GitHub gateway: the only code that knows GitHub's URLs, headers, payload
 * shapes and error formats. Route handlers call it; the browser never talks to
 * GitHub. Tests inject the fake GitHub's `fetch`, and end-to-end runs point the
 * base URLs at the fake served over HTTP.
 */

export { GITHUB_API_VERSION, GitHubError } from "./http";
export {
  gitBlobSha,
  MAX_VERSIONS,
  PERSONAL_NOTEBOOK,
  type CommitOutcome,
  type FileChange,
  type FileVersion,
  type MemberGitHub,
  type NotebookBlob,
  type NotebookFile,
  type NotebookLocation,
  type RepositoryName,
} from "./notebooks";
export {
  NOTEBOOK_TOPIC,
  type Collaborator,
  type CreateNotebookOutcome,
  type InviteOutcome,
  type Notebook,
  type NotebookInvitation,
  type NotebookRepository,
  type SharedNotebooksGitHub,
} from "./shared-notebooks";

export interface GitHubGatewayOptions {
  clientId: string;
  clientSecret: string;
  /** REST API base URL. Default `https://api.github.com`. */
  apiBaseUrl?: string;
  /** OAuth (github.com) base URL. Default `https://github.com`. */
  oauthBaseUrl?: string;
  fetch?: typeof fetch;
  /** The clock tokens' expiry is reckoned on, in epoch milliseconds. */
  now?: () => number;
}

export interface OAuthGrant {
  accessToken: string;
  scopes: string[];
  /** Present when the OAuth App issues expiring tokens. */
  refreshToken?: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt?: number;
  refreshTokenExpiresAt?: number;
}

export interface GitHubUser {
  login: string;
  id: number;
  name: string | null;
  avatarUrl: string;
}

/** The signed-in member, as the session knows them: GitHub is never asked who they are again. */
export interface MemberCredentials {
  login: string;
  accessToken: string;
}

export interface GitHubGateway {
  /** Where to send the browser to ask the person to authorize the app. */
  authorizeUrl: (request: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
    scopes: readonly string[];
  }) => URL;
  /** Trades an authorization code for tokens; throws `GitHubError` if GitHub refuses. */
  exchangeCode: (request: { code: string; redirectUri: string; codeVerifier: string }) => Promise<OAuthGrant>;
  /**
   * Trades a refresh token for new tokens (OAuth Apps with expiring tokens);
   * the refresh token is spent. Throws `GitHubError` with code
   * `bad_refresh_token` when GitHub refuses it (unknown, spent, expired or revoked).
   */
  refreshGrant: (refreshToken: string) => Promise<OAuthGrant>;
  /** The account a token belongs to. */
  getAuthenticatedUser: (accessToken: string) => Promise<GitHubUser>;
  /** Notebook operations acting as `member`, whose login was resolved once, at sign-in. */
  forMember: (member: MemberCredentials) => MemberGitHub & SharedNotebooksGitHub;
}

/** The gateway configured from `GITHUB_*` environment variables. */
export function gatewayFromEnv(
  env: Record<string, string | undefined>,
  dependencies: { fetch?: typeof fetch; now?: () => number } = {},
): GitHubGateway {
  return createGitHubGateway({
    clientId: required(env, "GITHUB_CLIENT_ID"),
    clientSecret: required(env, "GITHUB_CLIENT_SECRET"),
    // Test-only overrides; production always talks to github.com.
    apiBaseUrl: env.GITHUB_API_BASE_URL || undefined,
    oauthBaseUrl: env.GITHUB_OAUTH_BASE_URL || undefined,
    fetch: dependencies.fetch,
    now: dependencies.now,
  });
}

export function createGitHubGateway(options: GitHubGatewayOptions): GitHubGateway {
  const send = options.fetch ?? fetch;
  const apiBase = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const oauthBase = (options.oauthBaseUrl ?? "https://github.com").replace(/\/+$/, "");
  const now = options.now ?? Date.now;

  /** Asks GitHub's token endpoint for tokens: an authorization code's, or a refresh token's. */
  async function requestGrant(params: Record<string, string>): Promise<OAuthGrant> {
    const response = await send(`${oauthBase}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "gh-notepad",
      },
      body: new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, ...params }),
    });
    if (!response.ok) throw new GitHubError(await errorMessage(response), response.status);

    // GitHub reports OAuth errors with a 200 and an `error` field.
    const body = record(await response.json());
    if (typeof body.error === "string") {
      throw new GitHubError(text(body.error_description) ?? body.error, 400, body.error);
    }
    const accessToken = text(body.access_token);
    if (!accessToken) throw new GitHubError("GitHub returned no access token", 502);

    const issued = now();
    return {
      accessToken,
      scopes: (text(body.scope) ?? "").split(",").filter(Boolean),
      refreshToken: text(body.refresh_token),
      accessTokenExpiresAt: expiresAt(body.expires_in, issued),
      refreshTokenExpiresAt: expiresAt(body.refresh_token_expires_in, issued),
    };
  }

  return {
    authorizeUrl: ({ redirectUri, state, codeChallenge, scopes }) => {
      const url = new URL(`${oauthBase}/login/oauth/authorize`);
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: redirectUri,
        scope: scopes.join(" "),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return url;
    },

    exchangeCode: ({ code, redirectUri, codeVerifier }) =>
      requestGrant({ code, redirect_uri: redirectUri, code_verifier: codeVerifier }),

    refreshGrant: (refreshToken) => requestGrant({ grant_type: "refresh_token", refresh_token: refreshToken }),

    getAuthenticatedUser: async (accessToken) => {
      const body = record(await (await apiCaller(send, apiBase, accessToken)("/user")).json());
      const login = text(body.login);
      if (!login || typeof body.id !== "number") throw new GitHubError("Unexpected /user response", 502);
      return { login, id: body.id, name: text(body.name) ?? null, avatarUrl: text(body.avatar_url) ?? "" };
    },

    forMember: ({ login, accessToken }) => {
      const api = apiCaller(send, apiBase, accessToken);
      return { ...memberGitHub(api, login), ...sharedNotebooksGitHub(api, login) };
    },
  };
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

/** When something lasting `secondsFromNow` (GitHub's `expires_in`) and issued at `now` expires, in epoch milliseconds. */
function expiresAt(secondsFromNow: unknown, now: number): number | undefined {
  return typeof secondsFromNow === "number" ? now + secondsFromNow * 1000 : undefined;
}
