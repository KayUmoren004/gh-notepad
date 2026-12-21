# gh-notepad

An invite-only, local-first notepad. Notes are plain Markdown files in GitHub repositories (notebooks): each member has a private personal notebook (`my-notes`) and may collaborate on shared notebooks. Everything is saved on the device first and synced to GitHub in the background, so it works offline and nothing typed is lost. It has a rich text and a source editor, folders and tags, offline search with a ⌘K palette, version history, a Trash, read-only share links, and it installs as a PWA.

- Vocabulary: [`GLOSSARY.md`](GLOSSARY.md)
- Decisions: [`docs/adr/`](docs/adr/)
- Technical research and library choices: [`docs/research/v2-technical-research.md`](docs/research/v2-technical-research.md)
- Architecture, module map and test conventions: [`AGENTS.md`](AGENTS.md)
- Deploying: [`docs/release-checklist.md`](docs/release-checklist.md)

## Requirements

- Node.js 22.13 or later (`engines` in `package.json`; CI uses Node 24).
- A GitHub OAuth App whose callback URL is `<NEXT_PUBLIC_APP_URL>/api/auth/callback`. The app requests the scopes `repo read:user` and signs in with PKCE.

## Environment

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_APP_URL` | The app's public origin, e.g. `https://notes.example.com` (`http://localhost:3000` in development). Cookies are `Secure` when it is `https`. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | The OAuth App's credentials. |
| `SESSION_SECRET` | At least 32 random characters; encrypts the session cookie. Changing it signs everyone out. |
| `OWNER_GITHUB_USER` | The owner's GitHub login; always allowed to sign in. Anyone the owner invites to one of their notebooks may sign in too, and accepts the invitation in the app; nothing is accepted on sign-in ([ADR 0005](docs/adr/0005-the-access-gate-reads-invitations-without-accepting-them.md)). |
| `ALLOWED_GITHUB_USERS` | Other logins allowed to sign in, comma-separated (case-insensitive). |
| `BLOB_READ_WRITE_TOKEN` | A Vercel Blob store's read-write token: where share links' published copies and share records live, as private blobs (the store must be created private, since a store's access is fixed when it is made; `npm run check:share-store` checks it). Without it, `next dev`, tests and the end-to-end build keep copies in the server's memory until it restarts; a production deployment has no sharing at all, and the share dialog says why. |
| `NEXT_PUBLIC_ATTACHMENT_LIMIT_BYTES` | Optional: the largest image a note may attach, in bytes (see [Known limits](#known-limits)). Default 4 MB (`4194304`); never over 10 MB. Set at build time, since the browser reads it too. |
| `GITHUB_API_BASE_URL`, `GITHUB_OAUTH_BASE_URL` | Test-only: point the GitHub gateway at the fake GitHub. Leave unset in production. |
| `ENABLE_DEV_ROUTES` | Test-only: `1` serves the `/dev` harness pages and the data toggle from a production build. Leave unset in production. |

## Development

```bash
npm install
npm run dev        # http://localhost:3000, with the variables above in .env.local
```

To work without a real OAuth App, run the app against the fake GitHub, an in-memory GitHub used by every test: see [`test/fake-github/README.md`](test/fake-github/README.md#over-http-playwright-local-development). Under `npm run dev`, `/notes` shows a data toggle that swaps the member's notebooks for fixture states (empty, worst-case data and so on) to check layouts.

## Tests and checks

```bash
npm run typecheck  # route types, then tsc
npm run lint
npm test           # Vitest: unit and integration tests, *.test.ts beside the code
npm run test:e2e   # Playwright: builds the app and starts it next to the fake GitHub
```

CI runs all four on every push (`.github/workflows/ci.yml`). Before the first local Playwright run, install its browser with `npx playwright install chromium`. Locally Playwright reuses an app or fake GitHub already listening on ports 3100 and 4010; stop them, or choose other ports with `E2E_APP_PORT` and `E2E_FAKE_GITHUB_PORT`, to test a fresh build. Run one spec or one viewport with e.g. `npx playwright test e2e/sync.spec.ts --project=phone` (the projects are `desktop` and `phone`).

If a security advisory is published for the installed Next.js version, `next dev`, `next build` and the Playwright run stop with `SecurityFatalError: Your version of Next.js is affected by a known security vulnerability … Retry the same command to continue`; running the command again works, and the fix is a Next.js upgrade.

## Installable app

Production builds register a service worker (`app/sw.ts`, bundled with esbuild by `@serwist/turbopack` in `app/serwist/[path]/route.ts` and served at `/serwist/sw.js`). It precaches the build's static assets and keeps the `/notes` shell, so the app opens with no network after one online visit; signing out forgets that shell. When the session has expired, `/notes` still opens the notes of whoever last signed in on the browser (remembered in an HTTP-only cookie of their public profile until they sign out) and asks them to sign in again to sync. API routes (`/api/*`) never pass through its caches. Each new deployment waits behind a quiet "Update available" prompt until the member chooses Reload.

`npm run dev` runs without the service worker and unregisters one left behind by a local production build. The manifest is `app/manifest.ts`; `node scripts/generate-icons.mjs` redraws every icon from the landing page's wordmark.

## Known limits

- **Pending invitations are recognised by the notebook's description.** Before an invitation is accepted, GitHub shows the invitee a repository's description but not its topics. So a pending invitation lets someone sign in, and appears in the app, only when its repository has the description the app gives the shared notebooks it creates. The app gives that description to every notebook its owner tagged by hand, or whose description was changed, the next time the owner opens the app (replacing their own description). Until then, such a notebook's pending invitees can accept on github.com instead ([ADR 0005](docs/adr/0005-the-access-gate-reads-invitations-without-accepting-them.md)).
- **Access ends within an hour.** Someone taken off `ALLOWED_GITHUB_USERS` loses their session at their next request after the redeploy. Someone let in by invitation loses it within an hour of the invitation being cancelled or of their removal from the notebook. The notes on their device stay there, behind "Sign in again".
- **Ten devices per member.** GitHub keeps at most 10 tokens per user per OAuth App and scope set, so signing in on an eleventh device or browser silently revokes the oldest token. That device's notes stay on it; its sync pauses and asks the member to sign in again.
- **Images up to 4 MB each.** An attachment reaches GitHub in one request to the app, and serverless hosting caps a request body (Vercel at about 4.5 MB), so the app refuses larger images where they are pasted, dropped or picked, with "Images must be under 4 MB", and stores nothing. The limit is `NEXT_PUBLIC_ATTACHMENT_LIMIT_BYTES`, read by the device's check and by the attachments route alike, and never more than the 10 MB cap in [ADR 0003](docs/adr/0003-attachments-live-in-the-notebook.md). Should a deployment still refuse an image a device already holds (a limit lowered after the app was loaded), the note syncs without it and the sidebar lists the image with a Remove button; sync never retries it.
- **No view-only collaborators.** GitHub gives every collaborator on a personal-account repository write access, so everyone in a shared notebook can edit it. Read-only sharing is done with share links ([ADR 0004](docs/adr/0004-github-is-the-permission-system.md)).
- **One account per browser at a time**, and **version history needs a connection** (it is read from GitHub's commits), apart from the versions this device has already looked at (see [Beyond the spec](#beyond-the-spec)).
- **A push of more than 1,000 changes lands as several commits**, not one. Each commit reaches GitHub through one request to the app, and serverless hosting caps a request's body (Vercel at about 4.5 MB), so the notebook routes take at most 1,000 changes per commit (`MAX_CHANGES_PER_COMMIT` in `lib/remote/contract.ts`). Sync splits a larger push (a big v1 conversion, folder move or offline session) into the fewest commits that fit, `Update 1,250 notes (1 of 2)`, keeping a rename, a note with its attachments and a v1 conversion pair in the same commit, so every commit is consistent on its own. A failure part-way leaves the commits that landed and resumes with the next sync. A single note embedding more than 1,000 attachments can't be split and keeps failing with a clear message (sub-issue #23).
- **Share records are kept for good.** Each share id ever used leaves a few hundred bytes in the Blob store, saying which notebook it belongs to and whether its link is published, taken down or stopped (a stopped one stays stopped); nothing removes them ([ADR 0006](docs/adr/0006-share-links-keep-one-record-per-id.md)).
- **Deleting a notebook on GitHub leaves its share links up.** Links belong to the notebook's repository id, and a repository made again under the same name is a new one, so nothing in the app can take them down any more. Remove such a link from the Blob store by hand: delete everything under `shares/<id>/`, where the id is the `share:` field of the note. Stopping sharing such a note in the app says the link is still up and shows its id before it leaves the note (release checklist, "Deleting a notebook").
- **A copy of a shared note made outside the app doesn't get its link.** A file copied in a clone or on github.com carries the same share id; the note a device already had shared keeps it, and the copy loses it with that device's next sync. A device that pulls both before any device that knew the note takes the id out of both, and the link is stopped rather than risk publishing the copy. It is stopped as soon as that device pulls, before its removal of the id lands, so if that device never pushes again, a device that knew the note as shared keeps showing it shared while its link is stopped (Stop sharing then share again gives it a new link).
- **Trashing or deleting a shared note waits for the share store.** Its link is taken down before the change is pushed, so while the Blob store (or GitHub) can't be reached, that notebook's push waits and is retried; nothing else is lost.
- **No real-time co-editing.** Concurrent edits meet at sync: non-overlapping changes merge, overlapping ones keep this device's version and save the other as a conflict copy.
- **Expiring OAuth tokens** (an OAuth App setting, off by default and left off for this deployment) are refreshed with the session's refresh token about half an hour before they expire. A member is asked to sign in again once the refresh token itself expires (6 months unused) or is revoked. Refreshes are shared only within one server process, so two requests that reach different instances at the same moment, with the access token already expired, can show "Sign in again" once; the next sync clears it (see the release checklist, open item B).

## Beyond the spec

Additions the spec (issue #1) didn't ask for, accepted by the owner on 2026-12-21. Each is kept because it works and is tested.

- **Offline version history from a device cache.** The History panel keeps the version lists it fetched and the text of versions looked at on the device (`lib/device-store/version-cache.ts`), and shows them offline. **This contradicts the spec's Out of Scope line "Browsing version history offline."** It only reads what was already fetched online; restoring a version is an ordinary edit that syncs later.
- **The "Update available" prompt** (`components/update-prompt.tsx`): a new deployment's service worker waits until the member chooses Reload, instead of swapping code under an open editor. The spec only asks for a precached shell.
- **The Open Graph image** (`app/opengraph-image.tsx`), for link previews of the landing page.
- **`/dev/*` harness pages** (`/dev/rich-text`, `/dev/source-mode`, `/dev/share`), beside the one development-only data toggle the spec allows. Both are behind `devToolsEnabled()` in `lib/dev-fixtures/gate.ts` (tested in `gate.test.ts`), read per request: open under `next dev`, and in a production build only with `ENABLE_DEV_ROUTES=1`. A deployment never sets it, so there they are a 404. The Playwright build does set it, so end-to-end tests run on a build with the dev pages on, unlike production.
- **The member cookie** (`gh-notepad-member`, `lib/auth/session.ts`): an unsealed, HTTP-only cookie naming who last signed in on this browser (login, id, name, avatar; nothing secret), kept 400 days and cleared only by Sign out. It lets the device open its notes behind "Sign in again" once the session has expired or ended. So notes already on a device stay readable there after the member's access ends (taken off the allow list, invitation cancelled, removed from a notebook), until someone signs out with "Remove notes from this device"; nothing new syncs to it.
- **Migrated v1 images stay public.** The v1 conversion keeps v1's public Blob links rather than moving the images into the notebook; the spec's migration bullet doesn't require moving them, though its problem statement names public images as a v1 flaw (release checklist, "Keep v1's Blob images").
