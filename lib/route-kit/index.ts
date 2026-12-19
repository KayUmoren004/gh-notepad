import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import type { ActiveSession, CookieReader, Session } from "@/lib/auth";
import { GitHubError } from "@/lib/github-gateway";

/**
 * What the app's route APIs (`lib/notebook-api`, `lib/shared-notebooks-api`)
 * share: the failure type and its JSON reply, the cross-site check, path and
 * body parsing that turn malformed input into a 400, and the session, with an
 * expiring GitHub token refreshed on the way (its new cookie is set on
 * whatever the route answers). Each API keeps its own routes and its own
 * wording for GitHub's failures.
 */

/** A route's refusal, answered as `{ error: code, message, retryAfter? }` with `status`. */
export class ApiFailure<Code extends string = string> extends Error {
  constructor(
    readonly status: number,
    readonly code: Code,
    message: string,
    /** Seconds to wait, for `rate_limited`. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export const invalid = (message: string) => new ApiFailure(400, "invalid", message);

export function reply<T>(body: T, status = 200): Response {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** An empty 204. */
export const done = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

function failed({ status, code, message, retryAfter }: ApiFailure): Response {
  return reply({ error: code, message, ...(retryAfter === undefined ? {} : { retryAfter }) }, status);
}

export async function jsonBody(request: NextRequest): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Expected a JSON object");
  return body as Record<string, unknown>;
}

/** The request path after `prefix`, split and decoded; a malformed escape is a 400, not a crash. */
export function pathSegments(request: NextRequest, prefix: RegExp): string[] {
  try {
    return request.nextUrl.pathname
      .replace(prefix, "")
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch (error) {
    if (error instanceof URIError) throw invalid("Malformed path");
    throw error;
  }
}

/** What a route gets besides the request. */
export interface RouteContext {
  /** The member's session with a GitHub token that works now, or a 401 `signed_out` when there is none (or it just ended). */
  session: () => Promise<Session>;
}

export interface RouteHandlerOptions {
  appUrl: URL;
  activeSession: (cookies: CookieReader) => Promise<ActiveSession | null>;
  /** Told to the member when there is no session. */
  signedOutMessage: string;
  /** How the API words GitHub's failures. */
  fromGitHub: (error: GitHubError) => ApiFailure;
}

/** One API's `handle`: runs `route`, answering its failures, and a refreshed session's cookie, the shared way. */
export function routeHandler(
  { appUrl, activeSession, signedOutMessage, fromGitHub }: RouteHandlerOptions,
  route: (request: NextRequest, context: RouteContext) => Promise<Response>,
): (request: NextRequest) => Promise<Response> {
  return async (request) => {
    let current: Promise<ActiveSession | null> | undefined;
    const context: RouteContext = {
      session: async () => {
        current ??= activeSession(request.cookies);
        const active = await current;
        if (!active?.session) throw new ApiFailure(401, "signed_out", signedOutMessage);
        return active.session;
      },
    };

    let response: Response;
    try {
      // A cross-site page can't read these routes' answers, but it mustn't change anything either.
      const origin = request.headers.get("origin");
      if (request.method !== "GET" && origin !== null && origin !== appUrl.origin) {
        throw new ApiFailure(403, "forbidden", "Cross-site request");
      }
      response = await route(request, context);
    } catch (error) {
      if (error instanceof ApiFailure) response = failed(error);
      else if (error instanceof GitHubError) response = failed(fromGitHub(error));
      else throw error;
    }

    // A renewed session's cookie goes out with every answer, failures too: the old refresh token is spent. So does
    // the cookie that ends a session whose member lost access.
    const renewed = current && (await current.catch(() => null))?.cookie;
    if (!renewed) return response;
    const answer = response instanceof NextResponse ? response : new NextResponse(response.body, response);
    answer.cookies.set(renewed.name, renewed.value, renewed.options);
    return answer;
  };
}
