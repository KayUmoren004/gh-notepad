import "server-only";
import { cookies } from "next/headers";
import { authFromEnv } from "./auth";
import type { Member } from "./session";

/**
 * Sign-in with GitHub (OAuth App, PKCE and `state`), the access gate, and the
 * session the app keeps per browser. Server-only.
 *
 * - Two cookies. The session cookie (`gh-notepad-session`) is sealed with
 *   iron-session (`SESSION_SECRET`) and HTTP-only; it is the only place the
 *   GitHub token lives (`readSession`, `activeSession`), and it lasts 180
 *   days. The member cookie (`gh-notepad-member`) holds the member's profile
 *   only, nothing secret, lasts 400 days, and is not sealed, so a rotated
 *   `SESSION_SECRET` doesn't lose it. Signing in sets both; signing out deletes both.
 * - The access gate (ADR 0004, ADR 0005) lets in the owner, the logins in
 *   `ALLOWED_GITHUB_USERS`, and anyone with a pending invitation to one of the
 *   owner's notebooks (told apart by the app's description, which listing
 *   the owner's notebooks puts back on any that lack it) or an accepted
 *   one. It reads invitations and never accepts them. It runs at sign-in and
 *   again inside `activeSession`: the allow list on every request, invitations
 *   at most once an hour per member, or five minutes after GitHub couldn't
 *   answer that check (which signs no one out).
 * - `activeSession` is what route handlers act on: it refreshes an expiring
 *   token first, then applies the gate. `{ session: null, cookie }` means the
 *   session just ended (the member no longer passes) and `cookie` deletes it;
 *   `null` means there was none to use. `route-kit` answers both with a 401
 *   `signed_out`, carrying that cookie when there is one.
 * - For Server Components: `getSignedInMember()` is the member whose session
 *   is readable now. `getNotesMember()` also falls back to `rememberedMember`,
 *   the member cookie, so the notes on this device stay open behind "Sign in
 *   again" once the session cookie has expired or can't be read. Neither
 *   exposes the token.
 *
 * `authFromEnv` wires it from `NEXT_PUBLIC_APP_URL`, `SESSION_SECRET`,
 * `OWNER_GITHUB_USER`, `ALLOWED_GITHUB_USERS` and the GitHub gateway's
 * variables (README); tests pass the fake GitHub's `fetch` as its dependency
 * (`sign-in.test.ts` is the worked example).
 */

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
