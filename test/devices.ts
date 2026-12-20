import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { NextRequest } from "next/server";
import { authFromEnv } from "@/lib/auth";
import { openDeviceStore, type DeviceStore } from "@/lib/device-store";
import { notebookApiFromEnv } from "@/lib/notebook-api";
import { createRemote, type Remote } from "@/lib/remote";
import { createMemoryShareStore, type ShareStore } from "@/lib/share-store";
import { sharedNotebooksApiFromEnv } from "@/lib/shared-notebooks-api";
import { createSyncEngine, type SyncEngine, type SyncEngineOptions } from "@/lib/sync-engine";
import { CookieJar } from "./cookie-jar";
import { createFakeGitHub, type FakeGitHub } from "./fake-github";

/**
 * The whole sync path in one process, for sync engine tests: devices (each its
 * own IndexedDB and cookies) running the real device store, sync engine and
 * remote, calling the real notebook routes, which call the real gateway, which
 * calls the fake GitHub.
 */

const appUrl = "https://notes.example";

/**
 * What the device's network is doing: `offline` fails every request the way a
 * browser does, `failing` reaches the app but GitHub answers nothing useful.
 */
export type Network = "online" | "offline" | "failing";

/** One browser signed in as a member: the app's client side as it runs on that device. */
export interface Device {
  login: string;
  /** The browser's IndexedDB, shared by every account signed in on it. */
  indexedDB: IDBFactory;
  cookies: CookieJar;
  store: DeviceStore;
  engine: SyncEngine;
  /** The device's remote, for what the UI calls on its own rather than through sync (stopping sharing). */
  remote: Remote;
  /** Runs a sync to completion (joining one already running, and its follow-up). */
  sync: () => Promise<void>;
  /** Takes the device offline, or puts it behind a GitHub that keeps failing; `online` again when done. */
  setNetwork: (network: Network) => void;
  /** Closes the app and opens it again on the same device: same IndexedDB, same cookies. */
  reopen: () => Promise<Device>;
}

/** A request on its way to GitHub, held until the test lets it through. */
export interface Hold {
  /** Resolves when a matching request reaches the hold. */
  reached: Promise<void>;
  release: () => void;
}

export interface SignInOptions
  extends Pick<SyncEngineOptions, "timers" | "maxChangesPerCommit" | "pollMs" | "listNotebooksMs"> {
  sameBrowserAs?: Device;
}

export interface World {
  github: FakeGitHub;
  /** Where share links' published copies go: a memory store per world, to inspect. */
  shareStore: ShareStore;
  /** Signs a member in on a new device, or on the browser `sameBrowserAs` runs in. */
  signIn: (login: string, options?: SignInOptions) => Promise<Device>;
  /** Answers the next request to GitHub that matches with a 502, as GitHub does when it is having trouble. */
  failGitHub: (matches: (request: Request) => boolean) => void;
  /** Holds the next request to GitHub that matches, to act while it is in flight. */
  holdGitHub: (matches: (request: Request) => boolean) => Hold;
  /**
   * Deploys the app again with `env` over the world's environment (the allow list changed, say). Devices keep their
   * cookies and their data, as browsers do across a deploy.
   */
  redeploy: (env: Record<string, string>) => void;
  /** Calls the app's notebook routes directly, with `as`'s cookies (or none). */
  callApi: (
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string>; as?: Device },
  ) => Promise<Response>;
}

export interface WorldOptions {
  members?: string[];
  /** Environment variables for the app's routes, over the world's own (a deployment's attachment limit, say). */
  env?: Record<string, string>;
  /**
   * The share store the routes publish to; a fresh memory store by default.
   * `null` is a deployment with none, where sharing is unavailable (`World.shareStore` is then a store nothing writes to).
   */
  shareStore?: ShareStore | null;
  /** The OAuth App issues expiring access tokens (8 h) with refresh tokens, instead of long-lived ones. */
  expiringTokens?: boolean;
  /** The clock GitHub and the app's server share (token expiry), in epoch milliseconds; the real one by default. */
  now?: () => number;
}

