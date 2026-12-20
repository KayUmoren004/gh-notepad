import { sealData, unsealData } from "iron-session";
import { NextResponse, type NextRequest } from "next/server";
import {
  GitHubError,
  gatewayFromEnv,
  type GitHubGateway,
  type GitHubUser,
  type OAuthGrant,
} from "@/lib/github-gateway";
import { accessList, admittedByInvitation, type AccessList } from "./access";
import { randomUrlSafe, s256, safeEqual } from "./pkce";
import {
  MEMBER_COOKIE,
  SESSION_COOKIE,
  memberCookieOptions,
  memberCookieValue,
  memberFromCookie,
  sealSession,
  sessionCookieOptions,
  unsealSession,
  type GitHubCredentials,
  type Member,
  type Session,
} from "./session";

/** OAuth scopes: `repo` for notebooks (private repos, collaborators), `read:user` for the profile. */
const SCOPES = ["repo", "read:user"] as const;

/** Holds one sign-in attempt's `state` and PKCE verifier until GitHub sends the browser back. */
const SIGN_IN_COOKIE = "gh-notepad-sign-in";
const SIGN_IN_TTL_S = 10 * 60;
const SIGN_IN_PATH = "/api/auth";

interface SignInAttempt {
  state: string;
  verifier: string;
}

export interface AuthOptions {
  /** The app's public origin; the OAuth callback is `<appUrl>/api/auth/callback`. */
  appUrl: URL;
  /** Encrypts the session cookie; at least 32 characters. */
  sessionSecret: string;
  access: AccessList;
  github: GitHubGateway;
  /** The clock tokens' expiry is reckoned on, in epoch milliseconds. */
  now?: () => number;
}

/** Anything with Next's `cookies().get(name)` shape. */
export interface CookieReader {
  get: (name: string) => { value: string } | undefined;
}

/** A session cookie to set on a response. */
export interface SessionCookie {
  name: string;
  value: string;
  options: ReturnType<typeof sessionCookieOptions>;
}

/**
 * The session a request carries, ready to act on GitHub with; or, with
 * `session: null`, the news that it just ended (the member lost access), with
 * the cookie that deletes it.
 */
export type ActiveSession =
  | {
      session: Session;
      /** Set when the session changed (its GitHub token was refreshed, its access checked): the cookie the response must carry. */
      cookie: SessionCookie | null;
    }
  | { session: null; cookie: SessionCookie };

/** The sign-in routes, plus reading the session they create. */
export interface Auth {
  /** `GET /api/auth/login`: starts a sign-in attempt and sends the browser to GitHub. */
  signIn: (request: NextRequest) => Promise<NextResponse>;
  /** `GET /api/auth/callback`: verifies `state` and PKCE, applies the access gate, creates the session. */
  callback: (request: NextRequest) => Promise<NextResponse>;
  /** `POST /api/auth/logout`: ends the session. */
  signOut: (request: NextRequest) => Promise<NextResponse>;
  /** The session in the request's cookies. Server-only: it holds the GitHub token. */
  readSession: (cookies: CookieReader) => Promise<Session | null>;
  /**
   * Who last signed in on this browser and hasn't signed out, whether or not
   * their session is still there: whose notes on this device the notes screen
   * opens, asking them to sign in again when the session is gone.
   */
  rememberedMember: (cookies: CookieReader) => Member | null;
  /**
   * The session in the request's cookies, for routes that call GitHub with
   * its token. When the OAuth App issues expiring tokens, an access token
   * near its expiry is refreshed with the refresh token first, and `cookie`
   * holds the renewed session. `null` when there is no session, or its token
   * has expired and can't be refreshed (the refresh token was refused or has
   * expired itself): the member signs in again. Throws `GitHubError` when
   * GitHub couldn't be asked, which is no reason to sign anyone out.
   *
   * The access gate is applied again on the way: the allow list on every
   * request (it costs nothing), an invitation at most once an hour (it costs
   * GitHub requests). A member who no longer passes gets `session: null` and
   * the cookie that ends their session; one GitHub can't answer about goes on,
   * and is asked about again at the next request.
   */
  activeSession: (cookies: CookieReader) => Promise<ActiveSession | null>;
}

/** The auth routes configured from the environment (see README for the variables). */
export function authFromEnv(
  env: Record<string, string | undefined> = process.env,
  dependencies: { fetch?: typeof fetch; now?: () => number } = {},
): Auth {
  const missing = ["NEXT_PUBLIC_APP_URL", "SESSION_SECRET", "OWNER_GITHUB_USER"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  const sessionSecret = env.SESSION_SECRET ?? "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");

  return createAuth({
    appUrl: new URL(env.NEXT_PUBLIC_APP_URL ?? ""),
    sessionSecret,
    access: accessList(env.OWNER_GITHUB_USER ?? "", env.ALLOWED_GITHUB_USERS),
    github: gatewayFromEnv(env, dependencies),
    now: dependencies.now,
  });
}

