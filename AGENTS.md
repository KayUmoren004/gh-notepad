# gh-notepad: agent guide

An invite-only, local-first notepad: notes are Markdown files in GitHub repositories (notebooks) the member owns or collaborates on, saved on the device first and synced in the background. `README.md` covers setup, environment variables and known limits; `docs/release-checklist.md` is the owner's deploy list.

## Sources of truth

Read these before changing an area; cite them rather than restating them.

- **Vocabulary**: `GLOSSARY.md`. Use its terms in code, tests, issues and commits.
- **Decisions**: `docs/adr/`. Flag a change that contradicts one (see `docs/agents/domain.md`).
- **Technical facts and library choices**: `docs/research/v2-technical-research.md`.
- **Plan and tickets**: spec issue #1 on `KayUmoren004/gh-notepad` and its sub-issues; how to claim, block and close them is in `docs/agents/issue-tracker.md`. Until the v2 pull request merges, v2 work lands on `claude/youthful-darwin-dx39lz`.
- **A module's contract**: the docblock at the top of its `lib/<module>/index.ts`.

## Commits

Commits are authored as the repository owner: the repo-local git config sets `Godson Umoren <umorenkaykay@gmail.com>`. Check `git config user.name` before your first commit in a fresh clone or worktree, and set it there if missing. Commit messages describe the change and end there: no `Co-Authored-By` trailers, session links or tool attribution.

## Architecture

The request path, browser to GitHub:

1. **UI** (`app/notes/`, `components/`) reads the **device store** and changes notes only through its intent-level operations. `components/notes/notepad-provider.tsx` wires the device store, remote and sync engine together on the client.
2. **Sync engine** reconciles the device store with each notebook through the **remote**.
3. **Remote** calls the app's own route handlers, never GitHub.
4. **Route handlers** (`app/api/`) are one-line adapters over `notebookApiFromEnv()`, `sharedNotebooksApiFromEnv()` or `authFromEnv()`.
5. **GitHub gateway** is the only code that knows GitHub's URLs, payloads and errors. Its base URLs come from `GITHUB_API_BASE_URL` and `GITHUB_OAUTH_BASE_URL`, which is how tests swap in the fake GitHub.

Modules live in `lib/<module>/` with their public interface in `index.ts`; callers and tests import the module, never its internal files. Server-only modules begin with `import "server-only"`. Two exceptions, both deliberate:

- **Extra entry files.** A module may name further public entry files in its `index.ts` docblock, to keep a heavy or server-only part out of the chunks that need the rest; callers import those by path (`lib/source-mode/editor.ts`, `lib/share/server.ts`, `lib/dev-fixtures/gate.ts` and `states.ts`). Nothing else in the module is importable from outside it.
- **Internal seams in a module's own tests.** A test beside the code may import that module's own files to pin a pure algorithm the interface only reaches through a whole sync (`lib/sync-engine/merge.test.ts`, `batches.test.ts`, `reconcile.test.ts`); the behaviour still gets its test at the module's interface. Other modules' tests never do.

| Module | Role |
| --- | --- |
| `notebook-format` | Pure: note files (Markdown + YAML frontmatter via `yaml`), titles as file names, folders, `.trash/`, v1 migration. |
| `device-store` | IndexedDB per GitHub account, in-memory mirror, intent-level operations, the version cache. |
| `sync-engine` | Single-flight pull/merge/push, conflict copies, attachments upload, share links kept in step with their notes, v1 migration commits. |
| `remote` | Client side of the route contract (`contract.ts`). |
| `notebook-api`, `shared-notebooks-api` | Server: the route handlers' logic (session, name/path checks, error mapping). |
| `route-kit` | Server: what both route APIs share: failures and their replies, path and body parsing, the cross-site check, the session (refreshed on the way). |
| `github-gateway` | Server: every GitHub call. |
| `auth` | Server: OAuth with PKCE and `state`, the access gate, the iron-session cookie. |
| `share`, `share-store` | Share links: rendering, publishing and taking down, one share record per share id changed only by conditional writes (ADR 0006); Vercel Blob or in-memory storage. |
| `rich-text`, `source-mode` | The editors' pure parts: Markdown codec and round-trip preservation, CodeMirror helpers. |
| `notebook-tree`, `tags`, `search`, `history`, `attachments` | Pure helpers for the sidebar, tags, offline search, the History panel and images. |
| `format` | Pure: natural name order and English number and count formatting, the same in the UI and commit messages. |
| `dev-fixtures` | The development-only data toggle's fixture states, behind `devToolsEnabled()`. |