export function createWorld({
  members = ["octo-member"],
  env: overrides = {},
  shareStore: routesShareStore = createMemoryShareStore(),
  expiringTokens = false,
  now,
}: WorldOptions = {}): World {
  const github = createFakeGitHub({ now });
  const app = github.addOAuthApp({ callbackUrl: `${appUrl}/api/auth/callback`, expiringTokens });
  for (const login of members) github.addUser({ login });

  const holds: { matches: (request: Request) => boolean; reached: () => void; released: Promise<void> }[] = [];
  const failures: ((request: Request) => boolean)[] = [];
  const toGitHub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const failure = failures.findIndex((matches) => matches(request));
    if (failure !== -1) {
      failures.splice(failure, 1);
      return Response.json({ message: "Server Error" }, { status: 502 });
    }
    const hold = holds.find((candidate) => candidate.matches(request));
    if (hold) {
      holds.splice(holds.indexOf(hold), 1);
      hold.reached();
      await hold.released;
    }
    return github.handle(request);
  };

  const env = {
    NEXT_PUBLIC_APP_URL: appUrl,
    SESSION_SECRET: "a-test-session-secret-that-is-long-enough",
    GITHUB_CLIENT_ID: app.clientId,
    GITHUB_CLIENT_SECRET: app.clientSecret,
    OWNER_GITHUB_USER: members[0],
    ALLOWED_GITHUB_USERS: members.join(","),
    ...overrides,
  };
  const shareStore = routesShareStore ?? createMemoryShareStore();
  let auth = authFromEnv(env, { fetch: toGitHub, now });
  let notebookApi = notebookApiFromEnv(env, { fetch: toGitHub, now, shareStore: routesShareStore });
  let sharedNotebooksApi = sharedNotebooksApiFromEnv(env, { fetch: toGitHub, now });
  const redeploy = (changes: Record<string, string>) => {
    const deployed = { ...env, ...changes };
    auth = authFromEnv(deployed, { fetch: toGitHub, now });
    notebookApi = notebookApiFromEnv(deployed, { fetch: toGitHub, now, shareStore: routesShareStore });
    sharedNotebooksApi = sharedNotebooksApiFromEnv(deployed, { fetch: toGitHub, now });
  };
  /** Routes a request the way `app/api/` does: shared-notebook routes to their API, every other notebook route to the notebook API. */
  const api = {
    handle: (request: NextRequest) => {
      const segments = request.nextUrl.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
      const shared =
        segments[0] === "invitations" ||
        (segments[0] === "notebooks" &&
          (segments.length === 1 || ["collaborators", "invitations", "leave"].includes(segments[3] ?? "")));
      return (shared ? sharedNotebooksApi : notebookApi).handle(request);
    },
  };

  async function open(
    jar: CookieJar,
    indexedDB: IDBFactory,
    options: Omit<SignInOptions, "sameBrowserAs">,
  ): Promise<Device> {
    const session = await auth.readSession(jar);
    if (!session) throw new Error("The device isn't signed in");
    let network: Network = "online";
    const remote = createRemote({
      baseUrl: appUrl,
      fetch: async (input, init) => {
        if (network === "offline") throw new TypeError("Failed to fetch");
        if (network === "failing") {
          return Response.json({ error: "github_unavailable", message: "GitHub couldn't be reached" }, { status: 502 });
        }
        const headers = new Headers(init?.headers);
        headers.set("cookie", jar.header());
        const request = new NextRequest(new URL(String(input), appUrl), {
          method: init?.method,
          headers,
          body: init?.body ?? undefined,
        });
        // The browser keeps whatever cookie the app sets: a session renewed with a refreshed token.
        const response = await api.handle(request);
        jar.store(response);
        return response;
      },
    });
    // The device's clock is the engine's, when a test drives one: what it stamps on notes agrees with when sync runs.
    const store = await openDeviceStore({ account: session.member, indexedDB, IDBKeyRange, now: options.timers?.now });
    const engine = createSyncEngine({ store, remote, ...options });
    return {
      login: session.member.login,
      indexedDB,
      cookies: jar,
      store,
      engine,
      remote,
      sync: () => engine.sync(),
      setNetwork: (next) => {
        network = next;
      },
      reopen: async () => {
        engine.stop();
        await store.close();
        return open(jar, indexedDB, options);
      },
    };
  }

  return {
    github,
    shareStore,
    redeploy,

    signIn: async (login, { sameBrowserAs, ...options } = {}) => {
      const jar = new CookieJar();
      const start = await auth.signIn(new NextRequest(`${appUrl}/api/auth/login`));
      jar.store(start);
      const callback = await github.authorize(start.headers.get("location") ?? "", { login });
      jar.store(await auth.callback(new NextRequest(callback, { headers: { cookie: jar.header() } })));
      return open(jar, sameBrowserAs?.indexedDB ?? new IDBFactory(), options);
    },

    callApi: (path, { method = "GET", body, headers = {}, as } = {}) => {
      // Bytes (an attachment) go as they are, under the caller's content type; anything else is JSON.
      const raw = body instanceof Uint8Array || body instanceof Blob;
      return api.handle(
        new NextRequest(new URL(path, appUrl), {
          method,
          headers: {
            ...(as ? { cookie: as.cookies.header() } : {}),
            ...(body === undefined || raw ? {} : { "content-type": "application/json" }),
            ...headers,
          },
          body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
        }),
      );
    },

    failGitHub: (matches) => void failures.push(matches),

    holdGitHub: (matches) => {
      let reached!: () => void;
      let release!: () => void;
      const hold = {
        matches,
        reached: () => reached(),
        released: new Promise<void>((resolve) => (release = resolve)),
      };
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      holds.push(hold);
      return { reached: reachedPromise, release };
    },
  };
}
