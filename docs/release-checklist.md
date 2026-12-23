# v2 release checklist

For the owner, deploying v2 to Vercel in place of v1. Work through it top to bottom; the smoke test and the phone checks need real accounts and devices, so only you can run them. Variables are described in [`README.md`](../README.md#environment) and the limits in [Known limits](../README.md#known-limits).

## 1. Before merging

- [ ] CI is green on the pull request (typecheck, lint, Vitest, Playwright; `.github/workflows/ci.yml`).
- [ ] Read the open items at the end of this list: all are decided.

Sections 2 and 3 can be done with a wizard that opens each page, says what to set, generates the session secret, runs the Blob store check and sends the variables to Vercel with its CLI: run `scripts/release-wizard.sh` from a checkout of this branch on your own computer (it needs Node.js and `npm ci`, and signs in to Vercel when asked).

## 2. GitHub OAuth App

Keep the existing OAuth App (github.com → Settings → Developer settings → OAuth Apps).

- [ ] **Authorization callback URL** is exactly `<NEXT_PUBLIC_APP_URL>/api/auth/callback`, e.g. `https://notes.example.com/api/auth/callback`. v1 used the same path, so this only changes if the domain does. An OAuth App has one callback URL, so Vercel preview deployments (other domains) can't sign in with it.
- [ ] **Homepage URL** is the production origin.
- [ ] **PKCE**: nothing to switch on. The app sends an `S256` code challenge and a `state` value on every sign-in.
- [ ] **Expiring tokens: off.** Leave expiring user tokens off (GitHub's default), as decided in open item B.
- [ ] **Scopes**: v2 asks for `repo read:user` (v1 asked for `repo user:email`), so everyone sees GitHub's consent screen once on their first v2 sign-in. Nothing to set on the App.

## 3. Vercel project settings

- [ ] **Node.js version** (Project Settings → Build and Deployment): 24.x, matching CI. `package.json` declares `"engines": { "node": ">=22.13" }`, which Vercel honours over the dashboard setting if they disagree; after the first deploy, check the build log shows Node 22.13 or later.
- [ ] **Environment variables** for Production (Project Settings → Environment Variables):

  | Variable | Value | New in v2 |
  | --- | --- | --- |
  | `NEXT_PUBLIC_APP_URL` | The production origin, `https://…`, no trailing slash | |
  | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | The OAuth App's | |
  | `SESSION_SECRET` | 32+ random characters, e.g. `openssl rand -base64 48`. Changing it later signs everyone out. | yes |
  | `OWNER_GITHUB_USER` | Your GitHub login | yes |
  | `ALLOWED_GITHUB_USERS` | Other logins allowed in, comma-separated (may be empty) | yes |
  | `BLOB_READ_WRITE_TOKEN` | A Vercel Blob store's token, now used for share links (see below) | changed use |
  | `NEXT_PUBLIC_ATTACHMENT_LIMIT_BYTES` | Optional; leave unset for 4 MB | yes |

- [ ] **Unset in production**: `GITHUB_API_BASE_URL`, `GITHUB_OAUTH_BASE_URL`, `ENABLE_DEV_ROUTES`. They exist for tests only.
- [ ] **Blob store**: share links publish their copies and share records as *private* blobs (`access: "private"` in `lib/share-store/blob.ts`), and change records only with conditional writes (`ifMatch`, `allowOverwrite: false`). A store's access is chosen when it is created (`vercel blob create-store <name> --access private`), so v1's public store can't be used: create a private store and use its token. If nobody used v1, `scripts/fresh-start-wizard.sh` deletes v1's store and personal notebook, creates a private store connected to Production, and checks it. Without the token, sharing is unavailable in production: the share dialog says so and no links are made.
- [ ] **Check the Blob store** (required before turning sharing on, and again after any `@vercel/blob` upgrade): `BLOB_READ_WRITE_TOKEN=… npm run check:share-store` with the production token. It checks what [ADR 0006](adr/0006-share-links-keep-one-record-per-id.md) assumes and the SDK doesn't state (the ADR lists each check), and fails a check that takes more than a few seconds. Every check line must say `ok`; a line starting `info` only reports. If one says `FAIL`, don't deploy sharing on that store. It writes and removes a few blobs under `shares/smoke-check/` and never prints the token.
- [ ] **Deleting a notebook**: deleting a notebook's repository on GitHub leaves its share links up, and a repository made again under that name can't take them down (links belong to the repository id). Before deleting one with shared notes, stop sharing them in the app; afterwards, remove a leftover link by deleting `shares/<id>/` in the Blob store (the id is the note's `share:` field; Stop sharing in the recreated notebook shows it, and says the link is still up).
- [ ] **Keep v1's Blob images**, unless nobody used v1. v1 notes link to public Blob URLs, and the v1 migration keeps those links as they are, so deleting the old images breaks them in migrated notes. Those images stay public, as in v1.
- [ ] `NEXT_PUBLIC_*` values are baked in at build time: redeploy after changing them.

## 4. Smoke test with a real account

Use your own account on a desktop browser, plus a phone and a second GitHub account where noted. A script runs this section by itself in Playwright browsers on your Mac (once: `npm ci` and `npx playwright install chromium webkit`). First `npm run smoke:login -- --app <url>` opens a browser where you sign in with GitHub as the owner, then as a second account that isn't on the allow list; it saves both sign-ins under `manual-results/.auth/`. Then `npm run smoke -- --app <url>` runs every check below that can be automated, cleans up what it created, and writes `manual-results/smoke-<time>/results.md` (copied to the clipboard). Install the GitHub CLI and sign in as the owner (`gh auth login`, plus `gh auth refresh -s delete_repo` so the cleanup can delete the test shared notebook). `--redeploy` adds the update prompt check, which redeploys production. `npm run smoke -- --help` lists the options.

- [ ] **Sign in**: the landing page loads signed out; "Sign in with GitHub" shows the consent screen and lands on `/notes`. `my-notes` exists on GitHub and is private.
- [ ] **Access gate** (second account not on the allow list): it lands on the invite-only screen.
- [ ] **Write**: create a note and type straight away; the indicator goes from Saved to Synced. On github.com the note is `<title>.md` with YAML frontmatter, in one commit with a readable message. Rename it: the file is renamed, not duplicated.
- [ ] **Editor**: slash menu, a table, a code block, a task list; toggle source mode and back. Paste an image: it appears under `attachments/` in the repository and renders on github.com.
- [ ] **Outside edit**: edit the note on github.com; the app shows the change without a reload.
- [ ] **Offline**: go offline (DevTools or airplane mode), create, edit and delete notes, reconnect; everything syncs. Install the app, quit it, go offline, open it: it opens with your notes.
- [ ] **Second device**: sign in on the phone; edits on one device appear on the other. Edit different paragraphs of one note on both while one is offline, then reconnect: merged. Edit the same line on both: one version stays, the other becomes a conflict copy with a notice.
- [ ] **Share link**: share a note with an image, open the link in a private window (no sign-in): it renders with the image. Edit the note; after sync the link shows the edit. Move the note to the Trash: the link stops working; restore it: the same link works again. Stop sharing it: the link stops working. Share another note, then delete it for good: its link stops working.
- [ ] **Shared notebook**: create one and invite the second account. That account can now sign in even off the allow list (signing in accepts nothing: the invitation is still pending on GitHub), sees and accepts the invitation in the app, and edits; both sides see each other's changes. Remove the collaborator (or leave as them); within an hour that account's sync asks it to sign in again, which then lands on the invite-only screen.
- [ ] **Sign in again**: in the browser's developer tools, delete the `gh-notepad-session` cookie and reload `/notes`. The notes are still there and editable, with "Sign in again to sync"; signing in again syncs what was written meanwhile.
- [ ] **History restore**: open History on an edited note, preview a version, view its diff, restore it: it becomes a new version and older ones remain.
- [ ] **Trash**: delete a note, Undo; delete again, restore it from the Trash to its original folder.
- [ ] **Sign out**: the dialog offers keeping or removing this device's notes, and warns if anything is unsynced.
- [ ] **v1 migration**, if `my-notes` still holds v1 data (`notes/*.json`, `metadata.json`): the first sign-in converts it into Markdown notes in one or more commits and shows a notice, listing any file it couldn't read. Spot-check a few notes against v1.
- [ ] **Update prompt**: after a second deployment, an open app shows "Update available" and Reload picks up the new build.

## 5. Checks on real phones

Emulation can't show these. Check on an iPhone (Safari, and the installed app) and an Android phone (Chrome). For a first pass on a Mac, `npm run devices` runs them itself on an iPhone and an iPad in Xcode's Simulator (Safari, through `safaridriver`) and an Android emulator (Chrome, through Playwright), measuring each check in the page and writing `manual-results/devices-<time>/results.md` with screenshots (copied to the clipboard at the end); what it can't drive (Add to Home Screen, and on iOS the offline start) it marks MANUAL with the steps. One time: `npx playwright install chromium`, `safaridriver --enable`, Remote Automation on in each simulator's Settings → Safari → Advanced, and an AVD with a Google APIs or Google Play image (on Google Play, Chrome's "Enable command line on non-rooted devices" flag, which the run opens for you); then `npm run devices:login` once to save a sign-in the simulators reuse (or sign in on each simulator when asked). Each session starts by finding out which input reaches the page (touch actions, element click, or a click from script; results.md names it per device), and where only clicks get through, the checks that need a held press or a swipe are MANUAL. Typing is found out the same way (WebDriver send keys, key actions, or text inserted from script, marked synthetic; results.md names it per device), and every check that types confirms the text landed. If Safari's session is lost mid-run (its window goes away, or a request never answers), the run starts a new one, signs it in and calibrates again, and runs that check once more; results.md says how many sessions each simulator took. If taps or typing fail, `npm run devices -- --diagnose` runs only that and a short smoke (palette and a new note by tap, ⌘K on the iPad) and puts its results.md on the clipboard. `npm run devices -- --help` lists the options. A simulator doesn't replace the real phones (touch feel, older-phone speed).

- [ ] **No zoom on focus** in the palette search, note title, tag field, rich-text body, source mode, link field, dialog inputs and the tree's rename field, including landscape on a large iPhone and on an iPad.
- [ ] **No gray tap flash** on tree rows, toolbar buttons, Recent rows and chips; **no stuck hover** after tapping tree rows, "…" buttons, toolbar buttons and History rows.
- [ ] **Press feedback** (a slight scale) shows on iOS Safari, and becomes a fade with Reduce Motion on.
- [ ] **Taps feel immediate**: no 300 ms delay on rows and toolbar buttons.
- [ ] **Long press**: a button doesn't select its label; Recent rows and the "Sign in" / "Back to the start" links show no link preview or callout.
- [ ] **Safe areas** around the notch / Dynamic Island and home indicator, portrait and landscape, in Safari and installed: sidebar header, top bar, palette, History sheet, Move to sheet, format bar, Update available notice, Undo toast, share page.
- [ ] **Status bar colour** blends with the home screen (sidebar `#1f1e1c`) and the editor (`#191817`).
- [ ] **Formatting bar sits on top of the keyboard** on iOS and Android: while scrolling the note, during the keyboard's show/hide animation, with the QuickType bar, and with a hardware keyboard attached. The cursor stays visible above it when typing at the end of a long note.
- [ ] **Edge swipe back** from the left edge below the top bar: a natural flick pops the note, a slow drag under a third of the width snaps back. It doesn't fight iOS Safari's own edge-swipe Back (no double pop) or Android's back gesture.
- [ ] **Rubber-banding**: inner scrollers (tree, editor, menus, History, Trash, code blocks sideways) bounce, the page never moves, and Android never pulls to refresh.
- [ ] **Full-height shell** while Safari's URL bar shows and collapses, and with the Android keyboard open: nothing ends up under browser chrome.
- [ ] **Landscape**: sidebar and note layout work and the top-bar actions are reachable.
- [ ] **Reduced motion** (iOS: Settings → Accessibility → Motion → Reduce Motion; Android: Remove animations): the note push, History sheet and Move to sheet fade instead of sliding, menus fade without scaling, a swiped note fades where it was let go, pressed controls fade.
- [ ] **Tablet with a hardware keyboard**: ⌘K then a palette action ("New folder", "Share") opens its dialog without animation; Enter on a tree row's "…" opens its menu without animation.
- [ ] **Installed app** opens offline, and the Update available notice rises in clear of the home indicator.
- [ ] **An older phone**: scrolling a 1,000-note tree stays smooth, and the sidebar and History width transitions are smooth on a tablet.

## Open items for the owner

- **A. Dependency advisories: updated.** `npm audit` (run 2026-12-21) finds 0 vulnerabilities. `next` and `eslint-config-next` are at 16.5.3, and the advisories left open on 2026-12-19 were closed by:
  - `@vercel/blob` 3.0.0 (from 2.9.0), which takes the `zod` advisory (GHSA-mrhx-c7xc-m3w5) out of `@vercel/oidc` → `@vercel/cli-config`. Its `dist` is byte for byte 2.9.0's; only its Node.js requirement (22 or later) and its `@vercel/oidc` dependency (3.x to 6.x, called only when no token is passed, which the adapter always passes) changed, so ADR 0006's guarantees stand. Run `npm run check:share-store` against the real store before turning sharing on and again after any `@vercel/blob` upgrade, as "Check the Blob store" in section 3 says.
  - `shadcn` 4.24.1 (from 3.8.5), which takes out `zod` and `minimatch` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) via `ts-morph`. `shadcn/tailwind.css` keeps all of 3.x's rules and adds `scroll-fade` and `shimmer` utilities the app doesn't use.
  - An npm `overrides` entry in `package.json` that gives `@serwist/turbopack` `semver` 7.8.6, since 9.6.0 pins 7.8.5 exactly (GHSA-rfgr-cjwv-66j6, moderate: ReDoS in range parsing, at build time only). Drop the override once `@serwist/turbopack` ships a release that depends on `semver` 7.8.6 or later.
- **B. Expiring OAuth tokens: off** (decided 2026-12-21). Leave the OAuth App's expiring user tokens off (GitHub's default), so tokens are long-lived. Refresh stays implemented and tested (`lib/auth`, `lib/sync-engine/expiring-tokens.test.ts`) and does nothing while tokens don't expire. Turning it on later would bring one edge: a refresh token works once, and requests that arrive together share one refresh only within a server process, so a member whose access token had fully expired could see "Sign in again" once.
- **C. The access gate departs from the spec, and repairs itself** ([ADR 0005](adr/0005-the-access-gate-reads-invitations-without-accepting-them.md)). Spec #1 and ticket #22 had sign-in accept the owner's pending invitations, which could accept one to an unrelated repository on the invitee's GitHub account. Nothing is accepted on sign-in. A pending invitation lets someone in only when its repository has the description the app gives shared notebooks, because GitHub hides topics from invitees until they accept. Your app now gives that description to every shared notebook you own whenever it lists notebooks (on opening and every few minutes), so a notebook you tagged by hand or re-described gets it back without your doing anything; it replaces a description you set yourself on such a notebook. An invitation sent before your app next lists notebooks waits until it does (or the invitee accepts on github.com). Access is also checked again after sign-in: the allow list on every request, invitations once an hour.
- **D. Additions beyond the spec: accepted** (2026-12-21). Offline version history (against the spec's Out of Scope list), the "Update available" prompt, the Open Graph image, the `/dev` harness pages, the member cookie and keeping v1's images public stay; see the README's [Beyond the spec](../README.md#beyond-the-spec).
