import { sealData, unsealData } from "iron-session";

/** The signed-in member, as pages may see them. Holds nothing secret. */
export interface Member {
  login: string;
  id: number;
  name: string | null;
  avatarUrl: string;
}

/** GitHub credentials. Server-only: never rendered, logged or returned by a route. */
export interface GitHubCredentials {
  accessToken: string;
  /** Present when the OAuth App issues expiring tokens. */
  refreshToken?: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt?: number;
  refreshTokenExpiresAt?: number;
}

export interface Session {
  member: Member;
  github: GitHubCredentials;
  /**
   * When GitHub last confirmed, in epoch milliseconds, that a member who isn't
   * on the allow list may still sign in (by invitation). Unset for allowed
   * members, whose access costs nothing to check, and in sessions from before
   * access was checked again, which are checked at their next request.
   */
  accessCheckedAt?: number;
}

export const SESSION_COOKIE = "gh-notepad-session";
const SESSION_TTL_S = 180 * 24 * 60 * 60;

export function sessionCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    path: "/",
    // iron-session's convention: the cookie expires a minute before the seal.
    maxAge: SESSION_TTL_S - 60,
  };
}

export function sealSession(session: Session, password: string): Promise<string> {
  return sealData(session, { password, ttl: SESSION_TTL_S });
}

/** The session in a cookie value, or `null` if it is missing, expired, tampered with or malformed. */
export async function unsealSession(seal: string, password: string): Promise<Session | null> {
  try {
    const data = await unsealData<unknown>(seal, { password, ttl: SESSION_TTL_S });
    return isSession(data) ? data : null;
  } catch {
    return null;
  }
}

function isSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const { member, github } = value as Partial<Record<keyof Session, unknown>>;
  return (
    !!member &&
    typeof member === "object" &&
    typeof (member as Partial<Member>).login === "string" &&
    typeof (member as Partial<Member>).id === "number" &&
    !!github &&
    typeof github === "object" &&
    typeof (github as Partial<GitHubCredentials>).accessToken === "string"
  );
}

/**
 * Who last signed in on this browser: their profile, nothing secret, so the
 * notes on this device stay open (the sign-in-again screen) after the session
 * cookie has expired or can no longer be read. Not sealed, so a rotated
 * `SESSION_SECRET` doesn't lose it; it only says which account's notes on this
 * device to open. Signing out deletes it.
 */
export const MEMBER_COOKIE = "gh-notepad-member";
/** Browsers keep a cookie 400 days at most. */
const MEMBER_TTL_S = 400 * 24 * 60 * 60;

export function memberCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge: MEMBER_TTL_S };
}

export function memberCookieValue({ login, id, name, avatarUrl }: Member): string {
  return Buffer.from(JSON.stringify({ login, id, name, avatarUrl })).toString("base64url");
}

/** The member a cookie value names, or `null` if it doesn't hold one. */
export function memberFromCookie(value: string): Member | null {
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const { login, id, name, avatarUrl } = data as Record<string, unknown>;
  if (typeof login !== "string" || !login || typeof id !== "number") return null;
  return {
    login,
    id,
    name: typeof name === "string" ? name : null,
    avatarUrl: typeof avatarUrl === "string" && isWebUrl(avatarUrl) ? avatarUrl : "",
  };
}

function isWebUrl(value: string): boolean {
  try {
    return ["https:", "http:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