/**
 * An expiring access token is refreshed this long before it runs out: a sync
 * never starts on a token about to expire, and when two requests race to
 * refresh it (a refresh token works once), the one that loses still has a
 * token that works.
 */
const REFRESH_AHEAD_MS = 30 * 60 * 1000;
/**
 * How often a member let in by invitation, not by the allow list, has their
 * access asked of GitHub again: removing them takes effect within this long,
 * at two or so GitHub requests per member per interval.
 */
const ACCESS_RECHECK_MS = 60 * 60 * 1000;
/** How long after GitHub couldn't answer that check it is asked again: soon, but not at every request (ADR 0005). */
const ACCESS_RETRY_MS = 5 * 60 * 1000;
/** How long a refresh is shared with requests that carry the same refresh token: those that arrived together. */
const SHARED_REFRESH_MS = 60 * 1000;
/** Refreshes in flight or just done in this server process, by the refresh token they spent. */
const refreshes = new Map<string, { at: number; grant: Promise<OAuthGrant> }>();

/** One refresh per refresh token, however many requests carrying it arrive together. */
function sharedRefresh(refreshToken: string, refresh: () => Promise<OAuthGrant>): Promise<OAuthGrant> {
  const now = Date.now();
  for (const [token, entry] of refreshes) if (now - entry.at > SHARED_REFRESH_MS) refreshes.delete(token);
  const existing = refreshes.get(refreshToken);
  if (existing) return existing.grant;
  const grant = refresh();
  refreshes.set(refreshToken, { at: now, grant });
  // A failure isn't kept: the next request asks GitHub again.
  grant.catch(() => refreshes.delete(refreshToken));
  return grant;
}

