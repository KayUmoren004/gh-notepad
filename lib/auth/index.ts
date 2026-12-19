import "server-only";
import { cookies } from "next/headers";
import { authFromEnv } from "./auth";
import type { Member } from "./session";

export {
  authFromEnv,
  createAuth,
  type ActiveSession,
  type Auth,
  type AuthOptions,
  type CookieReader,
  type SessionCookie,
} from "./auth";
export type { GitHubCredentials, Member, Session } from "./session";

/**
 * The signed-in member for the current request, or `null`. For Server
 * Components: it exposes the member's profile and never their token.
 */
export async function getSignedInMember(): Promise<Member | null> {
  const session = await authFromEnv().readSession(await cookies());
  return session?.member ?? null;
}

/**
 * Whose notes the notes screen opens: the signed-in member, or else whoever
 * last signed in on this browser without signing out, whose session has since
 * ended (their notes stay usable while they sign in again). `null` when there
 * is no one.
 */
export async function getNotesMember(): Promise<Member | null> {
  const auth = authFromEnv();
  const jar = await cookies();
  return (await auth.readSession(jar))?.member ?? auth.rememberedMember(jar);
}