**Composition**: modules take their dependencies (`fetch`, clock, gateway) as arguments; a `…FromEnv(env, deps)` function wires them from environment variables (see `lib/auth/auth.ts`).

## Testing

Everything that touches GitHub is tested against **the fake GitHub** (`test/fake-github/`), in-process in Vitest and over HTTP in Playwright. Read `test/fake-github/README.md` before testing a GitHub call, adding a fake endpoint, or seeding data.

- **Vitest** (`npm test`): `*.test.ts` beside the code, `node` environment, `fake-indexeddb` installed by `test/setup.ts`. Anything that syncs uses `createWorld()` from `test/devices.ts` (simulated devices with the real store, remote, sync engine and routes); `lib/sync-engine/sync-engine.test.ts` is the worked example.
- **Playwright** (`npm run test:e2e`): `e2e/*.spec.ts` import `test` and `expect` from `e2e/support/fixtures.ts` and run in the `desktop` and `phone` (Pixel 7) projects. `playwright.config.ts` builds the app and starts it next to `npm run fake-github`; every login a spec signs in with must be listed in `e2e/support/env.ts`. Specs seed through the `fakeGitHub` fixture, so give each test its own login or repository.
- **Ports**: outside CI Playwright reuses whatever already listens on 3100 and 4010, which may be another checkout's build. Pick your own with `E2E_APP_PORT` and `E2E_FAKE_GITHUB_PORT`, e.g. `E2E_APP_PORT=3300 E2E_FAKE_GITHUB_PORT=4210 npx playwright test e2e/notes.spec.ts --project=desktop`.
- **Service worker**: Playwright blocks it; offline specs opt in with `test.use({ serviceWorkers: "allow" })` and use `e2e/support/service-worker.ts`.
- **Dev routes**: `/dev/*` harness pages and the `/notes` data toggle exist under `next dev`, and in a production build only with `ENABLE_DEV_ROUTES=1` (Playwright sets it).

Gotchas:

- `next dev` appends generated blocks (`nextjs-agent-rules`, `nextjs-agent-upgrade`) to `AGENTS.md` every time it starts. Restore the file (`git checkout AGENTS.md`) before committing.
- When the installed Next.js has a known advisory, `next dev`, `next build` and Playwright's web server exit with `SecurityFatalError: Your version of Next.js is affected by a known security vulnerability` (16.4.4 did; 16.5.3 has none as of 2026-12-19). Run the same command again; upgrading Next.js is the owner's decision.

## Codebase conventions

- **Service worker**: `app/sw.ts` caches code only (the precached build and the signed-in `/notes` shell) and leaves `/api/*` to the network.
- **Styling**: `hover:` is gated to fine pointers, so an arbitrary `[&:hover]`-style variant bypasses the gate and fails `e2e/baseline.spec.ts`. Motion comes from the tokens and the `pressable` and `animate-enter` utilities in `app/globals.css`. Server Components take button styles from `components/ui/button-variants.ts`, because every export of a `"use client"` module is a client reference on the server.
- TypeScript strict; `unknown` plus type guards instead of `any`; shared types live with the module that owns them.
- Functional React components under ~400 lines; shadcn/Base UI primitives from `components/ui/`; `cn()` for conditional classes.
- Tailwind spacing scale and semantic tokens from `app/globals.css`; tokens over arbitrary values.
- File names in kebab-case.
- Tests exercise behaviour through public interfaces at the agreed seams: the sync engine with the fake GitHub, notebook format round trips, editor round trips, Playwright flows.

## Design

- Dark only: warm grays, soft contrast, minimal chrome; content gets the space.
- Motion follows Emil Kowalski's rules: strong ease-out curves from the motion tokens, UI animations under 300 ms, no animation on keyboard-initiated actions or the command palette, press feedback on pressables, origin-aware popovers, reduced-motion fallbacks.
- Mobile feels native: safe areas, `100dvh` shell, 16 px inputs, hover styles only for fine pointers, no tap highlight.
- Lists and labels survive worst-case data: long and non-Latin titles, emoji, deep folders, counts of 0 and 1, 1,000+ notes (`e2e/worst-case.spec.ts`, and the data toggle under `next dev`).

## Security

- The GitHub token lives only in the encrypted HTTP-only session cookie and is read server-side.
- Frontmatter is parsed as data with `yaml`; notes from shared notebooks are untrusted input.
- Validate paths and names on the server before they reach GitHub.