export function createAuth({ appUrl, sessionSecret, access, github, now = Date.now }: AuthOptions): Auth {
  const secure = appUrl.protocol === "https:";
  const callbackUrl = new URL("/api/auth/callback", appUrl).toString();
  const signInCookie = { httpOnly: true, secure, sameSite: "lax" as const, path: SIGN_IN_PATH };

  const redirect = (path: string, status?: number) => NextResponse.redirect(new URL(path, appUrl), status);

  async function readAttempt(request: NextRequest): Promise<SignInAttempt | null> {
    const seal = request.cookies.get(SIGN_IN_COOKIE)?.value;
    if (!seal) return null;
    try {
      const data = await unsealData<Partial<SignInAttempt>>(seal, { password: sessionSecret, ttl: SIGN_IN_TTL_S });
      return typeof data.state === "string" && typeof data.verifier === "string"
        ? { state: data.state, verifier: data.verifier }
        : null;
    } catch {
      return null;
    }
  }

  /** Ends the sign-in attempt: its cookie is spent whatever the outcome. */
  function finishAttempt(path: string): NextResponse {
    const response = redirect(path);
    response.cookies.set(SIGN_IN_COOKIE, "", { ...signInCookie, maxAge: 0 });
    return response;
  }

  async function readSession(cookies: CookieReader): Promise<Session | null> {
    const seal = cookies.get(SESSION_COOKIE)?.value;
    return seal ? unsealSession(seal, sessionSecret) : null;
  }

  return {
    signIn: async () => {
      const attempt: SignInAttempt = { state: randomUrlSafe(), verifier: randomUrlSafe() };
      const response = NextResponse.redirect(
        github.authorizeUrl({
          redirectUri: callbackUrl,
          state: attempt.state,
          codeChallenge: await s256(attempt.verifier),
          scopes: SCOPES,
        }),
      );
      response.cookies.set(SIGN_IN_COOKIE, await sealData(attempt, { password: sessionSecret, ttl: SIGN_IN_TTL_S }), {
        ...signInCookie,
        maxAge: SIGN_IN_TTL_S,
      });
      return response;
    },

    callback: async (request) => {
      const params = request.nextUrl.searchParams;
      if (params.get("error") === "access_denied") return finishAttempt("/?sign-in=cancelled");

      const attempt = await readAttempt(request);
      const code = params.get("code");
      const state = params.get("state");
      // `state` ties the callback to the browser that started the attempt (forged callbacks fail here).
      if (!attempt || !code || !state || !safeEqual(state, attempt.state)) {
        return finishAttempt("/?sign-in=failed");
      }

      let grant: OAuthGrant;
      let user: GitHubUser;
      let admitted: boolean;
      try {
        // GitHub checks the PKCE verifier: a code issued to another attempt is refused.
        grant = await github.exchangeCode({ code, redirectUri: callbackUrl, codeVerifier: attempt.verifier });
        user = await github.getAuthenticatedUser(grant.accessToken);
        // Anyone the owner invited to one of their notebooks gets in too (ADR 0004).
        admitted =
          access.allows(user.login) ||
          (await admittedByInvitation(
            github.forMember({ login: user.login, accessToken: grant.accessToken }),
            access.owner,
          ));
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        if (error.code !== "bad_verification_code") {
          console.error(`Sign-in failed: GitHub answered ${error.code ?? error.status}`);
        }
        return finishAttempt("/?sign-in=failed");
      }

      if (!admitted) {
        return finishAttempt(`/invite-only?${new URLSearchParams({ login: user.login })}`);
      }

      const session: Session = {
        member: { login: user.login, id: user.id, name: user.name, avatarUrl: user.avatarUrl },
        github: credentialsOf(grant),
        ...(access.allows(user.login) ? {} : { accessCheckedAt: now() }),
      };
      const response = finishAttempt("/notes");
      response.cookies.set(SESSION_COOKIE, await sealSession(session, sessionSecret), sessionCookieOptions(secure));
      response.cookies.set(MEMBER_COOKIE, memberCookieValue(session.member), memberCookieOptions(secure));
      return response;
    },

    signOut: async (request) => {
      // A cross-site form can't read our cookies, but it could still sign the member out.
      const origin = request.headers.get("origin");
      if (origin !== null && origin !== appUrl.origin) return new NextResponse("Forbidden", { status: 403 });

      const response = redirect("/", 303);
      response.cookies.set(SESSION_COOKIE, "", { ...sessionCookieOptions(secure), maxAge: 0 });
      response.cookies.set(MEMBER_COOKIE, "", { ...memberCookieOptions(secure), maxAge: 0 });
      return response;
    },

    readSession,

    rememberedMember: (cookies) => {
      const value = cookies.get(MEMBER_COOKIE)?.value;
      return value ? memberFromCookie(value) : null;
    },

    activeSession: async (cookies) => {
      const session = await readSession(cookies);
      if (!session) return null;
      const current = await currentCredentials(session);
      if (!current) return null;
      const checked = await recheckAccess(current.session);
      if (checked === "ended") return { session: null, cookie: endedSessionCookie() };
      const renewed = current.changed || checked !== current.session ? checked : null;
      return { session: checked, cookie: renewed && (await sessionCookie(renewed)) };
    },
  };

  async function sessionCookie(session: Session): Promise<SessionCookie> {
    return { name: SESSION_COOKIE, value: await sealSession(session, sessionSecret), options: sessionCookieOptions(secure) };
  }

  function endedSessionCookie(): SessionCookie {
    return { name: SESSION_COOKIE, value: "", options: { ...sessionCookieOptions(secure), maxAge: 0 } };
  }

  /**
   * The session with a GitHub token that works now: refreshed first when it is
   * an expiring token near its expiry. `null` when it has expired and can't be.
   */
  async function currentCredentials(session: Session): Promise<{ session: Session; changed: boolean } | null> {
    const { accessTokenExpiresAt: expires, refreshToken, refreshTokenExpiresAt } = session.github;
    const unchanged = { session, changed: false };
    // Long-lived tokens (the OAuth App's default), or an expiring one with time to spare.
    if (expires === undefined || expires - now() > REFRESH_AHEAD_MS) return unchanged;

    const works = expires > now();
    if (!refreshToken || (refreshTokenExpiresAt !== undefined && refreshTokenExpiresAt <= now())) return works ? unchanged : null;
    let grant: OAuthGrant;
    try {
      grant = await sharedRefresh(refreshToken, () => github.refreshGrant(refreshToken));
    } catch (error) {
      // Another request may have spent the refresh token first; the token in hand still works meanwhile.
      if (works) return unchanged;
      if (error instanceof GitHubError && error.code === "bad_refresh_token") return null;
      throw error;
    }
    return { session: { ...session, github: credentialsOf(grant) }, changed: true };
  }

  /**
   * The access gate again (ADR 0005): `"ended"` for a member who no longer
   * passes it, the same session when nothing needed asking, or the session
   * stamped with when GitHub confirmed their invitation.
   */
  async function recheckAccess(session: Session): Promise<Session | "ended"> {
    const { login } = session.member;
    if (access.allows(login)) return session;
    const checkedAt = session.accessCheckedAt;
    if (checkedAt !== undefined && now() - checkedAt < ACCESS_RECHECK_MS) return session;
    try {
      const admitted = await admittedByInvitation(
        github.forMember({ login, accessToken: session.github.accessToken }),
        access.owner,
      );
      return admitted ? { ...session, accessCheckedAt: now() } : "ended";
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      // GitHub no longer takes the token: the member signs in again, as with any other route.
      if (error.status === 401) return "ended";
      // GitHub couldn't answer: that is no reason to sign anyone out. Asked again in a few minutes, not at every
      // request, so a rate limit isn't made worse: stamped as if checked that long short of the hour.
      return { ...session, accessCheckedAt: now() - ACCESS_RECHECK_MS + ACCESS_RETRY_MS };
    }
  }
}

function credentialsOf(grant: OAuthGrant): GitHubCredentials {
  return {
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    accessTokenExpiresAt: grant.accessTokenExpiresAt,
    refreshTokenExpiresAt: grant.refreshTokenExpiresAt,
  };
}
